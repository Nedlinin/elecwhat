import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import vm from "node:vm";
import { JsonConfig } from "../src/json-config.mjs";
import { nativeSettings, notificationPolicy } from "../src/native-settings.mjs";
import { permissionAllowed } from "../src/web-policy.mjs";

const preload = readFileSync(new URL("../src-web/preload.js", import.meta.url), "utf-8");
const origin = "https://web.whatsapp.com";
const identifying = ["Prefix: ", "Alice", "private body", "icon.png", "image.png", "chat-tag", "secret-data"];

// Runs the production preload with a fake constructor installed first, as the Electron fixture does.
function install({ isMainFrame = true, location = { origin, protocol: "https:", pathname: "/" } } = {}) {
  const constructed = [];
  const focused = [];
  const installs = [];
  let reply = { mute: false, hidePreviews: false, prefix: "Prefix: " };
  let reads = 0;
  class FakeNotification extends EventTarget {
    static permission = "granted";
    static requestPermission() {
      return Promise.resolve("granted");
    }
    constructor(title, options) {
      super();
      this.title = title;
      this.options = options;
      constructed.push({ title, options });
    }
  }
  const window = { Notification: FakeNotification };
  const electron = {
    contextBridge: {
      exposeInMainWorld: () => {},
      executeInMainWorld: ({ func, args }) => {
        installs.push(func);
        func(...args);
      },
    },
    ipcRenderer: {
      sendSync: (channel, ...args) => {
        assert.equal(channel, "notification-policy");
        assert.deepEqual(args, []);
        reads++;
        if (reply instanceof Error) throw reply;
        return reply;
      },
      invoke: async (channel) => focused.push(channel),
    },
    webFrame: { setVisualZoomLevelLimits: () => {} },
  };
  vm.runInNewContext(preload, {
    require: () => electron,
    process: { isMainFrame, env: {} },
    location,
    window,
    EventTarget,
    Event,
    Proxy,
    Object,
    Promise,
  });
  return {
    window,
    FakeNotification,
    constructed,
    focused,
    installs,
    reads: () => reads,
    set: (value) => {
      reply = value;
    },
  };
}

const identifyingOptions = {
  body: "private body",
  icon: "icon.png",
  image: "image.png",
  badge: "icon.png",
  tag: "chat-tag",
  data: "secret-data",
  silent: true,
};

test("saved notification controls are validated booleans that default to false", () => {
  const config = (data) => ({ get: (key, fallback) => (Object.hasOwn(data, key) ? data[key] : fallback) });
  assert.deepEqual(notificationPolicy(config({})), { hidePreviews: false, mute: false });
  assert.deepEqual(notificationPolicy(config({ "hide-notification-previews": true, "mute-notifications": true })), {
    hidePreviews: true,
    mute: true,
  });
  for (const invalid of ["true", 1, null, {}, []]) {
    assert.deepEqual(
      notificationPolicy(config({ "hide-notification-previews": invalid, "mute-notifications": invalid })),
      { hidePreviews: false, mute: false },
    );
  }
});

