import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";

const hook = registerHooks({
  resolve(specifier, context, next) {
    if (specifier === "electron") {
      return { shortCircuit: true, url: "data:text/javascript,export const app={};" };
    }
    return next(specifier, context);
  },
});
const { refreshAutostart } = await import("../src/autostart.mjs");
hook.deregister();

test("refresh keeps user-edited entries and repoints only AppImage entries", (t) => {
  const saved = { XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME, APPIMAGE: process.env.APPIMAGE };
  const home = mkdtempSync(path.join(tmpdir(), "elecwhat-autostart-"));
  t.after(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(home, { recursive: true, force: true });
  });
  process.env.XDG_CONFIG_HOME = home;
  const file = path.join(home, "autostart", "elecwhat.desktop");
  mkdirSync(path.dirname(file));
  const edited = "[Desktop Entry]\nExec=env -u DISPLAY /usr/bin/elecwhat %U\n";
  writeFileSync(file, edited);

  delete process.env.APPIMAGE;
  refreshAutostart();
  assert.equal(readFileSync(file, "utf8"), edited);

  process.env.APPIMAGE = "/apps/ElecWhat-new.AppImage";
  refreshAutostart();
  assert.match(readFileSync(file, "utf8"), /^Exec=\/apps\/ElecWhat-new\.AppImage$/m);
});
