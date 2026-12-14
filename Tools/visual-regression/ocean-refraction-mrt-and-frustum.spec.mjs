// ocean-refraction-mrt-and-frustum.spec.mjs — pure-Node behavioral certification for Float32Array log-depth/slice refraction, 0.28 fallback alpha, multi-frustum slice UB isolation, dual-entry MRT G-buffer emission, and frustum-scoped capture + post-ocean pick repack.
// @purpose Executes OceanSurface out of its shipped WGSL source alongside WebGPUOceanDrawUniforms, WebGPUOceanRenderer, and WebGPUSceneRendererFrustumLoop, validates all Ocean WGSL modules through Naga + derivative uniformity, and kills all 7 refraction, opacity, slice, MRT, and pick-repack behavioral mutants with AssertionError. It also drives the shipped refraction stage on a no-surface globe-depth texel (an absorbed column), the real draw-time bind-group resolver on the refraction depth channel (binding 6), and the real frame loop's choice of the ocean's refraction depth over a globe that removes its sea and over one that keeps it, including a frame whose globe tiles drew their first pass with a fallback pipeline that has no lid (recorded by the real globe renderer's tile-command build), and float 61 under the depth debug view.
// @status ACTIVE

import { Matrix4 } from "@cesium/core";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test, { before } from "node:test";
import { fileURLToPath } from "node:url";

import initNaga, {
  validate_wgsl as validateWgsl,
} from "../shader-pipeline/naga-wasm-tools/naga_wasm_tools.js";
import { bundle, mutateOrFail } from "./lib/engine-stub-bundler.mjs";
import {
  createRecordingDevice,
  loadOceanRenderer,
  makeOceanFrameState,
  makeOceanPrimitive,
} from "./lib/ocean-fft-device-harness.mjs";
import { analyze as analyzeDerivativeUniformity } from "./lib/wgsl-derivative-uniformity.mjs";
import {
  compileFunction,
  readConstants,
  stripComments,
  vec,
  vec2,
  vec4,
} from "./lib/wgsl-mini-eval.mjs";
import {
  preprocess,
  readEngineShader,
  ShaderDefine,
} from "./lib/wgsl-variant.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "../..");
const WEBGPU_DIR = path.join(ROOT, "packages/engine/Source/Renderer/WebGPU");
const NAGA_WASM = path.join(
  ROOT,
  "Tools/shader-pipeline/naga-wasm-tools/naga_wasm_tools_bg.wasm",
);

const WGSL_INIT = readEngineShader(
  "Shaders/WebGPU/Ocean/OceanInitialSpectrum.wgsl",
);
const WGSL_TWIDDLE = readEngineShader("Shaders/WebGPU/Ocean/OceanTwiddle.wgsl");
const WGSL_TIME = readEngineShader(
  "Shaders/WebGPU/Ocean/OceanTimeSpectrum.wgsl",
);
const WGSL_IFFT = readEngineShader("Shaders/WebGPU/Ocean/OceanIFFT.wgsl");
const WGSL_STOCKHAM = readEngineShader(
  "Shaders/WebGPU/Ocean/OceanStockhamIFFT.wgsl",
);
const WGSL_MERGE = readEngineShader("Shaders/WebGPU/Ocean/OceanMerge.wgsl");
const WGSL_SURFACE = readEngineShader("Shaders/WebGPU/Ocean/OceanSurface.wgsl");

const readSourceLf = (absPath) =>
  fs.readFileSync(absPath, "utf8").replace(/\r\n/g, "\n");

function mutation(suffix, from, to) {
  let applied = 0;
  const transform = (file, text) => {
    if (!file.endsWith(suffix)) {
      return text;
    }
    const normalized = text.replace(/\r\n/g, "\n");
    const parts = normalized.split(from);
    assert.equal(parts.length, 2, `mutation anchor in ${suffix}: ${from}`);
    applied += 1;
    return parts.join(to);
  };
  transform.applied = () => applied;
  return transform;
}

function createMipAwareDevice(options = {}) {
  const { device, log } = createRecordingDevice(options);
  const baseCreateTexture = device.createTexture.bind(device);
  device.createTexture = (descriptor) => {
    const tex = baseCreateTexture(descriptor);
    tex.mipLevelCount = descriptor.mipLevelCount ?? 1;
    tex.views = [];
    tex.createView = (viewDesc = {}) => {
      const view = {
        kind: "view",
        texture: tex,
        baseMipLevel: viewDesc.baseMipLevel ?? 0,
        mipLevelCount: viewDesc.mipLevelCount ?? tex.mipLevelCount,
      };
      tex.views.push(view);
      return view;
    };
    return tex;
  };
  return { device, log };
}

async function stepOceanFrames(api, device, log, prim, times, configureFrame) {
  const firstFrame = log.frame;
  const states = [];
  for (let i = 0; i < times.length; i++) {
    log.beginFrame(firstFrame + i);
    const fsObj = makeOceanFrameState(device, {
      frameNumber: firstFrame + i,
      seconds: times[i],
    });
    if (configureFrame) {
      configureFrame(fsObj, i);
    }
    api.updateWebGPUOcean(prim, fsObj);
    states.push(fsObj);
    await new Promise((done) => setImmediate(done));
  }
  return { states };
}

function packRgba8Depth(raw01) {
  const clamped = Math.min(Math.max(raw01, 0), 1);
  const r = Math.floor(clamped * 255.0) / 255.0;
  const rem1 = (clamped - r) * 255.0;
  const g = Math.floor(rem1 * 255.0) / 255.0;
  const rem2 = (rem1 - g) * 255.0;
  let b = Math.round(rem2 * 255.0) / 255.0;
  if (r === 0 && g === 0 && b === 0 && clamped > 0) {
    b = 1.0 / 255.0;
  }
  return vec4(r, g, b, 0.0);
}

before(async () => {
  await initNaga({ module_or_path: fs.readFileSync(NAGA_WASM) });
});

async function assertFloat32ArrayNearFarAndDepthRoundTrip(transform) {
  const api = await loadOceanRenderer(transform ? { transform } : {});
  const { device, log } = createMipAwareDevice();
  const prim = makeOceanPrimitive();
  const encodeNear = 0.1;
  const encodeFar = 1.0e8;
  const encodeFactor = 1.0 / Math.log2(encodeFar - encodeNear + 1.0);
  const sliceNear = 25.0;
  const sliceFar = 25000.0;

  const { states } = await stepOceanFrames(
    api,
    device,
    log,
    prim,
    [0.0, 0.5, 1.0],
    (fsObj) => {
      fsObj.useLogDepth = true;
      fsObj.context._logDepthWriteEnabled = true;
      fsObj.context.uniformState.currentFrustum = { x: 1000.0, y: 1.0e6 };
      fsObj.context.uniformState._logDepthEncodeNearFar = new Float32Array([
        encodeNear,
        encodeFar,
      ]);
      fsObj.context.uniformState._logDepthEncodeFactor = encodeFactor;
      fsObj.context._currentFrustumNearFar = new Float32Array([
        sliceNear,
        sliceFar,
      ]);
    },
  );
  const cmd = states.at(-1).commandList[0];
  assert.ok(cmd, "ready ocean frame must emit draw command");
  cmd.bindGroupResolvers[0]();

  const camFloats = new Float32Array(
    log.liveBuffers().find((b) => b.label === "Ocean camera UB").bytes.buffer,
  );
  const oceanFloats = new Float32Array(
    log.liveBuffers().find((b) => b.label === "Ocean UB").bytes.buffer,
  );
  assert.ok(Math.abs(camFloats[18] - encodeNear) < 1e-6);
  assert.ok(Math.abs(camFloats[19] - encodeFar) < 1.0);
  assert.ok(Math.abs(camFloats[23] - encodeFactor) < 1e-7);
  assert.ok(Math.abs(oceanFloats[51] - sliceNear) < 1e-5);
  assert.ok(Math.abs(oceanFloats[55] - sliceFar) < 1e-3);

  const logSurface = stripComments(
    preprocess(WGSL_SURFACE, ShaderDefine.LOG_DEPTH, 0),
  );
  const unpackRaw = compileFunction(logSurface, "unpackGlobeDepthRaw", {});
  const reconstructLog = compileFunction(
    logSurface,
    "reconstructSceneEyeZ",
    {},
  );
  const logNF = vec2(camFloats[18], camFloats[19]);
  const sliceNF = vec2(oceanFloats[51], oceanFloats[55]);

  for (const eyeZ of [50.0, 500.0, 5000.0]) {
    const raw = Math.log2(eyeZ - encodeNear + 1.0) * camFloats[23];
    const roundTrip = reconstructLog(
      unpackRaw(packRgba8Depth(raw)),
      logNF,
      sliceNF,
    );
    assert.ok(
      Math.abs(roundTrip - eyeZ) < 1e-2,
      `LOG_DEPTH eyeZ=${eyeZ} m must round-trip within 1e-2 m, got ${roundTrip}`,
    );
  }
  assert.equal(
    reconstructLog(unpackRaw(vec4(0, 0, 0, 0)), logNF, sliceNF),
    -1.0,
  );

  const perspSurface = stripComments(preprocess(WGSL_SURFACE, 0, 0));
  const reconstructPersp = compileFunction(
    perspSurface,
    "reconstructSceneEyeZ",
    {},
  );
  // Perspective depth in the packed target is on the camera's whole range
  // (floats 18/19), the scale the globe writes in every frustum. The tolerance
  // is the 24-bit pack's own step at that depth (d eyeZ = eyeZ^2 / near per
  // unit of depth), floored at 5 cm.
  const nearC = camFloats[18];
  const farC = camFloats[19];
  for (const eyeZ of [50.0, 500.0, 5000.0]) {
    const rawPersp = (farC * (eyeZ - nearC)) / (eyeZ * (farC - nearC));
    const roundTripP = reconstructPersp(
      unpackRaw(packRgba8Depth(rawPersp)),
      logNF,
      sliceNF,
    );
    const packStep = (eyeZ * eyeZ) / nearC / (255.0 * 255.0 * 255.0);
    assert.ok(
      Math.abs(roundTripP - eyeZ) < Math.max(0.05, 1.5 * packStep),
      `perspective eyeZ=${eyeZ} m packed on the camera range must round-trip within the pack step, got ${roundTripP}`,
    );
  }
  // The same seabed packed on the slice's range is not what the globe writes:
  // decoded on the camera range it misses by metres.
  const slicePacked =
    (sliceFar * (120.8 - sliceNear)) / (120.8 * (sliceFar - sliceNear));
  const sliceMisread = reconstructPersp(
    unpackRaw(packRgba8Depth(slicePacked)),
    logNF,
    sliceNF,
  );
  assert.ok(
    Math.abs(sliceMisread - 120.8) > 1.0,
    `the perspective decode reads the camera range, not the slice's (got ${sliceMisread})`,
  );
}

test("1. W3-D1 & W3-D2: Float32Array(2) log-depth and slice near/far packing without casts + < 1e-2 m LOG_DEPTH eye-Z round-trip", async () => {
  const drawUniformsSrc = readSourceLf(
    path.join(WEBGPU_DIR, "WebGPUOceanDrawUniforms.ts"),
  );
  assert.equal(drawUniformsSrc.includes("as unknown as"), false);
  await assertFloat32ArrayNearFarAndDepthRoundTrip();
});

function assertRefractionAndBackdropOpacity(surfaceSrc = WGSL_SURFACE) {
  const clean = stripComments(
    preprocess(surfaceSrc, ShaderDefine.LOG_DEPTH, 0),
  );
  const consts = readConstants(clean);
  const jerlovExtinctionSigma = compileFunction(
    clean,
    "jerlovExtinctionSigma",
    consts,
  );
  const evaluateBeerLambertTransmittance = compileFunction(
    clean,
    "evaluateBeerLambertTransmittance",
    { ...consts, __functions: { jerlovExtinctionSigma } },
  );
  const computeRefractedScreenUV = compileFunction(
    clean,
    "computeRefractedScreenUV",
    consts,
  );
  const composeOceanSurfaceAlpha = compileFunction(
    clean,
    "composeOceanSurfaceAlpha",
    consts,
  );

  const runRefractionStage = ({
    refractionActive = 1.0,
    globeDepthActive = 1.0,
    waterEyeZ = 12.0,
    depthAtUV,
    seabedColor = vec(0.82, 0.76, 0.58),
    jerlov = 1.0,
  }) => {
    const stage = compileFunction(clean, "sampleOceanRefractionStage", {
      ...consts,
      camera: {
        viewportSize: vec2(1920.0, 1080.0),
        logDepthNearFar: vec2(0.1, 1.0e8),
      },
      ocean: {
        viewRow0: vec4(1.0, 0.0, 0.0, 0.5),
        viewRow1: vec4(0.0, 1.0, 0.0, 50000.0),
        viewRow2: vec4(0.0, 0.0, 1.0, refractionActive),
        refractionParams: vec4(globeDepthActive, 0.0, 0.0, 0.0),
      },
      __functions: {
        computeRefractedScreenUV,
        jerlovExtinctionSigma,
        evaluateBeerLambertTransmittance,
        loadSceneEyeZAtUV: (uv) => depthAtUV(uv),
        sampleRefractionBackdropColor: () => seabedColor,
      },
    });
    return stage(
      vec4(960.0, 540.0, 0.5, 1.0 / waterEyeZ),
      waterEyeZ - 0.1 + 1.0,
      waterEyeZ,
      vec(0.25, -0.15, 0.956),
      vec(0.02, 0.08, 0.14),
      jerlov,
    );
  };

  const shallow = runRefractionStage({ depthAtUV: () => 16.0 });
  assert.equal(shallow.w, 1.0);
  assert.ok(shallow.y > shallow.x && shallow.z > shallow.x && shallow.y > 0.5);
  const shallowNeutral = runRefractionStage({
    depthAtUV: () => 16.0,
    seabedColor: vec(0.8, 0.8, 0.8),
  });
  assert.ok(
    shallowNeutral.z > shallowNeutral.y && shallowNeutral.y > shallowNeutral.x,
  );
  assert.ok(
    Math.abs(
      composeOceanSurfaceAlpha(0.12, 0.0, 0.95, shallow.w > 0.5) - 0.95,
    ) < 1e-6,
  );

  const foreground = runRefractionStage({ depthAtUV: () => 6.0 });
  assert.equal(foreground.w, 0.0);
  assert.ok(
    Math.abs(foreground.x - 0.02) < 1e-6 &&
      Math.abs(foreground.z - 0.14) < 1e-6,
  );
  assert.ok(
    Math.abs(
      composeOceanSurfaceAlpha(0.12, 0.0, 1.0, foreground.w > 0.5) - 0.16,
    ) < 1e-6,
  );

  const disabled = runRefractionStage({
    refractionActive: 0.0,
    depthAtUV: () => 16.0,
  });
  assert.equal(disabled.w, 0.0);

  const fallbackCenter = runRefractionStage({
    depthAtUV: (uv) => (Math.abs(uv.x - 0.5) < 1e-4 ? 20.0 : 5.0),
  });
  assert.equal(fallbackCenter.w, 1.0);
}

test("2. W3-ALPHA: Beer-Lambert seabed refraction, foreground silhouette rejection, and 0.28 fallbackAlpha floor on missing backdrop", () => {
  assertRefractionAndBackdropOpacity();
});

async function assertPerSliceBindGroupIsolation(transform) {
  const api = await loadOceanRenderer(transform ? { transform } : {});
  const { device, log } = createMipAwareDevice();
  const prim = makeOceanPrimitive();
  const { states } = await stepOceanFrames(
    api,
    device,
    log,
    prim,
    [0.0, 0.5, 1.0],
  );
  const cmd = states.at(-1).commandList[0];
  assert.ok(cmd && typeof cmd.bindGroupResolvers?.[0] === "function");

  const ctx = states.at(-1).context;
  const viewTexA = device.createTexture({
    label: "refract-A",
    size: [4, 4],
    format: "rgba16float",
    usage: 4,
  });
  const viewTexB = device.createTexture({
    label: "refract-B",
    size: [4, 4],
    format: "rgba16float",
    usage: 4,
  });
  const refrA = viewTexA.createView();
  const refrB = viewTexB.createView();
  const projNear = Matrix4.computePerspectiveFieldOfView(
    Math.PI / 3,
    1.5,
    0.5,
    1000.0,
    new Matrix4(),
  );
  const projFar = Matrix4.computePerspectiveFieldOfView(
    Math.PI / 4,
    1.5,
    1000.0,
    500000.0,
    new Matrix4(),
  );

  ctx._currentFrustumIndex = 0;
  ctx._currentFrustumNearFar = new Float32Array([0.5, 1000.0]);
  ctx._refractionSceneView = refrA;
  ctx._globeDepthView = refrA;
  ctx.uniformState.projection = projNear;
  const bg0 = cmd.bindGroupResolvers[0]();

  ctx._currentFrustumIndex = 1;
  ctx._currentFrustumNearFar = new Float32Array([1000.0, 500000.0]);
  ctx._refractionSceneView = refrB;
  ctx._globeDepthView = refrB;
  ctx.uniformState.projection = projFar;
  const bg1 = cmd.bindGroupResolvers[0]();

  assert.notEqual(bg0, bg1, "slice 0 and slice 1 need distinct GPUBindGroups");
  const camBuf0 = bg0.resolvedEntries.find((e) => e.binding === 0).buffer;
  const camBuf1 = bg1.resolvedEntries.find((e) => e.binding === 0).buffer;
  const oceanBuf0 = bg0.resolvedEntries.find((e) => e.binding === 1).buffer;
  const oceanBuf1 = bg1.resolvedEntries.find((e) => e.binding === 1).buffer;
  assert.notEqual(camBuf0, camBuf1);
  assert.notEqual(oceanBuf0, oceanBuf1);

  const cam0F = new Float32Array(camBuf0.bytes.buffer);
  const cam1F = new Float32Array(camBuf1.bytes.buffer);
  const oc0F = new Float32Array(oceanBuf0.bytes.buffer);
  const oc1F = new Float32Array(oceanBuf1.bytes.buffer);
  assert.notEqual(cam0F[0], cam1F[0]);
  assert.ok(
    Math.abs(oc0F[51] - 0.5) < 1e-6 && Math.abs(oc0F[55] - 1000.0) < 1e-3,
  );
  assert.ok(
    Math.abs(oc1F[51] - 1000.0) < 1e-3 && Math.abs(oc1F[55] - 500000.0) < 1.0,
  );
  assert.equal(
    bg0.descriptor.entries.find((e) => e.binding === 5).resource,
    refrA,
  );
  assert.equal(
    bg1.descriptor.entries.find((e) => e.binding === 5).resource,
    refrB,
  );

  api.destroyWebGPUOceanResources(prim);
  assert.equal(camBuf1.destroyed, true);
  assert.equal(oceanBuf1.destroyed, true);
}

test("3. MY-3: Multi-frustum per-slice UB isolation across frame reuse and teardown", async () => {
  await assertPerSliceBindGroupIsolation();
});

async function assertMrtTargetsAndEntryPoints(transform) {
  let hooked = 0;
  const combinedTransform = (file, text) => {
    let out = transform ? transform(file, text) : text;
    if (file.endsWith("WebGPUSceneFBTargetHelpers.ts")) {
      const normalized = out.replace(/\r\n/g, "\n");
      assert.ok(normalized.includes("let _mrtMode = true;"));
      hooked += 1;
      out = normalized.replace(
        "let _mrtMode = true;",
        "let _mrtMode = true; (globalThis as unknown as { __setOceanTestMrt?: (v: boolean) => void }).__setOceanTestMrt = (v: boolean) => { _mrtMode = v; };",
      );
    }
    return out;
  };
  try {
    const api = await loadOceanRenderer({ transform: combinedTransform });
    assert.equal(hooked, 1);
    globalThis.__setOceanTestMrt(true);
    const { device, log } = createMipAwareDevice();
    const prim = makeOceanPrimitive();
    await stepOceanFrames(api, device, log, prim, [0.0, 0.5, 1.0]);
    const renderMrt = log.pipelines.filter((p) => p.kind === "render").at(-1);
    assert.ok(renderMrt);
    assert.equal(renderMrt.descriptor.fragment.entryPoint, "fragmentMainMrt");
    assert.equal(renderMrt.descriptor.fragment.targets.length, 2);
    assert.equal(
      renderMrt.descriptor.fragment.targets[1].format,
      "rgba16float",
    );
    assert.equal(renderMrt.descriptor.fragment.targets[1].writeMask, 0xf);
    assert.match(renderMrt.label, /mrt=1/);

    const texBefore = log.liveTextures().length;
    const bufBefore = log.liveBuffers().length;
    globalThis.__setOceanTestMrt(false);
    await stepOceanFrames(api, device, log, prim, [1.5, 2.0]);
    const renderSingle = log.pipelines
      .filter((p) => p.kind === "render")
      .at(-1);
    assert.equal(renderSingle.descriptor.fragment.entryPoint, "fragmentMain");
    assert.equal(renderSingle.descriptor.fragment.targets.length, 1);
    assert.match(renderSingle.label, /mrt=0/);
    assert.equal(log.liveTextures().length, texBefore);
    assert.equal(log.liveBuffers().length, bufBefore);
  } finally {
    delete globalThis.__setOceanTestMrt;
  }
}

