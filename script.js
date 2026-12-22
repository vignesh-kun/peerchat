const videoElements = {
    user1: document.getElementById("user-1"),
    user2: document.getElementById("user-2"),
};

const lobby = document.getElementById("lobby");
const callView = document.getElementById("call");
const roomInput = document.getElementById("room-input");
const lobbyError = document.getElementById("lobby-error");
const statusEl = document.getElementById("status");
const roomCodeEl = document.getElementById("room-code");
const muteBtn = document.getElementById("mute-btn");
const camBtn = document.getElementById("cam-btn");

let iceServers = [{ urls: "stun:stun.l.google.com:19302" }];

async function loadIceServers() {
    try {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 5000);
        const response = await fetch("/api/turn-credentials", { signal: controller.signal });
        clearTimeout(timer);
        if (!response.ok) {
            return;
        }
        const data = await response.json();
        if (data && Array.isArray(data.iceServers) && data.iceServers.length > 0) {
            iceServers = data.iceServers;
        }
    } catch (err) {
        console.warn("Could not load TURN credentials. Using public STUN only.", err);
    }
}

let localStream = null;
let ws = null;
let pc = null;
let roomId = null;
let memberId = null;
let role = null;
let pendingCandidates = [];
let leaving = false;
let reconnectTimer = null;
let reconnectDelay = 500;

function setStatus(text) {
    statusEl.textContent = text;
}

function showLobbyError(text) {
    lobbyError.textContent = text;
}

function generateRoomCode() {
    const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
    let code = "";
    for (let i = 0; i < 6; i++) {
        code += chars[Math.floor(Math.random() * chars.length)];
    }
    return code;
}

function generateMemberId() {
    if (window.crypto && typeof window.crypto.randomUUID === "function") {
        return window.crypto.randomUUID();
    }
    return "m" + Date.now().toString(36) + Math.random().toString(36).slice(2, 10);
}

async function ensureLocalStream() {
    if (localStream) {
        return true;
    }
    try {
        localStream = await navigator.mediaDevices.getUserMedia({
            video: true,
            audio: true,
        });
        videoElements.user1.srcObject = localStream;
        await videoElements.user1.play().catch(() => {});
        return true;
    } catch (err) {
        console.error("Could not get camera and microphone:", err);
        if (err && (err.name === "NotAllowedError" || err.name === "SecurityError")) {
            showLobbyError("Camera and microphone access was blocked. Allow it in the browser and try again.");
        } else if (err && err.name === "NotFoundError") {
            showLobbyError("No camera or microphone was found.");
        } else {
            showLobbyError("Could not open the camera and microphone.");
        }
        return false;
    }
}

function wsSend(message) {
    if (ws && ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify(message));
    }
}

function socketUrl() {
    const protocol = location.protocol === "https:" ? "wss:" : "ws:";
    return `${protocol}//${location.host}/api/ws?room=${encodeURIComponent(roomId)}&me=${encodeURIComponent(memberId)}`;
}

function connectSocket() {
    const socket = new WebSocket(socketUrl());
    ws = socket;

    socket.addEventListener("open", () => {
        if (socket !== ws) {
            return;
        }
        reconnectDelay = 500;
    });

    socket.addEventListener("message", (event) => {
        if (socket !== ws) {
            return;
        }
        let message;
        try {
            message = JSON.parse(event.data);
        } catch {
            return;
        }
        handleSignal(message);
    });

    socket.addEventListener("close", () => {
        if (socket !== ws) {
            return;
        }
        ws = null;
        if (leaving || !roomId) {
            return;
        }
        setStatus("Reconnecting...");
        scheduleReconnect();
    });
}

function scheduleReconnect() {
    if (reconnectTimer) {
        return;
    }
    const delay = reconnectDelay;
    reconnectDelay = Math.min(reconnectDelay * 2, 5000);
    reconnectTimer = setTimeout(() => {
        reconnectTimer = null;
        if (!leaving && roomId && !ws) {
            connectSocket();
        }
    }, delay);
}

async function startCall(code) {
    showLobbyError("");
    if (!(await ensureLocalStream())) {
        return;
    }

    leaving = false;
    roomId = code;
    role = null;
    memberId = generateMemberId();
    pendingCandidates = [];
    reconnectDelay = 500;
    if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
    }

    connectSocket();
}

async function handleSignal(message) {
    switch (message.type) {
        case "joined": {
            role = message.role;
            lobby.hidden = true;
            callView.hidden = false;
            roomCodeEl.textContent = roomId;
            if (!message.rejoined) {
                resetControlButtons();
            }
            if (message.rejoined) {
                if (pc && (pc.connectionState === "connected" || pc.connectionState === "completed")) {
                    setStatus("Connected");
                } else {
                    setStatus(role === "caller" ? "Waiting for the other person to join..." : "Connecting...");
                }
            } else {
                setStatus(role === "caller" ? "Waiting for the other person to join..." : "Joining call...");
            }
            break;
        }
        case "peer-joined": {
            setStatus("Other person joined. Connecting...");
            await createPeerConnection();
            const offer = await pc.createOffer();
            await pc.setLocalDescription(offer);
            wsSend({ type: "offer", sdp: pc.localDescription });
            break;
        }
        case "offer": {
            await createPeerConnection();
            await pc.setRemoteDescription(new RTCSessionDescription(message.sdp));
            await flushCandidates();
            const answer = await pc.createAnswer();
            await pc.setLocalDescription(answer);
            wsSend({ type: "answer", sdp: pc.localDescription });
            break;
        }
        case "answer": {
            if (!pc) {
                return;
            }
            await pc.setRemoteDescription(new RTCSessionDescription(message.sdp));
            await flushCandidates();
            break;
        }
        case "ice": {
            if (!message.candidate) {
                return;
            }
            if (pc && pc.remoteDescription) {
                await pc.addIceCandidate(new RTCIceCandidate(message.candidate)).catch(() => {});
            } else {
                pendingCandidates.push(message.candidate);
            }
            break;
        }
        case "peer-left": {
            closePeerConnection();
            role = "caller";
            setStatus("The other person left. Waiting for someone to join...");
            break;
        }
        case "full": {
            resetToLobby("This room is full. Only 2 people can join.");
            break;
        }
        case "error": {
            resetToLobby(message.message || "Something went wrong.");
            break;
        }
    }
}

