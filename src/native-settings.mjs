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
}) {
  const title = translations.config_title ?? "Configuration";
  const restartMessage =
    translations.restart_information ??
    "Configuration file edits take effect after restarting the application. Native window placement, zoom, notification and Quit on close controls apply immediately.";
  const notSaved =
    translations.notification_setting_not_saved ??
    "The notification setting applies now but could not be saved. It will be lost when the application restarts.";
  const report = (error) => dialog.showErrorBox(title, String(error.message ?? error));
  const open = async () => {
    try {
      if (!config.ensureFile()) throw new Error("Could not create the configuration file.");
      const error = await shell.openPath(config.file);
      if (error) throw new Error(error);
      await dialog.showMessageBox({ type: "info", title, message: restartMessage });
    } catch (error) {
      report(error);
    }
  };
  const toggle = async ({ name, key }, checked) => {
    // The session honors the request first; persistence only decides whether it survives a restart.
    notifications[name] = checked;
    for (const menu of menus()) {
      const item = menu?.getMenuItemById(key);
      if (item) item.checked = checked;
    }
    redraw();
    if (config.set(key, checked)) return;
    try {
      await dialog.showMessageBox({ type: "warning", title, message: notSaved });
    } catch (error) {
      report(error);
    }
  };
  return () => [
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
      id: "restart-information",
      label: translations.restart_information_label ?? "Restart Information",
      click: async () => {
        try {
          await dialog.showMessageBox({ type: "info", title, message: restartMessage });
        } catch (error) {
          report(error);
        }
      },
    },
    ...notificationOptions.map((option) => ({
      id: option.key,
      label: translations[option.key.replaceAll("-", "_")] ?? option.label,
      type: "checkbox",
      checked: notifications[option.name],
      click: (menuItem) => toggle(option, menuItem.checked),
    })),
  ];
}
