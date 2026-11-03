import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { app, BrowserWindow, Menu } from "electron";
import sharp from "sharp";
import { origin, phone, message } from "./electron-fixture.mjs";

export async function until(predicate) {
  const deadline = Date.now() + 5000;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("Fixture condition timed out");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

// `since` selects the first application request after a page-reload boundary.
export async function userAgentChecks(fixture, window, override, since = 0) {
  const ua = await window.webContents.executeJavaScript("window.__firstUA");
  const first = fixture.requests.slice(since).find((request) => request.url === `${origin}/`);
  assert.equal(first.userAgent, ua);
  assert.equal(window.webContents.getUserAgent(), ua);
  assert.equal(fixture.session.getUserAgent(), ua);
  if (override) assert.equal(ua, override);
  else {
    assert.ok(ua.includes(`Chrome/${process.versions.chrome.split(".")[0]}.0.0.0`));
    assert.doesNotMatch(ua, /Electron|elecwhat/i);
  }
  const webp = await sharp({ create: { width: 16, height: 16, channels: 4, background: "green" } })
    .webp()
    .toBuffer();
  const favicon = `${origin}/ua-icon.webp`;
  const redirect = `${origin}/ua-icon-redirect`;
  const staticIcon = "https://static.whatsapp.net/ua-icon.webp";
  // Forward the production request's headers so an explicit UA cannot be hidden by the proxy's session default.
  let faviconUserAgent;
  const server = createServer((request, response) => {
    faviconUserAgent = request.headers["user-agent"];
    response.writeHead(200, { "content-type": "image/webp" });
    response.end(webp);
  });
  try {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    fixture.routes.set(redirect, () => new Response(null, { status: 302, headers: { location: "/ua-icon.webp" } }));
    fixture.routes.set(favicon, () => new Response(null, { status: 302, headers: { location: staticIcon } }));
    fixture.routes.set(staticIcon, (request) =>
      fixture.session.fetch(`http://127.0.0.1:${server.address().port}/`, {
        bypassCustomProtocolHandlers: true,
        headers: request.headers,
      }),
    );
    const { getIcon } = await import("../../src/util.mjs");
    const icon = await getIcon(redirect, { iconsDir: fixture.profile });
    assert.deepEqual(icon.getSize(), { width: 16, height: 16 });
    for (const url of [redirect, favicon, staticIcon]) {
      assert.ok(fixture.requests.some((request) => request.url === url));
    }
    assert.equal(faviconUserAgent, ua);
  } finally {
    fixture.routes.delete(favicon);
    fixture.routes.delete(redirect);
    fixture.routes.delete(staticIcon);
    await new Promise((resolve) => server.close(resolve));
  }
  return { firstRequest: first.userAgent, navigator: ua, favicon: faviconUserAgent };
}

export async function securityChecks(fixture, window) {
  const wc = window.webContents;
  const js = (source) => wc.executeJavaScript(source);
  assert.ok(wc.listenerCount("context-menu") > 0);
  let menu;
  const originalPopup = Menu.prototype.popup;
  Menu.prototype.popup = function () {
    menu = this;
  };
  try {
    wc.emit(
      "context-menu",
      {},
      {
        selectionText: "Test",
        misspelledWord: "",
        dictionarySuggestions: [],
        editFlags: { canCopy: true, canCut: true, canPaste: true },
        isEditable: true,
        mediaType: "none",
        linkURL: "",
      },
    );
    assert.equal(menu.getMenuItemById("copy").enabled, true);
  } finally {
    Menu.prototype.popup = originalPopup;
  }
  const keys = await js('window.ipc.stateGet("keys")');
  assert.equal(keys["C Tab"].whatsappAction, "GO_TO_NEXT_CHAT");
  await until(() => fixture.logs.some((line) => line.includes("ewSetup")));
  assert.equal(await js("typeof ewCloseChat"), "function");
  assert.equal(wc.getLastWebPreferences().sandbox, true);
  assert.equal(wc.getLastWebPreferences().contextIsolation, true);
  assert.equal(wc.getLastWebPreferences().nodeIntegration, false);
  for (const [channel, args] of [
    ["open", ["file:///tmp/test"]],
    ["open", ["javascript:alert(1)"]],
    ["open", [{}]],
    ["open", []],
    ["open", ["https://example.org/", "extra"]],
    ["stateGet", ["iconsDir"]],
    ["stateGet", ["__proto__"]],
    ["stateGet", ["windowBounds"]],
    ["stateGet", [null]],
    ["stateGet", ["keys", "extra"]],
    ["notifyEv", [{ phone, message }]],
    ["windowToggle", [false]],
  ]) {
    await assert.rejects(
      js(`window.__testIpc.invoke(${JSON.stringify(channel)}, ...${JSON.stringify(args)})`),
      /Rejected IPC/,
    );
  }
  await js("window.ipc.windowToggle()");
  await js("window.ipc.notifyEv()");
  await js(
    `new Notification(${JSON.stringify(phone)}, {body: ${JSON.stringify(message)}}).dispatchEvent(new Event('click'))`,
  );
  assert.equal(await js("window.__notifications[0].title"), `Fixture: ${phone}`);
  assert.equal(await js("typeof window.realNotification"), "undefined");
  const externalUrl = `https://example.org/?phone=${phone}&text=${message}`;
  await js("dispatchEvent(new KeyboardEvent('keydown', {key: 'F12', ctrlKey: true}))");
  await until(() => fixture.external.includes(externalUrl));
  await js(`window.ipc.open(${JSON.stringify(externalUrl)})`);
  assert.equal(fixture.external.at(-1), externalUrl);
  const { popups } = fixture;
  const windows = [];
  const observeWindow = (_event, child) => windows.push(child);
  const observePopup = (_event, contents) => {
    // A native popup awaiting attribution must have no permissions, even with an inherited app origin.
    for (const permission of ["notifications", "media"]) {
      const details = { isMainFrame: true, requestingUrl: origin, mediaType: "audio", mediaTypes: ["audio"] };
      assert.equal(fixture.permissions.check(contents, permission, origin, details), false);
      fixture.permissions.request(contents, permission, (allowed) => assert.equal(allowed, false), details);
    }
  };
  app.on("web-contents-created", observePopup);
  app.on("browser-window-created", observeWindow);
  const settled = () =>
    until(() => popups.every(({ contents }) => contents.isDestroyed() || BrowserWindow.fromWebContents(contents)));
  for (const [name, attributes] of [
    ["nested", ""],
    ["noreferrer", 'rel="noopener noreferrer"'],
    ["no-referrer-link", 'referrerpolicy="no-referrer"'],
  ]) {
    const target = `https://foreign.test/${name}`;
    const count = fixture.external.length;
    const link = `<a href="${target}" target="_blank" ${attributes}><span>nested</span></a>`;
    await js(
      `document.body.insertAdjacentHTML('beforeend', ${JSON.stringify(link)}); document.querySelector('a:last-of-type span').click()`,
    );
    await until(() => fixture.external.length > count);
    await settled();
    assert.equal(fixture.external.at(-1), target);
    assert.equal(fixture.external.length, count + 1);
    assert.equal(windows.length, 0, "External links must never create BrowserWindow UI");
    const popup = popups.at(-1);
    if (name !== "nested") assert.equal(popup.referrer, "");
    // Chromium gives target=_blank links implicit noopener, including ordinary links.
    assert.equal(popup.opener, null);
    assert.equal(popup.initiator, wc.mainFrame);
  }
  for (const target of [
    "https://foreign.test/popup",
    "http://foreign.test/popup",
    "mailto:fixture@example.test",
    "tel:+12345678",
  ]) {
    for (const features of ["", "noreferrer"]) {
      const count = fixture.external.length;
      await js(`void window.open(${JSON.stringify(target)}, '_blank', ${JSON.stringify(features)})`);
      await until(() => fixture.external.length > count);
      await settled();
      assert.equal(fixture.external.at(-1), target);
      assert.equal(fixture.external.length, count + 1);
      assert.equal(windows.length, 0);
      const popup = popups.at(-1);
      if (features) assert.equal(popup.referrer, "");
      assert.equal(features ? popup.initiator : popup.opener, wc.mainFrame);
    }
  }
  await js("document.head.insertAdjacentHTML('beforeend', '<meta name=referrer content=no-referrer>')");
  let count = fixture.external.length;
  await js("void window.open('https://foreign.test/document-no-referrer')");
  await until(() => fixture.external.length > count);
  await settled();
  assert.equal(fixture.external.at(-1), "https://foreign.test/document-no-referrer");
  assert.equal(popups.at(-1).referrer, "");
  assert.equal(windows.length, 0);
  await js("document.querySelector('meta[name=referrer]').remove()");
  count = fixture.external.length;
  await js("location.href = 'https://foreign.test/navigation'");
  await until(() => fixture.external.length > count);
  assert.equal(wc.getURL(), `${origin}/`);
  const redirect = `${origin}/redirect`;
  fixture.routes.set(
    redirect,
    () => new Response(null, { status: 302, headers: { location: "https://foreign.test/redirect" } }),
  );
  count = fixture.external.length;
  await js(`location.href = ${JSON.stringify(redirect)}`);
  await until(() => fixture.external.length > count);
  assert.equal(wc.getURL(), `${origin}/`);
  assert.ok(!fixture.requests.some((request) => new URL(request.url).hostname === "foreign.test"));

  const embed = "https://foreign.test/embed";
  fixture.routes.set(
    embed,
    () => new Response("<p>Embedded media fixture</p>", { headers: { "content-type": "text/html" } }),
  );
  const frameRedirect = `${origin}/frame-redirect`;
  fixture.routes.set(frameRedirect, () => new Response(null, { status: 302, headers: { location: embed } }));
  count = fixture.external.length;
  for (const [source, expectedUrl] of [
    [JSON.stringify(`${origin}/frame`), `${origin}/frame`],
    [JSON.stringify(embed), embed],
    [JSON.stringify(frameRedirect), embed],
    [JSON.stringify("data:text/html,<p>Embedded data</p>"), "data:"],
    ["URL.createObjectURL(new Blob(['<p>Embedded blob</p>'], {type: 'text/html'}))", "blob:"],
    [null, "about:srcdoc"],
  ]) {
    await js(`new Promise(resolve => {
      const frame = document.createElement('iframe');
      frame.onload = () => resolve();
      ${source === null ? "frame.srcdoc = '<p>Embedded srcdoc</p>'" : `frame.src = ${source}`};
      document.body.append(frame);
    })`);
    const frame = wc.mainFrame.frames[0];
    const loadedUrl = frame.url;
    assert.ok(loadedUrl.startsWith(expectedUrl), `Unexpected embedded frame URL: ${loadedUrl}`);
    assert.equal(await frame.executeJavaScript("typeof window.ipc"), "undefined");
    if (await frame.executeJavaScript("typeof window.__testIpc !== 'undefined'")) {
      await assert.rejects(frame.executeJavaScript("window.__testIpc.invoke('stateGet', 'keys')"), /Rejected IPC/);
    }
    const firstPopup = popups.length;
    for (const target of ["https://foreign.test/from-frame", `${origin}/untrusted-call`, "about:blank"]) {
      for (const features of ["", "noreferrer"]) {
        await frame.executeJavaScript(`{
          const popup = window.open(${JSON.stringify(target)}, '_blank', ${JSON.stringify(features)});
          if (popup && ${JSON.stringify(target)} === 'about:blank') popup.document.write('<p>Untrusted popup</p>');
        }`);
      }
      const link = `<a href="${target}" target="_blank" rel="noopener noreferrer"><span>foreign nested</span></a>`;
      await frame.executeJavaScript(
        `document.body.insertAdjacentHTML('beforeend', ${JSON.stringify(link)}); document.querySelector('a:last-of-type span').click()`,
      );
    }
    // Fence renderer requests, then wait for every native popup to be disposed.
    await js("window.ipc.stateGet('keys')");
    await settled();
    assert.equal(fixture.external.length, count);
    assert.equal(windows.length, 0, "Subframes must never create calling-window UI");
    assert.ok(popups.slice(firstPopup).every(({ contents }) => contents.isDestroyed()));
    assert.ok(!fixture.requests.some(({ url }) => url.endsWith("/untrusted-call") || url.endsWith("/from-frame")));
    await js("document.querySelector('iframe').remove()");
    if (source?.startsWith("URL.createObjectURL")) await js(`URL.revokeObjectURL(${JSON.stringify(loadedUrl)})`);
  }
  assert.equal(fixture.external.length, count, "Embedded navigation must stay in its frame");

  const childCreated = once(app, "browser-window-created");
  await js("void window.open('https://web.whatsapp.com/call', 'call')");
  const [, child] = await childCreated;
  await once(child.webContents, "did-finish-load");
  assert.equal(popups.at(-1).opener, wc.mainFrame);
  assert.equal(windows.length, 1);
  assert.equal(await child.webContents.executeJavaScript("typeof window.ipc"), "undefined");
  await assert.rejects(
    child.webContents.executeJavaScript("window.__testIpc.invoke('stateGet', 'keys')"),
    /Rejected IPC/,
  );
  const childCount = fixture.external.length;
  await child.webContents.executeJavaScript("void window.open('https://foreign.test/child')");
  await until(() => fixture.external.length > childCount);
  assert.equal(BrowserWindow.getAllWindows().length, 2);

  const details = { isMainFrame: true, requestingUrl: `${origin}/call` };
  const { check, request } = fixture.permissions;
  const requested = (contents, permission, data) => {
    let result;
    request(
      contents,
      permission,
      (value) => {
        result = value;
      },
      data,
    );
    return result;
  };
  for (const contents of [wc, child.webContents]) {
    // Calling windows have no notification wrapper, so only the protected window may notify.
    for (const permission of ["notifications", "fullscreen", "clipboard-sanitized-write", "speaker-selection"]) {
      const allowed = permission !== "notifications" || contents === wc;
      assert.equal(check(contents, permission, origin, details), allowed);
      assert.equal(requested(contents, permission, details), allowed);
      for (const invalid of [
        { ...details, isMainFrame: false },
        { ...details, requestingUrl: "https://foreign.test/" },
        { ...details, securityOrigin: "https://foreign.test/" },
        { ...details, isMainFrame: undefined },
      ]) {
        assert.equal(check(contents, permission, origin, invalid), false);
        assert.equal(requested(contents, permission, invalid), false);
      }
      assert.equal(check(contents, permission, "https://foreign.test/", details), false);
    }
    for (const type of ["audio", "video"]) {
      assert.equal(check(contents, "media", origin, { ...details, mediaType: type }), true);
      assert.equal(requested(contents, "media", { ...details, mediaTypes: [type] }), true);
    }
    assert.equal(check(contents, "media", origin, { ...details, mediaType: "unknown" }), false);
    assert.equal(requested(contents, "media", { ...details, mediaTypes: [] }), false);
    assert.equal(check(contents, "unknown", origin, details), false);
    assert.equal(requested(contents, "display-capture", details), false);
  }
  assert.equal(check(null, "notifications", origin, details), false);
  assert.equal(requested(null, "notifications", details), false);
  window.show();
  assert.equal(
    await wc.executeJavaScript(
      "document.documentElement.requestFullscreen().then(() => !!document.fullscreenElement)",
      true,
    ),
    true,
  );
  await js("document.exitFullscreen()");
  child.destroy();
  const noReferrerCreated = once(app, "browser-window-created", { signal: AbortSignal.timeout(5000) });
  await js("void window.open('https://web.whatsapp.com/no-referrer-call', '_blank', 'noreferrer')");
  const [, noReferrerCall] = await noReferrerCreated;
  await once(noReferrerCall.webContents, "did-finish-load");
  assert.equal(popups.at(-1).opener, null);
  assert.equal(popups.at(-1).initiator, wc.mainFrame);
  assert.equal(await noReferrerCall.webContents.executeJavaScript("typeof window.ipc"), "undefined");
  assert.equal(check(noReferrerCall.webContents, "media", origin, { ...details, mediaType: "audio" }), true);
  assert.equal(requested(noReferrerCall.webContents, "media", { ...details, mediaTypes: ["audio"] }), true);
  noReferrerCall.destroy();
  const blankCreated = once(app, "browser-window-created", { signal: AbortSignal.timeout(5000) });
  await js("void window.open('about:blank', 'blank-call')");
  const [, blank] = await blankCreated;
  await until(() => blank.webContents.getURL() === "about:blank");
  assert.equal(popups.at(-1).opener, wc.mainFrame);
  assert.equal(await blank.webContents.executeJavaScript("typeof window.ipc"), "undefined");
  const blankDetails = { isMainFrame: true, requestingUrl: "about:blank", mediaType: "audio", mediaTypes: ["audio"] };
  assert.equal(check(blank.webContents, "media", origin, blankDetails), true);
  assert.equal(requested(blank.webContents, "media", blankDetails), true);
  blank.destroy();
  const windowCount = windows.length;
  await js("void window.open('about:blank', '_blank', 'noreferrer')");
  await js("window.ipc.stateGet('keys')");
  await settled();
  assert.equal(popups.at(-1).opener, null);
  assert.equal(popups.at(-1).initiator, null);
  assert.equal(popups.at(-1).contents.isDestroyed(), true);
  assert.equal(windows.length, windowCount, "Missing creator attribution must fail closed");
  app.removeListener("web-contents-created", observePopup);
  app.removeListener("browser-window-created", observeWindow);
  const foreign = new BrowserWindow({ show: false });
  await foreign.loadURL(`${origin}/unowned`);
  await assert.rejects(
    foreign.webContents.executeJavaScript("window.__testIpc.invoke('stateGet', 'keys')"),
    /Rejected IPC/,
  );
  assert.equal(check(foreign.webContents, "notifications", origin, details), false);
  foreign.destroy();

  const { getIcon, convertWhatsAppUrl } = await import("../../src/util.mjs");
  for (const [index, target] of [
    "https://foreign.test/icon",
    "http://web.whatsapp.com/icon",
    "https://user@web.whatsapp.com/icon",
    "https://web.whatsapp.com.evil.test/icon",
    "https://evil.test/web.whatsapp.com/icon",
  ].entries()) {
    const forbidden = `${origin}/forbidden-icon-${index}?phone=${phone}&text=${message}`;
    fixture.routes.set(forbidden, () => new Response(null, { status: 302, headers: { location: target } }));
    assert.equal(await getIcon(forbidden, { iconsDir: fixture.profile }), null);
    assert.ok(fixture.requests.some((request) => request.url === forbidden));
    assert.ok(!fixture.requests.some((request) => request.url === target));
  }
  const failing = `${origin}/failure-icon?phone=${phone}&text=${message}`;
  fixture.routes.set(failing, () => new Response("not an image", { headers: { "content-type": "image/webp" } }));
  assert.equal(await getIcon(failing, { iconsDir: fixture.profile }), null);
  assert.ok(fixture.logs.some((line) => line.includes("Failed to decode favicon WebP")));
  assert.equal(convertWhatsAppUrl(`whatsapp:\0${phone}${message}`), null);
  await js(
    `window.__closeChat = ewCloseChat; ewCloseChat = () => { throw new Error(${JSON.stringify(phone + message)}) }; void 0`,
  );
  window.show();
  window.hide();
  await js("Promise.resolve()");
  await js("ewCloseChat = window.__closeChat; delete window.__closeChat");
  app.emit("second-instance", {}, ["electron", "--unknown-test-flag"], "unused", {});
  assert.equal(window.isVisible(), true);
  const deepLink = `whatsapp://send?phone=${phone}&text=${message}`;
  const loaded = once(wc, "did-finish-load");
  app.emit("second-instance", {}, ["electron", deepLink], "unused", { phone, message });
  await loaded;
  assert.equal(wc.getURL(), convertWhatsAppUrl(deepLink));
  await wc.loadURL("https://foreign.test/forced");
  assert.equal(await js("typeof window.ipc"), "undefined");
  await assert.rejects(js("window.__testIpc.invoke('stateGet', 'keys')"), /Rejected IPC/);
  await wc.loadURL(`${origin}/`);
  await js("window.ipc.stateGet('keys')");
  await fixture.assertHealthy();
  return {
    ipc: true,
    navigation: true,
    popups: true,
    popupAttribution: { opener: true, noReferrerInitiator: true, subframesDenied: true, missingCreatorDenied: true },
    permissions: true,
    faviconRedirects: true,
    privateLogs: true,
  };
}