test("4. W3-D9, W3-D10 & MY-12: Dual-entry fragmentMainMrt writeMask 0xf without CAPTURE_MODE + Naga & uniformity validation", async () => {
  await assertMrtTargetsAndEntryPoints();

  const rendererSrc = readSourceLf(
    path.join(WEBGPU_DIR, "WebGPUOceanRenderer.ts"),
  );
  assert.equal(rendererSrc.includes("CAPTURE_MODE"), false);
  assert.equal(WGSL_SURFACE.includes("CAPTURE_MODE"), false);

  for (const [name, code] of [
    ["OceanInitialSpectrum", WGSL_INIT],
    ["OceanTwiddle", WGSL_TWIDDLE],
    ["OceanTimeSpectrum", WGSL_TIME],
    ["OceanIFFT", WGSL_IFFT],
    ["OceanStockhamIFFT", WGSL_STOCKHAM],
    ["OceanMerge", WGSL_MERGE],
    ["OceanSurface[default]", preprocess(WGSL_SURFACE, 0, 0)],
    [
      "OceanSurface[LOG_DEPTH]",
      preprocess(WGSL_SURFACE, ShaderDefine.LOG_DEPTH, 0),
    ],
  ]) {
    assert.doesNotThrow(() => validateWgsl(code), `Naga must validate ${name}`);
    const uniformity = analyzeDerivativeUniformity(code);
    assert.deepEqual(uniformity.violations ?? [], [], `uniformity ${name}`);
  }
});

const FRUSTUM_LOOP_PATH = path.join(
  WEBGPU_DIR,
  "WebGPUSceneRendererFrustumLoop.ts",
);
const FRUSTUM_LOOP_SOURCE = readSourceLf(FRUSTUM_LOOP_PATH);

// The bundled loop also exports the ocean's own depth resolver, so the fake
// ocean command reads the packed depth through the same module instance the
// loop publishes into, and the globe renderer's sea-lid record, so a scenario
// records the frame's globe draws in the module instance the loop reads.
const OCEAN_DEPTH_RESOLVER_EXPORT =
  '\nexport { resolveOceanRefractionDepthView, packOceanViewAndRefractionTail, setOceanAboveRefractionAltitude } from "./WebGPUOceanDrawUniforms.js";\n' +
  'export { markGlobePipelineLidsSea, noteGlobeDepthPipeline } from "./WebGPUGlobeSurfaceOceanTiers.js";\n';

// What a production colour entry's descriptor says about its fragment stage:
// the entry point that runs the sea lid.
const LIDDING_FRAGMENT_DESCRIPTOR = {
  fragment: { entryPoint: "fragmentMain" },
};

// The real globe renderer, bundled with the loop on request, so its tile-command
// build records the frame's draws into the same sea-lid module instance the
// loop reads. What the build reaches besides that record is a bounded fake (as
// `water-globe-camera-tail-ub.spec.mjs` fakes it); the pipeline a tile's pass is
// handed comes from a hook the spec sets.
const GLOBE_PIPELINE_HOOK = "__oceanRefractionSpecGlobePipeline";
const GLOBE_RENDERER_EXPORT =
  'export { WebGPUGlobeSurfaceRenderer } from "./WebGPUGlobeSurfaceRenderer.js";\n';
const GLOBE_RENDERER_REAL = [
  "WebGPUGlobeSurfaceRenderer.ts",
  "WebGPUGlobeSurfaceTypes.ts",
  "WebGPUGlobeWaterAndMaterialBindGroups.ts",
];
const GLOBE_RENDERER_STUBS = {
  "../../Scene/GlobeSurfaceTileProviderRendering.js":
    "export const isUndergroundVisible = (_tp, fs) => Boolean(fs?.cameraUnderground);",
  "./WebGPULogDepth.js":
    "export const recordLogDepthEncoder = () => {};\nexport const isWebGPULogDepthActive = () => false;\nexport const isWebGPUPickLogDepthActive = () => false;",
  "./WebGPUGlobeSurfaceWireframe.js":
    "export const selectWireframePipeline = () => null;\nexport const getOrCreateWireframeIndices = () => null;",
  "./WebGPUGlobeSurfaceTileBuffers.js":
    "export const getTileKey = (t) => `${t.level}_${t.x}_${t.y}`;\nexport const getOrCreateTileBuffers = () => ({ vertexBuffer: {}, indexBuffer: { size: 4800 }, indexCount: 1200, indexFormat: 'uint16', strideFloats: 6, strideBytes: 24, isQuantized: false, hasNormals: true, hasWebMercatorT: false, hasGeodeticSurfaceNormals: false, shadowCastUB: {} });\nexport const evictStaleResources = () => {};\nexport const removeImageryTexture = () => {};",
  "./WebGPUGlobeSurfacePipelines.js": [
    `export const selectPipeline = () => globalThis.${GLOBE_PIPELINE_HOOK} ?? null;`,
    ..."selectPickPipeline selectWireframePipeline selectDebugFragmentPipeline selectDepthOnlyBackFacePipeline selectTranslucentBackFacePipeline selectOpaqueBackFacePipeline selectDepthOnlyFrontFacePipeline selectCapturePipeline buildPipelineDescriptor descriptorToGPU warmDefaultPipelines scheduleUnderwaterTier2Warm"
      .split(" ")
      .map((k) => `export const ${k} = () => null;`),
  ].join("\n"),
  "./WebGPUGlobeSurfaceTileUB.js":
    "export const createTileUniformBuffer = () => ({ buffer: {}, offset: 0, size: 2000 });",
  "./WebGPUGlobeSurfaceCameraUB.js":
    "export const createCameraUniformBuffer = () => ({ buffer: {}, offset: 0, size: 1088 });",
};

// The real pipeline selection, bundled with the loop and the globe renderer on
// request: the real `WebGPUGlobeSurfacePipelines.ts` (the selectors,
// `resolveGlobePipelineEntry` with the renderer's stamp and mark, the
// descriptor builder and the previous-tier fallback lookup), the real
// wireframe module (both wireframe overlays' pipeline and line indices) and
// the real shader-define and pipeline-key modules. A shader module is an opaque object
// that names the ocean hi word of the host it was built for, as the real
// factory compiles it; the debug module is refused while the hook below is
// set, as a device without `primitive_index` refuses it. The material helpers
// return bounded values, so the real material override builds its pipeline on
// the fake device.
const GLOBE_DEBUG_MODULE_REFUSED_HOOK =
  "__oceanRefractionSpecDebugModuleRefused";
const GLOBE_PIPELINES_EXPORT =
  'export { GlobeOceanTierTransition, GlobeUnderwaterWarmPlan } from "./WebGPUGlobeSurfaceOceanTiers.js";\n';
const GLOBE_PIPELINES_REAL = [
  "WebGPUGlobeSurfacePipelines.ts",
  "WebGPUGlobeSurfaceWarmup.ts",
  "WebGPUGlobeSurfaceWireframe.ts",
  "WebGPUShaderDefines.ts",
  "WebGPUGlobeSurfacePipelineKey.ts",
];
const GLOBE_PIPELINES_STUBS = {
  ...Object.fromEntries(
    Object.entries(GLOBE_RENDERER_STUBS).filter(
      ([specifier]) =>
        specifier !== "./WebGPUGlobeSurfacePipelines.js" &&
        specifier !== "./WebGPUGlobeSurfaceWireframe.js",
    ),
  ),
  "./WebGPUGlobeSurfaceShaders.js": [
    "const hi = (host) => (host._enhancedOceanEnabled ? (host._underwaterOpticsEnabled ? 'ENHANCED_OCEAN|UNDERWATER_OPTICS' : 'ENHANCED_OCEAN') : '0');",
    "export const initShaderCache = () => {};",
    "export const getProductionShaderModule = (host) => ({ label: `production module hi=${hi(host)}` });",
    `export const getDebugFragmentShaderModule = (host) => (globalThis.${GLOBE_DEBUG_MODULE_REFUSED_HOOK} ? null : { label: \`debug-fragment module hi=\${hi(host)}\` });`,
    "export const getClipDistancesShaderModule = () => null;",
    "export const getMaterialShaderModule = (host) => ({ label: `material module hi=${hi(host)}` });",
    "export const resolveWaterProviderParity = () => false;",
    "export const oceanDefinesHi = (host) => (host._enhancedOceanEnabled ? 1 : 0);",
    "export const oceanDefinesExt = () => 0;",
  ].join("\n"),
  "./WebGPUGlobeMaterial.js": [
    "export const buildMaterialPrelude = () => ({ prelude: '', uboLayout: [], uboSize: 16, textureNames: [] });",
    "export const rewriteMaterialBody = (body) => body;",
    "export const assembleMaterialWGSLSource = () => '';",
    "export const packMaterialUBO = () => new Float32Array(4);",
    "export const aggregateCompositeUniforms = () => ({});",
    "export const resolveMaterialTextureView = () => null;",
    "export const warnGlobeMaterialFallback = () => {};",
  ].join("\n"),
};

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
// The accumulation's merge pipeline names its fragment stage; a test run alone
// must not depend on another test having installed the device harness first.
globalThis.GPUShaderStage ??= { VERTEX: 0x1, FRAGMENT: 0x2, COMPUTE: 0x4 };

/**
 * Run the real `executeFrustumLoop` over two frusta (near 0.5-1000 m, far
 * 1000-500000 m) against recording stubs. The fakes model depth CONTENT: the
 * live depth attachment and the packed globe-depth target each hold the name
 * of the last thing written into them, the post-globe clear drops the globe's
 * depth, the depth plane and the 3D Tiles main pass write their own, and the
 * packed target's view is ONE stable object whose `state` reads the target's
 * current content, as `WebGPUGlobeDepth.globeDepthTextureView` is.
 *
 * @param {Function} [mutate] Source transform applied to the loop module.
 * @param {object} [options]
 * @param {number[]} [options.oceanFrusta] Indices of the frusta whose OPAQUE
 *   list carries a deferred ocean surface command (default: the near one).
 * @param {string} [options.source] Loop module text to bundle.
 * @param {boolean} [options.clearGlobeDepth] The frame's post-globe clear
 *   (Cesium's default `depthTestAgainstTerrain = false` sets it).
 * @param {boolean} [options.useDepthPlane] Draw the depth plane after the clear.
 * @param {boolean} [options.tileMainCommand] The frustum has a 3D Tiles main
 *   command, so the tile pass writes depth and fires the depth-update hook.
 * @param {boolean} [options.nearOpaque] The near frustum has an ordinary
 *   opaque command besides the ocean (default true).
 * @param {boolean} [options.scenePicking] The scene has a picking object.
 * @param {string} [options.globePassDepth] What the globe pass writes into the
 *   depth attachment (default "globe", the seabed and terrain).
 * @param {object|null} [options.globe] The globe's dials, from `globeDials`
 *   (null models a scene without a globe): shown, the enhanced ocean, the
 *   provider's water mask, `showWaterEffect`, the scene mode, whether the
 *   FFT ocean's core is active this frame, and `drew`: the pipelines the
 *   globe's tiles drew their first pass with this frame, as the globe
 *   renderer records them while it builds the frame's tile commands
 *   ("enhanced": the entry's own pipeline, resolved for an enhanced entry;
 *   "fallback": a previous-tier pipeline never resolved for one).
 * @param {boolean} [options.debugShowDepthAsColor] The depth debug view.
 * @param {number} [options.frameNumber] The frame's number (default 1).
 * @param {object|null} [options.frameState] One frame-state object reused
 *   across frames, as a scene's is (default a new one).
 * @param {object|null} [options.module] A loop bundled by an earlier
 *   scenario, reused so module state (the globe's sea-lid record) carries
 *   across frames; `mutate` and `source` then do not apply.
 * @param {Function|null} [options.beforeLoop] Called with the bundled module,
 *   the frame state and the context after the dials are applied and before the
 *   loop runs: the globe renderer's records of this frame, or what an earlier
 *   frame left on the context.
 * @param {number|null} [options.cameraHeight] The camera's height above the
 *   ellipsoid in metres (default null: the scene's camera reports no height).
 * @param {boolean} [options.globeRenderer] Bundle the real globe renderer with
 *   the loop and export it.
 * @param {boolean} [options.globePipelines] Bundle the real globe renderer
 *   with the real pipeline selection (see `GLOBE_PIPELINES_STUBS`) and export
 *   the ocean tier classes it is built with.
 * @param {Array} [options.overrides] Rewrites of a real dependency, as the
 *   bundler takes them.
 * @returns {Promise<object>} What the loop did: captures, ocean draws, opaque
 *   draws, the command enabled flags afterwards, what the ocean read at draw
 *   time, the snapshot copies and the host call trace; and the module and
 *   frame state, for the next frame.
 */
async function runFrustumLoopScenario(
  mutate,
  {
    oceanFrusta = [0],
    source = FRUSTUM_LOOP_SOURCE,
    clearGlobeDepth = false,
    useDepthPlane = false,
    tileMainCommand = false,
    nearOpaque = true,
    scenePicking = true,
    globePassDepth = "globe",
    globePassDepths = null,
    globe = null,
    debugShowDepthAsColor = false,
    frameNumber = 1,
    frameState = null,
    module = null,
    beforeLoop = null,
    cameraHeight = null,
    globeRenderer = false,
    globePipelines = false,
    overrides = [],
  } = {},
) {
  const defaultConfiguration =
    !clearGlobeDepth &&
    !useDepthPlane &&
    !tileMainCommand &&
    nearOpaque &&
    scenePicking &&
    globePassDepth === "globe" &&
    globePassDepths === null &&
    globe === null &&
    cameraHeight === null &&
    !debugShowDepthAsColor;
  const mod =
    module ??
    (await bundle({
      path: FRUSTUM_LOOP_PATH,
      source:
        source +
        OCEAN_DEPTH_RESOLVER_EXPORT +
        (globeRenderer || globePipelines ? GLOBE_RENDERER_EXPORT : "") +
        (globePipelines ? GLOBE_PIPELINES_EXPORT : ""),
      real: [
        "Pass.js",
        // The loop's depth hand-off to the ocean (the no-surface target, the
        // frame's accumulation, whether a frustum copies the globe depth)
        // lives in this companion.
        "WebGPUSceneRendererFrustumDepthHelpers.ts",
        // The loop's opt-in cloud visibility-depth retention: real, so its
        // predicate answers as a page that sets nothing gets it, not as a
        // truthy stub.
        "WebGPUSceneVisibilityDepth.ts",
        "WebGPUOceanDrawUniforms.ts",
        "WebGPUGlobeSurfaceOceanTiers.ts",
        "WebGPUSceneRendererTransmissivePass.ts",
        "webgpuTypeHelpers.ts",
        ...(globeRenderer || globePipelines ? GLOBE_RENDERER_REAL : []),
        ...(globePipelines ? GLOBE_PIPELINES_REAL : []),
      ],
      mutate,
      label: "frustum-loop mutant",
      overrides,
      stubSources: {
        ...(globePipelines
          ? GLOBE_PIPELINES_STUBS
          : globeRenderer
            ? GLOBE_RENDERER_STUBS
            : {}),
        "./WebGPUSceneRenderer.js": `
        export function executeBatch(commands, count, _scene, context, passState) {
          for (let i = 0; i < count; i++) {
            const cmd = commands[i];
            if (cmd && cmd.enabled !== false) {
              cmd.execute(context, passState);
            }
          }
        }
        export function sortCommandsBackToFront() {}
        export function sortGaussianSplatsBackToFront() {}
      `,
        "./WebGPUPointCloudEyeDomeLighting.js": `
        export const prepareWebGPUPointCloudEDLCommands = () => 0;
        export const renderWebGPUPointCloudEDLCommands = () => {};
        export const finalizeWebGPUPointCloudEDLFrame = () => {};
      `,
        "./WebGPUSceneFBTargetHelpers.js": `
        export const isSceneFBMrtMode = () => false;
        export const makeSceneFBTargets = (format) => [{ format }];
      `,
        "./WebGPUSceneRendererFrustumState.js": `
        export function publishLogDepthEncodeNearFar() {}
        export function publishCurrentFrustumState(host, context, _us, i, near, far) {
          host._currentFrustumIndex = i;
          context._currentFrustumIndex = i;
          context._currentFrustumNearFar = new Float32Array([near, far]);
        }
      `,
      },
    }));

  let liveDepthState = "empty";
  let packedDepthState = "empty";
  const refractionCaptures = [];
  const pickDepthByFrustum = {};

  const makeFrustum = (near, far, opaqueList) => {
    const commands = Array.from({ length: 16 }, () => []);
    const indices = new Array(16).fill(0);
    commands[9] = opaqueList;
    indices[9] = opaqueList.length;
    return { near, far, commands, indices };
  };

  let oceanObservedPackedDepth = null;
  let oceanObservedCaptures = 0;
  // What the near ocean's refraction reads at draw time, through the ocean's
  // own resolver: the view it binds and that view's content then.
  let oceanObservedDepthView = null;
  let oceanObservedDepth = null;
  // Every write of context._globeDepthView, in order, as "stable" when it is
  // the packed target's one view object.
  const globeDepthViewWrites = [];
  const opaqueRuns = [];
  let oceanExecutions = 0;
  // What every ocean draw reads at draw time, in draw order.
  const oceanDrawDepths = [];
  // Float 61 of every ocean draw's real uniform pack (1: the frustum kept the
  // globe's depth in the attachment), in draw order.
  const oceanKeptFlags = [];
  // Float 59 of every ocean draw's real uniform pack (1: a captured refraction
  // scene is bound; -1: none, with the camera above the capture altitude; 0:
  // none), in draw order.
  const oceanRefractionFlags = [];
  const farOpaqueCmd = {
    enabled: true,
    execute() {
      opaqueRuns.push("far-opaque");
      liveDepthState = "far-opaque";
    },
  };
  const nearOpaqueCmd = {
    enabled: true,
    execute() {
      opaqueRuns.push("near-opaque");
      liveDepthState = "near-opaque";
    },
  };
  const makeOceanCmd = (isNear) => ({
    enabled: true,
    _isOceanSurface: true,
    execute() {
      oceanExecutions += 1;
      oceanDrawDepths.push(
        mod.resolveOceanRefractionDepthView(context)?.state ?? null,
      );
      const od = new Float32Array(76);
      mod.packOceanViewAndRefractionTail(
        { view: new Float64Array(16), currentFrustum: { x: 0.5, y: 1000 } },
        context,
        od,
      );
      oceanKeptFlags.push(od[61]);
      oceanRefractionFlags.push(od[59]);
      if (isNear) {
        oceanObservedPackedDepth = packedDepthState;
        oceanObservedCaptures = refractionCaptures.length;
        oceanObservedDepthView = mod.resolveOceanRefractionDepthView(context);
        oceanObservedDepth = oceanObservedDepthView?.state ?? null;
      }
      liveDepthState = isNear ? "near-ocean" : "far-ocean";
    },
  });
  const nearOceanCmd = makeOceanCmd(true);
  const farOceanCmd = makeOceanCmd(false);

  const frustumCommandsList = [
    makeFrustum(0.5, 1000.0, [
      ...(nearOpaque ? [nearOpaqueCmd] : []),
      ...(oceanFrusta.includes(0) ? [nearOceanCmd] : []),
    ]),
    makeFrustum(
      1000.0,
      500000.0,
      oceanFrusta.includes(1) ? [farOpaqueCmd, farOceanCmd] : [farOpaqueCmd],
    ),
  ];

  // The packed globe-depth target, its one stable view, and the textures the
  // loop creates (the ocean's globe-pass snapshot); a copy moves content.
  const packedTexture = {
    id: "packed-globe-depth",
    width: 1920,
    height: 1080,
    format: "rgba8unorm",
    get content() {
      return packedDepthState;
    },
    createView() {
      return {
        texture: packedTexture,
        get state() {
          return packedDepthState;
        },
      };
    },
  };
  const stablePackedView = {
    id: "packed-globe-depth-view",
    get state() {
      return packedDepthState;
    },
  };
  const createdTextures = [];
  const snapshotCopies = [];
  const device = {
    createTexture(descriptor) {
      const texture = {
        descriptor,
        // WebGPU zero-initialises every texture it creates.
        content: "zero-initialised",
        destroyed: false,
        destroy() {
          texture.destroyed = true;
        },
        createView() {
          return {
            texture,
            get state() {
              return texture.content;
            },
          };
        },
      };
      createdTextures.push(texture);
      return texture;
    },
    createShaderModule: (descriptor) => ({ descriptor }),
    createBindGroupLayout: (descriptor) => ({ descriptor }),
    createPipelineLayout: (descriptor) => ({ descriptor }),
    createRenderPipeline(descriptor) {
      mergePipelines.push(descriptor);
      return { descriptor };
    },
    createBindGroup: (descriptor) => ({ descriptor }),
  };
  // The accumulation's merge pass: a source texel that holds a surface is
  // written over the target, one that holds none leaves the target's texel.
  // Content names model the two kinds of texel: a nearer frustum's surfaces
  // over a farther frustum's read "<near> over <far>".
  const holdsNoSurface = (content) =>
    content === "cleared" ||
    content === "empty" ||
    content === "zero-initialised";
  const mergePasses = [];
  const mergePipelines = [];
  const encoder = {
    label: "enc",
    copyTextureToTexture(src, dst, size) {
      dst.texture.content = src.texture.content;
      snapshotCopies.push({
        content: src.texture.content,
        loopStep: context._currentFrustumIndex,
        size,
      });
    },
    beginRenderPass(descriptor) {
      let bindGroup = null;
      let pipeline = null;
      return {
        setPipeline(p) {
          pipeline = p;
        },
        setBindGroup(_index, group) {
          bindGroup = group;
        },
        draw(vertexCount) {
          const attachment = descriptor.colorAttachments[0];
          const target = attachment.view.texture;
          const src = bindGroup.descriptor.entries[0].resource.texture.content;
          mergePasses.push({
            loopStep: context._currentFrustumIndex,
            loadOp: attachment.loadOp,
            vertexCount,
            pipeline,
            source: src,
          });
          if (attachment.loadOp !== "load") {
            target.content = "cleared";
          }
          const base = target.content;
          target.content = holdsNoSurface(src)
            ? base
            : holdsNoSurface(base)
              ? src
              : `${src} over ${base}`;
        },
        end() {},
      };
    },
  };
  const engineLogs = [];
  const context = {
    log(level, message) {
      engineLogs.push({ level, message });
    },
    _msaaSamples: 1,
    _sceneHasTransmission: false,
    _currentCommandEncoder: encoder,
    scenePipelineFormat: "rgba16float",
    uniformState: { updatePass() {} },
    device,
    endCurrentRenderPass() {},
  };
  let globeDepthView = null;
  Object.defineProperty(context, "_globeDepthView", {
    enumerable: false,
    get: () => globeDepthView,
    set: (view) => {
      globeDepthViewWrites.push(
        view === null ? null : view === stablePackedView ? "stable" : "other",
      );
      globeDepthView = view;
    },
  });
  const scene = {
    mode: globe?.mode ?? 3,
    camera:
      cameraHeight === null
        ? { position: { z: 0 } }
        : {
            position: { z: 0 },
            positionCartographic: { height: cameraHeight },
          },
    globe: globe
      ? {
          show: globe.show,
          _surface: {
            _tileProvider: {
              enableEnhancedOcean: globe.enhancedOcean,
              hasWaterMask: globe.hasWaterMask,
              showWaterEffect: globe.showWaterEffect,
            },
          },
        }
      : undefined,
    _frameState: Object.assign(frameState ?? {}, {
      frameNumber,
      debugShowDepthAsColor,
      oceanFftActive: globe?.fftActive ?? true,
    }),
    _view: { frustumCommandsList },
    _picking: scenePicking
      ? {
          getPickDepth(_s, index) {
            return {
              update() {
                pickDepthByFrustum[index] = packedDepthState;
              },
            };
          },
        }
      : undefined,
  };
  const host = {
    _globeDepth: {
      globeDepthTexture: packedTexture,
      globeDepthTextureView: stablePackedView,
      executeCopyDepth() {
        packedDepthState = liveDepthState;
      },
      executeUpdateDepth() {
        packedDepthState = liveDepthState;
      },
    },
    _sceneFramebuffer: { colorTarget: { getDepthTexture: () => ({}) } },
    _oit: null,
    _translucentTileClassification: null,
    _cpuPassProfiler: { beginPass() {}, endPass() {} },
    _splatOITDeferral: false,
    _capturedFrustumRanges: [],
    _currentFrustumIndex: 0,
    _deferredOITSplats: null,
    _updateFrustumUniforms() {},
    _clearDepthStencil() {
      liveDepthState = "cleared";
    },
    _executePassCommands() {},
    _executeGlobePass() {
      liveDepthState =
        globePassDepths?.[context._currentFrustumIndex] ?? globePassDepth;
    },
    _renderDepthPlane() {
      liveDepthState = "depth-plane";
    },
    _execute3DTilePasses(_fc, _cfg, hook) {
      if (tileMainCommand) {
        liveDepthState = "tiles";
        if (hook) {
          hook();
        }
      }
    },
    _executeOpaquePass(fc) {
      const cmds = fc.commands[9];
      const n = fc.indices[9];
      for (let k = 0; k < n; k++) {
        if (cmds[k].enabled !== false) {
          cmds[k].execute(context, {});
        }
      }
    },
    _executeTranslucentPass() {},
    _captureRefractionScene(cfg) {
      if (!cfg.context._sceneHasTransmission) {
        return;
      }
      refractionCaptures.push({
        loopStep: cfg.context._currentFrustumIndex,
        packedDepthState,
      });
    },
    _resumeScenePass() {},
  };

  const trace = [];
  const traceCalls = (target, prefix) => {
    for (const key of Object.keys(target)) {
      const original = target[key];
      if (typeof original === "function") {
        target[key] = function (...args) {
          trace.push(`${prefix}.${key}`);
          return original.apply(this, args);
        };
      }
    }
  };
  traceCalls(host, "host");
  traceCalls(host._globeDepth, "globeDepth");
  traceCalls(context, "context");

  // The globe renderer records, while it builds the frame's tile commands and
  // so before the loop runs, the pipeline each tile writes its depth with; an
  // enhanced production entry's own pipeline is marked as lidding the sea when
  // it resolves.
  for (const kind of globe?.drew ?? []) {
    const pipeline = { label: `globe ${kind} pipeline` };
    if (kind === "enhanced") {
      mod.markGlobePipelineLidsSea({
        descriptor: LIDDING_FRAGMENT_DESCRIPTOR,
        pipeline,
        builtEnhanced: true,
      });
    } else if (kind !== "fallback") {
      throw new Error(`no globe draw model for ${kind}`);
    }
    mod.noteGlobeDepthPipeline(scene._frameState, pipeline);
  }
  beforeLoop?.(mod, scene._frameState, context);

  mod.executeFrustumLoop(
    host,
    {
      scene,
      context,
      passState: {},
      picking: false,
      useGlobeDepthFramebuffer: true,
      clearGlobeDepth,
      useDepthPlane,
      useInvertClassification: false,
      useOIT: false,
    },
    0.9999,
  );

  const result = {
    refractionCaptures,
    oceanExecutions,
    opaqueRuns,
    pickDepthByFrustum,
    trace,
    globeDepthViewWrites,
    oceanObservedDepthView,
    oceanObservedDepth,
    oceanObservedPackedDepth,
    oceanDrawDepths,
    oceanKeptFlags,
    oceanRefractionFlags,
    stablePackedView,
    createdTextures,
    snapshotCopies,
    mergePasses,
    mergePipelines,
    engineLogs,
    sceneHasTransmission: context._sceneHasTransmission,
    enabledFlags: [nearOpaqueCmd, nearOceanCmd, farOpaqueCmd, farOceanCmd].map(
      (cmd) => cmd.enabled,
    ),
    module: mod,
    frameState: scene._frameState,
  };
  if (
    defaultConfiguration &&
    oceanFrusta.length === 1 &&
    oceanFrusta[0] === 0
  ) {
    assert.deepEqual(refractionCaptures, [
      { loopStep: 1, packedDepthState: "near-opaque" },
    ]);
    assert.equal(context._sceneHasTransmission, false);
    assert.equal(oceanObservedPackedDepth, "near-opaque");
    assert.equal(oceanObservedCaptures, 1);
    assert.equal(
      oceanExecutions,
      1,
      "the deferred ocean draws exactly once, not also in the ordinary opaque pass",
    );
    assert.equal(pickDepthByFrustum[1], "far-opaque");
    assert.equal(pickDepthByFrustum[0], "near-ocean");
    assert.equal(nearOceanCmd.enabled, true);
  }
  return result;
}

