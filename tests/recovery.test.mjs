import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { test } from "node:test";
import { Recovery, retryInterval } from "../src/recovery.mjs";
import { classifyDocument, isRecoverySender, resolveLaunch } from "../src/web-policy.mjs";

const appUrl = "https://web.whatsapp.com/";
const localUrl = "file:///app/src-web/recovery.html";
const flush = async () => {
  for (let i = 0; i < 5; i++) await Promise.resolve();
};

function fixture(t, retained = () => {}) {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const wc = new EventEmitter();
  wc.mainFrame = { url: "about:blank" };
  wc.getURL = () => wc.mainFrame.url;
  const loads = [];
  const messages = [];
  let notifications = 0;
  wc.send = (_channel, status) => messages.push(status);
  wc.setZoomFactor = (zoom) => assert.equal(zoom, 1);
  wc.commit = (url) => {
    wc.mainFrame.url = url;
    wc.emit("did-frame-navigate", {}, url, 200, "OK", true);
  };
  wc.loadURL = (url) => {
    let resolve, reject;
    const promise = new Promise((yes, no) => {
      resolve = yes;
      reject = no;
    });
    loads.push({ url, resolve, reject });
    wc.emit("did-start-navigation", {}, url, false, true);
    if (url === localUrl) {
      wc.commit(url);
      resolve();
    }
    return promise;
  };
  const recovery = new Recovery(wc, {
    configuredUrl: appUrl,
    recoveryUrl: localUrl,
    interval: 15000,
    notify: () => notifications++,
    retained,
  });
  t.after(() => recovery.dispose());
  const fail = (url = loads.at(-1).url, code = -105, main = true) =>
    wc.emit("did-fail-load", {}, code, "private error", url, main);
  return { wc, loads, messages, recovery, fail, notifications: () => notifications };
}

test("local connecting commits first; fixed deadline changes only status and commit cancels it", async (t) => {
  const { wc, loads, messages, recovery } = fixture(t);
  await recovery.start(appUrl);
  assert.deepEqual(
    loads.map(({ url }) => url),
    [localUrl, appUrl],
  );
  assert.equal(recovery.document, "recovery");
  t.mock.timers.tick(9999);
  assert.equal(recovery.status, "connecting");
  t.mock.timers.tick(1);
  assert.equal(recovery.status, "still-connecting");
  assert.equal(loads.length, 2, "Deadline must never abort or replace the request");
  assert.equal(messages.at(-1), "still-connecting");
  wc.commit(appUrl);
  assert.equal(recovery.deadline, null);
  assert.equal(recovery.document, "application");
  t.mock.timers.tick(60000);
  assert.equal(loads.length, 2);
  // No did-finish-load: slow subresources do not affect the success boundary.
  assert.equal(recovery.status, null);
});

test("failures share one configured-only retry, ignore subframes/aborts, and deduplicate notifications", async (t) => {
  const { wc, loads, recovery, fail, notifications } = fixture(t);
  const deep = `${appUrl}send?phone=private&text=private`;
  await recovery.start(deep);
  fail(deep, -105, false);
  wc.emit("did-fail-provisional-load", {}, -3, "aborted", deep, true);
  assert.equal(recovery.status, "connecting");
  fail();
  fail();
  await flush();
  assert.equal(recovery.status, "offline");
  assert.equal(notifications(), 1);
  const count = loads.length;
  t.mock.timers.tick(14999);
  assert.equal(loads.length, count);
  recovery.retry();
  recovery.retry();
  assert.equal(loads.length, count + 1);
  assert.equal(loads.at(-1).url, appUrl);
  t.mock.timers.tick(1);
  assert.equal(loads.length, count + 1);
  loads[1].reject(new Error("stale failure"));
  await flush();
  assert.equal(recovery.status, "connecting");
  fail();
  await flush();
  assert.equal(notifications(), 1);
  t.mock.timers.tick(15000);
  assert.equal(loads.at(-1).url, appUrl);
  wc.commit(appUrl);
  fail();
  t.mock.timers.tick(60000);
  assert.equal(recovery.status, null);
  assert.equal(recovery.retryTimer, null);
  recovery.navigate(appUrl);
  fail();
  await flush();
  assert.equal(notifications(), 2);
});

