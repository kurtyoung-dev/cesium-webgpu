// webgpu-postprocess-user-stage-rebuild.spec.mjs — characterization of how the
// WebGPU post-process bridge turns `scene.postProcessStages` into user WGSL and
// library stages on the pipeline. Pure Node: no browser, no GPU, no build.
//
// @purpose Executes the real WebGPU post-process bridge, frame by frame over a sequence of stage collections, and pins which user-stage and library-stage add, sync and clear calls reach a recording pipeline, in which order, with which arguments.
// @status ACTIVE
//
// ── WHAT THIS PINS ──────────────────────────────────────────────────────────
//
// Today's behaviour, not a judgement of it: the rebuild trigger (first frame,
// a length change, a same-length swap, a removal hole compacted by the sync,
// a list that goes away), what a rebuild sends (clear both, then each stage in
// list order: each of the three depth-of-field stage names skipped, shown one
// at a time in a list that holds nothing else (no call and no warning), a
// library built-in as a library stage, a WGSL stage with its numeric uniforms,
// GLSL-only stages counted into one warning), and the per-frame library sync (enabled flag,
// uniforms, the silhouette's nested edge uniforms, the lens flare's frame
// context).
//
// ── HOW IT REACHES THE CODE ─────────────────────────────────────────────────
//
// Through the bridge's public exports only, bundled from a synthetic entry
// with every module under `Renderer/WebGPU/` kept real (`realDir`), so the
// code runs wherever in that directory it is defined. `oneTimeWarning` is
// replaced by a recorder through the `@cesium/core` specifier (the stub's
// export names are read from the package index). No engine source text is
// read or matched. The pipeline is a recording object, never the real class.

import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { MAKE, bundle } from "./lib/engine-stub-bundler.mjs";

const directory = dirname(fileURLToPath(import.meta.url));
const engineWebGPU = resolve(
  directory,
  "../../packages/engine/Source/Renderer/WebGPU",
);

// Module-scope code in the real WebGPU modules may read these bitfield
// globals, which Node does not define. No assertion reads a usage flag.
globalThis.GPUTextureUsage ??= {
  COPY_SRC: 1,
  COPY_DST: 2,
  TEXTURE_BINDING: 4,
  STORAGE_BINDING: 8,
  RENDER_ATTACHMENT: 16,
};
globalThis.GPUBufferUsage ??= {
  MAP_READ: 1,
  MAP_WRITE: 2,
  COPY_SRC: 4,
  COPY_DST: 8,
  INDEX: 16,
  VERTEX: 32,
  UNIFORM: 64,
  STORAGE: 128,
  INDIRECT: 256,
  QUERY_RESOLVE: 512,
};
globalThis.GPUShaderStage ??= { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 };
globalThis.GPUMapMode ??= { READ: 1, WRITE: 2 };
globalThis.GPUColorWrite ??= { RED: 1, GREEN: 2, BLUE: 4, ALPHA: 8, ALL: 15 };

/** Every source file of the directory, scanned for stub bindings up front. */
function directorySources() {
  return readdirSync(engineWebGPU, { recursive: true })
    .map(String)
    .filter((name) => /\.(ts|js)$/.test(name) && !name.endsWith(".d.ts"))
    .map((name) => join(engineWebGPU, name));
}

/**
 * `@cesium/core` as the bundler stubs it for this bundle (no core module is
 * kept real, so every export is a Proxy), except `oneTimeWarning`, which
 * records its identifier. The export names are read from the package index.
 */
function coreStubWithRecordingWarning() {
  const index = readFileSync(
    resolve(directory, "../../packages/core/index.js"),
    "utf8",
  );
  const names = Array.from(
    index.matchAll(/^export\s+\{\s*default\s+as\s+(\w+)\s*\}/gm),
    ([, name]) => name,
  );
  assert.ok(
    names.includes("oneTimeWarning"),
    "@cesium/core must export oneTimeWarning for the recorder to replace",
  );
  return [
    MAKE,
    ...names
      .filter((name) => name !== "oneTimeWarning")
      .map((name) => `export const ${name} = make();`),
    "export function oneTimeWarning(identifier) {",
    "  (globalThis.__ppUserStageWarnings ??= []).push(identifier);",
    "}",
    "export default make();",
  ].join("\n");
}

