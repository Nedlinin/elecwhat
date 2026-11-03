import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { test } from "node:test";
import { debounce } from "lodash-es";
import {
  applicationZoom,
  installZoomControls,
  normalizeBounds,
  windowState,
  zoomFactor,
} from "../src/window-state.mjs";

const primary = { x: 0, y: 0, width: 1280, height: 960 };
const left = { x: -1920, y: -100, width: 1920, height: 1080 };
const storeFor = (data = {}) => ({
  data,
  get(key, fallback) {
    return this.data[key] ?? fallback;
  },
  set(key, value) {
    this.data[key] = value;
    return true;
  },
});

test("geometry uses work areas for defaults, negative coordinates, displacement and display changes", () => {
  const centered = { x: 91, y: 80, width: 1099, height: 800 };
  for (const bounds of [
    undefined,
    {},
    { x: NaN, y: 0, width: 400, height: 300 },
    { x: 0, y: Infinity, width: 400, height: 300 },
    { x: 0, y: 0, width: -1, height: 300 },
    { x: 5000, y: 5000, width: 800, height: 600 },
  ]) {
    assert.deepEqual(normalizeBounds(bounds, [primary, left]), centered);
  }
  const negative = { x: -1800, y: -50, width: 900, height: 600 };
  assert.deepEqual(normalizeBounds(negative, [primary, left]), negative);
  assert.deepEqual(normalizeBounds(negative, [primary]), centered, "disconnected display");
  assert.deepEqual(normalizeBounds({ x: 1200, y: 900, width: 500, height: 400 }, [primary]), {
    x: 780,
    y: 560,
    width: 500,
    height: 400,
  });
  assert.deepEqual(normalizeBounds({ x: 100, y: 100, width: 1800, height: 1000 }, [primary]), primary);
  const small = { x: -300, y: 50, width: 320, height: 240 };
  assert.deepEqual(normalizeBounds(undefined, [small]), small);
});

test("legacy bounds survive hidden maximization and reset cancels stale writes without touching profile or zoom", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const bounds = { x: 10, y: 20, width: 800, height: 600 };
  const store = storeFor({ "window-bounds": bounds, "window-maximized": true, "zoom-factor": 1.5, session: "keep" });
  const window = new EventEmitter();
  let minimized = false,
    maximized = false,
    current = bounds;
  const calls = [];
  window.isDestroyed = () => false;
  window.isMinimized = () => minimized;
  window.isMaximized = () => maximized;
  window.getNormalBounds = () => current;
  window.maximize = () => {
    calls.push("maximize");
    maximized = true;
    window.emit("maximize");
  };
  window.restore = () => {
    calls.push("restore");
    minimized = false;
  };
  window.unmaximize = () => {
    calls.push("unmaximize");
    maximized = false;
    window.emit("unmaximize");
  };
  window.setBounds = (value) => {
    calls.push("setBounds");
    current = value;
    window.emit("resize");
  };
  window.show = () => {
    calls.push("show");
    window.emit("show");
  };
  window.focus = () => calls.push("focus");
  const state = windowState({ window, store, workAreas: () => [primary], debounce });
  state.flush();
  assert.deepEqual(calls, [], "hidden startup must not request maximization");
  window.show();
  assert.deepEqual(calls, ["show", "maximize"]);
  state.flush();
  assert.deepEqual(store.data["window-bounds"], bounds);
  assert.equal(store.data["window-maximized"], true);
  minimized = true;
  window.emit("resize");
  calls.length = 0;
  state.reset();
  assert.deepEqual(calls, ["restore", "unmaximize", "setBounds", "show", "focus"]);
  const reset = normalizeBounds(undefined, [primary]);
  assert.deepEqual(store.data["window-bounds"], reset);
  assert.equal(store.data["window-maximized"], false);
  assert.equal(store.data["zoom-factor"], 1.5);
  assert.equal(store.data.session, "keep");
  current = bounds;
  t.mock.timers.tick(2000);
  assert.deepEqual(store.data["window-bounds"], reset, "reset canceled all older writes");
  window.emit("move");
  window.emit("closed");
  t.mock.timers.tick(2000);
  assert.deepEqual(store.data["window-bounds"], reset, "teardown canceled pending writes");
  store.set = () => false;
  assert.throws(() => state.reset(), /Could not save window placement/);
});

test("zoom is restored at each application commit and local/pending documents never replace it", () => {
  for (const invalid of [undefined, null, "1.5", NaN, Infinity, 0, 0.24, 5.01]) assert.equal(zoomFactor(invalid), 1);
  for (const valid of [0.25, 1, 1.5, 5]) assert.equal(zoomFactor(valid), valid);
  const store = storeFor({ "zoom-factor": 1.5 });
  const contents = new EventEmitter();
  let factor = 1;
  const applied = [];
  contents.getZoomFactor = () => factor;
  contents.setZoomFactor = (value) => {
    factor = value;
    applied.push(value);
  };
  contents.isDestroyed = () => false;
  const zoom = applicationZoom(contents, store, (url) => (url === "app" ? "application" : "recovery"));
  const commit = (url) => contents.emit("did-frame-navigate", {}, url, 200, "OK", true);
  const leave = () => contents.emit("did-start-navigation", {}, "next", false, true);
  assert.deepEqual(applied, [], "construction must not apply remembered application zoom");
  commit("connecting");
  assert.equal(factor, 1);
  factor = 2;
  leave();
  assert.equal(store.data["zoom-factor"], 1.5);
  commit("app");
  assert.equal(factor, 1.5);
  factor = 2.5;
  leave();
  assert.equal(store.data["zoom-factor"], 2.5);
  commit("recovery");
  assert.equal(factor, 1);
  zoom.change("in");
  zoom.save();
  assert.equal(store.data["zoom-factor"], 2.5);
  commit("app");
  assert.equal(factor, 2.5);
  factor = 5;
  contents.emit("zoom-changed", {}, "in");
  assert.equal(factor, 5);
  factor = 0.25;
  zoom.change("out");
  assert.equal(factor, 0.25);
  const [item] = installZoomControls({ items: [{ role: "resetZoom", label: "Reset", accelerator: "Ctrl+0" }] }, zoom);
  assert.equal(item.role, undefined);
  assert.equal(item.accelerator, "Ctrl+0");
  const [defaultAccelerator] = installZoomControls({ items: [{ role: "zoomIn", label: "Zoom In" }] }, zoom);
  assert.equal(defaultAccelerator.accelerator, "CommandOrControl+Plus");
  item.click();
  assert.equal(factor, 1);
  assert.equal(store.data["zoom-factor"], 1);
  contents.emit("render-process-gone");
  factor = 3;
  leave();
  assert.equal(store.data["zoom-factor"], 1, "crashed documents cannot save a replacement zoom");
});

test("native Reload items route through the owned page-reload boundary with their accelerators", () => {
  const reloads = [];
  const menu = {
    items: [
      {
        label: "View",
        submenu: {
          items: [
            { role: "reload", label: "Reload" },
            { role: "forceReload", label: "Force Reload" },
          ],
        },
      },
    ],
  };
  const [view] = installZoomControls(menu, { change() {} }, (force) => reloads.push(force));
  const [reload, force] = view.submenu;
  assert.deepEqual([reload.role, force.role], [undefined, undefined]);
  assert.deepEqual([reload.accelerator, force.accelerator], ["CommandOrControl+R", "Shift+CommandOrControl+R"]);
  reload.click();
  force.click();
  assert.deepEqual(reloads, [false, true]);
  assert.equal(installZoomControls(menu, { change() {} })[0].submenu[0].role, "reload");
});
