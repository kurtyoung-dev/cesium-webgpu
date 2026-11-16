// ocean-sea-lid-domain.spec.mjs - the globe's sea-lid record over the whole domain of a globe pipeline entry.
// @purpose Drives the real `markGlobePipelineLidsSea`, `noteGlobeDepthPipeline` and `globeDrewSeaWithoutLid` over every (fragment entry point, primitive topology, built tier) a globe pipeline entry can carry, in one table and one loop, and drives the real globe renderer's production, terrain debug and wireframe selectors (stamp and mark on resolution) under both ocean tiers and both log-depth modes, asserting which recorded draws lid the sea and which keep it: a pipeline lids only when it was built with the enhanced ocean on, its fragment entry point is `fragmentMain` and it draws triangles.
// @status ACTIVE

import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { bundle } from "./lib/engine-stub-bundler.mjs";
import { readEngineShader } from "./lib/engine-shader-source.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WEBGPU_DIR = path.resolve(
  HERE,
  "../../packages/engine/Source/Renderer/WebGPU",
);
const GLOBE_WGSL = readEngineShader("Shaders/WebGPU/Globe/GlobeTerrain.wgsl");

globalThis.GPUShaderStage ??= { VERTEX: 0x1, FRAGMENT: 0x2, COMPUTE: 0x4 };
globalThis.GPUBufferUsage ??= {
  MAP_READ: 0x0001,
  MAP_WRITE: 0x0002,
  COPY_SRC: 0x0004,
  COPY_DST: 0x0008,
  INDEX: 0x0010,
  VERTEX: 0x0020,
  UNIFORM: 0x0040,
  STORAGE: 0x0080,
  INDIRECT: 0x0100,
  QUERY_RESOLVE: 0x0200,
};
globalThis.GPUTextureUsage ??= {
  COPY_SRC: 0x01,
  COPY_DST: 0x02,
  TEXTURE_BINDING: 0x04,
  STORAGE_BINDING: 0x08,
  RENDER_ATTACHMENT: 0x10,
};

const REAL = [
  "WebGPUGlobeSurfaceRenderer.ts",
  "WebGPUGlobeSurfacePipelines.ts",
  "WebGPUGlobeSurfacePipelineKey.ts",
  "WebGPUGlobeSurfaceShaders.ts",
  "WebGPUGlobeSurfaceTypes.ts",
  "WebGPUGlobeSurfaceOceanTiers.ts",
  "WebGPUGlobeSurfaceWireframe.ts",
  "WebGPUShaderModuleCache.ts",
  "WebGPUShaderPreprocessor.ts",
  "WebGPUShaderDefines.ts",
  "WebGPURenderPipelineCache.ts",
  "WebGPUDeviceInvalidationBus.ts",
  "WebGPUPrimitiveIndexUtils.ts",
  "webgpuTypeHelpers.ts",
  "defined.js",
];
const ENTRY = [
  'export { WebGPUGlobeSurfaceRenderer } from "./WebGPUGlobeSurfaceRenderer.js";',
  'export { selectDebugFragmentPipeline, selectPipeline } from "./WebGPUGlobeSurfacePipelines.js";',
  'export { selectWireframePipeline } from "./WebGPUGlobeSurfaceWireframe.js";',
  'export { GLOBE_SEA_LID_FRAGMENT_ENTRY, GLOBE_SEA_LID_TOPOLOGIES, globeDrewSeaWithoutLid, markGlobePipelineLidsSea, noteGlobeDepthPipeline } from "./WebGPUGlobeSurfaceOceanTiers.js";',
].join("\n");

const ns = await bundle({
  path: path.join(WEBGPU_DIR, "__ocean-sea-lid-domain-spec.ts"),
  source: ENTRY,
  real: REAL,
  preseed: REAL.filter((name) => name.endsWith(".ts")).map((name) =>
    path.join(WEBGPU_DIR, name),
  ),
});

let frameNumber = 1;
/** One recorded draw in a frame of its own: does that frame keep the sea? */
function keepsTheSea(pipeline) {
  const frameState = { frameNumber: frameNumber++ };
  ns.noteGlobeDepthPipeline(frameState, pipeline);
  return ns.globeDrewSeaWithoutLid(frameState);
}

// ─────────────────────────────────────────────────────────────────────────────
// The table: every (fragment entry point, topology, built tier) an entry can
// carry. The ruled rule, written here from the ruling rather than from the
// module: the lid runs only in `fragmentMain`, removes a skirt only on a
// triangle (its normal comes from screen-space derivatives), and exists only in
// a pipeline built with the enhanced ocean on. An absent topology is WebGPU's
// default, a triangle list; an absent or unknown entry point or an unknown
// topology keeps the sea (an allow-list).
// ─────────────────────────────────────────────────────────────────────────────

const ENTRY_POINTS = [
  "fragmentMain",
  "fragmentDebugTri",
  "fragmentDebugLod",
  "fragmentDebugNormal",
  "fragmentPickMain",
  "fragmentSeaSurveyMain",
  undefined,
];
const TOPOLOGIES = [
  "triangle-list",
  "triangle-strip",
  "line-list",
  "line-strip",
  "point-list",
  "quad-list",
  undefined,
];
const BUILT_ENHANCED = [true, false, undefined];
const TRIANGLES = new Set(["triangle-list", "triangle-strip", undefined]);
const ruledLid = (entryPoint, topology, builtEnhanced) =>
  builtEnhanced === true &&
  entryPoint === "fragmentMain" &&
  TRIANGLES.has(topology);

