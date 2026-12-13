import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import * as esbuild from "esbuild";
import { enableEngineTsResolution } from "../../../../../Tools/visual-regression/lib/engine-ts-resolver.mjs";

enableEngineTsResolution();

// Minimal WebGPU globals for importing WebGPUOIT / SceneRenderer companions in Node.
globalThis.GPUShaderStage ??= { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 };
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

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "../../../../../");
const engineSrc = path.join(root, "packages/engine/Source");
const coreSrc = path.join(root, "packages/core/Source");
const importEngine = (rel) => {
  const eng = path.join(engineSrc, rel);
  if (!fs.existsSync(eng) && rel.startsWith("Core/")) {
    const core = path.join(coreSrc, rel.slice("Core/".length));
    if (fs.existsSync(core)) {
      return import(pathToFileURL(core).href);
    }
  }
  return import(pathToFileURL(eng).href);
};

const { ShaderDefine, ShaderDefineExt2 } = await importEngine(
  "Renderer/WebGPU/WebGPUShaderDefines.ts",
);
const { preprocess } = await importEngine(
  "Renderer/WebGPU/WebGPUShaderPreprocessor.ts",
);
const { WebGPUOIT } = await importEngine("Renderer/WebGPU/WebGPUOIT.ts");

// Bundle WebGPUSceneRendererTranslucentPass via esbuild because transitive
// imports (e.g., WebGPUBuffer.ts) contain TS enums unsupported by strip-only mode.
const tsResolvePlugin = {
  name: "cesium-ts-ext",
  setup(build) {
    build.onResolve({ filter: /^\.\.?\/.*\.js$/ }, (args) => {
      const candidateJs = path.resolve(args.resolveDir, args.path);
      if (!fs.existsSync(candidateJs)) {
        const candidateTs = `${candidateJs.slice(0, -3)}.ts`;
        if (fs.existsSync(candidateTs)) {
          return { path: candidateTs };
        }
      }
      return undefined;
    });
  },
};
const translucentBundle = await esbuild.build({
  entryPoints: [
    path.join(
      engineSrc,
      "Renderer/WebGPU/WebGPUSceneRendererTranslucentPass.ts",
    ),
  ],
  bundle: true,
  write: false,
  format: "esm",
  platform: "node",
  plugins: [tsResolvePlugin],
});
const { executeTranslucentPass } = await import(
  `data:text/javascript;base64,${Buffer.from(translucentBundle.outputFiles[0].text).toString("base64")}`
);
const { default: Pass } = await importEngine("Renderer/Pass.js");
const { default: Snapping } = await importEngine("Scene/Snapping.js");
const { default: Cartesian2 } = await importEngine("Core/Cartesian2.js");
const { default: Cartesian3 } = await importEngine("Core/Cartesian3.js");
const { default: BoundingRectangle } = await importEngine(
  "Core/BoundingRectangle.js",
);
const { default: PerspectiveFrustum } = await importEngine(
  "Core/PerspectiveFrustum.js",
);
const { default: PerspectiveOffCenterFrustum } = await importEngine(
  "Core/PerspectiveOffCenterFrustum.js",
);

const nagaDir = path.join(root, "Tools/shader-pipeline/naga-wasm-tools");
const naga = await import(
  pathToFileURL(path.join(nagaDir, "naga_wasm_tools.js")).href
);
await naga.default({
  module_or_path: fs.readFileSync(
    path.join(nagaDir, "naga_wasm_tools_bg.wasm"),
  ),
});

const readWgsl = (rel) =>
  fs.readFileSync(path.join(engineSrc, rel), "utf8").replace(/\r\n/g, "\n");

test("Wave 5B-1: PointPrimitiveColor.wgsl & OIT variants validate in Naga v27", () => {
  const src = readWgsl("Shaders/WebGPU/Collections/PointPrimitiveColor.wgsl");
  const cases = [
    ["default", 0, 0, false],
    ["opaque pass", 0, ShaderDefineExt2.POINT_PRIMITIVE_OPAQUE_PASS, false],
    [
      "translucent pass",
      0,
      ShaderDefineExt2.POINT_PRIMITIVE_TRANSLUCENT_PASS,
      true,
    ],
    [
      "translucent pass + LOG_DEPTH + OIT",
      ShaderDefine.LOG_DEPTH,
      ShaderDefineExt2.POINT_PRIMITIVE_TRANSLUCENT_PASS,
      true,
    ],
  ];
  for (const [label, lo, ext2, testOit] of cases) {
    const code = preprocess(src, lo, 0, 0, ext2);
    assert.doesNotThrow(
      () => naga.validate_wgsl(code),
      `PointPrimitive ${label}`,
    );
    if (testOit) {
      const oit = WebGPUOIT.injectOITOutput(code, "fragmentMain");
      assert.doesNotThrow(
        () => naga.validate_wgsl(oit),
        `PointPrimitive OIT ${label}`,
      );
      if ((lo & ShaderDefine.LOG_DEPTH) !== 0) {
        assert.match(oit, /@builtin\(frag_depth\)\s+depth\s*:\s*f32/);
      }
    }
  }
});

