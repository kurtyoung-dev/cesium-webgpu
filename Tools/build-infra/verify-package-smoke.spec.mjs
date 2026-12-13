// Contract for the packed-package smoke test that CI's node-smoke-test job runs.
//
// That job packs the root package and the workspaces, installs the tarballs into
// a bare sibling directory and runs the ESM smoke test there. The packed engine
// ships TypeScript sources, so the test only gets as far as importing `cesium`
// when two things are true of the packed result: every top-level module the
// `cesium` barrel imports from `@cesium/engine` is inside the engine tarball,
// and the Node hook the test registers (and the esbuild it imports) reaches the
// directory the test runs in. Both were missing at once, so the job failed at
// `register-ts.mjs` first and would have failed at `index-wgsl.js` next.
// @purpose Asserts the packed engine ships its top-level entry modules and the verify-package script stages the TypeScript hook and esbuild beside the ESM smoke test, reading `npm pack --json` through a reader that returns the file paths of exactly one pack entry of the package asked about in either npm shape (fixtures/npm-pack-json/: the stdout of one `npm pack <dir> --dry-run --json --ignore-scripts --offline` of one three-file package, printed byte for byte by npm 11.20.0 as npm11-array.json and by npm 12.2.1 as npm12-name-keyed.json) and throws, naming what it received, on everything else.
// @status ACTIVE

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmdirSync,
  statSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { laneTmpRoot, mkLaneTmp, removeLaneTmp } from "../lib/lane-tmp.mjs";

const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
);
const PACKAGES = ["core", "gltf", "engine", "widgets"];

// A candidate can be checked before it is applied: point these at the
// candidate's text and the spec reads it in place of the tracked file.
const SCRIPT_PATH =
  process.env.CESIUM_VERIFY_PACKAGE_SCRIPT ??
  path.join(REPO_ROOT, ".github", "actions", "verify-package", "script.sh");
const ENGINE_PACKAGE_JSON =
  process.env.CESIUM_ENGINE_PACKAGE_JSON ??
  path.join(REPO_ROOT, "packages", "engine", "package.json");

// Every scratch directory lives under one run directory in this lane's temp
// root (Tools/lib/lane-tmp.mjs), so the run leaves nothing behind: the run
// directory is removed after the last test, and the lane root with it when no
// other run is still using it.
let runDir;

function scratchDir(prefix) {
  runDir ??= mkLaneTmp("verify-package-smoke-");
  return mkdtempSync(path.join(runDir, `${prefix}-`));
}

test.after(() => {
  if (runDir === undefined) {
    return;
  }
  removeLaneTmp(runDir);
  try {
    rmdirSync(laneTmpRoot());
  } catch (error) {
    if (error.code !== "ENOTEMPTY" && error.code !== "ENOENT") {
      throw error;
    }
  }
});

/** What the reader received, for its error messages. */
const receivedText = (stdout) => String(stdout).slice(0, 200);

/**
 * The one pack entry of the package `expected` names, in the text
 * `npm pack --json` printed. npm 11 and earlier print an array of entries; npm
 * 12 prints an object keyed by package name. Anything else throws an error that
 * names what was received: text that is not JSON, JSON of neither shape or with
 * no entry, more than one entry, the object form keyed by another name, an
 * entry that is not an object, carries an error record or is another package's
 * (its `name`, `version` and `id` must be the package's), and a file list that
 * is absent, not an array, empty, or holds an entry that is not an object, a
 * path that is not a non-empty string, or a repeated path.
 *
 * @param {string} stdout What `npm pack --json` printed.
 * @param {{name: string, version: string}} expected The package asked about.
 * @returns {object} The entry, its `files` checked.
 */
