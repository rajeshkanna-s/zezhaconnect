const http = require("http");
const crypto = require("crypto");
const { WebSocketServer } = require("ws");

const PORT = process.env.PORT || 10000;
const SUPABASE_URL = (process.env.SUPABASE_URL || "").replace(/\/$/, "");
const SUPABASE_ANON_KEY = process.env.SUPABASE_ANON_KEY || "";
const REQUIRE_AUTH = process.env.REQUIRE_AUTH === "true";
const TURN_KEY_ID = process.env.TURN_KEY_ID || "";
const TURN_KEY_API_TOKEN = process.env.TURN_KEY_API_TOKEN || "";

const FALLBACK_ICE_SERVERS = [
  { urls: ["stun:stun.cloudflare.com:3478", "stun:stun.l.google.com:19302"] },
];

const MAX_FAILED_JOINS = 10;
const FAIL_WINDOW_MS = 5 * 60 * 1000;
const LOCK_DURATION_MS = 2 * 60 * 1000;

const hosts = new Map(); // code -> ws
const peers = new Map(); // ws -> { role, code, peer, approved, viewerName, isAlive }
const roomRates = new Map(); // code -> { count, windowStart, lockedUntil }

function generateCode() {
  let c;
  do {
    c = String(crypto.randomInt(100000000, 1000000000));
  } while (hosts.has(c));
  return c;
}

function send(ws, obj) {
  if (ws && ws.readyState === 1) {
    ws.send(JSON.stringify(obj));
  }
}

function closeSafe(ws, code = 1000, reason = "Closed") {
  try {
    if (ws && ws.readyState === 1) ws.close(code, reason);
  } catch {}
}

function isRateLimited(code) {
  const state = roomRates.get(code);
  if (!state) return false;
  const now = Date.now();
  if (state.lockedUntil && now < state.lockedUntil) return true;
  if (now - state.windowStart > FAIL_WINDOW_MS) {
    roomRates.delete(code);
    return false;
  }
  return state.count >= MAX_FAILED_JOINS;
}

function recordFailure(code) {
  const now = Date.now();
  let state = roomRates.get(code);
  if (!state || now - state.windowStart > FAIL_WINDOW_MS) {
    state = { count: 0, windowStart: now, lockedUntil: 0 };
  }
  state.count += 1;
  if (state.count >= MAX_FAILED_JOINS) state.lockedUntil = now + LOCK_DURATION_MS;
  roomRates.set(code, state);
}

function clearPairing(ws) {
  const me = peers.get(ws);
  if (!me || !me.peer) return null;
  const other = me.peer;
  const otherInfo = peers.get(other);
  me.peer = null;
  me.approved = false;
  if (otherInfo && otherInfo.peer === ws) {
    otherInfo.peer = null;
    otherInfo.approved = false;
  }
  return other;
}

async function verifyToken(token) {
  if (!REQUIRE_AUTH) return { ok: true, email: null };
  if (!SUPABASE_URL || !SUPABASE_ANON_KEY || !token) return { ok: false, email: null };
  try {
    const r = await fetch(`${SUPABASE_URL}/auth/v1/user`, {
      headers: { apikey: SUPABASE_ANON_KEY, Authorization: `Bearer ${token}` },
    });
    if (!r.ok) return { ok: false, email: null };
    const u = await r.json();
    return { ok: true, email: u?.email || null };
  } catch {
    return { ok: false, email: null };
  }
}

async function fetchIceServers(roomCode) {
  if (!TURN_KEY_ID || !TURN_KEY_API_TOKEN) return FALLBACK_ICE_SERVERS;
  try {
    const r = await fetch(
      `https://rtc.live.cloudflare.com/v1/turn/keys/${encodeURIComponent(TURN_KEY_ID)}/credentials/generate-ice-servers`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${TURN_KEY_API_TOKEN}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ ttl: 14400, customIdentifier: `room-${roomCode}` }),
      }
    );
    if (!r.ok) return FALLBACK_ICE_SERVERS;
    const data = await r.json();
    return Array.isArray(data?.iceServers) && data.iceServers.length > 0
      ? data.iceServers
      : FALLBACK_ICE_SERVERS;
  } catch {
    return FALLBACK_ICE_SERVERS;
  }
}

const server = http.createServer((req, res) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");
  if (req.method === "OPTIONS") {
    res.writeHead(204);
    res.end();
    return;
  }
  const url = new URL(req.url, `http://localhost:${PORT}`);
  if (url.pathname === "/health" || url.pathname === "/") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify({
        ok: true,
        service: "ZEZHAconnect signaling",
        runtime: "node",
        hosts: hosts.size,
        authRequired: REQUIRE_AUTH,
        turnConfigured: Boolean(TURN_KEY_ID && TURN_KEY_API_TOKEN),
      })
    );
  } else {
    res.writeHead(404);
    res.end("not found");
  }
});

const wss = new WebSocketServer({ server, path: "/ws" });

