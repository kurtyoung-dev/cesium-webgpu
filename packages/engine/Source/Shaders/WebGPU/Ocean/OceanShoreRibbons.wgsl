// OceanShoreRibbons.wgsl — instanced parametric curling shorebreak wave ribbons.
override OVR_REVERSE_Z: bool = false;
override OVR_LOG_DEPTH: bool = false;

struct ShoreRibbonUniforms {
  mvpRelativeToEye: mat4x4<f32>,
  encodedCameraHigh: vec4<f32>,
  encodedCameraLow: vec4<f32>,
  anchorHigh: vec4<f32>,
  anchorLow: vec4<f32>,
  eastAndSimTime: vec4<f32>,
  northAndWindSpeed: vec4<f32>,
  upAndSurfElig: vec4<f32>,
  sunDirAndHdr: vec4<f32>,
  logDepthNearFarAndFactor: vec4<f32>,
  viewRow0: vec4<f32>,
  viewRow1: vec4<f32>,
  viewRow2: vec4<f32>,
  oceanAnchorHighAndPatchL: vec4<f32>,
  oceanAnchorLowAndFoam: vec4<f32>,
  uvOffsetAndCascades: vec4<f32>,
  shallowColorAndProbe: vec4<f32>,
};

struct OceanToroidalRingDesc {
  centerAndInvSpan: vec4<f32>,
  offsetAndTexelRad: vec4<f32>,
};
struct OceanToroidalClipmapUniforms {
  rings: array<OceanToroidalRingDesc, 5>,
  _reserved0: vec4<f32>,
  clipmapControl: vec4<f32>,
};

@group(0) @binding(0) var<uniform> u: ShoreRibbonUniforms;
@group(0) @binding(1) var<uniform> clipU: OceanToroidalClipmapUniforms;
@group(0) @binding(2) var clipTex: texture_2d_array<f32>;
@group(0) @binding(3) var clipSampler: sampler;
@group(0) @binding(4) var foamLaceTex: texture_2d<f32>;
@group(0) @binding(5) var dispTex: texture_2d_array<f32>;
@group(0) @binding(6) var skyCloudProbeTex: texture_2d<f32>;
@group(0) @binding(7) var clampSampler: sampler;

struct VertexOutput {
  @builtin(position) position: vec4<f32>,
  @location(0) ribbonUv: vec2<f32>,
  @location(1) worldNormal: vec3<f32>,
  @location(2) posRelEye: vec3<f32>,
  @location(3) curlMetrics: vec4<f32>,
  @location(4) v_logDepth: f32,
  @location(5) shoreBasis: vec4<f32>,
};

fn wrapLonDeltaRibbon(d: f32) -> f32 {
  return d - round(d * 0.15915494309) * 6.28318530718;
}

fn worldPosToLonLatRibbon(posRelEye: vec3<f32>) -> vec2<f32> {
  let wp = u.encodedCameraHigh.xyz + (u.encodedCameraLow.xyz + posRelEye);
  let dir = normalize(wp * vec3<f32>(1.0, 1.0, 1.0067395));
  return vec2<f32>(atan2(dir.y, dir.x), asin(clamp(dir.z, -1.0, 1.0)));
}

