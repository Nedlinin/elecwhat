const { contextBridge, ipcRenderer, webFrame } = require("electron");

// const { isDebug } = require("../src/util.mjs");
const isDebug = process?.env?.DEBUG == 1;
const recoveryPage =
  location.protocol === "file:" &&
  location.pathname.endsWith("/src-web/recovery.html") &&
  !location.search &&
  !location.hash;

if (process.isMainFrame && recoveryPage) {
  contextBridge.exposeInMainWorld("recovery", {
    state: () => ipcRenderer.invoke("recovery-state"),
    retry: () => ipcRenderer.invoke("recovery-retry"),
    onStatus: (callback) => ipcRenderer.on("recovery-status", (_event, status) => callback(status)),
  });
}

if (
  process.isMainFrame &&
  (location.origin === "https://web.whatsapp.com" ||
    (isDebug && location.protocol === "file:" && location.pathname.endsWith("/static/debug.html")))
) {
  contextBridge.exposeInMainWorld("ipc", {
    debug: isDebug,
    notifyEv: () => ipcRenderer.invoke("notifyEv"),
    open: (url) => ipcRenderer.invoke("open", url),
    stateGet: (name) => ipcRenderer.invoke("stateGet", name),
    windowToggle: () => ipcRenderer.invoke("windowToggle"),
    ...(isDebug && {
      ping: () => ipcRenderer.invoke("ping"),
      restore: () => ipcRenderer.invoke("restore"),
    }),
  });

  // Document-start install keeps early page calls behind policy; the original constructor stays in this closure.
  contextBridge.executeInMainWorld({
    func: (readPolicy, focus) => {
      const NativeNotification = window.Notification;
      if (typeof NativeNotification !== "function") return;
      // Read per construction so toggles apply live; any unexpected read suppresses delivery (saved mute may be on).
      const policy = () => {
        try {
          const value = readPolicy();
          if (
            typeof value?.mute === "boolean" &&
            typeof value.hidePreviews === "boolean" &&
            typeof value.prefix === "string"
          )
            return value;
        } catch {
          // fall through to suppression
        }
        return null;
      };
      // Muted construction never reaches the platform; this handle only supports listeners and close.
      class MutedNotification extends EventTarget {
        #closed = false;
        constructor() {
          super();
          for (const type of ["click", "show", "error", "close"]) {
            this[`on${type}`] = null;
            this.addEventListener(type, (event) => {
              const handler = this[`on${type}`];
              if (typeof handler === "function") handler.call(this, event);
            });
          }
        }
        close() {
          if (this.#closed) return;
          this.#closed = true;
          this.dispatchEvent(new Event("close"));
        }
      }
      const Notification = new Proxy(NativeNotification, {
        construct(target, [title, options]) {
          const current = policy();
          if (!current || current.mute) return new MutedNotification();
          // Hidden previews forward only an allowlisted, non-identifying payload.
          const notification = current.hidePreviews
            ? new target("elecwhat", {
                body: "New notification",
                ...(typeof options?.silent === "boolean" && { silent: options.silent }),
              })
            : new target(`${current.prefix}${title}`, options);
          notification.addEventListener("click", () => void focus());
          return notification;
        },
      });
      // Instances and the prototype must not lead back to the unwrapped constructor.
      Object.defineProperty(NativeNotification.prototype, "constructor", { value: Notification });
      window.Notification = Notification;
    },
    args: [() => ipcRenderer.sendSync("notification-policy"), () => ipcRenderer.invoke("notifyEv")],
  });
}

webFrame.setVisualZoomLevelLimits(1, 3);
