/**
 * Far-cascade amortization switch for the WebGPU cascaded shadow maps.
 * @purpose Drives the real CSM cast pass and Scene.updateFrameState under fakes: with the switch off every cascade renders every frame, with it on cascades 2 and 3 follow their schedule only while this frame's box lies inside the kept one, a reused layer gets a receive matrix re-anchored on the current camera, and no pin outlives an off frame.
 * @status ACTIVE
 *
 * Pure Node (`node --test`), no build and no device. esbuild bundles the real
 * `WebGPUCSMCastPass.ts` with the real `WebGPUShadowCascadeAmortizer.ts`; every
 * other import is a small stub. `Scene.js` is bundled with every import stubbed
 * and its `updateFrameState` runs against a stub scene, so the test reads what
 * the method publishes on the frame state.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..", "..");
const ENGINE = path.join(root, "packages", "engine", "Source");
const CAST_PASS = path.join(
  ENGINE,
  "Renderer",
  "WebGPU",
  "WebGPUCSMCastPass.ts",
);
const SCENE = path.join(ENGINE, "Scene", "Scene.js");

// ─── bundling ────────────────────────────────────────────────────────────────

const AUTO_STUB_RUNTIME = `
export function autoStub() {
  const cache = new Map();
  const target = function () {};
  return new Proxy(target, {
    get(t, key) {
      if (key === Symbol.toPrimitive) return () => 0;
      if (key === Symbol.iterator) return function* () {};
      if (key === Symbol.hasInstance) return () => false;
      if (key === "then") return undefined;
      if (key === "prototype") return t.prototype;
      if (!cache.has(key)) cache.set(key, autoStub());
      return cache.get(key);
    },
    set(t, key, value) {
      cache.set(key, value);
      return true;
    },
    has(t, key) {
      return cache.has(key);
    },
    apply() {
      return autoStub();
    },
    construct() {
      return autoStub();
    },
  });
}
`;

// Stubs for the cast pass's imports. Only `applyCameraTranslationToVP` does
// arithmetic; the spec computes its own expected matrices independently.
const CAST_PASS_STUBS = {
  "@cesium/core": `
    export class Cartesian3 { constructor(x = 0, y = 0, z = 0) { this.x = x; this.y = y; this.z = z; } }
    export function defined(v) { return v !== undefined && v !== null; }
    export class EncodedCartesian3 {
      constructor() { this.high = new Cartesian3(); this.low = new Cartesian3(); }
      static fromCartesian(c, r) { r.high.x = c.x; r.high.y = c.y; r.high.z = c.z; r.low.x = 0; r.low.y = 0; r.low.z = 0; return r; }
    }`,
  "./WebGPUBuffer.js": `
    export default { createUniformBuffer(device, size, label) { return { buffer: { label, size } }; } };`,
  "./WebGPUGlobeSurfaceTileBuffers.js": `
    export function prepareTerrainShadowCastCommandUniforms() {}`,
  "./WebGPUShadowCastBindGroupCache.js": `
    export function getOrCreateShadowCastBindGroup() { return undefined; }`,
  "./WebGPUShadowCastTargetState.js": `
    export function shouldClearShadowCastTarget(state) { return state !== "empty"; }`,
  "./WebGPUShadowMapRenderer.js": `
    export function _getOrCreateCastPipeline() { return null; }
    export function _inferShadowLayoutKey() { return null; }
    export function getShadowCastCullMode() { return "none"; }
    export function getShadowCastStripIndexFormat() { return undefined; }
    export function getShadowCastTopology() { return "triangle-list"; }
    export function getShadowCastVariant() { return null; }`,
  "./WebGPUCSMRenderer.js": `
    export const CSM_CAST_UBO_SIZE = 128;
    export const BASE_MIN_BIAS = 0.00005;
    export function applyCameraTranslationToVP(vp, camX, camY, camZ, result) {
      for (let i = 0; i < 12; i++) result[i] = vp[i];
      result[12] = vp[0] * camX + vp[4] * camY + vp[8] * camZ + vp[12];
      result[13] = vp[1] * camX + vp[5] * camY + vp[9] * camZ + vp[13];
      result[14] = vp[2] * camX + vp[6] * camY + vp[10] * camZ + vp[14];
      result[15] = vp[3] * camX + vp[7] * camY + vp[11] * camZ + vp[15];
      return result;
    }`,
};

// `Scene.js` keeps only `SceneMode` concrete; every other import is an
// auto-stub whose named exports are read from the importer's own imports.
const SCENE_STUBS = {
  "./SceneMode.js": `export default Object.freeze({ MORPHING: 0, COLUMBUS_VIEW: 1, SCENE2D: 2, SCENE3D: 3 });`,
};

// Named exports that keep their real meaning inside an auto-stub module; a
// stub `defined` would call every undefined value defined.
const CONCRETE_EXPORTS = {
  defined: "(value) => value !== undefined && value !== null",
};

function importedNames(importerSource, specifier) {
  const names = new Set();
  let hasDefault = false;
  const escaped = specifier.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp(
    `import\\s+([^;]*?)\\s+from\\s+["']${escaped}["']`,
    "g",
  );
  let m;
  while ((m = re.exec(importerSource)) !== null) {
    const clause = m[1].trim();
    const braced = clause.match(/\{([\s\S]*)\}/);
    const head = clause
      .replace(/\{[\s\S]*\}/, "")
      .replace(/,/g, " ")
      .trim();
    if (head && !head.startsWith("type ") && head !== "type") {
      hasDefault = true;
    }
    if (braced) {
      for (const part of braced[1].split(",")) {
        const p = part.trim().replace(/^type\s+/, "");
        if (!p) continue;
        const name = p.split(/\s+as\s+/)[0].trim();
        if (name === "default") hasDefault = true;
        else names.add(name);
      }
    }
  }
  return { names: [...names], hasDefault };
}

async function bundleEntry(entry, { stubs, keepReal = [], autoStubRest }) {
  const entrySource = readFileSync(entry, "utf8");
  const result = await build({
    entryPoints: [entry],
    bundle: true,
    platform: "node",
    format: "esm",
    write: false,
    logLevel: "silent",
    plugins: [
      {
        name: "csm-amortize-stubs",
        setup(api) {
          api.onResolve({ filter: /^auto-stub-runtime$/ }, () => ({
            path: "auto-stub-runtime",
            namespace: "stub",
          }));
          api.onResolve({ filter: /.*/ }, (args) => {
            if (args.kind === "entry-point") return undefined;
            if (args.namespace === "stub") return undefined;
            if (Object.hasOwn(stubs, args.path)) {
              return { path: args.path, namespace: "stub" };
            }
            const base = path.basename(args.path).replace(/\.(js|ts)$/, "");
            if (keepReal.includes(base)) {
              const tsPath = path.resolve(args.resolveDir, `${base}.ts`);
              return { path: tsPath };
            }
            if (autoStubRest) {
              return {
                path: args.path,
                namespace: "auto",
                pluginData: { importer: args.importer },
              };
            }
            throw new Error(`unexpected import ${args.path}`);
          });
          api.onLoad({ filter: /.*/, namespace: "stub" }, (args) => {
            if (args.path === "auto-stub-runtime") {
              return { contents: AUTO_STUB_RUNTIME, loader: "js" };
            }
            return { contents: stubs[args.path], loader: "js" };
          });
          api.onLoad({ filter: /.*/, namespace: "auto" }, (args) => {
            const importer = args.pluginData?.importer;
            const source =
              importer === entry ? entrySource : readFileSync(importer, "utf8");
            const { names, hasDefault } = importedNames(source, args.path);
            const lines = [`import { autoStub } from "auto-stub-runtime";`];
            if (hasDefault) lines.push("export default autoStub();");
            for (const n of names) {
              lines.push(
                Object.hasOwn(CONCRETE_EXPORTS, n)
                  ? `export const ${n} = ${CONCRETE_EXPORTS[n]};`
                  : `export const ${n} = autoStub();`,
              );
            }
            return { contents: lines.join("\n"), loader: "js" };
          });
        },
      },
    ],
  });
  const encoded = Buffer.from(result.outputFiles[0].text, "utf8").toString(
    "base64",
  );
  return import(`data:text/javascript;base64,${encoded}`);
}

