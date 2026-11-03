import assert from "node:assert/strict";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { app } from "electron";
import { createFixture, origin, page } from "./electron-fixture.mjs";
import { until } from "./security-smoke.mjs";

const html = (body) => new Response(body, { headers: { "content-type": "text/html" } });
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const open = (url) => ({ action: "IPC", method: "open", args: [url] });
const marker = (name) => `console.log("CUSTOM_RAN:${name}:" + location.href);`;

// Every script records itself and its document so recovery pages can be shown never to run customization.
function writeProfile(profile) {
  const scripts = path.join(profile, "user-scripts");
  mkdirSync(path.join(scripts, "sub"), { recursive: true });
  mkdirSync(path.join(scripts, "dir.js"));
  mkdirSync(`${scripts}-evil`);
  writeFileSync(path.join(scripts, "throws.js"), "throw new Error('user script failure');");
  writeFileSync(path.join(scripts, "ok.js"), marker("ok"));
  writeFileSync(path.join(scripts, "sub", "nested.js"), marker("nested"));
  writeFileSync(path.join(scripts, "..valid.js"), marker("dotdot"));
  writeFileSync(path.join(profile, "outside.js"), marker("linked"));
  symlinkSync(path.join(profile, "outside.js"), path.join(scripts, "linked.js"));
  writeFileSync(path.join(scripts, "escape.js"), "x");
  writeFileSync(path.join(profile, "escaped.js"), marker("escaped"));
  writeFileSync(`${scripts}-evil/sibling.js`, marker("sibling"));
  const sheet = "my sheet é 100%.css";
  writeFileSync(path.join(profile, sheet), "textarea { --file: yes }");
  writeFileSync(path.join(profile, "home sheet é.css"), "textarea { --home: yes }");
  app.setPath("home", profile);
  const u = "${userData}/user-scripts/";
  return {
    "esc-toggle-window": true,
    scripts: [
      `${u}missing.js`,
      `${u}dir.js`,
      `${u}../../escaped.js`,
      `${u}../user-scripts-evil/sibling.js`,
      `${path.join(profile, "user-scripts-evil/sibling.js")}`,
      `${u}throws.js`,
      `${u}ok.js`,
      `${u}sub/nested.js`,
      `${u}..valid.js`,
      `${u}linked.js`,
    ],
    css: [
      "textarea:enabled { --pseudo: yes }",
      pathToFileURL(path.join(profile, sheet)).href,
      `file://~${pathToFileURL(path.join("/", "home sheet é.css")).pathname}`,
      "https://css.test/remote.css",
      "textarea::placeholder, :is(textarea):not(.none) { --late: yes }",
    ],
    keys: {
      garbage: open("https://example.org/garbage"),
      C: open("https://example.org/no-key"),
      " F9": open("https://example.org/empty-modifiers"),
      "C F12": open("https://example.org/after-malformed"),
      "C 1": open("https://example.org/digit"),
      "A ArrowDown": { whatsappAction: "GO_TO_NEXT_CHAT" },
      "A 1": { action: "OPEN_NTH_CHAT", chatIndex: 0 },
    },
  };
}

const pressKey = (window, init) =>
  window.webContents.executeJavaScript(
    `document.dispatchEvent(new KeyboardEvent("keydown", {bubbles: true, ...${JSON.stringify(init)}}))`,
  );

