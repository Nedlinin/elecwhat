import { isAbsolute, join } from "node:path";
import { statSync, writeFileSync } from "node:fs";

export function artifactDestination(args, environment) {
  const index = args.indexOf("--artifacts");
  if (index === -1) return null;
  if (!["security", "recovery", "desktop", "privacy", "live", "all"].includes(args[index + 1]))
    throw new Error("Unknown artifact suite");
  const directory = environment.XPIPE_ARTIFACTS;
  if (!directory || !isAbsolute(directory) || !statSync(directory).isDirectory()) {
    throw new Error("XPIPE_ARTIFACTS must name an absolute existing directory");
  }
  return directory;
}

export function writeEvidence(directory, report, suite = "security") {
  if (directory) writeFileSync(join(directory, `${suite}.json`), JSON.stringify(report, null, 2) + "\n");
}
