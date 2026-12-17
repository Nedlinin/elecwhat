import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { parse } from "jsonc-parser";

test("README configuration example is valid JSONC with implemented setting names and types", () => {
  const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8");
  const blocks = [...readme.matchAll(/^```jsonc\n([\s\S]*?)^```/gm)];
  assert.equal(blocks.length, 1, "expected one configuration example");
  const errors = [];
  const config = parse(blocks[0][1], errors, { allowTrailingComma: true });
  assert.deepEqual(errors, [], "README example must parse with the configuration parser");

  const types = {
    "log-level": "string",
    "notification-prefix": "string",
    url: "string",
    "retry-interval": "number",
    "register-url-scheme": "boolean",
    "hide-notification-previews": "boolean",
    "mute-notifications": "boolean",
    "quit-on-close": "boolean",
    "show-at-startup": "boolean",
    "close-chat-on-hide": "boolean",
    dbus: "boolean",
    "refresh-autostart": "boolean",
    "menu-bar": "boolean",
    "menu-bar-auto-hide": "boolean",
    keys: "object",
    "esc-toggle-window": "boolean",
    css: "array",
    spellcheck: "boolean",
    "spellcheck-languages": "array",
    "user-agent": "string",
    "open-dev-tools": "boolean",
    scripts: "array",
    "icons-directory": "string",
  };
  assert.deepEqual(Object.keys(config).sort(), Object.keys(types).sort());
  for (const [key, type] of Object.entries(types)) {
    assert.equal(Array.isArray(config[key]) ? "array" : typeof config[key], type, key);
  }
  for (const key of ["css", "scripts", "spellcheck-languages"]) {
    assert.ok(
      config[key].every((entry) => typeof entry === "string"),
      key,
    );
  }
  assert.deepEqual(config.keys, { "C ArrowDown": { whatsappAction: "GO_TO_NEXT_CHAT" } });
  assert.equal(config.url, "https://web.whatsapp.com/");
  assert.equal(config["retry-interval"], 15000);
  assert.equal(config["register-url-scheme"], true);
  assert.equal(config["hide-notification-previews"], false);
  assert.equal(config["mute-notifications"], false);
  assert.deepEqual(config.scripts, ["${userData}/user-scripts/myscript.js"]);
});
