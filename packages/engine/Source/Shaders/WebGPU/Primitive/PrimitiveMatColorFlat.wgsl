// PrimitiveMatColorFlat.wgsl
// Material uniform color, no lighting (flat shading)
// Uses RTE (Relative-To-Eye) for 64-bit precision at planetary scale
// Vertex: posHigh(3) + posLow(3) + st(2) = 8 floats = 32 bytes
// Camera UBO: group(0) binding(0) — Material UBO: group(1) binding(0)
// Effects UBO: group(2) binding(0) — aerial-perspective lookup controls only

//>>ifdef PRIMITIVE_LIT_SHADING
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
    @location(7) v_logDepth: f32,
    //>>endif
}

struct CameraUniforms {
    mvpRelativeToEye: mat4x4<f32>,
    modelViewRelativeToEye: mat4x4<f32>,
    normalMatrix: mat4x4<f32>,
    encodedCameraHigh: vec3<f32>,
    _pad0: f32,
    encodedCameraLow: vec3<f32>,
    _pad1: f32,
    lightDirection: vec4<f32>,
    previousViewProjection: mat4x4<f32>,
    inverseViewQuaternion: vec4<f32>,
    //>>ifdef LOG_DEPTH
    logDepth: vec4<f32>,
    //>>endif
}

struct MaterialUniforms {
    color: vec4<f32>,
}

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

@group(0) @binding(0) var<uniform> camera: CameraUniforms;
@group(1) @binding(0) var<uniform> material: MaterialUniforms;
@group(2) @binding(0) var<uniform> effects: EffectsUniforms;
@group(2) @binding(1) var shadowDepthTex: texture_depth_2d;
@group(2) @binding(2) var shadowCompSampler: sampler_comparison;
@group(2) @binding(7) var atmosphereTransmittanceLut: texture_2d<f32>;
@group(2) @binding(8) var atmosphereInscatterLut: texture_2d<f32>;
@group(2) @binding(9) var atmosphereLutSampler: sampler;
@group(2) @binding(10) var<uniform> csmParams: CSMParams;
@group(2) @binding(11) var cascadeDepthArray: texture_depth_2d_array;
@group(2) @binding(17) var pointLightCubeDepth: texture_depth_cube;
//>>else
struct VertexInput {
    @location(0) positionHigh: vec3<f32>,
    @location(1) positionLow: vec3<f32>,
    @location(2) texCoord: vec2<f32>,
}

struct VertexOutput {
    @builtin(position) position: vec4<f32>,
    @location(0) texCoord: vec2<f32>,
    // Eye-space position consumed by the aerial-perspective fog block.
    @location(1) eyePosition: vec3<f32>,
    //>>ifdef LOG_DEPTH
    // Interpolated linear depthFromNearPlusOne; the FS converts it to frag_depth.
    @location(7) v_logDepth: f32,
    //>>endif
}

struct CameraUniforms {
    mvpRelativeToEye: mat4x4<f32>,
    encodedCameraHigh: vec3<f32>,
    _pad0: f32,
    encodedCameraLow: vec3<f32>,
    _pad1: f32,
    // Previous frame's view-projection matrix for temporal antialiasing and
    // motion-vector reprojection, supplied by
    // `UniformState._previousViewProjection`.
    previousViewProjection: mat4x4<f32>,
    //>>ifdef LOG_DEPTH
    // Renderer-wide log-depth parameters:
    //   x = frustum near, y = frustum far,
    //   z = oneOverLog2FarDepthFromNearPlusOne (the log-depth factor),
    //   w = reserved. Packed by WebGPUPrimitiveCommands.writeRTEUniformsFlat
    // into the 16-byte flat UBO tail (FLAT_CAMERA_BYTES 160 -> 176).
    logDepth: vec4<f32>,
    //>>endif
}

struct MaterialUniforms {
    color: vec4<f32>,
}

// Prefix of the shared 480-byte effects uniform buffer through
// `atmosphereLutControl` at byte offset 240. Its layout matches
// `WebGPUEffectsBindGroup.js`; WGSL may declare only the prefix it reads.
// The clipping fields preserve their offsets even though flat shaders do not
// call clipping helpers.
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

@group(0) @binding(0) var<uniform> camera: CameraUniforms;
@group(1) @binding(0) var<uniform> material: MaterialUniforms;

@group(2) @binding(0) var<uniform> effects: EffectsUniforms;
// Aerial-perspective lookup textures at bindings 7, 8, and 9.
// Always populated by `WebGPUEffectsBindGroup`; placeholder 1×1
// textures when the LUT is inactive. Gated by
// `effects.atmosphereLutControl.x > 0.5` in fragmentMain so the off-
// path costs only one uniform compare.
@group(2) @binding(7) var atmosphereTransmittanceLut: texture_2d<f32>;
@group(2) @binding(8) var atmosphereInscatterLut: texture_2d<f32>;
@group(2) @binding(9) var atmosphereLutSampler: sampler;
//>>endif

