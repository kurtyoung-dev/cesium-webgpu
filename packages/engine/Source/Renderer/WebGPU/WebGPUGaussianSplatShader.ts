import { WebGPUShaderModuleCache } from "./WebGPUShaderModuleCache.js";

export const SPLAT_WGSL = `
// Splat attributes live in a read-only storage buffer (one attribute record per
// splat) and the draw indexes through a sorted-index storage buffer so the
// rasterizer visits splats in back-to-front depth order for premultiplied
// over-blend.
//
// The attribute buffer is declared array<u32> and decoded in both layout
// variants rather than typed as a struct:
//
//   1. The production layout is the WASM generate_splat_texture output
//      consumed verbatim (8 u32 = 32 bytes per splat), which is half u32-packed
//      (position bits, RGBA8) and half f16-pair-packed (covariance). No WGSL
//      struct describes it; it has to be unpacked with bitcast<f32> /
//      unpack2x16float.
//   2. Keeping one binding type across both variants means the bind-group
//      layout, the bind group, and the pipeline layout are identical objects
//      for either layout; SPLAT_PACKED_WASM only changes loadSplat arithmetic.
//
// The legacy 64-byte record (16 f32: positionHigh(3) + positionLow(3) +
// covA(3) + covB(3) + rgba(4)) is read back out of the same u32 array with
// bitcast<f32>, keeping the //>>else branch bit-exact for synthetic callers.
struct SplatAttributes {
  positionHigh: vec3<f32>,
  positionLow: vec3<f32>,
  covA: vec3<f32>,   // Sxx, Sxy, Sxz
  covB: vec3<f32>,   // Syy, Syz, Szz
  color: vec4<f32>,
};
struct VertexInput {
  @location(0) quadVertex: vec2<f32>,
};
struct VertexOutput {
  @builtin(position) position: vec4<f32>,
  @location(0) color: vec4<f32>,
  // WebGL-parity footprint: the interpolated quad-corner coordinate
  // (GLSL v_vertPos), +/-1 at the quad edge along each principal axis of the
  // projected 2D covariance. The fragment shader evaluates exp(-4*dot(v,v))
  // matching PrimitiveGaussianSplatFS.glsl support and alpha profile.
  @location(1) vertPos: vec2<f32>,
  // Splat-center RTE position (relative to camera) for aerial-perspective fog.
  // Per-quad-vertex spread is negligible relative to fog scale.
  @location(2) worldPos: vec3<f32>,
  // Eye-space splat center for clipping planes.
  @location(4) eyePos: vec3<f32>,
  //>>ifdef LOG_DEPTH
  // Interpolated linear depthFromNearPlusOne (splat-center eye distance + 1).
  // The fragment shader converts it to logarithmic @builtin(frag_depth) so a
  // splat cloud depth-tests accurately against the logarithmic-depth globe.
  @location(3) v_logDepth: f32,
  //>>endif
};
struct Uniforms {
  mvpRelativeToEye: mat4x4<f32>,
  modelViewRelativeToEye: mat4x4<f32>,
  encodedCameraHigh: vec3<f32>,
  // Renderer-wide logarithmic-depth near plane. Packed unconditionally; only
  // the //>>ifdef LOG_DEPTH blocks read it.
  logDepthNear: f32,
  encodedCameraLow: vec3<f32>,
  // Logarithmic-depth factor = oneOverLog2FarDepthFromNearPlusOne.
  logDepthFactor: f32,
  viewportSize: vec2<f32>,
  focalX: f32,
  focalY: f32,
  // Pick color broadcast across the whole splat cloud (one pick ID per
  // primitive).
  pickColor: vec4<f32>,
  // Previous-frame viewProjection matrix for per-splat motion vectors.
  prevViewProjection: mat4x4<f32>,
  // Full model matrix (without translation zeroing) so world-space fog and
  // clipping polygons reconstruct exact ECEF world coordinates.
  modelMatrix: mat4x4<f32>,
  // Spherical-harmonics view direction rotation:
  //   shViewRotation = _shInverseRotation * mat3(modelMatrix),
  // rotating the model-space camera->splat residual posRTE directly into the
  // spherical-harmonics training frame without materializing world coordinates.
  shViewRotation: mat3x3<f32>,
  // Active spherical-harmonics degree (0..3), kept as a runtime uniform to
  // match u_sphericalHarmonicsDegree without forcing pipeline recompilation.
  shDegree: f32,
  // Runtime split-screen direction (-1 LEFT, 0 NONE, +1 RIGHT), split line in
  // framebuffer pixels, and Mip-Splatting antialiased flag (bytes 372..380).
  splitDirection: f32,
  splitPosition: f32,
  antialiased: f32,
};
@group(0) @binding(0) var<uniform> u: Uniforms;
@group(0) @binding(1) var<storage, read> splats: array<u32>;
// Sorted draw order — sortedIndices[instanceIndex] = the splat to draw at
// rasterizer instance position instanceIndex. Back-to-front for correct
// premultiplied over-blend.
@group(0) @binding(2) var<storage, read> sortedIndices: array<u32>;
// Previous-frame mirror of splats with identical layout, read by the velocity
// vertex shader at the same splat index.
@group(0) @binding(3) var<storage, read> prevSplats: array<u32>;
// Packed spherical-harmonics coefficients, bands 1-3, consumed verbatim from
// GaussianSplatPrimitive._shData (the same Uint32Array the WebGL path regroups
// into its RG32UI SH texture). Per splat: dims * 2 u32, where dims is the band
// count for the active degree (3 / 8 / 15); coefficient i occupies words
// splatID * dims * 2 + i * 2 (low u32 = f16 pair (r, g), high u32 = f16 (b) in
// its low half).
//
// Declared unconditionally outside every //>>ifdef so the bind-group layout,
// bind group, and pipeline layout remain identical whether or not
// SPLAT_SPHERICAL_HARMONICS is set. Non-SH primitives bind a 16-byte stub.
@group(0) @binding(4) var<storage, read> shCoefficients: array<u32>;

//>>ifdef SPLAT_SPHERICAL_HARMONICS
// WGSL twin of PrimitiveGaussianSplatVS.glsl spherical-harmonics evaluation.
// Constants, band ordering, and basis polynomials match the GLSL reference.
//
// There is NO degree-0 (DC) term here, deliberately and by contract: the DC
// band is already folded into the base RGBA8 colour by the SPZ decode
// (GltfSpzLoader.js:23-24), the writer's per-degree base offsets start at band
// 1 (GaussianSplat3DTileContent.js base = [0, 9, 24]), and the GLSL only ever
// ADDS bands 1-3 on top of v_splatColor. Adding a DC term would roughly double
// every splat's brightness — the classic SH integration bug.
const SPLAT_SH_C1: f32 = 0.48860251;
const SPLAT_SH_C2 = array<f32, 5>(
  1.092548430,
  -1.09254843,
  0.315391565,
  -1.09254843,
  0.546274215,
);
const SPLAT_SH_C3 = array<f32, 7>(
  -0.59004358,
  2.890611442,
  -0.45704579,
  0.373176332,
  -0.45704579,
  1.445305721,
  -0.59004358,
);

// GLSL: const uint coefficientCount[3] = uint[3](3u,8u,15u), indexed by
// degree-1. Written as a comparison chain rather than a const-array lookup
// because the index is a RUNTIME value here (u.shDegree).
fn splatShCoefficientCount(degree: f32) -> u32 {
  if (degree >= 3.0) { return 15u; }
  if (degree >= 2.0) { return 8u; }
  return 3u;
}

// GLSL loadSHCoeff + halfToVec3, with the texture row addressing collapsed
// away: the WebGL texture is a pure regrouping of this same flat array
// (row r holds splats [r*splatsPerRow, (r+1)*splatsPerRow) at
// floatsPerRow = splatsPerRow * dims * 2 words), so the GLSL texel fetch
// texelFetch(tex, ivec2((splatID % splatsPerRow) * dims + index,
// splatID / splatsPerRow)) reads exactly the two words below.
fn loadSplatShCoefficient(splatID: u32, dims: u32, index: u32) -> vec3<f32> {
  let base = splatID * dims * 2u + index * 2u;
  let rg = unpack2x16float(shCoefficients[base]);
  let b = unpack2x16float(shCoefficients[base + 1u]);
  return vec3<f32>(rg.x, rg.y, b.x);
}

fn evaluateSplatSH(splatID: u32, degree: f32, viewDir: vec3<f32>) -> vec3<f32> {
  var result = vec3<f32>(0.0, 0.0, 0.0);
  let x = viewDir.x;
  let y = viewDir.y;
  let z = viewDir.z;

  if (degree >= 1.0) {
    let dims = splatShCoefficientCount(degree);
    let sh1 = loadSplatShCoefficient(splatID, dims, 0u);
    let sh2 = loadSplatShCoefficient(splatID, dims, 1u);
    let sh3 = loadSplatShCoefficient(splatID, dims, 2u);
    result += -SPLAT_SH_C1 * y * sh1 + SPLAT_SH_C1 * z * sh2 - SPLAT_SH_C1 * x * sh3;

    if (degree >= 2.0) {
      let xx = x * x;
      let yy = y * y;
      let zz = z * z;
      let xy = x * y;
      let yz = y * z;
      let xz = x * z;

      let sh4 = loadSplatShCoefficient(splatID, dims, 3u);
      let sh5 = loadSplatShCoefficient(splatID, dims, 4u);
      let sh6 = loadSplatShCoefficient(splatID, dims, 5u);
      let sh7 = loadSplatShCoefficient(splatID, dims, 6u);
      let sh8 = loadSplatShCoefficient(splatID, dims, 7u);
      result += SPLAT_SH_C2[0] * xy * sh4 +
              SPLAT_SH_C2[1] * yz * sh5 +
              SPLAT_SH_C2[2] * (2.0 * zz - xx - yy) * sh6 +
              SPLAT_SH_C2[3] * xz * sh7 +
              SPLAT_SH_C2[4] * (xx - yy) * sh8;

      if (degree >= 3.0) {
        let sh9 = loadSplatShCoefficient(splatID, dims, 8u);
        let sh10 = loadSplatShCoefficient(splatID, dims, 9u);
        let sh11 = loadSplatShCoefficient(splatID, dims, 10u);
        let sh12 = loadSplatShCoefficient(splatID, dims, 11u);
        let sh13 = loadSplatShCoefficient(splatID, dims, 12u);
        let sh14 = loadSplatShCoefficient(splatID, dims, 13u);
        let sh15 = loadSplatShCoefficient(splatID, dims, 14u);
        result += SPLAT_SH_C3[0] * y * (3.0 * xx - yy) * sh9 +
                SPLAT_SH_C3[1] * xy * z * sh10 +
                SPLAT_SH_C3[2] * y * (4.0 * zz - xx - yy) * sh11 +
                SPLAT_SH_C3[3] * z * (2.0 * zz - 3.0 * xx - 3.0 * yy) * sh12 +
                SPLAT_SH_C3[4] * x * (4.0 * zz - xx - yy) * sh13 +
                SPLAT_SH_C3[5] * z * (xx - yy) * sh14 +
                SPLAT_SH_C3[6] * x * (xx - 3.0 * yy) * sh15;
      }
    }
  }
  return result;
}
//>>endif

// Decode one splat out of the group-0 binding-1 storage buffer.
//
// RTE: both variants return positionHigh and positionLow, and both call sites
// keep the (positionHigh - u.encodedCameraHigh) + (positionLow - u.encodedCameraLow)
// cancellation structure. In the packed variant the WASM record stores position
// as a single f32 vec3, so positionLow = 0 while the CPU transforms the camera
// into the primitive's ENU model frame and splits it high/low.
fn loadSplat(index: u32) -> SplatAttributes {
  var s: SplatAttributes;
//>>ifdef SPLAT_PACKED_WASM
  // 8 u32 per splat — the WASM generate_splat_texture record, decoded term
  // for term against PrimitiveGaussianSplatVS.glsl:152-173 (two side-by-side
  // RGBA32UI texels there; a flat u32 run here, which is the same bytes: the
  // GLSL row addressing (i & rowMask) << 1, i >> rowShift at width
  // maximumTextureSize reduces algebraically to texel 2*i).
  let base = index * 8u;
  s.positionHigh = vec3<f32>(
    bitcast<f32>(splats[base]),
    bitcast<f32>(splats[base + 1u]),
    bitcast<f32>(splats[base + 2u]),
  );
  s.positionLow = vec3<f32>(0.0, 0.0, 0.0);
  // splats[base + 3u] is unused in the WASM record (the GLSL reads the texel as
  // a vec4 and takes .xyz).
  let cov0 = unpack2x16float(splats[base + 4u]);
  let cov1 = unpack2x16float(splats[base + 5u]);
  let cov2 = unpack2x16float(splats[base + 6u]);
  // GLSL: Vrk = mat3(u1.x, u1.y, u2.x,  u1.y, u2.y, u3.x,  u2.x, u3.x, u3.y)
  //         → (Sxx, Sxy, Sxz, Syy, Syz, Szz) = (u1.x, u1.y, u2.x, u2.y, u3.x, u3.y)
  s.covA = vec3<f32>(cov0.x, cov0.y, cov1.x);
  s.covB = vec3<f32>(cov1.y, cov2.x, cov2.y);
  let packedColor = splats[base + 7u];
  s.color = vec4<f32>(
    f32(packedColor & 0xffu),
    f32((packedColor >> 8u) & 0xffu),
    f32((packedColor >> 16u) & 0xffu),
    f32((packedColor >> 24u) & 0xffu),
  ) / 255.0;
//>>else
  // Historical 16-f32 / 64-byte record. Scalar-packed (NOT vec3 fields): WGSL
  // gives vec3 a 16-byte size+alignment inside a struct, which would have made
  // a vec3-field record 80 bytes and mis-stride against the 64-byte CPU layout.
  // Reading it out of array<u32> with bitcast<f32> is bit-exact and keeps
  // the binding type identical across both variants.
  let base = index * 16u;
  s.positionHigh = vec3<f32>(
    bitcast<f32>(splats[base]),
    bitcast<f32>(splats[base + 1u]),
    bitcast<f32>(splats[base + 2u]),
  );
  s.positionLow = vec3<f32>(
    bitcast<f32>(splats[base + 3u]),
    bitcast<f32>(splats[base + 4u]),
    bitcast<f32>(splats[base + 5u]),
  );
  s.covA = vec3<f32>(
    bitcast<f32>(splats[base + 6u]),
    bitcast<f32>(splats[base + 7u]),
    bitcast<f32>(splats[base + 8u]),
  );
  s.covB = vec3<f32>(
    bitcast<f32>(splats[base + 9u]),
    bitcast<f32>(splats[base + 10u]),
    bitcast<f32>(splats[base + 11u]),
  );
  s.color = vec4<f32>(
    bitcast<f32>(splats[base + 12u]),
    bitcast<f32>(splats[base + 13u]),
    bitcast<f32>(splats[base + 14u]),
    bitcast<f32>(splats[base + 15u]),
  );
//>>endif
  return s;
}

// Velocity helper: previous-frame split-float model position for RTE velocity.
struct PrevSplatPos {
  high: vec3<f32>,
  low: vec3<f32>,
};
fn loadPrevSplatPosHighLow(index: u32) -> PrevSplatPos {
  var p: PrevSplatPos;
//>>ifdef SPLAT_PACKED_WASM
  let base = index * 8u;
  p.high = vec3<f32>(
    bitcast<f32>(prevSplats[base]),
    bitcast<f32>(prevSplats[base + 1u]),
    bitcast<f32>(prevSplats[base + 2u]),
  );
  p.low = vec3<f32>(0.0);
//>>else
  let base = index * 16u;
  p.high = vec3<f32>(
    bitcast<f32>(prevSplats[base]),
    bitcast<f32>(prevSplats[base + 1u]),
    bitcast<f32>(prevSplats[base + 2u]),
  );
  p.low = vec3<f32>(
    bitcast<f32>(prevSplats[base + 3u]),
    bitcast<f32>(prevSplats[base + 4u]),
    bitcast<f32>(prevSplats[base + 5u]),
  );
//>>endif
  return p;
}

//>>ifdef LOG_DEPTH
// Renderer-wide log depth — canonical inline copies; see
// chunks/functions/csm_{vertexLogDepth,writeLogDepth}.wgsl.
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
//>>endif

// Shared scene effects uniform block, clipping, and aerial-perspective LUT bindings at @group(1).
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
    clippingPolygonControl: vec4<f32>,
    clippingPolygonExtents: array<vec4<f32>, 8>,
}
@group(1) @binding(0) var<uniform> effects: EffectsUniforms;
@group(1) @binding(3) var clippingPlaneTex: texture_2d<f32>;
@group(1) @binding(4) var clippingPlaneSampler: sampler;
@group(1) @binding(5) var clippingPolygonTex: texture_2d<f32>;
@group(1) @binding(6) var clippingPolygonSampler: sampler;
@group(1) @binding(7) var atmosphereTransmittanceLut: texture_2d<f32>;
@group(1) @binding(8) var atmosphereInscatterLut: texture_2d<f32>;
@group(1) @binding(9) var atmosphereLutSampler: sampler;

fn czm_fastApproximateAtanScalar(x: f32) -> f32 {
  return x * (-0.1784 * x - 0.0663 * x * x + 1.0301);
}

fn czm_fastApproximateAtan2(x: f32, y: f32) -> f32 {
  let t0 = abs(x);
  let opp0 = abs(y);
  let adjacent = max(t0, opp0);
  let opposite = min(t0, opp0);
  var t = czm_fastApproximateAtanScalar(opposite / max(adjacent, 1e-20));
  let PI_2: f32 = 1.5707963267948966;
  let PI_F: f32 = 3.14159265358979;
  if (abs(y) > abs(x)) { t = PI_2 - t; }
  if (x < 0.0) { t = PI_F - t; }
  if (y < 0.0) { t = -t; }
  return t;
}

fn splatClipByPlanes(positionEC: vec3<f32>) -> f32 {
  let count = effects.clippingPlaneCount;
  if (count == 0u) { return 1.0; }
  let isUnion = effects.clippingUnionMode == 1u;
  let texWidth = f32(count);
  var minDistance: f32 = 1.0e30;
  var clippedCount: u32 = 0u;
  for (var i: u32 = 0u; i < count; i = i + 1u) {
    let texelU = (f32(i) + 0.5) / texWidth;
    let planeData = textureSampleLevel(
      clippingPlaneTex, clippingPlaneSampler,
      vec2<f32>(texelU, 0.5), 0.0,
    );
    let dist = dot(positionEC, planeData.xyz) + planeData.w;
    if (dist < minDistance) { minDistance = dist; }
    if (dist < 0.0) {
      clippedCount = clippedCount + 1u;
      if (isUnion) { return -1.0; }
    }
  }
  if (!isUnion && clippedCount == count) { return -1.0; }
  return minDistance;
}

fn splatClipByPolygon(positionWC: vec3<f32>) -> bool {
  let polyCount = effects.clippingPolygonCount;
  if (polyCount == 0u) { return false; }
  let extentsCount = u32(effects.clippingPolygonControl.x);
  if (extentsCount == 0u) { return false; }
  let invDim = effects.clippingPolygonControl.y;
  if (invDim <= 0.0) { return false; }

  let PI_F: f32 = 3.14159265358979;
  let TWO_PI: f32 = 6.28318530717958;
  let magXY = sqrt(positionWC.x * positionWC.x + positionWC.y * positionWC.y);
  let latitudeApproximation = czm_fastApproximateAtan2(magXY, positionWC.z);
  var longitudeApproximation = czm_fastApproximateAtan2(positionWC.x, positionWC.y);
  if (longitudeApproximation >= PI_F) {
    longitudeApproximation = longitudeApproximation - TWO_PI;
  }

  var bestRegion: i32 = -1;
  var bestRectUv: vec2<f32> = vec2<f32>(0.0, 0.0);
  let regionCount = min(extentsCount, 8u);
  for (var r: u32 = 0u; r < regionCount; r = r + 1u) {
    let extents = effects.clippingPolygonExtents[r];
    let rectUv = vec2<f32>(
      (longitudeApproximation - extents.y) * extents.w,
      (latitudeApproximation - extents.x) * extents.z,
    );
    let threshold: f32 = 0.01;
    if (rectUv.x > threshold &&
        rectUv.y > threshold &&
        rectUv.x < (1.0 - threshold) &&
        rectUv.y < (1.0 - threshold)) {
      bestRegion = i32(r);
      bestRectUv = rectUv;
      break;
    }
  }
  let inverseFlagEarly = effects.clippingPolygonControl.z;
  let invertedDiscardOutside = inverseFlagEarly >= 0.5;
  if (bestRegion < 0) { return invertedDiscardOutside; }
  if (bestRectUv.x <= 0.0 || bestRectUv.y <= 0.0 ||
      bestRectUv.x >= 1.0 || bestRectUv.y >= 1.0) {
    return invertedDiscardOutside;
  }

  let dimF = 1.0 / invDim;
  let regionF = f32(bestRegion);
  let col = regionF - dimF * floor(regionF / dimF);
  let row = floor(regionF / dimF);
  let textureOffset = vec2<f32>(col, row) * invDim;
  let uv = clamp(
    textureOffset + bestRectUv * invDim,
    vec2<f32>(0.0),
    vec2<f32>(1.0),
  );
  let sdfValue = textureSampleLevel(
    clippingPolygonTex, clippingPolygonSampler, uv, 0.0,
  ).r;
  if (effects.clippingPolygonControl.z < 0.5) {
    return sdfValue < 0.5;
  }
  return sdfValue > 0.5;
}

// Projected 2D covariance in full-viewport pixel units, matching
// PrimitiveGaussianSplatVS.glsl calcCovVectors (including +0.3 diagonal
// dilation). Returns (diagonal1, offDiagonal, diagonal2).
fn projectSplatCovariance(
  sigma: mat3x3<f32>,
  R: mat3x3<f32>,
  viewPos: vec3<f32>,
) -> vec3<f32> {
  let focal = vec2<f32>(u.focalX, u.focalY);
  let J1 = focal / viewPos.z;
  let J2 = -focal * vec2<f32>(viewPos.x, viewPos.y)
         / (viewPos.z * viewPos.z);
  let SV = R * sigma * transpose(R);
  let a = SV[0][0]; let b = SV[1][0]; let c = SV[2][0];
  let d = SV[1][1]; let e = SV[2][1]; let f = SV[2][2];
  let diagonal1 = J1.x*J1.x*a + 2.0*J1.x*J2.x*c + J2.x*J2.x*f + 0.3;
  let offDiagonal = J1.x*J1.y*b + J2.x*J1.y*e + J1.x*J2.y*c + J2.x*J2.y*f;
  let diagonal2 = J1.y*J1.y*d + 2.0*J1.y*J2.y*e + J2.y*J2.y*f + 0.3;
  return vec3<f32>(diagonal1, offDiagonal, diagonal2);
}

// Mip-Splatting antialiased determinant compensation: sqrt(det(Sigma2D) / det(Sigma2D + 0.3*I)).
fn computeSplatAaComp(cov: vec3<f32>) -> f32 {
  if (u.antialiased <= 0.5) {
    return 1.0;
  }
  let d1Raw = max(cov.x - 0.3, 0.0);
  let d2Raw = max(cov.z - 0.3, 0.0);
  let detOrig = max(d1Raw * d2Raw - cov.y * cov.y, 0.0);
  let detBlur = max(cov.x * cov.z - cov.y * cov.y, 1e-12);
  return sqrt(clamp(detOrig / detBlur, 0.0, 1.0));
}

struct SplatQuadAxes {
  major: vec2<f32>,
  minor: vec2<f32>,
};

// Oriented quad half-axes in pixels, matching PrimitiveGaussianSplatVS.glsl
// calcCovVectors with a zero-length guard so isotropic axis-aligned splats pick
// the x axis instead of normalizing (0, 0) to NaN.
fn splatQuadAxes(cov: vec3<f32>) -> SplatQuadAxes {
  let diagonal1 = cov.x;
  let offDiagonal = cov.y;
  let diagonal2 = cov.z;
  let mid = 0.5 * (diagonal1 + diagonal2);
  let radius = length(vec2<f32>((diagonal1 - diagonal2) * 0.5, offDiagonal));
  let lambda1 = mid + radius;
  let lambda2 = max(mid - radius, 0.1);
  let rawDirection = vec2<f32>(offDiagonal, lambda1 - diagonal1);
  let directionLength = length(rawDirection);
  let diagonalVector = select(
    vec2<f32>(1.0, 0.0),
    rawDirection / max(directionLength, 1e-20),
    directionLength > 1e-12,
  );
  var axes: SplatQuadAxes;
  axes.major = min(sqrt(2.0 * lambda1), 1024.0) * diagonalVector;
  axes.minor = min(sqrt(2.0 * lambda2), 1024.0)
             * vec2<f32>(diagonalVector.y, -diagonalVector.x);
  return axes;
}

@vertex
fn vertexMain(
  @builtin(instance_index) instanceIndex: u32,
  input: VertexInput,
) -> VertexOutput {
  var output: VertexOutput;
  // Index through the sorted order so the rasterizer visits splats back-to-front.
  let splatIdx = sortedIndices[instanceIndex];
  if (splatIdx == 0xffffffffu) {
    output.position = vec4<f32>(0.0, 0.0, 2.0, 1.0);
    output.color = vec4<f32>(0.0);
    output.vertPos = vec2<f32>(0.0);
    output.worldPos = vec3<f32>(0.0);
    output.eyePos = vec3<f32>(0.0);
    //>>ifdef LOG_DEPTH
    output.v_logDepth = 1.0;
    //>>endif
    return output;
  }
  let s = loadSplat(splatIdx);
  let positionHigh = s.positionHigh;
  let positionLow = s.positionLow;
  let posRTE = (positionHigh - u.encodedCameraHigh)
             + (positionLow - u.encodedCameraLow);
  let clipPos = u.mvpRelativeToEye * vec4<f32>(posRTE, 1.0);
  let t = u.modelViewRelativeToEye * vec4<f32>(posRTE, 1.0);
  // Rotate 3D covariance by the modelView 3x3 so splats follow modelMatrix
  // rotation and scale, matching GLSL R = mat3(czm_modelView).
  let R = mat3x3<f32>(
    u.modelViewRelativeToEye[0].xyz,
    u.modelViewRelativeToEye[1].xyz,
    u.modelViewRelativeToEye[2].xyz,
  );
  let Sigma = mat3x3<f32>(
    vec3<f32>(s.covA.x, s.covA.y, s.covA.z),
    vec3<f32>(s.covA.y, s.covB.x, s.covB.y),
    vec3<f32>(s.covA.z, s.covB.y, s.covB.z),
  );
  let cov = projectSplatCovariance(Sigma, R, t.xyz);
  let axes = splatQuadAxes(cov);
  // WebGL's whole-splat rejections with explicit behind-camera w <= 0 guard
  // and a footprint under 2 px on BOTH principal axes.
  let clipLimit = 1.2 * clipPos.w;
  let offscreen = clipPos.w <= 0.0
               || clipPos.z < -clipLimit
               || clipPos.x < -clipLimit || clipPos.x > clipLimit
               || clipPos.y < -clipLimit || clipPos.y > clipLimit;
  let subPixel = dot(axes.major, axes.major) < 4.0
              && dot(axes.minor, axes.minor) < 4.0;
  // Both diagonals carry the +0.3 dilation, so in every well-defined case they
  // are >= 0.3; this fires only on a NaN/Inf covariance (a splat at t.z == 0).
  let degenerate = !(cov.x > 0.0) || !(cov.z > 0.0);
  if (offscreen || subPixel || degenerate) {
    output.position = vec4<f32>(0.0, 0.0, 2.0, 1.0);
    output.color = vec4<f32>(0.0);
    output.vertPos = vec2<f32>(0.0);
    output.worldPos = vec3<f32>(0.0);
    output.eyePos = vec3<f32>(0.0);
    //>>ifdef LOG_DEPTH
    output.v_logDepth = 1.0;
    //>>endif
    return output;
  }
  let aaComp = computeSplatAaComp(cov);
  // Oriented quad, WebGL's expansion term for term:
  //   gl_Position += vec4((corner.x*major + corner.y*minor) / viewport * w, 0, 0)
  // Note there is NO factor of 2 and the focal lengths are FULL-viewport, so
  // the two cancel into the same screen-space extent the GLSL produces.
  let corner = input.quadVertex;
  let ndcOff = (corner.x * axes.major + corner.y * axes.minor)
             / u.viewportSize * clipPos.w;
  var fp = clipPos;
  fp.x = fp.x + ndcOff.x; fp.y = fp.y + ndcOff.y;
  //>>ifdef LOG_DEPTH
  // Use the splat-CENTER clip w for the eye distance (the quad expansion only
  // moves x/y; the center w is the splat's depth). Then clamp clip-z so the
  // high far/near ratio of a log buffer can't pre-clip the vertex.
  output.v_logDepth = csm_vertexLogDepth(clipPos, u.logDepthNear);
  fp = csm_updatePositionDepth(fp);
  //>>else
  fp.z = clamp(fp.z, 0.0, fp.w);
  //>>endif
  output.position = fp;
  //>>ifdef SPLAT_SPHERICAL_HARMONICS
  let shViewDir = normalize(u.shViewRotation * posRTE);
  output.color = vec4<f32>(
    s.color.rgb + evaluateSplatSH(splatIdx, u.shDegree, shViewDir),
    s.color.a,
  );
  //>>else
  output.color = s.color;
  //>>endif
  output.color = vec4<f32>(output.color.rgb, output.color.a * aaComp);
  output.vertPos = corner;
  // Splat-center RTE position (model axes) and eye-space center.
  output.worldPos = posRTE;
  output.eyePos = t.xyz;
  return output;
}

override OVR_SPLAT_PREMULTIPLY: bool = true;

fn computeSplatStraightColor(input: VertexOutput) -> vec4<f32> {
  if ((u.splitDirection < -0.5 && input.position.x > u.splitPosition) ||
      (u.splitDirection > 0.5 && input.position.x < u.splitPosition)) {
    discard;
  }
  // Gaussian falloff matching PrimitiveGaussianSplatFS.glsl:
  //   A = -dot(v_vertPos, v_vertPos);  if (A < -4.) discard;
  //   B = exp(A * 4.) * v_splatColor.a;
  let A = -dot(input.vertPos, input.vertPos);
  if (A < -4.0) { discard; }
  if (effects.clippingPlaneCount > 0u) {
    if (splatClipByPlanes(input.eyePos) < 0.0) {
      discard;
    }
  }
  var rgb = input.color.rgb;
  let alpha = exp(A * 4.0) * input.color.a;

  if (effects.clippingPolygonCount > 0u || effects.atmosphereLutControl.x > 0.5) {
    let camWCHigh = (u.modelMatrix * vec4<f32>(u.encodedCameraHigh, 1.0)).xyz;
    let camWCLow = (u.modelMatrix * vec4<f32>(u.encodedCameraLow, 0.0)).xyz;
    let cameraWC = camWCHigh + camWCLow;
    let posRTE_WS = (u.modelMatrix * vec4<f32>(input.worldPos, 0.0)).xyz;
    if (effects.clippingPolygonCount > 0u) {
      if (splatClipByPolygon(cameraWC + posRTE_WS)) {
        discard;
      }
    }
    if (effects.atmosphereLutControl.x > 0.5) {
      let innerRadius = effects.atmosphereLutControl.y;
      let thickness = max(1.0, effects.atmosphereLutControl.z);
      let viewDirWS = normalize(posRTE_WS);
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
      rgb = mix(rgb, iSample.rgb, fogWeight);
      if (effects.atmosphereLutControl.w > 0.5) {
        rgb = rgb * mix(1.0, transmittance, fogWeight);
      }
    }
  }
  return vec4<f32>(rgb, alpha);
}

// The color fragment shader returns a struct carrying @builtin(frag_depth) only
// in the LOG_DEPTH variant. The //>>else branch keeps the bare-@location(0) vec4
// signature so hyperbolic-depth rendering and OIT injection stay unchanged.
//>>ifdef LOG_DEPTH
struct FragOutput {
  @location(0) color: vec4<f32>,
  @builtin(frag_depth) depth: f32,
};
@fragment
fn fragmentMain(input: VertexOutput) -> FragOutput {
//>>else
@fragment
fn fragmentMain(input: VertexOutput) -> @location(0) vec4<f32> {
//>>endif
  let straight = computeSplatStraightColor(input);
  let finalColor = select(
    straight,
    vec4<f32>(straight.rgb * straight.a, straight.a),
    OVR_SPLAT_PREMULTIPLY,
  );

  //>>ifdef LOG_DEPTH
  if (input.v_logDepth <= 0.9999999) { discard; }
  var out: FragOutput;
  out.color = finalColor;
  out.depth = csm_writeLogDepth(input.v_logDepth, u.logDepthFactor);
  return out;
  //>>else
  return finalColor;
  //>>endif
}

// Pick entry point: uses the same Gaussian footprint test as the color pass so
// pick hits only visible splat density, and outputs u.pickColor unmodified
// without blending. Under LOG_DEPTH, writes matching logarithmic frag_depth.
//>>ifdef LOG_DEPTH
struct PickFragOutput {
  @location(0) color: vec4<f32>,
  @builtin(frag_depth) depth: f32,
};
@fragment
fn fragmentPickMain(input: VertexOutput) -> PickFragOutput {
//>>else
@fragment
fn fragmentPickMain(input: VertexOutput) -> @location(0) vec4<f32> {
//>>endif
  if ((u.splitDirection < -0.5 && input.position.x > u.splitPosition) ||
      (u.splitDirection > 0.5 && input.position.x < u.splitPosition)) {
    discard;
  }
  let A = -dot(input.vertPos, input.vertPos);
  if (A < -4.0) { discard; }
  let alpha = exp(A * 4.0) * input.color.a;
  if (alpha < 1.0/255.0) { discard; }
  if (effects.clippingPlaneCount > 0u) {
    if (splatClipByPlanes(input.eyePos) < 0.0) {
      discard;
    }
  }
  if (effects.clippingPolygonCount > 0u) {
    let camWCHigh = (u.modelMatrix * vec4<f32>(u.encodedCameraHigh, 1.0)).xyz;
    let camWCLow = (u.modelMatrix * vec4<f32>(u.encodedCameraLow, 0.0)).xyz;
    let posRTE_WS = (u.modelMatrix * vec4<f32>(input.worldPos, 0.0)).xyz;
    if (splatClipByPolygon(camWCHigh + camWCLow + posRTE_WS)) {
      discard;
    }
  }
  //>>ifdef LOG_DEPTH
  if (input.v_logDepth <= 0.9999999) { discard; }
  var out: PickFragOutput;
  out.color = u.pickColor;
  out.depth = csm_writeLogDepth(input.v_logDepth, u.logDepthFactor);
  return out;
  //>>else
  return u.pickColor;
  //>>endif
}

// Per-splat motion-vector emission for animated Gaussian splat clouds. Reads
// the current splat through sortedIndices and the previous-frame position from
// prevSplats at the same stable splat ID using RTE subtraction in model space.
struct VelocityVertexOutput {
  @builtin(position) position: vec4<f32>,
  @location(0) currCenterClip: vec4<f32>,
  @location(1) prevCenterClip: vec4<f32>,
  @location(2) vertPos: vec2<f32>,
  @location(3) alpha: f32,
};

@vertex
fn vertexVelocityMain(
  @builtin(instance_index) instanceIndex: u32,
  input: VertexInput,
) -> VelocityVertexOutput {
  var output: VelocityVertexOutput;
  let splatIdx = sortedIndices[instanceIndex];
  if (splatIdx == 0xffffffffu) {
    output.position = vec4<f32>(0.0, 0.0, 2.0, 1.0);
    output.currCenterClip = vec4<f32>(0.0, 0.0, 0.0, 1.0);
    output.prevCenterClip = vec4<f32>(0.0, 0.0, 0.0, 1.0);
    output.vertPos = vec2<f32>(0.0);
    output.alpha = 0.0;
    return output;
  }
  let s = loadSplat(splatIdx);
  let positionHigh = s.positionHigh;
  let positionLow = s.positionLow;
  // Current-frame center clip via RTE (matches vertexMain).
  let posRTE = (positionHigh - u.encodedCameraHigh)
             + (positionLow - u.encodedCameraLow);
  let currCenterClip = u.mvpRelativeToEye * vec4<f32>(posRTE, 1.0);
  // Previous-frame center clip via RTE (deltaCamM folded into u.prevViewProjection).
  let prevPos = loadPrevSplatPosHighLow(splatIdx);
  let prevPosRTE = (prevPos.high - u.encodedCameraHigh)
                 + (prevPos.low - u.encodedCameraLow);
  let prevCenterClip = u.prevViewProjection * vec4<f32>(prevPosRTE, 1.0);

  let t = u.modelViewRelativeToEye * vec4<f32>(posRTE, 1.0);
  let R = mat3x3<f32>(
    u.modelViewRelativeToEye[0].xyz,
    u.modelViewRelativeToEye[1].xyz,
    u.modelViewRelativeToEye[2].xyz,
  );
  let Sigma = mat3x3<f32>(
    vec3<f32>(s.covA.x, s.covA.y, s.covA.z),
    vec3<f32>(s.covA.y, s.covB.x, s.covB.y),
    vec3<f32>(s.covA.z, s.covB.y, s.covB.z),
  );
  let cov = projectSplatCovariance(Sigma, R, t.xyz);
  let axes = splatQuadAxes(cov);
  let clipLimit = 1.2 * currCenterClip.w;
  let offscreen = currCenterClip.w <= 0.0
               || currCenterClip.z < -clipLimit
               || currCenterClip.x < -clipLimit || currCenterClip.x > clipLimit
               || currCenterClip.y < -clipLimit || currCenterClip.y > clipLimit;
  let subPixel = dot(axes.major, axes.major) < 4.0
              && dot(axes.minor, axes.minor) < 4.0;
  let degenerate = !(cov.x > 0.0) || !(cov.z > 0.0);
  if (offscreen || subPixel || degenerate) {
    output.position = vec4<f32>(0.0, 0.0, 2.0, 1.0);
    output.currCenterClip = vec4<f32>(0.0, 0.0, 0.0, 1.0);
    output.prevCenterClip = vec4<f32>(0.0, 0.0, 0.0, 1.0);
    output.vertPos = vec2<f32>(0.0);
    output.alpha = 0.0;
    return output;
  }
  let aaComp = computeSplatAaComp(cov);
  let corner = input.quadVertex;
  let ndcOff = (corner.x * axes.major + corner.y * axes.minor)
             / u.viewportSize * currCenterClip.w;
  var fp = currCenterClip;
  fp.x = fp.x + ndcOff.x;
  fp.y = fp.y + ndcOff.y;
  //>>ifdef LOG_DEPTH
  fp = csm_updatePositionDepth(fp);
  //>>else
  fp.z = clamp(fp.z, 0.0, fp.w);
  //>>endif
  output.position = fp;
  output.currCenterClip = currCenterClip;
  output.prevCenterClip = prevCenterClip;
  output.vertPos = corner;
  output.alpha = s.color.a * aaComp;
  return output;
}

@fragment
fn fragmentVelocityMain(input: VelocityVertexOutput) -> @location(0) vec2<f32> {
  if ((u.splitDirection < -0.5 && input.position.x > u.splitPosition) ||
      (u.splitDirection > 0.5 && input.position.x < u.splitPosition)) {
    discard;
  }
  let A = -dot(input.vertPos, input.vertPos);
  if (A < -4.0) { discard; }
  if (exp(A * 4.0) * input.alpha < 1.0 / 255.0) { discard; }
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

// Use the context-owned shader module cache when available, falling back to a
// per-device cache for isolated device-only callers and unit tests.
const _splatModuleCaches = new WeakMap<GPUDevice, WebGPUShaderModuleCache>();
function getSplatModuleCache(
  device: GPUDevice,
  context?: { webgpuShaderModuleCache?: WebGPUShaderModuleCache | null } | null,
): WebGPUShaderModuleCache {
  if (context?.webgpuShaderModuleCache) {
    return context.webgpuShaderModuleCache;
  }
  let cache = _splatModuleCaches.get(device);
  if (!cache) {
    cache = new WebGPUShaderModuleCache(device);
    _splatModuleCaches.set(device, cache);
  }
  return cache;
}

export { getSplatModuleCache };
