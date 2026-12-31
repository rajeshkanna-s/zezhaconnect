const {
  app,
  BrowserWindow,
  ipcMain,
  desktopCapturer,
  screen,
  powerSaveBlocker,
} = require("electron");
const path = require("path");
const fs = require("fs");
const crypto = require("crypto");
const { spawn } = require("child_process");

function getIdentityPath() {
  return path.join(app.getPath("userData"), "device-identity.json");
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
      createdAt: new Date().toISOString(),
    };
    saveDeviceIdentity(data);
  }
  if (!Array.isArray(data.trustedViewers)) {
    data.trustedViewers = [];
  }
  return data;
}

function saveDeviceIdentity(data) {
  const file = getIdentityPath();
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(data, null, 2), "utf8");
  } catch {}
}

// Prevent Chromium from throttling WebRTC screen encoding when minimized/unfocused
app.commandLine.appendSwitch("disable-renderer-backgrounding");
app.commandLine.appendSwitch("disable-background-timer-throttling");
app.commandLine.appendSwitch("disable-backgrounding-occluded-windows");

let win = null;
let inputProcess = null;
let isQuitting = false;
let powerBlockerId = null;
let nativeScreen = null;
let stdoutBuf = "";
let screenWaiters = [];

function getHelperPath() {
  return app.isPackaged
    ? path.join(process.resourcesPath, "zezh-input.exe")
    : path.join(__dirname, "..", "native", "zezh-input.exe");
}

function handleHelperLine(line) {
  if (line.startsWith("SCREEN ")) {
    const p = line.trim().split(/\s+/);
    if (p.length >= 9) {
      nativeScreen = {
        vx: parseInt(p[1], 10) || 0,
        vy: parseInt(p[2], 10) || 0,
        vw: parseInt(p[3], 10) || 1920,
        vh: parseInt(p[4], 10) || 1080,
        offsetX: parseInt(p[5], 10) || 0,
        offsetY: parseInt(p[6], 10) || 0,
        width: parseInt(p[7], 10) || 1920,
        height: parseInt(p[8], 10) || 1080,
      };
    }
    const waiters = screenWaiters;
    screenWaiters = [];
    waiters.forEach((fn) => fn(nativeScreen));
  }
}

function startInputHelper() {
  if (process.platform !== "win32" || inputProcess) return;
  const helperPath = getHelperPath();
  if (!fs.existsSync(helperPath)) {
    console.error("Missing zezh-input.exe at", helperPath);
    return;
  }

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

  sendHelperCmd("SCREEN");
}

function sendHelperCmd(cmd) {
  try {
    if (inputProcess && inputProcess.stdin && inputProcess.stdin.writable) {
      inputProcess.stdin.write(cmd + "\n");
    }
  } catch {}
}

function queryNativeScreen(timeoutMs = 600) {
  return new Promise((resolve) => {
    if (!inputProcess || !inputProcess.stdin.writable) {
      resolve(nativeScreen);
      return;
    }
    let settled = false;
    const done = (val) => {
      if (settled) return;
      settled = true;
      resolve(val);
    };
    const timer = setTimeout(() => done(nativeScreen), timeoutMs);
    screenWaiters.push((val) => {
      clearTimeout(timer);
      done(val);
    });
    sendHelperCmd("SCREEN");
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

function createWindow() {
  win = new BrowserWindow({
    width: 560,
    height: 740,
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
  startInputHelper();
  createWindow();
});

app.on("before-quit", () => {
  isQuitting = true;
  setPowerActive(false);
  sendHelperCmd("R");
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

ipcMain.handle("get-screen-source", async () => {
  const display = screen.getPrimaryDisplay();
  const [sources, nScreen] = await Promise.all([
    desktopCapturer.getSources({
      types: ["screen"],
      thumbnailSize: { width: 0, height: 0 },
    }),
    queryNativeScreen(),
  ]);
  const matched =
    sources.find((s) => String(s.display_id) === String(display.id)) || sources[0];
  const sf = display.scaleFactor || 1;
  return {
    sourceId: matched?.id,
    offsetX: nScreen ? nScreen.offsetX : Math.round(display.bounds.x * sf),
    offsetY: nScreen ? nScreen.offsetY : Math.round(display.bounds.y * sf),
    width: nScreen ? nScreen.width : Math.round(display.bounds.width * sf),
    height: nScreen ? nScreen.height : Math.round(display.bounds.height * sf),
  };
});

ipcMain.on("input", (_e, cmd) => {
  sendHelperCmd(String(cmd));
});

ipcMain.on("session-active", (_e, active) => {
  setPowerActive(Boolean(active));
  if (!active) sendHelperCmd("R");
});

ipcMain.handle("get-device-identity", async () => {
  return loadDeviceIdentity();
});

ipcMain.handle("save-device-code", async (_e, code) => {
  const clean = String(code || "").replace(/\D/g, "");
  if (!/^\d{9}$/.test(clean)) return loadDeviceIdentity();
  const data = loadDeviceIdentity();
  data.deviceCode = clean;
  saveDeviceIdentity(data);
  return data;
});

ipcMain.handle("get-trusted-viewers", async () => {
  return loadDeviceIdentity().trustedViewers || [];
});

ipcMain.handle("add-trusted-viewer", async (_e, entry) => {
  const userId = String(entry?.userId || "").trim();
  if (!userId) return loadDeviceIdentity().trustedViewers || [];
  const data = loadDeviceIdentity();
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
  return [];
});
