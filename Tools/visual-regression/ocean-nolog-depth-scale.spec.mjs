// ocean-nolog-depth-scale.spec.mjs — pure-Node behavioural certification that, with the logarithmic depth buffer off, the FFT ocean decodes the scene depth and writes its own depth on the scale of the depth it meets, per frustum.
// @purpose Executes OceanSurface out of its shipped WGSL (decode, refraction stage, written depth) and the real draw-time uniform pack of WebGPUOceanDrawUniforms: a seabed at 120.8 m packed on the camera range decodes to 120.8 m and keeps a valid backdrop, the written depth of an 80 m ocean passes the less-equal test against that seabed only when re-expressed on the camera range and stays on the slice range where the globe depth was cleared, float 61 follows setOceanGlobeDepthKept, the log variant is unchanged, and four inertness mutants (decode back on the slice range, the written depth made unreachable, the flag pack made unreachable, the merge replaced by a whole copy, an entry without a written depth) each turn a named case red. It also runs the real accumulateOceanRefractionDepth against a recording device that executes its copy and its merge pass: a seabed that lies only in a farther frustum's tiles survives the nearer frustum's empty texel, a texel empty in every frustum stays an absorbed column, and a source resized in height only or in width gets a recreated accumulation filled by a whole copy (the height term dropped from the recreate check turns it red).
// @status ACTIVE
//
// The scales. The WebGPU globe is packed once per frame with the camera's whole
// projection, so the depth it leaves is 1 - near / d on [near, far] = camera
// range, in every frustum. The ocean is drawn once per frustum with that
// slice's projection, so its raster depth is on the slice range. The decode
// and the written depth below must meet the globe on the camera range wherever
// the frustum kept the globe's depth, and the written depth must stay on the
// slice range wherever the frame loop cleared the globe's depth (the
// attachment then holds the depth plane, packed on the slice range).

import assert from "node:assert/strict";
import test from "node:test";

import { mutateOrFail } from "./lib/engine-stub-bundler.mjs";
import {
  createRecordingDevice,
  loadOceanRenderer,
  makeOceanFrameState,
  makeOceanPrimitive,
} from "./lib/ocean-fft-device-harness.mjs";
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

const WGSL_SURFACE = readEngineShader("Shaders/WebGPU/Ocean/OceanSurface.wgsl");

// The 40 m rig: the camera's whole range, the nearest slice, the second slice.
const CAMERA_NEAR = 0.1;
const CAMERA_FAR = 1.0e10;
const SLICE0 = { near: 0.1, far: 100.0 };
const SLICE1 = { near: 99.99, far: 1.0e5 };

// Hyperbolic depth of an eye distance on a range, in [0, 1].
const depthOnRange = (eyeZ, near, far) =>
  (far / (far - near)) * (1.0 - near / eyeZ);

// The three-byte packing the globe-depth target holds (the real
// `unpackGlobeDepthRaw` reverses it).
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
  return vec4(r, g, b, 1.0);
}

const cameraPacked = (eyeZ) =>
  packRgba8Depth(depthOnRange(eyeZ, CAMERA_NEAR, CAMERA_FAR));