async function failures() {
  const fixture = await createFixture(writeProfile);
  fixture.routes.set(`${origin}/`, () =>
    html(`${page}<script>
      delete window.importDefault; // WhatsApp private globals are absent
      navigator.keyboard.getLayoutMap = () => Promise.reject(new Error("layout blocked"));
    </script>`),
  );
  fixture.routes.set("https://css.test/remote.css", () => new Response("textarea { --remote: yes }"));
  const window = await fixture.start();
  const js = (source) => window.webContents.executeJavaScript(source);
  const style = (name) => js(`getComputedStyle(document.querySelector("textarea")).getPropertyValue("${name}").trim()`);
  const ran = () => fixture.logs.filter((line) => line.startsWith("CUSTOM_RAN:"));
  await until(() => ran().length >= 4);
  await pause(200);
  const names = ran().map((line) => line.split(":")[1]);
  assert.deepEqual(names, ["ok", "nested", "dotdot", "linked"]);
  assert.ok(
    ran().every((line) => line.endsWith(`:${origin}/`)),
    "Customization must run only in the application",
  );
  for (const name of ["--pseudo", "--file", "--home", "--remote", "--late"]) {
    for (let i = 0; i < 100 && (await style(name)) !== "yes"; i++) await pause(50);
    assert.equal(await style(name), "yes", name);
  }

  // Rejected layout map and absent private globals keep shortcuts working; malformed bindings are skipped.
  await pressKey(window, { key: "ArrowDown", altKey: true });
  await pressKey(window, { key: "1", altKey: true });
  await pressKey(window, { key: "F9" });
  await pressKey(window, { key: "F12", ctrlKey: true });
  await pressKey(window, { key: "1", ctrlKey: true });
  await until(() => fixture.external.length >= 3);
  assert.deepEqual(fixture.external, [
    "https://example.org/empty-modifiers",
    "https://example.org/after-malformed",
    "https://example.org/digit",
  ]);

  // Escape registration survives the rejected layout map.
  assert.equal(window.isVisible(), false);
  await pressKey(window, { key: "Escape" });
  await until(() => window.isVisible());
  // Only the deliberately throwing user script may have reported a page error.
  assert.deepEqual(await js("window.__errors.splice(0)"), ["Uncaught Error: user script failure"]);
  await fixture.assertHealthy();
  console.log("Electron customization failure isolation passed");
}

async function layout() {
  const fixture = await createFixture({
    "esc-toggle-window": false,
    keys: { "C 1": open("https://example.org/mapped"), "C 2": open("https://example.org/unmapped") },
  });
  fixture.routes.set(`${origin}/`, () =>
    html(`${page}<script>
      navigator.keyboard.getLayoutMap = async () => new Map([["Digit1", "&"]]);
    </script>`),
  );
  const window = await fixture.start();
  await pressKey(window, { key: "1", ctrlKey: true });
  await pressKey(window, { key: "&", ctrlKey: true });
  await pressKey(window, { key: "2", ctrlKey: true });
  await until(() => fixture.external.length >= 2);
  await pause(100);
  assert.deepEqual(fixture.external, ["https://example.org/mapped", "https://example.org/unmapped"]);
  await fixture.assertHealthy();
  console.log("Electron non-US digit mapping passed");
}

async function retry() {
  const appRequests = () => fixture.navigations.filter((navigation) => navigation.url === `${origin}/`);
  const fixture = await createFixture({
    "retry-interval": "soon",
    "icons-directory": 5,
    scripts: "not-an-array",
    css: { not: "an array" },
    keys: ["not", "a", "record"],
  });
  fixture.routes.set(`${origin}/`, () => Response.error());
  const window = await fixture.start({ application: false });
  await until(() => window.webContents.getURL().endsWith("/src-web/recovery.html") && appRequests().length === 1);
  await pause(750);
  // The owning recovery controller falls back to its default delay instead of retrying immediately.
  assert.equal(appRequests().length, 1);
  for (const text of [
    "Invalid retry-interval; using the default",
    'Ignoring "icons-directory": expected a non-empty path',
  ])
    assert.ok(
      fixture.logs.some((line) => line.includes(text)),
      text,
    );
  assert.equal(
    fixture.logs.some((line) => line.startsWith("CUSTOM_RAN:")),
    false,
  );
  console.log("Electron invalid retry delay and configuration shapes passed");
}

export async function customizationCheck(name) {
  await { failures, layout, retry }[name]();
}
