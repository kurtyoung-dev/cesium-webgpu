// WebGPUSceneRendererTransmissivePassSpec.mjs
// @purpose Drives the real WebGPU frustum loop and its transmissive pass with recording fakes to pin that a KHR_materials_transmission command in Pass.OPAQUE refracts the scene behind it from the same frame and never itself, is drawn once after its own capture and before the splats, that its model's silhouette still draws after it and leaves only the rim, that every command after it that writes no depth keeps its draw order against it and against each other, that those commands read the packed depth the opaque pass reads, that both draw command classes say whether their pipeline writes depth, and that a frame without one does exactly the work it did before.
// @status ACTIVE
//
// HOW IT IS TESTED
//
// `WebGPUSceneRendererFrustumLoop.ts` is bundled through the shared
// engine-stub bundler with `Pass.js` and `WebGPUSceneRendererTransmissivePass.ts`
// real. The fakes model CONTENT, not calls: the scene colour target holds the
// names of what was drawn into it this frame, the refraction texture holds the
// colour copied into it by the last capture (it survives from frame to frame,
// as the scene framebuffer's refraction texture does), and the live and packed
// depth hold the name of the last surface written into them. A transmissive
// command records what the refraction texture held when it drew. The stencil
// holds the surfaces stamped since the frustum's depth-stencil clear: a
// silhouette command draws only the rim when every surface of its owner in
// that frustum has stamped before it, and its whole inflated body otherwise.
// One pixel P is modelled with its depth: a case gives the depth at P of the
// commands that cover it, each command passes its depth test there (or skips
// it, as 2D overlays do) and writes depth or not as its pipeline does, and P
// ends the frame showing the last command that passed. The class table
// `LOOP_CASES` lists every place a transmissive command can sit, and every
// command that writes no depth around it; one loop runs each case for two
// frames whose backdrop changes between them.
//
// The loop is bundled a second time with the transmissive pass replaced by a
// module that does nothing: the loop as it was before the pass existed. A
// frame with no transmissive command in Pass.OPAQUE must leave the same trace
// in both; a frame with one must differ only by the capture, the list's draw
// and the depth repack after it, which replaces the repacks after the opaque
// pass and after a deferred ocean surface (not the pre-ocean repack the
// ocean's refraction reads). The live and packed depth also keep the list of
// surfaces written into them, so a case can check the packed depth a
// clamped label's three-point check reads and what the frame's pick depth
// holds.
//
// The model renderer's side, which commands carry `isTransmissive`, is pinned
// by `WebGPUModelTransmissiveCommandSpec.mjs`.
//
// Run: node --test packages/engine/Specs/Renderer/WebGPU/WebGPUSceneRendererTransmissivePassSpec.mjs

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import DrawCommand from "../../../Source/Renderer/DrawCommand.js";
import Pass from "../../../Source/Renderer/Pass.js";
import { bundle } from "../../../../../Tools/visual-regression/lib/engine-stub-bundler.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "../../../../..");
const engineSource = resolve(repoRoot, "packages/engine/Source");
const webgpuDir = resolve(engineSource, "Renderer/WebGPU");

const lf = (text) => text.split("\r\n").join("\n");

const LOOP_PATH = resolve(webgpuDir, "WebGPUSceneRendererFrustumLoop.ts");
const LOOP_SOURCE = lf(await readFile(LOOP_PATH, "utf8"));

const PASS_NAMES = Object.fromEntries(
  Object.entries(Pass).map(([name, value]) => [value, name]),
);

// ── The loop's fakes ────────────────────────────────────────────────────────

// Every value import of the loop other than `Pass` and the transmissive pass.
// The batch executor draws every enabled command of the list it is handed, as
// `WebGPUDrawCommand.execute` returns at once for a disabled command.
const LOOP_STUBS = {
  "./WebGPUSceneRenderer.js": `
    export function executeBatch(commands, count, _scene, context, passState) {
      context.recordBatch(commands, count);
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
  `,
  "./WebGPUSceneRendererFrustumState.js": `
    export function publishLogDepthEncodeNearFar() {}
    export function publishCurrentFrustumState(host, context, _us, i) {
      host._currentFrustumIndex = i;
      context._currentFrustumIndex = i;
    }
  `,
  "./WebGPUOceanDrawUniforms.js": `
    export const accumulateOceanRefractionDepth = (context) =>
      context.oceanAccumulation ?? null;
    export const setOceanAboveRefractionAltitude = () => {};
    export const setOceanGlobeDepthKept = () => {};
    export const setOceanRefractionDepthView = () => {};
  `,
  "./WebGPUGlobeSurfaceOceanTiers.js": `
    export const globeDrewSeaWithoutLid = () => false;
  `,
  "./WebGPUInvertClassification.js": `
    export const getInvertClassificationDepthTexture = () => undefined;
  `,
};

// The loop as it was before the transmissive pass: its three entry points do
// nothing, so every transmissive command stays in its own pass.
const PASS_REMOVED = `
  export const collectTransmissiveCommands = () => null;
  export const setTransmissiveCommandsEnabled = () => {};
  export const drawTransmissiveCommands = () => {};
`;

async function bundleLoop(withPass) {
  return bundle({
    path: LOOP_PATH,
    source: LOOP_SOURCE,
    real: ["Pass.js", "WebGPUSceneRendererTransmissivePass.ts"],
    stubSources: withPass
      ? LOOP_STUBS
      : {
          ...LOOP_STUBS,
          "./WebGPUSceneRendererTransmissivePass.js": PASS_REMOVED,
        },
  });
}

const loopWithPass = await bundleLoop(true);
const loopWithoutPass = await bundleLoop(false);

/**
 * A command of the fake scene. `kind` decides its pass and what it writes:
 * "solid" (Pass.OPAQUE, depth), "ocean" (Pass.OPAQUE, a deferred FFT ocean
 * surface), "glass" (Pass.OPAQUE, transmissive), "tileGlass"
 * (Pass.CESIUM_3D_TILE, transmissive), "blendedGlass" (Pass.TRANSLUCENT,
 * transmissive, no depth), "splat" (Pass.GAUSSIAN_SPLATS, no depth), "edges"
 * (Pass.CESIUM_3D_TILE_EDGES_DIRECT, depth), "tile" (Pass.CESIUM_3D_TILE,
 * depth), "silhouette" (Pass.OPAQUE, depth: a model's opaque silhouette
 * colour command) and "translucentSilhouette" (Pass.TRANSLUCENT, no depth).
 * Model surfaces stamp the stencil; silhouettes read it.
 *
 * The Pass.OPAQUE overlays say whether they write depth the way the real
 * commands do. "label", "billboard" and "point" are WebGPU draw commands whose
 * pipeline writes no depth (`pipelineWritesDepth: false`); their forwarded
 * render state says what the WebGL collection state says, which for the
 * billboard is a depth write. "label2d" and "polyline2d" are the settled 2D
 * and Columbus view forms, which skip the depth test. "bufferPoint" and
 * "bufferPolygon" are a BufferPrimitiveCollection's points and polygons
 * without a depth write, "bufferPolyline" its polylines with the depth test
 * off. "depthFail" is a Primitive's depth-fail twin (colour or material
 * appearance): it draws only behind the depth written so far and writes none.
 * "clampedLabel" is a label that also reads the packed depth, as a clamped
 * billboard's or label's three-point depth check does. "polyline3d" writes
 * depth though its render state says otherwise. "primitive" is a WebGPU
 * command that says nothing of its pipeline and carries a render state
 * without a depth write; it writes depth. "webglOverlay", "webglNoTest" and
 * "webglSolid" are WebGL commands, whose pipeline the context builds from
 * their render state; "webglDrawCommand" is a real `DrawCommand` with the
 * depth test off and the depth mask on, which answers through its own
 * `pipelineWritesDepth`.
 */
