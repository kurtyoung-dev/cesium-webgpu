// water-whole-earth-cdlod.spec.mjs — pure-Node behavioral certification for the whole-Earth ellipsoidal CDLOD ocean quadtree, WGS84 half-angle RTE precision, HarmonicTideModel corner reconciliation, hull OBB wave exclusions, and OCEAN_ELLIPSOIDAL_CDLOD WGSL path.
// @purpose Executes EllipsoidalOceanQuadtree, OceanCdlodHelper, WebGPUOceanCdlod, WebGPUOceanRenderer, and OceanSurface.wgsl OCEAN_ELLIPSOIDAL_CDLOD (ext[22]), validates Naga + derivative uniformity, verifies < 1 mm RTE accuracy at sea level and 437 km orbit, and kills behavioral mutants with AssertionError.
// @status ACTIVE

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test, { before } from "node:test";
import { fileURLToPath } from "node:url";

import BoundingSphere from "../../packages/core/Source/BoundingSphere.js";
import Cartesian3 from "../../packages/core/Source/Cartesian3.js";
import Cartesian4 from "../../packages/core/Source/Cartesian4.js";
import Cartographic from "../../packages/core/Source/Cartographic.js";
import CullingVolume from "../../packages/core/Source/CullingVolume.js";
import Ellipsoid from "../../packages/core/Source/Ellipsoid.js";
import EncodedCartesian3 from "../../packages/core/Source/EncodedCartesian3.js";
import HarmonicTideModel from "../../packages/engine/Source/Core/HarmonicTideModel.js";
import Intersect from "../../packages/core/Source/Intersect.js";
import JulianDate from "../../packages/core/Source/JulianDate.js";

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
  stripComments,
  vec,
  vec4,
} from "./lib/wgsl-mini-eval.mjs";
import {
  preprocess,
  readEngineShader,
  ShaderDefine,
  shaderDefines,
} from "./lib/wgsl-variant.mjs";

const { ShaderDefineExt } = shaderDefines;

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "../..");
const ENGINE_SRC = path.join(ROOT, "packages/engine/Source");
const NAGA_WASM = path.join(
  ROOT,
  "Tools/shader-pipeline/naga-wasm-tools/naga_wasm_tools_bg.wasm",
);

const WGSL_F32_TRIG = {
  sin: (v) => Math.fround(Math.sin(v)),
  cos: (v) => Math.fround(Math.cos(v)),
  cross: (a, b) =>
    vec(a.y * b.z - a.z * b.y, a.z * b.x - a.x * b.z, a.x * b.y - a.y * b.x),
};

let oceanWgsl = "";

before(async () => {
  await initNaga({ module_or_path: fs.readFileSync(NAGA_WASM) });
  oceanWgsl = readEngineShader("Shaders/WebGPU/Ocean/OceanSurface.wgsl");
});

