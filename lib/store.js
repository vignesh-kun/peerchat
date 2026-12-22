// Shared state for signaling rooms.
// - createMemoryStore(): single process only (local dev, or a single Vercel instance).
// - createUpstashStore(): Upstash Redis over REST (works across Vercel instances).
// - createRedisStore(): any Redis reachable by URL (REDIS_URL, e.g. Redis Cloud from the Vercel Marketplace).
// - createStore(): picks the store from env vars: Upstash REST, then REDIS_URL, else memory.

const { createClient } = require("redis");

const KEY_TTL_SECONDS = 3600;

function membersKey(room) {
    return `pc:${room}:members`;
}

function inboxKey(room, memberId) {
    return `pc:${room}:inbox:${memberId}`;
}

function parseHash(flat) {
    const out = {};
    if (Array.isArray(flat)) {
        for (let i = 0; i + 1 < flat.length; i += 2) {
            try {
                out[flat[i]] = JSON.parse(flat[i + 1]);
            } catch {
                // ignore bad entry
            }
        }
    }
    return out;
}

function createMemoryStore() {
    const rooms = new Map(); // room -> Map(memberId -> { role, ts })
    const inboxes = new Map(); // "room|memberId" -> string[]

    return {
        async getMembers(room) {
            const map = rooms.get(room);
            if (!map) {
                return {};
            }
            const out = {};
            for (const [id, data] of map) {
                out[id] = { ...data };
            }
            return out;
        },
        async setMember(room, memberId, data) {
            if (!rooms.has(room)) {
                rooms.set(room, new Map());
            }
            rooms.get(room).set(memberId, { ...data });
        },
        async removeMember(room, memberId) {
            const map = rooms.get(room);
            if (!map) {
                return;
            }
            map.delete(memberId);
            if (map.size === 0) {
                rooms.delete(room);
            }
        },
        async pushInbox(room, memberId, message) {
            const key = `${room}|${memberId}`;
            if (!inboxes.has(key)) {
                inboxes.set(key, []);
            }
            inboxes.get(key).push(JSON.stringify(message));
        },
        async poll(requests) {
            return requests.map((req) => {
                if (req.kind === "members") {
                    const map = rooms.get(req.room);
                    if (!map) {
                        return {};
                    }
                    const out = {};
                    for (const [id, data] of map) {
                        out[id] = { ...data };
                    }
                    return out;
                }
                const list = inboxes.get(`${req.room}|${req.memberId}`);
                if (!list || list.length === 0) {
                    return [];
                }
                const items = list.splice(0, 50);
                return items
                    .map((item) => {
                        try {
                            return JSON.parse(item);
                        } catch {
                            return null;
                        }
                    })
                    .filter(Boolean);
            });
        },
    };
}

function parseHashObject(obj) {
    const out = {};
    if (!obj) {
        return out;
    }
    for (const key of Object.keys(obj)) {
        try {
            out[key] = JSON.parse(obj[key]);
        } catch {
            // ignore bad entry
        }
    }
    return out;
}

function parseInbox(items) {
    if (!Array.isArray(items)) {
        return [];
    }
    return items
        .map((item) => {
            try {
                return JSON.parse(item);
            } catch {
                return null;
            }
        })
        .filter(Boolean);
}

