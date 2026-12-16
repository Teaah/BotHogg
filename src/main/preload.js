const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('bothogg', {
  init: () => ipcRenderer.invoke('init'),
  saveSettings: (s) => ipcRenderer.invoke('settings:save', s),
  start: (keys, remember) => ipcRenderer.invoke('bot:start', { keys, remember }),
  stop: () => ipcRenderer.invoke('bot:stop'),
  forgetKeys: () => ipcRenderer.invoke('keys:forget'),
  openData: () => ipcRenderer.invoke('data:open'),
  twitchConnect: () => ipcRenderer.invoke('twitch:connect'),
  twitchCancel: () => ipcRenderer.invoke('twitch:cancel'),
  twitchDisconnect: () => ipcRenderer.invoke('twitch:disconnect'),
  onTwitchAuth: (cb) => ipcRenderer.on('twitch:auth', (_e, d) => cb(d)),
  onLog: (cb) => ipcRenderer.on('log', (_e, d) => cb(d)),
  onStatus: (cb) => ipcRenderer.on('status', (_e, d) => cb(d))
});