fn sampleRibbonCoastHydro(posRelEye: vec3<f32>, allowWide: bool) -> vec4<f32> {
  if (clipU.clipmapControl.x < 0.25) {
    return vec4<f32>(0.0, 0.0, 0.0, 0.0);
  }
  let ll = worldPosToLonLatRibbon(posRelEye);
  let ring = clipU.rings[0];
  if (ring.centerAndInvSpan.z <= 0.0 || ring.centerAndInvSpan.w <= 0.0) {
    return vec4<f32>(0.0);
  }
  let lx = wrapLonDeltaRibbon(ll.x - ring.centerAndInvSpan.x) * ring.centerAndInvSpan.z;
  let ly = (ll.y - ring.centerAndInvSpan.y) * ring.centerAndInvSpan.w;
  if (max(abs(lx), abs(ly)) > 0.485) {
    return vec4<f32>(0.0);
  }
  let uv = fract(vec2<f32>(lx, ly) + vec2<f32>(0.5) + ring.offsetAndTexelRad.xy);
  let h = textureSampleLevel(clipTex, clipSampler, uv, 0, 0.0);
  let dims = vec2<i32>(max(textureDimensions(clipTex, 0), vec2<u32>(1u)));
  let tc = clamp(vec2<i32>(floor(uv * vec2<f32>(dims))), vec2<i32>(0), dims - vec2<i32>(1));
  let packedG = u32(floor(textureLoad(clipTex, tc, 0, 0).g * 255.0 + 0.5));
  let code = packedG & 15u;
  let nib = (packedG >> 4u) & 15u;
  let isOceanCell = code <= 1u;
  let fetch = select(0.0, select(1.0, f32(nib) / 15.0, nib > 0u), isOceanCell);
  let invDims = vec2<f32>(1.0) / vec2<f32>(dims);
  var grad = vec2<f32>(
    textureSampleLevel(clipTex, clipSampler, fract(uv + vec2<f32>(invDims.x, 0.0)), 0, 0.0).r -
      textureSampleLevel(clipTex, clipSampler, fract(uv - vec2<f32>(invDims.x, 0.0)), 0, 0.0).r,
    textureSampleLevel(clipTex, clipSampler, fract(uv + vec2<f32>(0.0, invDims.y)), 0, 0.0).r -
      textureSampleLevel(clipTex, clipSampler, fract(uv - vec2<f32>(0.0, invDims.y)), 0, 0.0).r,
  );
  if (length(grad) <= 0.012) {
    let s4 = invDims * 4.0;
    grad = vec2<f32>(
      textureSampleLevel(clipTex, clipSampler, fract(uv + vec2<f32>(s4.x, 0.0)), 0, 0.0).r -
        textureSampleLevel(clipTex, clipSampler, fract(uv - vec2<f32>(s4.x, 0.0)), 0, 0.0).r,
      textureSampleLevel(clipTex, clipSampler, fract(uv + vec2<f32>(0.0, s4.y)), 0, 0.0).r -
        textureSampleLevel(clipTex, clipSampler, fract(uv - vec2<f32>(0.0, s4.y)), 0, 0.0).r,
    );
  }
  if (allowWide && length(grad) <= 0.010) {
    let s14 = invDims * 14.0;
    grad = vec2<f32>(
      textureSampleLevel(clipTex, clipSampler, fract(uv + vec2<f32>(s14.x, 0.0)), 0, 0.0).r -
        textureSampleLevel(clipTex, clipSampler, fract(uv - vec2<f32>(s14.x, 0.0)), 0, 0.0).r,
      textureSampleLevel(clipTex, clipSampler, fract(uv + vec2<f32>(0.0, s14.y)), 0, 0.0).r -
        textureSampleLevel(clipTex, clipSampler, fract(uv - vec2<f32>(0.0, s14.y)), 0, 0.0).r,
    );
  }
  let gLen = length(grad);
  let nEN = select(vec2<f32>(0.0, 0.0), grad / max(gLen, 1.0e-5), gLen > 0.006);
  return vec4<f32>(h.r, fetch, nEN.x, nEN.y);
}

