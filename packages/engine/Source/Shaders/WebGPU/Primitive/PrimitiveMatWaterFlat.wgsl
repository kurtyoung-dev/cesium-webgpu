// PrimitiveMatWaterFlat.wgsl
// Water material, no lighting
// Simplified animated water effect using procedural wave patterns
// Blends baseWaterColor with blendColor based on distance-based fade
// Uses RTE (Relative-To-Eye) for 64-bit precision at planetary scale
// Vertex: posHigh(3) + posLow(3) + st(2) = 8 floats = 32 bytes
// Matches CesiumJS Material.WaterType (simplified — no specular/normal map textures)

struct VertexInput {
    @location(0) positionHigh: vec3<f32>,
    @location(1) positionLow: vec3<f32>,
    @location(2) texCoord: vec2<f32>,
}

struct VertexOutput {
    @builtin(position) position: vec4<f32>,
    @location(0) texCoord: vec2<f32>,
    // Eye-space position, read by wave-distance fade and aerial-perspective fog.
    @location(2) eyePosition: vec3<f32>,
    //>>ifdef LOG_DEPTH
    // Interpolated linear depthFromNearPlusOne; the FS converts it to frag_depth.
    @location(7) v_logDepth: f32,
    //>>endif
}

// Water Flat repurposes the float-23 camera-UBO pad slot (normally
// `_pad1`) as a per-frame `time` value. See writeRTEUniformsFlat in
// WebGPUPrimitiveCommands.js — frameNumber is packed there so the wave
// phase advances each frame. Matches upstream `czm_frameNumber` semantic.
struct CameraUniforms {
    mvpRelativeToEye: mat4x4<f32>,
    encodedCameraHigh: vec3<f32>,
    _pad0: f32,
    encodedCameraLow: vec3<f32>,
    time: f32,
        previousViewProjection: mat4x4<f32>,
    //>>ifdef LOG_DEPTH
    // Renderer-wide log depth (Approach A):
    //   x = frustum near, y = frustum far,
    //   z = oneOverLog2FarDepthFromNearPlusOne (the log-depth factor),
    //   w = reserved. Packed by WebGPUPrimitiveCommands.writeRTEUniformsFlat
    // into the 16-byte FLAT UB tail (FLAT_CAMERA_BYTES 160 -> 176).
    logDepth: vec4<f32>,
    //>>endif
}

// Material.WaterType fabric: baseWaterColor, blendColor, specularMap,
// normalMap, frequency, animationSpeed, amplitude, specularIntensity,
// fadeFactor. Textures live on binding slots; wave phase is driven by
// `camera.time` (frameNumber) — see writeRTEUniformsFlat.
struct MaterialUniforms {
    baseWaterColor: vec4<f32>,
    blendColor: vec4<f32>,
    frequency: f32,
    animationSpeed: f32,
    amplitude: f32,
    specularIntensity: f32,
    fadeFactor: f32,
}

@group(0) @binding(0) var<uniform> camera: CameraUniforms;
@group(1) @binding(0) var<uniform> material: MaterialUniforms;
@group(2) @binding(0) var textureSampler: sampler;
// Dual texture layout, matching the Lit variant.
@group(2) @binding(1) var normalMapTexture: texture_2d<f32>;
@group(2) @binding(2) var specularMapTexture: texture_2d<f32>;

// Truncated EffectsUniforms, sized to reach the `atmosphereLutControl:
// vec4<f32>` slot at byte offset 240 in the shared 480-byte UBO (see
// `WebGPUEffectsBindGroup.js`). Declaring less than the full UBO is safe —
// WGSL sees only the prefix.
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
}

@group(3) @binding(0) var<uniform> effects: EffectsUniforms;
// Aerial-perspective LUT bindings 7/8/9.
@group(3) @binding(7) var atmosphereTransmittanceLut: texture_2d<f32>;
@group(3) @binding(8) var atmosphereInscatterLut: texture_2d<f32>;
@group(3) @binding(9) var atmosphereLutSampler: sampler;

//>>ifdef LOG_DEPTH
// Renderer-wide log depth (Approach A). Mirror of PrimitivePhongColor.wgsl —
// keep byte-compatible. near/far/factor come from camera.logDepth. The FS swaps
// to a FragOut struct so it can write @builtin(frag_depth) alongside the color.
struct FragOut {
    @location(0) color: vec4<f32>,
    @builtin(frag_depth) depth: f32,
}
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