// The shipped decode, the shipped refraction stage and the shipped written
// depth of one preprocessed variant, compiled from its own text.
function compileOcean(
  surfaceSrc,
  defines,
  { slice = SLICE0, kept = 1.0 } = {},
) {
  const clean = stripComments(preprocess(surfaceSrc, defines, 0));
  const consts = readConstants(clean);
  const logNearFar = vec2(CAMERA_NEAR, CAMERA_FAR);
  const sliceNearFar = vec2(slice.near, slice.far);
  const camera = {
    viewportSize: vec2(1920.0, 1080.0),
    logDepthNearFar: logNearFar,
  };
  const ocean = {
    viewRow0: vec4(1.0, 0.0, 0.0, slice.near),
    viewRow1: vec4(0.0, 1.0, 0.0, slice.far),
    viewRow2: vec4(0.0, 0.0, 1.0, 1.0),
    refractionParams: vec4(1.0, kept, 0.0, 0.0),
  };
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
  const seabedColor = vec(0.82, 0.76, 0.58);
  const deepWaterBody = vec(0.02, 0.08, 0.14);
  const column = { deltaS: null };
  const runStage = ({ texel, waterEyeZ }) => {
    globeDepth.texel = () => texel;
    const stage = compileFunction(clean, "sampleOceanRefractionStage", {
      ...consts,
      camera,
      ocean,
      __functions: {
        computeRefractedScreenUV,
        jerlovExtinctionSigma,
        evaluateBeerLambertTransmittance: (jerlov, deltaS) => {
          column.deltaS = deltaS;
          return evaluateBeerLambertTransmittance(jerlov, deltaS);
        },
        loadSceneEyeZAtUV,
        sampleRefractionBackdropColor: () => seabedColor,
      },
    });
    column.deltaS = null;
    return stage(
      vec4(960.0, 540.0, 0.5, 1.0 / waterEyeZ),
      waterEyeZ - CAMERA_NEAR + 1.0,
      waterEyeZ * 1.2,
      vec(0.25, -0.15, 0.956),
      deepWaterBody,
      1.0,
    );
  };
  const writtenDepth =
    defines === ShaderDefine.LOG_DEPTH
      ? null
      : {
          oceanFragDepth: compileFunction(clean, "oceanFragDepth", {
            ...consts,
            camera,
            ocean,
            __functions: {
              sliceDepthOnCameraRange: compileFunction(
                clean,
                "sliceDepthOnCameraRange",
                { ...consts, camera, ocean },
              ),
            },
          }),
        };
  return {
    clean,
    consts,
    logNearFar,
    sliceNearFar,
    unpackGlobeDepthRaw,
    reconstructSceneEyeZ,
    runStage,
    column,
    writtenDepth,
  };
}

// N1 and N2: the decode and the stage over a camera-range seabed texel.
function assertDecodeAndStageOnCameraRange(surfaceSrc = WGSL_SURFACE) {
  const nolog = compileOcean(surfaceSrc, 0);
  const texel = cameraPacked(120.8);
  const raw = nolog.unpackGlobeDepthRaw(texel);
  const decoded = nolog.reconstructSceneEyeZ(
    raw,
    nolog.logNearFar,
    nolog.sliceNearFar,
  );
  assert.ok(
    Math.abs(decoded - 120.8) < 0.05,
    `N1: a seabed at 120.8 m packed on the camera range must decode to 120.8 m (got ${decoded})`,
  );

  // Control, by closed form and not by the shader: the slice range reads the
  // same texel in front of an 80.6 m surface, which is the defect.
  const sliceRead =
    (SLICE0.near * SLICE0.far) /
    (SLICE0.far - raw * (SLICE0.far - SLICE0.near));
  assert.ok(
    sliceRead < 80.6 && Math.abs(sliceRead - 54.7) < 0.2,
    `N1 control: the slice-range reading of the texel is the 54.7 m defect (got ${sliceRead})`,
  );

  const waterEyeZ = 80.6;
  const slant = 1.2;
  const result = nolog.runStage({ texel, waterEyeZ });
  assert.equal(
    result.w,
    1.0,
    "N2: water at 80.6 m over a camera-range seabed at 120.8 m keeps a valid backdrop (w = 1), not the fallback",
  );
  assert.ok(
    nolog.column.deltaS !== null &&
      Math.abs(nolog.column.deltaS - (120.8 - waterEyeZ) * slant) < 0.25,
    `N2: the column the stage absorbs is (120.8 - 80.6) x slant = ${(120.8 - waterEyeZ) * slant} m (got ${nolog.column.deltaS})`,
  );

  // A surface that really is in front of the water keeps the fallback.
  const foreground = nolog.runStage({ texel: cameraPacked(60.0), waterEyeZ });
  assert.equal(
    foreground.w,
    0.0,
    "N2 control: a camera-range surface at 60 m in front of the 80.6 m water keeps w = 0",
  );
}

test("N1/N2. Without log depth the decode unprojects on the camera range: a seabed at 120.8 m packed there decodes to 120.8 m (the slice range reads 54.7 m) and keeps the water's backdrop valid", () => {
  assertDecodeAndStageOnCameraRange();
});

