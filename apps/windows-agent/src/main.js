const { app, BrowserWindow, ipcMain, desktopCapturer, screen } = require("electron");
const path = require("path");
const { spawn } = require("child_process");

let win = null;
let inputProcess = null;
let isQuitting = false;

function startInputHelper() {
  if (process.platform !== "win32") return;
  const ps = `
Add-Type @"
using System;
using System.Runtime.InteropServices;
public class ZInput {
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int X, int Y);
  [DllImport("user32.dll")] public static extern void mouse_event(uint dwFlags, uint dx, uint dy, int dwData, UIntPtr dwExtraInfo);
  [DllImport("user32.dll")] public static extern void keybd_event(byte bVk, byte bScan, uint dwFlags, UIntPtr dwExtraInfo);
}
"@
[ZInput]::SetProcessDPIAware() | Out-Null
while ($true) {
  $line = [Console]::ReadLine()
  if ($null -eq $line) { break }
  $p = $line.Split(' ')
  try {
    switch ($p[0]) {
      'MOVE' {
        [ZInput]::SetCursorPos([int]$p[1], [int]$p[2]) | Out-Null
      }
      'DOWN' {
        [ZInput]::SetCursorPos([int]$p[2], [int]$p[3]) | Out-Null
        if ($p[1] -eq '0') { [ZInput]::mouse_event(0x0002, 0, 0, 0, [UIntPtr]::Zero) }
        elseif ($p[1] -eq '2') { [ZInput]::mouse_event(0x0008, 0, 0, 0, [UIntPtr]::Zero) }
        else { [ZInput]::mouse_event(0x0020, 0, 0, 0, [UIntPtr]::Zero) }
      }
      'UP' {
        [ZInput]::SetCursorPos([int]$p[2], [int]$p[3]) | Out-Null
        if ($p[1] -eq '0') { [ZInput]::mouse_event(0x0004, 0, 0, 0, [UIntPtr]::Zero) }
        elseif ($p[1] -eq '2') { [ZInput]::mouse_event(0x0010, 0, 0, 0, [UIntPtr]::Zero) }
        else { [ZInput]::mouse_event(0x0040, 0, 0, 0, [UIntPtr]::Zero) }
      }
      'WHEEL' {
        [ZInput]::mouse_event(0x0800, 0, 0, [int]$p[1], [UIntPtr]::Zero)
      }
      'KEYDOWN' {
        $ext = if ($p.Length -ge 3 -and $p[2] -eq '1') { 1 } else { 0 }
        [ZInput]::keybd_event([byte][int]$p[1], 0, [uint32]$ext, [UIntPtr]::Zero)
      }
      'KEYUP' {
        $ext = if ($p.Length -ge 3 -and $p[2] -eq '1') { 3 } else { 2 }
        [ZInput]::keybd_event([byte][int]$p[1], 0, [uint32]$ext, [UIntPtr]::Zero)
      }
      'RELEASEALL' {
        foreach ($vk in @(160,161,162,163,164,165,91,92)) {
          $ext = if ($vk -in @(163,165,91,92)) { 3 } else { 2 }
          [ZInput]::keybd_event([byte]$vk, 0, [uint32]$ext, [UIntPtr]::Zero)
        }
      }
    }
  } catch {}
}`;
  inputProcess = spawn(
    "powershell.exe",
    ["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", ps],
    { windowsHide: true }
  );
  inputProcess.on("exit", () => {
    inputProcess = null;
    if (!isQuitting) setTimeout(startInputHelper, 1000);
  });
  inputProcess.on("error", () => {
    inputProcess = null;
  });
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
  try {
    inputProcess?.kill();
  } catch {}
});

app.on("window-all-closed", () => {
  isQuitting = true;
  try {
    inputProcess?.kill();
  } catch {}
  if (process.platform !== "darwin") app.quit();
});

ipcMain.handle("get-screen-source", async () => {
  const display = screen.getPrimaryDisplay();
  const sources = await desktopCapturer.getSources({
    types: ["screen"],
    thumbnailSize: { width: 0, height: 0 },
  });
  const matched =
    sources.find((s) => String(s.display_id) === String(display.id)) || sources[0];
  const sf = display.scaleFactor || 1;
  return {
    sourceId: matched?.id,
    offsetX: Math.round(display.bounds.x * sf),
    offsetY: Math.round(display.bounds.y * sf),
    width: Math.round(display.bounds.width * sf),
    height: Math.round(display.bounds.height * sf),
  };
});

ipcMain.on("input", (_e, cmd) => {
  try {
    if (inputProcess && inputProcess.stdin.writable) {
      inputProcess.stdin.write(String(cmd) + "\n");
    }
  } catch {}
});
