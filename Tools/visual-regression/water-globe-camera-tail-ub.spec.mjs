// water-globe-camera-tail-ub.spec.mjs — Layer-4 CameraUniforms water tail
// layout, clean-slot restoration, 3D FFT lid discard, real EGM2008 geoid datum
// resolution, per-frame lane cache, and submerged skirt retention pins.
// @purpose Executes WebGPUGlobeSurfaceWaterUB, WebGPUGlobeSurfaceCameraUB, WebGPUGlobeSurfaceRenderer, Globe, OceanSurfacePrimitive, GlobeSurfaceTileProvider, VerticalDatum, the real EGM2008 GeoidUndulationGrid asset, and shipped GlobeTerrain.wgsl via wgsl-mini-eval, with behavioral inertness mutants MB7/MA4, MA3, MA8, M_DATUM, and M_SKIRT.
// @status ACTIVE

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { bundle } from "./lib/engine-stub-bundler.mjs";
import {
  ShaderDefine,
  ShaderDefineHi,
  preprocess,
  readEngineShader,
} from "./lib/wgsl-variant.mjs";
import {
  BUILTINS,
  compileFunction,
  evaluate,
  isVec,
  laneCount,
  laneValues,
  mat4,
  parseExpression,
  stripComments,
  tokenize,
  vec,
  vec2,
  vec4,
} from "./lib/wgsl-mini-eval.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..", "..");
const engine = path.join(root, "packages", "engine", "Source");
const webgpu = path.join(engine, "Renderer", "WebGPU");
const coreDir = path.join(engine, "Core");
const HOOKS = "__waterCameraTailSpecHooks";

globalThis[HOOKS] = {
  fetchArrayBuffer: () => Promise.reject(new Error("unconfigured fetch")),
  fetchedUrls: [],
};

const RESOURCE_STUB = `
  export default class Resource {
    constructor(o) { this.url = typeof o === "string" ? o : o?.url; }
    static createIfNeeded(u) { return u instanceof Resource ? u : new Resource(u); }
    static fetchArrayBuffer(url) {
      globalThis.${HOOKS}.fetchedUrls.push(url);
      return globalThis.${HOOKS}.fetchArrayBuffer(url);
    }
    fetchImage() { return new Promise(() => {}); }
  }
`;

// The math classes live in the `@cesium/core` package; only the three engine
// Core modules below are still reached by relative path.
const CORE_DEFAULTS = [
  "export { Cartesian3, Cartographic, Ellipsoid, EncodedCartesian3, Matrix3, Matrix4, Rectangle } from '@cesium/core';",
  ..."GeoidUndulationGrid Transforms VerticalDatum"
    .split(" ")
    .map((n) => `export { default as ${n} } from '../../Core/${n}.js';`),
];

const ENTRY_SOURCE = [
  "export * from './WebGPUGlobeSurfaceTypes.js';",
  "export * from './WebGPUGlobeSurfaceWaterUB.js';",
  "export { createCameraUniformBuffer } from './WebGPUGlobeSurfaceCameraUB.js';",
  "export { WebGPUGlobeSurfaceRenderer } from './WebGPUGlobeSurfaceRenderer.js';",
  "export { default as FeatureRendererKey } from '../FeatureRendererKey.js';",
  "export { default as Globe } from '../../Scene/Globe.js';",
  "export { default as GlobeSurfaceTileProvider, resetGlobeWaterMirrors } from '../../Scene/GlobeSurfaceTileProvider.js';",
  "export { default as GlobeWater } from '../../Scene/GlobeWater.js';",
  "export { default as OceanSurfacePrimitive } from '../../Scene/OceanSurfacePrimitive.js';",
  "export { default as SceneMode } from '../../Scene/SceneMode.js';",
  ...CORE_DEFAULTS,
].join("\n");

const REAL_MODULES =
  "WebGPUGlobeSurfaceTypes.ts WebGPUGlobeSurfaceWaterUB.ts WebGPUGlobeSurfaceCameraUB.ts WebGPUGlobeSurfaceCameraBlocksUB.ts WebGPUOceanWeatherCoupling.ts WebGPUGlobeSurfaceRenderer.ts WebGPUGlobeLightingFade.ts WebGPUGlobeFragmentDebug.ts WebGPUCloudShadowFrame.ts webgpuTypeHelpers.ts FeatureRendererKey.js Globe.js findGlobeHeightTile.js GlobeSurfaceTileProvider.js GlobeWater.js WaterRegionCollection.ts OctreeNode.js GlobeSurfaceWeathering.ts GlobeWaterDiveGate.js GlobeWaterOcean.js GlobeNightImagery.js GlobeOceanWaveClock.js CelestialWaterReflection.js OceanSurfacePrimitive.js OceanSurfacePrimitiveHelpers.js SceneMode.js ShadowMode.js".split(
    " ",
  );

const PIPELINE_NULL_EXPORTS =
  "selectPickPipeline selectWireframePipeline selectDebugFragmentPipeline selectDepthOnlyBackFacePipeline selectTranslucentBackFacePipeline selectDepthOnlyFrontFacePipeline selectCapturePipeline buildPipelineDescriptor descriptorToGPU warmDefaultPipelines scheduleUnderwaterTier2Warm selectOpaqueBackFacePipeline resolveGlobePipelineEntry"
    .split(" ")
    .map((k) => `export const ${k} = () => null;`)
    .join("\n");

const STUB_SOURCES = {
  "./Resource.js": RESOURCE_STUB,
  "../Core/Resource.js": RESOURCE_STUB,
  "./buildModuleUrl.js": "export default (p) => p;",
  "../Core/buildModuleUrl.js": "export default (p) => p;",
  "../../Scene/GlobeSurfaceTileProviderRendering.js":
    "export const isUndergroundVisible=(_tp,fs)=>Boolean(fs?.cameraUnderground);",
  "./QuadtreePrimitive.js":
    "export default class QuadtreePrimitive{constructor(o){this.tileProvider=o.tileProvider;this._tileProvider=o.tileProvider;}beginFrame(){}update(){}render(){}invalidateAllTiles(){}}",
  "./WebGPURTEAssertions.js": "export const assertCameraRTERoundTrip=()=>{};",
  "./WebGPULogDepth.js":
    "export const recordLogDepthEncoder=()=>{};export const isWebGPULogDepthActive=()=>false;export const isWebGPUPickLogDepthActive=()=>false;",
  "./WebGPUGlobeSurfaceWireframe.js":
    "export const selectWireframePipeline=()=>null;export const getOrCreateWireframeIndices=()=>null;",
  "./WebGPUGlobeSurfaceTileBuffers.js":
    "export const getTileKey=(t)=>`${t.level}_${t.x}_${t.y}`;export const getOrCreateTileBuffers=()=>({vertexBuffer:{},indexBuffer:{size:4800},indexCount:1200,indexFormat:'uint16',strideFloats:6,strideBytes:24,isQuantized:false,hasNormals:true,hasWebMercatorT:false,hasGeodeticSurfaceNormals:false,shadowCastUB:{}});export const evictStaleResources=()=>{};export const removeImageryTexture=()=>{};",
  "./WebGPUGlobeSurfacePipelines.js": `export const selectPipeline = () => ({ label: "color" });\n${PIPELINE_NULL_EXPORTS}`,
  "./WebGPUGlobeSurfaceTileUB.js":
    "export const createTileUniformBuffer=()=>({buffer:{},offset:0,size:2000});",
};

const PRESEED = [
  ...["CameraUB", "CameraBlocksUB", "WaterUB", "Renderer"].map((s) =>
    path.join(webgpu, `WebGPUGlobeSurface${s}.ts`),
  ),
  path.join(webgpu, "WebGPUGlobeTilePassBatcher.ts"),
  ...[
    "Globe",
    "GlobeWater",
    "GlobeSurfaceTileProvider",
    "OceanSurfacePrimitive",
    // The primitive's companion: a stub it shares with the host must declare
    // what both import, and a companion outside the entry's directory is not
    // seeded by the bundler.
    "OceanSurfacePrimitiveHelpers",
    // GlobeWater's companion takes other names from the two ocean stubs the
    // primitive also imports; seeded, the stubs declare both sets whichever
    // importer the bundler reaches first.
    "GlobeWaterOcean",
    "OctreeNode",
  ].map((s) => path.join(engine, "Scene", `${s}.js`)),
  ...["WaterRegionCollection", "GlobeSurfaceWeathering"].map((s) =>
    path.join(engine, "Scene", `${s}.ts`),
  ),
];