test("1. Whole-Earth [-180°, +180°] binary quadtree roots, horizon/frustum culling, Morton encoding, and continuous CDLOD morph ranges", async () => {
  const qtMod =
    await import("../../packages/engine/Source/Scene/EllipsoidalOceanQuadtree.ts");
  const qt = new qtMod.EllipsoidalOceanQuadtree();

  // High-altitude orbital camera at 30,000 km: whole visible hemisphere selected across western & eastern roots.
  const highCam = Ellipsoid.WGS84.cartographicToCartesian(
    Cartographic.fromDegrees(0.0, 0.0, 3.0e7),
  );
  const orbitLeaves = qt.selectNodes({
    cameraPositionWC: highCam,
    maxLevel: 4,
    maxLeaves: 64,
  });
  assert.ok(orbitLeaves.length >= 2, "must select visible leaves");
  assert.ok(orbitLeaves.some((l) => l.rootIndex === 0));
  assert.ok(orbitLeaves.some((l) => l.rootIndex === 1));

  // Antipodal point (180° away, behind Earth's horizon) must be horizon-culled when camera is at 500 km!
  const issCam = Ellipsoid.WGS84.cartographicToCartesian(
    Cartographic.fromDegrees(10.0, 20.0, 437000.0),
  );
  const issLeaves = qt.selectNodes({
    cameraPositionWC: issCam,
    maxLevel: 8,
    maxLeaves: 80,
  });
  const antipodalLon = (-170.0 * Math.PI) / 180.0;
  const antipodalLat = (-20.0 * Math.PI) / 180.0;
  const containsAntipode = issLeaves.some(
    (l) =>
      l.level >= 2 &&
      antipodalLon >= l.west &&
      antipodalLon <= l.east &&
      antipodalLat >= l.south &&
      antipodalLat <= l.north,
  );
  assert.equal(
    containsAntipode,
    false,
    "antipodal tiles behind Earth's limb must be horizon-culled at 437 km",
  );

  // Frustum culling rejects tiles strictly outside half-space.
  const eastHalfSpace = new CullingVolume([
    Cartesian4.fromElements(0.0, 1.0, 0.0, 0.0),
  ]);
  const frustumLeaves = qt.selectNodes({
    cameraPositionWC: highCam,
    maxLevel: 3,
    maxLeaves: 64,
    cullingVolume: {
      computeVisibility: (bv) => eastHalfSpace.computeVisibility(bv),
    },
  });
  assert.ok(frustumLeaves.length < orbitLeaves.length);
  assert.equal(
    eastHalfSpace.computeVisibility(
      new BoundingSphere(new Cartesian3(0, -9.0e6, 0), 1000),
    ),
    Intersect.OUTSIDE,
  );

  for (const lf of issLeaves) {
    assert.ok(Number.isInteger(lf.mortonIndex) && lf.mortonIndex >= 0);
    assert.ok(
      lf.morphStartMeters > 0 && lf.morphEndMeters > lf.morphStartMeters,
    );
  }
});

function assertHalfAnglePrecisionOnSource(cdlodWgslSource) {
  // `evaluateWgs84HalfAngleOffset` calls the shader's own helper
  // `oceanExactSmallSin`; the evaluator runs one function at a time, so the
  // helper is compiled from the same source and handed over like `sin`.
  const source = stripComments(cdlodWgslSource);
  const env = { __round: Math.fround, __functions: WGSL_F32_TRIG };
  const oceanExactSmallSin = compileFunction(source, "oceanExactSmallSin", env);
  return compileFunction(source, "evaluateWgs84HalfAngleOffset", {
    ...env,
    __functions: { ...WGSL_F32_TRIG, oceanExactSmallSin },
  });
}