@vertex
fn vertexMain(
  @location(0) gridUv: vec2<f32>,
  @builtin(instance_index) instIdx: u32,
) -> VertexOutput {
  var out: VertexOutput;
  out.v_logDepth = 0.0;
  let east = normalize(u.eastAndSimTime.xyz);
  let north = normalize(u.northAndWindSpeed.xyz);
  let up = normalize(u.upAndSurfElig.xyz);
  let simTime = u.eastAndSimTime.w;
  let surfEligGlobal = u.upAndSurfElig.w;

  // Snap anchorRte once to the local shoreline tangent, then lay out 12 x 2
  // coast-aligned overlapping strips (528 m span, 44 m spacing, 52 m width) so
  // continuous curved rollers wrap smoothly around E-W, N-S, and crescent bays.
  let anchorRte = (u.anchorHigh.xyz - u.encodedCameraHigh.xyz) + (u.anchorLow.xyz - u.encodedCameraLow.xyz);
  var anchorSnap = anchorRte;
  var anchorCoast = sampleRibbonCoastHydro(anchorSnap, true);
  for (var aIter: i32 = 0; aIter < 6; aIter++) {
    let agLen = length(anchorCoast.zw);
    if (agLen > 0.2 && abs(anchorCoast.x - 0.56) > 0.014) {
      let aStep = clamp((0.56 - anchorCoast.x) * 140.0, -48.0, 48.0);
      anchorSnap = anchorSnap + east * (anchorCoast.z * aStep) + north * (anchorCoast.w * aStep);
      anchorCoast = sampleRibbonCoastHydro(anchorSnap, true);
    }
  }
  let agFinal = length(anchorCoast.zw);
  let anchorNormalEN = select(vec2<f32>(0.0, 1.0), anchorCoast.zw / max(agFinal, 1.0e-5), agFinal > 0.2);
  let anchorTangentEN = vec2<f32>(-anchorNormalEN.y, anchorNormalEN.x);

  let col = i32(instIdx % 12u) - 6;
  let row = i32(instIdx / 12u);
  let seedOffEN = anchorTangentEN * ((f32(col) + 0.5) * 44.0) + anchorNormalEN * (f32(row) * 28.0);
  var seedRelEye = anchorSnap + east * seedOffEN.x + north * seedOffEN.y;
  var coast = sampleRibbonCoastHydro(seedRelEye, true);
  let targetContour = 0.545 + f32(row) * 0.048;
  for (var iter: i32 = 0; iter < 6; iter++) {
    let gLen = length(coast.zw);
    if (gLen > 0.2 && abs(coast.x - targetContour) > 0.012) {
      let stepM = clamp((targetContour - coast.x) * 120.0, -40.0, 40.0);
      seedRelEye = seedRelEye + east * (coast.z * stepM) + north * (coast.w * stepM);
      coast = sampleRibbonCoastHydro(seedRelEye, true);
    }
  }
  let hydroR = coast.x;
  let fetch = coast.y * surfEligGlobal;
  let gLenFinal = length(coast.zw);
  let shoreNormalEN = select(anchorNormalEN, coast.zw / max(gLenFinal, 1.0e-5), gLenFinal > 0.2);
  let shoreTangentEN = vec2<f32>(-shoreNormalEN.y, shoreNormalEN.x);

  let activeBand =
    smoothstep(0.515, 0.545, hydroR) *
    (1.0 - smoothstep(0.68, 0.74, hydroR)) *
    select(0.0, 1.0, gLenFinal > 0.2);
  if (fetch < 0.30 || activeBand <= 0.01) {
    out.position = vec4<f32>(0.0, 0.0, 2.0, 1.0);
    out.ribbonUv = vec2<f32>(0.0);
    out.worldNormal = up;
    out.posRelEye = seedRelEye;
    out.curlMetrics = vec4<f32>(0.0);
    out.shoreBasis = vec4<f32>(1.0, 0.0, 0.0, 1.0);
    return out;
  }

  // Project ONLY the ribbon centerline onto the curved bay contour BEFORE adding
  // the 3D curling barrel cross-section so the lip stays crisp & never flattens!
  let alongNorm = clamp(gridUv.x, 0.0, 1.0);
  let sAlong = (alongNorm - 0.5) * 52.0;
  var centerRelEye = seedRelEye + east * (shoreTangentEN.x * sAlong) + north * (shoreTangentEN.y * sAlong);
  var centerCoast = sampleRibbonCoastHydro(centerRelEye, false);
  for (var cIter: i32 = 0; cIter < 2; cIter++) {
    let cgLen = length(centerCoast.zw);
    if (cgLen > 0.15 && abs(centerCoast.x - targetContour) > 0.010) {
      let cStep = clamp((targetContour - centerCoast.x) * 90.0, -16.0, 16.0);
      centerRelEye = centerRelEye + east * (centerCoast.z * cStep) + north * (centerCoast.w * cStep);
      centerCoast = sampleRibbonCoastHydro(centerRelEye, false);
    }
  }
  let cgFinal = length(centerCoast.zw);
  let vtxNormalEN = select(shoreNormalEN, centerCoast.zw / max(cgFinal, 1.0e-5), cgFinal > 0.15);
  let vtxTangentEN = vec2<f32>(-vtxNormalEN.y, vtxNormalEN.x);

  // Continuous world-space alongshore coordinate eliminates per-instance seams.
  let llC = worldPosToLonLatRibbon(centerRelEye);
  let worldAlongM = (llC.x * cos(llC.y) * vtxTangentEN.x + llC.y * vtxTangentEN.y) * 6378137.0;
  let crestRip =
    0.78 +
    0.14 * sin(worldAlongM * 0.18 + simTime * 0.45) +
    0.10 * cos(worldAlongM * 0.37 - simTime * 0.62);
  let setGroup = 0.5 + 0.5 * sin(simTime * 0.118 + f32(row) * 1.1 + worldAlongM * 0.012);
  let setAmp = mix(0.76, 1.20, setGroup * setGroup) * activeBand * fetch;
  let breakCycle = fract(simTime * 0.095238 + f32(row) * 0.48 + sin(worldAlongM * 0.0088) * 0.14);
  let breakEnvelope = 0.58 + 0.42 * sin(breakCycle * 3.14159265);
  let alongTaper = smoothstep(0.0, 0.18, alongNorm) * smoothstep(1.0, 0.82, alongNorm);
  let hWave = clamp((0.40 + 0.024 * u.northAndWindSpeed.w) * setAmp * breakEnvelope * alongTaper * crestRip, 0.0, 0.86);

  let v = clamp(gridUv.y, 0.0, 1.0);
  let theta = v * 2.48;
  let shoreTravel = (breakCycle - 0.5) * 3.6;
  let curlForward = (1.0 - cos(theta)) * 1.15 * hWave + smoothstep(0.68, 1.0, v) * 0.52 * hWave + shoreTravel;
  let footEmbed = mix(-0.16, 0.0, smoothstep(0.0, 0.25, v));
  let curlUp = footEmbed + sin(min(theta, 2.25)) * hWave * 0.98 - max(0.0, v - 0.72) * 0.48 * hWave;
  let seaBack = (0.5 - v) * 4.8 * (0.45 + 0.55 * alongTaper);
  let arcBend = sin(worldAlongM * 0.032) * 0.45;

  let crossOffEN = -vtxNormalEN * (curlForward - seaBack - arcBend);
  let baseRelEye = centerRelEye + east * crossOffEN.x + north * crossOffEN.y;
  let vtxSeaMask = smoothstep(0.505, 0.550, centerCoast.x);

  let oceanAnchorRte =
    (u.oceanAnchorHighAndPatchL.xyz - u.encodedCameraHigh.xyz) +
    (u.oceanAnchorLowAndFoam.xyz - u.encodedCameraLow.xyz);
  let relOcean = baseRelEye - oceanAnchorRte;
  let planeM = vec2<f32>(dot(relOcean, east), dot(relOcean, north));
  let patchL = max(u.oceanAnchorHighAndPatchL.w, 1.0);
  let cL1 = max(u.uvOffsetAndCascades.z, 1.0);
  let uv0 = planeM / patchL + u.uvOffsetAndCascades.xy;
  let d0 = textureSampleLevel(dispTex, clipSampler, uv0, 0, 1.0);
  let d1 = textureSampleLevel(dispTex, clipSampler, uv0 * (patchL / cL1), 1, 1.0) * 0.45;
  let shoalFftAmp = smoothstep(0.505, 0.66, centerCoast.x) * 0.65;
  let dFft = (d0 + d1) * shoalFftAmp;
  let posRelEye = baseRelEye + east * dFft.x + north * dFft.z + up * (curlUp + dFft.y);

  let nShore = -cos(theta) * 0.82;
  let nUp = max(0.06, sin(theta) * 0.94);
  let worldNormal = normalize(
    east * (vtxNormalEN.x * nShore) +
    north * (vtxNormalEN.y * nShore) +
    up * nUp,
  );

  out.position = u.mvpRelativeToEye * vec4<f32>(posRelEye, 1.0);
  if (OVR_LOG_DEPTH) {
    let wClip = max(out.position.w, 1.0e-6);
    let nearP = max(u.logDepthNearFarAndFactor.x, 1.0e-4);
    out.v_logDepth = max(wClip - nearP + 1.0, 1.0);
    let logD = log2(out.v_logDepth) * u.logDepthNearFarAndFactor.z;
    out.position.z = select(logD, 1.0 - logD, OVR_REVERSE_Z) * out.position.w;
  }
  out.ribbonUv = vec2<f32>(gridUv.x, v);
  out.worldNormal = worldNormal;
  out.posRelEye = posRelEye;
  out.curlMetrics = vec4<f32>(alongTaper * breakEnvelope * vtxSeaMask, v, hWave, fetch);
  out.shoreBasis = vec4<f32>(vtxTangentEN.x, vtxTangentEN.y, vtxNormalEN.x, vtxNormalEN.y);
  return out;
}

