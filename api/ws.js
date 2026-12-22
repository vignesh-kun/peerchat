// Vercel Function: WebSocket signaling endpoint at /api/ws
// Exporting an http.Server lets Vercel upgrade requests to WebSocket connections.

const http = require("http");
const { WebSocketServer } = require("ws");
const { attachSignaling } = require("../lib/signaling");
const { createStore } = require("../lib/store");

const server = http.createServer((req, res) => {
    res.writeHead(426, { "Content-Type": "text/plain" });
    res.end("This endpoint only accepts WebSocket connections.");
});

const wss = new WebSocketServer({ server });
attachSignaling(wss, createStore());

module.exports = server;
