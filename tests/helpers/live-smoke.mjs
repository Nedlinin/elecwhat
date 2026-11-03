import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import dbus from "@homebridge/dbus-native";
import { app, Menu, Tray, dialog } from "electron";
import sharp from "sharp";
import { createFixture, origin, page, phone, message } from "./electron-fixture.mjs";
import { until, userAgentChecks } from "./security-smoke.mjs";

const html = (body) => new Response(body, { headers: { "content-type": "text/html" } });
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const open = (url) => ({ action: "IPC", method: "open", args: [url] });
const eventually = async (predicate) => {
  const deadline = Date.now() + 5000;
  while (!(await predicate())) {
    if (Date.now() > deadline) throw new Error("Live configuration condition timed out");
    await pause(20);
  }
};
const find = (menu, predicate) => {
  for (const item of menu.items) {
    if (predicate(item)) return item;
    const found = item.submenu && find(item.submenu, predicate);
    if (found) return found;
  }
};

// Asks the private test bus whether the production D-Bus service name is owned; null without a session bus.
async function serviceOwned() {
  if (!process.env.DBUS_SESSION_BUS_ADDRESS) return null;
  const bus = dbus.sessionBus();
  try {
    return await new Promise((resolve, reject) =>
      bus.invoke(
        {
          destination: "org.freedesktop.DBus",
          path: "/org/freedesktop/DBus",
          interface: "org.freedesktop.DBus",
          member: "NameHasOwner",
          signature: "s",
          body: ["fr.carru.elecwhat"],
        },
        (error, owned) => (error ? reject(new Error(String(error))) : resolve(owned)),
      ),
    );
  } finally {
    bus.connection.end();
  }
}

// Collects Unity LauncherEntry count updates on the private test bus; null without a session bus.
function launcherCounts() {
  if (!process.env.DBUS_SESSION_BUS_ADDRESS) return null;
  const bus = dbus.sessionBus();
  const counts = [];
  bus.connection.on("message", (msg) => {
    if (msg.interface !== "com.canonical.Unity.LauncherEntry" || msg.member !== "Update") return;
    const count = msg.body[1].find(([name]) => name === "count");
    counts.push(Number(count[1][1][0]));
  });
  bus.addMatch("type='signal',interface='com.canonical.Unity.LauncherEntry',member='Update'", () => {});
  return { counts, end: () => bus.connection.end() };
}

