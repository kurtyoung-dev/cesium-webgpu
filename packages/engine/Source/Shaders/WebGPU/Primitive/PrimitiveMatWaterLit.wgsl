// PrimitiveMatWaterLit.wgsl
// Water material + Blinn-Phong lighting
// Animated water with perturbed normals from a normal map texture
// Includes specular reflections, distance-based fade, and fresnel blending
// Uses RTE (Relative-To-Eye) for 64-bit precision at planetary scale
// Vertex: posHigh(3) + posLow(3) + normal(3) + st(2) = 11 floats = 44 bytes
// Matches CesiumJS Material.WaterType: normalMap, baseWaterColor, blendColor, etc.
//
// Receives cascaded shadows through the primitive effects bind group at
// `@group(3)`; the texture group occupies `@group(2)`. Diffuse and specular
// are shadowed, while the fresnel blend and ambient stay unshadowed.
//
// The point-light cube shadow path calls csm_samplePointShadow from
// chunks/functions; the marker below tells WebGPUPrimitiveShaders.js to
// prepend that chunk at load time.
//>> @chunk csm_samplePointShadow

struct VertexInput {
    @location(0) positionHigh: vec3<f32>,
    @location(1) positionLow: vec3<f32>,
    @location(2) normal: vec3<f32>,
    @location(3) texCoord: vec2<f32>,
}

struct VertexOutput {
    @builtin(position) clipPosition: vec4<f32>,
    @location(0) worldNormal: vec3<f32>,
    @location(1) viewPosition: vec3<f32>,
    @location(2) texCoord: vec2<f32>,
    @location(3) eyePosition: vec3<f32>,
    //>>ifdef LOG_DEPTH
    // Interpolated linear depthFromNearPlusOne; the FS converts it to frag_depth.
    @location(7) v_logDepth: f32,
    //>>endif
}

// Water Lit repurposes the float-55 camera-UBO pad slot (normally
// `_pad1`) as a per-frame `time` value. See writeRTEUniformsLit in
// WebGPUPrimitiveCommands.js — frameNumber is packed there so the wave
// phase advances each frame.
struct CameraUniforms {
    mvpRelativeToEye: mat4x4<f32>,
    modelViewRelativeToEye: mat4x4<f32>,
    normalMatrix: mat4x4<f32>,
    encodedCameraHigh: vec3<f32>,
    _pad0: f32,
    encodedCameraLow: vec3<f32>,
    time: f32,
    lightDirection: vec4<f32>,
    previousViewProjection: mat4x4<f32>,
    inverseViewQuaternion: vec4<f32>,
    //>>ifdef LOG_DEPTH
    // Renderer-wide log depth (Approach A):
    //   x = frustum near, y = frustum far,
    //   z = oneOverLog2FarDepthFromNearPlusOne (the log-depth factor),
    //   w = reserved. Packed by WebGPUPrimitiveCommands.writeRTEUniformsLit
    // into the 16-byte tail appended after inverseViewQuaternion
    // (LIT_CAMERA_BYTES 320 -> 336). See WebGPULogDepth.ts.
    logDepth: vec4<f32>,
    //>>endif
}

// Material.WaterType fabric: baseWaterColor, blendColor, specularMap,
// normalMap, frequency, animationSpeed, amplitude, specularIntensity,
// fadeFactor. `sunHorizonGate` reads float 13 of the 16-float
// MaterialUniformBuffer allocation, a padding float the stock Water fabric does
// not declare, so it stays zero and the default lighting path is taken unless a
// custom Water fabric declares a `sunHorizonGate` uniform. Wave phase is driven
// by `camera.time` (frameNumber) — see writeRTEUniformsLit.
struct MaterialUniforms {
    baseWaterColor: vec4<f32>,
    blendColor: vec4<f32>,
    frequency: f32,
    animationSpeed: f32,
    amplitude: f32,
    specularIntensity: f32,
    fadeFactor: f32,
    sunHorizonGate: f32,
}

@group(0) @binding(0) var<uniform> camera: CameraUniforms;
@group(1) @binding(0) var<uniform> material: MaterialUniforms;
@group(2) @binding(0) var textureSampler: sampler;
@group(2) @binding(1) var normalMapTexture: texture_2d<f32>;
@group(2) @binding(2) var specularMapTexture: texture_2d<f32>;

