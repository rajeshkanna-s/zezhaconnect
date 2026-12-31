const {
  app,
  BrowserWindow,
  ipcMain,
  desktopCapturer,
  screen,
  powerSaveBlocker,
  clipboard,
  dialog,
  shell,
} = require("electron");
const path = require("path");
const fs = require("fs");
const net = require("net");
const crypto = require("crypto");
const { spawn } = require("child_process");

// Prevent Chromium throttling WebRTC encoding when minimized or occluded
app.commandLine.appendSwitch("disable-renderer-backgrounding");
app.commandLine.appendSwitch("disable-background-timer-throttling");
app.commandLine.appendSwitch("disable-backgrounding-occluded-windows");
app.commandLine.appendSwitch("ignore-gpu-blocklist");
app.commandLine.appendSwitch("enable-gpu-rasterization");

let pendingMoveCmd = null;
let moveFlushScheduled = false;

function queueMoveHelperCmd(cmd) {
  // Always keep only the latest mouse move so bursts never replay in slow motion
  pendingMoveCmd = cmd;
  if (!moveFlushScheduled) {
    moveFlushScheduled = true;
    setImmediate(() => {
      moveFlushScheduled = false;
      const latest = pendingMoveCmd;
      pendingMoveCmd = null;
      if (latest) sendHelperCmd(latest);
    });
  }
}

let win = null;
let inputProcess = null;
let isQuitting = false;
let powerBlockerId = null;
let nativeMonitors = [];
let stdoutBuf = "";
let screenWaiters = [];
let monitorWaiters = [];
const incomingFiles = new Map(); // transferId -> { stream, fullPath, written, total }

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
    const line = JSON.stringify({
      ts: new Date().toISOString(),
      event: String(event),
      detail: String(detail || ""),
    });
    fs.appendFileSync(file, line + "\n", "utf8");
  } catch {}
}

function readAudit(limit = 40) {
  try {
    const file = getAuditLogPath();
    if (!fs.existsSync(file)) return [];
    const lines = fs.readFileSync(file, "utf8").trim().split(/\r?\n/).filter(Boolean);
    return lines
      .slice(-limit)
      .reverse()
      .map((l) => {
        try {
          return JSON.parse(l);
        } catch {
          return { ts: "", event: l, detail: "" };
        }
      });
  } catch {
    return [];
  }
}

function loadDeviceIdentity() {
  const file = getIdentityPath();
  let data = null;
  try {
    if (fs.existsSync(file)) {
      data = JSON.parse(fs.readFileSync(file, "utf8"));
    }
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
      createdAt: new Date().toISOString(),
    };
    saveDeviceIdentity(data);
  }
  if (!Array.isArray(data.trustedViewers)) data.trustedViewers = [];
  if (!Array.isArray(data.blockedUsers)) data.blockedUsers = [];
  if (typeof data.passwordSalt !== "string") data.passwordSalt = "";
  if (typeof data.passwordHash !== "string") data.passwordHash = "";
  if (typeof data.autoStart !== "boolean") data.autoStart = false;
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
    if (expected.length !== actual.length) return false;
    return crypto.timingSafeEqual(expected, actual);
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
  if (line.startsWith("SCREEN ")) {
    const waiters = screenWaiters;
    screenWaiters = [];
    waiters.forEach((fn) => fn(line));
  } else if (line.startsWith("MONITORS ")) {
    const body = line.slice(9).trim();
    const parsed = body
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
    const waiters = monitorWaiters;
    monitorWaiters = [];
    waiters.forEach((fn) => fn(parsed));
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
}

function sendHelperCmd(cmd) {
  try {
    if (inputProcess && inputProcess.stdin && inputProcess.stdin.writable) {
      inputProcess.stdin.write(cmd + "\n");
    }
  } catch {}
}

function queryNativeMonitors(timeoutMs = 700) {
  return new Promise((resolve) => {
    if (!inputProcess || !inputProcess.stdin.writable) {
      resolve(nativeMonitors);
      return;
    }
    let settled = false;
    const done = (val) => {
      if (settled) return;
      settled = true;
      resolve(val);
    };
    const timer = setTimeout(() => done(nativeMonitors), timeoutMs);
    monitorWaiters.push((val) => {
      clearTimeout(timer);
      done(val);
    });
    sendHelperCmd("MONITORS");
  });
}

