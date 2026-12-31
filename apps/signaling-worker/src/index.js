import { DurableObject } from "cloudflare:workers";

const FALLBACK_ICE_SERVERS = [
  { urls: ["stun:stun.cloudflare.com:3478", "stun:stun.l.google.com:19302"] },
];

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization",
};

const MAX_FAILED_JOINS = 10;
const FAIL_WINDOW_MS = 5 * 60 * 1000;
const LOCK_DURATION_MS = 2 * 60 * 1000;
const TURN_TTL_SECONDS = 14400; // 4 hours

function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      ...CORS_HEADERS,
    },
  });
}

function generateCode() {
  // Unbiased 9-digit numeric code in [100000000, 999999999]
  const range = 900000000;
  const maxValid = Math.floor(0x100000000 / range) * range;
  const buf = new Uint32Array(1);
  let val;
  do {
    crypto.getRandomValues(buf);
    val = buf[0];
  } while (val >= maxValid);
  return String(100000000 + (val % range));
}

function safeSend(ws, obj) {
  try {
    ws.send(JSON.stringify(obj));
    return true;
  } catch {
    return false;
  }
}

function safeClose(ws, code = 1000, reason = "Closed") {
  try {
    ws.close(code, reason);
  } catch {
    // Already closed
  }
}

async function verifySupabaseToken(env, token) {
  if (env.REQUIRE_AUTH !== "true") {
    return { ok: true, email: null };
  }
  const baseUrl = (env.SUPABASE_URL || "").replace(/\/$/, "");
  const apiKey = env.SUPABASE_ANON_KEY || "";
  if (!baseUrl || !apiKey || !token || typeof token !== "string") {
    return { ok: false, email: null };
  }
  try {
    const res = await fetch(`${baseUrl}/auth/v1/user`, {
      method: "GET",
      headers: {
        apikey: apiKey,
        Authorization: `Bearer ${token}`,
      },
    });
    if (!res.ok) return { ok: false, email: null };
    const user = await res.json();
    return { ok: true, email: user?.email || null };
  } catch (err) {
    console.log(JSON.stringify({ event: "auth_verify_error", error: String(err) }));
    return { ok: false, email: null };
  }
}

async function fetchIceServers(env, roomCode) {
  const keyId = env.TURN_KEY_ID || "";
  const apiToken = env.TURN_KEY_API_TOKEN || "";
  if (!keyId || !apiToken) {
    return FALLBACK_ICE_SERVERS;
  }
  try {
    const res = await fetch(
      `https://rtc.live.cloudflare.com/v1/turn/keys/${encodeURIComponent(keyId)}/credentials/generate-ice-servers`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${apiToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          ttl: TURN_TTL_SECONDS,
          customIdentifier: `room-${roomCode}`,
        }),
      }
    );
    if (!res.ok) {
      console.log(
        JSON.stringify({ event: "turn_creds_failed", status: res.status, room: roomCode })
      );
      return FALLBACK_ICE_SERVERS;
    }
    const payload = await res.json();
    if (Array.isArray(payload?.iceServers) && payload.iceServers.length > 0) {
      return payload.iceServers;
    }
    return FALLBACK_ICE_SERVERS;
  } catch (err) {
    console.log(JSON.stringify({ event: "turn_creds_error", error: String(err) }));
    return FALLBACK_ICE_SERVERS;
  }
}

