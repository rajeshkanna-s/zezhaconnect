const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("zezhAgent", {
  getScreenSource: () => ipcRenderer.invoke("get-screen-source"),
  input: (cmd) => ipcRenderer.send("input", cmd),
  setSessionActive: (active) => ipcRenderer.send("session-active", Boolean(active)),
  getDeviceIdentity: () => ipcRenderer.invoke("get-device-identity"),
  saveDeviceCode: (code) => ipcRenderer.invoke("save-device-code", code),
  getTrustedViewers: () => ipcRenderer.invoke("get-trusted-viewers"),
  addTrustedViewer: (entry) => ipcRenderer.invoke("add-trusted-viewer", entry),
  revokeTrustedViewers: () => ipcRenderer.invoke("revoke-trusted-viewers"),
});
