/**
 * Companion WGSL include chunks for `OceanSurface.wgsl` extracted from the
 * monolithic ocean surface shader to keep both `OceanSurface.wgsl` and
 * `WebGPUWgslIncludeChunks.ts` comfortably below the 1,000-line ceiling.
 *
 * @module WebGPUWgslOceanChunks
 */

const CSM_OCEAN_CDLOD_SLOPE_FOAM = /* wgsl */ `
fn sampleMultiCascadeSlopeCdlod(uv: vec2<f32>, detailFade: f32) -> vec4<f32> {
  let uvDx = dpdx(uv); let uvDy = dpdy(uv); let ls = resolvedCascadeLengths();
  let s0 = textureSampleGrad(SlopeMap, DisplacementSampler, uv, 0, uvDx, uvDy);
  if (detailFade <= 1.0e-3) { return vec4<f32>(s0.x, s0.y, max(s0.z, s0.x * s0.x + s0.y * s0.y), clamp(s0.w, 0.0, 1.0)); }
  let r01 = ls.x / ls.y; let r02 = ls.x / ls.z;
  let w1 = smoothstep(0.0, 0.15, detailFade) * (0.35 + 0.65 * detailFade); let w2 = detailFade;
  let s1 = textureSampleGrad(SlopeMap, DisplacementSampler, uv * r01, 1, uvDx * r01, uvDy * r01);
  let uv2Raw = uv * r02; let dx2Raw = uvDx * r02; let dy2Raw = uvDy * r02;
  let uv2 = vec2<f32>(uv2Raw.x * CASCADE_L2_COS - uv2Raw.y * CASCADE_L2_SIN, uv2Raw.x * CASCADE_L2_SIN + uv2Raw.y * CASCADE_L2_COS);
  let dx2 = vec2<f32>(dx2Raw.x * CASCADE_L2_COS - dx2Raw.y * CASCADE_L2_SIN, dx2Raw.x * CASCADE_L2_SIN + dx2Raw.y * CASCADE_L2_COS);
  let dy2 = vec2<f32>(dy2Raw.x * CASCADE_L2_COS - dy2Raw.y * CASCADE_L2_SIN, dy2Raw.x * CASCADE_L2_SIN + dy2Raw.y * CASCADE_L2_COS);
  let s2Raw = textureSampleGrad(SlopeMap, DisplacementSampler, uv2, 2, dx2, dy2);
  let s2 = vec4<f32>(s2Raw.x * CASCADE_L2_COS + s2Raw.y * CASCADE_L2_SIN, -s2Raw.x * CASCADE_L2_SIN + s2Raw.y * CASCADE_L2_COS, s2Raw.z, s2Raw.w);
  let sx = s0.x + s1.x * w1 + s2.x * w2; let sy = s0.y + s1.y * w1 + s2.y * w2;
  let m0 = max(0.0, s0.z - (s0.x * s0.x + s0.y * s0.y));
  let m1 = max(0.0, s1.z - (s1.x * s1.x + s1.y * s1.y)) * (w1 * w1);
  let m2 = max(0.0, s2.z - (s2.x * s2.x + s2.y * s2.y)) * (w2 * w2);
  return vec4<f32>(sx, sy, sx * sx + sy * sy + m0 + m1 + m2, clamp(s0.w + s1.w * 0.75 * w1 + s2.w * 0.55 * w2, 0.0, 1.0));
}
fn samplePersistentFoamCdlod(uv: vec2<f32>, detailFade: f32) -> f32 {
  let f0 = textureSampleLevel(FoamMap, DisplacementSampler, uv, 0, 0.0).x;
  if (detailFade <= 1.0e-3) { return clamp(f0, 0.0, 1.0); }
  let w1Foam = smoothstep(0.0, 0.15, detailFade) * (0.45 + 0.55 * detailFade);
  let ls = resolvedCascadeLengths();
  let f1 = textureSampleLevel(FoamMap, DisplacementSampler, uv * (ls.x / ls.y), 1, 0.0).x * w1Foam;
  let uv2Raw = uv * (ls.x / ls.z);
  let uv2 = vec2<f32>(uv2Raw.x * CASCADE_L2_COS - uv2Raw.y * CASCADE_L2_SIN, uv2Raw.x * CASCADE_L2_SIN + uv2Raw.y * CASCADE_L2_COS);
  let f2 = textureSampleLevel(FoamMap, DisplacementSampler, uv2, 2, 0.0).x * detailFade * 0.85;
  return clamp(max(f0, max(f1, f2)), 0.0, 1.0);
}
fn sampleMultiBandDispCdlodDetail(uv: vec2<f32>, detailFade: f32, vertexSpacingM: f32, d0: vec4<f32>) -> vec4<f32> {
  if (detailFade <= 1.0e-3) { return d0; }
  let ls = resolvedCascadeLengths();
  let w1 = smoothstep(0.0, 0.15, detailFade) * (0.35 + 0.65 * detailFade);
  let d1 = textureSampleLevel(Displacement, DisplacementSampler, uv * (ls.x / ls.y), 1, computeCascadeMipLevel(vertexSpacingM, ls.y)) * w1;
  let uv2Raw = uv * (ls.x / ls.z);
  let uv2 = vec2<f32>(uv2Raw.x * CASCADE_L2_COS - uv2Raw.y * CASCADE_L2_SIN, uv2Raw.x * CASCADE_L2_SIN + uv2Raw.y * CASCADE_L2_COS);
  let d2Raw = textureSampleLevel(Displacement, DisplacementSampler, uv2, 2, computeCascadeMipLevel(vertexSpacingM, ls.z)) * detailFade;
  return d0 + d1 + vec4<f32>(d2Raw.x * CASCADE_L2_COS + d2Raw.z * CASCADE_L2_SIN, d2Raw.y, -d2Raw.x * CASCADE_L2_SIN + d2Raw.z * CASCADE_L2_COS, d2Raw.w);
}
`.trim();

