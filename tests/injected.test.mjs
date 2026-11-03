import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import vm from "node:vm";

const source = readFileSync(new URL("../src-web/injected.js", import.meta.url), "utf-8");
const flush = () => new Promise((resolve) => setImmediate(resolve));

// Runs the whole script in a fresh context that has no WhatsApp private globals unless supplied.
async function run({ keys = {}, layout, esc = false, globals = {} } = {}) {
  const listeners = [];
  const calls = [];
  const sandbox = {
    console: { log() {}, debug() {}, warn() {}, error() {} },
    setTimeout,
    document: { getElementById: () => null },
    addEventListener: (type, listener, capture) => listeners.push({ type, listener, capture }),
    navigator: { keyboard: layout },
    window: {
      ipc: {
        stateGet: async (name) => (name === "keys" ? keys : esc),
        windowToggle: () => calls.push("toggle"),
        open: (url) => calls.push(url),
      },
    },
    ...globals,
  };
  vm.runInContext(source, vm.createContext(sandbox));
  await flush();
  const press = async (init) => {
    const event = { key: "", ctrlKey: false, shiftKey: false, altKey: false, metaKey: false, ...init };
    for (const { type, listener } of listeners) if (type === "keydown") await listener(event);
    return event;
  };
  return { listeners, calls, press, context: sandbox };
}

const open = (url) => ({ action: "IPC", method: "open", args: [url] });

test("absent or rejected keyboard layout map keeps shortcuts and Escape registration", async () => {
  const layouts = [
    undefined,
    { getLayoutMap: () => Promise.reject(new Error("blocked")) },
    {
      getLayoutMap() {
        throw new Error("sync");
      },
    },
  ];
  for (const layout of layouts) {
    const page = await run({ keys: { "C 1": open("one") }, layout, esc: true });
    assert.equal(page.listeners.length, 2);
    await page.press({ key: "1", ctrlKey: true });
    assert.deepEqual(page.calls, ["one"]);
    const escape = page.listeners.find((l) => l.capture);
    const event = { key: "Escape", preventDefault() {}, stopPropagation() {} };
    escape.listener(event);
    assert.deepEqual(page.calls, ["one", "toggle"]);
  }
});

test("a failing key lookup still registers Escape handling", async () => {
  const listeners = [];
  const toggled = [];
  const page = {
    console: { log() {}, debug() {}, warn() {}, error() {} },
    document: { getElementById: () => null },
    navigator: {},
    addEventListener: (type, listener, capture) => listeners.push({ type, capture, listener }),
    window: {
      ipc: {
        stateGet: async (name) => (name === "keys" ? Promise.reject(new Error("rejected")) : true),
        windowToggle: () => toggled.push(1),
      },
    },
  };
  vm.runInContext(source, vm.createContext(page));
  await flush();
  assert.deepEqual(
    listeners.map((l) => l.capture ?? false),
    [true],
  );
});

test("successful layout maps keep non-US digit mapping", async () => {
  const map = new Map([["Digit1", "&"]]);
  const page = await run({
    keys: { "C 1": open("mapped"), "C 2": open("unmapped") },
    layout: { getLayoutMap: async () => map },
  });
  await page.press({ key: "1", ctrlKey: true });
  assert.deepEqual(page.calls, []);
  await page.press({ key: "&", ctrlKey: true });
  await page.press({ key: "2", ctrlKey: true });
  assert.deepEqual(page.calls, ["mapped", "unmapped"]);
});

test("malformed bindings are skipped with and without a map; empty modifiers still work", async () => {
  const keys = {
    "": open("empty"),
    C: open("no-key"),
    "C ": open("blank-key"),
    "C a b": open("extra"),
    "ctrl a": open("words"),
    constructor: open("proto"),
    " F9": open("bare"),
    "CS F8": open("shifted"),
  };
  for (const layout of [undefined, { getLayoutMap: async () => new Map() }]) {
    const page = await run({ keys, layout });
    for (const init of [
      { key: "a", ctrlKey: true },
      { key: "a" },
      { key: "constructor" },
      { key: "F9" },
      { key: "F8", ctrlKey: true, shiftKey: true },
    ])
      await page.press(init);
    assert.deepEqual(page.calls, ["bare", "shifted"]);
  }
  for (const bad of [null, "text", 5, []]) {
    const page = await run({ keys: bad });
    assert.equal((await page.press({ key: "a" })).key, "a");
  }
});

test("absent WhatsApp private globals cause no ReferenceError and leave actions inert", async () => {
  const keys = {
    "A ArrowDown": { whatsappAction: "GO_TO_NEXT_CHAT" },
    "A 1": { action: "OPEN_NTH_CHAT", chatIndex: 0 },
    "C F1": open("after"),
  };
  const page = await run({ keys });
  await page.press({ key: "ArrowDown", altKey: true });
  await page.press({ key: "1", altKey: true });
  await page.press({ key: "F1", ctrlKey: true });
  assert.deepEqual(page.calls, ["after"]);
  assert.equal(vm.runInContext("typeof importDefault + typeof require", page.context), "undefinedundefined");
  vm.runInContext("ewCloseChat()", page.context);
});

test("present WhatsApp globals still receive actions", async () => {
  const actions = [];
  const opened = [];
  const chat = { __x_archive: false };
  const modules = {
    WAWebCmd: { Cmd: { openChatBottom: (c) => opened.push(c) } },
    WAWebChatCollection: { ChatCollection: { _models: [chat] } },
  };
  const page = await run({
    keys: { "A ArrowDown": { whatsappAction: "GO_TO_NEXT_CHAT" }, "A 1": { action: "OPEN_NTH_CHAT", chatIndex: 0 } },
    globals: { importDefault: () => (action) => actions.push(action), require: (name) => modules[name] },
  });
  await page.press({ key: "ArrowDown", altKey: true });
  await page.press({ key: "1", altKey: true });
  vm.runInContext("ewCloseChat()", page.context);
  assert.deepEqual(actions, ["GO_TO_NEXT_CHAT", "CLOSE_CHAT"]);
  assert.deepEqual(opened, [chat]);
});
