// Short-lived TURN credentials for the browser.
//
// Providers (first one configured wins):
// 1. Self-hosted coturn: TURN_SECRET + TURN_DOMAIN (HMAC-SHA1 REST API credentials).
//    TURN_SECRET must match static-auth-secret in /etc/turnserver.conf.
// 2. Turnix hosted TURN: TURNIX_API_TOKEN (free plan, 10 GB/month).
//    The token stays on the server; the browser only receives time-limited credentials.
// Without any provider, the endpoint returns public STUN only.

const crypto = require("crypto");

const FALLBACK_ICE_SERVERS = [{ urls: "stun:stun.l.google.com:19302" }];
const CREDENTIAL_TTL_SECONDS = 12 * 60 * 60; // 12 hours
const TURNIX_API_URL = "https://turnix.io/api/v1/credentials/ice";
const TURNIX_TIMEOUT_MS = 10000;

function buildIceServers(secret, domain, nowSeconds = Math.floor(Date.now() / 1000)) {
    const host = domain.trim();
    const username = `${nowSeconds + CREDENTIAL_TTL_SECONDS}:user`;
    const credential = crypto.createHmac("sha1", secret).update(username).digest("base64");

    return [
        { urls: `stun:${host}:3478` },
        {
            urls: [
                `turn:${host}:3478?transport=udp`,
                `turn:${host}:3478?transport=tcp`,
                `turns:${host}:5349?transport=tcp`,
            ],
            username,
            credential,
        },
    ];
}

function getTurnIceServers() {
    const secret = process.env.TURN_SECRET || "";
    const domain = process.env.TURN_DOMAIN || "";
    if (!secret || !domain) {
        return null;
    }
    return buildIceServers(secret, domain);
}

function getClientIp(req) {
    if (!req) {
        return "";
    }
    const forwarded = req.headers && req.headers["x-forwarded-for"];
    let ip = Array.isArray(forwarded) ? forwarded[0] : forwarded || "";
    ip = ip.split(",")[0].trim();
    if (!ip && req.socket && req.socket.remoteAddress) {
        ip = req.socket.remoteAddress;
    }
    ip = ip.replace(/^::ffff:/, "");
    return /^[0-9a-fA-F:.]+$/.test(ip) ? ip : "";
}

async function fetchTurnixIceServers(token, clientIp) {
    const headers = {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
    };
    if (clientIp) {
        headers["X-TURN-CLIENT-IP"] = clientIp;
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), TURNIX_TIMEOUT_MS);
    try {
        const response = await fetch(TURNIX_API_URL, {
            method: "POST",
            headers,
            body: JSON.stringify({ ttl: CREDENTIAL_TTL_SECONDS }),
            signal: controller.signal,
        });
        if (!response.ok) {
            throw new Error(`Turnix returned status ${response.status}`);
        }
        const data = await response.json();
        const servers = data && Array.isArray(data.iceServers) ? data.iceServers : [];
        if (servers.length === 0) {
            throw new Error("Turnix returned no ICE servers");
        }
        return servers;
    } finally {
        clearTimeout(timer);
    }
}

async function handleTurnCredentialsRequest(req, res) {
    if (req.method && req.method !== "GET" && req.method !== "HEAD") {
        res.writeHead(405, { "Content-Type": "text/plain" });
        res.end("Method not allowed");
        return;
    }

    let iceServers = null;
    try {
        iceServers = getTurnIceServers();
        if (!iceServers) {
            const token = process.env.TURNIX_API_TOKEN || "";
            if (token) {
                iceServers = await fetchTurnixIceServers(token, getClientIp(req));
            }
        }
    } catch (err) {
        console.error("[peerchat] Could not get TURN credentials:", err.message);
        iceServers = null;
    }

    if (!iceServers) {
        if (!process.env.TURN_SECRET && !process.env.TURNIX_API_TOKEN) {
            console.warn("[peerchat] No TURN provider is configured. Returning STUN only.");
        }
        iceServers = FALLBACK_ICE_SERVERS;
    }

    res.writeHead(200, {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "no-store",
    });
    res.end(JSON.stringify({ iceServers }));
}

module.exports = {
    buildIceServers,
    getTurnIceServers,
    fetchTurnixIceServers,
    handleTurnCredentialsRequest,
    FALLBACK_ICE_SERVERS,
};
