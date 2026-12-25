// `npm start` and `npm run build` write the same package barrels, and a page
// that loads Source/Cesium.js finds a bundle behind every module that file names.
// @purpose Every name and module Source/Cesium.js asks for exists in the barrels the package build scripts write, in the development server's routes and in the development import maps; and the generated barrels list their files in a fixed order.
// @status ACTIVE
//
// The barrels are generated in memory, so no build and no server is needed.
// Run: node --test scripts/__tests__/developmentBarrels.spec.mjs

import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import test, { before, describe } from "node:test";
import { fileURLToPath } from "node:url";

import { packageBundleRoutes } from "../../server.js";
import { createCesiumJs, createIndexJs } from "../build.js";

const root = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../..",
);
const read = (file) => fs.readFile(path.join(root, file), "utf8");

/**
 * The exports of a generated barrel.
 *
 * @param {string} contents
 * @returns {{names: string[], from: string}[]} One entry a statement; `export *` has no names.
 */
function exportsOf(contents) {
  return [
    ...contents.matchAll(/^export (\*|\{[^}]*\}) from\s+["']([^"']+)["']/gm),
  ].map(([, clause, from]) => ({
    names: clause
      .replace(/[{}*]/g, "")
      .split(",")
      .map((name) => name.trim().replace(/^.* as /, ""))
      .filter(Boolean),
    from,
  }));
}

/** @param {string} contents */
const namesIn = (contents) =>
  new Set(exportsOf(contents).flatMap(({ names }) => names));

/**
 * The keys of every `imports: { … }` map in a configuration file.
 *
 * @param {string} contents
 * @returns {string[][]}
 */
function importMapKeys(contents) {
  return [...contents.matchAll(/^( *)imports: \{\r?\n([\s\S]*?)^\1\}/gm)].map(
    ([, indent, body]) =>
      [
        ...body.matchAll(
          new RegExp(`^${indent}  (?:"([^"]+)"|([\\w$]+)): \\{`, "gm"),
        ),
      ].map(([, quoted, bare]) => quoted ?? bare),
  );
}

describe("the barrels behind Source/Cesium.js", () => {
  /** @type {{names: string[], from: string}[]} */
  let asked;
  /** @type {string[]} */
  let modules;

  before(async () => {
    asked = exportsOf(await createCesiumJs("dual", { write: false }));
    modules = [...new Set(asked.map(({ from }) => from))].sort();
    assert.deepEqual(modules, [
      "@cesium/core",
      "@cesium/engine",
      "@cesium/engine/index-wgsl.js",
      "@cesium/gltf",
      "@cesium/widgets",
    ]);
  });

  /**
   * @param {string} module
   * @returns {string[]} The names Source/Cesium.js takes from the module.
   */
  function namesTakenFrom(module) {
    return asked
      .filter(({ from }) => from === module)
      .flatMap(({ names }) => names);
  }

  /**
   * @param {string[]} keys The entries of an import map.
   * @returns {string[]} The modules Source/Cesium.js names that the map lacks.
   */
  function modulesMissingIn(keys) {
    return modules.filter((module) => !keys.includes(module));
  }

  for (const workspace of ["engine", "widgets"]) {
    test(`the build script of ${workspace} writes a barrel with every name taken from it`, async () => {
      const { writeIndexJs } = await import(
        `../../packages/${workspace}/scripts/build.js`
      );
      const offered = namesIn(await writeIndexJs({ write: false }));
      const wanted = namesTakenFrom(`@cesium/${workspace}`);
      assert.ok(wanted.length > 40, `${wanted.length} names asked for`);
      assert.deepEqual(
        wanted.filter((name) => !offered.has(name)),
        [],
      );
    });
  }

  test("index-wgsl.js has every name taken from it", async () => {
    const offered = namesIn(await read("packages/engine/index-wgsl.js"));
    const wanted = namesTakenFrom("@cesium/engine/index-wgsl.js");
    assert.ok(wanted.length > 20, `${wanted.length} names asked for`);
    assert.deepEqual(
      wanted.filter((name) => !offered.has(name)),
      [],
    );
  });

  test("the development server has a bundle for every module", () => {
    const context = {};
    const served = packageBundleRoutes({
      core: { esm: context },
      gltf: { esm: context },
      engine: { esm: context, wgsl: context },
      widgets: { esm: context },
    }).map(({ workspace, file }) =>
      file === "index.js"
        ? `@cesium/${workspace}`
        : `@cesium/${workspace}/${file}`,
    );
    assert.deepEqual(served.sort(), modules);
  });

  for (const file of [
    "packages/sandcastle/vite.config.dev.ts",
    "scripts/buildSandcastle.js",
  ]) {
    test(`${file} maps every module`, async () => {
      const maps = importMapKeys(await read(file)).filter((keys) =>
        keys.includes("@cesium/engine"),
      );
      assert.ok(maps.length > 0, "an import map that names the engine");
      for (const keys of maps) {
        assert.deepEqual(modulesMissingIn(keys), []);
      }
    });
  }
});

describe("the order of the generated barrels", () => {
  for (const workspace of ["engine", "widgets"]) {
    test(`index.js of ${workspace} lists its files sorted by path`, async () => {
      const contents = await createIndexJs(workspace, { write: false });
      const files = exportsOf(contents.split("// TypeScript-only")[0]).map(
        ({ from }) => from,
      );
      assert.ok(files.length > 40, `${files.length} files`);
      assert.deepEqual(files, [...files].sort());
    });
  }

  for (const variant of ["dual", "webgl-only", "webgpu-only"]) {
    test(`the ${variant} Cesium barrel lists the engine's files in the same order`, async () => {
      const index = await createIndexJs("engine", { write: false });
      const place = new Map(
        exportsOf(index.split("// TypeScript-only")[0]).map(({ names }, i) => [
          names[0],
          i,
        ]),
      );
      const contents = await createCesiumJs(variant, { write: false });
      const places = exportsOf(contents)
        .filter(({ from }) => from === "@cesium/engine")
        .flatMap(({ names }) => names)
        .filter((name) => place.has(name))
        .map((name) => place.get(name));
      assert.ok(places.length > 500, `${places.length} files`);
      assert.deepEqual(
        places,
        [...places].sort((x, y) => x - y),
      );
    });
  }
});