const CSM_OCEAN_SURFACE_AUX = /* wgsl */ `
fn applyMarangoniCapillaryDamping(slopeSample: vec4<f32>, persistentFoam: f32, detailFade: f32) -> vec4<f32> {
  let damp = 1.0 - 0.55 * clamp(persistentFoam, 0.0, 1.0) * clamp(detailFade, 0.0, 1.0);
  let sx = slopeSample.x * damp; let sy = slopeSample.y * damp;
  let subVar = max(0.0, slopeSample.z - (slopeSample.x * slopeSample.x + slopeSample.y * slopeSample.y)) * (damp * damp);
  return vec4<f32>(sx, sy, sx * sx + sy * sy + subVar, slopeSample.w);
}
fn sampleWakeScrollField(relAnchor: vec3<f32>, surfEast: vec3<f32>, surfNorth: vec3<f32>, detailFade: f32) -> vec4<f32> {
  if (detailFade <= 1.0e-3 || ocean.vesselWakeParams.x <= 0.5 || ocean.vesselWakeParams.y <= 1.0e-4) { return vec4<f32>(0.0); }
  let uv = vec2<f32>(dot(relAnchor, surfEast), dot(relAnchor, surfNorth)) / 1024.0 + vec2<f32>(0.5);
  if (uv.x < 0.0 || uv.x > 1.0 || uv.y < 0.0 || uv.y > 1.0) { return vec4<f32>(0.0); }
  let win = 1.0 - smoothstep(0.42, 0.50, max(abs(uv.x - 0.5), abs(uv.y - 0.5)));
  return textureSampleLevel(WakeScrollField, DisplacementSampler, uv, 0.0) * (win * detailFade * clamp(ocean.vesselWakeParams.y, 0.0, 1.5));
}
fn unpackSurfaceFlowTexel(idx: u32) -> vec4<f32> {
  let packed = surfaceFlowBuffer.texels[idx];
  let uv = unpack2x16float(packed.x);
  let st = unpack2x16float(packed.y);
  return vec4<f32>(uv.x, uv.y, st.x, st.y);
}
fn sampleSurfaceFlowClipmap(posRelEye: vec3<f32>) -> vec4<f32> {
  if (surfaceFlowBuffer.header0.x <= 0.5) { return vec4<f32>(0.0); }
  let w0 = max(u32(surfaceFlowBuffer.header0.y + 0.5), 1u);
  let h0 = max(u32(surfaceFlowBuffer.header0.z + 0.5), 1u);
  let n1 = u32(surfaceFlowBuffer.header0.w + 0.5);
  let totalLen = arrayLength(&surfaceFlowBuffer.texels);
  let r0Count = w0 * h0;
  if (totalLen < r0Count) {
    return vec4<f32>(surfaceFlowBuffer.header2.x, surfaceFlowBuffer.header2.y, surfaceFlowBuffer.header2.w, surfaceFlowBuffer.header2.z);
  }
  let lonLat = oceanFragmentLonLatRad(posRelEye);
  let u0 = fract((lonLat.x + 3.14159265359) * 0.15915494309) * f32(w0) - 0.5;
  let v0 = clamp((lonLat.y + 1.57079632679) * 0.31830988618, 0.0, 1.0) * f32(h0) - 0.5;
  let ix0 = i32(floor(u0));
  let iy0 = clamp(i32(floor(v0)), 0, i32(h0) - 1);
  let iy1 = min(iy0 + 1, i32(h0) - 1);
  let x0 = u32(((ix0 % i32(w0)) + i32(w0)) % i32(w0));
  let x1 = (x0 + 1u) % w0;
  let fx0 = fract(u0);
  let fy0 = clamp(v0 - f32(iy0), 0.0, 1.0);
  let s00 = unpackSurfaceFlowTexel(u32(iy0) * w0 + x0);
  let s10 = unpackSurfaceFlowTexel(u32(iy0) * w0 + x1);
  let s01 = unpackSurfaceFlowTexel(u32(iy1) * w0 + x0);
  let s11 = unpackSurfaceFlowTexel(u32(iy1) * w0 + x1);
  var outFlow = mix(mix(s00, s10, fx0), mix(s01, s11, fx0), fy0);
  let invLon1 = surfaceFlowBuffer.header1.z;
  let invLat1 = surfaceFlowBuffer.header1.w;
  if (n1 > 1u && invLon1 > 0.0 && invLat1 > 0.0 && totalLen >= r0Count + n1 * n1) {
    let lx = oceanToroidalWrapLonDelta(lonLat.x - surfaceFlowBuffer.header1.x) * invLon1;
    let ly = (lonLat.y - surfaceFlowBuffer.header1.y) * invLat1;
    if (lx > 0.0 && lx < 1.0 && ly > 0.0 && ly < 1.0) {
      let edgeDist = min(min(lx, 1.0 - lx), min(ly, 1.0 - ly));
      let w1 = smoothstep(0.0, 0.15, edgeDist);
      let u1 = lx * f32(n1) - 0.5;
      let v1 = ly * f32(n1) - 0.5;
      let rx0 = u32(clamp(i32(floor(u1)), 0, i32(n1) - 1));
      let rx1 = min(rx0 + 1u, n1 - 1u);
      let ry0 = u32(clamp(i32(floor(v1)), 0, i32(n1) - 1));
      let ry1 = min(ry0 + 1u, n1 - 1u);
      let fx1 = clamp(u1 - f32(rx0), 0.0, 1.0);
      let fy1 = clamp(v1 - f32(ry0), 0.0, 1.0);
      let r00 = unpackSurfaceFlowTexel(r0Count + ry0 * n1 + rx0);
      let r10 = unpackSurfaceFlowTexel(r0Count + ry0 * n1 + rx1);
      let r01 = unpackSurfaceFlowTexel(r0Count + ry1 * n1 + rx0);
      let r11 = unpackSurfaceFlowTexel(r0Count + ry1 * n1 + rx1);
      let r1Val = mix(mix(r00, r10, fx1), mix(r01, r11, fx1), fy1);
      outFlow = mix(outFlow, r1Val, w1);
    }
  }
  return outFlow;
}
fn evaluateOceanDeTileSlope(uv: vec2<f32>, uvDx: vec2<f32>, uvDy: vec2<f32>, activeSlope: vec4<f32>, slopeZ: f32, deTileMix1: f32, deTileMix2: f32, dryEarlyOut: bool) -> vec3<f32> {
  var dtSx = activeSlope.x; var dtSy = activeSlope.y;
  var vInternal = max(0.0, slopeZ - (activeSlope.x * activeSlope.x + activeSlope.y * activeSlope.y));
  var vBetween = 0.0;
  let m1 = select(0.0, clamp(deTileMix1, 0.0, 1.0), !dryEarlyOut && deTileMix1 > 1.0e-3);
  let m2 = select(0.0, clamp(deTileMix2, 0.0, 1.0), !dryEarlyOut && deTileMix2 > 1.0e-3);
  if (m1 <= 1.0e-3 && m2 <= 1.0e-3) { return vec3<f32>(dtSx, dtSy, vInternal); }
  if (m1 > 1.0e-3) {
    let uvRot = vec2<f32>(uv.x * 0.58151 - uv.y * 0.44460 + 0.371, uv.x * 0.44460 + uv.y * 0.58151 - 0.219);
    let dxRot = vec2<f32>(uvDx.x * 0.58151 - uvDx.y * 0.44460, uvDx.x * 0.44460 + uvDx.y * 0.58151);
    let dyRot = vec2<f32>(uvDy.x * 0.58151 - uvDy.y * 0.44460, uvDy.x * 0.44460 + uvDy.y * 0.58151);
    let sRot = textureSampleGrad(SlopeMap, DisplacementSampler, uvRot, 0, dxRot, dyRot);
    let sUnrot = vec2<f32>(sRot.x * 0.79441 + sRot.y * 0.60738, -sRot.x * 0.60738 + sRot.y * 0.79441);
    let vRot = max(0.0, sRot.z - (sRot.x * sRot.x + sRot.y * sRot.y));
    let dx1 = dtSx - sUnrot.x; let dy1 = dtSy - sUnrot.y;
    vInternal = mix(vInternal, vRot, m1);
    vBetween = vBetween * (1.0 - m1) + m1 * (1.0 - m1) * (dx1 * dx1 + dy1 * dy1);
    dtSx = mix(dtSx, sUnrot.x, m1); dtSy = mix(dtSy, sUnrot.y, m1);
  }
  if (m2 > 1.0e-3) {
    let uvRot2 = vec2<f32>(uv.x * 0.30535 + uv.y * 0.41720 - 0.413, -uv.x * 0.41720 + uv.y * 0.30535 + 0.287);
    let dxRot2 = vec2<f32>(uvDx.x * 0.30535 + uvDx.y * 0.41720, -uvDx.x * 0.41720 + uvDx.y * 0.30535);
    let dyRot2 = vec2<f32>(uvDy.x * 0.30535 + uvDy.y * 0.41720, -uvDy.x * 0.41720 + uvDy.y * 0.30535);
    let sRot2 = textureSampleGrad(SlopeMap, DisplacementSampler, uvRot2, 0, dxRot2, dyRot2);
    let sUnrot2 = vec2<f32>(sRot2.x * 0.59061 - sRot2.y * 0.80696, sRot2.x * 0.80696 + sRot2.y * 0.59061);
    let vRot2 = max(0.0, sRot2.z - (sRot2.x * sRot2.x + sRot2.y * sRot2.y));
    let dx2 = dtSx - sUnrot2.x; let dy2 = dtSy - sUnrot2.y;
    vInternal = mix(vInternal, vRot2, m2);
    vBetween = vBetween * (1.0 - m2) + m2 * (1.0 - m2) * (dx2 * dx2 + dy2 * dy2);
    dtSx = mix(dtSx, sUnrot2.x, m2); dtSy = mix(dtSy, sUnrot2.y, m2);
  }
  let w0 = (1.0 - m1) * (1.0 - m2);
  let w1 = m1 * (1.0 - m2);
  let w2 = m2;
  let sumW2 = w0 * w0 + w1 * w1 + w2 * w2;
  let rmsGain = select(1.0, mix(1.0, clamp(inverseSqrt(max(sumW2, 0.25)), 1.0, 1.38), 0.65), m1 > 1.0e-3 || m2 > 1.0e-3);
  let betweenScale = select(0.0, clamp((1.0 - rmsGain * rmsGain * sumW2) / max(1.0 - sumW2, 1.0e-4), 0.0, 1.0), sumW2 < 0.9999);
  let dtVar = max(0.0, vInternal + vBetween * betweenScale);
  return vec3<f32>(dtSx * rmsGain, dtSy * rmsGain, dtVar);
}
`.trim();