const castPass = await bundleEntry(CAST_PASS, {
  stubs: CAST_PASS_STUBS,
  keepReal: ["WebGPUShadowCascadeAmortizer"],
  autoStubRest: false,
});
const sceneModule = await bundleEntry(SCENE, {
  stubs: SCENE_STUBS,
  autoStubRest: true,
});
const { autoStub } = await import(
  `data:text/javascript;base64,${Buffer.from(AUTO_STUB_RUNTIME).toString("base64")}`
);

// ─── fakes ───────────────────────────────────────────────────────────────────

const CASCADE_COUNT = 4;

// A world-space light VP that depends on the cascade index and a per-frame
// offset, so a re-fitted cascade differs from the one its layer was drawn
// with. Column-major, like the renderer's matrices.
function worldVP(ci, shift, shrink = 1) {
  const m = new Float32Array(16);
  const s = shrink / (100 * (ci + 1));
  m[0] = s;
  m[5] = s;
  m[10] = -s;
  m[15] = 1;
  m[12] = 0.25 * ci + shift;
  m[13] = -0.125 * ci + shift;
  m[14] = 0.5;
  return m;
}

// Independent reference: VP_world * T(camera), by full 4x4 multiplication.
function anchoredOn(vp, cam) {
  const t = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, cam.x, cam.y, cam.z, 1];
  const out = new Float32Array(16);
  for (let col = 0; col < 4; col++) {
    for (let row = 0; row < 4; row++) {
      let sum = 0;
      for (let k = 0; k < 4; k++) sum += vp[k * 4 + row] * t[col * 4 + k];
      out[col * 4 + row] = sum;
    }
  }
  return out;
}