function packEntryFromJson(stdout, expected) {
  if (
    typeof expected?.name !== "string" ||
    expected.name.length === 0 ||
    typeof expected.version !== "string" ||
    expected.version.length === 0
  ) {
    throw new TypeError(
      "the npm pack reader needs the name and version of the package asked about",
    );
  }
  const refuse = (what) => {
    throw new Error(`npm pack --json printed ${what}: ${receivedText(stdout)}`);
  };
  const neither = (detail) =>
    refuse(
      `neither an array of pack entries nor an object keyed by package name (${detail})`,
    );
  let parsed;
  try {
    parsed = JSON.parse(stdout);
  } catch (error) {
    refuse(`text that is not JSON (${error.message})`);
  }
  let entries;
  let keys = null;
  if (Array.isArray(parsed)) {
    entries = parsed;
  } else if (parsed !== null && typeof parsed === "object") {
    keys = Object.keys(parsed);
    entries = Object.values(parsed);
  } else {
    neither(parsed === null ? "null" : `a ${typeof parsed}`);
  }
  if (entries.length === 0) {
    neither("no entry");
  }
  if (entries.length > 1) {
    refuse(
      keys === null
        ? `${entries.length} pack entries where one was asked for`
        : `${entries.length} pack entries (keys ${keys.join(", ")}) where one was asked for`,
    );
  }
  const [entry] = entries;
  if (entry === null || typeof entry !== "object" || Array.isArray(entry)) {
    neither("the entry is not an object");
  }
  if (Object.hasOwn(entry, "error")) {
    refuse("an error record");
  }
  if (!Array.isArray(entry.files)) {
    neither("the entry has no file list");
  }
  if (keys !== null && keys[0] !== expected.name) {
    refuse(`an entry keyed by ${keys[0]}, not by ${expected.name}`);
  }
  const id = `${expected.name}@${expected.version}`;
  if (
    entry.name !== expected.name ||
    entry.version !== expected.version ||
    entry.id !== id
  ) {
    refuse(
      `an entry of another package (name ${entry.name}, version ${entry.version}, id ${entry.id}) where ${id} was asked for`,
    );
  }
  if (entry.files.length === 0) {
    refuse("an empty file list");
  }
  const seen = new Set();
  entry.files.forEach((file, index) => {
    if (file === null || typeof file !== "object" || Array.isArray(file)) {
      refuse(`file entry ${index} that is not an object`);
    }
    if (typeof file.path !== "string" || file.path.length === 0) {
      refuse(`file entry ${index} without a path`);
    }
    if (seen.has(file.path)) {
      refuse(`the path ${file.path} twice`);
    }
    seen.add(file.path);
  });
  return entry;
}

/**
 * The paths of the one pack entry of `expected` in a finished `npm pack
 * --json` run. A run that did not exit 0 (a null status included) throws even
 * when what it printed reads as a success.
 *
 * @param {{status: number|null, stdout: string, stderr?: string}} result
 * @param {{name: string, version: string}} expected
 * @returns {Set<string>}
 */
function packedPathsFromResult(result, expected) {
  if (result.status !== 0) {
    throw new Error(
      `npm pack exited with status ${result.status} (stderr: ${receivedText(result.stderr ?? "")}): ${receivedText(result.stdout ?? "")}`,
    );
  }
  return new Set(
    packEntryFromJson(result.stdout, expected).files.map((file) => file.path),
  );
}

/**
 * The paths `npm pack` would put in a tarball for a package whose top level is
 * `topLevelDir` and whose manifest is `packageJsonPath`. Only the top level is
 * reproduced (plus one placeholder under `Source/`), which is all the `files`
 * list is asked about here, so the pack stays fast and runs on an unbuilt tree.
 * The reader is asked for the package the manifest names, so this is also the
 * live check of the installed npm's shape: a third shape fails every caller
 * with the reader's "neither ... (what it was)" message.
 */
function packedPaths(topLevelDir, packageJsonPath) {
  const fixture = scratchDir("pack");
  if (topLevelDir) {
    for (const entry of readdirSync(topLevelDir)) {
      const from = path.join(topLevelDir, entry);
      if (entry !== "package.json" && statSync(from).isFile()) {
        copyFileSync(from, path.join(fixture, entry));
      }
    }
  }
  copyFileSync(packageJsonPath, path.join(fixture, "package.json"));
  mkdirSync(path.join(fixture, "Source"));
  writeFileSync(path.join(fixture, "Source", "placeholder.js"), "");

  const result = spawnSync(
    "npm",
    ["pack", `"${fixture}"`, "--dry-run", "--json", "--ignore-scripts"],
    { encoding: "utf8", shell: true },
  );
  const manifest = JSON.parse(readFileSync(packageJsonPath, "utf8"));
  return packedPathsFromResult(result, {
    name: manifest.name,
    version: manifest.version,
  });
}

