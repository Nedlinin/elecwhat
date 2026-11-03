import assert from "node:assert/strict";
import { once, EventEmitter } from "node:events";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { app, BrowserWindow, Tray, dialog, nativeImage } from "electron";
import dbus from "@homebridge/dbus-native";
import { createFixture, origin, page, phone, message } from "./electron-fixture.mjs";
import { until, userAgentChecks } from "./security-smoke.mjs";

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const html = (body) => new Response(body, { headers: { "content-type": "text/html" } });
const deferred = () => {
  let resolve;
  const promise = new Promise((yes) => {
    resolve = yes;
  });
  return { promise, resolve };
};

export async function cliCheck(flag) {
  const args = {
    hide: ["--hide", `whatsapp://send?phone=${phone}&text=${message}`],
    show: ["--show"],
    toggle: ["--toggle"],
    quit: ["--quit", `whatsapp://send?phone=${phone}&text=${message}`],
    "deep-failure": ["--hide", `whatsapp://send?phone=${phone}&text=${message}`],
  }[flag];
  assert.ok(args);
  process.argv.push(...args);
  const fixture = await createFixture(
    {
      "show-at-startup": flag === "hide",
      ...(flag === "deep-failure" && { url: `${origin}/configured`, "retry-interval": 100 }),
    },
    { recovery: true },
  );
  if (flag === "deep-failure") {
    fixture.routes.set(`${origin}/send?phone=${phone}&text=${message}`, () => Response.error());
  }
  if (flag === "quit") {
    let windows = 0;
    app.on("browser-window-created", () => windows++);
    app.on("before-quit", () => {
      assert.equal(windows, 0);
      assert.equal(fixture.navigations.length, 0);
      assert.equal(fixture.requests.length, 0);
      process.send?.({ windows, navigations: fixture.navigations.length, requests: fixture.requests.length });
      console.log("Cold --quit: no window, local document, or remote navigation");
    });
    await import("../../src/main.mjs");
    return;
  }
  const window = await fixture.start();
  const visible = window.isVisible();
  assert.equal(window.isVisible(), !["hide", "deep-failure"].includes(flag));
  assert.equal(fixture.navigations[0].url, fixture.commits[0].url);
  assert.ok(fixture.commits[0].url.endsWith("/src-web/recovery.html"));
  assert.ok(fixture.commits[0].time <= fixture.navigations[1].time);
  let deepLinkReload;
  if (flag === "hide") {
    const deepLink = `${origin}/send?phone=${phone}&text=${message}`;
    assert.equal(window.webContents.getURL(), deepLink);
    // An approved UA reload from the deep-link document loads the configured target, never the private link again.
    const prompts = [];
    dialog.showMessageBox = async (options) => {
      prompts.push(options.defaultId);
      return { response: 1 };
    };
    const agent = "Fixture DeepLink/1.0 Chrome/123.0.0.0";
    const configFile = path.join(fixture.profile, "config.json");
    const since = fixture.requests.length;
    writeFileSync(
      `${configFile}.edit`,
      JSON.stringify({ ...JSON.parse(readFileSync(configFile, "utf8")), "user-agent": agent }),
    );
    renameSync(`${configFile}.edit`, configFile);
    await until(() => fixture.commits.at(-1).url === `${origin}/`);
    await until(() => window.webContents.getURL() === `${origin}/`);
    assert.deepEqual(prompts, [0], "one prompt, defaulting to Later");
    assert.equal(fixture.requests.filter(({ url }) => url === deepLink).length, 1, "private link requested once");
    deepLinkReload = { prompts: prompts.length, ...(await userAgentChecks(fixture, window, agent, since)) };
  }
  if (flag === "deep-failure") {
    assert.equal(window.webContents.getURL(), `${origin}/configured`);
    assert.equal(fixture.requests.filter(({ url }) => url.includes("/send?")).length, 1);
    assert.equal(fixture.requests.filter(({ url }) => url === `${origin}/configured`).length, 1);
    assert.equal(fixture.notifications.length, 1);
    process.emitWarning("Fixture unrelated warning");
    await pause(0);
    assert.ok(fixture.logs.includes("Fixture unrelated warning"));
    assert.equal(
      fixture.logs.some((line) => line.includes(phone) || line.includes(message)),
      false,
    );
    console.log("Cold deep-link failure: scheduled retry used only the configured URL");
  }
  app.emit("second-instance", {}, ["electron", "--hide"], "unused", {});
  const warmHide = window.isVisible();
  assert.equal(window.isVisible(), false);
  app.emit("second-instance", {}, ["electron", "--show"], "unused", {});
  const warmShow = window.isVisible();
  assert.equal(window.isVisible(), true);
  const focusedBeforeToggle = window.isFocused();
  app.emit("second-instance", {}, ["electron", "--toggle"], "unused", {});
  const warmToggle = window.isVisible();
  assert.equal(warmToggle, false, "--toggle hides a visible window regardless of focus");
  await fixture.assertHealthy();
  process.send?.({
    visible,
    window: fixture.windows[0],
    connectingCommittedBeforeRemote: fixture.commits[0].time <= fixture.navigations[1].time,
    initialDeepLink: fixture.navigations[1].url.includes("/send?"),
    configuredRequests: fixture.requests.filter(({ url }) => url === `${origin}/configured`).length,
    deepLinkRequests: fixture.requests.filter(({ url }) => url.includes("/send?")).length,
    privateQueryAbsentFromLogs: !fixture.logs.some((line) => line.includes(phone) || line.includes(message)),
    warmVisibility: { hide: warmHide, show: warmShow, toggle: warmToggle, focusedBeforeToggle },
    deepLinkReload,
  });
  app.emit("second-instance", {}, ["electron", "--quit", "whatsapp://send?text=unused"], "unused", {});
}