function createHost() {
  const writes = [];
  const passes = [];
  const paramsBuffer = { label: "CSM_Params" };
  const host = {
    _device: {
      queue: {
        writeBuffer(buffer, offset, data, dataOffset, size) {
          const view =
            data instanceof ArrayBuffer
              ? new Float32Array(data, dataOffset ?? 0, (size ?? 0) / 4)
              : data;
          writes.push({ buffer, offset, data: Float32Array.from(view) });
        },
      },
    },
    enabled: true,
    _cascadeTexture: {},
    _cascadeViews: Array.from({ length: CASCADE_COUNT }, (_, i) => ({ i })),
    _cascadeCount: CASCADE_COUNT,
    _cascades: Array.from({ length: CASCADE_COUNT }, () => ({
      sphereRadius: 100,
      sphereCenter: [0, 0, 0],
      viewProjection: new Float32Array(16),
      viewProjectionRTE: new Float32Array(16),
    })),
    _castDispatches: 0,
    _shadowContentState: "uninitialized",
    _shadowContentFrame: undefined,
    _cascadeCastBuffers: null,
    _cascadeCastBufferData: null,
    _cascadeCastBindGroups: null,
    _terrainGlobalsUB: null,
    _terrainGlobalsData: new Float32Array(4),
    _sharedPipelineCache: null,
    _cascadeCullActive: [],
    _cascadeCullLastResults: [],
    _cascadeCullSoA: [],
    _cascadeCullFilterPool: [],
    _cascadeCullDispatches: 0,
    _cascadeCullLastInput: [],
    _cascadeCullLastFiltered: [],
    get cascadeParamsBuffer() {
      return paramsBuffer;
    },
  };
  const encoder = {
    beginRenderPass(desc) {
      passes.push(desc.label);
      return { end() {} };
    },
  };
  return { host, encoder, writes, passes, paramsBuffer };
}

// An orthographic light box around a sphere, built independently of the
// renderer: x and y span the sphere's radius, depth runs 0..1 from an eye 2r
// up the light to 3r down it. Float32 storage, as in the renderer.
const LIGHT = (() => {
  const l = [0.8, 0.1, 0.59];
  const n = Math.hypot(...l);
  return l.map((x) => x / n);
})();
function lightBoxVP(center, radius) {
  const f = LIGHT.map((x) => -x);
  const hint = [0, 1, 0];
  const cross = (a, b) => [
    a[1] * b[2] - a[2] * b[1],
    a[2] * b[0] - a[0] * b[2],
    a[0] * b[1] - a[1] * b[0],
  ];
  const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  let s = cross(f, hint);
  const sn = Math.hypot(...s);
  s = s.map((x) => x / sn);
  const u = cross(s, f);
  const eye = center.map((x, i) => x + LIGHT[i] * 2 * radius);
  const m = new Float32Array(16);
  for (let k = 0; k < 3; k++) {
    m[k * 4] = s[k] / radius;
    m[k * 4 + 1] = u[k] / radius;
    m[k * 4 + 2] = f[k] / (3 * radius);
  }
  m[12] = -dot(s, center) / radius;
  m[13] = -dot(u, center) / radius;
  m[14] = -dot(f, eye) / (3 * radius);
  m[15] = 1;
  return m;
}

// Mirrors what `WebGPUCSMRenderer.computeCascadeVPs` does before the cast
// pass: re-fit every cascade and upload this frame's RTE matrices. With
// `geometry`, cascade `ci` is a sphere of radius `radii[ci]` centred
// `ahead[ci]` metres north of the camera, so it moves with the camera.
function fitCascades(h, cam, shift, shrink, geometry) {
  for (let ci = 0; ci < CASCADE_COUNT; ci++) {
    const c = h.host._cascades[ci];
    if (geometry) {
      const center = [cam.x, cam.y, cam.z + geometry.ahead[ci]];
      c.viewProjection.set(lightBoxVP(center, geometry.radii[ci]));
      c.sphereCenter = center;
      c.sphereRadius = geometry.radii[ci];
    } else {
      c.viewProjection.set(worldVP(ci, shift, shrink));
    }
    c.viewProjectionRTE.set(anchoredOn(c.viewProjection, cam));
  }
}