const X = { name: "x", version: "1.0.0" };

test("the pack parser takes the array npm 11 prints", () => {
  const entry = { ...X, id: "x@1.0.0", files: [{ path: "index.js" }] };
  assert.equal(
    packEntryFromJson(JSON.stringify([entry]), X).files[0].path,
    "index.js",
  );
});

test("the pack parser takes the object keyed by package name npm 12 prints", () => {
  const scoped = { name: "@cesium/x", version: "1.0.0" };
  const entry = {
    ...scoped,
    id: "@cesium/x@1.0.0",
    files: [{ path: "index.js" }],
  };
  assert.equal(
    packEntryFromJson(JSON.stringify({ "@cesium/x": entry }), scoped).files[0]
      .path,
    "index.js",
  );
});

test("the pack parser names what it received when it is neither shape", () => {
  for (const stdout of ['"text"', "null", "[]", "{}", '{"a":{"b":1}}', "[7]"]) {
    assert.throws(
      () => packEntryFromJson(stdout, X),
      /neither an array of pack entries nor an object keyed by package name/,
      `input ${stdout}`,
    );
  }
  assert.throws(() => packEntryFromJson('{"a":1}', X), /\{"a":1\}/);
});

// Real output, read as `packedPaths` reads it. Both files are the stdout of
// one command, `npm pack <dir> --dry-run --json --ignore-scripts --offline`,
// on one scratch package of three files (package.json
// `{"name":"x","version":"1.0.0","files":["index.js","Source"]}`, an empty
// index.js and an empty Source/placeholder.js), recorded on this repository's
// Windows development machine, which has two npm: npm 11.20.0 (bundled with
// Node, `node_modules/npm` in the Node install) printed npm11-array.json byte
// for byte, and npm 12.2.1 (the one on the PATH) printed
// npm12-name-keyed.json byte for byte. The two records are equal field for
// field and value for value (the tarball's shasum included): the versions
// differ only in the shape around the record.
const FIXTURES = new URL("./fixtures/npm-pack-json/", import.meta.url);
const fixtureText = (name) => readFileSync(new URL(name, FIXTURES), "utf8");
const FIXTURE_PATHS = ["Source/placeholder.js", "index.js", "package.json"];
/** The fixture's record, for the rejection table to change one thing in. */
const record = () => JSON.parse(fixtureText("npm11-array.json"))[0];
const ok = (stdout) => ({ status: 0, stdout, stderr: "" });

test("both recorded outputs read to the same path set", () => {
  const read = ["npm11-array.json", "npm12-name-keyed.json"].map((name) => [
    ...packedPathsFromResult(ok(fixtureText(name)), X),
  ]);
  assert.deepEqual(read[0], FIXTURE_PATHS);
  assert.deepEqual(read[1], read[0]);
});

test("a scoped package keyed and named by its scoped name reads", () => {
  const scoped = { name: "@cesium/engine", version: "26.0.0" };
  const entry = { ...record(), ...scoped, id: "@cesium/engine@26.0.0" };
  assert.deepEqual(
    [
      ...packedPathsFromResult(
        ok(JSON.stringify({ [scoped.name]: entry })),
        scoped,
      ),
    ],
    FIXTURE_PATHS,
  );
  assert.deepEqual(
    [...packedPathsFromResult(ok(JSON.stringify([entry])), scoped)],
    FIXTURE_PATHS,
  );
});