const KINDS = {
  solid: { pass: Pass.OPAQUE, depth: true, stamps: true },
  ocean: { pass: Pass.OPAQUE, depth: true, ocean: true },
  glass: { pass: Pass.OPAQUE, depth: true, transmissive: true, stamps: true },
  tileGlass: {
    pass: Pass.CESIUM_3D_TILE,
    depth: true,
    transmissive: true,
    stamps: true,
  },
  blendedGlass: {
    pass: Pass.TRANSLUCENT,
    depth: false,
    transmissive: true,
    stamps: true,
  },
  splat: { pass: Pass.GAUSSIAN_SPLATS, depth: false },
  edges: { pass: Pass.CESIUM_3D_TILE_EDGES_DIRECT, depth: true },
  tile: { pass: Pass.CESIUM_3D_TILE, depth: true, stamps: true },
  silhouette: { pass: Pass.OPAQUE, depth: true, silhouette: true },
  translucentSilhouette: {
    pass: Pass.TRANSLUCENT,
    depth: false,
    silhouette: true,
  },
  label: {
    pass: Pass.OPAQUE,
    depth: false,
    webgpu: true,
    pipelineWritesDepth: false,
    renderState: { depthMask: false },
  },
  billboard: {
    pass: Pass.OPAQUE,
    depth: false,
    webgpu: true,
    pipelineWritesDepth: false,
    renderState: { depthMask: true },
  },
  point: {
    pass: Pass.OPAQUE,
    depth: false,
    webgpu: true,
    pipelineWritesDepth: false,
    renderState: { depthMask: false },
  },
  label2d: {
    pass: Pass.OPAQUE,
    depth: false,
    webgpu: true,
    pipelineWritesDepth: false,
    renderState: { depthMask: false },
    alwaysPasses: true,
  },
  polyline2d: {
    pass: Pass.OPAQUE,
    depth: false,
    webgpu: true,
    pipelineWritesDepth: false,
    renderState: { depthMask: false },
    alwaysPasses: true,
  },
  bufferPoint: {
    pass: Pass.OPAQUE,
    depth: false,
    webgpu: true,
    pipelineWritesDepth: false,
    renderState: { depthMask: false },
  },
  bufferPolygon: {
    pass: Pass.OPAQUE,
    depth: false,
    webgpu: true,
    pipelineWritesDepth: false,
    renderState: { depthMask: false },
  },
  bufferPolyline: {
    pass: Pass.OPAQUE,
    depth: false,
    webgpu: true,
    pipelineWritesDepth: false,
    renderState: { depthMask: false },
    alwaysPasses: true,
  },
  depthFail: {
    pass: Pass.OPAQUE,
    depth: false,
    webgpu: true,
    pipelineWritesDepth: false,
    renderState: { depthMask: false },
    passesBehind: true,
  },
  clampedLabel: {
    pass: Pass.OPAQUE,
    depth: false,
    webgpu: true,
    pipelineWritesDepth: false,
    renderState: { depthMask: false },
    readsPackedDepth: true,
  },
  polyline3d: {
    pass: Pass.OPAQUE,
    depth: true,
    webgpu: true,
    pipelineWritesDepth: true,
    renderState: { depthMask: false },
  },
  primitive: {
    pass: Pass.OPAQUE,
    depth: true,
    webgpu: true,
    renderState: { depthMask: false },
  },
  webglOverlay: {
    pass: Pass.OPAQUE,
    depth: false,
    webgl: true,
    renderState: { depthMask: false },
  },
  webglNoTest: {
    pass: Pass.OPAQUE,
    depth: false,
    webgl: true,
    renderState: { depthTest: { enabled: false }, depthMask: true },
    alwaysPasses: true,
  },
  webglDrawCommand: {
    pass: Pass.OPAQUE,
    depth: false,
    webgl: true,
    drawCommand: true,
    renderState: { depthTest: { enabled: false }, depthMask: true },
    alwaysPasses: true,
  },
  webglSolid: {
    pass: Pass.OPAQUE,
    depth: true,
    webgl: true,
    renderState: { depthMask: true },
  },
};

/** The depth of the globe at P: behind every command a case places there. */
const GLOBE_DEPTH_AT_P = 0.99;

/** The kinds that write depth and stay in their pass, so a capture holds them. */
const BACKDROP_KINDS = [
  "solid",
  "ocean",
  "edges",
  "tile",
  "polyline3d",
  "primitive",
  "webglSolid",
];

/** The Pass.OPAQUE kinds that write no depth. */
const OVERLAY_KINDS = [
  "label",
  "billboard",
  "point",
  "label2d",
  "polyline2d",
  "bufferPoint",
  "bufferPolygon",
  "bufferPolyline",
  "depthFail",
  "clampedLabel",
  "webglOverlay",
  "webglNoTest",
  "webglDrawCommand",
];

function makeCommand(world, label, kindName, enabled = true, owner = label) {
  const kind = KINDS[kindName];
  assert.ok(kind, `no command kind ${kindName}`);
  const fields = {
    label,
    kind: kindName,
    pass: kind.pass,
    enabled,
    owner,
    isTransmissive: kind.transmissive === true,
    _isOceanSurface: kind.ocean === true,
    _drawsAfterOwnerSurfaces: kind.silhouette === true,
    shaderProgram: kind.webgl === true ? { label } : undefined,
    // For a silhouette: its owner's surfaces in the same frustum.
    ownerSurfaces: [],
    execute(context) {
      const frame = world.frame;
      world.trace.push(`draw:${label}`);
      if (kind.readsPackedDepth) {
        world.depthReads.push({
          label,
          frame,
          packed: [...world.packedWriters],
        });
      }
      if (kind.silhouette) {
        const missing = this.ownerSurfaces.filter(
          (surface) => !world.stamped.has(surface),
        );
        const drew = missing.length === 0 ? "rim" : "fill";
        world.silhouettes.push({ label, frame, drew, missing });
        world.color.push(`${label}:${drew}@${frame}`);
        if (kind.depth) {
          world.liveDepth = label;
          world.liveWriters.push(label);
        }
        // The rim lies outside the model; only a fill covers P.
        if (drew === "fill") {
          drawAtP(world, label, `${label}:fill`, kind);
        }
        return;
      }
      if (kind.stamps) {
        world.stamped.add(label);
      }
      if (kind.transmissive) {
        world.samples.push({
          label,
          frame,
          frustum: context._currentFrustumIndex,
          sampled: world.refraction === null ? null : [...world.refraction],
        });
      }
      world.color.push(`${label}@${frame}`);
      if (kind.depth) {
        world.liveDepth = label;
        world.liveWriters.push(label);
      }
      drawAtP(
        world,
        label,
        kind.transmissive
          ? `${label}[refracting ${world.refractionAtP ?? "nothing"}]`
          : label,
        kind,
      );
    },
  };
  if (kind.drawCommand !== true) {
    return {
      ...fields,
      isWebGPUDrawCommand: kind.webgpu === true ? true : undefined,
      pipelineWritesDepth: kind.pipelineWritesDepth,
      renderState: kind.renderState,
    };
  }
  // A real DrawCommand: it says whether its pipeline writes depth through its
  // own getter, from its render state.
  const command = new DrawCommand({
    renderState: kind.renderState,
    pass: kind.pass,
    owner,
  });
  return Object.assign(command, fields);
}