function renderFrame(
  h,
  frame,
  {
    amortize,
    cam,
    shift = 0,
    shrink = 1,
    geometry,
    casters = 1,
    afterRender,
    commands: castCommands,
  },
) {
  fitCascades(h, cam, shift, shrink, geometry);
  h.passes.length = 0;
  h.writes.length = 0;
  const frameState = {
    mode: 3,
    frameNumber: frame,
    verticalExaggeration: 1,
    sunDirectionWC: { x: 0, y: 0, z: 1 },
  };
  if (amortize !== undefined) frameState.amortizeFarShadowCascades = amortize;
  if (afterRender !== undefined) frameState.afterRender = afterRender;
  const commands = castCommands ?? Array.from({ length: casters }, () => ({}));
  castPass.renderCSMCastPass(
    h.host,
    h.encoder,
    commands,
    cam,
    frameState,
    undefined,
  );
  const rendered = [];
  for (let ci = 0; ci < CASCADE_COUNT; ci++) {
    if (h.passes.includes(`CSM_Cascade_${ci}_CastPass`)) rendered.push(ci);
  }
  return rendered;
}

const CAM = { x: 6378137, y: 0, z: 0 };

// ─── A. the switch off: today's behaviour ───────────────────────────────────

for (const amortize of [undefined, false]) {
  test(`A. switch ${amortize === undefined ? "absent" : "false"}: every cascade renders every frame and the receive UBO is left alone`, () => {
    const h = createHost();
    for (let f = 10; f < 18; f++) {
      const rendered = renderFrame(h, f, { amortize, cam: CAM });
      assert.deepEqual(rendered, [0, 1, 2, 3], `frame ${f}`);
      assert.equal(
        h.writes.filter((w) => w.buffer === h.paramsBuffer).length,
        0,
        `frame ${f}: the cast pass must not touch the receive UBO`,
      );
    }
  });
}

// ─── B. the switch on: the amortized schedule ───────────────────────────────

test("B. switch on, still camera: cascades 0 and 1 every frame, cascade 2 every 2nd, cascade 3 every 4th", () => {
  const h = createHost();
  const schedule = [];
  for (let f = 100; f < 108; f++) {
    schedule.push(renderFrame(h, f, { amortize: true, cam: CAM }));
  }
  assert.deepEqual(schedule, [
    [0, 1, 2, 3],
    [0, 1],
    [0, 1, 2],
    [0, 1],
    [0, 1, 2, 3],
    [0, 1],
    [0, 1, 2],
    [0, 1],
  ]);
});

test("B2. switch on, camera jump over 25 m: the far cascades render at once", () => {
  const h = createHost();
  renderFrame(h, 200, { amortize: true, cam: CAM });
  const moved = { x: CAM.x, y: CAM.y + 500, z: CAM.z };
  assert.deepEqual(
    renderFrame(h, 201, { amortize: true, cam: moved }),
    [0, 1, 2, 3],
  );
});

// ─── C. a reused layer gets a coherent receive matrix ───────────────────────

test("C. switch on, slow camera: a skipped cascade's receive slot is its pinned world VP re-anchored on the current camera", () => {
  const h = createHost();
  renderFrame(h, 300, { amortize: true, cam: CAM, shift: 0 });
  const pinned2 = worldVP(2, 0);
  const pinned3 = worldVP(3, 0);
  const cam1 = { x: CAM.x + 3, y: CAM.y - 4, z: CAM.z + 2 };
  // This frame's boxes are re-fitted (shifted) but smaller, so they lie
  // inside the kept ones and the kept layers may serve.
  const rendered = renderFrame(h, 301, {
    amortize: true,
    cam: cam1,
    shift: 0.01,
    shrink: 1.1,
  });
  assert.deepEqual(rendered, [0, 1]);
  const slotWrites = h.writes.filter((w) => w.buffer === h.paramsBuffer);
  assert.deepEqual(
    slotWrites.map((w) => w.offset).sort((a, b) => a - b),
    [2 * 64, 3 * 64],
    "one receive write per reused cascade, at its own 64-byte VP slot",
  );
  for (const [ci, pinned] of [
    [2, pinned2],
    [3, pinned3],
  ]) {
    const w = slotWrites.find((x) => x.offset === ci * 64);
    const expected = anchoredOn(pinned, cam1);
    assert.equal(w.data.length, 16);
    for (let k = 0; k < 16; k++) {
      assert.ok(
        Math.abs(w.data[k] - expected[k]) <=
          1e-3 * Math.max(1, Math.abs(expected[k])),
        `cascade ${ci} element ${k}: ${w.data[k]} vs ${expected[k]}`,
      );
    }
    const current = h.host._cascades[ci].viewProjection;
    assert.notDeepEqual(
      Array.from(w.data),
      Array.from(anchoredOn(current, cam1)),
      `cascade ${ci}: the receive slot must not carry this frame's re-fitted VP`,
    );
    assert.deepEqual(
      Array.from(h.host._cascades[ci].viewProjectionRTE),
      Array.from(w.data),
      `cascade ${ci}: the CPU mirror matches the uploaded slot`,
    );
  }
});

