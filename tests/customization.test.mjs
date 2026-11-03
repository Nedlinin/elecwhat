import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { Recovery } from "../src/recovery.mjs";

// Customization needs no Electron runtime; the app paths and network are replaceable per test.
const mock = { userData: "", home: "", fetch: async () => new Response("") };
globalThis.__customizationMock = mock;
const hook = registerHooks({
  resolve(specifier, context, next) {
    if (specifier === "electron") {
      return {
        shortCircuit: true,
        url: `data:text/javascript,const m=globalThis.__customizationMock;export const app={getPath:(n)=>n==="home"?m.home:m.userData},net={fetch:(u)=>m.fetch(u)},Menu={},MenuItem={},nativeImage={},session={};`,
      };
    }
    return next(specifier, context);
  },
});
const util = await import("../src/util.mjs");
hook.deregister();

const config = (data) => ({ get: (key, fallback) => (Object.hasOwn(data, key) ? data[key] : fallback) });
const fixture = () => {
  const root = mkdtempSync(path.join(tmpdir(), "elecwhat-custom-"));
  mock.userData = path.join(root, "data");
  mock.home = path.join(root, "home");
  mkdirSync(path.join(mock.userData, "user-scripts"), { recursive: true });
  mkdirSync(mock.home);
  const scripts = path.join(mock.userData, "user-scripts");
  return {
    root,
    scripts,
    cleanup: () => rmSync(root, { recursive: true, force: true }),
    write: (file, text = file) => (mkdirSync(path.dirname(file), { recursive: true }), writeFileSync(file, text)),
  };
};
const run = async (data, current = () => true) => {
  const executed = [];
  const css = [];
  const context = {
    frame: {
      executeJavaScript: async (code) => {
        if (code === "throws") throw new Error("script failure");
        executed.push(code);
      },
    },
    contents: { insertCSS: async (text) => `key-${css.push(text)}` },
    current,
  };
  await util.runUserScripts(data.scripts, context);
  if (current()) await util.insertStylesheets(data.css, context);
  return { executed, css };
};

test("pseudo-class selectors stay inline CSS; only https and file sources are URLs", () => {
  for (const css of ["a:hover { color: red }", "textarea:focus{}", "file:hover { x: y }", "div { }"])
    assert.equal(util.cssSourceUrl(css), null);
  assert.equal(util.cssSourceUrl("https://example.test/a.css").protocol, "https:");
  assert.equal(util.cssSourceUrl("file:///tmp/a.css").protocol, "file:");
  assert.equal(util.cssSourceUrl("http://example.test/a.css"), null);
});

test("inline, https and file stylesheets apply, including spaces, Unicode, percent and home shorthand", async (t) => {
  const f = fixture();
  t.after(f.cleanup);
  const name = "my sheet é 100%.css";
  f.write(path.join(f.root, name), "absolute");
  f.write(path.join(mock.home, name), "home");
  mock.fetch = async (url) => new Response(`remote ${url}`);
  const { css } = await run({
    css: [
      "a:hover { color: red }",
      pathToFileURL(path.join(f.root, name)).href,
      `file://~${pathToFileURL(path.join("/", name)).pathname}`,
      "https://example.test/x.css",
    ],
  });
  assert.deepEqual(css, ["a:hover { color: red }", "absolute", "home", "remote https://example.test/x.css"]);
});

test("a failing stylesheet does not block later stylesheets", async (t) => {
  const f = fixture();
  t.after(f.cleanup);
  mock.fetch = async (url) => {
    if (url.includes("down")) throw new Error("offline");
    return url.includes("404") ? new Response("no", { status: 404 }) : new Response("ok");
  };
  const { css } = await run({
    css: [
      "file:///missing/sheet.css",
      "file://other-host/x.css",
      "https://down.test/a.css",
      "https://404.test/a.css",
      "b:active{}",
      "https://fine.test/a.css",
    ],
  });
  assert.deepEqual(css, ["b:active{}", "ok"]);
});

