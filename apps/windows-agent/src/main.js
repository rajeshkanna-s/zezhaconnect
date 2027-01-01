const {
  app,
  BrowserWindow,
  ipcMain,
  desktopCapturer,
  screen,
  powerSaveBlocker,
  clipboard,
  nativeImage,
  dialog,
  shell,
  Tray,
  Menu,
  session,
} = require("electron");
const path = require("path");
const fs = require("fs");
const net = require("net");
const crypto = require("crypto");
const { spawn } = require("child_process");

// Keep encoding smooth & responsive even when hidden in system tray
app.commandLine.appendSwitch("disable-renderer-backgrounding");
app.commandLine.appendSwitch("disable-background-timer-throttling");
app.commandLine.appendSwitch("disable-backgrounding-occluded-windows");
app.commandLine.appendSwitch("disable-features", "CalculateNativeWinOcclusion");
app.commandLine.appendSwitch("enable-features", "WebRtcHWDecoding,WebRtcHWEncoding,CanvasOopRasterization");
app.commandLine.appendSwitch("ignore-gpu-blocklist");
app.commandLine.appendSwitch("enable-gpu-rasterization");
app.commandLine.appendSwitch("high-dpi-support", "1");

// Ensure only one instance runs; opening EXE again restores from tray
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
}

let win = null;
let tray = null;
let inputProcess = null;
let isQuitting = false;
let powerBlockerId = null;
let nativeMonitors = [];
let stdoutBuf = "";
let monitorWaiters = [];
let wpWaiters = [];
let currentDisplayCode = "--- --- ---";
let pendingMoveCmd = null;
let moveFlushScheduled = false;
const incomingFiles = new Map();

function getIdentityPath() {
  return path.join(app.getPath("userData"), "device-identity.json");
}

function getAuditLogPath() {
  return path.join(app.getPath("userData"), "audit.log");
}

function appendAudit(event, detail = "") {
  try {
    const file = getAuditLogPath();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(
      file,
      JSON.stringify({ ts: new Date().toISOString(), event: String(event), detail: String(detail || "") }) + "\n",
      "utf8"
    );
  } catch {}
}

function readAudit(limit = 40) {
  try {
    const file = getAuditLogPath();
    if (!fs.existsSync(file)) return [];
    return fs
      .readFileSync(file, "utf8")
      .trim()
      .split(/\r?\n/)
      .filter(Boolean)
      .slice(-limit)
      .reverse()
      .map((l) => {
        try { return JSON.parse(l); } catch { return { ts: "", event: l, detail: "" }; }
      });
  } catch {
    return [];
  }
}

function loadDeviceIdentity() {
  const file = getIdentityPath();
  let data = null;
  try {
    if (fs.existsSync(file)) data = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {}
  if (!data || typeof data.deviceSecret !== "string" || data.deviceSecret.length < 32) {
    data = {
      deviceCode: "",
      deviceSecret: crypto.randomBytes(32).toString("hex"),
      trustedViewers: [],
      blockedUsers: [],
      passwordSalt: "",
      passwordHash: "",
      autoStart: false,
      savedWallpaper: "",
      createdAt: new Date().toISOString(),
    };
    saveDeviceIdentity(data);
  }
  if (!Array.isArray(data.trustedViewers)) data.trustedViewers = [];
  if (!Array.isArray(data.blockedUsers)) data.blockedUsers = [];
  if (typeof data.passwordSalt !== "string") data.passwordSalt = "";
  if (typeof data.passwordHash !== "string") data.passwordHash = "";
  if (typeof data.autoStart !== "boolean") data.autoStart = false;
  if (typeof data.savedWallpaper !== "string") data.savedWallpaper = "";
  return data;
}

function saveDeviceIdentity(data) {
  const file = getIdentityPath();
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(data, null, 2), "utf8");
  } catch {}
}

function hashPassword(password, saltHex) {
  return crypto.scryptSync(String(password), Buffer.from(saltHex, "hex"), 32).toString("hex");
}

function verifyDevicePassword(password) {
  const data = loadDeviceIdentity();
  if (!data.passwordHash || !data.passwordSalt || !password) return false;
  try {
    const expected = Buffer.from(data.passwordHash, "hex");
    const actual = Buffer.from(hashPassword(password, data.passwordSalt), "hex");
    return expected.length === actual.length && crypto.timingSafeEqual(expected, actual);
  } catch {
    return false;
  }
}