// ─── D. a cleared layer is never reused ─────────────────────────────────────

test("D. switch on: after a no-caster clear the next caster frame renders every cascade", () => {
  const h = createHost();
  renderFrame(h, 400, { amortize: true, cam: CAM });
  const cleared = renderFrame(h, 401, { amortize: true, cam: CAM, casters: 0 });
  assert.deepEqual(cleared, []);
  assert.equal(
    h.passes.filter((l) => /clear-only/.test(l)).length,
    CASCADE_COUNT,
  );
  assert.deepEqual(
    renderFrame(h, 402, { amortize: true, cam: CAM }),
    [0, 1, 2, 3],
  );
});

// ─── F, G, H. a kept layer never leaves receivers outside its box ──────────

// Cascade spheres of a camera about 20 m above the ground: cascade 3 is 30 m
// across, as Edhellond measured at that height.
const SMALL = { radii: [3, 6, 15, 30], ahead: [4, 10, 25, 60] };
// Cascade spheres of a camera about 500 m up.
const LARGE = { radii: [60, 200, 700, 1916], ahead: [80, 300, 1000, 3000] };
const east = (cam, metres) => ({ x: cam.x, y: cam.y + metres, z: cam.z });

test("F. on, off, on: a pin taken before an off frame is never reused after it", () => {
  const h = createHost();
  const poseA = CAM;
  const poseB = east(CAM, 500);
  assert.deepEqual(
    renderFrame(h, 600, { amortize: true, cam: poseA, geometry: LARGE }),
    [0, 1, 2, 3],
  );
  // Off: every cascade is redrawn, here with pose B's boxes.
  assert.deepEqual(
    renderFrame(h, 601, { amortize: false, cam: poseB, geometry: LARGE }),
    [0, 1, 2, 3],
  );
  // On again at pose A: the layers hold pose B's depth, so pose A's old pins
  // must not bring them back.
  assert.deepEqual(
    renderFrame(h, 602, { amortize: true, cam: poseA, geometry: LARGE }),
    [0, 1, 2, 3],
  );
});

test("G. switch on, Earth-scale boxes: a still camera keeps the schedule, a small cascade moved under 25 m is redrawn every frame", () => {
  const still = createHost();
  const schedule = [];
  for (let f = 700; f < 705; f++) {
    schedule.push(
      renderFrame(still, f, { amortize: true, cam: CAM, geometry: SMALL }),
    );
  }
  assert.deepEqual(
    schedule,
    [
      [0, 1, 2, 3],
      [0, 1],
      [0, 1, 2],
      [0, 1],
      [0, 1, 2, 3],
    ],
    "identical Earth-scale boxes must pass the containment test exactly",
  );

  for (const step of [2, 4]) {
    const h = createHost();
    let cam = CAM;
    for (let f = 710; f < 718; f++) {
      assert.deepEqual(
        renderFrame(h, f, { amortize: true, cam, geometry: SMALL }),
        [0, 1, 2, 3],
        `${step} m a frame, frame ${f}: the moved far boxes leave the kept ones`,
      );
      cam = east(cam, step);
    }
  }
});

test("H. switch on: a refused skip re-pins, so returning to the old pose redraws", () => {
  const h = createHost();
  const poseA = CAM;
  const poseB = east(CAM, 3);
  renderFrame(h, 800, { amortize: true, cam: poseA, geometry: SMALL });
  assert.deepEqual(
    renderFrame(h, 801, { amortize: true, cam: poseB, geometry: SMALL }),
    [0, 1, 2, 3],
  );
  // The layers now hold pose B's depth; pose A's box is not inside pose B's.
  assert.deepEqual(
    renderFrame(h, 802, { amortize: true, cam: poseA, geometry: SMALL }),
    [0, 1, 2, 3],
  );
});

// ─── R. a page that renders only on request ─────────────────────────────────

// Runs the after-render callbacks one frame collected as `callAfterRenderFunctions`
// (Scene/SceneUtilities.js) does: every callback runs, and one that returns true
// asks for a render.
function asksForAnotherFrame(afterRender) {
  let asked = false;
  for (const callback of afterRender) {
    if (callback() === true) asked = true;
  }
  return asked;
}