struct EffectsUniforms {
    shadowMatrix: mat4x4<f32>,
    shadowMapSize: vec2<f32>,
    shadowDarkness: f32,
    shadowSoftShadows: f32,
    clippingPlaneCount: u32,
    clippingUnionMode: u32,
    clippingEdgeWidth: f32,
    clippingPolygonCount: u32,
    clippingEdgeColor: vec4<f32>,
    clipPlaneEqHW: array<vec4<f32>, 8>,
    atmosphereLutControl: vec4<f32>,
    csmControl: vec4<f32>,
    // Declared through pointLightPositionRTE so the point-light cube shadow
    // path can read its controls from the shared effects UBO.
    edgeControl: vec4<f32>,
    edgeViewport: vec4<f32>,
    pointLightControl: vec4<f32>,
    pointLightPositionRTE: vec4<f32>,
}

struct CSMParams {
    cascadeVP0: mat4x4<f32>,
    cascadeVP1: mat4x4<f32>,
    cascadeVP2: mat4x4<f32>,
    cascadeVP3: mat4x4<f32>,
    cascadeSplits: vec4<f32>,
    blendBands: vec4<f32>,
    cascadeMinBias: vec4<f32>,
    cascadeMaxSlopeBias: vec4<f32>,
}

@group(3) @binding(0) var<uniform> effects: EffectsUniforms;
@group(3) @binding(1) var shadowDepthTex: texture_depth_2d;
@group(3) @binding(2) var shadowCompSampler: sampler_comparison;
@group(3) @binding(10) var<uniform> csmParams: CSMParams;
@group(3) @binding(11) var cascadeDepthArray: texture_depth_2d_array;
@group(3) @binding(17) var pointLightCubeDepth: texture_depth_cube;

//>>ifdef LOG_DEPTH
// Renderer-wide log depth (Approach A). These mirror the canonical definitions
// in PrimitivePhongColor.wgsl / Shaders/WebGPU/chunks/functions/csm_*LogDepth —
// keep them byte-compatible. near/far/factor come from camera.logDepth.
fn csm_vertexLogDepth(clipPosition: vec4<f32>, near: f32) -> f32 {
    return (clipPosition.w - near) + 1.0;
}
fn csm_updatePositionDepth(clipPosition: vec4<f32>) -> vec4<f32> {
    var coords = clipPosition;
    coords.z = clamp(coords.z / coords.w, 0.0, 1.0) * coords.w;
    return coords;
}
fn csm_writeLogDepth(depthFromNearPlusOne: f32, oneOverLog2FarDepthFromNearPlusOne: f32) -> f32 {
    return log2(depthFromNearPlusOne) * oneOverLog2FarDepthFromNearPlusOne;
}
// Per-fragment interpolated depthFromNearPlusOne, stashed by fragmentMain.
var<private> g_fragLogDepth: f32;
//>>endif

fn translateRelativeToEye(high: vec3<f32>, low: vec3<f32>) -> vec4<f32> {
    var highDiff = high - camera.encodedCameraHigh;
    if (length(highDiff) == 0.0) { highDiff = vec3<f32>(0.0); }
    let lowDiff = low - camera.encodedCameraLow;
    return vec4<f32>(highDiff + lowDiff, 1.0);
}

fn rotateEyeToWorld(vector: vec3<f32>, quaternion: vec4<f32>) -> vec3<f32> {
    let t = 2.0 * cross(quaternion.xyz, vector);
    return vector + quaternion.w * t + cross(quaternion.xyz, t);
}

fn selectCascade(viewDepth: f32, splits: vec4<f32>) -> u32 {
    if (viewDepth < splits.x) { return 0u; }
    if (viewDepth < splits.y) { return 1u; }
    if (viewDepth < splits.z) { return 2u; }
    return 3u;
}

fn getCascadeVP(idx: u32) -> mat4x4<f32> {
    switch (idx) {
        case 0u: { return csmParams.cascadeVP0; }
        case 1u: { return csmParams.cascadeVP1; }
        case 2u: { return csmParams.cascadeVP2; }
        default: { return csmParams.cascadeVP3; }
    }
}

