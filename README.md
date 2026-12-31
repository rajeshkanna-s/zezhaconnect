# ZEZHAconnect v2.0

Web-based remote desktop platform for Windows: Laptop 1 runs the Windows 64-bit host app, and Laptop 2 opens `https://zezhaconnect.netlify.app` in Chrome from anywhere.

## What's Included (v2.0)

- **Cloudflare Workers + Durable Objects (`apps/signaling-worker`)** — Zero-sleep WebSocket signaling + **Cloudflare Realtime TURN** (1,000 GB/month free across global PoPs including India/Singapore), permanent lifetime 9-digit Device IDs, one-time trusted approval, block lists, and per-room rate limiting.
  - Live URL: `https://zezhaconnect-signal.zezhaconnect.workers.dev`
- **Viewer Website (`apps/viewer` on Netlify)** — Full View & Monitor Fullscreen with auto-hiding HUD + Keyboard Lock, Saved Devices list (Supabase synced), **2FA / TOTP setup**, View-Only / Full Control mode, Unattended Device Password input, **2-way Clipboard sync**, **Drag & Drop File & Folder Transfer** with progress, **Multi-Monitor switcher**, **Adaptive Quality** + `Contain / Fill / Original 1:1`, **Session Recording (`.webm`)**, live quality badge (ping, FPS, Mbps, P2P/TURN), and shortcut bar (`Win`, `Alt+Tab`, `Ctrl+Alt+Del`, `Task Mgr`, etc.).
- **Windows 64-bit Host Agent (`apps/windows-agent`)** — Native Win32 `SendInput` helper (`zezh-input.exe`, Per-Monitor DPI v2, smooth vertical/horizontal scroll, hardware scan codes + Unicode fallback), permanent Device ID + trusted viewers + salted `scrypt` device password + block list + audit log in `%APPDATA%\zezhaconnect-windows-agent\`, auto-start on Windows boot, Block Input kill-switch, dual/triple WebRTC DataChannels (`input-move`, `input-ctrl`, `file-tx`), H.264 60fps capture, and auto-reconnect watchdog.
- **Optional Elevated Helper (`apps/windows-agent/native/zezh-service.exe`)** — Local named-pipe Windows Service for `Ctrl+Alt+Del` (`SendSAS`). Run `resources\install-service.bat` as Administrator on Laptop 1 to enable it.
- **Supabase (`supabase/schema.sql`)** — RLS-protected `public.devices` and `public.sessions` tables plus Auth & TOTP MFA.

## Build Windows 64-bit Host App

```bash
cd apps/windows-agent
npm install
npm run dist:win64
```

Output ZIP: `apps/windows-agent/dist/ZEZHAconnect-2.0.0-win.zip`.

## Notes on Phase 3 (Separate Native Project)

- A full **Rust/Tauri** rewrite with raw DXGI Desktop Duplication, direct NVENC/QuickSync/AMF encoding, and a separate cursor bitmap stream.
- Full **Session-0 SYSTEM Winlogon capture** for pre-login lock screen and UAC Secure Desktop video capture (requires a signed SYSTEM broker service).