function getHelperPath() {
  return app.isPackaged
    ? path.join(process.resourcesPath, "zezh-input.exe")
    : path.join(__dirname, "..", "native", "zezh-input.exe");
}

function handleHelperLine(line) {
  if (line.startsWith("MONITORS ")) {
    const parsed = line
      .slice(9)
      .trim()
      .split(";")
      .filter(Boolean)
      .map((item) => {
        const p = item.split(",");
        return {
          offsetX: parseInt(p[0], 10) || 0,
          offsetY: parseInt(p[1], 10) || 0,
          width: parseInt(p[2], 10) || 1920,
          height: parseInt(p[3], 10) || 1080,
          primary: p[4] === "1",
          device: p[5] || "",
        };
      });
    nativeMonitors = parsed;
    const w = monitorWaiters;
    monitorWaiters = [];
    w.forEach((fn) => fn(parsed));
  } else if (line.startsWith("WP ")) {
    const wp = line.slice(3);
    const w = wpWaiters;
    wpWaiters = [];
    w.forEach((fn) => fn(wp));
  }
}

function sendHelperCmd(cmd) {
  try {
    if (inputProcess && inputProcess.stdin && inputProcess.stdin.writable) {
      inputProcess.stdin.write(cmd + "\n");
    }
  } catch {}
}

function queueMoveHelperCmd(cmd) {
  // Send the first move immediately (0ms added delay); coalesce bursts within the same tick
  if (!moveFlushScheduled) {
    sendHelperCmd(cmd);
    moveFlushScheduled = true;
    setImmediate(() => {
      moveFlushScheduled = false;
      const latest = pendingMoveCmd;
      pendingMoveCmd = null;
      if (latest) sendHelperCmd(latest);
    });
  } else {
    pendingMoveCmd = cmd;
  }
}

function startInputHelper() {
  if (process.platform !== "win32" || inputProcess) return;
  const helperPath = getHelperPath();
  if (!fs.existsSync(helperPath)) return;

  stdoutBuf = "";
  inputProcess = spawn(helperPath, [], {
    stdio: ["pipe", "pipe", "ignore"],
    windowsHide: true,
  });
  inputProcess.stdin.setDefaultEncoding("utf8");

  inputProcess.stdout.on("data", (chunk) => {
    stdoutBuf += chunk.toString("utf8");
    let idx;
    while ((idx = stdoutBuf.indexOf("\n")) !== -1) {
      const line = stdoutBuf.slice(0, idx).trim();
      stdoutBuf = stdoutBuf.slice(idx + 1);
      if (line) handleHelperLine(line);
    }
  });

  inputProcess.on("exit", () => {
    inputProcess = null;
    if (!isQuitting) setTimeout(startInputHelper, 500);
  });
  inputProcess.on("error", () => {
    inputProcess = null;
  });

  sendHelperCmd("MONITORS");

  // Restore wallpaper if previous run exited unexpectedly while Lite BG was active
  const id = loadDeviceIdentity();
  if (id.savedWallpaper) {
    setTimeout(() => restoreWallpaperIfSaved(), 1200);
  }
}

function queryNativeMonitors(timeoutMs = 700) {
  return new Promise((resolve) => {
    if (!inputProcess || !inputProcess.stdin.writable) { resolve(nativeMonitors); return; }
    let done = false;
    const finish = (v) => { if (!done) { done = true; resolve(v); } };
    const timer = setTimeout(() => finish(nativeMonitors), timeoutMs);
    monitorWaiters.push((v) => { clearTimeout(timer); finish(v); });
    sendHelperCmd("MONITORS");
  });
}

function queryWallpaper(timeoutMs = 700) {
  return new Promise((resolve) => {
    if (!inputProcess || !inputProcess.stdin.writable) { resolve(""); return; }
    let done = false;
    const finish = (v) => { if (!done) { done = true; resolve(v); } };
    const timer = setTimeout(() => finish(""), timeoutMs);
    wpWaiters.push((v) => { clearTimeout(timer); finish(v); });
    sendHelperCmd("WP_GET");
  });
}

