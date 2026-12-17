import { Menu, MenuItem, app, nativeImage, net, session } from "electron";
import { fetchFavicon, isFaviconUrl } from "./web-policy.mjs";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { consola } from "consola";
import sharp from "sharp";
import byteSize from "byte-size";
export { convertWhatsAppUrl, urlScheme } from "./web-policy.mjs";

export const toggleVisibility = function (window, fromTray = false) {
  consola.debug("toggleVisibility");
  // Wayland minimization can leave visibility flags unchanged; only tray activation also considers focus.
  // shortcut: compositors denying tray focus require manual focus before toggle-hide; revisit with activation tokens.
  const vis = window.isVisible() && !window.isMinimized() && (!fromTray || window.isFocused());
  if (vis) {
    window.hide();
  } else {
    windowShow(window);
  }
  return !vis;
};

export const isDebug = process?.env?.DEBUG == 1;

export const isGnome = (process?.env?.XDG_CURRENT_DESKTOP ?? "").toLowerCase().includes("gnome");
export const defaultQuitOnClose = isGnome;

// How the app was installed, as far as we can tell from the environment
export const packaging = process.env.SNAP
  ? "snap"
  : process.env.FLATPAK_ID
    ? "flatpak"
    : process.env.APPIMAGE
      ? "appimage"
      : app.isPackaged
        ? "packaged"
        : "dev";

// "1.2.3 (electronjs 39.0.0, wayland, flatpak)"
export function versionInfo() {
  const ozonePlatform = app.commandLine.getSwitchValue("ozone-platform");
  const details = [`electronjs ${process.versions.electron}`, ozonePlatform, packaging].filter(Boolean);
  return `${app.getVersion()} (${details.join(", ")})`;
}

export const addAboutMenuItem = () => {
  let menu = Menu.getApplicationMenu();
  if (menu == null || menu.items.length == 0) {
    return;
  }
  const helpMenu = menu.items.slice(-1)[0];
  helpMenu?.submenu.append(new MenuItem({ role: "about" }));
};

export function windowShow(window) {
  if (window.isMinimized()) {
    window.restore();
  }
  window.show();
}

// Only https:// and file:// sources are URLs; anything else (e.g. "a:hover {}") is inline CSS text.
export function cssSourceUrl(source) {
  if (!/^(?:https|file):\/\//i.test(source)) return null;
  try {
    return new URL(source);
  } catch {
    return null;
  }
}

export async function loadStylesheet(url) {
  if (url.protocol === "file:") {
    // file://~/path is the documented home shorthand; native decoding handles spaces, Unicode and %XX.
    const home = url.hostname === "~";
    if (home) url.hostname = "";
    const file = fileURLToPath(url);
    consola.debug("load from file", file);
    return readFileSync(home ? path.join(app.getPath("home"), file) : file, "utf-8");
  }
  consola.debug("load remote stylesheet");
  const res = await net.fetch(url.href);
  if (!res.ok) {
    consola.error("fetch", res.status, res.statusText);
    return null;
  }
  return res.text();
}

export function replaceVariables(script) {
  return script.replace("${userData}", app.getPath("userData"));
}

// Lexical descendant check: only an exact ".." segment escapes, so "..valid.js" and symlinked files are allowed.
export function userScriptPath(entry, root) {
  const file = path.resolve(replaceVariables(entry));
  const rel = path.relative(root, file);
  if (rel === "" || rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    throw new Error(`script must be in ${root}: ${file}`);
  }
  if (!file.endsWith(".js")) throw new Error(`script must end with .js: ${file}`);
  return file;
}

// Returns the array's string entries; a non-array value or non-string entry is reported and ignored.
export function stringList(value, key) {
  if (value === undefined) return [];
  if (!Array.isArray(value)) {
    consola.warn(`Ignoring "${key}": expected an array of strings`);
    return [];
  }
  return value.filter((entry) => {
    const ok = typeof entry === "string";
    if (!ok) consola.warn(`Ignoring non-string entry in "${key}"`);
    return ok;
  });
}

export function keysRecord(config) {
  const value = config.get("keys", {});
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    consola.warn('Ignoring "keys": expected an object of bindings');
    return {};
  }
  return value;
}

