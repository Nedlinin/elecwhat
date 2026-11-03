import { app, BrowserWindow, session, Menu, Tray, ipcMain, shell, Notification, dialog } from "electron";
import { readFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  bridgeStateKeys,
  isAppUrl,
  isBridgeSender,
  isExternalUrl,
  permissionAllowed,
  resolveUserAgent,
} from "./web-policy.mjs";
import {
  addAboutMenuItem,
  isDebug,
  toggleVisibility,
  windowShow,
  getUrl,
  loadUrl,
  replaceVariables,
  getIcon,
  getUserIcon,
  loadTranslations,
  getUnreadCountFromFavicon,
  convertWhatsAppUrl,
  urlScheme,
  defaultQuitOnClose,
} from "./util.mjs";
import contextMenu from "electron-context-menu";
import { debounce } from "lodash-es";
import { consola, LogLevels } from "consola";

import pkg from "../package.json" with { type: "json" };
import { JsonConfig } from "./json-config.mjs";
import { defaultKeys } from "./keys.mjs";
import { Dbus } from "./dbus.mjs";

function handleWhatsAppProtocol(window, url) {
  const webUrl = convertWhatsAppUrl(url);
  if (webUrl) {
    consola.info("Loading WhatsApp deep link");
    windowShow(window);
    // is there a way to pass it to the webapp without reloading?
    window.webContents.loadURL(webUrl).catch(() => consola.warn("Failed to load WhatsApp deep link"));
  }
}

