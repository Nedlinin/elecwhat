import { Menu, MenuItem, app, nativeImage, net, session } from "electron";
import { fetchFavicon, isFaviconUrl } from "./web-policy.mjs";
import { JsonConfig } from "./json-config.mjs";
import { readFileSync } from "node:fs";
import path from "node:path";
import { consola } from "consola";
import sharp from "sharp";

export const toggleVisibility = function (window) {
  consola.debug("toggleVisibility");
  const vis = window.isVisible();
  if (vis) {
    window.hide();
  } else {
    window.show();
  }
  return !vis;
};

export const isDebug = process?.env?.DEBUG == 1;

// GNOME Shell doesn't show a tray icon without a (rarely installed) extension,
// so hiding to tray on close would leave the app with no way to reopen it.
export const defaultQuitOnClose = (process?.env?.XDG_CURRENT_DESKTOP ?? "").toLowerCase().includes("gnome");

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

export async function loadUrl(url, protocols = ["file:", "https:"]) {
  let data = null;
  if (!protocols.includes(url.protocol)) {
    consola.error("unsupported protocol", url.protocol);
    return null;
  }
  if (url.protocol == "file:") {
    let path = url.pathname;
    if (url.hostname == "~") {
      path = app.getPath("home") + path;
    }
    consola.debug("load from file", path);
    data = readFileSync(path, "utf-8");
  } else if (url.protocol == "https:") {
    consola.debug("load remote stylesheet");
    const res = await net.fetch(url.href);
    if (res.ok) {
      data = await res.text();
    } else {
      consola.error("fetch", res.status, res.statusText);
    }
  }
  return data;
}

export function getUrl(url) {
  try {
    return new URL(url);
  } catch (err) {
    return null;
  }
}

export function replaceVariables(script) {
  return script.replace("${userData}", app.getPath("userData"));
}

const userIconCache = new Map();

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

export const urlScheme = "whatsapp";
export function convertWhatsAppUrl(url) {
  try {
    if (typeof url !== "string" || !url.startsWith(`${urlScheme}:`) || /[\x00-\x1f\x7f]/.test(url)) {
      return null;
    }
    // Convert whatsapp://send/?... to https://web.whatsapp.com/send?...
    // "send" is parsed as the hostname, not the path
    const whatsappUrl = new URL(url);
    if (whatsappUrl.username || whatsappUrl.password || whatsappUrl.port) return null;
    const webUrl = `https://web.whatsapp.com/${whatsappUrl.hostname}${whatsappUrl.pathname}${whatsappUrl.search}${whatsappUrl.hash}`;
    return webUrl;
  } catch (err) {
    consola.warn("Failed to convert WhatsApp URL");
    return null;
  }
}