// Every way a run is not one pack entry of the package asked about. Each row
// is a result and the error that names it; every error also carries the head
// of what was received.
const withRecord = (change) => {
  const entry = record();
  change(entry);
  return JSON.stringify([entry]);
};
const withFiles = (files) => withRecord((entry) => (entry.files = files));
const REJECTIONS = [
  [
    "the command failed, output a valid success",
    { status: 1, stdout: fixtureText("npm11-array.json"), stderr: "EFAIL" },
    /exited with status 1 \(stderr: EFAIL\)/,
  ],
  [
    "the command had no status, output a valid success",
    { status: null, stdout: fixtureText("npm12-name-keyed.json") },
    /exited with status null/,
  ],
  ["text that is not JSON", ok("npm WARN x\n{"), /text that is not JSON/],
  ["JSON that is a string", ok('"x"'), /neither .* \(a string\)/],
  ["JSON that is a number", ok("7"), /neither .* \(a number\)/],
  ["JSON that is null", ok("null"), /neither .* \(null\)/],
  ["an empty array", ok("[]"), /neither .* \(no entry\)/],
  ["an empty object", ok("{}"), /neither .* \(no entry\)/],
  [
    "an array of two entries",
    ok(JSON.stringify([record(), record()])),
    /2 pack entries where one/,
  ],
  [
    "an object with two keys",
    ok(JSON.stringify({ x: record(), y: record() })),
    /2 pack entries \(keys x, y\)/,
  ],
  [
    "the object form keyed by another name",
    ok(JSON.stringify({ y: record() })),
    /keyed by y, not by x/,
  ],
  [
    "an entry that is not an object",
    ok("[[]]"),
    /neither .* \(the entry is not an object\)/,
  ],
  [
    "an entry with an error record",
    ok(withRecord((entry) => (entry.error = { code: "EFAIL" }))),
    /an error record/,
  ],
  [
    "an entry of another name",
    ok(withRecord((entry) => (entry.name = "y"))),
    /another package \(name y,/,
  ],
  [
    "an entry of another version",
    ok(withRecord((entry) => (entry.version = "2.0.0"))),
    /another package \(name x, version 2\.0\.0,/,
  ],
  [
    "an entry whose id is not name@version",
    ok(withRecord((entry) => (entry.id = "y@1.0.0"))),
    /another package .* id y@1\.0\.0\) where x@1\.0\.0/,
  ],
  [
    "a file list that is absent",
    ok(withFiles(undefined)),
    /neither .* \(the entry has no file list\)/,
  ],
  [
    "a file list that is not an array",
    ok(withFiles({ path: "index.js" })),
    /neither .* \(the entry has no file list\)/,
  ],
  ["an empty file list", ok(withFiles([])), /an empty file list/],
  [
    "a file entry that is not an object",
    ok(withFiles([{ path: "a" }, "index.js"])),
    /file entry 1 that is not an object/,
  ],
  [
    "a file entry without a path",
    ok(withFiles([{ size: 0 }])),
    /file entry 0 without a path/,
  ],
  [
    "a file path that is not a string",
    ok(withFiles([{ path: 7 }])),
    /file entry 0 without a path/,
  ],
  [
    "an empty file path",
    ok(withFiles([{ path: "" }])),
    /file entry 0 without a path/,
  ],
  [
    "a repeated path",
    ok(withFiles([{ path: "a" }, { path: "b" }, { path: "a" }])),
    /the path a twice/,
  ],
];

test("the reader throws, naming what it received, on every run that is not one pack entry of the package asked about", () => {
  for (const [name, result, pattern] of REJECTIONS) {
    let thrown;
    assert.throws(
      () => packedPathsFromResult(result, X),
      (error) => {
        thrown = error;
        return true;
      },
      `${name}: throws`,
    );
    assert.match(thrown.message, pattern, `${name}: says why`);
    assert.ok(
      thrown.message.endsWith(receivedText(result.stdout)),
      `${name}: names what it received`,
    );
  }
});

test("the reader refuses to read without the identity of the package asked about", () => {
  for (const expected of [
    undefined,
    {},
    { name: "x" },
    { name: "", version: "1" },
  ]) {
    assert.throws(
      () => packEntryFromJson(fixtureText("npm11-array.json"), expected),
      TypeError,
      JSON.stringify(expected),
    );
  }
});

function packageJsonFor(name) {
  return name === "engine"
    ? ENGINE_PACKAGE_JSON
    : path.join(REPO_ROOT, "packages", name, "package.json");
}

function topLevelEntryModules(name) {
  const dir = path.join(REPO_ROOT, "packages", name);
  return readdirSync(dir).filter(
    (entry) =>
      /^index.*\.js$/.test(entry) && statSync(path.join(dir, entry)).isFile(),
  );
}

// It packs with the installed npm and runs on every tree, built or not, so it
// is the live check of npm's shape: a third shape fails here first, with the
// reader's message naming what npm printed.
test("the tarball detector reports a top-level module the manifest leaves out", () => {
  const dir = scratchDir("detector");
  writeFileSync(path.join(dir, "index.js"), "");
  writeFileSync(path.join(dir, "index-wgsl.js"), "");
  const manifest = path.join(dir, "package.json.candidate");
  writeFileSync(
    manifest,
    JSON.stringify({
      name: "x",
      version: "1.0.0",
      files: ["index.js", "Source"],
    }),
  );
  const packed = packedPaths(dir, manifest);
  assert.ok(packed.has("index.js"));
  assert.ok(!packed.has("index-wgsl.js"));
});

for (const name of PACKAGES) {
  test(`the packed @cesium/${name} contains every top-level index module on disk`, (t) => {
    const entries = topLevelEntryModules(name);
    // index.js is gitignored build output, so an unbuilt tree (CI's guards
    // job) has no top-level module for widgets at all; engine keeps its
    // tracked index-wgsl.js and is still checked there.
    if (entries.length === 0) {
      t.skip(`no index*.js on disk for ${name}: this tree is unbuilt`);
      return;
    }
    const packed = packedPaths(
      path.join(REPO_ROOT, "packages", name),
      packageJsonFor(name),
    );
    const missing = entries.filter((entry) => !packed.has(entry));
    assert.deepEqual(
      missing,
      [],
      `@cesium/${name} would be published without ${missing.join(", ")}`,
    );
  });

  test(`every top-level module the cesium barrel imports from @cesium/${name} is packed`, (t) => {
    const barrel = path.join(REPO_ROOT, "Source", "Cesium.js");
    if (!existsSync(barrel)) {
      t.skip("Source/Cesium.js is build output and this tree is unbuilt");
      return;
    }
    const specifier = new RegExp(`from ['"]@cesium/${name}/([^'"]+)['"]`, "g");
    const wanted = new Set();
    for (const match of readFileSync(barrel, "utf8").matchAll(specifier)) {
      if (!/^(Source|Build)\//.test(match[1])) {
        wanted.add(match[1]);
      }
    }
    const packed = packedPaths(
      path.join(REPO_ROOT, "packages", name),
      packageJsonFor(name),
    );
    const missing = [...wanted].filter((entry) => !packed.has(entry));
    assert.deepEqual(
      missing,
      [],
      `the cesium barrel imports ${missing.join(", ")} from @cesium/${name}, which the tarball lacks`,
    );
  });
}

function findBash() {
  const candidates =
    process.platform === "win32"
      ? [
          "C:/Program Files/Git/bin/bash.exe",
          "C:/Program Files/Git/usr/bin/bash.exe",
        ]
      : ["/bin/bash", "/usr/bin/bash"];
  return candidates.find((candidate) => existsSync(candidate));
}

const STUB_SOURCE = `
import { appendFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import path from "node:path";

const [tool, ...args] = process.argv.slice(2);
const cwd = process.cwd();
appendFileSync(process.env.STUB_LOG, JSON.stringify({ tool, args, cwd }) + "\\n");

function refuse(message) {
  process.stderr.write(message + "\\n");
  process.exit(1);
}

if (tool === "node" && args[0] === "-p") {
  const real = spawnSync(process.env.STUB_REAL_NODE, args, { encoding: "utf8" });
  process.stdout.write(real.stdout);
  process.exit(real.status ?? 1);
}

if (tool === "node" && path.basename(args[0] ?? "") === "test.mjs" && path.basename(cwd) === "test") {
  if (!existsSync(path.join(cwd, "register-ts.mjs"))) {
    refuse("Error [ERR_MODULE_NOT_FOUND]: Cannot find module '" + path.join(cwd, "register-ts.mjs") + "' imported from test.mjs");
  }
  if (!existsSync(path.join(cwd, "node_modules", "esbuild", "package.json"))) {
    refuse("Error [ERR_MODULE_NOT_FOUND]: Cannot find package 'esbuild' imported from register-ts.mjs");
  }
}

if (tool === "npm" && args[0] === "install") {
  for (const spec of args.slice(1)) {
    if (spec.endsWith(".tgz")) {
      if (!existsSync(path.join(cwd, spec))) refuse("npm ERR! tarball not found: " + spec);
    } else {
      const name = spec.replace(/(?<=.)@.*$/, "");
      mkdirSync(path.join(cwd, "node_modules", name), { recursive: true });
      writeFileSync(path.join(cwd, "node_modules", name, "package.json"), "{}");
    }
  }
}
`;

function runVerifyPackage(bash) {
  const sandbox = scratchDir("sandbox");
  const repo = path.join(sandbox, "repo");
  const bin = path.join(sandbox, "bin");
  const log = path.join(sandbox, "calls.jsonl");
  mkdirSync(repo);
  mkdirSync(bin);

  copyFileSync(
    path.join(REPO_ROOT, "package.json"),
    path.join(repo, "package.json"),
  );
  mkdirSync(path.join(repo, "Specs"));
  for (const entry of readdirSync(path.join(REPO_ROOT, "Specs"))) {
    if (/^test\..*js$/.test(entry) || entry === "register-ts.mjs") {
      copyFileSync(
        path.join(REPO_ROOT, "Specs", entry),
        path.join(repo, "Specs", entry),
      );
    }
  }
  for (const name of PACKAGES) {
    mkdirSync(path.join(repo, "packages", name, "Specs"), { recursive: true });
    writeFileSync(path.join(repo, "packages", name, "Specs", "test.mjs"), "");
  }
  for (const tarball of [
    "cesium-core-0.0.0.tgz",
    "cesium-gltf-0.0.0.tgz",
    "cesium-engine-26.0.0.tgz",
    "cesium-widgets-16.0.0.tgz",
    "cesium-1.145.0.tgz",
  ]) {
    writeFileSync(path.join(repo, tarball), "");
  }

  const script = path.join(sandbox, "script.sh");
  writeFileSync(
    script,
    readFileSync(SCRIPT_PATH, "utf8").replace(/\r\n/g, "\n"),
  );
  const stub = path.join(sandbox, "stub.mjs");
  writeFileSync(stub, STUB_SOURCE);
  const realNode = process.execPath.replace(/\\/g, "/");
  for (const tool of ["node", "npm"]) {
    writeFileSync(
      path.join(bin, tool),
      `#!/bin/bash\nexec "${realNode}" "${stub.replace(/\\/g, "/")}" ${tool} "$@"\n`,
      { mode: 0o755 },
    );
  }

  const pathKey =
    Object.keys(process.env).find((key) => key.toUpperCase() === "PATH") ??
    "PATH";
  const env = {
    ...process.env,
    [pathKey]: `${bin}${path.delimiter}${process.env[pathKey]}`,
    STUB_LOG: log,
    STUB_REAL_NODE: realNode,
  };
  const result = spawnSync(bash, [script.replace(/\\/g, "/")], {
    cwd: repo,
    env,
    encoding: "utf8",
  });
  const calls = existsSync(log)
    ? readFileSync(log, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line))
    : [];
  return { result, calls, sandbox };
}

