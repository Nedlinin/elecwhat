import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { registerHooks } from "node:module";
import { test } from "node:test";
import { debounce } from "lodash-es";
import { windowState } from "../src/window-state.mjs";

const hook = registerHooks({
  resolve(specifier, context, next) {
    if (specifier === "electron") {
      return {
        shortCircuit: true,
        url: "data:text/javascript,export const app={}, Menu={}, MenuItem={}, nativeImage={}, net={}, session={};",
      };
    }
    return next(specifier, context);
  },
});
const { toggleVisibility, windowShow } = await import("../src/util.mjs");
hook.deregister();

function fixture({ visible = false, minimized = false, focused = false } = {}) {
  const window = new EventEmitter();
  const calls = [];
  Object.assign(window, {
    isVisible: () => visible,
    isMinimized: () => minimized,
    isFocused: () => focused,
    restore() {
      calls.push("restore");
      minimized = false;
      window.emit("restore");
    },
    show() {
      calls.push("show");
      const hidden = !visible;
      visible = focused = true;
      if (hidden) window.emit("show");
    },
    hide() {
      calls.push("hide");
      visible = focused = false;
      window.emit("hide");
    },
  });
  return { window, calls };
}

test("first tray toggle presents minimized or unfocused windows; the next toggle hides", () => {
  for (const state of [
    { visible: false, minimized: true },
    { visible: true, minimized: true },
    // KWin titlebar minimization can leave Electron's minimized flag false.
    { visible: true, minimized: false, focused: false },
    { visible: false },
  ]) {
    const { window, calls } = fixture(state);
    assert.equal(toggleVisibility(window, true), true);
    assert.deepEqual(calls, state.minimized ? ["restore", "show"] : ["show"]);
    assert.equal(window.isVisible(), true);
    assert.equal(window.isMinimized(), false);
    assert.equal(toggleVisibility(window, true), false);
    assert.deepEqual(calls.at(-1), "hide");
    assert.equal(window.isVisible(), false);
  }
});

test("menu, D-Bus, CLI and IPC toggles hide visible windows after focus is lost", () => {
  for (const focused of [false, true]) {
    const { window, calls } = fixture({ visible: true, focused });
    assert.equal(toggleVisibility(window), false);
    assert.deepEqual(calls, ["hide"]);
    assert.equal(toggleVisibility(window), true);
    assert.deepEqual(calls, ["hide", "show"]);
  }
});

test("explicit toggles still restore windows Electron reports as minimized", () => {
  const { window, calls } = fixture({ visible: true, minimized: true });
  assert.equal(toggleVisibility(window), true);
  assert.deepEqual(calls, ["restore", "show"]);
});

test("explicit show never toggles a presented window and close-to-tray reopens", () => {
  const { window, calls } = fixture({ visible: true, focused: true });
  windowShow(window);
  assert.deepEqual(calls, ["show"]);
  window.hide();
  assert.equal(toggleVisibility(window), true);
  assert.equal(window.isVisible(), true);
  assert.deepEqual(calls, ["show", "hide", "show"]);
});

test("first tray presentation applies saved maximization without replacing normal bounds", () => {
  const bounds = { x: 10, y: 20, width: 800, height: 600 };
  const data = { "window-bounds": bounds, "window-maximized": true };
  const { window, calls } = fixture();
  let maximized = false;
  Object.assign(window, {
    isDestroyed: () => false,
    isMaximized: () => maximized,
    getNormalBounds: () => bounds,
    maximize() {
      calls.push("maximize");
      maximized = true;
      window.emit("maximize");
    },
  });
  const placement = windowState({
    window,
    store: {
      get: (key, fallback) => data[key] ?? fallback,
      set(key, value) {
        data[key] = value;
        return true;
      },
    },
    workAreas: () => [{ x: 0, y: 0, width: 1280, height: 960 }],
    debounce,
  });
  placement.flush();
  assert.deepEqual(calls, []);
  assert.equal(toggleVisibility(window, true), true);
  assert.deepEqual(calls, ["show", "maximize"]);
  assert.equal(toggleVisibility(window, true), false);
  assert.equal(toggleVisibility(window, true), true);
  placement.flush();
  assert.deepEqual(data["window-bounds"], bounds);
  assert.equal(data["window-maximized"], true);
});