//>>ifdef LOG_DEPTH
// Renderer-wide log-depth helpers mirror PrimitivePhongColor.wgsl and must
// remain byte-compatible. near/far/factor come from camera.logDepth. The FS swaps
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

//>>ifdef PRIMITIVE_LIT_SHADING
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
    return max(minBias, maxSlope * (1.0 - nDotL));
}

fn sampleOneCascade(eyePos: vec3<f32>, cascadeIdx: u32, depthBias: f32) -> f32 {
    let vp = getCascadeVP(cascadeIdx);
    let clipPos = vp * vec4<f32>(eyePos, 1.0);
    let ndc = clipPos.xyz / clipPos.w;
    let uv = vec2<f32>(ndc.x * 0.5 + 0.5, 1.0 - (ndc.y * 0.5 + 0.5));
    let depth = ndc.z - depthBias;
    if (uv.x < 0.0 || uv.x > 1.0 || uv.y < 0.0 || uv.y > 1.0 || depth > 1.0 || depth < 0.0) {
        return 1.0;
    }
    let csmPcfRadius = effects.csmControl.y;
    if (csmPcfRadius <= 0.0) {
        return textureSampleCompareLevel(cascadeDepthArray, shadowCompSampler, uv, i32(cascadeIdx), depth);
    }
    let csmDim = vec2<f32>(textureDimensions(cascadeDepthArray, 0));
    let csmTexel = csmPcfRadius / max(csmDim, vec2<f32>(1.0));
    var csmVis = 0.0;
    for (var sx: i32 = -1; sx <= 1; sx = sx + 1) {
        for (var sy: i32 = -1; sy <= 1; sy = sy + 1) {
            let csmOff = vec2<f32>(f32(sx), f32(sy)) * csmTexel;
            csmVis = csmVis + textureSampleCompareLevel(
                cascadeDepthArray, shadowCompSampler, uv + csmOff, i32(cascadeIdx), depth);
        }
    }
    return csmVis * (1.0 / 9.0);
}

fn evalPrimitivePointShadow(fragRTE: vec3<f32>) -> f32 {
    let direction = fragRTE - effects.pointLightPositionRTE.xyz;
    let absDir = abs(direction);
    let nearPlane = effects.pointLightControl.z;
    let farPlane = effects.pointLightControl.y;
    if (dot(direction, direction) >= farPlane * farPlane) { return 1.0; }
    let axisDist = max(absDir.x, max(absDir.y, absDir.z));
    let depthRange = max(farPlane - nearPlane, 1.0e-5);
    let zNdc = farPlane / depthRange - (farPlane * nearPlane) / max(axisDist * depthRange, 1.0e-5);
    let refDepth = clamp(zNdc - effects.pointLightControl.w, 0.0, 1.0);
    return textureSampleCompareLevel(pointLightCubeDepth, shadowCompSampler, direction, refDepth);
}

@vertex
fn vertexMain(input: VertexInput) -> VertexOutput {
    var output: VertexOutput;
    let eyePos = translateRelativeToEye(input.positionHigh, input.positionLow);
    output.clipPosition = camera.mvpRelativeToEye * eyePos;
    output.texCoord = input.texCoord;
    output.worldNormal = normalize(
        mat3x3<f32>(
            camera.normalMatrix[0].xyz,
            camera.normalMatrix[1].xyz,
            camera.normalMatrix[2].xyz
        ) * input.normal
    );
    let viewPosition = (camera.modelViewRelativeToEye * eyePos).xyz;
    output.viewPosition = viewPosition;
    output.eyePosition = rotateEyeToWorld(viewPosition, camera.inverseViewQuaternion);
    //>>ifdef LOG_DEPTH
    output.v_logDepth = csm_vertexLogDepth(output.clipPosition, camera.logDepth.x);
    output.clipPosition = csm_updatePositionDepth(output.clipPosition);
    //>>endif
    return output;
}

struct FragOutput {
    @location(0) color: vec4<f32>,
    @location(1) normalRoughness: vec4<f32>,
    //>>ifdef LOG_DEPTH
    @builtin(frag_depth) depth: f32,
    //>>endif
};

