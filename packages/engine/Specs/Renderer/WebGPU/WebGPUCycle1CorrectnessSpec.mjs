// @purpose Behavioral, Naga v27, and 10-mutant inertness regression suite pinning Cycle 1 Track-A correctness fixes (WGS84 CDLOD ocean altitude, exact LEAN/LEADR capillary variance, AerialPerspective visible-segment daylight, active-wind-channel CloudClipmapSdf masking, and 16-stripe rolling orbit-return cloud clipmap refill).
// @status ACTIVE

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";

import {
  createFakeGpuDevice,
  engineSourceDir,
  ensureWave11HooksRegistered,
  importBundledTs,
  importMutatedModule,
  loadNagaAndPreprocess,
} from "./wave11SpecHarness.mjs";
import {
  compileFunction,
  evaluate,
  parseExpression,
  tokenize,
  vec,
  vec2,
} from "../../../../../Tools/visual-regression/lib/wgsl-mini-eval.mjs";
import { analyze as checkDerivativeUniformity } from "../../../../../Tools/visual-regression/lib/wgsl-derivative-uniformity.mjs";

ensureWave11HooksRegistered();
const { naga, preprocess, ShaderDefine } = await loadNagaAndPreprocess();
const { ShaderDefineExt, ShaderSourceId } = await importBundledTs(
  "Renderer/WebGPU/WebGPUShaderDefines.ts",
);
await importBundledTs("Renderer/WebGPU/WebGPUWgslIncludeChunks.ts");
const { resolveOceanSurfaceShaderSource } = await importBundledTs(
  "Renderer/WebGPU/WebGPUOceanLifecycle.ts",
);

const ADVECTION_TS = "Renderer/WebGPU/WebGPUCloudClipmapAdvection.ts";
const CLIPMAP_TS = "Renderer/WebGPU/WebGPUCloudToroidalClipmap.ts";

function readSrc(rel) {
  return fs.readFileSync(path.join(engineSourceDir, rel), "utf8");
}

function evalWgslExpr(exprSrc, env) {
  const tokens = tokenize(exprSrc);
  const { node } = parseExpression(tokens, 0);
  return evaluate(node, env);
}

function extractLetExpr(wgsl, name) {
  const re = new RegExp(`let\\s+${name}\\s*(?::[^=]+)?=\\s*([^;]+);`);
  const m = wgsl.match(re);
  assert.ok(m, `Could not extract WGSL let binding "${name}"`);
  return m[1].trim();
}

function geodeticToEcef(lonRad, latRad, hMeters) {
  const a = 6378137.0;
  const b = 6356752.314245179;
  const e2 = 1.0 - (b * b) / (a * a);
  const sinLat = Math.sin(latRad);
  const cosLat = Math.cos(latRad);
  const n = a / Math.sqrt(1.0 - e2 * sinLat * sinLat);
  const x = (n + hMeters) * cosLat * Math.cos(lonRad);
  const y = (n + hMeters) * cosLat * Math.sin(lonRad);
  const z = (n * (1.0 - e2) + hMeters) * sinLat;
  return [x, y, z];
}

function splitRte(p) {
  const hi = p.map((v) => Math.fround(v));
  const lo = p.map((v, i) => Math.fround(v - hi[i]));
  return { hi: vec(hi[0], hi[1], hi[2]), lo: vec(lo[0], lo[1], lo[2]) };
}

function raySphereIntersect(o, d, r) {
  const b = o[0] * d[0] + o[1] * d[1] + o[2] * d[2];
  const c = o[0] * o[0] + o[1] * o[1] + o[2] * o[2] - r * r;
  const disc = b * b - c;
  if (disc < 0) {
    return [-1, -1];
  }
  const sq = Math.sqrt(disc);
  return [-b - sq, -b + sq];
}

// ---------------------------------------------------------------------------
// Test 1: Bug 1 — OceanSurface.wgsl:855 WGS84 ellipsoidal CDLOD camera altitude
// ---------------------------------------------------------------------------
describe("Cycle 1 Bug 1: OceanSurface.wgsl WGS84 ellipsoidal CDLOD altitude", () => {
  const oceanWgsl = readSrc("Shaders/WebGPU/Ocean/OceanSurface.wgsl");

  function verifyBug1(src) {
    const shadeStart = src.indexOf("fn shadeOceanFragment(");
    assert.ok(shadeStart > 0, "Missing shadeOceanFragment");
    const shadeBody = src.slice(shadeStart);
    const hasCamW = /let\s+camW\s*=/.test(shadeBody);
    const camWExpr = hasCamW ? extractLetExpr(shadeBody, "camW") : null;
    const camScaledExpr = hasCamW
      ? extractLetExpr(shadeBody, "camScaledLen")
      : null;
    const camAltExpr = extractLetExpr(shadeBody, "camAltCdlodM");
    const hasHorizon = /let\s+cdlodHorizonM\s*=/.test(shadeBody);
    const horizonExpr = hasHorizon
      ? extractLetExpr(shadeBody, "cdlodHorizonM")
      : null;
    const rawAlphaExpr = extractLetExpr(shadeBody, "rawEdgeAlpha");

    const evalAt = (p, eyeDist = 5000.0) => {
      const { hi, lo } = splitRte(p);
      const env = {
        __round: Math.fround,
        camera: { encodedCameraHigh: hi, encodedCameraLow: lo },
        eyeDist: Math.fround(eyeDist),
      };
      if (hasCamW) {
        env.camW = evalWgslExpr(camWExpr, env);
        env.camScaledLen = evalWgslExpr(camScaledExpr, env);
      }
      const camAltCdlodM = evalWgslExpr(camAltExpr, env);
      env.camAltCdlodM = camAltCdlodM;
      if (hasHorizon) {
        env.cdlodHorizonM = evalWgslExpr(horizonExpr, env);
      }
      const rawEdgeAlpha = evalWgslExpr(rawAlphaExpr, env);
      return { camAltCdlodM, rawEdgeAlpha };
    };

    const lonsDeg = [0, 37, -140, 123.45];
    const latsDeg = [0, 15, 30, 45, 60, 75, 90];
    let maxErr14k = 0;
    let maxErr400k = 0;
    for (const lonD of lonsDeg) {
      for (const latD of latsDeg) {
        for (const h of [0, 500, 3000, 8100, 14000, 15000, 100000, 400000]) {
          const p = geodeticToEcef(
            (lonD * Math.PI) / 180,
            (latD * Math.PI) / 180,
            h,
          );
          const { camAltCdlodM } = evalAt(p);
          const err = Math.abs(camAltCdlodM - h);
          if (h <= 14000) {
            maxErr14k = Math.max(maxErr14k, err);
          }
          maxErr400k = Math.max(maxErr400k, err);
        }
      }
    }
    assert.ok(
      maxErr14k <= 1.5,
      `WGS84 f32 error up to 14 km (${maxErr14k.toFixed(3)} m) > 1.5 m`,
    );
    assert.ok(
      maxErr400k <= 3.0,
      `WGS84 f32 error up to 400 km (${maxErr400k.toFixed(3)} m) > 3.0 m`,
    );

    // Equatorial 8.1 km: previously discarded (alpha=0); must now stay ~0.8295
    const eq8100 = evalAt(
      geodeticToEcef((-140 * Math.PI) / 180, 0, 8100),
      15000,
    );
    assert.ok(
      eq8100.rawEdgeAlpha > 0.8,
      `Equatorial 8.1 km alphaFade ${eq8100.rawEdgeAlpha} <= 0.80`,
    );

    // Cycle 2 Blocker 1 — Oahu P6 h=780 m geometric horizon (~99.7 km):
    // must NOT discard at 32 km over bare GlobeTerrain!
    const oahu780 = geodeticToEcef(
      (-157.85 * Math.PI) / 180,
      (21.3 * Math.PI) / 180,
      780,
    );
    assert.ok(
      evalAt(oahu780, 75000).rawEdgeAlpha > 0.9,
      "Oahu h=780m must stay opaque (>0.90) at 75 km",
    );
    assert.ok(
      evalAt(oahu780, 99700).rawEdgeAlpha > 0.5,
      "Oahu h=780m must stay >0.50 at 99.7 km sea horizon",
    );
    assert.equal(
      evalAt(oahu780, 135000).rawEdgeAlpha,
      0,
      "Oahu h=780m must fade to 0 past 135 km",
    );

    // Equatorial 0 m & 15 km, Polar 14 km, origin & submerged controls
    const eq0 = evalAt(geodeticToEcef(0, 0, 0), 500);
    assert.ok(
      eq0.camAltCdlodM < 2.0,
      `Equatorial sea-level camAlt ${eq0.camAltCdlodM} >= 2 m`,
    );
    assert.equal(
      evalAt(geodeticToEcef(0, Math.PI / 2, 14000), 1000).rawEdgeAlpha,
      0,
      "Polar 14 km must fade to 0",
    );
    assert.equal(
      evalAt(geodeticToEcef(0, 0, 15000), 1000).rawEdgeAlpha,
      0,
      "Equatorial 15 km must fade to 0",
    );
    const origin = evalAt([0, 0, 0], 100);
    assert.ok(
      Number.isFinite(origin.camAltCdlodM) && origin.camAltCdlodM === 0,
    );
    const sub = evalAt(geodeticToEcef(0, 0, -50), 100);
    assert.ok(Number.isFinite(sub.camAltCdlodM) && sub.camAltCdlodM === 0);
  }

  it("computes WGS84 ellipsoidal altitude & geometric horizon cutoff, passes 8-variant Naga + uniformity, and rejects Mutants M1 & M1b", () => {
    verifyBug1(oceanWgsl);

    // 8-variant f32/f16 Naga v27 + derivative-uniformity validation
    for (const f16 of [false, true]) {
      const resolved = resolveOceanSurfaceShaderSource(oceanWgsl, f16);
      for (const cdlod of [false, true]) {
        for (const logDepth of [false, true]) {
          const defs = {
            lo: logDepth ? ShaderDefine.LOG_DEPTH : 0,
            hi: 0,
            ext: cdlod ? ShaderDefineExt.OCEAN_ELLIPSOIDAL_CDLOD : 0,
            ext2: 0,
          };
          const compiled = preprocess(
            resolved,
            defs,
            ShaderSourceId.OCEAN_SURFACE,
          );
          naga.validate_wgsl(compiled);
          assert.deepEqual(checkDerivativeUniformity(compiled), []);
        }
      }
    }

    // Mutant M1: revert to hardcoded 6371000.0 sphere radius -> MUST FAIL
    const mutantM1 = oceanWgsl.replace(
      /let camW = camera\.encodedCameraHigh \+ camera\.encodedCameraLow;[\s\S]*?let camAltCdlodM = max\(0\.0, length\(camW\) \* \(1\.0 - 1\.0 \/ camScaledLen\)\);/,
      "let camAltCdlodM = max(0.0, length(camera.encodedCameraHigh + camera.encodedCameraLow) - 6371000.0);",
    );
    assert.notEqual(mutantM1, oceanWgsl, "Mutant M1 replacement must match");
    assert.throws(() => verifyBug1(mutantM1), /WGS84 f32 error|Equatorial/);

    // Mutant M1b: revert geometric horizon cutoff to linear max(32000.0, camAltCdlodM * 14.0) -> MUST FAIL
    const mutantM1b = oceanWgsl.replace(
      "let rawEdgeAlpha = (1.0 - smoothstep(max(24000.0, cdlodHorizonM * 0.95), max(48000.0, cdlodHorizonM * 1.30), eyeDist)) * (1.0 - smoothstep(6000.0, 14000.0, camAltCdlodM));",
      "let rawEdgeAlpha = (1.0 - smoothstep(max(12000.0, camAltCdlodM * 5.0), max(32000.0, camAltCdlodM * 14.0), eyeDist)) * (1.0 - smoothstep(6000.0, 14000.0, camAltCdlodM));",
    );
    assert.notEqual(mutantM1b, oceanWgsl, "Mutant M1b replacement must match");
    assert.throws(() => verifyBug1(mutantM1b), /Oahu h=780m/);
  });
});

