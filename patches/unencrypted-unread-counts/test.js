// Self-check for the unencrypted-unread-counts patch's counting logic and
// listener lifecycle. Run: node patches/unencrypted-unread-counts/test.js
import assert from "node:assert";
import fs from "node:fs";
import vm from "node:vm";

const src = fs.readFileSync(new URL("./index.js", import.meta.url), "utf8");

let registered = null;
const sandbox = {
    window: {
        mods: {
            registerPatch(id, def) {
                registered = { id, def };
            },
        },
    },
    console,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    Date,
};
sandbox.window.window = sandbox.window;
vm.createContext(sandbox);
vm.runInContext(src, sandbox);

assert.ok(registered, "patch should register");
assert.strictEqual(registered.id, "unencrypted-unread-counts");
assert.strictEqual(typeof registered.def.start, "function");
assert.strictEqual(typeof registered.def.stop, "function");
assert.ok(registered.def._test, "patch should expose _test helpers");

const { computeUnreadCounts, applyToRooms } = registered.def._test;
assert.strictEqual(typeof computeUnreadCounts, "function", "_test.computeUnreadCounts");
assert.strictEqual(typeof applyToRooms, "function", "_test.applyToRooms");

// Values returned by the patch are created inside the vm realm, so their
// prototypes differ from this file's; normalize before deep comparison.
const plain = (v) => JSON.parse(JSON.stringify(v));
const compute = (room, client) => {
    const c = computeUnreadCounts(room, client, USER);
    return c === null ? null : plain(c);
};
// ---------------------------------------------------------------------
const USER = "@me:example.org";
const OTHER = "@alice:example.org";
const OTHER2 = "@bob:example.org";

function ev(id, sender, ts, { notify = true, highlight = false, threadRootId = null, isThreadRoot = false } = {}) {
    return {
        getId: () => id,
        getSender: () => sender,
        getTs: () => ts,
        threadRootId,
        isThreadRoot,
        _push: { notify, tweaks: { highlight } },
    };
}

function makeRoom({
    roomId = "!room:example.org",
    events = [],
    receiptId = null,
    receiptTs = undefined,
    space = false,
    membership = "join",
    markedUnreadTypes = [],
    counts = { total: 0, highlight: 0 },
} = {}) {
    const room = {
        roomId,
        isSpaceRoom: () => space,
        getMyMembership: () => membership,
        getLiveTimeline: () => ({ getEvents: () => events }),
        getEventReadUpTo: () => receiptId,
        getReadReceiptForUserId: () =>
            receiptTs === undefined ? null : { eventId: receiptId, data: { ts: receiptTs } },
        getAccountData: (type) => (markedUnreadTypes.includes(type) ? { getContent: () => ({ unread: true }) } : null),
        _writes: [],
        getUnreadNotificationCount: (type) => counts[type] || 0,
        setUnreadNotificationCount(type, n) {
            room._writes.push([type, n]);
            counts[type] = n;
        },
    };
    return room;
}

function makeClient({ encryptedRoomIds = [] } = {}) {
    const encrypted = new Set(encryptedRoomIds);
    return {
        isRoomEncrypted: (roomId) => encrypted.has(roomId),
        getPushActionsForEvent: (e) => e._push || { notify: false, tweaks: {} },
        getUserId: () => USER,
    };
}

// 1. Unencrypted room: 3 notify events from others after the receipt -> 3.
//    A thread reply after the receipt must not be counted.
{
    const room = makeRoom({
        events: [
            ev("$e1", OTHER, 100),
            ev("$e2", OTHER, 110),
            ev("$e3", OTHER2, 120),
            ev("$e4", OTHER, 130),
            ev("$e5", OTHER2, 140, { threadRootId: "$e2" }), // thread reply: excluded
        ],
        receiptId: "$e1",
    });
    assert.deepStrictEqual(compute(room, makeClient()), { total: 3, highlight: 0 });
}

// 2. Own messages and non-notifying events are not counted.
{
    const room = makeRoom({
        events: [
            ev("$e1", OTHER, 100),
            ev("$e2", USER, 110), // own message
            ev("$e3", OTHER, 120, { notify: false }), // push rule says dont_notify
        ],
        receiptId: "$e1",
    });
    assert.deepStrictEqual(compute(room, makeClient()), { total: 0, highlight: 0 });
}

// 3. Highlights are counted separately and included in the total.
{
    const room = makeRoom({
        events: [
            ev("$e1", OTHER, 100),
            ev("$e2", OTHER, 110, { highlight: true }),
            ev("$e3", OTHER2, 120),
        ],
        receiptId: "$e1",
    });
    assert.deepStrictEqual(compute(room, makeClient()), { total: 2, highlight: 1 });
}

