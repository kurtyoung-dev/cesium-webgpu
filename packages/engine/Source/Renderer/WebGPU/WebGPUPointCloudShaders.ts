import { WebGPUShaderModuleCache } from "./WebGPUShaderModuleCache.js";
import { preprocess } from "./WebGPUShaderPreprocessor.js";
import { ShaderDefineExt2 } from "./WebGPUShaderDefines.js";

// Per-device shader module cache so multiple PointClouds on the same
// `GPUDevice` share one compiled `GPUShaderModule` per source.
const _pointCloudShaderModuleCaches = new WeakMap<
  GPUDevice,
  WebGPUShaderModuleCache
>();

function getPointCloudShaderModuleCache(
  device: GPUDevice,
): WebGPUShaderModuleCache {
  let cache = _pointCloudShaderModuleCaches.get(device);
  if (!cache) {
    cache = new WebGPUShaderModuleCache(device);
    _pointCloudShaderModuleCaches.set(device, cache);
  }
  return cache;
}

export const POINT_CLOUD_WGSL = `
struct VertexInput {
  @location(0) quadVertex: vec2<f32>,
  @location(1) positionHigh: vec3<f32>,
  @location(2) positionLow: vec3<f32>,
  @location(3) colorAndAlpha: vec4<f32>,
//>>ifdef POINT_CLOUD_HAS_AUX_ATTRS
  @location(4) normalAndSize: vec4<f32>,
  @location(5) styleColor: vec4<f32>,
//>>endif
};

struct VertexOutput {
  @builtin(position) position: vec4<f32>,
  @location(0) color: vec4<f32>,
  @location(1) pointUV: vec2<f32>,
  // Point-center RTE position for aerial-perspective fog. Per-quad-vertex
  // spread is negligible relative to fog scale.
  @location(2) worldPos: vec3<f32>,
  // Interpolated linear depthFromNearPlusOne (point center) for the
  // renderer-wide logarithmic-depth frag_depth write.
  @location(3) vLogDepth: f32,
  // Eye-space point position for directional/spot shadow map projection.
  @location(4) positionEC: vec3<f32>,
//>>ifdef POINT_CLOUD_HAS_AUX_ATTRS
  @location(5) normalWS: vec3<f32>,
  @location(6) vHidden: f32,
//>>endif
//>>ifdef POINT_CLOUD_EDL_DEPTH
  // Positive eye-space distance to the point center, for eye-dome lighting.
  @location(7) eyeDepth: f32,
//>>endif
};

struct Uniforms {
  mvpRelativeToEye: mat4x4<f32>,
  encodedCameraHigh: vec3<f32>,
  _pad0: f32,
  encodedCameraLow: vec3<f32>,
  _pad1: f32,
  viewportSize: vec2<f32>,
  pointSizeMultiplier: f32,
  // Geometric-error attenuation scale matching WebGL point attenuation. When > 0
  // this is geometricError * geometricErrorScale * (drawingBufferHeight /
  // frustum.sseDenominator); 0 disables attenuation (2D / ortho / attenuation off).
  attenuation: f32,
  // Previous-frame point-cloud RTE snapshot paired with the previous
  // model-space encoded camera at this struct's tail.
  previousMvpRelativeToEye: mat4x4<f32>,
  // Current model matrix for world-direction fog and normal inputs.
  modelMatrix: mat4x4<f32>,
  // Logarithmic depth parameters: x=frustum near, y=frustum far,
  // z=oneOverLog2FarDepthFromNearPlusOne, w=useLogDepth flag (1.0 active, 0.0 inert).
  logDepth: vec4<f32>,
  // Public PointCloud.color multiplier applied dynamically so changing highlight
  // color or alpha does not rebuild the immutable point-data buffer.
  highlightColor: vec4<f32>,
  previousEncodedCameraHigh: vec3<f32>,
  _pad3: f32,
  previousEncodedCameraLow: vec3<f32>,
  _pad4: f32,
  // World-space directional light vector (.xyz); .w is 1 when normal shading
  // is on and the cloud has normals, and 0 otherwise.
  lightDirAndNormalShading: vec4<f32>,
  // Translation-free model-view matrix for eye-space shadow lookup.
  mvRelativeToEye: mat4x4<f32>,
};

@group(0) @binding(0) var<uniform> u: Uniforms;

// Renderer-wide logarithmic depth helpers.
fn csm_vertexLogDepth(clipPosition: vec4<f32>, near: f32) -> f32 {
  return (clipPosition.w - near) + 1.0;
}
fn csm_updatePositionDepth(clipPosition: vec4<f32>) -> vec4<f32> {
  var c = clipPosition;
  c.z = clamp(c.z / c.w, 0.0, 1.0) * c.w;
  return c;
}
fn csm_writeLogDepth(d: f32, factor: f32) -> f32 {
  return log2(d) * factor;
}

//>>ifdef POINT_CLOUD_HAS_AUX_ATTRS
// Model-space normals arrive unit length, or zero for a point the source
// gives no normal. Zero is tested before the model matrix, so the matrix's
// scale cannot decide which points are shaded; the world-space normal is
// returned unit length, and a zero normal stays zero.
fn pointCloudNormalWS(normalMS: vec3<f32>) -> vec3<f32> {
  if (dot(normalMS, normalMS) <= 0.01) {
    return vec3<f32>(0.0);
  }
  let normalWS = (u.modelMatrix * vec4<f32>(normalMS, 0.0)).xyz;
  if (dot(normalWS, normalWS) <= 0.0) {
    return vec3<f32>(0.0);
  }
  return normalize(normalWS);
}

// The WebGL point cloud's shading: a Lambert term with a 0.4 ambient floor.
// lightDirAndNormalShading.w is set only for a cloud that has normals, so a
// styled cloud whose normal lanes are zero-filled stays unshaded, while a
// zero normal in a cloud with normals takes the floor, as WebGL's Lambert
// term of a zero normal does. WebGL also multiplies by the light colour,
// which is white for the default sun; this block has no light colour to
// apply.
fn pointCloudNormalShading(normalWS: vec3<f32>) -> f32 {
  var shade = 1.0;
  if (u.lightDirAndNormalShading.w > 0.5) {
    var ndl = 0.0;
    if (dot(normalWS, normalWS) > 0.01) {
      ndl = max(
        dot(normalize(normalWS), normalize(u.lightDirAndNormalShading.xyz)),
        0.0,
      );
    }
    shade = max(ndl, 0.4);
  }
  return shade;
}
//>>endif

// Shared scene effects uniform block, shadow receive, and aerial-perspective LUT bindings at @group(1).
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
@group(1) @binding(0) var<uniform> effects: EffectsUniforms;
@group(1) @binding(1) var shadowMap: texture_depth_2d;
@group(1) @binding(2) var shadowSampler: sampler_comparison;
@group(1) @binding(7) var atmosphereTransmittanceLut: texture_2d<f32>;
@group(1) @binding(8) var atmosphereInscatterLut: texture_2d<f32>;
@group(1) @binding(9) var atmosphereLutSampler: sampler;

@vertex
fn vertexMain(input: VertexInput) -> VertexOutput {
  var output: VertexOutput;
  let posRTE = (input.positionHigh - u.encodedCameraHigh)
             + (input.positionLow - u.encodedCameraLow);
  let clipPos = u.mvpRelativeToEye * vec4<f32>(posRTE, 1.0);
  // WebGL attenuation parity:
  // gl_PointSize = min((u_geometricError / depth) * u_depthMultiplier, u_pointSize).
  // clipPos.w is positive eye depth for perspective projection.
  var pointSize = u.pointSizeMultiplier;
  if (u.attenuation > 0.0) {
    pointSize = min(u.attenuation / max(clipPos.w, 1.0e-6), pointSize);
  }
//>>ifdef POINT_CLOUD_HAS_AUX_ATTRS
  var hidden = 0.0;
  if (input.normalAndSize.w < 0.0) {
    hidden = 1.0;
    pointSize = 0.0;
  } else if (input.normalAndSize.w > 0.0) {
    pointSize = input.normalAndSize.w;
  }
//>>endif
  let px = pointSize / u.viewportSize.x * clipPos.w;
  let py = pointSize / u.viewportSize.y * clipPos.w;
  var fp = clipPos;
  fp.x = fp.x + input.quadVertex.x * px;
  fp.y = fp.y + input.quadVertex.y * py;
//>>ifdef POINT_CLOUD_HAS_AUX_ATTRS
  if (hidden > 0.5) {
    fp = vec4<f32>(0.0, 0.0, 2.0, 1.0);
  }
  output.vHidden = hidden;
  output.normalWS = pointCloudNormalWS(input.normalAndSize.xyz);
  output.color = input.colorAndAlpha * input.styleColor * u.highlightColor;
//>>else
  output.color = input.colorAndAlpha * u.highlightColor;
//>>endif
  output.position = fp;
  output.pointUV = input.quadVertex;
  // Rotate/scale the model-relative RTE vector into world space for fog lookup.
  // w=0 excludes the translation already cancelled in posRTE.
  output.worldPos = (u.modelMatrix * vec4<f32>(posRTE, 0.0)).xyz;
  output.positionEC = (u.mvRelativeToEye * vec4<f32>(posRTE, 1.0)).xyz;
  // Logarithmic depth from the point center (clipPos, not the spread corner).
  output.vLogDepth = csm_vertexLogDepth(clipPos, u.logDepth.x);
  if (u.logDepth.w > 0.5) {
    output.position = csm_updatePositionDepth(output.position);
  }
//>>ifdef POINT_CLOUD_EDL_DEPTH
  // clipPos.w is the positive eye-space distance for a perspective projection.
  output.eyeDepth = clipPos.w;
//>>endif
  return output;
}

struct FragOut {
  @location(0) color: vec4<f32>,
//>>ifdef POINT_CLOUD_EDL_DEPTH
  // Eye-dome lighting's second target: the positive eye depth, which drives
  // the edge shading, and the device depth this fragment writes, which the
  // composite replays so the scene still occludes the points.
  @location(1) eyeDepthAndDeviceDepth: vec2<f32>,
//>>endif
  @builtin(frag_depth) depth: f32,
}

fn pointCloudClipByPlanes(worldPos: vec3<f32>) -> f32 {
  let count = min(effects.clippingPlaneCount, 8u);
  if (count == 0u) {
    return 1.0;
  }
  let isUnion = effects.clippingUnionMode == 1u;
  var minDistance: f32 = 1.0e30;
  var clippedCount: u32 = 0u;
  for (var i: u32 = 0u; i < count; i = i + 1u) {
    let eq = effects.clipPlaneEqHW[i];
    let dist = dot(worldPos, eq.xyz) + eq.w;
    if (dist < minDistance) {
      minDistance = dist;
    }
    if (dist < 0.0) {
      clippedCount = clippedCount + 1u;
      if (isUnion) {
        return -1.0;
      }
    }
  }
  if (!isUnion && clippedCount == count) {
    return -1.0;
  }
  return minDistance;
}

fn samplePointCloudShadow(positionEC: vec3<f32>) -> f32 {
  let shadowPos = effects.shadowMatrix * vec4<f32>(positionEC, 1.0);
  if (shadowPos.w <= 0.0) {
    return 1.0;
  }
  let coord = shadowPos.xyz / shadowPos.w;
  let uv = coord.xy;
  let outOfBounds =
    uv.x < 0.0 || uv.x > 1.0 ||
    uv.y < 0.0 || uv.y > 1.0 ||
    coord.z < 0.0 || coord.z > 1.0;
  if (effects.shadowSoftShadows <= 0.5) {
    let visibility = textureSampleCompareLevel(
      shadowMap,
      shadowSampler,
      uv,
      coord.z,
    );
    return select(visibility, 1.0, outOfBounds);
  }
  let texelSize = 1.0 / max(effects.shadowMapSize, vec2<f32>(1.0));
  var visibility = 0.0;
  for (var x: i32 = -1; x <= 1; x = x + 1) {
    for (var y: i32 = -1; y <= 1; y = y + 1) {
      let offset = vec2<f32>(f32(x), f32(y)) * texelSize;
      visibility = visibility + textureSampleCompareLevel(
        shadowMap,
        shadowSampler,
        uv + offset,
        coord.z,
      );
    }
  }
  return select(visibility / 9.0, 1.0, outOfBounds);
}

@fragment
fn fragmentMain(input: VertexOutput) -> FragOut {
//>>ifdef POINT_CLOUD_HAS_AUX_ATTRS
  if (input.vHidden > 0.5) {
    discard;
  }
//>>endif
  // WebGL gl_Points rasterize as solid squares; fill the quad opaquely to match.
  var finalColor = input.color;

//>>ifdef POINT_CLOUD_HAS_AUX_ATTRS
  finalColor = vec4<f32>(
    finalColor.rgb * pointCloudNormalShading(input.normalWS),
    finalColor.a,
  );
//>>endif

  let rawShadowVis = samplePointCloudShadow(input.positionEC);
  if (effects.shadowMapSize.x > 0.5 && effects.shadowDarkness < 1.0) {
    let vis = mix(effects.shadowDarkness, 1.0, rawShadowVis);
    finalColor = vec4<f32>(finalColor.rgb * vis, finalColor.a);
  }

  if (effects.clippingPlaneCount > 0u) {
    let clipDist = pointCloudClipByPlanes(input.worldPos);
    if (clipDist < 0.0) {
      discard;
    }
    if (effects.clippingEdgeWidth > 0.0 && clipDist < effects.clippingEdgeWidth) {
      finalColor = effects.clippingEdgeColor;
    }
  }

  // Aerial-perspective fog blend.
  if (effects.atmosphereLutControl.x > 0.5) {
    let innerRadius = effects.atmosphereLutControl.y;
    let thickness = max(1.0, effects.atmosphereLutControl.z);
    // The model-space camera feeds only LUT direction and altitude, where metre-scale f32 error is imperceptible.
    let cameraModel = u.encodedCameraHigh + u.encodedCameraLow;
    let cameraWC = (u.modelMatrix * vec4<f32>(cameraModel, 1.0)).xyz;
    let viewDirWS = normalize(input.worldPos);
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

  // Write renderer-wide logarithmic depth when active; otherwise preserve the
  // rasterizer's interpolated hyperbolic z.
  var fragDepth = input.position.z;
  if (u.logDepth.w > 0.5) {
    fragDepth = csm_writeLogDepth(input.vLogDepth, u.logDepth.z);
  }
  var fragOut: FragOut;
  fragOut.color = finalColor;
//>>ifdef POINT_CLOUD_EDL_DEPTH
  fragOut.eyeDepthAndDeviceDepth = vec2<f32>(max(input.eyeDepth, 1.0e-4), fragDepth);
//>>endif
  fragOut.depth = fragDepth;
  return fragOut;
}

// Per-point motion-vector emission for animated point clouds: rasterizes the
// point quad at the current-frame position and emits (currNdc - prevNdc).
struct VelocityVertexInput {
  @location(0) quadVertex: vec2<f32>,
  @location(1) positionHigh: vec3<f32>,
  @location(2) positionLow: vec3<f32>,
  @location(3) colorAndAlpha: vec4<f32>,
  // Slot 1: prev-frame instance data — only positions matter.
  @location(4) prevPositionHigh: vec3<f32>,
  @location(5) prevPositionLow: vec3<f32>,
};

struct VelocityVertexOutput {
  @builtin(position) position: vec4<f32>,
  @location(0) currCenterClip: vec4<f32>,
  @location(1) prevCenterClip: vec4<f32>,
  @location(2) alpha: f32,
};

@vertex
fn vertexVelocityMain(input: VelocityVertexInput) -> VelocityVertexOutput {
  var output: VelocityVertexOutput;
  // Current-frame center clip via RTE (matches vertexMain math).
  let posRTE = (input.positionHigh - u.encodedCameraHigh)
             + (input.positionLow - u.encodedCameraLow);
  let currCenterClip = u.mvpRelativeToEye * vec4<f32>(posRTE, 1.0);
  // Previous-frame center clip uses the previous model/camera RTE snapshot.
  // This remains precise at Earth scale and captures camera AND model motion.
  let prevPosRTE =
      (input.prevPositionHigh - u.previousEncodedCameraHigh)
    + (input.prevPositionLow - u.previousEncodedCameraLow);
  let prevCenterClip =
    u.previousMvpRelativeToEye * vec4<f32>(prevPosRTE, 1.0);
  // Rasterize quad at the current center with matching attenuation clamp so
  // velocity coverage matches the color quad.
  var pointSize = u.pointSizeMultiplier;
  if (u.attenuation > 0.0) {
    pointSize = min(u.attenuation / max(currCenterClip.w, 1.0e-6), pointSize);
  }
  let px = pointSize / u.viewportSize.x * currCenterClip.w;
  let py = pointSize / u.viewportSize.y * currCenterClip.w;
  var fp = currCenterClip;
  fp.x = fp.x + input.quadVertex.x * px;
  fp.y = fp.y + input.quadVertex.y * py;
  output.position = fp;
  output.currCenterClip = currCenterClip;
  output.prevCenterClip = prevCenterClip;
  output.alpha = input.colorAndAlpha.a * u.highlightColor.a;
  return output;
}

@fragment
fn fragmentVelocityMain(input: VelocityVertexOutput) -> @location(0) vec2<f32> {
  // Invisible source/highlight-alpha points must not write motion into TAA.
  if (input.alpha <= 0.0) {
    discard;
  }
  let curW = input.currCenterClip.w;
  let prevW = input.prevCenterClip.w;
  if (curW <= 0.0 || prevW <= 0.0) {
    return vec2<f32>(0.0);
  }
  let curNdc = input.currCenterClip.xy / curW;
  let prevNdc = input.prevCenterClip.xy / prevW;
  return curNdc - prevNdc;
}
`;

