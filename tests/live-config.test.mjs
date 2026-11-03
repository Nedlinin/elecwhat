import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { JsonConfig } from "../src/json-config.mjs";
import { liveConfig, pageSettings, watchConfig } from "../src/live-config.mjs";

const chrome = "140.0.1.2";
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const flush = () => new Promise((resolve) => setImmediate(resolve));

function setup(t, initial = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), "elecwhat-live-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "config.json");
  const save = (data) => {
    // Atomic replacement, as editors and JsonConfig do.
    writeFileSync(`${file}.tmp`, typeof data === "string" ? data : JSON.stringify(data));
    renameSync(`${file}.tmp`, file);
  };
  save(initial);
  const config = new JsonConfig(file);
  const applied = [],
    commits = [],
    restored = [],
    prompts = [],
    published = [];
  const answers = [];
  const live = liveConfig({
    config,
    page: pageSettings(config, chrome),
    settings: () => pageSettings(config, chrome),
    apply: (keys) => applied.push(keys),
    prompt: () =>
      new Promise((resolve) => {
        prompts.push(resolve);
        if (answers.length) resolve(answers.shift());
      }),
    commit: (next, previous, force) => commits.push({ next, previous, force }),
    restore: (current) => restored.push(current),
    pending: (visible) => published.push(visible),
  });
  return { dir, file, save, config, live, applied, commits, restored, prompts, published, answers };
}

test("safe changes apply live once; comments, formatting and own writes apply and prompt nothing", async (t) => {
  const s = setup(t, { "mute-notifications": false, keys: {} });
  s.save({ "mute-notifications": true, keys: { "C 1": { whatsappAction: "X" } }, "show-at-startup": false });
  assert.deepEqual(s.live.refresh(), ["mute-notifications", "keys", "show-at-startup"]);
  assert.deepEqual(s.applied, [["mute-notifications", "keys"]], "next-launch settings are not applied live");
  s.save(
    '{\n  // comment only\n  "mute-notifications": true, "keys": { "C 1": { "whatsappAction": "X" } },\n "show-at-startup": false }',
  );
  assert.deepEqual(s.live.refresh(), []);
  assert.equal(s.config.set("css", ["a{}"]), true);
  s.live.refresh();
  s.live.refresh();
  assert.deepEqual(s.applied.at(-1), ["css"], "a native save is diffed once through the same owner");
  assert.equal(s.applied.length, 2);
  await flush();
  assert.equal(s.prompts.length, 0);
  assert.deepEqual(s.published, []);
});

test("a native merged save reports the external edits it adopted", (t) => {
  const s = setup(t, { "retry-interval": 1000 });
  s.save({ "retry-interval": 2000, "notification-prefix": "x" });
  // The watcher has not run yet; set() rereads and commits the external edits with its own key.
  assert.equal(s.config.set("quit-on-close", true), true);
  s.live.refresh();
  assert.deepEqual(s.applied, [["retry-interval", "notification-prefix", "quit-on-close"]]);
});

test("invalid, non-object and missing files keep the last valid snapshot and recover", async (t) => {
  const s = setup(t, { css: ["a{}"] });
  for (const bad of ["{ broken", "[]", '"text"']) {
    s.save(bad);
    assert.deepEqual(s.live.refresh(), []);
  }
  rmSync(s.file);
  assert.deepEqual(s.live.refresh(), []);
  assert.deepEqual(s.config.get("css"), ["a{}"]);
  s.save({ css: ["b{}"] });
  assert.deepEqual(s.live.refresh(), ["css"]);
  assert.deepEqual(s.applied, [["css"]]);
});