function descriptorFor(entryPoint, topology) {
  const descriptor = {};
  if (entryPoint !== undefined) {
    descriptor.fragment = { entryPoint };
  }
  if (topology !== undefined) {
    descriptor.primitive = { topology };
  }
  return descriptor;
}

test("1. the lidding set's whole domain, one table, one loop: a pipeline lids only when built enhanced, drawing fragmentMain, on triangles", () => {
  let cases = 0;
  let lids = 0;
  for (const entryPoint of ENTRY_POINTS) {
    for (const topology of TOPOLOGIES) {
      for (const builtEnhanced of BUILT_ENHANCED) {
        const pipeline = {
          label: `${entryPoint} on ${topology}, built enhanced ${builtEnhanced}`,
        };
        ns.markGlobePipelineLidsSea({
          descriptor: descriptorFor(entryPoint, topology),
          pipeline,
          builtEnhanced,
        });
        const lid = ruledLid(entryPoint, topology, builtEnhanced);
        assert.equal(
          keepsTheSea(pipeline),
          !lid,
          `${pipeline.label}: ${lid ? "lids, so the frame reads the accumulated depth" : "keeps the sea, so the frame hands the ocean the no-surface target"}`,
        );
        cases++;
        lids += lid ? 1 : 0;
      }
    }
  }
  assert.equal(cases, 7 * 7 * 3);
  assert.equal(
    lids,
    3,
    "fragmentMain on a triangle list, a triangle strip or the default, built enhanced",
  );
  assert.equal(ns.GLOBE_SEA_LID_FRAGMENT_ENTRY, "fragmentMain");
  assert.deepEqual([...ns.GLOBE_SEA_LID_TOPOLOGIES].sort(), [
    "triangle-list",
    "triangle-strip",
  ]);
});

// ─────────────────────────────────────────────────────────────────────────────
// The real selectors: where the globe's own entries fall in the table.
// ─────────────────────────────────────────────────────────────────────────────

function makeDevice() {
  return {
    // The triangulation view's entry point needs this feature where the
    // engine gates it; with it, every debug view builds its own pipeline.
    features: new Set(["primitive-index"]),
    limits: { maxSampledTexturesPerShaderStage: 32 },
    queue: {
      writeBuffer() {},
      writeTexture() {},
      copyExternalImageToTexture() {},
      submit() {},
    },
    pushErrorScope() {},
    popErrorScope: () => Promise.resolve(null),
    createShaderModule: (descriptor) => ({ label: descriptor.label }),
    createRenderPipeline: (descriptor) => ({ descriptor }),
    createRenderPipelineAsync: (descriptor) => Promise.resolve({ descriptor }),
    createBindGroupLayout: () => ({}),
    createPipelineLayout: () => ({}),
    createBindGroup: () => ({}),
    createSampler: (descriptor) => ({ ...descriptor }),
    createBuffer: () => ({ destroy() {} }),
    createTexture: (descriptor) => ({
      ...descriptor,
      createView: () => ({}),
      destroy() {},
    }),
  };
}

function rendererOn({ enhancedOcean, logDepth }) {
  const renderer = new ns.WebGPUGlobeSurfaceRenderer();
  renderer.initialize(makeDevice(), GLOBE_WGSL, "bgra8unorm");
  renderer._logDepthEnabled = logDepth;
  if (enhancedOcean) {
    renderer._applyEnhancedOceanState(true);
  }
  return renderer;
}

const TILE = [false, true, false, false, 36];
const SELECTED = [
  {
    draw: "production first pass",
    select: (r) => ns.selectPipeline(r, ...TILE, false, false, false),
  },
  ...[1, 2, 3].map((mode) => ({
    draw: `terrain debug view ${mode}`,
    select: (r) => ns.selectDebugFragmentPipeline(r, mode, ...TILE, false),
  })),
  {
    draw: "wireframe overlay",
    select: (r) => ns.selectWireframePipeline(r, false, true, false, 36),
  },
];

test("2. the globe's own entries through the real selectors (stamp and mark on resolution), both ocean tiers, both log modes: only the enhanced production pass lids; the wireframe overlay keeps the sea whatever tier it was built for", () => {
  for (const enhancedOcean of [false, true]) {
    for (const logDepth of [false, true]) {
      const renderer = rendererOn({ enhancedOcean, logDepth });
      for (const { draw, select } of SELECTED) {
        const label = `${draw}, enhanced ocean ${enhancedOcean}, log depth ${logDepth}`;
        const pipeline = select(renderer);
        assert.ok(pipeline?.descriptor, `${label}: a pipeline is built`);
        const { fragment, primitive } = pipeline.descriptor;
        const lid = ruledLid(
          fragment?.entryPoint,
          primitive?.topology,
          enhancedOcean,
        );
        if (draw === "wireframe overlay") {
          assert.equal(primitive?.topology, "line-list", label);
          assert.equal(fragment?.entryPoint, "fragmentMain", label);
        }
        assert.equal(
          lid,
          draw === "production first pass" && enhancedOcean,
          `${label}: the table's answer for this entry`,
        );
        assert.equal(
          keepsTheSea(pipeline),
          !lid,
          `${label}: ${lid ? "lids" : "keeps the sea"}`,
        );
      }
    }
  }
});