const bridge = await bundle({
  path: resolve(engineWebGPU, "__pp-user-stage-rebuild-entry.ts"),
  source: [
    "export {",
    "  updateWebGPUPostProcessStages,",
    "  configureWebGPUPostProcessPipeline,",
    '} from "./WebGPUPostProcessStageCollection.js";',
    'export { MAX_SELECTED_PICK_IDS } from "./WebGPUPostProcessSelectedPass.js";',
  ].join("\n"),
  real: [],
  realDir: engineWebGPU,
  preseed: directorySources(),
  stubSources: {
    "@cesium/core": coreStubWithRecordingWarning(),
  },
});

const RECORDED = new Set([
  "addUserWGSLStage",
  "clearUserWGSLStages",
  "addLibraryStage",
  "syncLibraryStage",
  "clearLibraryStages",
]);

/** A deep copy, so a later mutation of an argument cannot rewrite the log. */
const copy = (value) =>
  value === undefined ? undefined : JSON.parse(JSON.stringify(value));

/**
 * A recording pipeline. The five user/library stage members are logged with
 * their arguments (the device and canvas format dropped); effect slots read
 * null so no effect is added; any other member is a no-op.
 */
function recordingPipeline(log) {
  const slots = {
    taaEffect: null,
    motionBlurEffect: null,
    bloomEffect: null,
    ambientOcclusionEffect: null,
    depthOfFieldEffect: null,
    sunHaloEffect: null,
    sunBloomEffect: null,
    godRayEffect: null,
    heatShimmerEffect: null,
    coldOpticsEffect: null,
    aerialPerspectiveEffect: null,
    hasColorGradingStage: false,
  };
  return new Proxy(slots, {
    get(target, key) {
      if (key in target) return target[key];
      if (typeof key === "symbol") return undefined;
      if (!RECORDED.has(key)) return () => undefined;
      return (...args) => {
        if (key === "addUserWGSLStage") {
          const [, , name, wgsl, uniforms, schema, passes] = args;
          log.push([key, name, wgsl, copy(uniforms), copy(schema), passes]);
        } else if (key === "addLibraryStage") {
          log.push([key, args[1]]);
          return null;
        } else if (key === "syncLibraryStage") {
          const [name, enabled, uniforms, frame] = args;
          log.push([key, name, enabled, copy(uniforms), copy(frame)]);
        } else {
          log.push([key]);
        }
        return undefined;
      };
    },
    set() {
      return true;
    },
  });
}

/**
 * One viewer: a persistent collection, scene and pipeline, and a frame that
 * runs the real sync then the real configure and returns that frame's calls
 * and warnings.
 */
function viewer(sceneExtra = {}) {
  const log = [];
  const pipeline = recordingPipeline(log);
  const collection = { _stages: [] };
  const scene = {
    postProcessStages: collection,
    frameState: { frameNumber: 7, pixelRatio: 2 },
    ...sceneExtra,
  };
  return {
    collection,
    frame() {
      log.length = 0;
      globalThis.__ppUserStageWarnings = [];
      bridge.updateWebGPUPostProcessStages(collection, scene.frameState);
      bridge.configureWebGPUPostProcessPipeline(
        pipeline,
        collection,
        {},
        "bgra8unorm",
        scene,
      );
      return { calls: log.slice(), warnings: globalThis.__ppUserStageWarnings };
    },
  };
}

const FRAME = { frameNumber: 7, pixelRatio: 2 };
// An edge-detection or silhouette stage is synced with the frame plus its
// feature selection. With no `selected` list the selection is mode 0 (every
// feature, the stage's behaviour without a selection), no count, and zero pick
// colours, as the log's JSON copy of the Float32Array records them.
const UNSELECTED_FRAME = {
  ...FRAME,
  selectionMode: 0,
  selectedCount: 0,
  selectedPickColors: copy(new Float32Array(bridge.MAX_SELECTED_PICK_IDS * 4)),
};
const GLSL_WARNING = "WebGPUPostProcessStageCollection.userStagesGLSL";

const wgslStage = (name, extra = {}) => ({
  name,
  enabled: true,
  uniforms: { wgslFragmentShader: `// ${name}`, ...extra },
});
const blackAndWhiteStage = () => ({
  name: "czm_black_and_white",
  enabled: true,
  uniforms: { gradations: 5 },
});

/** The calls of each of `count` frames. */
const frames = (v, count) =>
  Array.from({ length: count }, () => v.frame().calls);
