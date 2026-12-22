// WebRTC signaling relay shared by the local server and the Vercel function.
// Each room holds 2 members. Messages go through the store, so two sockets on
// different instances still talk to each other (when the store is shared).
//
// Client connects to /api/ws?room=<code>&me=<memberId>
// Server -> client: joined, peer-joined, peer-left, full, error, plus relayed offer/answer/ice
// Client -> server: offer, answer, ice, leave

const ROOM_RE = /^[A-Za-z0-9_-]{1,32}$/;
const MEMBER_RE = /^[A-Za-z0-9_-]{1,64}$/;

function attachSignaling(wss, store, options = {}) {
    const graceMs = options.graceMs || 10000; // a member without a fresh heartbeat is gone
    const heartbeatMs = options.heartbeatMs || 2000;
    const pollMs = options.pollMs || 300;

    const local = new Map(); // ws -> conn { room, me, role, joined, leaving, knownPeers }
    let heartbeatTimer = null;
    let pollTimer = null;
    let polling = false;

    function send(ws, message) {
        if (ws.readyState === ws.OPEN) {
            ws.send(JSON.stringify(message));
        }
    }

    function startTimers() {
        if (!heartbeatTimer) {
            heartbeatTimer = setInterval(() => {
                heartbeat().catch((err) => console.error("[peerchat] heartbeat failed:", err.message));
            }, heartbeatMs);
        }
        if (!pollTimer) {
            pollTimer = setInterval(() => {
                poll().catch((err) => console.error("[peerchat] poll failed:", err.message));
            }, pollMs);
        }
    }

    function stopTimersIfIdle() {
        if (local.size > 0) {
            return;
        }
        if (heartbeatTimer) {
            clearInterval(heartbeatTimer);
            heartbeatTimer = null;
        }
        if (pollTimer) {
            clearInterval(pollTimer);
            pollTimer = null;
        }
    }

    async function heartbeat() {
        const tasks = [];
        for (const conn of local.values()) {
            if (conn.joined && conn.role && !conn.leaving) {
                tasks.push(
                    store
                        .setMember(conn.room, conn.me, { role: conn.role, ts: Date.now() })
                        .catch(() => {})
                );
            }
        }
        await Promise.all(tasks);
    }

    async function poll() {
        if (polling) {
            return;
        }
        polling = true;
        try {
            const entries = [];
            for (const [ws, conn] of local) {
                if (conn.joined && !conn.leaving) {
                    entries.push([ws, conn]);
                }
            }
            if (entries.length === 0) {
                return;
            }

            const requests = [];
            const seenRooms = new Set();
            for (const [, conn] of entries) {
                if (!seenRooms.has(conn.room)) {
                    seenRooms.add(conn.room);
                    requests.push({ kind: "members", room: conn.room });
                }
                requests.push({ kind: "inbox", room: conn.room, memberId: conn.me });
            }

            const results = await store.poll(requests);
            const now = Date.now();
            const membersByRoom = new Map();
            const inboxByKey = new Map();
            const staleRemovals = [];

            requests.forEach((req, index) => {
                if (req.kind === "members") {
                    const members = results[index] || {};
                    membersByRoom.set(req.room, members);
                    for (const id of Object.keys(members)) {
                        if (now - members[id].ts > graceMs) {
                            staleRemovals.push(store.removeMember(req.room, id).catch(() => {}));
                        }
                    }
                } else {
                    inboxByKey.set(`${req.room}|${req.memberId}`, results[index] || []);
                }
            });

            for (const [ws, conn] of entries) {
                const members = membersByRoom.get(conn.room) || {};
                const freshOthers = Object.keys(members).filter(
                    (id) => id !== conn.me && now - members[id].ts <= graceMs
                );

                for (const peerId of conn.knownPeers) {
                    if (!freshOthers.includes(peerId)) {
                        send(ws, { type: "peer-left" });
                    }
                }
                conn.knownPeers = new Set(freshOthers);

                const inbox = inboxByKey.get(`${conn.room}|${conn.me}`) || [];
                for (const message of inbox) {
                    send(ws, message);
                }
            }

            if (staleRemovals.length) {
                await Promise.all(staleRemovals);
            }
        } finally {
            polling = false;
        }
    }

    async function join(ws, conn) {
        const now = Date.now();
        const members = await store.getMembers(conn.room);

        // Drop members whose heartbeat is old.
        for (const id of Object.keys(members)) {
            if (now - members[id].ts > graceMs) {
                delete members[id];
                await store.removeMember(conn.room, id).catch(() => {});
            }
        }

        const others = Object.keys(members).filter((id) => id !== conn.me);
        const existing = members[conn.me];

        let role;
        let rejoined = false;
        if (existing && (existing.role === "caller" || existing.role === "callee")) {
            role = existing.role;
            rejoined = true;
        } else {
            if (others.length >= 2) {
                send(ws, { type: "full" });
                ws.close();
                return;
            }
            role = others.length === 0 ? "caller" : "callee";
            await store.setMember(conn.room, conn.me, { role, ts: Date.now() });
        }

        conn.role = role;
        conn.joined = true;
        conn.knownPeers = new Set(others);

        send(ws, { type: "joined", role, room: conn.room, rejoined });

        // A new second person joined: tell the caller to start the offer.
        if (!rejoined && role === "callee") {
            for (const id of others) {
                await store.pushInbox(conn.room, id, { type: "peer-joined" }).catch(() => {});
            }
        }
    }

    async function handleClientMessage(ws, conn, raw) {
        let message;
        try {
            message = JSON.parse(raw.toString());
        } catch {
            return;
        }
        if (!message || typeof message.type !== "string") {
            return;
        }

        if (message.type === "leave") {
            if (conn.leaving) {
                return;
            }
            conn.leaving = true;
            conn.joined = false;
            try {
                await store.removeMember(conn.room, conn.me);
            } catch (err) {
                console.error("[peerchat] leave failed:", err.message);
            }
            ws.close();
            return;
        }

        if (!conn.joined || conn.leaving) {
            return;
        }
        if (message.type !== "offer" && message.type !== "answer" && message.type !== "ice") {
            return;
        }

        try {
            const members = await store.getMembers(conn.room);
            const now = Date.now();
            const others = Object.keys(members).filter(
                (id) => id !== conn.me && members[id] && now - members[id].ts <= graceMs
            );
            for (const id of others) {
                await store.pushInbox(conn.room, id, message);
            }
        } catch (err) {
            console.error("[peerchat] relay failed:", err.message);
        }
    }

    wss.on("connection", (ws, req) => {
        let url;
        try {
            url = new URL(req.url, "http://localhost");
        } catch {
            ws.close();
            return;
        }
        const room = url.searchParams.get("room") || "";
        const me = url.searchParams.get("me") || "";

        if (!ROOM_RE.test(room) || !MEMBER_RE.test(me)) {
            send(ws, { type: "error", message: "Invalid room or client id." });
            ws.close();
            return;
        }

        const conn = {
            room,
            me,
            role: null,
            joined: false,
            leaving: false,
            knownPeers: new Set(),
            queue: Promise.resolve(),
        };
        local.set(ws, conn);
        startTimers();

        // Handle messages from one socket in order, so an offer always reaches
        // the peer before the ICE candidates that follow it.
        ws.on("message", (raw) => {
            conn.queue = conn.queue
                .then(() => handleClientMessage(ws, conn, raw))
                .catch((err) => console.error("[peerchat] message failed:", err.message));
        });

        ws.on("close", () => {
            local.delete(ws);
            stopTimersIfIdle();
        });

        ws.on("error", () => {});

        join(ws, conn).catch((err) => {
            console.error("[peerchat] join failed:", err.message);
            send(ws, { type: "error", message: "Server error." });
            ws.close();
        });
    });
}

module.exports = { attachSignaling };
