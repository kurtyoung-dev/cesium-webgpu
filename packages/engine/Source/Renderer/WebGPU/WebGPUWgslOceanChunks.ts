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
  let body = evaluateOceanWaterBodyOptics(shallowColor, deepColor, sunElev, columnSlant, bathyDepth, bathyJerlov, fresnel, crestElevation, fade, altitudeHandover);
  let sunH = OceanHalf(clamp(sunElev, -1.0, 1.0)); let skyUpH = OceanHalf(clamp(skyUp, 0.0, 1.0)); let fresnelH = OceanHalf(clamp(fresnel, 0.0, 1.0));
  let vnlH = OceanHalf(clamp(vDotNegL, 0.0, 1.0)); let bfH = OceanHalf(clamp(broadForward, 0.0, 2.0));
  let dayH = smoothstep(OceanHalf(-0.08), OceanHalf(0.20), sunH); let goldH = smoothstep(OceanHalf(-0.08), OceanHalf(0.08), sunH) * (OceanHalf(1.0) - smoothstep(OceanHalf(0.14), OceanHalf(0.42), sunH));
  let twiH = smoothstep(OceanHalf(-0.22), OceanHalf(-0.02), sunH) * (OceanHalf(1.0) - smoothstep(OceanHalf(0.02), OceanHalf(0.20), sunH));
  let zenithH = mix(OceanHalf3(OceanHalf(0.015), OceanHalf(0.032), OceanHalf(0.078)), OceanHalf3(OceanHalf(0.16), OceanHalf(0.44), OceanHalf(0.88)), dayH) + OceanHalf3(OceanHalf(0.28), OceanHalf(0.14), OceanHalf(0.06)) * twiH;
  let horizonSkyH = mix(OceanHalf3(OceanHalf(0.026), OceanHalf(0.048), OceanHalf(0.105)), OceanHalf3(OceanHalf(0.56), OceanHalf(0.80), OceanHalf(0.98)), dayH) + OceanHalf3(OceanHalf(0.58), OceanHalf(0.26), OceanHalf(0.06)) * goldH + OceanHalf3(OceanHalf(0.42), OceanHalf(0.18), OceanHalf(0.10)) * twiH;
  let skyColor = mix(horizonSkyH, zenithH, pow(skyUpH, OceanHalf(0.62)));
  let vnl3 = vnlH * vnlH * vnlH;
  let sssFactor = f32((OceanHalf(1.0) - OceanHalf(clamp(nDotV, 0.0, 1.0)) * OceanHalf(0.72)) * (vnl3 * OceanHalf(0.74) + bfH * bfH * OceanHalf(0.28) + OceanHalf(0.12) * dayH) * (OceanHalf(0.14) + OceanHalf(0.92) * OceanHalf(clamp(crestElevation, 0.0, 1.5))) * (OceanHalf(1.0) - fresnelH) * OceanHalf(clamp(fade * altitudeHandover, 0.0, 1.0)));
  let underH = mix(OceanHalf3(clamp(body, vec3<f32>(-65000.0), vec3<f32>(65000.0))), OceanHalf3(clamp(backdropRadiance, vec3<f32>(-65000.0), vec3<f32>(65000.0))), OceanHalf(clamp(backdropMix, 0.0, 1.0)));
  return vec3<f32>(mix(underH, skyColor, fresnelH)) + vec3<f32>(0.010, 0.28, 0.22) * sssFactor;
}
fn sampleFoamLaceLut(uv: vec2<f32>, detailFade: f32, eyeDist: f32) -> vec4<f32> {
  let mip = clamp(log2(max(eyeDist * 0.010, 1.0)), 0.0, 2.8);
  let warpUv = uv * 38.0 + vec2<f32>(sin(uv.y * 43.0 + uv.x * 19.0), cos(uv.x * 39.0 - uv.y * 21.0)) * 0.38;
  let lutA = textureSampleLevel(FoamLaceLut, DisplacementSampler, warpUv, mip);
  let lutB = textureSampleLevel(FoamLaceLut, DisplacementSampler, warpUv * 2.55 + vec2<f32>(0.37, 0.19), min(mip + 0.4, 2.8));
  let web = mix(lutA.r, lutA.r * (0.28 + 0.96 * lutB.g), smoothstep(0.12, 0.82, detailFade)) * 1.24;
  return vec4<f32>(clamp(web, 0.0, 1.0), lutB.g, lutA.b, lutA.a);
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
  let cloudT = clamp(cloudTransmittance, 0.0, 1.0); let illum = 0.28 + 0.72 * smoothstep(-0.08, 0.24, sunElev) * (0.40 + 0.60 * cloudT);
  let plumeMask = clamp(persistentFoam * (1.0 - 0.65 * clamp(foam, 0.0, 1.0)) * 0.28, 0.0, 0.28);
  let withPlume = waterColor + ((shallowColor * 0.38 + vec3<f32>(0.02, 0.24, 0.25)) * illum - waterColor) * plumeMask;
  let whitecapAlbedo = vec3<f32>(0.97, 0.99, 1.0) * (0.48 + 0.52 * smoothstep(-0.12, 0.22, sunElev) * (0.45 + 0.55 * cloudT));
  return withPlume + (whitecapAlbedo - withPlume) * clamp(foam * (0.65 + 0.35 * evaluatePade56Sigmoid(clamp(foam, 0.0, 1.0))), 0.0, 1.0);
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
  let disp = sampleMultiBandDispCdlod(uv, detailFade, max(max(spanLat * 99658.4, eyeDist * 0.0035), 0.25));
  let fadeLin = clamp((eyeDist - ocean.waveFadeNear) / max(ocean.waveFadeFar - ocean.waveFadeNear, 1.0), 0.0, 1.0);
  let hullMask = evaluateHullExclusionMask(basePosRelEye);
  let amp = pow(1.0 - fadeLin, 5.0) * hullMask;
  let wakeVertex = evaluateVesselWakes(basePosRelEye, detailFade);
  let sweVertex = sampleCoastalSweSurface(localEastM, localNorthM);
  let vWindRaw = vec2<f32>(ocean._p0, ocean._p1);
  let vWindUnit = select(vec2<f32>(1.0, 0.0), normalize(vWindRaw), dot(vWindRaw, vWindRaw) > 1.0e-6);
  var vShore = vec4<f32>(0.0, 0.0, 0.0, 1.0);
  if (eyeDist < 9500.0) {
    let vClip = sampleOceanToroidalClipmap(basePosRelEye);
    vShore = evaluateDecimaShorelineVertexOffset(vClip, localEastM, localNorthM, vWindUnit, ocean.vesselWakeParams.z);
  }
  let effAmp = amp * vShore.w;
  let poleGate = smoothstep(0.0, 0.06, max(cosLat, 0.0));
  let upDisp = disp.y * effAmp + (vShore.z + wakeVertex.x + sweVertex.x) * amp;
  // Lift open-ocean FFT troughs smoothly above 0 m World Terrain ocean tiles so
  // deep wave troughs never clip into flat ellipsoid tiles, fading cleanly to 0 at shore.
  let openSeaTroughLift = 1.65 * smoothstep(0.68, 0.94, vShore.w) * (1.0 - smoothstep(1200.0, 4000.0, eyeDist));
  let flightClear = smoothstep(520.0, 1250.0, eyeDist) * 3.0 + select(0.0, 0.22, vShore.w < 0.96 && eyeDist <= 520.0);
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
}