// N3 and N4: the written depth.
function assertWrittenDepth(surfaceSrc = WGSL_SURFACE) {
  const rasterNear80 = depthOnRange(80.0, SLICE0.near, SLICE0.far);
  const seabed = cameraPacked(120.8);
  const nolog = compileOcean(surfaceSrc, 0);
  const seabedRaw = nolog.unpackGlobeDepthRaw(seabed);
  const infront = nolog.unpackGlobeDepthRaw(cameraPacked(70.0));

  const kept = compileOcean(surfaceSrc, 0, { slice: SLICE0, kept: 1.0 });
  const written = kept.writtenDepth.oceanFragDepth(rasterNear80);
  assert.ok(
    Math.abs(written - (1.0 - CAMERA_NEAR / 80.0)) < 1e-6,
    `N3: an 80 m ocean in the nearest slice writes 1 - 0.1/80 = 0.99875 on the camera range where the globe depth was kept (got ${written})`,
  );
  assert.ok(
    written <= seabedRaw,
    `N3: the camera-range written depth ${written} passes less-equal against the 120.8 m seabed ${seabedRaw}`,
  );
  assert.ok(
    rasterNear80 > seabedRaw,
    `N3 control: the slice raster depth ${rasterNear80} loses against that seabed ${seabedRaw}, which is the vanishing surface`,
  );
  assert.ok(
    written > infront,
    `N3: a globe surface at 70 m in front (${infront}) still beats the ocean (${written})`,
  );

  // The same frustum with the globe depth cleared: the attachment holds the
  // depth plane on the slice range, and the ocean stays on it.
  const raster600 = depthOnRange(600.0, SLICE1.near, SLICE1.far);
  const plane1200 = depthOnRange(1200.0, SLICE1.near, SLICE1.far);
  const cleared = compileOcean(surfaceSrc, 0, { slice: SLICE1, kept: 0.0 });
  const writtenCleared = cleared.writtenDepth.oceanFragDepth(raster600);
  assert.ok(
    Math.abs(writtenCleared - raster600) < 1e-9 &&
      Math.abs(raster600 - 0.8342) < 1e-3,
    `N4: with the flag 0 the written depth is the raster depth 0.8342 (got ${writtenCleared})`,
  );
  assert.ok(
    writtenCleared <= plane1200 && Math.abs(plane1200 - 0.9176) < 1e-3,
    `N4: the ocean at 600 m (${writtenCleared}) passes against the depth plane at 1,200 m (${plane1200})`,
  );
  const forced = compileOcean(surfaceSrc, 0, { slice: SLICE1, kept: 1.0 });
  const writtenForced = forced.writtenDepth.oceanFragDepth(raster600);
  assert.ok(
    writtenForced > plane1200 && Math.abs(writtenForced - 0.99983) < 1e-4,
    `N4 control: forcing the camera-range write on a cleared frustum reads 0.99983 and fails against the plane (got ${writtenForced})`,
  );
}

test("N3/N4. The written depth is camera-range where the frustum kept the globe depth (the 80 m ocean passes the 120.8 m seabed and loses to a surface at 70 m) and stays on the slice range where it was cleared (the 600 m ocean passes the depth plane at 1,200 m)", () => {
  assertWrittenDepth();
});

// N5: the real draw-time pack.
const DRAW_UNIFORMS_KEY = "__oceanDrawUniformsForSpec";

// Loads the real renderer bundle with the draw-uniform module's exports handed
// out through a global, so the spec drives the shipped pack and accumulation.
async function loadDrawUniforms({ transform: extra } = {}) {
  let handoffs = 0;
  const transform = (file, text) => {
    let out = text.replace(/\r\n/g, "\n");
    if (file.endsWith("WebGPUOceanRenderer.ts")) {
      handoffs += 1;
      out +=
        `\nimport * as drawUniformsForSpec from "./WebGPUOceanDrawUniforms.js";\n` +
        `(globalThis as Record<string, unknown>).${DRAW_UNIFORMS_KEY} = drawUniformsForSpec;\n`;
    }
    return extra ? extra(file, out) : out;
  };
  const api = await loadOceanRenderer({ transform });
  const exports = globalThis[DRAW_UNIFORMS_KEY];
  delete globalThis[DRAW_UNIFORMS_KEY];
  assert.equal(handoffs, 1, "the spec's hand-off applied once");
  return { api, exports };
}