test("Wave 5B-1: BillboardCollection, Pick, & SDF WGSLs (eyeOffset + OIT LOG_DEPTH) validate in Naga v27", () => {
  const bb = readWgsl("Shaders/WebGPU/Collections/BillboardCollection.wgsl");
  const bbPick = readWgsl(
    "Shaders/WebGPU/Collections/BillboardCollectionPick.wgsl",
  );
  const sdf = readWgsl(
    "Shaders/WebGPU/Collections/BillboardCollectionSDF.wgsl",
  );

  for (const [name, src, withOit] of [
    ["BillboardCollection", bb, true],
    ["BillboardCollectionPick", bbPick, false],
    ["BillboardCollectionSDF", sdf, true],
  ]) {
    for (const [label, lo] of [
      ["default", 0],
      ["LOG_DEPTH", ShaderDefine.LOG_DEPTH],
      [
        "VS_THREE_POINT_DEPTH_CHECK + LOG_DEPTH",
        ShaderDefine.VS_THREE_POINT_DEPTH_CHECK | ShaderDefine.LOG_DEPTH,
      ],
    ]) {
      if (
        name === "BillboardCollectionPick" &&
        lo & ShaderDefine.VS_THREE_POINT_DEPTH_CHECK
      ) {
        continue;
      }
      const code = preprocess(src, lo, 0, 0, 0);
      assert.doesNotThrow(() => naga.validate_wgsl(code), `${name} ${label}`);
      if (withOit) {
        const oit = WebGPUOIT.injectOITOutput(code, "fragmentMain");
        assert.doesNotThrow(
          () => naga.validate_wgsl(oit),
          `${name} OIT ${label}`,
        );
        if ((lo & ShaderDefine.LOG_DEPTH) !== 0) {
          assert.match(oit, /@builtin\(frag_depth\)\s+depth\s*:\s*f32/);
        }
      }
    }
  }
});

test("Wave 5B-1: csm_oitWeight is strictly monotonic and non-saturating across [0.05..0.95]", () => {
  const sample = preprocess(
    readWgsl("Shaders/WebGPU/Collections/PointPrimitiveColor.wgsl"),
    0,
    0,
    0,
    0,
  );
  const injected = WebGPUOIT.injectOITOutput(sample, "fragmentMain");
  const fnMatch = injected.match(
    /fn csm_oitWeight\([^)]*\)\s*->\s*f32\s*\{([\s\S]*?)\}/,
  );
  assert.ok(fnMatch, "csm_oitWeight function found");
  const expr = fnMatch[1]
    .replace(/return\s+/, "")
    .replace(/;\s*$/, "")
    .trim();
  const clampFn = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
  const evalWeight = new Function(
    "clamp",
    "max",
    "min",
    "pow",
    "a",
    "z",
    `return (${expr});`,
  );
  const depths = [0.05, 0.25, 0.5, 0.75, 0.95];
  const weights = depths.map((z) =>
    evalWeight(clampFn, Math.max, Math.min, Math.pow, 0.5, z),
  );
  for (let i = 1; i < weights.length; i++) {
    assert.ok(
      weights[i] < weights[i - 1],
      `Expected weight(${depths[i]})=${weights[i]} < weight(${depths[i - 1]})=${weights[i - 1]}`,
    );
  }
  assert.ok(weights[0] < 3000.0 && weights[weights.length - 1] > 0.01);
});