// Request-render mode: the page asks for `firstFrame`, after a change to the
// casters; a later frame runs only when the previous one asked for it. Stops at
// rest or after `cap` frames.
function runRequestedFrames(h, firstFrame, opts, cap = 12) {
  const frames = [];
  let frame = firstFrame;
  let asked = true;
  while (asked && frames.length < cap) {
    const afterRender = [];
    frames.push(renderFrame(h, frame, { ...opts, afterRender }));
    asked = asksForAnotherFrame(afterRender);
    frame++;
  }
  return { frames, rested: !asked, lastFrame: frame - 1 };
}

// A continuous run whose camera drifts north under 25 m a frame, so cascade 3
// is redrawn when it is 30 m from its own pin while cascade 2, drawn later,
// is not: from then on cascade 2 is redrawn on even frames and cascade 3 on
// odd ones, and no frame of a still camera redraws both.
function driftOutOfPhase(h, opts) {
  const poses = [0, 10, 20, 30, 30, 30, 30, 30];
  const schedule = [];
  poses.forEach((north, i) => {
    schedule.push(
      renderFrame(h, 900 + i, {
        amortize: true,
        cam: { x: CAM.x, y: CAM.y + north, z: CAM.z },
        ...opts,
      }),
    );
  });
  return schedule;
}
const DRIFTED = { x: CAM.x, y: CAM.y + 30, z: CAM.z };
const OUT_OF_PHASE = [
  [0, 1, 2, 3],
  [0, 1],
  [0, 1, 2],
  [0, 1, 3],
  [0, 1, 2],
  [0, 1],
  [0, 1, 2],
  [0, 1, 3],
];

test("R1. request-render mode: after the page's one request the far layers are redrawn within three frames, then the scene rests", () => {
  const h = createHost();
  const first = runRequestedFrames(h, 1000, { amortize: true, cam: CAM });
  assert.equal(first.rested, true, "the first request comes to rest");
  // The page moves a caster and asks for one frame. Both far layers were
  // drawn before it, so both are kept on it.
  const appFrame = first.lastFrame + 1;
  const run = runRequestedFrames(h, appFrame, { amortize: true, cam: CAM });
  assert.deepEqual(run.frames[0], [0, 1], "the page's frame keeps both layers");
  assert.equal(run.rested, true, "a still scene comes to rest");
  assert.ok(
    run.frames.length <= 4,
    `rest within three frames of the page's, took ${run.frames.length - 1}`,
  );
  for (const ci of [2, 3]) {
    assert.ok(
      run.frames.some((rendered) => rendered.includes(ci)),
      `cascade ${ci} is redrawn after the page's change, before rest`,
    );
  }
  // Nothing has changed since; the next frame the page asks for is again
  // followed only by what the schedule owes.
  const again = runRequestedFrames(h, run.lastFrame + 1, {
    amortize: true,
    cam: CAM,
  });
  assert.equal(again.rested, true);
  assert.ok(again.frames.length <= 4);
});

test("R2. request-render mode with the far cascades out of phase: the far layers are redrawn and the scene still rests", () => {
  const h = createHost();
  assert.deepEqual(driftOutOfPhase(h), OUT_OF_PHASE, "the setup's schedule");
  // The page goes on demand, rests, then moves a caster and asks for a frame.
  const settle = runRequestedFrames(h, 910, { amortize: true, cam: DRIFTED });
  assert.equal(settle.rested, true, "the drifted scene comes to rest");
  const appFrame = settle.lastFrame + 1;
  const run = runRequestedFrames(h, appFrame, {
    amortize: true,
    cam: DRIFTED,
  });
  assert.equal(run.rested, true, "out of phase, a still scene still rests");
  assert.ok(
    run.frames.length <= 4,
    `rest within three frames of the page's, took ${run.frames.length - 1}`,
  );
  for (const ci of [2, 3]) {
    assert.ok(
      run.frames.some((rendered) => rendered.includes(ci)),
      `cascade ${ci} is redrawn after the page's change, before rest`,
    );
  }
});

// One caster: a command with a bounding sphere north of the camera.
const caster = (north) => [
  {
    boundingVolume: {
      center: { x: CAM.x, y: CAM.y + 30, z: CAM.z + north },
      radius: 5,
    },
  },
];

