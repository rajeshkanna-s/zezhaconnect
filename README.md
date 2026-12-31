# ZEZHAconnect

Web-based remote desktop MVP: the Windows 64-bit host agent shares a 9-digit code, the viewer opens the website in Chrome anywhere, logs in with Supabase Auth, enters the code, the host approves, and live screen + mouse/keyboard control runs over WebRTC (with Cloudflare Realtime TURN relay fallback).

## Architecture

- `apps/viewer` — Static viewer website for **Netlify** (`config.js` already wired to the live signaling worker and Supabase project).
- `apps/signaling-worker` — **Cloudflare Workers + Durable Objects** WebSocket signaling server (Hibernation API, no cold sleep) + server-side **Cloudflare Realtime TURN** short-lived credential generation + Supabase token verification.
  - Live URL: `https://zezhaconnect-signal.zezhaconnect.workers.dev`
  - WebSocket URL: `wss://zezhaconnect-signal.zezhaconnect.workers.dev/ws`
- `apps/server` — Optional Node WebSocket signaling server for **Render** (`render.yaml` included).
- `apps/windows-agent` — Windows 64-bit Electron host app with a **permanent lifetime 9-digit Device ID** + **one-time trusted viewer auto-approval** (persisted in `%APPDATA%\zezhaconnect-windows-agent\device-identity.json`, surviving restarts & updates), automatic **ICE restart + internet-drop auto-reconnect + zombie-socket watchdog**, native Win32 `SendInput` helper (`native/zezh-input.exe`, Per-Monitor DPI v2, smooth vertical/horizontal scroll, hardware scan codes + Unicode fallback), dual WebRTC DataChannels, H.264 codec priority, up to 60fps capture, and automatic TURN credentials.
- `supabase/schema.sql` — Database tables (`public.devices`, `public.sessions`) with Row Level Security enabled.

## Host Viewer on Netlify

No custom domain needed. Either:

1. **Import from GitHub (recommended):** Netlify → Add new site → Import an existing project → pick `rajeshkanna-s/zezhaconnect`. `netlify.toml` already sets `base = "apps/viewer"` and `publish = "."`.
2. **Manual drag & drop:** Netlify → Add new site → Deploy manually → drag the `apps/viewer` folder.

Note: `apps/viewer/config.js` only contains public client values (`SIGNALING_URL`, `SUPABASE_URL`, and `SUPABASE_ANON_KEY` publishable key). TURN keys stay strictly as Worker secrets on Cloudflare.

## Create Your Login User in Supabase

1. Open Supabase Dashboard → project `zezhaconnect` → **Authentication** → **Users**.
2. Click **Add user** → **Create new user** (enable **Auto Confirm User**).
3. Use that email + password to log in on the Netlify viewer site.

(`REQUIRE_AUTH` is enabled on the signaling worker, so unauthenticated users cannot join sessions.)

## Build Windows 64-bit Host App

```bash
cd apps/windows-agent
npm install
npm run dist:win64
```

Output ZIP is created in `apps/windows-agent/dist/`. Extract on Laptop 1 and run `ZEZHAconnect.exe`.

## Optional: Deploy Signaling Worker Changes

```bash
cd apps/signaling-worker
npx wrangler deploy
# Secrets (never commit to git):
npx wrangler secret put TURN_KEY_ID
npx wrangler secret put TURN_KEY_API_TOKEN
```

## Optional: Deploy Signaling on Render Instead

1. Render → New → Blueprint → select `rajeshkanna-s/zezhaconnect`.
2. Set `SUPABASE_URL`, `SUPABASE_ANON_KEY`, `REQUIRE_AUTH=true` (and optional `TURN_KEY_ID` / `TURN_KEY_API_TOKEN`).
3. Update `SIGNALING_URL` in `apps/viewer/config.js` and `apps/windows-agent/src/config.js` to `wss://<your-render-service>.onrender.com/ws`.

## Security Notes

- Always require host approval before screen streaming begins.
- Short-lived TURN credentials (4h TTL) are minted only after viewer authentication and host approval.
- Per-room rate limiting blocks repeated failed join attempts (10 failures → 2-minute lockout).
- MVP limitations: Ctrl+Alt+Del, UAC/admin prompts, and lock-screen control require a Phase 2 Windows Service running as SYSTEM.