/**
 * A command's draw at the modelled pixel P: it passes its depth test there
 * against the depth written so far (or skips the test, or passes only behind
 * it, as a depth-fail twin does), shows `shown`, and writes its depth when its
 * pipeline writes depth. A command the case gives no depth at P does not cover
 * P.
 */
function drawAtP(world, label, shown, kind) {
  const depth = world.depthAtP[label];
  if (depth === undefined) {
    return;
  }
  const passes =
    kind.alwaysPasses === true ||
    (kind.passesBehind === true
      ? depth > world.pixel.depth
      : depth <= world.pixel.depth);
  if (!passes) {
    return;
  }
  world.pixel.shown = shown;
  world.pixel.command = label;
  if (kind.depth) {
    world.pixel.depth = depth;
  }
}

/**
 * The frame loop's world: the scene colour target, the refraction texture
 * (kept across frames), the live and packed depth, and the trace. The live
 * depth is also kept as the list of every surface written into it since the
 * frustum's clear (`liveWriters`), and a copy or repack takes that list into
 * the packed depth (`packedWriters`), which a command that reads the packed
 * depth records, and the frustum's pick depth keeps (`pickWriters`).
 * `clearGlobeDepth` is the frame's post-globe clear; `oceanAccumulates` makes
 * the ocean's refraction depth accumulation return a view, as it does on a
 * device, so the ocean reads its own accumulated depth.
 */
function makeWorld(
  frusta,
  {
    picking = false,
    sceneHasTransmission,
    owners = {},
    depthAtP = {},
    clearGlobeDepth = false,
    oceanAccumulates = false,
  } = {},
) {
  const world = {
    frame: 0,
    color: [],
    refraction: null,
    liveDepth: "cleared",
    packedDepth: "empty",
    liveWriters: [],
    packedWriters: [],
    depthReads: [],
    pickWriters: {},
    clearGlobeDepth,
    oceanAccumulates,
    stamped: new Set(),
    trace: [],
    samples: [],
    silhouettes: [],
    pickDepth: {},
    picking,
    // The pixel P: the depth written there, what it shows and which command
    // drew that; what the refraction texture holds at P; and, per frame, the
    // command P ends the frame showing.
    depthAtP,
    pixel: { depth: 1, shown: "clear", command: "clear" },
    refractionAtP: null,
    shownAtP: [],
  };
  // frusta[0] is the nearest, as `View.frustumCommandsList` orders them.
  world.frustumCommandsList = frusta.map((spec, index) => {
    const commands = Array.from({ length: Pass.NUMBER_OF_PASSES }, () => []);
    const indices = new Array(Pass.NUMBER_OF_PASSES).fill(0);
    const made = [];
    for (const [label, kindName, enabled] of spec) {
      const cmd = makeCommand(
        world,
        label,
        kindName,
        enabled,
        owners[label] ?? label,
      );
      made.push(cmd);
      commands[cmd.pass].push(cmd);
      indices[cmd.pass] += 1;
    }
    for (const cmd of made) {
      if (KINDS[cmd.kind].silhouette) {
        cmd.ownerSurfaces = made
          .filter(
            (other) =>
              other.owner === cmd.owner &&
              KINDS[other.kind].stamps &&
              other.enabled,
          )
          .map((other) => other.label);
      }
    }
    return {
      near: index === 0 ? 1 : 1000 * index,
      far: 1000 * (index + 1),
      commands,
      indices,
    };
  });
  world.commands = world.frustumCommandsList.flatMap((fc) =>
    fc.commands.flat(),
  );
  // The model renderer raises the frame's transmission flag for every
  // transmissive primitive it draws.
  world.sceneHasTransmission =
    sceneHasTransmission ??
    world.commands.some((cmd) => cmd.isTransmissive && cmd.enabled);
  return world;
}

function runPass(world, context, fc, pass) {
  world.trace.push(`pass:${PASS_NAMES[pass]}`);
  const list = fc.commands[pass];
  for (let k = 0; k < fc.indices[pass]; k++) {
    if (list[k].enabled !== false) {
      list[k].execute(context, {});
    }
  }
}

/** Runs one frame of the real loop over `world`; returns the frame's trace. */
function runFrame(loopModule, world) {
  world.frame += 1;
  world.color = [];
  world.stamped.clear();
  world.pixel = { depth: 1, shown: "clear", command: "clear" };
  world.trace = [];
  const trace = world.trace;
  const context = {
    _sceneHasTransmission: world.sceneHasTransmission,
    _currentCommandEncoder: { label: "frame encoder" },
    _msaaSamples: 1,
    scenePipelineFormat: "rgba16float",
    oceanAccumulation: world.oceanAccumulates
      ? { label: "accumulated ocean depth" }
      : undefined,
    uniformState: {
      updatePass(pass) {
        trace.push(`updatePass:${PASS_NAMES[pass]}`);
      },
    },
    endCurrentRenderPass() {
      trace.push("endRenderPass");
    },
    recordBatch(commands, count) {
      trace.push(
        `batch:${commands
          .slice(0, count)
          .map((cmd) => cmd.label)
          .join(",")}`,
      );
    },
  };
  const host = {
    _globeDepth: {
      globeDepthTexture: { label: "packed depth" },
      globeDepthTextureView: { label: "packed depth view" },
      executeCopyDepth() {
        trace.push("copyDepth");
        world.packedDepth = world.liveDepth;
        world.packedWriters = [...world.liveWriters];
      },
      executeUpdateDepth() {
        trace.push("repackDepth");
        world.packedDepth = world.liveDepth;
        world.packedWriters = [...world.liveWriters];
      },
    },
    _sceneFramebuffer: {
      colorTarget: { getDepthTexture: () => ({ label: "scene depth" }) },
    },
    _oit: null,
    _translucentTileClassification: null,
    _cpuPassProfiler: { beginPass() {}, endPass() {} },
    _splatOITDeferral: false,
    _capturedFrustumRanges: [],
    _currentFrustumIndex: 0,
    _deferredOITSplats: null,
    _updateFrustumUniforms() {},
    _clearDepthStencil() {
      trace.push("clearDepth");
      world.liveDepth = "cleared";
      world.liveWriters = [];
      world.stamped.clear();
      world.pixel.depth = 1;
    },
    _executePassCommands(fc, pass) {
      runPass(world, context, fc, pass);
    },
    _executeGlobePass() {
      trace.push("pass:GLOBE");
      world.color.push(`globe@${world.frame}`);
      world.liveDepth = "globe";
      world.liveWriters.push("globe");
      // The globe covers P, in the farthest frustum, behind every command of a
      // case.
      if (world.pixel.command === "clear") {
        world.pixel = {
          depth: GLOBE_DEPTH_AT_P,
          shown: "globe",
          command: "globe",
        };
      }
    },
    _renderDepthPlane() {},
    _execute3DTilePasses(...args) {
      const [fc, , onAfterTileMainPass] = args;
      runPass(world, context, fc, Pass.CESIUM_3D_TILE);
      if (fc.indices[Pass.CESIUM_3D_TILE] > 0) {
        onAfterTileMainPass?.();
      }
    },
    _executeOpaquePass(fc) {
      runPass(world, context, fc, Pass.OPAQUE);
    },
    _executeTranslucentPass(fc) {
      runPass(world, context, fc, Pass.TRANSLUCENT);
    },
    _captureRefractionScene(config) {
      if (!config.context._sceneHasTransmission) {
        return;
      }
      trace.push("capture");
      world.refraction = [...world.color];
      world.refractionAtP = world.pixel.shown;
    },
    _resumeScenePass() {},
  };
  const scene = {
    mode: 3,
    camera: { position: { z: 0 }, positionWC: { x: 0, y: 0, z: 0 } },
    _frameState: { frameNumber: world.frame, debugShowDepthAsColor: false },
    _view: { frustumCommandsList: world.frustumCommandsList },
    _picking: {
      getPickDepth(...args) {
        const index = args[1];
        return {
          update() {
            world.pickDepth[index] = world.packedDepth;
            world.pickWriters[index] = [...world.packedWriters];
          },
        };
      },
    },
  };
  loopModule.executeFrustumLoop(
    host,
    {
      scene,
      context,
      passState: {},
      picking: world.picking,
      useGlobeDepthFramebuffer: true,
      clearGlobeDepth: world.clearGlobeDepth,
      useDepthPlane: false,
      useInvertClassification: false,
      useOIT: false,
    },
    0.9999,
  );
  assert.equal(
    context._sceneHasTransmission,
    world.sceneHasTransmission,
    "the loop leaves the frame's transmission flag as it found it",
  );
  world.shownAtP.push({ ...world.pixel });
  return [...trace];
}

