import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { app } from "electron";
import { artifactDestination, writeEvidence } from "./helpers/artifacts.mjs";
import { createFixture, phone, message } from "./helpers/electron-fixture.mjs";

// Set platform switches before dynamic fixture imports can let Electron become ready.
app.commandLine.appendSwitch("ozone-platform", "x11");
app.disableHardwareAcceleration();

async function runChild(...args) {
  const flag = args.join(" ");
  const child = spawn(process.execPath, ["--ozone-platform=x11", import.meta.filename, ...args], {
    env: process.env,
    stdio: ["ignore", "inherit", "inherit", "ipc"],
  });
  let report;
  child.on("message", (message) => {
    report = message;
  });
  const code = await new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", resolve);
  });
  assert.equal(code, 0, `Fixture failed: ${flag}`);
  return { exitCode: code, ...report };
}

async function smoke() {
  try {
    // Validate the destination before creating a profile, fixtures, or evidence.
    const destination = artifactDestination(process.argv, process.env);
    if (process.argv[process.argv.indexOf("--artifacts") + 1] === "all") {
      // Each suite writes its own evidence; the complete security run also exercises customization.
      for (const suite of ["recovery", "desktop", "privacy", "live", "security"]) await runChild("--artifacts", suite);
      const read = (suite) => JSON.parse(readFileSync(path.join(destination, `${suite}.json`), "utf8"));
      const summary = {
        passed: true,
        commit: execFileSync("git", ["rev-parse", "HEAD"], { cwd: app.getAppPath(), encoding: "utf8" }).trim(),
        electron: process.versions.electron,
        features: {
          security: "passed",
          recovery: "passed",
          desktop: "passed",
          privacy: "passed",
          customization: "passed",
          liveConfiguration: "passed",
        },
        menuPolicy: read("privacy").menuPolicy,
        liveConfiguration: read("live").boundaries,
      };
      writeFileSync(path.join(destination, "summary.json"), JSON.stringify(summary, null, 2) + "\n");
      console.log(`Electron all-feature artifacts written: ${JSON.stringify(summary.features)}`);
      app.quit();
      return;
    }
    if (
      process.argv.includes("--fixture-desktop") ||
      process.argv[process.argv.indexOf("--artifacts") + 1] === "desktop"
    ) {
      const { desktopChecks } = await import("./helpers/desktop-smoke.mjs");
      writeEvidence(destination, await desktopChecks(destination), "desktop");
      console.log("Electron native settings, placement and document zoom checks passed");
      app.quit();
      return;
    }
    if (
      process.argv.includes("--fixture-privacy") ||
      process.argv[process.argv.indexOf("--artifacts") + 1] === "privacy"
    ) {
      const { privacyChecks } = await import("./helpers/privacy-smoke.mjs");
      const report = await privacyChecks();
      writeEvidence(destination, report, "privacy");
      console.log(`Electron notification privacy checks passed; menu policy: ${JSON.stringify(report.menuPolicy)}`);
      console.log(
        `Notification evidence: ${JSON.stringify({ redaction: report.redaction, mute: report.mute, click: report.click })}`,
      );
      app.quit();
      return;
    }
    if (process.argv.includes("--fixture-live") || process.argv[process.argv.indexOf("--artifacts") + 1] === "live") {
      const { liveChecks } = await import("./helpers/live-smoke.mjs");
      const report = await liveChecks(destination);
      writeEvidence(destination, report, "live");
      console.log(`Electron live configuration checks passed: ${JSON.stringify(report.steps.map(({ name }) => name))}`);
      app.quit();
      return;
    }
    const cliCase = process.argv.find((arg) => arg.startsWith("--fixture-cli="))?.split("=")[1];
    const recoveryCase =
      process.argv.includes("--fixture-recovery") ||
      process.argv[process.argv.indexOf("--artifacts") + 1] === "recovery";
    if (cliCase || recoveryCase) {
      const { cliCheck, recoveryChecks } = await import("./helpers/recovery-smoke.mjs");
      if (cliCase) {
        await cliCheck(cliCase);
        return;
      }
      const report = await recoveryChecks(destination);
      report.cli = {};
      for (const flag of ["hide", "show", "toggle", "quit", "deep-failure"]) {
        const result = await runChild(`--fixture-cli=${flag}`);
        assert.ok(Object.keys(result).length > 1, `Missing CLI observations: ${flag}`);
        report.cli[flag] = result;
      }
      writeEvidence(destination, report, "recovery");
      console.log("Electron recovery, connecting deadline, unread and CLI checks passed");
      app.quit();
      return;
    }
    const customCase = process.argv.find((arg) => arg.startsWith("--fixture-customization="))?.split("=")[1];
    if (customCase) {
      const { customizationCheck } = await import("./helpers/customization-smoke.mjs");
      await customizationCheck(customCase);
      app.quit();
      return;
    }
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
        "--fixture-recovery",
        "--fixture-desktop",
        "--fixture-privacy",
        "--fixture-live",
        "--fixture-customization=failures",
        "--fixture-customization=layout",
        "--fixture-customization=retry",
      ]) {
        await runChild(flag);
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