function main() {
  consola.info("electron", process.versions.electron);
  const config = new JsonConfig(path.join(app.getPath("userData"), "config.json"));

  // Configure log level: CLI option takes priority over config option
  const cliLogLevel = process.argv.find((arg) => arg.startsWith("--log-level="))?.split("=")[1];
  const configLogLevel = config.get("log-level", "info");
  const logLevelStr = cliLogLevel || configLogLevel;
  consola.level = LogLevels[logLevelStr] ?? 3;

  consola.info("config file", config.file);

  const persistStateFileName = path.join(app.getPath("userData"), "persistent-state.json");
  const persistState = new JsonConfig(persistStateFileName);
  consola.info("state file", persistState.file);

  const state = {
    notifPrefix: config.get("notification-prefix", ""),
    showAtStartup: isDebug || config.get("show-at-startup", true),
    escToggle: config.get("esc-toggle-window", false),
    get windowBounds() {
      const bounds = persistState.get("window-bounds", { width: 1099, height: 800 });
      if (isDebug) {
        bounds.width += 1000;
      }
      return bounds;
    },
    get keys() {
      return { ...defaultKeys, ...config.get("keys", {}) };
    },
    get iconsDir() {
      return config.get("icons-directory", path.join(app.getPath("userData"), "user-icons"));
    },
  };

  if (config.get("quit-on-close", defaultQuitOnClose)) {
    state.showAtStartup = true;
  }

  const configuredUserAgent = config.get("user-agent");
  const userAgent = resolveUserAgent(process.versions.chrome, configuredUserAgent);
  if (configuredUserAgent !== undefined && configuredUserAgent !== userAgent) {
    consola.warn("Invalid user-agent override; using the default");
  }
  app.userAgentFallback = userAgent;
  const debugPath = path.join(app.getAppPath(), "static/debug.html");
  const debugUrl = isDebug ? pathToFileURL(debugPath).href : undefined;
  const isTrustedPage = (url) => isAppUrl(url) || (debugUrl !== undefined && url === debugUrl);
  const ownedContents = new Set();
  const callingContents = new Set();
  const openExternal = (url) => {
    if (isExternalUrl(url)) {
      shell.openExternal(url).catch(() => consola.warn("Failed to open external link"));
    }
  };
  const protectWindow = (window, calling = false) => {
    const contents = window.webContents;
    ownedContents.add(contents);
    if (calling) callingContents.add(contents);
    contents.once("destroyed", () => {
      ownedContents.delete(contents);
      callingContents.delete(contents);
    });
    const navigate = (event, url) => {
      if (event.isMainFrame === false) return;
      url ??= event.url;
      if (!isTrustedPage(url)) {
        event.preventDefault();
        openExternal(url);
      }
    };
    contents.on("will-frame-navigate", navigate);
    contents.on("will-redirect", navigate);
    contents.setWindowOpenHandler(({ url }) => {
      if (!isAppUrl(contents.getURL()) || !(url === "about:blank" || isExternalUrl(url))) {
        return { action: "deny" };
      }
      return {
        action: "allow",
        overrideBrowserWindowOptions: {
          webPreferences: { preload: undefined, nodeIntegration: false, contextIsolation: true, sandbox: true },
        },
        createWindow: (options) => {
          const popup = options.webContents;
          const authorize = (creator, event) => {
            const trusted =
              !contents.isDestroyed() &&
              ownedContents.has(contents) &&
              creator != null &&
              creator === contents.mainFrame &&
              isAppUrl(creator.url) &&
              isAppUrl(creator.origin) &&
              (event === undefined || (event.isMainFrame && event.url === url));
            if (trusted && (url === "about:blank" || isAppUrl(url))) {
              const child = new BrowserWindow(options);
              protectWindow(child, true);
            } else {
              event?.preventDefault();
              popup.on("will-frame-navigate", (navigation) => navigation.preventDefault());
              if (trusted) openExternal(url);
              // Return the native WebContents before disposing it; never create UI for rejected/external requests.
              setImmediate(() => {
                if (!popup.isDestroyed()) popup.destroy();
              });
            }
          };
          // noopener removes opener; only its first navigation can identify the creator. Blank has no navigation.
          if (popup.opener || url === "about:blank") authorize(popup.opener);
          else popup.once("will-frame-navigate", (event) => authorize(event.initiator, event));
          return popup;
        },
      };
    });
  };

  const createWindow = async () => {
    // Create the browser window.
    const mainWindow = new BrowserWindow({
      webPreferences: {
        preload: path.join(import.meta.dirname, "..", "src-web", "preload.js"),
        spellcheck: config.get("spellcheck", true),
      },
      show: state.showAtStartup,
      autoHideMenuBar: config.get("menu-bar-auto-hide", true),
      ...state.windowBounds,
    });
    protectWindow(mainWindow);

    if (!config.get("menu-bar", true)) {
      mainWindow.removeMenu();
    }

    if (isDebug || config.get("open-dev-tools", false)) {
      mainWindow.webContents.openDevTools();
    }

    if (config.get("register-url-scheme", true) && !app.isDefaultProtocolClient(urlScheme)) {
      consola.info(`Registering as default protocol client for ${urlScheme}://`);
      app.setAsDefaultProtocolClient(urlScheme);
    }

    // Sets the spellchecker langs
    const preferredLangs = app.getPreferredSystemLanguages();
    if (preferredLangs.length == 0) {
      preferredLangs.push("en-US");
    }
    consola.debug("preferredLangs", preferredLangs);

    const spellLangs = config.get("spellcheck-languages", preferredLangs);
    consola.debug("spellLangs", spellLangs);

    try {
      session.defaultSession.setSpellCheckerLanguages(spellLangs);
    } catch (err) {
      consola.error("setSpellCheckerLanguages", err);
    }

    const lang = preferredLangs[0];
    const translations = loadTranslations(lang);

    contextMenu({
      showSelectAll: false,
      showSaveImageAs: true,
      showSaveVideoAs: true,
      showSearchWithGoogle: false,
      showInspectElement: isDebug,
      labels: translations,
    });

    const saveBounds = () => {
      if (!isDebug && !mainWindow.isMinimized()) {
        persistState.set("window-bounds", mainWindow.getBounds());
      }
    };
    const closeChat = () => {
      // or use https://www.electronjs.org/docs/latest/tutorial/ipc#pattern-3-main-to-renderer
      mainWindow.webContents
        .executeJavaScript("try { ewCloseChat() } catch { console.warn('Failed to close chat') }")
        .catch(() => consola.warn("Failed to close chat"));
    };

    const debounced = debounce(saveBounds, 1000);
    mainWindow.on("move", debounced);
    mainWindow.on("resize", debounced);
    mainWindow.on("close", saveBounds);
    mainWindow.on("hide", () => {
      closeChat();
    });

    mainWindow.on("close", function (event) {
      if (config.get("quit-on-close", defaultQuitOnClose)) {
        app.quit();
      } else {
        consola.debug(`close ${app.isQuiting}`);
        if (!app.isQuiting) {
          event.preventDefault();
          closeChat();
          mainWindow.hide();
        }
      }
    });

    app.on("before-quit", function () {
      consola.debug("before-quit");
      app.isQuiting = true;
    });

    app.whenReady().then(() => {
      if (config.parseError) {
        const res = dialog.showMessageBoxSync({
          type: "error",
          buttons: [
            translations?.config_continue ?? "Continue with default config",
            translations?.config_quit ?? "Quit",
          ],
          title: translations?.config_title ?? "Configuration file",
          message: config.file + ":\n\n" + config.parseError,
        });
        if (res === 1) {
          app.quit();
        }
      }
      let dbus;
      if (config.get("dbus", true)) {
        dbus = new Dbus(mainWindow);
      }
      const handle = (channel, valid, handler) => {
        ipcMain.removeHandler(channel);
        ipcMain.handle(channel, (event, ...args) => {
          if (!isBridgeSender(event, mainWindow, debugUrl) || !valid(args)) {
            throw new Error("Rejected IPC request");
          }
          return handler(...args);
        });
      };
      const noArgs = (args) => args.length === 0;
      if (isDebug) handle("ping", noArgs, () => "pong");
      handle("notifyEv", noArgs, () => windowShow(mainWindow));
      handle("open", (args) => args.length === 1 && isExternalUrl(args[0]), openExternal);
      handle(
        "stateGet",
        (args) => args.length === 1 && typeof args[0] === "string" && bridgeStateKeys.has(args[0]),
        (name) => state[name],
      );
      handle("windowToggle", noArgs, () => toggleVisibility(mainWindow));

      const trayIcon = getUserIcon("app", state) || path.join(import.meta.dirname, "..", "static", "app.png");
      const tray = new Tray(trayIcon);
      const trayContextMenu = Menu.buildFromTemplate([
        {
          label: translations?.show_hide ?? "Show/Hide",
          type: "normal",
          click: () => {
            toggleVisibility(mainWindow);
          },
        },
        {
          label: translations?.quit_on_close ?? "Quit on close",
          type: "checkbox",
          checked: config.get("quit-on-close", defaultQuitOnClose),
          click: (menuItem) => {
            config.set("quit-on-close", menuItem.checked);
            // Linux tray icons don't always redraw a toggled checkbox on their own.
            tray.setContextMenu(trayContextMenu);
          },
        },
        { type: "separator" },
        {
          label: translations?.quit ?? "Quit",
          type: "normal",
          click: () => {
            consola.debug("quit");
            app.isQuiting = true;
            app.quit();
          },
        },
      ]);
      tray.setToolTip(pkg.name);
      tray.setContextMenu(trayContextMenu);
      tray.on("click", () => {
        toggleVisibility(mainWindow);
      });

      const notif = (options) => {
        const n = new Notification({
          title: pkg.name,
          ...options,
        });
        n.show();
        return n;
      };

      async function executeScript(data) {
        try {
          await mainWindow.webContents.executeJavaScript(data);
        } catch (err) {
          consola.error("Failed to execute application script");
        }
      }
      mainWindow.webContents.on("did-finish-load", async (ev) => {
        if (!isTrustedPage(mainWindow.webContents.getURL())) return;
        consola.debug("did-finish-load");
        // builtin scripts
        const scripts = ["injected.js"];
        consola.debug("load scripts", scripts);
        for (const script of scripts) {
          const filename = path.join(import.meta.dirname, "..", "src-web", script);
          const data = readFileSync(filename, "utf-8");
          await executeScript(data);
        }

        // user scripts
        const userScriptsPath = path.resolve(path.join(app.getPath("userData"), "user-scripts"));
        for (let filename of config.get("scripts", [])) {
          filename = replaceVariables(filename);
          filename = path.resolve(filename);
          consola.info("load user script", filename);
          if (!filename.startsWith(userScriptsPath)) {
            consola.error(`script must be in ${userScriptsPath}:`, filename);
            continue;
          }
          if (!filename.endsWith(".js")) {
            consola.error("script must end with .js", filename);
            continue;
          }
          const data = readFileSync(filename, "utf-8");
          if (data) {
            await executeScript(data);
          }
        }
        for (const css of config.get("css", [])) {
          try {
            let url = getUrl(css);
            let data = null;
            if (url) {
              data = await loadUrl(url);
            } else {
              data = css;
            }

            if (data) {
              mainWindow.webContents.insertCSS(data);
            }
          } catch (err) {
            consola.error("Failed to insert stylesheet");
          }
        }
      });

      let newestIcon = null;
      mainWindow.webContents.on("page-favicon-updated", async (ev, favicons) => {
        if (favicons.length > 0) {
          const lastFaviconUrl = favicons[favicons.length - 1];
          newestIcon = lastFaviconUrl;
          const img = await getIcon(lastFaviconUrl, state);
          // test that the icon corresponds to the last emitted event
          // sometimes an old icon takes time to download and arrives late
          if (img && lastFaviconUrl === newestIcon) {
            tray.setImage(img);
            // we could also extract it from the page title, may be more reliable
            const unreadCount = getUnreadCountFromFavicon(lastFaviconUrl);
            app.setBadgeCount(unreadCount); // libunity
            dbus?.setBadgeCount(unreadCount); // gnome, kde
          }
        }
      });

      let url = config.get("url", "https://web.whatsapp.com/");
      if (!isAppUrl(url)) {
        consola.warn("Unapproved startup URL; using the default WhatsApp page");
        url = "https://web.whatsapp.com/";
      }
      mainWindow.webContents.on("did-fail-load", async (ev) => {
        consola.warn("did-fail-load");
        notif({
          body: "Failed to load",
        }).on("click", () => {
          windowShow(mainWindow);
        });

        setTimeout(
          () => {
            consola.info("retry");
            mainWindow.webContents.loadURL(url).catch(() => consola.warn("Failed to reload WhatsApp page"));
          },
          config.get("retry-interval", 15000),
        );
      });

      if (isDebug) {
        mainWindow.webContents.loadFile(debugPath).catch(() => consola.warn("Failed to load debug page"));
      } else {
        mainWindow.webContents.loadURL(url).catch(() => consola.warn("Failed to load WhatsApp page"));
      }
    });

    return mainWindow;
  };

  app.setAboutPanelOptions({
    applicationName: pkg.name,
    applicationVersion: `${app.getVersion()} (electronjs ${process.versions.electron})`,
    authors: [pkg?.author?.name],
    website: pkg?.homepage,
    // iconPath: "static/app.png", does not work when packaged
    copyright: pkg?.license,
  });
  // This method will be called when Electron has finished
  // initialization and is ready to create browser windows.
  // Some APIs can only be used after this event occurs.
  app.whenReady().then(async () => {
    session.defaultSession.setUserAgent(userAgent);
    const inheritedCall = (contents) =>
      contents != null &&
      !contents.isDestroyed() &&
      callingContents.has(contents) &&
      contents.getURL() === "about:blank" &&
      isAppUrl(contents.mainFrame.origin);
    const ownedPage = (contents) =>
      contents != null &&
      !contents.isDestroyed() &&
      ownedContents.has(contents) &&
      (isAppUrl(contents.getURL()) || inheritedCall(contents));
    // Debug file pages intentionally have no permissions; grants require the production origin.
    session.defaultSession.setPermissionCheckHandler(
      (contents, permission, origin, details) =>
        ownedPage(contents) && permissionAllowed(permission, origin, details, false, inheritedCall(contents)),
    );
    session.defaultSession.setPermissionRequestHandler((contents, permission, callback, details) => {
      callback(
        ownedPage(contents) &&
          permissionAllowed(permission, contents.mainFrame.origin, details, true, inheritedCall(contents)),
      );
    });
    let window = await createWindow();

    // Check if app was launched with a whatsapp: URL scheme
    const whatsappUrl = process.argv.find((arg) => arg.startsWith(`${urlScheme}:`));
    if (whatsappUrl) {
      handleWhatsAppProtocol(window, whatsappUrl);
    }

    addAboutMenuItem();
    app.on("activate", async () => {
      // On macOS it's common to re-create a window in the app when the
      // dock icon is clicked and there are no other windows open.
      if (BrowserWindow.getAllWindows().length === 0) {
        window = await createWindow();
      }
    });

    app.on("second-instance", (event, commandLine, workingDirectory, additionalData) => {
      consola.debug("second-instance");

      if (window) {
        // Check for whatsapp: protocol URLs
        const whatsappUrl = commandLine.find((arg) => arg.startsWith(`${urlScheme}:`));
        if (whatsappUrl) {
          handleWhatsAppProtocol(window, whatsappUrl);
          return;
        }

        if (commandLine.includes("--hide")) {
          window.hide();
        } else if (commandLine.includes("--toggle")) {
          if (window.isVisible()) {
            window.hide();
          } else {
            windowShow(window);
          }
        } else if (commandLine.includes("--quit")) {
          app.quit();
        } else {
          // --show
          windowShow(window);
        }
      }
    });
  });

  // Quit when all windows are closed, except on macOS. There, it's common
  // for applications and their menu bar to stay active until the user quits
  // explicitly with Cmd + Q.
  app.on("window-all-closed", () => {
    consola.debug("window-all-closed");
    if (process.platform !== "darwin") app.quit();
  });
}

const gotTheLock = app.requestSingleInstanceLock({ name: pkg.name });

if (!gotTheLock) {
  consola.info("already running, raised the main window");
  app.quit();
} else {
  main();
}
