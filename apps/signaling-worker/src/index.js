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

async function hashSecretHex(secret) {
  const bytes = new TextEncoder().encode(String(secret));
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

function constantTimeEqualHex(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

function isValidSecret(secret) {
  return typeof secret === "string" && secret.length >= 32 && secret.length <= 256;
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
  } catch {}
}

async function verifySupabaseToken(env, token) {
  if (env.REQUIRE_AUTH !== "true") {
    return { ok: true, id: null, email: null };
  }
  const baseUrl = (env.SUPABASE_URL || "").replace(/\/$/, "");
  const apiKey = env.SUPABASE_ANON_KEY || "";
  if (!baseUrl || !apiKey || !token || typeof token !== "string") {
    return { ok: false, id: null, email: null };
  }
  try {
    const res = await fetch(`${baseUrl}/auth/v1/user`, {
      method: "GET",
      headers: {
        apikey: apiKey,
        Authorization: `Bearer ${token}`,
      },
    });
    if (!res.ok) return { ok: false, id: null, email: null };
    const user = await res.json();
    return { ok: true, id: user?.id || null, email: user?.email || null };
  } catch (err) {
    console.log(JSON.stringify({ event: "auth_verify_error", error: String(err) }));
    return { ok: false, id: null, email: null };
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

  getHost(excludeWs = null) {
    const sockets = this.ctx.getWebSockets("host");
    return (
      sockets.find((s) => {
        if (s === excludeWs) return false;
        const att = s.deserializeAttachment();
        return att && att.active !== false && att.authed === true;
      }) || null
    );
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

  async getTrustedUserIds() {
    const list = await this.ctx.storage.get("trustedUserIds");
    return Array.isArray(list) ? list : [];
  }

  async addTrustedUserId(userId) {
    if (!userId) return;
    const list = await this.getTrustedUserIds();
    if (!list.includes(userId)) {
      list.push(userId);
      await this.ctx.storage.put("trustedUserIds", list.slice(-20));
    }
  }

  async clearTrustedUserIds() {
    await this.ctx.storage.delete("trustedUserIds");
  }

  async getBlockedUserIds() {
    const list = await this.ctx.storage.get("blockedUserIds");
    return Array.isArray(list) ? list : [];
  }

  async addBlockedUserId(userId) {
    if (!userId) return;
    const list = await this.getBlockedUserIds();
    if (!list.includes(userId)) {
      list.push(userId);
      await this.ctx.storage.put("blockedUserIds", list.slice(-50));
    }
    const trusted = await this.getTrustedUserIds();
    if (trusted.includes(userId)) {
      await this.ctx.storage.put(
        "trustedUserIds",
        trusted.filter((id) => id !== userId)
      );
    }
  }

  async clearBlockedUserIds() {
    await this.ctx.storage.delete("blockedUserIds");
  }

  async isRateLimited() {
    const state = (await this.ctx.storage.get("joinRate")) || {
      count: 0,
      windowStart: Date.now(),
      lockedUntil: 0,
    };
    const now = Date.now();
    if (state.lockedUntil && now < state.lockedUntil) return true;
    if (now - state.windowStart > FAIL_WINDOW_MS) return false;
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
    if (state.count >= MAX_FAILED_JOINS) state.lockedUntil = now + LOCK_DURATION_MS;
    await this.ctx.storage.put("joinRate", state);
  }

  async resetJoinFailures() {
    await this.ctx.storage.delete("joinRate");
  }

  closeViewer(viewer, message, reason) {
    if (!viewer) return;
    const prev = viewer.deserializeAttachment() || {};
    viewer.serializeAttachment({ ...prev, active: false, joined: false, approved: false });
    if (message) safeSend(viewer, message);
    safeClose(viewer, 1000, reason);
  }

  async fetch(request) {
    const url = new URL(request.url);

    if (url.pathname === "/internal/claim" && request.method === "POST") {
      const code = request.headers.get("x-zezh-code") || "";
      let body;
      try {
        body = await request.json();
      } catch {
        return jsonResponse({ error: "bad_request" }, 400);
      }
      const incomingHash = body?.secretHash;
      if (!incomingHash || typeof incomingHash !== "string") {
        return jsonResponse({ error: "missing_secret" }, 400);
      }
      const existingHash = await this.ctx.storage.get("ownerHash");
      if (existingHash) {
        if (constantTimeEqualHex(existingHash, incomingHash)) {
          return jsonResponse({ code, permanent: true, claimed: true });
        }
        return jsonResponse({ error: "code_owned" }, 409);
      }
      if (this.getHost()) {
        return jsonResponse({ error: "code_in_use" }, 409);
      }
      await this.ctx.storage.put("ownerHash", incomingHash);
      console.log(JSON.stringify({ event: "device_claimed", code }));
      return jsonResponse({ code, permanent: true, claimed: true });
    }

    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
      return new Response("Expected WebSocket upgrade", { status: 426 });
    }

    const role = request.headers.get("x-zezh-role");
    const code = request.headers.get("x-zezh-code") || "";
    const authRequired = this.env.REQUIRE_AUTH === "true";
    const turnConfigured = Boolean(this.env.TURN_KEY_ID && this.env.TURN_KEY_API_TOKEN);

    if (role === "host-claim") {
      const pair = new WebSocketPair();
      const [client, server] = Object.values(pair);
      this.ctx.acceptWebSocket(server, ["host"]);
      server.serializeAttachment({
        role: "host",
        code,
        active: false,
        authed: false,
        permanent: true,
        connectedAt: Date.now(),
      });
      safeSend(server, { type: "hello", authRequired, turnConfigured, requiresHostAuth: true });
      return new Response(null, { status: 101, webSocket: client });
    }

    if (role === "host") {
      const existingHash = await this.ctx.storage.get("ownerHash");
      if (existingHash || this.getHost()) {
        return jsonResponse({ error: "code_in_use" }, 409);
      }
      const pair = new WebSocketPair();
      const [client, server] = Object.values(pair);
      this.ctx.acceptWebSocket(server, ["host"]);
      server.serializeAttachment({
        role: "host",
        code,
        active: true,
        authed: true,
        permanent: false,
        connectedAt: Date.now(),
      });
      safeSend(server, { type: "hello", authRequired, turnConfigured });
      safeSend(server, { type: "host:registered", code, permanent: false });
      console.log(JSON.stringify({ event: "host_registered", code, permanent: false }));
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
        server.serializeAttachment({
          role: "viewer",
          code,
          active: false,
          joined: false,
          approved: false,
        });
        safeSend(server, {
          type: "error",
          retryable: true,
          message: "Host offline — waiting to reconnect",
        });
        safeClose(server, 1000, "Host offline");
      }
      return new Response(null, { status: 101, webSocket: client });
    }

    return new Response("Invalid role", { status: 400 });
  }

  async webSocketMessage(ws, raw) {
    if (typeof raw !== "string" || raw === "ping" || raw === "pong") return;
    let m;
    try {
      m = JSON.parse(raw);
    } catch {
      return;
    }
    const att = ws.deserializeAttachment();
    if (!att) return;

    if (att.role === "host" && att.authed !== true) {
      if (m.type !== "host:auth" || !isValidSecret(m.deviceSecret)) {
        safeSend(ws, { type: "error", message: "Host authentication required" });
        safeClose(ws, 1008, "Unauthorized");
        return;
      }
      const incomingHash = await hashSecretHex(m.deviceSecret);
      const existingHash = await this.ctx.storage.get("ownerHash");
      if (existingHash && !constantTimeEqualHex(existingHash, incomingHash)) {
        console.log(JSON.stringify({ event: "host_auth_rejected", code: att.code }));
        safeSend(ws, { type: "error", message: "Device ID belongs to another computer" });
        safeClose(ws, 1008, "Forbidden");
        return;
      }
      if (!existingHash) {
        await this.ctx.storage.put("ownerHash", incomingHash);
      }

      const prevHost = this.getHost(ws);
      if (prevHost) {
        const pAtt = prevHost.deserializeAttachment() || {};
        prevHost.serializeAttachment({ ...pAtt, active: false, authed: false });
        safeClose(prevHost, 1000, "Replaced by newer connection");
      }

      ws.serializeAttachment({
        ...att,
        active: true,
        authed: true,
        permanent: true,
      });
      const trustedUserIds = await this.getTrustedUserIds();
      safeSend(ws, {
        type: "host:registered",
        code: att.code,
        permanent: true,
        trustedCount: trustedUserIds.length,
      });
      console.log(JSON.stringify({ event: "host_registered", code: att.code, permanent: true }));
      return;
    }

    if (att.active === false) return;

    if (att.role === "host") {
      if (m.type === "host:register") {
        const trustedUserIds = await this.getTrustedUserIds();
        safeSend(ws, {
          type: "host:registered",
          code: att.code,
          permanent: Boolean(att.permanent),
          trustedCount: trustedUserIds.length,
        });
        return;
      }
      if (m.type === "host:revoke-trusted") {
        await this.clearTrustedUserIds();
        console.log(JSON.stringify({ event: "trusted_cleared", code: att.code }));
        safeSend(ws, { type: "host:trusted-cleared" });
        return;
      }
      if (m.type === "host:block-user" && m.userId) {
        await this.addBlockedUserId(String(m.userId));
        const viewer = this.getActiveViewer();
        if (viewer && viewer.deserializeAttachment()?.userId === String(m.userId)) {
          this.closeViewer(
            viewer,
            { type: "error", retryable: false, message: "Your account is blocked on this device" },
            "Blocked"
          );
        }
        console.log(JSON.stringify({ event: "viewer_blocked", code: att.code }));
        safeSend(ws, { type: "host:blocked-updated" });
        return;
      }
      if (m.type === "host:clear-blocked") {
        await this.clearBlockedUserIds();
        safeSend(ws, { type: "host:blocked-updated" });
        return;
      }
      if (m.type === "host:refresh-ice") {
        const viewer = this.getActiveViewer();
        if (!viewer || viewer.deserializeAttachment()?.approved !== true) return;
        const iceServers = await fetchIceServers(this.env, att.code);
        safeSend(ws, { type: "host:ice-servers", iceServers });
        safeSend(viewer, { type: "viewer:ice-servers", iceServers });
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
          safeSend(ws, { type: "session:end", manual: false, message: "Viewer disconnected" });
          return;
        }
        const vAtt = latestViewer.deserializeAttachment() || {};
        latestViewer.serializeAttachment({ ...vAtt, approved: true });
        if (m.trust !== false && vAtt.userId) {
          await this.addTrustedUserId(vAtt.userId);
        }
        await this.resetJoinFailures();
        console.log(
          JSON.stringify({
            event: "session_approved",
            code: att.code,
            auto: Boolean(m.auto),
          })
        );
        safeSend(latestViewer, { type: "viewer:approved", iceServers });
        safeSend(latestHost, {
          type: "host:approved",
          iceServers,
          viewerUserId: vAtt.userId || null,
          viewerEmail: vAtt.userEmail || null,
          viewerName: vAtt.viewerName || "Viewer",
          auto: Boolean(m.auto),
        });
        return;
      }
      if (m.type === "host:reject") {
        const viewer = this.getActiveViewer();
        if (viewer) {
          console.log(JSON.stringify({ event: "session_rejected", code: att.code }));
          this.closeViewer(
            viewer,
            { type: "error", retryable: false, message: "Host rejected connection" },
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
            { type: "session:end", manual: true, message: "Host ended the session" },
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
            {
              type: "error",
              retryable: true,
              message: "Too many failed attempts. Retrying shortly...",
            },
            "Rate limited"
          );
          return;
        }
        const auth = await verifySupabaseToken(this.env, m.token);
        if (!auth.ok) {
          await this.recordJoinFailure();
          this.closeViewer(
            ws,
            {
              type: "error",
              code: "AUTH_FAILED",
              retryable: false,
              message: "Login required or invalid session token",
            },
            "Unauthorized"
          );
          return;
        }
        const host = this.getHost();
        if (!host) {
          this.closeViewer(
            ws,
            {
              type: "error",
              retryable: true,
              message: "Host offline — waiting to reconnect",
            },
            "Host offline"
          );
          return;
        }
        const existingViewer = this.getActiveViewer(ws);
        if (existingViewer) {
          const exAtt = existingViewer.deserializeAttachment() || {};
          // Allow the SAME verified authenticated user to seamlessly take over their own stale socket after a network drop
          if (auth.id && exAtt.userId && exAtt.userId === auth.id) {
            console.log(JSON.stringify({ event: "viewer_takeover", code: att.code }));
            this.closeViewer(
              existingViewer,
              { type: "session:end", manual: false, message: "Replaced by reconnect" },
              "Replaced by reconnect"
            );
          } else {
            this.closeViewer(
              ws,
              {
                type: "error",
                retryable: false,
                message: "Host already in a session (one user at a time)",
              },
              "Host busy"
            );
            return;
          }
        }
        const blockedIds = await this.getBlockedUserIds();
        if (auth.id && blockedIds.includes(auth.id)) {
          this.closeViewer(
            ws,
            { type: "error", retryable: false, message: "Your account is blocked on this device" },
            "Blocked"
          );
          return;
        }
        const displayName = String(m.viewerName || auth.email || "Viewer").slice(0, 60);
        const mode = m.mode === "view" ? "view" : "control";
        const trustedIds = await this.getTrustedUserIds();
        const isTrusted = Boolean(auth.id && trustedIds.includes(auth.id));

        ws.serializeAttachment({
          ...att,
          joined: true,
          approved: false,
          viewerName: displayName,
          userId: auth.id || null,
          userEmail: auth.email || null,
          mode,
        });
        console.log(
          JSON.stringify({ event: "viewer_waiting", code: att.code, trusted: isTrusted, mode })
        );
        safeSend(ws, {
          type: "viewer:waiting",
          trusted: isTrusted,
          message: isTrusted
            ? "Trusted device — reconnecting automatically..."
            : m.accessPassword
              ? "Verifying device password..."
              : "Waiting for one-time host approval...",
        });
        safeSend(host, {
          type: "host:approval-request",
          viewerName: displayName,
          viewerUserId: auth.id || null,
          viewerEmail: auth.email || null,
          serverTrusted: isTrusted,
          mode,
          accessPassword: typeof m.accessPassword === "string" ? m.accessPassword.slice(0, 128) : "",
        });
        return;
      }
      if (m.type === "session:ice-restart") {
        if (att.approved !== true) return;
        const host = this.getHost();
        if (host) safeSend(host, { type: "session:ice-restart" });
        return;
      }
      if (["signal:offer", "signal:answer", "signal:ice"].includes(m.type)) {
        if (att.approved !== true) return;
        const host = this.getHost();
        if (host) safeSend(host, { type: m.type, data: m.data });
        return;
      }
      if (m.type === "session:end") {
        const host = this.getHost();
        if (host && att.joined === true) {
          safeSend(host, {
            type: "session:end",
            manual: true,
            message: "Viewer ended the session",
          });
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
    ws.serializeAttachment({ ...att, active: false, authed: false, joined: false, approved: false });
    if (att.role === "host" && att.authed === true) {
      if (!this.getHost()) {
        const viewer = this.getActiveViewer();
        if (viewer) {
          this.closeViewer(
            viewer,
            { type: "session:end", manual: false, message: "Host disconnected" },
            "Host disconnected"
          );
        }
      }
      console.log(JSON.stringify({ event: "host_disconnected", code: att.code }));
      return;
    }
    if (att.role === "viewer" && att.joined === true) {
      // Only notify host if no newer socket from same user took over
      if (!this.getActiveViewer()) {
        const host = this.getHost();
        if (host) {
          safeSend(host, {
            type: "session:end",
            manual: false,
            message: "Viewer disconnected",
          });
        }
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
        permanentIds: true,
        oneTimeTrust: true,
        autoReconnect: true,
        phase2: true,
      });
    }

    if (url.pathname === "/api/device/register" && request.method === "POST") {
      let body;
      try {
        body = await request.json();
      } catch {
        return jsonResponse({ error: "Invalid JSON body" }, 400);
      }
      const deviceSecret = body?.deviceSecret;
      if (!isValidSecret(deviceSecret)) {
        return jsonResponse({ error: "Invalid device secret" }, 400);
      }
      const secretHash = await hashSecretHex(deviceSecret);
      const requested = String(body?.deviceCode || "").replace(/\D/g, "");

      if (/^\d{9}$/.test(requested)) {
        const stub = env.SIGNAL_ROOM.getByName(requested);
        const res = await stub.fetch("https://internal/internal/claim", {
          method: "POST",
          headers: { "Content-Type": "application/json", "x-zezh-code": requested },
          body: JSON.stringify({ secretHash }),
        });
        if (res.ok) return res;
        if (res.status === 409) {
          return jsonResponse({ error: "Device ID belongs to another computer" }, 403);
        }
        return res;
      }

      for (let attempt = 0; attempt < 8; attempt++) {
        const code = generateCode();
        const stub = env.SIGNAL_ROOM.getByName(code);
        const res = await stub.fetch("https://internal/internal/claim", {
          method: "POST",
          headers: { "Content-Type": "application/json", "x-zezh-code": code },
          body: JSON.stringify({ secretHash }),
        });
        if (res.ok) return res;
        if (res.status !== 409) return res;
      }
      return jsonResponse({ error: "Could not allocate unique permanent device ID" }, 503);
    }

    if (url.pathname === "/ws") {
      if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
        return jsonResponse({ error: "Expected WebSocket upgrade" }, 426);
      }
      const role = url.searchParams.get("role");

      if (role === "host") {
        const requested = (url.searchParams.get("code") || "").replace(/\D/g, "");
        if (requested) {
          if (!/^\d{9}$/.test(requested)) {
            return jsonResponse({ error: "Invalid 9-digit device ID" }, 400);
          }
          const stub = env.SIGNAL_ROOM.getByName(requested);
          const headers = new Headers(request.headers);
          headers.set("x-zezh-role", "host-claim");
          headers.set("x-zezh-code", requested);
          return stub.fetch(new Request(request.url, { headers }));
        }

        for (let attempt = 0; attempt < 8; attempt++) {
          const code = generateCode();
          const stub = env.SIGNAL_ROOM.getByName(code);
          const headers = new Headers(request.headers);
          headers.set("x-zezh-role", "host");
          headers.set("x-zezh-code", code);
          const res = await stub.fetch(new Request(request.url, { headers }));
          if (res.status !== 409) return res;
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
      return jsonResponse({ error: "Missing or invalid role query param" }, 400);
    }
    return jsonResponse({ error: "Not found" }, 404);
  },
};
