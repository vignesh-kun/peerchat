const videoElements = {
    user1: document.getElementById("user-1"),
    user2: document.getElementById("user-2"),
};

const statusEl = document.getElementById("status");
const retryBtn = document.getElementById("retry-btn");
const muteBtn = document.getElementById("mute-btn");
const camBtn = document.getElementById("cam-btn");

// One call for the whole site: open the link and you are in the video call.
const ROOM_ID = "main";
const DEFAULT_ICE_SERVERS = [{ urls: "stun:stun.l.google.com:19302" }];

let iceServers = DEFAULT_ICE_SERVERS;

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
let memberId = null;
let role = null;
let pendingCandidates = [];
let leaving = false;
let reconnectTimer = null;
let reconnectDelay = 500;
let signalQueue = Promise.resolve();

function setStatus(text) {
    statusEl.textContent = text;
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
            setStatus("Camera and microphone access was blocked. Allow it in the browser, then tap Try again.");
        } else if (err && err.name === "NotFoundError") {
            setStatus("No camera or microphone was found.");
        } else {
            setStatus("Could not open the camera and microphone.");
        }
        retryBtn.hidden = false;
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
    return `${protocol}//${location.host}/api/ws?room=${ROOM_ID}&me=${encodeURIComponent(memberId)}`;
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
        // Run signal handlers one at a time, in the order messages arrive,
        // so a new peer-joined or offer never swaps pc mid-handler.
        signalQueue = signalQueue
            .then(() => handleSignal(message))
            .catch((err) => {
                console.error("Signal handling failed:", err);
                setStatus("Connection failed. Tap Try again.");
                retryBtn.hidden = false;
            });
    });

    socket.addEventListener("close", () => {
        if (socket !== ws) {
            return;
        }
        ws = null;
        if (leaving || !memberId) {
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
        if (!leaving && memberId && !ws) {
            connectSocket();
        }
    }, delay);
}

async function start() {
    retryBtn.hidden = true;
    setStatus("Starting camera...");
    if (!(await ensureLocalStream())) {
        return;
    }

    setStatus("Connecting...");
    leaving = false;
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
            if (!message.rejoined) {
                resetControlButtons();
            }
            if (message.rejoined) {
                if (pc && (pc.connectionState === "connected" || pc.connectionState === "completed")) {
                    setStatus("Connected");
                } else {
                    setStatus(role === "caller" ? "Waiting for the other person to join..." : "Joining call...");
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
            pendingCandidates = [];
            role = "caller";
            setStatus("The other person left. Waiting for someone to join...");
            break;
        }
        case "full": {
            stopCall("This call already has 2 people. Tap Try again in a moment.");
            break;
        }
        case "error": {
            stopCall(message.message || "Something went wrong. Tap Try again.");
            break;
        }
    }
}

async function createPeerConnection() {
    closePeerConnection();
    await loadIceServers();

    const connection = new RTCPeerConnection({ iceServers });
    pc = connection;

    localStream.getTracks().forEach((track) => {
        connection.addTrack(track, localStream);
    });

    connection.addEventListener("icecandidate", (event) => {
        if (event.candidate) {
            wsSend({ type: "ice", candidate: event.candidate });
        }
    });

    connection.addEventListener("track", (event) => {
        const stream = event.streams[0] || new MediaStream([event.track]);
        videoElements.user2.srcObject = stream;
        videoElements.user2.play().catch(() => {});
    });

    connection.addEventListener("connectionstatechange", () => {
        if (pc !== connection) {
            return;
        }
        if (connection.connectionState === "connected") {
            retryBtn.hidden = true;
            setStatus("Connected");
        } else if (connection.connectionState === "disconnected") {
            setStatus("Reconnecting...");
        } else if (connection.connectionState === "failed") {
            setStatus("Connection failed. Tap Try again.");
            retryBtn.hidden = false;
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
        const old = pc;
        pc = null;
        old.close();
    }
    videoElements.user2.srcObject = null;
}

function resetControlButtons() {
    muteBtn.textContent = "Mute";
    muteBtn.classList.remove("active");
    camBtn.textContent = "Stop video";
    camBtn.classList.remove("active");
}

function stopCall(message) {
    leaving = true;

    if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
    }

    if (ws) {
        const socket = ws;
        ws = null;
        socket.close();
    }

    closePeerConnection();
    pendingCandidates = [];

    if (localStream) {
        localStream.getTracks().forEach((track) => track.stop());
        localStream = null;
    }

    videoElements.user1.srcObject = null;
    videoElements.user2.srcObject = null;

    memberId = null;
    role = null;
    resetControlButtons();
    setStatus(message);
    retryBtn.hidden = false;
}

retryBtn.addEventListener("click", () => {
    location.reload();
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

window.addEventListener("beforeunload", () => {
    if (memberId) {
        wsSend({ type: "leave" });
    }
    if (localStream) {
        localStream.getTracks().forEach((track) => track.stop());
    }
});

start();
