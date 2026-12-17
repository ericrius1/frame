'use strict';
// One small bridge for every Frame window: IPC on "frame:*" channels only.
const { contextBridge, ipcRenderer, webUtils } = require('electron');

const allowed = (channel) => typeof channel === 'string' && channel.startsWith('frame:');

contextBridge.exposeInMainWorld('frame', {
  send(channel, ...args) {
    if (allowed(channel)) ipcRenderer.send(channel, ...args);
  },
  invoke(channel, ...args) {
    if (!allowed(channel)) return Promise.reject(new Error(`Blocked channel ${channel}`));
    return ipcRenderer.invoke(channel, ...args);
  },
  on(channel, listener) {
    if (!allowed(channel)) return () => {};
    const wrapped = (_event, ...args) => listener(...args);
    ipcRenderer.on(channel, wrapped);
    return () => ipcRenderer.removeListener(channel, wrapped);
  },
  pathForFile(file) {
    return webUtils.getPathForFile(file);
  },
  params: Object.fromEntries(new URLSearchParams(globalThis.location ? globalThis.location.search : ''))
});
