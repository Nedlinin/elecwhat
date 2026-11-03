import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { app, BrowserWindow, session, shell, Notification } from "electron";
import { consola } from "consola";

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

export async function createFixture(config = {}, { debug = false } = {}) {
  assert.equal(process.env.DEBUG, undefined, "The fixture controls debug mode");
  if (debug) process.env.DEBUG = "1";
  const profile = mkdtempSync(path.join(tmpdir(), "elecwhat-smoke-"));
  // Electron's smoke entrypoint lives in tests; model the production app root.
  app.getAppPath = () => path.resolve(import.meta.dirname, "../..");
  app.setPath("userData", profile);
  app.commandLine.appendSwitch("ozone-platform", "x11");
  app.disableHardwareAcceleration();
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
      ...config,
    }),
  );
  const errors = [];
  const logs = [];
  const external = [];
  const requests = [];
  const routes = new Map();
  const permissions = {};
  const popups = [];
  const watchdog = setTimeout(() => fail(new Error("Electron smoke test timed out")), 60000);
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
  Notification.prototype.show = () => {
    throw new Error("Real notifications are forbidden in tests");
  };
  consola.addReporter({ log: (entry) => logs.push(entry.args.map(String).join(" ")) });
  app.on("web-contents-created", (_event, contents) => {
    contents.on("preload-error", (_event, _preload, error) => errors.push(String(error)));
    contents.on("render-process-gone", (_event, details) => errors.push(`Renderer exited: ${details.reason}`));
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
  for (const [method, key] of [
    ["setPermissionCheckHandler", "check"],
    ["setPermissionRequestHandler", "request"],
  ]) {
    const original = ses[method].bind(ses);
    ses[method] = (handler) => {
      permissions[key] = handler;
      original(handler);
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
    session: ses,
    async start() {
      const created = once(app, "browser-window-created");
      await import("../../src/main.mjs");
      const [, window] = await created;
      await once(window.webContents, "did-finish-load");
      await window.webContents.executeJavaScript("window.ipc.stateGet('keys')");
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
