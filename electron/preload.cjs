const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("sampler", {
  invoke(channel, payload) {
    return ipcRenderer.invoke(channel, payload);
  },
  on(event, cb) {
    const listener = (_event, data) => cb(data);
    ipcRenderer.on(event, listener);
    return () => ipcRenderer.removeListener(event, listener);
  },
});
