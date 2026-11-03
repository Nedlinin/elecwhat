import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { app, BrowserWindow, session, shell, Notification, crashReporter } from "electron";
import { consola } from "consola";
import { isAppUrl } from "../../src/web-policy.mjs";

export const origin = "https://web.whatsapp.com";
export const phone = "155599988877766";
export const message = "SEC_PRIVATE_MESSAGE_7f49";
export const page = `<!doctype html><script>
window.__errors = [];
addEventListener('error', event => window.__errors.push(event.message));
addEventListener('unhandledrejection', event => window.__errors.push(String(event.reason)));
window.__firstUA = navigator.userAgent;
window.importDefault = () => () => {};
</script><textarea>Test</textarea>`;

export async function createFixture(
  config = {},
  { debug = false, recovery = false, nativeNotifications = recovery } = {},
) {
  assert.equal(process.env.DEBUG, undefined, "The fixture controls debug mode");
  if (debug) process.env.DEBUG = "1";
  const profile = mkdtempSync(path.join(tmpdir(), "elecwhat-smoke-"));
  // Electron's smoke entrypoint lives in tests; model the production app root.
  app.getAppPath = () => path.resolve(import.meta.dirname, "../..");
  app.setPath("userData", profile);
  const crashes = path.join(profile, "crashes");
  mkdirSync(crashes);
  app.setPath("crashDumps", crashes);
  if (recovery) crashReporter.start({ uploadToServer: false, ignoreSystemCrashHandler: true });
  // A function receives the profile so cases can create files that the configuration refers to.
  const extra = typeof config === "function" ? config(profile) : config;
  writeFileSync(
    path.join(profile, "config.json"),
    JSON.stringify({
      dbus: false,
      "register-url-scheme": false,
      spellcheck: false,
      "spellcheck-languages": [],
      "show-at-startup": false,
      "notification-prefix": "Fixture: ",
      "log-level": "debug",
      keys: {
        "C F12": { action: "IPC", method: "open", args: [`https://example.org/?phone=${phone}&text=${message}`] },
      },
      url: `${origin}/`,
      ...extra,
    }),
  );
  const errors = [];
  const logs = [];
  process.on("warning", (warning) => logs.push(warning.message));
  const external = [];
  const requests = [];
  const routes = new Map();
  const permissions = {};
  const popups = [];
  const commits = [];
  const navigations = [];
  const notifications = [];
  const notificationDecisions = [];
  const windows = [];
  app.on("browser-window-created", (_event, window) => {
    windows.push({ userAgent: app.userAgentFallback, visible: window.isVisible(), time: Date.now() });
  });
  let expectedCrashes = 0;
  const watchdog = setTimeout(() => fail(new Error("Electron smoke test timed out")), 120000);
  const fail = (error) => {
    console.error(error);
    app.exit(1);
  };
  process.on("uncaughtException", fail);
  process.on("unhandledRejection", fail);
  app.on("quit", () => {
    clearTimeout(watchdog);
    if (process.cwd() === profile) process.chdir(app.getAppPath());
    rmSync(profile, { recursive: true, force: true });
  });
  app.isDefaultProtocolClient = () => true;
  app.setAsDefaultProtocolClient = () => {
    throw new Error("Protocol registration is forbidden in tests");
  };
  shell.openExternal = async (url) => external.push(url);
  // Native notifications are counted and never displayed.
  Notification.prototype.show = function () {
    if (nativeNotifications) {
      notifications.push(true);
      return;
    }
    throw new Error("Real notifications are forbidden in tests");
  };
  consola.addReporter({ log: (entry) => logs.push(entry.args.map(String).join(" ")) });
  app.on("web-contents-created", (_event, contents) => {
    contents.on("preload-error", (_event, _preload, error) => errors.push(String(error)));
    contents.on("render-process-gone", (_event, details) => {
      if (expectedCrashes > 0) expectedCrashes--;
      else errors.push(`Renderer exited: ${details.reason}`);
    });
    contents.on("did-frame-navigate", (_event, url, _code, _text, main) => {
      if (main) commits.push({ url, time: Date.now() });
    });
    const loadURL = contents.loadURL.bind(contents);
    contents.loadURL = (url, options) => {
      navigations.push({ url, time: Date.now(), userAgent: contents.getUserAgent() });
      return loadURL(url, options);
    };
    contents.on("console-message", (details) => logs.push(details.message));
    const setWindowOpenHandler = contents.setWindowOpenHandler.bind(contents);
    contents.setWindowOpenHandler = (handler) =>
      setWindowOpenHandler((details) => {
        const decision = handler(details);
        if (!decision.createWindow) return decision;
        return {
          ...decision,
          createWindow(options) {
            // Capture attribution at the production decision point, after native opener assignment.
            const popup = {
              contents: options.webContents,
              opener: options.webContents.opener,
              initiator: null,
              referrer: details.referrer.url,
            };
            popups.push(popup);
            popup.contents.once("will-frame-navigate", (event) => {
              popup.initiator = event.initiator;
            });
            return decision.createWindow(options);
          },
        };
      });
  });
  await app.whenReady();
  const ses = session.defaultSession;
  ses.registerPreloadScript({
    type: "frame",
    filePath: path.join(import.meta.dirname, "fixture-preload.cjs"),
  });
  // Record production notification decisions, then always deny Chromium so no fixture path can display one.
  const decide = (kind, contents, permission, details, allowed) => {
    if (permission !== "notifications") return allowed;
    notificationDecisions.push({
      kind,
      contents: contents != null,
      isMainFrame: details?.isMainFrame ?? null,
      requestingUrl: details?.requestingUrl ?? null,
      allowed,
    });
    return false;
  };
  const guards = {
    check: (handler) => (contents, permission, requestOrigin, details) =>
      decide("check", contents, permission, details, handler(contents, permission, requestOrigin, details)),
    request: (handler) => (contents, permission, callback, details) =>
      handler(
        contents,
        permission,
        (allowed) => callback(decide("request", contents, permission, details, allowed)),
        details,
      ),
  };
  for (const [method, key] of [
    ["setPermissionCheckHandler", "check"],
    ["setPermissionRequestHandler", "request"],
  ]) {
    const original = ses[method].bind(ses);
    ses[method] = (handler) => {
      permissions[key] = handler;
      original(guards[key](handler));
    };
  }
  const intercept = (request) => {
    requests.push({ url: request.url, userAgent: request.headers.get("user-agent") });
    const route = routes.get(request.url);
    if (route) return route(request);
    const url = new URL(request.url);
    if (url.origin === origin) return new Response(page, { headers: { "content-type": "text/html" } });
    return new Response("Blocked fixture request", { status: 403 });
  };
  await ses.protocol.handle("https", intercept);
  await ses.protocol.handle("http", intercept);

  return {
    profile,
    requests,
    routes,
    external,
    logs,
    errors,
    permissions,
    popups,
    commits,
    navigations,
    notifications,
    notificationDecisions,
    windows,
    expectCrash() {
      expectedCrashes++;
    },
    session: ses,
    async start({ application = true } = {}) {
      const created = once(app, "browser-window-created");
      await import("../../src/main.mjs");
      const [, window] = await created;
      do {
        await once(window.webContents, "did-finish-load");
      } while (
        application &&
        !(isAppUrl(window.webContents.mainFrame.url) && isAppUrl(window.webContents.mainFrame.origin)) &&
        !(debug && window.webContents.mainFrame.url.endsWith("/static/debug.html"))
      );
      if (application) await window.webContents.executeJavaScript("window.ipc.stateGet('keys')");
      return window;
    },
    async assertHealthy() {
      for (const window of BrowserWindow.getAllWindows()) {
        const pageErrors = await window.webContents.executeJavaScript("window.__errors ?? []");
        assert.deepEqual(pageErrors, []);
      }
      assert.deepEqual(errors, []);
      const privateLogs = logs.filter((line) => line.includes(phone) || line.includes(message));
      assert.deepEqual(
        privateLogs.map((line) => line.replaceAll(phone, "[phone]").replaceAll(message, "[message]")),
        [],
        "Private values leaked to logs",
      );
    },
  };
}