test("5. W3-D8 & MY-11: Frustum-scoped pre-ocean refraction capture and post-ocean pickDepth repack", async () => {
  await runFrustumLoopScenario();
});

test("6. BEHAVIOURAL MUTANTS: M-D1, MY-1, MY-3, MY-11, MY-12, MY-15a, and MY-15b fail with AssertionError", async () => {
  const mD1 = mutation(
    "WebGPUOceanDrawUniforms.ts",
    "const hasEncodeNF = Boolean(encodeNF && encodeNF.length >= 2);",
    "const hasEncodeNF = Boolean((encodeNF as unknown as { x?: number })?.x !== undefined);",
  );
  await assert.rejects(
    async () => {
      await assertFloat32ArrayNearFarAndDepthRoundTrip(mD1);
    },
    { code: "ERR_ASSERTION" },
  );
  assert.equal(mD1.applied(), 1);

  const mY1 = mutateOrFail(
    WGSL_SURFACE,
    (s) =>
      s.replace(
        "if (ocean.viewRow2.w <= 0.5 || ocean.refractionParams.x <= 0.5)",
        "if (true || ocean.viewRow2.w <= 0.5 || ocean.refractionParams.x <= 0.5)",
      ),
    "MY-1 disable refraction",
  );
  assert.throws(() => assertRefractionAndBackdropOpacity(mY1), {
    code: "ERR_ASSERTION",
  });

  const mY3 = mutation(
    "WebGPUOceanDrawUniforms.ts",
    "if (sliceIndex <= 0) {",
    "if (true || sliceIndex <= 0) {",
  );
  await assert.rejects(
    async () => {
      await assertPerSliceBindGroupIsolation(mY3);
    },
    { code: "ERR_ASSERTION" },
  );
  assert.equal(mY3.applied(), 1);

  await assert.rejects(
    async () => {
      await runFrustumLoopScenario((s) =>
        s.replace(
          "if (\n        host._globeDepth &&\n        config.useGlobeDepthFramebuffer &&\n        scene._picking\n      )",
          "if (\n        false &&\n        host._globeDepth &&\n        config.useGlobeDepthFramebuffer &&\n        scene._picking\n      )",
        ),
      );
    },
    { code: "ERR_ASSERTION" },
  );

  // The render pipeline descriptor moved, unchanged, into the setup companion.
  const mY12 = mutation(
    "WebGPUOceanPipelineSetup.ts",
    "emitsGBuffer: mrtActive,",
    "emitsGBuffer: false,",
  );
  await assert.rejects(
    async () => {
      await assertMrtTargetsAndEntryPoints(mY12);
    },
    { code: "ERR_ASSERTION" },
  );
  assert.equal(mY12.applied(), 1);

  const mY15Fallback = mutateOrFail(
    WGSL_SURFACE,
    (s) =>
      s.replace(
        "return select(clamp(closeAlpha + foam * 0.90, 0.16, 1.0) * edgeAlpha, edgeAlpha, backdropValid);",
        "return clamp(closeAlpha + foam * 0.90, 0.16, 1.0) * edgeAlpha;",
      ),
    "MY-15a force fallbackAlpha",
  );
  assert.throws(() => assertRefractionAndBackdropOpacity(mY15Fallback), {
    code: "ERR_ASSERTION",
  });

  const mY15Opaque = mutateOrFail(
    WGSL_SURFACE,
    (s) =>
      s.replace(
        "return select(clamp(closeAlpha + foam * 0.90, 0.16, 1.0) * edgeAlpha, edgeAlpha, backdropValid);",
        "return edgeAlpha;",
      ),
    "MY-15b force edgeAlpha without backdrop",
  );
  assert.throws(() => assertRefractionAndBackdropOpacity(mY15Opaque), {
    code: "ERR_ASSERTION",
  });
});

test("7. W3-D8: with no ocean in the scene the loop captures nothing, mutates no command and draws each opaque command once", async () => {
  const r = await runFrustumLoopScenario(undefined, { oceanFrusta: [] });
  assert.deepEqual(r.refractionCaptures, []);
  assert.equal(r.sceneHasTransmission, false);
  assert.equal(r.oceanExecutions, 0);
  assert.deepEqual(
    [...r.opaqueRuns].sort(),
    ["far-opaque", "near-opaque"],
    "each ordinary opaque command draws exactly once",
  );
  assert.deepEqual(r.enabledFlags, [true, true, true, true]);
  assert.deepEqual(r.pickDepthByFrustum, {
    0: "near-opaque",
    1: "far-opaque",
  });
});

test("8. W3-D8: a capture is taken once for each frustum that carries an ocean surface and never for one that does not", async () => {
  const none = await runFrustumLoopScenario(undefined, { oceanFrusta: [] });
  const nearOnly = await runFrustumLoopScenario(undefined, {
    oceanFrusta: [0],
  });
  const farOnly = await runFrustumLoopScenario(undefined, {
    oceanFrusta: [1],
  });
  const both = await runFrustumLoopScenario(undefined, {
    oceanFrusta: [0, 1],
  });
  const scenarios = [none, nearOnly, farOnly, both];

  assert.deepEqual(
    scenarios.map((r) => r.refractionCaptures.length),
    [0, 1, 1, 2],
  );
  assert.deepEqual(
    scenarios.map((r) => r.oceanExecutions),
    [0, 1, 1, 2],
    "each ocean command draws once, in the deferred step only",
  );
  for (const r of scenarios) {
    assert.equal(r.sceneHasTransmission, false);
    assert.deepEqual(r.enabledFlags, [true, true, true, true]);
  }
});

test("9. W3-D8: BEHAVIOURAL MUTANTS fail with AssertionError (capture not scoped to ocean frusta, ocean drawn twice, capture repeated, ocean left disabled)", async () => {
  const rejectsAssert = (fn) => assert.rejects(fn, { code: "ERR_ASSERTION" });
  const sceneScenarios = async (mutate) => {
    const none = await runFrustumLoopScenario(mutate, { oceanFrusta: [] });
    assert.deepEqual(none.refractionCaptures, []);
    const both = await runFrustumLoopScenario(mutate, { oceanFrusta: [0, 1] });
    assert.equal(both.refractionCaptures.length, 2);
    assert.equal(both.oceanExecutions, 2);
    assert.deepEqual(both.enabledFlags, [true, true, true, true]);
  };
  const exactlyOnce = (from, to) => (source) => {
    const parts = source.split(from);
    if (parts.length !== 2) {
      // A plain Error, so a moved anchor fails the test instead of counting
      // as an AssertionError kill.
      throw new Error(`mutation anchor: ${from}`);
    }
    return parts.join(to);
  };

  // The capture block runs for every frustum, so a frustum with no ocean
  // surface captures too.
  await rejectsAssert(() =>
    sceneScenarios(
      exactlyOnce(
        "if (hasDeferredOceanSurface && oceanSurfaceCommands !== null) {",
        "if (((oceanSurfaceCommands ??= []), true)) {",
      ),
    ),
  );
  // The ocean command stays enabled through the ordinary opaque pass, so it
  // draws there and again in the deferred step.
  await rejectsAssert(() =>
    sceneScenarios(
      exactlyOnce(
        "(oceanSurfaceCommands[oi] as unknown as { enabled: boolean }).enabled =\n          false;",
        "(oceanSurfaceCommands[oi] as unknown as { enabled: boolean }).enabled =\n          true;",
      ),
    ),
  );
  // The pre-ocean capture is taken twice for the one frustum.
  await rejectsAssert(() =>
    sceneScenarios(
      exactlyOnce(
        "host._captureRefractionScene(config);\n      } finally {",
        "host._captureRefractionScene(config);\n        host._captureRefractionScene(config);\n      } finally {",
      ),
    ),
  );
  // The deferred command is never re-enabled after the frame.
  await rejectsAssert(() =>
    sceneScenarios(
      exactlyOnce(
        ").enabled = true;\n        }\n      }\n    }",
        ").enabled = false;\n        }\n      }\n    }",
      ),
    ),
  );
});

// A mutation helper whose anchor miss is a plain Error, so a moved anchor
// fails the test instead of counting as an AssertionError kill.
const exactlyOnceInLoop = (from, to) => (source) => {
  const parts = source.split(from);
  if (parts.length !== 2) {
    throw new Error(`mutation anchor: ${from}`);
  }
  return parts.join(to);
};
const rejectsWithAssertion = (fn) =>
  assert.rejects(fn, { code: "ERR_ASSERTION" });

test("10. W3-D8: the ocean reads, at draw time, the depth the pre-ocean repack wrote, through the frame's accumulated depth; nothing republishes the packed view, and the ocean arm of the repack is what decides when the scene has no picking object", async () => {
  // Without an ocean the loop publishes context._globeDepthView only where the
  // pre-ocean loop did: once per frustum after the globe pass.
  const none = await runFrustumLoopScenario(undefined, { oceanFrusta: [] });
  assert.deepEqual(none.globeDepthViewWrites, ["stable", "stable"]);
  // With an ocean in the near frustum nothing else is published either: the
  // repack rewrites the packed target in place.
  const near = await runFrustumLoopScenario(undefined, { oceanFrusta: [0] });
  assert.deepEqual(near.globeDepthViewWrites, ["stable", "stable"]);
  // The ocean reads the frame's accumulated depth, which the repack fed: the
  // ocean's own depth, written into the packed target afterwards for picking,
  // never reaches it.
  assert.notEqual(near.oceanObservedDepthView, near.stablePackedView);
  assert.equal(
    near.oceanObservedDepthView.texture.descriptor.label,
    "Ocean refraction accumulated depth",
  );
  assert.equal(
    near.oceanObservedDepth,
    "near-opaque",
    "the ocean measures its column to the near frustum's opaque depth",
  );
  assert.equal(near.oceanObservedDepthView.state, "near-opaque");
  assert.deepEqual(near.pickDepthByFrustum, {
    0: "near-ocean",
    1: "far-opaque",
  });
  assert.deepEqual(
    near.snapshotCopies.map((s) => [s.content, s.loopStep]),
    [["near-opaque", 1]],
    "the first ocean frustum of the frame starts the accumulation with one whole copy of its repack",
  );
  // With no picking object only the ocean arm of the repack can run it.
  const noPicking = await runFrustumLoopScenario(undefined, {
    oceanFrusta: [0],
    scenePicking: false,
  });
  assert.equal(noPicking.oceanObservedDepth, "near-opaque");
  assert.deepEqual(noPicking.pickDepthByFrustum, {});

  // The ocean arm made unreachable: without a picking object the ocean reads
  // the globe-pass depth instead of the opaque depth in front of it.
  await rejectsWithAssertion(async () => {
    const r = await runFrustumLoopScenario(
      exactlyOnceInLoop(
        "((hasDeferredOceanSurface && oceanRefractionDepthView === null) ||",
        "((false && hasDeferredOceanSurface && oceanRefractionDepthView === null) ||",
      ),
      { oceanFrusta: [0], scenePicking: false },
    );
    assert.equal(r.oceanObservedDepth, "near-opaque");
  });
  // The pre-ocean repack call removed: the ocean reads the globe pass.
  await rejectsWithAssertion(async () => {
    const r = await runFrustumLoopScenario(
      exactlyOnceInLoop(
        "        host._globeDepth.executeUpdateDepth(enc, depthSource);\n        // Without `pruneWork` the scene pass",
        "        // Without `pruneWork` the scene pass",
      ),
      { oceanFrusta: [0] },
    );
    assert.equal(r.oceanObservedDepth, "near-opaque");
  });
  // The ocean no longer deferred past the repack: it draws in the ordinary
  // opaque pass and reads the globe-pass depth.
  await rejectsWithAssertion(async () => {
    const r = await runFrustumLoopScenario(
      exactlyOnceInLoop(
        "(oceanSurfaceCommands[oi] as unknown as { enabled: boolean }).enabled =\n          false;",
        "(oceanSurfaceCommands[oi] as unknown as { enabled: boolean }).enabled =\n          true;",
      ),
      { oceanFrusta: [0] },
    );
    assert.equal(r.oceanObservedDepth, "near-opaque");
    assert.equal(r.oceanExecutions, 1);
  });
});

test("11. With globe depth cleared after the globe pass (the default depthTestAgainstTerrain = false), the ocean measures its column to the globe-pass depth, never to the depth plane, the cleared far plane or the 3D Tiles update, and only an ocean frustum pays for the copy", async () => {
  const cases = [
    { name: "depth plane", useDepthPlane: true, packed: "depth-plane" },
    { name: "no depth plane", useDepthPlane: false, packed: "cleared" },
    {
      name: "3D Tiles main command",
      useDepthPlane: true,
      tileMainCommand: true,
      packed: "tiles",
    },
  ];
  for (const c of cases) {
    const r = await runFrustumLoopScenario(undefined, {
      oceanFrusta: [0],
      clearGlobeDepth: true,
      useDepthPlane: c.useDepthPlane,
      tileMainCommand: c.tileMainCommand === true,
      nearOpaque: false,
    });
    assert.equal(
      r.oceanObservedPackedDepth,
      c.packed,
      `${c.name}: the packed target holds the post-clear depth at the ocean draw`,
    );
    assert.equal(
      r.oceanObservedDepth,
      "globe",
      `${c.name}: the ocean's refraction column ends on the globe-pass depth`,
    );
    assert.notEqual(r.oceanObservedDepthView, r.stablePackedView);
    assert.deepEqual(
      r.snapshotCopies.map((s) => s.content),
      ["globe"],
      `${c.name}: one snapshot of the globe-pass depth, in the ocean frustum`,
    );
    assert.equal(r.createdTextures.length, 1);
    const snapshot = r.createdTextures[0].descriptor;
    assert.deepEqual(snapshot.size, [1920, 1080, 1]);
    assert.equal(snapshot.format, "rgba8unorm");
    assert.equal(
      snapshot.usage,
      GPUTextureUsage.TEXTURE_BINDING |
        GPUTextureUsage.COPY_DST |
        GPUTextureUsage.RENDER_ATTACHMENT,
    );
    assert.deepEqual(
      r.mergePasses,
      [],
      `${c.name}: one ocean frustum, no merge`,
    );
    assert.deepEqual(
      r.oceanKeptFlags,
      [0],
      `${c.name}: the ocean writes its depth on the slice's scale where the frustum cleared globe depth`,
    );
    assert.equal(r.oceanExecutions, 1);
    assert.deepEqual(r.enabledFlags, [true, true, true, true]);
  }

  // An opaque model in front of the seabed does not shorten the column in
  // this configuration (it is drawn after the clear): the column still ends on
  // the globe-pass depth. That gap is a recorded row, not a hidden one.
  const withModel = await runFrustumLoopScenario(undefined, {
    oceanFrusta: [0],
    clearGlobeDepth: true,
    useDepthPlane: true,
  });
  assert.equal(withModel.oceanObservedDepth, "globe");

  // Two ocean frusta: the farther one starts the frame's accumulation with one
  // whole copy, the nearer one merges its globe-pass depth over it in one
  // load pass; one accumulation texture.
  const both = await runFrustumLoopScenario(undefined, {
    oceanFrusta: [0, 1],
    clearGlobeDepth: true,
    useDepthPlane: true,
  });
  assert.deepEqual(
    both.snapshotCopies.map((s) => s.loopStep),
    [0],
  );
  assert.deepEqual(
    both.mergePasses.map((m) => [m.loopStep, m.loadOp, m.vertexCount]),
    [[1, "load", 3]],
  );
  assert.equal(both.createdTextures.length, 1);
  assert.deepEqual(both.oceanKeptFlags, [0, 0]);

  // A cleared frame without an ocean pays nothing: no texture, no copy.
  const none = await runFrustumLoopScenario(undefined, {
    oceanFrusta: [],
    clearGlobeDepth: true,
    useDepthPlane: true,
  });
  assert.deepEqual(none.snapshotCopies, []);
  assert.deepEqual(none.createdTextures, []);
  assert.deepEqual(none.globeDepthViewWrites, ["stable", "stable"]);

  // depthTestAgainstTerrain = true (no clear): the accumulation starts from the
  // repack, which includes the opaque model in front of the seabed, and the
  // ocean writes its depth on the camera's scale (float 61 = 1).
  const kept = await runFrustumLoopScenario(undefined, { oceanFrusta: [0] });
  assert.deepEqual(
    kept.snapshotCopies.map((s) => s.content),
    ["near-opaque"],
  );
  assert.equal(kept.oceanObservedDepth, "near-opaque");
  assert.deepEqual(
    kept.oceanKeptFlags,
    [1],
    "the ocean writes its depth on the camera's scale where the frustum kept globe depth",
  );
});