async function assertFloat61FollowsTheKeptFlag({ transform: extra } = {}) {
  const { api, exports } = await loadDrawUniforms({ transform: extra });
  const setKept = exports.setOceanGlobeDepthKept;
  assert.equal(
    typeof setKept,
    "function",
    "WebGPUOceanDrawUniforms exports setOceanGlobeDepthKept",
  );

  const { device, log } = createRecordingDevice();
  const prim = makeOceanPrimitive();
  const firstFrame = log.frame;
  const states = [];
  for (const seconds of [0.0, 0.5, 1.0]) {
    log.beginFrame(firstFrame + states.length);
    const fsObj = makeOceanFrameState(device, {
      frameNumber: firstFrame + states.length,
      seconds,
    });
    api.updateWebGPUOcean(prim, fsObj);
    states.push(fsObj);
    await new Promise((done) => setImmediate(done));
  }
  const cmd = states.at(-1).commandList[0];
  assert.ok(cmd && typeof cmd.bindGroupResolvers?.[0] === "function");
  const ctx = states.at(-1).context;
  const makeView = (label) =>
    device
      .createTexture({ label, size: [4, 4], format: "rgba8unorm", usage: 4 })
      .createView();
  ctx._refractionSceneView = makeView("refraction scene");
  ctx._globeDepthView = makeView("published packed globe depth");

  const oceanFloatsAt = (frustumIndex, near, far) => {
    ctx._currentFrustumIndex = frustumIndex;
    ctx._currentFrustumNearFar = new Float32Array([near, far]);
    const bindGroup = cmd.bindGroupResolvers[0]();
    const buffer = bindGroup.resolvedEntries.find(
      (entry) => entry.binding === 1,
    ).buffer;
    return new Float32Array(buffer.bytes.buffer.slice(0));
  };
  const slices = [
    [0, SLICE0.near, SLICE0.far],
    [1, SLICE1.near, SLICE1.far],
  ];

  for (const [index, near, far] of slices) {
    const never = oceanFloatsAt(index, near, far);
    assert.equal(
      never[61],
      0,
      `N5: float 61 is 0 when the flag was never set (slice ${index})`,
    );
  }
  setKept(ctx, true);
  for (const [index, near, far] of slices) {
    const set = oceanFloatsAt(index, near, far);
    assert.equal(
      set[61],
      1,
      `N5: float 61 is 1 after setOceanGlobeDepthKept(ctx, true) (slice ${index})`,
    );
    assert.ok(
      Math.abs(set[51] - near) < 1e-3 && Math.abs(set[55] - far) < 1,
      `N5: floats 51 and 55 stay the slice near and far (slice ${index})`,
    );
    assert.equal(
      set[59],
      1,
      `N5: float 59 stays the refraction flag (slice ${index})`,
    );
    assert.equal(
      set[60],
      1,
      `N5: float 60 stays the depth-bound flag (slice ${index})`,
    );
  }
  setKept(ctx, false);
  for (const [index, near, far] of slices) {
    const cleared = oceanFloatsAt(index, near, far);
    assert.equal(
      cleared[61],
      0,
      `N5: float 61 is 0 after setOceanGlobeDepthKept(ctx, false) (slice ${index})`,
    );
  }
  api.destroyWebGPUOceanResources(prim);
}

test("N5. The real draw-time pack writes float 61 = 1 after setOceanGlobeDepthKept(ctx, true), 0 after false and 0 when never set, in the slice-0 and a slice-1 buffer, with floats 51, 55, 59 and 60 unchanged", async () => {
  await assertFloat61FollowsTheKeptFlag();
});