test("page changes prompt once, Later keeps the page, edits during a prompt coalesce, revert cancels", async (t) => {
  const s = setup(t, {});
  const original = s.live.page;
  s.save({ "user-agent": "Agent/1" });
  s.live.refresh();
  await flush();
  assert.equal(s.prompts.length, 1);
  assert.equal(s.live.pending, true);
  // Newer edits while the prompt is open do not stack prompts.
  s.save({ "user-agent": "Agent/2" });
  s.live.refresh();
  s.save({ "user-agent": "Agent/2", url: "https://web.whatsapp.com/next" });
  s.live.refresh();
  await flush();
  assert.equal(s.prompts.length, 1);
  s.prompts[0](false);
  await flush();
  assert.equal(s.prompts.length, 2, "one follow-up prompt for the latest coalesced state");
  s.prompts[1](false);
  await flush();
  assert.equal(s.live.page, original, "Later leaves the loaded page settings alone");
  assert.deepEqual(s.commits, []);
  // Unrelated and comment-only edits do not prompt again for the declined state.
  s.save('{ "user-agent": "Agent/2", "url": "https://web.whatsapp.com/next", /* note */ "css": [] }');
  s.live.refresh();
  await flush();
  assert.equal(s.prompts.length, 2);
  // Reverting the pending change cancels it.
  s.save({ css: [] });
  s.live.refresh();
  assert.equal(s.live.pending, false);
  assert.deepEqual(s.published, [true, false]);
  s.save({ scripts: ["${userData}/user-scripts/a.js"] });
  s.live.refresh();
  await flush();
  assert.equal(s.prompts.length, 3, "a new change after a revert prompts again");
});

test("an accepted reload commits the latest valid desired state exactly once", async (t) => {
  const s = setup(t, {});
  s.save({ "user-agent": "Agent/1" });
  s.live.refresh();
  s.save({ "user-agent": "Agent/2", url: "https://foreign.test/" });
  s.live.refresh();
  await flush();
  s.prompts[0](true);
  await flush();
  assert.equal(s.commits.length, 1);
  assert.equal(s.commits[0].next.userAgent, "Agent/2");
  assert.equal(s.commits[0].next.url, "https://web.whatsapp.com/", "unapproved URLs stay on the canonical origin");
  assert.equal(
    s.commits[0].previous.userAgent,
    pageSettings(new JsonConfig(path.join(s.dir, "none")), chrome).userAgent,
  );
  assert.equal(s.live.pending, true, "settled only when a fresh document commits");
  // Unrelated saves during the approved navigation do not prompt again.
  s.save({ "user-agent": "Agent/2", url: "https://foreign.test/", css: [] });
  s.live.refresh();
  await flush();
  assert.equal(s.prompts.length, 1);
  s.live.committed();
  assert.equal(s.live.page, s.commits[0].next);
  assert.equal(s.live.pending, false);
  assert.equal(s.prompts.length, 1);
});

test("an approved navigation that keeps the old document leaves its settings pending", async (t) => {
  const s = setup(t, {});
  const original = s.live.page;
  s.save({ scripts: ["${userData}/user-scripts/x.js"] });
  s.live.refresh();
  await flush();
  s.prompts[0](true);
  await flush();
  assert.equal(s.commits.length, 1);
  // e.g. a 204 response or a canceled unload.
  s.live.retained();
  assert.equal(s.live.page, original, "the retained document keeps its scripts");
  assert.deepEqual(s.restored, [original], "navigation policy returns to the committed page");
  assert.equal(s.live.pending, true);
  assert.deepEqual(s.published, [true]);
  // A later commit is not attributed to the abandoned approval; unrelated edits do not re-prompt.
  s.live.committed();
  assert.equal(s.live.page, original);
  s.save({ scripts: ["${userData}/user-scripts/x.js"], css: [] });
  s.live.refresh();
  await flush();
  assert.equal(s.prompts.length, 1);
  // The functional Reload applies it later.
  s.live.reload();
  assert.equal(s.commits.length, 2);
  s.live.committed();
  assert.deepEqual(s.live.page.scripts, ["${userData}/user-scripts/x.js"]);
  assert.equal(s.live.pending, false);
  assert.deepEqual(s.published, [true, false]);
});

test("edits during an approved navigation prompt again once it commits", async (t) => {
  const s = setup(t, {});
  s.save({ "user-agent": "Agent/1" });
  s.live.refresh();
  await flush();
  s.prompts[0](true);
  await flush();
  s.save({ "user-agent": "Agent/3" });
  s.live.refresh();
  await flush();
  assert.equal(s.prompts.length, 2, "a newer change while navigating is its own decision");
  s.prompts[1](false);
  await flush();
  s.live.committed();
  await flush();
  assert.equal(s.live.page.userAgent, "Agent/1");
  assert.equal(s.live.pending, true);
  assert.equal(s.prompts.length, 2, "the declined newer state is not prompted again");
});