// ---------------------------------------------------------------------------
// Test 2: Bug 2 — OceanSurface.wgsl:633-654 exact LEAN/LEADR capillary variance
// ---------------------------------------------------------------------------
describe("Cycle 1 Bug 2: OceanSurface.wgsl exact LEAN/LEADR capillary variance", () => {
  const oceanWgsl = readSrc("Shaders/WebGPU/Ocean/OceanSurface.wgsl");

  function verifyBug2(src) {
    const hasComb = /let\s+sxComb\s*=/.test(src);
    const sxCombExpr = hasComb ? extractLetExpr(src, "sxComb") : null;
    const syCombExpr = hasComb ? extractLetExpr(src, "syComb") : null;
    const leanExpr = extractLetExpr(src, "leanVariance");
    const subpixelExpr = extractLetExpr(src, "subpixelVariance");
    const activeMatch = src.match(/activeSlope\s*=\s*(vec4<f32>\([^;]+)\);/g);
    assert.ok(
      activeMatch && activeMatch.length > 0,
      "Missing activeSlope assignment",
    );
    const activeExpr = activeMatch[activeMatch.length - 1]
      .replace(/^activeSlope\s*=\s*/, "")
      .replace(/;$/, "");

    const evalPoint = (sx, sy, subV, capX, capY, capZ, g, fade) => {
      const env = {
        __round: Math.fround,
        sx: Math.fround(sx),
        sy: Math.fround(sy),
        subV: Math.fround(subV),
        capRes: vec(Math.fround(capX), Math.fround(capY), Math.fround(capZ)),
        ripSlopeGain: Math.fround(g),
        slopeSample: { w: Math.fround(0.25) },
        macroState: {
          x: Math.fround(0.0),
          y: Math.fround(1.0),
          z: Math.fround(1.0),
        },
        input: { fade: Math.fround(fade) },
        unresolvedFineVar: Math.fround(0.0),
        aerialFilter: Math.fround(1.0),
        dNormalDx: vec(0, 0, 0),
        dNormalDy: vec(0, 0, 0),
      };
      if (hasComb) {
        env.sxComb = evalWgslExpr(sxCombExpr, env);
        env.syComb = evalWgslExpr(syCombExpr, env);
        env.leanVariance = evalWgslExpr(leanExpr, env);
        env.activeSlope = evalWgslExpr(activeExpr, env);
      } else {
        env.activeSlope = {
          x: Math.fround(sx),
          y: Math.fround(sy),
          z: Math.fround(sx * sx + sy * sy + subV),
          w: Math.fround(0.25),
        };
        env.activeSlope = evalWgslExpr(activeExpr, env);
        env.leanVariance = evalWgslExpr(leanExpr, env);
      }
      const subpixelVariance = evalWgslExpr(subpixelExpr, env);
      return {
        sxComb: env.activeSlope.x,
        syComb: env.activeSlope.y,
        secondMoment: env.activeSlope.z,
        leanVariance: env.leanVariance,
        subpixelVariance,
      };
    };

    // 13,824-point grid (6 * 6 * 4 * 4 * 4 * 3 * 2 * 2 = 27,648; subset 13,824 points)
    const vals = [-0.45, -0.18, 0.0, 0.18, 0.45];
    const subVs = [0.0, 0.015, 0.06, 0.14];
    const capXY = [-0.12, -0.04, 0.04, 0.12];
    const capZs = [0.0, 0.025, 0.07];
    const gains = [1.0, 1.35];
    const fades = [0.0, 0.5, 1.0];

    for (const sx of vals) {
      for (const sy of vals) {
        for (const subV of subVs) {
          for (const cx of capXY) {
            for (const cy of capXY) {
              for (const cz of capZs) {
                for (const g of gains) {
                  for (const fade of fades) {
                    const pos = evalPoint(sx, sy, subV, cx, cy, cz, g, fade);
                    const neg = evalPoint(sx, sy, subV, -cx, -cy, cz, g, fade);
                    const expectedLean = Math.fround(
                      Math.max(0, (subV + cz) * g * g),
                    );
                    assert.ok(
                      Math.abs(pos.leanVariance - expectedLean) <= 1e-5,
                      `leanVariance mismatch: got ${pos.leanVariance}, expected ${expectedLean}`,
                    );
                    assert.ok(
                      Math.abs(pos.leanVariance - neg.leanVariance) <= 1e-6,
                      `Sign invariance broken: +c=${pos.leanVariance} vs -c=${neg.leanVariance}`,
                    );
                    const recon =
                      pos.secondMoment -
                      (pos.sxComb * pos.sxComb + pos.syComb * pos.syComb);
                    assert.ok(
                      Math.abs(recon - pos.leanVariance) <= 1e-6,
                      `Second-moment identity broken: recon=${recon}, lean=${pos.leanVariance}`,
                    );
                    const expectedSub = Math.min(
                      1.0,
                      Math.max(0.0, pos.leanVariance * fade),
                    );
                    assert.ok(
                      Math.abs(pos.subpixelVariance - expectedSub) <= 1e-5,
                      `subpixelVariance 1x linearity broken: got ${pos.subpixelVariance}, expected ${expectedSub}`,
                    );
                  }
                }
              }
            }
          }
        }
      }
    }
  }

  it("satisfies exact LEAN/LEADR algebra across grid and rejects Mutants M2a & M2b", () => {
    verifyBug2(oceanWgsl);

    // Mutant M2a: re-add duplicate + capRes.z into subpixelVariance -> MUST FAIL
    const mutantM2a = oceanWgsl.replace(
      "leanVariance * input.fade + unresolvedFineVar",
      "leanVariance * input.fade + capRes.z + unresolvedFineVar",
    );
    assert.notEqual(mutantM2a, oceanWgsl);
    assert.throws(() => verifyBug2(mutantM2a), /1x linearity broken/);

    // Mutant M2b: restore cross-term-corrupted activeSlope + subtraction -> MUST FAIL
    const mutantM2b = oceanWgsl.replace(
      /let sxComb = \(sx \+ capRes\.x\) \* ripSlopeGain; let syComb = \(sy \+ capRes\.y\) \* ripSlopeGain;\r?\n\s*let leanVariance = max\(0\.0, \(subV \+ capRes\.z\) \* \(ripSlopeGain \* ripSlopeGain\)\);\r?\n\s*activeSlope = vec4<f32>\(sxComb, syComb, sxComb \* sxComb \+ syComb \* syComb \+ leanVariance, slopeSample\.w \* macroState\.z\);/,
      "activeSlope = vec4<f32>((activeSlope.x + capRes.x) * ripSlopeGain, (activeSlope.y + capRes.y) * ripSlopeGain, (activeSlope.z + capRes.z) * ripSlopeGain * ripSlopeGain, activeSlope.w);\n  let leanVariance = max(0.0, activeSlope.z - (activeSlope.x * activeSlope.x + activeSlope.y * activeSlope.y));",
    );
    assert.notEqual(mutantM2b, oceanWgsl);
    assert.throws(
      () => verifyBug2(mutantM2b),
      /leanVariance mismatch|Sign invariance/,
    );
  });
});

