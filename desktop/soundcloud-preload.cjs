const { contextBridge, ipcRenderer } = require('electron');
const call = (action, ...args) => ipcRenderer.invoke('neyami:desktop-soundcloud:' + action, ...args);
contextBridge.exposeInMainWorld('neyamiDesktopSoundCloud', Object.freeze({
  status: () => call('status'),
  begin: () => call('begin'),
  open: () => call('open'),
  cancel: () => call('cancel'),
  items: (key, cursor, query) => call('items', key, cursor, query),
  disconnect: () => call('disconnect'),
  reset: () => call('reset'),
}));