test("native checkboxes apply live policy, synchronize menus and warn when saving fails", async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "notifications-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "config.json");
  writeFileSync(file, '{ "notification-prefix": "P: " }');
  const config = new JsonConfig(file);
  const notifications = notificationPolicy(config);
  const checks = [{}, {}].map(() => ({ "mute-notifications": {}, "hide-notification-previews": {} }));
  const menus = checks.map((items) => ({ getMenuItemById: (id) => items[id] }));
  const messages = [];
  let redraws = 0;
  const items = nativeSettings({
    config,
    shell: {},
    dialog: { showMessageBox: async (options) => messages.push(options), showErrorBox: assert.fail },
    reset: () => {},
    notifications,
    menus: () => [...menus, null],
    redraw: () => redraws++,
  });
  const byId = (id) => items().find((item) => item.id === id);
  for (const id of ["hide-notification-previews", "mute-notifications"]) {
    assert.equal(byId(id).type, "checkbox");
    assert.equal(byId(id).checked, false);
  }
  assert.equal(byId("mute-notifications").label, "Mute Notifications");
  await byId("mute-notifications").click({ checked: true });
  assert.equal(notifications.mute, true);
  assert.ok(checks.every((items) => items["mute-notifications"].checked === true));
  assert.equal(redraws, 1);
  assert.equal(JSON.parse(readFileSync(file, "utf8"))["mute-notifications"], true);
  assert.deepEqual(messages, []);
  assert.equal(byId("mute-notifications").checked, true, "rebuilt menus reflect the live policy");

  // An edit that makes the file invalid must not be replaced; the session still honors the request.
  writeFileSync(file, "{ broken edit");
  const memory = structuredClone(config.data);
  await byId("hide-notification-previews").click({ checked: true });
  assert.equal(notifications.hidePreviews, true);
  assert.ok(checks.every((items) => items["hide-notification-previews"].checked === true));
  assert.equal(readFileSync(file, "utf8"), "{ broken edit");
  assert.deepEqual(config.data, memory);
  assert.equal(messages.length, 1);
  assert.equal(messages[0].type, "warning");
  assert.match(messages[0].message, /could not be saved.*restarts/s);
  await byId("mute-notifications").click({ checked: false });
  assert.equal(notifications.mute, false);
  assert.ok(checks.every((items) => items["mute-notifications"].checked === false));
  assert.equal(messages.length, 2);

  const failures = [];
  const broken = nativeSettings({
    config,
    shell: {},
    dialog: {
      showMessageBox: async () => {
        throw new Error("no dialog");
      },
      showErrorBox: (...args) => failures.push(args),
    },
    reset: () => {},
    notifications,
  });
  await broken()
    .find((item) => item.id === "mute-notifications")
    .click({ checked: true });
  assert.equal(notifications.mute, true);
  assert.match(failures[0][1], /no dialog/);
});

test("the document-start wrapper delivers prefixed notifications with click-to-focus", () => {
  const page = install();
  assert.equal(page.installs.length, 1);
  const notification = new page.window.Notification("Alice", { body: "private body" });
  assert.deepEqual(page.constructed, [{ title: "Prefix: Alice", options: { body: "private body" } }]);
  notification.dispatchEvent(new Event("click"));
  assert.deepEqual(page.focused, ["notifyEv"]);
  assert.ok(notification instanceof page.window.Notification);
});

test("hidden previews forward only a fixed title, generic body and safe options", () => {
  const page = install();
  page.set({ mute: false, hidePreviews: true, prefix: "Prefix: " });
  const notification = new page.window.Notification("Alice", identifyingOptions);
  new page.window.Notification("Alice", { ...identifyingOptions, silent: "yes" });
  assert.deepEqual(JSON.parse(JSON.stringify(page.constructed)), [
    { title: "elecwhat", options: { body: "New notification", silent: true } },
    { title: "elecwhat", options: { body: "New notification" } },
  ]);
  const forwarded = JSON.stringify(page.constructed);
  for (const value of identifying) assert.equal(forwarded.includes(value), false, value);
  notification.dispatchEvent(new Event("click"));
  assert.deepEqual(page.focused, ["notifyEv"]);
});

test("muted, invalid and unavailable policies never construct and return an inert handle", () => {
  const page = install();
  for (const reply of [
    { mute: true, hidePreviews: false, prefix: "" },
    { mute: true, hidePreviews: true, prefix: "" },
    null,
    undefined,
    {},
    { mute: "false", hidePreviews: false, prefix: "" },
    { mute: false, hidePreviews: 0, prefix: "" },
    { mute: false, hidePreviews: false, prefix: 1 },
    new Error("bridge unavailable"),
  ]) {
    page.set(reply);
    const handle = new page.window.Notification("Alice", identifyingOptions);
    const events = [];
    handle.onclick = (event) => events.push(`onclick:${event.type}`);
    handle.onclose = () => events.push("onclose");
    handle.onshow = "not a function";
    handle.addEventListener("click", () => events.push("listener"));
    handle.dispatchEvent(new Event("click"));
    handle.dispatchEvent(new Event("show"));
    handle.close();
    handle.close();
    assert.deepEqual(events, ["onclick:click", "listener", "onclose"]);
    assert.equal(JSON.stringify(handle).includes("Alice"), false);
  }
  assert.deepEqual(page.constructed, []);
  assert.deepEqual(page.focused, [], "a muted handle never claims delivery or focuses");
});