const loadEngineBundle = (overrides) =>
  bundle({
    path: path.join(webgpu, "__water-camera-tail-spec.ts"),
    source: ENTRY_SOURCE,
    real: REAL_MODULES,
    realDir: coreDir,
    preseed: PRESEED,
    stubSources: STUB_SOURCES,
    overrides,
  });

const mutateBundle = (basename, label, from, to) =>
  loadEngineBundle([{ basename, label, mutate: (s) => s.replace(from, to) }]);

const ns = await loadEngineBundle();

const egmFileBytes = fs.readFileSync(
  path.join(engine, ns.GeoidUndulationGrid.ASSET_PATH),
);
const EGM2008_BUFFER = egmFileBytes.buffer.slice(
  egmFileBytes.byteOffset,
  egmFileBytes.byteOffset + egmFileBytes.byteLength,
);

const RAW_GLOBE_WGSL = readEngineShader(
  "Shaders/WebGPU/Globe/GlobeTerrain.wgsl",
);
const ENHANCED_UW_WGSL = stripComments(
  preprocess(
    RAW_GLOBE_WGSL,
    0,
    (ShaderDefineHi.ENHANCED_OCEAN | ShaderDefineHi.UNDERWATER_OPTICS) >>> 0,
  ),
);
const ENHANCED_CAPTURE_WGSL = stripComments(
  preprocess(
    RAW_GLOBE_WGSL,
    ShaderDefine.CAPTURE_MODE,
    ShaderDefineHi.ENHANCED_OCEAN,
  ),
);

function withSwizzles(v) {
  if (!isVec(v)) return v;
  const n = laneCount(v);
  const base =
    n === 2 ? vec2(v.x, v.y) : n === 3 ? vec(v.x, v.y, v.z) : { ...v };
  const g = (fn) => ({ get: fn });
  return Object.defineProperties(base, {
    xy: g(() => withSwizzles(vec2(v.x, v.y))),
    yx: g(() => withSwizzles(vec2(v.y, v.x))),
    r: g(() => v.x),
    g: g(() => v.y),
    ...(n >= 3
      ? { xyz: g(() => withSwizzles(vec(v.x, v.y, v.z))), b: g(() => v.z) }
      : {}),
    ...(n === 4
      ? { zw: g(() => withSwizzles(vec2(v.z, v.w))), a: g(() => v.w) }
      : {}),
  });
}

function makeVecCtor(arity) {
  const ctor = arity === 2 ? vec2 : arity === 3 ? vec : vec4;
  return (...args) => {
    const flat = args.flatMap((a) => (isVec(a) ? laneValues(a) : [a]));
    if (flat.length === 1) while (flat.length < arity) flat.push(flat[0]);
    assert.equal(flat.length, arity);
    return withSwizzles(ctor(...flat));
  };
}

const V2 = makeVecCtor(2);
const V3 = makeVecCtor(3);
const V4 = makeVecCtor(4);
const ID_COLS = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
// computeSubmergedVolumeComposite's arguments after the surface colour: depth,
// nDotV, wave slope, the world-locked spatial coordinate, the eye-space planar
// position (x, -z), viewCosUp, clock, distance, water mask, ocean transition.
const SUB_TAIL = [
  25,
  0.8,
  V2(0.02, -0.01),
  V2(0.35, 0.62),
  V2(8.0, 45.0),
  0.8,
  3,
  50,
  1,
  1,
];
const liftUnary = (fn) => (x) =>
  isVec(x) ? makeVecCtor(laneCount(x))(...laneValues(x).map(fn)) : fn(x);
const compileWgslFn = (src, name, globals) =>
  compileFunction(
    src
      .replace(/,(\s*\))/g, "$1")
      .replace(
        /if\s*\((photicDiveGate > 1\.0e-3|abyssalDiveGate > 1\.0e-3)\)\s*\{([\s\S]*?)color\s*=\s*([^;]+);\s*\}/g,
        "$2var color = select(color, $3, $1);",
      ),
    name,
    globals,
  );

function makeWgslGlobals(extra = {}) {
  const wrap =
    (f) =>
    (...args) =>
      withSwizzles(f(...args));
  return {
    PI: Math.PI,
    OVR_GLOBE_ALLOW_DISCARD: true,
    OVR_REVERSE_Z: false,
    ...extra,
    __functions: {
      vec2: V2,
      vec3: V3,
      vec4: V4,
      fract: liftUnary((x) => x - Math.floor(x)),
      sin: liftUnary(Math.sin),
      cos: liftUnary(Math.cos),
      exp: liftUnary(Math.exp),
      abs: liftUnary(Math.abs),
      sqrt: liftUnary(Math.sqrt),
      step: (e, x) => (x < e ? 0.0 : 1.0),
      mix: (a, b, t) => {
        if (!isVec(a) && !isVec(b)) return a + (b - a) * t;
        const av = isVec(a) ? laneValues(a) : laneValues(b).map(() => a);
        const bv = isVec(b) ? laneValues(b) : laneValues(a).map(() => b);
        const tv = isVec(t) ? laneValues(t) : av.map(() => t);
        return makeVecCtor(av.length)(
          ...av.map((v, i) => v + (bv[i] - v) * tv[i]),
        );
      },
      clamp: wrap(BUILTINS.clamp),
      smoothstep: wrap(BUILTINS.smoothstep),
      max: wrap(BUILTINS.max),
      min: wrap(BUILTINS.min),
      normalize: wrap(BUILTINS.normalize),
      select: (fVal, tVal, cond) => withSwizzles(cond ? tVal : fVal),
      ...(extra.__functions ?? {}),
    },
  };
}

function makeUniformState(
  mod,
  { lonDeg = -30, latDeg = 48, height = 100 } = {},
) {
  const lonRad = (lonDeg * Math.PI) / 180.0;
  const latRad = (latDeg * Math.PI) / 180.0;
  const posWC = mod.Ellipsoid.WGS84.cartographicToCartesian(
    new mod.Cartographic(lonRad, latRad, height),
  );
  const enc = mod.EncodedCartesian3.fromCartesian(posWC);
  const enu4 = mod.Transforms.eastNorthUpToFixedFrame(
    posWC,
    mod.Ellipsoid.WGS84,
  );
  const eyeToEnu = mod.Matrix3.transpose(
    mod.Matrix4.getMatrix3(enu4, new mod.Matrix3()),
    new mod.Matrix3(),
  );
  const id4 = mod.Matrix4.IDENTITY;
  const z = new mod.Cartesian3(0, 0, 1);
  return {
    posWC,
    lonRad,
    latRad,
    uniformState: {
      view: id4,
      projection: id4,
      modelViewProjectionRelativeToEye: id4,
      previousViewProjection: id4,
      encodedCameraPositionMCHigh: enc.high,
      encodedCameraPositionMCLow: enc.low,
      cameraPosition: posWC,
      lightDirectionEC: z,
      sunDirectionWC: z,
      moonDirectionEC: z,
      eyeHeight: height,
      eyeCartographic: { x: lonRad, y: latRad, z: height },
      eyeToEnu,
      eyeEllipsoidCurvature: { x: 1.0 / 6378137.0, y: 1.0 / 6356752.3 },
    },
  };
}

function packCamera(
  mod,
  { host, uniformState, tileProvider, frameState, tile },
) {
  let floats = null;
  const h = host ?? {
    _cameraUniformData: new Float32Array(mod.CAMERA_UNIFORM_FLOATS),
    _cameraMvpScratch: new Float64Array(16),
    _diagShouldLog: () => false,
  };
  const allocateAndWrite = (d) => {
    floats = new Float32Array(
      d.buffer,
      d.byteOffset,
      mod.CAMERA_UNIFORM_FLOATS,
    ).slice();
    return { buffer: {}, offset: 0 };
  };
  const fsIn = frameState ?? { mode: 3, frameNumber: 1 };
  const prevCtx = fsIn.context;
  fsIn.context = { ...prevCtx, uniformAllocator: { allocateAndWrite } };
  const t = tile ?? {
    level: 10,
    x: 120,
    y: 340,
    rectangle: mod.Rectangle.fromDegrees(-30.5, 47.5, -30.0, 48.0),
  };
  let slice;
  try {
    slice = mod.createCameraUniformBuffer(
      h,
      {},
      uniformState,
      {},
      tileProvider,
      { center: { x: 0, y: 0, z: 0 } },
      fsIn,
      t,
    );
  } finally {
    fsIn.context = prevCtx;
  }
  assert.ok(floats !== null);
  return { floats, size: slice.size, host: h };
}