test("R5. request-render mode: a caster the page moves again during the requested frames is redrawn before the scene rests", () => {
  const h = createHost();
  assert.deepEqual(driftOutOfPhase(h), OUT_OF_PHASE, "the setup's schedule");
  // Continuous frames 908 and 909, then the page renders on demand.
  for (const f of [908, 909]) {
    renderFrame(h, f, { amortize: true, cam: DRIFTED, commands: caster(0) });
  }
  // Frame 910 is the page's: cascade 2 is redrawn, cascade 3 (drawn at 907)
  // is kept, so the pass asks for frame 911.
  const first = [];
  assert.deepEqual(
    renderFrame(h, 910, {
      amortize: true,
      cam: DRIFTED,
      commands: caster(0),
      afterRender: first,
    }),
    [0, 1, 2],
  );
  assert.equal(asksForAnotherFrame(first), true, "frame 911 is asked for");
  // Before frame 911 the page moves the caster (and asks for a frame too).
  // Frame 911 redraws cascade 3 and keeps cascade 2, drawn at 910 with the
  // caster where it was; that layer must be redrawn before the scene rests.
  const frames = [];
  let frame = 911;
  let asked = true;
  while (asked && frames.length < 12) {
    const afterRender = [];
    frames.push(
      renderFrame(h, frame, {
        amortize: true,
        cam: DRIFTED,
        commands: caster(40),
        afterRender,
      }),
    );
    asked = asksForAnotherFrame(afterRender);
    frame++;
  }
  assert.deepEqual(frames[0], [0, 1, 3], "frame 911 keeps cascade 2");
  assert.equal(asked, false, "the scene comes to rest");
  assert.ok(
    frames.length <= 4,
    `rest within three frames, took ${frames.length}`,
  );
  for (const ci of [2, 3]) {
    assert.ok(
      frames.some((rendered) => rendered.includes(ci)),
      `cascade ${ci} is redrawn after the caster moved, before rest`,
    );
  }
});

// Request-render mode after one request from the page: every frame rendered
// moves the caster `step` metres north, as a caster driven by the clock moves
// on each frame the scene renders, and the page asks for nothing more. Stops
// at rest or after `cap` frames.
function runMovingCaster(h, firstFrame, step, cap = 200) {
  const frames = [];
  let frame = firstFrame;
  let north = 0;
  let asked = true;
  while (asked && frames.length < cap) {
    north += step;
    const afterRender = [];
    frames.push(
      renderFrame(h, frame, {
        amortize: true,
        cam: DRIFTED,
        commands: caster(north),
        afterRender,
      }),
    );
    asked = asksForAnotherFrame(afterRender);
    frame++;
  }
  return { frames, rested: !asked };
}

test("R6. request-render mode: a caster that moves on every rendered frame, with the far cascades out of phase, still lets the scene rest", () => {
  const h = createHost();
  assert.deepEqual(driftOutOfPhase(h), OUT_OF_PHASE, "the setup's schedule");
  const settle = runRequestedFrames(h, 910, {
    amortize: true,
    cam: DRIFTED,
    commands: caster(0),
  });
  assert.equal(settle.rested, true, "the still scene comes to rest");
  const run = runMovingCaster(h, settle.lastFrame + 1, 0.5);
  assert.ok(
    run.frames.some((rendered) => !rendered.includes(2)) &&
      run.frames.some((rendered) => !rendered.includes(3)),
    "the run must keep each far layer on some frame, or it proves nothing",
  );
  assert.equal(
    run.rested,
    true,
    `the scene comes to rest; ${run.frames.length} frames rendered`,
  );
  assert.ok(
    run.frames.length <= 7,
    `at most six frames after the page's, took ${run.frames.length - 1}`,
  );
  for (const ci of [2, 3]) {
    assert.ok(
      run.frames.some((rendered) => rendered.includes(ci)),
      `cascade ${ci} is redrawn after the page's frame, before rest`,
    );
  }
});

// One caster whose bounds reads are counted.
function countedCaster(counter, north = 0) {
  const volume = {
    center: { x: CAM.x, y: CAM.y + 30, z: CAM.z + north },
    radius: 5,
  };
  return [
    {
      get boundingVolume() {
        counter.reads++;
        return volume;
      },
    },
  ];
}

