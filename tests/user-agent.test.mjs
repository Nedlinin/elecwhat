import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { resolveUserAgent } from "../src/web-policy.mjs";

test("default user agent uses the runtime Chrome major and reduced Chrome template", () => {
  assert.equal(
    resolveUserAgent("155.2.3.4"),
    "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/155.0.0.0 Safari/537.36",
  );
});

test("explicit overrides are preserved only for nonempty strings without control characters", () => {
  assert.equal(resolveUserAgent("155.1", "  Custom Agent/1.0  "), "  Custom Agent/1.0  ");
  for (const value of [
    undefined,
    null,
    42,
    {},
    "",
    "   ",
    "Agent\r\nInjected: yes",
    "Agent\t",
    "Agent\0",
    "Agent\x7f",
    "Agent\u0085",
  ]) {
    assert.equal(resolveUserAgent("155.1", value), resolveUserAgent("155.1"));
  }
});

test("UA initialization precedes window creation and header rewriting is absent", () => {
  const source = readFileSync(new URL("../src/main.mjs", import.meta.url), "utf8");
  for (const startup of [
    "app.userAgentFallback = page.userAgent",
    "session.defaultSession.setUserAgent(page.userAgent)",
  ])
    assert.ok(source.includes(startup), startup);
  assert.ok(source.indexOf("app.userAgentFallback = page.userAgent") < source.indexOf("new BrowserWindow"));
  assert.ok(
    source.indexOf("session.defaultSession.setUserAgent(page.userAgent)") < source.indexOf("await createWindow()"),
  );
  assert.doesNotMatch(source, /onBeforeSendHeaders/);
});
