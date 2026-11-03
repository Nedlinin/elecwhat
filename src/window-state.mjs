export const defaultBounds = { width: 1099, height: 800 };

// Keep the window in the work area with the greatest overlap; disconnected displays use the primary area.
export function normalizeBounds(bounds, areas) {
  const valid =
    bounds &&
    ["x", "y", "width", "height"].every((key) => Number.isFinite(bounds[key])) &&
    bounds.width >= 1 &&
    bounds.height >= 1;
  const overlap = (area) =>
    valid
      ? Math.max(0, Math.min(bounds.x + bounds.width, area.x + area.width) - Math.max(bounds.x, area.x)) *
        Math.max(0, Math.min(bounds.y + bounds.height, area.y + area.height) - Math.max(bounds.y, area.y))
      : 0;
  const area = areas.reduce((best, candidate) => (overlap(candidate) > overlap(best) ? candidate : best));
  const visible = valid && overlap(area) > 0;
  const width = Math.round(Math.min(visible ? bounds.width : defaultBounds.width, area.width));
  const height = Math.round(Math.min(visible ? bounds.height : defaultBounds.height, area.height));
  return {
    x: Math.round(
      visible ? Math.max(area.x, Math.min(bounds.x, area.x + area.width - width)) : area.x + (area.width - width) / 2,
    ),
    y: Math.round(
      visible
        ? Math.max(area.y, Math.min(bounds.y, area.y + area.height - height))
        : area.y + (area.height - height) / 2,
    ),
    width,
    height,
  };
}

export function zoomFactor(value) {
  return typeof value === "number" && Number.isFinite(value) && value >= 0.25 && value <= 5 ? value : 1;
}

export function windowState({ window, store, workAreas, debounce, persist = true }) {
  let maximized = store.get("window-maximized", false) === true;
  let pendingMaximize = maximized;
  let normal = normalizeBounds(store.get("window-bounds"), workAreas());
  const save = () => {
    if (!persist || window.isDestroyed()) return true;
    if (!window.isMinimized() && !window.isMaximized() && !pendingMaximize) {
      normal = normalizeBounds(window.getNormalBounds(), workAreas());
    }
    const savedBounds = store.set("window-bounds", normal);
    const savedMaximized = store.set("window-maximized", maximized);
    return savedBounds && savedMaximized;
  };
  const scheduled = debounce(save, 1000);
  window.on("move", scheduled);
  window.on("resize", scheduled);
  window.on("maximize", () => {
    maximized = true;
    scheduled();
  });
  window.on("unmaximize", () => {
    maximized = false;
    scheduled();
  });
  window.on("show", () => {
    if (pendingMaximize) {
      pendingMaximize = false;
      window.maximize();
    }
  });
  const flush = () => {
    scheduled.cancel();
    save();
  };
  window.on("close", flush);
  window.once("closed", () => scheduled.cancel());
  return {
    flush,
    reset() {
      scheduled.cancel();
      pendingMaximize = maximized = false;
      if (window.isMinimized()) window.restore();
      window.unmaximize();
      normal = normalizeBounds(undefined, workAreas());
      window.setBounds(normal);
      window.show();
      window.focus();
      scheduled.cancel();
      if (!save()) throw new Error("Could not save window placement.");
    },
  };
}

// A pending navigation still owns the old committed document until the next main-frame commit.
export function applicationZoom(contents, store, classify) {
  let application = false;
  let remembered = zoomFactor(store.get("zoom-factor", 1));
  const save = () => {
    if (!application || contents.isDestroyed()) return;
    // Chromium's level/factor conversion can round a boundary just outside the browser range.
    remembered = zoomFactor(Math.max(0.25, Math.min(5, contents.getZoomFactor())));
    store.set("zoom-factor", remembered);
  };
  contents.on("did-start-navigation", (_event, _url, inPlace, mainFrame) => {
    if (mainFrame && !inPlace) save();
  });
  contents.on("did-frame-navigate", (_event, url, _code, _text, mainFrame) => {
    if (!mainFrame) return;
    application = classify(url) === "application";
    contents.setZoomFactor(application ? remembered : 1);
  });
  contents.on("render-process-gone", () => {
    application = false;
  });
  const change = (direction) => {
    const factor = direction === "reset" ? 1 : contents.getZoomFactor() * 1.2 ** (direction === "in" ? 1 : -1);
    contents.setZoomFactor(Math.max(0.25, Math.min(5, factor)));
    save();
  };
  contents.on("zoom-changed", (_event, direction) => change(direction));
  return { save, change };
}

// Also routes the native Reload items through the owned page-reload boundary, keeping their accelerators.
export function installZoomControls(menu, zoom, reload) {
  return menu.items.map((item) => {
    const template = {};
    for (const key of ["id", "role", "label", "type", "accelerator", "enabled", "visible", "checked", "click"]) {
      template[key] = item[key];
    }
    if (item.submenu) template.submenu = installZoomControls(item.submenu, zoom, reload);
    const direction = { zoomin: "in", zoomout: "out", resetzoom: "reset" }[item.role?.toLowerCase()];
    if (direction) {
      // Native role handlers ignore click; retain the platform label/accelerator with an explicit action.
      template.role = undefined;
      template.accelerator ??= { in: "CommandOrControl+Plus", out: "CommandOrControl+-", reset: "CommandOrControl+0" }[
        direction
      ];
      template.click = () => zoom.change(direction);
    }
    const force = { reload: false, forcereload: true }[item.role?.toLowerCase()];
    if (reload && force !== undefined) {
      template.role = undefined;
      template.accelerator ??= force ? "Shift+CommandOrControl+R" : "CommandOrControl+R";
      template.click = () => reload(force);
    }
    return template;
  });
}