@vertex
fn vertexMain(input: VertexInput) -> VertexOutput {
    var output: VertexOutput;
    let posRTE = translateRelativeToEye(input.positionHigh, input.positionLow);
    output.position = camera.mvpRelativeToEye * posRTE;
    output.eyePosition = posRTE.xyz;
    output.texCoord = input.texCoord;
    //>>ifdef LOG_DEPTH
    // Renderer-wide log depth: interpolate linear depthFromNearPlusOne and clamp
    // clip-z so the FS-written log depth isn't pre-empted by clipping.
    output.v_logDepth = csm_vertexLogDepth(output.position, camera.logDepth.x);
    output.position = csm_updatePositionDepth(output.position);
    //>>endif
    return output;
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

fn computeCameraUpAndAltitude(
    camHigh: vec3<f32>,
    camLow: vec3<f32>,
    innerRadius: f32,
) -> vec4<f32> {
    let cameraWC = camHigh + camLow;
    let camLen = max(length(cameraWC), 1.0);
    let upDir = cameraWC / camLen;
    let cameraAltitude = max(0.0, camLen - innerRadius);
    return vec4<f32>(upDir.x, upDir.y, upDir.z, cameraAltitude);
}

@fragment
//>>ifdef LOG_DEPTH
fn fragmentMain(input: VertexOutput) -> FragOut {
//>>else
fn fragmentMain(input: VertexOutput) -> @location(0) vec4<f32> {
//>>endif
    //>>ifdef LOG_DEPTH
    g_fragLogDepth = input.v_logDepth;
    //>>endif
    // Wave phase from the per-frame camera `time` slot (frameNumber).
    // Matches upstream Water.glsl: `time = czm_frameNumber * animationSpeed`.
    let t = camera.time * material.animationSpeed;
    let freq = material.frequency;
    let eyeDist = length(input.eyePosition);

    // Distance-based fade and specular land/water mask at mip level 0.
    let fade = max(1.0, (eyeDist / 10000000000.0) * freq * material.fadeFactor);
    let waterMask = sampleWaterSpecularMask(input.texCoord);
    let rawNoise = classicWaterNoise(input.texCoord * freq, t).xyz;
    let waveNormal = computeWaterTangentNormal(
        rawNoise,
        material.amplitude,
        fade,
        waterMask,
    );

    // Blend base water color with blend color from the attenuated wave slope.
    let blendFactor = clamp(0.5 + waveNormal.x * 0.5, 0.0, 1.0);
    let waterColor = mix(material.baseWaterColor.rgb, material.blendColor.rgb, blendFactor);
    var finalColor = vec4<f32>(waterColor, material.baseWaterColor.a * waterMask);

    // Aerial-perspective fog blend, mirroring
    // `PrimitiveBasicColor.wgsl::fragmentMain`.
    if (effects.atmosphereLutControl.x > 0.5) {
        let innerRadius = effects.atmosphereLutControl.y;
        let thickness = max(1.0, effects.atmosphereLutControl.z);
        let camUpAlt = computeCameraUpAndAltitude(
            camera.encodedCameraHigh,
            camera.encodedCameraLow,
            innerRadius,
        );
        let viewDirWS = normalize(input.eyePosition);
        let upDir = camUpAlt.xyz;
        let cosViewZenith = clamp(dot(viewDirWS, upDir), -1.0, 1.0);
        let cameraAltitude = camUpAlt.w;
        let uCoord = clamp(cosViewZenith * 0.5 + 0.5, 0.0, 1.0);
        let vCoord = clamp(cameraAltitude / thickness, 0.0, 1.0);

        let tSample = textureSampleLevel(
            atmosphereTransmittanceLut, atmosphereLutSampler,
            vec2<f32>(uCoord, vCoord), 0.0,
        );
        let iSample = textureSampleLevel(
            atmosphereInscatterLut, atmosphereLutSampler,
            vec2<f32>(uCoord, vCoord), 0.0,
        );
        let transmittance =
            clamp((tSample.r + tSample.g + tSample.b) / 3.0, 0.0, 1.0);

        let excessAltitude = max(0.0, cameraAltitude - thickness);
        let orbitFalloff = exp(-excessAltitude / thickness);

        let fogWeight = clamp(iSample.a, 0.0, 1.0) * orbitFalloff;
        finalColor = vec4<f32>(
            mix(finalColor.rgb, iSample.rgb, fogWeight),
            finalColor.a,
        );
        if (effects.atmosphereLutControl.w > 0.5) {
            finalColor = vec4<f32>(
                finalColor.rgb * mix(1.0, transmittance, fogWeight),
                finalColor.a,
            );
        }
    }

    //>>ifdef LOG_DEPTH

    return FragOut(finalColor, csm_writeLogDepth(g_fragLogDepth, camera.logDepth.z));

    //>>else

    return finalColor;

    //>>endif
}
