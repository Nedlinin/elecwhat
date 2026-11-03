const { contextBridge, ipcRenderer } = require("electron");

// DevTools also uses this session, but has no isolated preload world.
if (process.contextIsolated) {
  contextBridge.exposeInMainWorld("__testIpc", {
    invoke: (channel, ...args) => ipcRenderer.invoke(channel, ...args),
  });
  contextBridge.executeInMainWorld({
    func: () => {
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
          window.__notifications.push(this);
        }
      };
    },
  });
}