@fragment
fn fragmentMain(input: VertexOutput) -> FragOutput {
    //>>ifdef LOG_DEPTH
    g_fragLogDepth = input.v_logDepth;
    //>>endif
    let normal = normalize(input.worldNormal);
    let lightDir = normalize(camera.lightDirection.xyz);
    let ambient = 0.5;
    let diffuse = 0.5 * (max(dot(normal, vec3<f32>(0.0, 0.0, 1.0)), 0.0) + max(dot(normal, vec3<f32>(0.0, 1.0, 0.0)), 0.0));
    let viewDir = normalize(-input.viewPosition);
    let halfDir = normalize(lightDir + viewDir);
    let specular = pow(max(dot(normal, halfDir), 0.0), 32.0) * 0.15;
    var direct = diffuse + specular;
    if (effects.pointLightControl.x > 0.5 && effects.shadowDarkness < 1.0) {
        direct = direct * mix(effects.shadowDarkness, 1.0, evalPrimitivePointShadow(input.eyePosition));
    } else if (effects.csmControl.x > 0.5 && effects.shadowDarkness < 1.0) {
        let cascadeIdx = selectCascade(abs(input.viewPosition.z), csmParams.cascadeSplits);
        let bias0 = cascadeDepthBias(cascadeIdx, normal, lightDir);
        let vis = sampleOneCascade(input.eyePosition, cascadeIdx, bias0);
        direct = direct * mix(effects.shadowDarkness, 1.0, vis);
    }
    var finalColor = vec4<f32>(material.color.rgb * (ambient + direct), material.color.a);
    if (effects.atmosphereLutControl.x > 0.5) {
        let innerRadius = effects.atmosphereLutControl.y;
        let thickness = max(1.0, effects.atmosphereLutControl.z);
        let cameraWC = camera.encodedCameraHigh + camera.encodedCameraLow;
        let viewDirWS = normalize(input.eyePosition);
        let upDir = normalize(cameraWC);
        let cosViewZenith = clamp(dot(viewDirWS, upDir), -1.0, 1.0);
        let cameraAltitude = max(0.0, length(cameraWC) - innerRadius);
        let uCoord = clamp(cosViewZenith * 0.5 + 0.5, 0.0, 1.0);
        let vCoord = clamp(cameraAltitude / thickness, 0.0, 1.0);
        let tSample = textureSampleLevel(atmosphereTransmittanceLut, atmosphereLutSampler, vec2<f32>(uCoord, vCoord), 0.0);
        let iSample = textureSampleLevel(atmosphereInscatterLut, atmosphereLutSampler, vec2<f32>(uCoord, vCoord), 0.0);
        let transmittance = clamp((tSample.r + tSample.g + tSample.b) / 3.0, 0.0, 1.0);
        let fogWeight = clamp(iSample.a, 0.0, 1.0) * exp(-max(0.0, cameraAltitude - thickness) / thickness);
        finalColor = vec4<f32>(mix(finalColor.rgb, iSample.rgb, fogWeight), finalColor.a);
        if (effects.atmosphereLutControl.w > 0.5) {
            finalColor = vec4<f32>(finalColor.rgb * mix(1.0, transmittance, fogWeight), finalColor.a);
        }
    }
    var mrtOut: FragOutput;
    mrtOut.color = finalColor;
    mrtOut.normalRoughness = vec4<f32>(normal, 0.5);
    //>>ifdef LOG_DEPTH
    mrtOut.depth = csm_writeLogDepth(g_fragLogDepth, camera.logDepth.z);
    //>>endif
    return mrtOut;
}
//>>else

@vertex
fn vertexMain(input: VertexInput) -> VertexOutput {
    var output: VertexOutput;
    let eyePos = translateRelativeToEye(input.positionHigh, input.positionLow);
    output.position = camera.mvpRelativeToEye * eyePos;
    output.texCoord = input.texCoord;
    output.eyePosition = eyePos.xyz;
    //>>ifdef LOG_DEPTH
    // Renderer-wide log depth: interpolate linear depthFromNearPlusOne and clamp
    // clip-z so the FS-written log depth isn't pre-empted by clipping.
    output.v_logDepth = csm_vertexLogDepth(output.position, camera.logDepth.x);
    output.position = csm_updatePositionDepth(output.position);
    //>>endif
    return output;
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
    var finalColor = material.color;

    // Aerial-perspective fog matches `PrimitiveBasicColor.wgsl::fragmentMain`.
    // Sample the pre-integrated LUT by (cos view-zenith, camera altitude) and
    // lerp the surface color toward inscatter by (1 - transmittance).
    if (effects.atmosphereLutControl.x > 0.5) {
        let innerRadius = effects.atmosphereLutControl.y;
        let thickness = max(1.0, effects.atmosphereLutControl.z);
        let cameraWC = camera.encodedCameraHigh + camera.encodedCameraLow;
        let viewDirWS = normalize(input.eyePosition);
        let upDir = normalize(cameraWC);
        let cosViewZenith = clamp(dot(viewDirWS, upDir), -1.0, 1.0);
        let cameraAltitude = max(0.0, length(cameraWC) - innerRadius);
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
//>>endif
