import crypto from "node:crypto";
import fs from "node:fs";
import { consola } from "consola";
import { parse as parseJsonc, modify, applyEdits, printParseErrorCode } from "jsonc-parser";

const formattingOptions = { tabSize: 2, insertSpaces: true };

// Throws unless text is a JSONC object document.
function parseDocument(text) {
  const errors = [];
  const parsed = parseJsonc(text, errors, { allowTrailingComma: true });
  if (errors.length > 0) {
    const [{ error, offset }] = errors;
    throw new Error(`${printParseErrorCode(error)} at offset ${offset}`);
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Config must be a JSON object");
  }
  return parsed;
}

// Returns file text, or null when the path does not exist (a dangling symlink counts as existing).
function readDocument(file) {
  try {
    return fs.readFileSync(file, "utf-8");
  } catch (err) {
    if (err.code === "ENOENT" && !isSymlink(file)) return null;
    throw err;
  }
}

function isSymlink(file) {
  try {
    return fs.lstatSync(file).isSymbolicLink();
  } catch {
    return false;
  }
}

// Replace the resolved target atomically via an exclusively created sibling; keeps symlinks and existing modes.
function replaceFile(file, text) {
  const target = isSymlink(file) ? fs.realpathSync(file) : file;
  let mode = 0o600;
  try {
    mode = fs.statSync(target).mode & 0o777;
  } catch (err) {
    if (err.code !== "ENOENT") throw err;
  }
  const tmp = `${target}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`;
  const fd = fs.openSync(tmp, "wx", 0o600);
  try {
    try {
      fs.writeFileSync(fd, text, "utf-8");
      fs.fchmodSync(fd, mode);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmp, target);
  } catch (err) {
    try {
      fs.unlinkSync(tmp);
    } catch {
      // The temporary may already be gone.
    }
    throw err;
  }
}

export class JsonConfig {
  #filePath;
  data;
  #rawText;
  #parseError;
  #defaultText;

  constructor(filePath, defaultData = {}) {
    this.#filePath = filePath;
    this.data = {};
    this.#defaultText = JSON.stringify(defaultData, null, 2);
    this.#rawText = this.#defaultText;
    this.#parseError = null;
    this.#load(defaultData);
  }

  get file() {
    return this.#filePath;
  }

  get parseError() {
    return this.#parseError;
  }

  get(key, defaultValue) {
    return Object.hasOwn(this.data, key) ? this.data[key] : defaultValue;
  }

  // Updates the latest on-disk document. Returns true only once the new bytes replaced the file.
  set(key, value) {
    let base;
    try {
      // Re-read so edits made since construction survive; refuse to replace a document that is invalid now.
      base = readDocument(this.#filePath) ?? this.#rawText;
      parseDocument(base);
    } catch (err) {
      this.#parseError = err;
      consola.warn(`Config not saved, ${this.#filePath} is unusable:`, err.message);
      return false;
    }
    try {
      const text = applyEdits(base, modify(base, [key], value, { formattingOptions }));
      const data = parseDocument(text);
      replaceFile(this.#filePath, text);
      this.#rawText = text;
      this.data = data;
      this.#parseError = null;
      return true;
    } catch (err) {
      consola.error(`Failed to save config to ${this.#filePath}:`, err.message);
      return false;
    }
  }

  // Adopts the current on-disk document. Missing, unreadable or invalid files keep the last valid snapshot.
  reload() {
    try {
      const text = readDocument(this.#filePath);
      if (text === null) return false;
      this.data = parseDocument(text);
      this.#rawText = text;
      this.#parseError = null;
      return true;
    } catch (err) {
      this.#parseError = err;
      consola.warn(`Config not reloaded, ${this.#filePath} is unusable:`, err.message);
      return false;
    }
  }

  // Creates the default document only if nothing exists at the path; never overwrites or follows a link.
  ensureFile() {
    let fd;
    try {
      fd = fs.openSync(this.#filePath, "wx", 0o600);
    } catch (err) {
      if (err.code === "EEXIST") return true;
      consola.error(`Failed to create config ${this.#filePath}:`, err.message);
      return false;
    }
    try {
      fs.writeFileSync(fd, this.#defaultText, "utf-8");
      return true;
    } catch (err) {
      consola.error(`Failed to write config ${this.#filePath}:`, err.message);
      try {
        fs.unlinkSync(this.#filePath);
      } catch {
        // Nothing more to clean up.
      }
      return false;
    } finally {
      fs.closeSync(fd);
    }
  }

  #load(defaultData) {
    try {
      const text = readDocument(this.#filePath);
      if (text === null) {
        this.data = { ...defaultData };
        return;
      }
      this.data = parseDocument(text);
      this.#rawText = text;
    } catch (err) {
      this.#parseError = err;
      consola.warn(`Config parse error in ${this.#filePath}:`, err.message);
      this.data = { ...defaultData };
    }
  }
}