test("an aborted approval keeps a newer Later decision", async (t) => {
  const s = setup(t, {});
  const original = s.live.page;
  s.save({ "user-agent": "Agent/A" });
  s.live.refresh();
  await flush();
  s.prompts[0](true);
  await flush();
  s.save({ "user-agent": "Agent/B" });
  s.live.refresh();
  await flush();
  s.prompts[1](false);
  await flush();
  // Navigation A aborts; the old document stays.
  s.live.retained();
  assert.equal(s.live.page, original);
  assert.equal(s.live.pending, true);
  s.save({ "user-agent": "Agent/B", css: ["a{}"] });
  s.live.refresh();
  await flush();
  assert.deepEqual(s.applied.at(-1), ["css"]);
  assert.equal(s.prompts.length, 2, "the declined newer state is not prompted again");
  s.live.reload();
  assert.equal(s.commits.at(-1).next.userAgent, "Agent/B");
});

test("a menu reload while the prompt is open settles it without a second reload", async (t) => {
  const s = setup(t, {});
  s.save({ scripts: [] });
  s.live.refresh();
  s.save({ scripts: ["${userData}/user-scripts/x.js"] });
  s.live.refresh();
  await flush();
  s.live.reload(true);
  assert.deepEqual(
    s.commits.map(({ next, force }) => [next.scripts, force]),
    [[["${userData}/user-scripts/x.js"], true]],
  );
  s.prompts[0](true);
  await flush();
  assert.equal(s.commits.length, 1);
  s.live.committed();
  // An invalid user-agent resolves to the current default and therefore needs no reload.
  s.save({ scripts: ["${userData}/user-scripts/x.js"], "user-agent": "bad\nagent" });
  s.live.refresh();
  await flush();
  assert.equal(s.live.pending, false);
  assert.equal(s.prompts.length, 1);
});

test("the watcher coalesces atomic saves, follows symlink targets and closes all handles", async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "elecwhat-watch-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "config.json");
  writeFileSync(file, "{}");
  const handles = () => process.getActiveResourcesInfo().filter((name) => name === "FSEventWrap").length;
  const baseline = handles();
  let changes = 0;
  const watcher = watchConfig(file, () => changes++, 20);
  const settle = async (expected) => {
    for (let i = 0; i < 100 && changes < expected; i++) await pause(10);
    await pause(60);
  };
  for (let i = 0; i < 3; i++) {
    writeFileSync(`${file}.tmp`, `{"n": ${i}}`);
    renameSync(`${file}.tmp`, file);
  }
  await settle(1);
  assert.equal(changes, 1, "a burst of saves is one refresh");
  writeFileSync(path.join(dir, "unrelated.json"), "{}");
  await pause(80);
  assert.equal(changes, 1, "other files in the directory are ignored");

  mkdirSync(path.join(dir, "a"));
  mkdirSync(path.join(dir, "b"));
  writeFileSync(path.join(dir, "a", "real.json"), "{}");
  writeFileSync(path.join(dir, "b", "real.json"), "{}");
  rmSync(file);
  symlinkSync(path.join(dir, "a", "real.json"), file);
  await settle(2);
  writeFileSync(path.join(dir, "a", "real.json"), '{"a": 1}');
  await settle(3);
  assert.equal(changes, 3, "edits to the symlink target are observed");
  rmSync(file);
  symlinkSync(path.join(dir, "b", "real.json"), file);
  await settle(4);
  writeFileSync(path.join(dir, "a", "real.json"), '{"a": 2}');
  await pause(80);
  assert.equal(changes, 4, "a former target is no longer watched");
  writeFileSync(path.join(dir, "b", "real.json"), '{"b": 1}');
  await settle(5);
  assert.equal(changes, 5);
  assert.equal(handles(), baseline + 2);
  watcher.close();
  // libuv releases closed handles on the next loop turn.
  await pause(20);
  assert.equal(handles(), baseline);
  writeFileSync(file, '{"closed": true}');
  await pause(80);
  assert.equal(changes, 5);
});