test("manual still-connecting retry replaces one attempt; replacements and teardown cancel stale work", async (t) => {
  const { wc, loads, recovery, fail } = fixture(t);
  await recovery.start(`${appUrl}send?text=private`);
  t.mock.timers.tick(10000);
  recovery.retry();
  recovery.retry();
  assert.equal(loads.at(-1).url, appUrl);
  assert.equal(loads.length, 3);
  fail();
  await flush();
  const afterFailure = loads.length;
  wc.emit("did-start-navigation", {}, `${appUrl}replacement`, false, true);
  t.mock.timers.tick(15000);
  assert.equal(loads.length, afterFailure);
  wc.emit("destroyed");
  const count = loads.length;
  loads[2].reject(new Error("late"));
  await flush();
  recovery.retry();
  t.mock.timers.tick(60000);
  assert.equal(loads.length, count);
  assert.equal(recovery.deadline, null);
});

test("application and committed recovery crashes are manual-only; crash recovery never recurses", async (t) => {
  const { wc, loads, recovery, fail } = fixture(t);
  await recovery.start(appUrl);
  wc.commit(appUrl);
  wc.emit("render-process-gone", {}, { reason: "crashed" });
  await flush();
  assert.equal(recovery.status, "crashed");
  const count = loads.length;
  fail(localUrl);
  t.mock.timers.tick(60000);
  assert.equal(loads.length, count);
  recovery.retry();
  assert.equal(loads.at(-1).url, appUrl);
  wc.emit("render-process-gone", {}, { reason: "crashed" });
  await flush();
  assert.equal(recovery.status, "crashed");
  t.mock.timers.tick(60000);
  assert.equal(loads.length, count + 2);
  wc.emit("render-process-gone", {}, { reason: "crashed" });
  await flush();
  assert.equal(loads.length, count + 2);
});

test("failed connecting document and quit during its load never start remote navigation", async (t) => {
  const { wc, loads, recovery } = fixture(t);
  wc.loadURL = (url) => {
    loads.push({ url });
    return Promise.reject(new Error("packaged file missing"));
  };
  await recovery.start(appUrl);
  t.mock.timers.tick(60000);
  assert.equal(loads.length, 1);
  wc.loadURL = () =>
    new Promise((resolve) => {
      wc.finish = resolve;
    });
  const pending = recovery.start(appUrl);
  recovery.dispose();
  wc.finish();
  await pending;
  assert.equal(loads.length, 1);
});

test("retry intervals accept only finite positive timer values", () => {
  for (const value of [undefined, null, "1", 0, -1, NaN, Infinity, 2147483648])
    assert.equal(retryInterval(value), 15000);
  for (const value of [1, 0.5, 15000]) assert.equal(retryInterval(value), value);
});

test("aborted attempts reactivate the committed app without did-fail-load", async (t) => {
  const { wc, recovery, loads } = fixture(t);
  await recovery.start(appUrl);
  wc.commit(appUrl);
  recovery.navigate(`${appUrl}warm`);
  loads.at(-1).reject(Object.assign(new Error("aborted"), { code: "ERR_ABORTED" }));
  await flush();
  assert.equal(recovery.pending, false);
  assert.equal(recovery.document, "application");
  assert.equal(recovery.status, null);

  // Page-owned navigation has no loadURL promise; Chromium reports provisional abort or stop instead.
  for (const event of ["did-fail-provisional-load", "did-stop-loading"]) {
    const target = `${appUrl}page-owned`;
    wc.emit("did-start-navigation", {}, target, false, true);
    assert.equal(recovery.pending, true);
    wc.emit(event, {}, -3, "aborted", target, true);
    assert.equal(recovery.pending, false);
    assert.equal(recovery.status, null);
  }
  recovery.navigate(`${appUrl}stale`);
  const stale = loads.at(-1);
  recovery.navigate(`${appUrl}new`);
  stale.reject(Object.assign(new Error("aborted"), { errno: -3 }));
  await flush();
  assert.equal(recovery.pending, true, "A stale rejection must not cancel the current attempt");
});

