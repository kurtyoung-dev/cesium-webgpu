// @purpose Exercise the public scene inputs through the aerial frame bridge and GPU uniform uploads.
// @status ACTIVE
// Test author: Fingon. No GPU or generated Cesium build is required.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { fileURLToPath } from "node:url";
import DynamicLighting from "../../../Source/Scene/DynamicAtmosphereLightingType.js";
import SceneMode from "../../../Source/Scene/SceneMode.js";
import { bundle } from "../../../../../Tools/visual-regression/lib/engine-stub-bundler.mjs";
import {
  evaluate,
  extractFunction,
  mat4,
  parseExpression,
  stripComments,
  tokenize,
  vec2,
  vec4,
} from "../../../../../Tools/visual-regression/lib/wgsl-mini-eval.mjs";

const engine = new URL("../../../Source/", import.meta.url);
const source = (rel) => readFileSync(new URL(rel, engine), "utf8");

function renderer(name, real = [], mutate) {
  const rel = `Renderer/WebGPU/${name}.ts`;
  return bundle({
    path: fileURLToPath(new URL(rel, engine)),
    source: source(rel),
    real,
    mutate,
    label: "disable observer sky",
  });
}

const { updateAerialPerspectiveFrameData } = await renderer(
  "WebGPUPostProcessFrameData",
  ["SceneMode", "DynamicAtmosphereLightingType", "WebGPULogDepth"],
);
const { AerialPerspectiveEffect } = await renderer(
  "WebGPUAerialPerspectiveEffect",
);
const near = 1,
  far = 2e6,
  aspect = 16 / 9;
const perspective = [
  aspect,
  0,
  0,
  0,
  0,
  1,
  0,
  0,
  0,
  0,
  0,
  1 / far - 1 / near,
  0,
  0,
  -1,
  1 / near,
];
const orthographic = [
  1000,
  0,
  0,
  0,
  0,
  1000,
  0,
  0,
  0,
  0,
  near - far,
  0,
  0,
  0,
  -near,
  1,
];
const identity = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
const height = 8500;
const ground = ecef(0);
const cameraPosition = ecef(height);

// WGS84 geodetic latitude 47 degrees, longitude -12 degrees, derived from
// the defining semimajor axis and inverse flattening. The geocentric altitude
// measured relative to the equatorial radius is negative at this station.
function ecef(h) {
  const lat = (47 * Math.PI) / 180,
    lon = (-12 * Math.PI) / 180;
  const f = 1 / 298.257223563,
    e2 = f * (2 - f);
  const n = 6378137 / Math.sqrt(1 - e2 * Math.sin(lat) ** 2);
  return {
    x: (n + h) * Math.cos(lat) * Math.cos(lon),
    y: (n + h) * Math.cos(lat) * Math.sin(lon),
    z: (n * (1 - e2) + h) * Math.sin(lat),
  };
}

function fixture(Effect = AerialPerspectiveEffect) {
  const effect = new Effect({ froxelMaxDistance: 256000 });
  const fragment = {},
    bake = {};
  const writes = new Map();
  // Substitute only the allocated buffers and GPU upload. Each snapshot owns
  // its bytes, even when a subsequent frame reuses the effect's scratch arrays.
  effect._uniforms = fragment;
  effect._froxelUniforms = bake;
  effect._device = {
    queue: {
      writeBuffer(buffer, offset, values) {
        assert.equal(offset, 0);
        writes.set(buffer, Float32Array.from(values));
      },
    },
  };
  const views = {
    transmittanceView: {},
    skyViewView: {},
    multipleScatterView: {},
  };
  const extended = {
    transmittanceWarpedView: {},
    multiScatterPsiView: {},
    hillaireStaticReady: true,
    hillaireSkyViewActive: true,
  };
  const scene = {
    mode: SceneMode.SCENE3D,
    camera: { positionCartographic: { height }, frustum: { near, far } },
    aerialPerspectiveFroxel: true,
    // A linear-HDR frame needs both switches (WebGPUPostProcessFrameData).
    highDynamicRange: true,
    unifiedLinearHdr: false,
    skyAtmosphere: {
      show: true,
      useScatteringLut: true,
      altitudeAwareSkyView: true,
      multipleScattering: true,
      dynamicLighting: DynamicLighting.SUNLIGHT,
    },
    context: {
      uniformState: {
        cameraPosition,
        inverseProjection: perspective,
        inverseView: identity,
      },
      performanceManager: {
        _atmosphereLutResources: views,
        getAtmosphereExtendedLUTViews: () => extended,
      },
    },
  };
  function update() {
    writes.clear();
    updateAerialPerspectiveFrameData(
      { aerialPerspectiveEffect: effect },
      scene,
    );
    assert.equal(writes.size, 2);
    return { fragment: writes.get(fragment), bake: writes.get(bake) };
  }
  return { scene, extended, views, update };
}