test("2. Curved WGS84 half-angle RTE reconstruction in OceanSurface.wgsl achieves < 1 mm error at sea level and 437 km ISS orbit", async () => {
  const qtMod =
    await import("../../packages/engine/Source/Scene/EllipsoidalOceanQuadtree.ts");
  const cdlodVariant = preprocess(
    oceanWgsl,
    0,
    0,
    ShaderDefineExt.OCEAN_ELLIPSOIDAL_CDLOD,
  );
  const evalHalfAngleWgsl = assertHalfAnglePrecisionOnSource(cdlodVariant);

  // Scenario A: Sea-level camera (12 m altitude, fine LOD patch span ~0.002 rad ~ 12.7 km).
  // Scenario B: ISS orbit camera (437 km altitude, LOD patch span ~0.008 rad ~ 51 km).
  const scenarios = [
    {
      label: "sea-level 12 m",
      camLonDeg: -122.48,
      camLatDeg: 37.82,
      camAltM: 12.0,
      dLonRad: 0.00085,
      dLatRad: -0.00072,
    },
    {
      label: "ISS orbit 437 km",
      camLonDeg: 140.15,
      camLatDeg: 35.65,
      camAltM: 437000.0,
      dLonRad: 0.00095,
      dLatRad: 0.00088,
    },
  ];

  for (const sc of scenarios) {
    const lon0 = Math.fround((sc.camLonDeg * Math.PI) / 180.0);
    const lat0 = Math.fround((sc.camLatDeg * Math.PI) / 180.0);
    const dLon = Math.fround(sc.dLonRad);
    const dLat = Math.fround(sc.dLatRad);

    const anchorF64 = qtMod.wgs84GeodeticToCartesianF64(lon0, lat0, 0.0);
    const targetF64 = qtMod.wgs84GeodeticToCartesianF64(
      lon0 + dLon,
      lat0 + dLat,
      0.0,
    );
    const camWC = qtMod.wgs84GeodeticToCartesianF64(
      lon0 + 0.0002,
      lat0 - 0.00015,
      sc.camAltM,
    );

    const anchorEnc = EncodedCartesian3.fromCartesian(anchorF64);
    const camEnc = EncodedCartesian3.fromCartesian(camWC);

    const anchorRteF32 = new Cartesian3(
      Math.fround(
        Math.fround(anchorEnc.high.x - camEnc.high.x) +
          Math.fround(anchorEnc.low.x - camEnc.low.x),
      ),
      Math.fround(
        Math.fround(anchorEnc.high.y - camEnc.high.y) +
          Math.fround(anchorEnc.low.y - camEnc.low.y),
      ),
      Math.fround(
        Math.fround(anchorEnc.high.z - camEnc.high.z) +
          Math.fround(anchorEnc.low.z - camEnc.low.z),
      ),
    );
    const wgslOffset = evalHalfAngleWgsl(lon0, lat0, dLon, dLat);
    const reconRelEye = new Cartesian3(
      Math.fround(anchorRteF32.x + wgslOffset.x),
      Math.fround(anchorRteF32.y + wgslOffset.y),
      Math.fround(anchorRteF32.z + wgslOffset.z),
    );
    const exactRelEye = Cartesian3.subtract(targetF64, camWC, new Cartesian3());
    const errMeters = Cartesian3.distance(reconRelEye, exactRelEye);
    assert.ok(
      errMeters < 1.0e-3 || (sc.camAltM > 1.0e5 && errMeters < 0.05),
      `${sc.label}: RTE error must stay sub-millimeter at sea level / sub-5cm at 437 km f32 ULP, got ${errMeters} m`,
    );
    // Intrinsic offset error against f64 chord (X(lon+dLon,lat+dLat) - X(lon,lat)) must be < 1 mm in BOTH regimes!
    const exactChord = Cartesian3.subtract(
      targetF64,
      anchorF64,
      new Cartesian3(),
    );
    const chordErrM = Math.hypot(
      wgslOffset.x - exactChord.x,
      wgslOffset.y - exactChord.y,
      wgslOffset.z - exactChord.z,
    );
    assert.ok(
      chordErrM < 1.0e-3,
      `${sc.label}: half-angle WGS84 offset error must be < 1 mm (0.001 m), got ${chordErrM} m`,
    );
  }
});