test("toggles affect the next construction and static permission APIs stay native", async () => {
  const page = install();
  const statics = async () => [page.window.Notification.permission, await page.window.Notification.requestPermission()];
  const before = page.reads();
  assert.deepEqual(await statics(), ["granted", "granted"]);
  for (const policy of [
    { mute: true, hidePreviews: false, prefix: "P: " },
    { mute: false, hidePreviews: true, prefix: "P: " },
    { mute: false, hidePreviews: false, prefix: "P: " },
  ]) {
    page.set(policy);
    new page.window.Notification("Alice");
    assert.deepEqual(await statics(), ["granted", "granted"]);
  }
  assert.equal(page.reads() - before, 3, "permission statics never consult notification policy");
  assert.deepEqual(
    page.constructed.map(({ title }) => title),
    ["elecwhat", "P: Alice"],
  );
});

test("prototype and instance constructor escapes resolve to the policy wrapper", () => {
  const page = install();
  const Wrapped = page.window.Notification;
  assert.equal(Wrapped.prototype.constructor, Wrapped);
  const delivered = new Wrapped("Alice");
  assert.equal(delivered.constructor, Wrapped);
  assert.equal(Object.getPrototypeOf(delivered).constructor, Wrapped);
  assert.notEqual(Object.getOwnPropertyDescriptor(Wrapped.prototype, "constructor").value, page.FakeNotification);
  page.set({ mute: true, hidePreviews: false, prefix: "" });
  new delivered.constructor("Alice");
  new Wrapped.prototype.constructor("Alice");
  new (Object.getPrototypeOf(delivered).constructor)("Alice");
  assert.equal(page.constructed.length, 1);
});

test("the wrapper is installed once, only in trusted main frames", () => {
  assert.equal(install({ isMainFrame: false }).installs.length, 0);
  const foreign = install({ location: { origin: "https://foreign.test", protocol: "https:", pathname: "/" } });
  assert.equal(foreign.installs.length, 0);
  const recovery = install({ location: { origin: "null", protocol: "file:", pathname: "/app/src-web/recovery.html" } });
  assert.equal(recovery.installs.length, 0);
});

test("notification permission depends only on the protected window identity", () => {
  const details = { isMainFrame: true, requestingUrl: `${origin}/` };
  for (const request of [false, true]) {
    assert.equal(permissionAllowed("notifications", origin, details, request), true);
    assert.equal(permissionAllowed("notifications", origin, details, request, false, true), false);
    assert.equal(
      permissionAllowed("notifications", origin, { ...details, requestingUrl: "about:blank" }, request, true, true),
      false,
    );
    // Observed Electron worker, shared worker and service-worker checks: no requesting URL, not a main frame.
    assert.equal(
      permissionAllowed("notifications", origin, { embeddingOrigin: `${origin}/`, isMainFrame: false }),
      false,
    );
    // Observed same-origin subframe check.
    assert.equal(
      permissionAllowed("notifications", origin, { ...details, isMainFrame: false, requestingUrl: "about:blank" }),
      false,
    );
    // Calling windows keep their other grants.
    assert.equal(permissionAllowed("fullscreen", origin, details, request, false, true), true);
    assert.equal(
      permissionAllowed(
        "media",
        origin,
        { ...details, mediaType: "audio", mediaTypes: ["audio"] },
        request,
        false,
        true,
      ),
      true,
    );
  }
});