export function iconsDirectory(config) {
  const value = config.get("icons-directory", undefined);
  if (typeof value === "string" && value.trim()) return value;
  if (value !== undefined) consola.warn('Ignoring "icons-directory": expected a non-empty path');
  return path.join(app.getPath("userData"), "user-icons");
}

// Runs configured user scripts in order; every entry fails independently of the others.
export async function runUserScripts(scripts, { frame, current }) {
  const root = path.resolve(path.join(app.getPath("userData"), "user-scripts"));
  for (const entry of stringList(scripts, "scripts")) {
    if (!current()) return;
    let data;
    try {
      const file = userScriptPath(entry, root);
      consola.info("load user script", file);
      data = readFileSync(file, "utf-8");
    } catch (err) {
      consola.error("Failed to load user script:", err.message);
      continue;
    }
    if (!data) continue;
    if (!current()) return;
    try {
      await frame.executeJavaScript(data);
    } catch {
      consola.error("Failed to execute application script");
    }
  }
}

// Inserts configured stylesheets in order, reporting each insertion key as it arrives and returning them all.
export async function insertStylesheets(css, { contents, current, inserted }) {
  const keys = [];
  for (const source of stringList(css, "css")) {
    if (!current()) break;
    try {
      const url = cssSourceUrl(source);
      const data = url ? await loadStylesheet(url) : source;
      if (data && current()) {
        const key = await contents.insertCSS(data);
        keys.push(key);
        inserted?.(key);
      }
    } catch {
      consola.error("Failed to insert stylesheet");
    }
  }
  return keys;
}

const userIconCache = new Map();

// Forget user icon hits and misses, e.g. after icons-directory changes.
export function clearUserIcons() {
  userIconCache.clear();
}

export function getUserIcon(url, state) {
  url = url.replace(/v[0-9]+\//, "");
  const basename = path.basename(url);

  if (userIconCache.has(basename)) {
    return userIconCache.get(basename);
  }
  const dir = state.iconsDir;
  const filePath = path.join(dir, `${basename}.png`);
  try {
    const buffer = readFileSync(filePath);
    const icon = nativeImage.createFromBuffer(buffer);
    userIconCache.set(basename, icon);
    return icon;
  } catch (e) {
    // File does not exist or cannot be read
  }
  userIconCache.set(basename, null);
  return null;
}

const iconCache = new Map();

export async function getIcon(url, state) {
  if (!isFaviconUrl(url)) return null;
  const userIcon = getUserIcon(url, state);
  if (userIcon) {
    return userIcon;
  }

  // larger images
  url = url.replace("/1x/", "/2x/");

  if (iconCache.has(url)) {
    return iconCache.get(url);
  }
  let response;
  try {
    response = await fetchFavicon(url, (options) => net.request({ ...options, session: session.defaultSession }));
  } catch {
    consola.warn("Failed to fetch favicon");
    return null;
  }
  if (!response) return null;
  let { buffer, contentType } = response;
  const isWebp =
    url.endsWith(".webp") ||
    contentType?.includes("image/webp") ||
    (buffer.length >= 12 && buffer.toString("ascii", 0, 4) === "RIFF" && buffer.toString("ascii", 8, 12) === "WEBP");
  if (isWebp) {
    consola.debug("convert favicon webp");
    try {
      buffer = await sharp(buffer).png().toBuffer();
    } catch {
      consola.warn("Failed to decode favicon WebP");
      return null;
    }
  }
  const image = nativeImage.createFromBuffer(buffer);
  if (image.isEmpty()) return null;
  consola.debug("nativeImage size", image.getSize());
  iconCache.set(url, image);
  return image;
}

export function loadTranslations(locale) {
  let translations = {};
  try {
    const filename = locale.split("-")[0];
    const data = readFileSync(path.join(import.meta.dirname, "..", "locales", `${filename}.json`), "utf-8");
    translations = JSON.parse(data);
  } catch (err) {
    consola.warn("cannot load translations", locale);
  }
  return translations;
}

export function getUnreadCountFromFavicon(faviconUrl) {
  const match = faviconUrl.match(/https:\/\/web\.whatsapp\.com\/favicon\/1x\/f(\d+)\//);
  return match ? parseInt(match[1], 10) : 0;
}

export function formatSize(bytes) {
  return byteSize(bytes, { units: "iec" }).toString();
}