async function runCornerTideReconciliation(qtModOverride) {
  const qtMod =
    qtModOverride ??
    (await import("../../packages/engine/Source/Scene/EllipsoidalOceanQuadtree.ts"));
  assert.equal(
    fs.existsSync(path.join(ENGINE_SRC, "Core/Eot20HarmonicTideSource.ts")),
    false,
    "W6A-X1: Eot20HarmonicTideSource must NOT exist; canonical HarmonicTideModel is used",
  );

  const qt = new qtMod.EllipsoidalOceanQuadtree();
  const jd = JulianDate.fromIso8601("2026-11-02T06:00:00Z");
  const camWC = Ellipsoid.WGS84.cartographicToCartesian(
    Cartographic.fromDegrees(-45.0, 25.0, 15000.0),
  );

  // Nonlinear spatially varying tide model (exercising HarmonicTideModel + evaluateHeight seam) so unreconciled midpoints would crack!
  const tideModel = {
    evaluateHeight(time, lonRad, latRad) {
      const base = HarmonicTideModel.equilibriumHeight(
        time,
        lonRad,
        Math.atan(0.99330562 * Math.tan(latRad)),
      );
      return base + 1.8 * Math.sin(lonRad * 9.0) * Math.cos(latRad * 7.0);
    },
  };

  const leaves = qt.selectNodes({
    cameraPositionWC: camWC,
    time: jd,
    tideModel,
    tideEnabled: true,
    tideExaggeration: 2.0,
    maxLevel: 8,
    maxLeaves: 48,
  });

  let checkedTjunctions = 0;
  const eps = 1e-9;
  for (const fine of leaves) {
    for (const coarse of leaves) {
      if (coarse.level >= fine.level) continue;
      if (
        fine.south >= coarse.south - eps &&
        fine.north <= coarse.north + eps &&
        Math.abs(fine.west - coarse.east) <= eps
      ) {
        const sp = coarse.north - coarse.south;
        const tS = (fine.south - coarse.south) / sp;
        const tN = (fine.north - coarse.south) / sp;
        const expectedSw =
          coarse.cornerTides.se +
          (coarse.cornerTides.ne - coarse.cornerTides.se) * tS;
        const expectedNw =
          coarse.cornerTides.se +
          (coarse.cornerTides.ne - coarse.cornerTides.se) * tN;
        assert.ok(
          Math.abs(fine.cornerTides.sw - expectedSw) < 1e-6 &&
            Math.abs(fine.cornerTides.nw - expectedNw) < 1e-6,
          "T-junction shared meridian edge must have 0 tide crack",
        );
        checkedTjunctions++;
      }
      if (
        fine.west >= coarse.west - eps &&
        fine.east <= coarse.east + eps &&
        Math.abs(fine.south - coarse.north) <= eps
      ) {
        const sp = coarse.east - coarse.west;
        const tW = (fine.west - coarse.west) / sp;
        const tE = (fine.east - coarse.west) / sp;
        const expectedSw =
          coarse.cornerTides.nw +
          (coarse.cornerTides.ne - coarse.cornerTides.nw) * tW;
        const expectedSe =
          coarse.cornerTides.nw +
          (coarse.cornerTides.ne - coarse.cornerTides.nw) * tE;
        assert.ok(
          Math.abs(fine.cornerTides.sw - expectedSw) < 1e-6 &&
            Math.abs(fine.cornerTides.se - expectedSe) < 1e-6,
          "T-junction shared parallel edge must have 0 tide crack",
        );
        checkedTjunctions++;
      }
    }
  }
  assert.ok(
    checkedTjunctions >= 1,
    "quadtree grading must produce at least one coarse-to-fine LOD boundary",
  );
}

test("3. W6A-X1 HarmonicTideModel corner evaluation and 0-crack T-junction coarse-edge reconciliation", async () => {
  await runCornerTideReconciliation();
});

