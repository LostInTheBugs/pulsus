'use strict';
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('pulsus', {
  onSnapshot: cb => ipcRenderer.on('snapshot', (_e, snap) => cb(snap)),
  onSlaves: cb => ipcRenderer.on('slaves', (_e, list) => cb(list)),
  onConfig: cb => ipcRenderer.on('config', (_e, cfg) => cb(cfg)),
  getConfig: () => ipcRenderer.invoke('config:get'),
  setConfig: patch => ipcRenderer.invoke('config:set', patch),
  listSlaves: () => ipcRenderer.invoke('slaves:list'),
  setSlave: (id, action) => ipcRenderer.invoke('slaves:set', id, action),
  authRegenerate: () => ipcRenderer.invoke('auth:regenerate'),
  openDashboard: () => ipcRenderer.invoke('open:dashboard'),
  openSettings: () => ipcRenderer.invoke('open:settings'),
  refresh: () => ipcRenderer.invoke('sysinfo:refresh'),
  getHistory: () => ipcRenderer.invoke('history:get'),
  getPerfStats: () => ipcRenderer.invoke('perf:stats'),
  checkUpdate: () => ipcRenderer.invoke('update:check'),
  getUpdate: () => ipcRenderer.invoke('update:last'),
  openUpdate: url => ipcRenderer.invoke('update:open', url),
  downloadUpdate: release => ipcRenderer.invoke('update:download', release),
  showDiff: () => ipcRenderer.invoke('update:diff'),
  onDiffData: cb => ipcRenderer.on('update:diff-data', (_e, releases) => cb(releases))
});
