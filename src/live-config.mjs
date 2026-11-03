import fs from "node:fs";
import path from "node:path";
import { consola } from "consola";
import { debounce, isEqual } from "lodash-es";
import { isAppUrl, resolveLaunch, resolveUserAgent } from "./web-policy.mjs";

// Consumed by the loaded application document; a change waits for an approved page reload.
export const pageKeys = new Set(["url", "user-agent", "scripts"]);
// Read once at launch: changing them never alters the running window or OS registration.
export const nextLaunchKeys = new Set(["show-at-startup", "register-url-scheme", "spellcheck"]);

export function pageSettings(config, chromeVersion) {
  const url = config.get("url", "https://web.whatsapp.com/");
  if (!isAppUrl(url)) consola.warn("Unapproved startup URL; using the default WhatsApp page");
  const override = config.get("user-agent");
  const userAgent = resolveUserAgent(chromeVersion, override);
  if (override !== undefined && override !== userAgent) consola.warn("Invalid user-agent override; using the default");
  return { url: resolveLaunch([], url, false).configuredUrl, userAgent, scripts: config.get("scripts", []) };
}

// Watches the named file and, for a symlink, its current target; editors and JsonConfig save by rename.
export function watchConfig(file, onChange, delay = 100) {
  const changed = debounce(() => {
    bind();
    onChange();
  }, delay);
  const watchers = new Map();
  const watch = (target) => {
    if (watchers.has(target)) return;
    try {
      const base = path.basename(target);
      const watcher = fs.watch(path.dirname(target), (_event, name) => {
        if (name === null || name === base) changed();
      });
      watcher.on("error", () => {
        consola.warn("Configuration watcher stopped");
        watcher.close();
        watchers.delete(target);
      });
      watchers.set(target, watcher);
    } catch {
      consola.warn("Configuration changes will not be detected automatically");
    }
  };
  const bind = () => {
    let target = null;
    try {
      if (fs.lstatSync(file).isSymbolicLink()) {
        try {
          target = fs.realpathSync(file);
        } catch {
          target = path.resolve(path.dirname(file), fs.readlinkSync(file));
        }
      }
    } catch {
      // Missing file: the directory watch observes its return.
    }
    for (const [watched, watcher] of watchers) {
      if (watched !== file && watched !== target) {
        watcher.close();
        watchers.delete(watched);
      }
    }
    watch(file);
    if (target) watch(target);
  };
  bind();
  return {
    close() {
      changed.cancel();
      for (const watcher of watchers.values()) watcher.close();
      watchers.clear();
    },
  };
}

// The one owner of accepted configuration: diffs each valid snapshot, applies live keys, stages page keys.
// `page` is what the committed document runs; `approved` rides an approved navigation until a fresh one commits.
export function liveConfig({
  config,
  page,
  settings,
  apply,
  prompt,
  commit,
  restore = () => {},
  pending: publish = () => {},
}) {
  let accepted = structuredClone(config.data);
  let desired = page;
  let approved = null;
  let declined = null;
  let prompting = false;
  let published = false;
  const pending = () => !isEqual(desired, page);
  const changed = () => {
    if (pending() !== published) publish((published = pending()));
  };
  const review = async () => {
    if (!pending()) {
      declined = null;
      return;
    }
    if (prompting || isEqual(desired, declined) || isEqual(desired, approved)) return;
    const shown = desired;
    prompting = true;
    let reload = false;
    try {
      reload = await prompt();
    } catch {
      consola.warn("Reload prompt unavailable; changes stay pending");
    }
    prompting = false;
    // A reload or revert while the prompt was open already settled it.
    if (!pending() || isEqual(desired, approved)) return review();
    if (reload === true) return controller.reload();
    declined = shown;
    return review();
  };
  const controller = {
    get page() {
      return page;
    },
    get pending() {
      return pending();
    },
    // Reads the file; unchanged values (own writes, comments, formatting) apply nothing and prompt nothing.
    refresh() {
      config.reload();
      const keys = [...new Set([...Object.keys(accepted), ...Object.keys(config.data)])].filter(
        (key) => !isEqual(accepted[key], config.data[key]),
      );
      consola.debug("Configuration refreshed", keys.length);
      if (keys.length === 0) return keys;
      accepted = structuredClone(config.data);
      apply(keys.filter((key) => !pageKeys.has(key) && !nextLaunchKeys.has(key)));
      if (keys.some((key) => pageKeys.has(key))) desired = settings();
      changed();
      void review();
      return keys;
    },
    // The single page-reload boundary: navigates with the latest desired page settings.
    reload(force = false) {
      approved = desired;
      declined = null;
      commit(approved, page, force);
    },
    // A fresh application document committed; it was loaded with the approved settings.
    committed() {
      if (approved === null) return;
      page = approved;
      approved = null;
      changed();
      void review();
    },
    // The navigation ended on the retained document (aborted, 204, unload canceled): the change stays pending.
    retained() {
      if (approved === null) return;
      // reload() cleared older decisions, so a declined snapshot here is newer than the approval: keep it.
      declined ??= approved;
      approved = null;
      restore(page);
    },
  };
  return controller;
}