test("abort and loading stop preserve the local connecting deadline", async (t) => {
  const { wc, recovery, loads } = fixture(t);
  await recovery.start(appUrl);
  loads.at(-1).reject(Object.assign(new Error("aborted"), { code: "ERR_ABORTED" }));
  wc.emit("did-stop-loading");
  await flush();
  assert.equal(recovery.pending, true);
  t.mock.timers.tick(10000);
  assert.equal(recovery.status, "still-connecting");
});

test("connecting and offline renderer crashes restore a manual Retry without scheduling another load", async (t) => {
  const { wc, recovery, loads, fail } = fixture(t);
  await recovery.start(appUrl);
  wc.emit("render-process-gone");
  await flush();
  assert.equal(recovery.status, "crashed");
  assert.equal(recovery.pending, false);
  recovery.retry();
  fail();
  await flush();
  assert.notEqual(recovery.retryTimer, null);
  wc.emit("render-process-gone");
  await flush();
  const count = loads.length;
  assert.equal(recovery.status, "crashed");
  assert.equal(recovery.retryTimer, null);
  t.mock.timers.tick(60000);
  assert.equal(loads.length, count);
  recovery.retry();
  assert.equal(loads.at(-1).url, appUrl);
});

test("approved redirects keep the original deadline and their terminal failure shares recovery", async (t) => {
  const { wc, recovery, fail } = fixture(t);
  await recovery.start(appUrl);
  t.mock.timers.tick(9000);
  wc.emit("did-redirect-navigation", {}, `${appUrl}redirected`, false, true);
  t.mock.timers.tick(1000);
  assert.equal(recovery.status, "still-connecting");
  fail(`${appUrl}redirected`);
  await flush();
  assert.equal(recovery.status, "offline");
  assert.notEqual(recovery.retryTimer, null);
});

test("a native error document is replaced by packaged recovery without retrying the local file", async (t) => {
  const { wc, recovery, loads, fail } = fixture(t);
  await recovery.start(appUrl);
  wc.mainFrame.url = "chrome-error://chromewebdata/";
  fail();
  await flush();
  assert.equal(loads.at(-1).url, localUrl);
  assert.equal(recovery.status, "offline");
  assert.equal(recovery.document, "recovery");
  assert.notEqual(recovery.retryTimer, null);
});

test("blocked recovery navigation cannot cancel its scheduled retry", async (t) => {
  const { wc, recovery, loads, fail } = fixture(t);
  await recovery.start(appUrl);
  fail();
  await flush();
  const count = loads.length;
  const generation = recovery.generation;
  wc.emit("did-start-navigation", {}, "https://foreign.test/", false, true);
  wc.emit("did-start-navigation", { initiator: wc.mainFrame }, appUrl, false, true);
  assert.equal(recovery.generation, generation);
  t.mock.timers.tick(15000);
  assert.equal(loads.length, count + 1);
  assert.equal(loads.at(-1).url, appUrl);
});

test("a recovery renderer failure before local commit cannot start another crash recovery", async (t) => {
  const { wc, recovery, loads } = fixture(t);
  await recovery.start(appUrl);
  wc.commit(appUrl);
  wc.loadURL = (url) => {
    loads.push({ url });
    return Promise.reject(new Error("Local document failed"));
  };
  wc.emit("render-process-gone");
  await flush();
  const count = loads.length;
  wc.emit("render-process-gone");
  t.mock.timers.tick(60000);
  assert.equal(loads.length, count);
  assert.equal(recovery.status, "crashed");
});

test("an unavailable desktop notifier cannot prevent offline recovery or its retry", async (t) => {
  const { recovery, fail } = fixture(t);
  await recovery.start(appUrl);
  recovery.notify = () => {
    throw new Error("No notification service");
  };
  fail();
  await flush();
  assert.equal(recovery.status, "offline");
  assert.notEqual(recovery.retryTimer, null);
});

test("a warm deep link received during cold setup still waits for the local connecting commit", async (t) => {
  const { wc, recovery, loads } = fixture(t);
  const loadURL = wc.loadURL;
  let finishLocal;
  wc.loadURL = (url) => {
    if (url !== localUrl) return loadURL(url);
    loads.push({ url });
    return new Promise((resolve) => {
      finishLocal = resolve;
    });
  };
  const starting = recovery.start(appUrl);
  const deep = `${appUrl}send?text=private`;
  recovery.navigate(deep);
  assert.deepEqual(
    loads.map(({ url }) => url),
    [localUrl],
  );
  wc.commit(localUrl);
  finishLocal();
  await starting;
  assert.deepEqual(
    loads.map(({ url }) => url),
    [localUrl, deep],
  );
});

