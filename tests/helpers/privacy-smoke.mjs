import assert from "node:assert/strict";
import { once } from "node:events";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { app, BrowserWindow, Menu, Tray, dialog } from "electron";
import { createFixture, origin, page, phone, message } from "./electron-fixture.mjs";
import { until } from "./security-smoke.mjs";

const html = (body) => new Response(body, { headers: { "content-type": "text/html" } });
const script = (body) => new Response(body, { headers: { "content-type": "text/javascript" } });
const ids = { mute: "mute-notifications", hidePreviews: "hide-notification-previews" };
const identifyingOptions = {
  body: message,
  icon: `${origin}/avatar-${phone}.png`,
  image: `${origin}/image-${phone}.png`,
  tag: `chat-${phone}`,
  data: { phone, message },
};
const leaks = (value) =>
  [phone, message, "Fixture: ", "avatar-", "image-", "chat-"].filter((part) => JSON.stringify(value).includes(part));

export async function privacyChecks() {
  let trayMenu;
  const setContextMenu = Tray.prototype.setContextMenu;
  Tray.prototype.setContextMenu = function (menu) {
    trayMenu = menu;
    return setContextMenu.call(this, menu);
  };
  const tooltips = [];
  const setToolTip = Tray.prototype.setToolTip;
  Tray.prototype.setToolTip = function (text) {
    tooltips.push(text);
    return setToolTip.call(this, text);
  };
  const warnings = [];
  dialog.showMessageBox = async (options) => {
    warnings.push(options.message);
    return { response: 0 };
  };
  dialog.showErrorBox = (...args) => assert.fail(`Unexpected error dialog: ${args.join(": ")}`);
  // Saved mute=true must also cover a notification constructed while the first document is parsing.
  const fixture = await createFixture(
    { "mute-notifications": true, "retry-interval": 600000 },
    { nativeNotifications: true },
  );
  const configFile = path.join(fixture.profile, "config.json");
  const early = `<script>window.__early = new Notification(${JSON.stringify(phone)}, {body: ${JSON.stringify(message)}});</script>`;
  fixture.routes.set(`${origin}/`, () => html(page + early));
  fixture.routes.set(`${origin}/notify-worker.js`, () =>
    script("try { new Notification('worker'); } catch {} postMessage(Notification.permission);"),
  );
  fixture.routes.set(`${origin}/notify-shared.js`, () =>
    script(
      "onconnect = (event) => { try { new Notification('shared'); } catch {} event.ports[0].postMessage(Notification.permission); };",
    ),
  );
  fixture.routes.set(`${origin}/notify-sw.js`, () =>
    script(`self.onmessage = (event) => self.registration.showNotification('service worker').then(
        () => event.source.postMessage('shown'), () => event.source.postMessage('denied'));`),
  );
  const outage = `${origin}/send?text=privacy-outage`;
  fixture.routes.set(outage, () => Response.error());

  const window = await fixture.start();
  const wc = window.webContents;
  const js = (source) => wc.executeJavaScript(source);
  const applicationMenu = Menu.getApplicationMenu();
  const item = (menu, key) => menu.getMenuItemById(ids[key]);
  const menuPolicy = () => ({
    application: {
      mute: item(applicationMenu, "mute").checked,
      hidePreviews: item(applicationMenu, "hidePreviews").checked,
    },
    tray: { mute: item(trayMenu, "mute").checked, hidePreviews: item(trayMenu, "hidePreviews").checked },
  });
  const expectMenus = (mute, hidePreviews) => {
    const state = menuPolicy();
    assert.deepEqual(state, { application: { mute, hidePreviews }, tray: { mute, hidePreviews } });
    return state;
  };
  const saved = () => readFileSync(configFile, "utf8");
  const delivered = () =>
    js("window.__notifications.map(({title, options, listeners}) => ({title, options, listeners}))");
  const construct = (title = phone, options = identifyingOptions) =>
    js(`void new Notification(${JSON.stringify(title)}, ${JSON.stringify(options)})`);
  const details = { isMainFrame: true, requestingUrl: `${origin}/` };
  const permissions = async () => {
    let requested;
    fixture.permissions.request(wc, "notifications", (allowed) => (requested = allowed), details);
    return {
      check: fixture.permissions.check(wc, "notifications", origin, details),
      request: requested,
      page: await js("Notification.requestPermission().then(result => [Notification.permission, result])"),
    };
  };
  const trustedPermissions = [await permissions()];
  const steps = [];
  const step = (name, extra = {}) => steps.push({ name, menus: menuPolicy(), ...extra });

  // Saved mute: startup, early document construction and constructor escapes never reach the constructor.
  const startup = expectMenus(true, false);
  assert.deepEqual(await delivered(), []);
  assert.equal(await js("typeof window.__early.close"), "function");
  assert.equal(await js("typeof window.realNotification"), "undefined");
  assert.equal(await js("Notification.prototype.constructor === Notification"), true);
  await construct();
  await js(`void new Notification.prototype.constructor(${JSON.stringify(phone)})`);
  await js(`void new window.__early.constructor(${JSON.stringify(phone)})`);
  await js(`void new (Object.getPrototypeOf(window.__early).constructor)(${JSON.stringify(phone)})`);
  const mutedHandle = await js(`(() => {
    const handle = new Notification(${JSON.stringify(phone)}, ${JSON.stringify(identifyingOptions)});
    const events = [];
    handle.onclick = () => events.push('onclick');
    handle.addEventListener('click', () => events.push('listener'));
    handle.onclose = () => events.push('onclose');
    handle.dispatchEvent(new Event('click'));
    handle.close();
    handle.close();
    return events;
  })()`);
  assert.deepEqual(mutedHandle, ["onclick", "listener", "onclose"]);
  assert.deepEqual(await delivered(), []);
  trustedPermissions.push(await permissions());
  step("saved-mute", { constructed: 0 });

  // Policy bridge: only the protected main frame receives policy.
  const bridge = {
    main: await js("window.__testIpc.sendSync('notification-policy')"),
    extraArgument: await js("window.__testIpc.sendSync('notification-policy', 'extra')"),
  };
  assert.deepEqual(bridge.main, { mute: true, hidePreviews: false, prefix: "Fixture: " });
  assert.equal(bridge.extraArgument, null);

  // Unread tooltip is independent of mute and of icon download failure.
  wc.emit("page-favicon-updated", {}, [`${origin}/favicon/1x/f03/v4/`]);
  assert.equal(tooltips.at(-1), "elecwhat (3)");

  // Muted app-owned outage notification: zero native show calls; recovery sender is rejected by the bridge.
  const outageFailed = () => until(() => wc.getURL().endsWith("/src-web/recovery.html"));
  app.emit("second-instance", {}, ["electron", "whatsapp://send?text=privacy-outage"], "unused", {});
  await outageFailed();
  await until(() => !wc.isLoading());
  bridge.recovery = await js("window.__testIpc.sendSync('notification-policy')");
  assert.equal(bridge.recovery, null);
  assert.equal(fixture.notifications.length, 0, "Muted outage must not construct or show");
  const mutedOutageShows = fixture.notifications.length;
  // Recovery return reinstalls once with current policy.
  await wc.loadURL(`${origin}/`);
  await js("window.ipc.stateGet('keys')");
  assert.deepEqual(await delivered(), []);
  step("muted-outage", { nativeShows: mutedOutageShows });

  // Unmute from the application menu; tray reflects it and the choice is saved.
  item(applicationMenu, "mute").click();
  const unmuted = expectMenus(false, false);
  assert.equal(JSON.parse(saved())["mute-notifications"], false);
  await construct(phone, { body: message });
  let notifications = await delivered();
  assert.deepEqual(notifications, [{ title: `Fixture: ${phone}`, options: { body: message }, listeners: ["click"] }]);
  window.hide();
  await js("window.__notifications[0].dispatchEvent(new Event('click'))");
  await until(() => window.isVisible());
  const clickFocused = window.isVisible();
  trustedPermissions.push(await permissions());
  step("unmuted", { constructed: notifications.length, clickFocused });

  app.emit("second-instance", {}, ["electron", "whatsapp://send?text=privacy-outage"], "unused", {});
  await outageFailed();
  await until(() => fixture.notifications.length === 1);
  const unmutedOutageShows = fixture.notifications.length;
  await wc.loadURL(`${origin}/`);
  await js("window.ipc.stateGet('keys')");
  // Unmuted, the returned document's own early notification is delivered normally, wrapped once.
  const returned = await delivered();
  assert.deepEqual(returned, [{ title: `Fixture: ${phone}`, options: { body: message }, listeners: ["click"] }]);
  await js("window.__notifications = []");
  step("unmuted-outage", { nativeShows: unmutedOutageShows, recoveryReturn: returned });

  // Hide previews from the tray; the next construction is redacted without a reload.
  item(trayMenu, "hidePreviews").click();
  const hidden = expectMenus(false, true);
  assert.equal(JSON.parse(saved())["hide-notification-previews"], true);
  await construct(phone, { ...identifyingOptions, silent: true });
  notifications = await delivered();
  assert.deepEqual(notifications, [
    { title: "elecwhat", options: { body: "New notification", silent: true }, listeners: ["click"] },
  ]);
  assert.deepEqual(leaks(notifications), []);
  window.hide();
  await js("window.__notifications[0].dispatchEvent(new Event('click'))");
  await until(() => window.isVisible());
  trustedPermissions.push(await permissions());
  step("hidden-previews", { constructed: notifications.length, redactedLeaks: leaks(notifications) });

  // Reload reinstalls exactly one wrapper (one listener, no doubled prefix) with current policy.
  const reloaded = once(wc, "did-finish-load");
  wc.reload();
  await reloaded;
  await js("window.ipc.stateGet('keys')");
  // The inline document-start construction already sees current policy: redacted, wrapped once.
  const afterReload = await delivered();
  assert.deepEqual(afterReload, [{ title: "elecwhat", options: { body: "New notification" }, listeners: ["click"] }]);

  // A failed save still applies live policy, keeps disk and memory, and warns that it will not survive restart.
  writeFileSync(configFile, "{ broken edit");
  item(applicationMenu, "hidePreviews").click();
  const unsavedVisible = expectMenus(false, false);
  assert.equal(saved(), "{ broken edit");
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /could not be saved.*restarts/s);
  await construct(phone, { body: message });
  const visible = (await delivered()).at(-1);
  assert.deepEqual(visible, { title: `Fixture: ${phone}`, options: { body: message }, listeners: ["click"] });
  item(trayMenu, "mute").click();
  const unsavedMute = expectMenus(true, false);
  assert.equal(warnings.length, 2);
  const before = (await delivered()).length;
  await construct();
  assert.equal((await delivered()).length, before);
  trustedPermissions.push(await permissions());
  step("unsaved-mute", { warnings: warnings.length });
  wc.emit("page-favicon-updated", {}, [`${origin}/favicon/1x/f05/v4/`]);
  assert.equal(tooltips.at(-1), "elecwhat (5)");

  // Trusted main-frame permission results are identical before, during and after every toggle.
  for (const result of trustedPermissions) assert.deepEqual(result, trustedPermissions[0]);
  assert.deepEqual(trustedPermissions[0], { check: true, request: true, page: ["granted", "granted"] });

  // Unprotected paths: worker, shared worker, service worker, subframe and calling window are denied by identity.
  const decisionsFrom = (start) => fixture.notificationDecisions.slice(start);
  const unprotected = {};
  for (const [name, source] of [
    [
      "worker",
      "new Promise(resolve => { const w = new Worker('/notify-worker.js'); w.onmessage = e => resolve(e.data); })",
    ],
    [
      "sharedWorker",
      "new Promise(resolve => { const w = new SharedWorker('/notify-shared.js'); w.port.onmessage = e => resolve(e.data); })",
    ],
    [
      "serviceWorker",
      `navigator.serviceWorker.register('/notify-sw.js').then(() => navigator.serviceWorker.ready).then(reg =>
        new Promise(resolve => { navigator.serviceWorker.onmessage = e => resolve(e.data); reg.active.postMessage('go'); }))`,
    ],
    [
      "subframe",
      `new Promise(resolve => { const frame = document.createElement('iframe'); document.body.append(frame);
        const N = frame.contentWindow.Notification; const n = new N(${JSON.stringify(phone)}, {body: ${JSON.stringify(message)}});
        n.onerror = () => resolve(N.permission); n.onshow = () => resolve('shown'); })`,
    ],
  ]) {
    const start = fixture.notificationDecisions.length;
    const result = await js(source);
    await until(() => decisionsFrom(start).length > 0);
    const decisions = decisionsFrom(start);
    assert.ok(
      decisions.every(({ allowed }) => allowed === false),
      `${name} notification must be denied`,
    );
    assert.notEqual(result, "shown");
    unprotected[name] = { result, decisions };
  }
  for (const name of ["worker", "sharedWorker", "serviceWorker"]) {
    assert.ok(unprotected[name].decisions.every(({ contents, requestingUrl }) => !contents && requestingUrl === null));
  }
  assert.ok(unprotected.subframe.decisions.every(({ isMainFrame }) => isMainFrame === false));
  const childCreated = once(app, "browser-window-created");
  await js("void window.open('https://web.whatsapp.com/call', 'call')");
  const [, child] = await childCreated;
  await once(child.webContents, "did-finish-load");
  bridge.callingWindow = await child.webContents.executeJavaScript("window.__testIpc.sendSync('notification-policy')");
  assert.equal(bridge.callingWindow, null);
  const callDetails = { isMainFrame: true, requestingUrl: `${origin}/call` };
  unprotected.callingWindow = {
    check: fixture.permissions.check(child.webContents, "notifications", origin, callDetails),
    media: fixture.permissions.check(child.webContents, "media", origin, { ...callDetails, mediaType: "audio" }),
  };
  assert.deepEqual(unprotected.callingWindow, { check: false, media: true });
  child.destroy();
  const foreign = new BrowserWindow({ show: false });
  await foreign.loadURL(`${origin}/unowned`);
  bridge.foreign = await foreign.webContents.executeJavaScript("window.__testIpc.sendSync('notification-policy')");
  assert.equal(bridge.foreign, null);
  unprotected.foreign = fixture.permissions.check(foreign.webContents, "notifications", origin, details);
  assert.equal(unprotected.foreign, false);
  foreign.destroy();
  const recoveryUrl = pathToFileURL(path.join(app.getAppPath(), "src-web/recovery.html")).href;
  unprotected.recoveryDocument = fixture.permissions.check(wc, "notifications", origin, {
    isMainFrame: true,
    requestingUrl: recoveryUrl,
  });
  assert.equal(unprotected.recoveryDocument, false);

  await fixture.assertHealthy();
  return {
    passed: true,
    electron: process.versions.electron,
    menuPolicy: { startup, unmuted, hidden, unsavedVisible, unsavedMute },
    steps,
    redaction: { title: notifications[0].title, options: notifications[0].options, leaks: leaks(notifications) },
    mute: {
      webConstructions: 0,
      mutedHandle,
      mutedOutageShows,
      unmutedOutageShows,
      earlyDocumentConstruction: "suppressed",
      constructorEscapesSuppressed: true,
    },
    click: { delivered: clickFocused, hidden: true },
    reload: { listeners: afterReload[0].listeners, wrappedOnce: true },
    unsavedWarnings: warnings,
    trustedPermissions,
    bridge,
    unprotected,
    // Electron's PlatformNotificationService does not implement persistent (service-worker registration)
    // notifications, so registration.showNotification cannot deliver even where the window check passes.
    persistentNotifications: "unsupported by Electron; service-worker scope denied above",
    tooltips,
  };
}