fn cascadeDepthBias(cascadeIdx: u32, normal: vec3<f32>, lightDir: vec3<f32>) -> f32 {
    let nDotL = clamp(dot(normalize(normal), normalize(lightDir)), 0.0, 1.0);
    let minBias = csmParams.cascadeMinBias[cascadeIdx];
    let maxSlope = csmParams.cascadeMaxSlopeBias[cascadeIdx];
    let slopeBias = maxSlope * (1.0 - nDotL);
    return max(minBias, slopeBias);
}

fn sampleOneCascade(eyePos: vec3<f32>, cascadeIdx: u32, depthBias: f32) -> f32 {
    let vp = getCascadeVP(cascadeIdx);
    let clipPos = vp * vec4<f32>(eyePos, 1.0);
    let ndc = clipPos.xyz / clipPos.w;
    let uv = vec2<f32>(ndc.x * 0.5 + 0.5, 1.0 - (ndc.y * 0.5 + 0.5));
    let depth = ndc.z - depthBias;
    if (uv.x < 0.0 || uv.x > 1.0 || uv.y < 0.0 || uv.y > 1.0 ||
        depth > 1.0 || depth < 0.0) {
        return 1.0;
    }
    // Soften the cascade edge with a 3x3 PCF box kernel, matching WebGL's
    // czm_shadowVisibility USE_SOFT_SHADOWS path. The kernel radius, in
    // shadow texels, is effects.csmControl.y; 0 falls back to a single
    // hardware-comparison tap and a hard edge.
    let csmPcfRadius = effects.csmControl.y;
    if (csmPcfRadius <= 0.0) {
      return textureSampleCompareLevel(
        cascadeDepthArray, shadowCompSampler, uv, i32(cascadeIdx), depth);
    }
    let csmDim = vec2<f32>(textureDimensions(cascadeDepthArray, 0));
    let csmTexel = csmPcfRadius / max(csmDim, vec2<f32>(1.0));
    var csmVis = 0.0;
    for (var sx: i32 = -1; sx <= 1; sx++) {
      for (var sy: i32 = -1; sy <= 1; sy++) {
        let csmOff = vec2<f32>(f32(sx), f32(sy)) * csmTexel;
        csmVis = csmVis + textureSampleCompareLevel(
            cascadeDepthArray, shadowCompSampler, uv + csmOff, i32(cascadeIdx), depth);
      }
    }
    return csmVis * (1.0 / 9.0);
}

fn sampleCascadeShadow(
    eyePos: vec3<f32>,
    viewDepth: f32,
    normal: vec3<f32>,
    lightDir: vec3<f32>,
) -> f32 {
    let cascadeIdx = selectCascade(viewDepth, csmParams.cascadeSplits);
    let bias0 = cascadeDepthBias(cascadeIdx, normal, lightDir);
    let s0 = sampleOneCascade(eyePos, cascadeIdx, bias0);
    let splitDist = csmParams.cascadeSplits[cascadeIdx];
    let blendBand = csmParams.blendBands[cascadeIdx];
    let blendStart = splitDist - blendBand;
    if (viewDepth > blendStart && cascadeIdx < 3u) {
        let nextIdx = cascadeIdx + 1u;
        let bias1 = cascadeDepthBias(nextIdx, normal, lightDir);
        let s1 = sampleOneCascade(eyePos, nextIdx, bias1);
        let blendT = smoothstep(blendStart, splitDist, viewDepth);
        return mix(s0, s1, blendT);
    }
    return s0;
}

// Point-light cube shadow receive, through the csm_samplePointShadow chunk.
fn computeShadowFactorPointLight(fragRTE: vec3<f32>) -> f32 {
    if (effects.shadowDarkness >= 1.0) { return 1.0; }
    let visibility = csm_samplePointShadow(
        pointLightCubeDepth,
        shadowCompSampler,
        fragRTE,
        effects.pointLightPositionRTE.xyz,
        effects.pointLightControl.z,
        effects.pointLightControl.y,
        effects.pointLightControl.w,
        effects.pointLightPositionRTE.w,
        effects.shadowMapSize.x,
    );
    return mix(effects.shadowDarkness, 1.0, visibility);
}