fn sampleRibbonSkyProbe(reflDir: vec3<f32>, east: vec3<f32>, north: vec3<f32>, up: vec3<f32>, rough: f32) -> vec4<f32> {
  if (u.shallowColorAndProbe.w < 0.5) {
    return vec4<f32>(0.0);
  }
  let e = dot(reflDir, east);
  let n = dot(reflDir, north);
  let z = max(dot(reflDir, up), 0.02);
  let invL1 = 1.0 / max(abs(e) + abs(n) + z, 1.0e-5);
  let octUv = clamp(vec2<f32>(e, n) * invL1 * 0.5 + vec2<f32>(0.5), vec2<f32>(0.015), vec2<f32>(0.985));
  return textureSampleLevel(skyCloudProbeTex, clampSampler, octUv, clamp(rough * 2.0, 0.0, 1.5));
}

fn srgbToLinRibbon(c: vec3<f32>) -> vec3<f32> {
  let m = max(c, vec3<f32>(0.0));
  return m * (m * (m * 0.305306011 + 0.682171111) + 0.012522878);
}

fn shadeRibbon(input: VertexOutput) -> vec4<f32> {
  let alphaEnv = clamp(input.curlMetrics.x, 0.0, 1.0);
  if (alphaEnv <= 0.02) { discard; }
  let v = input.ribbonUv.y;
  let simT = u.eastAndSimTime.w;
  let east = normalize(u.eastAndSimTime.xyz);
  let north = normalize(u.northAndWindSpeed.xyz);
  let up = normalize(u.upAndSurfElig.xyz);
  let linearHdr = u.sunDirAndHdr.w > 0.5;

  // All 4 channels of FoamLaceLut: R=cobweb veins, G=micro-froth, B=streak, A=spume breakup.
  let lutA = textureSampleLevel(foamLaceTex, clipSampler, input.ribbonUv * vec2<f32>(11.0, 3.8) + vec2<f32>(simT * 0.05, -v * 0.42), 0.0);
  let lutB = textureSampleLevel(foamLaceTex, clipSampler, input.ribbonUv * vec2<f32>(23.0, 8.2) - vec2<f32>(simT * 0.08, v * 0.72), 0.0);
  let cobweb = clamp(lutA.r * 0.60 + lutB.r * 0.45, 0.0, 1.0);
  let microFroth = clamp(lutA.g * 0.55 + lutB.g * 0.50, 0.0, 1.0);
  let spumeBreak = clamp(lutA.a * 0.60 + lutB.b * 0.45, 0.0, 1.0);

  // True tangent-space wave ripple along local shoreTangent / shoreNormal basis.
  let tDir = east * input.shoreBasis.x + north * input.shoreBasis.y;
  let nDir = east * input.shoreBasis.z + north * input.shoreBasis.w;
  let rip = tDir * ((lutA.r - 0.5) * 0.34) + nDir * ((lutB.g - 0.5) * 0.34);
  let n = normalize(input.worldNormal + rip);
  let viewDir = normalize(-input.posRelEye);
  let sunDir = normalize(u.sunDirAndHdr.xyz);
  let nDotL = max(dot(n, sunDir), 0.0);
  let nDotV = max(dot(n, viewDir), 0.0);
  let backLight = pow(max(dot(viewDir, -sunDir), 0.0), 3.0) * 0.85 + 0.32;

  // Translucent emerald-jade pocket (v=0.25..0.68) coupled to live SkyCloudEnvProbe.
  let thinCrest = smoothstep(0.24, 0.62, v) * (1.0 - smoothstep(0.72, 0.94, v));
  let shallowTint = max(u.shallowColorAndProbe.xyz, vec3<f32>(0.015, 0.14, 0.18));
  let waterBase = select(shallowTint * 0.42, srgbToLinRibbon(shallowTint * 0.42), linearHdr);
  let emeraldRaw = vec3<f32>(0.04, 0.62, 0.52) * backLight * thinCrest * (0.48 + 0.52 * nDotL);
  let emeraldSss = select(emeraldRaw, srgbToLinRibbon(emeraldRaw), linearHdr);
  let fresnel = 0.02 + 0.88 * pow(1.0 - nDotV, 4.8);
  let reflDir = reflect(-viewDir, n);
  let probe = sampleRibbonSkyProbe(reflDir, east, north, up, 0.12);
  let fallbackSkyRaw = vec3<f32>(0.36, 0.60, 0.84) * (0.42 + 0.58 * nDotL);
  let fallbackSky = select(fallbackSkyRaw, srgbToLinRibbon(fallbackSkyRaw), linearHdr);
  // SkyCloudEnvProbe is already linear HDR when active — never double-linearize!
  let skyRefl = select(fallbackSky, probe.xyz, probe.a > 0.5) * fresnel;
  let halfVec = normalize(sunDir + viewDir);
  let sunSpec = pow(max(dot(n, halfVec), 0.0), 120.0) * select(1.15, 2.2, linearHdr);

  // Confine ragged frothy whitewater to the pitching lip (v > 0.56) + lacy cobweb veins.
  let foamStrength = clamp(u.oceanAnchorLowAndFoam.w, 0.25, 1.5);
  let lipNoise = smoothstep(0.54, 0.82, v + (microFroth - 0.45) * 0.32) * (0.55 + 0.45 * spumeBreak);
  let cobwebTrails = smoothstep(0.46, 0.78, cobweb * (0.65 + 0.55 * spumeBreak)) * smoothstep(0.32, 0.66, v);
  let foamMask = clamp(max(lipNoise, cobwebTrails * 0.88) * foamStrength, 0.0, 1.0);
  let foamRaw = vec3<f32>(0.95, 0.98, 1.0) * (0.66 + 0.34 * nDotL);
  let foamCol = select(foamRaw, srgbToLinRibbon(foamRaw), linearHdr);

  var col = waterBase + emeraldSss + skyRefl + vec3<f32>(1.0, 0.96, 0.88) * sunSpec * (1.0 - foamMask * 0.80);
  col = mix(col, foamCol, foamMask);

  // Seamless translucent pocket fading to 0 at submerged sea foot (v < 0.22) and spray tips (v > 0.92).
  let pocketAlpha = smoothstep(0.18, 0.48, v) * (1.0 - smoothstep(0.84, 1.0, v)) * clamp(0.16 + fresnel * 0.52 + thinCrest * 0.28, 0.0, 0.68);
  let raggedLipAlpha = foamMask * (1.0 - smoothstep(0.88, 1.0, v)) * (0.58 + 0.42 * spumeBreak);
  let finalAlpha = clamp(max(pocketAlpha, raggedLipAlpha * 0.95) * alphaEnv, 0.0, 0.94);
  return vec4<f32>(col, finalAlpha);
}

