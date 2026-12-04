import { WebGPUShaderModuleCache } from "./WebGPUShaderModuleCache.js";

export const SPLAT_WGSL = `
// NEW-SPLAT-SORT-CONSUME-INDEXES (Batch 288) — splat attributes now live in a
// read-only storage buffer (one attribute record per splat) and the draw
// indexes through a sorted-index storage buffer so the rasterizer visits
// splats in back-to-front depth order. Pre-Batch-288 the splat data was a
// per-instance VERTEX buffer drawn in storage order, so the premultiplied
// over-blend (order-dependent) produced wrong tinting/haloing that shifted
// with camera angle (audit A2.1). The CPU radix sort already produced a
// depth order (primitive._indexes) that the WebGPU draw silently dropped.
//
// C15-G3 — the attribute buffer is declared array<u32> and DECODED, in both
// layout variants, rather than typed as a struct. Two reasons:
//
//   1. The production layout is the WASM generate_splat_texture output
//      consumed VERBATIM (8 u32 = 32 bytes per splat), which is half u32-packed
//      (position bits, RGBA8) and half f16-pair-packed (covariance). No WGSL
//      struct describes it; it has to be unpacked with bitcast<f32> /
//      unpack2x16float anyway.
//   2. Keeping ONE binding type across both variants means the bind-group
//      layout, the bind group, and the pipeline layout are literally the same
//      objects for either layout — the only thing the SPLAT_PACKED_WASM
//      define changes is the arithmetic inside loadSplat.
//
// The legacy 64-byte record (16 f32: positionHigh(3) + positionLow(3) +
// covA(3) + covB(3) + rgba(4)) is read back out of the same u32 array with
// bitcast<f32>, which is bit-exact — the //>>else branch is the historical
// path for the three synthetic probes that still produce it.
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
  // C15-G3b — WebGL-parity footprint. The interpolated QUAD-CORNER coordinate
  // (GLSL v_vertPos): +/-1 at the quad edge along each principal axis of the
  // projected 2D covariance. The FS evaluates the same exp(-4*dot(v,v))
  // falloff PrimitiveGaussianSplatFS.glsl does, so the WebGPU splat has the
  // same SUPPORT and the same alpha profile as WebGL's, not merely the same
  // covariance. Replaces the pre-C15-G3b conic + pixel-offset pair, whose
  // 3-sigma square support rendered ~3.5x the area WebGL's sqrt(2)-sigma
  // oriented quad does.
  @location(1) vertPos: vec2<f32>,
  // FEAT-GAP-09 (Batch 103 audit fix) — splat-center RTE position
  // (position relative to camera) for the aerial-perspective fog
  // block. Per-quad-vertex spread is tiny relative to fog scale.
  @location(2) worldPos: vec3<f32>,
  //>>ifdef LOG_DEPTH
  // NEW-LOG-DEPTH-REMAINING-PRODUCERS-POINTCLOUD-SPLAT (Batch 288) —
  // interpolated linear depthFromNearPlusOne (splat-center eye distance + 1).
  // The FS converts it to log @builtin(frag_depth) so a splat cloud at
  // altitude depth-tests against the log-depth globe at FAR range instead of
  // z-fighting it. Per-quad-vertex depth spread is negligible vs the splat
  // center, so using the center value across the quad is correct.
  @location(3) v_logDepth: f32,
  //>>endif
};
struct Uniforms {
  mvpRelativeToEye: mat4x4<f32>,
  modelViewRelativeToEye: mat4x4<f32>,
  encodedCameraHigh: vec3<f32>,
  // NEW-LOG-DEPTH-REMAINING-PRODUCERS-POINTCLOUD-SPLAT (Batch 288) — renderer-
  // wide log-depth near plane (formerly _pad0, float 35). Packed
  // unconditionally; only the //>>ifdef LOG_DEPTH blocks read it.
  logDepthNear: f32,
  encodedCameraLow: vec3<f32>,
  // log-depth factor = oneOverLog2FarDepthFromNearPlusOne (formerly _pad1,
  // float 39).
  logDepthFactor: f32,
  viewportSize: vec2<f32>,
  focalX: f32,
  focalY: f32,
  // C-R9 (Batch 31) — pick color broadcast across the whole splat cloud.
  // Splats belong to a single primitive for pick purposes (there's no
  // per-splat feature ID today), so one pickColor per primitive is
  // correct. UBO grows 176 → 192 bytes.
  pickColor: vec4<f32>,
  // AUDIT_2026_05_02 B.9 (Batch 153) — DP-H41 prev viewProjection at the
  // tail. Layout-only invariant today; consumed by future per-splat
  // motion-vector pass for animated splat clouds. UBO grows 192 → 256.
  prevViewProjection: mat4x4<f32>,
  // Batch 172 — full model matrix (no translation zeroing) so the
  // velocity VS can lift prev model-space positions to world space
  // before applying prevViewProjection. UBO grows 256 → 320.
  modelMatrix: mat4x4<f32>,
  // C15-G5 — spherical-harmonics view direction. The GLSL evaluates SH against
  //   normalize(u_inverseModelRotation * (splatWC - u_cameraPositionWC))
  // (PrimitiveGaussianSplatVS.glsl:190-193): a WORLD-space camera->splat vector
  // rotated into the SH training frame. This renderer never materializes a
  // world-space splat position — it works in the RTE residual posRTE, which
  // is that same camera->splat vector expressed in the primitive's MODEL frame
  // — so the CPU folds the two rotations into one matrix,
  //   shViewRotation = _shInverseRotation * mat3(modelMatrix),
  // and mat3(modelMatrix) * posRTE == splatWC - cameraWC EXACTLY for any
  // invertible model matrix (the translation cancels in the difference and the
  // camera is encoded in model space). UBO grows 320 → 384.
  shViewRotation: mat3x3<f32>,
  // C15-G5 — active SH degree, 0..3. The twin of GLSL's
  // u_sphericalHarmonicsDegree, kept a RUNTIME f32 (not folded into the
  // define) for the same reason the GLSL keeps it a uniform: a snapshot that
  // degrades to degree 0 must not force a pipeline recompile, and the >= 1./2./3.
  // comparison chain is then term-for-term with the reference.
  shDegree: f32,
};
@group(0) @binding(0) var<uniform> u: Uniforms;
@group(0) @binding(1) var<storage, read> splats: array<u32>;
// Sorted draw order — sortedIndices[instanceIndex] = the splat to draw at
// rasterizer instance position instanceIndex. Back-to-front for correct
// premultiplied over-blend.
@group(0) @binding(2) var<storage, read> sortedIndices: array<u32>;
// Batch 171 — prev-frame mirror of splats, SAME layout, read by the velocity
// VS at the same splat index.
@group(0) @binding(3) var<storage, read> prevSplats: array<u32>;
// C15-G5 — packed spherical-harmonics coefficients, bands 1-3, consumed
// VERBATIM from GaussianSplatPrimitive._shData (the same Uint32Array the WebGL
// path regroups into its RG32UI SH texture). Per splat: dims * 2 u32, where
// dims is the band count for the active degree (3 / 8 / 15); coefficient i
// occupies words splatID * dims * 2 + i * 2 (low u32 = f16 pair (r, g),
// high u32 = f16 (b) in its LOW half).
//
// DECLARED UNCONDITIONALLY, outside every //>>ifdef, so that the bind-group
// layout, the bind group and the pipeline layout are the SAME objects whether
// or not SPLAT_SPHERICAL_HARMONICS is set — the C15-G3 discipline. A non-SH
// primitive binds a 16-byte placeholder here.
@group(0) @binding(4) var<storage, read> shCoefficients: array<u32>;

//>>ifdef SPLAT_SPHERICAL_HARMONICS
// C15-G5 — the WGSL twin of PrimitiveGaussianSplatVS.glsl:10-101. Constants,
// band ordering and basis polynomials are term-for-term with the GLSL; the
// spec extracts BOTH and requires numeric agreement over a direction sweep.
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

// C15-G3 — decode one splat out of the group-0 binding-1 storage buffer.
//
// RTE (CLAUDE.md "64-Bit Precision & RTE"): both variants return positionHigh
// and positionLow, and BOTH call sites keep the
// (positionHigh - u.encodedCameraHigh) + (positionLow - u.encodedCameraLow)
// cancellation structure. In the packed variant the WASM record stores position
// as a SINGLE f32 vec3, so there is no low word to recover — the f32 IS the
// data's precision ceiling, and positionLow = 0 is the honest encoding of
// that, not a dropped lane. RTE still buys the precision it exists for, on the
// CAMERA side: the CPU transforms the camera into the primitive's model frame
// (inverse(rootTransform) * cameraWC) and splits it high/low, and splat
// positions are metre-scale in that ENU frame by construction
// (GaussianSplatPrimitive.transformTile bakes every tile into
// inverse(_rootTransform)), so the large magnitude is cancelled BEFORE the
// f32 subtract rather than after it.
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

// Batch 171 velocity — the prev mirror needs only the model-space position.
// Same layouts, same word offsets; a separate function because WGSL cannot take
// a pointer to a runtime-sized storage array portably.
fn loadPrevSplatModelPosition(index: u32) -> vec3<f32> {
//>>ifdef SPLAT_PACKED_WASM
  let base = index * 8u;
  return vec3<f32>(
    bitcast<f32>(prevSplats[base]),
    bitcast<f32>(prevSplats[base + 1u]),
    bitcast<f32>(prevSplats[base + 2u]),
  );
//>>else
  let base = index * 16u;
  // positionHigh + positionLow — the model-space position the prev VP lifts.
  return vec3<f32>(
    bitcast<f32>(prevSplats[base]),
    bitcast<f32>(prevSplats[base + 1u]),
    bitcast<f32>(prevSplats[base + 2u]),
  ) + vec3<f32>(
    bitcast<f32>(prevSplats[base + 3u]),
    bitcast<f32>(prevSplats[base + 4u]),
    bitcast<f32>(prevSplats[base + 5u]),
  );
//>>endif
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

// FEAT-GAP-09 (Batch 103 audit fix; original Batch 101 modified the
// dead standalone Advanced/GaussianSplat.wgsl). Same EffectsUniforms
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

// C15-G3b — the projected 2D covariance, in WebGL's units.
//
// Term for term with PrimitiveGaussianSplatVS.glsl's calcCovVectors head:
// J is the perspective Jacobian built from focal/t.z, Vrk_view = R*Sigma*R^T,
// cov = J^T * Vrk_view * J, and BOTH diagonals carry the same +0.3 dilation.
// u.focalX/Y are the FULL-viewport focal lengths (czm_projection[i][i] *
// czm_viewport.zw), NOT the half-viewport pixel focal the pre-C15-G3b code
// packed — which matters beyond a scale factor, because the +0.3 dilation and
// the 1024 clamp are ABSOLUTE constants: at half focal the dilation was
// effectively 4x stronger relative to the splat, inflating small splats.
//
// Returns (diagonal1, offDiagonal, diagonal2).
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

struct SplatQuadAxes {
  major: vec2<f32>,
  minor: vec2<f32>,
};

// C15-G3b — the oriented quad half-axes, in pixels.
//
// PrimitiveGaussianSplatVS.glsl's calcCovVectors tail, with ONE deliberate
// deviation, called out because it is a divergence from the reference:
//
//   GLSL: diagonalVector = normalize(vec2(offDiagonal, lambda1 - diagonal1))
//
// For an axis-aligned splat that argument is EXACTLY (0, 0) — offDiagonal is
// zero and lambda1 collapses to max(diagonal1, diagonal2) — so normalize
// returns NaN and the whole quad degenerates. Real splat clouds never land
// exactly there, but a synthetic isotropic covariance at the screen centre
// does, which is precisely what probe-splat-sort.mjs feeds this shader. The
// guarded form below picks the x axis in that case, which is correct for a
// circular footprint (every axis is a principal axis) and byte-identical to
// the GLSL whenever the GLSL is well-defined at all.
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
  // NEW-SPLAT-SORT-CONSUME-INDEXES (Batch 288) — index through the sorted
  // order so the rasterizer visits splats back-to-front.
  let splatIdx = sortedIndices[instanceIndex];
  let s = loadSplat(splatIdx);
  let positionHigh = s.positionHigh;
  let positionLow = s.positionLow;
  let posRTE = (positionHigh - u.encodedCameraHigh)
             + (positionLow - u.encodedCameraLow);
  let clipPos = u.mvpRelativeToEye * vec4<f32>(posRTE, 1.0);
  let t = u.modelViewRelativeToEye * vec4<f32>(posRTE, 1.0);
  // C-P15: rotate 3D covariance by the modelView 3x3 so splats follow
  // modelMatrix rotation/scale. Matches GLSL: R = mat3(czm_modelView).
  // The translation column of modelViewRelativeToEye is zeroed CPU-side,
  // so its 3x3 block is the pure rotation*scale we need.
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
  // WebGL's whole-splat rejections, ported verbatim
  // (PrimitiveGaussianSplatVS.glsl:159-165 and :180-183): a centre well
  // outside the frustum, and a footprint under 2 px on BOTH principal axes.
  let clipLimit = 1.2 * clipPos.w;
  let offscreen = clipPos.z < -clipLimit
               || clipPos.x < -clipLimit || clipPos.x > clipLimit
               || clipPos.y < -clipLimit || clipPos.y > clipLimit;
  let subPixel = dot(axes.major, axes.major) < 4.0
              && dot(axes.minor, axes.minor) < 4.0;
  // Both diagonals carry the +0.3 dilation, so in every well-defined case they
  // are >= 0.3; this fires only on a NaN/Inf covariance (a splat at t.z == 0).
  // The GLSL has the same exposure and no guard — a strict robustness win with
  // zero parity cost, and it replaces the pre-C15-G3b det <= 0 test that the
  // conic formulation needed and this one does not.
  let degenerate = !(cov.x > 0.0) || !(cov.z > 0.0);
  if (offscreen || subPixel || degenerate) {
    output.position = vec4<f32>(0.0, 0.0, 2.0, 1.0);
    output.color = vec4<f32>(0.0);
    output.vertPos = vec2<f32>(0.0);
    output.worldPos = vec3<f32>(0.0);
    //>>ifdef LOG_DEPTH
    output.v_logDepth = 1.0;
    //>>endif
    return output;
  }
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
  //>>endif
  output.position = fp;
  //>>ifdef SPLAT_SPHERICAL_HARMONICS
  // PrimitiveGaussianSplatVS.glsl:189-194, term for term:
  //   vec4 splatWC = czm_inverseView * splatViewPos;
  //   vec3 viewDirModel = normalize(u_inverseModelRotation *
  //                                 (splatWC.xyz - u_cameraPositionWC.xyz));
  //   v_splatColor.rgb += evaluateSH(texIdx, viewDirModel).rgb;
  // u.shViewRotation * posRTE IS that argument (see the Uniforms comment):
  // posRTE is the camera->splat vector in model space, and shViewRotation is
  // inverse(SH frame) * mat3(modelMatrix). The SH result is ADDED to the base
  // colour — which already carries the DC band — and alpha is untouched.
  let shViewDir = normalize(u.shViewRotation * posRTE);
  output.color = vec4<f32>(
    s.color.rgb + evaluateSplatSH(splatIdx, u.shDegree, shViewDir),
    s.color.a,
  );
  //>>else
  output.color = s.color;
  //>>endif
  output.vertPos = corner;
  // FEAT-GAP-09 (Batch 103) — splat-center RTE position for fog block.
  output.worldPos = posRTE;
  return output;
}

// NEW-LOG-DEPTH-REMAINING-PRODUCERS-POINTCLOUD-SPLAT (Batch 288) — the color
// FS returns a struct carrying @builtin(frag_depth) ONLY in the LOG_DEPTH
// variant. The //>>else branch keeps the historical bare-@location(0) vec4
// signature byte-identical so (a) the hyperbolic kill-switch path is
// unchanged and (b) the OIT module (injected from the raw defines=0 source)
// still sees the bare-vec4 fragmentMain its WGSL transform expects.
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
  // C15-G3b — PrimitiveGaussianSplatFS.glsl's falloff, verbatim:
  //   A = -dot(v_vertPos, v_vertPos);  if (A < -4.) discard;
  //   B = exp(A * 4.) * v_splatColor.a;
  //   out = vec4(rgb * B, B);
  // The A * 4. is upstream's deliberate sharpening — it renders a gaussian
  // of effective sigma/2 — and the quad edge (|v| = 1) sits at exp(-4) = 1.8%
  // of peak alpha. The pre-C15-G3b conic form evaluated the TRUE gaussian out
  // to a 3-sigma square instead, i.e. a ~3.5x larger footprint at a much
  // flatter profile; matching WebGL means matching BOTH the support and the
  // profile, not just the covariance. The min(0.99, ...) alpha cap and the
  // 1/255 discard the conic form carried are gone: WebGL has neither, and the
  // cap visibly diverged for opaque splats.
  let A = -dot(input.vertPos, input.vertPos);
  if (A < -4.0) { discard; }
  let alpha = exp(A * 4.0) * input.color.a;
  var finalColor = vec4<f32>(input.color.rgb * alpha, alpha);

  // FEAT-GAP-09 (Batch 103) — Aerial-perspective fog blend.
  if (effects.atmosphereLutControl.x > 0.5) {
    let innerRadius = effects.atmosphereLutControl.y;
    let thickness = max(1.0, effects.atmosphereLutControl.z);
    let cameraWC = u.encodedCameraHigh + u.encodedCameraLow;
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

  //>>ifdef LOG_DEPTH
  var out: FragOutput;
  out.color = finalColor;
  out.depth = csm_writeLogDepth(input.v_logDepth, u.logDepthFactor);
  return out;
  //>>else
  return finalColor;
  //>>endif
}

// C-R9 (Batch 31) — pick entry point. Same gaussian footprint test as
// the color pass (so pick hits only the visible splat density), but
// outputs u.pickColor unmodified. No blending on the pick pipeline so
// the readback sees byte-exact pick IDs.
//
// NEW-WEBGPU-PICK-FLEET-LOG-DEPTH (C10-11) — under the pick-fleet LOG_DEPTH
// module (compiled only when isWebGPUPickLogDepthActive) the pick FS writes
// the SAME log frag_depth the color FS writes (input.v_logDepth via the
// vertex csm_vertexLogDepth, factor u.logDepthFactor), so the splat pick
// shares the fleet's log encoding in the shared pick FBO. The //>>else keeps
// the historical bare-@location(0) return byte-identical (kill-switch parity).
// NO near-discard — the color sibling has none; mirror it exactly.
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
  // C15-G3b — mirror the colour FS's footprint exactly so pick hits only the
  // pixels the colour pass painted. Pick keeps its OWN visibility floor (the
  // colour pass has none, matching WebGL): a pick hit on a fragment at 1/255
  // alpha is not something a user can see or aim at.
  let A = -dot(input.vertPos, input.vertPos);
  if (A < -4.0) { discard; }
  let alpha = exp(A * 4.0) * input.color.a;
  if (alpha < 1.0/255.0) { discard; }
  //>>ifdef LOG_DEPTH
  var out: PickFragOutput;
  out.color = u.pickColor;
  out.depth = csm_writeLogDepth(input.v_logDepth, u.logDepthFactor);
  return out;
  //>>else
  return u.pickColor;
  //>>endif
}

// Batch 171 - B.10 NEW-ADVANCED-MOTION-VECTORS velocity emission for
// animated Gaussian splat clouds. Mirrors PointCloud Batch 168/169 +
// CloudCollection Batch 170 patterns.
//
// NEW-SPLAT-SORT-CONSUME-INDEXES (Batch 288) — the velocity VS now also reads
// the current splat from the storage buffer indexed through the SAME sorted
// order as the color pass, and the prev-frame positions from a parallel
// prevSplats storage buffer at the SAME splat index. Because prev/curr are
// indexed by the stable splat id (sortedIndices is a permutation of the same
// splat-id space), the prev lookup follows the current sort permutation
// automatically — index identity holds even with per-frame re-sorting.
struct VelocityVertexOutput {
  @builtin(position) position: vec4<f32>,
  @location(0) currCenterClip: vec4<f32>,
  @location(1) prevCenterClip: vec4<f32>,
};

@vertex
fn vertexVelocityMain(
  @builtin(instance_index) instanceIndex: u32,
  input: VertexInput,
) -> VelocityVertexOutput {
  var output: VelocityVertexOutput;
  let splatIdx = sortedIndices[instanceIndex];
  let s = loadSplat(splatIdx);
  let positionHigh = s.positionHigh;
  let positionLow = s.positionLow;
  // Current-frame center clip via RTE (matches vertexMain).
  let posRTE = (positionHigh - u.encodedCameraHigh)
             + (positionLow - u.encodedCameraLow);
  let currCenterClip = u.mvpRelativeToEye * vec4<f32>(posRTE, 1.0);
  // Batch 172 — Previous-frame center clip via prevVP × modelMatrix ×
  // prevModelPos. Splat positions are model-space; the current-frame VS
  // folds the modelMatrix into mvpRelativeToEye, so prev needs the explicit
  // lift via the standalone modelMatrix (in the UBO). For typical 3D-Tiles
  // content the modelMatrix is identity and the lift is a no-op; for custom
  // primitives with non-identity modelMatrix this is required for correct
  // prev-clip projection.
  let prevModelPos = vec4<f32>(loadPrevSplatModelPosition(splatIdx), 1.0);
  let prevWorldPos = u.modelMatrix * prevModelPos;
  let prevCenterClip = u.prevViewProjection * prevWorldPos;

  // Batch 172 — Replicate the full elliptical footprint expansion from
  // vertexMain so the velocity texture covers the SAME pixels the
  // color pass touched (within numerical precision). Pre-Batch-172 a
  // coarse 2-pixel square footprint left edge pixels of large splats
  // outside the velocity texture, falling back to camera-only TAA
  // reprojection at the splat edges of animated splats.
  //
  // C15-G3b — through the SAME two helpers vertexMain uses, so the velocity
  // texture keeps covering exactly the pixels the colour pass touched. Before
  // this the two were separate copies of the same math; a footprint change in
  // one silently desynchronized the other, which is how the coverage they are
  // supposed to share would have drifted.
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
  let subPixel = dot(axes.major, axes.major) < 4.0
              && dot(axes.minor, axes.minor) < 4.0;
  let degenerate = !(cov.x > 0.0) || !(cov.z > 0.0);
  if (subPixel || degenerate) {
    // Degenerate splat — emit a behind-camera zero-coverage triangle so
    // the velocity FS never executes for this instance. Mirrors
    // vertexMain's degenerate handling.
    output.position = vec4<f32>(0.0, 0.0, 2.0, 1.0);
    output.currCenterClip = vec4<f32>(0.0, 0.0, 0.0, 1.0);
    output.prevCenterClip = vec4<f32>(0.0, 0.0, 0.0, 1.0);
    return output;
  }
  let corner = input.quadVertex;
  let ndcOff = (corner.x * axes.major + corner.y * axes.minor)
             / u.viewportSize * currCenterClip.w;
  var fp = currCenterClip;
  fp.x = fp.x + ndcOff.x;
  fp.y = fp.y + ndcOff.y;
  output.position = fp;
  output.currCenterClip = currCenterClip;
  output.prevCenterClip = prevCenterClip;
  return output;
}

@fragment
fn fragmentVelocityMain(input: VelocityVertexOutput) -> @location(0) vec2<f32> {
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

// Per-device shader-module cache so log-depth variants compile once and dedupe
// across split-screen contexts. The cache runs the `//>>ifdef` preprocessor on
// a miss.
const _splatModuleCaches = new WeakMap<GPUDevice, WebGPUShaderModuleCache>();
function getSplatModuleCache(device: GPUDevice): WebGPUShaderModuleCache {
  let cache = _splatModuleCaches.get(device);
  if (!cache) {
    cache = new WebGPUShaderModuleCache(device);
    _splatModuleCaches.set(device, cache);
  }
  return cache;
}

export { getSplatModuleCache };
