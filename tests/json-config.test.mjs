import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs, {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { JsonConfig } from "../src/json-config.mjs";

function configFile(t, text) {
  const dir = mkdtempSync(path.join(tmpdir(), "elecwhat-config-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "config.json");
  if (text !== undefined) writeFileSync(file, text);
  return file;
}

test("saving a new config preserves defaults across a reload", (t) => {
  const file = configFile(t);
  const config = new JsonConfig(file, { spellcheck: false });
  assert.equal(config.get("missing", "fallback"), "fallback");
  config.set("quit-on-close", true);
  const reloaded = new JsonConfig(file);
  assert.equal(reloaded.get("spellcheck"), false);
  assert.equal(reloaded.get("quit-on-close"), true);
});

test("updating JSONC preserves comments and unrelated settings", (t) => {
  const file = configFile(t, '{\n  // Keep this comment\n  "spellcheck": false,\n  "quit-on-close": false,\n}\n');
  const config = new JsonConfig(file);
  assert.equal(config.parseError, null);
  config.set("quit-on-close", true);
  assert.match(readFileSync(file, "utf8"), /\/\/ Keep this comment/);
  const reloaded = new JsonConfig(file);
  assert.equal(reloaded.get("spellcheck"), false);
  assert.equal(reloaded.get("quit-on-close"), true);
});

for (const contents of ['{"broken":', "[]", "null", '"text"', "42", "true"]) {
  test(`invalid config ${contents} uses defaults without overwriting the file`, (t) => {
    const file = configFile(t, contents);
    const config = new JsonConfig(file, { spellcheck: false });
    assert.ok(config.parseError instanceof Error);
    assert.equal(config.get("spellcheck"), false);
    assert.doesNotThrow(() => config.set("quit-on-close", true));
    assert.equal(readFileSync(file, "utf8"), contents);
  });
}

test("an unreadable config reports an error and uses defaults", (t) => {
  const file = configFile(t);
  const config = new JsonConfig(path.dirname(file), { spellcheck: false });
  assert.ok(config.parseError instanceof Error);
  assert.equal(config.get("spellcheck"), false);
});

const tmpFiles = (file) => readdirSync(path.dirname(file)).filter((name) => name.endsWith(".tmp"));

test("external edits made after construction survive a later set", (t) => {
  const file = configFile(t, '{\n  "a": 1\n}\n');
  const config = new JsonConfig(file);
  writeFileSync(file, '{\n  // added externally\n  "a": 2,\n  "b": 3\n}\n');
  assert.equal(config.set("c", 4), true);
  const text = readFileSync(file, "utf8");
  assert.match(text, /added externally/);
  assert.deepEqual(new JsonConfig(file).data, { a: 2, b: 3, c: 4 });
  assert.deepEqual(config.data, { a: 2, b: 3, c: 4 });
  assert.deepEqual(tmpFiles(file), []);
});

test("a newly malformed document is not replaced and can be updated once repaired", (t) => {
  const file = configFile(t, '{"a": 1}');
  const config = new JsonConfig(file);
  writeFileSync(file, '{"a":');
  assert.equal(config.set("b", 2), false);
  assert.equal(readFileSync(file, "utf8"), '{"a":');
  assert.ok(config.parseError instanceof Error);
  assert.equal(config.get("a"), 1);
  writeFileSync(file, '{"a": 5}');
  assert.equal(config.set("b", 2), true);
  assert.equal(config.parseError, null);
  assert.deepEqual(new JsonConfig(file).data, { a: 5, b: 2 });
});

test("an unreadable document is left alone and reported", (t) => {
  const file = configFile(t, "{}");
  const config = new JsonConfig(file);
  rmSync(file);
  mkdirSync(file);
  assert.equal(config.set("a", 1), false);
  assert.ok(config.parseError instanceof Error);
});

for (const method of ["renameSync", "writeFileSync"]) {
  test(`${method} failure keeps the previous bytes and memory`, (t) => {
    const file = configFile(t, '{"a": 1}');
    const config = new JsonConfig(file);
    t.mock.method(fs, method, () => {
      throw new Error("injected");
    });
    assert.equal(config.set("a", 2), false);
    t.mock.restoreAll();
    assert.equal(readFileSync(file, "utf8"), '{"a": 1}');
    assert.equal(config.get("a"), 1);
    assert.deepEqual(tmpFiles(file), []);
    assert.equal(config.set("a", 3), true);
    assert.equal(config.get("a"), 3);
  });
}

test("a symlink stays a symlink and the target mode is retained", (t) => {
  const file = configFile(t);
  const real = path.join(path.dirname(file), "real.json");
  writeFileSync(real, '{"a": 1}', { mode: 0o600 });
  symlinkSync("real.json", file);
  const config = new JsonConfig(file);
  assert.equal(config.set("b", 2), true);
  assert.ok(lstatSync(file).isSymbolicLink());
  assert.equal(readlinkSync(file), "real.json");
  assert.deepEqual(JSON.parse(readFileSync(real, "utf8")), { a: 1, b: 2 });
  assert.equal(statSync(real).mode & 0o777, 0o600);
  assert.deepEqual(tmpFiles(file), []);
});

test("new documents are private and an existing temporary name is never followed", (t) => {
  const file = configFile(t);
  const config = new JsonConfig(file);
  t.mock.method(crypto, "randomBytes", () => Buffer.from("aaaaaa"));
  const victim = `${file}.${process.pid}.616161616161.tmp`;
  writeFileSync(victim, "keep");
  assert.equal(config.set("a", 1), false);
  assert.equal(readFileSync(victim, "utf8"), "keep");
  assert.equal(existsSync(file), false);
  t.mock.restoreAll();
  rmSync(victim);
  assert.equal(config.set("a", 1), true);
  assert.equal(statSync(file).mode & 0o777, 0o600);
});

test("ensureFile creates a missing default object privately", (t) => {
  const file = configFile(t);
  const config = new JsonConfig(file, { a: 1 });
  assert.equal(config.ensureFile(), true);
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), { a: 1 });
  assert.equal(statSync(file).mode & 0o777, 0o600);
});

for (const contents of ['{"keep": true}', '{"broken":']) {
  test(`ensureFile leaves existing ${contents} untouched`, (t) => {
    const file = configFile(t, contents);
    const config = new JsonConfig(file, { a: 1 });
    assert.equal(config.ensureFile(), true);
    assert.equal(readFileSync(file, "utf8"), contents);
  });
}

test("ensureFile does not follow valid or dangling symlinks", (t) => {
  const file = configFile(t);
  const dir = path.dirname(file);
  writeFileSync(path.join(dir, "real.json"), '{"keep": true}');
  symlinkSync("real.json", file);
  assert.equal(new JsonConfig(file).ensureFile(), true);
  assert.equal(readlinkSync(file), "real.json");
  assert.equal(readFileSync(path.join(dir, "real.json"), "utf8"), '{"keep": true}');

  const dangling = path.join(dir, "dangling.json");
  symlinkSync("missing.json", dangling);
  assert.equal(new JsonConfig(dangling).ensureFile(), true);
  assert.equal(readlinkSync(dangling), "missing.json");
  assert.equal(existsSync(path.join(dir, "missing.json")), false);
  assert.equal(new JsonConfig(dangling).set("a", 1), false);
  assert.equal(readlinkSync(dangling), "missing.json");
});

test("ensureFile does not overwrite a document created concurrently", (t) => {
  const file = configFile(t);
  const config = new JsonConfig(file, { a: 1 });
  const open = fs.openSync;
  t.mock.method(fs, "openSync", (...args) => {
    writeFileSync(file, '{"racer": true}');
    return open(...args);
  });
  assert.equal(config.ensureFile(), true);
  assert.equal(readFileSync(file, "utf8"), '{"racer": true}');
});

test("reload adopts valid replacements and keeps the last valid snapshot otherwise", (t) => {
  const file = configFile(t, '{ "url": "https://web.whatsapp.com/a" }');
  const config = new JsonConfig(file);
  writeFileSync(`${file}.next`, '{\n  // edited elsewhere\n  "url": "https://web.whatsapp.com/b",\n}\n');
  fs.renameSync(`${file}.next`, file);
  assert.equal(config.reload(), true);
  assert.equal(config.get("url"), "https://web.whatsapp.com/b");
  for (const bad of ['{"broken":', "[]", "null", "42"]) {
    writeFileSync(file, bad);
    assert.equal(config.reload(), false);
    assert.ok(config.parseError instanceof Error);
    assert.equal(config.get("url"), "https://web.whatsapp.com/b");
    assert.equal(readFileSync(file, "utf8"), bad, "invalid user edits are never overwritten");
  }
  rmSync(file);
  assert.equal(config.reload(), false);
  assert.equal(config.get("url"), "https://web.whatsapp.com/b", "a temporarily missing file keeps settings");
  writeFileSync(file, '{ "url": "https://web.whatsapp.com/c" }');
  assert.equal(config.reload(), true);
  assert.equal(config.parseError, null);
  assert.equal(config.get("url"), "https://web.whatsapp.com/c");
});

test("reload follows a symlink to its current target and a later set keeps the link", (t) => {
  const file = configFile(t);
  const dir = path.dirname(file);
  mkdirSync(path.join(dir, "real"));
  const first = path.join(dir, "real", "first.json");
  const second = path.join(dir, "real", "second.json");
  writeFileSync(first, '{ "css": ["a{}"] }');
  writeFileSync(second, '{ "css": ["b{}"] }');
  symlinkSync(first, file);
  const config = new JsonConfig(file);
  writeFileSync(first, '{ "css": ["c{}"] }');
  config.reload();
  assert.deepEqual(config.get("css"), ["c{}"]);
  rmSync(file);
  symlinkSync(second, file);
  config.reload();
  assert.deepEqual(config.get("css"), ["b{}"]);
  assert.equal(config.set("dbus", false), true);
  assert.equal(lstatSync(file).isSymbolicLink(), true);
  assert.deepEqual(JSON.parse(readFileSync(second, "utf8")), { css: ["b{}"], dbus: false });
});
