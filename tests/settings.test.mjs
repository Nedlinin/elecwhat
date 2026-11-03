import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, readFileSync, writeFileSync, symlinkSync, lstatSync, statSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { JsonConfig } from "../src/json-config.mjs";
import { nativeSettings } from "../src/native-settings.mjs";

test("shared native actions open only config.file and preserve valid, malformed and dangling files", async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "settings-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "config.json");
  const opened = [],
    errors = [],
    messages = [];
  let reset = 0,
    openError = "";
  const make = (config) =>
    nativeSettings({
      config,
      shell: {
        openPath: async (target) => {
          opened.push(target);
          return openError;
        },
      },
      dialog: {
        showErrorBox: (...args) => errors.push(args),
        showMessageBox: async (options) => messages.push(options),
      },
      reset: () => reset++,
    });
  const items = make(new JsonConfig(file));
  await items()[0].click("/untrusted/path");
  assert.deepEqual(opened, [file]);
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), {});
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.match(messages[0].message, /file edits.*restarting.*Native.*immediately/s);
  for (const text of ['{ "key": true }', "{ broken edit"]) {
    writeFileSync(file, text);
    await items()[0].click();
    assert.equal(readFileSync(file, "utf8"), text);
  }
  rmSync(file);
  symlinkSync(path.join(dir, "missing-target"), file);
  openError = "Native open failed";
  await items()[0].click();
  assert.equal(lstatSync(file).isSymbolicLink(), true);
  assert.match(errors.at(-1)[1], /Native open failed/);
  assert.equal(opened.at(-1), file);
  items()[1].click();
  assert.equal(reset, 1);
  await items()[2].click();
  const before = opened.length;
  await make(new JsonConfig(path.join(dir, "absent", "config.json")))()[0].click();
  assert.equal(opened.length, before);
  assert.match(errors.at(-1)[1], /Could not create/);
  const throwing = nativeSettings({
    config: new JsonConfig(file),
    shell: {
      openPath: async () => {
        throw Error("rejected");
      },
    },
    dialog: { showErrorBox: (...args) => errors.push(args) },
    reset: () => {
      throw Error("reset failed");
    },
  });
  await throwing()[0].click();
  assert.match(errors.at(-1)[1], /rejected/);
  throwing()[1].click();
  assert.match(errors.at(-1)[1], /reset failed/);
});
