import { app, BrowserWindow, session, Menu, Tray, ipcMain, shell, Notification, dialog, screen } from "electron";
import { readFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  bridgeStateKeys,
  isAppUrl,
  isBridgeSender,
  isFaviconUrl,
  isRecoverySender,
  isExternalUrl,
  permissionAllowed,
  resolveLaunch,
  resolveUserAgent,
} from "./web-policy.mjs";
import {
  addAboutMenuItem,
  isDebug,
  toggleVisibility,
  windowShow,
  applyCustomization,
  iconsDirectory,
  keysRecord,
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
import { Recovery, retryInterval } from "./recovery.mjs";
import { nativeSettings, notificationPolicy } from "./native-settings.mjs";
import { normalizeBounds, windowState, applicationZoom, installZoomControls } from "./window-state.mjs";

function handleWhatsAppProtocol(window, url, recovery) {
  const webUrl = convertWhatsAppUrl(url);
  if (webUrl) {
    consola.info("Loading WhatsApp deep link");
    windowShow(window);
    // is there a way to pass it to the webapp without reloading?
    recovery.navigate(webUrl);
  }
}

function main() {
  if (process.argv.includes("--quit")) {
    app.quit();
    return;
  }
  // shortcut: Electron's DidFinishNavigation warning includes private URLs; redact here until Electron fixes it.
  const emitWarning = process.emitWarning.bind(process);
  process.emitWarning = (warning, ...args) =>
    emitWarning(
      typeof warning === "string" && warning.startsWith("Failed to load URL:")
        ? "Failed to load application page"
        : warning,
      ...args,
    );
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
    get keys() {
      return { ...defaultKeys, ...keysRecord(config) };
    },
    iconsDir: iconsDirectory(config),
  };
  // Live notification controls; menus change these immediately even when saving fails.
  const notifications = notificationPolicy(config);

  if (config.get("quit-on-close", defaultQuitOnClose)) {
    state.showAtStartup = true;
  }
  const configuredUrl = config.get("url", "https://web.whatsapp.com/");
  const launch = resolveLaunch(process.argv, configuredUrl, state.showAtStartup);
  state.showAtStartup = launch.visible;
  let initialUrl = launch.initialUrl;
  if (!isAppUrl(configuredUrl)) consola.warn("Unapproved startup URL; using the default WhatsApp page");

  const configuredInterval = config.get("retry-interval", 15000);
  if (retryInterval(configuredInterval) !== configuredInterval)
    consola.warn("Invalid retry-interval; using the default");

  const configuredUserAgent = config.get("user-agent");
  const userAgent = resolveUserAgent(process.versions.chrome, configuredUserAgent);
  if (configuredUserAgent !== undefined && configuredUserAgent !== userAgent) {
    consola.warn("Invalid user-agent override; using the default");
  }
  app.userAgentFallback = userAgent;
  const debugPath = path.join(app.getAppPath(), "static/debug.html");
  const debugUrl = isDebug ? pathToFileURL(debugPath).href : undefined;
  const recoveryUrl = pathToFileURL(path.join(app.getAppPath(), "src-web/recovery.html")).href;
  const controllers = new WeakMap();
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
      if (contents.getURL() === recoveryUrl) {
        event.preventDefault();
        return;
      }
      if (!isTrustedPage(url)) {
        event.preventDefault();
        openExternal(url);
      }
    };
    contents.on("will-frame-navigate", navigate);
    contents.on("will-redirect", (event, url) => {
      if (event.isMainFrame === false) return;
      url ??= event.url;
      if (!isTrustedPage(url)) {
        event.preventDefault();
        if (contents.getURL() !== recoveryUrl) openExternal(url);
      }
    });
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

  let defaultMenu;
  const createWindow = async () => {
    const workAreas = () => {
      const primary = screen.getPrimaryDisplay();
      return [
        primary.workArea,
        ...screen
          .getAllDisplays()
          .filter((d) => d.id !== primary.id)
          .map((d) => d.workArea),
      ];
    };
    // Create the browser window.
    const mainWindow = new BrowserWindow({
      webPreferences: {
        preload: path.join(import.meta.dirname, "..", "src-web", "preload.js"),
        spellcheck: config.get("spellcheck", true),
      },
      show: false,
      autoHideMenuBar: config.get("menu-bar-auto-hide", true),
      ...normalizeBounds(persistState.get("window-bounds"), workAreas()),
    });
    protectWindow(mainWindow);
    const placement = windowState({ window: mainWindow, store: persistState, workAreas, debounce, persist: !isDebug });
    const zoom = applicationZoom(mainWindow.webContents, persistState, (url) =>
      isTrustedPage(url) ? "application" : "recovery",
    );
    mainWindow.on("close", zoom.save);
    app.once("before-quit", () => {
      placement.flush();
      zoom.save();
    });
    if (state.showAtStartup) mainWindow.show();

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

    const closeChat = () => {
      const recovery = controllers.get(mainWindow);
      if (
        mainWindow.isDestroyed() ||
        app.isQuiting ||
        recovery?.document !== "application" ||
        recovery.pending ||
        recovery.status !== null
      )
        return;
      // or use https://www.electronjs.org/docs/latest/tutorial/ipc#pattern-3-main-to-renderer
      mainWindow.webContents.mainFrame
        .executeJavaScript("Promise.resolve().then(() => globalThis.ewCloseChat?.())")
        .catch(() => consola.warn("Failed to close chat"));
    };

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

    {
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
          return mainWindow;
        }
      }
      let dbus;
      if (config.get("dbus", true)) {
        dbus = new Dbus(mainWindow);
      }
      mainWindow.once("closed", () => dbus?.end());
      app.once("before-quit", () => dbus?.end());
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
      // Synchronous so every Notification construction sees the current policy; memory only, no I/O.
      ipcMain.removeAllListeners("notification-policy");
      ipcMain.on("notification-policy", (event, ...args) => {
        // Assigning returnValue replies immediately, so assign exactly once.
        event.returnValue =
          isBridgeSender(event, mainWindow, debugUrl) && args.length === 0
            ? {
                mute: notifications.mute,
                hidePreviews: notifications.hidePreviews,
                prefix: typeof state.notifPrefix === "string" ? state.notifPrefix : "",
              }
            : null;
      });

      const trayIcon = getUserIcon("app", state) || path.join(import.meta.dirname, "..", "static", "app.png");
      const tray = new Tray(trayIcon);
      const settingsItems = nativeSettings({
        config,
        shell,
        dialog,
        reset: placement.reset,
        translations,
        notifications,
        menus: () => [Menu.getApplicationMenu(), trayContextMenu],
        redraw: () => tray.setContextMenu(trayContextMenu),
      });
      defaultMenu ??= Menu.getApplicationMenu();
      if (defaultMenu) {
        const template = installZoomControls(defaultMenu, zoom);
        const fileMenu = template.find((item) => item.submenu);
        if (fileMenu) fileMenu.submenu.push({ type: "separator" }, ...settingsItems());
        Menu.setApplicationMenu(Menu.buildFromTemplate(template));
        if (!config.get("menu-bar", true)) mainWindow.removeMenu();
      }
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
        ...settingsItems(),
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
        if (notifications.mute) return null;
        const n = new Notification({
          title: pkg.name,
          ...options,
        });
        n.show();
        return n;
      };

      const recovery = new Recovery(mainWindow.webContents, {
        configuredUrl: launch.configuredUrl,
        recoveryUrl,
        debugUrl,
        interval: configuredInterval,
        notify: () => notif({ body: "Failed to load" })?.on("click", () => windowShow(mainWindow)),
      });
      controllers.set(mainWindow, recovery);
      app.once("before-quit", () => recovery.dispose());
      for (const [channel, handler] of [
        ["recovery-state", () => recovery.status],
        ["recovery-retry", () => recovery.retry()],
      ]) {
        ipcMain.removeHandler(channel);
        ipcMain.handle(channel, (event, ...args) => {
          if (!isRecoverySender(event, mainWindow, recoveryUrl) || args.length !== 0) {
            throw new Error("Rejected IPC request");
          }
          return handler();
        });
      }

      mainWindow.webContents.on("did-finish-load", async (ev) => {
        const generation = recovery.generation;
        const frame = mainWindow.webContents.mainFrame;
        const current = () =>
          !mainWindow.isDestroyed() &&
          !recovery.stopped &&
          !recovery.pending &&
          generation === recovery.generation &&
          recovery.document === "application" &&
          recovery.status === null &&
          isTrustedPage(frame.url);
        if (!current()) return;
        try {
          consola.debug("did-finish-load");
          // builtin scripts
          const scripts = ["injected.js"];
          consola.debug("load scripts", scripts);
          for (const script of scripts) {
            const filename = path.join(import.meta.dirname, "..", "src-web", script);
            const data = readFileSync(filename, "utf-8");
            if (!current()) return;
            try {
              await frame.executeJavaScript(data);
            } catch {
              consola.error("Failed to execute application script");
            }
          }

          // user scripts and stylesheets
          await applyCustomization(config, { frame, contents: mainWindow.webContents, current });
        } catch {
          consola.warn("Failed to customize application page");
        }
      });

      let iconGeneration = 0;
      mainWindow.webContents.on("page-favicon-updated", async (ev, favicons) => {
        if (recovery.status !== null) return;
        if (recovery.document !== "application" || recovery.pending || !isAppUrl(mainWindow.webContents.getURL()))
          return;
        if (favicons.length > 0) {
          const lastFaviconUrl = favicons[favicons.length - 1];
          if (!isFaviconUrl(lastFaviconUrl)) return;
          const newest = ++iconGeneration;
          const navigation = recovery.generation;
          const unreadCount = getUnreadCountFromFavicon(lastFaviconUrl);
          app.setBadgeCount(unreadCount);
          dbus?.setBadgeCount(unreadCount);
          tray.setToolTip(unreadCount ? `${pkg.name} (${unreadCount})` : pkg.name);
          try {
            const img = await getIcon(lastFaviconUrl, state);
            // test that the icon corresponds to the last emitted event
            // sometimes an old icon takes time to download and arrives late
            if (
              img &&
              !img.isEmpty() &&
              newest === iconGeneration &&
              navigation === recovery.generation &&
              !mainWindow.isDestroyed() &&
              !recovery.stopped &&
              recovery.document === "application"
            ) {
              tray.setImage(img);
              // we could also extract it from the page title, may be more reliable
            }
          } catch {
            consola.warn("Failed to update favicon");
          }
        }
      });

      void recovery.start(isDebug ? debugUrl : initialUrl);
      initialUrl = launch.configuredUrl;
    }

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
        ownedPage(contents) &&
        permissionAllowed(permission, origin, details, false, inheritedCall(contents), callingContents.has(contents)),
    );
    session.defaultSession.setPermissionRequestHandler((contents, permission, callback, details) => {
      callback(
        ownedPage(contents) &&
          permissionAllowed(
            permission,
            contents.mainFrame.origin,
            details,
            true,
            inheritedCall(contents),
            callingContents.has(contents),
          ),
      );
    });
    let window = await createWindow();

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
      if (commandLine.includes("--quit")) {
        app.quit();
        return;
      }

      if (window) {
        // Check for whatsapp: protocol URLs
        const whatsappUrl = commandLine.find((arg) => arg.startsWith(`${urlScheme}:`));
        if (whatsappUrl) {
          handleWhatsAppProtocol(window, whatsappUrl, controllers.get(window));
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