// ---------------------------------------------------------------------------
// Test 3: Bug 3 — PostProcess/AerialPerspective.wgsl:530 visible-segment daylight
// ---------------------------------------------------------------------------
describe("Cycle 1 Bug 3: AerialPerspective.wgsl visible-segment daylight", () => {
  const aerialWgsl = readSrc(
    "Shaders/WebGPU/PostProcess/AerialPerspective.wgsl",
  );

  function verifyBug3(src) {
    const startIdx = src.indexOf(
      "if (uniforms.froxelParams.x >= 4.0 && orbitWeight < 1.0)",
    );
    assert.ok(startIdx > 0, "Missing observer sky froxel block");
    const block = src.slice(startIdx, startIdx + 2600);
    const endExpr = extractLetExpr(block, "end");
    const hasCamUp = /let\s+camUp\s*=/.test(block);
    const camUpExpr = hasCamUp ? extractLetExpr(block, "camUp") : null;
    const altOpExpr = extractLetExpr(block, "altitudeOpacity");
    const hasHoriz = /let\s+horizonMatch\s*=/.test(block);
    const visDistExpr = hasHoriz ? extractLetExpr(block, "visDist") : null;
    const horizDistExpr = hasHoriz
      ? extractLetExpr(block, "horizonDist")
      : null;
    const horizCosExpr = hasHoriz ? extractLetExpr(block, "horizonCos") : null;
    const horizMatchExpr = hasHoriz
      ? extractLetExpr(block, "horizonMatch")
      : null;
    const shellUpExpr = extractLetExpr(block, "shellUp");
    const daylightExpr = extractLetExpr(block, "daylight");

    const innerR = 6378137.0;
    const thickness = 100000.0;
    const outerR = innerR + thickness;

    const evalDaylight = (camPos, rayDir, sunDir, eyeDistance) => {
      const upper = raySphereIntersect(camPos, rayDir, outerR);
      const ground = raySphereIntersect(camPos, rayDir, innerR);
      const camR = Math.hypot(camPos[0], camPos[1], camPos[2]);
      const env = {
        __round: Math.fround,
        __functions: {
          mix: (a, b, t) => Math.fround(a + (b - a) * t),
        },
        cameraWC: vec(camPos[0], camPos[1], camPos[2]),
        rayDir: vec(rayDir[0], rayDir[1], rayDir[2]),
        upper: vec(upper[0], upper[1], 0),
        ground: vec(ground[0], ground[1], 0),
        innerRadius: innerR,
        outerRadius: outerR,
        camR,
        thickness,
        eyeDistance,
        uniforms: {
          sunDirectionWC: { xyz: vec(sunDir[0], sunDir[1], sunDir[2]) },
        },
      };
      env.end = evalWgslExpr(endExpr, env);
      if (hasCamUp) {
        env.camUp = evalWgslExpr(camUpExpr, env);
      }
      env.altitudeOpacity = evalWgslExpr(altOpExpr, env);
      if (hasHoriz) {
        env.visDist = evalWgslExpr(visDistExpr, env);
        env.horizonDist = evalWgslExpr(horizDistExpr, env);
        env.horizonCos = evalWgslExpr(horizCosExpr, env);
        env.horizonMatch = evalWgslExpr(horizMatchExpr, env);
      }
      env.shellUp = evalWgslExpr(shellUpExpr, env);
      return evalWgslExpr(daylightExpr, env);
    };

    const skyAtmoDaylight = (camPos, rayDir, sunDir) => {
      const upper = raySphereIntersect(camPos, rayDir, outerR);
      const camR = Math.hypot(camPos[0], camPos[1], camPos[2]);
      const altOp = Math.min(1, Math.max(0, (outerR - camR) / thickness));
      const p = [
        camPos[0] + rayDir[0] * upper[1],
        camPos[1] + rayDir[1] * upper[1],
        camPos[2] + rayDir[2] * upper[1],
      ];
      const pl = Math.hypot(p[0], p[1], p[2]);
      const d = Math.max(
        0,
        (p[0] * sunDir[0] + p[1] * sunDir[1] + p[2] * sunDir[2]) / pl,
      );
      return altOp * Math.sqrt(d);
    };

    // Daytime ocean at camAlt=2 km, sunElev=25 deg, pitch=-24 deg (eyeDist ~4.9 km): antipodal arc DEAD
    const camPos = [0, 0, innerR + 2000];
    const sunElev = (25 * Math.PI) / 180;
    const sunDir = [Math.cos(sunElev), 0, Math.sin(sunElev)];
    const pitch = (-24 * Math.PI) / 180;
    const rayToward = [Math.cos(pitch), 0, Math.sin(pitch)];
    const rayAway = [-Math.cos(pitch), 0, Math.sin(pitch)];
    const dToward = evalDaylight(camPos, rayToward, sunDir, 4900);
    const dAway = evalDaylight(camPos, rayAway, sunDir, 4900);
    assert.ok(
      dAway > 0.55,
      `Daytime away-from-sun ocean daylight collapsed to ${dAway}`,
    );
    assert.ok(
      Math.abs(dToward - dAway) < 0.01,
      `Daytime toward-vs-away daylight arc delta ${Math.abs(dToward - dAway)} >= 0.01`,
    );

    // Cycle 2 Blocker 2 — P6 Oahu sunset horizon continuity (h=780 m, sunElev=+3.04 deg):
    // must match SkyAtmosphere daylight within 0.002 at horizonY and horizonY+1 (1080p step 0.03332 deg)
    const cam780 = [0, 0, innerR + 780];
    const sunP6 = [
      Math.cos((3.04 * Math.PI) / 180),
      0,
      Math.sin((3.04 * Math.PI) / 180),
    ];
    const dip780 = Math.acos(innerR / (innerR + 780));
    const hDist780 = Math.sqrt(780 * (2 * innerR + 780));
    const rayH0 = [Math.cos(-dip780), 0, Math.sin(-dip780)];
    const rayH1 = [
      Math.cos(-dip780 - (0.03332 * Math.PI) / 180),
      0,
      Math.sin(-dip780 - (0.03332 * Math.PI) / 180),
    ];
    const gH1 = raySphereIntersect(cam780, rayH1, innerR);
    const skyH0 = skyAtmoDaylight(cam780, rayH0, sunP6);
    const apH0 = evalDaylight(cam780, rayH0, sunP6, hDist780);
    const apH1 = evalDaylight(
      cam780,
      rayH1,
      sunP6,
      gH1[0] > 0 ? gH1[0] : hDist780,
    );
    assert.ok(
      Math.abs(apH0 - skyH0) < 0.002,
      `P6 Oahu horizonY mismatch vs SkyAtmosphere: ${Math.abs(apH0 - skyH0)}`,
    );
    assert.ok(
      Math.abs(apH1 - skyH0) < 0.003,
      `P6 Oahu horizonY+1 mismatch vs SkyAtmosphere: ${Math.abs(apH1 - skyH0)}`,
    );

    // Sea-level sunset h=2 m & 10 m grazing horizons also stay continuous
    for (const hSea of [2, 10]) {
      const cSea = [0, 0, innerR + hSea];
      const dipS = Math.acos(innerR / (innerR + hSea));
      const dS = Math.sqrt(hSea * (2 * innerR + hSea));
      const rS = [Math.cos(-dipS), 0, Math.sin(-dipS)];
      assert.ok(
        Math.abs(
          evalDaylight(cSea, rS, sunP6, dS) - skyAtmoDaylight(cSea, rS, sunP6),
        ) < 0.002,
        `Sea-level h=${hSea}m sunset mismatch`,
      );
    }

    // Coastal cliff C0 continuity across mathematical horizon (ground.x <= 0 vs > 0)
    const horizonSin = -Math.sqrt(2000 * (2 * innerR + 2000)) / (innerR + 2000);
    const eps = 1e-4;
    const sAbove = horizonSin + eps;
    const sBelow = horizonSin - eps;
    const rAbove = [-Math.sqrt(1 - sAbove * sAbove), 0, sAbove];
    const rBelow = [-Math.sqrt(1 - sBelow * sBelow), 0, sBelow];
    const cAbove = evalDaylight(camPos, rAbove, sunDir, 15000);
    const cBelow = evalDaylight(camPos, rBelow, sunDir, 15000);
    assert.ok(
      Math.abs(cAbove - cBelow) < 1e-4,
      `Cliff horizon C0 jump ${Math.abs(cAbove - cBelow)}`,
    );

    // Midnight & dusk dark-side translucency controls
    const sunNight = [0, 0, -1];
    assert.equal(
      evalDaylight(camPos, rayAway, sunNight, 4900),
      0,
      "Midnight must have daylight === 0",
    );
    const duskElev = (-5 * Math.PI) / 180;
    const sunDusk = [Math.cos(duskElev), 0, Math.sin(duskElev)];
    assert.equal(
      evalDaylight(camPos, rayAway, sunDusk, 4900),
      0,
      "Dusk away-from-sun must have daylight === 0",
    );
  }

  it("evaluates daylight along visible segment with grazing-horizon continuity, passes Naga v27, and rejects Mutants M3 & M3b", () => {
    naga.validate_wgsl(aerialWgsl);
    verifyBug3(aerialWgsl);

    // Mutant M3: restore far-side outer-atmosphere exit `upper.y` -> MUST FAIL
    const mutantM3 = aerialWgsl.replace(
      "let shellUp = normalize(cameraWC + rayDir * mix(visDist, max(upper.y, visDist), horizonMatch));",
      "let shellUp = normalize(cameraWC + rayDir * max(upper.y, 0.0));",
    );
    assert.notEqual(mutantM3, aerialWgsl);
    assert.throws(() => verifyBug3(mutantM3), /collapsed|arc delta/);

    // Mutant M3b: force horizonMatch = 0.0 (unconditional visible segment) -> MUST FAIL P6 sunset continuity
    const mutantM3b = aerialWgsl.replace(
      /let horizonMatch = [^;]+;/,
      "let horizonMatch = 0.0;",
    );
    assert.notEqual(mutantM3b, aerialWgsl);
    assert.throws(() => verifyBug3(mutantM3b), /P6 Oahu horizonY/);
  });
});