function restoreWallpaperIfSaved() {
  const data = loadDeviceIdentity();
  if (!data.savedWallpaper) return false;
  const orig = data.savedWallpaper;
  sendHelperCmd("WP_SET " + orig);
  data.savedWallpaper = "";
  saveDeviceIdentity(data);
  return true;
}

function setPowerActive(active) {
  if (active) {
    if (powerBlockerId === null || !powerSaveBlocker.isStarted(powerBlockerId)) {
      powerBlockerId = powerSaveBlocker.start("prevent-display-sleep");
    }
  } else if (powerBlockerId !== null && powerSaveBlocker.isStarted(powerBlockerId)) {
    powerSaveBlocker.stop(powerBlockerId);
    powerBlockerId = null;
  }
}

function sanitizeRelPath(relPath) {
  const cleaned = String(relPath || "file")
    .replace(/\\/g, "/")
    .replace(/^[A-Za-z]:/, "")
    .split("/")
    .map((seg) => seg.replace(/[<>:"|?*\x00-\x1f]/g, "_").trim())
    .filter((seg) => seg && seg !== "." && seg !== "..");
  return cleaned.length > 0 ? cleaned.join(path.sep) : "file.bin";
}

function collectFilesRecursive(rootPath, baseDir, out = []) {
  const st = fs.statSync(rootPath);
  if (st.isFile()) {
    const rel = path.relative(baseDir, rootPath).replace(/\\/g, "/");
    out.push({ fullPath: rootPath, relPath: rel || path.basename(rootPath), size: st.size });
  } else if (st.isDirectory()) {
    for (const name of fs.readdirSync(rootPath)) {
      collectFilesRecursive(path.join(rootPath, name), baseDir, out);
    }
  }
  return out;
}

function listWindowsDrives() {
  const drives = [];
  for (let i = 65; i <= 90; i++) {
    const root = `${String.fromCharCode(i)}:\\`;
    try {
      if (fs.existsSync(root)) drives.push({ name: root, path: root, isDir: true, size: 0 });
    } catch {}
  }
  return drives;
}

function sendSasPipe() {
  return new Promise((resolve) => {
    const client = net.connect("\\\\.\\pipe\\ZEZHAconnectSAS");
    let done = false, resp = "";
    const finish = (ok, message) => {
      if (done) return;
      done = true;
      try { client.destroy(); } catch {}
      resolve({ ok, message });
    };
    client.setTimeout(1500, () => finish(false, "SAS helper timed out"));
    client.on("connect", () => client.write("SAS\n"));
    client.on("data", (d) => {
      resp += d.toString("utf8");
      if (resp.includes("\n")) {
        const line = resp.trim();
        finish(line.startsWith("OK"), line);
      }
    });
    client.on("error", () =>
      finish(false, "Run resources\\install-service.bat as Administrator on Laptop 1 for Ctrl+Alt+Del.")
    );
  });
}

function runSystemAction(action) {
  const detach = { detached: true, stdio: "ignore", windowsHide: true };
  switch (action) {
    case "lock":
      spawn("rundll32.exe", ["user32.dll,LockWorkStation"], detach).unref();
      return { ok: true, message: "PC locked" };
    case "sleep":
      spawn("rundll32.exe", ["powrprof.dll,SetSuspendState", "0,1,0"], detach).unref();
      return { ok: true, message: "Putting PC to sleep..." };
    case "restart":
      spawn("shutdown.exe", ["/r", "/t", "5"], detach).unref();
      return { ok: true, message: "Restarting in 5 seconds..." };
    case "shutdown":
      spawn("shutdown.exe", ["/s", "/t", "5"], detach).unref();
      return { ok: true, message: "Shutting down in 5 seconds..." };
    case "restart_explorer":
      spawn("cmd.exe", ["/c", "taskkill /f /im explorer.exe & start explorer.exe"], detach).unref();
      return { ok: true, message: "Restarted File Explorer" };
    case "open_explorer":
      spawn("explorer.exe", [], detach).unref();
      return { ok: true, message: "Opened File Explorer" };
    case "open_powershell":
      spawn("cmd.exe", ["/c", "start", "", "powershell.exe"], detach).unref();
      return { ok: true, message: "Opened PowerShell" };
    case "open_settings":
      shell.openExternal("ms-settings:");
      return { ok: true, message: "Opened Settings" };
    default:
      return { ok: false, message: "Unknown action" };
  }
}

function compareSemver(a, b) {
  const pa = String(a).replace(/^v/i, "").split(".").map((n) => parseInt(n, 10) || 0);
  const pb = String(b).replace(/^v/i, "").split(".").map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < 3; i++) {
    if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) - (pb[i] || 0);
  }
  return 0;
}

function updateTrayMenu() {
  if (!tray) return;
  const menu = Menu.buildFromTemplate([
    { label: `ZEZHAconnect ID: ${currentDisplayCode}`, enabled: false },
    { type: "separator" },
    { label: "Open Window", click: () => showWindow() },
    {
      label: "Copy Device ID",
      click: () => {
        const clean = currentDisplayCode.replace(/\D/g, "");
        if (clean.length === 9) clipboard.writeText(clean);
      },
    },
    { type: "separator" },
    {
      label: "Quit ZEZHAconnect",
      click: () => {
        isQuitting = true;
        restoreWallpaperIfSaved();
        app.quit();
      },
    },
  ]);
  tray.setContextMenu(menu);
  tray.setToolTip(`ZEZHAconnect Host (${currentDisplayCode})`);
}

function showWindow() {
  if (!win) { createWindow(false); return; }
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
}

function createTray() {
  const iconPath = path.join(__dirname, "tray-icon.png");
  const img = fs.existsSync(iconPath) ? nativeImage.createFromPath(iconPath) : nativeImage.createEmpty();
  tray = new Tray(img);
  tray.on("double-click", showWindow);
  updateTrayMenu();
}

function createWindow(startHidden = false) {
  win = new BrowserWindow({
    width: 650,
    height: 840,
    show: !startHidden,
    icon: path.join(__dirname, "tray-icon.png"),
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false,
    },
  });
  win.loadFile(path.join(__dirname, "index.html"));

  // Minimize to tray on X so accidental close never drops remote access
  win.on("close", (e) => {
    if (!isQuitting) {
      e.preventDefault();
      win.hide();
    }
  });
}