// Far frustum (loop step 0): its globe pass draws the seabed tiles. Near
// frustum (loop step 1): its globe pass draws nearer tiles only, so the band's
// texel is empty there.
async function assertFrameCumulativeRefractionDepth(mutate, overrides = []) {
  for (const clearGlobeDepth of [true, false]) {
    const mode = clearGlobeDepth ? "cleared" : "kept";
    const r = await runFrustumLoopScenario(mutate, {
      overrides,
      oceanFrusta: [0, 1],
      clearGlobeDepth,
      useDepthPlane: clearGlobeDepth,
      nearOpaque: false,
      globePassDepths: ["far-seabed", "near-tiles"],
    });
    // In the kept frame the far frustum's opaque command writes after its
    // globe pass, so the far frustum's repack holds that model's depth.
    const farDepth = clearGlobeDepth ? "far-seabed" : "far-opaque";
    assert.deepEqual(
      r.oceanDrawDepths,
      [farDepth, `near-tiles over ${farDepth}`],
      `${mode}: the near ocean's band texel keeps the far frustum's surface under the near frustum's own`,
    );
    assert.deepEqual(
      r.snapshotCopies.map((s) => s.loopStep),
      [0],
      `${mode}: one whole copy, in the farthest ocean frustum`,
    );
    assert.deepEqual(
      r.mergePasses.map((m) => [m.loopStep, m.loadOp]),
      [[1, "load"]],
      `${mode}: one load pass in the nearer ocean frustum`,
    );
    assert.equal(r.mergePipelines.length, 1);
    assert.deepEqual(r.engineLogs, []);
    assert.deepEqual(
      r.oceanKeptFlags,
      clearGlobeDepth ? [0, 0] : [1, 1],
      `${mode}: float 61 is the frustum's own clear state`,
    );
  }
}

test("11b. Frame-cumulative refraction depth: water drawn in the near frustum over a seabed that only the far frustum's tiles drew ends its column on that seabed, in a cleared and in a kept frame; each frustum's write flag is its own clear state", async () => {
  await assertFrameCumulativeRefractionDepth(undefined);
});

test("11c. INERTNESS MUTANTS: a whole copy in every ocean frustum, the kept-frame accumulation made unreachable, and the write flag made unreachable each fail with AssertionError on their own case", async () => {
  // Every ocean frustum restarts the accumulation: the band texel is empty.
  // The accumulation the loop calls lives in its depth-helper companion.
  await assert.rejects(
    assertFrameCumulativeRefractionDepth(undefined, [
      {
        basename: "WebGPUSceneRendererFrustumDepthHelpers.ts",
        label: "accumulation restarted in every ocean frustum",
        mutate: exactlyOnceInLoop(
          "    encoder,\n    firstOfFrame,\n  );",
          "    encoder,\n    true,\n  );",
        ),
      },
    ]),
    {
      code: "ERR_ASSERTION",
      message:
        /cleared: the near ocean's band texel keeps the far frustum's surface/,
    },
  );
  // The kept frame never accumulates: the ocean reads the live packed target.
  await assert.rejects(
    assertFrameCumulativeRefractionDepth(
      exactlyOnceInLoop(
        "      if (\n        oceanRefractionDepthView === null &&\n        host._globeDepth &&",
        "      if (\n        false &&\n        oceanRefractionDepthView === null &&\n        host._globeDepth &&",
      ),
    ),
    {
      code: "ERR_ASSERTION",
      message:
        /kept: the near ocean's band texel keeps the far frustum's surface/,
    },
  );
  // The kept flag never published: the kept frame packs float 61 = 0.
  await assert.rejects(
    assertFrameCumulativeRefractionDepth(
      exactlyOnceInLoop(
        "        !(config.clearGlobeDepth && !debugDepthViz),\n      );",
        "        false && !(config.clearGlobeDepth && !debugDepthViz),\n      );",
      ),
    ),
    {
      code: "ERR_ASSERTION",
      message: /kept: float 61 is the frustum's own clear state/,
    },
  );
});

// The loop tells every ocean draw whether the camera is above the altitude at
// which the refraction scene is captured: with no captured scene bound, float
// 59 of the draw's pack reads -1 above it and 0 at or below it. `carried` is
// what the frame before left on the context.
async function assertLoopPublishesRefractionAltitude(mutate) {
  const flagsAt = async (cameraHeight, carried) => {
    const r = await runFrustumLoopScenario(mutate, {
      oceanFrusta: [0, 1],
      cameraHeight,
      beforeLoop: (mod, _frameState, context) => {
        if (carried !== undefined) {
          mod.setOceanAboveRefractionAltitude(context, carried);
        }
      },
    });
    assert.equal(r.oceanExecutions, 2, "both frusta draw their ocean");
    return r.oceanRefractionFlags;
  };
  assert.deepEqual(
    await flagsAt(600),
    [-1, -1],
    "above: every ocean draw of a frame 600 m above the water packs float 59 = -1",
  );
  assert.deepEqual(
    await flagsAt(300, true),
    [0, 0],
    "below: a frame 300 m above the water packs float 59 = 0, whatever the frame before left",
  );
  assert.deepEqual(
    await flagsAt(450, true),
    [0, 0],
    "at the altitude itself the refraction scene is still captured",
  );
  assert.deepEqual(
    await flagsAt(null, true),
    [0, 0],
    "a camera that reports no height reads as within the capture altitude",
  );
}

test("11d. Refraction-capture altitude: the loop tells every ocean draw whether the camera is above it, each frame, so float 59 reads -1 above 450 m with no captured scene and 0 at or below it or with the height unknown", async () => {
  await assertLoopPublishesRefractionAltitude(undefined);
});

test("11e. INERTNESS MUTANTS: the altitude flag never published, and published as above whatever the camera's height, each fail with AssertionError on their own case", async () => {
  await assert.rejects(
    assertLoopPublishesRefractionAltitude(
      exactlyOnceInLoop(
        "      setOceanAboveRefractionAltitude(context, !cameraWithinRefractionAltitude);",
        "      if (false) {\n        setOceanAboveRefractionAltitude(context, !cameraWithinRefractionAltitude);\n      }",
      ),
    ),
    {
      code: "ERR_ASSERTION",
      message: /above: every ocean draw of a frame 600 m above the water/,
    },
  );
  await assert.rejects(
    assertLoopPublishesRefractionAltitude(
      exactlyOnceInLoop(
        "      setOceanAboveRefractionAltitude(context, !cameraWithinRefractionAltitude);",
        "      setOceanAboveRefractionAltitude(context, true);",
      ),
    ),
    {
      code: "ERR_ASSERTION",
      message: /below: a frame 300 m above the water packs float 59 = 0/,
    },
  );
});

// What the ocean is handed in a frustum that cleared globe depth, by the
// camera's height and the frame's log-depth setting, and in a frustum that
// kept it. The hand-off does not stop at the altitude above which the
// refraction scene is no longer captured: the ocean's terrain test reads the
// globe-pass depth where globe depth was cleared, and its refraction column
// ends on the accumulated repack where it was kept.
async function assertGlobeDepthHandOffAtEveryAltitude(mutate) {
  const observedAt = async (cameraHeight, useLogDepth) =>
    (
      await runFrustumLoopScenario(mutate, {
        oceanFrusta: [0],
        clearGlobeDepth: true,
        nearOpaque: false,
        useDepthPlane: true,
        cameraHeight,
        frameState: useLogDepth === undefined ? null : { useLogDepth },
      })
    ).oceanObservedDepth;
  assert.equal(
    await observedAt(300, true),
    "globe",
    "near, log depth: 300 m above the water the ocean reads the globe-pass depth",
  );
  assert.equal(
    await observedAt(600, true),
    "globe",
    "high, log depth: 600 m above the water the ocean still reads the globe-pass depth",
  );
  assert.equal(
    await observedAt(600, false),
    "globe",
    "high, no log depth: and without the log depth buffer",
  );
  assert.equal(
    await observedAt(600, undefined),
    "globe",
    "high, setting unknown: and in a frame that does not say",
  );
  assert.equal(
    await observedAt(30000, true),
    "globe",
    "far above: and 30 km above the water",
  );
  assert.equal(
    await observedAt(null, true),
    "globe",
    "height unknown: and for a camera that reports no height",
  );

  // A frustum that kept globe depth: the texture the ocean reads at its draw,
  // and what it holds.
  const keptAt = async (cameraHeight, scenePicking) => {
    const r = await runFrustumLoopScenario(mutate, {
      oceanFrusta: [0],
      cameraHeight,
      scenePicking,
    });
    return [
      r.oceanObservedDepthView?.texture?.descriptor?.label ?? null,
      r.oceanObservedDepth,
    ];
  };
  const accumulatedRepack = [
    "Ocean refraction accumulated depth",
    "near-opaque",
  ];
  assert.deepEqual(
    await keptAt(300, true),
    accumulatedRepack,
    "kept, near: 300 m above the water the ocean reads the pre-ocean repack through the accumulated depth",
  );
  assert.deepEqual(
    await keptAt(600, true),
    accumulatedRepack,
    "kept, high: 600 m above the water the ocean still reads the accumulated depth",
  );
  assert.deepEqual(
    await keptAt(600, false),
    accumulatedRepack,
    "kept, high, no picking object: and the ocean's own arm of the repack still feeds it",
  );
}

test("11f. The ocean is handed the globe-pass depth at every camera altitude, with and without the log depth buffer, and the accumulated repack in a frustum that kept globe depth: above the refraction-capture altitude as below it", async () => {
  await assertGlobeDepthHandOffAtEveryAltitude(undefined);
});

test("11g. INERTNESS MUTANTS: the hand-off stopped above the refraction-capture altitude at the globe-pass snapshot, at the accumulation of a kept frustum and at the ocean's arm of the repack each fail with AssertionError on their own 600 m case", async () => {
  await assert.rejects(
    assertGlobeDepthHandOffAtEveryAltitude(
      exactlyOnceInLoop(
        "    const oceanReadsGlobePassDepth =\n      hasDeferredOceanSurface &&\n      !globeKeepsItsSea &&",
        "    const oceanReadsGlobePassDepth =\n      hasDeferredOceanSurface &&\n      cameraWithinRefractionAltitude &&\n      !globeKeepsItsSea &&",
      ),
    ),
    {
      code: "ERR_ASSERTION",
      message: /high, log depth: 600 m above the water/,
    },
  );
  await assert.rejects(
    assertGlobeDepthHandOffAtEveryAltitude(
      exactlyOnceInLoop(
        "      if (\n        oceanRefractionDepthView === null &&\n        host._globeDepth &&",
        "      if (\n        cameraWithinRefractionAltitude &&\n        oceanRefractionDepthView === null &&\n        host._globeDepth &&",
      ),
    ),
    {
      code: "ERR_ASSERTION",
      message: /kept, high: 600 m above the water/,
    },
  );
  await assert.rejects(
    assertGlobeDepthHandOffAtEveryAltitude(
      exactlyOnceInLoop(
        "((hasDeferredOceanSurface && oceanRefractionDepthView === null) ||",
        "((hasDeferredOceanSurface &&\n        cameraWithinRefractionAltitude &&\n        oceanRefractionDepthView === null) ||",
      ),
    ),
    {
      code: "ERR_ASSERTION",
      message: /kept, high, no picking object:/,
    },
  );
});

test("12. INERTNESS MUTANTS: the ocean routed back to the post-clear packed view, the snapshot never taken, and the snapshot taken in every frustum each fail with AssertionError", async () => {
  const cleared = async (mutate) => {
    for (const c of [
      { useDepthPlane: true },
      { useDepthPlane: false },
      { useDepthPlane: true, tileMainCommand: true },
    ]) {
      const r = await runFrustumLoopScenario(mutate, {
        oceanFrusta: [0],
        clearGlobeDepth: true,
        nearOpaque: false,
        ...c,
      });
      assert.equal(r.oceanObservedDepth, "globe");
    }
    const none = await runFrustumLoopScenario(mutate, {
      oceanFrusta: [],
      clearGlobeDepth: true,
      useDepthPlane: true,
    });
    assert.deepEqual(none.snapshotCopies, []);
    assert.deepEqual(none.createdTextures, []);
  };
  await cleared(undefined);
  // The ocean reads the published packed view again.
  await rejectsWithAssertion(() =>
    cleared(
      exactlyOnceInLoop(
        "setOceanRefractionDepthView(context, oceanRefractionDepthView);",
        "setOceanRefractionDepthView(context, null);",
      ),
    ),
  );
  // The globe-pass snapshot is never taken.
  await rejectsWithAssertion(() =>
    cleared(
      exactlyOnceInLoop(
        "        if (oceanReadsGlobePassDepth) {",
        "        if (false && oceanReadsGlobePassDepth) {",
      ),
    ),
  );
  // Every frustum takes the snapshot, ocean or not.
  await rejectsWithAssertion(() =>
    cleared(
      exactlyOnceInLoop(
        "    const oceanReadsGlobePassDepth =\n      hasDeferredOceanSurface &&\n      !globeKeepsItsSea &&\n      config.clearGlobeDepth &&\n      !debugDepthViz;",
        "    const oceanReadsGlobePassDepth = true;",
      ),
    ),
  );
});

// The refraction stage and its three depth helpers, compiled out of the shipped
// WGSL: the real `loadSceneEyeZAtUV` runs over a fake GlobeDepth texture, its
// `unpackGlobeDepthRaw` and `reconstructSceneEyeZ` are the shipped functions,
// and only `textureDimensions` and `textureLoad` are supplied by the spec.
function compileRefractionStageOverGlobeDepth(surfaceSrc, defines) {
  const clean = stripComments(preprocess(surfaceSrc, defines, 0));
  const consts = readConstants(clean);
  const jerlovExtinctionSigma = compileFunction(
    clean,
    "jerlovExtinctionSigma",
    consts,
  );
  const evaluateBeerLambertTransmittance = compileFunction(
    clean,
    "evaluateBeerLambertTransmittance",
    { ...consts, __functions: { jerlovExtinctionSigma } },
  );
  const computeRefractedScreenUV = compileFunction(
    clean,
    "computeRefractedScreenUV",
    consts,
  );
  const composeOceanSurfaceAlpha = compileFunction(
    clean,
    "composeOceanSurfaceAlpha",
    consts,
  );
  const unpackGlobeDepthRaw = compileFunction(
    clean,
    "unpackGlobeDepthRaw",
    consts,
  );
  const reconstructSceneEyeZ = compileFunction(
    clean,
    "reconstructSceneEyeZ",
    consts,
  );
  const globeDepth = { width: 8, height: 8, texel: () => vec4(0, 0, 0, 0) };
  const loadSceneEyeZAtUV = compileFunction(clean, "loadSceneEyeZAtUV", {
    ...consts,
    GlobeDepth: globeDepth,
    __functions: {
      textureDimensions: (texture) => vec2(texture.width, texture.height),
      textureLoad: (texture, coord) =>
        texture.texel(Math.trunc(coord.x), Math.trunc(coord.y)),
      unpackGlobeDepthRaw,
      reconstructSceneEyeZ,
    },
  });
  const logNearFar = vec2(0.1, 1.0e8);
  const sliceNear = 0.5;
  const sliceFar = 50000.0;
  const deepWaterBody = vec(0.02, 0.08, 0.14);
  const seabedColor = vec(0.82, 0.76, 0.58);

  // The packed texel a scene depth at `eyeZ` metres leaves in the globe-depth
  // target, in the encoding the variant's `reconstructSceneEyeZ` decodes.
  const packEyeZ = (eyeZ) => {
    if (defines === ShaderDefine.LOG_DEPTH) {
      return packRgba8Depth(
        Math.log2(eyeZ - logNearFar.x + 1.0) /
          Math.log2(logNearFar.y - logNearFar.x + 1.0),
      );
    }
    // Perspective depth is packed on the camera's whole range, as the globe
    // writes it in every frustum.
    return packRgba8Depth(
      (logNearFar.y * (eyeZ - logNearFar.x)) /
        (eyeZ * (logNearFar.y - logNearFar.x)),
    );
  };

  const runStage = ({ texel, waterEyeZ = 40.0 }) => {
    globeDepth.texel = () => texel;
    const stage = compileFunction(clean, "sampleOceanRefractionStage", {
      ...consts,
      camera: {
        viewportSize: vec2(1920.0, 1080.0),
        logDepthNearFar: logNearFar,
      },
      ocean: {
        viewRow0: vec4(1.0, 0.0, 0.0, sliceNear),
        viewRow1: vec4(0.0, 1.0, 0.0, sliceFar),
        viewRow2: vec4(0.0, 0.0, 1.0, 1.0),
        refractionParams: vec4(1.0, 0.0, 0.0, 0.0),
      },
      __functions: {
        computeRefractedScreenUV,
        jerlovExtinctionSigma,
        evaluateBeerLambertTransmittance,
        loadSceneEyeZAtUV,
        sampleRefractionBackdropColor: () => seabedColor,
      },
    });
    return stage(
      vec4(960.0, 540.0, 0.5, 1.0 / waterEyeZ),
      waterEyeZ - logNearFar.x + 1.0,
      waterEyeZ,
      vec(0.25, -0.15, 0.956),
      deepWaterBody,
      1.0,
    );
  };
  return { runStage, packEyeZ, composeOceanSurfaceAlpha, deepWaterBody };
}

// Where nothing lies behind the water the globe-depth target holds the packed
// no-surface value (0, 0, 0, 0). Through the shipped stage that texel is an
// absorbed column: the deep-water body, a valid backdrop, and a surface at the
// edge alpha, under log depth and under perspective depth. A real foreground
// texel in front of the water keeps an invalid backdrop.
function assertNoSurfaceTexelIsAnAbsorbedColumn(surfaceSrc = WGSL_SURFACE) {
  const closeAlpha = 0.12;
  const edgeAlpha = 0.95;
  for (const [name, defines] of [
    ["LOG_DEPTH", ShaderDefine.LOG_DEPTH],
    ["perspective", 0],
  ]) {
    const { runStage, packEyeZ, composeOceanSurfaceAlpha, deepWaterBody } =
      compileRefractionStageOverGlobeDepth(surfaceSrc, defines);

    const noSurface = runStage({ texel: vec4(0.0, 0.0, 0.0, 0.0) });
    assert.equal(
      noSurface.w,
      1.0,
      `${name}: a no-surface texel must flag a valid backdrop (w = 1)`,
    );
    for (const lane of ["x", "y", "z"]) {
      assert.ok(
        Math.abs(noSurface[lane] - deepWaterBody[lane]) < 1e-6,
        `${name}: a no-surface texel must return the deep-water body, lane ${lane} = ${noSurface[lane]}`,
      );
    }
    assert.ok(
      Math.abs(
        composeOceanSurfaceAlpha(
          closeAlpha,
          0.0,
          edgeAlpha,
          noSurface.w > 0.5,
        ) - edgeAlpha,
      ) < 1e-6,
      `${name}: the composed surface alpha over a no-surface texel must equal the edge alpha`,
    );
    // The control the assertion above is read against: an invalid backdrop
    // composes to the translucent fallback, well under the edge alpha.
    assert.ok(
      composeOceanSurfaceAlpha(closeAlpha, 0.0, edgeAlpha, false) <
        edgeAlpha - 0.1,
      `${name}: the fallback alpha must differ from the edge alpha, or the check above proves nothing`,
    );

    const foreground = runStage({ texel: packEyeZ(6.0) });
    assert.equal(
      foreground.w,
      0.0,
      `${name}: a real texel in front of the water keeps w = 0`,
    );
    assert.ok(
      Math.abs(
        composeOceanSurfaceAlpha(
          closeAlpha,
          0.0,
          edgeAlpha,
          foreground.w > 0.5,
        ) -
          0.16 * edgeAlpha,
      ) < 1e-6,
      `${name}: a foreground texel composes to the fallback alpha floor`,
    );

    const seabed = runStage({ texel: packEyeZ(100.0) });
    assert.equal(
      seabed.w,
      1.0,
      `${name}: a real seabed texel behind the water keeps a valid backdrop`,
    );
  }
}