test("Wave 5B-1: executeTranslucentPass skips OIT allocation when count===0 and draws mixed-frustum fallback commands", () => {
  // 1. Zero-translucent scene pays zero OIT allocations.
  const emptyBuckets = Array.from({ length: 20 }, () => []);
  const emptyIndices = new Array(20).fill(0);
  const emptyHost = {
    _oit: null,
    _webgpuOITEnabled: true,
    _webgpuOITActiveThisFrame: false,
    _deferredOITSplats: null,
    _maybeGPUCullTranslucent: (c, n) => ({ commands: c, count: n }),
    _ensureSceneColorResolved: () => {},
  };
  executeTranslucentPass(
    emptyHost,
    { commands: emptyBuckets, indices: emptyIndices },
    { scene: {}, context: {}, passState: {}, useOIT: true, picking: false },
  );
  assert.equal(emptyHost._oit, null);

  // 2. Mixed frustum: one OIT command + one fallback command without _oitPipeline/_shaderCode.
  const oitDraws = [];
  const fallbackExecuted = [];
  const oitViewportCalls = [];
  const accPassMock = {
    setViewport: (...args) => oitViewportCalls.push(["accVp", ...args]),
    setScissorRect: (...args) => oitViewportCalls.push(["accSc", ...args]),
    setPipeline: (p) => oitDraws.push(["pipeline", p]),
    setBindGroup: () => {},
    setVertexBuffer: () => {},
    draw: (vc, ic) => oitDraws.push(["draw", vc, ic]),
    end: () => oitDraws.push(["end"]),
  };
  const fakeOit = {
    isSupported: true,
    sampleCount: 1,
    getAccumulationPassDescriptor: () => ({ colorAttachments: [] }),
    executeComposite: (...args) => {
      oitViewportCalls.push(["composite", args[3], args[4]]);
    },
  };
  let resumed = false;
  const oitCmd = {
    isWebGPUDrawCommand: true,
    _oitPipeline: { label: "fake-oit" },
    bindGroups: [],
    vertexBuffers: [],
    vertexCount: 6,
    instanceCount: 2,
    boundingVolume: { center: { x: 0, y: 0, z: 0 } },
  };
  const fallbackCmd = {
    isWebGPUDrawCommand: true,
    boundingVolume: { center: { x: 0, y: 0, z: 0 } },
    execute: () => fallbackExecuted.push("fallback-ran"),
  };
  const buckets = Array.from({ length: 20 }, () => []);
  const indices = new Array(20).fill(0);
  buckets[Pass.TRANSLUCENT] = [oitCmd, fallbackCmd];
  indices[Pass.TRANSLUCENT] = 2;

  const mixedHost = {
    _oit: fakeOit,
    _webgpuOITEnabled: true,
    _webgpuOITActiveThisFrame: false,
    _width: 800,
    _height: 600,
    _deferredOITSplats: null,
    _maybeGPUCullTranslucent: (c, n) => ({ commands: c, count: n }),
    _ensureSceneColorResolved: () => {},
    _resumeScenePass: () => {
      resumed = true;
    },
    _sceneFramebuffer: {
      colorTarget: {
        getDepthStencilTextureView: () => ({ label: "depth" }),
        getColorAttachmentView: () => ({ label: "color" }),
      },
    },
  };
  const fakeContext = {
    _currentCommandEncoder: {
      beginRenderPass: () => accPassMock,
    },
    currentRenderPassEncoder: { label: "resumed-scene-pass" },
    _sceneColorFormat: "bgra8unorm",
    uniformState: { updatePass: () => {} },
    withRenderPassTimestamps: (d) => d,
    endCurrentRenderPass: () => {},
  };
  const sceneStub = {
    camera: {
      positionWC: new Cartesian3(0, 0, 10),
      frustum: new PerspectiveFrustum({
        fov: 1.0,
        aspectRatio: 1.0,
        near: 1.0,
        far: 100.0,
      }),
    },
    frameState: { camera: { positionWC: new Cartesian3(0, 0, 10) } },
  };
  sceneStub.frameState.camera = sceneStub.camera;

  executeTranslucentPass(
    mixedHost,
    { commands: buckets, indices },
    {
      scene: sceneStub,
      context: fakeContext,
      passState: { viewport: { x: 10, y: 20, width: 300, height: 200 } },
      useOIT: true,
      picking: false,
    },
  );
  assert.equal(mixedHost._webgpuOITActiveThisFrame, true);
  assert.equal(resumed, true);
  assert.equal(
    oitDraws.some((e) => e[0] === "draw"),
    true,
  );
  assert.deepEqual(fallbackExecuted, ["fallback-ran"]);
  assert.equal(oitViewportCalls[0][0], "accVp");
  assert.equal(oitViewportCalls[0][1], 10);
  assert.equal(oitViewportCalls[2][0], "composite");
  assert.deepEqual(oitViewportCalls[2][1], {
    x: 10,
    y: 20,
    width: 300,
    height: 200,
  });
});