app.on("second-instance", () => showWindow());

app.whenReady().then(() => {
  // Enable optional system loopback audio capture via getDisplayMedia (only invoked when user enables Audio)
  session.defaultSession.setDisplayMediaRequestHandler((_request, callback) => {
    desktopCapturer
      .getSources({ types: ["screen"], thumbnailSize: { width: 0, height: 0 } })
      .then((sources) => {
        if (sources.length > 0) callback({ video: sources[0], audio: "loopback" });
        else callback({});
      })
      .catch(() => callback({}));
  });

  const id = loadDeviceIdentity();
  if (app.isPackaged) {
    try {
      app.setLoginItemSettings({
        openAtLogin: Boolean(id.autoStart),
        args: id.autoStart ? ["--hidden"] : [],
      });
    } catch {}
  }

  const startHidden = process.argv.includes("--hidden");
  startInputHelper();
  createTray();
  createWindow(startHidden);
});

app.on("before-quit", () => {
  isQuitting = true;
  setPowerActive(false);
  restoreWallpaperIfSaved();
  sendHelperCmd("R");
  for (const f of incomingFiles.values()) { try { f.stream.end(); } catch {} }
  incomingFiles.clear();
  try { inputProcess?.kill(); } catch {}
});

app.on("window-all-closed", () => {
  // Keep alive in tray until explicit Quit
  if (isQuitting && process.platform !== "darwin") app.quit();
});