test("13. The shipped refraction stage, fed a (0,0,0,0) globe-depth texel through the real load, unpack and reconstruct, returns the deep-water body with a valid backdrop and the edge alpha, under log depth and perspective; a real foreground texel keeps w = 0", () => {
  assertNoSurfaceTexelIsAnAbsorbedColumn();
  // The new branch made unreachable: the no-surface texel falls into the
  // foreground branch (eye depth -1 is not beyond the water) and the check fails.
  const unreachable = mutateOrFail(
    WGSL_SURFACE,
    (s) =>
      s.replace(
        "if (sceneEyeZCenter < 0.0) {",
        "if (false && sceneEyeZCenter < 0.0) {",
      ),
    "P2-1 no-surface branch unreachable",
  );
  assert.throws(() => assertNoSurfaceTexelIsAnAbsorbedColumn(unreachable), {
    code: "ERR_ASSERTION",
  });
});

// The ocean's draw-time bind-group resolver binds the context's refraction
// depth channel at binding 6 whenever one is set, for frustum slice 0 and for a
// later slice, and binds the published globe-depth view once it is cleared. The
// renderer and the draw-uniform module are one bundled instance; the renderer
// text carries an appended hand-off that exposes the instance's channel setter.
const DEPTH_CHANNEL_HANDOFF_KEY = "__oceanRefractionDepthChannelForSpec";
const FROM_CHANNEL_RESOLVER =
  "const liveGlobeDepthView = resolveOceanRefractionDepthView(context);";
const FROM_PUBLISHED_VIEW =
  "const liveGlobeDepthView = context._globeDepthView ?? null;";

async function assertBindingSixFollowsTheDepthChannel({
  channelIgnored = false,
} = {}) {
  let handoffs = 0;
  let reverted = 0;
  const transform = (file, text) => {
    let out = text.replace(/\r\n/g, "\n");
    if (file.endsWith("WebGPUOceanRenderer.ts")) {
      handoffs += 1;
      out +=
        `\nimport { setOceanRefractionDepthView as setChannelForSpec } from "./WebGPUOceanDrawUniforms.js";\n` +
        `(globalThis as Record<string, unknown>).${DEPTH_CHANNEL_HANDOFF_KEY} = setChannelForSpec;\n`;
    }
    if (channelIgnored && file.endsWith("WebGPUOceanDrawUniforms.ts")) {
      const parts = out.split(FROM_CHANNEL_RESOLVER);
      if (parts.length !== 3) {
        // A plain Error, so a moved anchor fails the test instead of counting
        // as an AssertionError kill.
        throw new Error(
          `mutation anchor (two sites): ${FROM_CHANNEL_RESOLVER}`,
        );
      }
      reverted += parts.length - 1;
      out = parts.join(FROM_PUBLISHED_VIEW);
    }
    return out;
  };
  const api = await loadOceanRenderer({ transform });
  const setChannel = globalThis[DEPTH_CHANNEL_HANDOFF_KEY];
  delete globalThis[DEPTH_CHANNEL_HANDOFF_KEY];
  if (handoffs !== 1 || reverted !== (channelIgnored ? 2 : 0)) {
    throw new Error("the spec's source transform did not apply as planned");
  }
  assert.equal(typeof setChannel, "function");

  const { device, log } = createMipAwareDevice();
  const prim = makeOceanPrimitive();
  const { states } = await stepOceanFrames(
    api,
    device,
    log,
    prim,
    [0.0, 0.5, 1.0],
  );
  const cmd = states.at(-1).commandList[0];
  assert.ok(cmd && typeof cmd.bindGroupResolvers?.[0] === "function");
  const ctx = states.at(-1).context;

  const makeView = (label) =>
    device
      .createTexture({ label, size: [4, 4], format: "rgba8unorm", usage: 4 })
      .createView();
  const publishedView = makeView("published packed globe depth");
  const snapshotView = makeView("globe-pass depth snapshot");
  assert.notEqual(publishedView, snapshotView);
  ctx._globeDepthView = publishedView;
  ctx._refractionSceneView = makeView("refraction scene");
  ctx._currentFrustumNearFar = new Float32Array([0.5, 1000.0]);
  const bindingSix = (bindGroup) =>
    bindGroup.descriptor.entries.find((entry) => entry.binding === 6).resource;

  setChannel(ctx, snapshotView);
  for (const frustumIndex of [0, 1]) {
    ctx._currentFrustumIndex = frustumIndex;
    assert.equal(
      bindingSix(cmd.bindGroupResolvers[0]()),
      snapshotView,
      `with the channel set, binding 6 is the channel's view at frustum ${frustumIndex}`,
    );
  }
  setChannel(ctx, null);
  for (const frustumIndex of [0, 1]) {
    ctx._currentFrustumIndex = frustumIndex;
    assert.equal(
      bindingSix(cmd.bindGroupResolvers[0]()),
      publishedView,
      `with the channel cleared, binding 6 is the published view at frustum ${frustumIndex}`,
    );
  }
  api.destroyWebGPUOceanResources(prim);
}

test("14. The real draw-time bind-group resolver binds the refraction depth channel's view at binding 6 for frustum 0 and 1, and the published globe-depth view once the channel is cleared; both resolver sites reverted to the published view fail with AssertionError", async () => {
  await assertBindingSixFollowsTheDepthChannel();
  await assert.rejects(
    () => assertBindingSixFollowsTheDepthChannel({ channelIgnored: true }),
    { code: "ERR_ASSERTION" },
  );
});

// ---------------------------------------------------------------------------
// The ocean's refraction depth over a globe that removes its sea under the FFT
// ocean (the lid) and over one that keeps it. The loop decides once per frame
// from the globe's dials; where the globe keeps its sea, every depth the globe
// wrote holds the sea surface, and the ocean is handed a 1x1 no-surface target
// in a frustum that clears globe depth and in one that keeps it.
// ---------------------------------------------------------------------------

// What a freshly created texture holds: WebGPU zero-initialises it, which is
// the packed no-surface value (0, 0, 0, 0).
const NO_SURFACE_STATE = "zero-initialised";

// The globe's dials as the loop reads them. The default is a shown classic
// globe (enhanced ocean off, no provider water mask) in 3D with the FFT core
// active.
const globeDials = (overrides = {}) => ({
  show: true,
  enhancedOcean: false,
  hasWaterMask: false,
  showWaterEffect: true,
  mode: 3,
  fftActive: true,
  ...overrides,
});
// Every term of the lid holds: the enhanced ocean over a provider water mask,
// in 3D, with the FFT core active.
const LIDDED_GLOBE = { enhancedOcean: true, hasWaterMask: true };

// The three post-globe configurations of a frustum that clears globe depth
// (the ones test 11 drives), and the one that keeps it.
const CLEARED_FRUSTA = [
  { name: "depth plane", useDepthPlane: true, packed: "depth-plane" },
  { name: "no depth plane", useDepthPlane: false, packed: "cleared" },
  {
    name: "3D Tiles main command",
    useDepthPlane: true,
    tileMainCommand: true,
    packed: "tiles",
  },
].map((c) => ({ ...c, clearGlobeDepth: true, nearOpaque: false }));
const KEPT_FRUSTA = [
  { name: "depth kept", packed: "near-opaque", clearGlobeDepth: false },
];
const frustaFor = (mode, quick) => {
  const all = mode === "cleared" ? CLEARED_FRUSTA : KEPT_FRUSTA;
  return quick ? all.slice(0, 1) : all;
};

// A frame over a globe that keeps its sea: the ocean's refraction reads the
// no-surface target, in the frustum that carries the ocean and nowhere else.
async function assertOceanReadsNoSurface(mutate, { mode, globe }, quick) {
  for (const c of frustaFor(mode, quick)) {
    const r = await runFrustumLoopScenario(mutate, {
      oceanFrusta: [0],
      clearGlobeDepth: c.clearGlobeDepth,
      useDepthPlane: c.useDepthPlane === true,
      tileMainCommand: c.tileMainCommand === true,
      nearOpaque: c.nearOpaque ?? true,
      globe: globeDials(globe),
    });
    assert.deepEqual(
      r.snapshotCopies,
      [],
      `${c.name}: no packed depth is copied where the globe keeps its sea`,
    );
    assert.equal(
      r.oceanObservedDepth,
      NO_SURFACE_STATE,
      `${c.name}: the ocean's refraction reads the no-surface target where the globe keeps its sea`,
    );
    assert.notEqual(r.oceanObservedDepthView, r.stablePackedView);
    // The picking repack is untouched: the packed target still holds this
    // frustum's post-globe depth at the ocean draw, the ocean just does not
    // read it.
    assert.equal(r.oceanObservedPackedDepth, c.packed, `${c.name}: packed`);
    assert.equal(r.createdTextures.length, 1, `${c.name}: one texture`);
    const created = r.createdTextures[0].descriptor;
    assert.deepEqual(created.size, [1, 1, 1]);
    assert.equal(created.format, "rgba8unorm");
    assert.equal(created.usage, GPUTextureUsage.TEXTURE_BINDING);
    assert.equal(r.oceanExecutions, 1);
    assert.deepEqual(r.enabledFlags, [true, true, true, true]);
    assert.equal(r.pickDepthByFrustum[0], "near-ocean");
  }
}

// A frame where the globe removes its sea (or there is no globe to remove it
// from): the accumulated path. A frustum that clears globe depth starts the
// frame's accumulated depth from the globe-pass depth, a frustum that keeps it
// from its own pre-ocean repack.
async function assertOceanReadsLiddedPath(mutate, { mode, globe }, quick) {
  for (const c of frustaFor(mode, quick)) {
    const r = await runFrustumLoopScenario(mutate, {
      oceanFrusta: [0],
      clearGlobeDepth: c.clearGlobeDepth,
      useDepthPlane: c.useDepthPlane === true,
      tileMainCommand: c.tileMainCommand === true,
      nearOpaque: c.nearOpaque ?? true,
      globe: globe === null ? null : globeDials(globe),
    });
    if (mode === "cleared") {
      assert.equal(
        r.oceanObservedDepth,
        "globe",
        `${c.name}: the lidded path reads the globe-pass snapshot`,
      );
      assert.deepEqual(
        r.snapshotCopies.map((s) => s.content),
        ["globe"],
        `${c.name}: the lidded path takes one snapshot copy`,
      );
      assert.equal(r.createdTextures.length, 1);
      assert.deepEqual(r.createdTextures[0].descriptor.size, [1920, 1080, 1]);
    } else {
      assert.equal(
        r.oceanObservedDepth,
        "near-opaque",
        `${c.name}: the lidded path reads the pre-ocean repack`,
      );
      assert.deepEqual(
        r.snapshotCopies.map((s) => s.content),
        ["near-opaque"],
        `${c.name}: the lidded path starts the frame's accumulation from the repack`,
      );
      assert.equal(r.createdTextures.length, 1);
      assert.deepEqual(r.createdTextures[0].descriptor.size, [1920, 1080, 1]);
    }
    assert.equal(r.oceanExecutions, 1);
    assert.deepEqual(r.enabledFlags, [true, true, true, true]);
  }
}

test("15. C1: a classic globe (enhanced ocean off), globe depth cleared after the globe pass, depth plane on or off: the ocean reads the no-surface target, no snapshot is copied, and it never observes the depth plane, the cleared plane, the 3D Tiles update or the globe", async () => {
  await assertOceanReadsNoSurface(undefined, { mode: "cleared", globe: {} });
  // Every depth the ocean could otherwise have read is a different state.
  const r = await runFrustumLoopScenario(undefined, {
    oceanFrusta: [0],
    clearGlobeDepth: true,
    useDepthPlane: true,
    nearOpaque: false,
    globe: globeDials(),
  });
  assert.deepEqual(r.oceanDrawDepths, [NO_SURFACE_STATE]);
  for (const forbidden of ["depth-plane", "cleared", "tiles", "globe"]) {
    assert.notEqual(r.oceanObservedDepth, forbidden);
  }
});

test("16. C2: a classic globe, globe depth kept (depthTestAgainstTerrain): the ocean reads the no-surface target, not the live repack that holds the globe's sea", async () => {
  await assertOceanReadsNoSurface(undefined, { mode: "kept", globe: {} });
});

test("17. C3: the enhanced ocean without a provider water mask, globe depth cleared: the ocean reads the no-surface target", async () => {
  await assertOceanReadsNoSurface(undefined, {
    mode: "cleared",
    globe: { enhancedOcean: true },
  });
});

test("18. C4: the enhanced ocean without a provider water mask, globe depth kept: the ocean reads the no-surface target", async () => {
  await assertOceanReadsNoSurface(undefined, {
    mode: "kept",
    globe: { enhancedOcean: true },
  });
});

test("19. C5 (negative control): the enhanced ocean over a water mask, 3D, FFT core active, globe depth cleared: the globe lids its sea, so the ocean reads the globe-pass snapshot, with one copy", async () => {
  await assertOceanReadsLiddedPath(undefined, {
    mode: "cleared",
    globe: LIDDED_GLOBE,
  });
});

test("20. C6 (negative control): the same lidded globe with depth kept: the ocean reads the pre-ocean repack through the frame's accumulated depth", async () => {
  await assertOceanReadsLiddedPath(undefined, {
    mode: "kept",
    globe: LIDDED_GLOBE,
  });
});

test("21. C7: the enhanced ocean over a water mask in Columbus view (no core radius, so no lid): the ocean reads the no-surface target, cleared and kept", async () => {
  const globe = { ...LIDDED_GLOBE, mode: 1 };
  await assertOceanReadsNoSurface(undefined, { mode: "cleared", globe });
  await assertOceanReadsNoSurface(undefined, { mode: "kept", globe });
});

test("22. C8: through the shipped stage, the texel the loop hands the ocean over a globe that keeps its sea returns the open-water body with a valid backdrop and the edge alpha at crest, rest and trough height; the globe's own sea texel returns the near-clear column at a crest and the fallback at a trough, which is the defect", async () => {
  const closeAlpha = 0.12;
  const edgeAlpha = 0.95;
  const logStage = compileRefractionStageOverGlobeDepth(
    WGSL_SURFACE,
    ShaderDefine.LOG_DEPTH,
  );
  // The globe's sea surface at h = 0, 600 m below a nadir camera.
  const seaTexel = logStage.packEyeZ(600.0);
  const texelOf = (state) => {
    if (state === NO_SURFACE_STATE) {
      return vec4(0.0, 0.0, 0.0, 0.0);
    }
    if (state === "globe") {
      return seaTexel;
    }
    throw new Error(`no texel model for the depth state ${state}`);
  };
  const luminance = (c) => 0.2126 * c.x + 0.7152 * c.y + 0.0722 * c.z;

  const r = await runFrustumLoopScenario(undefined, {
    oceanFrusta: [0],
    clearGlobeDepth: true,
    useDepthPlane: true,
    nearOpaque: false,
    globe: globeDials(),
  });
  const handed = texelOf(r.oceanObservedDepth);
  for (const [name, defines] of [
    ["LOG_DEPTH", ShaderDefine.LOG_DEPTH],
    ["perspective", 0],
  ]) {
    const stage = compileRefractionStageOverGlobeDepth(WGSL_SURFACE, defines);
    for (const waterEyeZ of [598.0, 600.0, 602.0]) {
      const out = stage.runStage({ texel: handed, waterEyeZ });
      assert.equal(
        out.w,
        1.0,
        `${name}, water at ${waterEyeZ} m: a valid backdrop over the no-surface target`,
      );
      for (const lane of ["x", "y", "z"]) {
        assert.ok(
          Math.abs(out[lane] - stage.deepWaterBody[lane]) < 1e-6,
          `${name}, water at ${waterEyeZ} m: the open-water body, lane ${lane} = ${out[lane]}`,
        );
      }
      assert.ok(
        Math.abs(
          stage.composeOceanSurfaceAlpha(
            closeAlpha,
            0.0,
            edgeAlpha,
            out.w > 0.5,
          ) - edgeAlpha,
        ) < 1e-6,
        `${name}, water at ${waterEyeZ} m: the edge alpha`,
      );
    }
  }

  // The defect the gate removes, recorded through the same stage: the globe's
  // own sea texel read as a seabed. A 2 m crest sees a near-clear column (the
  // globe's colour shows through, light), a 2 m trough lies behind the "seabed"
  // and takes the fallback body (dark), with a hard edge on the h = 0 contour.
  const crest = logStage.runStage({ texel: seaTexel, waterEyeZ: 598.0 });
  const trough = logStage.runStage({ texel: seaTexel, waterEyeZ: 602.0 });
  const open = logStage.runStage({
    texel: vec4(0.0, 0.0, 0.0, 0.0),
    waterEyeZ: 598.0,
  });
  assert.equal(crest.w, 1.0, "a crest reads a valid backdrop on the sea texel");
  assert.ok(
    luminance(crest) > 5.0 * luminance(logStage.deepWaterBody),
    `a crest over the globe's sea texel is light (${luminance(crest)})`,
  );
  assert.equal(
    trough.w,
    0.0,
    "a trough reads a surface in front: the fallback",
  );
  assert.ok(
    luminance(trough) <= luminance(logStage.deepWaterBody) + 1e-6,
    "a trough takes the dark deep body",
  );
  assert.ok(
    luminance(crest) > 5.0 * luminance(open),
    "the no-surface target at the same crest is dark, so the gate changes the frame",
  );
  assert.ok(
    stageAlphaDiffers(logStage, trough, closeAlpha, edgeAlpha),
    "the trough composes to the translucent fallback, well under the edge alpha",
  );
});

function stageAlphaDiffers(stage, out, closeAlpha, edgeAlpha) {
  return (
    stage.composeOceanSurfaceAlpha(closeAlpha, 0.0, edgeAlpha, out.w > 0.5) <
    edgeAlpha - 0.1
  );
}

// Each term of the lid, alone, makes the globe keep its sea: with every other
// term holding, the ocean reads the no-surface target. A globe that is not
// shown, or no globe, has no sea to mistake and takes today's path.
const KEEPING_CASES = [
  { id: "C1", mode: "cleared", globe: {} },
  { id: "C2", mode: "kept", globe: {} },
  { id: "C3", mode: "cleared", globe: { enhancedOcean: true } },
  { id: "C4", mode: "kept", globe: { enhancedOcean: true } },
  { id: "C7c", mode: "cleared", globe: { ...LIDDED_GLOBE, mode: 1 } },
  { id: "C7k", mode: "kept", globe: { ...LIDDED_GLOBE, mode: 1 } },
  {
    id: "C9a",
    mode: "cleared",
    globe: { ...LIDDED_GLOBE, showWaterEffect: false },
  },
  { id: "C9b", mode: "kept", globe: { ...LIDDED_GLOBE, fftActive: false } },
  {
    id: "C9c",
    mode: "cleared",
    globe: { enhancedOcean: false, hasWaterMask: true },
  },
  // K7: every scene-level term of the lid holds, but this frame's tiles drew
  // their first pass with a previous-tier fallback, which has no lid, while
  // the enhanced pipelines compile (or after a compile failed for good).
  {
    id: "C11c",
    mode: "cleared",
    globe: { ...LIDDED_GLOBE, drew: ["enhanced", "fallback"] },
  },
  { id: "C11k", mode: "kept", globe: { ...LIDDED_GLOBE, drew: ["fallback"] } },
];
const LIDDED_CASES = [
  { id: "C5", mode: "cleared", globe: LIDDED_GLOBE },
  { id: "C6", mode: "kept", globe: LIDDED_GLOBE },
  { id: "C10c", mode: "cleared", globe: { show: false } },
  { id: "C10k", mode: "kept", globe: { show: false } },
  { id: "C10n", mode: "cleared", globe: null },
];

test("23. Each lid term alone makes the globe keep its sea (water effect off, FFT core inactive, a classic globe over a water mask), and a hidden globe or no globe takes the path of a globe that lids its sea", async () => {
  for (const c of KEEPING_CASES) {
    await assertOceanReadsNoSurface(undefined, c);
  }
  for (const c of LIDDED_CASES) {
    await assertOceanReadsLiddedPath(undefined, c);
  }
});

test("24. Over a globe that keeps its sea every ocean frustum reads the one no-surface target (no per-frustum texture, no copy), and the picking repack runs exactly as before", async () => {
  const both = await runFrustumLoopScenario(undefined, {
    oceanFrusta: [0, 1],
    clearGlobeDepth: true,
    useDepthPlane: true,
    globe: globeDials(),
  });
  assert.deepEqual(both.snapshotCopies, []);
  assert.deepEqual(both.mergePasses, []);
  assert.deepEqual(both.oceanDrawDepths, [NO_SURFACE_STATE, NO_SURFACE_STATE]);
  // The write flag follows the frustum's clear state over this globe too.
  assert.deepEqual(both.oceanKeptFlags, [0, 0]);
  assert.equal(both.createdTextures.length, 1);
  assert.equal(both.oceanExecutions, 2);

  // Without an ocean the globe's dials cost nothing: no texture, no copy.
  const none = await runFrustumLoopScenario(undefined, {
    oceanFrusta: [],
    clearGlobeDepth: true,
    useDepthPlane: true,
    globe: globeDials(),
  });
  assert.deepEqual(none.createdTextures, []);
  assert.deepEqual(none.snapshotCopies, []);

  // Kept frustum: with a picking object the picking repack runs (the packed
  // target holds the opaque depth at the ocean draw) and the post-ocean repack
  // follows; without one nothing repacks, since the ocean no longer asks for
  // the pre-ocean repack. Either way the ocean reads the no-surface target.
  const picking = await runFrustumLoopScenario(undefined, {
    oceanFrusta: [0],
    globe: globeDials(),
  });
  assert.equal(picking.oceanObservedPackedDepth, "near-opaque");
  assert.equal(picking.oceanObservedDepth, NO_SURFACE_STATE);
  assert.deepEqual(picking.pickDepthByFrustum, {
    0: "near-ocean",
    1: "far-opaque",
  });
  const noPicking = await runFrustumLoopScenario(undefined, {
    oceanFrusta: [0],
    scenePicking: false,
    globe: globeDials(),
  });
  assert.equal(noPicking.oceanObservedPackedDepth, "globe");
  assert.equal(noPicking.oceanObservedDepth, NO_SURFACE_STATE);
  assert.deepEqual(noPicking.pickDepthByFrustum, {});
});