function createRedisStore(url, options = {}) {
    const create = options.createClient || createClient;

    async function getClient() {
        const state = globalThis.__peerchatRedis;
        if (state && state.url === url && state.promise) {
            return state.promise;
        }
        const client = create({ url });
        client.on("error", (err) => {
            console.error("[peerchat] Redis error:", err && err.message);
        });
        const promise = client.connect().catch((err) => {
            if (globalThis.__peerchatRedis && globalThis.__peerchatRedis.promise === promise) {
                globalThis.__peerchatRedis = null;
            }
            throw err;
        });
        globalThis.__peerchatRedis = { url, promise };
        return promise;
    }

    return {
        async getMembers(room) {
            const client = await getClient();
            const flat = await client.hGetAll(membersKey(room));
            return parseHashObject(flat);
        },
        async setMember(room, memberId, data) {
            const client = await getClient();
            const key = membersKey(room);
            await client.hSet(key, { [memberId]: JSON.stringify(data) });
            await client.expire(key, KEY_TTL_SECONDS);
        },
        async removeMember(room, memberId) {
            const client = await getClient();
            await client.hDel(membersKey(room), memberId);
        },
        async pushInbox(room, memberId, message) {
            const client = await getClient();
            const key = inboxKey(room, memberId);
            await client.rPush(key, JSON.stringify(message));
            await client.expire(key, KEY_TTL_SECONDS);
        },
        async poll(requests) {
            if (requests.length === 0) {
                return [];
            }
            const client = await getClient();
            return Promise.all(
                requests.map(async (req) => {
                    if (req.kind === "members") {
                        const flat = await client.hGetAll(membersKey(req.room));
                        return parseHashObject(flat);
                    }
                    const items = await client.lPopCount(inboxKey(req.room, req.memberId), 50);
                    return parseInbox(items);
                })
            );
        },
    };
}

function createUpstashStore(url, token) {
    const endpoint = url.replace(/\/+$/, "") + "/pipeline";

    async function pipeline(commands) {
        const response = await fetch(endpoint, {
            method: "POST",
            headers: {
                Authorization: `Bearer ${token}`,
                "Content-Type": "application/json",
            },
            body: JSON.stringify(commands),
        });
        if (!response.ok) {
            throw new Error(`Upstash request failed with status ${response.status}`);
        }
        const data = await response.json();
        if (!Array.isArray(data)) {
            throw new Error("Upstash returned an unexpected response");
        }
        return data.map((item) => (item && !item.error ? item.result : null));
    }

    return {
        async getMembers(room) {
            const [flat] = await pipeline([["HGETALL", membersKey(room)]]);
            return parseHash(flat);
        },
        async setMember(room, memberId, data) {
            const key = membersKey(room);
            await pipeline([
                ["HSET", key, memberId, JSON.stringify(data)],
                ["EXPIRE", key, KEY_TTL_SECONDS],
            ]);
        },
        async removeMember(room, memberId) {
            await pipeline([["HDEL", membersKey(room), memberId]]);
        },
        async pushInbox(room, memberId, message) {
            const key = inboxKey(room, memberId);
            await pipeline([
                ["RPUSH", key, JSON.stringify(message)],
                ["EXPIRE", key, KEY_TTL_SECONDS],
            ]);
        },
        async poll(requests) {
            if (requests.length === 0) {
                return [];
            }
            const commands = requests.map((req) =>
                req.kind === "members"
                    ? ["HGETALL", membersKey(req.room)]
                    : ["LPOP", inboxKey(req.room, req.memberId), 50]
            );
            const results = await pipeline(commands);
            return requests.map((req, index) => {
                const result = results[index];
                if (req.kind === "members") {
                    return parseHash(result);
                }
                if (!Array.isArray(result)) {
                    return [];
                }
                return result
                    .map((item) => {
                        try {
                            return JSON.parse(item);
                        } catch {
                            return null;
                        }
                    })
                    .filter(Boolean);
            });
        },
    };
}

function createStore() {
    const restUrl = process.env.UPSTASH_REDIS_REST_URL || process.env.KV_REST_API_URL;
    const restToken = process.env.UPSTASH_REDIS_REST_TOKEN || process.env.KV_REST_API_TOKEN;
    if (restUrl && restToken) {
        return createUpstashStore(restUrl, restToken);
    }
    const redisUrl = process.env.REDIS_URL;
    if (redisUrl) {
        return createRedisStore(redisUrl);
    }
    if (process.env.VERCEL) {
        console.warn(
            "[peerchat] No Redis env vars found (REDIS_URL or KV_REST_API_URL/KV_REST_API_TOKEN). " +
                "Signaling only works when both people hit the same function instance."
        );
    }
    return createMemoryStore();
}

module.exports = { createStore, createMemoryStore, createUpstashStore, createRedisStore };