// ── The loop's class table ─────────────────────────────────────────────────
//
// Each frustum lists its commands as [label, kind, enabled]; the first frustum
// is the nearest. `owners` maps a label to its model (by default each command
// is its own). `heldOut` names the transmissive commands the pass must take
// out of Pass.OPAQUE and draw after their own capture, `followers` the
// silhouettes it takes out with them, and `replayed` the commands after the
// first of them that write no depth, which it takes out too; every other
// command keeps its pass and the frame keeps its old trace. `depthAtP` gives
// the depth at P of the commands that cover it, and `shownAtP` the command P
// must end each frame showing.

const LOOP_CASES = [
  {
    name: "a glass model over an opaque backdrop",
    frusta: [
      [
        ["backdrop", "solid"],
        ["glass", "glass"],
      ],
    ],
    heldOut: ["glass"],
  },
  {
    name: "a glass model listed before its backdrop",
    frusta: [
      [
        ["glass", "glass"],
        ["backdrop", "solid"],
      ],
    ],
    heldOut: ["glass"],
  },
  {
    name: "a glass model in a frustum with a deferred FFT ocean surface",
    frusta: [
      [
        ["seabed", "solid"],
        ["ocean", "ocean"],
        ["glass", "glass"],
      ],
    ],
    heldOut: ["glass"],
  },
  {
    name: "a glass model in front of an edges-only wireframe",
    frusta: [
      [
        ["backdrop", "solid"],
        ["wire", "edges"],
        ["glass", "glass"],
      ],
    ],
    heldOut: ["glass"],
  },
  {
    name: "a glass model with a Gaussian splat",
    frusta: [
      [
        ["backdrop", "solid"],
        ["glass", "glass"],
        ["splat", "splat"],
      ],
    ],
    heldOut: ["glass"],
  },
  {
    name: "a glass model in each of two frusta",
    frusta: [
      [
        ["near-backdrop", "solid"],
        ["near-glass", "glass"],
      ],
      [
        ["far-backdrop", "solid"],
        ["far-glass", "glass"],
      ],
    ],
    heldOut: ["near-glass", "far-glass"],
  },
  {
    name: "two glass models in one frustum",
    frusta: [
      [
        ["glass-a", "glass"],
        ["backdrop", "solid"],
        ["glass-b", "glass"],
      ],
    ],
    heldOut: ["glass-a", "glass-b"],
  },
  {
    name: "a silhouetted glass model",
    frusta: [
      [
        ["backdrop", "solid"],
        ["glass", "glass"],
        ["glass-silhouette", "silhouette"],
      ],
    ],
    owners: { glass: "model", "glass-silhouette": "model" },
    heldOut: ["glass"],
    followers: ["glass-silhouette"],
  },
  {
    name: "a silhouetted model with a glass part and an opaque part",
    frusta: [
      [
        ["backdrop", "solid"],
        ["glass", "glass"],
        ["body", "solid"],
        ["glass-silhouette", "silhouette"],
        ["body-silhouette", "silhouette"],
      ],
    ],
    owners: {
      glass: "model",
      body: "model",
      "glass-silhouette": "model",
      "body-silhouette": "model",
    },
    heldOut: ["glass"],
    followers: ["glass-silhouette", "body-silhouette"],
  },
  {
    name: "a glass model next to a silhouetted opaque model",
    frusta: [
      [
        ["other", "solid"],
        ["other-silhouette", "silhouette"],
        ["glass", "glass"],
      ],
    ],
    owners: { "other-silhouette": "other" },
    heldOut: ["glass"],
  },
  {
    name: "a glass model, then a silhouetted opaque model",
    frusta: [
      [
        ["backdrop", "solid"],
        ["glass", "glass"],
        ["other", "solid"],
        ["other-silhouette", "silhouette"],
      ],
    ],
    owners: { "other-silhouette": "other" },
    heldOut: ["glass"],
  },
  {
    name: "a glass model with a translucent silhouette",
    frusta: [
      [
        ["backdrop", "solid"],
        ["glass", "glass"],
        ["glass-silhouette", "translucentSilhouette"],
      ],
    ],
    owners: { glass: "model", "glass-silhouette": "model" },
    heldOut: ["glass"],
  },
  {
    name: "a silhouetted glass model in each of two frusta",
    frusta: [
      [
        ["near-backdrop", "solid"],
        ["near-glass", "glass"],
        ["near-silhouette", "silhouette"],
      ],
      [
        ["far-backdrop", "solid"],
        ["far-glass", "glass"],
        ["far-silhouette", "silhouette"],
      ],
    ],
    owners: {
      "near-glass": "model",
      "near-silhouette": "model",
      "far-glass": "model",
      "far-silhouette": "model",
    },
    heldOut: ["near-glass", "far-glass"],
    followers: ["near-silhouette", "far-silhouette"],
  },
  ...["label", "billboard", "point", "bufferPoint", "bufferPolygon"].map(
    (kind) => ({
      name: `a ${kind} added after the glass model, nearer the camera`,
      frusta: [
        [
          ["backdrop", "solid"],
          ["glass", "glass"],
          [kind, kind],
        ],
      ],
      heldOut: ["glass"],
      replayed: [kind],
      depthAtP: { backdrop: 0.9, glass: 0.5, [kind]: 0.3 },
      shownAtP: kind,
    }),
  ),
  // Two commands that write no depth, both nearer than the glass and over
  // each other at P: the later one is on top, in the opaque pass and in the
  // list alike, whichever of the two is nearer.
  ...[
    ["label", "billboard"],
    ["billboard", "label"],
  ].map(([first, second]) => ({
    name: `two commands that write no depth after the glass model, overlapping at P: a ${first}, then a ${second}`,
    frusta: [
      [
        ["backdrop", "solid"],
        ["glass", "glass"],
        [first, first],
        [second, second],
      ],
    ],
    heldOut: ["glass"],
    replayed: [first, second],
    depthAtP: { backdrop: 0.9, glass: 0.5, [first]: 0.3, [second]: 0.25 },
    shownAtP: second,
  })),
  {
    name: "a primitive's depth-fail twin (colour or material appearance) after the glass model, its primitive behind the glass",
    frusta: [
      [
        ["backdrop", "solid"],
        ["glass", "glass"],
        ["line", "solid"],
        ["line-depth-fail", "depthFail"],
      ],
    ],
    heldOut: ["glass"],
    replayed: ["line-depth-fail"],
    depthAtP: {
      backdrop: 0.9,
      glass: 0.5,
      line: 0.7,
      "line-depth-fail": 0.7,
    },
    shownAtP: "line-depth-fail",
  },
  {
    name: "a label added before the glass model, nearer the camera",
    frusta: [
      [
        ["backdrop", "solid"],
        ["label", "label"],
        ["glass", "glass"],
      ],
    ],
    heldOut: ["glass"],
    depthAtP: { backdrop: 0.9, label: 0.3, glass: 0.5 },
    shownAtP: "glass",
  },
  ...[
    "label2d",
    "polyline2d",
    "bufferPolyline",
    "webglNoTest",
    "webglDrawCommand",
  ].map((kind) => ({
    name: `a ${kind} that skips the depth test, added after the glass model`,
    frusta: [
      [
        ["backdrop", "solid"],
        ["glass", "glass"],
        [kind, kind],
      ],
    ],
    heldOut: ["glass"],
    replayed: [kind],
    depthAtP: { backdrop: 0.9, glass: 0.5, [kind]: 0.95 },
    shownAtP: kind,
  })),
  {
    name: "a silhouetted glass model, then a label nearer the camera",
    frusta: [
      [
        ["backdrop", "solid"],
        ["glass", "glass"],
        ["glass-silhouette", "silhouette"],
        ["label", "label"],
      ],
    ],
    owners: { glass: "model", "glass-silhouette": "model" },
    heldOut: ["glass"],
    followers: ["glass-silhouette"],
    replayed: ["label"],
    depthAtP: {
      backdrop: 0.9,
      glass: 0.5,
      "glass-silhouette": 0.49,
      label: 0.3,
    },
    shownAtP: "label",
  },
  {
    name: "a label between two glass models, the second nearer than the first",
    frusta: [
      [
        ["backdrop", "solid"],
        ["glass-a", "glass"],
        ["label", "label"],
        ["glass-b", "glass"],
      ],
    ],
    heldOut: ["glass-a", "glass-b"],
    replayed: ["label"],
    depthAtP: { backdrop: 0.9, "glass-a": 0.5, label: 0.3, "glass-b": 0.4 },
    shownAtP: "glass-b",
  },
  {
    name: "a label added after the glass model, behind it",
    frusta: [
      [
        ["backdrop", "solid"],
        ["glass", "glass"],
        ["label", "label"],
      ],
    ],
    heldOut: ["glass"],
    replayed: ["label"],
    depthAtP: { backdrop: 0.9, glass: 0.5, label: 0.7 },
    shownAtP: "glass",
  },
  {
    name: "a label and a solid model after the glass model, the label nearer",
    frusta: [
      [
        ["backdrop", "solid"],
        ["glass", "glass"],
        ["label", "label"],
        ["box", "solid"],
      ],
    ],
    heldOut: ["glass"],
    replayed: ["label"],
    depthAtP: { backdrop: 0.9, glass: 0.5, label: 0.3, box: 0.4 },
    shownAtP: "label",
    // Without the pass the box, drawn after the label, covers it though it
    // is farther: the label wrote no depth to stop it.
    shownAtPWithoutPass: "box",
  },
  {
    name: "commands that write depth after the glass model, whatever their render state says",
    frusta: [
      [
        ["backdrop", "solid"],
        ["glass", "glass"],
        ["line", "polyline3d"],
        ["mesh", "primitive"],
        ["webgl-mesh", "webglSolid"],
      ],
    ],
    heldOut: ["glass"],
    depthAtP: {
      backdrop: 0.9,
      glass: 0.5,
      line: 0.7,
      mesh: 0.75,
      "webgl-mesh": 0.8,
    },
    shownAtP: "glass",
  },
  {
    name: "a WebGL command without a depth write added after the glass model, nearer the camera",
    frusta: [
      [
        ["backdrop", "solid"],
        ["glass", "glass"],
        ["webgl-label", "webglOverlay"],
      ],
    ],
    heldOut: ["glass"],
    replayed: ["webgl-label"],
    depthAtP: { backdrop: 0.9, glass: 0.5, "webgl-label": 0.3 },
    shownAtP: "webgl-label",
  },
  {
    name: "a label its owner disabled, after the glass model",
    frusta: [
      [
        ["backdrop", "solid"],
        ["glass", "glass"],
        ["label", "label", false],
      ],
    ],
    heldOut: ["glass"],
    depthAtP: { backdrop: 0.9, glass: 0.5, label: 0.3 },
    shownAtP: "glass",
  },
  {
    name: "a label in a nearer frustum than the glass model",
    frusta: [
      [["label", "label"]],
      [
        ["backdrop", "solid"],
        ["glass", "glass"],
      ],
    ],
    heldOut: ["glass"],
    depthAtP: { backdrop: 0.9, glass: 0.5, label: 0.3 },
    shownAtP: "label",
  },
  {
    name: "a glass model in a frame whose transmission flag is down",
    frusta: [
      [
        ["backdrop", "solid"],
        ["glass", "glass"],
      ],
    ],
    heldOut: ["glass"],
    sceneHasTransmission: false,
  },
  {
    name: "an alpha-blended glass model, in Pass.TRANSLUCENT",
    frusta: [
      [
        ["backdrop", "solid"],
        ["blended-glass", "blendedGlass"],
      ],
    ],
    heldOut: [],
  },
  {
    name: "glass in 3D Tiles content, in Pass.CESIUM_3D_TILE",
    frusta: [
      [
        ["backdrop", "solid"],
        ["tile-glass", "tileGlass"],
      ],
    ],
    heldOut: [],
  },
  {
    name: "a glass command its owner disabled",
    frusta: [
      [
        ["backdrop", "solid"],
        ["glass", "glass", false],
      ],
    ],
    heldOut: [],
    sceneHasTransmission: true,
  },
  {
    name: "a pick frame",
    frusta: [
      [
        ["backdrop", "solid"],
        ["glass", "glass"],
      ],
    ],
    heldOut: [],
    picking: true,
  },
  {
    name: "no transmissive command",
    frusta: [
      [
        ["backdrop", "solid"],
        ["tile", "tile"],
        ["wire", "edges"],
        ["splat", "splat"],
      ],
      [["far-backdrop", "solid"]],
    ],
    heldOut: [],
  },
  {
    name: "no transmissive command, with a deferred FFT ocean surface",
    frusta: [
      [
        ["seabed", "solid"],
        ["ocean", "ocean"],
      ],
    ],
    heldOut: [],
    sceneHasTransmission: true,
  },
  {
    name: "no transmissive command, a silhouetted opaque model",
    frusta: [
      [
        ["body", "solid"],
        ["body-silhouette", "silhouette"],
      ],
    ],
    owners: { "body-silhouette": "body" },
    heldOut: [],
  },
];