// N6: the logarithmic variant.
function assertLogVariantUnchanged(surfaceSrc = WGSL_SURFACE) {
  const log = compileOcean(surfaceSrc, ShaderDefine.LOG_DEPTH);
  const logFactor = 1.0 / Math.log2(CAMERA_FAR - CAMERA_NEAR + 1.0);
  for (const eyeZ of [50.0, 500.0, 5000.0]) {
    const raw = Math.log2(eyeZ - CAMERA_NEAR + 1.0) * logFactor;
    const roundTrip = log.reconstructSceneEyeZ(
      log.unpackGlobeDepthRaw(packRgba8Depth(raw)),
      log.logNearFar,
      log.sliceNearFar,
    );
    assert.ok(
      Math.abs(roundTrip - eyeZ) < 0.05 * Math.max(1.0, eyeZ / 100.0),
      `N6: LOG_DEPTH eyeZ=${eyeZ} must round-trip (got ${roundTrip})`,
    );
  }
  const writeLog = compileFunction(log.clean, "csm_writeLogDepth", log.consts);
  assert.ok(Math.abs(writeLog(8.0, 0.5) - 1.5) < 1e-9);

  const bodyOf = (text, entry) => {
    const start = text.indexOf(`fn ${entry}(`);
    assert.ok(start >= 0, `${entry} exists`);
    const next = text.indexOf("\n@fragment", start + 1);
    return text.slice(start, next < 0 ? text.length : next);
  };
  const logText = stripComments(
    preprocess(surfaceSrc, ShaderDefine.LOG_DEPTH, 0),
  );
  const nologText = stripComments(preprocess(surfaceSrc, 0, 0));
  for (const entry of ["fragmentMain", "fragmentMainMrt"]) {
    assert.ok(
      bodyOf(logText, entry).includes(
        "outc.depth = csm_writeLogDepth(input.v_logDepth, camera.logDepthFactor);",
      ),
      `N6: ${entry} writes csm_writeLogDepth in the log variant`,
    );
    assert.equal(
      bodyOf(logText, entry).includes("oceanFragDepth"),
      false,
      `N6: ${entry} does not route the log variant through oceanFragDepth`,
    );
    assert.ok(
      bodyOf(nologText, entry).includes(
        "outc.depth = oceanFragDepth(input.position.z);",
      ),
      `N3: ${entry} writes frag_depth through oceanFragDepth in the non-log variant`,
    );
  }
}

test("N6. The logarithmic variant is unchanged (its decode round-trips and both fragment entries write csm_writeLogDepth), and both non-log fragment entries write frag_depth through oceanFragDepth", () => {
  assertLogVariantUnchanged();
});

// N7: the refraction depth accumulated across a frame's ocean frusta.
const cloneTexel = (t) => vec4(t.x, t.y, t.z, t.w);
const EMPTY_TEXEL = vec4(0.0, 0.0, 0.0, 0.0);

// A recording device whose encoder also executes the two operations the
// accumulation records: the whole-texture copy, and the full-screen render pass,
// whose fragment is the shipped merge shader (its `holdsSurface` runs out of the
// recorded shader text; a discarded texel keeps what the target held).
function makeAccumulationDevice() {
  const { device, log } = createRecordingDevice();
  const ops = [];
  const baseCreateTexture = device.createTexture.bind(device);
  device.createTexture = (descriptor) => {
    const created = baseCreateTexture(descriptor);
    created.texels = Array.from(
      { length: created.width * created.height },
      () => cloneTexel(EMPTY_TEXEL),
    );
    return created;
  };
  device.createCommandEncoder = () => ({
    copyTextureToTexture(from, to) {
      ops.push({ kind: "copy", from: from.texture, to: to.texture });
      to.texture.texels = from.texture.texels.map(cloneTexel);
    },
    beginRenderPass(descriptor) {
      const attachment = descriptor.colorAttachments[0];
      const entry = { kind: "pass", loadOp: attachment.loadOp, draws: 0 };
      ops.push({ ...entry, view: attachment.view });
      const record = ops.at(-1);
      let pipeline = null;
      let bindGroup = null;
      return {
        setPipeline(p) {
          pipeline = p;
        },
        setBindGroup(_index, group) {
          bindGroup = group;
        },
        draw(vertexCount) {
          record.draws += 1;
          record.vertexCount = vertexCount;
          const target = attachment.view.texture;
          if (attachment.loadOp === "clear") {
            target.texels = target.texels.map(() => cloneTexel(EMPTY_TEXEL));
          }
          const code = pipeline.descriptor.fragment.module.code;
          record.fragmentDiscardsEmpty =
            /if \(!holdsSurface\(packed\)\) \{\s*discard;\s*\}\s*return packed;/.test(
              stripComments(code),
            );
          const holdsSurface = compileFunction(
            stripComments(code),
            "holdsSurface",
            {},
          );
          const source = bindGroup.descriptor.entries.find(
            (e) => e.binding === 0,
          ).resource.texture;
          source.texels.forEach((texel, index) => {
            if (holdsSurface(texel)) {
              target.texels[index] = cloneTexel(texel);
            }
          });
        },
        end() {},
      };
    },
    finish: () => ({}),
  });
  return { device, log, ops };
}

