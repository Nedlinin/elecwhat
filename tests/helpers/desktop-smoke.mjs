import assert from "node:assert/strict";
import { once } from "node:events";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { app, BrowserWindow, Menu, Tray, screen, shell, dialog } from "electron";
import { applicationZoom, normalizeBounds } from "../../src/window-state.mjs";
import { JsonConfig } from "../../src/json-config.mjs";
import { createFixture, origin, page } from "./electron-fixture.mjs";
import { until } from "./security-smoke.mjs";

const menuJSON = (menu) =>
  menu.items.map((item) => ({
    id: item.id,
    label: item.label,
    role: item.role,
    accelerator: item.accelerator,
    type: item.type,
    enabled: item.enabled,
    ...(item.submenu && { submenu: menuJSON(item.submenu) }),
  }));
const find = (menu, predicate) => {
  for (const item of menu.items) {
    if (predicate(item)) return item;
    if (item.submenu) {
      const found = find(item.submenu, predicate);
      if (found) return found;
    }
  }
};

export async function desktopChecks(destination) {
  const fixture = await createFixture((profile) => {
    writeFileSync(
      path.join(profile, "persistent-state.json"),
      JSON.stringify({
        "window-bounds": { x: 40, y: 50, width: 800, height: 600 },
        "window-maximized": true,
        "zoom-factor": 1.5,
        "profile-marker": "preserved",
      }),
    );
    return { "menu-bar": false, "quit-on-close": false };
  });
  const stateFile = path.join(fixture.profile, "persistent-state.json");
  const saved = () => JSON.parse(readFileSync(stateFile, "utf8"));
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  fixture.routes.set(`${origin}/`, async () => {
    await gate;
    return new Response(
      page +
        `<style>body{font:20px sans-serif;background:#f2f5f7;color:#16333b;padding:40px}
      textarea{width:80%;height:160px;font:inherit;padding:16px}h1{font-size:30px}</style>
      <h1>Desktop window verification</h1><p>Isolated application document. No live account.</p>
      <p>Reset placement and remembered application zoom are verified through native controls.</p>`,
      { headers: { "content-type": "text/html" } },
    );
  });
  let trayMenu, tray;
  let trayCallbacks = 0;
  const visibilityEvents = [];
  const trayOn = Tray.prototype.on;
  Tray.prototype.on = function (event, listener) {
    if (event === "click") {
      tray = this;
      return trayOn.call(this, event, (...args) => {
        trayCallbacks++;
        visibilityEvents.push({ event: "tray-callback-before", time: Date.now(), callback: trayCallbacks });
        listener(...args);
        visibilityEvents.push({ event: "tray-callback-after", time: Date.now(), callback: trayCallbacks });
      });
    }
    return trayOn.call(this, event, listener);
  };
  const setContextMenu = Tray.prototype.setContextMenu;
  Tray.prototype.setContextMenu = function (menu) {
    trayMenu = menu;
    return setContextMenu.call(this, menu);
  };
  const requested = [];
  app.on("browser-window-created", (_event, window) => {
    for (const event of ["show", "hide", "focus", "blur", "minimize", "restore", "maximize", "unmaximize"]) {
      window.on(event, () =>
        visibilityEvents.push({
          event,
          time: Date.now(),
          callback: trayCallbacks,
          visible: window.isVisible(),
          minimized: window.isMinimized(),
          focused: window.isFocused(),
        }),
      );
    }
    for (const action of ["maximize", "unmaximize", "minimize", "restore", "show", "hide", "setBounds", "focus"]) {
      const original = window[action].bind(window);
      window[action] = (...args) => {
        requested.push({ action, args });
        return original(...args);
      };
    }
  });
  const opened = [],
    dialogs = [],
    failures = [];
  shell.openPath = async (file) => {
    opened.push(file);
    return "";
  };
  dialog.showMessageBox = async (options) => {
    dialogs.push(options);
    return { response: 0 };
  };
  dialog.showErrorBox = (...args) => failures.push(args);
  const window = await fixture.start({ application: false });
  const observe = () => ({
    bounds: window.getBounds(),
    normalBounds: window.getNormalBounds(),
    maximized: window.isMaximized(),
    minimized: window.isMinimized(),
    visible: window.isVisible(),
    focused: window.isFocused(),
    zoom: window.webContents.getZoomFactor(),
  });
  const startup = observe();
  assert.equal(startup.visible, false);
  assert.equal(
    requested.some(({ action }) => action === "maximize"),
    false,
  );
  assert.equal(startup.zoom, 1, "connecting starts at baseline despite saved 1.5");
  assert.equal(window.isMenuBarVisible(), false);
  const applicationMenu = Menu.getApplicationMenu();
  for (const id of ["open-configuration", "reset-window-placement", "reload-pending"]) {
    assert.ok(find(applicationMenu, (item) => item.id === id));
    assert.ok(trayMenu.getMenuItemById(id));
  }
  // Guidance lives in Open Configuration; no informational restart entry remains in either menu.
  assert.equal(
    find(applicationMenu, (item) => item.id === "restart-information" || /restart/i.test(item.label)),
    undefined,
  );
  assert.equal(trayMenu.getMenuItemById("restart-information"), null);
  assert.equal(trayMenu.getMenuItemById("reload-pending").visible, false);
  const menus = { application: menuJSON(applicationMenu), tray: menuJSON(trayMenu) };
  const zoomIn = find(applicationMenu, (item) => /Zoom In/i.test(item.label));
  const zoomOut = find(applicationMenu, (item) => /Zoom Out/i.test(item.label));
  const zoomReset = find(applicationMenu, (item) => /Reset Zoom|Actual Size/i.test(item.label));
  assert.ok(zoomIn, "actual native zoom action is discoverable");
  assert.ok(zoomOut);
  assert.ok(zoomReset);
  zoomIn.click();
  assert.equal(saved()["zoom-factor"], 1.5, "connecting zoom never replaces app zoom");
  const finished = once(window.webContents, "did-finish-load");
  release();
  await finished;
  await until(() => window.webContents.getURL() === `${origin}/`, "application commit");
  assert.equal(window.webContents.getZoomFactor(), 1.5);
  const committed = observe();
  for (let i = 0; i < 20; i++) zoomIn.click();
  const maximumZoom = window.webContents.getZoomFactor();
  assert.ok(Math.abs(maximumZoom - 5) < 1e-10);
  assert.ok(Math.abs(saved()["zoom-factor"] - 5) < 1e-10);
  for (let i = 0; i < 40; i++) zoomOut.click();
  const minimumZoom = window.webContents.getZoomFactor();
  assert.ok(Math.abs(minimumZoom - 0.25) < 1e-10);
  assert.ok(Math.abs(saved()["zoom-factor"] - 0.25) < 1e-10);
  zoomReset.click();
  assert.equal(window.webContents.getZoomFactor(), 1);
  window.webContents.setZoomFactor(1.5);
  // Exercise the production tray callback, including hidden saved-maximized startup.
  const activate = () => {
    const before = trayCallbacks;
    tray.emit("click");
    assert.equal(trayCallbacks, before + 1);
  };
  const focus = async () => {
    window.focus();
    window.webContents.focus();
    await until(() => window.isFocused(), "fixture window focused before tray hide");
    assert.equal(window.isFocused(), true);
  };
  const sample = async (label) => {
    const observations = [];
    const deadline = Date.now() + 500;
    do {
      observations.push({ time: Date.now(), ...observe() });
      await new Promise((resolve) => setTimeout(resolve, 25));
    } while (Date.now() < deadline);
    visibilityEvents.push({ event: label, callback: trayCallbacks, observations });
    return observations;
  };
  activate();
  assert.equal(
    requested.some(({ action }) => action === "maximize"),
    true,
  );
  const shown = observe();
  window.minimize();
  const minimizedSamples = await sample("after-native-minimize-request");
  const observedMinimized = minimizedSamples.some((state) => state.minimized);
  let firstTrayRestore = null,
    secondTrayHide = null;
  if (observedMinimized) {
    activate();
    await until(() => window.isVisible() && !window.isMinimized());
    firstTrayRestore = await sample("first-tray-restore");
    assert.ok(firstTrayRestore.every((state) => state.visible && !state.minimized));
  } else {
    // Xvfb without a window manager may ignore minimize; still exercise the real callback's hide path.
    window.show();
  }
  await focus();
  activate();
  secondTrayHide = await sample("second-tray-hide");
  assert.ok(secondTrayHide.every((state) => !state.visible));
  window.close();
  assert.equal(window.isDestroyed(), false);
  assert.equal(window.isVisible(), false);
  activate();
  await until(() => window.isVisible());
  const closeToTrayReopened = observe();
  await focus();
  const focusedBeforeMenuToggle = window.isFocused();
  trayMenu.items[0].click();
  assert.equal(window.isVisible(), false, "Show/Hide hides a focused visible window");
  trayMenu.items[0].click();
  await until(() => window.isVisible());
  window.blur();
  await until(() => !window.isFocused(), "fixture window blurred before menu action");
  const blurredBeforeMenuToggle = observe();
  assert.equal(blurredBeforeMenuToggle.visible, true);
  trayMenu.items[0].click();
  assert.equal(window.isVisible(), false, "Show/Hide still hides after focus moves to a menu");
  trayMenu.items[0].click();
  await until(() => window.isVisible());
  await trayMenu.getMenuItemById("open-configuration").click();
  assert.deepEqual(opened, [path.join(fixture.profile, "config.json")]);
  assert.equal(dialogs.length, 1);
  assert.match(dialogs[0].message, /apply automatically.*reloading WhatsApp.*next launch/s);
  zoomIn.click();
  const applicationFactor = window.webContents.getZoomFactor();
  assert.ok(applicationFactor > 1.5);
  assert.equal(saved()["zoom-factor"], applicationFactor);
  window.maximize();
  window.minimize();
  const beforeReset = observe();
  const requestedBeforeReset = requested.length;
  trayMenu.getMenuItemById("reset-window-placement").click();
  const resetRequests = requested.slice(requestedBeforeReset);
  assert.ok(resetRequests.some(({ action }) => action === "unmaximize"));
  if (beforeReset.minimized) assert.ok(resetRequests.some(({ action }) => action === "restore"));
  assert.ok(resetRequests.some(({ action }) => action === "show"));
  assert.ok(resetRequests.some(({ action }) => action === "setBounds"));
  assert.equal(window.isVisible(), true);
  const workAreas = [
    screen.getPrimaryDisplay().workArea,
    ...screen
      .getAllDisplays()
      .filter((display) => display.id !== screen.getPrimaryDisplay().id)
      .map((display) => display.workArea),
  ];
  const expectedReset = normalizeBounds(undefined, workAreas);
  assert.deepEqual(resetRequests.find(({ action }) => action === "setBounds").args, [expectedReset]);
  await until(() => {
    const actual = window.getBounds();
    // X11 without a WM clamps a screen-sized normal window one pixel below the screen size.
    return ["x", "y", "width", "height"].every(
      (key) =>
        actual[key] === expectedReset[key] ||
        (["width", "height"].includes(key) &&
          expectedReset[key] === workAreas[0][key] &&
          actual[key] === expectedReset[key] - 1),
    );
  });
  const reset = observe();
  assert.equal(saved()["zoom-factor"], applicationFactor);
  assert.equal(saved()["profile-marker"], "preserved");
  // Allow the old debounce deadline to pass; reset must remain the persisted normal placement.
  await new Promise((resolve) => setTimeout(resolve, 1200));
  assert.deepEqual(saved()["window-bounds"], reset.normalBounds);
  if (destination) {
    await window.webContents.executeJavaScript(
      "new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))",
    );
    const capture = await window.webContents.capturePage();
    assert.equal(capture.isEmpty(), false);
    writeFileSync(path.join(destination, "desktop-reset.png"), capture.toPNG());
  }
  const recoveryUrl = pathToFileURL(path.join(app.getAppPath(), "src-web/recovery.html")).href;
  await window.webContents.loadURL(recoveryUrl);
  assert.equal(window.webContents.getZoomFactor(), 1);
  zoomIn.click();
  const recoveryFactor = window.webContents.getZoomFactor();
  assert.equal(saved()["zoom-factor"], applicationFactor);
  await window.webContents.loadURL(`${origin}/`);
  assert.equal(window.webContents.getZoomFactor(), applicationFactor);

  // Reopen the persisted state with an isolated native window using the same production commit owner.
  const reopened = new JsonConfig(stateFile);
  const restarted = new BrowserWindow({ show: false, ...normalizeBounds(reopened.get("window-bounds"), workAreas) });
  applicationZoom(restarted.webContents, reopened, (url) => (url.startsWith(origin) ? "application" : "recovery"));
  await restarted.webContents.loadURL(recoveryUrl);
  assert.equal(restarted.webContents.getZoomFactor(), 1);
  await restarted.webContents.loadURL(`${origin}/`);
  const restartedZoom = restarted.webContents.getZoomFactor();
  assert.equal(restartedZoom, applicationFactor);
  assert.equal(restarted.isVisible(), false);
  restarted.destroy();
  await fixture.assertHealthy();
  assert.deepEqual(failures, []);
  return {
    passed: true,
    electron: process.versions.electron,
    menus,
    openedConfiguration: opened.length === 1,
    configurationGuidance: dialogs.map(({ message }) => message),
    startup,
    committed,
    shown,
    beforeReset,
    reset,
    expectedReset,
    resetGeometryLimitation:
      JSON.stringify(reset.bounds) === JSON.stringify(expectedReset)
        ? null
        : "X11 host clamped screen-sized normal bounds by one pixel; exact requested bounds verified separately.",
    workAreas,
    requested,
    trayVisibility: {
      activation: "Controlled Tray.emit invokes the registered production callback; no native SNI/input activation.",
      callbacks: trayCallbacks,
      events: visibilityEvents,
      minimizedSamples,
      firstTrayRestore,
      secondTrayHide,
      closeToTrayReopened,
      focusedBeforeMenuToggle,
      blurredBeforeMenuToggle,
      minimization: {
        requested: true,
        observed: observedMinimized,
        limitation: observedMinimized
          ? "Electron flags/events observed; compositor mapping and focus were not independently queried."
          : "Host did not report minimization; native minimize/restore assertions unsupported on this host.",
      },
      focus: {
        observed: visibilityEvents.some((entry) => entry.event === "focus"),
        limitation: "Electron focus verified explicitly; no native compositor or Plasma panel/menu input was observed.",
      },
      nativeWaylandActivation: "Unsupported by this X11 smoke fixture; requires separate private KWin/SNI evidence.",
    },
    resetRequests,
    recoveryFactor,
    savedApplicationZoom: saved()["zoom-factor"],
    restartedZoom,
    minimumZoom,
    maximumZoom,
    staleWriteCanceled: true,
    maximization: {
      requested: true,
      observed: shown.maximized,
      limitation: shown.maximized
        ? null
        : "Host did not report maximization; Xvfb may have no window manager. Native requests verified separately.",
    },
  };
}
