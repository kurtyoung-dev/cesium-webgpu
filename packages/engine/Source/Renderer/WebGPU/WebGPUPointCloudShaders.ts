import { WebGPUShaderModuleCache } from "./WebGPUShaderModuleCache.js";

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
};

struct VertexOutput {
  @builtin(position) position: vec4<f32>,
  @location(0) color: vec4<f32>,
  @location(1) pointUV: vec2<f32>,
  // FEAT-GAP-09 (Batch 103 audit fix) — point-center RTE position
  // for the aerial-perspective fog block. Per-quad-vertex spread is
  // tiny (~point size in pixels) relative to fog scale.
  @location(2) worldPos: vec3<f32>,
  // C2-7 — interpolated linear depthFromNearPlusOne (point CENTER) for the
  // renderer-wide log-depth frag_depth write.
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
  // POINT-SPRITE-SHAPE — WebGL attenuation parity. When > 0 this is
  // geometricError * geometricErrorScale * (drawingBufferHeight /
  // frustum.sseDenominator); per-point size becomes
  // min(attenuation / eyeDepth, bakedMaxSize) exactly like the WebGL
  // derived VS. 0 disables (2D / ortho / attenuation off) — the baked
  // per-point size is used as-is (formerly _pad2, layout unchanged).
  attenuation: f32,
  // Previous-frame point-cloud RTE snapshot. It is paired with the previous
  // model-space encoded camera at this struct's tail; no absolute f32 world
  // position participates in velocity reprojection.
  previousMvpRelativeToEye: mat4x4<f32>,
  // Current model matrix is retained for current-frame world-direction fog
  // inputs. Previous-frame velocity never reads it.
  modelMatrix: mat4x4<f32>,
  // C2-7 NEW-LOG-DEPTH-POINTCLOUD-PRODUCER. x=frustum near, y=frustum far,
  // z=oneOverLog2FarDepthFromNearPlusOne, w=useLogDepth flag (1.0 active,
  // 0.0 inert → byte-identical to the prior hyperbolic-z behavior).
  logDepth: vec4<f32>,
  // POINT-CLOUD-COLOR-FORMATS — public PointCloud.color multiplier. Keeping
  // this dynamic avoids rebuilding the immutable point-data buffer when an
  // application changes highlight color or alpha.
  highlightColor: vec4<f32>,
  previousEncodedCameraHigh: vec3<f32>,
  _pad3: f32,
  previousEncodedCameraLow: vec3<f32>,
  _pad4: f32,
};

@group(0) @binding(0) var<uniform> u: Uniforms;

// C2-7 — renderer-wide log depth (Approach A); mirrors PrimitiveBasicColor.wgsl.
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

// FEAT-GAP-09 (Batch 103 audit fix; original Batch 102 modified the
// dead standalone Advanced/PointCloud.wgsl). Same EffectsUniforms
// truncation pattern as VOXEL_WGSL; aerial-LUT bindings at @group(1).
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
@group(1) @binding(7) var atmosphereTransmittanceLut: texture_2d<f32>;
@group(1) @binding(8) var atmosphereInscatterLut: texture_2d<f32>;
@group(1) @binding(9) var atmosphereLutSampler: sampler;

@vertex
fn vertexMain(input: VertexInput) -> VertexOutput {
  var output: VertexOutput;
  let posRTE = (input.positionHigh - u.encodedCameraHigh)
             + (input.positionLow - u.encodedCameraLow);
  let clipPos = u.mvpRelativeToEye * vec4<f32>(posRTE, 1.0);
  // POINT-SPRITE-SHAPE — WebGL attenuation parity:
  // gl_PointSize = min((u_geometricError / depth) * u_depthMultiplier,
  // u_pointSize). clipPos.w is the positive eye depth for a standard
  // perspective projection (= -positionEC.z in the WebGL VS).
  // The packed record's fourth color lane is true alpha. Point size is a
  // per-cloud value in this renderer, so it lives in the already-dynamic UBO.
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
  output.color = input.colorAndAlpha * u.highlightColor;
  output.pointUV = input.quadVertex;
  // FEAT-GAP-09 (Batch 103) — rotate/scale the model-relative RTE vector
  // into world space for the fog lookup. w=0 deliberately excludes the
  // translation already represented by the camera-relative subtraction.
  output.worldPos = (u.modelMatrix * vec4<f32>(posRTE, 0.0)).xyz;
  // C2-7 — log depth from the point CENTER (clipPos, not the spread corner);
  // clamp the final clip-z so the FS-written log depth isn't pre-empted.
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

@fragment
fn fragmentMain(input: VertexOutput) -> FragOut {
  // POINT-SPRITE-SHAPE — WebGL gl_Points rasterize as SOLID SQUARES
  // (ModelFS.glsl only carves a circle under HAS_POINT_DIAMETER, the
  // Bentley point-style extension, which this path doesn't implement).
  // Fill the whole quad opaquely to match; pointUV stays in the
  // varying contract for a future round/point-style opt-in.
  var finalColor = input.color;

  // FEAT-GAP-09 (Batch 103) — Aerial-perspective fog blend.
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

  // C2-7 — write renderer-wide log depth when active; otherwise reproduce the
  // rasterizer's interpolated hyperbolic z (byte-identical to before).
  var fragDepth = input.position.z;
  if (u.logDepth.w > 0.5) {
    fragDepth = csm_writeLogDepth(input.vLogDepth, u.logDepth.z);
  }
  return FragOut(finalColor, fragDepth);
}

// Batch 168 - B.10 NEW-ADVANCED-MOTION-VECTORS velocity emission for
// animated point clouds. Mirrors the Batch 148 pattern from
// PointPrimitiveColor: rasterize the point quad at the CURRENT-frame
// position so the velocity texture covers the same pixels the color
// pass touched, then emit per-fragment (currNdc - prevNdc).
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
  // Rasterize quad at the current center using the existing pixel-size
  // expansion so the velocity texture covers the same screen pixels.
  // POINT-SPRITE-SHAPE — same attenuation clamp as vertexMain so the
  // velocity quad stays coverage-identical to the color quad.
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
  // FEAT-GAP-09 (Batch 104) — point-center RTE position for the
  // aerial-perspective fog block.
  @location(2) worldPos: vec3<f32>,
  // C2-7 — interpolated linear depthFromNearPlusOne (point CENTER).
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
  // POINT-SPRITE-SHAPE — attenuation scale; see the default-path
  // Uniforms comment (formerly _pad2, layout unchanged).
  attenuation: f32,
  previousMvpRelativeToEye: mat4x4<f32>,
  // Current-frame model matrix, used only for current fog/world directions.
  modelMatrix: mat4x4<f32>,
  // C2-7 NEW-LOG-DEPTH-POINTCLOUD-PRODUCER — x=near, y=far, z=factor,
  // w=useLogDepth flag. Matches the default-path UBO layout.
  logDepth: vec4<f32>,
  highlightColor: vec4<f32>,
  previousEncodedCameraHigh: vec3<f32>,
  _pad3: f32,
  previousEncodedCameraLow: vec3<f32>,
  _pad4: f32,
};

