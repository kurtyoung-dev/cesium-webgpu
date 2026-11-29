// @purpose Pins that no spec of `test-s5` writes, creates, renames, removes or re-times anything under the tree's `Build/`: the key's other spec files run in one child `node --test` with the build-write tripwire preloaded (NODE_OPTIONS), every refused write is recorded, and `Build/` must read the same before and after (absent stays absent); a control table shows the tripwire refuses each write spelling it claims to, and that each spelling really writes without it.
// @status ACTIVE
//
// Run: node --test Tools/visual-regression/s5-build-untouched.spec.mjs
//
// Why: `node --test` runs the key's spec files side by side, and some of them
// read the real build source map. A spec that stages a fixture under `Build/`
// is read by the others mid-run, and a run killed between the write and the
// restore leaves the fixture behind as the build's own.
//
// What it cannot see: a write by a process that is not Node (git, a shell),
// by native code, or through a link whose own path lies outside `Build/`; the
// before/after comparison of `Build/` still sees such a write if it leaves a
// change behind, but not one that is made and undone within the run.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  TRIPWIRE_ERROR_CODE,
  TRIPWIRE_LOG_ENV,
  TRIPWIRE_ROOT_ENV,
} from "../lib/build-write-tripwire.mjs";
import { withLaneTmp } from "../lib/lane-tmp.mjs";

const repositoryRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../..",
);
const KEY = "test-s5";
const SELF = "Tools/visual-regression/s5-build-untouched.spec.mjs";
const TRIPWIRE = path.join(
  repositoryRoot,
  "Tools/lib/build-write-tripwire.mjs",
);
const BUILD = path.join(repositoryRoot, "Build");

function keySpecFiles() {
  const scripts = JSON.parse(
    fs.readFileSync(path.join(repositoryRoot, "package.json"), "utf8"),
  ).scripts;
  return (scripts?.[KEY] ?? "")
    .split(/\s+/u)
    .filter((token) => token.endsWith(".spec.mjs"));
}

/**
 * Every entry under `root` (links not followed) with its type, size,
 * modification time and, for files, a content hash; `null` when `root` is
 * absent.
 */
function snapshotTree(root) {
  let rootStats;
  try {
    rootStats = fs.lstatSync(root);
  } catch {
    return null;
  }
  const entries = [{ path: ".", type: "dir", mtimeMs: rootStats.mtimeMs }];
  const walk = (directory) => {
    for (const name of fs.readdirSync(directory).sort()) {
      const absolute = path.join(directory, name);
      const stats = fs.lstatSync(absolute);
      const relative = path.relative(root, absolute).replaceAll("\\", "/");
      if (stats.isDirectory()) {
        entries.push({ path: relative, type: "dir", mtimeMs: stats.mtimeMs });
        walk(absolute);
      } else {
        entries.push({
          path: relative,
          type: stats.isSymbolicLink() ? "link" : "file",
          size: stats.size,
          mtimeMs: stats.mtimeMs,
          sha256: stats.isFile()
            ? createHash("sha256")
                .update(fs.readFileSync(absolute))
                .digest("hex")
            : null,
        });
      }
    }
  };
  walk(root);
  return entries;
}

/** The environment of a child that loads the tripwire over `root`. */
function tripwireEnv(root, logFile) {
  const env = { ...process.env };
  // A nested `node --test` that inherits the parent runner's context reports
  // to it instead of running as a runner of its own.
  delete env.NODE_TEST_CONTEXT;
  env.NODE_OPTIONS =
    `${env.NODE_OPTIONS ?? ""} --import=${pathToFileURL(TRIPWIRE).href}`.trim();
  env[TRIPWIRE_ROOT_ENV] = root;
  env[TRIPWIRE_LOG_ENV] = logFile;
  return env;
}

