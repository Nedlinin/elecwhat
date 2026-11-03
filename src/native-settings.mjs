export function nativeSettings({ config, shell, dialog, reset, translations = {} }) {
  const title = translations.config_title ?? "Configuration";
  const restartMessage =
    translations.restart_information ??
    "Configuration file edits take effect after restarting the application. Native window placement, zoom and Quit on close controls apply immediately.";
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
  ];
}