// The text each mutant below replaces, and the text it puts in. Each anchor is
// checked to occur exactly once in the shipped loop, so a mutant never applies
// at two sites or at none.
const D2_MUTANTS = {
  A1: {
    note: "the gate made unreachable: the globe is never taken to keep its sea",
    from: "  const globeKeepsItsSea = globeShown && !globeLidsItsSea;",
    to: "  const globeKeepsItsSea = false && globeShown && !globeLidsItsSea;",
    red: [
      "C1",
      "C2",
      "C3",
      "C4",
      "C7c",
      "C7k",
      "C9a",
      "C9b",
      "C9c",
      "C11c",
      "C11k",
    ],
    reason: {
      cleared: /no packed depth is copied/,
      kept: /no packed depth is copied/,
    },
  },
  A2: {
    note: "the no-surface hand-off skipped in frusta that keep globe depth",
    from: "= oceanSeesNoSurface\n      ? getOceanNoSurfaceDepthView(context)",
    to: "= oceanSeesNoSurface && config.clearGlobeDepth && !debugDepthViz\n      ? getOceanNoSurfaceDepthView(context)",
    red: ["C2", "C4", "C7k", "C9b", "C11k"],
    reason: {
      cleared: /reads the no-surface target/,
      kept: /no packed depth is copied/,
    },
  },
  A3: {
    note: "the snapshot copy taken where the globe keeps its sea",
    from: "      hasDeferredOceanSurface &&\n      !globeKeepsItsSea &&\n      config.clearGlobeDepth &&",
    to: "      hasDeferredOceanSurface &&\n      config.clearGlobeDepth &&",
    red: ["C1", "C3", "C7c", "C9a", "C9c", "C11c"],
    reason: {
      cleared: /no packed depth is copied/,
      kept: /no packed depth is copied/,
    },
  },
  A4: {
    note: "the provider water-mask term dropped from the lid",
    from: "    Boolean(tileProvider.hasWaterMask) &&\n",
    to: "",
    red: ["C3", "C4"],
    reason: {
      cleared: /no packed depth is copied/,
      kept: /no packed depth is copied/,
    },
  },
  A5: {
    note: "the 3D term dropped from the lid",
    from: "    scene.mode === 3 /* SceneMode.SCENE3D */ &&\n",
    to: "",
    red: ["C7c", "C7k"],
    reason: {
      cleared: /no packed depth is copied/,
      kept: /no packed depth is copied/,
    },
  },
  A6: {
    note: "the showWaterEffect term dropped from the lid",
    from: "    Boolean(tileProvider.hasWaterMask) &&\n    tileProvider.showWaterEffect === true &&\n",
    to: "    Boolean(tileProvider.hasWaterMask) &&\n",
    red: ["C9a"],
    reason: {
      cleared: /no packed depth is copied/,
      kept: /no packed depth is copied/,
    },
  },
  A7: {
    note: "the FFT-core term dropped from the lid",
    from: "    scene._frameState?.oceanFftActive === true &&\n",
    to: "",
    red: ["C9b"],
    reason: {
      cleared: /no packed depth is copied/,
      kept: /no packed depth is copied/,
    },
  },
  A8: {
    note: "the enhanced-ocean term dropped from the lid",
    from: "    tileProvider.enableEnhancedOcean === true &&\n",
    to: "",
    red: ["C9c"],
    reason: {
      cleared: /no packed depth is copied/,
      kept: /no packed depth is copied/,
    },
  },
  A9: {
    note: "a hidden globe taken for a shown one",
    from: "  const globeShown = scene.globe?.show === true;",
    to: "  const globeShown = scene.globe !== undefined;",
    red: ["C10c", "C10k"],
    reason: { cleared: /lidded path/, kept: /lidded path/ },
  },
  A10: {
    note: "the frame's fallback draws dropped from the lid",
    from: "    tileProvider.showWaterEffect === true &&\n    !globeDrewSeaWithoutLid(scene._frameState)\n",
    to: "    tileProvider.showWaterEffect === true\n",
    red: ["C11c", "C11k"],
    reason: {
      cleared: /no packed depth is copied/,
      kept: /no packed depth is copied/,
    },
  },
};

// The anchors of the older inertness mutants (test 12) that sit in the
// decision block this change reworked.
const TEST_12_ANCHORS = {
  "oceanReadsGlobePassDepth = true":
    "    const oceanReadsGlobePassDepth =\n      hasDeferredOceanSurface &&\n      !globeKeepsItsSea &&\n      config.clearGlobeDepth &&\n      !debugDepthViz;",
  "snapshot never taken": "        if (oceanReadsGlobePassDepth) {",
  "hand-off to null":
    "setOceanRefractionDepthView(context, oceanRefractionDepthView);",
};

test("25. Every mutation anchor of the globe-gate mutants and of the decision block's older mutants occurs exactly once in the shipped loop", () => {
  const anchors = [
    ...Object.entries(D2_MUTANTS).map(([id, m]) => [id, m.from]),
    ...Object.entries(TEST_12_ANCHORS),
  ];
  for (const [name, from] of anchors) {
    assert.equal(
      FRUSTUM_LOOP_SOURCE.split(from).length - 1,
      1,
      `anchor ${name} must occur exactly once in the loop source`,
    );
  }
  // And each mutant changes the text it is applied to.
  for (const [id, m] of Object.entries(D2_MUTANTS)) {
    assert.notEqual(m.from, m.to, `${id} must change the source`);
  }
});

test("26. D2 INERTNESS MUTANTS: the gate made unreachable (A1), the no-surface hand-off skipped in kept frusta (A2), the snapshot copied where the globe keeps its sea (A3), each lid term dropped (A4-A8) or a hidden globe taken for a shown one (A9), and the frame's fallback draws dropped from the lid (A10) turn exactly their own cases red, each on its own assertion", async () => {
  const allCases = [
    ...KEEPING_CASES.map((c) => ({ ...c, runner: assertOceanReadsNoSurface })),
    ...LIDDED_CASES.map((c) => ({ ...c, runner: assertOceanReadsLiddedPath })),
  ];
  for (const [id, m] of Object.entries(D2_MUTANTS)) {
    const mutate = exactlyOnceInLoop(m.from, m.to);
    // The cases of one mutant run concurrently: each bundles its own copy of
    // the mutated loop in memory and shares no state.
    const outcomes = await Promise.all(
      allCases.map(async (c) => {
        try {
          await c.runner(mutate, c, true);
          return { c, error: null };
        } catch (error) {
          return { c, error };
        }
      }),
    );
    const red = [];
    for (const { c, error } of outcomes) {
      if (error === null) {
        continue;
      }
      // An anchor miss or a crash is a failure, never a kill.
      assert.equal(
        error?.code,
        "ERR_ASSERTION",
        `${id} ${c.id}: the mutant must fail on an assertion, got ${error?.stack}`,
      );
      assert.match(
        error.message,
        m.reason[c.mode],
        `${id} ${c.id}: red for its own reason`,
      );
      red.push(c.id);
    }
    assert.deepEqual(
      red,
      m.red,
      `${id} (${m.note}) turns exactly its own cases red`,
    );
  }
});

// K7: the gate follows what the globe drew this frame. One bundled loop, with
// the real globe renderer in the same bundle, and one frame-state object carry
// across frames, as a scene's do. Before each frame's loop the real
// `createTileCommands` builds one tile per pipeline it is handed (the pipeline
// selection is the hook), which is where the renderer records what a tile's
// first pass draws with; an entry's resolution goes through the real
// `_noteEnhancedOceanPipelineResolved`.
const globeRenderers = new WeakMap();
function globeRendererOf(mod) {
  let renderer = globeRenderers.get(mod);
  if (!renderer) {
    const nothing = () => ({});
    renderer = Object.assign(
      Object.create(mod.WebGPUGlobeSurfaceRenderer.prototype),
      {
        _isInitialized: true,
        _device: {},
        _scenePipelineFormatGeneration: 0,
        _imagerySlotCount: 16,
        _lastProbeFlag: false,
        _diagTileCount: 0,
        _diagShouldLog: () => false,
        // The provider's enableEnhancedOcean, as `_tickOceanTier` mirrors it.
        _enhancedOceanEnabled: true,
        _oceanTier: { deficit: 0, noteResolved() {} },
        _tickOceanTier: nothing,
        _bindGroupCache: { beginFrame: nothing },
        _eclipseUniforms: { prepare: nothing },
        _getOrCreateBindGroup0: () => ({
          bindGroup: {},
          dynamicOffsets: [0, 0],
        }),
        _createTextureBindGroup: nothing,
        _createWaterOceanBindGroup: nothing,
        _getOrCreateFrameEffectsBindGroup: nothing,
        _createWaterOceanMaterialBindGroup: nothing,
      },
    );
    globeRenderers.set(mod, renderer);
  }
  return renderer;
}
function drawGlobeTile(mod, frameState, pipeline) {
  frameState.context ??= {
    uniformAllocator: { allocateAndWrite: () => ({}) },
  };
  frameState.mode ??= 3;
  globalThis[GLOBE_PIPELINE_HOOK] = pipeline;
  try {
    const commands = globeRendererOf(mod).createTileCommands(
      {
        level: 12,
        x: 410,
        y: 905,
        rectangle: { west: 0.0, south: 0.0, east: 0.01, north: 0.01 },
      },
      {
        renderedMesh: {
          center: { x: 0, y: 0, z: 0 },
          indexCountWithoutSkirts: 960,
        },
        imagery: [],
      },
      { enableEnhancedOcean: true, showSkirts: true },
      frameState,
      { eyeHeight: 100.0 },
    );
    assert.equal(commands?.length, 1, "the tile builds one pass");
    assert.equal(commands[0].pipeline, pipeline, "the pass draws the pipeline");
  } finally {
    delete globalThis[GLOBE_PIPELINE_HOOK];
  }
}
function resolveGlobeEntry(mod, pipeline, builtEnhanced) {
  globeRendererOf(mod)._noteEnhancedOceanPipelineResolved({
    descriptor: LIDDING_FRAGMENT_DESCRIPTOR,
    pipeline,
    pending: false,
    oceanGeneration: 0,
    builtEnhanced,
  });
}

async function assertGateFollowsTheGlobesDraws(mutate, overrides = []) {
  const lidded = globeDials(LIDDED_GLOBE);
  const cleared = {
    oceanFrusta: [0],
    clearGlobeDepth: true,
    useDepthPlane: true,
    nearOpaque: false,
    globe: lidded,
  };
  const tier0 = { label: "Tier 0 fallback pipeline" };
  const enhanced = { label: "enhanced entry's own pipeline" };

  // Frame 7: the enhanced pipeline still compiles and the tile draws the
  // Tier 0 fallback, which has no lid.
  const f7 = await runFrustumLoopScenario(mutate, {
    ...cleared,
    globeRenderer: true,
    overrides,
    frameNumber: 7,
    beforeLoop: (mod, fs) => drawGlobeTile(mod, fs, tier0),
  });
  assert.equal(
    f7.oceanObservedDepth,
    NO_SURFACE_STATE,
    "K7 frame 7, the tiles drew a Tier 0 fallback: the ocean's refraction reads the no-surface target",
  );
  assert.deepEqual(f7.snapshotCopies, [], "frame 7: no packed depth is copied");
  assert.deepEqual(f7.oceanDrawDepths, [NO_SURFACE_STATE]);

  const { module, frameState } = f7;
  const next = (frameNumber, beforeLoop, extra = {}) =>
    runFrustumLoopScenario(undefined, {
      ...cleared,
      module,
      frameState,
      frameNumber,
      beforeLoop,
      ...extra,
    });

  // Frame 8: the enhanced pipeline resolved, and the tile draws it.
  const f8 = await next(8, (mod, fs) => {
    resolveGlobeEntry(mod, enhanced, true);
    drawGlobeTile(mod, fs, enhanced);
  });
  assert.equal(
    f8.oceanObservedDepth,
    "globe",
    "frame 8, the enhanced pipeline resolved and drawn: the ocean reads the frame's accumulated globe-pass depth, and frame 7's record does not carry over",
  );
  assert.deepEqual(
    f8.snapshotCopies.map((s) => s.content),
    ["globe"],
    "frame 8: one whole copy starts the frame's accumulation",
  );

  // Frame 9: a Tier 2 entry compiles and its tile draws the Tier 1 pipeline,
  // resolved earlier for an enhanced entry: that fallback carries the lid.
  const f9 = await next(9, (mod, fs) => drawGlobeTile(mod, fs, enhanced));
  assert.equal(
    f9.oceanObservedDepth,
    "globe",
    "frame 9, a lidded Tier 1 pipeline drawn as a Tier 2 fallback: the accumulated depth",
  );

  // Frame 10: one tile draws the enhanced pipeline, another a key whose
  // enhanced compile failed for good and keeps its Tier 0 fallback.
  const f10 = await next(10, (mod, fs) => {
    drawGlobeTile(mod, fs, enhanced);
    drawGlobeTile(mod, fs, tier0);
  });
  assert.equal(
    f10.oceanObservedDepth,
    NO_SURFACE_STATE,
    "frame 10, one tile on a failed compile's fallback: the no-surface target",
  );
  assert.deepEqual(f10.snapshotCopies, []);

  // Frame 11, globe depth kept: a pipeline resolved for an entry built with
  // the enhanced ocean off carries no lid.
  const classic = { label: "classic entry's own pipeline" };
  const f11 = await next(
    11,
    (mod, fs) => {
      resolveGlobeEntry(mod, classic, false);
      drawGlobeTile(mod, fs, classic);
    },
    { clearGlobeDepth: false, useDepthPlane: false, nearOpaque: true },
  );
  assert.equal(
    f11.oceanObservedDepth,
    NO_SURFACE_STATE,
    "frame 11 (depth kept), a classic entry's pipeline drawn: the no-surface target",
  );
  assert.deepEqual(
    f11.snapshotCopies,
    [],
    "frame 11: no packed depth is copied",
  );

  // Frame 12: another scene sharing the module (and so the device's globe
  // renderer) draws a fallback in its own frame 12; this scene's tiles drew
  // the enhanced pipeline.
  const otherScene = { frameNumber: 12 };
  const f12 = await next(12, (mod, fs) => {
    drawGlobeTile(mod, otherScene, tier0);
    drawGlobeTile(mod, fs, enhanced);
  });
  assert.equal(
    f12.oceanObservedDepth,
    "globe",
    "frame 12: another scene's fallback draw does not keep this scene's sea",
  );
}

test("27. K7: through the real globe renderer and the real loop, in a frame whose globe tiles drew their first pass with a fallback pipeline that has no lid the ocean reads the no-surface target; the frame after the enhanced pipeline resolved reads the accumulated depth; a lidded Tier 1 fallback, a stale record and another scene's draws do not keep the sea; the term dropped from the lid (A10), the renderer's draw record made unreachable (R1) and its resolution mark removed (R2) each fail on their own frame", async () => {
  await assertGateFollowsTheGlobesDraws();
  const a10 = D2_MUTANTS.A10;
  await assert.rejects(
    () => assertGateFollowsTheGlobesDraws(exactlyOnceInLoop(a10.from, a10.to)),
    {
      code: "ERR_ASSERTION",
      message: /K7 frame 7, the tiles drew a Tier 0 fallback/,
    },
  );
  const rendererMutant = (label, from, to) => [
    {
      basename: "WebGPUGlobeSurfaceRenderer.ts",
      label,
      mutate: (text) => {
        const parts = text.split(from);
        if (parts.length !== 2) {
          // A plain Error: an anchor miss fails the test, never a kill.
          throw new Error(`mutation anchor: ${from}`);
        }
        return parts.join(to);
      },
    },
  ];
  await assert.rejects(
    () =>
      assertGateFollowsTheGlobesDraws(
        undefined,
        rendererMutant(
          "R1 draw record unreachable",
          "      if (!isSubsequentPass && this._enhancedOceanEnabled) {\n        noteGlobeDepthPipeline(frameState, pipeline);\n",
          "      if (false && !isSubsequentPass && this._enhancedOceanEnabled) {\n        noteGlobeDepthPipeline(frameState, pipeline);\n",
        ),
      ),
    {
      code: "ERR_ASSERTION",
      message: /K7 frame 7, the tiles drew a Tier 0 fallback/,
    },
  );
  await assert.rejects(
    () =>
      assertGateFollowsTheGlobesDraws(
        undefined,
        rendererMutant(
          "R2 resolution mark removed",
          "    markGlobePipelineLidsSea(entry);\n",
          "",
        ),
      ),
    {
      code: "ERR_ASSERTION",
      message: /frame 8, the enhanced pipeline resolved and drawn/,
    },
  );
});

// With the depth debug view on, the loop skips the post-globe clear and every
// inter-frustum clear after the first, so the depth attachment the ocean is
// tested against holds the globe's depth even where `clearGlobeDepth` is set.
const DEBUG_VIEW_FLOAT_61 = "!(config.clearGlobeDepth && !debugDepthViz),";
async function assertDepthDebugViewKeepsGlobeDepth(mutate) {
  for (const [name, globe] of [
    ["no globe", null],
    ["lidded globe", globeDials(LIDDED_GLOBE)],
    ["classic globe", globeDials()],
  ]) {
    const r = await runFrustumLoopScenario(mutate, {
      oceanFrusta: [0, 1],
      clearGlobeDepth: true,
      useDepthPlane: true,
      debugShowDepthAsColor: true,
      globe,
    });
    assert.deepEqual(
      r.oceanKeptFlags,
      [1, 1],
      `${name}: with the depth debug view on and clearGlobeDepth set, float 61 = 1 on every ocean draw`,
    );
    assert.equal(r.oceanExecutions, 2);
    for (const depth of r.oceanDrawDepths) {
      for (const postClear of ["cleared", "depth-plane", "empty"]) {
        assert.ok(
          !String(depth).split(" over ").includes(postClear),
          `${name}: the ocean never reads a post-clear depth (read ${depth})`,
        );
      }
    }
    if (globe === null || globe.enhancedOcean) {
      assert.deepEqual(
        r.oceanDrawDepths,
        ["far-opaque", "near-opaque over far-opaque"],
        `${name}: each ocean frustum reads the frame's accumulated pre-ocean repack`,
      );
    } else {
      assert.deepEqual(r.oceanDrawDepths, [NO_SURFACE_STATE, NO_SURFACE_STATE]);
    }
    assert.equal(
      r.trace.filter((t) => t === "host._clearDepthStencil").length,
      1,
      `${name}: only the first frustum clears depth`,
    );
    assert.ok(!r.trace.includes("host._renderDepthPlane"));
  }
}

test("28. With the depth debug view on and globe depth cleared by default, the loop keeps the globe's depth in the attachment, so every ocean draw packs float 61 = 1 and reads the accumulated repack, never a post-clear depth; the float-61 term without its debug-view half (X3) fails on that assertion", async () => {
  await assertDepthDebugViewKeepsGlobeDepth();
  await assert.rejects(
    () =>
      assertDepthDebugViewKeepsGlobeDepth(
        exactlyOnceInLoop(DEBUG_VIEW_FLOAT_61, "!config.clearGlobeDepth,"),
      ),
    {
      code: "ERR_ASSERTION",
      message: /float 61 = 1 on every ocean draw/,
    },
  );
});

// The record follows what wrote the globe's depth: through the real tile build,
// the real pipeline selection (`GLOBE_PIPELINES_STUBS`), the real
// `resolveGlobePipelineEntry` with the renderer's stamp (a real
// `GlobeOceanTierTransition`) and the real mark, and the real loop. No lid-ness
// is chosen here: an entry is stamped from the renderer's flag and marked from
// its descriptor, as the engine does. A fake central pipeline cache hands one
// object per descriptor name and compiles what `compiled(name)` allows; a
// compile still pending never settles, and a later frame finds it compiled
// synchronously, as the real cache serves a finished compile.
function makeCentralPipelineCache(compiled) {
  const made = new Map();
  return {
    compiled,
    getPipelineSync(descriptor) {
      // The pick descriptor comes from a stubbed builder and is not modelled.
      if (typeof descriptor.name !== "string") {
        return null;
      }
      if (!this.compiled(descriptor.name)) {
        return null;
      }
      if (!made.has(descriptor.name)) {
        made.set(descriptor.name, {
          label: descriptor.name,
          fragmentEntry: descriptor.fragment?.entryPoint,
          fragmentModule: descriptor.fragment?.module?.label,
          depthWriteEnabled: descriptor.depthStencil?.depthWriteEnabled,
          topology: descriptor.primitive?.topology,
        });
      }
      return made.get(descriptor.name);
    },
    getPipeline() {
      return new Promise(() => {});
    },
    warm() {},
  };
}

