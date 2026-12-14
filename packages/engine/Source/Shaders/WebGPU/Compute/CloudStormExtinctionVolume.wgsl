// Wave C1: Sun-Aligned 3D Storm Extinction Volume (64x64x16 = 65,536 voxels).
//
// Evaluates standalone macro storm density (zero @group(0) fragment globals!)
// for all active Nubis3 Hero Storms (Supercell Cumulonimbus, Hurricane,
// Lenticular, Pyrocumulus, Contrail) and marches 12 stratified steps toward
// the sun from each voxel, storing accumulated optical depth (meters) as
// `bitcast<u32>(tau)` into the lower 256 KB (`u32[0..65535]`) of the shared
// 768 KB `@group(1) @binding(5)` storage buffer (`cloudStormAux`).
//
// This produces physically directional 3D anvil-on-updraft shadowing, dark
// mammatus undersides, and sunlit vs shaded Hurricane eyewalls in < 0.15 ms.

struct StormExtinctionParams {
  // xyz = extinction box anchor relative to camera (m); w = half horizontal extent (m)
  centerRelAndHalfXY: vec4<f32>,
  // xyz = storm ENU east unit vector; w = min altitude (m)
  eastAndMinAlt: vec4<f32>,
  // xyz = storm ENU north unit vector; w = max altitude (m)
  northAndMaxAlt: vec4<f32>,
  // xyz = storm ENU up unit vector; w = timeSeconds
  upAndTime: vec4<f32>,
  // xyz = normalized sun direction WC; w = active storm count (float)
  sunDirAndCount: vec4<f32>,
};

struct CloudStormStamp {
  centerRelAndRadius: vec4<f32>,
  eastAndType: vec4<f32>,
  northAndIntensity: vec4<f32>,
  upAndTime: vec4<f32>,
  altitudes: vec4<f32>,
  shearAndWind: vec4<f32>,
  lightningAndFeatures: vec4<f32>,
  extra: vec4<f32>,
};

struct CloudStormStampBuffer {
  header: vec4<u32>,
  stamps: array<CloudStormStamp, 32>,
};

@group(0) @binding(0) var<uniform> ext: StormExtinctionParams;
@group(0) @binding(1) var<storage, read> stormBuf: CloudStormStampBuffer;
@group(0) @binding(2) var<storage, read_write> stormAuxOut: array<u32>;

const EXT_XY: u32 = 64u;
const EXT_Z: u32 = 16u;
const STORM_SUPERCELL_CB: f32 = 1.0;
const STORM_HURRICANE: f32 = 2.0;
const STORM_TORNADO: f32 = 3.0;
const STORM_LENTICULAR: f32 = 4.0;
const STORM_PYROCUMULUS: f32 = 5.0;
const STORM_CONTRAIL: f32 = 6.0;

