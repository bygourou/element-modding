/*
Patch: Unencrypted Unread Counts.

Works around a sliding-sync defect: homeservers speaking (simplified)
sliding sync report notification_count = 0 and highlight_count = 0 for
every room, leaving the counting to the client — but the SDK only
recomputes unread counts client-side for ENCRYPTED rooms, as a side
effect of decryption. New messages in unencrypted rooms therefore never
raise an unread badge, while classic /sync reports them correctly.

For every joined, non-space, unencrypted room this patch maintains the
main-timeline counts itself:

  total     = live main-timeline events after the user's real read
              receipt that were sent by someone else and whose push
              actions say notify
  highlight = the subset whose push tweaks request a highlight

Rules it keeps:
  - Thread replies are excluded (thread counts belong to the SDK).
  - Rooms marked unread manually (m.marked_unread /
    com.famedly.marked_unread) are never touched.
  - Encrypted rooms are never touched; the SDK counts those itself.
  - If the receipt target is older than the loaded timeline window, the
    loaded events are only counted when the oldest loaded event is
    provably newer than the receipt's timestamp; otherwise the true
    count is unknowable and the room is left unchanged.
  - Counts are written with room.setUnreadNotificationCount only when
    the value differs. In matrix-js-sdk that setter emits
    RoomEvent.UnreadNotifications, which Element's room-list store
    already listens to, so the UI re-renders without any extra events
    from this patch.

Triggers: Room.timeline (live edge only), Room.receipt and
Room.myMembership recompute the affected room immediately; each sync
re-asserts the rooms that changed since the previous sync and schedules
a bounded sweep over all rooms (debounced, at most every 5s), because
sliding sync can re-push zeroed counts at any time. The first sweep
waits until sync reaches PREPARED/SYNCING.

The client is looked up lazily via window.mxMatrixClientPeg so the patch
works whether it loads before or after login.
*/
(() => {
    "use strict";

    const PATCH_ID = "unencrypted-unread-counts";

    const MARKED_UNREAD_TYPES = ["m.marked_unread", "com.famedly.marked_unread"];
    const COUNT_TYPES = ["total", "highlight"];
    const SYNC_READY_STATES = ["PREPARED", "SYNCING"];
    const SWEEP_DEBOUNCE_MS = 250;
    const SWEEP_MIN_INTERVAL_MS = 5000;
    const ATTACH_RETRY_MS = 2000;

    // ------------------------------------------------------------------
    // State.
    // ------------------------------------------------------------------
    let client = null;
    let attachTimer = null;
    let sweepTimer = null;
    let lastSweepAt = 0;
    let didInitialSweep = false;
    const pendingRooms = new Map(); // roomId -> room, changed since last sync

    // ------------------------------------------------------------------
    // Pure logic (exported through _test for node self-checks).
    // ------------------------------------------------------------------
    function isMarkedUnread(room) {
        for (const type of MARKED_UNREAD_TYPES) {
            try {
                const ev = typeof room.getAccountData === "function" ? room.getAccountData(type) : null;
                const content = ev && typeof ev.getContent === "function" ? ev.getContent() : null;
                if (content && content.unread) return true;
            } catch {
                /* ignore */
            }
        }
        return false;
    }

    // Returns { total, highlight } for the main timeline, or null when the
    // room must be left alone (encrypted, space, not joined, marked unread
    // manually, or the receipt position is unknowable).
    function computeUnreadCounts(room, matrixClient, userId) {
        if (!room || !matrixClient || !userId) return null;
        try {
            if (typeof room.isSpaceRoom === "function" && room.isSpaceRoom()) return null;
            if (typeof room.getMyMembership === "function" && room.getMyMembership() !== "join") return null;
            if (matrixClient.isRoomEncrypted(room.roomId)) return null;
        } catch {
            return null;
        }
        if (isMarkedUnread(room)) return null;

        let events;
        try {
            events = room.getLiveTimeline().getEvents();
        } catch {
            return null;
        }
        if (!Array.isArray(events)) return null;

        let startIndex = 0;
        let receiptId = null;
        try {
            receiptId = room.getEventReadUpTo(userId, true);
        } catch {
            return null;
        }

        if (receiptId) {
            const idx = events.findIndex((ev) => ev && typeof ev.getId === "function" && ev.getId() === receiptId);
            if (idx >= 0) {
                startIndex = idx + 1;
            } else {
                // Receipt older than the loaded window. Count only when every
                // loaded event is provably newer than the receipt; otherwise
                // the true count is unknowable here, so leave the room alone.
                let receiptTs;
                try {
                    receiptTs = room.getReadReceiptForUserId(userId, true)?.data?.ts;
                } catch {
                    return null;
                }
                if (typeof receiptTs !== "number") return null;
                const oldest = events.find((ev) => ev && typeof ev.getTs === "function");
                const oldestTs = oldest ? oldest.getTs() : undefined;
                if (typeof oldestTs !== "number" || oldestTs <= receiptTs) return null;
            }
        }

        let total = 0;
        let highlight = 0;
        for (let i = startIndex; i < events.length; i++) {
            const ev = events[i];
            if (!ev) continue;
            try {
                if (typeof ev.getSender === "function" && ev.getSender() === userId) continue;
                if (ev.threadRootId && !ev.isThreadRoot) continue; // thread replies: SDK counts those
                const actions = matrixClient.getPushActionsForEvent(ev);
                if (!actions || !actions.notify) continue;
                total += 1;
                if (actions.tweaks && actions.tweaks.highlight) highlight += 1;
            } catch {
                /* skip unreadable event */
            }
        }
        return { total, highlight };
    }

    // Writes the counts via setUnreadNotificationCount, only where the value
    // differs. The setter emits RoomEvent.UnreadNotifications in the SDK, so
    // Element re-renders on its own. Returns true if anything changed.
    function applyUnreadCounts(room, counts) {
        let changed = false;
        for (const type of COUNT_TYPES) {
            const next = type === "total" ? counts.total : counts.highlight;
            let current;
            try {
                current = room.getUnreadNotificationCount(type) || 0;
            } catch {
                continue;
            }
            if (current === next) continue;
            try {
                room.setUnreadNotificationCount(type, next);
                changed = true;
            } catch {
                /* ignore */
            }
        }
        return changed;
    }

    // Recomputes and applies counts for a list of rooms. Returns the roomIds
    // whose counts changed.
    function applyToRooms(rooms, matrixClient, userId) {
        const updated = [];
        for (const room of rooms || []) {
            const counts = computeUnreadCounts(room, matrixClient, userId);
            if (counts && applyUnreadCounts(room, counts)) updated.push(room.roomId);
        }
        return updated;
    }

    // ------------------------------------------------------------------
    // Matrix client helpers.
    // ------------------------------------------------------------------
    function getClient() {
        const peg = window.mxMatrixClientPeg;
        if (!peg) return null;
        try {
            if (typeof peg.safeGet === "function") return peg.safeGet();
            if (typeof peg.get === "function") return peg.get();
        } catch {
            /* ignore */
        }
        return null;
    }

    function getUserId() {
        try {
            return client ? client.getUserId() : null;
        } catch {
            return null;
        }
    }

    // Sliding sync in use: the SDK exposes the sliding-sync instance on the
    // client; fall back to Element's labs flag that selects the sync mode.
    function usingSlidingSync() {
        try {
            if (client && client.slidingSync) return true;
        } catch {
            /* ignore */
        }
        try {
            if (
                typeof localStorage !== "undefined" &&
                localStorage.getItem("mx_labs_feature_feature_simplified_sliding_sync") === "true"
            ) {
                return true;
            }
        } catch {
            /* ignore */
        }
        return false;
    }

    // ------------------------------------------------------------------
    // Recompute paths.
    // ------------------------------------------------------------------
    function recomputeRoom(room) {
        if (!client || !room || !usingSlidingSync()) return;
        const userId = getUserId();
        if (!userId) return;
        const counts = computeUnreadCounts(room, client, userId);
        if (counts) applyUnreadCounts(room, counts);
    }

    function sweepAll() {
        if (!client || !usingSlidingSync()) return;
        const userId = getUserId();
        if (!userId) return;
        let rooms;
        try {
            rooms = client.getRooms() || [];
        } catch {
            return;
        }
        applyToRooms(rooms, client, userId);
    }

    // Bounded: at most one sweep in flight and at most one per
    // SWEEP_MIN_INTERVAL_MS since the last one ran.
    function scheduleSweep() {
        if (sweepTimer) return;
        const elapsed = lastSweepAt ? Date.now() - lastSweepAt : Infinity;
        const wait = Math.max(SWEEP_DEBOUNCE_MS, SWEEP_MIN_INTERVAL_MS - elapsed);
        sweepTimer = setTimeout(() => {
            sweepTimer = null;
            lastSweepAt = Date.now();
            sweepAll();
        }, wait);
    }

    function maybeInitialSweep() {
        if (didInitialSweep || !client) return;
        let state;
        try {
            state = typeof client.getSyncState === "function" ? client.getSyncState() : null;
        } catch {
            return;
        }
        if (SYNC_READY_STATES.includes(state)) {
            didInitialSweep = true;
            scheduleSweep();
        }
    }

    function noteChanged(room) {
        if (room && room.roomId) pendingRooms.set(room.roomId, room);
    }

    function onTimeline(event, room, toStartOfTimeline) {
        if (toStartOfTimeline) return; // live edge only; pagination re-sorts nothing
        noteChanged(room);
        recomputeRoom(room);
    }

    function onReceipt(event, room) {
        noteChanged(room);
        recomputeRoom(room);
    }

    function onMyMembership(room) {
        noteChanged(room);
        recomputeRoom(room);
    }

    function onSync(state) {
        if (SYNC_READY_STATES.includes(state)) maybeInitialSweep();
        // Sliding sync can re-push zeroed counts on any sync: re-assert the
        // rooms we know changed, then let the bounded sweep catch the rest.
        for (const room of pendingRooms.values()) recomputeRoom(room);
        pendingRooms.clear();
        scheduleSweep();
    }

    // ------------------------------------------------------------------
    // Lifecycle.
    // ------------------------------------------------------------------
    function attachClient() {
        const c = getClient();
        if (!c || c === client) return;
        detachClient();
        client = c;
        try {
            client.on("Room.timeline", onTimeline);
            client.on("Room.receipt", onReceipt);
            client.on("Room.myMembership", onMyMembership);
            client.on("sync", onSync);
        } catch (err) {
            console.warn(`[element-mods:${PATCH_ID}] attach failed`, err);
            client = null;
            return;
        }
        maybeInitialSweep();
    }

    function detachClient() {
        if (client && typeof client.off === "function") {
            for (const [name, fn] of [
                ["Room.timeline", onTimeline],
                ["Room.receipt", onReceipt],
                ["Room.myMembership", onMyMembership],
                ["sync", onSync],
            ]) {
                try {
                    client.off(name, fn);
                } catch {
                    /* ignore */
                }
            }
        }
        client = null;
    }

    function start() {
        attachClient();
        // The client may not exist yet (patch loaded before login); retry.
        if (!attachTimer) attachTimer = setInterval(attachClient, ATTACH_RETRY_MS);
    }

    function stop() {
        clearInterval(attachTimer);
        attachTimer = null;
        clearTimeout(sweepTimer);
        sweepTimer = null;
        detachClient();
        pendingRooms.clear();
        didInitialSweep = false;
        lastSweepAt = 0;
    }

    window.mods.registerPatch(PATCH_ID, {
        start,
        stop,
        _test: { computeUnreadCounts, applyUnreadCounts, applyToRooms, isMarkedUnread },
    });
})();
