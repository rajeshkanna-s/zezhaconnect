const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("zezhAgent", {
  getMonitors: () => ipcRenderer.invoke("get-monitors"),
  input: (cmd) => ipcRenderer.send("input", cmd),
  setSessionActive: (active) => ipcRenderer.send("session-active", Boolean(active)),
  updateTrayCode: (code) => ipcRenderer.send("update-tray-code", code),

  getDeviceIdentity: () => ipcRenderer.invoke("get-device-identity"),
  saveDeviceCode: (code) => ipcRenderer.invoke("save-device-code", code),
  getTrustedViewers: () => ipcRenderer.invoke("get-trusted-viewers"),
  addTrustedViewer: (entry) => ipcRenderer.invoke("add-trusted-viewer", entry),
  revokeTrustedViewers: () => ipcRenderer.invoke("revoke-trusted-viewers"),
  addBlockedUser: (entry) => ipcRenderer.invoke("add-blocked-user", entry),
  clearBlockedUsers: () => ipcRenderer.invoke("clear-blocked-users"),
  setDevicePassword: (pw) => ipcRenderer.invoke("set-device-password", pw),
  verifyDevicePassword: (pw) => ipcRenderer.invoke("verify-device-password", pw),
  setAutoStart: (enabled) => ipcRenderer.invoke("set-auto-start", Boolean(enabled)),
  setLiteWallpaper: (enabled) => ipcRenderer.invoke("set-lite-wallpaper", Boolean(enabled)),
  systemAction: (action) => ipcRenderer.invoke("system-action", action),

  readClipboard: () => ipcRenderer.invoke("read-clipboard"),
  writeClipboard: (text) => ipcRenderer.invoke("write-clipboard", text),
  readClipboardImage: () => ipcRenderer.invoke("read-clipboard-image"),
  writeClipboardImage: (base64) => ipcRenderer.invoke("write-clipboard-image", base64),

  fmList: (dirPath) => ipcRenderer.invoke("fm-list", dirPath),
  fmStatFile: (fullPath) => ipcRenderer.invoke("fm-stat-file", fullPath),
  fileBegin: (meta) => ipcRenderer.invoke("file-begin", meta),
  fileChunk: (id, chunk) => ipcRenderer.invoke("file-chunk", id, chunk),
  fileEnd: (id) => ipcRenderer.invoke("file-end", id),
  pickOutgoingFiles: (mode) => ipcRenderer.invoke("pick-outgoing-files", mode),
  readFileChunk: (fullPath, offset, length) =>
    ipcRenderer.invoke("read-file-chunk", fullPath, offset, length),
  openDownloads: () => ipcRenderer.invoke("open-downloads"),

  checkUpdate: () => ipcRenderer.invoke("check-update"),
  openUrl: (url) => ipcRenderer.invoke("open-url", url),
  sendSas: () => ipcRenderer.invoke("send-sas"),
  appendAudit: (event, detail) => ipcRenderer.invoke("append-audit", event, detail),
  getAuditLog: () => ipcRenderer.invoke("get-audit-log"),
});