ipcMain.handle("get-monitors", async () => {
  const displays = screen.getAllDisplays();
  const primaryDisplay = screen.getPrimaryDisplay();
  const [sources, nMons] = await Promise.all([
    desktopCapturer.getSources({ types: ["screen"], thumbnailSize: { width: 0, height: 0 } }),
    queryNativeMonitors(),
  ]);
  const list = displays.map((d, idx) => {
    const src = sources.find((s) => String(s.display_id) === String(d.id)) || sources[idx] || sources[0];
    const sf = d.scaleFactor || 1;
    const expectedX = Math.round(d.bounds.x * sf), expectedY = Math.round(d.bounds.y * sf);
    const expectedW = Math.round(d.bounds.width * sf), expectedH = Math.round(d.bounds.height * sf);
    const matchedNative =
      nMons.find((m) => Math.abs(m.offsetX - expectedX) <= 4 && Math.abs(m.offsetY - expectedY) <= 4) ||
      nMons.find((m) => d.id === primaryDisplay.id && m.primary) ||
      nMons[idx] || null;
    return {
      index: idx,
      id: String(d.id),
      sourceId: src?.id || "",
      label: `Monitor ${idx + 1} (${matchedNative ? matchedNative.width : expectedW}x${matchedNative ? matchedNative.height : expectedH})${d.id === primaryDisplay.id ? " Primary" : ""}`,
      offsetX: matchedNative ? matchedNative.offsetX : expectedX,
      offsetY: matchedNative ? matchedNative.offsetY : expectedY,
      width: matchedNative ? matchedNative.width : expectedW,
      height: matchedNative ? matchedNative.height : expectedH,
      primary: d.id === primaryDisplay.id,
    };
  });
  list.sort((a, b) => (a.primary === b.primary ? a.index - b.index : a.primary ? -1 : 1));
  return list.map((m, i) => ({ ...m, index: i }));
});

ipcMain.on("input", (_e, cmd) => {
  const s = String(cmd);
  if (s.charCodeAt(0) === 77 && s.charCodeAt(1) === 32) {
    queueMoveHelperCmd(s);
  } else {
    if (pendingMoveCmd) {
      const latest = pendingMoveCmd;
      pendingMoveCmd = null;
      sendHelperCmd(latest);
    }
    sendHelperCmd(s);
  }
});

ipcMain.on("session-active", (_e, active) => {
  setPowerActive(Boolean(active));
  if (!active) {
    sendHelperCmd("R");
    restoreWallpaperIfSaved();
  }
});

ipcMain.on("update-tray-code", (_e, code) => {
  currentDisplayCode = String(code || "--- --- ---");
  updateTrayMenu();
});

ipcMain.handle("get-device-identity", async () => {
  const data = loadDeviceIdentity();
  return {
    deviceCode: data.deviceCode,
    deviceSecret: data.deviceSecret,
    hasPassword: Boolean(data.passwordHash),
    autoStart: Boolean(data.autoStart),
    trustedViewers: data.trustedViewers || [],
    blockedUsers: data.blockedUsers || [],
    version: app.getVersion(),
  };
});

ipcMain.handle("save-device-code", async (_e, code) => {
  const clean = String(code || "").replace(/\D/g, "");
  const data = loadDeviceIdentity();
  if (/^\d{9}$/.test(clean)) { data.deviceCode = clean; saveDeviceIdentity(data); }
  return { deviceCode: data.deviceCode, deviceSecret: data.deviceSecret };
});

ipcMain.handle("get-trusted-viewers", async () => loadDeviceIdentity().trustedViewers || []);

ipcMain.handle("add-trusted-viewer", async (_e, entry) => {
  const userId = String(entry?.userId || "").trim();
  const data = loadDeviceIdentity();
  if (!userId) return data.trustedViewers || [];
  const list = data.trustedViewers.filter((v) => v.userId !== userId);
  list.push({ userId, email: String(entry?.email || ""), name: String(entry?.name || ""), approvedAt: new Date().toISOString() });
  data.trustedViewers = list.slice(-20);
  saveDeviceIdentity(data);
  return data.trustedViewers;
});

ipcMain.handle("revoke-trusted-viewers", async () => {
  const data = loadDeviceIdentity(); data.trustedViewers = []; saveDeviceIdentity(data);
  appendAudit("trust_revoked", "Cleared all trusted viewers");
  return [];
});

ipcMain.handle("add-blocked-user", async (_e, entry) => {
  const userId = String(entry?.userId || "").trim();
  const data = loadDeviceIdentity();
  if (!userId) return data.blockedUsers || [];
  data.trustedViewers = data.trustedViewers.filter((v) => v.userId !== userId);
  if (!data.blockedUsers.some((u) => u.userId === userId)) {
    data.blockedUsers.push({ userId, email: String(entry?.email || ""), blockedAt: new Date().toISOString() });
  }
  saveDeviceIdentity(data);
  appendAudit("user_blocked", entry?.email || userId);
  return data.blockedUsers;
});

ipcMain.handle("clear-blocked-users", async () => {
  const data = loadDeviceIdentity(); data.blockedUsers = []; saveDeviceIdentity(data);
  appendAudit("blocked_cleared", "Cleared block list");
  return [];
});