export class SignalRoom extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
  }

  getHost() {
    const sockets = this.ctx.getWebSockets("host");
    return sockets.find((s) => s.deserializeAttachment()?.active !== false) || null;
  }

  getActiveViewer(excludeWs = null) {
    const sockets = this.ctx.getWebSockets("viewer");
    return (
      sockets.find((s) => {
        if (s === excludeWs) return false;
        const att = s.deserializeAttachment();
        return att && att.active !== false && att.joined === true;
      }) || null
    );
  }

  async isRateLimited() {
    const state = (await this.ctx.storage.get("joinRate")) || {
      count: 0,
      windowStart: Date.now(),
      lockedUntil: 0,
    };
    const now = Date.now();
    if (state.lockedUntil && now < state.lockedUntil) {
      return true;
    }
    if (now - state.windowStart > FAIL_WINDOW_MS) {
      return false;
    }
    return state.count >= MAX_FAILED_JOINS;
  }

  async recordJoinFailure() {
    const now = Date.now();
    let state = (await this.ctx.storage.get("joinRate")) || {
      count: 0,
      windowStart: now,
      lockedUntil: 0,
    };
    if (now - state.windowStart > FAIL_WINDOW_MS) {
      state = { count: 0, windowStart: now, lockedUntil: 0 };
    }
    state.count += 1;
    if (state.count >= MAX_FAILED_JOINS) {
      state.lockedUntil = now + LOCK_DURATION_MS;
    }
    await this.ctx.storage.put("joinRate", state);
  }

  async resetJoinFailures() {
    await this.ctx.storage.delete("joinRate");
  }

  async fetch(request) {
    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
      return new Response("Expected WebSocket upgrade", { status: 426 });
    }

    const role = request.headers.get("x-zezh-role");
    const code = request.headers.get("x-zezh-code") || "";
    const authRequired = this.env.REQUIRE_AUTH === "true";
    const turnConfigured = Boolean(this.env.TURN_KEY_ID && this.env.TURN_KEY_API_TOKEN);

    if (role === "host") {
      if (this.getHost()) {
        return jsonResponse({ error: "code_in_use" }, 409);
      }
      const pair = new WebSocketPair();
      const [client, server] = Object.values(pair);
      this.ctx.acceptWebSocket(server, ["host"]);
      server.serializeAttachment({
        role: "host",
        code,
        active: true,
        connectedAt: Date.now(),
      });
      safeSend(server, { type: "hello", authRequired, turnConfigured });
      safeSend(server, { type: "host:registered", code });
      console.log(JSON.stringify({ event: "host_registered", code }));
      return new Response(null, { status: 101, webSocket: client });
    }

    if (role === "viewer") {
      const pair = new WebSocketPair();
      const [client, server] = Object.values(pair);
      this.ctx.acceptWebSocket(server, ["viewer"]);
      server.serializeAttachment({
        role: "viewer",
        code,
        active: true,
        joined: false,
        approved: false,
        connectedAt: Date.now(),
      });
      safeSend(server, { type: "hello", authRequired, turnConfigured });
      if (!this.getHost()) {
        server.serializeAttachment({ role: "viewer", code, active: false, joined: false, approved: false });
        safeSend(server, { type: "error", message: "Code not found or host offline" });
        safeClose(server, 1000, "Host offline");
      }
      return new Response(null, { status: 101, webSocket: client });
    }

    return new Response("Invalid role", { status: 400 });
  }

  closeViewer(viewer, message, reason) {
    if (!viewer) return;
    const prev = viewer.deserializeAttachment() || {};
    viewer.serializeAttachment({ ...prev, active: false, joined: false, approved: false });
    if (message) safeSend(viewer, message);
    safeClose(viewer, 1000, reason);
  }

  async webSocketMessage(ws, raw) {
    if (typeof raw !== "string" || raw === "ping" || raw === "pong") {
      return;
    }
    let m;
    try {
      m = JSON.parse(raw);
    } catch {
      return;
    }
    const att = ws.deserializeAttachment();
    if (!att || att.active === false) return;

    if (att.role === "host") {
      if (m.type === "host:register") {
        safeSend(ws, { type: "host:registered", code: att.code });
        return;
      }

      if (m.type === "host:approve") {
        const viewer = this.getActiveViewer();
        if (!viewer) {
          safeSend(ws, { type: "error", message: "No viewer waiting" });
          return;
        }
        const iceServers = await fetchIceServers(this.env, att.code);
        const latestViewer = this.getActiveViewer();
        const latestHost = this.getHost();
        if (!latestViewer || !latestHost) {
          safeSend(ws, { type: "session:end", message: "Viewer disconnected" });
          return;
        }
        const vAtt = latestViewer.deserializeAttachment() || {};
        latestViewer.serializeAttachment({ ...vAtt, approved: true });
        await this.resetJoinFailures();
        console.log(JSON.stringify({ event: "session_approved", code: att.code }));
        safeSend(latestViewer, { type: "viewer:approved", iceServers });
        safeSend(latestHost, { type: "host:approved", iceServers });
        return;
      }

      if (m.type === "host:reject") {
        const viewer = this.getActiveViewer();
        if (viewer) {
          console.log(JSON.stringify({ event: "session_rejected", code: att.code }));
          this.closeViewer(
            viewer,
            { type: "error", message: "Host rejected connection" },
            "Rejected"
          );
        }
        return;
      }

      if (["signal:offer", "signal:answer", "signal:ice"].includes(m.type)) {
        const viewer = this.getActiveViewer();
        if (viewer && viewer.deserializeAttachment()?.approved === true) {
          safeSend(viewer, { type: m.type, data: m.data });
        }
        return;
      }

      if (m.type === "session:end") {
        const viewer = this.getActiveViewer();
        if (viewer) {
          console.log(JSON.stringify({ event: "session_ended_by_host", code: att.code }));
          this.closeViewer(
            viewer,
            { type: "session:end", message: "Host ended the session" },
            "Session ended"
          );
        }
        return;
      }
      return;
    }

    if (att.role === "viewer") {
      if (m.type === "viewer:join") {
        if (await this.isRateLimited()) {
          this.closeViewer(
            ws,
            { type: "error", message: "Too many failed attempts. Wait 2 minutes." },
            "Rate limited"
          );
          return;
        }
        const auth = await verifySupabaseToken(this.env, m.token);
        if (!auth.ok) {
          await this.recordJoinFailure();
          this.closeViewer(
            ws,
            { type: "error", message: "Login required or invalid session token" },
            "Unauthorized"
          );
          return;
        }
        const host = this.getHost();
        if (!host) {
          this.closeViewer(
            ws,
            { type: "error", message: "Code not found or host offline" },
            "Host offline"
          );
          return;
        }
        if (this.getActiveViewer(ws)) {
          this.closeViewer(
            ws,
            { type: "error", message: "Host already in a session" },
            "Host busy"
          );
          return;
        }
        const displayName = String(m.viewerName || auth.email || "Viewer").slice(0, 60);
        ws.serializeAttachment({
          ...att,
          joined: true,
          approved: false,
          viewerName: displayName,
          userEmail: auth.email || null,
        });
        console.log(JSON.stringify({ event: "viewer_waiting", code: att.code }));
        safeSend(ws, { type: "viewer:waiting", message: "Waiting for host approval" });
        safeSend(host, {
          type: "host:approval-request",
          viewerName: displayName,
          viewerEmail: auth.email || null,
        });
        return;
      }

      if (["signal:offer", "signal:answer", "signal:ice"].includes(m.type)) {
        if (att.approved !== true) return;
        const host = this.getHost();
        if (host) {
          safeSend(host, { type: m.type, data: m.data });
        }
        return;
      }

      if (m.type === "session:end") {
        const host = this.getHost();
        if (host && att.joined === true) {
          safeSend(host, { type: "session:end", message: "Viewer ended the session" });
        }
        console.log(JSON.stringify({ event: "session_ended_by_viewer", code: att.code }));
        this.closeViewer(ws, null, "Session ended");
      }
    }
  }

  async webSocketClose(ws) {
    this.handleDisconnect(ws);
    safeClose(ws, 1000, "Closed");
  }

  async webSocketError(ws) {
    this.handleDisconnect(ws);
  }

  handleDisconnect(ws) {
    const att = ws.deserializeAttachment();
    if (!att || att.active === false) return;
    ws.serializeAttachment({ ...att, active: false, joined: false, approved: false });

    if (att.role === "host") {
      const viewer = this.getActiveViewer();
      if (viewer) {
        this.closeViewer(
          viewer,
          { type: "session:end", message: "Host disconnected" },
          "Host disconnected"
        );
      }
      console.log(JSON.stringify({ event: "host_disconnected", code: att.code }));
      return;
    }

    if (att.role === "viewer" && att.joined === true) {
      const host = this.getHost();
      if (host) {
        safeSend(host, { type: "session:end", message: "Viewer disconnected" });
      }
      console.log(JSON.stringify({ event: "viewer_disconnected", code: att.code }));
    }
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }

    if (url.pathname === "/" || url.pathname === "/health") {
      return jsonResponse({
        ok: true,
        service: "ZEZHAconnect signaling",
        runtime: "cloudflare-workers",
        authRequired: env.REQUIRE_AUTH === "true",
        turnConfigured: Boolean(env.TURN_KEY_ID && env.TURN_KEY_API_TOKEN),
      });
    }

    if (url.pathname === "/ws") {
      if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
        return jsonResponse({ error: "Expected WebSocket upgrade" }, 426);
      }
      const role = url.searchParams.get("role");

      if (role === "host") {
        for (let attempt = 0; attempt < 5; attempt++) {
          const code = generateCode();
          const stub = env.SIGNAL_ROOM.getByName(code);
          const headers = new Headers(request.headers);
          headers.set("x-zezh-role", "host");
          headers.set("x-zezh-code", code);
          const res = await stub.fetch(new Request(request.url, { headers }));
          if (res.status !== 409) {
            return res;
          }
        }
        return jsonResponse({ error: "Could not allocate unique room code" }, 503);
      }

      if (role === "viewer") {
        const code = (url.searchParams.get("code") || "").replace(/\D/g, "");
        if (!/^\d{9}$/.test(code)) {
          return jsonResponse({ error: "Invalid 9-digit code" }, 400);
        }
        const stub = env.SIGNAL_ROOM.getByName(code);
        const headers = new Headers(request.headers);
        headers.set("x-zezh-role", "viewer");
        headers.set("x-zezh-code", code);
        return stub.fetch(new Request(request.url, { headers }));
      }

      return jsonResponse({ error: "Missing or invalid role query param (?role=host or ?role=viewer&code=...)" }, 400);
    }

    return jsonResponse({ error: "Not found" }, 404);
  },
};