const CSM_OCEAN_OPTICS_AND_FOAM = /* wgsl */ `
fn sampleOceanOctSkyProbe(reflectDir: vec3<f32>, east: vec3<f32>, north: vec3<f32>, upDir: vec3<f32>) -> vec4<f32> {
  if (oceanAtmo.octSkyZenithTint.w <= 0.0) { return vec4<f32>(0.0, 0.0, 0.0, 0.0); }
  let e = dot(reflectDir, east); let n = dot(reflectDir, north); let u = max(dot(reflectDir, upDir), 0.0);
  let invL1 = 1.0 / max(abs(e) + abs(n) + abs(u), 1.0e-6);
  let gx = clamp((e * invL1 * 0.5 + 0.5) * 3.0, 0.0, 3.0); let gy = clamp((n * invL1 * 0.5 + 0.5) * 3.0, 0.0, 3.0);
  let wx = vec4<f32>(max(0.0, 1.0 - abs(gx - 0.0)), max(0.0, 1.0 - abs(gx - 1.0)), max(0.0, 1.0 - abs(gx - 2.0)), max(0.0, 1.0 - abs(gx - 3.0)));
  let wy = vec4<f32>(max(0.0, 1.0 - abs(gy - 0.0)), max(0.0, 1.0 - abs(gy - 1.0)), max(0.0, 1.0 - abs(gy - 2.0)), max(0.0, 1.0 - abs(gy - 3.0)));
  let rowVals = vec4<f32>(dot(oceanAtmo.octSkyRow0, wx), dot(oceanAtmo.octSkyRow1, wx), dot(oceanAtmo.octSkyRow2, wx), dot(oceanAtmo.octSkyRow3, wx));
  let skyTint = oceanAtmo.octSkyHorizonTint.xyz + (oceanAtmo.octSkyZenithTint.xyz - oceanAtmo.octSkyHorizonTint.xyz) * clamp(u, 0.0, 1.0);
  return vec4<f32>(skyTint * max(dot(rowVals, wy), 0.0), clamp(oceanAtmo.octSkyZenithTint.w, 0.0, 1.0));
}
fn evaluatePade56Sigmoid(x: f32) -> f32 {
  let z = (clamp(x, 0.0, 1.0) - 0.5) * 6.0; let z2 = z * z;
  return clamp(0.5 + ((z * (1.0 + z2 * (0.12121212 + z2 * 0.002020202))) / (1.0 + z2 * (0.45454545 + z2 * (0.02020202 + z2 * 0.0000962001)))) * 0.50249617, 0.0, 1.0);
}
fn evaluateOceanSkyAndSubsurfaceOptics(shallowColor: vec3<f32>, deepColor: vec3<f32>, sunElev: f32, skyUp: f32, columnSlant: f32, bathyDepth: f32, bathyJerlov: f32, fresnel: f32, nDotV: f32, vDotNegL: f32, broadForward: f32, crestElevation: f32, fade: f32, altitudeHandover: f32, backdropRadiance: vec3<f32>, backdropMix: f32) -> vec3<f32> {
  var body = vec3<f32>(0.0);
  if (backdropMix < 0.9999) { body = evaluateOceanWaterBodyOptics(shallowColor, deepColor, sunElev, columnSlant, bathyDepth, bathyJerlov, fresnel, crestElevation, fade, altitudeHandover); }
  let sunH = OceanHalf(clamp(sunElev, -1.0, 1.0)); let skyUpH = OceanHalf(clamp(skyUp, 0.0, 1.0)); let fresnelH = OceanHalf(clamp(fresnel, 0.0, 1.0));
  let vnlH = OceanHalf(clamp(vDotNegL, 0.0, 1.0)); let bfH = OceanHalf(clamp(broadForward, 0.0, 2.0));
  let dayH = smoothstep(OceanHalf(-0.08), OceanHalf(0.20), sunH); let goldH = smoothstep(OceanHalf(-0.08), OceanHalf(0.08), sunH) * (OceanHalf(1.0) - smoothstep(OceanHalf(0.14), OceanHalf(0.42), sunH));
  let twiH = smoothstep(OceanHalf(-0.22), OceanHalf(-0.02), sunH) * (OceanHalf(1.0) - smoothstep(OceanHalf(0.02), OceanHalf(0.20), sunH));
  let zenithH = mix(OceanHalf3(OceanHalf(0.015), OceanHalf(0.032), OceanHalf(0.078)), OceanHalf3(OceanHalf(0.16), OceanHalf(0.44), OceanHalf(0.88)), dayH) + OceanHalf3(OceanHalf(0.28), OceanHalf(0.14), OceanHalf(0.06)) * twiH;
  let horizonSkyH = mix(OceanHalf3(OceanHalf(0.026), OceanHalf(0.048), OceanHalf(0.105)), OceanHalf3(OceanHalf(0.56), OceanHalf(0.80), OceanHalf(0.98)), dayH) + OceanHalf3(OceanHalf(0.58), OceanHalf(0.26), OceanHalf(0.06)) * goldH + OceanHalf3(OceanHalf(0.42), OceanHalf(0.18), OceanHalf(0.10)) * twiH;
  let skyColor = mix(horizonSkyH, zenithH, pow(skyUpH, OceanHalf(0.62)));
  let vnl3 = vnlH * vnlH * vnlH;
  let sssFactor = f32((OceanHalf(1.0) - OceanHalf(clamp(nDotV, 0.0, 1.0)) * OceanHalf(0.72)) * (vnl3 * OceanHalf(0.74) + bfH * bfH * OceanHalf(0.24) + OceanHalf(0.04) * dayH) * (OceanHalf(0.10) + OceanHalf(0.86) * OceanHalf(clamp(crestElevation, 0.0, 1.5))) * (OceanHalf(1.0) - fresnelH) * OceanHalf(clamp(fade * altitudeHandover, 0.0, 1.0)));
  let underH = mix(OceanHalf3(clamp(body, vec3<f32>(-65000.0), vec3<f32>(65000.0))), OceanHalf3(clamp(backdropRadiance, vec3<f32>(-65000.0), vec3<f32>(65000.0))), OceanHalf(clamp(backdropMix, 0.0, 1.0)));
  return vec3<f32>(mix(underH, skyColor, fresnelH)) + vec3<f32>(0.006, 0.14, 0.13) * sssFactor;
}
fn sampleFoamLaceLut(uv: vec2<f32>, detailFade: f32, eyeDist: f32) -> vec4<f32> {
  let mip = clamp(log2(max(eyeDist * 0.010, 1.0)), 0.0, 2.8);
  let warpUv = uv * 38.0 + vec2<f32>(sin(uv.y * 43.0 + uv.x * 19.0), cos(uv.x * 39.0 - uv.y * 21.0)) * 0.38;
  let lutA = textureSampleLevel(FoamLaceLut, DisplacementSampler, warpUv, mip);
  let lutB = textureSampleLevel(FoamLaceLut, DisplacementSampler, warpUv * 2.55 + vec2<f32>(0.37, 0.19), min(mip + 0.4, 2.8));
  let web = mix(lutA.r, lutA.r * (0.28 + 0.96 * lutB.g), smoothstep(0.12, 0.82, detailFade)) * 1.24;
  return vec4<f32>(clamp(web, 0.0, 1.0), lutB.g, lutA.b, lutA.a);
}
fn sampleFoamLaceLutWindRotated(uv: vec2<f32>, windUnitEN: vec2<f32>, simTime: f32, detailFade: f32, eyeDist: f32) -> vec4<f32> {
  let mip = clamp(log2(max(eyeDist * 0.009, 1.0)), 0.0, 2.6);
  let wPerp = vec2<f32>(-windUnitEN.y, windUnitEN.x);
  let downUv = dot(uv, windUnitEN);
  let crossUv = dot(uv, wPerp);
  let driftPhase = simTime * 0.016;
  // Wind-rotated coordinates stretch Langmuir streaks 3.1:1 downwind while keeping
  // branching open-cell cobweb filaments sharp and free of axis-aligned banding.
  let webBase = vec2<f32>(downUv * 18.0 - driftPhase, crossUv * 56.0);
  let warp = vec2<f32>(
    sin(webBase.y * 1.12 + webBase.x * 0.54),
    cos(webBase.x * 0.88 - webBase.y * 0.62),
  ) * 0.34;
  let lutA = textureSampleLevel(FoamLaceLut, DisplacementSampler, webBase + warp, mip);
  let lutB = textureSampleLevel(FoamLaceLut, DisplacementSampler, webBase * 2.35 + warp * 0.55 + vec2<f32>(0.37, 0.19), min(mip + 0.4, 2.6));
  let streakUv = vec2<f32>(downUv * 7.5 - driftPhase * 0.72, crossUv * 30.0 + sin(downUv * 18.0) * 0.32);
  let lutStreak = textureSampleLevel(FoamLaceLut, DisplacementSampler, streakUv, min(mip + 0.3, 2.6));
  let web = mix(lutA.r, lutA.r * (0.24 + 1.04 * lutB.g), smoothstep(0.10, 0.80, detailFade)) * 1.28;
  let langmuir = clamp(lutStreak.b * 0.68 + lutA.b * 0.32, 0.0, 1.0);
  return vec4<f32>(clamp(web, 0.0, 1.0), lutB.g, langmuir, lutA.a);
}
fn evaluateFoamLace(uv: vec2<f32>, detailFade: f32) -> f32 {
  let p = uv - floor(uv); let qA = p * 16.0; let iA = floor(qA); let fA = qA - iA;
  let hAx = sin(dot(iA, vec2<f32>(127.1, 311.7))) * 43758.5453; let hAy = sin(dot(iA, vec2<f32>(269.5, 183.3))) * 43758.5453;
  let dA = length(fA - vec2<f32>(0.22 + 0.56 * (hAx - floor(hAx)), 0.22 + 0.56 * (hAy - floor(hAy))));
  let qB = qA + vec2<f32>(0.5, 0.5); let iBRaw = floor(qB); let iB = iBRaw - floor(iBRaw * 0.0625) * 16.0; let fB = qB - iBRaw;
  let hBx = sin(dot(iB, vec2<f32>(419.2, 371.9))) * 43758.5453; let hBy = sin(dot(iB, vec2<f32>(113.5, 271.9))) * 43758.5453;
  let dB = length(fB - vec2<f32>(0.22 + 0.56 * (hBx - floor(hBx)), 0.22 + 0.56 * (hBy - floor(hBy))));
  let qC = p * 48.0; let iC = floor(qC); let fC = qC - iC;
  let hCx = sin(dot(iC, vec2<f32>(173.3, 241.7))) * 43758.5453; let hCy = sin(dot(iC, vec2<f32>(359.1, 149.3))) * 43758.5453;
  let dC = length(fC - vec2<f32>(0.22 + 0.56 * (hCx - floor(hCx)), 0.22 + 0.56 * (hCy - floor(hCy))));
  let qD = p * 120.0; let iD = floor(qD); let fD = qD - iD;
  let hDx = sin(dot(iD, vec2<f32>(97.7, 293.1))) * 43758.5453; let hDy = sin(dot(iD, vec2<f32>(331.9, 181.3))) * 43758.5453;
  let dD = length(fD - vec2<f32>(0.24 + 0.52 * (hDx - floor(hDx)), 0.24 + 0.52 * (hDy - floor(hDy))));
  let hole15 = 1.0 - 0.72 * (1.0 - smoothstep(0.11, 0.34, min(dA, dB))); let hole05 = 1.0 - 0.46 * (1.0 - smoothstep(0.10, 0.30, dC));
  let hole02 = 1.0 - 0.30 * (1.0 - smoothstep(0.09, 0.26, dD)) * smoothstep(0.35, 0.90, detailFade);
  return 1.0 + (clamp(hole15 * hole05 * hole02 * 1.48, 0.20, 1.32) - 1.0) * detailFade;
}
fn evaluateAeratedPlumeAndWhitecap(waterColor: vec3<f32>, shallowColor: vec3<f32>, foam: f32, persistentFoam: f32, sunElev: f32, cloudTransmittance: f32) -> vec3<f32> {
  let cloudT = clamp(cloudTransmittance, 0.0, 1.0); let dayLit = smoothstep(-0.08, 0.24, sunElev);
  let illum = 0.24 + 0.76 * dayLit * (0.38 + 0.62 * cloudT);
  // Subtle deep-teal submerged bubble plumes under trailing foam webs (no neon-mint wash).
  let plumeMask = clamp(persistentFoam * (1.0 - 0.64 * clamp(foam, 0.0, 1.0)) * 0.22, 0.0, 0.22);
  let plumeCol = (shallowColor * 0.16 + vec3<f32>(0.010, 0.105, 0.125)) * illum;
  let withPlume = waterColor + (plumeCol - waterColor) * plumeMask;
  let whitecapAlbedo = vec3<f32>(0.97, 0.99, 1.0) * (0.44 + 0.56 * smoothstep(-0.12, 0.22, sunElev) * (0.26 + 0.74 * cloudT));
  return withPlume + (whitecapAlbedo - withPlume) * clamp(foam * (0.68 + 0.32 * evaluatePade56Sigmoid(clamp(foam, 0.0, 1.0))), 0.0, 1.0);
}
fn evaluateDirectionalSlopeCovariance(
  leanVariance: f32,
  windUnitEN: vec2<f32>,
  windStrength: f32,
  dSlopeDx: vec2<f32>,
  dSlopeDy: vec2<f32>,
  fade: f32,
  unresolvedFineVar: f32,
  aerialLossVar: f32,
  macroCatspawVar: f32,
) -> vec3<f32> {
  let lv = max(leanVariance, 0.0) * clamp(fade, 0.0, 1.0);
  let fUp = mix(0.50, 0.63, clamp(windStrength, 0.0, 1.0));
  let fCross = 1.0 - fUp;
  let wx = windUnitEN.x;
  let wy = windUnitEN.y;
  let vUp = lv * fUp;
  let vCross = lv * fCross;
  let isoHalf = 0.5 * max(unresolvedFineVar + aerialLossVar + macroCatspawVar, 0.0);
  let sDx = clamp(dSlopeDx, vec2<f32>(-1.5, -1.5), vec2<f32>(1.5, 1.5));
  let sDy = clamp(dSlopeDy, vec2<f32>(-1.5, -1.5), vec2<f32>(1.5, 1.5));
  let footXX = 0.25 * (sDx.x * sDx.x + sDy.x * sDy.x);
  let footYY = 0.25 * (sDx.y * sDx.y + sDy.y * sDy.y);
  let footXY = 0.25 * (sDx.x * sDx.y + sDy.x * sDy.y);
  let rawXX = vUp * (wx * wx) + vCross * (wy * wy) + footXX + isoHalf;
  let rawYY = vUp * (wy * wy) + vCross * (wx * wx) + footYY + isoHalf;
  let rawXY = (vUp - vCross) * (wx * wy) + footXY;
  let varXX = clamp(rawXX, 0.0, 1.0);
  let varYY = clamp(rawYY, 0.0, 1.0);
  let maxCov = sqrt(max(varXX * varYY, 0.0));
  let covXY = clamp(rawXY, -maxCov, maxCov);
  return vec3<f32>(varXX, varYY, covXY);
}
fn evaluateDirectionalLeanGlintScale(
  normal: vec3<f32>,
  viewDir: vec3<f32>,
  lightDir: vec3<f32>,
  surfEast: vec3<f32>,
  surfNorth: vec3<f32>,
  baseAlpha: f32,
  slopeCov: vec3<f32>,
) -> f32 {
  let nDotL = dot(normal, lightDir);
  let nDotV = dot(normal, viewDir);
  if (nDotL <= 0.0 || nDotV <= 0.0) { return 0.0; }
  let A = max(slopeCov.x, 0.0);
  let B = max(slopeCov.y, 0.0);
  let C = slopeCov.z;
  if (A + B <= 1.0e-8) { return 1.0; }
  let halfVec = normalize(lightDir + viewDir);
  let nDotH = max(dot(normal, halfVec), 1.0e-4);
  let a0 = max(baseAlpha, 0.0004);
  let dIso = celestialDistributionGGX(nDotH, a0);
  let gIso = celestialSmithG1(nDotV, a0) * celestialSmithG1(nDotL, a0);
  let halfSum = 0.5 * (A + B);
  let halfDiff = 0.5 * (A - B);
  let rad = sqrt(halfDiff * halfDiff + C * C);
  let eigMax = max(halfSum + rad, 0.0);
  let eigMin = max(halfSum - rad, 0.0);
  let eRaw = select(vec2<f32>(C, rad - halfDiff), vec2<f32>(halfDiff + rad, C), halfDiff >= 0.0);
  let eLen2 = dot(eRaw, eRaw);
  let eDir = select(vec2<f32>(1.0, 0.0), eRaw * inverseSqrt(max(eLen2, 1.0e-12)), eLen2 > 1.0e-12);
  let tMajRaw = surfEast * eDir.x + surfNorth * eDir.y;
  let tMajProj = tMajRaw - normal * dot(tMajRaw, normal);
  let tMajLen2 = dot(tMajProj, tMajProj);
  var tMaj = tMajProj * inverseSqrt(max(tMajLen2, 1.0e-12));
  if (tMajLen2 <= 1.0e-6) {
    let tFbRaw = surfEast - normal * dot(surfEast, normal);
    tMaj = select(surfNorth, normalize(tFbRaw), dot(tFbRaw, tFbRaw) > 1.0e-6);
  }
  let tMin = vec3<f32>(normal.y * tMaj.z - normal.z * tMaj.y, normal.z * tMaj.x - normal.x * tMaj.z, normal.x * tMaj.y - normal.y * tMaj.x);
  let a0Sq = a0 * a0;
  let aMajSq = clamp(a0Sq + 4.0 * eigMax, a0Sq, 1.0);
  let aMinSq = clamp(a0Sq + 4.0 * eigMin, a0Sq, 1.0);
  let alphaMaj = sqrt(aMajSq);
  let alphaMin = sqrt(aMinSq);
  let hMaj = dot(halfVec, tMaj);
  let hMin = dot(halfVec, tMin);
  let anisoDenom = (hMaj * hMaj) / aMajSq + (hMin * hMin) / aMinSq + nDotH * nDotH;
  let dAniso = 1.0 / max(CELESTIAL_PI * alphaMaj * alphaMin * anisoDenom * anisoDenom, 1.0e-8);
  let vMaj = dot(viewDir, tMaj) * alphaMaj;
  let vMin = dot(viewDir, tMin) * alphaMin;
  let lMaj = dot(lightDir, tMaj) * alphaMaj;
  let lMin = dot(lightDir, tMin) * alphaMin;
  let lambdaV = 0.5 * (sqrt(1.0 + (vMaj * vMaj + vMin * vMin) / max(nDotV * nDotV, 1.0e-6)) - 1.0);
  let lambdaL = 0.5 * (sqrt(1.0 + (lMaj * lMaj + lMin * lMin) / max(nDotL * nDotL, 1.0e-6)) - 1.0);
  return clamp((dAniso / max(1.0 + lambdaV + lambdaL, 1.0e-6)) / max(dIso * gIso, 1.0e-7), 0.001, 4.0);
}
fn evaluateCrestJacobianCompression(
  dDx_dE: f32,
  dDz_dE: f32,
  dDx_dN: f32,
  dDz_dN: f32,
  foamCompress: f32,
  dispY: f32,
) -> f32 {
  let jHoriz = (1.0 + dDx_dE) * (1.0 + dDz_dN) - dDx_dN * dDz_dE;
  let pinch = max(clamp(1.0 - jHoriz, 0.0, 1.25), clamp(foamCompress, 0.0, 1.0) * 0.72);
  return smoothstep(0.06, 0.56, pinch) * smoothstep(-0.08, 0.42, dispY);
}
fn evaluateCrestJacobianSss(
  uv: vec2<f32>,
  eyeDist: f32,
  worldNormal: vec3<f32>,
  viewDir: vec3<f32>,
  sunDir: vec3<f32>,
  nDotV: f32,
  transFresnel: f32,
  dayWeight: f32,
  cloudTransmittance: f32,
  nearSssFade: f32,
  basinFetch: f32,
  fade: f32,
  altitudeHandover: f32,
) -> f32 {
  if (nearSssFade <= 1.0e-3 || dayWeight <= 1.0e-3 || basinFetch <= 1.0e-3 || fade <= 1.0e-3 || altitudeHandover <= 1.0e-3 || transFresnel <= 1.0e-3 || cloudTransmittance <= 1.0e-3) {
    return 0.0;
  }
  let ls = resolvedCascadeLengths();
  let mip0 = computeCascadeMipLevel(max(eyeDist * 0.0018, 0.20), ls.x);
  let d0Center = textureSampleLevel(Displacement, DisplacementSampler, uv, 0, mip0);
  if (d0Center.y <= -0.08) {
    return 0.0;
  }
  let du = 1.5 / 256.0;
  let stepM = max(du * ls.x, 0.25);
  let invStep = 1.0 / stepM;
  let d0East = textureSampleLevel(Displacement, DisplacementSampler, uv + vec2<f32>(du, 0.0), 0, mip0);
  let d0North = textureSampleLevel(Displacement, DisplacementSampler, uv + vec2<f32>(0.0, du), 0, mip0);
  let dDx_dE = (d0East.x - d0Center.x) * invStep;
  let dDz_dE = (d0East.z - d0Center.z) * invStep;
  let dDx_dN = (d0North.x - d0Center.x) * invStep;
  let dDz_dN = (d0North.z - d0Center.z) * invStep;
  let compress = evaluateCrestJacobianCompression(dDx_dE, dDz_dE, dDx_dN, dDz_dN, d0Center.w, d0Center.y);
  if (compress <= 1.0e-4) {
    return 0.0;
  }
  let distortRaw = -sunDir + worldNormal * 0.35;
  let distortDir = select(-sunDir, normalize(distortRaw), dot(distortRaw, distortRaw) > 1.0e-6);
  let backLit = pow(max(dot(viewDir, distortDir), 0.0), 3.0);
  let sideScatter = max(0.0, dot(worldNormal, sunDir)) * 0.28 + 0.14;
  return compress * (sideScatter + 1.45 * backLit) * (1.0 - clamp(nDotV, 0.0, 1.0) * 0.62) * transFresnel * dayWeight * cloudTransmittance * nearSssFade * basinFetch * fade * altitudeHandover;
}
fn evaluateCalibratedNocturnalStarGlint(
  reflectDir: vec3<f32>,
  worldNormal: vec3<f32>,
  viewDir: vec3<f32>,
  upDir: vec3<f32>,
  baseRoughness: f32,
  subpixelVariance: f32,
  starIntensity: f32,
  siderealPhase: f32,
  moonPhaseAboveHorizon: f32,
  linearHdrOcean: bool,
) -> vec3<f32> {
  let starEffRough = clamp(
    sqrt(baseRoughness * baseRoughness + 2.0 * max(subpixelVariance, 0.0)),
    baseRoughness,
    1.0,
  );
  if (starEffRough >= 0.22) {
    return vec3<f32>(0.0);
  }
  let moonWashout = 1.0 - 0.88 * clamp(moonPhaseAboveHorizon, 0.0, 1.0);
  let rawStar = evaluateNocturnalStarGlint(
    reflectDir,
    worldNormal,
    viewDir,
    upDir,
    starEffRough,
    starIntensity,
    siderealPhase,
  ) * moonWashout;
  if (max(rawStar.x, max(rawStar.y, rawStar.z)) <= 1.0e-5) {
    return vec3<f32>(0.0);
  }
  return select(rawStar, srgbToLinOcean(rawStar) * 0.22, linearHdrOcean);
}
fn evaluateCrestJacobianSssWithD0(
  uv: vec2<f32>,
  eyeDist: f32,
  d0Center: vec4<f32>,
  worldNormal: vec3<f32>,
  viewDir: vec3<f32>,
  sunDir: vec3<f32>,
  nDotV: f32,
  transFresnel: f32,
  dayWeight: f32,
  cloudTransmittance: f32,
  nearSssFade: f32,
  basinFetch: f32,
  fade: f32,
  altitudeHandover: f32,
) -> f32 {
  if (d0Center.y <= -0.08 || nearSssFade <= 1.0e-3 || dayWeight <= 1.0e-3 || basinFetch <= 1.0e-3 || fade <= 1.0e-3 || altitudeHandover <= 1.0e-3 || transFresnel <= 1.0e-3 || cloudTransmittance <= 1.0e-3) {
    return 0.0;
  }
  let ls = resolvedCascadeLengths();
  let mip0 = computeCascadeMipLevel(max(eyeDist * 0.0018, 0.20), ls.x);
  let du = 1.5 / 256.0;
  let stepM = max(du * ls.x, 0.25);
  let invStep = 1.0 / stepM;
  let d0East = textureSampleLevel(Displacement, DisplacementSampler, uv + vec2<f32>(du, 0.0), 0, mip0);
  let d0North = textureSampleLevel(Displacement, DisplacementSampler, uv + vec2<f32>(0.0, du), 0, mip0);
  let dDx_dE = (d0East.x - d0Center.x) * invStep;
  let dDz_dE = (d0East.z - d0Center.z) * invStep;
  let dDx_dN = (d0North.x - d0Center.x) * invStep;
  let dDz_dN = (d0North.z - d0Center.z) * invStep;
  let compress = evaluateCrestJacobianCompression(dDx_dE, dDz_dE, dDx_dN, dDz_dN, d0Center.w, d0Center.y);
  if (compress <= 1.0e-4) {
    return 0.0;
  }
  let distortRaw = -sunDir + worldNormal * 0.35;
  let distortDir = select(-sunDir, normalize(distortRaw), dot(distortRaw, distortRaw) > 1.0e-6);
  let backLit = pow(max(dot(viewDir, distortDir), 0.0), 3.0);
  let sideScatter = max(0.0, dot(worldNormal, sunDir)) * 0.28 + 0.14;
  return compress * (sideScatter + 1.45 * backLit) * (1.0 - clamp(nDotV, 0.0, 1.0) * 0.62) * transFresnel * dayWeight * cloudTransmittance * nearSssFade * basinFetch * fade * altitudeHandover;
}
`.trim();