test("launch resolves CLI visibility and canonical deep links before navigation", () => {
  assert.deepEqual(resolveLaunch(["--hide", "whatsapp://send?text=private"], appUrl, true), {
    visible: false,
    configuredUrl: appUrl,
    initialUrl: `${appUrl}send?text=private`,
  });
  for (const flag of ["--show", "--toggle"]) assert.equal(resolveLaunch([flag], appUrl, false).visible, true);
  assert.equal(resolveLaunch([], "https://foreign.test/", false).initialUrl, appUrl);
});

test("document classification and retry authority require the exact local main frame", () => {
  const mainFrame = { url: localUrl };
  const sender = { mainFrame };
  const window = { webContents: sender, isDestroyed: () => false };
  assert.equal(classifyDocument(appUrl, localUrl), "application");
  assert.equal(classifyDocument(localUrl, localUrl), "recovery");
  assert.equal(isRecoverySender({ sender, senderFrame: mainFrame }, window, localUrl), true);
  for (const frame of [{ url: localUrl }, null])
    assert.equal(isRecoverySender({ sender, senderFrame: frame }, window, localUrl), false);
  for (const url of [appUrl, `${localUrl}?query`, `${localUrl}#hash`, "file:///other/recovery.html"]) {
    mainFrame.url = url;
    assert.equal(isRecoverySender({ sender, senderFrame: mainFrame }, window, localUrl), false);
  }
});

test("document identity changes only on commit; a connecting navigate replaces the pending attempt", async (t) => {
  const { wc, loads, recovery } = fixture(t);
  await recovery.start(appUrl);
  assert.equal(recovery.status, "connecting");
  assert.equal(recovery.retry(), undefined);
  assert.equal(loads.length, 2, "retry ignores a connecting attempt");
  recovery.navigate(`${appUrl}?next=1`);
  assert.equal(loads.at(-1).url, `${appUrl}?next=1`, "navigate replaces it");
  loads.at(-2).reject(Object.assign(new Error("aborted"), { code: "ERR_ABORTED" }));
  await flush();
  assert.equal(recovery.pending, true, "the superseded attempt cannot cancel its replacement");
  wc.commit(`${appUrl}?next=1`);
  const committed = recovery.documentId;
  const generation = recovery.generation;
  wc.emit("did-start-navigation", {}, `${appUrl}?other`, false, true);
  wc.emit("did-fail-provisional-load", {}, -3, "aborted", `${appUrl}?other`, true);
  assert.notEqual(recovery.generation, generation);
  assert.equal(recovery.pending, false);
  assert.equal(recovery.documentId, committed, "an aborted navigation keeps the committed document");
  wc.commit(appUrl);
  assert.equal(recovery.documentId, committed + 1);
});

test("only aborts and canceled unloads that keep the committed application document report it retained", async (t) => {
  let retained = 0;
  const { wc, recovery } = fixture(t, () => retained++);
  await recovery.start(appUrl);
  wc.emit("will-prevent-unload", {});
  wc.emit("did-stop-loading");
  assert.equal(retained, 0, "the local page is never a retained application document");
  wc.commit(appUrl);
  wc.emit("did-stop-loading");
  assert.equal(retained, 0, "a completed load is not an abort");
  wc.emit("did-start-navigation", {}, `${appUrl}?204`, false, true);
  wc.emit("did-fail-provisional-load", {}, -3, "aborted", `${appUrl}?204`, true);
  wc.emit("did-stop-loading");
  assert.equal(retained, 1, "one abort reports once");
  recovery.navigate(`${appUrl}?unload`);
  assert.equal(recovery.pending, true);
  wc.emit("will-prevent-unload", {});
  assert.equal(recovery.pending, false, "a canceled unload settles an attempt Electron may never finish");
  assert.equal(retained, 2);
  // A browser reload canceled before it started has no tracked attempt but still keeps the document.
  const generation = recovery.generation;
  wc.emit("will-prevent-unload", {});
  assert.equal(retained, 3);
  assert.equal(recovery.generation, generation, "no tracked attempt means no generation change");
});