const FRAMES = 2;

/** Runs a case for FRAMES frames through one bundle; returns the world. */
function runCase(loopModule, testCase) {
  const world = makeWorld(testCase.frusta, {
    picking: testCase.picking ?? false,
    sceneHasTransmission: testCase.sceneHasTransmission,
    owners: testCase.owners,
    depthAtP: testCase.depthAtP,
    clearGlobeDepth: testCase.clearGlobeDepth,
    oceanAccumulates: testCase.oceanAccumulates,
  });
  world.traces = [];
  for (let frame = 0; frame < FRAMES; frame++) {
    world.traces.push(runFrame(loopModule, world));
  }
  return world;
}

/** The frustum (natural index, 0 = nearest) each label belongs to. */
function frustumOf(testCase, label) {
  return testCase.frusta.findIndex((spec) =>
    spec.some(([name]) => name === label),
  );
}

/** The trace split before each frustum's second-and-later globe pass, far to near. */
function segments(trace) {
  const result = [[]];
  for (const entry of trace) {
    if (
      entry === "pass:GLOBE" &&
      result[result.length - 1].includes("pass:GLOBE")
    ) {
      result.push([]);
    }
    result[result.length - 1].push(entry);
  }
  return result;
}

/** The index of the last trace entry of a segment's direct edge pass. */
function edgePassEnd(seg) {
  let at = seg.indexOf("pass:CESIUM_3D_TILE_EDGES_DIRECT");
  assert.notEqual(at, -1, "every frustum runs the direct edge pass");
  while (seg[at + 1]?.startsWith("draw:wire")) {
    at += 1;
  }
  return at;
}

