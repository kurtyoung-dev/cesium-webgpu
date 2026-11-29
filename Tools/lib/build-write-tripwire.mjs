// @purpose A preload module (`node --import`) that refuses, and records, every `node:fs` call that would write, create, rename, remove or re-time anything under one guarded directory; the guard spec of `test-s5` loads it into the key's spec processes through NODE_OPTIONS so that a spec writing under the tree's `Build/` is caught before the write lands.
// @status ACTIVE
//
// Environment:
//   CESIUM_BUILD_TRIPWIRE_ROOT  absolute path of the guarded directory (required;
//                               without it the module does nothing)
//   CESIUM_BUILD_TRIPWIRE_LOG   absolute path of a file outside the guarded
//                               directory; one JSON line is appended per refusal
//
// Every refused call fails the way its own API fails: a sync call throws, a
// callback call hands the error to its callback, a promise call rejects. The
// error carries `code: "EBUILDTRIPWIRE"`. Reads are never refused.
//
// What it cannot see: a write made by a process that is not Node (git, a
// shell, a compiler), by native code, through a file descriptor opened before
// it loaded, or through a link whose own path lies outside the guarded
// directory.

import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const TRIPWIRE_ERROR_CODE = "EBUILDTRIPWIRE";
export const TRIPWIRE_ROOT_ENV = "CESIUM_BUILD_TRIPWIRE_ROOT";
export const TRIPWIRE_LOG_ENV = "CESIUM_BUILD_TRIPWIRE_LOG";

/**
 * The `node:fs` functions that change the file system, with the indices of
 * their arguments that name a path being changed. `open` and friends are
 * handled separately, by their flags.
 */
export const TRIPWIRE_GUARDED_CALLS = Object.freeze({
  writeFile: [0],
  appendFile: [0],
  mkdir: [0],
  mkdtemp: [0],
  rm: [0],
  rmdir: [0],
  unlink: [0],
  rename: [0, 1],
  copyFile: [1],
  cp: [1],
  symlink: [1],
  link: [1],
  truncate: [0],
  utimes: [0],
  lutimes: [0],
  chmod: [0],
  lchmod: [0],
  chown: [0],
  lchown: [0],
});

const OPEN_WRITE_BITS =
  fs.constants.O_WRONLY |
  fs.constants.O_RDWR |
  fs.constants.O_CREAT |
  fs.constants.O_TRUNC |
  fs.constants.O_APPEND;

function opensForWrite(flags) {
  if (flags === undefined || flags === null) {
    return false;
  }
  if (typeof flags === "number") {
    return (flags & OPEN_WRITE_BITS) !== 0;
  }
  return /[wa+]/u.test(String(flags));
}

function toPath(candidate) {
  if (typeof candidate === "string") {
    return candidate;
  }
  if (candidate instanceof URL) {
    return fileURLToPath(candidate);
  }
  if (Buffer.isBuffer(candidate)) {
    return candidate.toString("utf8");
  }
  return undefined;
}

/**
 * @param {string} root
 * @returns {(candidate: unknown) => boolean}
 */
export function makeUnderRoot(root) {
  const fold = (text) =>
    process.platform === "win32" ? text.toLowerCase() : text;
  const guarded = fold(path.resolve(root));
  return (candidate) => {
    const file = toPath(candidate);
    if (file === undefined) {
      return false;
    }
    const resolved = fold(path.resolve(file));
    return resolved === guarded || resolved.startsWith(guarded + path.sep);
  };
}

function install(root, logFile) {
  const underRoot = makeUnderRoot(root);
  const appendLog = fs.appendFileSync;
  const refusal = (call, file) => {
    const resolved = path.resolve(toPath(file));
    if (logFile) {
      try {
        appendLog(
          logFile,
          `${JSON.stringify({ pid: process.pid, call, path: resolved, argv: process.argv.slice(1) })}\n`,
        );
      } catch {
        // The refusal itself is the guard; a log that cannot be written must
        // not turn it into a write.
      }
    }
    return Object.assign(
      new Error(
        `${TRIPWIRE_ERROR_CODE}: ${call} refused under the guarded directory ${root}: ${resolved}`,
      ),
      { code: TRIPWIRE_ERROR_CODE, path: resolved, syscall: call },
    );
  };
  const hit = (indices, args) => {
    for (const index of indices) {
      if (underRoot(args[index])) {
        return args[index];
      }
    }
    return undefined;
  };

  for (const [name, indices] of Object.entries(TRIPWIRE_GUARDED_CALLS)) {
    const syncName = `${name}Sync`;
    if (typeof fs[syncName] === "function") {
      const original = fs[syncName];
      fs[syncName] = function guardedSync(...args) {
        const target = hit(indices, args);
        if (target !== undefined) {
          throw refusal(syncName, target);
        }
        return original.apply(this, args);
      };
    }
    if (typeof fs[name] === "function") {
      const original = fs[name];
      fs[name] = function guardedCallback(...args) {
        const target = hit(indices, args);
        if (target !== undefined) {
          const callback = args.findLast((arg) => typeof arg === "function");
          const error = refusal(name, target);
          if (callback) {
            process.nextTick(callback, error);
            return undefined;
          }
          throw error;
        }
        return original.apply(this, args);
      };
    }
    if (typeof fs.promises[name] === "function") {
      const original = fs.promises[name];
      fs.promises[name] = async function guardedPromise(...args) {
        const target = hit(indices, args);
        if (target !== undefined) {
          throw refusal(`promises.${name}`, target);
        }
        return original.apply(this, args);
      };
    }
  }

  const openSync = fs.openSync;
  fs.openSync = function guardedOpenSync(file, flags, ...rest) {
    if (opensForWrite(flags) && underRoot(file)) {
      throw refusal("openSync", file);
    }
    return openSync.call(this, file, flags, ...rest);
  };
  const open = fs.open;
  fs.open = function guardedOpen(file, flags, ...rest) {
    if (
      typeof flags !== "function" &&
      opensForWrite(flags) &&
      underRoot(file)
    ) {
      const callback = rest.findLast((arg) => typeof arg === "function");
      const error = refusal("open", file);
      if (callback) {
        process.nextTick(callback, error);
        return undefined;
      }
      throw error;
    }
    return open.call(this, file, flags, ...rest);
  };
  const promisesOpen = fs.promises.open;
  fs.promises.open = async function guardedPromisesOpen(file, flags, ...rest) {
    if (opensForWrite(flags) && underRoot(file)) {
      throw refusal("promises.open", file);
    }
    return promisesOpen.call(this, file, flags, ...rest);
  };
  const createWriteStream = fs.createWriteStream;
  fs.createWriteStream = function guardedCreateWriteStream(file, ...rest) {
    if (underRoot(file)) {
      throw refusal("createWriteStream", file);
    }
    return createWriteStream.call(this, file, ...rest);
  };

  // Named ESM imports of `node:fs` and `node:fs/promises` read the patched
  // functions from here on.
  syncBuiltinESMExports();
}

const guardedRoot = process.env[TRIPWIRE_ROOT_ENV];
if (guardedRoot) {
  if (!path.isAbsolute(guardedRoot)) {
    throw new Error(
      `${TRIPWIRE_ROOT_ENV} must be an absolute path, got ${JSON.stringify(guardedRoot)}`,
    );
  }
  install(guardedRoot, process.env[TRIPWIRE_LOG_ENV]);
}