fn computeShadowFactorCSM(
    eyePos: vec3<f32>,
    viewDepth: f32,
    normal: vec3<f32>,
    lightDir: vec3<f32>,
) -> f32 {
    if (effects.shadowDarkness >= 1.0) { return 1.0; }
    let visibility = sampleCascadeShadow(eyePos, viewDepth, normal, lightDir);
    return mix(effects.shadowDarkness, 1.0, visibility);
}

@vertex
fn vertexMain(input: VertexInput) -> VertexOutput {
    var output: VertexOutput;
    let posRTE = translateRelativeToEye(input.positionHigh, input.positionLow);
    output.clipPosition = camera.mvpRelativeToEye * posRTE;
    output.worldNormal = (camera.normalMatrix * vec4<f32>(input.normal, 0.0)).xyz;
    let viewPosition = (camera.modelViewRelativeToEye * posRTE).xyz;
    output.viewPosition = viewPosition;
    output.eyePosition = rotateEyeToWorld(viewPosition, camera.inverseViewQuaternion);
    output.texCoord = input.texCoord;

    //>>ifdef LOG_DEPTH
    // Renderer-wide log depth: interpolate linear depthFromNearPlusOne and clamp
    // clip-z so the FS-written log depth isn't pre-empted by clipping. near =
    // camera.logDepth.x; computed from clipPosition.w BEFORE the clamp.
    output.v_logDepth = csm_vertexLogDepth(output.clipPosition, camera.logDepth.x);
    output.clipPosition = csm_updatePositionDepth(output.clipPosition);
    //>>endif
    return output;
}

struct WaterShadedFragment {
    color: vec4<f32>,
    normalRoughness: vec4<f32>,
}

struct FragOutputSingle {
    @location(0) color: vec4<f32>,
    //>>ifdef LOG_DEPTH
    @builtin(frag_depth) depth: f32,
    //>>endif
}

// G-buffer MRT output for opaque water when the scene MRT attachment is active:
// slot 0 is the lit color, slot 1 the perturbed eye-space wave normal and
// distance-attenuated roughness.
struct FragOutputMrt {
    @location(0) color: vec4<f32>,
    @location(1) normalRoughness: vec4<f32>,
    //>>ifdef LOG_DEPTH
    @builtin(frag_depth) depth: f32,
    //>>endif
}

// Level-0 texel-center clamp matching WebGL's mip-less CLAMP_TO_EDGE Material
// sampler so wrapped wave octaves and specular masks never bleed opposite edges
// or coarse mip levels.
fn clampWaterTexCoord(uv: vec2<f32>, texDims: vec2<f32>) -> vec2<f32> {
    let safeDims = max(texDims, vec2<f32>(1.0));
    let halfTexel = vec2<f32>(0.5) / safeDims;
    return clamp(uv, halfTexel, vec2<f32>(1.0) - halfTexel);
}

fn classicWaterNoiseTap(uv: vec2<f32>) -> vec4<f32> {
    let dims = vec2<f32>(textureDimensions(normalMapTexture, 0));
    let clamped = clampWaterTexCoord(uv, dims);
    return textureSampleLevel(normalMapTexture, textureSampler, clamped, 0.0);
}

fn classicWaterNoise(uv: vec2<f32>, time: f32) -> vec4<f32> {
    let d2 = vec2<f32>(897.0, 983.0);
    let d3 = vec2<f32>(991.0, 877.0);
    let uv0 = fract(uv / 103.0 + time * vec2<f32>(1.0 / 17.0, 0.0));
    let uv1 = fract(uv / 107.0 + time * vec2<f32>(-1.0 / 29.0, 0.0) + vec2<f32>(0.23));
    let uv2 = fract(uv / d2 + time * vec2<f32>(1.0 / 101.0, 1.0 / 59.0) + vec2<f32>(0.51));
    let uv3 = fract(uv / d3 + time * vec2<f32>(-1.0 / 109.0, -1.0 / 57.0) + vec2<f32>(0.71));
    let noise =
        classicWaterNoiseTap(uv0) +
        classicWaterNoiseTap(uv1) +
        classicWaterNoiseTap(uv2) +
        classicWaterNoiseTap(uv3);
    return ((noise / 4.0) - 0.5) * 2.0;
}