// GPU LOD variant of the point cloud shader. Identical math to the
// default path, but reads instance data from a storage buffer and
// looks up the actual source index via the LOD processor's compacted
// visibleIndices buffer. Activated by `pointCloud.enableGPULOD` when
// the point count is above POINT_COUNT_LOD_THRESHOLD.
//
// The storage buffer is the SAME 40-byte packed layout as the default
// path's vertex buffer (posHigh(12) + posLow(12) + color RGBA(16)).
// WGSL's `array<vec3<f32>>` would add 16-byte alignment padding that
// breaks that packing, so we declare the storage as `array<f32>` and
// index manually at 10 floats per instance. This lets us reuse the
// exact same GPUBuffer for both paths — `buildInstanceBuffer` only
// needs to OR in `STORAGE` usage when GPU LOD is potentially on.

export const POINT_CLOUD_LOD_WGSL = `
struct VertexOutput {
  @builtin(position) position: vec4<f32>,
  @location(0) color: vec4<f32>,
  @location(1) pointUV: vec2<f32>,
  // Point-center RTE position for aerial-perspective fog.
  @location(2) worldPos: vec3<f32>,
  // Interpolated linear depthFromNearPlusOne (point center).
  @location(3) vLogDepth: f32,
};

struct Uniforms {
  mvpRelativeToEye: mat4x4<f32>,
  encodedCameraHigh: vec3<f32>,
  _pad0: f32,
  encodedCameraLow: vec3<f32>,
  _pad1: f32,
  viewportSize: vec2<f32>,
  pointSizeMultiplier: f32,
  // Geometric-error attenuation scale; matches the default-path Uniforms layout.
  attenuation: f32,
  previousMvpRelativeToEye: mat4x4<f32>,
  // Current-frame model matrix, used only for current fog/world directions.
  modelMatrix: mat4x4<f32>,
  // Logarithmic depth parameters: x=near, y=far, z=factor, w=useLogDepth flag.
  logDepth: vec4<f32>,
  highlightColor: vec4<f32>,
  previousEncodedCameraHigh: vec3<f32>,
  _pad3: f32,
  previousEncodedCameraLow: vec3<f32>,
  _pad4: f32,
  lightDirAndNormalShading: vec4<f32>,
  mvRelativeToEye: mat4x4<f32>,
};

@group(0) @binding(0) var<uniform> u: Uniforms;
// Storage declared as raw floats so the packed 40-byte VB layout
// works without WGSL's std430 struct padding. Indexing matches the
// layout that buildInstanceBuffer writes (10 floats per point).
@group(1) @binding(0) var<storage, read> instanceData: array<f32>;
@group(1) @binding(1) var<storage, read> visibleIndices: array<u32>;
// Parallel storage buffer mirroring instanceData with the previous frame's
// interleaved positions, indexed identically by visibleIndices[iidx] (10 floats
// per point; floats 0-5 hold posHigh and posLow for the velocity vertex shader).
@group(1) @binding(2) var<storage, read> prevInstanceData: array<f32>;

// Shared scene effects and aerial-perspective LUT bindings at @group(2) (after
// @group(0) uniforms and @group(1) LOD storage buffers).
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
@group(2) @binding(0) var<uniform> effects: EffectsUniforms;
@group(2) @binding(7) var atmosphereTransmittanceLut: texture_2d<f32>;
@group(2) @binding(8) var atmosphereInscatterLut: texture_2d<f32>;
@group(2) @binding(9) var atmosphereLutSampler: sampler;

// Renderer-wide logarithmic depth helpers.
fn csm_vertexLogDepth(clipPosition: vec4<f32>, near: f32) -> f32 {
  return (clipPosition.w - near) + 1.0;
}
fn csm_updatePositionDepth(clipPosition: vec4<f32>) -> vec4<f32> {
  var c = clipPosition;
  c.z = clamp(c.z / c.w, 0.0, 1.0) * c.w;
  return c;
}
fn csm_writeLogDepth(d: f32, factor: f32) -> f32 {
  return log2(d) * factor;
}

@vertex
fn vertexMainLOD(
  @builtin(instance_index) iidx: u32,
  @location(0) quadVertex: vec2<f32>,
) -> VertexOutput {
  var output: VertexOutput;
  let actualIdx = visibleIndices[iidx];
  let base = actualIdx * 10u;
  let positionHigh = vec3<f32>(
    instanceData[base + 0u],
    instanceData[base + 1u],
    instanceData[base + 2u],
  );
  let positionLow = vec3<f32>(
    instanceData[base + 3u],
    instanceData[base + 4u],
    instanceData[base + 5u],
  );
  let color = vec4<f32>(
    instanceData[base + 6u],
    instanceData[base + 7u],
    instanceData[base + 8u],
    instanceData[base + 9u],
  );
  let posRTE = (positionHigh - u.encodedCameraHigh)
             + (positionLow - u.encodedCameraLow);
  let clipPos = u.mvpRelativeToEye * vec4<f32>(posRTE, 1.0);
  // WebGL attenuation parity (see default path).
  var pointSize = u.pointSizeMultiplier;
  if (u.attenuation > 0.0) {
    pointSize = min(u.attenuation / max(clipPos.w, 1.0e-6), pointSize);
  }
  let px = pointSize / u.viewportSize.x * clipPos.w;
  let py = pointSize / u.viewportSize.y * clipPos.w;
  var fp = clipPos;
  fp.x = fp.x + quadVertex.x * px;
  fp.y = fp.y + quadVertex.y * py;
  output.position = fp;
  output.color = color * u.highlightColor;
  output.pointUV = quadVertex;
  // Point-center RTE position for aerial-perspective fog.
  output.worldPos = (u.modelMatrix * vec4<f32>(posRTE, 0.0)).xyz;
  // Logarithmic depth from the point center; clamp clip-z when active.
  output.vLogDepth = csm_vertexLogDepth(clipPos, u.logDepth.x);
  if (u.logDepth.w > 0.5) {
    output.position = csm_updatePositionDepth(output.position);
  }
  return output;
}

struct FragOut {
  @location(0) color: vec4<f32>,
  @builtin(frag_depth) depth: f32,
}

fn pointCloudLodClipByPlanes(worldPos: vec3<f32>) -> f32 {
  let count = min(effects.clippingPlaneCount, 8u);
  if (count == 0u) {
    return 1.0;
  }
  let isUnion = effects.clippingUnionMode == 1u;
  var minDistance: f32 = 1.0e30;
  var clippedCount: u32 = 0u;
  for (var i: u32 = 0u; i < count; i = i + 1u) {
    let eq = effects.clipPlaneEqHW[i];
    let dist = dot(worldPos, eq.xyz) + eq.w;
    if (dist < minDistance) {
      minDistance = dist;
    }
    if (dist < 0.0) {
      clippedCount = clippedCount + 1u;
      if (isUnion) {
        return -1.0;
      }
    }
  }
  if (!isUnion && clippedCount == count) {
    return -1.0;
  }
  return minDistance;
}

@fragment
fn fragmentMainLOD(input: VertexOutput) -> FragOut {
  // Solid square quad to match WebGL gl_Points.
  var finalColor = input.color;

  if (effects.clippingPlaneCount > 0u) {
    let clipDist = pointCloudLodClipByPlanes(input.worldPos);
    if (clipDist < 0.0) {
      discard;
    }
    if (effects.clippingEdgeWidth > 0.0 && clipDist < effects.clippingEdgeWidth) {
      finalColor = effects.clippingEdgeColor;
    }
  }

  // Aerial-perspective fog blend matching POINT_CLOUD_WGSL::fragmentMain.
  if (effects.atmosphereLutControl.x > 0.5) {
    let innerRadius = effects.atmosphereLutControl.y;
    let thickness = max(1.0, effects.atmosphereLutControl.z);
    // The model-space camera feeds only LUT direction and altitude, where metre-scale f32 error is imperceptible.
    let cameraModel = u.encodedCameraHigh + u.encodedCameraLow;
    let cameraWC = (u.modelMatrix * vec4<f32>(cameraModel, 1.0)).xyz;
    let viewDirWS = normalize(input.worldPos);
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

  // Write logarithmic depth when active; otherwise preserve hyperbolic z.
  var fragDepth = input.position.z;
  if (u.logDepth.w > 0.5) {
    fragDepth = csm_writeLogDepth(input.vLogDepth, u.logDepth.z);
  }
  return FragOut(finalColor, fragDepth);
}

// GPU LOD motion-vector emission: reads current and previous positions from
// instanceData and prevInstanceData indexed by visibleIndices[iidx] and
// rasterizes the quad at the current-frame position.
struct VelocityVertexOutputLOD {
  @builtin(position) position: vec4<f32>,
  @location(0) currCenterClip: vec4<f32>,
  @location(1) prevCenterClip: vec4<f32>,
  @location(2) alpha: f32,
};

@vertex
fn vertexVelocityMainLOD(
  @builtin(instance_index) iidx: u32,
  @location(0) quadVertex: vec2<f32>,
) -> VelocityVertexOutputLOD {
  var output: VelocityVertexOutputLOD;
  let actualIdx = visibleIndices[iidx];
  let base = actualIdx * 10u;

  // Current-frame center clip via RTE (matches vertexMainLOD math).
  let positionHigh = vec3<f32>(
    instanceData[base + 0u],
    instanceData[base + 1u],
    instanceData[base + 2u],
  );
  let positionLow = vec3<f32>(
    instanceData[base + 3u],
    instanceData[base + 4u],
    instanceData[base + 5u],
  );
  let posRTE = (positionHigh - u.encodedCameraHigh)
             + (positionLow - u.encodedCameraLow);
  let currCenterClip = u.mvpRelativeToEye * vec4<f32>(posRTE, 1.0);

  // Previous positions live in the parallel SSBO at the SAME source index
  // (visibleIndices is regenerated each frame but the per-point
  // identity is stable across the LOD compaction — point i in the
  // base SSBO is point i in prev SSBO).
  let prevPosHigh = vec3<f32>(
    prevInstanceData[base + 0u],
    prevInstanceData[base + 1u],
    prevInstanceData[base + 2u],
  );
  let prevPosLow = vec3<f32>(
    prevInstanceData[base + 3u],
    prevInstanceData[base + 4u],
    prevInstanceData[base + 5u],
  );
  let prevPosRTE =
      (prevPosHigh - u.previousEncodedCameraHigh)
    + (prevPosLow - u.previousEncodedCameraLow);
  let prevCenterClip =
    u.previousMvpRelativeToEye * vec4<f32>(prevPosRTE, 1.0);

  // Rasterize quad at the current center with matching attenuation clamp.
  var pointSize = u.pointSizeMultiplier;
  if (u.attenuation > 0.0) {
    pointSize = min(u.attenuation / max(currCenterClip.w, 1.0e-6), pointSize);
  }
  let px = pointSize / u.viewportSize.x * currCenterClip.w;
  let py = pointSize / u.viewportSize.y * currCenterClip.w;
  var fp = currCenterClip;
  fp.x = fp.x + quadVertex.x * px;
  fp.y = fp.y + quadVertex.y * py;
  output.position = fp;
  output.currCenterClip = currCenterClip;
  output.prevCenterClip = prevCenterClip;
  output.alpha = instanceData[base + 9u] * u.highlightColor.a;
  return output;
}

@fragment
fn fragmentVelocityMainLOD(input: VelocityVertexOutputLOD) -> @location(0) vec2<f32> {
  if (input.alpha <= 0.0) {
    discard;
  }
  let curW = input.currCenterClip.w;
  let prevW = input.prevCenterClip.w;
  if (curW <= 0.0 || prevW <= 0.0) {
    return vec2<f32>(0.0);
  }
  let curNdc = input.currCenterClip.xy / curW;
  let prevNdc = input.prevCenterClip.xy / prevW;
  return curNdc - prevNdc;
}
`;

