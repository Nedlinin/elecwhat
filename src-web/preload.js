const { contextBridge, ipcRenderer, webFrame } = require("electron");

// const { isDebug } = require("../src/util.mjs");
const isDebug = process?.env?.DEBUG == 1;

if (
  process.isMainFrame &&
  (location.origin === "https://web.whatsapp.com" || (isDebug && location.protocol === "file:"))
) {
  contextBridge.exposeInMainWorld("ipc", {
    debug: isDebug,
    notifyEv: () => ipcRenderer.invoke("notifyEv"),
    open: (url) => ipcRenderer.invoke("open", url),
    stateGet: (name) => ipcRenderer.invoke("stateGet", name),
    windowToggle: () => ipcRenderer.invoke("windowToggle"),
    ...(isDebug && {
      ping: () => ipcRenderer.invoke("ping"),
    }),
  });

  contextBridge.executeInMainWorld({
    func: () => {
      const NativeNotification = window.Notification;
      // shortcut: notifications before stateGet resolves omit the prefix; revisit if document-start notifications need it.
      let prefix = "";
      void window.ipc.stateGet("notifPrefix").then((value) => {
        prefix = value;
      });
      window.Notification = new Proxy(NativeNotification, {
        construct(target, args) {
          const notification = new target(`${prefix}${args[0]}`, args[1]);
          notification.addEventListener("click", () => void window.ipc.notifyEv());
          return notification;
        },
      });
    },
  });
}

webFrame.setVisualZoomLevelLimits(1, 3);