function setPowerActive(active) {
  if (active) {
    if (powerBlockerId === null || !powerSaveBlocker.isStarted(powerBlockerId)) {
      powerBlockerId = powerSaveBlocker.start("prevent-display-sleep");
    }
  } else {
    if (powerBlockerId !== null && powerSaveBlocker.isStarted(powerBlockerId)) {
      powerSaveBlocker.stop(powerBlockerId);
    }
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

function sendSasPipe() {
  return new Promise((resolve) => {
    const client = net.connect("\\\\.\\pipe\\ZEZHAconnectSAS");
    let done = false;
    let resp = "";
    const finish = (ok, message) => {
      if (done) return;
      done = true;
      try {
        client.destroy();
      } catch {}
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
      finish(
        false,
        "Ctrl+Alt+Del needs the optional Windows Service. Run resources\\install-service.bat as Administrator on Laptop 1."
      )
    );
  });
}

function createWindow() {
  win = new BrowserWindow({
    width: 640,
    height: 820,
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false,
    },
  });
  win.loadFile(path.join(__dirname, "index.html"));
}

app.whenReady().then(() => {
  const id = loadDeviceIdentity();
  if (app.isPackaged) {
    try {
      app.setLoginItemSettings({ openAtLogin: Boolean(id.autoStart) });
    } catch {}
  }
  startInputHelper();
  createWindow();
});

app.on("before-quit", () => {
  isQuitting = true;
  setPowerActive(false);
  sendHelperCmd("R");
  for (const f of incomingFiles.values()) {
    try {
      f.stream.end();
    } catch {}
  }
  incomingFiles.clear();
  try {
    inputProcess?.kill();
  } catch {}
});

app.on("window-all-closed", () => {
  isQuitting = true;
  setPowerActive(false);
  sendHelperCmd("R");
  try {
    inputProcess?.kill();
  } catch {}
  if (process.platform !== "darwin") app.quit();
});

ipcMain.handle("get-monitors", async () => {
  const displays = screen.getAllDisplays();
  const primaryDisplay = screen.getPrimaryDisplay();
  const [sources, nMons] = await Promise.all([
    desktopCapturer.getSources({
      types: ["screen"],
      thumbnailSize: { width: 0, height: 0 },
    }),
    queryNativeMonitors(),
  ]);

  const list = displays.map((d, idx) => {
    const src =
      sources.find((s) => String(s.display_id) === String(d.id)) || sources[idx] || sources[0];
    const sf = d.scaleFactor || 1;
    const expectedX = Math.round(d.bounds.x * sf);
    const expectedY = Math.round(d.bounds.y * sf);
    const expectedW = Math.round(d.bounds.width * sf);
    const expectedH = Math.round(d.bounds.height * sf);
    const matchedNative =
      nMons.find((m) => Math.abs(m.offsetX - expectedX) <= 4 && Math.abs(m.offsetY - expectedY) <= 4) ||
      nMons.find((m) => d.id === primaryDisplay.id && m.primary) ||
      nMons[idx] ||
      null;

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

  // Sort so primary is index 0
  list.sort((a, b) => (a.primary === b.primary ? a.index - b.index : a.primary ? -1 : 1));
  return list.map((m, i) => ({ ...m, index: i }));
});

ipcMain.on("input", (_e, cmd) => {
  const s = String(cmd);
  if (s.charCodeAt(0) === 77 && s.charCodeAt(1) === 32) {
    queueMoveHelperCmd(s);
  } else {
    // Flush latest pending move before click/key so button lands at exact pixel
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
  if (!active) sendHelperCmd("R");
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
  };
});

ipcMain.handle("save-device-code", async (_e, code) => {
  const clean = String(code || "").replace(/\D/g, "");
  const data = loadDeviceIdentity();
  if (/^\d{9}$/.test(clean)) {
    data.deviceCode = clean;
    saveDeviceIdentity(data);
  }
  return { deviceCode: data.deviceCode, deviceSecret: data.deviceSecret };
});

ipcMain.handle("get-trusted-viewers", async () => loadDeviceIdentity().trustedViewers || []);

ipcMain.handle("add-trusted-viewer", async (_e, entry) => {
  const userId = String(entry?.userId || "").trim();
  const data = loadDeviceIdentity();
  if (!userId) return data.trustedViewers || [];
  const list = data.trustedViewers.filter((v) => v.userId !== userId);
  list.push({
    userId,
    email: String(entry?.email || ""),
    name: String(entry?.name || ""),
    approvedAt: new Date().toISOString(),
  });
  data.trustedViewers = list.slice(-20);
  saveDeviceIdentity(data);
  return data.trustedViewers;
});

ipcMain.handle("revoke-trusted-viewers", async () => {
  const data = loadDeviceIdentity();
  data.trustedViewers = [];
  saveDeviceIdentity(data);
  appendAudit("trust_revoked", "Cleared all trusted viewers");
  return [];
});

ipcMain.handle("add-blocked-user", async (_e, entry) => {
  const userId = String(entry?.userId || "").trim();
  const data = loadDeviceIdentity();
  if (!userId) return data.blockedUsers || [];
  data.trustedViewers = data.trustedViewers.filter((v) => v.userId !== userId);
  if (!data.blockedUsers.some((u) => u.userId === userId)) {
    data.blockedUsers.push({
      userId,
      email: String(entry?.email || ""),
      blockedAt: new Date().toISOString(),
    });
  }
  saveDeviceIdentity(data);
  appendAudit("user_blocked", entry?.email || userId);
  return data.blockedUsers;
});

ipcMain.handle("clear-blocked-users", async () => {
  const data = loadDeviceIdentity();
  data.blockedUsers = [];
  saveDeviceIdentity(data);
  appendAudit("blocked_cleared", "Cleared block list");
  return [];
});

ipcMain.handle("set-device-password", async (_e, password) => {
  const data = loadDeviceIdentity();
  const pw = String(password || "");
  if (!pw) {
    data.passwordSalt = "";
    data.passwordHash = "";
    saveDeviceIdentity(data);
    appendAudit("password_cleared");
    return { hasPassword: false };
  }
  const salt = crypto.randomBytes(16).toString("hex");
  data.passwordSalt = salt;
  data.passwordHash = hashPassword(pw, salt);
  saveDeviceIdentity(data);
  appendAudit("password_updated");
  return { hasPassword: true };
});

ipcMain.handle("verify-device-password", async (_e, password) => verifyDevicePassword(password));

ipcMain.handle("set-auto-start", async (_e, enabled) => {
  const data = loadDeviceIdentity();
  data.autoStart = Boolean(enabled);
  saveDeviceIdentity(data);
  if (app.isPackaged) {
    try {
      app.setLoginItemSettings({ openAtLogin: data.autoStart });
    } catch {}
  }
  appendAudit("auto_start", String(data.autoStart));
  return { autoStart: data.autoStart };
});

ipcMain.handle("read-clipboard", async () => {
  try {
    return clipboard.readText() || "";
  } catch {
    return "";
  }
});

ipcMain.handle("write-clipboard", async (_e, text) => {
  try {
    clipboard.writeText(String(text ?? ""));
    return true;
  } catch {
    return false;
  }
});

ipcMain.handle("file-begin", async (_e, meta) => {
  try {
    const baseDir = path.join(app.getPath("downloads"), "ZEZHAconnect");
    const rel = sanitizeRelPath(meta?.relPath || meta?.name);
    const fullPath = path.join(baseDir, rel);
    const resolvedBase = path.resolve(baseDir) + path.sep;
    const resolvedFull = path.resolve(fullPath);
    if (!resolvedFull.startsWith(resolvedBase)) {
      return { ok: false, error: "Blocked unsafe path" };
    }
    fs.mkdirSync(path.dirname(resolvedFull), { recursive: true });
    const stream = fs.createWriteStream(resolvedFull);
    incomingFiles.set(String(meta.id), {
      stream,
      fullPath: resolvedFull,
      written: 0,
      total: Number(meta.size) || 0,
    });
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
  for (const p of result.filePaths) {
    const base = mode === "folder" ? path.dirname(p) : path.dirname(p);
    collectFilesRecursive(p, base, files);
  }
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

ipcMain.handle("send-sas", async () => {
  const res = await sendSasPipe();
  appendAudit("send_sas", res.ok ? "ok" : res.message);
  return res;
});

ipcMain.handle("append-audit", async (_e, event, detail) => {
  appendAudit(event, detail);
});

ipcMain.handle("get-audit-log", async () => readAudit(40));