import { readEngineShader } from "../../../../../Tools/visual-regression/lib/engine-shader-source.mjs";
const bakeShader = stripComments(
  readEngineShader("Shaders/WebGPU/Compute/AerialPerspectiveFroxel.wgsl"),
);
const fragmentShader = extractFunction(
  stripComments(
    readEngineShader("Shaders/WebGPU/PostProcess/AerialPerspective.wgsl"),
  ),
  "fragmentMain",
).body;

// Evaluate the shipped binding expressions. Require a unique, fully parsed
// expression so a changed shader cannot quietly run a fallback formula.
function binding(shader, name) {
  const pattern = new RegExp(`\\blet\\s+${name}\\s*=\\s*([^;]+);`, "g");
  const matches = [...shader.matchAll(pattern)];
  assert.equal(matches.length, 1, name);
  const tokens = tokenize(matches[0][1]);
  const { node, next } = parseExpression(tokens, 0);
  assert.equal(next, tokens.length, name);
  return (env) => evaluate(node, env);
}
const sliceCoord = binding(bakeShader, "wCoord");
const sliceDistance = binding(bakeShader, "sliceDist");
const bakeRange = binding(bakeShader, "maxDistance");
const bakeDim = Number(
  bakeShader.match(/\bconst\s+DIM:\s*u32\s*=\s*(\d+)u;/)[1],
);

function close(actual, expected, tolerance, label) {
  assert.ok(
    Math.abs(actual - expected) <= tolerance,
    `${label} was ${actual}, expected ${expected} ± ${tolerance}`,
  );
}

function checkObserver({ fragment, bake }, expectedMode) {
  assert.equal(
    fragment[80],
    expectedMode,
    "observer endpoint mode in the fragment buffer",
  );
  assert.equal(bake[63], 1, "Hillaire tables ready in the bake buffer");
  assert.equal(
    bake[83],
    expectedMode === 5 ? 1 : 0,
    "bake and composite agree on HDR",
  );
  const radius = Math.hypot(
    cameraPosition.x,
    cameraPosition.y,
    cameraPosition.z,
  );
  assert.ok(
    radius < 6378137,
    "fixture must expose an equatorial-radius subtraction",
  );
  close(radius - fragment[3], height, 0.5, "observer altitude in metres");
  assert.equal(
    bake[3],
    fragment[3],
    "both passes must share the same inner radius",
  );
  const maxDistance = bakeRange({
    u: { params1: vec4(...bake.slice(20, 24)) },
  });
  assert.equal(
    fragment[81],
    maxDistance,
    "bake and composite must address the same volume",
  );
  const wCoord = sliceCoord({ z: bakeDim - 1, DIM: bakeDim });
  const lastMetres = sliceDistance({ maxDistance, wCoord });
  const localSurfaceRadius = Math.hypot(ground.x, ground.y, ground.z);
  const tangentMetres = Math.sqrt(height * (2 * localSurfaceRadius + height));
  close(lastMetres, tangentMetres, 1, "distance stored at last texel centre");
}

test("solar observer horizon reaches the final stored slice at midlatitude in SDR and HDR", () => {
  const f = fixture();
  checkObserver(f.update(), 4);
  f.scene.unifiedLinearHdr = true;
  checkObserver(f.update(), 5);
});