/** Every command a case's transmissive lists take out of Pass.OPAQUE. */
function takenOut(testCase) {
  return [
    ...testCase.heldOut,
    ...(testCase.followers ?? []),
    ...(testCase.replayed ?? []),
  ];
}

/**
 * The commands a frustum's transmissive list draws, in the frustum's order:
 * its held-out glass, the silhouettes taken out with them and the commands
 * after them that write no depth.
 */
function listedIn(testCase, index) {
  const listed = new Set(takenOut(testCase));
  return testCase.frusta[index]
    .map(([label]) => label)
    .filter((label) => listed.has(label));
}

/** The last command of a frustum's list that writes depth. */
function lastDepthWriterIn(testCase, index) {
  const listed = new Set(listedIn(testCase, index));
  return testCase.frusta[index]
    .filter(([label, kind]) => listed.has(label) && KINDS[kind].depth)
    .map(([label]) => label)
    .at(-1);
}

/** Whether a frustum holds an enabled deferred FFT ocean surface. */
function hasOceanIn(testCase, index) {
  return testCase.frusta[index].some(
    ([, kind, enabled]) => KINDS[kind].ocean && enabled !== false,
  );
}

/**
 * A frustum's trace from the loop without the transmissive pass, less the
 * depth repacks the list's own repack replaces where the list draws: every
 * repack between the opaque pass and the direct edge pass, except the
 * pre-ocean repack a deferred ocean surface's refraction reads (the fakes'
 * ocean reads it: its accumulation returns no view of its own).
 */
function withoutReplacedRepacks(seg, keepPreOceanRepack) {
  const from = seg.indexOf("pass:OPAQUE");
  const to = seg.indexOf("pass:CESIUM_3D_TILE_EDGES_DIRECT");
  assert.ok(from !== -1 && to > from, "the opaque pass runs before the edges");
  const drop = new Set();
  let kept = 0;
  for (let i = from + 1; i < to; i++) {
    if (seg[i] === "repackDepth" && seg[i - 1] === "endRenderPass") {
      if (keepPreOceanRepack && kept === 0) {
        kept += 1;
        continue;
      }
      drop.add(i - 1);
      drop.add(i);
    }
  }
  return seg.filter((entry, i) => entry !== undefined && !drop.has(i));
}

/** What the transmissive pass adds to a frustum's trace, after the edge pass. */
function insertedFor(labels) {
  return [
    "capture",
    "updatePass:OPAQUE",
    `batch:${labels.join(",")}`,
    ...labels.map((label) => `draw:${label}`),
    "endRenderPass",
    "repackDepth",
  ];
}

// ── The loop's tests ────────────────────────────────────────────────────────

test("a transmissive Pass.OPAQUE command refracts the scene behind it from the same frame, never itself, and is drawn once, after its capture and before the splats", () => {
  for (const testCase of LOOP_CASES.filter((c) => c.heldOut.length > 0)) {
    const world = runCase(loopWithPass, testCase);
    for (let f = 0; f < FRAMES; f++) {
      const frame = f + 1;
      const trace = world.traces[f];
      for (const label of testCase.heldOut) {
        const where = `${testCase.name}, frame ${frame}, ${label}`;
        assert.equal(
          trace.filter((entry) => entry === `draw:${label}`).length,
          1,
          `${where}: drawn exactly once`,
        );
        const sample = world.samples.find(
          (s) => s.label === label && s.frame === frame,
        );
        assert.ok(sample, `${where}: drawn`);
        assert.notEqual(
          sample.sampled,
          null,
          `${where}: a backdrop was captured before it drew`,
        );
        const stale = sample.sampled.filter((e) => !e.endsWith(`@${frame}`));
        assert.deepEqual(
          stale,
          [],
          `${where}: the backdrop it refracts holds only this frame's scene`,
        );
        // Neither itself nor any command of its own list (its model's
        // silhouette among them): the capture is taken before the list draws.
        const home = frustumOf(testCase, label);
        const ownList = listedIn(testCase, home);
        const itself = sample.sampled.filter((e) =>
          ownList.some((t) => e === `${t}@${frame}` || e.startsWith(`${t}:`)),
        );
        assert.deepEqual(
          itself,
          [],
          `${where}: the backdrop it refracts does not hold itself or its list`,
        );
        // Its backdrop: the globe, every depth-writing surface of its own
        // and farther frusta, every command that writes no depth left in the
        // opaque pass there, and the rim of every silhouette left there.
        const expected = [`globe@${frame}`];
        const out = takenOut(testCase);
        testCase.frusta.forEach((spec, index) => {
          if (index >= home) {
            for (const [name, kind, enabled] of spec) {
              if (enabled === false) {
                continue;
              }
              if (
                BACKDROP_KINDS.includes(kind) ||
                (OVERLAY_KINDS.includes(kind) && !out.includes(name))
              ) {
                expected.push(`${name}@${frame}`);
              } else if (
                kind === "silhouette" &&
                !(testCase.followers ?? []).includes(name)
              ) {
                expected.push(`${name}:rim@${frame}`);
              }
            }
          }
        });
        for (const entry of expected) {
          assert.ok(
            sample.sampled.includes(entry),
            `${where}: the backdrop it refracts holds ${entry}`,
          );
        }
      }
      for (const label of [
        ...(testCase.followers ?? []),
        ...(testCase.replayed ?? []),
      ]) {
        assert.equal(
          trace.filter((entry) => entry === `draw:${label}`).length,
          1,
          `${testCase.name}, frame ${frame}, ${label}: drawn exactly once`,
        );
      }
      // Per frustum: the list draws right after the direct edge pass, after
      // its capture, before the splats; the scene depth is repacked after it,
      // so the frustum's pick depth ends on the list's last depth write.
      const segs = segments(trace);
      for (let index = 0; index < testCase.frusta.length; index++) {
        const labels = listedIn(testCase, index);
        if (labels.length === 0) {
          continue;
        }
        // Segments run far to near.
        const seg = segs[testCase.frusta.length - 1 - index];
        const at = edgePassEnd(seg);
        const inserted = insertedFor(labels);
        assert.deepEqual(
          seg.slice(at + 1, at + 1 + inserted.length + 1),
          [...inserted, "pass:GAUSSIAN_SPLATS"],
          `${testCase.name}, frame ${frame}, frustum ${index}: capture, then the list, then the depth repack, then the splats`,
        );
        assert.equal(
          world.pickDepth[index],
          lastDepthWriterIn(testCase, index),
          `${testCase.name}, frame ${frame}, frustum ${index}: the pick depth ends on the list's last depth write`,
        );
      }
    }
    for (const cmd of world.commands) {
      const given = testCase.frusta
        .flat()
        .find(([label]) => label === cmd.label);
      assert.equal(
        cmd.enabled,
        given[2] ?? true,
        `${testCase.name}: ${cmd.label} is enabled again after the frame`,
      );
    }
  }
});

