const { contextBridge, ipcRenderer } = require("electron");

console.log("preload loaded");

contextBridge.exposeInMainWorld("ipcRenderer", {
  on(channel, callback) {
    ipcRenderer.on(channel, (_event, payload) => callback(payload));
  },
  send(channel, ...args) {
    ipcRenderer.send(channel, ...args);
  },
});