function buildUnderwaterEvaluators(wgslSrc = ENHANCED_UW_WGSL) {
  const globals = makeWgslGlobals({
    camera: {
      eyeCartographic: V3(0, 0, 1.2),
      rovSpotlightGain: 0,
      emergenceWetness: 0,
      hdrControl: V4(0, 1, 0, 0),
      waterCameraControl: V4(0, 0, 0, 0),
    },
    tile: { oceanTideHeight: 0 },
  });
  globals.__functions.computePhoticSeafloorCaustics = compileWgslFn(
    wgslSrc,
    "computePhoticSeafloorCaustics",
    globals,
  );
  return {
    globals,
    evalBenthic: compileWgslFn(
      wgslSrc,
      "computeUnderwaterVerticalOpticsAndBenthic",
      globals,
    ),
    evalSubmerged: compileWgslFn(
      wgslSrc,
      "computeSubmergedVolumeComposite",
      globals,
    ),
  };
}

// Eye-space position derivatives of a horizontal face (a sea surface or a
// seabed) and of a vertical one (a tile skirt), for the identity ENU frame
// (up is eye-space +z).
const HORIZONTAL_FACE = Object.freeze({ dx: [1, 0, 0], dy: [0, 1, 0] });
const SKIRT_FACE = Object.freeze({ dx: [1, 0, 0], dy: [0, 0, -1] });

