// Local server: serves the static files and the WebSocket signaling endpoint.
// On Vercel, the static files are served by the CDN and api/ws.js handles /api/ws.

const http = require("http");
const fs = require("fs");
const path = require("path");
const { WebSocketServer } = require("ws");
const { attachSignaling } = require("./lib/signaling");
const { createStore } = require("./lib/store");
const { handleTurnCredentialsRequest } = require("./lib/turn");

const PORT = Number(process.env.PORT) || 3000;
const HOST = process.env.HOST || "127.0.0.1";

const MIME = {
    ".html": "text/html; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".svg": "image/svg+xml",
    ".ico": "image/x-icon",
};

const STATIC_FILES = new Set(["/index.html", "/style.css", "/script.js"]);

const server = http.createServer((req, res) => {
    const url = new URL(req.url, `http://${req.headers.host}`);

    if (url.pathname === "/") {
        res.writeHead(302, { Location: "/index.html" });
        res.end();
        return;
    }

    if (url.pathname === "/api/turn-credentials") {
        handleTurnCredentialsRequest(req, res);
        return;
    }

    if (!STATIC_FILES.has(url.pathname)) {
        res.writeHead(404, { "Content-Type": "text/plain" });
        res.end("Not found");
        return;
    }

    const filePath = path.join(__dirname, url.pathname);
    fs.readFile(filePath, (err, data) => {
        if (err) {
            res.writeHead(500, { "Content-Type": "text/plain" });
            res.end("Server error");
            return;
        }
        res.writeHead(200, {
            "Content-Type": MIME[path.extname(filePath)] || "application/octet-stream",
            "Cache-Control": "no-cache",
        });
        res.end(data);
    });
});

const wss = new WebSocketServer({ server, path: "/api/ws" });
attachSignaling(wss, createStore());

server.listen(PORT, HOST, () => {
    console.log(`PeerChat is running at http://${HOST}:${PORT}`);
});