wss.on("connection", (ws, req) => {
  const url = new URL(req.url, `http://localhost:${PORT}`);
  const roleParam = url.searchParams.get("role");
  const info = { role: null, code: null, peer: null, approved: false, isAlive: true };
  peers.set(ws, info);

  send(ws, {
    type: "hello",
    authRequired: REQUIRE_AUTH,
    turnConfigured: Boolean(TURN_KEY_ID && TURN_KEY_API_TOKEN),
  });

  if (roleParam === "host") {
    const c = generateCode();
    info.role = "host";
    info.code = c;
    hosts.set(c, ws);
    send(ws, { type: "host:registered", code: c });
  }

  ws.on("pong", () => {
    info.isAlive = true;
  });

  ws.on("message", async (rawBuf) => {
    const raw = rawBuf.toString();
    info.isAlive = true;
    if (raw === "ping") {
      if (ws.readyState === 1) ws.send("pong");
      return;
    }
    if (raw === "pong") return;

    let m;
    try {
      m = JSON.parse(raw);
    } catch {
      return;
    }
    const me = peers.get(ws);
    if (!me) return;

    if (m.type === "host:register") {
      if (me.role === "host" && me.code && hosts.get(me.code) === ws) {
        send(ws, { type: "host:registered", code: me.code });
        return;
      }
      const c = generateCode();
      me.role = "host";
      me.code = c;
      hosts.set(c, ws);
      send(ws, { type: "host:registered", code: c });
      return;
    }

    if (m.type === "viewer:join") {
      const c = String(m.code || url.searchParams.get("code") || "").replace(/\D/g, "");
      if (!/^\d{9}$/.test(c)) {
        send(ws, { type: "error", message: "Invalid 9-digit code" });
        closeSafe(ws, 1000, "Invalid code");
        return;
      }
      if (isRateLimited(c)) {
        send(ws, { type: "error", message: "Too many failed attempts. Wait 2 minutes." });
        closeSafe(ws, 1000, "Rate limited");
        return;
      }
      const auth = await verifyToken(m.token);
      if (!auth.ok) {
        recordFailure(c);
        send(ws, { type: "error", message: "Login required or invalid session token" });
        closeSafe(ws, 1000, "Unauthorized");
        return;
      }
      const host = hosts.get(c);
      if (!host || host.readyState !== 1) {
        send(ws, { type: "error", message: "Code not found or host offline" });
        closeSafe(ws, 1000, "Host offline");
        return;
      }
      const hostInfo = peers.get(host);
      if (hostInfo.peer && hostInfo.peer.readyState === 1) {
        send(ws, { type: "error", message: "Host already in a session" });
        closeSafe(ws, 1000, "Host busy");
        return;
      }
      const displayName = String(m.viewerName || auth.email || "Viewer").slice(0, 60);
      me.role = "viewer";
      me.code = c;
      me.peer = host;
      me.approved = false;
      hostInfo.peer = ws;
      hostInfo.approved = false;
      send(ws, { type: "viewer:waiting", message: "Waiting for host approval" });
      send(host, {
        type: "host:approval-request",
        viewerName: displayName,
        viewerEmail: auth.email || null,
      });
      return;
    }

    if (m.type === "host:approve" && me.role === "host" && me.peer) {
      const viewer = me.peer;
      const iceServers = await fetchIceServers(me.code);
      if (me.peer !== viewer || viewer.readyState !== 1) {
        clearPairing(ws);
        send(ws, { type: "session:end", message: "Viewer disconnected" });
        return;
      }
      me.approved = true;
      const vInfo = peers.get(viewer);
      if (vInfo) vInfo.approved = true;
      roomRates.delete(me.code);
      send(viewer, { type: "viewer:approved", iceServers });
      send(ws, { type: "host:approved", iceServers });
      return;
    }

    if (m.type === "host:reject" && me.role === "host" && me.peer) {
      const viewer = clearPairing(ws);
      send(viewer, { type: "error", message: "Host rejected connection" });
      closeSafe(viewer, 1000, "Rejected");
      return;
    }

    if (["signal:offer", "signal:answer", "signal:ice"].includes(m.type)) {
      if (me.peer && me.approved) {
        send(me.peer, { type: m.type, data: m.data });
      }
      return;
    }

    if (m.type === "session:end" && me.peer) {
      const other = clearPairing(ws);
      if (me.role === "host") {
        send(other, { type: "session:end", message: "Host ended the session" });
        closeSafe(other, 1000, "Session ended");
      } else {
        send(other, { type: "session:end", message: "Viewer ended the session" });
        closeSafe(ws, 1000, "Session ended");
      }
    }
  });

  ws.on("close", () => {
    const me = peers.get(ws);
    if (me?.code && hosts.get(me.code) === ws) {
      hosts.delete(me.code);
      roomRates.delete(me.code);
    }
    const other = clearPairing(ws);
    if (other) {
      send(other, {
        type: "session:end",
        message: me?.role === "host" ? "Host disconnected" : "Viewer disconnected",
      });
      if (me?.role === "host") closeSafe(other, 1000, "Host disconnected");
    }
    peers.delete(ws);
  });
});

// Ping/pong keepalive so proxies/Render don't drop idle sockets
const heartbeat = setInterval(() => {
  for (const ws of wss.clients) {
    const info = peers.get(ws);
    if (!info) continue;
    if (!info.isAlive) {
      ws.terminate();
      continue;
    }
    info.isAlive = false;
    try {
      ws.ping();
    } catch {}
  }
}, 30000);

wss.on("close", () => clearInterval(heartbeat));

server.listen(PORT, () => console.log(`ZEZHAconnect signaling listening on ${PORT}`));
