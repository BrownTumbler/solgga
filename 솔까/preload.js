const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('solcaDemo', {
  enter: () => ipcRenderer.invoke('demo:enter'),
  setState: (state) => ipcRenderer.invoke('demo:set-state', state),
  get: () => ipcRenderer.invoke('demo:get'),
  onState: (callback) => ipcRenderer.on('demo:state-update', (_event, data) => callback(data)),
  iconMenu: (x, y) => ipcRenderer.send('icon:contextmenu', x, y)
});