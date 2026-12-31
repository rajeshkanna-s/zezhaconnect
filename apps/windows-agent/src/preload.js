const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("zezhAgent", {
  getScreenSource: () => ipcRenderer.invoke("get-screen-source"),
  input: (cmd) => ipcRenderer.send("input", cmd),
  setSessionActive: (active) => ipcRenderer.send("session-active", Boolean(active)),
});