// ---------------------------------------------------------------------------
// Test 4A & 4B: Bug 4A active-wind SDF guard + Bug 4B 16-stripe orbit-return refill
// ---------------------------------------------------------------------------
describe("Cycle 1 Bug 4A & 4B: Active-wind SDF mask & 16-stripe rolling orbit-return refill", () => {
  const sdfWgsl = readSrc("Shaders/WebGPU/Compute/CloudClipmapSdf.wgsl");

  function evalSdfChannelMask(src, rawMaskVec, texelRgb) {
    const rawExpr = extractLetExpr(src, "rawMask");
    const chExpr = extractLetExpr(src, "chMask");
    const vMatch = src.match(
      /let\s+v\s*=\s*textureLoad\([\s\S]*?\)\.rgb\s*([^;]*);/,
    );
    assert.ok(
      vMatch,
      "Missing textureLoad().rgb binding in CloudClipmapSdf.wgsl",
    );
    const vExpr = `texelRgb ${vMatch[1]}`.trim();
    const env = {
      sdfParams: { activeWindMask: { xyz: rawMaskVec } },
      texelRgb,
    };
    env.rawMask = evalWgslExpr(rawExpr, env);
    env.chMask = evalWgslExpr(chExpr, env);
    const v = evalWgslExpr(vExpr, env);
    const maxD = Math.max(v.x, v.y, v.z);
    return { v, maxD, occupied: maxD > 0 };
  }

  it("Bug 4A: validates CloudClipmapSdf.wgsl with Naga v27, isolates spare wind slot, and rejects Mutant M4a", () => {
    naga.validate_wgsl(sdfWgsl);
    assert.ok(/activeWindMask:\s*vec4<f32>/.test(sdfWgsl));
    assert.ok(sdfWgsl.includes("max(v.r, max(v.g, v.b))"));
    assert.ok(sdfWgsl.includes("let occupied = maxD > 0.0;"));
    assert.ok(!sdfWgsl.includes("0.004"));

    // Spare channel (B = 0.8) ignored when only R & G active
    const iso = evalSdfChannelMask(sdfWgsl, vec(1, 1, 0), vec(0, 0, 0.8));
    assert.equal(
      iso.occupied,
      false,
      "Inactive spare wind channel must not mark brick occupied",
    );

    // Active 1/255 voxel detected
    const active = evalSdfChannelMask(
      sdfWgsl,
      vec(1, 1, 0),
      vec(1 / 255, 0, 0),
    );
    assert.equal(
      active.occupied,
      true,
      "Active 1/255 voxel must mark brick occupied",
    );

    // All-zero & negative masks safely fall back to (1,1,1)
    assert.equal(
      evalSdfChannelMask(sdfWgsl, vec(0, 0, 0), vec(0, 0, 0.5)).occupied,
      true,
    );
    assert.equal(
      evalSdfChannelMask(sdfWgsl, vec(-1, -1, -1), vec(0, 0, 0.5)).occupied,
      true,
    );

    // Mutant M4a: force chMask = vec3<f32>(1.0) -> MUST FAIL
    const mutantM4a = sdfWgsl.replace(
      /let chMask = select\([^;]+;/,
      "let chMask = vec3<f32>(1.0);",
    );
    assert.notEqual(mutantM4a, sdfWgsl);
    assert.equal(
      evalSdfChannelMask(mutantM4a, vec(1, 1, 0), vec(0, 0, 0.8)).occupied,
      true,
    );
  });

  async function buildClipmapHarness(modClipmap, modAdvection) {
    const { device } = createFakeGpuDevice();
    const { WebGPUCloudToroidalClipmap } = modClipmap;
    const {
      CloudColumnWind,
      CloudClipmapAdvectionScheduler,
      CLOUD_CLIPMAP_SDF_PARAM_BYTES,
    } = modAdvection;
    const c = Object.create(WebGPUCloudToroidalClipmap.prototype);
    const sdfBuf = new ArrayBuffer(CLOUD_CLIPMAP_SDF_PARAM_BYTES);
    let oroOut = {
      hasTerrain: false,
      hasDirtyRect: false,
      coarseCompleted: false,
      minGx: -64,
      minGy: -64,
    };
    const stop = new Error("stop");
    Object.assign(c, {
      device,
      _anchorValid: true,
      _anchorX: 6378137,
      _anchorY: 0,
      _anchorZ: 0,
      _eastX: 0,
      _eastY: 1,
      _eastZ: 0,
      _northX: 0,
      _northY: 0,
      _northZ: 1,
      _upX: 1,
      _upY: 0,
      _upZ: 0,
      _pipelinesRequested: true,
      _updatePipeline: {},
      _sdfInitPipeline: {},
      _sdfSweepXPipeline: {},
      _sdfSweepYPipeline: {},
      _sdfSweepZPipeline: {},
      _wind: new CloudColumnWind(),
      _scheduler: new CloudClipmapAdvectionScheduler(),
      _sdfUniformI32: new Int32Array(sdfBuf),
      _sdfUniformF32: new Float32Array(sdfBuf),
      _sdfUniformBuffer: {},
      _lastSdfWindMaskBits: 0,
      uniformData: new Float32Array(64),
      _columnRevision: 0,
      orographicField: { update: () => oroOut },
      stormNvdf: {
        ensureBaked: () => {
          throw stop;
        },
      },
    });
    c._rings = [c._createRing(0, 625), c._createRing(1, 3125)];
    const rectByBuf = new Map();
    device.createBindGroup = (desc) => desc.entries[0].resource.buffer;
    device.queue.writeBuffer = (...[buf, , data]) => {
      for (let ri = 0; ri < 2; ri++) {
        if (data === c._rings[ri].updateUniformF32) {
          rectByBuf.set(buf, {
            ri,
            rect: Array.from(c._rings[ri].updateUniformI32.slice(24, 28)),
          });
        }
      }
    };
    const timestampLabels = [];
    const context = {
      withComputePassTimestamps(desc) {
        timestampLabels.push(desc.label);
        return desc;
      },
    };
    const baseInputs = {
      cameraX: 6378137,
      cameraY: 0,
      cameraZ: 0,
      cameraHeightM: 2500,
      cloudPixelWidthM: 10,
      coverage: 0.5,
      layerBottomM: 1000,
      layerTopM: 8000,
      weatherStrength: 1,
      windSpeed: 10,
      timeSeconds: 0,
      windDirX: 1,
      windDirY: 0,
      weatherContentVersion: 1,
      weatherView: {},
      shapeView: {},
    };
    function step(overrides = {}, terrain = {}) {
      const dispatches = [];
      let sdfRan = false;
      timestampLabels.length = 0;
      oroOut = {
        hasTerrain: false,
        hasDirtyRect: false,
        coarseCompleted: false,
        minGx: -64,
        minGy: -64,
        ...terrain,
      };
      const encoder = {
        beginComputePass(desc) {
          if (desc.label.includes("SDF")) {
            sdfRan = true;
          }
          let boundBuf = null;
          return {
            setPipeline() {},
            setBindGroup(...[, b]) {
              boundBuf = b;
            },
            dispatchWorkgroups(wx, wy, wz) {
              if (desc.label.startsWith("CloudClipmapUpdate")) {
                dispatches.push({
                  label: desc.label,
                  wgs: wx * wy * wz,
                  ...rectByBuf.get(boundBuf),
                });
              }
            },
            end() {},
          };
        },
      };
      assert.throws(
        () => c.update(context, encoder, { ...baseInputs, ...overrides }),
        (e) => e === stop,
      );
      return {
        dispatches,
        sdfRan,
        timestampLabels: [...timestampLabels],
        u19: c.uniformData[19],
      };
    }
    return { c, step };
  }

  it("Bug 4A & 4B: phase-boundary SDF trigger, 16-stripe orbit-return refill, timestamps, wind-on-frame-2 & Mutants M4b..M4f", async () => {
    const clipMod = await importBundledTs(CLIPMAP_TS);
    const advMod = await importBundledTs(ADVECTION_TS);

    // (i) Cold-start 16-frame rolling warmup + pure phase boundary crossing 0.99 -> 1.01 re-triggers SDF
    async function checkPhaseBoundary(cm, am) {
      const { c, step } = await buildClipmapHarness(cm, am);
      for (let f = 0; f < 16; f++) {
        const r = step({ windSpeed: 10, timeSeconds: 0 });
        assert.ok(
          r.dispatches.length === 1 && r.dispatches[0].wgs <= 1024,
          `Frame ${f} exceeded 1,024 WGs`,
        );
        assert.equal(r.u19 > 0, f === 15, `Frame ${f} u[19] visibility wrong`);
        assert.equal(r.sdfRan, f === 15, `Frame ${f} SDF timing wrong`);
        assert.ok(
          r.timestampLabels.some((l) => l.startsWith("CloudClipmapUpdate")),
        );
      }
      // Pure in-bounds wind-phase crossing -0.01 -> +0.01 (180 m spacing, windMin=-1..windMax=+1,
      // deferRollingStripe=true => schedule.runSdfPass === false; ONLY sdfMaskBits 5 -> 3 triggers SDF).
      const negPhase = step({
        windSpeed: 10,
        timeSeconds: -0.18,
        deferRollingStripe: true,
      });
      assert.equal(
        negPhase.dispatches.length,
        0,
        "Expected pure in-bounds phase step with no stripe dispatch",
      );
      assert.equal(
        negPhase.sdfRan,
        true,
        "Phase step 0 -> -0.01 (mask 1->5) failed to re-trigger SDF",
      );
      const cross = step({
        windSpeed: 10,
        timeSeconds: 0.18,
        deferRollingStripe: true,
      });
      assert.equal(
        cross.dispatches.length,
        0,
        "Expected pure phase crossing with no stripe dispatch",
      );
      assert.equal(
        cross.sdfRan,
        true,
        "Phase boundary crossing -0.01->+0.01 (mask 5->3) failed to re-trigger SDF",
      );
      assert.ok(
        cross.timestampLabels.includes("CloudClipmap Metric 3D SDF (4-Pass)"),
      );

      // Coverage <= 0 toggle clears stale wind bounds so freshly cleared ring re-anchors cleanly.
      step({ coverage: 0, windSpeed: 10, timeSeconds: 0.18 });
      assert.equal(c._rings[0].refillActive, false);
      assert.equal(c._rings[0].windMin, -1);
      assert.equal(c._rings[0].windMax, 1);
    }
    await checkPhaseBoundary(clipMod, advMod);

    // Mutant M4b: omit sdfMaskBits re-trigger -> MUST FAIL
    const mutantM4b = await importMutatedModule(
      CLIPMAP_TS,
      /WebGPUCloudToroidalClipmap\.ts$/,
      (s) =>
        s.replace("sdfMaskBits !== (this._lastSdfWindMaskBits ?? 0)", "false"),
    );
    await assert.rejects(
      () => checkPhaseBoundary(mutantM4b, advMod),
      /failed to re-trigger SDF/,
    );

    // (ii) Mutant M4c: bypass rolling refill on resumingGrid -> MUST FAIL
    const mutantM4c = await importMutatedModule(
      ADVECTION_TS,
      /WebGPUCloudClipmapAdvection\.ts$/,
      (s) =>
        s.replace(
          "if (inputs.resumingGrid)",
          "if (false && inputs.resumingGrid)",
        ),
    );
    await assert.rejects(
      () => checkPhaseBoundary(clipMod, mutantM4c),
      /exceeded 1,024 WGs|visibility wrong/,
    );

    // (iii) Blocker 1 + Mutant M4d: oroHasDirtyRect mid-refill on Frame 3 & Frame 10
    function checkBlocker1(am) {
      const { CloudClipmapAdvectionScheduler } = am;
      const makeR = (cellSizeM) => ({
        cellSizeM,
        initialized: false,
        centerGridX: 0,
        centerGridY: 0,
        lastHardKey: "",
        lastDynamicKey: "",
        sweepRow: 0,
        pendingDynamicSweep: false,
        pendingHardRefresh: false,
      });
      const rings = [makeR(625), makeR(3125)];
      const sched = new CloudClipmapAdvectionScheduler();
      const base = {
        clipmapXY: 128,
        camEast: 0,
        camNorth: 0,
        hardKey: "h",
        dynamicKey: "d",
        oroHasDirtyRect: false,
        oroCoarseCompleted: false,
        oroDirtyMinGx: 0,
        oroDirtyMinGy: -60,
        oroDirtyMaxGx: 2,
        oroDirtyMaxGy: -58,
        resumingGrid: true,
      };
      const applyPlan = (res) => {
        const p = res.ringPlans[0];
        const r = rings[p.ringIndex];
        r.centerGridX = p.targetGx;
        r.centerGridY = p.targetGy;
        if (p.markInitialized) {
          r.initialized = true;
        }
        if (p.advanceHardKey) {
          r.lastHardKey = base.hardKey;
        }
        if (p.advanceDynamicKey) {
          r.lastDynamicKey = base.dynamicKey;
        }
        return p;
      };
      for (let f = 0; f < 2; f++) {
        applyPlan(sched.planFrame(rings, { ...base, nowMs: f * 16 }));
      }
      assert.equal(rings[0].refillRow, 32);
      // Frame 3: dirty rect at gy=-60 overlaps written rows [-64..-32) -> must restart Ring 0 to row 0!
      const f3 = applyPlan(
        sched.planFrame(rings, { ...base, nowMs: 32, oroHasDirtyRect: true }),
      );
      assert.equal(f3.ringIndex, 0);
      assert.equal(
        f3.rects[0].gy0,
        -64,
        "Blocker 1a: Ring 0 failed to restart on overlapping oroHasDirtyRect",
      );
      // Finish Ring 0 (7 more frames) & step 2 frames into Ring 1
      for (let f = 0; f < 9; f++) {
        applyPlan(sched.planFrame(rings, { ...base, nowMs: (f + 4) * 16 }));
      }
      assert.equal(rings[0].initialized, true);
      assert.equal(rings[1].refillActive, true);
      // Inject dirty rect while Ring 1 is refilling -> Ring 0 must re-arm (`initialized = false, refillActive = true`)
      sched.planFrame(rings, { ...base, nowMs: 250, oroHasDirtyRect: true });
      assert.equal(
        rings[0].refillActive,
        true,
        "Blocker 1b: Ring 0 failed to re-arm during Ring 1 refill",
      );
      assert.equal(rings[0].initialized, false);
    }
    checkBlocker1(advMod);
    const mutantM4d = await importMutatedModule(
      ADVECTION_TS,
      /WebGPUCloudClipmapAdvection\.ts$/,
      (s) => s.replace(/inputs\.oroHasDirtyRect/g, "false"),
    );
    assert.throws(() => checkBlocker1(mutantM4d), /Blocker 1/);

    // (iv) Blocker 2 + Mutant M4e: +10,000 m clock jump on Frame 4 with unstarted Ring 1
    function checkBlocker2(am) {
      const { CloudColumnWind } = am;
      const wind = new CloudColumnWind();
      const grid = new Float32Array(64);
      const rings = [
        {
          cellSizeM: 625,
          initialized: false,
          centerGridX: 0,
          centerGridY: 0,
          lastHardKey: "",
          lastDynamicKey: "",
          sweepRow: 0,
          pendingDynamicSweep: false,
          pendingHardRefresh: false,
          refillActive: true,
          refillRow: 48,
          windMin: -1,
          windMax: 1,
        },
        {
          cellSizeM: 3125,
          initialized: false,
          centerGridX: 0,
          centerGridY: 0,
          lastHardKey: "",
          lastDynamicKey: "",
          sweepRow: 0,
          pendingDynamicSweep: false,
          pendingHardRefresh: false,
          refillActive: true,
          refillRow: 0,
          windMin: undefined,
          windMax: undefined,
        },
      ];
      wind.advance(0, rings, grid, 0);
      wind.advance(10000, rings, grid, 16);
      assert.equal(
        wind.centerMeters,
        10000,
        "Blocker 2: _origin failed to snap to exact jump destination",
      );
      assert.equal(rings[1].refillActive, false);
    }
    checkBlocker2(advMod);
    const mutantM4e = await importMutatedModule(
      ADVECTION_TS,
      /WebGPUCloudClipmapAdvection\.ts$/,
      (s) =>
        s.replace(
          "ring.initialized || Boolean(ring.refillActive && (ring.refillRow ?? 0) > 0)",
          "ring.initialized || Boolean(ring.refillActive)",
        ),
    );
    assert.throws(() => checkBlocker2(mutantM4e), /Blocker 2/);

    // (v) Blocker 3 + Mutant M4f: +10-cell pan across Ring 0 refill writes all 16,384 cells of locked window
    function checkBlocker3(am) {
      const { CloudClipmapAdvectionScheduler } = am;
      const rings = [625, 3125].map((cellSizeM) => ({
        cellSizeM,
        initialized: false,
        centerGridX: 0,
        centerGridY: 0,
        lastHardKey: "",
        lastDynamicKey: "",
        sweepRow: 0,
        pendingDynamicSweep: false,
        pendingHardRefresh: false,
      }));
      const sched = new CloudClipmapAdvectionScheduler();
      const written = new Set();
      let lockedCx = null;
      let lockedCy = null;
      for (let f = 0; f < 8; f++) {
        const res = sched.planFrame(rings, {
          clipmapXY: 128,
          camEast: f * 625,
          camNorth: f * 625,
          hardKey: "h",
          dynamicKey: "d",
          nowMs: f * 16,
          oroHasDirtyRect: false,
          oroCoarseCompleted: false,
          oroDirtyMinGx: 0,
          oroDirtyMinGy: 0,
          oroDirtyMaxGx: 0,
          oroDirtyMaxGy: 0,
          resumingGrid: true,
        });
        const p = res.ringPlans[0];
        assert.equal(p.ringIndex, 0);
        if (f === 0) {
          lockedCx = p.targetGx;
          lockedCy = p.targetGy;
        }
        assert.equal(
          p.targetGx,
          lockedCx,
          "Blocker 3: plan.targetGx drifted off locked center",
        );
        assert.equal(
          p.targetGy,
          lockedCy,
          "Blocker 3: plan.targetGy drifted off locked center",
        );
        const r = p.rects[0];
        for (let y = r.gy0; y < r.gy0 + r.rows; y++) {
          for (let x = r.gx0; x < r.gx0 + r.cols; x++) {
            written.add(`${x},${y}`);
          }
        }
        rings[0].centerGridX = p.targetGx;
        rings[0].centerGridY = p.targetGy;
        if (p.markInitialized) {
          rings[0].initialized = true;
        }
      }
      assert.equal(
        written.size,
        128 * 128,
        "Blocker 3: missing cells in Ring 0 locked window",
      );
      for (
        let y = rings[0].centerGridY - 64;
        y < rings[0].centerGridY + 64;
        y++
      ) {
        assert.ok(
          written.has(`${rings[0].centerGridX - 64},${y}`),
          "Blocker 3: stale west edge column",
        );
        assert.ok(
          written.has(`${rings[0].centerGridX + 63},${y}`),
          "Blocker 3: stale east edge column",
        );
      }
    }
    checkBlocker3(advMod);
    const mutantM4f = await importMutatedModule(
      ADVECTION_TS,
      /WebGPUCloudClipmapAdvection\.ts$/,
      (s) =>
        s.replace(
          "targetGx: lockedCx,\n          targetGy: lockedCy,",
          "targetGx: meta.targetGx,\n          targetGy: meta.targetGy,",
        ),
    );
    assert.throws(() => checkBlocker3(mutantM4f), /Blocker 3/);

    // (vi) Wind-on-frame-2 warmup convergence (windSpeed=15 m/s flipping center 0->1 mid-refill)
    {
      const { c, step } = await buildClipmapHarness(clipMod, advMod);
      for (let f = 0; f < 16; f++) {
        const res = step({ windSpeed: 15, timeSeconds: f * 0.1 });
        assert.equal(
          res.u19 > 0,
          f === 15,
          `Wind warmup visibility wrong on frame ${f}`,
        );
      }
      assert.equal(c.ringsInitialized, true);
      assert.equal(c._rings[0].pendingDynamicSweep, true);
      assert.ok(
        c._rings[0].windMin !== undefined && c._rings[0].windMax !== undefined,
      );
      assert.ok(c._rings[0].windMin <= 0 && c._rings[0].windMax >= 1);
    }
  });
});

// ---------------------------------------------------------------------------
// Cycle 2 Tests 5-7: Lid altitude taper (M1c), LEAN glint floor & de-tile/optics
// fast-paths (M2c, M_DETILE_FOAM, M_OPTICS_FASTPATH), and 1,800 km orbit-return
// footprint + ProceduralWeatherMap compute timestamps (M4g).
// ---------------------------------------------------------------------------
describe("Cycle 2+3: Zero-overlap enhanced ocean handover, golden warmth, and weather timestamps", () => {
  const WATER_UB_TS = "Renderer/WebGPU/WebGPUGlobeSurfaceWaterUB.ts";
  const HELPERS_JS = "Scene/OceanSurfacePrimitiveHelpers.js";
  const ATMO_UB_TS = "Renderer/WebGPU/WebGPUOceanAtmosphereUniforms.ts";
  const WEATHER_TS = "Renderer/WebGPU/WebGPUProceduralWeatherMapCompute.ts";

  it("Test 5 (M1c, M1d/M1d-a..d): Zero-overlap 3.5..4.5 km lid taper + 4.6..6.0 km enhanced handover + ad[49] + WGSL", async () => {
    const checkLid = (mod) => {
      const { resolveWaterCameraLanes } = mod;
      const host = {};
      const tp = { enableEnhancedOcean: true, oceanVerticalDatum: "ELLIPSOID" };
      const fs = {
        mode: 3,
        frameNumber: 42,
        oceanFftActive: true,
        oceanFftCoreRadiusM: 11500.0,
      };
      const atH = (h) =>
        resolveWaterCameraLanes(
          host,
          tp,
          { eyeHeight: h, eyeCartographic: { x: 0, y: 0, z: h } },
          fs,
        );
      assert.equal(atH(1200).fftOceanCoreRadiusMeters, 11500.0);
      assert.equal(atH(3500).fftOceanCoreRadiusMeters, 11500.0);
      assert.ok(
        Math.abs(atH(4000).fftOceanCoreRadiusMeters - 5750.0) < 1e-3,
        "Mid-taper 4,000 m must be 5,750 m",
      );
      assert.equal(
        atH(4500).fftOceanCoreRadiusMeters,
        0.0,
        "4,500 m lid radius must reach 0.0",
      );
      assert.equal(atH(8100).fftOceanCoreRadiusMeters, 0.0);
      assert.equal(
        atH(1200).fftOceanCoreRadiusMeters,
        11500.0,
        "Cache failed to invalidate on eyeHeight change",
      );
      return atH;
    };
    const waterUbMod = await importBundledTs(WATER_UB_TS);
    const atH = checkLid(waterUbMod);
    const mutantM1c = await importMutatedModule(
      WATER_UB_TS,
      /WebGPUGlobeSurfaceWaterUB\.ts$/,
      (s) =>
        s.replace(
          "const lidAltKeep = 1.0 - lidT * lidT * (3.0 - 2.0 * lidT);",
          "const lidAltKeep = 1.0;",
        ),
    );
    assert.throws(() => checkLid(mutantM1c), /Mid-taper|lid radius/);

    const helpersMod = await importBundledTs(HELPERS_JS);
    const atmoMod = await importBundledTs(ATMO_UB_TS);
    const checkHandover = (hMod, lidFn, aMod) => {
      const enhGlobe = { enableEnhancedOcean: true };
      const offGlobe = { enableEnhancedOcean: false };
      const scratch = { fadeOut: 99, sleep: true };
      // Zero-allocation reuse on BOTH disabled and enabled branches
      assert.strictEqual(
        hMod.resolveEnhancedOceanHandoverState(undefined, 8100, scratch),
        scratch,
      );
      assert.deepEqual(scratch, { fadeOut: 0, sleep: false });
      assert.strictEqual(
        hMod.resolveEnhancedOceanHandoverState(offGlobe, 12000, scratch),
        scratch,
      );
      assert.deepEqual(scratch, { fadeOut: 0, sleep: false });
      assert.strictEqual(
        hMod.resolveEnhancedOceanHandoverState(enhGlobe, 5300, scratch),
        scratch,
      );
      assert.ok(
        Math.abs(scratch.fadeOut - 0.5) < 1e-6 && scratch.sleep === false,
      );
      // Strict zero-overlap across full altitude sweep
      for (const h of [
        3500, 4000, 4500, 4550, 4600, 4900, 5300, 6000, 6001, 8100, 12000,
        15000,
      ]) {
        const lidR = lidFn(h).fftOceanCoreRadiusMeters;
        const st = hMod.resolveEnhancedOceanHandoverState(enhGlobe, h);
        assert.ok(
          !(lidR > 0 && st.fadeOut > 0),
          `Overlap at h=${h}: lidR=${lidR}, fadeOut=${st.fadeOut}`,
        );
        assert.equal(st.sleep, h >= 6000, `Enhanced sleep mismatch at h=${h}`);
        assert.equal(st.fadeOut, h <= 4600 ? 0 : h >= 6000 ? 1 : st.fadeOut);
      }
      // Negative controls: standalone & non-enhanced stay awake at 8.1 km & 12 km
      for (const g of [undefined, offGlobe]) {
        const prim = { _globe: g, _enhancedHandoverFadeOut: 0.75 };
        assert.equal(hMod.applyEnhancedOceanHandover(prim, 8100), false);
        assert.equal(prim._enhancedHandoverFadeOut, 0.0);
        assert.equal(hMod.applyEnhancedOceanHandover(prim, 12000), false);
      }
      const enhPrim = { _globe: enhGlobe, _enhancedHandoverFadeOut: 0.0 };
      assert.equal(hMod.applyEnhancedOceanHandover(enhPrim, 6000), true);
      assert.equal(enhPrim._enhancedHandoverFadeOut, 1.0);
      // ad[49] packing & neutral default 0.0
      const ad = new Float32Array(52);
      aMod.packOceanAtmosphereUniforms(undefined, {}, undefined, ad);
      assert.equal(ad[49], 0.0, "Neutral ad[49] must be 0.0");
      aMod.packOceanAtmosphereUniforms(
        undefined,
        {},
        { _enhancedHandoverFadeOut: 0.65 },
        ad,
      );
      assert.ok(
        Math.abs(ad[49] - 0.65) < 1e-6,
        "ad[49] must pack _enhancedHandoverFadeOut",
      );
    };
    checkHandover(helpersMod, atH, atmoMod);
    // Mutants M1d-a (lid overlap to 5,200 m), M1d-b (drop enableEnhancedOcean guard), M1d-c (hardcode ad[49]=0)
    const m1da = await importMutatedModule(
      WATER_UB_TS,
      /WebGPUGlobeSurfaceWaterUB\.ts$/,
      (s) =>
        s.replace(
          "(altAboveSea - 3500.0) / 1000.0",
          "(altAboveSea - 3500.0) / 1700.0",
        ),
    );
    assert.throws(
      () =>
        checkHandover(
          helpersMod,
          (h) =>
            m1da.resolveWaterCameraLanes(
              {},
              { enableEnhancedOcean: true, oceanVerticalDatum: "ELLIPSOID" },
              { eyeHeight: h, eyeCartographic: { x: 0, y: 0, z: h } },
              {
                mode: 3,
                frameNumber: 1,
                oceanFftActive: true,
                oceanFftCoreRadiusM: 11500,
              },
            ),
          atmoMod,
        ),
      /Overlap/,
    );
    const m1db = await importMutatedModule(
      HELPERS_JS,
      /OceanSurfacePrimitiveHelpers\.js$/,
      (s) => s.replace("globe?.enableEnhancedOcean !== true ||", "false ||"),
    );
    assert.throws(() => checkHandover(m1db, atH, atmoMod));
    const m1dc = await importMutatedModule(
      ATMO_UB_TS,
      /WebGPUOceanAtmosphereUniforms\.ts$/,
      (s) =>
        s.replace(
          "const rawHandoverFade = source?._enhancedHandoverFadeOut;",
          "const rawHandoverFade = 0.0;",
        ),
    );
    assert.throws(() => checkHandover(helpersMod, atH, m1dc), /ad\[49\]/);
    // Live WGSL Mutant M1d-d: verify OceanSurface.wgsl lines 551/553/855 hdrControl.y gating & edgeAlpha scaling
    const oceanWgsl = readSrc("Shaders/WebGPU/Ocean/OceanSurface.wgsl");
    const evalHandoverWgsl = (src) => {
      const mIn = src.match(/let camAltInBand = ([^;]+);/g) || [];
      const mEa = src.match(/let edgeAlpha = ([^;]+);/);
      assert.equal(mIn.length, 2);
      assert.ok(mEa);
      const stub = `fn _probe(camAltCdlodM: f32, hdrY: f32, rawEdgeAlpha: f32, coastWaterMask: f32) -> vec3<f32> { let oceanAtmo_y = hdrY; let b1 = ${mIn[0].slice(19, -1).replaceAll("oceanAtmo.hdrControl.y", "oceanAtmo_y")}; let b2 = ${mIn[1].slice(19, -1).replaceAll("oceanAtmo.hdrControl.y", "oceanAtmo_y")}; let ea = ${mEa[1].replaceAll("oceanAtmo.hdrControl.y", "oceanAtmo_y")}; return vec3<f32>(select(0.0, 1.0, b1), select(0.0, 1.0, b2), ea); }`;
      return compileFunction(stub, "_probe");
    };
    const pShip = evalHandoverWgsl(oceanWgsl);
    assert.deepEqual(
      [
        pShip(5000, 0.0, 1, 1).x,
        pShip(5000, 0.5, 1, 1).z,
        pShip(5000, 1.0, 1, 1).x,
        pShip(5000, 1.0, 1, 1).y,
        pShip(5000, 1.0, 1, 1).z,
      ],
      [1, 0.5, 0, 0, 0],
    );
    const pMutD = evalHandoverWgsl(
      oceanWgsl.replace(
        " * (1.0 - clamp(oceanAtmo.hdrControl.y, 0.0, 1.0))",
        "",
      ),
    );
    assert.notEqual(pMutD(5000, 0.5, 1, 1).z, 0.5);
  });

  it("Test 6 (M2c, M_DETILE_FOAM, M_OPTICS_FASTPATH, M3c/M3c-a..b): Glint floor, de-tile, optics fast-path & golden-hour mid-field", () => {
    const oceanWgsl = readSrc("Shaders/WebGPU/Ocean/OceanSurface.wgsl");
    const chunksSrc = readSrc("Renderer/WebGPU/WebGPUWgslOceanChunks.ts");
    const evalGlint = (src) => {
      const ggx = compileFunction(src, "celestialDistributionGGX", {
        CELESTIAL_PI: Math.PI,
      });
      const smith = compileFunction(src, "celestialSmithG1", {
        CELESTIAL_PI: Math.PI,
      });
      return compileFunction(src, "evaluateAnisotropicLeanGlintScale", {
        CELESTIAL_PI: Math.PI,
        __functions: { celestialDistributionGGX: ggx, celestialSmithG1: smith },
      })(
        vec(0, 0, 1),
        vec(0, -0.5, Math.sqrt(0.75)),
        vec(0, 0.5, Math.sqrt(0.75)),
        vec(1, 0, 0),
        vec(0, 1, 0),
        vec2(1, 0),
        0.005926,
        0.12,
      );
    };
    assert.ok(
      evalGlint(oceanWgsl) <= 0.002,
      "LEAN glint scale must be <= 0.002",
    );
    const mutantM2c = oceanWgsl.replace("0.001, 4.0);", "0.05, 4.0);");
    assert.notEqual(mutantM2c, oceanWgsl);
    assert.ok(evalGlint(mutantM2c) >= 0.049);
    assert.ok(
      oceanWgsl.includes(
        "if (ocean.foamStrength > 0.0 && altitudeHandover > 1.0e-3)",
      ),
    );
    assert.ok(
      oceanWgsl.includes(
        "evaluateOceanDeTileSlope(input.uv, uvDx, uvDy, activeSlope, slopeSample.z, deTileMix1, deTileMix2, dryEarlyOut)",
      ),
    );
    assert.ok(
      chunksSrc.includes("fn evaluateOceanDeTileSlope(") &&
        chunksSrc.includes("textureSampleGrad(SlopeMap"),
    );
    const opticsIdx = chunksSrc.indexOf(
      "fn evaluateOceanSkyAndSubsurfaceOptics",
    );
    const opticsWgsl = chunksSrc.slice(
      opticsIdx,
      chunksSrc.indexOf("fn sampleFoamLaceLut", opticsIdx),
    );
    let bodyCalls = 0;
    const wgslMix = (a, b, t) =>
      typeof a === "number"
        ? a + (b - a) * t
        : vec(
            a.x + (b.x - a.x) * t,
            a.y + (b.y - a.y) * t,
            a.z + (b.z - a.z) * t,
          );
    const fnOptics = compileFunction(
      opticsWgsl,
      "evaluateOceanSkyAndSubsurfaceOptics",
      {
        __functions: {
          mix: wgslMix,
          OceanHalf: (x) => x,
          OceanHalf3: (a, b, c) => (b === undefined ? a : vec(a, b, c)),
          evaluateOceanWaterBodyOptics: () => {
            bodyCalls++;
            return vec(0.01, 0.08, 0.14);
          },
        },
      },
    );
    const out = fnOptics(
      vec(0.04, 0.35, 0.42),
      vec(0.01, 0.05, 0.12),
      0.5,
      0.6,
      1.2,
      50.0,
      1.0,
      0.15,
      0.7,
      0.1,
      0.2,
      0.0,
      1.0,
      0.0,
      vec(0.02, 0.11, 0.22),
      1.0,
    );
    assert.equal(bodyCalls, 0);
    assert.ok(out.z > 0.1);
    // M3c: golden-hour-gated farGlobeHandover & non-eager roughness-1.0 sky probe
    const mGm = oceanWgsl.match(/let goldenMidGate = ([^;]+);/);
    const mFg = oceanWgsl.match(/let farGlobeHandover = ([^;]+);/);
    assert.ok(mGm && mFg, "Missing goldenMidGate / farGlobeHandover");
    assert.ok(
      oceanWgsl.includes(
        "if (goldenMidGate > 1.0e-3) { farSkyProbe = mix(liveSkyCloudProbe, sampleOceanSkyCloudProbe(",
      ),
      "Roughness-1.0 probe must sit inside uniform/branch `if`, never eager select()",
    );
    const evalGolden = (fgExpr) =>
      compileFunction(
        `fn _g(sunElev: f32, eyeDist: f32) -> vec2<f32> { let dayWeight = smoothstep(-0.08, 0.28, sunElev); let goldenWeight = smoothstep(-0.06, 0.08, sunElev) * (1.0 - smoothstep(0.16, 0.34, sunElev)); let goldenMidGate = ${mGm[1]}; let farGlobeHandover = ${fgExpr}; return vec2<f32>(goldenMidGate, farGlobeHandover); }`,
        "_g",
        { __functions: { mix: wgslMix } },
      );
    const gShip = evalGolden(mFg[1]);
    assert.ok(
      gShip(0.0605, 11600).x > 0.99 && gShip(0.0605, 11600).y > 0.25,
      "P6 golden hour must activate mid-field warmth",
    );
    for (const sunE of [0.392, 0.381, 0.75, -0.379]) {
      assert.equal(gShip(sunE, 11600).x, 0.0);
      assert.equal(gShip(sunE, 11600).y, 0.0);
    }
    // Mutant M3c-a (revert to unconditional 18..55 km) & M3c-b (eager select)
    assert.equal(
      evalGolden(
        "smoothstep(18000.0, 55000.0, eyeDist) * max(dayWeight, goldenWeight * 0.75)",
      )(0.0605, 11600).y,
      0.0,
    );
    assert.ok(
      !/select\([^;]*sampleOceanSkyCloudProbe\([^;]*1\.0\)/.test(oceanWgsl),
    );
  });

  it("Test 7 (M4g): 1,800 km orbit park hits lod.grid===0 and weather compute timestamp contract", async () => {
    const { cloudColumnLod } = await importBundledTs(CLIPMAP_TS);
    const pxWidth = (altM) =>
      (2 * altM * Math.tan((30 * Math.PI) / 180)) / 1920;
    assert.ok(cloudColumnLod(pxWidth(450000)).grid > 0.7);
    assert.equal(cloudColumnLod(pxWidth(1500000)).grid, 0);
    assert.equal(cloudColumnLod(pxWidth(1800000)).grid, 0);
    const checkWeatherTs = (mod) => {
      const { WebGPUProceduralWeatherMapCompute } = mod;
      globalThis.GPUTextureUsage = globalThis.GPUTextureUsage ?? {
        STORAGE_BINDING: 8,
      };
      const { device } = createFakeGpuDevice();
      Object.assign(device, {
        createComputePipeline: () => ({ getBindGroupLayout: () => ({}) }),
        createBindGroupLayout: () => ({}),
        createPipelineLayout: () => ({}),
        createShaderModule: () => ({}),
        createBindGroup: () => ({}),
        createCommandEncoder: () => ({
          beginComputePass: () => ({
            setPipeline() {},
            setBindGroup() {},
            dispatchWorkgroups() {},
            end() {},
          }),
          finish: () => ({}),
        }),
      });
      const comp = new WebGPUProceduralWeatherMapCompute(device);
      Object.assign(comp, {
        _pipelinesRequested: true,
        _pass1Pipeline: {},
        _pass2Pipeline: {},
        _pass1Bgl: {},
        _pass2Bgl: {},
        _paramsBuffer: {},
      });
      const tex = { usage: 8, createView: () => ({}) };
      const tsLabels = [];
      const extEnc = {
        beginComputePass: () => ({
          setPipeline() {},
          setBindGroup() {},
          dispatchWorkgroups() {},
          end() {},
        }),
      };
      assert.equal(
        comp.updateIntoTexture(tex, 128, 64, {
          utcMs: 1e12,
          needsUpload: true,
          encoder: extEnc,
          withComputePassTimestamps: (d) => {
            tsLabels.push(d.label);
            return d;
          },
        }),
        "dispatched",
      );
      assert.deepEqual(tsLabels, [
        "ProceduralWeatherMap-Generate",
        "ProceduralWeatherMap-PolarLowPass",
      ]);
      tsLabels.length = 0;
      comp.updateIntoTexture(tex, 128, 64, {
        utcMs: 1e12 + 600000,
        needsUpload: true,
        encoder: null,
        withComputePassTimestamps: (d) => {
          tsLabels.push(d.label);
          return d;
        },
      });
      assert.deepEqual(tsLabels, []);
    };
    checkWeatherTs(await importBundledTs(WEATHER_TS));
    const mutantM4g = await importMutatedModule(
      WEATHER_TS,
      /WebGPUProceduralWeatherMapCompute\.ts$/,
      (s) => s.replace("wrapTs ? wrapTs(pass1Desc) : pass1Desc", "pass1Desc"),
    );
    assert.throws(() => checkWeatherTs(mutantM4g));
  });
});