ipcMain.handle("set-device-password", async (_e, password) => {
  const data = loadDeviceIdentity();
  const pw = String(password || "");
  if (!pw) { data.passwordSalt = ""; data.passwordHash = ""; saveDeviceIdentity(data); appendAudit("password_cleared"); return { hasPassword: false }; }
  const salt = crypto.randomBytes(16).toString("hex");
  data.passwordSalt = salt; data.passwordHash = hashPassword(pw, salt);
  saveDeviceIdentity(data); appendAudit("password_updated");
  return { hasPassword: true };
});

ipcMain.handle("verify-device-password", async (_e, password) => verifyDevicePassword(password));

ipcMain.handle("set-auto-start", async (_e, enabled) => {
  const data = loadDeviceIdentity();
  data.autoStart = Boolean(enabled);
  saveDeviceIdentity(data);
  if (app.isPackaged) {
    try {
      app.setLoginItemSettings({ openAtLogin: data.autoStart, args: data.autoStart ? ["--hidden"] : [] });
    } catch {}
  }
  appendAudit("auto_start", String(data.autoStart));
  return { autoStart: data.autoStart };
});

ipcMain.handle("set-lite-wallpaper", async (_e, enable) => {
  const data = loadDeviceIdentity();
  if (enable) {
    if (!data.savedWallpaper) {
      const current = await queryWallpaper();
      if (current) { data.savedWallpaper = current; saveDeviceIdentity(data); }
    }
    sendHelperCmd("WP_SET ");
    appendAudit("lite_bg", "on");
    return { active: true };
  } else {
    restoreWallpaperIfSaved();
    appendAudit("lite_bg", "off");
    return { active: false };
  }
});

ipcMain.handle("system-action", async (_e, action) => {
  const res = runSystemAction(String(action || ""));
  appendAudit("sys_action", `${action}: ${res.message}`);
  return res;
});

ipcMain.handle("read-clipboard", async () => { try { return clipboard.readText() || ""; } catch { return ""; } });
ipcMain.handle("write-clipboard", async (_e, text) => { try { clipboard.writeText(String(text ?? "")); return true; } catch { return false; } });

ipcMain.handle("read-clipboard-image", async () => {
  try {
    const img = clipboard.readImage();
    if (!img || img.isEmpty()) return { ok: false, message: "No image in Laptop 1 clipboard." };
    const png = img.toPNG();
    if (png.length > 8 * 1024 * 1024) return { ok: false, message: "Clipboard image > 8 MB." };
    return { ok: true, size: png.length, base64: png.toString("base64") };
  } catch (err) {
    return { ok: false, message: String(err) };
  }
});

ipcMain.handle("write-clipboard-image", async (_e, base64) => {
  try {
    const buf = Buffer.from(String(base64 || ""), "base64");
    const img = nativeImage.createFromBuffer(buf);
    if (img.isEmpty()) return false;
    clipboard.writeImage(img);
    return true;
  } catch {
    return false;
  }
});

ipcMain.handle("fm-list", async (_e, dirPath) => {
  try {
    const raw = String(dirPath || "").trim();
    if (!raw) {
      return { ok: true, path: "", parent: "", entries: listWindowsDrives() };
    }
    const resolved = path.resolve(raw);
    const items = fs.readdirSync(resolved, { withFileTypes: true }).slice(0, 300);
    const entries = items
      .map((d) => {
        const full = path.join(resolved, d.name);
        let size = 0;
        if (!d.isDirectory()) {
          try { size = fs.statSync(full).size; } catch {}
        }
        return { name: d.name, path: full, isDir: d.isDirectory(), size };
      })
      .sort((a, b) => (a.isDir === b.isDir ? a.name.localeCompare(b.name) : a.isDir ? -1 : 1));
    const parsed = path.parse(resolved);
    const parent = parsed.root === resolved ? "" : path.dirname(resolved);
    return { ok: true, path: resolved, parent, entries };
  } catch (err) {
    return { ok: false, error: err?.message || String(err) };
  }
});