function readLog(logFile) {
  if (!fs.existsSync(logFile)) {
    return [];
  }
  return fs
    .readFileSync(logFile, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

// The write spellings the tripwire is claimed to refuse. Each body runs with
// `T` (the guarded root, seeded with the files below) and `O` (a directory
// outside it) in scope, and must change `T` when no tripwire is loaded.
const SEED_FILES = Object.freeze([
  "CesiumUnminified/index.js.map",
  "rm.txt",
  "unlink.txt",
  "move-out.txt",
  "truncate.txt",
  "retime.txt",
  "promises-rm.txt",
]);
const WRITE_SPELLINGS = Object.freeze([
  [
    "fs.writeFileSync over the source map",
    `fs.writeFileSync(path.join(T, "CesiumUnminified", "index.js.map"), "fixture");`,
  ],
  [
    "named writeFileSync import",
    `writeFileSync(path.join(T, "named.txt"), "x");`,
  ],
  [
    "fs.appendFileSync",
    `fs.appendFileSync(path.join(T, "appended.txt"), "x");`,
  ],
  [
    "fs.mkdirSync recursive",
    `fs.mkdirSync(path.join(T, "a", "b"), { recursive: true });`,
  ],
  ["fs.mkdtempSync", `fs.mkdtempSync(path.join(T, "tmp-"));`],
  ["fs.rmSync", `fs.rmSync(path.join(T, "rm.txt"));`],
  ["fs.unlinkSync", `fs.unlinkSync(path.join(T, "unlink.txt"));`],
  [
    "fs.renameSync into the root",
    `fs.writeFileSync(path.join(O, "in.txt"), "x"); fs.renameSync(path.join(O, "in.txt"), path.join(T, "moved-in.txt"));`,
  ],
  [
    "fs.renameSync out of the root",
    `fs.renameSync(path.join(T, "move-out.txt"), path.join(O, "moved-out.txt"));`,
  ],
  [
    "fs.copyFileSync into the root",
    `fs.writeFileSync(path.join(O, "copy.txt"), "x"); fs.copyFileSync(path.join(O, "copy.txt"), path.join(T, "copied.txt"));`,
  ],
  [
    "fs.cpSync into the root",
    `fs.mkdirSync(path.join(O, "tree"), { recursive: true }); fs.writeFileSync(path.join(O, "tree", "f.txt"), "x"); fs.cpSync(path.join(O, "tree"), path.join(T, "tree"), { recursive: true });`,
  ],
  ["fs.truncateSync", `fs.truncateSync(path.join(T, "truncate.txt"), 0);`],
  [
    "fs.utimesSync (re-time only)",
    `fs.utimesSync(path.join(T, "retime.txt"), new Date(0), new Date(0));`,
  ],
  [
    "fs.openSync for writing",
    `fs.closeSync(fs.openSync(path.join(T, "opened.txt"), "w"));`,
  ],
  [
    "fs.createWriteStream",
    `await new Promise((resolve, reject) => { const s = fs.createWriteStream(path.join(T, "stream.txt")); s.on("error", reject); s.end("x", resolve); });`,
  ],
  [
    "callback fs.writeFile",
    `await new Promise((resolve, reject) => fs.writeFile(path.join(T, "callback.txt"), "x", (e) => (e ? reject(e) : resolve())));`,
  ],
  [
    "named fs/promises writeFile import",
    `await writeFilePromise(path.join(T, "promise.txt"), "x");`,
  ],
  [
    "fs.promises.mkdir",
    `await fs.promises.mkdir(path.join(T, "promise-dir"));`,
  ],
  ["fs.promises.rm", `await fs.promises.rm(path.join(T, "promises-rm.txt"));`],
  [
    "a child node process",
    `execFileSync(process.execPath, ["-e", "require('fs').writeFileSync(process.argv[1], 'x')", path.join(T, "child.txt")], { stdio: "ignore" });`,
  ],
]);

function fixtureSource() {
  const cases = WRITE_SPELLINGS.map(
    ([label, body]) => `  [${JSON.stringify(label)}, async () => { ${body} }],`,
  ).join("\n");
  return `import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs, { writeFileSync } from "node:fs";
import { writeFile as writeFilePromise } from "node:fs/promises";
import path from "node:path";
const [T, O, seedList] = process.argv.slice(2);
const seeds = JSON.parse(seedList);
const snapshot = () => {
  const out = [];
  const walk = (d) => {
    for (const name of fs.readdirSync(d).sort()) {
      const a = path.join(d, name);
      const s = fs.lstatSync(a);
      out.push([path.relative(T, a), s.isDirectory() ? "d" : s.size, s.mtimeMs, s.isFile() ? createHash("sha256").update(fs.readFileSync(a)).digest("hex") : ""]);
      if (s.isDirectory()) walk(a);
    }
  };
  walk(T);
  return JSON.stringify(out);
};
const cases = [
${cases}
];
const results = [];
for (const [label, run] of cases) {
  const before = snapshot();
  let code = null;
  try {
    await run();
  } catch (error) {
    code = error?.code ?? String(error?.status ?? error);
  }
  results.push({ label, code, changed: snapshot() !== before });
}
process.stdout.write(JSON.stringify({ pid: process.pid, seeds: seeds.length, results }));
`;
}

function seedRoot(root) {
  for (const relative of SEED_FILES) {
    const file = path.join(root, relative);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `seed ${relative}\n`);
  }
}

function runFixture(directory, { tripwire }) {
  const fixture = path.join(directory, "fixture.mjs");
  fs.writeFileSync(fixture, fixtureSource());
  const guarded = path.join(directory, "Build");
  const outside = path.join(directory, "outside");
  const logFile = path.join(directory, "tripwire.jsonl");
  seedRoot(guarded);
  fs.mkdirSync(outside, { recursive: true });
  const env = tripwire ? tripwireEnv(guarded, logFile) : { ...process.env };
  if (!tripwire) {
    delete env[TRIPWIRE_ROOT_ENV];
  }
  const args = [fixture, guarded, outside, JSON.stringify(SEED_FILES)];
  const run = spawnSync(process.execPath, args, {
    cwd: directory,
    env,
    encoding: "utf8",
  });
  assert.equal(run.status, 0, run.stderr);
  return { ...JSON.parse(run.stdout), log: readLog(logFile) };
}

test("the guard is homed in the key it guards, and the key has other specs for it to run", () => {
  const specs = keySpecFiles();
  assert.ok(specs.includes(SELF), `${KEY} must run ${SELF}`);
  const others = specs.filter((file) => file !== SELF);
  assert.ok(
    others.includes(
      "Tools/visual-regression/c12-29-s5-multiview-source-preflight.spec.mjs",
    ),
  );
  for (const file of others) {
    assert.ok(fs.existsSync(path.join(repositoryRoot, file)), file);
  }
});

test("control: every write spelling in the table really changes a directory when no tripwire is loaded", () =>
  withLaneTmp("s5-build-untouched-bare-", (directory) => {
    const { results } = runFixture(directory, { tripwire: false });
    assert.deepEqual(
      results.map((result) => result.label),
      WRITE_SPELLINGS.map(([label]) => label),
    );
    const inert = results.filter(
      (result) => result.changed !== true || result.code !== null,
    );
    assert.deepEqual(inert, [], "each spelling must be a real write");
  }));

test("the tripwire refuses and records every write spelling in the table, and the guarded directory is left as it was", () =>
  withLaneTmp("s5-build-untouched-armed-", (directory) => {
    const { pid, results, log } = runFixture(directory, { tripwire: true });
    assert.equal(results.length, WRITE_SPELLINGS.length);
    for (const result of results) {
      assert.equal(result.changed, false, `${result.label}: the root changed`);
      if (result.label === "a child node process") {
        assert.notEqual(result.code, null, `${result.label}: not refused`);
        assert.ok(
          log.some((entry) => entry.pid !== pid),
          "the child process's refusal is recorded",
        );
      } else {
        assert.equal(
          result.code,
          TRIPWIRE_ERROR_CODE,
          `${result.label}: not refused by the tripwire`,
        );
      }
    }
    assert.ok(log.length >= WRITE_SPELLINGS.length, "every refusal is logged");
    const guarded = path.resolve(directory, "Build").toLowerCase();
    assert.ok(
      log.every((entry) => entry.path.toLowerCase().startsWith(guarded)),
    );
  }));

test("control: the tripwire leaves writes outside the guarded directory alone", () =>
  withLaneTmp("s5-build-untouched-outside-", (directory) => {
    const logFile = path.join(directory, "tripwire.jsonl");
    const target = path.join(directory, "outside", "file.txt");
    const run = spawnSync(
      process.execPath,
      [
        "-e",
        "const fs=require('fs');fs.mkdirSync(require('path').dirname(process.argv[1]),{recursive:true});fs.writeFileSync(process.argv[1],'x')",
        target,
      ],
      {
        env: tripwireEnv(path.join(directory, "Build"), logFile),
        encoding: "utf8",
      },
    );
    assert.equal(run.status, 0, run.stderr);
    assert.equal(fs.readFileSync(target, "utf8"), "x");
    assert.deepEqual(readLog(logFile), []);
  }));

test("no spec of test-s5 writes under Build/: none is refused by the tripwire, and Build/ reads the same before and after the key's specs run", () =>
  withLaneTmp("s5-build-untouched-key-", (directory) => {
    const others = keySpecFiles().filter((file) => file !== SELF);
    const logFile = path.join(directory, "tripwire.jsonl");
    const before = snapshotTree(BUILD);
    const run = spawnSync(
      process.execPath,
      ["--test", "--test-reporter=tap", ...others],
      {
        cwd: repositoryRoot,
        env: tripwireEnv(BUILD, logFile),
        encoding: "utf8",
        maxBuffer: 256 * 1024 * 1024,
      },
    );
    const after = snapshotTree(BUILD);
    const summary = `${run.stdout ?? ""}`
      .split(/\r?\n/u)
      .filter((line) => /^# (tests|pass|fail|skipped)/u.test(line))
      .join(", ");
    const context = `child exit ${run.status} (${summary}); the key's own run decides its pass or fail`;
    assert.equal(run.error, undefined, String(run.error));
    assert.deepEqual(
      readLog(logFile),
      [],
      `a spec of ${KEY} tried to write under Build/; ${context}`,
    );
    assert.deepEqual(
      after,
      before,
      `Build/ changed while the specs of ${KEY} ran; ${context}`,
    );
  }));