// The globe renderer with the real pipeline-module state. `_tickOceanTier` is
// the real one, so the provider's `enableEnhancedOcean` drives the real flip.
function makeGlobeSelectionRenderer(mod, central, { imagerySlots = 16 } = {}) {
  const nothing = () => ({});
  return Object.assign(
    Object.create(mod.WebGPUGlobeSurfaceRenderer.prototype),
    {
      _isInitialized: true,
      // The material override builds its pipeline directly on the device, and
      // a wireframe overlay its line index buffer.
      _device: {
        createBuffer: (descriptor) => ({ size: descriptor?.size ?? 0 }),
        createRenderPipeline: (descriptor) => ({
          label: descriptor.label,
          fragmentEntry: descriptor.fragment?.entryPoint,
          fragmentModule: descriptor.fragment?.module?.label,
        }),
        queue: { writeBuffer() {} },
      },
      _scenePipelineFormatGeneration: 0,
      _imagerySlotCount: imagerySlots,
      _lastProbeFlag: false,
      _diagTileCount: 0,
      _diagShouldLog: () => false,
      _enhancedOceanEnabled: false,
      _underwaterOpticsEnabled: false,
      _waterProviderParityEnabled: false,
      _oceanTier: new mod.GlobeOceanTierTransition(() => 1000),
      _underwaterWarmPlan: new mod.GlobeUnderwaterWarmPlan(),
      _bindGroupCache: { beginFrame: nothing },
      _eclipseUniforms: { prepare: nothing },
      _getOrCreateBindGroup0: () => ({
        bindGroup: {},
        dynamicOffsets: [0, 0],
      }),
      _createTextureBindGroup: nothing,
      _createWaterOceanBindGroup: nothing,
      _getOrCreateFrameEffectsBindGroup: nothing,
      _createWaterOceanMaterialBindGroup: nothing,
      _centralPipelineCache: central,
      _pipelineCache: new Map(),
      _fallbackPipelineCache: new Map(),
      _debugFragmentPipelineCache: new Map(),
      _wireframePipelineCache: new Map(),
      _wireframeIndexCache: new Map(),
      _capturePipelineCache: new Map(),
      _materialPipelineCache: new Map(),
      _debugFragmentShaderModules: new Map(),
      _clipDistancesShaderModules: new Map(),
      _canvasFormat: "rgba16float",
      // A multisampled scene, so the pick descriptor's single-sample rename
      // has a suffix to rewrite.
      _sampleCount: 4,
      _pipelineLayout: { label: "globe pipeline layout" },
      _logDepthEnabled: false,
      _imageryReduced: false,
    },
  );
}

const ENHANCED_PROVIDER = { enableEnhancedOcean: true };
const CLASSIC_PROVIDER = { enableEnhancedOcean: false };

// One frame of a scene whose one globe tile the real `createTileCommands`
// builds through the real pipeline selection, before the real loop runs; with
// `overlay`, the real `createWireframeTileCommands` builds it instead, as the
// tile provider does while its `_debug.wireframe` overlay is on. `state`
// carries the scene across frames: the bundled module, the frame state, the
// renderer and its central cache.
async function runSelectedGlobeFrame(
  state,
  frameNumber,
  {
    globe = LIDDED_GLOBE,
    provider = ENHANCED_PROVIDER,
    setup = null,
    imageryLayers = 0,
    overlay = false,
  } = {},
) {
  let drawn = [];
  const result = await runFrustumLoopScenario(undefined, {
    oceanFrusta: [0],
    clearGlobeDepth: true,
    useDepthPlane: true,
    nearOpaque: false,
    globePipelines: true,
    overrides: state.overrides ?? [],
    module: state.module ?? null,
    frameState: state.frameState ?? null,
    frameNumber,
    globe: globeDials(globe),
    beforeLoop: (mod, fs) => {
      state.renderer ??= makeGlobeSelectionRenderer(
        mod,
        state.central,
        state.rendererOptions,
      );
      fs.context ??= { uniformAllocator: { allocateAndWrite: () => ({}) } };
      fs.mode ??= 3;
      setup?.(fs);
      drawn =
        state.renderer[
          overlay ? "createWireframeTileCommands" : "createTileCommands"
        ](
          {
            level: 12,
            x: 410,
            y: 905,
            rectangle: { west: 0.0, south: 0.0, east: 0.01, north: 0.01 },
          },
          {
            renderedMesh: {
              center: { x: 0, y: 0, z: 0 },
              indexCountWithoutSkirts: 960,
              indices: new Uint16Array([0, 1, 2, 2, 1, 3]),
            },
            imagery: Array.from({ length: imageryLayers }, () => ({
              readyImagery: { imageryLayer: {} },
            })),
          },
          { showSkirts: true, ...provider },
          fs,
          // Above the Tier 2 warm height: the tile stays on Tier 1.
          { eyeHeight: 10000.0 },
        ) ?? [];
    },
  });
  state.module = result.module;
  state.frameState = result.frameState;
  return { ...result, drawn: drawn.map((command) => command.pipeline) };
}

// A rewrite of a real engine file, as the bundler's override takes it; an anchor
// that does not occur exactly once throws a plain Error, never a kill.
function engineMutant(basename, label, rewrite) {
  return [
    {
      basename,
      label,
      mutate: (text) => rewrite(text),
    },
  ];
}
function replaceOnce(text, from, to) {
  const parts = text.split(from);
  if (parts.length !== 2) {
    throw new Error(`mutation anchor: ${from}`);
  }
  return parts.join(to);
}

// `createWireframeTileCommands`' ocean tick and its record of the overlay's
// pipeline, and each made unreachable.
const OVERLAY_TICK =
  "    // Sync ocean tier so `enableEnhancedOcean` toggles invalidate wireframe overlay pipelines.\n    this._tickOceanTier(tileProvider, frameState, uniformState);\n";
const OVERLAY_TICK_UNREACHABLE =
  "    // Sync ocean tier so `enableEnhancedOcean` toggles invalidate wireframe overlay pipelines.\n    if (false) this._tickOceanTier(tileProvider, frameState, uniformState);\n";
const OVERLAY_NOTE =
  "    if (tileProvider.enableEnhancedOcean === true) {\n      noteGlobeDepthPipeline(frameState, pipeline);\n";
const OVERLAY_NOTE_UNREACHABLE =
  "    if (false && tileProvider.enableEnhancedOcean === true) {\n      noteGlobeDepthPipeline(frameState, pipeline);\n";

// The engine's own fault lines, as the on-disk mutants of this file's rows
// write them.
const RECORD_MUTANTS = {
  // Round 4d's marking: neither the fragment stage nor the topology is read.
  T3: engineMutant(
    "WebGPUGlobeSurfaceOceanTiers.ts",
    "T3 the mark keyed on the stamp alone",
    (text) =>
      replaceOnce(
        text,
        '    entry.pipeline &&\n    GLOBE_SEA_LID_TOPOLOGIES.has(\n      entry.descriptor?.primitive?.topology ?? "triangle-list",\n    ) &&\n    entry.descriptor?.fragment?.entryPoint === GLOBE_SEA_LID_FRAGMENT_ENTRY &&\n',
        "    entry.pipeline &&\n",
      ),
  ),
  // The depth-only front-face pre-pass dropped from the record.
  P1: engineMutant(
    "WebGPUGlobeWaterAndMaterialBindGroups.ts",
    "P1 the front-face pre-pass note unreachable",
    (text) =>
      replaceOnce(
        text,
        "      if (host._enhancedOceanEnabled) {\n        noteGlobeDepthPipeline(frameState, depthOnlyFrontPipeline);\n",
        "      if (false && host._enhancedOceanEnabled) {\n        noteGlobeDepthPipeline(frameState, depthOnlyFrontPipeline);\n",
      ),
  ),
  // The depth-only back-face pre-pass dropped from the record.
  P2: engineMutant(
    "WebGPUGlobeWaterAndMaterialBindGroups.ts",
    "P2 the back-face pre-pass note unreachable",
    (text) =>
      replaceOnce(
        text,
        "      if (host._enhancedOceanEnabled) {\n        noteGlobeDepthPipeline(frameState, depthOnlyPipeline);\n",
        "      if (false && host._enhancedOceanEnabled) {\n        noteGlobeDepthPipeline(frameState, depthOnlyPipeline);\n",
      ),
  ),
  // The exclusion the first-pass record once carried: a translucent globe's
  // production blend pass left out of the record.
  E1: engineMutant(
    "WebGPUGlobeSurfaceRenderer.ts",
    "E1 the translucent blend pass left out of the record",
    (text) =>
      replaceOnce(
        text,
        "      if (!isSubsequentPass && this._enhancedOceanEnabled) {\n        noteGlobeDepthPipeline(frameState, pipeline);\n",
        "      if (\n        !isSubsequentPass &&\n        this._enhancedOceanEnabled &&\n        !(\n          flags.globeTranslucent &&\n          !debugWireframe &&\n          flags.debugFragmentMode === DebugFragmentMode.NONE\n        )\n      ) {\n        noteGlobeDepthPipeline(frameState, pipeline);\n",
      ),
  ),
  // The reviewer's S5, on the first-pass record as it now reads: a terrain
  // debug view on a translucent globe left out of the record.
  S5: engineMutant(
    "WebGPUGlobeSurfaceRenderer.ts",
    "S5 a debug view on a translucent globe left out of the record",
    (text) =>
      replaceOnce(
        text,
        "      if (!isSubsequentPass && this._enhancedOceanEnabled) {\n        noteGlobeDepthPipeline(frameState, pipeline);\n      }\n",
        "      if (!isSubsequentPass && this._enhancedOceanEnabled) {\n        if (flags.globeTranslucent && flags.debugFragmentMode !== DebugFragmentMode.NONE) {} else\n        noteGlobeDepthPipeline(frameState, pipeline);\n      }\n",
      ),
  ),
  // The reviewer's S4: the mark's allow-list turned into a deny-list of the
  // three terrain debug entry points.
  S4: engineMutant(
    "WebGPUGlobeSurfaceOceanTiers.ts",
    "S4 the allow-list as a deny-list of the debug entry points",
    (text) =>
      replaceOnce(
        text,
        '  entry: Pick<GlobePipelineEntry, "pipeline" | "builtEnhanced" | "descriptor">,\n): void {\n',
        '  entry: Pick<GlobePipelineEntry, "pipeline" | "builtEnhanced" | "descriptor">,\n): void {\n' +
          '  if (!["fragmentDebugTri", "fragmentDebugLod", "fragmentDebugNormal"].includes(entry.descriptor?.fragment?.entryPoint ?? "")) {\n' +
          "    entry = { ...entry, descriptor: { fragment: { entryPoint: GLOBE_SEA_LID_FRAGMENT_ENTRY } } } as typeof entry;\n" +
          "  }\n",
      ),
  ),
  // The tile provider's wireframe overlay as it drew before it was ticked and
  // recorded: neither the ocean tick nor the record is reached.
  W1: engineMutant(
    "WebGPUGlobeSurfaceRenderer.ts",
    "W1 the overlay neither ticked nor recorded",
    (text) =>
      replaceOnce(
        replaceOnce(text, OVERLAY_TICK, OVERLAY_TICK_UNREACHABLE),
        OVERLAY_NOTE,
        OVERLAY_NOTE_UNREACHABLE,
      ),
  ),
  // The overlay's ocean tick unreachable; its record kept.
  W2: engineMutant(
    "WebGPUGlobeSurfaceRenderer.ts",
    "W2 the overlay not ticked",
    (text) => replaceOnce(text, OVERLAY_TICK, OVERLAY_TICK_UNREACHABLE),
  ),
  // The renderer's resolution mark removed (test 27's R2).
  R2: engineMutant(
    "WebGPUGlobeSurfaceRenderer.ts",
    "R2 resolution mark removed",
    (text) => replaceOnce(text, "    markGlobePipelineLidsSea(entry);\n", ""),
  ),
  // The mark's topology term unreachable: a line list built with the enhanced
  // ocean lids again (round 4g's rule, which S-1113-72 amends).
  T1: engineMutant(
    "WebGPUGlobeSurfaceOceanTiers.ts",
    "T1 the topology term unreachable",
    (text) =>
      replaceOnce(
        text,
        '    GLOBE_SEA_LID_TOPOLOGIES.has(\n      entry.descriptor?.primitive?.topology ?? "triangle-list",\n    ) &&\n',
        '    (true ||\n      GLOBE_SEA_LID_TOPOLOGIES.has(\n        entry.descriptor?.primitive?.topology ?? "triangle-list",\n      )) &&\n',
      ),
  ),
  // The reviewer's O1: every pass recorded (a twin of the record block for
  // the subsequent passes, before it).
  O1: engineMutant(
    "WebGPUGlobeSurfaceRenderer.ts",
    "O1 every pass recorded",
    (text) =>
      replaceOnce(
        text,
        "      // Record every primary depth-writing pipeline so sea-lid tracking knows whether fallback/debug drew.\n",
        "      if (isSubsequentPass && this._enhancedOceanEnabled) {\n        noteGlobeDepthPipeline(frameState, pipeline);\n      }\n      // Record every primary depth-writing pipeline so sea-lid tracking knows whether fallback/debug drew.\n",
      ),
  ),
  // The reviewer's O3: the record block moved after the material override,
  // so it reads the drawn material pipeline.
  O3: engineMutant(
    "WebGPUGlobeSurfaceRenderer.ts",
    "O3 the record after the material override",
    (text) => {
      const start =
        "      // Record every primary depth-writing pipeline so sea-lid tracking knows whether fallback/debug drew.\n";
      const end =
        "        noteGlobeDepthPipeline(frameState, pipeline);\n      }\n";
      const anchor = "        materialEntry = matResult.entry;\n      }\n";
      const from = text.indexOf(start);
      const to = text.indexOf(end, from) + end.length;
      if (
        from < 0 ||
        text.indexOf(start, from + 1) >= 0 ||
        to < end.length ||
        text.split(anchor).length !== 2
      ) {
        throw new Error("mutation anchor: the record block or the override");
      }
      const block = text.slice(from, to);
      return replaceOnce(
        text.slice(0, from) + text.slice(to),
        anchor,
        anchor + block,
      );
    },
  ),
};

const TERRAIN_DEBUG_VIEWS = [
  ["debugShowTriangulation", "fragmentDebugTri"],
  ["debugShowTerrainLOD", "fragmentDebugLod"],
  ["debugShowTerrainNormals", "fragmentDebugNormal"],
];
const setDebugView = (fs, view) => {
  for (const [name] of TERRAIN_DEBUG_VIEWS) {
    fs[name] = name === view;
  }
};

async function assertTerrainDebugViewsKeepTheSea(overrides = []) {
  for (const [view, fragmentEntry] of TERRAIN_DEBUG_VIEWS) {
    const state = { overrides, central: makeCentralPipelineCache(() => true) };
    // Frame 50: no debug view, the enhanced production pipeline resolved.
    const f50 = await runSelectedGlobeFrame(state, 50, {
      setup: (fs) => setDebugView(fs, null),
    });
    assert.deepEqual(
      f50.drawn.map((p) => [p.fragmentEntry, p.fragmentModule]),
      [["fragmentMain", "production module hi=ENHANCED_OCEAN"]],
      `${view} control: the tile draws the enhanced production pipeline`,
    );
    assert.equal(
      f50.oceanObservedDepth,
      "globe",
      `${view} control, frame 50 with no debug view: the accumulated globe-pass depth`,
    );

    // Frame 51: the view on, every pipeline compiled.
    const f51 = await runSelectedGlobeFrame(state, 51, {
      setup: (fs) => setDebugView(fs, view),
    });
    assert.deepEqual(
      f51.drawn.map((p) => [p.fragmentEntry, p.fragmentModule]),
      [[fragmentEntry, "debug-fragment module hi=ENHANCED_OCEAN"]],
      `${view}: the tile draws the debug fragment pipeline built with the enhanced ocean`,
    );
    assert.deepEqual(
      [...state.renderer._debugFragmentPipelineCache.values()].map((e) => [
        e.builtEnhanced,
        e.pipeline === f51.drawn[0],
      ]),
      [[true, true]],
      `${view}: the debug entry resolved and was stamped as built with the enhanced ocean`,
    );
    assert.equal(
      f51.oceanObservedDepth,
      NO_SURFACE_STATE,
      `F1 ${view}: its fragment stage never runs the lid, so the ocean's refraction reads the no-surface target`,
    );
    assert.deepEqual(
      f51.snapshotCopies,
      [],
      `F1 ${view}: no packed depth is copied`,
    );

    // Frame 52: the view on, and the device refuses the debug module: the
    // production pipeline is drawn, and it lids.
    globalThis[GLOBE_DEBUG_MODULE_REFUSED_HOOK] = true;
    let f52;
    try {
      f52 = await runSelectedGlobeFrame(state, 52, {
        setup: (fs) => setDebugView(fs, view),
      });
    } finally {
      delete globalThis[GLOBE_DEBUG_MODULE_REFUSED_HOOK];
    }
    assert.deepEqual(
      f52.drawn.map((p) => p.fragmentEntry),
      ["fragmentMain"],
      `${view}, debug module refused: the tile draws the production pipeline`,
    );
    assert.equal(
      f52.oceanObservedDepth,
      "globe",
      `${view}, debug module refused: the production fragment stage runs the lid, so the accumulated globe-pass depth`,
    );
  }
}

test("29. F1: through the real tile build, pipeline selection, stamp and mark, a frame drawn under each terrain debug view (triangulation, LOD, normals) hands the ocean the no-surface target, while the same frame with no view, or with the debug module refused so the production pipeline draws, reads the accumulated globe-pass depth; the mark keyed on the stamp alone (T3) fails on the first view", async () => {
  await assertTerrainDebugViewsKeepTheSea();
  await assert.rejects(
    () => assertTerrainDebugViewsKeepTheSea(RECORD_MUTANTS.T3),
    {
      code: "ERR_ASSERTION",
      message:
        /F1 debugShowTriangulation: its fragment stage never runs the lid/,
    },
  );
});

async function assertTranslucentRecordFollowsPrePass(overrides = []) {
  for (const backFaceTranslucent of [false, true]) {
    const prePass = backFaceTranslucent
      ? "depthOnlyBackFace"
      : "depthOnlyFrontFace";
    const side = backFaceTranslucent
      ? "translucent back face"
      : "opaque back face";
    const setup = (fs) => {
      fs.globeTranslucencyState = {
        translucent: true,
        _backFaceTranslucent: backFaceTranslucent,
      };
    };
    const classicOnly = (name) => !name.includes("enhOcean");
    const labels = (r) => r.drawn.map((p) => p.label);
    const drawnWith = (r, marker) =>
      labels(r).filter((label) => label.includes(marker));

    // Frame 31: the enhanced ocean off; the classic pipelines compiled.
    const state = { overrides, central: makeCentralPipelineCache(classicOnly) };
    const f31 = await runSelectedGlobeFrame(state, 31, {
      setup,
      provider: CLASSIC_PROVIDER,
      globe: { hasWaterMask: true },
    });
    assert.equal(
      drawnWith(f31, prePass).length,
      1,
      `${side} frame 31: the tile draws its classic pre-pass`,
    );

    // Frame 32: the provider turns the enhanced ocean on, so the real flip
    // stashes the classic pipelines; the enhanced colour passes are compiled
    // and the enhanced pre-pass still compiles.
    state.central.compiled = (name) =>
      classicOnly(name) || !name.includes(prePass);
    const f32 = await runSelectedGlobeFrame(state, 32, { setup });
    assert.deepEqual(
      drawnWith(f32, prePass).map((label) => label.includes("enhOcean")),
      [false],
      `${side} frame 32: the pre-pass draws its stashed classic pipeline`,
    );
    assert.ok(
      labels(f32).some((label) => label.includes("blend, enhOcean")),
      `${side} frame 32: the blend colour pass draws its resolved enhanced pipeline`,
    );
    assert.equal(
      f32.oceanObservedDepth,
      NO_SURFACE_STATE,
      `F2 ${side} frame 32, the depth-only pre-pass on its stashed classic pipeline after the flip: the no-surface target`,
    );
    assert.deepEqual(f32.snapshotCopies, [], `F2 ${side} frame 32: no copy`);

    // Frame 33: the pre-pass resolved.
    state.central.compiled = () => true;
    const f33 = await runSelectedGlobeFrame(state, 33, { setup });
    assert.deepEqual(
      drawnWith(f33, prePass).map((label) => label.includes("enhOcean")),
      [true],
      `${side} frame 33: the pre-pass draws its enhanced pipeline`,
    );
    assert.equal(
      f33.oceanObservedDepth,
      "globe",
      `F2 ${side} frame 33, the pre-pass resolved: the accumulated globe-pass depth`,
    );

    // Frames 34 and 35, another scene: the enhanced pre-pass resolves first
    // and the blend colour pass, which writes no depth but is the tile's first
    // pass, still draws its stashed classic pipeline.
    const other = { overrides, central: makeCentralPipelineCache(classicOnly) };
    await runSelectedGlobeFrame(other, 34, {
      setup,
      provider: CLASSIC_PROVIDER,
      globe: { hasWaterMask: true },
    });
    other.central.compiled = (name) =>
      classicOnly(name) || name.includes(prePass);
    const f35 = await runSelectedGlobeFrame(other, 35, { setup });
    assert.deepEqual(
      drawnWith(f35, prePass).map((label) => label.includes("enhOcean")),
      [true],
      `${side} frame 35: the pre-pass draws its enhanced pipeline`,
    );
    assert.ok(
      labels(f35).some(
        (label) =>
          label.includes(", blend,") &&
          !label.includes("enhOcean") &&
          !label.includes("translucentBackFace"),
      ),
      `${side} frame 35: the blend colour pass draws its stashed classic pipeline`,
    );
    assert.equal(
      f35.oceanObservedDepth,
      NO_SURFACE_STATE,
      `F2 ${side} frame 35, the pre-pass resolved and the blend colour pass, the tile's first pass, still classic: the no-surface target`,
    );
    assert.deepEqual(f35.snapshotCopies, [], `F2 ${side} frame 35: no copy`);
  }
}