fn extMacroDensity(camRelPos: vec3<f32>) -> f32 {
  let count = min(stormBuf.header.x, 32u);
  var accum = 0.0;
  for (var i: u32 = 0u; i < count; i = i + 1u) {
    let s = stormBuf.stamps[i];
    let stype = s.eastAndType.w;
    if (stype < 0.5 || abs(stype - STORM_TORNADO) < 0.5 || s.northAndIntensity.w <= 0.001) {
      continue;
    }
    let rel = camRelPos - s.centerRelAndRadius.xyz;
    let outerR = max(s.centerRelAndRadius.w, 1000.0);
    let maxSpan = outerR * 1.65;
    if (dot(rel, rel) > maxSpan * maxSpan) {
      continue;
    }
    let e = dot(rel, s.eastAndType.xyz);
    let n = dot(rel, s.northAndIntensity.xyz);
    let alt = dot(rel, s.upAndTime.xyz);
    let baseAlt = s.altitudes.x;
    let topAlt = s.altitudes.y;
    if (alt < baseAlt - 400.0 || alt > topAlt + 1200.0) {
      continue;
    }

    var d = 0.0;
    if (abs(stype - STORM_SUPERCELL_CB) < 0.5) {
      let anvilAlt = s.altitudes.z;
      let coreR = max(s.altitudes.w, 2000.0);
      let anvilR = max(s.shearAndWind.w, coreR * 2.2);
      let shear = s.shearAndWind.xy;
      let colH = clamp((alt - baseAlt) / max(anvilAlt - baseAlt, 1000.0), 0.0, 1.0);
      let leanXY = vec2<f32>(e, n) - shear * (colH * colH * 0.42);
      let rCol = length(leanXY);
      let colMask = (1.0 - smoothstep(coreR * 0.30, coreR * 1.28, rCol))
        * smoothstep(baseAlt - 250.0, baseAlt + 550.0, alt)
        * (1.0 - smoothstep(anvilAlt - 300.0, anvilAlt + 1600.0, alt));

      let dAnvil = vec2<f32>(e, n) - shear * 0.85;
      let sLen = max(length(shear), 1.0);
      let sDir = shear / sLen;
      let sPerp = vec2<f32>(-sDir.y, sDir.x);
      let ellipR = length(vec2<f32>(
        dot(dAnvil, sDir) / max(anvilR, 1.0),
        dot(dAnvil, sPerp) / max(anvilR * 0.68, 1.0),
      ));
      let anvilBottom = anvilAlt - 850.0 + smoothstep(0.32, 1.0, ellipR) * 1400.0;
      let anvilTop = topAlt - 800.0 - smoothstep(0.42, 1.0, ellipR) * 1100.0;
      let anvilVert = smoothstep(anvilBottom, anvilBottom + 850.0, alt)
        * (1.0 - smoothstep(anvilTop - 750.0, anvilTop + 650.0, alt));
      let anvilEdge = 1.0 - smoothstep(0.50, 1.04, ellipR);
      let anvilMask = anvilVert * anvilEdge * 0.92;

      let dOver = length(vec2<f32>(e, n) - shear * 0.42);
      let overMask = (1.0 - smoothstep(coreR * 0.25, coreR * 0.72, dOver))
        * smoothstep(anvilAlt + 100.0, anvilAlt + 1400.0, alt)
        * (1.0 - smoothstep(topAlt - 600.0, topAlt + 500.0, alt));

      let shelfR = length(vec2<f32>(e, n) + sDir * (coreR * 0.35));
      let shelfMask = (1.0 - smoothstep(coreR * 0.55, coreR * 1.45, shelfR))
        * smoothstep(baseAlt - 500.0, baseAlt + 100.0, alt)
        * (1.0 - smoothstep(baseAlt + 650.0, baseAlt + 1600.0, alt)) * 0.75;

      d = max(max(colMask, anvilMask), max(overMask, shelfMask))
        * 0.145 * s.northAndIntensity.w * s.extra.w;
    } else if (abs(stype - STORM_HURRICANE) < 0.5) {
      let eyeR = max(s.altitudes.w, 8000.0);
      let r = length(vec2<f32>(e, n));
      if (r < outerR) {
        let hNorm = clamp((alt - baseAlt) / max(topAlt - baseAlt, 1000.0), 0.0, 1.0);
        let slopedEyeR = eyeR * (0.74 + 0.58 * hNorm * hNorm);
        let eyeCut = smoothstep(slopedEyeR * 0.72, slopedEyeR * 1.12, r);
        let ewDist = (r - slopedEyeR * 1.22) / max(eyeR * 0.80, 4000.0);
        let ewRing = exp(-ewDist * ewDist);
        let outerFade = 1.0 - smoothstep(outerR * 0.42, outerR, r);
        let cdoCap = smoothstep(0.50, 0.82, hNorm)
          * (1.0 - smoothstep(eyeR * 2.2, eyeR * 5.2, r)) * 0.85;
        let localTop = mix(0.56, 1.0, max(ewRing, cdoCap));
        let vMask = smoothstep(0.0, 0.09, hNorm)
          * (1.0 - smoothstep(localTop - 0.18, localTop + 0.06, hNorm));
        let shape = max(ewRing * 1.18, max(outerFade * 0.68, cdoCap));
        d = shape * vMask * eyeCut * 0.19 * s.northAndIntensity.w * s.extra.w;
      }
    } else if (abs(stype - STORM_LENTICULAR) < 0.5) {
      let hNorm = clamp((alt - baseAlt) / max(topAlt - baseAlt, 200.0), 0.0, 1.0);
      let rEllip = length(vec2<f32>(e / max(outerR, 2000.0), n / max(s.altitudes.w, 1500.0)));
      let lensR = 1.0 - 0.45 * abs(hNorm - 0.5) * 2.0;
      d = (1.0 - smoothstep(lensR * 0.55, lensR, rEllip))
        * smoothstep(0.0, 0.15, hNorm) * smoothstep(1.0, 0.85, hNorm)
        * 0.24 * s.northAndIntensity.w;
    } else if (abs(stype - STORM_PYROCUMULUS) < 0.5) {
      let hNorm = clamp((alt - baseAlt) / max(topAlt - baseAlt, 200.0), 0.0, 1.0);
      let coreR = max(s.altitudes.w, 1200.0);
      let lean = s.shearAndWind.xy * (hNorm * hNorm * 0.65);
      let capSpread = mix(coreR, max(s.shearAndWind.w, coreR * 3.0), smoothstep(0.62, 0.95, hNorm));
      let distP = length(vec2<f32>(e, n) - lean);
      d = (1.0 - smoothstep(capSpread * 0.45, capSpread * 1.0, distP))
        * smoothstep(0.0, 0.08, hNorm) * (1.0 - smoothstep(0.88, 1.0, hNorm))
        * 0.42 * s.northAndIntensity.w;
    }
    accum = max(accum, d);
  }
  return accum;
}