@group(0) @binding(0) var<uniform> u: Uniforms;
// Storage declared as raw floats so the packed 40-byte VB layout
// works without WGSL's std430 struct padding. Indexing matches the
// layout that buildInstanceBuffer writes (10 floats per point).
@group(1) @binding(0) var<storage, read> instanceData: array<f32>;
@group(1) @binding(1) var<storage, read> visibleIndices: array<u32>;
// Batch 169 - B.10 NEW-ADVANCED-MOTION-VECTORS LOD variant. Parallel
// SSBO mirroring instanceData with the PREVIOUS frame's interleaved
// positions, indexed identically by visibleIndices[iidx]. Same
// 10-floats-per-point layout; only floats 0-5 (posHigh, posLow) are
// read by the velocity VS — color/alpha are ignored. Bound at slot 2
// alongside the regular LOD storage; the color pipeline doesn't
// declare this binding (WGSL only requires declared bindings, the
// BGL for both pipelines includes the slot).
@group(1) @binding(2) var<storage, read> prevInstanceData: array<f32>;

// FEAT-GAP-09 (Batch 104) — effects + aerial-LUT at @group(2) (the
// LOD pipeline already uses @group(0) for uniforms and @group(1) for
// storage buffers, so effects appends at slot 2). Same truncated
// EffectsUniforms shape as the default-path POINT_CLOUD_WGSL.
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

// C2-7 — renderer-wide log depth (Approach A); mirrors PrimitiveBasicColor.wgsl.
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
  // POINT-SPRITE-SHAPE — WebGL attenuation parity (see default path).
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
  // FEAT-GAP-09 (Batch 104) — point-center RTE for fog block.
  output.worldPos = (u.modelMatrix * vec4<f32>(posRTE, 0.0)).xyz;
  // C2-7 — log depth from the point CENTER; clamp the final clip-z when active.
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

@fragment
fn fragmentMainLOD(input: VertexOutput) -> FragOut {
  // POINT-SPRITE-SHAPE — solid square to match WebGL gl_Points; see
  // fragmentMain in POINT_CLOUD_WGSL for the parity rationale.
  var finalColor = input.color;

  // FEAT-GAP-09 (Batch 104) — Aerial-perspective fog blend. Same
  // body as the default POINT_CLOUD_WGSL::fragmentMain.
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

  // C2-7 — log depth when active; else the rasterizer's hyperbolic z (no-op).
  var fragDepth = input.position.z;
  if (u.logDepth.w > 0.5) {
    fragDepth = csm_writeLogDepth(input.vLogDepth, u.logDepth.z);
  }
  return FragOut(finalColor, fragDepth);
}

// Batch 169 - B.10 NEW-ADVANCED-MOTION-VECTORS LOD velocity emission.
// Same algorithm as the default-path vertexVelocityMain/
// fragmentVelocityMain (Batch 168) but reads (curr, prev) positions
// from the storage buffers instanceData/prevInstanceData indexed
// by visibleIndices[iidx]. Quad rasterized at the CURRENT-frame
// position so the velocity texture covers the same screen pixels the
// LOD color pass touched.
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

  // Rasterize quad at the current center using the existing pixel-size
  // expansion so the velocity texture covers the same screen pixels.
  // POINT-SPRITE-SHAPE — same attenuation clamp as vertexMainLOD.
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

export { getPointCloudShaderModuleCache };