ipcMain.handle("fm-stat-file", async (_e, fullPath) => {
  try {
    const resolved = path.resolve(String(fullPath || ""));
    const st = fs.statSync(resolved);
    if (!st.isFile()) return { ok: false, error: "Not a file" };
    return { ok: true, fullPath: resolved, name: path.basename(resolved), size: st.size };
  } catch (err) {
    return { ok: false, error: err?.message || String(err) };
  }
});

ipcMain.handle("file-begin", async (_e, meta) => {
  try {
    const baseDir = meta?.targetDir
      ? path.resolve(String(meta.targetDir))
      : path.join(app.getPath("downloads"), "ZEZHAconnect");
    const rel = sanitizeRelPath(meta?.relPath || meta?.name);
    const fullPath = path.join(baseDir, rel);
    const resolvedBase = path.resolve(baseDir) + path.sep;
    const resolvedFull = path.resolve(fullPath);
    if (!resolvedFull.startsWith(resolvedBase)) return { ok: false, error: "Blocked unsafe path" };
    fs.mkdirSync(path.dirname(resolvedFull), { recursive: true });
    const stream = fs.createWriteStream(resolvedFull);
    incomingFiles.set(String(meta.id), { stream, fullPath: resolvedFull, written: 0, total: Number(meta.size) || 0 });
    return { ok: true, fullPath: resolvedFull };
  } catch (err) {
    return { ok: false, error: String(err) };
  }
});

ipcMain.handle("file-chunk", async (_e, id, chunk) => {
  const item = incomingFiles.get(String(id));
  if (!item) return { ok: false };
  try {
    const buf = Buffer.from(chunk);
    item.stream.write(buf);
    item.written += buf.length;
    return { ok: true, written: item.written };
  } catch (err) {
    return { ok: false, error: String(err) };
  }
});

ipcMain.handle("file-end", async (_e, id) => {
  const item = incomingFiles.get(String(id));
  if (!item) return { ok: false };
  incomingFiles.delete(String(id));
  await new Promise((res) => item.stream.end(res));
  appendAudit("file_received", `${item.fullPath} (${item.written} bytes)`);
  return { ok: true, fullPath: item.fullPath, bytes: item.written };
});

ipcMain.handle("pick-outgoing-files", async (_e, mode) => {
  const props = mode === "folder" ? ["openDirectory"] : ["openFile", "multiSelections"];
  const result = await dialog.showOpenDialog(win, { properties: props });
  if (result.canceled || !result.filePaths.length) return [];
  const files = [];
  for (const p of result.filePaths) collectFilesRecursive(p, path.dirname(p), files);
  return files;
});

ipcMain.handle("read-file-chunk", async (_e, fullPath, offset, length) => {
  const fd = fs.openSync(fullPath, "r");
  try {
    const buf = Buffer.alloc(length);
    const bytesRead = fs.readSync(fd, buf, 0, length, offset);
    return buf.subarray(0, bytesRead);
  } finally {
    fs.closeSync(fd);
  }
});

ipcMain.handle("open-downloads", async () => {
  const baseDir = path.join(app.getPath("downloads"), "ZEZHAconnect");
  fs.mkdirSync(baseDir, { recursive: true });
  await shell.openPath(baseDir);
});

ipcMain.handle("check-update", async () => {
  try {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), 4000);
    const res = await fetch("https://api.github.com/repos/rajeshkanna-s/zezhaconnect/releases/latest", {
      headers: { "User-Agent": "ZEZHAconnect-Host" },
      signal: ac.signal,
    });
    clearTimeout(timer);
    if (!res.ok) return { hasUpdate: false };
    const rel = await res.json();
    const latest = rel?.tag_name || "";
    if (latest && compareSemver(latest, app.getVersion()) > 0) {
      return { hasUpdate: true, latest, url: rel?.html_url || "https://github.com/rajeshkanna-s/zezhaconnect/releases" };
    }
    return { hasUpdate: false };
  } catch {
    return { hasUpdate: false };
  }
});

ipcMain.handle("open-url", async (_e, url) => {
  if (/^https:\/\//i.test(String(url || ""))) await shell.openExternal(String(url));
});

ipcMain.handle("send-sas", async () => {
  const res = await sendSasPipe();
  appendAudit("send_sas", res.ok ? "ok" : res.message);
  return res;
});

ipcMain.handle("append-audit", async (_e, event, detail) => appendAudit(event, detail));
ipcMain.handle("get-audit-log", async () => readAudit(40));