const CLEAR_BOTH = [["clearUserWGSLStages"], ["clearLibraryStages"]];

test("D9 pinned: an empty list sends nothing on the first frame, then clear-both every second frame", () => {
  const v = viewer();
  assert.deepEqual(frames(v, 5), [[], CLEAR_BOTH, [], CLEAR_BOTH, []]);
  assert.deepEqual(globalThis.__ppUserStageWarnings, []);
});

test("a WGSL stage added at runtime rebuilds: clear both, then the stage with its numeric uniforms", () => {
  const v = viewer();
  v.frame();
  v.collection._stages.push(
    wgslStage("user-a", {
      gain: 2,
      tint: [1, 0, 0],
      label: "dropped: a string",
      flag: true,
      mixed: [1, "x"],
      wgslUniformSchema: { gain: { type: "f32", offset: 0 } },
      wgslNumberOfPasses: 2,
    }),
  );
  assert.deepEqual(v.frame(), {
    calls: [
      ["clearUserWGSLStages"],
      ["clearLibraryStages"],
      [
        "addUserWGSLStage",
        "user-a",
        "// user-a",
        { gain: 2, tint: [1, 0, 0] },
        { gain: { type: "f32", offset: 0 } },
        2,
      ],
    ],
    warnings: [],
  });
  assert.deepEqual(v.frame(), { calls: [], warnings: [] }, "steady state");
});

test("a first frame with stages builds without clearing; a nameless WGSL stage is `user-wgsl`", () => {
  const v = viewer();
  const nameless = wgslStage(undefined, { strength: 0.5 });
  v.collection._stages.push(nameless);
  assert.deepEqual(v.frame().calls, [
    [
      "addUserWGSLStage",
      "user-wgsl",
      "// undefined",
      { strength: 0.5 },
      undefined,
      undefined,
    ],
  ]);
});

test("a library built-in is added as a library stage and synced every frame", () => {
  const v = viewer();
  const blackAndWhite = blackAndWhiteStage();
  v.collection._stages.push(wgslStage("user-a"), blackAndWhite);
  assert.deepEqual(v.frame().calls, [
    ["addUserWGSLStage", "user-a", "// user-a", {}, undefined, undefined],
    ["addLibraryStage", "czm_black_and_white"],
    ["syncLibraryStage", "czm_black_and_white", true, { gradations: 5 }, FRAME],
  ]);
  blackAndWhite.enabled = false;
  blackAndWhite.uniforms.gradations = 8;
  assert.deepEqual(v.frame().calls, [
    [
      "syncLibraryStage",
      "czm_black_and_white",
      false,
      { gradations: 8 },
      FRAME,
    ],
  ]);
});

test("an enabled flag that is not `false` syncs as enabled", () => {
  const v = viewer();
  v.collection._stages.push({
    name: "czm_brightness",
    uniforms: { brightness: 0.3 },
  });
  assert.deepEqual(v.frame().calls, [
    ["addLibraryStage", "czm_brightness"],
    ["syncLibraryStage", "czm_brightness", true, { brightness: 0.3 }, FRAME],
  ]);
});

test("GLSL-only stages are skipped into one warning; the depth-of-field composite is neither", () => {
  const v = viewer();
  v.collection._stages.push(
    { name: "glsl-a", enabled: true, uniforms: { amount: 1 } },
    { name: "czm_depth_of_field", enabled: false, uniforms: {} },
    { name: "czm_depth_of_field_blur", enabled: true },
    { name: "czm_depth_of_field_composite", enabled: true },
    { name: "glsl-b", enabled: true, uniforms: { wgslFragmentShader: "" } },
  );
  assert.deepEqual(v.frame(), { calls: [], warnings: [GLSL_WARNING] });
});

// The names the rebuild skips because the depth-of-field effect handles them
// natively. Each is shown alone, enabled and without a WGSL shader: were its
// skip lost, the stage would count as GLSL-only and the frame would warn.
const DEPTH_OF_FIELD_STAGE_NAMES = Object.freeze([
  "czm_depth_of_field",
  "czm_depth_of_field_blur",
  "czm_depth_of_field_composite",
]);

