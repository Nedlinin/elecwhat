import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
  bridgeStateKeys,
  fetchFavicon,
  isAppUrl,
  isBridgeSender,
  isExternalUrl,
  isFaviconUrl,
  permissionAllowed,
} from "../src/web-policy.mjs";
import { artifactDestination, writeEvidence } from "./helpers/artifacts.mjs";

const origin = "https://web.whatsapp.com";

test("parsed URL boundaries reject substrings, credentials, schemes, ports and lookalikes", () => {
  for (const url of [
    "https://evil.test/https://web.whatsapp.com/",
    "https://web.whatsapp.com.evil.test/",
    "https://web.whatsapp.com@evil.test/",
    "https://user@web.whatsapp.com/",
    "https://web.whatsapp.com:444/",
    "https://web.whatsаpp.com/",
    "http://web.whatsapp.com/",
    "file:///https://web.whatsapp.com/",
    "blob:https://web.whatsapp.com/uuid",
    "javascript:alert(1)",
    "https://web.whatsapp.com/\n",
    null,
    {},
  ]) {
    assert.equal(isAppUrl(url), false);
    assert.equal(isFaviconUrl(url), false);
  }
  assert.equal(isAppUrl(`${origin}/send?phone=123&text=private`), true);
  assert.equal(isFaviconUrl("https://static.whatsapp.net/icon.png"), true);
  assert.equal(isAppUrl("https://static.whatsapp.net/"), false);
  for (const url of ["https://example.org/", "http://example.org/", "mailto:test@example.org", "tel:+123"]) {
    assert.equal(isExternalUrl(url), true);
  }
  for (const url of ["file:///tmp/a", "javascript:alert(1)", "data:text/html,test", "exec:sh", null, {}]) {
    assert.equal(isExternalUrl(url), false);
  }
});

test("bridge authority requires the owning window and its current trusted main frame", () => {
  const mainFrame = { url: `${origin}/` };
  const sender = { mainFrame };
  const window = { webContents: sender, isDestroyed: () => false };
  assert.equal(isBridgeSender({ sender, senderFrame: mainFrame }, window), true);
  for (const event of [
    { sender: { mainFrame }, senderFrame: mainFrame },
    { sender, senderFrame: { url: origin } },
    { sender, senderFrame: null },
  ])
    assert.equal(isBridgeSender(event, window), false);
  mainFrame.url = "https://evil.test/";
  assert.equal(isBridgeSender({ sender, senderFrame: mainFrame }, window), false);
  mainFrame.url = "file:///app/static/debug.html";
  assert.equal(isBridgeSender({ sender, senderFrame: mainFrame }, window), false);
  assert.equal(isBridgeSender({ sender, senderFrame: mainFrame }, window, mainFrame.url), true);
  assert.deepEqual([...bridgeStateKeys], ["keys", "notifPrefix", "escToggle"]);
});

test("permission decisions explicitly require trusted main frames and known media types", () => {
  const details = { requestingUrl: origin, isMainFrame: true };
  const trustedPermissions = ["notifications", "fullscreen", "clipboard-sanitized-write", "speaker-selection"];
  for (const permission of trustedPermissions) {
    for (const request of [false, true]) {
      assert.equal(permissionAllowed(permission, origin, details, request), true);
      for (const change of [
        { isMainFrame: false },
        { isMainFrame: undefined },
        { requestingUrl: "https://evil.test" },
        { securityOrigin: "https://evil.test" },
        { embeddingOrigin: "https://evil.test" },
      ]) {
        assert.equal(permissionAllowed(permission, origin, { ...details, ...change }, request), false);
      }
      assert.equal(permissionAllowed(permission, "https://evil.test", details, request), false);
      const debugUrl = "file:///app/static/debug.html";
      assert.equal(permissionAllowed(permission, debugUrl, { ...details, requestingUrl: debugUrl }, request), false);
    }
  }
  for (const permission of ["geolocation", "display-capture", "unknown", "openExternal"]) {
    assert.equal(permissionAllowed(permission, origin, details), false);
    assert.equal(permissionAllowed(permission, origin, details, true), false);
  }
  for (const type of ["audio", "video"]) {
    assert.equal(permissionAllowed("media", origin, { ...details, mediaType: type }), true);
    assert.equal(permissionAllowed("media", origin, { ...details, mediaTypes: [type] }, true), true);
  }
  for (const types of [undefined, [], ["unknown"], ["audio", "display"], "audio"]) {
    assert.equal(permissionAllowed("media", origin, { ...details, mediaTypes: types }, true), false);
  }
  assert.equal(permissionAllowed("media", origin, { ...details, mediaType: "unknown" }), false);
});

