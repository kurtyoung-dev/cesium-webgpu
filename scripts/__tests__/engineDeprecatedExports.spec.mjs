// The names that moved from `@cesium/engine` to `@cesium/core` stay importable from the engine until 1.150, and the
// `cesium` package keeps exporting the plain core objects under those names.
// @purpose Pins both generated barrels: the engine's exports every deprecated name as a warning wrapper, the Cesium one takes the same names from core.
// @status ACTIVE
//
// The barrels are generated in memory, so no build is needed.
// Run: node --test scripts/__tests__/engineDeprecatedExports.spec.mjs

import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import esbuild from "esbuild";

import { createCesiumJs, createIndexJs } from "../build.js";
import { readNeedsShimList } from "../readNeedsShimList.js";

const root = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../..",
);
const movedNames = readNeedsShimList(
  path.join(root, "scripts/core-reexport-shim-candidates.txt"),
).sort();

/**
 * The names a generated barrel exports from one module path or package.
 *
 * @param {string} contents The generated barrel.
 * @param {RegExp} source What the export's source must match.
 * @returns {string[]} The exported names, sorted.
 */
function exportsFrom(contents, source) {
  return [...contents.matchAll(/^export \{([^}]*)\} from ['"]([^'"]+)['"]/gm)]
    .filter(([, , from]) => source.test(from))
    .flatMap(([, names]) => names.split(","))
    .map((name) => name.trim().replace(/^.* as /, ""))
    .filter(Boolean)
    .sort();
}

test("the engine exports every name that moved to core, and not the helper", async () => {
  const contents = await createIndexJs("engine", { write: false });
  assert.ok(movedNames.length > 100, `${movedNames.length} names in the list`);
  assert.deepEqual(exportsFrom(contents, /\/Core\/Deprecated\//), movedNames);
});

for (const variant of ["dual", "webgl-only", "webgpu-only"]) {
  test(`the ${variant} Cesium barrel takes those names from core`, async () => {
    const contents = await createCesiumJs(variant, { write: false });
    assert.match(contents, /^export \* from "@cesium\/core";$/m);
    const fromEngine = new Set(exportsFrom(contents, /^@cesium\/engine/));
    assert.ok(fromEngine.has("Scene"), "the engine's own names are there");
    assert.deepEqual(
      movedNames.filter((name) => fromEngine.has(name)),
      [],
      "an explicit export would hide the core object behind the wrapper",
    );
  });
}

test("a deprecated name works, and warns once", async () => {
  const engine = await createIndexJs("engine", { write: false });
  const core = await createIndexJs("core", { write: false });
  const coreIndex = path.join(root, "packages/core/index.js");
  const { outputFiles } = await esbuild.build({
    stdin: {
      contents: `${engine
        .split(/\r?\n/)
        .filter((line) => line.includes("/Core/Deprecated/"))
        .join("\n")}\nexport * as core from "@cesium/core";`,
      resolveDir: path.join(root, "packages/engine"),
    },
    plugins: [
      {
        name: "generated-core-barrel",
        setup(build) {
          build.onResolve({ filter: /^@cesium\/core$/ }, () => ({
            path: coreIndex,
            namespace: "generated",
          }));
          build.onLoad({ filter: /.*/, namespace: "generated" }, () => ({
            contents: core,
            resolveDir: path.dirname(coreIndex),
          }));
        },
      },
    ],
    bundle: true,
    format: "esm",
    platform: "node",
    logLevel: "silent",
    write: false,
  });
  const exported = await import(
    `data:text/javascript;base64,${Buffer.from(outputFiles[0].text).toString("base64")}`
  );

  const warnings = [];
  const { warn } = console;
  console.warn = (message) => warnings.push(message);
  try {
    const { core: plain, Cartesian3, Clock } = exported;
    const sum = Cartesian3.add(
      new Cartesian3(1, 2, 3),
      new plain.Cartesian3(1, 1, 1),
      new Cartesian3(),
    );
    assert.deepEqual([sum.x, sum.y, sum.z], [2, 3, 4]);
    assert.ok(sum instanceof plain.Cartesian3);
    assert.equal(warnings.length, 1, warnings.join("\n"));
    assert.match(warnings[0], /Cartesian3 has been moved/);
    assert.ok(new Clock() instanceof plain.Clock);
    assert.equal(warnings.length, 2, warnings.join("\n"));
  } finally {
    console.warn = warn;
  }
});