async function createPeerConnection() {
    closePeerConnection();
    await loadIceServers();

    pc = new RTCPeerConnection({ iceServers });

    localStream.getTracks().forEach((track) => {
        pc.addTrack(track, localStream);
    });

    pc.addEventListener("icecandidate", (event) => {
        if (event.candidate) {
            wsSend({ type: "ice", candidate: event.candidate });
        }
    });

    pc.addEventListener("track", (event) => {
        const stream = event.streams[0] || new MediaStream([event.track]);
        videoElements.user2.srcObject = stream;
        videoElements.user2.play().catch(() => {});
    });

    pc.addEventListener("connectionstatechange", () => {
        if (!pc) {
            return;
        }
        if (pc.connectionState === "connected") {
            setStatus("Connected");
        } else if (pc.connectionState === "disconnected") {
            setStatus("Reconnecting...");
        } else if (pc.connectionState === "failed") {
            setStatus("Connection failed.");
        }
    });
}

async function flushCandidates() {
    const queued = pendingCandidates;
    pendingCandidates = [];
    for (const candidate of queued) {
        await pc.addIceCandidate(new RTCIceCandidate(candidate)).catch(() => {});
    }
}

function closePeerConnection() {
    if (pc) {
        pc.onicecandidate = null;
        pc.ontrack = null;
        pc.onconnectionstatechange = null;
        pc.close();
        pc = null;
    }
    videoElements.user2.srcObject = null;
    pendingCandidates = [];
}

function resetControlButtons() {
    muteBtn.textContent = "Mute";
    muteBtn.classList.remove("active");
    camBtn.textContent = "Stop video";
    camBtn.classList.remove("active");
}

function leaveCall(reason) {
    leaving = true;

    if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
    }

    wsSend({ type: "leave" });

    if (ws) {
        const socket = ws;
        ws = null;
        socket.close();
    }

    closePeerConnection();

    if (localStream) {
        localStream.getTracks().forEach((track) => track.stop());
        localStream = null;
    }

    videoElements.user1.srcObject = null;
    videoElements.user2.srcObject = null;

    roomId = null;
    role = null;
    memberId = null;
    resetControlButtons();
    callView.hidden = true;
    lobby.hidden = false;
    if (reason) {
        showLobbyError(reason);
    }
}

function resetToLobby(reason) {
    leaveCall(reason);
}

document.getElementById("create-room").addEventListener("click", () => {
    startCall(generateRoomCode());
});

document.getElementById("join-room").addEventListener("click", () => {
    const code = roomInput.value.trim();
    if (!code) {
        showLobbyError("Enter a room code first.");
        return;
    }
    if (!/^[A-Za-z0-9_-]{1,32}$/.test(code)) {
        showLobbyError("Room codes can only use letters, numbers, - and _.");
        return;
    }
    startCall(code);
});

roomInput.addEventListener("keydown", (event) => {
    if (event.key === "Enter") {
        document.getElementById("join-room").click();
    }
});

document.getElementById("copy-link").addEventListener("click", async (event) => {
    const link = `${location.origin}${location.pathname}?room=${encodeURIComponent(roomId)}`;
    const btn = event.currentTarget;
    try {
        await navigator.clipboard.writeText(link);
        btn.textContent = "Copied!";
    } catch {
        btn.textContent = link;
    }
    setTimeout(() => {
        btn.textContent = "Copy link";
    }, 2000);
});

muteBtn.addEventListener("click", () => {
    if (!localStream) {
        return;
    }
    const audioTracks = localStream.getAudioTracks();
    const enable = !audioTracks[0]?.enabled;
    audioTracks.forEach((track) => (track.enabled = enable));
    muteBtn.textContent = enable ? "Mute" : "Unmute";
    muteBtn.classList.toggle("active", !enable);
});

camBtn.addEventListener("click", () => {
    if (!localStream) {
        return;
    }
    const videoTracks = localStream.getVideoTracks();
    const enable = !videoTracks[0]?.enabled;
    videoTracks.forEach((track) => (track.enabled = enable));
    camBtn.textContent = enable ? "Stop video" : "Start video";
    camBtn.classList.toggle("active", !enable);
});

document.getElementById("leave-btn").addEventListener("click", () => {
    leaveCall("");
});

window.addEventListener("beforeunload", () => {
    if (roomId) {
        wsSend({ type: "leave" });
    }
    if (localStream) {
        localStream.getTracks().forEach((track) => track.stop());
    }
});

const params = new URLSearchParams(location.search);
const roomFromUrl = params.get("room");
if (roomFromUrl) {
    roomInput.value = roomFromUrl;
}