test("favicon redirects are validated before each request, including a bounded redirect loop", async () => {
  const requestFor = (route, requests) => (options) => {
    assert.equal(options.redirect, "manual");
    const pending = new EventEmitter();
    let url = options.url;
    let aborted = false;
    pending.abort = () => {
      aborted = true;
      pending.emit("abort");
    };
    pending.end = () => {
      queueMicrotask(() => {
        if (aborted) return;
        requests.push(url);
        const target = route(url);
        if (target) {
          url = new URL(target, url).href;
          pending.emit("redirect", 302, "GET", url);
        } else {
          const response = new EventEmitter();
          response.statusCode = 200;
          response.headers = { "content-type": "image/png" };
          pending.emit("response", response);
          response.emit("data", Buffer.from("icon"));
          response.emit("end");
        }
      });
    };
    pending.followRedirect = pending.end;
    return pending;
  };
  for (const target of ["https://evil.test/", "http://web.whatsapp.com/", "https://user@web.whatsapp.com/"]) {
    const requests = [];
    assert.equal(
      await fetchFavicon(
        `${origin}/a`,
        requestFor(() => target, requests),
      ),
      null,
    );
    assert.deepEqual(requests, [`${origin}/a`]);
  }
  const requests = [];
  const response = await fetchFavicon(
    `${origin}/a`,
    requestFor((url) => (url.endsWith("/a") ? "/b" : null), requests),
  );
  assert.equal(response.buffer.toString(), "icon");
  assert.equal(response.contentType, "image/png");
  assert.deepEqual(requests, [`${origin}/a`, `${origin}/b`]);
  const loopRequests = [];
  assert.equal(
    await fetchFavicon(
      `${origin}/loop`,
      requestFor(() => "/loop", loopRequests),
    ),
    null,
  );
  assert.equal(loopRequests.length, 11);
  await fetchFavicon("https://evil.test/", () => assert.fail("Forbidden request"));
});

test("favicon request and response failures reject instead of hanging or returning partial images", async () => {
  for (const failure of ["request", "response"]) {
    await assert.rejects(
      fetchFavicon(`${origin}/error`, () => {
        const pending = new EventEmitter();
        pending.end = () => {
          const response = new EventEmitter();
          response.statusCode = 200;
          response.headers = {};
          if (failure === "response") pending.emit("response", response);
          (failure === "request" ? pending : response).emit("error", new Error("Transport failed"));
        };
        return pending;
      }),
      /Transport failed/,
    );
  }
});

test("artifact mode requires an absolute existing directory; ordinary tests write nothing", (t) => {
  const directory = mkdtempSync(path.join(tmpdir(), "elecwhat-artifacts-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const file = path.join(directory, "file");
  writeFileSync(file, "existing");
  for (const value of [undefined, "", ".", "relative", file, path.join(directory, "missing")]) {
    assert.throws(() => artifactDestination(["--artifacts", "security"], { XPIPE_ARTIFACTS: value }));
  }
  assert.equal(artifactDestination([], { XPIPE_ARTIFACTS: directory }), null);
  writeEvidence(null, { passed: true });
  assert.deepEqual(readdirSync(directory), ["file"]);
  assert.equal(artifactDestination(["--artifacts", "security"], { XPIPE_ARTIFACTS: directory }), directory);
});

test("production sources have no artifact environment or flag dispatch", () => {
  for (const directory of ["src", "src-web"]) {
    for (const file of readdirSync(new URL(`../${directory}/`, import.meta.url))) {
      const source = readFileSync(new URL(`../${directory}/${file}`, import.meta.url), "utf8");
      assert.doesNotMatch(source, /XPIPE_ARTIFACTS|--artifacts/);
    }
  }
});
