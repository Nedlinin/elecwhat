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
} from "./web-policy.mjs";
import {
  addAboutMenuItem,
  isDebug,
  toggleVisibility,
  windowShow,
  runUserScripts,
  insertStylesheets,
  iconsDirectory,
  keysRecord,
  getIcon,
  getUserIcon,
  clearUserIcons,
  loadTranslations,
  getUnreadCountFromFavicon,
  convertWhatsAppUrl,
  urlScheme,
  defaultQuitOnClose,
  versionInfo,
  formatSize,
  packaging,
  isGnome,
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
import { liveConfig, pageSettings, watchConfig } from "./live-config.mjs";
import { normalizeBounds, windowState, applicationZoom, installZoomControls } from "./window-state.mjs";
import { autostartSupported, isAutostartEnabled, setAutostart, refreshAutostart } from "./autostart.mjs";

// error when stdout is piped + ctrl-c
for (const stream of [process.stdout, process.stderr]) {
  stream?.on("error", (err) => {
    if (err.code !== "EPIPE") throw err;
  });
}

function handleWhatsAppProtocol(window, url, recovery) {
  const webUrl = convertWhatsAppUrl(url);
  if (webUrl) {
    consola.info("Loading WhatsApp deep link");
    windowShow(window);
    // is there a way to pass it to the webapp without reloading?
    recovery.navigate(webUrl);
  }
}

async function clearCache(window, translations, notify, reload) {
  const ses = window.webContents.session;
  const sizeBefore = await ses.getCacheSize();
  const { response } = await dialog.showMessageBox(window, {
    type: "question",
    buttons: [translations?.clear_cache_ok ?? "Clear cache", translations?.cancel ?? "Cancel"],
    defaultId: 0,
    cancelId: 1,
    title: translations?.clear_cache ?? "Clear cache",
    message: (translations?.clear_cache_message ?? "Clear the cache ({size})?").replace(
      "{size}",
      formatSize(sizeBefore),
    ),
    detail:
      translations?.clear_cache_detail ??
      "Cached images and videos will be downloaded again when needed. You will stay logged in and your chats are not affected.",
  });
  if (response !== 0) {
    return;
  }
  consola.info("clear cache, size before", formatSize(sizeBefore));
  try {
    await ses.clearCache();
    await ses.clearCodeCaches({});
    await ses.clearStorageData({ storages: ["cachestorage", "shadercache"] });
  } catch (err) {
    consola.error("clear cache", err);
  }
  const sizeAfter = await ses.getCacheSize();
  consola.info("clear cache, size after", formatSize(sizeAfter));
  notify({
    body: (translations?.clear_cache_done ?? "Cache cleared, {size} freed").replace(
      "{size}",
      formatSize(Math.max(0, sizeBefore - sizeAfter)),
    ),
  });
  reload();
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
  consola.info(pkg.name, versionInfo());
  const config = new JsonConfig(path.join(app.getPath("userData"), "config.json"));

  // Configure log level: CLI option takes priority over config option
  const cliLogLevel = process.argv.find((arg) => arg.startsWith("--log-level="))?.split("=")[1];
  const configLogLevel = config.get("log-level", "info");
  const logLevelStr = cliLogLevel || configLogLevel;
  consola.level = LogLevels[logLevelStr] ?? 3;

  consola.trace("env", process.env);
  consola.info("config file", config.file);

  const persistStateFileName = path.join(app.getPath("userData"), "persistent-state.json");
  const persistState = new JsonConfig(persistStateFileName);
  consola.info("state file", persistState.file);

  // Getters read the accepted configuration snapshot, so live reloads reach the bridge without copies.
  const state = {
    get notifPrefix() {
      return config.get("notification-prefix", "");
    },
    showAtStartup: isDebug || config.get("show-at-startup", true),
    get escToggle() {
      return config.get("esc-toggle-window", false);
    },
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
  // Page settings are owned by the live controller after startup; CLI arguments are only read here.
  const page = pageSettings(config, process.versions.chrome);
  const launch = resolveLaunch(process.argv, page.url, state.showAtStartup);
  state.showAtStartup = launch.visible;
  let initialUrl = launch.initialUrl;

  const configuredInterval = config.get("retry-interval", 15000);
  if (retryInterval(configuredInterval) !== configuredInterval)
    consola.warn("Invalid retry-interval; using the default");

  app.userAgentFallback = page.userAgent;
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

    const applySpellLanguages = () => {
      const spellLangs = config.get("spellcheck-languages", preferredLangs);
      consola.debug("spellLangs", spellLangs);
      try {
        session.defaultSession.setSpellCheckerLanguages(spellLangs);
      } catch (err) {
        consola.error("setSpellCheckerLanguages", err);
      }
    };
    applySpellLanguages();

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
      if (config.get("close-chat-on-hide", true)) {
        closeChat();
      }
    });

    mainWindow.on("close", function (event) {
      if (config.get("quit-on-close", defaultQuitOnClose)) {
        app.quit();
      } else {
        consola.debug(`close ${app.isQuiting}`);
        if (!app.isQuiting) {
          event.preventDefault();
          if (config.get("close-chat-on-hide", true)) {
            closeChat();
          }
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
      // Debug page button only (static/debug.html).
      if (isDebug) handle("restore", noArgs, () => mainWindow.restore());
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

      if (config.get("refresh-autostart", true)) {
        refreshAutostart();
      }

      const appIcon = () => getUserIcon("app", state) || path.join(import.meta.dirname, "..", "static", "app.png");
      let tray = null;
      // latest favicon and tooltip, so a tray created late starts with the current state
      let newestIconImg = null;
      let trayToolTip = pkg.name;
      let live;
      const settingsItems = nativeSettings({
        config,
        shell,
        dialog,
        reset: placement.reset,
        translations,
        notifications,
        menus: () => [Menu.getApplicationMenu(), trayContextMenu],
        redraw: () => tray?.setContextMenu(trayContextMenu),
        reload: () => live.reload(),
      });
      defaultMenu ??= Menu.getApplicationMenu();
      if (defaultMenu) {
        const template = installZoomControls(defaultMenu, zoom, (force) => live.reload(force));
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
          label: translations?.reload ?? "Reload",
          type: "normal",
          click: () => {
            consola.debug("reload");
            live.reload();
          },
        },
        {
          label: translations?.clear_cache_menu ?? "Clear cache…",
          type: "normal",
          click: () => {
            windowShow(mainWindow);
            clearCache(mainWindow, translations, notif, () => live.reload());
          },
        },
        { type: "separator" },
        {
          id: "quit-on-close",
          label: translations?.quit_on_close ?? "Quit on close",
          type: "checkbox",
          checked: config.get("quit-on-close", defaultQuitOnClose),
          click: (menuItem) => {
            config.set("quit-on-close", menuItem.checked);
            // Linux tray icons don't always redraw a toggled checkbox on their own.
            tray.setContextMenu(trayContextMenu);
          },
        },
        {
          label: translations?.autostart ?? "Start on login",
          type: "checkbox",
          enabled: autostartSupported,
          checked: isAutostartEnabled(),
          click: (menuItem) => {
            setAutostart(menuItem.checked);
            menuItem.checked = isAutostartEnabled();
            tray.setContextMenu(trayContextMenu);
          },
        },
        ...settingsItems(),
        { type: "separator" },
        {
          label: translations?.about ?? "About",
          type: "normal",
          click: () => {
            app.showAboutPanel();
          },
        },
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
      const createTray = () => {
        tray = new Tray(newestIconImg || appIcon());
        tray.setToolTip(trayToolTip);
        tray.setContextMenu(trayContextMenu);
        tray.on("click", () => {
          toggleVisibility(mainWindow, true);
        });
      };
      if (isGnome && (packaging === "snap" || packaging === "appimage" || packaging === "flatpak")) {
        // GNOME AppIndicator gets stuck on "..." if the tray registers before
        // Chromium has written its icon file, so wait for startup to settle
        setTimeout(createTray, 5000);
      } else {
        createTray();
      }

      const notif = (options) => {
        if (notifications.mute) return null;
        const n = new Notification({
          title: pkg.name,
          ...options,
        });
        n.show();
        return n;
      };

      const contents = mainWindow.webContents;
      const recovery = new Recovery(contents, {
        configuredUrl: launch.configuredUrl,
        recoveryUrl,
        debugUrl,
        interval: configuredInterval,
        notify: () =>
          notif({ body: translations?.load_failed ?? "Cannot connect to WhatsApp, retrying…" })?.on("click", () =>
            windowShow(mainWindow),
          ),
        // Renderer edits skipped while the navigation was pending reach the retained document; scripts never rerun.
        retained: () => {
          live.retained();
          setupRenderer();
          appliers.css();
        },
      });
      controllers.set(mainWindow, recovery);
      // Registered after Recovery's listener, so its document classification is already current.
      contents.on("did-frame-navigate", (_event, _url, _code, _text, mainFrame) => {
        if (mainFrame && !recovery.stopped && recovery.document === "application") live.committed();
      });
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

      // True while the committed application document captured now is still the one shown.
      const currentDocument = () => {
        const generation = recovery.generation;
        const frame = contents.mainFrame;
        return () =>
          !mainWindow.isDestroyed() &&
          !recovery.stopped &&
          !recovery.pending &&
          generation === recovery.generation &&
          recovery.document === "application" &&
          recovery.status === null &&
          isTrustedPage(frame.url);
      };
      // App-owned stylesheet insertions, recorded as each is inserted and tagged with its run and committed
      // document (not navigation generation: an aborted navigation leaves them installed).
      let owned = [];
      let styleRun = 0;
      let styleSet = 0; // run whose complete set is installed; kept until a newer set replaces it
      const removeStyles = (entries) => {
        for (const { document, key } of entries) {
          if (document !== recovery.documentId || contents.isDestroyed()) continue;
          contents.removeInsertedCSS(key).catch(() => consola.warn("Failed to remove stylesheet"));
        }
      };
      const applyStyles = async (current) => {
        const run = ++styleRun;
        const document = recovery.documentId;
        const active = () => current() && run === styleRun;
        // Superseded partial runs are retired now, without waiting for their outstanding fetches.
        removeStyles(owned.filter((entry) => entry.run !== styleSet));
        owned = owned.filter((entry) => entry.run === styleSet);
        await insertStylesheets(config.get("css", []), {
          contents,
          current: active,
          inserted: (key) => {
            if (active()) owned.push({ run, document, key });
            else removeStyles([{ document, key }]);
          },
        });
        if (!active()) return;
        removeStyles(owned.filter((entry) => entry.run !== run));
        owned = owned.filter((entry) => entry.run === run);
        styleSet = run;
      };

      mainWindow.webContents.on("did-finish-load", async (ev) => {
        const current = currentDocument();
        const frame = contents.mainFrame;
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

          // user scripts from the loaded page settings, then the owned stylesheets
          await runUserScripts(live.page.scripts, { frame, current });
          if (current()) await applyStyles(current);
        } catch {
          consola.warn("Failed to customize application page");
        }
      });

      let iconGeneration = 0;
      let lastFaviconUrl = null;
      mainWindow.webContents.on("page-favicon-updated", (ev, favicons) => updateFavicon(favicons.at(-1)));
      const updateFavicon = async (faviconUrl) => {
        if (recovery.status !== null) return;
        if (recovery.document !== "application" || recovery.pending || !isAppUrl(mainWindow.webContents.getURL()))
          return;
        if (faviconUrl !== undefined) {
          if (!isFaviconUrl(faviconUrl)) return;
          lastFaviconUrl = faviconUrl;
          const newest = ++iconGeneration;
          const navigation = recovery.generation;
          const unreadCount = getUnreadCountFromFavicon(faviconUrl);
          app.setBadgeCount(unreadCount);
          dbus?.setBadgeCount(unreadCount);
          trayToolTip = unreadCount ? `${pkg.name} (${unreadCount})` : pkg.name;
          tray?.setToolTip(trayToolTip);
          try {
            const img = await getIcon(faviconUrl, state);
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
              newestIconImg = img;
              tray?.setImage(img);
              // we could also extract it from the page title, may be more reliable
            }
          } catch {
            consola.warn("Failed to update favicon");
          }
        }
      };

      const applyMenuBar = () => {
        if (!config.get("menu-bar", true)) return mainWindow.removeMenu();
        const autoHide = config.get("menu-bar-auto-hide", true);
        mainWindow.setMenu(Menu.getApplicationMenu());
        mainWindow.setAutoHideMenuBar(autoHide);
        // Auto-hide alone does not hide an already visible bar.
        mainWindow.setMenuBarVisibility(!autoHide);
      };
      // Reinstalls the page's owned keyboard and Escape listeners; no navigation, no user script rerun.
      const setupRenderer = () => {
        if (!currentDocument()()) return;
        contents.mainFrame
          .executeJavaScript("globalThis.ewSetup?.()")
          .catch(() => consola.warn("Failed to update keyboard shortcuts"));
      };
      const appliers = {
        "log-level": () => {
          if (!cliLogLevel) consola.level = LogLevels[config.get("log-level", "info")] ?? 3;
        },
        "quit-on-close": () => {
          trayContextMenu.getMenuItemById("quit-on-close").checked = Boolean(
            config.get("quit-on-close", defaultQuitOnClose),
          );
          tray?.setContextMenu(trayContextMenu);
        },
        "menu-bar": applyMenuBar,
        "menu-bar-auto-hide": applyMenuBar,
        "open-dev-tools": () => {
          if (isDebug) return;
          if (config.get("open-dev-tools", false)) contents.openDevTools();
          else contents.closeDevTools();
        },
        "spellcheck-languages": applySpellLanguages,
        dbus: () => {
          dbus?.end();
          dbus = config.get("dbus", true) ? new Dbus(mainWindow) : undefined;
          if (lastFaviconUrl) dbus?.setBadgeCount(getUnreadCountFromFavicon(lastFaviconUrl));
        },
        "retry-interval": () => {
          const value = config.get("retry-interval", 15000);
          if (retryInterval(value) !== value) consola.warn("Invalid retry-interval; using the default");
          // An already scheduled retry keeps its delay; the next one uses the new interval.
          recovery.interval = retryInterval(value);
        },
        "icons-directory": () => {
          state.iconsDir = iconsDirectory(config);
          clearUserIcons();
          if (lastFaviconUrl) void updateFavicon(lastFaviconUrl);
          else {
            newestIconImg = null;
            tray?.setImage(appIcon());
          }
        },
        keys: setupRenderer,
        "esc-toggle-window": setupRenderer,
        css: () => {
          const current = currentDocument();
          if (current()) void applyStyles(current);
        },
      };
      // The UA and configured URL the next application navigation uses.
      const navigationPolicy = ({ userAgent, url }) => {
        if (app.userAgentFallback !== userAgent) {
          // Session (favicons, future windows) and this document's next load agree; open calls keep theirs.
          app.userAgentFallback = userAgent;
          session.defaultSession.setUserAgent(userAgent);
          contents.setUserAgent(userAgent);
        }
        recovery.configuredUrl = url;
        initialUrl = url;
      };
      live = liveConfig({
        config,
        page,
        settings: () => pageSettings(config, process.versions.chrome),
        apply: (keys) => {
          // Each owner applies independently; one failure must not block the others or the watcher.
          for (const apply of new Set([() => settingsItems.adopt(keys), ...keys.map((key) => appliers[key])])) {
            try {
              apply?.();
            } catch {
              consola.warn("Failed to apply a configuration change");
            }
          }
        },
        prompt: async () =>
          (
            await dialog.showMessageBox({
              type: "question",
              title: translations?.config_title ?? "Configuration",
              message:
                translations?.reload_required ??
                "Reload WhatsApp to apply the saved url, user-agent or scripts changes?",
              detail:
                translations?.reload_required_detail ??
                "Reloading can interrupt calls and discard unsent drafts. Later keeps the current page; Reload to Apply Changes (tray or File menu) or View > Reload applies them afterwards.",
              buttons: [translations?.later ?? "Later", translations?.reload_now ?? "Reload Now"],
              defaultId: 0,
              cancelId: 0,
              noLink: true,
            })
          ).response === 1,
        pending: (visible) => settingsItems.pending(visible),
        restore: navigationPolicy,
        commit: (next, _previous, force) => {
          navigationPolicy(next);
          // From the local page, replace any pending attempt so the old URL/UA request cannot commit.
          // Any other document (e.g. a consumed private deep link) is replaced by the configured target, never reloaded.
          const current = contents.getURL();
          if (recovery.document !== "application" || (current !== next.url && current !== debugUrl))
            recovery.navigate(next.url);
          else if (force) contents.reloadIgnoringCache();
          else contents.reload();
        },
      });
      const watcher = watchConfig(config.file, () => live.refresh());
      mainWindow.once("closed", watcher.close);
      app.once("before-quit", watcher.close);

      void recovery.start(isDebug ? debugUrl : initialUrl);
      initialUrl = live.page.url;
    }

    return mainWindow;
  };

  app.setAboutPanelOptions({
    applicationName: "ElecWhat",
    applicationVersion: versionInfo(),
    authors: [pkg?.author?.name],
    website: pkg?.homepage,
    iconPath: path
      .join(import.meta.dirname, "..", "static", "app-512.png")
      .replace(/app\.asar(?=[/\\])/, "app.asar.unpacked"),
    copyright: pkg?.license,
  });
  // This method will be called when Electron has finished
  // initialization and is ready to create browser windows.
  // Some APIs can only be used after this event occurs.
  app.whenReady().then(async () => {
    session.defaultSession.setUserAgent(page.userAgent);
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
          toggleVisibility(window);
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