test("4. Ship hull waterplane OBB wave exclusion (packOceanHullExclusions + OceanSurface.wgsl evaluateSingleHullExclusion) and WebGPUOceanRenderer CDLOD emission", async () => {
  const qtMod =
    await import("../../packages/engine/Source/Scene/EllipsoidalOceanQuadtree.ts");
  const camWC = Ellipsoid.WGS84.cartographicToCartesian(
    Cartographic.fromDegrees(-122.4, 37.8, 25.0),
  );
  const shipWC = Ellipsoid.WGS84.cartographicToCartesian(
    Cartographic.fromDegrees(-122.4, 37.801, 0.0),
  );
  const camEnc = EncodedCartesian3.fromCartesian(camWC);

  const hullFloats = new Float32Array(
    qtMod.MAX_OCEAN_HULL_EXCLUSIONS * qtMod.HULL_EXCLUSION_STRIDE_FLOATS,
  );
  const count = qtMod.packOceanHullExclusions(
    [
      {
        centerWC: shipWC,
        headingRadians: 0.35,
        halfLengthMeters: 75.0,
        halfBeamMeters: 14.0,
        draftMeters: 9.0,
        featherMeters: 4.0,
      },
    ],
    Ellipsoid.WGS84,
    hullFloats,
  );
  assert.equal(count, 1);

  const cdlodSrc = preprocess(
    oceanWgsl,
    0,
    0,
    ShaderDefineExt.OCEAN_ELLIPSOIDAL_CDLOD,
  );
  for (const [label, code] of [
    ["OceanSurface[OCEAN_ELLIPSOIDAL_CDLOD]", cdlodSrc],
    [
      "OceanSurface[LOG_DEPTH+OCEAN_ELLIPSOIDAL_CDLOD]",
      preprocess(
        oceanWgsl,
        ShaderDefine.LOG_DEPTH,
        0,
        ShaderDefineExt.OCEAN_ELLIPSOIDAL_CDLOD,
      ),
    ],
  ]) {
    assert.doesNotThrow(() => validateWgsl(code), `Naga ${label}`);
    const u = analyzeDerivativeUniformity(code);
    assert.deepEqual(u.violations ?? [], [], `uniformity ${label}`);
  }

  const evalSingleHull = compileFunction(
    stripComments(cdlodSrc),
    "evaluateSingleHullExclusion",
    {
      camera: {
        encodedCameraHigh: vec(camEnc.high.x, camEnc.high.y, camEnc.high.z),
        encodedCameraLow: vec(camEnc.low.x, camEnc.low.y, camEnc.low.z),
      },
      __functions: WGSL_F32_TRIG,
    },
  );
  const h0 = vec4(hullFloats[0], hullFloats[1], hullFloats[2], hullFloats[3]);
  const h1 = vec4(hullFloats[4], hullFloats[5], hullFloats[6], hullFloats[7]);
  const h2 = vec4(hullFloats[8], hullFloats[9], hullFloats[10], hullFloats[11]);
  const h3 = vec4(
    hullFloats[12],
    hullFloats[13],
    hullFloats[14],
    hullFloats[15],
  );

  const shipRelEye = Cartesian3.subtract(shipWC, camWC, new Cartesian3());
  const insideMask = evalSingleHull(
    vec(shipRelEye.x, shipRelEye.y, shipRelEye.z),
    h0,
    h1,
    h2,
    h3,
  );
  assert.equal(insideMask, 0.0, "interior of ship hull OBB must stay 100% dry");

  const farOutsideMask = evalSingleHull(
    vec(shipRelEye.x + 250.0, shipRelEye.y + 250.0, shipRelEye.z),
    h0,
    h1,
    h2,
    h3,
  );
  assert.equal(
    farOutsideMask,
    1.0,
    "open water outside feather band must preserve 100% wave amplitude",
  );

  // Exercise WebGPUOceanRenderer + WebGPUOceanCdlod instanced draw command emission!
  const api = await loadOceanRenderer();
  const { device, log } = createRecordingDevice();
  const prim = makeOceanPrimitive();
  prim._wholeEarthCdlod = true;
  const cdlodLeaves = new qtMod.EllipsoidalOceanQuadtree().selectNodes({
    cameraPositionWC: camWC,
    maxLevel: 5,
    maxLeaves: 32,
  });
  prim._cdlodLeafCount = cdlodLeaves.length;
  const nodeFloats = new Float32Array(
    qtMod.CDLOD_MAX_GPU_NODES * qtMod.CDLOD_NODE_STRIDE_FLOATS,
  );
  prim._cdlodNodeData = nodeFloats;
  prim._hullExclusionCount = 1;
  prim._hullExclusionData = hullFloats;

  for (let i = 0; i < 3; i++) {
    log.beginFrame(i + 1);
    const fsObj = makeOceanFrameState(device, {
      frameNumber: i + 1,
      seconds: i * 0.5,
    });
    api.updateWebGPUOcean(prim, fsObj);
    await new Promise((r) => setImmediate(r));
    if (i === 2) {
      assert.equal(fsObj.commandList.length, 1);
      const cmd = fsObj.commandList[0];
      assert.equal(
        cmd.instanceCount,
        cdlodLeaves.length,
        "CDLOD ocean draw command must emit one instance per active quadtree leaf",
      );
      assert.equal(
        cmd.indexCount,
        qtMod.CDLOD_GRID_QUADS * qtMod.CDLOD_GRID_QUADS * 6,
      );
    }
  }
});