fn ribbonFragDepth(input: VertexOutput) -> f32 {
  if (OVR_LOG_DEPTH) {
    let logD = log2(max(input.v_logDepth, 1.0)) * u.logDepthNearFarAndFactor.z;
    return select(logD, 1.0 - logD, OVR_REVERSE_Z);
  }
  let rasterDepth = input.position.z;
  if (u.logDepthNearFarAndFactor.w > 0.5) {
    let nearS = max(u.viewRow0.w, 1.0e-4);
    let farS = max(u.viewRow1.w, nearS + 1.0);
    let nearC = max(u.logDepthNearFarAndFactor.x, 1.0e-4);
    let farC = max(u.logDepthNearFarAndFactor.y, nearC + 1.0);
    if (OVR_REVERSE_Z) {
      let ratioS = nearS / farS;
      let eyeZ = nearS / max(ratioS + rasterDepth * (1.0 - ratioS), 1.0e-12);
      let ratioC = nearC / farC;
      return clamp((nearC / max(eyeZ, nearC) - ratioC) / max(1.0 - ratioC, 1.0e-12), 0.0, 1.0);
    }
    let eyeZ = (nearS * farS) / max(farS - rasterDepth * (farS - nearS), 1.0e-6);
    return clamp((farC / (farC - nearC)) * (1.0 - nearC / eyeZ), 0.0, 1.0);
  }
  return rasterDepth;
}

