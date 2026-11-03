const appOrigin = "https://web.whatsapp.com";

function parsedUrl(value) {
  if (typeof value !== "string" || /[\x00-\x20\x7f]/.test(value)) return null;
  try {
    const url = new URL(value);
    return url.username || url.password ? null : url;
  } catch {
    return null;
  }
}

export function isAppUrl(value) {
  const url = parsedUrl(value);
  return url?.protocol === "https:" && url.origin === appOrigin;
}

export function isExternalUrl(value) {
  return ["https:", "http:", "mailto:", "tel:"].includes(parsedUrl(value)?.protocol);
}

export function isFaviconUrl(value) {
  const url = parsedUrl(value);
  return url?.protocol === "https:" && [appOrigin, "https://static.whatsapp.net"].includes(url.origin);
}

export function resolveUserAgent(chromeVersion, override) {
  if (typeof override === "string" && override.trim() && !/\p{Cc}/u.test(override)) return override;
  const major = chromeVersion.split(".")[0];
  return `Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Safari/537.36`;
}

export function isBridgeSender(event, window, debugUrl) {
  if (!window || window.isDestroyed() || event.sender !== window.webContents) return false;
  const frame = event.senderFrame;
  return (
    frame != null &&
    frame === window.webContents.mainFrame &&
    (isAppUrl(frame.url) || (debugUrl !== undefined && frame.url === debugUrl))
  );
}

export const bridgeStateKeys = new Set(["keys", "notifPrefix", "escToggle"]);

export function permissionAllowed(permission, origin, details, request = false, inheritedCall = false) {
  if (
    !isAppUrl(origin) ||
    details?.isMainFrame !== true ||
    !(isAppUrl(details.requestingUrl) || (inheritedCall && details.requestingUrl === "about:blank")) ||
    (details.securityOrigin !== undefined && !isAppUrl(details.securityOrigin)) ||
    (details.embeddingOrigin !== undefined && !isAppUrl(details.embeddingOrigin))
  ) {
    return false;
  }
  if (["notifications", "fullscreen", "clipboard-sanitized-write", "speaker-selection"].includes(permission))
    return true;
  if (permission !== "media") return false;
  const types = request ? details.mediaTypes : [details.mediaType];
  return Array.isArray(types) && types.length > 0 && types.every((type) => ["audio", "video"].includes(type));
}

export async function fetchFavicon(value, request) {
  if (!isFaviconUrl(value)) return null;
  return new Promise((resolve, reject) => {
    const pending = request({ url: value, redirect: "manual" });
    let redirects = 0;
    const abort = () => {
      resolve(null);
      pending.abort();
    };
    pending.on("error", reject);
    pending.on("abort", () => resolve(null));
    pending.on("redirect", (_status, _method, url) => {
      if (!isFaviconUrl(url) || ++redirects > 10) return abort();
      // Electron requires followRedirect synchronously inside this event.
      pending.followRedirect();
    });
    pending.on("response", (response) => {
      response.on("error", reject);
      response.on("aborted", () => resolve(null));
      if (response.statusCode < 200 || response.statusCode >= 300) return abort();
      const chunks = [];
      response.on("end", () =>
        resolve({ buffer: Buffer.concat(chunks), contentType: response.headers["content-type"] }),
      );
      response.on("data", (chunk) => chunks.push(chunk));
    });
    pending.end();
  });
}