test("a frame changes only where a transmissive Pass.OPAQUE command is held out: elsewhere it does the same work as the loop without the transmissive pass", () => {
  for (const testCase of LOOP_CASES) {
    const after = runCase(loopWithPass, testCase);
    const before = runCase(loopWithoutPass, testCase);
    for (let f = 0; f < FRAMES; f++) {
      const where = `${testCase.name}, frame ${f + 1}`;
      if (testCase.heldOut.length === 0) {
        assert.deepEqual(
          after.traces[f],
          before.traces[f],
          `${where}: the same trace as without the transmissive pass`,
        );
        continue;
      }
      // Remove what the pass inserts after each frustum's edge pass, and from
      // the loop without it the held-out draws and the repacks the list's
      // own repack replaces: what is left must be the same.
      const afterSegs = segments(after.traces[f]).map((seg, s) => {
        const index = testCase.frusta.length - 1 - s;
        const labels = listedIn(testCase, index);
        if (labels.length === 0) {
          return seg;
        }
        const at = edgePassEnd(seg);
        const inserted = insertedFor(labels);
        assert.deepEqual(
          seg.slice(at + 1, at + 1 + inserted.length),
          inserted,
          `${where}: the pass's own work sits after the edge pass`,
        );
        return [
          ...seg.slice(0, at + 1),
          ...seg.slice(at + 1 + inserted.length),
        ];
      });
      const heldOutDraws = new Set(
        takenOut(testCase).map((label) => `draw:${label}`),
      );
      const beforeSegs = segments(before.traces[f]).map((seg, s) => {
        const index = testCase.frusta.length - 1 - s;
        return listedIn(testCase, index).length === 0
          ? seg
          : withoutReplacedRepacks(seg, hasOceanIn(testCase, index));
      });
      assert.deepEqual(
        afterSegs.flat(),
        beforeSegs.flat().filter((entry) => !heldOutDraws.has(entry)),
        `${where}: nothing else in the frame changed`,
      );
    }
    for (const cmd of after.commands) {
      const given = testCase.frusta
        .flat()
        .find(([label]) => label === cmd.label);
      assert.equal(
        cmd.enabled,
        given[2] ?? true,
        `${testCase.name}: ${cmd.label} keeps the enabled state its owner gave it`,
      );
    }
  }
});

test("a silhouette draws only its model's rim, in every frame: every surface of its model, glass included, stamps the stencil before it draws", () => {
  const cases = LOOP_CASES.filter((c) =>
    c.frusta.flat().some(([, kind]) => KINDS[kind].silhouette),
  );
  assert.ok(cases.length >= 5, "the table holds the silhouette cases");
  for (const testCase of cases) {
    const world = runCase(loopWithPass, testCase);
    const silhouettes = testCase.frusta
      .flat()
      .filter(([, kind]) => KINDS[kind].silhouette)
      .map(([label]) => label);
    for (let frame = 1; frame <= FRAMES; frame++) {
      for (const label of silhouettes) {
        const where = `${testCase.name}, frame ${frame}, ${label}`;
        const drawn = world.silhouettes.filter(
          (s) => s.label === label && s.frame === frame,
        );
        assert.equal(drawn.length, 1, `${where}: drawn once`);
        assert.equal(
          drawn[0].drew,
          "rim",
          `${where}: draws only the rim (drawn before ${drawn[0].missing.join(", ")} stamped the stencil)`,
        );
      }
      for (const sample of world.samples.filter((s) => s.frame === frame)) {
        assert.deepEqual(
          (sample.sampled ?? []).filter((e) => e.includes(":fill@")),
          [],
          `${testCase.name}, frame ${frame}, ${sample.label}: the backdrop it refracts holds no silhouette fill`,
        );
      }
    }
  }
});

test("a command that writes no depth keeps its draw order against the glass, in every frame: added after the glass and nearer the camera it stays on top of it, added before it stays under it", () => {
  const cases = LOOP_CASES.filter((c) => c.shownAtP !== undefined);
  assert.ok(cases.length >= 10, "the table holds the cases that model P");
  for (const testCase of cases) {
    const after = runCase(loopWithPass, testCase);
    const before = runCase(loopWithoutPass, testCase);
    for (let f = 0; f < FRAMES; f++) {
      const where = `${testCase.name}, frame ${f + 1}`;
      assert.equal(
        after.shownAtP[f].command,
        testCase.shownAtP,
        `${where}: ${testCase.shownAtP} is the top colour at P (P shows ${after.shownAtP[f].shown})`,
      );
      // The loop without the pass draws the glass where it was pushed; the
      // same command ends on top there unless the case says why not.
      assert.equal(
        before.shownAtP[f].command,
        testCase.shownAtPWithoutPass ?? testCase.shownAtP,
        `${where}: without the transmissive pass P shows the same command`,
      );
    }
  }
});

test("without the transmissive pass a glass model refracts the previous capture, itself included (the defect the pass removes)", () => {
  const testCase = LOOP_CASES[0];
  const world = runCase(loopWithoutPass, testCase);
  const second = world.samples.find(
    (s) => s.label === "glass" && s.frame === 2,
  );
  assert.ok(second.sampled.includes("glass@1"));
  assert.ok(second.sampled.includes("backdrop@1"));
  assert.ok(!second.sampled.includes("backdrop@2"));
});

