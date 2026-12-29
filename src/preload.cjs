const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('wp', {
  platform: process.platform,
  binaries: () => ipcRenderer.invoke('app:binaries'),
  copy: (text) => ipcRenderer.invoke('app:copy', text),
  openInChrome: (url) => ipcRenderer.invoke('app:openInChrome', url),
  paste: () => ipcRenderer.invoke('app:paste'),
  resolveYouTube: (url) => ipcRenderer.invoke('yt:resolve', url),
  youTubeTitle: (url) => ipcRenderer.invoke('yt:title', url),
  ensureStremio: () => ipcRenderer.invoke('stremio:ensure'),
  subs: {
    search: (q) => ipcRenderer.invoke('subs:search', q),
    episodes: (id) => ipcRenderer.invoke('subs:episodes', id),
    list: (type, id) => ipcRenderer.invoke('subs:list', type, id),
    fetch: (url) => ipcRenderer.invoke('subs:fetch', url),
  },
  onMenu: (cb) => ipcRenderer.on('menu', (_e, id) => cb(id)),
  updates: {
    check: () => ipcRenderer.invoke('updates:check'),
    download: () => ipcRenderer.invoke('updates:download'),
  },
  setRoomState: (s) => ipcRenderer.invoke('app:roomState', s),
  host: {
    start: () => ipcRenderer.invoke('host:start'),
    stop: () => ipcRenderer.invoke('host:stop'),
    onLinkLive: (cb) => ipcRenderer.on('host:link-live', () => cb()),
    onProgress: (cb) => ipcRenderer.on('host:progress', (_e, stage) => cb(stage)),
  },
  mpv: {
    load: (url, title) => ipcRenderer.invoke('mpv:load', url, title),
    setPause: (p) => ipcRenderer.invoke('mpv:pause', p),
    seek: (t) => ipcRenderer.invoke('mpv:seek', t),
    setSpeed: (s) => ipcRenderer.invoke('mpv:speed', s),
    getState: () => ipcRenderer.invoke('mpv:state'),
    stop: () => ipcRenderer.invoke('mpv:stop'),
    onEvent: (cb) => ipcRenderer.on('mpv:event', (_e, ev) => cb(ev)),
  },
});