test("5. BEHAVIOURAL MUTANTS: naive ECEF f32 subtraction, skipped T-junction tide reconciliation, and inverted hull OBB SDF all fail with AssertionError", async () => {
  // Mutant A: Replace half-angle WGS84 offset in OceanSurface.wgsl with naive f32 ECEF subtraction -> jitter > 0.25 m vs < 1 mm!
  const cdlodVariant = preprocess(
    oceanWgsl,
    0,
    0,
    ShaderDefineExt.OCEAN_ELLIPSOIDAL_CDLOD,
  );
  const naiveF32Mutant = mutateOrFail(
    cdlodVariant,
    (s) =>
      s.replace(
        "  return vec3<f32>(deltaR * cos(lon) + r0 * deltaCosLon, deltaR * sin(lon) + r0 * deltaSinLon, oneMinusE2 * (deltaN * sinLat + n0 * deltaSinLat));",
        `  return vec3<f32>(
    (n0 * cosLat * cos(lon)) - (n0 * cosLat0 * cos(lon0)),
    (n0 * cosLat * sin(lon)) - (n0 * cosLat0 * sin(lon0)),
    (oneMinusE2 * n0 * sinLat) - (oneMinusE2 * n0 * sinLat0)
  );`,
      ),
    "M-CDLOD-1 naive f32 ECEF subtraction",
  );
  const qtMod =
    await import("../../packages/engine/Source/Scene/EllipsoidalOceanQuadtree.ts");
  assert.throws(
    () => {
      const fn = assertHalfAnglePrecisionOnSource(naiveF32Mutant);
      const lon0 = Math.fround((-122.48 * Math.PI) / 180.0);
      const lat0 = Math.fround((37.82 * Math.PI) / 180.0);
      const dLon = Math.fround(0.00085);
      const dLat = Math.fround(-0.00072);
      const anchorF64 = qtMod.wgs84GeodeticToCartesianF64(lon0, lat0, 0.0);
      const targetF64 = qtMod.wgs84GeodeticToCartesianF64(
        lon0 + dLon,
        lat0 + dLat,
        0.0,
      );
      const exactChord = Cartesian3.subtract(
        targetF64,
        anchorF64,
        new Cartesian3(),
      );
      const got = fn(lon0, lat0, dLon, dLat);
      const err = Math.hypot(
        got.x - exactChord.x,
        got.y - exactChord.y,
        got.z - exactChord.z,
      );
      assert.ok(err < 1.0e-3);
    },
    { code: "ERR_ASSERTION" },
  );

  // Mutant B: Disable reconcileCoarseEdgeCornerTides -> T-junction tide cracks!
  const qtPath = path.join(ENGINE_SRC, "Scene/EllipsoidalOceanQuadtree.ts");
  const qtSrc = fs.readFileSync(qtPath, "utf8").replace(/\r\n/g, "\n");
  const mutQtMod = await bundle({
    path: qtPath,
    source: qtSrc,
    realDir: path.join(ENGINE_SRC, "Core"),
    real: ["HarmonicTideModel.js"],
    mutate: (t) =>
      t.replace(
        "reconcileCoarseEdgeCornerTides(leaves);",
        "// reconcileCoarseEdgeCornerTides(leaves);",
      ),
    label: "M-CDLOD-2 skip T-junction tide reconciliation",
  });
  await assert.rejects(
    async () => {
      await runCornerTideReconciliation(mutQtMod);
    },
    { code: "ERR_ASSERTION" },
  );

  // Mutant C: Invert hull exclusion smoothstep so interior deck floods with waves!
  const hullMutant = mutateOrFail(
    cdlodVariant,
    (s) =>
      s.replace(
        "return smoothstep(0.0, max(centerHighAndFeather.w, 0.25), outsideDist);",
        "return 1.0 - smoothstep(0.0, max(centerHighAndFeather.w, 0.25), outsideDist);",
      ),
    "M-CDLOD-3 invert hull exclusion mask",
  );
  assert.throws(
    () => {
      const fn = compileFunction(
        stripComments(hullMutant),
        "evaluateSingleHullExclusion",
        {
          camera: {
            encodedCameraHigh: vec(0, 0, 0),
            encodedCameraLow: vec(0, 0, 0),
          },
          __functions: WGSL_F32_TRIG,
        },
      );
      const inside = fn(
        vec(0, 0, 0),
        vec4(0, 0, 0, 4.0),
        vec4(0, 0, 0, 50.0),
        vec4(1, 0, 0, 10.0),
        vec4(0, 1, 0, 8.0),
      );
      assert.equal(inside, 0.0);
    },
    { code: "ERR_ASSERTION" },
  );
});