fn sampleWaterSpecularMask(uv: vec2<f32>) -> f32 {
    let dims = vec2<f32>(textureDimensions(specularMapTexture, 0));
    let clamped = clampWaterTexCoord(uv, dims);
    return textureSampleLevel(specularMapTexture, textureSampler, clamped, 0.0).x;
}

fn computeWaterTangentNormal(
    rawNoise: vec3<f32>,
    amplitude: f32,
    fade: f32,
    specularMapValue: f32,
) -> vec3<f32> {
    if (amplitude <= 0.0) {
        return vec3<f32>(0.0, 0.0, 1.0);
    }
    let safeFade = max(fade, 1.0);
    let mask = clamp(specularMapValue, 0.0, 1.0);
    let scaled = vec3<f32>(
        rawNoise.x / safeFade,
        rawNoise.y / safeFade,
        rawNoise.z / amplitude
    );
    let masked = mix(vec3<f32>(0.0, 0.0, 50.0), scaled, mask);
    return normalize(masked);
}

fn computeWaterLightingTerms(
    geometricNormal: vec3<f32>,
    perturbedNormal: vec3<f32>,
    lightDir: vec3<f32>,
    viewDir: vec3<f32>,
    specularIntensity: f32,
    sunHorizonGate: f32,
) -> vec3<f32> {
    let halfSum = lightDir + viewDir;
    let halfDir = halfSum / max(length(halfSum), 1.0e-6);
    let nDotH = max(dot(perturbedNormal, halfDir), 0.0);
    let baseSpecular = pow(nDotH, 64.0) * specularIntensity;
    let phongDiffuse = 0.5 * (
        max(dot(perturbedNormal, vec3<f32>(0.0, 0.0, 1.0)), 0.0) +
        max(dot(perturbedNormal, vec3<f32>(0.0, 1.0, 0.0)), 0.0)
    );
    let gateWeight = clamp(sunHorizonGate, 0.0, 1.0);
    if (gateWeight <= 0.0) {
        return vec3<f32>(0.5, phongDiffuse, baseSpecular);
    }
    let horizonVis = clamp(dot(geometricNormal, lightDir) * 4.0, 0.0, 1.0);
    let sunDiffuse = 0.62 * max(dot(perturbedNormal, lightDir), 0.0) * horizonVis;
    let sunSpecular = baseSpecular * horizonVis;
    let ambient = mix(0.5, 0.38, gateWeight);
    let diffuse = mix(phongDiffuse, sunDiffuse, gateWeight);
    let specular = mix(baseSpecular, sunSpecular, gateWeight);
    return vec3<f32>(ambient, diffuse, specular);
}

fn packWaterNormalRoughness(
    perturbedNormal: vec3<f32>,
    fade: f32,
    waterMask: f32,
) -> vec4<f32> {
    let unitNormal = normalize(perturbedNormal);
    let waveRoughness = clamp(
        0.08 + (1.0 - 1.0 / max(fade, 1.0)) * 0.25,
        0.08,
        0.35
    );
    let roughness = mix(0.85, waveRoughness, clamp(waterMask, 0.0, 1.0));
    return vec4<f32>(unitNormal.x, unitNormal.y, unitNormal.z, roughness);
}