test("verify-package leaves the ESM smoke test its TypeScript hook and esbuild", (t) => {
  const bash = findBash();
  if (!bash) {
    t.skip("no bash on this machine");
    return;
  }
  const { result, calls, sandbox } = runVerifyPackage(bash);
  assert.equal(
    result.status,
    0,
    `verify-package failed:\n${result.stderr}${result.stdout}`,
  );

  const inTest = (call) => path.basename(call.cwd) === "test";
  const smokeRun = calls.findIndex(
    (call) =>
      call.tool === "node" &&
      path.basename(call.args[0] ?? "") === "test.mjs" &&
      inTest(call),
  );
  assert.ok(
    smokeRun >= 0,
    "the ESM smoke test never ran in the sibling directory",
  );
  assert.ok(
    existsSync(path.join(sandbox, "test", "register-ts.mjs")),
    "register-ts.mjs is not beside test.mjs",
  );

  const rootPackage = JSON.parse(
    readFileSync(path.join(REPO_ROOT, "package.json"), "utf8"),
  );
  const esbuildInstall = calls.findIndex(
    (call) =>
      call.tool === "npm" &&
      call.args[0] === "install" &&
      inTest(call) &&
      call.args.includes(`esbuild@${rootPackage.devDependencies.esbuild}`),
  );
  assert.ok(
    esbuildInstall >= 0 && esbuildInstall < smokeRun,
    "esbuild at the repo's own version was not installed before the smoke test ran",
  );
});