for (const name of DEPTH_OF_FIELD_STAGE_NAMES) {
  test(`the depth-of-field stage ${name}, alone in the list, sends no call and no warning`, () => {
    const v = viewer();
    v.collection._stages.push({ name, enabled: true, uniforms: {} });
    assert.deepEqual(v.frame(), { calls: [], warnings: [] });
  });
}

test("a same-length swap rebuilds by identity", () => {
  const v = viewer();
  v.collection._stages.push(wgslStage("user-a"));
  v.frame();
  v.collection._stages[0] = wgslStage("user-b");
  assert.deepEqual(v.frame().calls, [
    ["clearUserWGSLStages"],
    ["clearLibraryStages"],
    ["addUserWGSLStage", "user-b", "// user-b", {}, undefined, undefined],
  ]);
});

test("a removal hole is compacted by the sync and the shorter list rebuilds", () => {
  const v = viewer();
  v.collection._stages.push(wgslStage("user-a"), wgslStage("user-b"));
  v.frame();
  v.collection._stages[0] = undefined;
  v.collection._stagesRemoved = true;
  assert.deepEqual(v.frame().calls, [
    ["clearUserWGSLStages"],
    ["clearLibraryStages"],
    ["addUserWGSLStage", "user-b", "// user-b", {}, undefined, undefined],
  ]);
  assert.equal(v.collection._stages.length, 1);
  assert.equal(v.collection._stages[0]._index, 0);
});

test("emptying the list clears both twice and then alternates (D9); a missing list clears once", () => {
  const v = viewer();
  v.collection._stages.push(wgslStage("user-a"));
  v.frame();
  v.collection._stages = [];
  assert.deepEqual(frames(v, 5), [CLEAR_BOTH, CLEAR_BOTH, [], CLEAR_BOTH, []]);

  const w = viewer();
  w.collection._stages.push(wgslStage("user-a"));
  w.frame();
  delete w.collection._stages;
  assert.deepEqual(frames(w, 3), [CLEAR_BOTH, [], []]);
});

test("the array-form silhouette syncs its first nested edge stage's uniforms", () => {
  const v = viewer();
  const edge = { uniforms: { length: 0.5, color: { red: 1 } } };
  v.collection._stages.push({
    name: "czm_silhouette",
    enabled: true,
    uniforms: undefined,
    _stages: [
      { uniforms: undefined, _stages: [edge, { uniforms: { length: 9 } }] },
    ],
  });
  assert.deepEqual(v.frame().calls, [
    ["addLibraryStage", "czm_silhouette"],
    [
      "syncLibraryStage",
      "czm_silhouette",
      true,
      { length: 0.5, color: { red: 1 } },
      UNSELECTED_FRAME,
    ],
  ]);
});

test("edge detection stages are library stages by prefix", () => {
  const v = viewer();
  v.collection._stages.push({
    name: "czm_edge_detection_x",
    enabled: true,
    uniforms: { length: 0.25 },
  });
  assert.deepEqual(v.frame().calls, [
    ["addLibraryStage", "czm_edge_detection_x"],
    [
      "syncLibraryStage",
      "czm_edge_detection_x",
      true,
      { length: 0.25 },
      UNSELECTED_FRAME,
    ],
  ]);
});

test("a lens flare syncs the CPU frame context of the sun, the viewer and the earth", () => {
  const identity = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
  const viewProjection = identity.slice();
  viewProjection[12] = 0.25; // earth centre NDC x
  viewProjection[15] = 2; // w of the origin
  const v = viewer({
    context: {
      uniformState: {
        viewProjection,
        view: identity,
        projection: identity,
        sunPositionWC: { x: 2, y: 4, z: 0 },
        cameraPosition: { x: 3, y: 4, z: 0 },
      },
    },
  });
  v.collection._stages.push({
    name: "czm_lens_flare",
    enabled: true,
    uniforms: { earthRadius: 2 },
  });
  assert.deepEqual(v.frame().calls, [
    ["addLibraryStage", "czm_lens_flare"],
    [
      "syncLibraryStage",
      "czm_lens_flare",
      true,
      { earthRadius: 2 },
      {
        frameNumber: 7,
        pixelRatio: 2,
        viewerDistance: 5,
        // (2 + 0.25, 4) / 2
        sunNDC: [1.125, 2],
        earthNDC: [0.125, 0],
        // eye-space centre x 0 + 2 * 1.5, identity projection, w 1
        earthEdgeAbsX: 3,
      },
    ],
  ]);
});