fn shadeWaterLit(input: VertexOutput) -> WaterShadedFragment {
    // Wave phase from the per-frame camera `time` slot (frameNumber).
    // Matches upstream Water.glsl: `time = czm_frameNumber * animationSpeed`.
    let t = camera.time * material.animationSpeed;
    let freq = material.frequency;
    let viewDist = length(input.viewPosition);

    // Distance-based fade and specular land/water mask at mip level 0.
    let fade = max(1.0, (viewDist / 10000000000.0) * freq * material.fadeFactor);
    let waterMask = sampleWaterSpecularMask(input.texCoord);
    let rawNoise = classicWaterNoise(input.texCoord * freq, t).xyz;
    let waveNormal = computeWaterTangentNormal(
        rawNoise,
        material.amplitude,
        fade,
        waterMask,
    );

    // Perturb the geometric eye-space normal in the screen-derived tangent frame.
    let N = normalize(input.worldNormal);
    let dPdx = dpdx(input.viewPosition);
    let dPdy = dpdy(input.viewPosition);
    let tangentRaw = dPdx - N * dot(dPdx, N);
    let tangentLen = length(tangentRaw);
    let T = select(vec3<f32>(1.0, 0.0, 0.0), tangentRaw / max(tangentLen, 1.0e-6), tangentLen > 1.0e-6);
    let B = normalize(cross(N, T));
    let perturbedNormal = normalize(
        T * waveNormal.x + B * waveNormal.y + N * waveNormal.z
    );

    let V = normalize(-input.viewPosition);
    let L = normalize(camera.lightDirection.xyz);
    let NdotV = max(dot(perturbedNormal, V), 0.0);
    let fresnel = pow(1.0 - NdotV, 5.0);

    let lighting = computeWaterLightingTerms(
        N,
        perturbedNormal,
        L,
        V,
        material.specularIntensity,
        material.sunHorizonGate,
    );
    let ambientTerm = material.baseWaterColor.rgb * lighting.x;
    var directTerm = material.baseWaterColor.rgb * lighting.y;
    var spec = vec3<f32>(lighting.z);

    // Point-light cube shadows take precedence over the cascaded shadow map.
    if (effects.pointLightControl.x > 0.5) {
        let shadowFactor = computeShadowFactorPointLight(input.eyePosition);
        directTerm = directTerm * shadowFactor;
        spec = spec * shadowFactor;
    } else if (effects.csmControl.x > 0.5) {
        let viewDepth = abs(input.viewPosition.z);
        let shadowFactor = computeShadowFactorCSM(
            input.eyePosition, viewDepth, perturbedNormal, L,
        );
        directTerm = directTerm * shadowFactor;
        spec = spec * shadowFactor;
    }

    let diffuseColor = ambientTerm + directTerm;
    let waterColor = mix(diffuseColor, material.blendColor.rgb, fresnel * 0.6);

    // Additive Forward+ clustered lighting on the wave-perturbed eye-space
    // normal. Water carries no PBR material, so the base water color stands in
    // for albedo and F0/roughness are a synthesized neutral dielectric.
    let clusteredContrib = evalClusteredLights(
        input.viewPosition, perturbedNormal, V,
        vec3<f32>(0.04), 0.5, material.baseWaterColor.rgb,
        input.clipPosition.xy, input.viewPosition.z,
    );
    let finalColor = waterColor + spec + clusteredContrib;

    var shaded: WaterShadedFragment;
    shaded.color = vec4<f32>(finalColor, material.baseWaterColor.a * waterMask);
    shaded.normalRoughness = packWaterNormalRoughness(perturbedNormal, fade, waterMask);
    return shaded;
}

@fragment
fn fragmentMain(input: VertexOutput) -> FragOutputSingle {
    //>>ifdef LOG_DEPTH
    g_fragLogDepth = input.v_logDepth;
    //>>endif
    let shaded = shadeWaterLit(input);
    var outSingle: FragOutputSingle;
    outSingle.color = shaded.color;
    //>>ifdef LOG_DEPTH
    outSingle.depth = csm_writeLogDepth(g_fragLogDepth, camera.logDepth.z);
    //>>endif
    return outSingle;
}

@fragment
fn fragmentMainMrt(input: VertexOutput) -> FragOutputMrt {
    //>>ifdef LOG_DEPTH
    g_fragLogDepth = input.v_logDepth;
    //>>endif
    let shaded = shadeWaterLit(input);
    var outMrt: FragOutputMrt;
    outMrt.color = shaded.color;
    outMrt.normalRoughness = shaded.normalRoughness;
    //>>ifdef LOG_DEPTH
    outMrt.depth = csm_writeLogDepth(g_fragLogDepth, camera.logDepth.z);
    //>>endif
    return outMrt;
}