// In the fake host nothing but the casters' signature reads a command's bounds,
// so the read count is the number of signatures taken.
test("R7. the casters' signature is read once on a frame the amortizer asked for or asks from, and not on another view's call, a frame that asks for nothing, or with the switch off", () => {
  const counter = { reads: 0 };
  const commands = countedCaster(counter);
  const frameReads = (h, frame, opts) => {
    counter.reads = 0;
    const afterRender = [];
    renderFrame(h, frame, { cam: CAM, commands, afterRender, ...opts });
    return { reads: counter.reads, asked: asksForAnotherFrame(afterRender) };
  };
  const off = createHost();
  for (let f = 5000; f < 5004; f++) {
    assert.deepEqual(
      frameReads(off, f, { amortize: false }),
      { reads: 0, asked: false },
      `switch off, frame ${f}`,
    );
  }
  const h = createHost();
  assert.deepEqual(
    frameReads(h, 6000, { amortize: true }),
    { reads: 0, asked: false },
    "the first frame draws every layer and asks for nothing",
  );
  assert.deepEqual(
    frameReads(h, 6001, { amortize: true }),
    { reads: 1, asked: true },
    "the page's frame keeps the far layers and asks for the next frame",
  );
  assert.equal(
    frameReads(h, 6001, { amortize: true }).reads,
    0,
    "another view's call in the same frame",
  );
  let frame = 6002;
  let asked = true;
  while (asked && frame < 6020) {
    const result = frameReads(h, frame, { amortize: true });
    assert.equal(result.reads, 1, `the requested frame ${frame}`);
    asked = result.asked;
    frame++;
  }
  assert.equal(asked, false, "the still scene comes to rest");
  let cam = CAM;
  for (let f = frame + 5; f < frame + 9; f++) {
    cam = east(cam, 100);
    assert.deepEqual(
      frameReads(h, f, { amortize: true, cam }),
      { reads: 0, asked: false },
      `a moving camera redraws every layer, frame ${f}`,
    );
  }
});

test("R3. continuous rendering: the frame request changes no cascade decision and no receive write", () => {
  const run = (withAfterRender) => {
    const h = createHost();
    const asked = [];
    const record = [];
    const poses = [0, 10, 20, 30, 30, 30, 30, 30, 30, 30, 600, 600, 600];
    poses.forEach((north, i) => {
      const afterRender = withAfterRender ? [] : undefined;
      const rendered = renderFrame(h, 950 + i, {
        amortize: true,
        cam: { x: CAM.x, y: CAM.y + north, z: CAM.z },
        afterRender,
      });
      record.push({
        rendered,
        writes: h.writes
          .filter((w) => w.buffer === h.paramsBuffer)
          .map((w) => [w.offset, Array.from(w.data)]),
      });
      if (afterRender) asked.push(asksForAnotherFrame(afterRender));
    });
    return { record, asked };
  };
  const plain = run(false);
  const requesting = run(true);
  assert.ok(
    requesting.asked.some(Boolean),
    "the run must include frames that ask for another, or it proves nothing",
  );
  assert.deepEqual(requesting.record, plain.record);
});

test("R4. the switch off, or no far layer kept: no frame is asked for", () => {
  const off = createHost();
  for (let f = 1100; f < 1106; f++) {
    const afterRender = [];
    renderFrame(off, f, { amortize: false, cam: CAM, afterRender });
    assert.deepEqual(afterRender, [], `switch off, frame ${f}`);
  }
  const moving = createHost();
  let cam = CAM;
  for (let f = 1110; f < 1116; f++) {
    const afterRender = [];
    assert.deepEqual(
      renderFrame(moving, f, { amortize: true, cam, afterRender }),
      [0, 1, 2, 3],
    );
    assert.deepEqual(afterRender, [], `every far layer redrawn, frame ${f}`);
    cam = east(cam, 100);
  }
});

// ─── E. Scene publishes the switch on the frame state ───────────────────────

function runUpdateFrameState({ useCSM, amortize, mode }) {
  const scene = autoStub();
  const frameState = autoStub();
  scene._frameState = frameState;
  scene._mode = mode;
  scene.useCascadedShadowMaps = useCSM;
  if (amortize !== undefined) {
    scene.cascadedShadowMapAmortizeFarCascades = amortize;
  }
  const Scene = sceneModule.default;
  Scene.prototype.updateFrameState.call(scene);
  return frameState;
}

test("E. Scene.updateFrameState publishes the switch only with an active 3D CSM frame", () => {
  const Scene = sceneModule.default;
  assert.equal(typeof Scene.prototype.updateFrameState, "function");
  const cases = [
    [{ useCSM: true, amortize: true, mode: 3 }, true],
    [{ useCSM: true, amortize: false, mode: 3 }, false],
    [{ useCSM: true, amortize: undefined, mode: 3 }, false],
    [{ useCSM: false, amortize: true, mode: 3 }, false],
    [{ useCSM: true, amortize: true, mode: 2 }, false],
  ];
  for (const [input, expected] of cases) {
    const fs = runUpdateFrameState(input);
    assert.equal(fs.useCascadedShadowMaps, input.useCSM && input.mode === 3);
    assert.equal(
      fs.amortizeFarShadowCascades,
      expected,
      `published value for ${JSON.stringify(input)}`,
    );
  }
});