test("changing lighting, projection or LUT readiness withdraws the observer endpoint", () => {
  for (const [label, change, sdrMode] of [
    [
      "multiple scattering disabled",
      (f) => {
        f.scene.skyAtmosphere.multipleScattering = false;
      },
      2,
    ],
    [
      "no dynamic lighting",
      (f) => {
        f.scene.skyAtmosphere.dynamicLighting = DynamicLighting.NONE;
      },
      2,
    ],
    [
      "orthographic",
      (f) => {
        f.scene.context.uniformState.inverseProjection = orthographic;
      },
      2,
    ],
    [
      "no sky view",
      (f) => {
        f.views.skyViewView = null;
      },
      2,
    ],
    [
      "ground observer only",
      (f) => {
        f.scene.skyAtmosphere.altitudeAwareSkyView = false;
      },
      2,
    ],
    [
      "sky hidden",
      (f) => {
        f.scene.skyAtmosphere.show = false;
      },
      2,
    ],
    [
      "static tables unready",
      (f) => {
        f.extended.hillaireStaticReady = false;
      },
      1,
    ],
    [
      "sky table inactive",
      (f) => {
        f.extended.hillaireSkyViewActive = false;
      },
      1,
    ],
    [
      "no warped transmittance",
      (f) => {
        f.extended.transmittanceWarpedView = null;
      },
      1,
    ],
    [
      "no multiple scattering",
      (f) => {
        f.extended.multiScatterPsiView = null;
      },
      1,
    ],
  ]) {
    const f = fixture();
    checkObserver(f.update(), 4);
    change(f);
    for (const hdr of [false, true]) {
      f.scene.unifiedLinearHdr = hdr;
      const { fragment, bake } = f.update();
      const expected = sdrMode === 2 && hdr ? 3 : sdrMode;
      assert.equal(fragment[80], expected, label);
      assert.equal(bake[63], sdrMode === 2 ? 1 : 0, label);
      assert.equal(bake[22], 256000, label);
      assert.equal(fragment[81], bake[22], label);
    }
  }
});

test("off-axis forward depth selects the correct slice in perspective and orthographic views", () => {
  const fragmentLets = [
    "ndc",
    "nearClipZ",
    "eyeH",
    "eyeDir",
    "slant",
    "eyeDistance",
    "maxDistanceF",
    "wCoord",
  ].map((name) => [name, binding(fragmentShader, name)]);
  const f = fixture();
  for (const projection of [perspective, orthographic]) {
    f.scene.context.uniformState.inverseProjection = projection;
    const { fragment } = f.update();
    const uniforms = {
      inverseProjection: mat4(Array.from(fragment.slice(24, 40))),
      froxelParams: vec4(...fragment.slice(80, 84)),
    };
    for (const [u, v] of [
      [0.5, 0.5],
      [0.75, 0.25],
    ]) {
      const axis = 100000;
      const env = {
        uniforms,
        uv: vec2(u, v),
        isReverseZProj: false,
        rawEyeDistance: axis,
      };
      for (const [name, run] of fragmentLets) {
        env[name] = run(env);
      }
      const expected =
        projection === perspective
          ? Math.hypot((2 * u - 1) * aspect * axis, (1 - 2 * v) * axis, axis)
          : axis;
      close(
        env.wCoord ** 2 * fragment[81],
        expected,
        0.02,
        "distance addressed in metres",
      );
    }
  }
});

test("orbital aerial slices span the visible air and invert at their texel centres", () => {
  const remaining = binding(bakeShader, "remaining");
  const metres = binding(bakeShader, "orbitalDistance");
  const fraction = binding(fragmentShader, "remainingFraction");
  const coordinate = binding(fragmentShader, "orbitalW");
  assert.match(bakeShader, /distanceAlongRay\s*=\s*orbitalDistance\s*;/);
  assert.match(bakeShader, /segEnd\s*=\s*min\(distanceAlongRay,\s*shellEnd\)/);
  assert.match(bakeShader, /prevSliceDist\s*=\s*distanceAlongRay\s*;/);
  assert.match(fragmentShader, /sampleW\s*=\s*orbitalW\s*;/);
  assert.match(
    fragmentShader,
    /froxelTex,\s*texSampler,\s*vec3<f32>\(uv\.x,\s*uv\.y,\s*sampleW\)/,
  );

  const thickness = 111000;
  for (const altitude of [111200, 320000, 1400000, 2800000, 3600000]) {
    const shellStart = altitude - thickness;
    const shellEnd = altitude;
    let previous = shellStart;
    let column = 0;
    for (let z = 0; z < bakeDim; z++) {
      const eyeDistance = metres({
        shellStart,
        shellEnd,
        remaining: remaining({ z, DIM: bakeDim }),
      });
      assert.ok(eyeDistance >= previous && eyeDistance <= shellEnd);
      const remainingFraction = fraction({ shellEnd, shellStart, eyeDistance });
      const w = coordinate({ slices: bakeDim, remainingFraction });
      close(w * bakeDim - 0.5, z, 1e-5, "orbit slice round trip");
      const step = (eyeDistance - previous) / 2;
      for (const offset of [0.5, 1.5]) {
        column += step * Math.exp((previous + step * offset - altitude) / 8000);
      }
      previous = eyeDistance;
    }
    close(previous, altitude, 1e-6, "column reaches the ground");
    close(
      column,
      8000 * (1 - Math.exp(-thickness / 8000)),
      16,
      "vertical Rayleigh column",
    );
  }
});