test("Wave 5B-1: Snapping aperture filtering rejects outside hits while border edge finds padded surface", () => {
  const obj = { id: "box" };
  // For width=25, valid window is [-12, +12]. Padded capture adds +4 => [-16, +16].
  const outsideEdge = { object: obj, isEdge: true, depth: 10, x: 14, y: 0 };
  const borderEdge = { object: obj, isEdge: true, depth: 10, x: 12, y: 0 };
  const paddedSurface = { object: obj, isEdge: false, depth: 10, x: 15, y: 0 };

  // selectBestHit bounded to 25x25 rejects x=14 even though its edge is in hits.
  assert.equal(Snapping._selectBestHit([outsideEdge], 25, 25), undefined);
  // Border edge x=12 IS selected inside 25x25.
  assert.equal(
    Snapping._selectBestHit([outsideEdge, borderEdge, paddedSurface], 25, 25),
    borderEdge,
  );
  // Nearest surface around borderEdge (regionWidth=9 => half=4 => reaches x=15) succeeds!
  assert.equal(
    Snapping._nearestSurfaceHit(
      [borderEdge, paddedSurface],
      obj,
      borderEdge,
      9.0,
    ),
    paddedSurface,
  );

  // End-to-end check on Snapping.snap with fake Scene/SnapFramebuffer verifying padded capture
  // rectangle (+8 px) and surfacePosition resolved at x=15 when edge is at x=12.
  let beginRect;
  const camera = {
    positionWC: new Cartesian3(0, 0, 100),
    directionWC: new Cartesian3(0, 0, -1),
    rightWC: new Cartesian3(1, 0, 0),
    upWC: new Cartesian3(0, 1, 0),
    frustum: new PerspectiveOffCenterFrustum({
      left: -1,
      right: 1,
      top: 1,
      bottom: -1,
      near: 1,
      far: 1000,
    }),
  };
  const passState = { viewport: new BoundingRectangle(0, 0, 100, 100) };
  const fakeView = {
    viewport: new BoundingRectangle(0, 0, 100, 100),
    passState,
    pickFramebuffer: null,
    snapFramebuffer: {
      begin: (rect) => {
        beginRect = {
          x: rect.x,
          y: rect.y,
          width: rect.width,
          height: rect.height,
        };
        return passState;
      },
      end: (...args) => ({
        hits: [outsideEdge, borderEdge, paddedSurface],
        view: args[1],
      }),
      destroy: () => {},
    },
  };
  const fakeScene = {
    camera,
    defaultView: fakeView,
    view: fakeView,
    canvas: { clientWidth: 100, clientHeight: 100 },
    drawingBufferWidth: 100,
    drawingBufferHeight: 100,
    mode: 3,
    mapMode2D: 1,
    jobScheduler: { disableThisFrame: () => {} },
    context: {
      colorBufferFloat: true,
      drawingBufferWidth: 100,
      drawingBufferHeight: 100,
      uniformState: { update: () => {} },
      endFrame: () => {},
    },
    frameState: {
      frameNumber: 1,
      camera,
      cullingVolume: {},
      passes: { pick: false, snap: false },
    },
    updateFrameState: () => {},
    updateEnvironment: () => {},
    updateAndExecuteCommands: () => {},
    resolveFramebuffers: () => {},
  };
  const res = Snapping.snap(fakeScene, new Cartesian2(50, 50), {
    width: 25,
    height: 25,
  });
  assert.equal(beginRect.width, 33);
  assert.equal(beginRect.height, 33);
  assert.ok(res && res.isEdge === true);
  assert.ok(res.surfacePosition instanceof Cartesian3);
});

test("Wave 5B-1: modified <1000-line TS files stay strictly under 1,000 lines", () => {
  for (const rel of [
    "Renderer/WebGPU/WebGPUOIT.ts",
    "Renderer/WebGPU/WebGPUSceneRenderer.ts",
    "Renderer/WebGPU/WebGPUSceneRendererEnsureResources.ts",
    "Renderer/WebGPU/WebGPUSceneRendererTranslucentPass.ts",
  ]) {
    const lineCount = fs
      .readFileSync(path.join(engineSrc, rel), "utf8")
      .split("\n").length;
    assert.ok(
      lineCount < 1000,
      `${rel} is ${lineCount} lines (must be < 1,000)`,
    );
  }
});
