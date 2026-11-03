import { consola } from "consola";

const notificationOptions = [
  { name: "hidePreviews", key: "hide-notification-previews", label: "Hide Notification Previews" },
  { name: "mute", key: "mute-notifications", label: "Mute Notifications" },
];

// Saved notification controls are booleans that default to false.
export function notificationPolicy(config) {
  const policy = {};
  for (const { name, key } of notificationOptions) {
    const value = config.get(key, false);
    if (typeof value !== "boolean") consola.warn(`Invalid ${key}; using false`);
    policy[name] = value === true;
  }
  return policy;
}

export function nativeSettings({
  config,
  shell,
  dialog,
  reset,
  translations = {},
  notifications = notificationPolicy(config),
  menus = () => [],
  redraw = () => {},
  reload = () => {},
}) {
  const title = translations.config_title ?? "Configuration";
  const guidance =
    translations.configuration_information ??
    "Saved configuration changes apply automatically. Changes to url, user-agent or scripts ask before reloading WhatsApp, which can interrupt calls and unsent drafts. show-at-startup, register-url-scheme and spellcheck apply at the next launch.";
  const notSaved =
    translations.notification_setting_not_saved ??
    "The notification setting applies now but could not be saved. It will be lost when the application restarts.";
  const report = (error) => dialog.showErrorBox(title, String(error.message ?? error));
  const open = async () => {
    try {
      if (!config.ensureFile()) throw new Error("Could not create the configuration file.");
      const error = await shell.openPath(config.file);
      if (error) throw new Error(error);
      await dialog.showMessageBox({ type: "info", title, message: guidance });
    } catch (error) {
      report(error);
    }
  };
  const update = (key, property, value) => {
    for (const menu of menus()) {
      const item = menu?.getMenuItemById(key);
      if (item) item[property] = value;
    }
  };
  const check = (key, checked) => update(key, "checked", checked);
  const toggle = async ({ name, key }, checked) => {
    // The session honors the request first; persistence only decides whether it survives a restart.
    notifications[name] = checked;
    check(key, checked);
    redraw();
    if (config.set(key, checked)) return;
    try {
      await dialog.showMessageBox({ type: "warning", title, message: notSaved });
    } catch (error) {
      report(error);
    }
  };
  const items = () => [
    { id: "open-configuration", label: translations.open_configuration ?? "Open Configuration", click: open },
    {
      id: "reset-window-placement",
      label: translations.reset_window_placement ?? "Reset Window Placement",
      click: () => {
        try {
          reset();
        } catch (error) {
          report(error);
        }
      },
    },
    {
      // Shown only while saved url, user-agent or scripts changes wait for a page reload.
      id: "reload-pending",
      label: translations.reload_pending ?? "Reload to Apply Changes",
      visible: false,
      click: () => reload(),
    },
    ...notificationOptions.map((option) => ({
      id: option.key,
      label: translations[option.key.replaceAll("-", "_")] ?? option.label,
      type: "checkbox",
      checked: notifications[option.name],
      click: (menuItem) => toggle(option, menuItem.checked),
    })),
  ];
  // Adopts saved privacy values that changed on disk; an invalid value keeps the live session choice.
  items.adopt = (keys) => {
    const options = notificationOptions.filter(({ key }) => keys.includes(key));
    if (options.length === 0) return;
    for (const { name, key } of options) {
      const value = config.get(key, false);
      if (typeof value !== "boolean") {
        consola.warn(`Invalid ${key}; keeping the current setting`);
        continue;
      }
      notifications[name] = value;
      check(key, value);
    }
    redraw();
  };
  items.pending = (visible) => {
    update("reload-pending", "visible", visible);
    redraw();
  };
  return items;
}