struct FragOut {
  @location(0) color: vec4<f32>,
  @builtin(frag_depth) depth: f32,
};

@fragment
fn fragmentMain(input: VertexOutput) -> FragOut {
  let c = shadeRibbon(input);
  if (c.a <= 0.02) { discard; }
  return FragOut(c, ribbonFragDepth(input));
}

struct FragMrtOut {
  @location(0) color: vec4<f32>,
  @location(1) normalRoughness: vec4<f32>,
  @builtin(frag_depth) depth: f32,
};

@fragment
fn fragmentMainMrt(input: VertexOutput) -> FragMrtOut {
  let c = shadeRibbon(input);
  if (c.a <= 0.02) { discard; }
  let wn = normalize(input.worldNormal);
  let ecRaw = vec3<f32>(dot(u.viewRow0.xyz, wn), dot(u.viewRow1.xyz, wn), dot(u.viewRow2.xyz, wn));
  let ecLen = length(ecRaw);
  let normalEC = select(vec3<f32>(0.0, 0.0, 1.0), ecRaw / max(ecLen, 1.0e-5), ecLen > 1.0e-4);
  let rough = mix(0.09, 0.42, smoothstep(0.55, 0.85, input.ribbonUv.y));
  return FragMrtOut(c, vec4<f32>(normalEC, mix(0.90, rough, c.a)), ribbonFragDepth(input));
}