async function assertDepthAccumulatesAcrossFrusta({ transform } = {}) {
  const { exports } = await loadDrawUniforms({ transform });
  const accumulate = exports.accumulateOceanRefractionDepth;
  assert.equal(
    typeof accumulate,
    "function",
    "WebGPUOceanDrawUniforms exports accumulateOceanRefractionDepth",
  );
  const { device, log, ops } = makeAccumulationDevice();
  const context = { device, log: () => {} };
  const owner = {};
  const usage = globalThis.GPUTextureUsage;
  const makeSource = (size) =>
    device.createTexture({
      label: "packed globe depth",
      size,
      format: "rgba8unorm",
      usage: usage.TEXTURE_BINDING | usage.COPY_SRC | usage.RENDER_ATTACHMENT,
    });
  const source = makeSource([2, 2]);
  const encoder = device.createCommandEncoder();

  // Texel 0: the seabed lies only in the farther frustum's tiles. 1: both
  // frusta hold a surface. 2: neither does. 3: only the nearer frustum does.
  const farSeabed = cameraPacked(120.8);
  const farTile = cameraPacked(300.0);
  const nearTile = cameraPacked(90.0);
  source.texels = [farSeabed, farTile, EMPTY_TEXEL, EMPTY_TEXEL].map(
    cloneTexel,
  );
  const farView = accumulate(context, owner, source, encoder, true);
  source.texels = [EMPTY_TEXEL, nearTile, EMPTY_TEXEL, nearTile].map(
    cloneTexel,
  );
  const nearView = accumulate(context, owner, source, encoder, false);
  assert.ok(farView && nearView, "N7: both calls return the accumulated view");
  assert.equal(
    nearView,
    farView,
    "N7: the accumulated view is the same object in every frustum",
  );

  const copies = ops.filter((op) => op.kind === "copy");
  const passes = ops.filter((op) => op.kind === "pass");
  assert.ok(
    copies.length === 1 &&
      passes.length === 1 &&
      ops[0].kind === "copy" &&
      passes[0].loadOp === "load" &&
      passes[0].view === farView &&
      passes[0].draws === 1 &&
      passes[0].fragmentDiscardsEmpty === true,
    "N7: the first ocean frustum copies the packed depth in whole and each later one runs one render pass on the accumulation with loadOp load that discards texels holding no surface",
  );
  assert.equal(
    farView.texture.usage,
    usage.TEXTURE_BINDING | usage.COPY_DST | usage.RENDER_ATTACHMENT,
    "N7: the accumulation texture is a texture binding, a copy destination and a render attachment",
  );

  const merged = farView.texture.texels;
  const same = (a, b) =>
    a.x === b.x && a.y === b.y && a.z === b.z && a.w === b.w;
  assert.ok(
    same(merged[0], farSeabed),
    "N7: a texel empty in the nearer frustum keeps the farther frustum's seabed",
  );
  assert.ok(
    same(merged[1], nearTile),
    "N7: a texel holding a surface in the nearer frustum replaces the farther one",
  );
  assert.ok(
    same(merged[2], EMPTY_TEXEL),
    "N7: a texel empty in both frusta stays empty",
  );
  assert.ok(
    same(merged[3], nearTile),
    "N7: a texel empty in the farther frustum takes the nearer frustum's surface",
  );

  // Through the shipped stage: water at 80.6 m over the merged seabed reads it
  // (the band the nearer frustum alone would absorb), and over the texel empty
  // in both frusta the column stays absorbed.
  const stage = compileOcean(WGSL_SURFACE, 0);
  const nearOnly = stage.runStage({ texel: EMPTY_TEXEL, waterEyeZ: 80.6 });
  assert.equal(nearOnly.w, 1.0);
  assert.equal(
    stage.column.deltaS,
    null,
    "N7 control: the nearer frustum's empty texel alone is an absorbed column that never reads a seabed",
  );
  const overMerged = stage.runStage({ texel: merged[0], waterEyeZ: 80.6 });
  assert.equal(overMerged.w, 1.0);
  assert.ok(
    stage.column.deltaS !== null &&
      Math.abs(stage.column.deltaS - (120.8 - 80.6) * 1.2) < 0.25,
    `N7: water at 80.6 m over the merged texel reads the 120.8 m seabed (column ${stage.column.deltaS})`,
  );
  const overEmpty = stage.runStage({ texel: merged[2], waterEyeZ: 80.6 });
  assert.equal(overEmpty.w, 1.0);
  assert.ok(
    stage.column.deltaS === null &&
      overEmpty.x === 0.02 &&
      overEmpty.y === 0.08 &&
      overEmpty.z === 0.14,
    "N7: a texel empty in every frustum keeps the absorbed column (the deep-water body)",
  );

  // A second merge on the same device and format reuses one pipeline.
  accumulate(context, owner, source, encoder, false);
  const mergePipelines = log.pipelines.filter(
    (p) => p.label === "OceanRefractionDepthMerge-Pipeline",
  );
  assert.equal(
    mergePipelines.length,
    1,
    "N7: the merge pipeline is created once per device and format",
  );

  // A source of another height only (a docked pane or a mobile toolbar resizes
  // the canvas vertically) gets a new accumulation of that height, filled by a
  // whole copy even when it is not the first frustum, and the old texture is
  // destroyed.
  const taller = makeSource([2, 4]);
  taller.texels = [farSeabed, nearTile, farTile, EMPTY_TEXEL].flatMap((t) => [
    cloneTexel(t),
    cloneTexel(t),
  ]);
  const opsBeforeTaller = ops.length;
  const tallerView = accumulate(context, owner, taller, encoder, false);
  const tallerOps = ops.slice(opsBeforeTaller);
  assert.ok(
    tallerView !== farView &&
      farView.texture.destroyed === true &&
      tallerView.texture.width === 2 &&
      tallerView.texture.height === 4 &&
      tallerOps.length === 1 &&
      tallerOps[0].kind === "copy" &&
      tallerOps[0].to === tallerView.texture,
    "N7: a source of another height only gets a recreated accumulation of that height filled by a whole copy",
  );
  assert.ok(
    tallerView.texture.texels.length === 8 &&
      tallerView.texture.texels.every((t, i) => same(t, taller.texels[i])),
    "N7: the recreated accumulation holds every texel of the taller source",
  );

  // A source of another width gets a new accumulation the same way.
  const resized = makeSource([4, 2]);
  resized.texels = Array.from({ length: 8 }, () => cloneTexel(farTile));
  const resizedView = accumulate(context, owner, resized, encoder, false);
  assert.ok(
    resizedView !== tallerView &&
      tallerView.texture.destroyed === true &&
      ops.at(-1).kind === "copy" &&
      resizedView.texture.width === 4,
    "N7: a source of another size gets a recreated accumulation filled by a whole copy",
  );
}