test("script failures are isolated, path rules are lexical, and CSS still applies", async (t) => {
  const f = fixture();
  t.after(f.cleanup);
  const { scripts } = f;
  f.write(path.join(scripts, "ok.js"), "ok");
  f.write(path.join(scripts, "sub/nested.js"), "nested");
  f.write(path.join(scripts, "..valid.js"), "dotdot-name");
  f.write(path.join(scripts, "throws.js"), "throws");
  f.write(path.join(scripts, "empty.js"), "");
  f.write(path.join(f.root, "outside.js"), "outside");
  f.write(`${scripts}-evil/sibling.js`, "sibling");
  f.write(path.join(scripts, "readme.txt"), "text");
  mkdirSync(path.join(scripts, "dir.js"));
  symlinkSync(path.join(f.root, "outside.js"), path.join(scripts, "linked.js"));
  const { executed, css } = await run({
    scripts: [
      "${userData}/user-scripts/missing.js",
      "${userData}/user-scripts/dir.js",
      "${userData}/user-scripts/../../outside.js",
      "${userData}/user-scripts/../user-scripts-evil/sibling.js",
      `${scripts}-evil/sibling.js`,
      path.join(f.root, "outside.js"),
      scripts,
      "${userData}/user-scripts/readme.txt",
      "\0bad.js",
      "${userData}/user-scripts/throws.js",
      "${userData}/user-scripts/empty.js",
      "${userData}/user-scripts/ok.js",
      "${userData}/user-scripts/sub/nested.js",
      "${userData}/user-scripts/..valid.js",
      "${userData}/user-scripts/linked.js",
    ],
    css: ["p:first-child { margin: 0 }"],
  });
  assert.deepEqual(executed, ["ok", "nested", "dotdot-name", "outside"]);
  assert.deepEqual(css, ["p:first-child { margin: 0 }"]);
});

test("invalid scripts, css, keys and icons-directory shapes fall back and keep unrelated settings", async (t) => {
  const f = fixture();
  t.after(f.cleanup);
  f.write(path.join(f.scripts, "ok.js"), "ok");
  for (const bad of ["x.js", 5, null, {}]) {
    const { executed, css } = await run({ scripts: bad, css: bad });
    assert.deepEqual([executed, css], [[], []]);
  }
  const mixed = await run({
    scripts: [1, null, "${userData}/user-scripts/ok.js", ["x"]],
    css: [undefined, "i:hover{}", {}],
  });
  assert.deepEqual(mixed, { executed: ["ok"], css: ["i:hover{}"] });

  assert.deepEqual(util.keysRecord(config({ keys: { "C a": { whatsappAction: "X" } } })), {
    "C a": { whatsappAction: "X" },
  });
  for (const bad of [null, "text", 3, ["a"]]) assert.deepEqual(util.keysRecord(config({ keys: bad })), {});
  assert.deepEqual(util.keysRecord(config({})), {});

  const fallback = path.join(mock.userData, "user-icons");
  assert.equal(util.iconsDirectory(config({ "icons-directory": "/icons" })), "/icons");
  for (const bad of ["", "  ", 5, null, [], {}])
    assert.equal(util.iconsDirectory(config({ "icons-directory": bad })), fallback);
  assert.equal(util.iconsDirectory(config({})), fallback);
});

test("stylesheet insertion returns one owned key per inserted sheet", async () => {
  const contents = { insertCSS: async (text) => `key:${text}` };
  assert.deepEqual(await util.insertStylesheets(["a{}", 5, "b{}"], { contents, current: () => true }), [
    "key:a{}",
    "key:b{}",
  ]);
  assert.deepEqual(await util.insertStylesheets(undefined, { contents, current: () => true }), []);
});

test("customization stops when the page is no longer the current application document", async (t) => {
  const f = fixture();
  t.after(f.cleanup);
  f.write(path.join(f.scripts, "ok.js"), "ok");
  const data = { scripts: ["${userData}/user-scripts/ok.js"], css: ["a:hover{}"] };
  assert.deepEqual(await run(data, () => false), { executed: [], css: [] });
  let calls = 0;
  assert.deepEqual(await run(data, () => ++calls <= 2), { executed: ["ok"], css: [] });
});

test("invalid retry delays use the controller's default and never schedule a retry storm", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const recoveryUrl = "file:///app/recovery.html";
  const contents = Object.assign(new (await import("node:events")).EventEmitter(), {
    loads: [],
    loadURL(url) {
      this.loads.push(url);
      return Promise.resolve();
    },
    send() {},
    setZoomFactor() {},
  });
  for (const interval of [NaN, -5, 0, "100", null, Infinity, 2 ** 31]) {
    const recovery = new Recovery(contents, { configuredUrl: "https://web.whatsapp.com/", recoveryUrl, interval });
    assert.equal(recovery.interval, 15000);
    recovery.dispose();
  }
});