// 4. Encrypted rooms are never touched.
{
    const room = makeRoom({
        roomId: "!secret:example.org",
        events: [ev("$e1", OTHER, 100), ev("$e2", OTHER, 110)],
        receiptId: "$e1",
    });
    const client = makeClient({ encryptedRoomIds: ["!secret:example.org"] });
    assert.strictEqual(compute(room, client), null);
    assert.deepStrictEqual(plain(applyToRooms([room], client, USER)), []);
    assert.deepStrictEqual(plain(room._writes), [], "no writes to encrypted room");
}

// 5. Rooms marked unread manually are never touched (both event types).
for (const type of ["m.marked_unread", "com.famedly.marked_unread"]) {
    const room = makeRoom({
        events: [ev("$e1", OTHER, 100), ev("$e2", OTHER, 110)],
        receiptId: "$e1",
        markedUnreadTypes: [type],
    });
    const client = makeClient();
    assert.strictEqual(compute(room, client), null, `${type} must be respected`);
    applyToRooms([room], client, USER);
    assert.deepStrictEqual(plain(room._writes), [], `no writes for ${type}`);
}

// 6. Receipt at the latest event -> zero.
{
    const room = makeRoom({
        events: [ev("$e1", OTHER, 100), ev("$e2", OTHER, 110)],
        receiptId: "$e2",
    });
    assert.deepStrictEqual(compute(room, makeClient()), { total: 0, highlight: 0 });
}

// 7a. Receipt older than the loaded window, and the oldest loaded event is
//     provably newer than the receipt -> count all loaded qualifying events.
{
    const room = makeRoom({
        events: [ev("$e1", OTHER, 100), ev("$e2", OTHER2, 110), ev("$e3", OTHER, 120, { notify: false })],
        receiptId: "$scrolled-out",
        receiptTs: 50,
    });
    assert.deepStrictEqual(compute(room, makeClient()), { total: 2, highlight: 0 });
}

// 7b. Receipt not in the loaded window and its timestamp is unknown -> the
//     true count is unknowable, so counts stay unchanged (null).
{
    const room = makeRoom({
        events: [ev("$e1", OTHER, 100), ev("$e2", OTHER, 110)],
        receiptId: "$scrolled-out",
        receiptTs: undefined,
    });
    const client = makeClient();
    assert.strictEqual(compute(room, client), null);
    applyToRooms([room], client, USER);
    assert.deepStrictEqual(plain(room._writes), [], "no writes when the receipt position is unknowable");
}

// 8. Sweep over several rooms: two broken rooms get fixed, a healthy room is
//    left alone because its counts already match.
{
    const brokenA = makeRoom({
        roomId: "!a:example.org",
        events: [ev("$e1", OTHER, 100), ev("$e2", OTHER, 110), ev("$e3", OTHER2, 120)],
        receiptId: "$e1",
    });
    const brokenB = makeRoom({
        roomId: "!b:example.org",
        events: [ev("$e1", OTHER, 100), ev("$e2", OTHER2, 110, { highlight: true })],
        receiptId: "$e1",
    });
    const healthy = makeRoom({
        roomId: "!c:example.org",
        events: [ev("$e1", OTHER, 100), ev("$e2", OTHER, 110)],
        receiptId: "$e1",
        counts: { total: 1, highlight: 0 }, // server count already correct
    });
    const updated = applyToRooms([brokenA, brokenB, healthy], makeClient(), USER);
    assert.deepStrictEqual(plain(updated).sort(), ["!a:example.org", "!b:example.org"]);
    assert.deepStrictEqual(plain(brokenA._writes), [["total", 2]], "only the differing count is written");
    assert.deepStrictEqual(plain(brokenB._writes), [
        ["total", 1],
        ["highlight", 1],
    ]);
    assert.deepStrictEqual(plain(healthy._writes), [], "healthy room must not be rewritten");
}

// 9. stop() removes every listener the patch attached to the client.
{
    const attached = new Map();
    const fakeClient = {
        on(name, fn) {
            if (!attached.has(name)) attached.set(name, []);
            attached.get(name).push(fn);
        },
        off(name, fn) {
            if (attached.has(name)) attached.set(name, attached.get(name).filter((f) => f !== fn));
        },
        getRooms: () => [],
        getUserId: () => USER,
        getSyncState: () => "PREPARED",
        isRoomEncrypted: () => false,
        getPushActionsForEvent: () => ({ notify: false, tweaks: {} }),
    };
    sandbox.window.mxMatrixClientPeg = { safeGet: () => fakeClient };
    registered.def.start();
    assert.ok(attached.size >= 3, "patch should listen to timeline, receipt, membership and sync");
    for (const [name, fns] of attached) assert.ok(fns.length > 0, `listener attached for ${name}`);
    registered.def.stop();
    for (const [name, fns] of attached) assert.strictEqual(fns.length, 0, `listener removed for ${name}`);
    delete sandbox.window.mxMatrixClientPeg;
}

console.log("unencrypted-unread-counts self-check OK");