// The shipped FFT lid, evaluated from the shader text: the `let` bindings that
// precede the discard (height above the datum, up, the face normal from the
// eye-space position derivatives, the skirt-wall test), the outer condition,
// the core distance and the inner condition. The GPU derivatives are inputs
// here (`face`); `cross` is supplied because wgsl-mini-eval has no cross.
function buildFftLidDiscardEvaluator(wgslSrc = ENHANCED_UW_WGSL) {
  const anchor = "let fftHorizontalEnu =";
  assert.equal(wgslSrc.split(anchor).length - 1, 1);
  const start = wgslSrc.lastIndexOf("if (", wgslSrc.indexOf(anchor));
  const end = wgslSrc.indexOf("//>>else", start);
  const block = wgslSrc.slice(start, end > 0 ? end : start + 380);
  const m =
    /if\s*\(([\s\S]*?)\)\s*\{\s*let\s+fftHorizontalEnu\s*=\s*([^;]+);\s*if\s*\(([\s\S]*?)\)\s*\{\s*discard;/.exec(
      block,
    );
  assert.ok(m !== null, "expected FFT lid discard AST structure");
  const outerAst = parseExpression(tokenize(m[1]), 0).node;
  const innerAst = parseExpression(tokenize(m[3]), 0).node;
  // The lid's own bindings between the last statement before it and the
  // outer `if` (none on the round-1 text).
  const lidLetsAt = wgslSrc.lastIndexOf("let lidHeightAboveDatum", start);
  const lets = [];
  if (lidLetsAt >= 0 && start - lidLetsAt < 1200) {
    for (const lm of wgslSrc
      .slice(lidLetsAt, start)
      .matchAll(/let\s+(\w+)\s*=\s*([\s\S]*?);/g)) {
      lets.push([lm[1], parseExpression(tokenize(lm[2]), 0).node]);
    }
  }
  // `datumW` is `waterCameraControl.w`, the resolved sea-level datum at the eye
  // (the EGM2008 undulation on geoid terrain, 0 on the ellipsoid).
  return (
    waterCameraControlZ,
    waterMask,
    vHeight,
    posEC,
    cols = ID_COLS,
    datumW = 0,
    face = HORIZONTAL_FACE,
  ) => {
    const env = makeWgslGlobals({
      camera: {
        waterCameraControl: V4(0, 0, waterCameraControlZ, datumW),
        eyeToEnu: mat4(cols),
      },
      input: {
        v_height: vHeight,
        v_positionEC: V4(posEC[0], posEC[1], posEC[2], 1.0),
        // The vertex stage writes length(v_positionEC).
        v_distance: Math.hypot(posEC[0], posEC[1], posEC[2]),
      },
      waterMask,
      lidPositionDx: V3(...face.dx),
      lidPositionDy: V3(...face.dy),
    });
    env.__functions.cross = (u, v) =>
      V3(u.y * v.z - u.z * v.y, u.z * v.x - u.x * v.z, u.x * v.y - u.y * v.x);
    for (const [name, ast] of lets) {
      env[name] = evaluate(ast, env);
    }
    if (!evaluate(outerAst, env)) return false;
    const mat = env.camera.eyeToEnu.__mat4;
    const p = env.input.v_positionEC;
    env.fftHorizontalEnu = V2(
      mat[0] * p.x + mat[4] * p.y + mat[8] * p.z,
      mat[1] * p.x + mat[5] * p.y + mat[9] * p.z,
    );
    return Boolean(evaluate(innerAst, env));
  };
}

// The skirt of a tile inside the FFT core hangs below the sea by the tile's
// skirt height (4 x the level's geometric error: 2.39 m at level 19 on the
// ellipsoid, about 38 m at level 15). Inside the core, on a water texel:
// (a) a skirt 2.4 m below the datum and (b) one 30 m below are discarded,
// (c) a seabed 30 m below keeps drawing (the FFT ocean must see it), and so
// does a steep 85-degree seabed face, (d) the sea surface is discarded on the
// ellipsoid and on the geoid datum; (e) a land-texel skirt and (f) anything
// outside the core keep drawing, as does a wall above the FFT surface.
const steepSeabedFace = Object.freeze({
  dx: [1, 0, 0],
  dy: [0, Math.cos((85 * Math.PI) / 180), -Math.sin((85 * Math.PI) / 180)],
});
function checkFftLidDropsSkirts(wgslSrc) {
  const lid = buildFftLidDiscardEvaluator(wgslSrc);
  for (const datum of [0.0, -101.64]) {
    const at = (vHeight, pos, mask, face) =>
      lid(2100.0, mask, datum + vHeight, pos, ID_COLS, datum, face);
    const inside = [600, 500, -35];
    // The delivered lid drops the globe's own sea only on an open-ocean texel
    // (mask > 0.97) within 650 m of the eye.
    const insideNear = [300, 250, -35];
    const outside = [2200, 600, -35];
    const say = (text) => `${text} (datum ${datum})`;
    for (const skirtDepth of [2.4, 9.6, 30.0, 38.2]) {
      assert.equal(
        at(-skirtDepth, inside, 0.9, SKIRT_FACE),
        true,
        say(
          `a water-texel skirt ${skirtDepth} m below the datum inside the core is discarded`,
        ),
      );
      assert.equal(
        at(-skirtDepth, inside, 0.1, SKIRT_FACE),
        false,
        say(`a land-texel skirt ${skirtDepth} m below keeps drawing`),
      );
      assert.equal(
        at(-skirtDepth, outside, 0.9, SKIRT_FACE),
        false,
        say(`a skirt ${skirtDepth} m below outside the core keeps drawing`),
      );
    }
    for (const depth of [5.0, 30.0, 300.0]) {
      assert.equal(
        at(-depth, inside, 0.9, HORIZONTAL_FACE),
        false,
        say(
          `a seabed ${depth} m below the datum keeps drawing under the FFT ocean`,
        ),
      );
    }
    assert.equal(
      at(-30.0, inside, 0.9, steepSeabedFace),
      false,
      say("a steep (85 deg) seabed face 30 m below keeps drawing"),
    );
    assert.equal(
      at(10.0, inside, 0.9, SKIRT_FACE),
      false,
      say(
        "a wall 10 m above the datum is above the FFT surface and keeps drawing",
      ),
    );
    assert.equal(
      at(0.0, insideNear, 0.98, HORIZONTAL_FACE),
      true,
      say("the globe's own sea at the datum inside the core is discarded"),
    );
    assert.equal(
      at(1.5, insideNear, 0.98, HORIZONTAL_FACE),
      true,
      say("the globe's own sea within the lid band is discarded"),
    );
    assert.equal(
      at(0.0, inside, 0.98, HORIZONTAL_FACE),
      false,
      say(
        "the sea inside the core but 650 m or more from the eye keeps drawing",
      ),
    );
    assert.equal(
      at(0.0, insideNear, 0.9, HORIZONTAL_FACE),
      false,
      say("a sea texel below the open-ocean mask keeps drawing"),
    );
    assert.equal(
      at(0.0, outside, 0.98, HORIZONTAL_FACE),
      false,
      say("the sea outside the core keeps drawing"),
    );
  }
}

function makeRendererHarness(mod) {
  const emptyBg = () => ({});
  return Object.assign(
    Object.create(mod.WebGPUGlobeSurfaceRenderer.prototype),
    {
      _isInitialized: true,
      _device: {},
      _scenePipelineFormatGeneration: 0,
      _imagerySlotCount: 16,
      _lastProbeFlag: false,
      _diagTileCount: 0,
      _cameraUniformData: new Float32Array(mod.CAMERA_UNIFORM_FLOATS),
      _cameraMvpScratch: new Float64Array(16),
      _diagShouldLog: () => false,
      _oceanTier: { deficit: 0 },
      _tickOceanTier: emptyBg,
      _bindGroupCache: { beginFrame: emptyBg },
      _eclipseUniforms: { prepare: emptyBg },
      _getOrCreateBindGroup0: () => ({ bindGroup: {}, dynamicOffsets: [0, 0] }),
      _createTextureBindGroup: emptyBg,
      _createWaterOceanBindGroup: emptyBg,
      _getOrCreateFrameEffectsBindGroup: emptyBg,
      _createWaterOceanMaterialBindGroup: emptyBg,
    },
  );
}

test("clean-slot restoration and CameraUniforms water tail round-trip (W4A-U1/U2, W4B-W5, W4B-W7)", () => {
  for (const [k, v] of [
    ["CAMERA_UNIFORM_FLOATS", 272],
    ["CAMERA_UNIFORM_BYTES", 1088],
    ["WATER_CAMERA_TAIL_FLOATS", 8],
    ["ROV_SPOTLIGHT_GAIN_OFFSET", 262],
    ["EMERGENCE_WETNESS_OFFSET", 263],
    ["WATER_CAMERA_CONTROL_OFFSET", 264],
    ["WATER_WAVE_GROUP_CONTROL_OFFSET", 268],
  ]) {
    assert.equal(ns[k], v);
  }
  const { uniformState } = makeUniformState(ns, { height: 1.2 });
  const activeTp = {
    enableEnhancedOcean: true,
    waterSubmersibleLightEnabled: true,
    waterSubmersibleLightIntensity: 2.2,
    waterEmergenceWetness: 0.85,
    waterNearSurfaceTransparency: 0.65,
    waterDiveDepthMeters: 42.0,
    oceanWaveSeconds: 19.5,
  };
  const fs1 = {
    mode: 3,
    frameNumber: 1,
    oceanFftActive: true,
    oceanFftCoreRadiusM: 2100,
  };
  const { floats, size } = packCamera(ns, {
    uniformState,
    tileProvider: activeTp,
    frameState: fs1,
  });
  assert.equal(size, 1088);
  for (const idx of [178, 179, 189, 190, 191, 195, 230, 231]) {
    assert.equal(floats[idx], 0.0, `float ${idx} reserved`);
  }
  // 268-271: the per-tile wave-group and seabed-lattice phases of the default
  // pack tile (west -30.5, south 47.5), f64-folded on the CPU, written only for
  // an enhanced-ocean tile.
  const originU = ((-30.5 * Math.PI) / 180.0) * (0.5 / Math.PI) + 0.5;
  const originV = ((47.5 * Math.PI) / 180.0) * (1.0 / Math.PI) + 0.5;
  const frac = (v) => v - Math.floor(v);
  assert.equal(ns.OCEAN_SEABED_REPEATS, 1000.0);
  for (const [idx, want] of [
    [268, frac(originU * ns.OCEAN_GROUP_REPEATS)],
    [269, frac(originV * ns.OCEAN_GROUP_REPEATS)],
    [270, frac(originU * 1000.0)],
    [271, frac(originV * 1000.0)],
  ]) {
    assert.equal(floats[idx], Math.fround(want), `float ${idx} tile phase`);
  }
  const { floats: offFloats } = packCamera(ns, {
    uniformState,
    tileProvider: { ...activeTp, enableEnhancedOcean: false },
    frameState: { mode: 3, frameNumber: 2 },
  });
  for (const idx of [268, 269, 270, 271]) {
    assert.equal(
      offFloats[idx],
      0.0,
      `float ${idx} is 0 off the enhanced ocean`,
    );
  }
  assert.equal(floats[ns.OCEAN_WAVE_SECONDS_OFFSET], 19.5);
  for (const [i, want] of [
    [262, 2.2],
    [263, 0.85],
    [264, 0.65],
    [265, 42.0],
    [266, 2100.0],
  ]) {
    assert.ok(Math.abs(floats[i] - want) < 1e-6);
  }

  // W4B-W7: rovSpotlightGain and emergenceWetness compose independently in WGSL.
  const uw = buildUnderwaterEvaluators();
  const benthic = (h, gain, wet, d = 12, dist = 10) => {
    uw.globals.camera.eyeCartographic = V3(0, 0, h);
    uw.globals.camera.rovSpotlightGain = gain;
    uw.globals.camera.emergenceWetness = wet;
    return uw.evalBenthic(
      d,
      V3(0, 0, 1),
      V3(0, 0, 1),
      V3(0, 0, 1),
      V2(0.04, 0.03),
      V2(0.04, 0.03),
      4,
      dist,
    );
  };
  const dryMeniscus = benthic(1.2, 0.0, 0.0);
  const wetLampOff = benthic(1.2, 0.0, 0.85);
  assert.ok(wetLampOff.z > dryMeniscus.z + 0.01);
  assert.ok(Math.abs(benthic(1.2, 2.2, 0.85).z - wetLampOff.z) < 1e-9);
  assert.ok(
    benthic(-280, 2.2, 0.85, 300, 40).x >
      benthic(-280, 0.0, 0.85, 300, 40).x + 0.08,
  );

  // Opt-in nearSurfaceTransparency (.x) and diveDepthMeters (.y) modulate submerged composite.
  const baseSurf = V3(0.04, 0.12, 0.22);
  const runSub = (h, x, y) => {
    uw.globals.camera.eyeCartographic = V3(0, 0, h);
    uw.globals.camera.waterCameraControl = V4(x, y, 0.0, 0.0);
    return uw.evalSubmerged(baseSurf, ...SUB_TAIL);
  };
  assert.equal(runSub(60.0, 0.0, 0.0).x, baseSurf.x);
  assert.notEqual(runSub(60.0, 0.75, 0.0).y, baseSurf.y);
  assert.notEqual(runSub(120.0, 0.0, 35.0).z, baseSurf.z);
});

test("end-to-end 3D FFT lid discard: Globe.beginFrame -> OceanSurfacePrimitive.update -> CameraUB -> fragmentMain (W4A-F1.1)", () => {
  const globe = new ns.Globe(ns.Ellipsoid.WGS84);
  const tp = globe._surface.tileProvider;
  globe.enableEnhancedOcean = true;
  const { posWC, uniformState } = makeUniformState(ns, {
    lonDeg: -140.0,
    latDeg: 10.0,
    height: 35.0,
  });
  const frameState = {
    passes: { render: true },
    mode: ns.SceneMode.SCENE3D,
    frameNumber: 3,
    camera: {
      positionWC: posWC,
      positionCartographic: { height: 35.0 },
      pitch: -0.3,
    },
    commandList: [],
    context: {
      isWebGPU: true,
      uniformState,
      getFeatureRenderer: (k) =>
        k === ns.FeatureRendererKey.FFT_OCEAN
          ? { update: (_p, fs) => fs.commandList.push({ label: "fft-ocean" }) }
          : undefined,
    },
  };

  globe.beginFrame(frameState);
  assert.equal(frameState.oceanFftActive, false);
  assert.equal(frameState.oceanFftCoreRadiusM, 0.0);

  new ns.OceanSurfacePrimitive({ patchExtent: 3000 }).update(frameState);
  assert.equal(frameState.oceanFftActive, true);
  assert.ok(Math.abs(frameState.oceanFftCoreRadiusM - 2100.0) < 1e-9);

  const { floats: cam3D } = packCamera(ns, {
    uniformState,
    tileProvider: tp,
    frameState,
  });
  assert.equal(cam3D[266], 2100.0);
  const { floats: cam2D } = packCamera(ns, {
    uniformState,
    tileProvider: tp,
    frameState: { ...frameState, mode: ns.SceneMode.SCENE2D, frameNumber: 4 },
  });
  assert.equal(cam2D[266], 0.0);

  const evalDiscard = buildFftLidDiscardEvaluator(ENHANCED_UW_WGSL);
  for (const [mask, vh, pos, want, msg] of [
    [0.98, 0.0, [300, 250, -35], true, "inside core"],
    [0.98, 0.0, [2200, 600, -35], false, "outside core"],
    [0.9, 4.5, [300, 200, -30], false, "coastal >=2m"],
    [0.1, 0.0, [300, 200, -35], false, "dry land"],
  ]) {
    assert.equal(
      evalDiscard(cam3D[266], mask, vh, pos, ID_COLS, cam3D[267]),
      want,
      msg,
    );
  }
  assert.equal(cam3D[267], 0.0, "an ellipsoid globe packs a 0 m datum");
  // The capture variant carries no lid discard; its one read of the FFT core
  // is the coastal seabed colour blend.
  assert.equal(ENHANCED_CAPTURE_WGSL.includes("deepOpenOceanDiscard"), false);
  assert.equal(ENHANCED_CAPTURE_WGSL.includes("fftHorizontalEnu"), false);
  assert.equal(
    ENHANCED_CAPTURE_WGSL.split("camera.waterCameraControl.z > 0.0").length - 1,
    1,
  );
  assert.match(
    ENHANCED_CAPTURE_WGSL,
    /let insideFftLid =\s*camera\.waterCameraControl\.z > 0\.0 &&/,
  );
});

// On geoid terrain (Cesium World Terrain resolves AUTO to GEOID) the baked sea
// sits near the EGM2008 undulation N, which is more than 100 m below the
// ellipsoid off Sri Lanka. The lid discard must fire there, on the shipped
// shader text, with the datum the camera packer writes from the real grid.
function checkFftLidOnGeoidTerrain(wgslSrc) {
  const realGrid = new ns.GeoidUndulationGrid(EGM2008_BUFFER);
  ns.GeoidUndulationGrid.setEgm2008ForTesting(realGrid);
  try {
    const { uniformState, lonRad, latRad } = makeUniformState(ns, {
      lonDeg: 80.5,
      latDeg: 5.5,
      height: 35.0,
    });
    const geoidN = realGrid.sample(lonRad, latRad);
    assert.ok(
      geoidN < -90.0,
      `EGM2008 off Sri Lanka is about -100 m, got ${geoidN}`,
    );
    const pack = (terrainProvider, frameNumber) =>
      packCamera(ns, {
        uniformState,
        tileProvider: {
          enableEnhancedOcean: true,
          oceanVerticalDatum: ns.VerticalDatum.AUTO,
          terrainProvider,
        },
        frameState: {
          mode: 3,
          frameNumber,
          oceanFftActive: true,
          oceanFftCoreRadiusM: 2100.0,
        },
      }).floats;
    const geoidFloats = pack({ hasWaterMask: true }, 21);
    assert.equal(geoidFloats[266], 2100.0);
    assert.equal(geoidFloats[267], Math.fround(geoidN));
    const evalDiscard = buildFftLidDiscardEvaluator(wgslSrc);
    const lid = (vHeight, pos, mask = 0.98) =>
      evalDiscard(
        geoidFloats[266],
        mask,
        vHeight,
        pos,
        ID_COLS,
        geoidFloats[267],
      );
    assert.equal(
      lid(geoidN, [300, 250, -35]),
      true,
      "geoid sea inside the core is discarded",
    );
    assert.equal(
      lid(geoidN + 1.5, [300, 250, -35]),
      true,
      "within 2 m of the geoid datum",
    );
    assert.equal(
      lid(geoidN + 4.64, [300, 250, -35]),
      false,
      "a 4.6 m coast above the geoid sea stays",
    );
    assert.equal(
      lid(0.0, [300, 250, -35]),
      false,
      "land at the ellipsoid, 100 m above the geoid sea, stays",
    );
    assert.equal(lid(geoidN, [2200, 600, -35]), false, "outside the core");
    assert.equal(lid(geoidN, [300, 250, -35], 0.1), false, "dry land");
    // The same camera over ellipsoid terrain packs a 0 m datum and keeps the
    // ellipsoid cases.
    const ellipsoidFloats = pack(undefined, 22);
    assert.equal(ellipsoidFloats[267], 0.0);
    const lidEllipsoid = (vHeight) =>
      evalDiscard(
        ellipsoidFloats[266],
        0.98,
        vHeight,
        [300, 250, -35],
        ID_COLS,
        ellipsoidFloats[267],
      );
    assert.equal(lidEllipsoid(0.0), true, "ellipsoid sea inside the core");
    assert.equal(lidEllipsoid(4.5), false, "ellipsoid coast >= 2 m");
  } finally {
    ns.GeoidUndulationGrid.setEgm2008ForTesting(undefined);
  }
}

test("3D FFT lid drops the tile skirts under the FFT ocean on water texels inside the core, on the ellipsoid and on geoid terrain, and keeps land, outside and seabed geometry", () => {
  checkFftLidDropsSkirts(ENHANCED_UW_WGSL);
});

test("INERTNESS MUTANT — the round-1 lid predicate (only fragments within 2 m of the datum) turns the skirt check RED", () => {
  const start = ENHANCED_UW_WGSL.indexOf("let lidHeightAboveDatum");
  const anchor =
    "        lidHeightAboveDatum < 2.0 &&\n        deepOpenOceanDiscard\n";
  assert.ok(start >= 0);
  assert.equal(ENHANCED_UW_WGSL.split(anchor).length - 1, 1);
  const roundOne = ENHANCED_UW_WGSL.replace(
    anchor,
    "        abs(input.v_height - camera.waterCameraControl.w) < 2.0\n",
  );
  assert.throws(() => checkFftLidDropsSkirts(roundOne), {
    code: "ERR_ASSERTION",
  });
});

test("INERTNESS MUTANT — a lid that drops everything below the band on a water texel turns the seabed case RED", () => {
  const anchor =
    "        lidHeightAboveDatum < 2.0 &&\n        deepOpenOceanDiscard\n";
  assert.equal(ENHANCED_UW_WGSL.split(anchor).length - 1, 1);
  const dropAll = ENHANCED_UW_WGSL.replace(
    anchor,
    "        lidHeightAboveDatum < 2.0 &&\n        waterMask > 0.80\n",
  );
  assert.throws(() => checkFftLidDropsSkirts(dropAll), {
    code: "ERR_ASSERTION",
  });
  // And the seabed is the case that catches it.
  const lid = buildFftLidDiscardEvaluator(dropAll);
  assert.equal(
    lid(2100.0, 0.9, -30.0, [600, 500, -35], ID_COLS, 0.0, HORIZONTAL_FACE),
    true,
  );
});

test("3D FFT lid discard on geoid terrain compares the fragment with the resolved sea-level datum the camera packs", () => {
  checkFftLidOnGeoidTerrain(ENHANCED_UW_WGSL);
});

// With no FFT core published (`waterCameraControl.z` = 0: the ocean opt-in is
// off) the lid cannot discard, on any mask, height, face or datum that drops
// inside a 2,100 m core.
function checkFftLidGatedByCore(wgslSrc) {
  const lid = buildFftLidDiscardEvaluator(wgslSrc);
  const cases = [];
  for (const datum of [0.0, -101.64]) {
    for (const mask of [0.98, 0.9]) {
      for (const vHeight of [0.0, 1.5, -2.4, -38.2]) {
        for (const face of [HORIZONTAL_FACE, SKIRT_FACE]) {
          for (const pos of [
            [300, 250, -35],
            [600, 500, -35],
          ]) {
            cases.push([mask, datum + vHeight, pos, datum, face]);
          }
        }
      }
    }
  }
  const dropped = cases.filter(([mask, h, pos, datum, face]) =>
    lid(2100.0, mask, h, pos, ID_COLS, datum, face),
  );
  assert.ok(dropped.length > 0, "the same cases drop inside a 2,100 m core");
  for (const [mask, h, pos, datum, face] of cases) {
    assert.equal(
      lid(0.0, mask, h, pos, ID_COLS, datum, face),
      false,
      `no FFT core: mask ${mask}, height ${h} m, datum ${datum} m keeps drawing`,
    );
  }
}

test("3D FFT lid: with no FFT core published (waterCameraControl.z = 0, the ocean opt-in off) the predicate cannot discard", () => {
  checkFftLidGatedByCore(ENHANCED_UW_WGSL);
});

test("INERTNESS MUTANT — the lid's two core gates widened to a fixed 2,100 m turn the opt-in-off check RED", () => {
  const outer =
    "        OVR_GLOBE_ALLOW_DISCARD &&\n        camera.waterCameraControl.z > 0.0 &&\n";
  const inner = "if (length(fftHorizontalEnu) < camera.waterCameraControl.z) {";
  assert.equal(ENHANCED_UW_WGSL.split(outer).length - 1, 1);
  assert.equal(ENHANCED_UW_WGSL.split(inner).length - 1, 1);
  const ungated = ENHANCED_UW_WGSL.replace(
    outer,
    "        OVR_GLOBE_ALLOW_DISCARD &&\n        camera.waterCameraControl.z >= 0.0 &&\n",
  ).replace(
    inner,
    "if (length(fftHorizontalEnu) < camera.waterCameraControl.z + 2100.0) {",
  );
  assert.throws(() => checkFftLidGatedByCore(ungated), {
    code: "ERR_ASSERTION",
  });
});

test("INERTNESS MUTANT — comparing the lid's fragment height with the ellipsoid again turns the geoid lid check RED", () => {
  const anchor =
    "let lidHeightAboveDatum = input.v_height - camera.waterCameraControl.w;";
  assert.equal(ENHANCED_UW_WGSL.split(anchor).length - 1, 1);
  const ellipsoidLid = ENHANCED_UW_WGSL.replace(
    anchor,
    "let lidHeightAboveDatum = input.v_height;",
  );
  assert.throws(() => checkFftLidOnGeoidTerrain(ellipsoidLid), {
    code: "ERR_ASSERTION",
  });
});

test("real EGM2008 GeoidUndulationGrid asset, Globe.beginFrame auto-load, and no-provider ELLIPSOID pin (W4A-F1.4, W4A-U4)", async () => {
  const g0 = new ns.Globe(ns.Ellipsoid.WGS84);
  assert.equal(
    g0._surface.tileProvider.oceanVerticalDatum,
    ns.VerticalDatum.AUTO,
  );
  const dirtyTp = { oceanVerticalDatum: ns.VerticalDatum.GEOID };
  ns.resetGlobeWaterMirrors(dirtyTp);
  assert.equal(dirtyTp.oceanVerticalDatum, ns.VerticalDatum.AUTO);
  const realGrid = new ns.GeoidUndulationGrid(EGM2008_BUFFER);
  assert.deepEqual(
    [realGrid.longitudeCount, realGrid.latitudeCount],
    [721, 361],
  );

  try {
    ns.GeoidUndulationGrid.setEgm2008ForTesting(undefined);
    globalThis[HOOKS].fetchedUrls.length = 0;
    globalThis[HOOKS].fetchArrayBuffer = () => Promise.resolve(EGM2008_BUFFER);
    const globe = new ns.Globe(ns.Ellipsoid.WGS84);
    const tp = globe._surface.tileProvider;
    globe._water = new ns.GlobeWater(
      { primitives: { add() {}, remove() {} }, globe },
      globe,
    );
    globe.enableEnhancedOcean = true;
    const quantizedTerrain = { hasWaterMask: true };
    globe._terrainProvider = quantizedTerrain;
    assert.equal(globe._water.hasOcean, false);
    const renderFs = {
      passes: { render: true },
      mode: ns.SceneMode.SCENE3D,
      camera: { positionCartographic: { height: 50.0 }, pitch: -0.2 },
    };
    globe.beginFrame(renderFs);
    assert.equal(globe._water.hasOcean, false);
    assert.equal(tp.oceanVerticalDatum, ns.VerticalDatum.AUTO);
    assert.equal(globalThis[HOOKS].fetchedUrls.length, 1);
    await new Promise((r) => setTimeout(r, 0));
    await new Promise((r) => setTimeout(r, 0));
    assert.ok(ns.GeoidUndulationGrid.getEgm2008() !== undefined);
    ns.GeoidUndulationGrid.setEgm2008ForTesting(undefined);
    ns.GeoidUndulationGrid.setEgm2008LoadFailedForTesting(true);
    globalThis[HOOKS].fetchedUrls.length = 0;
    globe.beginFrame(renderFs);
    assert.equal(globalThis[HOOKS].fetchedUrls.length, 0);

    ns.GeoidUndulationGrid.setEgm2008ForTesting(realGrid);
    const { uniformState, lonRad, latRad } = makeUniformState(ns, {
      lonDeg: -28,
      latDeg: 52,
      height: 30,
    });
    const expectedGeoidM = realGrid.sample(lonRad, latRad);
    assert.ok(expectedGeoidM > 45.0);
    const packDatum = (terrainProvider, frameNumber) =>
      packCamera(ns, {
        uniformState,
        tileProvider: {
          enableEnhancedOcean: true,
          oceanVerticalDatum: ns.VerticalDatum.AUTO,
          terrainProvider,
        },
        frameState: { mode: 3, frameNumber },
      }).floats;
    assert.equal(packDatum(undefined, 10)[267], 0.0);
    const geoidFloats = packDatum(quantizedTerrain, 11);
    assert.equal(geoidFloats[267], Math.fround(expectedGeoidM));

    const uw = buildUnderwaterEvaluators();
    const baseSurf = V3(0.05, 0.14, 0.24);
    const evalAt45 = (geoidM) => {
      uw.globals.camera.eyeCartographic = V3(lonRad, latRad, 45.0);
      uw.globals.camera.waterCameraControl = V4(0.0, 0.0, 0.0, geoidM);
      return uw.evalSubmerged(
        baseSurf,
        40,
        0.8,
        V2(0.01),
        V2(0.2, 0.4),
        V2(6.0, 30.0),
        0.8,
        2,
        35,
        1,
        1,
      );
    };
    assert.equal(evalAt45(0.0).x, baseSurf.x);
    assert.notEqual(evalAt45(geoidFloats[267]).z, baseSurf.z);
  } finally {
    ns.GeoidUndulationGrid.setEgm2008ForTesting(undefined);
  }
});

// The walk Globe#_getHeightTile hands the dive gate its tile with is real in
// this bundle: stubbed, the member returns a Proxy that the gate reads as water.
test("the bundled real Globe's _getHeightTile returns one of its quadtree's own tiles, so the dive gate in this bundle reads a real tile", () => {
  const globe = new ns.Globe(ns.Ellipsoid.WGS84);
  const meshed = (west, south, east, north, level) => ({
    level,
    rectangle: { west, south, east, north },
    data: { renderedMesh: {} },
  });
  const levelZeroTiles = [
    meshed(-Math.PI, -Math.PI / 2, 0, Math.PI / 2, 0),
    meshed(0, -Math.PI / 2, Math.PI, Math.PI / 2, 0),
  ];
  const northWest = meshed(0, 0, Math.PI / 2, Math.PI / 2, 1);
  levelZeroTiles[1]._northwestChild = northWest;
  globe._surface = { _levelZeroTiles: levelZeroTiles };
  const tile = globe._getHeightTile({
    longitude: 0.5,
    latitude: 0.25,
    height: 0,
  });
  assert.ok(
    [...levelZeroTiles, northWest].includes(tile),
    `Globe#_getHeightTile returns one of the tree's own tile objects (got ${typeof tile})`,
  );
  assert.equal(
    tile,
    northWest,
    "the deepest tile with a mesh that contains the point",
  );
});

test("once-per-frame resolveWaterCameraLanes cache across multi-tile pass (W4A-U3)", () => {
  const realGrid = new ns.GeoidUndulationGrid(EGM2008_BUFFER);
  let sampleCalls = 0;
  const origSample = realGrid.sample.bind(realGrid);
  realGrid.sample = (lon, lat) => {
    sampleCalls++;
    return origSample(lon, lat);
  };

  try {
    ns.GeoidUndulationGrid.setEgm2008ForTesting(realGrid);
    const { uniformState } = makeUniformState(ns, {
      lonDeg: -28.0,
      latDeg: 52.0,
      height: 20.0,
    });
    const host = {
      _cameraUniformData: new Float32Array(ns.CAMERA_UNIFORM_FLOATS),
      _cameraMvpScratch: new Float64Array(16),
      _diagShouldLog: () => false,
    };
    const tp = {
      enableEnhancedOcean: true,
      oceanVerticalDatum: ns.VerticalDatum.GEOID,
      terrainProvider: { hasWaterMask: true },
    };
    const sharedFrameState = { mode: 3, frameNumber: 42 };
    const groupPhasesX = new Set();
    for (let i = 0; i < 12; i++) {
      const tile = {
        level: 11,
        x: 300 + i,
        y: 610,
        rectangle: ns.Rectangle.fromDegrees(
          -35 + i * 0.25,
          51,
          -34.75 + i * 0.25,
          51.25,
        ),
      };
      const { floats } = packCamera(ns, {
        host,
        uniformState,
        tileProvider: tp,
        frameState: sharedFrameState,
        tile,
      });
      groupPhasesX.add(floats[268]);
    }
    assert.equal(sampleCalls, 1, "12 tiles sample EGM2008 once");
    assert.ok(groupPhasesX.size > 8, "wave-group phase varies per tile");
    packCamera(ns, {
      host,
      uniformState,
      tileProvider: tp,
      frameState: { mode: 3, frameNumber: 43 },
    });
    assert.equal(sampleCalls, 2, "frameNumber 43 refreshes once");

    // Synthetic frameState without finite frameNumber bypasses cache.
    ns.resolveWaterCameraLanes(host, tp, uniformState, { mode: 3 });
    ns.resolveWaterCameraLanes(host, tp, uniformState, { mode: 3 });
    assert.equal(sampleCalls, 4);
  } finally {
    ns.GeoidUndulationGrid.setEgm2008ForTesting(undefined);
  }
});

function runSkirtCmd(mod, renderer, enhanced, under, us, fn) {
  const rect = mod.Rectangle.fromDegrees(-158.0, 21.0, -157.8, 21.2);
  const tile = { level: 12, x: 410, y: 905, rectangle: rect };
  const mesh = {
    center: new mod.Cartesian3(0, 0, 0),
    indexCountWithoutSkirts: 960,
  };
  const context = { uniformAllocator: { allocateAndWrite: () => ({}) } };
  const tp = { enableEnhancedOcean: enhanced, showSkirts: true };
  const fs = { mode: 3, frameNumber: fn, cameraUnderground: under, context };
  return renderer.createTileCommands(
    tile,
    { renderedMesh: mesh, imagery: [] },
    tp,
    fs,
    us,
  )[0].indexCount;
}

test("submerged terrain-skirt retention on WebGPUGlobeSurfaceRenderer.createTileCommands", () => {
  const renderer = makeRendererHarness(ns);
  const subUs = makeUniformState(ns, { height: -18.0 }).uniformState;
  const highUs = makeUniformState(ns, { height: 140.0 }).uniformState;
  assert.equal(runSkirtCmd(ns, renderer, false, false, highUs, 1), 1200);
  assert.equal(runSkirtCmd(ns, renderer, false, true, subUs, 2), 960);
  assert.equal(runSkirtCmd(ns, renderer, true, true, highUs, 3), 960);
  assert.equal(runSkirtCmd(ns, renderer, true, true, subUs, 4), 1200);
});

test("INERTNESS MUTANTS — MB7/MA4, MA3, MA8, M_DATUM, and M_SKIRT each fail behavioral assertions", async () => {
  const mustFail = (fn) => assert.throws(fn, { code: "ERR_ASSERTION" });
  // MB7 / MA4 (producer + WGSL): zeroing packed FFT core radius or disabling fragment discard lets flat lid survive.
  const mutMb7Prod = await mutateBundle(
    "WebGPUGlobeSurfaceWaterUB",
    "MB7_PROD",
    "data[offset + 2] = lanes.fftOceanCoreRadiusMeters;",
    "data[offset + 2] = 0.0;",
  );
  mustFail(() => {
    const { floats } = packCamera(mutMb7Prod, {
      uniformState: makeUniformState(mutMb7Prod, { height: 35.0 }).uniformState,
      tileProvider: { enableEnhancedOcean: true },
      frameState: {
        mode: 3,
        frameNumber: 1,
        oceanFftActive: true,
        oceanFftCoreRadiusM: 2100,
      },
    });
    assert.equal(floats[266], 2100.0);
  });
  const mb7Wgsl = ENHANCED_UW_WGSL.replace(
    "camera.waterCameraControl.z > 0.0 &&",
    "camera.waterCameraControl.z > 1.0e9 &&",
  );
  assert.notEqual(mb7Wgsl, ENHANCED_UW_WGSL);
  const evalMb7 = buildFftLidDiscardEvaluator(mb7Wgsl);
  mustFail(() =>
    assert.equal(evalMb7(2100.0, 0.9, 0.0, [500, 400, -30]), true),
  );

  // MA3: severing waterCameraControl.xy in WGSL kills opt-in see-through & diveDepth.
  const ma3Wgsl = ENHANCED_UW_WGSL.replaceAll(
    "clamp(camera.waterCameraControl.x, 0.0, 1.0)",
    "0.0",
  ).replaceAll("max(0.0, camera.waterCameraControl.y)", "0.0");
  assert.notEqual(ma3Wgsl, ENHANCED_UW_WGSL);
  const ma3Uw = buildUnderwaterEvaluators(ma3Wgsl);
  for (const [h, x, y, lane] of [
    [60.0, 0.75, 0.0, "y"],
    [120.0, 0.0, 35.0, "z"],
  ]) {
    mustFail(() => {
      const baseSurf = V3(0.04, 0.12, 0.22);
      ma3Uw.globals.camera.eyeCartographic = V3(0, 0, h);
      ma3Uw.globals.camera.waterCameraControl = V4(x, y, 0.0, 0.0);
      assert.notEqual(
        ma3Uw.evalSubmerged(baseSurf, ...SUB_TAIL)[lane],
        baseSurf[lane],
      );
    });
  }

  // MA8 (W4B-W7): coupling emergenceWetness off when rovSpotlightGain > 0 breaks independent composition.
  const ma8Wgsl = ENHANCED_UW_WGSL.replace(
    "let emergenceWetness = clamp(camera.emergenceWetness, 0.0, 1.0);",
    "let emergenceWetness = select(clamp(camera.emergenceWetness, 0.0, 1.0), 0.0, camera.rovSpotlightGain > 0.001);",
  );
  assert.notEqual(ma8Wgsl, ENHANCED_UW_WGSL);
  const ma8Uw = buildUnderwaterEvaluators(ma8Wgsl);
  mustFail(() => {
    const up = V3(0, 0, 1);
    const uv = V2(0.04, 0.03);
    ma8Uw.globals.camera.eyeCartographic = V3(0, 0, 1.2);
    ma8Uw.globals.camera.emergenceWetness = 0.85;
    ma8Uw.globals.camera.rovSpotlightGain = 0.0;
    const off = ma8Uw.evalBenthic(12.0, up, up, up, uv, uv, 4.0, 10.0);
    ma8Uw.globals.camera.rovSpotlightGain = 2.2;
    assert.ok(
      Math.abs(
        ma8Uw.evalBenthic(12.0, up, up, up, uv, uv, 4.0, 10.0).z - off.z,
      ) < 1e-9,
    );
  });

  // M_DATUM (W4A-U4): resolving AUTO -> GEOID without terrainProvider violates VerticalDatum.resolve.
  const mutDatumMod = await mutateBundle(
    "WebGPUGlobeSurfaceWaterUB",
    "M_DATUM",
    /verticalDatumApi\.resolve\([\s\S]*?tileProvider\.terrainProvider,?\s*\)/,
    "(tileProvider.oceanVerticalDatum ?? verticalDatumApi.AUTO) === verticalDatumApi.AUTO ? verticalDatumApi.GEOID : (tileProvider.oceanVerticalDatum ?? verticalDatumApi.AUTO)",
  );
  const mutGrid = new mutDatumMod.GeoidUndulationGrid(EGM2008_BUFFER);
  try {
    mutDatumMod.GeoidUndulationGrid.setEgm2008ForTesting(mutGrid);
    const { uniformState } = makeUniformState(mutDatumMod, {
      lonDeg: -28.0,
      latDeg: 52.0,
      height: 30.0,
    });
    mustFail(() => {
      const { floats } = packCamera(mutDatumMod, {
        uniformState,
        tileProvider: {
          enableEnhancedOcean: true,
          oceanVerticalDatum: mutDatumMod.VerticalDatum.AUTO,
        },
        frameState: { mode: 3, frameNumber: 99 },
      });
      assert.equal(floats[267], 0.0);
    });
  } finally {
    mutDatumMod.GeoidUndulationGrid.setEgm2008ForTesting(undefined);
  }

  // M_SKIRT: dropping retainSubmergedSkirts truncates submerged enhanced-ocean skirts to 960.
  const mutSkirtMod = await mutateBundle(
    "WebGPUGlobeTilePassBatcher",
    "M_SKIRT",
    "(!cameraUnderground || retainSubmergedSkirts)",
    "!cameraUnderground",
  );
  const mutRenderer = makeRendererHarness(mutSkirtMod);
  const subUs = makeUniformState(mutSkirtMod, { height: -18.0 }).uniformState;
  mustFail(() =>
    assert.equal(
      runSkirtCmd(mutSkirtMod, mutRenderer, true, true, subUs, 1),
      1200,
    ),
  );
});

// ── Pins for the surface-site water lanes, the datum bindings and the dive gate ──

function oneBindingOnce(wgslSrc, pattern, label) {
  const found = wgslSrc.match(new RegExp(pattern, "g"));
  assert.equal(found?.length, 1, `${label}: expected exactly one match`);
  return found[0];
}

/** Evaluates the shader's own near-surface proximity bindings (the ocean surface site). */
function buildProximityEvaluator(wgslSrc = ENHANCED_UW_WGSL) {
  const text = oneBindingOnce(
    wgslSrc,
    "let nearSurfaceTrans = [^;]+;\\s*let proximityTransparency = [^;]+;",
    "proximityTransparency",
  );
  const globals = makeWgslGlobals({
    camera: { waterCameraControl: V4(0, 0, 0, 0) },
  });
  const fn = compileWgslFn(
    `fn __evalProximity(camAlt: f32, surfaceFresnel: f32) -> f32 { ${text} return proximityTransparency; }`,
    "__evalProximity",
    globals,
  );
  return (x, camAlt, surfaceFresnel) => {
    globals.camera.waterCameraControl = V4(x, 0, 0, 0);
    return fn(camAlt, surfaceFresnel);
  };
}

const refSmoothstep = (e0, e1, x) => {
  const t = Math.min(1, Math.max(0, (x - e0) / (e1 - e0)));
  return t * t * (3 - 2 * t);
};

test("near-surface transparency at the ocean surface site follows waterCameraControl.x (W4B-W4, MA3)", () => {
  const evalProx = buildProximityEvaluator();
  const reference = (x, alt, fres) =>
    (1 - refSmoothstep(2, 480, alt)) *
    Math.min(1, Math.max(0, x)) *
    (1 - 0.35 * fres);
  for (const [x, alt, fres] of [
    [0.65, 100, 0.2],
    [1.0, 10, 0.0],
    [0.3, 300, 0.6],
    [2.0, 50, 0.1],
  ]) {
    assert.ok(
      Math.abs(evalProx(x, alt, fres) - reference(x, alt, fres)) < 1e-6,
    );
  }
  assert.equal(evalProx(0.0, 100, 0.2), 0.0);
  assert.ok(evalProx(0.65, 100, 0.2) > 0.2);

  const severed = ENHANCED_UW_WGSL.replace(
    "let nearSurfaceTrans = clamp(camera.waterCameraControl.x, 0.0, 1.0);\n  let proximityTransparency",
    "let nearSurfaceTrans = 0.0;\n  let proximityTransparency",
  );
  assert.notEqual(severed, ENHANCED_UW_WGSL, "mutation anchor");
  const evalSevered = buildProximityEvaluator(severed);
  assert.throws(() => assert.ok(evalSevered(0.65, 100, 0.2) > 0.2), {
    code: "ERR_ASSERTION",
  });
});

test("every eye-altitude binding subtracts the resident geoid undulation and the tide (W4A-F1.4, W4A-U4)", () => {
  const geoid = 47.5;
  const tide = 1.25;
  const z = 1400000.0;
  const globalsFor = () =>
    makeWgslGlobals({
      camera: {
        eyeCartographic: V3(0, 0, z),
        waterCameraControl: V4(0, 0, 0, geoid),
      },
      tile: { oceanTideHeight: tide },
    });
  const buildBinding = (wgslSrc, name) => {
    const text = oneBindingOnce(
      wgslSrc,
      `let ${name} = camera\\.eyeCartographic\\.z[^;]+;`,
      name,
    );
    return compileWgslFn(
      `fn __evalBinding() -> f32 { ${text} return ${name}; }`,
      "__evalBinding",
      globalsFor(),
    );
  };
  for (const name of ["eyeWaterAltitude", "eyeHeight", "rawEyeH"]) {
    assert.equal(
      buildBinding(ENHANCED_UW_WGSL, name)(),
      z - geoid - tide,
      name,
    );
    const dropped = ENHANCED_UW_WGSL.replace(
      new RegExp(
        `(let ${name} = camera\\.eyeCartographic\\.z) - camera\\.waterCameraControl\\.w`,
      ),
      "$1",
    );
    assert.notEqual(dropped, ENHANCED_UW_WGSL, `mutation anchor ${name}`);
    assert.throws(
      () => assert.equal(buildBinding(dropped, name)(), z - geoid - tide),
      { code: "ERR_ASSERTION" },
    );
  }

  // The coast gate that consumes eyeWaterAltitude reads the datum-corrected value.
  const gateText = oneBindingOnce(
    ENHANCED_UW_WGSL,
    "let eyeWaterAltitude = camera\\.eyeCartographic\\.z[^;]+;\\s*let allAltitudeCoastGate = [^;]+;",
    "allAltitudeCoastGate",
  );
  const gate = compileWgslFn(
    `fn __evalGate() -> f32 { ${gateText} return allAltitudeCoastGate; }`,
    "__evalGate",
    globalsFor(),
  );
  assert.ok(
    Math.abs(gate() - (1 - refSmoothstep(800000, 2000000, z - geoid - tide))) <
      1e-12,
  );
});

test("shouldRetainSubmergedOceanSkirts honours the dive depth, the datum-corrected altitude and the enhanced-ocean gate (W4A-F10, M_SKIRT)", () => {
  const high = makeUniformState(ns, { height: 140.0 }).uniformState;
  const under = makeUniformState(ns, { height: -18.0 }).uniformState;
  const retain = (tileProvider, uniformState, frameNumber) =>
    ns.shouldRetainSubmergedOceanSkirts({}, tileProvider, uniformState, {
      mode: 3,
      frameNumber,
    });
  assert.equal(retain({ enableEnhancedOcean: true }, high, 1), false);
  assert.equal(
    retain({ enableEnhancedOcean: true, waterDiveDepthMeters: 42 }, high, 2),
    true,
    "a manual dive depth keeps skirts above the water",
  );
  assert.equal(retain({ enableEnhancedOcean: true }, under, 3), true);
  assert.equal(
    retain({ enableEnhancedOcean: false, waterDiveDepthMeters: 42 }, under, 4),
    false,
    "the default (non-enhanced) path never retains skirts",
  );
  // A geoid-corrected sea surface 47 m above the ellipsoid puts a 30 m eye underwater.
  const realGrid = new ns.GeoidUndulationGrid(EGM2008_BUFFER);
  try {
    ns.GeoidUndulationGrid.setEgm2008ForTesting(realGrid);
    const { uniformState: geoidUs } = makeUniformState(ns, {
      lonDeg: -28,
      latDeg: 52,
      height: 30,
    });
    assert.equal(
      retain(
        {
          enableEnhancedOcean: true,
          oceanVerticalDatum: ns.VerticalDatum.AUTO,
          terrainProvider: { hasWaterMask: true },
        },
        geoidUs,
        5,
      ),
      true,
    );
    assert.equal(
      retain(
        {
          enableEnhancedOcean: true,
          oceanVerticalDatum: ns.VerticalDatum.AUTO,
        },
        geoidUs,
        6,
      ),
      false,
      "no terrain provider resolves to the ellipsoid, so 30 m is above water",
    );
  } finally {
    ns.GeoidUndulationGrid.setEgm2008ForTesting(undefined);
  }
});

test("INERTNESS MUTANTS — dive-depth skirt gate and enhanced-ocean gate each fail the skirt-retention pins", async () => {
  const mustFail = (fn) => assert.throws(fn, { code: "ERR_ASSERTION" });
  const diveMut = await mutateBundle(
    "WebGPUGlobeSurfaceWaterUB",
    "MS_DIVE",
    "if (lanes.controls.diveDepthMeters > 0.0) {",
    "if (false) {",
  );
  mustFail(() =>
    assert.equal(
      diveMut.shouldRetainSubmergedOceanSkirts(
        {},
        { enableEnhancedOcean: true, waterDiveDepthMeters: 42 },
        makeUniformState(diveMut, { height: 140.0 }).uniformState,
        { mode: 3, frameNumber: 2 },
      ),
      true,
    ),
  );
  const gateMut = await mutateBundle(
    "WebGPUGlobeSurfaceWaterUB",
    "MS_GATE",
    "  if (tileProvider.enableEnhancedOcean !== true) {\n    return false;\n  }\n  const lanes",
    "  const lanes",
  );
  mustFail(() =>
    assert.equal(
      gateMut.shouldRetainSubmergedOceanSkirts(
        {},
        { enableEnhancedOcean: false, waterDiveDepthMeters: 42 },
        makeUniformState(gateMut, { height: -18.0 }).uniformState,
        { mode: 3, frameNumber: 4 },
      ),
      false,
    ),
  );
});