export async function recoveryChecks(destination) {
  process.argv.push("--hide", `whatsapp://send?phone=${phone}&text=${message}`);
  const badges = [],
    dbusBadges = [],
    tooltips = [],
    images = [];
  app.setBadgeCount = (count) => {
    badges.push(count);
    return true;
  };
  const setToolTip = Tray.prototype.setToolTip;
  const setImage = Tray.prototype.setImage;
  Tray.prototype.setToolTip = function (text) {
    tooltips.push(text);
    return setToolTip.call(this, text);
  };
  Tray.prototype.setImage = function (image) {
    images.push(image.toPNG());
    return setImage.call(this, image);
  };
  const connection = new EventEmitter();
  let busEnded = false;
  connection.end = () => {
    busEnded = true;
    connection.emit("end");
  };
  connection.message = (data) => dbusBadges.push(data.body[1][0][1][1]);
  // Exercise production D-Bus badge/shutdown wiring without contacting a session service.
  dbus.sessionBus = () => ({
    connection,
    requestName: (_name, _flags, callback) => queueMicrotask(() => callback(null, 1)),
    exportInterface: () => {},
  });
  const configured = `${origin}/configured`;
  const interval = 3000;
  const fixture = await createFixture(
    {
      dbus: true,
      url: configured,
      "show-at-startup": true,
      "retry-interval": interval,
      scripts: ["${userData}/user-scripts/application.js"],
      css: ["body { --application-customization: 1; }"],
    },
    { recovery: true },
  );
  mkdirSync(path.join(fixture.profile, "user-scripts"));
  writeFileSync(path.join(fixture.profile, "user-scripts/application.js"), "window.__customApplication = true;");
  const initial = deferred();
  const firstRetry = deferred();
  const slowResource = deferred();
  fixture.routes.set(`${origin}/send?phone=${phone}&text=${message}`, () => initial.promise);
  fixture.routes.set(configured, () => firstRetry.promise);
  const window = await fixture.start({ application: false });
  const initiallyHidden = !window.isVisible();
  const wc = window.webContents;
  // WebContents.executeJavaScript waits for the pending navigation; inspect the still-committed local frame directly.
  const js = (source) => wc.mainFrame.executeJavaScript(source);
  const local = fixture.commits[0].url;
  const retryFocus = [];
  const status = async () => js("document.getElementById('heading')?.textContent");
  async function waitStatus(expected, timeout = 5000) {
    const end = Date.now() + timeout;
    while (true) {
      try {
        if ((await status()) === expected) return;
      } catch {
        // A crashed renderer has no execution context until the local document commits.
      }
      if (Date.now() > end) {
        throw new Error(
          `Recovery status did not become ${expected}: ${JSON.stringify({
            local: wc.getURL() === local,
            localFrame: wc.mainFrame.url === local,
            heading: await status(),
            navigations: fixture.navigations.length,
            notifications: fixture.notifications.length,
          })}`,
        );
      }
      await pause(20);
    }
  }
  async function screenshot(name) {
    if (destination) writeFileSync(path.join(destination, `${name}.png`), (await wc.capturePage()).toPNG());
  }
  const retry = async () => {
    const focused = await js("document.activeElement === document.getElementById('retry')");
    retryFocus.push(focused);
    assert.equal(focused, true);
    // CDP supplies trusted keyboard input even without a window manager in Xvfb.
    wc.debugger.attach("1.3");
    try {
      for (const type of ["keyDown", "keyUp"]) {
        await wc.debugger.sendCommand("Input.dispatchKeyEvent", {
          type,
          key: "Enter",
          code: "Enter",
          windowsVirtualKeyCode: 13,
          ...(type === "keyDown" && { text: "\r" }),
        });
      }
    } finally {
      wc.debugger.detach();
    }
  };
  assert.equal(window.isVisible(), false);
  assert.equal(wc.getURL(), local);
  assert.equal(await status(), "Connecting");
  assert.equal(await js("document.getElementById('retry').disabled"), true);
  console.log("Recovery fixture: local Connecting committed before the delayed response");
  await until(() => fixture.requests.some(({ url }) => url.includes("/send?")));
  assert.equal(fixture.navigations.length, 2);
  assert.ok(fixture.commits[0].time <= fixture.navigations[1].time);
  assert.doesNotMatch(fixture.navigations[1].userAgent, /Electron|elecwhat/i);
  assert.doesNotMatch(fixture.windows[0].userAgent, /Electron|elecwhat/i);
  assert.equal(fixture.windows[0].userAgent, fixture.navigations[1].userAgent);
  assert.ok(fixture.windows[0].time <= fixture.navigations[0].time);
  const start = Date.now();
  await waitStatus("Still connecting", 12000);
  const delayedStatus = await status();
  const delayedLoads = fixture.navigations.length;
  const delayedElapsed = Date.now() - fixture.navigations[1].time;
  assert.ok(delayedElapsed >= 9900);
  assert.equal(fixture.navigations.length, 2, "Still connecting must leave the original response pending");
  assert.equal(window.isVisible(), false, "The connecting transition must preserve --hide");
  assert.equal(await js("document.getElementById('retry').disabled"), false);
  await screenshot("still-connecting");
  await screenshot("delayed-response");
  console.log("Recovery fixture: Still connecting changed status without replacing navigation");
  window.show();
  wc.focus();
  await retry();
  await until(() => fixture.requests.some(({ url }) => url === configured));
  const retainedLocalUntilCommit = wc.getURL() === local;
  assert.equal(wc.getURL(), local, "Retry must retain the committed recovery document until app commit");
  assert.equal(await status(), "Connecting");
  assert.equal(await js("document.getElementById('retry').disabled"), true);
  firstRetry.resolve(Response.error());
  await waitStatus("Unable to connect");
  const offlineStatus = await status();
  initial.resolve(html(page));
  await pause(100);
  const staleResponseRejected = wc.getURL() === local;
  assert.equal(wc.getURL(), local, "Cancelled initial response must not overwrite recovery");
  await screenshot("offline");
  assert.equal(fixture.notifications.length, 1);
  console.log("Recovery fixture: offline Retry retained the local document");

  const recoveryGlobals = await js("[typeof window.ipc, typeof ewCloseChat, typeof window.__customApplication]");
  assert.deepEqual(recoveryGlobals, ["undefined", "undefined", "undefined"]);
  for (const [channel, args] of [
    ["stateGet", ["keys"]],
    ["recovery-retry", [configured]],
  ]) {
    await assert.rejects(
      js(`window.__testIpc.invoke(${JSON.stringify(channel)}, ...${JSON.stringify(args)})`),
      /Rejected IPC/,
    );
  }
  const details = { isMainFrame: true, requestingUrl: local, mediaType: "audio" };
  assert.equal(fixture.permissions.check(wc, "notifications", origin, details), false);
  fixture.permissions.request(wc, "media", (allowed) => assert.equal(allowed, false), details);
  const external = fixture.external.length;
  await js("void window.open('https://foreign.test/recovery')");
  await js("void window.open('https://web.whatsapp.com/')");
  await js("location.href = 'https://foreign.test/recovery'; void 0");
  await js("location.href = 'https://web.whatsapp.com/'; void 0");
  await pause(50);
  assert.equal(wc.getURL(), local);
  assert.equal(fixture.external.length, external);
  assert.equal(BrowserWindow.getAllWindows().length, 1);
  assert.equal(wc.getZoomFactor(), 1);
  const before = fixture.navigations.filter(({ url }) => url === configured).length;
  wc.emit("did-fail-load", {}, -105, phone + message, local, true);
  wc.emit("did-fail-load", {}, -105, phone + message, configured, false);
  wc.emit("did-fail-provisional-load", {}, -3, "aborted", configured, true);
  fixture.routes.set(configured, () => Response.error());
  await until(() => fixture.navigations.filter(({ url }) => url === configured).length === before + 1);
  await waitStatus("Unable to connect");
  assert.equal(fixture.notifications.length, 1, "Repeated outage is notified once");

  // A committed recovery renderer can also die; restore its button once, with no automatic retry.
  fixture.expectCrash();
  const localGone = once(wc, "render-process-gone");
  const localRestored = once(wc, "did-finish-load");
  process.kill(wc.getOSProcessId(), "SIGKILL");
  const [, localCrashDetails] = await localGone;
  await localRestored;
  await waitStatus("Application stopped");
  const localCrashLoads = fixture.navigations.length;
  await pause(interval + 100);
  assert.equal(fixture.navigations.length, localCrashLoads);
  assert.equal(await js("document.getElementById('retry').disabled"), false);

  // A committed page with a slow image is healthy even before did-finish-load.
  const imageUrl = `${origin}/slow-image`;
  fixture.routes.set(imageUrl, () => slowResource.promise);
  fixture.routes.set(configured, () => html(`${page}<img src="${imageUrl}">`));
  let finished = false;
  wc.once("did-finish-load", () => {
    finished = true;
  });
  const committed = once(wc, "did-navigate");
  await retry();
  await committed;
  const finishedAtCommit = finished;
  assert.equal(wc.getURL(), configured);
  assert.equal(finished, false);
  const committedLoads = fixture.navigations.length;
  const localCommits = fixture.commits.filter(({ url }) => url === local).length;
  await pause(10300);
  const finishedAfterDeadline = finished;
  const loadsAfterDeadline = fixture.navigations.length;
  assert.equal(finished, false);
  assert.equal(wc.getURL(), configured);
  assert.equal(fixture.navigations.length, committedLoads);
  assert.equal(fixture.commits.filter(({ url }) => url === local).length, localCommits);
  console.log("Recovery fixture: app commit cancelled the deadline while its image remained pending");
  const finishedLoad = once(wc, "did-finish-load");
  slowResource.resolve(new Response("", { headers: { "content-type": "image/png" } }));
  await finishedLoad;
  await until(() => fixture.logs.some((line) => line.includes("load user script")));
  assert.equal(await js("window.__customApplication"), true);
  await assert.rejects(js("window.__testIpc.invoke('recovery-retry')"), /Rejected IPC/);
  const failedFrame = `${origin}/failed-frame`;
  fixture.routes.set(failedFrame, () => Response.error());
  const subframeFailed = new Promise((resolve) => {
    const observe = (_event, _code, _text, url, main) => {
      if (url === failedFrame && !main) {
        wc.removeListener("did-fail-load", observe);
        resolve();
      }
    };
    wc.on("did-fail-load", observe);
  });
  await js(`document.body.insertAdjacentHTML('beforeend', '<iframe src="${failedFrame}"></iframe>')`);
  await subframeFailed;
  assert.equal(wc.getURL(), configured);
  assert.equal(fixture.navigations.length, committedLoads);

  // Abort a page-owned request without committing: the old app must still accept favicon/unread work.
  const abortUrl = `${origin}/aborted`;
  const abortedResponse = deferred();
  fixture.routes.set(abortUrl, () => abortedResponse.promise);
  const provisionalAborts = [];
  const abortFailures = [];
  const commitsBeforeAbort = fixture.commits.length;
  wc.on("did-fail-load", (_event, code, _text, url, main) => {
    if (url === abortUrl && main) abortFailures.push(code);
  });
  wc.on("did-fail-provisional-load", (_event, code, _text, url, main) => {
    if (url === abortUrl && main) provisionalAborts.push(code);
  });
  await js(`location.href = ${JSON.stringify(abortUrl)}; void 0`);
  await until(() => fixture.requests.some(({ url }) => url === abortUrl));
  const abortStopped = once(wc, "did-stop-loading");
  await js("window.stop()");
  await abortStopped;
  abortedResponse.resolve(html(page));
  assert.deepEqual(abortFailures, []);
  assert.equal(fixture.commits.length, commitsBeforeAbort);
  assert.equal(wc.getURL(), configured);

  const badgeStart = badges.length;
  const dbusStart = dbusBadges.length;
  const png = nativeImage.createFromBitmap(Buffer.from([0, 255, 0, 255]), { width: 1, height: 1 }).toPNG();
  const favicon = (count) => `${origin}/favicon/1x/f${count}/fixture.png`;
  const emitIcon = (count) => wc.emit("page-favicon-updated", {}, [favicon(count)]);
  fixture.routes.set(favicon(5).replace("/1x/", "/2x/"), () => Response.error());
  emitIcon(5);
  assert.equal(badges.at(-1), 5);
  assert.equal(dbusBadges.at(-1), 5);
  assert.equal(tooltips.at(-1), "elecwhat (5)");
  fixture.routes.set(favicon(4).replace("/1x/", "/2x/"), () => new Response(png));
  emitIcon(4);
  await until(() => images.length === 1);
  fixture.routes.set(
    favicon(7).replace("/1x/", "/2x/"),
    () => new Response("invalid", { headers: { "content-type": "image/webp" } }),
  );
  emitIcon(7);
  await until(() => fixture.logs.some((line) => line.includes("Failed to decode favicon WebP")));
  fixture.routes.set(favicon(9).replace("/1x/", "/2x/"), () => Response.error());
  emitIcon(9);
  await until(() => fixture.logs.some((line) => line.includes("Failed to fetch favicon")));
  fixture.routes.set(favicon(8).replace("/1x/", "/2x/"), () => new Response(png));
  const createImage = nativeImage.createFromBuffer;
  try {
    nativeImage.createFromBuffer = () => {
      throw new Error("Fixture conversion rejection");
    };
    emitIcon(8);
    await until(() => fixture.logs.some((line) => line.includes("Failed to update favicon")));
  } finally {
    nativeImage.createFromBuffer = createImage;
  }
  const oldIcon = deferred();
  const oldUrl = favicon(2).replace("/1x/", "/2x/");
  fixture.routes.set(oldUrl, () => oldIcon.promise);
  emitIcon(2);
  await until(() => fixture.requests.some(({ url }) => url === oldUrl));
  fixture.routes.set(favicon(0).replace("/1x/", "/2x/"), () => Response.error());
  emitIcon(0);
  oldIcon.resolve(new Response(png));
  await pause(100);
  const unreadCounts = badges.slice(badgeStart);
  const unreadDbusCounts = dbusBadges.slice(dbusStart);
  assert.deepEqual(unreadCounts, [5, 4, 7, 9, 8, 2, 0]);
  assert.deepEqual(unreadDbusCounts, unreadCounts);
  assert.equal(tooltips.at(-1), "elecwhat");
  assert.deepEqual(tooltips.slice(-6), [
    "elecwhat (4)",
    "elecwhat (7)",
    "elecwhat (9)",
    "elecwhat (8)",
    "elecwhat (2)",
    "elecwhat",
  ]);
  assert.equal(images.length, 1, "Failed and stale images must retain the last usable tray image");
  await js(`ewCloseChat = () => Promise.reject(new Error(${JSON.stringify(phone + message)})); void 0`);
  window.hide();
  await until(() => fixture.logs.some((line) => line.includes("Failed to close chat")));
  window.show();

  fixture.expectCrash();
  const rendererGone = once(wc, "render-process-gone");
  const crashRecoveryLoaded = once(wc, "did-finish-load");
  // Terminate only this fixture's renderer; avoid depending on the host's system core-dump handler.
  const rendererPid = wc.getOSProcessId();
  assert.ok(rendererPid > 0 && rendererPid !== process.pid);
  process.kill(rendererPid, "SIGKILL");
  const [, crashDetails] = await rendererGone;
  assert.equal(crashDetails.reason, "killed");
  await crashRecoveryLoaded;
  await waitStatus("Application stopped");
  const crashStatus = await status();
  await screenshot("crashed");
  console.log("Recovery fixture: crashed renderer replaced by manual-only recovery");
  const crashLoads = fixture.navigations.length;
  await pause(interval + 100);
  const crashRetryLoads = fixture.navigations.length;
  assert.equal(fixture.navigations.length, crashLoads, "Crash recovery must be manual-only");
  assert.equal(wc.getZoomFactor(), 1);
  assert.equal(await js("typeof window.__customApplication"), "undefined");
  fixture.routes.set(configured, () => html(page));
  const recovered = once(wc, "did-finish-load");
  await retry();
  await recovered;
  assert.equal(wc.getURL(), configured);
  await pause(interval + 100);
  assert.equal(fixture.navigations.length, crashLoads + 1);
  await fixture.assertHealthy();
  const configuredOnly = fixture.navigations
    .slice(2)
    .filter(({ url }) => url !== local)
    .every(({ url }) => url === configured);
  assert.ok(configuredOnly);
  app.once("will-quit", () => assert.equal(busEnded, true));
  return {
    passed: true,
    electron: process.versions.electron,
    connecting: {
      committedBeforeRemote: fixture.commits[0].time <= fixture.navigations[1].time,
      hidden: initiallyHidden,
      windowCreation: fixture.windows[0],
      elapsed: delayedElapsed,
      deadline: 10000,
      noReplacement: delayedLoads === 2,
    },
    delayedResponse: { status: delayedStatus, retainedLocalUntilCommit },
    slowSubresource: {
      finishedAtCommit,
      finishedAfterDeadline,
      waited: 10300,
      loadsAtCommit: committedLoads,
      loadsAfterDeadline,
    },
    retry: {
      configuredOnly,
      initialDeepLinkRequests: fixture.requests.filter(({ url }) => url.includes("/send?")).length,
      notifications: fixture.notifications.length,
      staleResponseRejected,
    },
    recovery: {
      offlineStatus,
      crashStatus,
      localRendererExitReason: localCrashDetails.reason,
      rendererExitReason: crashDetails.reason,
      manualCrashRetry: crashLoads === crashRetryLoads,
      globals: recoveryGlobals,
      keyboardRetryFocus: retryFocus,
      privateTextAbsent: !fixture.logs.some((line) => line.includes(phone) || line.includes(message)),
    },
    unread: {
      badges: unreadCounts,
      dbus: unreadDbusCounts,
      tooltips: tooltips.slice(-6),
      images: images.length,
      abortedNavigation: {
        provisionalAborts,
        mainFrameFailures: abortFailures,
        badge: unreadCounts[0],
        tooltip: tooltips.at(-7),
      },
      networkAndConversionFailure:
        fixture.logs.some((line) => line.includes("Failed to fetch favicon")) &&
        fixture.logs.some((line) => line.includes("Failed to update favicon")),
      rejectedCloseChat: fixture.logs.some((line) => line.includes("Failed to close chat")),
    },
    commits: fixture.commits.map(({ url, time }) => ({ document: url === local ? "recovery" : "application", time })),
    elapsed: Date.now() - start,
  };
}