test("N7. The refraction depth accumulates across a frame's ocean frusta: a whole copy in the first, then a loadOp load pass that writes only texels holding a surface, so a seabed drawn only in a farther frustum survives and a texel empty in every frustum stays an absorbed column", async () => {
  await assertDepthAccumulatesAcrossFrusta();
});

// Inertness mutants: the repair made unreachable turns its case red.
const mutateSurface = (from, to, name) =>
  mutateOrFail(
    WGSL_SURFACE.replace(/\r\n/g, "\n"),
    (text) => {
      assert.equal(text.split(from).length, 2, `anchor once: ${from}`);
      return text.replace(from, to);
    },
    name,
  );

test("M1-M5. INERTNESS MUTANTS: the decode back on the slice range, the written depth made unreachable, the flag pack made unreachable, the merge replaced by a whole copy and an entry without a written depth each fail their case with AssertionError", async () => {
  // M1: the non-log decode on the slice's near and far.
  const m1 = WGSL_SURFACE.replace(/\r\n/g, "\n")
    .replace(
      "let nearC = max(logNearFar.x, 1.0e-4);",
      "let nearC = max(sliceNearFar.x, 1.0e-4);",
    )
    .replace(
      "let farC = max(logNearFar.y, nearC + 1.0);",
      "let farC = max(sliceNearFar.y, nearC + 1.0);",
    );
  assert.notEqual(m1, WGSL_SURFACE.replace(/\r\n/g, "\n"), "M1 applied");
  assert.throws(() => assertDecodeAndStageOnCameraRange(m1), {
    code: "ERR_ASSERTION",
    message: /N1: a seabed at 120.8 m packed on the camera range/,
  });

  // M2: the written depth never takes the camera-range arm.
  const m2 = mutateSurface(
    "ocean.refractionParams.y > 0.5\n",
    "false && ocean.refractionParams.y > 0.5\n",
    "M2 oceanFragDepth unreachable",
  );
  assert.throws(() => assertWrittenDepth(m2), {
    code: "ERR_ASSERTION",
    message: /N3: an 80 m ocean in the nearest slice writes/,
  });

  // M3: the pack never writes the flag.
  await assert.rejects(
    () =>
      assertFloat61FollowsTheKeptFlag({
        transform: (file, text) => {
          if (!file.endsWith("WebGPUOceanDrawUniforms.ts")) {
            return text;
          }
          const from =
            "od[61] = oceanGlobeDepthKept.get(context) === true ? 1.0 : 0.0;";
          assert.equal(text.split(from).length, 2, `anchor once: ${from}`);
          return text.replace(from, "od[61] = 0.0;");
        },
      }),
    {
      code: "ERR_ASSERTION",
      message: /N5: float 61 is 1 after setOceanGlobeDepthKept/,
    },
  );

  // M4: the merge replaced by a whole copy in every frustum.
  await assert.rejects(
    () =>
      assertDepthAccumulatesAcrossFrusta({
        transform: (file, text) => {
          if (!file.endsWith("WebGPUOceanDrawUniforms.ts")) {
            return text;
          }
          const from = "let copyWhole = firstOfFrame;";
          assert.equal(text.split(from).length, 2, `anchor once: ${from}`);
          return text.replace(from, "let copyWhole = true;");
        },
      }),
    {
      code: "ERR_ASSERTION",
      message: /N7: the first ocean frustum copies the packed depth in whole/,
    },
  );

  // M5: the MRT entry writes no depth in the non-log variant.
  const m5 = mutateSurface(
    "  outc.normalRoughness = shaded.normalRoughness;\n  //>>ifdef LOG_DEPTH\n  outc.depth = csm_writeLogDepth(input.v_logDepth, camera.logDepthFactor);\n  //>>else\n  outc.depth = oceanFragDepth(input.position.z);\n  //>>endif",
    "  outc.normalRoughness = shaded.normalRoughness;\n  //>>ifdef LOG_DEPTH\n  outc.depth = csm_writeLogDepth(input.v_logDepth, camera.logDepthFactor);\n  //>>else\n  outc.depth = input.position.z;\n  //>>endif",
    "M5 MRT entry without oceanFragDepth",
  );
  assert.throws(() => assertLogVariantUnchanged(m5), {
    code: "ERR_ASSERTION",
    message: /N3: fragmentMainMrt writes frag_depth through oceanFragDepth/,
  });
});

test("M6. INERTNESS MUTANT: the height term dropped from the accumulation's recreate check fails N7's height-only resize with AssertionError", async () => {
  await assert.rejects(
    () =>
      assertDepthAccumulatesAcrossFrusta({
        transform: (file, text) => {
          if (!file.endsWith("WebGPUOceanDrawUniforms.ts")) {
            return text;
          }
          const from = "accumulation.height !== source.height ||";
          assert.equal(text.split(from).length, 2, `anchor once: ${from}`);
          return text.replace(from, "");
        },
      }),
    {
      code: "ERR_ASSERTION",
      message:
        /N7: a source of another height only gets a recreated accumulation/,
    },
  );
});