const CSM_OCEAN_CDLOD_VERTEX = /* wgsl */ `
fn evaluateCdlodVertex(gridUv: vec2<f32>, instanceIdx: u32) -> VertexOutput {
  var out: VertexOutput; let node = cdlodNodes[instanceIdx];
  let centerLon = node.geoRect.x; let centerLat = node.geoRect.y; let spanLon = node.geoRect.z; let spanLat = node.geoRect.w;
  let anchorRte = (node.centerHighAndLevel.xyz - camera.encodedCameraHigh) + (node.centerLowAndPad.xyz - camera.encodedCameraLow);
  let rawDist = length(anchorRte + evaluateWgs84HalfAngleOffset(centerLon, centerLat, (gridUv.x - 0.5) * spanLon, (gridUv.y - 0.5) * spanLat));
  let morphFactor = clamp((rawDist - node.morphAndRelCam.x) / max(node.morphAndRelCam.y - node.morphAndRelCam.x, 1.0e-3), 0.0, 1.0);
  let morphedUv = evaluateCdlodEdgeMorphedUv(gridUv, morphFactor, u32(round(max(node.centerLowAndPad.w, 0.0))));
  let dLon = (morphedUv.x - 0.5) * spanLon; let dLat = (morphedUv.y - 0.5) * spanLat;
  let surfOffset = evaluateWgs84HalfAngleOffset(centerLon, centerLat, dLon, dLat);
  let lon = centerLon + dLon; let lat = centerLat + dLat;
  let sinLon = sin(lon); let cosLon = cos(lon); let sinLat = sin(lat); let cosLat = cos(lat);
  let localEast = vec3<f32>(-sinLon, cosLon, 0.0); let localNorth = vec3<f32>(-sinLat * cosLon, -sinLat * sinLon, cosLat); let localUp = vec3<f32>(cosLat * cosLon, cosLat * sinLon, sinLat);
  let cornerHeightM = mix(mix(node.cornerHeights.x, node.cornerHeights.y, clamp(morphedUv.x, 0.0, 1.0)), mix(node.cornerHeights.z, node.cornerHeights.w, clamp(morphedUv.x, 0.0, 1.0)), clamp(morphedUv.y, 0.0, 1.0));
  let basePosRelEye = anchorRte + surfOffset + localUp * cornerHeightM;
  let eyeDist = length(basePosRelEye);
  let relLon = node.morphAndRelCam.z + dLon; let relLat = node.morphAndRelCam.w + dLat;
  let localEastM = relLon * 6378137.0 * max(cos(lat - relLat), 0.15); let localNorthM = relLat * 6378137.0;
  let uv = vec2<f32>(localEastM, localNorthM) / max(ocean.patchL, 1.0) + ocean.uvOffset;
  let detailFade = 1.0 - smoothstep(180.0, 2200.0, eyeDist);
  let disp = sampleMultiBandDispCdlod(uv, detailFade, max(eyeDist * 0.0095, 3.0));
  let fadeLin = clamp((eyeDist - ocean.waveFadeNear) / max(ocean.waveFadeFar - ocean.waveFadeNear, 1.0), 0.0, 1.0);
  let hullMask = evaluateHullExclusionMask(basePosRelEye);
  let amp = pow(1.0 - fadeLin, 5.0) * hullMask;
  let wakeVertex = evaluateVesselWakes(basePosRelEye, detailFade);
  let sweVertex = sampleCoastalSweSurface(localEastM, localNorthM);
  let vWindRaw = vec2<f32>(ocean._p0, ocean._p1);
  let vWindUnit = select(vec2<f32>(1.0, 0.0), normalize(vWindRaw), dot(vWindRaw, vWindRaw) > 1.0e-6);
  var vShore = vec4<f32>(0.0, 0.0, 0.0, 1.0);
  var vMarineClearGate = 1.0;
  var vHydroR = 1.0;
  if (eyeDist < 9500.0) {
    let vClip = sampleOceanToroidalClipmap(basePosRelEye);
    vShore = evaluateDecimaShorelineVertexOffset(vClip, localEastM, localNorthM, vWindUnit, ocean.vesselWakeParams.z);
    vMarineClearGate = select(1.0, select(0.0, smoothstep(0.25, 0.55, vClip.fetchExposure), vClip.waterTypeCode == 1u), vClip.covered);
    vHydroR = select(1.0, vClip.hydro.r, vClip.covered);
  }
  let effAmp = amp * vShore.w;
  let poleGate = smoothstep(0.0, 0.06, max(cosLat, 0.0));
  let upDisp = disp.y * effAmp + (vShore.z + wakeVertex.x + sweVertex.x) * amp;
  // Wave 12A: Strictly marine-gated, grazing-safe shallow clearance (0.03..0.12 m
  // on beach 0.50..0.66 so grazing 8 m rays stay < 1.4 m and reveal golden sand
  // via Beer-Lambert refraction; 0.0 m on lakes, rivers, and sheltered piers).
  let openSeaTroughLift = 1.35 * smoothstep(0.74, 0.96, vHydroR) * vMarineClearGate * (1.0 - smoothstep(1200.0, 4000.0, eyeDist));
  let nearshoreClear = (0.035 * smoothstep(0.495, 0.54, vHydroR) + 0.095 * smoothstep(0.56, 0.68, vHydroR)) * vMarineClearGate * (1.0 - smoothstep(420.0, 520.0, eyeDist));
  let flightClear = smoothstep(520.0, 1250.0, eyeDist) * 3.0 + nearshoreClear;
  let posRelEye = basePosRelEye + localEast * ((disp.x * effAmp + vShore.x * amp) * poleGate) + localNorth * ((disp.z * effAmp + vShore.y * amp) * poleGate) + localUp * (select(upDisp, max(upDisp, flightClear), flightClear > 0.0) + openSeaTroughLift);
  out.position = camera.mvpRelativeToEye * vec4<f32>(posRelEye, 1.0);
  out.uv = uv; out.posRelEye = posRelEye; out.fade = amp; out.v_disp = disp;
  out.localEast = localEast; out.localNorth = localNorth; out.localUp = localUp; out.hullMask = hullMask;
  //>>ifdef LOG_DEPTH
  out.v_logDepth = csm_vertexLogDepth(out.position, camera.logDepthNearFar.x);
  out.position = csm_updatePositionDepth(out.position);
  //>>endif
  return out;
}
`.trim();