export async function liveChecks(destination) {
  let trayMenu;
  const trayImages = [];
  const setContextMenu = Tray.prototype.setContextMenu;
  Tray.prototype.setContextMenu = function (menu) {
    trayMenu = menu;
    return setContextMenu.call(this, menu);
  };
  const setImage = Tray.prototype.setImage;
  Tray.prototype.setImage = function (image) {
    trayImages.push(image.getSize());
    return setImage.call(this, image);
  };
  const prompts = [],
    answers = [],
    messages = [];
  dialog.showMessageBox = async (options) => {
    if (options.buttons?.length !== 2) {
      messages.push(options.message);
      return { response: 0 };
    }
    prompts.push(options);
    return { response: answers.shift() ?? options.cancelId };
  };
  dialog.showErrorBox = (...args) => assert.fail(`Unexpected error dialog: ${args.join(": ")}`);
  app.relaunch = () => assert.fail("Configuration changes must never relaunch the process");
  // CLI log level must keep precedence over live log-level edits; the debug refresh log proves it.
  process.argv.push("--log-level=debug");

  let accepted = {
    dbus: false,
    "register-url-scheme": false,
    spellcheck: false,
    "spellcheck-languages": [],
    "show-at-startup": false,
    "notification-prefix": "Fixture: ",
    "log-level": "debug",
    "menu-bar": false,
    "retry-interval": 600000,
    "esc-toggle-window": false,
    css: ["textarea { --live: one; border: 6px solid red }"],
    keys: { "C F12": open(`https://example.org/?phone=${phone}&text=${message}`) },
    url: `${origin}/`,
  };
  const fixture = await createFixture(
    (profile) => {
      mkdirSync(path.join(profile, "user-scripts"));
      for (const name of ["live", "accepted"])
        writeFileSync(
          path.join(profile, "user-scripts", `${name}.js`),
          `console.log("CUSTOM_RAN:${name}:" + location.href);`,
        );
      return accepted;
    },
    { nativeNotifications: true },
  );
  fixture.session.setSpellCheckerDictionaryDownloadURL("http://127.0.0.1:9/");
  const configFile = path.join(fixture.profile, "config.json");
  fixture.routes.set(`${origin}/`, () => html(`${page}<style>textarea { --page: kept }</style>`));
  fixture.routes.set(`${origin}/?live=2`, () => html(page));
  fixture.routes.set(`${origin}/send?text=live-outage`, () => Response.error());
  const window = await fixture.start();
  const wc = window.webContents;
  const js = (source) => wc.executeJavaScript(source);
  const applicationMenu = Menu.getApplicationMenu();
  const refreshes = () => fixture.logs.filter((line) => line.startsWith("Configuration refreshed")).length;
  // Atomic replacement through a sibling, then wait for the one owned refresh.
  const write = async (text) => {
    const before = refreshes();
    writeFileSync(`${configFile}.edit`, text);
    renameSync(`${configFile}.edit`, configFile);
    await until(() => refreshes() > before);
  };
  const save = (changes) => write(JSON.stringify((accepted = { ...accepted, ...changes })));
  const style = (name) => js(`getComputedStyle(document.querySelector("textarea")).getPropertyValue("${name}").trim()`);
  const policy = () => js("window.__testIpc.sendSync('notification-policy')");
  const press = (init) =>
    js(`document.dispatchEvent(new KeyboardEvent("keydown", {bubbles: true, ...${JSON.stringify(init)}}))`);
  const checked = (id) => [applicationMenu.getMenuItemById(id).checked, trayMenu.getMenuItemById(id).checked];
  const reloadVisible = () => [
    applicationMenu.getMenuItemById("reload-pending").visible,
    trayMenu.getMenuItemById("reload-pending").visible,
  ];
  const ran = (name) => fixture.logs.filter((line) => line.startsWith(`CUSTOM_RAN:${name}:`));
  await eventually(async () => (await style("--live")) === "one");
  // DevTools front-end commits are not application navigations.
  const appCommits = () => fixture.commits.filter(({ url }) => !url.startsWith("devtools:")).length;
  const startupCommits = appCommits();
  await js("window.__document = 'original'");
  const report = { boundaries: {}, steps: [] };

  // 1. Safe settings apply through existing owners without navigation or prompts.
  const iconsDir = path.join(fixture.profile, "live-icons");
  mkdirSync(iconsDir);
  const png = await sharp({ create: { width: 12, height: 12, channels: 4, background: "red" } })
    .png()
    .toBuffer();
  writeFileSync(path.join(iconsDir, "f02.png"), png);
  wc.emit("page-favicon-updated", {}, [`${origin}/favicon/1x/f02/v4/`]);
  await pause(100);
  const imagesBefore = trayImages.length;
  assert.equal(window.isMenuBarVisible(), false);
  assert.equal(window.isVisible(), false);
  await save({
    "mute-notifications": true,
    "notification-prefix": "Live: ",
    "quit-on-close": true,
    "menu-bar": true,
    "menu-bar-auto-hide": false,
    "esc-toggle-window": true,
    keys: { "C F11": open("https://example.org/live-key") },
    // Visible in live-css.png: green fill from the new sheet, no red border left by the removed one.
    css: ["textarea { --live: two; background: rgb(200, 235, 210); width: 320px; height: 120px }"],
    "log-level": "error",
    "show-at-startup": true,
    "icons-directory": iconsDir,
    "spellcheck-languages": ["en-US"],
  });
  assert.deepEqual(await policy(), { mute: true, hidePreviews: false, prefix: "Live: " });
  assert.deepEqual(checked("mute-notifications"), [true, true]);
  assert.equal(trayMenu.getMenuItemById("quit-on-close").checked, true);
  assert.equal(window.isMenuBarVisible(), true);
  assert.equal(window.isVisible(), false, "show-at-startup applies at the next launch only");
  await eventually(async () => (await style("--live")) === "two");
  assert.equal(await style("--page"), "kept", "website-owned styling is untouched");
  assert.notEqual(await style("border-top-color"), "rgb(255, 0, 0)", "the replaced app stylesheet is removed");
  await press({ key: "F12", ctrlKey: true });
  await press({ key: "F11", ctrlKey: true });
  await until(() => fixture.external.length === 1);
  assert.deepEqual(fixture.external, ["https://example.org/live-key"], "old bindings are removed");
  await press({ key: "Escape" });
  await until(() => window.isVisible());
  await until(() => trayImages.length > imagesBefore);
  assert.deepEqual(trayImages.at(-1), { width: 12, height: 12 }, "icon cache invalidated and current icon refreshed");
  assert.deepEqual(fixture.session.getSpellCheckerLanguages(), ["en-US"]);
  await save({ "open-dev-tools": true });
  await until(() => wc.isDevToolsOpened());
  const launcher = launcherCounts();
  await save({ "open-dev-tools": false, dbus: true });
  await until(() => !wc.isDevToolsOpened());
  const dbusEnabled = await serviceOwned();
  if (dbusEnabled !== null) {
    for (let i = 0; i < 100 && !(await serviceOwned()); i++) await pause(50);
    assert.equal(await serviceOwned(), true);
    // The newly enabled service publishes the already observed unread count without a new favicon event.
    await eventually(() => launcher.counts.includes(2));
    launcher.end();
    await save({ dbus: false });
    for (let i = 0; i < 100 && (await serviceOwned()); i++) await pause(50);
    assert.equal(await serviceOwned(), false);
  }
  assert.equal(appCommits(), startupCommits, "safe settings never navigate");
  assert.equal(await js("window.__document"), "original");
  assert.equal(prompts.length, 0);
  report.steps.push({
    name: "safe-live",
    policy: await policy(),
    menuBarVisible: window.isMenuBarVisible(),
    trayIcon: trayImages.at(-1),
    devTools: "opened and closed",
    dbus: dbusEnabled === null ? "no session bus" : "service registered, seeded unread 2, then released",
    cliLogLevelPrecedence: true,
  });
  if (destination) {
    const capture = await wc.capturePage();
    writeFileSync(path.join(destination, "live-css.png"), capture.toPNG());
  }

  // 2. Own writes, comments and unrelated directory files do not loop or prompt.
  trayMenu.getMenuItemById("quit-on-close").click();
  await until(() => JSON.parse(readFileSync(configFile, "utf8"))["quit-on-close"] === false);
  accepted["quit-on-close"] = false;
  const settled = refreshes();
  await pause(400);
  assert.ok(refreshes() - settled <= 1, "own write refreshes at most once and never loops");
  await write(`// comment only\n${JSON.stringify(accepted)}`);
  writeFileSync(path.join(fixture.profile, "persistent-state.json.unrelated"), "{}");
  await pause(300);
  assert.equal(prompts.length, 0);
  assert.equal(trayMenu.getMenuItemById("quit-on-close").checked, false);

  // 3. Invalid, non-object and missing files keep the last valid state; a valid save recovers.
  for (const bad of ["{ broken", "[]"]) await write(bad);
  assert.equal(readFileSync(configFile, "utf8"), "[]", "invalid edits are never overwritten");
  assert.deepEqual(await policy(), { mute: true, hidePreviews: false, prefix: "Live: " });
  assert.equal(await style("--live"), "two");
  // A failed native save keeps its session-only privacy request through later unrelated edits.
  trayMenu.getMenuItemById("hide-notification-previews").click();
  await until(() => messages.length === 1);
  await save({ "notification-prefix": "Again: " });
  assert.deepEqual(await policy(), { mute: true, hidePreviews: true, prefix: "Again: " });
  await save({ "mute-notifications": "invalid" });
  assert.deepEqual(
    await policy(),
    { mute: true, hidePreviews: true, prefix: "Again: " },
    "invalid values keep live privacy",
  );
  await save({ "mute-notifications": false });
  assert.deepEqual(checked("mute-notifications"), [false, false]);
  assert.deepEqual(checked("hide-notification-previews"), [true, true]);
  report.steps.push({ name: "invalid-and-privacy", policy: await policy() });

  // 4. A native merged save adopts the external edit it read through the same apply owner.
  writeFileSync(configFile, JSON.stringify((accepted = { ...accepted, css: ["textarea { --live: merged }"] })));
  applicationMenu.getMenuItemById("mute-notifications").click();
  accepted["mute-notifications"] = true;
  await eventually(async () => (await style("--live")) === "merged");
  assert.equal(JSON.parse(readFileSync(configFile, "utf8"))["mute-notifications"], true);
  assert.equal(appCommits(), startupCommits);

  // 5. Page settings prompt with default Later; Later keeps the document; edits coalesce and revert.
  const agent = "Live Agent/2.0 Chrome/140.0.0.0";
  const originalAgent = wc.getUserAgent();
  answers.push(0);
  await save({ "user-agent": agent });
  await until(() => prompts.length === 1);
  assert.equal(prompts[0].defaultId, 0);
  assert.equal(prompts[0].cancelId, 0);
  assert.equal(prompts[0].buttons[0], "Later");
  assert.match(prompts[0].detail, /interrupt calls/);
  await until(() => reloadVisible().every(Boolean));
  answers.push(0);
  await save({ url: `${origin}/?live=1` });
  await until(() => prompts.length === 2);
  await write(`/* note */ ${JSON.stringify(accepted)}`);
  await pause(200);
  assert.equal(prompts.length, 2, "declined state is not prompted again");
  const { "user-agent": _agent, url: _url, ...reverted } = accepted;
  accepted = { ...reverted, url: `${origin}/` };
  await write(JSON.stringify(accepted));
  await until(() => reloadVisible().every((visible) => !visible));
  answers.push(0);
  await save({ "user-agent": agent, scripts: ["${userData}/user-scripts/live.js"] });
  await until(() => prompts.length === 3);
  await pause(200);
  assert.equal(await js("window.__document"), "original", "Later preserves the current document");
  assert.equal(appCommits(), startupCommits);
  assert.equal(wc.getUserAgent(), originalAgent);
  assert.equal(fixture.session.getUserAgent(), originalAgent);
  assert.deepEqual(ran("live"), []);
  report.steps.push({ name: "later", prompts: prompts.length, document: "preserved", userAgent: "unchanged" });

  // 6. The existing Reload action applies the pending state once without a process restart.
  const requestsBefore = fixture.requests.length;
  const reloaded = once(wc, "did-finish-load");
  find(applicationMenu, (item) => item.label === "Reload").click();
  await reloaded;
  await until(() => ran("live").length === 1);
  assert.equal(await js("window.__document"), undefined);
  const userAgent = await userAgentChecks(fixture, window, agent, requestsBefore);
  assert.deepEqual(reloadVisible(), [false, false]);
  report.boundaries.userAgent = userAgent;

  // 7. Accepting the prompt reloads with the latest state; URLs stay on the canonical origin.
  answers.push(1);
  await save({ scripts: ["${userData}/user-scripts/accepted.js"], url: `${origin}/?live=2` });
  await until(() => ran("accepted").length === 1 && wc.getURL() === `${origin}/?live=2`);
  answers.push(1);
  await save({ url: "https://foreign.test/" });
  await until(() => prompts.length === 5);
  await until(() => wc.getURL() === `${origin}/` && ran("accepted").length === 2);
  assert.equal(fixture.external.includes("https://foreign.test/"), false);
  report.steps.push({ name: "reload-now", url: wc.getURL(), prompts: prompts.length });

  // 8. Live retry interval: a failure from the local page retries the configured URL; recovery is never customized.
  await save({ "retry-interval": 300 });
  let failures = 1;
  fixture.routes.set(`${origin}/`, () => (failures-- > 0 ? Response.error() : html(page)));
  app.emit("second-instance", {}, ["electron", "whatsapp://send?text=live-outage"], "unused", {});
  await until(() => wc.getURL().endsWith("/src-web/recovery.html"));
  await until(() => !wc.isLoading());
  await save({ css: ["textarea { --live: after-recovery }"] });
  const retries = () => fixture.navigations.filter(({ url }) => url === `${origin}/`);
  const before = retries().length;
  await wc.mainFrame.executeJavaScript("window.recovery.retry()");
  await until(() => retries().length === before + 2);
  const delay = retries().at(-1).time - retries().at(-2).time;
  assert.ok(delay >= 250 && delay < 5000, `automatic retry used the live interval: ${delay}ms`);
  await until(() => wc.getURL() === `${origin}/`);
  await eventually(async () => (await style("--live")) === "after-recovery");
  assert.ok(ran("accepted").every((line) => !line.includes("recovery.html")));
  report.steps.push({ name: "retry-interval", automaticRetryDelay: delay, retried: wc.getURL() });

  // 9. An aborted navigation keeps the document; its app stylesheets are still replaced and removed.
  await save({ css: ["textarea { --abort: old }"] });
  await eventually(async () => (await style("--abort")) === "old");
  await js("window.__document = 'survivor'");
  fixture.routes.set(`${origin}/send?text=live-abort`, () => new Response(null, { status: 204 }));
  const commitsBeforeAbort = appCommits();
  app.emit("second-instance", {}, ["electron", "whatsapp://send?text=live-abort"], "unused", {});
  await until(() => fixture.requests.some(({ url }) => url === `${origin}/send?text=live-abort`));
  await until(() => !wc.isLoading());
  await pause(100);
  assert.equal(appCommits(), commitsBeforeAbort, "the 204 response aborts without committing");
  assert.equal(await js("window.__document"), "survivor");
  await save({ css: ["textarea { --live: replaced }"] });
  await eventually(async () => (await style("--live")) === "replaced");
  await eventually(async () => (await style("--abort")) === "");
  await save({ css: [] });
  await eventually(async () => (await style("--live")) === "");
  assert.equal(await js("window.__document"), "survivor");
  report.steps.push({ name: "css-after-aborted-navigation", replaced: true, removed: true });

  // 9a. A newer save retires a superseded run's partial insertions while its remote stylesheet is still held.
  let releaseSheet;
  const sheetUrl = `${origin}/held.css`;
  fixture.routes.set(
    sheetUrl,
    () => new Promise((resolve) => (releaseSheet = () => resolve(new Response("textarea { --sheet: late }")))),
  );
  await save({ css: ["textarea { --live: red; color: rgb(255, 0, 0) !important }", sheetUrl] });
  await until(() => releaseSheet !== undefined);
  await eventually(async () => (await style("--live")) === "red");
  await save({ css: ["textarea { --live: green; color: rgb(0, 128, 0) }"] });
  await eventually(async () => (await style("color")) === "rgb(0, 128, 0)");
  assert.equal(await style("--live"), "green", "the newer save wins before the old fetch resolves");
  releaseSheet();
  await pause(200);
  assert.equal(await style("color"), "rgb(0, 128, 0)", "the late stale run inserts nothing");
  assert.equal(await style("--sheet"), "");
  await save({ css: [] });
  await eventually(async () => (await style("--live")) === "");
  assert.equal(await js("window.__document"), "survivor");
  report.steps.push({ name: "css-superseded-partial-run", newerWins: true, lateFetchIgnored: true, removed: true });

  // 9b. Renderer edits saved while a navigation is held reach the retained document when it aborts.
  let releaseHeld;
  fixture.routes.set(
    `${origin}/send?text=live-held`,
    () => new Promise((resolve) => (releaseHeld = () => resolve(new Response(null, { status: 204 })))),
  );
  const acceptedRuns = ran("accepted").length;
  app.emit("second-instance", {}, ["electron", "whatsapp://send?text=live-held"], "unused", {});
  await until(() => releaseHeld !== undefined);
  await save({ css: ["textarea { --live: held }"], keys: { "C F10": open("https://example.org/held-key") } });
  // The frame API reads the document now; webContents.executeJavaScript would wait for the held load.
  const frameStyle = () =>
    wc.mainFrame.executeJavaScript(`getComputedStyle(document.querySelector("textarea")).getPropertyValue("--live")`);
  assert.equal((await frameStyle()).trim(), "", "renderer edits wait while the navigation is pending");
  releaseHeld();
  await until(() => !wc.isLoading());
  await eventually(async () => (await style("--live")) === "held");
  await press({ key: "F10", ctrlKey: true });
  await until(() => fixture.external.includes("https://example.org/held-key"));
  assert.equal(appCommits(), commitsBeforeAbort);
  assert.equal(await js("window.__document"), "survivor");
  assert.equal(ran("accepted").length, acceptedRuns, "reconciling never reruns user scripts");
  report.steps.push({ name: "renderer-edits-during-aborted-navigation", css: "applied", keys: "applied" });

  // 9c. An approved URL/script navigation answered with 204 keeps the old document and its scripts pending.
  const liveRuns = ran("live").length;
  fixture.routes.set(`${origin}/?live=204`, () => new Response(null, { status: 204 }));
  answers.push(1);
  let promptCount = prompts.length;
  await save({ url: `${origin}/?live=204`, scripts: ["${userData}/user-scripts/live.js"] });
  await until(() => prompts.length === promptCount + 1);
  await until(() => fixture.requests.some(({ url }) => url === `${origin}/?live=204`));
  await until(() => !wc.isLoading());
  await pause(200);
  assert.equal(appCommits(), commitsBeforeAbort, "the approved navigation did not commit");
  assert.equal(await js("window.__document"), "survivor");
  assert.equal(ran("live").length, liveRuns);
  assert.deepEqual(reloadVisible(), [true, true], "the change stays pending after the abort");
  await save({ css: ["textarea { --live: unrelated }"] });
  await eventually(async () => (await style("--live")) === "unrelated");
  assert.equal(prompts.length, promptCount + 1, "the refused approval is not prompted again");
  fixture.routes.set(`${origin}/?live=204`, () => html(page));
  trayMenu.getMenuItemById("reload-pending").click();
  await until(() => ran("live").length === liveRuns + 1 && wc.getURL() === `${origin}/?live=204`);
  assert.equal(await js("window.__document"), undefined);
  await until(() => reloadVisible().every((visible) => !visible));
  report.steps.push({ name: "approved-navigation-204", retained: true, appliedLater: wc.getURL() });

  // 9d. A page that cancels its unload keeps its document; the approved user agent stays pending and reverts.
  const keptAgent = wc.getUserAgent();
  // beforeunload can only cancel after user activation.
  await wc.executeJavaScript(
    "window.__document = 'guarded'; window.__guard = (event) => event.preventDefault(); addEventListener('beforeunload', window.__guard); 0",
    true,
  );
  const unloadAgent = "Unload Agent/5.0 Chrome/140.0.0.0";
  answers.push(1);
  promptCount = prompts.length;
  const unloadCommits = appCommits();
  await save({ "user-agent": unloadAgent });
  await until(() => prompts.length === promptCount + 1);
  await pause(300);
  assert.equal(await js("window.__document"), "guarded");
  assert.equal(appCommits(), unloadCommits);
  assert.deepEqual(reloadVisible(), [true, true]);
  assert.equal(wc.getUserAgent(), keptAgent, "the retained document's navigation policy is restored");
  assert.equal(fixture.session.getUserAgent(), keptAgent);
  assert.equal(app.userAgentFallback, keptAgent);
  await js("removeEventListener('beforeunload', window.__guard)");
  // A newer edit coalesces with the refused one; accepting applies both in one navigation.
  const unloadRequests = fixture.requests.length;
  const unloaded = once(wc, "did-finish-load");
  answers.push(1);
  await save({ url: `${origin}/` });
  await until(() => prompts.length === promptCount + 2);
  await unloaded;
  assert.equal(await js("window.__document"), undefined);
  // Favicon agreement is proven once in step 6; the icon cache makes a second fetch unobservable.
  const unloadFirst = fixture.requests.slice(unloadRequests).find((request) => request.url === `${origin}/`);
  assert.equal(unloadFirst.userAgent, unloadAgent);
  assert.equal(await js("window.__firstUA"), unloadAgent);
  assert.equal(wc.getUserAgent(), unloadAgent);
  assert.equal(fixture.session.getUserAgent(), unloadAgent);
  assert.deepEqual(reloadVisible(), [false, false]);
  report.steps.push({ name: "unload-canceled", retained: true, appliedLater: unloadAgent });

  // 10. Approving page settings while the local page is still Connecting replaces the pending attempt.
  const held = [];
  const hold = () => new Promise((resolve) => held.push(() => resolve(html(page))));
  // Manual Retry from the offline page leaves the local page Connecting while the held request is pending.
  const connecting = async () => {
    const heldBefore = held.length;
    app.emit("second-instance", {}, ["electron", "whatsapp://send?text=live-outage"], "unused", {});
    await until(() => wc.getURL().endsWith("/src-web/recovery.html"));
    await until(() => !wc.isLoading());
    await wc.mainFrame.executeJavaScript("window.recovery.retry()");
    await until(() => held.length > heldBefore);
    // webContents.executeJavaScript waits for loading to stop; the frame API reads the local page now.
    const heading = () => wc.mainFrame.executeJavaScript("document.getElementById('heading').textContent");
    await eventually(async () => (await heading()) === "Connecting");
  };
  const delayedChecks = async (agentValue, url, since) => {
    await until(() => wc.getURL() === url && !wc.isLoading());
    const first = fixture.requests.slice(since).find((request) => request.url === url);
    assert.equal(first.userAgent, agentValue, "the replacement's first request uses the approved UA");
    assert.equal(await js("window.__firstUA"), agentValue);
    assert.equal(wc.getUserAgent(), agentValue);
    assert.equal(fixture.session.getUserAgent(), agentValue);
    await js("window.__document = 'replacement'");
    for (const release of held.splice(0)) release();
    await pause(300);
    assert.equal(wc.getURL(), url, "the superseded request never commits");
    assert.equal(await js("window.__document"), "replacement");
    assert.deepEqual(reloadVisible(), [false, false]);
  };
  const delayedAgent = "Delayed Agent/3.0 Chrome/140.0.0.0";
  fixture.routes.set(`${origin}/`, (request) =>
    request.headers.get("user-agent") === delayedAgent ? html(page) : hold(),
  );
  // 10a. User agent only: the same URL is requested again with the new UA.
  await connecting();
  let since = fixture.requests.length;
  answers.push(1);
  promptCount = prompts.length;
  await save({ "user-agent": delayedAgent });
  await until(() => prompts.length === promptCount + 1);
  await delayedChecks(delayedAgent, `${origin}/`, since);
  // 10b. URL and user agent together while the configured URL is still held.
  const finalAgent = "Final Agent/4.0 Chrome/140.0.0.0";
  fixture.routes.set(`${origin}/`, hold);
  await connecting();
  since = fixture.requests.length;
  answers.push(1);
  promptCount = prompts.length;
  await save({ url: `${origin}/?live=3`, "user-agent": finalAgent });
  await until(() => prompts.length === promptCount + 1);
  await delayedChecks(finalAgent, `${origin}/?live=3`, since);
  report.steps.push({ name: "reload-while-connecting", userAgent: "fresh first request", url: wc.getURL() });

  await fixture.assertHealthy();
  return {
    passed: true,
    electron: process.versions.electron,
    boundaries: {
      ...report.boundaries,
      live: [
        "mute-notifications",
        "hide-notification-previews",
        "notification-prefix",
        "quit-on-close (close behavior)",
        "log-level (CLI precedence)",
        "menu-bar",
        "menu-bar-auto-hide",
        "open-dev-tools (DEBUG precedence)",
        "spellcheck-languages",
        "dbus",
        "retry-interval",
        "icons-directory",
        "keys",
        "esc-toggle-window",
        "css",
      ],
      pageReload: ["url", "user-agent", "scripts"],
      nextLaunch: ["show-at-startup", "register-url-scheme", "spellcheck"],
    },
    steps: report.steps,
    prompts: prompts.map(({ message, buttons, defaultId, cancelId }) => ({ message, buttons, defaultId, cancelId })),
  };
}
