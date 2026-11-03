import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";

const root = new URL("../", import.meta.url).pathname;
const required = ["static/app.png", "static/app-512.png", "build/icon.icns"];
const pngSignature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

// Returns a description of why a binary asset is unusable, or null when it is a real PNG/ICNS file.
function assetProblem(file, data) {
  if (data.subarray(0, 200).toString("latin1").includes("git-lfs.github.com/spec")) return "Git LFS pointer text";
  if (file.endsWith(".png")) {
    return data.subarray(0, 8).equals(pngSignature) ? null : "missing PNG signature";
  }
  if (data.subarray(0, 4).toString("latin1") !== "icns") return "missing ICNS signature";
  return data.length >= 8 && data.readUInt32BE(4) === data.length ? null : "ICNS length does not match file size";
}

function assets() {
  const found = new Set(required);
  for (const directory of ["static", "build"]) {
    for (const name of readdirSync(path.join(root, directory))) {
      if (/\.(png|icns)$/.test(name)) found.add(`${directory}/${name}`);
    }
  }
  return [...found].sort();
}

test("required PNG and ICNS assets are hydrated binaries, not Git LFS pointers", () => {
  for (const file of assets()) {
    assert.equal(assetProblem(file, readFileSync(path.join(root, file))), null, file);
  }
});

test("asset validation rejects LFS pointer text and malformed files", () => {
  const pointer = Buffer.from("version https://git-lfs.github.com/spec/v1\noid sha256:abc\nsize 12\n");
  assert.equal(assetProblem("a.png", pointer), "Git LFS pointer text");
  assert.equal(assetProblem("a.icns", pointer), "Git LFS pointer text");
  assert.equal(assetProblem("a.png", Buffer.from("plain text")), "missing PNG signature");
  assert.equal(assetProblem("a.icns", Buffer.from("plain text")), "missing ICNS signature");
  const icns = Buffer.alloc(16);
  icns.write("icns");
  icns.writeUInt32BE(15, 4);
  assert.equal(assetProblem("a.icns", icns), "ICNS length does not match file size");
  icns.writeUInt32BE(16, 4);
  assert.equal(assetProblem("a.icns", icns), null);
  assert.equal(assetProblem("a.png", Buffer.concat([pngSignature, Buffer.alloc(4)])), null);
});