const CSM_OCEAN_SUBMERGED_CEILING = /* wgsl */ `
fn evaluateSubmergedPelagicColor(
  bathyJerlov: f32,
  sunElev: f32,
  dayWeight: f32,
  cloudT: f32,
  rayUp: f32,
  submergedDepthM: f32,
  linearHdr: bool,
) -> vec3<f32> {
  let j = clamp(bathyJerlov, 0.0, 4.0) * 0.25;
  let zenithCol = mix(vec3<f32>(0.13, 0.68, 0.82), vec3<f32>(0.09, 0.48, 0.45), j);
  let deepCol = mix(vec3<f32>(0.012, 0.075, 0.195), vec3<f32>(0.010, 0.058, 0.095), j);
  let upT = clamp(0.50 + rayUp * 0.50, 0.0, 1.0);
  let depthFade = exp(-clamp(submergedDepthM, 0.0, 80.0) * (0.018 + 0.014 * j));
  let lightScale = (0.14 + 0.86 * dayWeight * (0.34 + 0.66 * cloudT)) * (0.64 + 0.36 * clamp(sunElev, 0.0, 1.0)) * depthFade;
  let pelagicSrgb = mix(deepCol, zenithCol, upT * (0.58 + 0.42 * upT)) * lightScale;
  return select(pelagicSrgb, vec3<f32>(pow(max(pelagicSrgb.x, 0.0), 2.2), pow(max(pelagicSrgb.y, 0.0), 2.2), pow(max(pelagicSrgb.z, 0.0), 2.2)), linearHdr);
}

fn evaluateRoughSnellChannel(
  cosThetaI: f32,
  sinThetaI: f32,
  etaC: f32,
  sigmaTheta: f32,
) -> vec2<f32> {
  let sC = etaC * sinThetaI;
  let sC2 = sC * sC;
  if (sigmaTheta <= 1.0e-5) {
    let inside = sC2 < (1.0 - 1.0e-6);
    let cosT = sqrt(max(0.0, 1.0 - sC2));
    let rS = (etaC * cosThetaI - cosT) / max(etaC * cosThetaI + cosT, 1.0e-5);
    let rP = (cosThetaI - etaC * cosT) / max(cosThetaI + etaC * cosT, 1.0e-5);
    let rExact = select(1.0, clamp(0.5 * (rS * rS + rP * rP), 0.0, 1.0), inside);
    return vec2<f32>(rExact, select(0.0, 1.0 - rExact, inside));
  }
  let sigmaS = sqrt(max(etaC * etaC - 1.0, 1.0e-4)) * sigmaTheta;
  let sEff = min(sC, max(0.0, 1.0 - 0.35 * sigmaS));
  let cosTEff = sqrt(max(0.0, 1.0 - sEff * sEff));
  let rS = (etaC * cosThetaI - cosTEff) / max(etaC * cosThetaI + cosTEff, 1.0e-5);
  let rP = (cosThetaI - etaC * cosTEff) / max(cosThetaI + etaC * cosTEff, 1.0e-5);
  let rFresnel = clamp(0.5 * (rS * rS + rP * rP), 0.0, 1.0);
  let z = clamp((1.0 - sC) / max(sigmaS, 1.0e-5), -6.0, 6.0);
  let pInside = 0.5 * (1.0 + tanh(0.79788456 * z * (1.0 + 0.044715 * z * z)));
  let transEff = clamp((1.0 - rFresnel) * pInside, 0.0, 1.0);
  return vec2<f32>(1.0 - transEff, transEff);
}

fn evaluateSubmergedRoughSnellsCeiling(
  viewDir: vec3<f32>,
  worldNormal: vec3<f32>,
  surfEast: vec3<f32>,
  surfNorth: vec3<f32>,
  upDir: vec3<f32>,
  sunDir: vec3<f32>,
  dayWeight: f32,
  cloudT: f32,
  eyeDist: f32,
  bathyJerlov: f32,
  submergedDepthM: f32,
  sigmaTheta: f32,
  waveCausticRipple: f32,
  linearHdr: bool,
) -> vec3<f32> {
  let incidentUp = normalize(-viewDir);
  let waterNormal = normalize(-worldNormal);
  let rayUp = dot(incidentUp, upDir);
  let cosThetaI = clamp(-dot(incidentUp, waterNormal), 0.0, 1.0);
  let sinThetaI = sqrt(max(0.0, 1.0 - cosThetaI * cosThetaI));
  let chR = evaluateRoughSnellChannel(cosThetaI, sinThetaI, 1.331, sigmaTheta);
  let chG = evaluateRoughSnellChannel(cosThetaI, sinThetaI, 1.333, sigmaTheta);
  let chB = evaluateRoughSnellChannel(cosThetaI, sinThetaI, 1.337, sigmaTheta);
  let transRgb = vec3<f32>(chR.y, chG.y, chB.y);
  let sin2G = 1.333 * 1.333 * sinThetaI * sinThetaI;
  let cosTG = sqrt(max(0.0, 1.0 - sin2G + sigmaTheta * sigmaTheta * 0.78));
  let refrRaw = incidentUp * 1.333 + waterNormal * (1.333 * cosThetaI - cosTG);
  let refrSkyDir = select(upDir, normalize(refrRaw), dot(refrRaw, refrRaw) > 1.0e-8);
  let skyElev = clamp(dot(refrSkyDir, upDir), 0.0, 1.0);
  let probeRough = clamp(sigmaTheta * 2.2, 0.04, 0.75);
  let envProbe = sampleOceanSkyCloudProbe(refrSkyDir, surfEast, surfNorth, upDir, probeRough);
  let octSky = sampleOceanOctSkyProbe(refrSkyDir, surfEast, surfNorth, upDir);
  let zenLin = srgbToLinOcean(vec3<f32>(0.24, 0.56, 0.88)) * (0.14 + 0.86 * dayWeight);
  let horLin = srgbToLinOcean(vec3<f32>(0.62, 0.80, 0.92)) * (0.18 + 0.82 * dayWeight);
  let domeLin = mix(horLin, zenLin, pow(skyElev, 0.55));
  let octLin = srgbToLinOcean(octSky.xyz);
  let skyFallback = mix(domeLin, max(octLin, domeLin * 0.55), octSky.w * 0.65);
  let envLin = select(srgbToLinOcean(envProbe.xyz), envProbe.xyz, linearHdr) * 1.25;
  let probeW = select(0.0, clamp(envProbe.w, 0.0, 1.0) * 0.85, envProbe.w > 0.5);
  let skyLin = mix(skyFallback, envLin, probeW);
  let sunCos = max(dot(refrSkyDir, sunDir), 0.0);
  let sunCore = (pow(sunCos, 64.0) * 2.6 + pow(sunCos, 16.0) * 0.34 + pow(sunCos, 4.0) * 0.10) * (0.20 + 0.80 * dayWeight) * cloudT;
  let sunLin = vec3<f32>(1.0, 0.92, 0.72) * sunCore;
  let rimBand = smoothstep(0.80, 0.98, sin2G) * (1.0 - smoothstep(0.98, 1.18, sin2G));
  let dRG = max(chR.y - chG.y, 0.0);
  let dGB = max(chG.y - chB.y, 0.0);
  let prismLin = (vec3<f32>(1.15, 0.58, 0.10) * (dRG * 4.5 + rimBand * 0.26) + vec3<f32>(0.12, 0.55, 1.05) * (dGB * 4.5 + rimBand * 0.18)) * (0.22 + 0.78 * dayWeight) * cloudT;
  let refractedLin = skyLin * (0.42 + 0.58 * cloudT) + sunLin + prismLin;
  let sunElev = max(dot(sunDir, upDir), 0.0);
  let reflDir = normalize(incidentUp - waterNormal * (2.0 * dot(incidentUp, waterNormal)));
  let reflUp = dot(reflDir, upDir);
  let pelagicTirLin = evaluateSubmergedPelagicColor(bathyJerlov, sunElev, dayWeight, cloudT, mix(reflUp, rayUp, 0.50), submergedDepthM, true);
  let rippleCrest = clamp(waveCausticRipple, 0.0, 1.0);
  let shimLin = srgbToLinOcean(vec3<f32>(0.24, 0.78, 0.88));
  let tirSurface = pelagicTirLin * (0.95 + 0.45 * rippleCrest) + shimLin * ((0.08 + 0.28 * rippleCrest * rippleCrest) * (0.20 + 0.80 * dayWeight) * cloudT * smoothstep(0.10, 0.55, rayUp));
  let ceilingLin = tirSurface * (vec3<f32>(1.0) - transRgb) + refractedLin * transRgb;
  let beerLambert = evaluateBeerLambertTransmittance(bathyJerlov, min(max(eyeDist, 0.0), 180.0));
  let pelagicHorizonLin = evaluateSubmergedPelagicColor(bathyJerlov, sunElev, dayWeight, cloudT, rayUp, submergedDepthM, true);
  let attenLin = ceilingLin * beerLambert + pelagicHorizonLin * (vec3<f32>(1.0) - beerLambert);
  let finLin = mix(pelagicHorizonLin, attenLin, smoothstep(0.015, 0.14, max(rayUp, 0.0)));
  if (linearHdr) { return finLin; }
  let over = max(finLin - vec3<f32>(0.68), vec3<f32>(0.0));
  let sdrLin = min(finLin, vec3<f32>(0.68)) + over / (vec3<f32>(1.0) + over * 5.2);
  return vec3<f32>(pow(max(sdrLin.x, 0.0), 0.45454545), pow(max(sdrLin.y, 0.0), 0.45454545), pow(max(sdrLin.z, 0.0), 0.45454545));
}

fn shadeSubmergedOceanCeiling(input: VertexOutput) -> OceanShadedFragment {
  var shaded: OceanShadedFragment;
  shaded.color = vec4<f32>(0.0);
  shaded.normalRoughness = vec4<f32>(0.0, 0.0, 1.0, 0.90);
  _ = OVR_REVERSE_Z;
  let eyeDist = length(input.posRelEye);
  let detailFade = 1.0 - smoothstep(140.0, 1400.0, eyeDist);
  //>>ifdef OCEAN_ELLIPSOIDAL_CDLOD
  let surfEast = normalize(input.localEast);
  let surfNorth = normalize(input.localNorth);
  let surfUp = normalize(input.localUp);
  let rawSlope = sampleMultiCascadeSlopeCdlod(input.uv, max(detailFade, 0.25 * (1.0 - smoothstep(1200.0, 3600.0, eyeDist))));
  //>>else
  let surfEast = ocean.east;
  let surfNorth = ocean.north;
  let surfUp = ocean.up;
  let rawSlope = sampleMultiCascadeSlope(input.uv, detailFade);
  //>>endif
  let slopeFade = clamp(input.fade, 0.0, 1.0) * (1.0 - smoothstep(60.0, 420.0, eyeDist));
  let sx = rawSlope.x * slopeFade * 0.85;
  let sy = rawSlope.y * slopeFade * 0.85;
  let worldNormal = normalize(surfUp - surfEast * sx - surfNorth * sy);
  let dNdx = dpdx(worldNormal);
  let dNdy = dpdy(worldNormal);
  let normalSpread = min(length(dNdx) + length(dNdy), 0.50);
  let toroidalClip = sampleOceanToroidalClipmap(input.posRelEye);
  let coastWaterMask = select(1.0, smoothstep(0.46, 0.53, toroidalClip.hydro.r), toroidalClip.covered);
  let surfaceAlpha = coastWaterMask * (1.0 - clamp(oceanAtmo.hdrControl.y, 0.0, 1.0));
  if (surfaceAlpha <= 1.0e-4) {
    return shaded;
  }
  let viewDir = -normalize(input.posRelEye);
  let upDir = surfUp;
  let sunDir = ocean.sunDirection;
  let dayWeight = smoothstep(-0.08, 0.14, dot(sunDir, upDir));
  let cloudT = mix(1.0, sampleOceanCloudTransmittance(input.posRelEye), smoothstep(0.0, 0.08, max(dot(sunDir, upDir), 0.0)));
  let bathyJerlov = ocean.bathymetry.y;
  let submergedDepthM = max(abs(ocean.refractionParams.z), 0.1);
  let linearHdr = oceanAtmo.hdrControl.x > 0.5;
  let slopeVar = max(rawSlope.z, 0.0) * slopeFade;
  let sigmaTheta = clamp(0.065 + sqrt(slopeVar) * 0.36 + normalSpread * 0.26, 0.055, 0.34);
  let waveRipple = clamp(sqrt(sx * sx + sy * sy) * 1.45 + max(input.v_disp.y, 0.0) * 0.35, 0.0, 1.0);
  let ceilingCol = evaluateSubmergedRoughSnellsCeiling(
    viewDir, worldNormal, surfEast, surfNorth, upDir, sunDir,
    dayWeight, cloudT, eyeDist, bathyJerlov, submergedDepthM, sigmaTheta, waveRipple, linearHdr,
  );
  let rayUpCeil = max(dot(normalize(input.posRelEye), surfUp), 0.0);
  let grRaw = sampleUnderwaterGodRays(input.position) * smoothstep(380.0, 280.0, eyeDist) * (0.28 + 0.72 * smoothstep(0.22, 0.58, rayUpCeil)) * (1.0 - 0.60 * smoothstep(9.0, 22.0, eyeDist));
  let godRayRgb = grRaw / (vec3<f32>(1.0) + grRaw * select(1.45, 0.55, linearHdr));
  let finalRgb = select(ceilingCol + godRayRgb * (vec3<f32>(0.955) - min(ceilingCol, vec3<f32>(0.955))), ceilingCol + godRayRgb, linearHdr);
  shaded.color = vec4<f32>(max(finalRgb, vec3<f32>(0.0)), surfaceAlpha);
  return shaded;
}

@fragment
fn fragmentMainSubmerged(input: VertexOutput) -> FragOutput {
  let shaded = shadeSubmergedOceanCeiling(input);
  if (shaded.color.a <= 1.0e-4) { discard; }
  var outc: FragOutput;
  outc.color = shaded.color;
  //>>ifdef LOG_DEPTH
  outc.depth = csm_writeLogDepth(input.v_logDepth, camera.logDepthFactor);
  //>>else
  outc.depth = oceanFragDepth(input.position.z);
  //>>endif
  return outc;
}

@fragment
fn fragmentMainMrtSubmerged(input: VertexOutput) -> FragOutputMrt {
  let shaded = shadeSubmergedOceanCeiling(input);
  if (shaded.color.a <= 1.0e-4) { discard; }
  var outc: FragOutputMrt;
  outc.color = shaded.color;
  outc.normalRoughness = shaded.normalRoughness;
  //>>ifdef LOG_DEPTH
  outc.depth = csm_writeLogDepth(input.v_logDepth, camera.logDepthFactor);
  //>>else
  outc.depth = oceanFragDepth(input.position.z);
  //>>endif
  return outc;
}

@fragment
fn fragmentMainSubmergedEarlyZ(input: VertexOutput) -> FragOutputEarlyZ {
  let shaded = shadeSubmergedOceanCeiling(input);
  var outc: FragOutputEarlyZ;
  outc.color = select(vec4<f32>(0.0), shaded.color, shaded.color.a > 1.0e-4);
  return outc;
}

@fragment
fn fragmentMainMrtSubmergedEarlyZ(input: VertexOutput) -> FragOutputMrtEarlyZ {
  let shaded = shadeSubmergedOceanCeiling(input);
  var outc: FragOutputMrtEarlyZ;
  outc.color = select(vec4<f32>(0.0), shaded.color, shaded.color.a > 1.0e-4);
  outc.normalRoughness = shaded.normalRoughness;
  return outc;
}
`.trim();

/**
 * Registers the extracted ocean surface helper chunks into the shared WGSL
 * include registry owned by `WebGPUWgslIncludeChunks`.
 */
export function registerOceanSurfaceWgslChunks(
  chunks: Map<string, string>,
): void {
  chunks.set("chunks/ocean/oceanCdlodSlopeFoam", CSM_OCEAN_CDLOD_SLOPE_FOAM);
  chunks.set("chunks/ocean/oceanSurfaceAux", CSM_OCEAN_SURFACE_AUX);
  chunks.set("chunks/ocean/oceanOpticsAndFoam", CSM_OCEAN_OPTICS_AND_FOAM);
  chunks.set("chunks/ocean/oceanCdlodVertex", CSM_OCEAN_CDLOD_VERTEX);
  chunks.set("chunks/ocean/oceanSubmergedCeiling", CSM_OCEAN_SUBMERGED_CEILING);
}
