import fs from "node:fs";
import path from "node:path";
import { stripTypeScriptTypes } from "node:module";
import { bundle } from "./lib/engine-stub-bundler.mjs";
import { KIT_REPOSITORY_ROOT as root } from "./lib/probe-output-location.mjs";
const prefix = "packages/engine/Source/";
const configured = process.env.GLOBE_DEMAND_PREWARM_SOURCE_OVERRIDES
  ? JSON.parse(
      fs.readFileSync(
        process.env.GLOBE_DEMAND_PREWARM_SOURCE_OVERRIDES,
        "utf8",
      ),
    )
  : {};
const names = {
  pipeline: "Renderer/WebGPU/WebGPUGlobeSurfacePipelines.ts",
  renderer: "Renderer/WebGPU/WebGPUGlobeSurfaceRenderer.ts",
  scene: "Scene/GlobeSurfaceTileProviderRendering.js",
  warm: "Renderer/WebGPU/WebGPUGlobeSurfaceWarmup.ts",
  sceneWarm: "Scene/GlobeSurfacePipelineWarmup.ts",
};
const read = (name, installed = false) =>
  fs
    .readFileSync(
      path.resolve(
        root,
        installed
          ? prefix + name
          : (configured[prefix + name] ?? prefix + name),
      ),
      "utf8",
    )
    .replaceAll("\r\n", "\n");
const real = [
  "WebGPUGlobeSurfaceRenderer.ts",
  "WebGPUGlobeSurfacePipelines.ts",
  "WebGPUSceneFBTargetHelpers.ts",
  "WebGPUGlobeSurfacePipelineKey.ts",
  "WebGPUGlobeSurfaceShaders.ts",
  "WebGPUGlobeSurfaceTypes.ts",
  "WebGPUShaderModuleCache.ts",
  "WebGPUShaderPreprocessor.ts",
  "WebGPUShaderDefines.ts",
  "WebGPURenderPipelineCache.ts",
  "WebGPUDeviceInvalidationBus.ts",
  "AsyncResourceMonitor.ts",
  "WebGPULogDepth.ts",
  "WebGPUGlobeSurfaceOceanTiers.ts",
  "WebGPUSceneRenderer.ts",
  "GlobeSurfaceTileProviderRendering.js",
  "FeatureRendererKey.js",
  "Pass.js",
  "SceneMode.js",
  "defined.js",
  "EllipsoidTerrainProvider.js",
];
export async function load({
  mutateWarm,
  mutateSceneWarm,
  installed = false,
} = {}) {
  let warm = read(names.warm),
    sceneWarm = read(names.sceneWarm);
  if (mutateWarm) warm = mutateWarm(warm);
  if (mutateSceneWarm) sceneWarm = mutateSceneWarm(sceneWarm);
  const entry = [
    'export {WebGPUGlobeSurfaceRenderer} from "./WebGPUGlobeSurfaceRenderer.js";',
    'export {selectPipeline,buildPipelineDescriptor} from "./WebGPUGlobeSurfacePipelines.js";',
    'export {WebGPURenderPipelineCache} from "./WebGPURenderPipelineCache.js";',
    'export {warmUpGlobeRenderer,warmUpGlobePipelines} from "../../Scene/GlobeSurfaceTileProviderRendering.js";',
    'export {WebGPUSceneRenderer} from "./WebGPUSceneRenderer.js";',
    'export {default as FeatureRendererKey} from "../FeatureRendererKey.js";',
    'export {default as EllipsoidTerrainProvider} from "../../Core/EllipsoidTerrainProvider.js";',
  ].join("\n");
  return bundle({
    path: path.resolve(root, prefix + "Renderer/WebGPU/__demand-prewarm.ts"),
    source: entry,
    real,
    preseed: [names.renderer, names.pipeline, names.scene].map((n) =>
      path.resolve(root, prefix + n),
    ),
    overrides: installed
      ? []
      : [names.renderer, names.pipeline, names.scene].map((name) => ({
          basename: path.basename(name),
          mutate: (source) => {
            const next = read(name);
            return source === next ? source + "\n" : next;
          },
          label: "explicit Source override " + name,
        })),
    // The scene warm-up takes `defined` from `@cesium/core`; the bundler's
    // package stub keeps that export real because `real` names `defined.js`.
    stubSources: {
      "./WebGPUGlobeSurfaceWarmup.js": stripTypeScriptTypes(warm),
      "./GlobeSurfacePipelineWarmup.js": stripTypeScriptTypes(sceneWarm),
    },
  });
}
export function boot(api, normalHint = false) {
  const calls = [];
  let id = 0;
  const object = (label) => ({ id: ++id, label });
  const device = {
    limits: { maxSampledTexturesPerShaderStage: 32 },
    features: new Set(),
    queue: { writeBuffer() {}, writeTexture() {}, submit() {} },
    createShaderModule: (d) => object(d.label),
    createRenderPipeline: (d) => {
      const p = object(d.label);
      calls.push({ descriptor: d, pipeline: p });
      return p;
    },
    createRenderPipelineAsync: (d) => {
      const p = object(d.label);
      calls.push({ descriptor: d, pipeline: p });
      return Promise.resolve(p);
    },
    createBindGroupLayout: () => object("layout"),
    createPipelineLayout: () => object("pipelineLayout"),
    createSampler: () => object("sampler"),
    createTexture: () => ({ createView: () => object("view"), destroy() {} }),
    createBuffer: () => ({ destroy() {} }),
    pushErrorScope() {},
    popErrorScope: () => Promise.resolve(null),
  };
  const cache = new api.WebGPURenderPipelineCache(device, "prewarm-spec");
  let renderer;
  class CapturingRenderer extends api.WebGPUGlobeSurfaceRenderer {
    constructor() {
      super();
      renderer = this;
    }
  }
  const context = {
    device,
    canvasFormat: "bgra8unorm",
    scenePipelineFormat: "bgra8unorm",
    _msaaSamples: 4,
    _logDepthWriteEnabled: true,
    webgpuPipelineCache: cache,
    getFeatureRenderer: (key) =>
      key === api.FeatureRendererKey.GLOBE_SURFACE
        ? {
            RendererClass: CapturingRenderer,
            getShaderCode: () =>
              "@fragment fn fragmentMain() -> @location(0) vec4f { return vec4f(1.0); }",
          }
        : undefined,
  };
  api.warmUpGlobeRenderer(context);
  renderer._pipelineLayout = object("shared layout");
  const scene = {
    globe: { enableEnhancedOcean: false },
    terrainProvider:
      normalHint === undefined ? undefined : { hasVertexNormals: normalHint },
    frameState: { useLogDepth: true },
  };
  return { device, cache, context, scene, renderer, calls };
}
export async function settle() {
  for (let i = 0; i < 8; i++)
    await new Promise((resolve) => setTimeout(resolve, 0));
}