test("both draw command classes say whether the pipeline they draw with writes depth, in one property a clone keeps, and the collection reads it", async () => {
  // The DrawCommand reads it from the render state its pipeline state is
  // built from: no depth write with the depth test off, whatever the mask.
  const noDepth = new DrawCommand({ renderState: { depthMask: false } });
  const depth = new DrawCommand({ renderState: { depthMask: true } });
  const testOff = new DrawCommand({
    renderState: { depthTest: { enabled: false }, depthMask: true },
  });
  const testOn = new DrawCommand({
    renderState: { depthTest: { enabled: true }, depthMask: true },
  });
  const testOnMaskOff = new DrawCommand({
    renderState: { depthTest: { enabled: true }, depthMask: false },
  });
  assert.equal(
    noDepth.pipelineWritesDepth,
    false,
    "DrawCommand: the render state's depthMask false",
  );
  assert.equal(
    depth.pipelineWritesDepth,
    true,
    "DrawCommand: the render state's depthMask true",
  );
  assert.equal(
    testOff.pipelineWritesDepth,
    false,
    "DrawCommand: the depth test off writes no depth, the mask on",
  );
  assert.equal(
    testOn.pipelineWritesDepth,
    true,
    "DrawCommand: the depth test on and the mask on writes depth",
  );
  assert.equal(
    testOnMaskOff.pipelineWritesDepth,
    false,
    "DrawCommand: the depth test on and the mask off writes no depth",
  );
  assert.equal(
    new DrawCommand().pipelineWritesDepth,
    undefined,
    "DrawCommand: without a render state it says nothing",
  );
  assert.equal(
    DrawCommand.shallowClone(noDepth).pipelineWritesDepth,
    false,
    "DrawCommand: a shallow clone keeps it",
  );

  // The WebGPU draw command carries it from its pipeline, whatever its
  // render state says, and its clone keeps it.
  const commandPath = resolve(webgpuDir, "WebGPUDrawCommand.ts");
  const { default: WebGPUDrawCommand } = await bundle({
    path: commandPath,
    source: lf(await readFile(commandPath, "utf8")),
    real: [
      "WebGPUDrawCommand.ts",
      "defined.js",
      "DeveloperError.js",
      "CommandOrdering.js",
    ],
  });
  for (const value of [false, true, undefined]) {
    const command = new WebGPUDrawCommand({
      pipeline: {},
      vertexBuffer: {},
      pipelineWritesDepth: value,
      renderState: { depthMask: value !== true },
    });
    assert.equal(command.pipelineWritesDepth, value);
    assert.equal(
      command.clone().pipelineWritesDepth,
      value,
      `WebGPUDrawCommand: a clone keeps pipelineWritesDepth ${value}`,
    );
  }

  // The collection takes a DrawCommand without a depth write after the glass
  // and leaves one with a depth write in the opaque pass.
  const companionPath = resolve(
    webgpuDir,
    "WebGPUSceneRendererTransmissivePass.ts",
  );
  const { collectTransmissiveCommands } = await bundle({
    path: companionPath,
    source: lf(await readFile(companionPath, "utf8")),
    real: ["WebGPUSceneRendererTransmissivePass.ts", "Pass.js"],
  });
  const glass = { isTransmissive: true, owner: "glass", pass: Pass.OPAQUE };
  assert.deepEqual(
    collectTransmissiveCommands(
      [glass, noDepth, depth, testOff, testOn],
      5,
      false,
    ),
    [glass, noDepth, testOff],
  );
});

// ── The packed depth a held-out command reads ──────────────────────────────
//
// A clamped billboard's or label's three-point depth check samples the packed
// globe depth the frustum loop publishes. In the opaque pass it reads the
// globe and 3D Tiles depth (`executeCopyDepth` after the globe pass,
// `executeUpdateDepth` after the 3D Tiles pass); a command the transmissive
// list holds out must read the same, not a repack that holds the opaque
// models drawn before the list or the ocean surface. Each case runs the loop
// with and without the transmissive pass and compares what the clamped label
// read; `reads` names the expected list of depth writers when it is not the
// loop without the pass's.

const DEPTH_READ_CASES = [
  {
    name: "a clamped label after the glass model and a building",
    frusta: [
      [
        ["glass", "glass"],
        ["building", "solid"],
        ["clamped", "clampedLabel"],
      ],
    ],
  },
  {
    name: "a clamped label after the glass model and a building, over 3D Tiles",
    frusta: [
      [
        ["tile", "tile"],
        ["glass", "glass"],
        ["building", "solid"],
        ["clamped", "clampedLabel"],
      ],
    ],
  },
  {
    name: "a clamped label before the glass model",
    frusta: [
      [
        ["clamped", "clampedLabel"],
        ["glass", "glass"],
        ["building", "solid"],
      ],
    ],
  },
  {
    name: "a clamped label and a building, no glass",
    frusta: [
      [
        ["building", "solid"],
        ["clamped", "clampedLabel"],
      ],
    ],
  },
  {
    name: "a clamped label after the glass model in a frustum with a deferred ocean surface whose refraction reads its own accumulated depth (globe depth cleared after the globe pass)",
    frusta: [
      [
        ["seabed", "solid"],
        ["ocean", "ocean"],
        ["glass", "glass"],
        ["clamped", "clampedLabel"],
      ],
    ],
    clearGlobeDepth: true,
    oceanAccumulates: true,
  },
  {
    // The ocean's refraction reads the repack after the opaque pass, which
    // holds the opaque models; the list draws after it and reads it too, not
    // the globe-only depth of the opaque pass, but never the ocean surface.
    name: "a clamped label after the glass model in a frustum with a deferred ocean surface whose refraction reads the repack after the opaque pass (globe depth kept)",
    frusta: [
      [
        ["seabed", "solid"],
        ["ocean", "ocean"],
        ["glass", "glass"],
        ["clamped", "clampedLabel"],
      ],
    ],
    reads: ["globe", "seabed"],
  },
];

test("a command the transmissive list holds out reads the packed depth the opaque pass reads (the globe and 3D Tiles), and the frame's pick depth still holds every surface", () => {
  for (const testCase of DEPTH_READ_CASES) {
    const after = runCase(loopWithPass, testCase);
    const before = runCase(loopWithoutPass, testCase);
    for (let frame = 1; frame <= FRAMES; frame++) {
      const where = `${testCase.name}, frame ${frame}`;
      const read = (world) =>
        world.depthReads.find((r) => r.label === "clamped" && r.frame === frame)
          ?.packed;
      const expected = testCase.reads ?? read(before);
      assert.ok(expected, `${where}: the loop without the pass drew it`);
      assert.deepEqual(
        read(after),
        expected,
        `${where}: the clamped label's depth check reads [${expected.join("+")}]`,
      );
      assert.ok(
        !read(after).includes("ocean"),
        `${where}: the clamped label's depth check never reads the ocean surface`,
      );
    }
    // `pickPosition`: the frustum's pick depth is the repack after the last
    // surface, glass included, as it is without the pass.
    const surfaces = testCase.frusta[0]
      .filter(([, kind]) => KINDS[kind].depth)
      .map(([label]) => label);
    for (const label of surfaces) {
      assert.ok(
        after.pickWriters[0].includes(label),
        `${testCase.name}: the pick depth holds ${label}`,
      );
    }
    assert.deepEqual(
      [...after.pickWriters[0]].sort(),
      [...before.pickWriters[0]].sort(),
      `${testCase.name}: the pick depth holds what it holds without the pass`,
    );
  }
});