test("the upper atmosphere converges to the orbital grid before the observer lookup ends", () => {
  const weight = binding(bakeShader, "orbitWeight");
  const display = binding(fragmentShader, "orbitWeight");
  const metres = binding(bakeShader, "transitionDistance");
  const transition = extractFunction(
    stripComments(
      readEngineShader("Shaders/WebGPU/PostProcess/AerialPerspective.wgsl"),
    ),
    "transitionW",
  ).body;
  const inverse = [
    "halfSlice",
    "span",
    "nearRange",
    "farRange",
    "quadratic",
    "linearHalf",
    "offset",
    "depthFraction",
    "depthW",
  ].map((name) => [name, binding(transition, name)]);
  const coord = binding(fragmentShader, "remainingFraction");
  assert.match(fragmentShader, /sampleW\s*=\s*transitionW\(/);
  assert.match(fragmentShader, /endW\s*=\s*transitionW\(/);
  assert.match(bakeShader, /distanceAlongRay\s*=\s*transitionDistance\s*;/);
  assert.match(fragmentShader, /observerAir,\s*ap\.rgb,\s*orbitWeight/);
  assert.match(fragmentShader, /observerAir,\s*orbitalAir,\s*orbitWeight/);
  for (const h of [
    0, 7000, 25000, 32000, 40000, 55000, 64000, 79000, 90000, 110999, 111000,
    111001,
  ]) {
    const inputs = {
      camR: 6378137 + h,
      innerRadius: 6378137,
      thickness: 111000,
      scaleHeight: 8000,
    };
    const orbitWeight = weight(inputs);
    assert.equal(display(inputs), orbitWeight);
    if (h <= 32000 || h >= 90000) {
      assert.equal(orbitWeight, h <= 32000 ? 0 : 1);
      if (h >= 90000) {
        const rest = coord({
          shellEnd: h,
          shellStart: Math.max(h - 111000, 0),
          eyeDistance: h,
        });
        assert.equal(rest, 0);
      }
      continue;
    }
    assert.ok(orbitWeight > 0 && orbitWeight < 1);
    const slices = bakeDim;
    for (const shellEnd of [h, 4 * h, 1100000]) {
      const maxDistanceF = 1231000;
      let last = -1;
      for (let z = 0; z < slices; z++) {
        const sliceDist = maxDistanceF * ((z + 0.5) / slices) ** 2;
        const orbitalDistance = shellEnd * (1 - (1 - z / (slices - 1)) ** 2);
        const eyeDistance = metres({ sliceDist, orbitalDistance, orbitWeight });
        assert.ok(eyeDistance > last);
        last = eyeDistance;
        const env = {
          orbitWeight,
          maxDistanceF,
          slices,
          shellEnd,
          distance: eyeDistance,
        };
        for (const [name, run] of inverse) {
          env[name] = run(env);
        }
        close(env.depthW * slices - 0.5, z, 0.001, "mixed depth round trip");
      }
    }
  }
});

test("forcing the observer endpoint off defeats the numerical observer check", async () => {
  const { AerialPerspectiveEffect: Inert } = await renderer(
    "WebGPUAerialPerspectiveEffect",
    [],
    (text) =>
      text.replace("const useObserverSky =", "const useObserverSky = false &&"),
  );
  assert.throws(
    () => checkObserver(fixture(Inert).update(), 4),
    /observer endpoint mode in the fragment buffer/,
  );
});

test("the shared sky view follows its last dispatched writer across mode changes", async () => {
  const {
    dispatchAtmosphereExtendedLUT,
    dispatchAtmosphereHillaireLUT,
    ensureAtmosphereLUTResources,
  } = await renderer("WebGPUAtmosphereLUT", [
    // The Hillaire module imports its texture helper back from the LUT host.
    "WebGPUAtmosphereLUT",
    "WebGPUAtmosphereHillaireLUT",
    "WebGPUBindGroupLayoutHelpers",
    "WebGPUDeviceInvalidationBus",
    "WebGPUSkyLutDirection",
  ]);
  globalThis.GPUTextureUsage ??= {
    TEXTURE_BINDING: 4,
    STORAGE_BINDING: 8,
    COPY_SRC: 1,
  };
  globalThis.GPUBufferUsage ??= { UNIFORM: 64, COPY_DST: 8 };
  const device = {
    createTexture: ({ label }) => ({ createView: () => ({ label }) }),
    createBuffer: (options) => options,
    createBindGroup: (options) => options,
    createBindGroupLayout: (options) => options,
    createSampler: (options) => options,
    queue: { writeBuffer() {} },
  };
  const pending = new Set();
  const skyWrites = [];
  const host = {
    _context: { supportsComputeShaders: true },
    _atmosphereLutResources: null,
    dispatchComputeIfReady(...args) {
      if (pending.has(args[6])) {
        return false;
      }
      this.dispatchCompute(...args);
      return true;
    },
    dispatchCompute(...args) {
      const groups = args[2];
      const entryPoint = args[6];
      if (
        entryPoint !== "computeSkyView" &&
        entryPoint !== "computeSkyViewHillaire"
      ) {
        return;
      }
      const entries = groups.flatMap((group) => group.bindGroup.entries);
      skyWrites.push({
        entryPoint,
        view: entries.find((entry) => entry.binding === 6).resource,
      });
    },
    getAtmosphereExtendedLUTViews() {
      return this._atmosphereLutResources;
    },
  };
  const { skyViewView } = ensureAtmosphereLUTResources(host, device);
  const lut = host._atmosphereLutResources;
  const f = fixture();
  f.scene.context.performanceManager = host;
  const encoder = {};
  const params = {
    innerRadius: 6378137,
    outerRadius: 6489137,
    observerAltitude: height,
    rayleighScaleHeight: 8500,
    mieScaleHeight: 1200,
    mieAnisotropy: 0.758,
    intensity: 50,
    rayleighCoefficient: [5.5e-6, 13e-6, 22.4e-6],
    mieCoefficient: [21e-6, 21e-6, 21e-6],
    sunDirection: [0, 0, 1],
  };
  const hillaire = () =>
    dispatchAtmosphereHillaireLUT(host, encoder, device, params);
  const legacy = () => dispatchAtmosphereExtendedLUT(host, encoder, device);
  assert.equal(hillaire(), true);
  checkObserver(f.update(), 4);

  pending.add("computeSkyView");
  assert.equal(legacy(), false);
  assert.equal(skyWrites.length, 1);
  checkObserver(f.update(), 4);

  // An unrelated pending pipeline makes the combined call return false even
  // though the legacy sky-view dispatch has overwritten the shared texture.
  pending.delete("computeSkyView");
  pending.add("computeIrradiance");
  assert.equal(legacy(), false);
  assert.equal(lut.hillaireSkyViewActive, false);
  assert.equal(lut.hillaireStaticReady, true);
  assert.equal(f.update().fragment[80], 1);

  pending.clear();
  pending.add("computeSkyViewHillaire");
  assert.equal(hillaire(), false);
  assert.equal(skyWrites.length, 2);
  assert.equal(f.update().fragment[80], 1);
  pending.clear();
  assert.equal(hillaire(), true);
  checkObserver(f.update(), 4);

  // Synchronous hosts encode the pass before dispatchCompute returns.
  delete host.dispatchComputeIfReady;
  assert.equal(legacy(), true);
  assert.equal(f.update().fragment[80], 1);
  assert.equal(hillaire(), true);
  checkObserver(f.update(), 4);
  assert.deepEqual(
    skyWrites.map((write) => write.entryPoint),
    [
      "computeSkyViewHillaire",
      "computeSkyView",
      "computeSkyViewHillaire",
      "computeSkyView",
      "computeSkyViewHillaire",
    ],
  );
  for (const write of skyWrites) {
    assert.equal(write.view, skyViewView);
  }
});
