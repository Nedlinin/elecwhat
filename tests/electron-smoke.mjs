import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { app } from "electron";
import { artifactDestination, writeEvidence } from "./helpers/artifacts.mjs";
import { createFixture, phone, message } from "./helpers/electron-fixture.mjs";

async function smoke() {
  try {
    // Validate the destination before creating a profile, fixtures, or evidence.
    const destination = artifactDestination(process.argv, process.env);
    const overrideCase = process.argv.includes("--fixture-user-agent-override");
    const invalidCase = process.argv.includes("--fixture-invalid-user-agent");
    const startupCase = process.argv.includes("--fixture-invalid-startup-url");
    const debugCase = process.argv.includes("--fixture-debug-path");
    const uaCase = overrideCase || invalidCase;
    const configurationCase = uaCase || startupCase || debugCase;
    if (destination && configurationCase) throw new Error("Security artifacts require the complete security suite");
    const override = overrideCase ? "Fixture Browser/1.0 Chrome/123.0.0.0" : undefined;
    const fixture = await createFixture(
      {
        ...(invalidCase
          ? { "user-agent": `Invalid\r\n${phone}${message}` }
          : override
            ? { "user-agent": override }
            : {}),
        ...(startupCase && { url: `https://foreign.test/?phone=${phone}&text=${message}` }),
      },
      { debug: debugCase },
    );
    const { securityChecks, userAgentChecks } = await import("./helpers/security-smoke.mjs");
    if (debugCase) process.chdir(fixture.profile);
    const window = await fixture.start();
    if (debugCase) {
      assert.equal(window.webContents.getURL(), pathToFileURL(path.join(app.getAppPath(), "static/debug.html")).href);
      assert.equal(await window.webContents.executeJavaScript("window.ipc.ping()"), "pong");
      await fixture.assertHealthy();
      console.log("Debug bridge from a different working directory passed");
      app.quit();
      return;
    }
    const userAgent = await userAgentChecks(fixture, window, override);
    let security;
    assert.equal(
      fixture.logs.some((line) => line.includes("Invalid user-agent override")),
      invalidCase,
    );
    assert.equal(
      fixture.logs.some((line) => line.includes("Unapproved startup URL; using the default WhatsApp page")),
      startupCase,
    );
    if (!configurationCase) {
      security = await securityChecks(fixture, window);
      // Verify accepted and rejected UA overrides with fresh profiles.
      for (const flag of [
        "--fixture-user-agent-override",
        "--fixture-invalid-user-agent",
        "--fixture-invalid-startup-url",
        "--fixture-debug-path",
      ]) {
        const child = spawn(process.execPath, [import.meta.filename, flag], {
          env: process.env,
          stdio: "inherit",
        });
        const code = await new Promise((resolve, reject) => {
          child.once("error", reject);
          child.once("exit", resolve);
        });
        assert.equal(code, 0, `Configuration fixture failed: ${flag}`);
      }
    }
    await fixture.assertHealthy();
    writeEvidence(destination, {
      passed: true,
      electron: process.versions.electron,
      chrome: process.versions.chrome,
      userAgent,
      security,
      explicitOverride: !configurationCase,
      rejectedOverride: !configurationCase,
      startupFallback: !configurationCase,
      debugPath: !configurationCase,
    });
    console.log(
      `Electron ${process.versions.electron}: ${configurationCase ? "configuration" : "security and session networking"} passed`,
    );
    app.quit();
  } catch (error) {
    console.error(error);
    app.exit(1);
  }
}

void smoke();
