// The packed workspaces must carry every module their own modules import.
//
// The engine publishes its sources, and its `.js` modules import TypeScript
// modules by the name of the emitted file (`./RendererType.js` for
// `RendererType.ts`). A `files` entry that drops the `.ts` sources still packs
// and still installs; the first import fails in the consumer's project.
// @purpose Asserts that every module a published workspace imports is in its tarball and in the release zip, so no pattern can drop sources the package needs.
// @status ACTIVE

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  classifyPublishedPath,
  publishFilter,
} from "../lib/npm-publish-filter.mjs";

const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../..",
);
const STATIC_IMPORT =
  /^\s*(?:import|export)\s+(?!type\b)(?:[^"';]*?\sfrom\s+)?["'](\.[^"']+)["']/gm;
const DYNAMIC_IMPORT = /^(?!\s*(?:\*|\/\/)).*\bimport\(\s*["'](\.[^"']+)["']/gm;

const trackedFiles = new Set(
  execFileSync("git", ["ls-files", "packages"], {
    cwd: REPO_ROOT,
    encoding: "utf8",
    maxBuffer: 1 << 28,
  }).split("\n"),
);

/**
 * What a workspace's tarball does with a file, by its path in the repository.
 *
 * @param {string} workspace The workspace folder, for example `packages/engine`.
 * @param {string[]} files The manifest's `files` list.
 * @returns {(file: string) => string} The verdict for one path.
 */
function tarballOf(workspace, files) {
  const filter = publishFilter({ files });
  return (file) =>
    file.startsWith(`${workspace}/`)
      ? classifyPublishedPath(file.slice(workspace.length + 1), filter)
      : "OUTSIDE THE PACKAGE";
}

/**
 * The imports of a workspace's shipped modules that the archive drops.
 *
 * @param {string} workspace The workspace folder, for example `packages/engine`.
 * @param {(file: string) => string} verdictOf What the archive does with a path.
 * @returns {{scanned: number, missing: string[]}} Modules read, and each dropped import.
 */
function droppedImports(workspace, verdictOf) {
  const missing = new Set();
  let scanned = 0;
  for (const file of trackedFiles) {
    if (
      !file.startsWith(`${workspace}/Source/`) ||
      !/\.[jt]s$/.test(file) ||
      file.endsWith(".d.ts") ||
      verdictOf(file) !== "INCLUDED"
    ) {
      continue;
    }
    scanned += 1;
    const source = readFileSync(path.join(REPO_ROOT, file), "utf8");
    for (const pattern of [STATIC_IMPORT, DYNAMIC_IMPORT]) {
      for (const [, specifier] of source.matchAll(pattern)) {
        const target = path.posix.join(path.posix.dirname(file), specifier);
        const typescript = target.replace(/\.js$/, ".ts");
        // A target with neither file is a module the build generates in place.
        const real =
          !trackedFiles.has(target) && trackedFiles.has(typescript)
            ? typescript
            : target;
        const verdict = verdictOf(real);
        if (verdict !== "INCLUDED") {
          missing.add(`${file} imports ${real}: ${verdict}`);
        }
      }
    }
  }
  return { scanned, missing: [...missing] };
}

for (const workspace of ["core", "gltf", "engine", "widgets"]) {
  test(`@cesium/${workspace} publishes every module it imports`, () => {
    const folder = `packages/${workspace}`;
    const { files } = JSON.parse(
      readFileSync(path.join(REPO_ROOT, folder, "package.json"), "utf8"),
    );
    const { scanned, missing } = droppedImports(
      folder,
      tarballOf(folder, files),
    );
    assert.ok(scanned > 0, "no published module was read");
    assert.deepEqual(missing.slice(0, 10), []);
  });
}

test("a list that drops the TypeScript sources is reported", () => {
  const { missing } = droppedImports(
    "packages/engine",
    tarballOf("packages/engine", ["Source", "!Source/**/*.ts"]),
  );
  assert.ok(
    missing.some((entry) => entry.includes("Renderer/RendererType.ts")),
    "the engine imports RendererType.ts from a .js module",
  );
});

test("the release zip carries what the packages carry", () => {
  // The zip has a list of its own, in a gulp stream that cannot be imported.
  const source = readFileSync(
    path.join(REPO_ROOT, "gulpfile.makezip.js"),
    "utf8",
  );
  const lists = [...source.matchAll(/gulp\.src\(\s*\[([^\]]*)\]/g)]
    .map(([, body]) => [...body.matchAll(/"([^"]+)"/g)].map(([, p]) => p))
    .filter((list) => list.includes("packages/engine/Source/**"));
  assert.equal(lists.length, 1, "one stream carries the sources");
  const zip = publishFilter({ files: lists[0] });
  const verdictOf = (file) => classifyPublishedPath(file, zip);
  for (const workspace of ["core", "gltf", "engine", "widgets"]) {
    const folder = `packages/${workspace}`;
    const { scanned, missing } = droppedImports(folder, verdictOf);
    assert.ok(scanned > 0, `no shipped module of ${folder} was read`);
    assert.deepEqual(missing.slice(0, 10), []);
    const { files } = JSON.parse(
      readFileSync(path.join(REPO_ROOT, folder, "package.json"), "utf8"),
    );
    for (const barrel of files.filter((entry) =>
      /^index.*\.[jt]s$/.test(entry),
    )) {
      assert.equal(verdictOf(`${folder}/${barrel}`), "INCLUDED", barrel);
    }
  }
});