test("30. F2: for a translucent globe the record follows its first pass and the depth-only pre-pass that writes its depth: after a runtime flip of enableEnhancedOcean, a pre-pass on its stashed classic pipeline hands the ocean the no-surface target although the blend colour pass resolved, a blend colour pass on its stashed classic pipeline does too although the pre-pass resolved, and the accumulated depth once both resolved; with an opaque and a translucent back face; the front-face note made unreachable (P1), the back-face note made unreachable (P2) and the blend pass left out of the record (E1) each fail on their own frame", async () => {
  await assertTranslucentRecordFollowsPrePass();
  await assert.rejects(
    () => assertTranslucentRecordFollowsPrePass(RECORD_MUTANTS.P1),
    {
      code: "ERR_ASSERTION",
      message: /F2 opaque back face frame 32, the depth-only pre-pass/,
    },
  );
  await assert.rejects(
    () => assertTranslucentRecordFollowsPrePass(RECORD_MUTANTS.P2),
    {
      code: "ERR_ASSERTION",
      message: /F2 translucent back face frame 32, the depth-only pre-pass/,
    },
  );
  await assert.rejects(
    () => assertTranslucentRecordFollowsPrePass(RECORD_MUTANTS.E1),
    {
      code: "ERR_ASSERTION",
      message:
        /F2 opaque back face frame 35, the pre-pass resolved and the blend colour pass, the tile's first pass, still classic/,
    },
  );
});

async function assertOverdrawPassIsNotRecorded(overrides = []) {
  // Frame 60: two ready imagery layers on a one-slot device, so two passes;
  // the enhanced opaque pipeline compiled and the enhanced blend still
  // compiling, so the overdraw pass draws a Tier 0 blend fallback.
  const state = {
    overrides,
    rendererOptions: { imagerySlots: 1 },
    central: makeCentralPipelineCache(
      (name) => !name.includes("enhOcean") || name.includes("opaque"),
    ),
  };
  const f60 = await runSelectedGlobeFrame(state, 60, { imageryLayers: 2 });
  assert.deepEqual(
    f60.drawn.map((p) => [
      p.label.includes("opaque"),
      p.label.includes("blend"),
      p.label.includes("enhOcean"),
    ]),
    [
      [true, false, true],
      [false, true, false],
    ],
    "frame 60: the first pass draws the resolved enhanced opaque pipeline and the overdraw pass a Tier 0 blend fallback",
  );
  assert.equal(
    f60.oceanObservedDepth,
    "globe",
    "F3 frame 60, a two-pass tile whose overdraw pass drew a pipeline outside the lidding set: the accumulated globe-pass depth",
  );

  // Frame 61, another scene: the first pass on Tier 0 too keeps the sea.
  const control = {
    overrides,
    rendererOptions: { imagerySlots: 1 },
    central: makeCentralPipelineCache((name) => !name.includes("enhOcean")),
  };
  const f61 = await runSelectedGlobeFrame(control, 61, { imageryLayers: 2 });
  assert.equal(
    f61.oceanObservedDepth,
    NO_SURFACE_STATE,
    "F3 control, frame 61, the first pass on its Tier 0 fallback: the no-surface target",
  );
}

test("31. F3: a two-pass tile through the real createTileCommands, its first pass the resolved enhanced pipeline and its imagery overdraw pass a Tier 0 blend fallback, hands the ocean the accumulated depth (a first pass on Tier 0 keeps the sea); every pass recorded (the reviewer's O1) fails on that frame", async () => {
  await assertOverdrawPassIsNotRecorded();
  await assert.rejects(
    () => assertOverdrawPassIsNotRecorded(RECORD_MUTANTS.O1),
    {
      code: "ERR_ASSERTION",
      message: /F3 frame 60, a two-pass tile/,
    },
  );
});

const GLOBE_MATERIAL = {
  type: "SpecSeaTint",
  uniforms: {},
  wgslShaderSource: "material.diffuse = vec3<f32>(0.0, 0.2, 0.4);",
};

async function assertMaterialRecordReadsProductionPipeline(overrides = []) {
  const provider = { ...ENHANCED_PROVIDER, material: GLOBE_MATERIAL };
  // Frame 70: the enhanced production pipeline resolved; the material drawn.
  const resolved = { overrides, central: makeCentralPipelineCache(() => true) };
  const f70 = await runSelectedGlobeFrame(resolved, 70, { provider });
  assert.deepEqual(
    f70.drawn.map((p) => p.fragmentModule),
    ["material module hi=ENHANCED_OCEAN"],
    "frame 70: the tile draws the material pipeline",
  );
  assert.equal(
    f70.oceanObservedDepth,
    "globe",
    "F4 frame 70, a globe material over the resolved enhanced production pipeline: the accumulated globe-pass depth",
  );

  // Frame 71, another scene: the enhanced production pipeline still compiles,
  // so the record reads its Tier 0 fallback.
  const fallback = {
    overrides,
    central: makeCentralPipelineCache((name) => !name.includes("enhOcean")),
  };
  const f71 = await runSelectedGlobeFrame(fallback, 71, { provider });
  assert.deepEqual(
    f71.drawn.map((p) => p.fragmentModule),
    ["material module hi=ENHANCED_OCEAN"],
    "frame 71: the tile draws the material pipeline",
  );
  assert.equal(
    f71.oceanObservedDepth,
    NO_SURFACE_STATE,
    "F4 frame 71, a globe material over a Tier 0 fallback production pipeline: the no-surface target",
  );
}

test("32. F4: the record reads the production pipeline a globe material overrides: over a resolved enhanced production pipeline the ocean reads the accumulated depth, over a Tier 0 fallback the no-surface target; the record moved after the override (the reviewer's O3) fails on the resolved frame", async () => {
  await assertMaterialRecordReadsProductionPipeline();
  await assert.rejects(
    () => assertMaterialRecordReadsProductionPipeline(RECORD_MUTANTS.O3),
    {
      code: "ERR_ASSERTION",
      message: /F4 frame 70, a globe material over the resolved enhanced/,
    },
  );
});

// Whether a drawn pipeline lids the sea, read from the shader's structure
// rather than from the engine's set: the lid is a discard in `fragmentMain` of
// a module compiled with `ENHANCED_OCEAN` (the harness labels each module with
// the ocean hi word of the host it was built for), and it drops a tile skirt by
// a face normal built from screen-space derivatives, which a line or a point
// does not have, so only a triangle topology lids (WebGPU's default is one).
const runsTheLid = (pipeline) =>
  pipeline.fragmentEntry === "fragmentMain" &&
  /hi=ENHANCED_OCEAN/.test(pipeline.fragmentModule ?? "") &&
  ["triangle-list", "triangle-strip", undefined].includes(pipeline.topology);
const onlyClassicCompiled = (name) => !name.includes("enhOcean");
const wireframeShape = (r) =>
  r.drawn.map((p) => [
    p.label.startsWith("Globe wireframe"),
    p.topology,
    p.depthWriteEnabled,
    runsTheLid(p),
  ]);
// A frame whose wireframe overlay drew a pipeline that does not lid (its
// fragment stage, or its line list) hands the ocean the no-surface target.
function assertLidlessOverlayKeeps(frames, who) {
  for (const [frameNumber, r] of frames) {
    const lidless = r.drawn.filter((p) => !runsTheLid(p)).map((p) => p.label);
    if (lidless.length > 0) {
      assert.equal(
        r.oceanObservedDepth,
        NO_SURFACE_STATE,
        `B1 frame ${frameNumber}, the enhanced ocean on and ${who} drew ${lidless.join(", ")}, which does not lid: the no-surface target`,
      );
    }
  }
}

async function assertProviderOverlayFollowsTheTier(overrides = []) {
  // Frame 80: the tile provider's overlay on and the enhanced ocean off; the
  // classic pipelines compiled.
  const state = {
    overrides,
    central: makeCentralPipelineCache(onlyClassicCompiled),
  };
  const f80 = await runSelectedGlobeFrame(state, 80, {
    overlay: true,
    provider: CLASSIC_PROVIDER,
    globe: { hasWaterMask: true },
  });
  // Frame 81: the provider turns the enhanced ocean on while the overlay is
  // on; the enhanced wireframe pipeline still compiles.
  const f81 = await runSelectedGlobeFrame(state, 81, { overlay: true });
  // Frame 82: it has compiled.
  state.central.compiled = () => true;
  const f82 = await runSelectedGlobeFrame(state, 82, { overlay: true });
  // Frame 83, another scene: the overlay and the enhanced ocean on from the
  // start, everything compiled.
  const fresh = { overrides, central: makeCentralPipelineCache(() => true) };
  const f83 = await runSelectedGlobeFrame(fresh, 83, { overlay: true });
  // Frame 84: the next frame of that scene, steady.
  const f84 = await runSelectedGlobeFrame(fresh, 84, { overlay: true });

  assert.deepEqual(
    wireframeShape(f80),
    [[true, "line-list", true, false]],
    "frame 80: the overlay draws the classic wireframe pipeline, a line list that writes depth and does not run the lid",
  );
  assert.equal(
    f80.oceanObservedDepth,
    NO_SURFACE_STATE,
    "frame 80, the enhanced ocean off: the classic globe keeps its sea",
  );
  assertLidlessOverlayKeeps(
    [
      [81, f81],
      [82, f82],
      [83, f83],
      [84, f84],
    ],
    "the overlay",
  );
  // The overlay follows the tier (its tick), and every frame it draws keeps
  // the sea: the lid cannot remove a skirt drawn as a line.
  for (const [frameNumber, r, when] of [
    [82, f82, "the enhanced wireframe pipeline compiled after the flip"],
    [83, f83, "the overlay and the enhanced ocean on from the start"],
    [84, f84, "the next frame of that scene"],
  ]) {
    assert.deepEqual(
      r.drawn.map((p) => [
        p.fragmentEntry,
        p.fragmentModule,
        p.topology,
        p.depthWriteEnabled,
      ]),
      [
        [
          "fragmentMain",
          "production module hi=ENHANCED_OCEAN",
          "line-list",
          true,
        ],
      ],
      `B1 frame ${frameNumber}, ${when}: the overlay draws the enhanced wireframe pipeline`,
    );
    assert.equal(
      r.oceanObservedDepth,
      NO_SURFACE_STATE,
      `B1 frame ${frameNumber}, ${when}: a line list, on which the lid cannot remove a skirt, so the no-surface target`,
    );
  }
  assert.deepEqual(
    f81.drawn,
    [],
    "frame 81: the flip wiped the overlay's pipelines and its enhanced one still compiles, so the tile draws nothing",
  );
  assert.equal(
    f81.oceanObservedDepth,
    "globe",
    "frame 81: nothing the overlay drew kept the sea: the accumulated globe-pass depth",
  );
}

test("33. B1: under the tile provider's wireframe overlay, through the real createWireframeTileCommands and wireframe module, every frame in which the overlay draws a tile hands the ocean the no-surface target, the classic and the enhanced wireframe pipeline alike (a line list, on which the lid cannot remove a skirt); after enableEnhancedOcean turns on while the overlay is on, the overlay draws nothing until its enhanced pipeline has compiled and then that pipeline, as on from the start and on the next frame; the overlay neither ticked nor recorded (W1), not ticked (W2), and the mark's topology term unreachable (T1) each fail on their own frame", async () => {
  await assertProviderOverlayFollowsTheTier();
  await assert.rejects(
    () => assertProviderOverlayFollowsTheTier(RECORD_MUTANTS.W1),
    {
      code: "ERR_ASSERTION",
      message: /B1 frame 81, the enhanced ocean on and the overlay drew/,
    },
  );
  await assert.rejects(
    () => assertProviderOverlayFollowsTheTier(RECORD_MUTANTS.W2),
    {
      code: "ERR_ASSERTION",
      message: /B1 frame 82, the enhanced wireframe pipeline compiled after/,
    },
  );
  await assert.rejects(
    () => assertProviderOverlayFollowsTheTier(RECORD_MUTANTS.T1),
    {
      code: "ERR_ASSERTION",
      message: /B1 frame 82, the enhanced ocean on and the overlay drew/,
    },
  );
});

async function assertSceneWireframeOverlayKeeps(overrides = []) {
  const setup = (fs) => {
    fs.debugShowGlobeWireframe = true;
  };
  // Frame 85: the scene's wireframe overlay on and the enhanced ocean off.
  const state = {
    overrides,
    central: makeCentralPipelineCache(onlyClassicCompiled),
  };
  const f85 = await runSelectedGlobeFrame(state, 85, {
    setup,
    provider: CLASSIC_PROVIDER,
    globe: { hasWaterMask: true },
  });
  // Frame 86: the enhanced ocean turned on; its wireframe pipeline compiles.
  const f86 = await runSelectedGlobeFrame(state, 86, { setup });
  // Frame 87: it has compiled.
  state.central.compiled = () => true;
  const f87 = await runSelectedGlobeFrame(state, 87, { setup });
  // Frame 88: the next frame, steady.
  const f88 = await runSelectedGlobeFrame(state, 88, { setup });

  assert.deepEqual(
    wireframeShape(f85),
    [[true, "line-list", true, false]],
    "frame 85: debugShowGlobeWireframe draws the classic wireframe pipeline as the tile's first pass",
  );
  assert.equal(
    f85.oceanObservedDepth,
    NO_SURFACE_STATE,
    "frame 85, the enhanced ocean off: the classic globe keeps its sea",
  );
  assertLidlessOverlayKeeps(
    [
      [86, f86],
      [87, f87],
      [88, f88],
    ],
    "debugShowGlobeWireframe",
  );
  for (const [frameNumber, r] of [
    [87, f87],
    [88, f88],
  ]) {
    assert.equal(
      r.oceanObservedDepth,
      NO_SURFACE_STATE,
      `frame ${frameNumber}, debugShowGlobeWireframe drawing its enhanced wireframe pipeline, recorded as the tile's first pass: a line list, on which the lid cannot remove a skirt, so the no-surface target`,
    );
  }
  assert.deepEqual(
    f86.drawn,
    [],
    "frame 86: the flip wiped the wireframe pipelines and the enhanced one still compiles, so the tile draws nothing",
  );
  assert.equal(
    f86.oceanObservedDepth,
    "globe",
    "frame 86: nothing drawn kept the sea: the accumulated globe-pass depth",
  );
  for (const [frameNumber, r] of [
    [87, f87],
    [88, f88],
  ]) {
    assert.deepEqual(
      r.drawn.map((p) => [
        p.fragmentModule,
        ...wireframeShape({ drawn: [p] })[0],
      ]),
      [["production module hi=ENHANCED_OCEAN", true, "line-list", true, false]],
      `frame ${frameNumber}: debugShowGlobeWireframe draws the enhanced wireframe pipeline, which does not lid`,
    );
  }
}

test("34. The scene's own wireframe overlay (debugShowGlobeWireframe), through the real createTileCommands and wireframe module: the classic overlay keeps (enhanced off); after the flip it draws nothing until its enhanced pipeline has compiled, then that pipeline, recorded as the first pass, and that frame and the next keep the sea too (a line list, on which the lid cannot remove a skirt); the mark's topology term unreachable (T1) fails on that frame", async () => {
  await assertSceneWireframeOverlayKeeps();
  await assert.rejects(
    () => assertSceneWireframeOverlayKeeps(RECORD_MUTANTS.T1),
    {
      code: "ERR_ASSERTION",
      message:
        /B1 frame 87, the enhanced ocean on and debugShowGlobeWireframe drew/,
    },
  );
});

async function assertTranslucentDebugViewsKeepTheSea(overrides = []) {
  for (const backFaceTranslucent of [false, true]) {
    const side = backFaceTranslucent
      ? "translucent back face"
      : "opaque back face";
    const prePass = backFaceTranslucent
      ? "depthOnlyBackFace"
      : "depthOnlyFrontFace";
    const setupFor = (view) => (fs) => {
      fs.globeTranslucencyState = {
        translucent: true,
        _backFaceTranslucent: backFaceTranslucent,
      };
      setDebugView(fs, view);
    };
    for (const [view, fragmentEntry] of TERRAIN_DEBUG_VIEWS) {
      const state = {
        overrides,
        central: makeCentralPipelineCache(() => true),
      };
      // Frame 40: no debug view; the blend colour pass and the depth-only
      // pre-pass both on their resolved enhanced pipelines.
      const f40 = await runSelectedGlobeFrame(state, 40, {
        setup: setupFor(null),
      });
      assert.equal(
        f40.drawn.filter((p) => p.label.includes(prePass)).length,
        1,
        `${side} ${view} control, frame 40: the tile draws its depth-only pre-pass`,
      );
      assert.equal(
        f40.oceanObservedDepth,
        "globe",
        `${side} ${view} control, frame 40 with no debug view: the accumulated globe-pass depth`,
      );

      // Frame 41: the view on.
      const f41 = await runSelectedGlobeFrame(state, 41, {
        setup: setupFor(view),
      });
      assert.deepEqual(
        f41.drawn.map((p) => [
          p.fragmentEntry,
          p.fragmentModule,
          p.depthWriteEnabled,
        ]),
        [[fragmentEntry, "debug-fragment module hi=ENHANCED_OCEAN", true]],
        `${side} ${view}: the tile draws only its debug fragment pipeline, which writes depth (no pre-pass)`,
      );
      assert.equal(
        f41.oceanObservedDepth,
        NO_SURFACE_STATE,
        `B2 ${side} ${view}: a terrain debug view on a translucent globe draws a fragment stage that never runs the lid: the no-surface target`,
      );
      assert.deepEqual(
        f41.snapshotCopies,
        [],
        `B2 ${side} ${view}: no packed depth is copied`,
      );
    }
  }
}

test("35. B2: through the real tile build, a frame drawn under each terrain debug view on a translucent globe, with an opaque and with a translucent back face, hands the ocean the no-surface target (the same globe with no view reads the accumulated depth); that frame left out of the record (the reviewer's S5) fails on the first view", async () => {
  await assertTranslucentDebugViewsKeepTheSea();
  await assert.rejects(
    () => assertTranslucentDebugViewsKeepTheSea(RECORD_MUTANTS.S5),
    {
      code: "ERR_ASSERTION",
      message:
        /B2 opaque back face debugShowTriangulation: a terrain debug view/,
    },
  );
});

async function assertUnknownEntryPointKeepsTheSea(overrides = []) {
  const cleared = {
    oceanFrusta: [0],
    clearGlobeDepth: true,
    useDepthPlane: true,
    nearOpaque: false,
    globe: globeDials(LIDDED_GLOBE),
  };
  // An entry built with the enhanced ocean whose descriptor names
  // `entryPoint`, resolved through the renderer, which marks it with the real
  // `markGlobePipelineLidsSea`; then the tile draws its pipeline.
  const resolveAndDraw = (pipeline, entryPoint) => (mod, fs) => {
    globeRendererOf(mod)._noteEnhancedOceanPipelineResolved({
      descriptor: { fragment: { entryPoint } },
      pipeline,
      pending: false,
      oceanGeneration: 0,
      builtEnhanced: true,
    });
    drawGlobeTile(mod, fs, pipeline);
  };

  // Frame 90: the pick fragment entry point.
  const pick = { label: "enhanced entry's pipeline, fragmentPickMain" };
  const f90 = await runFrustumLoopScenario(undefined, {
    ...cleared,
    globeRenderer: true,
    overrides,
    frameNumber: 90,
    beforeLoop: resolveAndDraw(pick, "fragmentPickMain"),
  });
  assert.equal(
    f90.oceanObservedDepth,
    NO_SURFACE_STATE,
    "B3 frame 90, a pipeline resolved for an entry built with the enhanced ocean whose fragment entry point is fragmentPickMain: the no-surface target",
  );

  const { module, frameState } = f90;
  const next = (frameNumber, beforeLoop) =>
    runFrustumLoopScenario(undefined, {
      ...cleared,
      module,
      frameState,
      frameNumber,
      beforeLoop,
    });
  // Frame 91: an entry point the engine does not know.
  const invented = {
    label: "enhanced entry's pipeline, fragmentSeaSurveyMain",
  };
  const f91 = await next(91, resolveAndDraw(invented, "fragmentSeaSurveyMain"));
  assert.equal(
    f91.oceanObservedDepth,
    NO_SURFACE_STATE,
    "B3 frame 91, a pipeline resolved for an entry built with the enhanced ocean whose fragment entry point is one the engine does not know: the no-surface target",
  );
  // Frame 92 (control): the same entry with the lidding entry point.
  const lidding = { label: "enhanced entry's pipeline, fragmentMain" };
  const f92 = await next(92, resolveAndDraw(lidding, "fragmentMain"));
  assert.equal(
    f92.oceanObservedDepth,
    "globe",
    "B3 control, frame 92, the same entry drawing fragmentMain: the accumulated globe-pass depth",
  );
}

test("36. B3: the real markGlobePipelineLidsSea, given an entry built with the enhanced ocean whose descriptor names another fragment entry point (fragmentPickMain, or one the engine does not know), leaves its pipeline out of the lidding set, so a frame whose tile draws it through the real record and loop hands the ocean the no-surface target (fragmentMain lids); the allow-list turned into a deny-list of the debug entry points (the reviewer's S4) fails on the first", async () => {
  await assertUnknownEntryPointKeepsTheSea();
  await assert.rejects(
    () => assertUnknownEntryPointKeepsTheSea(RECORD_MUTANTS.S4),
    {
      code: "ERR_ASSERTION",
      message: /B3 frame 90, a pipeline resolved for an entry built with/,
    },
  );
});