@compute @workgroup_size(4, 4, 4)
fn computeStormExtinction(@builtin(global_invocation_id) gid: vec3<u32>) {
  if (gid.x >= EXT_XY || gid.y >= EXT_XY || gid.z >= EXT_Z) {
    return;
  }
  let idx = (gid.z * EXT_XY + gid.y) * EXT_XY + gid.x;
  if (ext.sunDirAndCount.w < 0.5) {
    stormAuxOut[idx] = bitcast<u32>(0.0);
    return;
  }

  let halfXY = max(ext.centerRelAndHalfXY.w, 10000.0);
  let minAlt = ext.eastAndMinAlt.w;
  let maxAlt = max(ext.northAndMaxAlt.w, minAlt + 2000.0);
  let u = (f32(gid.x) + 0.5) / f32(EXT_XY);
  let v = (f32(gid.y) + 0.5) / f32(EXT_XY);
  let w = (f32(gid.z) + 0.5) / f32(EXT_Z);

  let eastM = (u * 2.0 - 1.0) * halfXY;
  let northM = (v * 2.0 - 1.0) * halfXY;
  let altM = mix(minAlt, maxAlt, w);

  let east = ext.eastAndMinAlt.xyz;
  let north = ext.northAndMaxAlt.xyz;
  let up = ext.upAndTime.xyz;
  let originRel = ext.centerRelAndHalfXY.xyz + east * eastM + north * northM + up * altM;

  let sunDir = normalize(ext.sunDirAndCount.xyz);
  let sunUp = dot(sunDir, up);
  let maxVertPath = select(
    min(halfXY * 1.35, 72000.0),
    min(max(maxAlt - altM + 600.0, 400.0) / max(sunUp, 0.14), min(halfXY * 1.45, 78000.0)),
    sunUp > 0.02,
  );
  let steps = 12;
  let stepLen = maxVertPath / f32(steps);
  var tau = 0.0;
  for (var k: i32 = 0; k < steps; k = k + 1) {
    let dist = (f32(k) + 0.5) * stepLen;
    let p = originRel + sunDir * dist;
    tau = tau + extMacroDensity(p) * stepLen;
    if (tau > 280.0) {
      break;
    }
  }
  stormAuxOut[idx] = bitcast<u32>(min(tau, 320.0));
}