export const POINT_CLOUD_PICK_WGSL = `
struct VertexInput {
  @location(0) quadVertex: vec2<f32>,
  @location(1) positionHigh: vec3<f32>,
  @location(2) positionLow: vec3<f32>,
  @location(3) colorAndAlpha: vec4<f32>,
  @location(4) pickColor: vec4<f32>,
};

struct VertexOutput {
  @builtin(position) position: vec4<f32>,
  @location(0) pickColor: vec4<f32>,
  @location(1) worldPos: vec3<f32>,
  @location(2) vLogDepth: f32,
};

struct Uniforms {
  mvpRelativeToEye: mat4x4<f32>,
  encodedCameraHigh: vec3<f32>,
  _pad0: f32,
  encodedCameraLow: vec3<f32>,
  _pad1: f32,
  viewportSize: vec2<f32>,
  pointSizeMultiplier: f32,
  attenuation: f32,
  previousMvpRelativeToEye: mat4x4<f32>,
  modelMatrix: mat4x4<f32>,
  logDepth: vec4<f32>,
  highlightColor: vec4<f32>,
  previousEncodedCameraHigh: vec3<f32>,
  _pad3: f32,
  previousEncodedCameraLow: vec3<f32>,
  _pad4: f32,
  lightDirAndNormalShading: vec4<f32>,
  mvRelativeToEye: mat4x4<f32>,
};

@group(0) @binding(0) var<uniform> u: Uniforms;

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
@group(1) @binding(0) var<uniform> effects: EffectsUniforms;

fn csm_vertexLogDepth(clipPosition: vec4<f32>, near: f32) -> f32 {
  return (clipPosition.w - near) + 1.0;
}
fn csm_updatePositionDepth(clipPosition: vec4<f32>) -> vec4<f32> {
  var c = clipPosition;
  c.z = clamp(c.z / c.w, 0.0, 1.0) * c.w;
  return c;
}
fn csm_writeLogDepth(d: f32, factor: f32) -> f32 {
  return log2(d) * factor;
}

fn pointCloudPickClipByPlanes(worldPos: vec3<f32>) -> f32 {
  let count = min(effects.clippingPlaneCount, 8u);
  if (count == 0u) {
    return 1.0;
  }
  let isUnion = effects.clippingUnionMode == 1u;
  var minDistance: f32 = 1.0e30;
  var clippedCount: u32 = 0u;
  for (var i: u32 = 0u; i < count; i = i + 1u) {
    let eq = effects.clipPlaneEqHW[i];
    let dist = dot(worldPos, eq.xyz) + eq.w;
    if (dist < minDistance) {
      minDistance = dist;
    }
    if (dist < 0.0) {
      clippedCount = clippedCount + 1u;
      if (isUnion) {
        return -1.0;
      }
    }
  }
  if (!isUnion && clippedCount == count) {
    return -1.0;
  }
  return minDistance;
}

@vertex
fn vertexPickMain(input: VertexInput) -> VertexOutput {
  var output: VertexOutput;
  let posRTE = (input.positionHigh - u.encodedCameraHigh)
             + (input.positionLow - u.encodedCameraLow);
  let clipPos = u.mvpRelativeToEye * vec4<f32>(posRTE, 1.0);
  var pointSize = u.pointSizeMultiplier;
  if (u.attenuation > 0.0) {
    pointSize = min(u.attenuation / max(clipPos.w, 1.0e-6), pointSize);
  }
  let px = pointSize / u.viewportSize.x * clipPos.w;
  let py = pointSize / u.viewportSize.y * clipPos.w;
  var fp = clipPos;
  fp.x = fp.x + input.quadVertex.x * px;
  fp.y = fp.y + input.quadVertex.y * py;
  output.position = fp;
  output.pickColor = input.pickColor;
  output.worldPos = (u.modelMatrix * vec4<f32>(posRTE, 0.0)).xyz;
  output.vLogDepth = csm_vertexLogDepth(clipPos, u.logDepth.x);
  if (u.logDepth.w > 0.5) {
    output.position = csm_updatePositionDepth(output.position);
  }
  return output;
}

struct PickFragOut {
  @location(0) color: vec4<f32>,
  @builtin(frag_depth) depth: f32,
}

@fragment
fn fragmentPickMain(input: VertexOutput) -> PickFragOut {
  if (effects.clippingPlaneCount > 0u) {
    if (pointCloudPickClipByPlanes(input.worldPos) < 0.0) {
      discard;
    }
  }
  var fragDepth = input.position.z;
  if (u.logDepth.w > 0.5) {
    fragDepth = csm_writeLogDepth(input.vLogDepth, u.logDepth.z);
  }
  return PickFragOut(input.pickColor, fragDepth);
}
`;

export function preprocessPointCloudWGSL(hasAuxAttrs: boolean): string {
  return preprocess(
    POINT_CLOUD_WGSL,
    0 as never,
    0,
    0,
    hasAuxAttrs ? ShaderDefineExt2.POINT_CLOUD_HAS_AUX_ATTRS : 0,
  );
}

export { getPointCloudShaderModuleCache };
