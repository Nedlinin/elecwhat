const { contextBridge, ipcRenderer } = require("electron");

// DevTools also uses this session, but has no isolated preload world.
if (process.contextIsolated) {
  contextBridge.exposeInMainWorld("__testIpc", {
    invoke: (channel, ...args) => ipcRenderer.invoke(channel, ...args),
    sendSync: (channel, ...args) => ipcRenderer.sendSync(channel, ...args),
  });
  contextBridge.executeInMainWorld({
    func: () => {
      // Installed before the production wrapper so it receives exactly what would reach the platform.
      window.__notifications = [];
      window.Notification = class extends EventTarget {
        static permission = "granted";
        static requestPermission() {
          return Promise.resolve("granted");
        }
        constructor(title, options) {
          super();
          this.title = title;
          this.options = options;
          this.listeners = [];
          window.__notifications.push(this);
        }
        addEventListener(type, listener, options) {
          this.listeners.push(type);
          super.addEventListener(type, listener, options);
        }
      };
    },
  });
}
