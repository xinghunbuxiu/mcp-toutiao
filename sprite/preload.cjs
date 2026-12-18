const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('sprite', {
  snapshot: () => ipcRenderer.invoke('sprite:snapshot'),
  open: (view) => ipcRenderer.invoke('sprite:open', view),
  restart: () => ipcRenderer.invoke('sprite:restart'),
  quit: () => ipcRenderer.invoke('sprite:quit'),
});
