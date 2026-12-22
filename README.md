# PeerChat

A minimal one-to-one video call app that runs in the browser. Open the link and you are in the call. No sign-up, no rooms, no downloads.

**Live:** https://peerchat-we-learn2.vercel.app

---

## Table of Contents

- [Overview](#overview)
- [Features](#features)
- [How It Works](#how-it-works)
- [Tech Stack](#tech-stack)
- [Signaling Protocol](#signaling-protocol)
- [Connection Logic](#connection-logic)
- [NAT Traversal and TURN](#nat-traversal-and-turn)
- [Project Structure](#project-structure)
- [Run Locally](#run-locally)
- [Environment Variables](#environment-variables)
- [Deploy](#deploy)
- [Limits and Notes](#limits-and-notes)

---

## Overview

PeerChat is a peer-to-peer (P2P) video call built on **WebRTC**. Media (audio and video) flows directly between the two browsers. The server does not carry the media. It only relays small setup messages (signaling) and hands out short-lived relay credentials (TURN) so calls also work across strict networks.

There is one global call room (`main`) with exactly two seats:

1. The first person to open the link becomes the **caller** and waits.
2. The second person to open the link becomes the **callee** and triggers the handshake.
3. A third person sees *"This call already has 2 people"* and can retry.
4. When one person leaves, the seat frees up and the remaining person waits for the next one.

---

## Features

- One-click call: the page auto-joins on load.
- Real-time audio and video between two browsers.
- Works across different networks and mobile data (STUN + TURN fallback).
- Mute and stop-video controls.
- Clear status text (`Starting camera...`, `Connecting...`, `Connected`, etc.) and a **Try again** button on errors.
- Auto-reconnect of the signaling socket with exponential backoff.
- Two-person capacity per call with instant "full" feedback.
- Responsive Meet-style layout: side-by-side on desktop, stacked on screens under 700 px.
- Short-lived TURN credentials: secrets never reach the browser.

---

## How It Works

```mermaid
sequenceDiagram
    participant A as Caller (browser)
    participant S as Signaling Server (/api/ws)
    participant R as Redis Store
    participant B as Callee (browser)

    A->>S: WebSocket connect ?room=main&me=A
    S->>R: setMember(main, A, role=caller)
    S-->>A: joined { role: "caller" }

    B->>S: WebSocket connect ?room=main&me=B
    S->>R: setMember(main, B, role=callee)
    S-->>B: joined { role: "callee" }
    S->>R: pushInbox(main, A, peer-joined)
    R-->>A: peer-joined

    A->>S: offer (SDP)
    S->>R: pushInbox(main, B, offer)
    R-->>B: offer
    A->>S: ice candidates
    S->>R: pushInbox(main, B, ice)
    R-->>B: ice candidates

    B->>S: answer (SDP)
    S->>R: pushInbox(main, A, answer)
    R-->>A: answer

    Note over A,B: Direct P2P media (SRTP) over ICE

    B->>S: leave
    S->>R: removeMember(main, B)
    R-->>A: peer-left
```

1. **Open the page.** `script.js` asks for camera and microphone with `getUserMedia`, then opens a WebSocket to `/api/ws?room=main&me=<id>`.
2. **Roles.** The server stores each member in the shared store. The first member is `caller`, the second is `callee`. The store is shared, so the two sockets can live on different server instances.
3. **Handshake.** When the callee joins, the server sends `peer-joined` to the caller. The caller creates an `RTCPeerConnection`, makes an SDP **offer**, and sends it. ICE candidates follow. The callee answers with an SDP **answer** and its own ICE candidates.
4. **Media.** Browsers exchange ICE candidates to find a direct path. When a path exists, encrypted audio and video stream directly between the two browsers.
5. **Presence.** Each connected socket writes a heartbeat timestamp to the store every 2 s. The server polls the store every 300 ms and relays queued messages. A member with no fresh heartbeat for 10 s is treated as gone, and the peer gets `peer-left`.

---

## Tech Stack

| Layer | Technology | Purpose |
|---|---|---|
| Frontend | Vanilla HTML, CSS, JavaScript | Call UI and WebRTC client |
| Media | WebRTC (`RTCPeerConnection`, `getUserMedia`) | Direct P2P audio and video |
| Signaling | WebSocket (`ws` library) | Relays SDP and ICE messages |
| Shared state | Redis (`redis` client or Upstash REST) | Members, inboxes and presence across instances |
| TURN | Turnix hosted TURN, or self-hosted coturn | Relay fallback for strict NATs and firewalls |
| Hosting | Vercel (static site + serverless functions) | CDN delivery and `/api/*` functions |
| Local dev | Node.js HTTP server (`server.js`) | Serves static files and the same APIs locally |

No frontend framework and no build step. The browser loads `index.html`, `style.css` and `script.js` directly.

---

## Signaling Protocol

All signaling runs over one WebSocket: `/api/ws?room=<room>&me=<memberId>`.

### Client to server

| Type | Payload | Meaning |
|---|---|---|
| `offer` | `sdp` | Caller's SDP offer |
| `answer` | `sdp` | Callee's SDP answer |
| `ice` | `candidate` | An ICE candidate |
| `leave` | none | The client is leaving the call |

### Server to client

| Type | Payload | Meaning |
|---|---|---|
| `joined` | `role`, `room`, `rejoined` | Join accepted; role is `caller` or `callee` |
| `peer-joined` | none | The other person joined; start the offer |
| `peer-left` | none | The other person left or timed out |
| `full` | none | Both seats are taken |
| `error` | `message` | Bad input or server failure |

Offer, answer and ICE messages are relayed to the other member as-is through a per-member queue in the store. They never touch the server's memory after being queued, so any function instance can pick them up.

### REST endpoint

`GET /api/turn-credentials` returns `{ "iceServers": [...] }` with `Cache-Control: no-store`. Non-GET requests get `405`.

---

## Connection Logic

These details keep the call stable when networks are slow or messy:

- **Message order is preserved.** Both the server (`conn.queue` in `lib/signaling.js`) and the client (`signalQueue` in `script.js`) handle messages one at a time, in arrival order. This ensures an `offer` is always processed before the `ice` candidates that follow it.
- **Early ICE candidates are queued.** If a candidate arrives before the remote SDP is set, the client stores it in `pendingCandidates` and flushes it after `setRemoteDescription`. The list survives a new `RTCPeerConnection`.
- **Shared store, not local memory.** On Vercel, two users can reach different function instances. Members, inboxes and heartbeats go through Redis (Upstash REST or `REDIS_URL`). With `ws`, messages are pushed to the peer's inbox and popped by the server's poll loop.
- **Presence grace period.** Heartbeats run every 2 s and stale members expire after 10 s. A short network drop does not kick the person out. A closed tab frees the seat quickly.
- **Rejoin support.** A reconnecting client sends the same member id. The server returns its existing role with `rejoined: true` instead of issuing a new one.
- **Signaling reconnect.** If the socket closes unexpectedly, the client reconnects with exponential backoff (500 ms up to 5 s).
- **TURN credentials are fetched per connection.** Before each `RTCPeerConnection` is created, the client loads `/api/turn-credentials` with a 5 s timeout. If the request fails, it falls back to public STUN.
- **Failure is visible.** If the connection state becomes `failed`, or the room is full, the UI shows a clear message and the **Try again** button, which reloads the page.

---

## NAT Traversal and TURN

Most home and mobile networks can connect directly with STUN. Some symmetric NATs and corporate firewalls block P2P, so PeerChat adds a relay option in this priority order:

1. **Self-hosted coturn** (`TURN_SECRET` + `TURN_DOMAIN`). The server generates time-limited credentials with the standard coturn REST API scheme:
   - `username = "<unix_expiry>:user"` (12 hours)
   - `credential = base64(HMAC-SHA1(secret, username))`
   - The secret never leaves the server.
2. **Turnix hosted TURN** (`TURNIX_API_TOKEN`). The server calls the Turnix API with a 12-hour TTL and forwards the user's IP via `X-TURN-CLIENT-IP` so Turnix can choose the nearest region. The API token stays on the server.
3. **Public STUN fallback** (`stun:stun.l.google.com:19302`) when no provider is configured or the provider call fails.

The client receives only the `iceServers` list plus short-lived credentials. Nothing secret is ever sent to the browser.

`setup-turn.sh` is an optional helper to install coturn, certbot (TLS) and firewall rules on a Linux VPS.

---

## Project Structure

```
peerchat/
├── index.html               # Call-only page: two video tiles, status, controls
├── style.css                # Meet-style layout and responsive rules
├── script.js                # WebRTC client, signaling, UI logic
├── server.js                # Local Node server: static files + APIs
├── api/
│   ├── ws.js                # Vercel function: WebSocket signaling
│   └── turn-credentials.js  # Vercel function: GET /api/turn-credentials
├── lib/
│   ├── signaling.js         # Shared signaling relay (rooms, presence, inbox)
│   ├── store.js             # Shared state: memory / Redis / Upstash REST
│   └── turn.js              # TURN credentials: coturn HMAC, Turnix, fallback
├── setup-turn.sh            # Optional self-hosted coturn setup script
├── vercel.json              # Function config (maxDuration for /api/ws)
└── .env.example             # Environment variable template
```

---

## Run Locally

Requirements: Node.js 18+ and a modern browser.

```bash
npm install
npm start
```

Open http://127.0.0.1:3000 in two browser tabs or two devices on the same network (set `HOST=0.0.0.0` to allow LAN access). Locally, the memory store is used when no Redis env var is set. Without a TURN provider, the app uses public STUN only.

Optional: copy `.env.example` to `.env.local` (or export the variables) to add Redis and TURN.

---

## Environment Variables

| Variable | Required | Description |
|---|---|---|
| `REDIS_URL` | On Vercel (shared state) | Redis connection URL. Set by the Redis integration on Vercel. |
| `UPSTASH_REDIS_REST_URL` / `KV_REST_API_URL` | Alternative | Upstash Redis REST endpoint |
| `UPSTASH_REDIS_REST_TOKEN` / `KV_REST_API_TOKEN` | Alternative | Upstash Redis REST token |
| `TURNIX_API_TOKEN` | For hosted TURN | Turnix API token (server-side only) |
| `TURN_DOMAIN` | For self-hosted TURN | Domain of your coturn server |
| `TURN_SERVER_IP` | Optional | VPS IP used by `setup-turn.sh` |
| `TURN_SECRET` | For self-hosted TURN | Shared secret; must match coturn `static-auth-secret` |

Store selection order: Upstash REST (`KV_REST_API_*` / `UPSTASH_REDIS_REST_*`) → `REDIS_URL` → in-memory (local only).

---

## Deploy

The repo is set up for **Vercel**:

1. Import the repository into Vercel.
2. Add a Redis integration (for example Redis Cloud or Upstash) so `REDIS_URL` is set in Production and Preview.
3. Add `TURNIX_API_TOKEN` in Production (or `TURN_SECRET` + `TURN_DOMAIN` for your own coturn).
4. Deploy. Static files go to the CDN, `api/ws.js` handles WebSocket upgrades, and `api/turn-credentials.js` serves ICE credentials.

`vercel.json` sets `maxDuration: 300` for `api/ws.js` because WebSocket functions must stay alive during the call.

> On Vercel, the app must run on a plan that allows WebSocket functions and a long function duration. Without a shared Redis store, both users must reach the same function instance for signaling to work.

---

## Limits and Notes

- **Two people per call.** One global call (`main`). Extra visitors get a "call is full" message.
- **No login or authentication.** Anyone with the link can take a free seat. The member id is a random UUID per page load.
- **TURN bandwidth.** Turnix free plan includes 10 GB of relayed traffic per month. Direct P2P calls do not use it.
- **Camera permissions.** The browser needs permission to use the camera and microphone. On HTTP (not localhost) browsers block `getUserMedia`, so use HTTPS in production.
- **No call recording.** Media is encrypted in transit by WebRTC (DTLS-SRTP) and never stored.
