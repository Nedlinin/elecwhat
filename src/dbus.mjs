import dbus from "@homebridge/dbus-native";
import * as os from "node:os";
import * as path from "node:path";
import { app } from "electron";
import { toggleVisibility, windowShow } from "./util.mjs";
import { consola } from "consola";

const SERVICE_NAME = "fr.carru.elecwhat";
const OBJECT_PATH = "/" + SERVICE_NAME.replaceAll(".", "/");

export class Dbus {
  sessionBus = null;
  window = null;
  serialCounter = 0;
  ready = false;
  // Latest observed unread count, published once registration is ready.
  count = 0;

  constructor(window) {
    if (os.platform() !== "linux") {
      return;
    }
    this.window = window;

    try {
      this.sessionBus = dbus.sessionBus();
    } catch (err) {
      this.sessionBus = null;
    }

    if (!this.sessionBus) {
      consola.error("DBus: not connected to session bus");
      return;
    }
    const bus = this.sessionBus;
    const disable = () => {
      if (this.sessionBus !== bus) return;
      consola.warn("DBus integration unavailable");
      this.end();
    };
    // Install before requestName: connection/handshake failures arrive asynchronously without a request callback.
    bus.connection.on("error", disable);
    bus.connection.on("end", disable);
    bus.connection.on("close", disable);
    try {
      bus.requestName(SERVICE_NAME, 0x4, (err, retCode) => {
        if (this.sessionBus !== bus) return;
        if (err || retCode !== 1) {
          disable();
          return;
        }
        try {
          bus.exportInterface(
            {
              Show: () => {
                if (this.window) windowShow(this.window);
              },
              Hide: () => {
                this.window?.hide();
              },
              Visible: () => {
                return this.window?.isVisible() ?? false;
              },
              ToggleVisibility: () => {
                if (this.window) return toggleVisibility(this.window);
                else return false;
              },
              Quit: () => {
                app.quit();
              },
            },
            OBJECT_PATH,
            {
              name: SERVICE_NAME,
              methods: {
                Show: ["", ""],
                Hide: ["", ""],
                ToggleVisibility: ["", "b"],
                Visible: ["", "b"],
                Quit: ["", ""],
              },
            },
          );
          this.ready = true;
          consola.info("DBus registered:", SERVICE_NAME);
          this.setBadgeCount(this.count);
        } catch {
          disable();
        }
      });
    } catch {
      disable();
    }
  }

  setBadgeCount(number) {
    this.count = number;
    if (!this.ready || !this.sessionBus) return;
    // https://wiki.ubuntu.com/Unity/LauncherAPI
    // gnome dash-to-dock: https://github.com/micheleg/dash-to-dock/blob/b96a003bec758fc35efb0f4e5134030a921c418b/launcherAPI.js#L14-L21
    // kde plasma: https://github.com/KDE/plasma-desktop/commit/e284e9dc17051f22d05985e218fa44ddaba78de5
    const hint = process.env.BAMF_DESKTOP_FILE_HINT;
    const snap = process.env.SNAP;
    const flatpakId = process.env.FLATPAK_ID;
    const desktopFile = hint
      ? path.basename(hint)
      : flatpakId
        ? `${flatpakId}.desktop`
        : snap
          ? "elecwhat_elecwhat.desktop"
          : "elecwhat.desktop";
    try {
      this.sessionBus.connection.message({
        type: dbus.messageType.signal,
        serial: ++this.serialCounter,
        path: "/",
        interface: "com.canonical.Unity.LauncherEntry",
        member: "Update",
        signature: "sa{sv}",
        body: [
          `application://${desktopFile}`,
          [
            ["count", ["x", number]],
            ["count-visible", ["b", number !== 0]],
          ],
        ],
      });
    } catch {
      this.end();
    }
  }

  end() {
    const bus = this.sessionBus;
    this.sessionBus = null;
    this.ready = false;
    this.window = null;
    try {
      bus?.connection.end();
    } catch {
      // Disposal also covers a transport that is already disconnected.
    }
  }
}
