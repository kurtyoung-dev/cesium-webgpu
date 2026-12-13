// TAA.wgsl — Temporal Anti-Aliasing resolve pass
//
// Blends the current jittered frame with the previous frame's history
// buffer using depth-based motion-vector reprojection + neighborhood
// clamping.
//
// References:
//   - Brian Karis, "High Quality Temporal Supersampling" (SIGGRAPH 2014
//     Advances in Real-Time Rendering in Games) — the tonemap-weighted
//     resolve and the neighbourhood colour clamp applied below.
//   - Marco Salvi, "An Excursion in Temporal Supersampling" (GDC 2016) — the
//     variance form of that clamp, which the neighbourhood bounds follow.
//
// Pipeline order: before Tonemap, in the linear/HDR domain, and before the
// optional FXAA. The resolve below operates in `tonemapWeight` space,
// c/(1+luma), whose inverse c/(1-luma) is only well defined for linear
// input: already-tonemapped SDR highlights approach luma 1 and divide by
// nearly zero, producing Inf or NaN. This stage must therefore stay
// upstream of the display tonemapper. The pipeline-order header in
// WebGPUPostProcessPipeline.ts carries the full argument.
// Input: current frame color (jittered, linear/HDR), history buffer, depth.
// Output: resolved anti-aliased color written to the current history slot.
//
// Motion-vector math (RTE-safe at Earth scale):
//   1. Sample depth at current pixel → build NDC.
//   2. Unproject via inverse(currentVpRte) → camera-relative eye-space
//      position for the CURRENT frame. Stays sub-km magnitude so FP32
//      holds full precision (no 1m planetary quantization).
//   3. Translate to previous frame's eye-space: add `cameraDelta`
//      (currentCameraWC - previousCameraWC, FP64 on CPU).
//   4. Reproject via previousVpRte → previous NDC → previous UV.
//   5. motion = currentUV - previousUV.
//
// World-space reconstruction is deliberately avoided — at 6.37M m radius
// FP32 has ~0.76m ULP, which would jitter motion vectors by multiple
// pixels during orbital fly-to.

struct TAAParams {
  texelSize: vec2<f32>,            // 1.0 / screenSize
  blendWeight: f32,                // exponential blend (default 0.1 = 10% current)
  frameIndex: u32,                 // for debug / Halton cycle
  jitterOffset: vec2<f32>,         // current frame's jitter in UV space
  historyValid: u32,               // 0 on first frame (no valid previous snapshot)
  _pad0: u32,
  currentVpRte: mat4x4<f32>,       // proj × viewRTE for the current frame
  previousVpRte: mat4x4<f32>,      // proj × viewRTE for the previous frame
  inverseCurrentVpRte: mat4x4<f32>, // CPU-precomputed inverse of currentVpRte
  cameraDelta: vec3<f32>,          // currentCameraWC - previousCameraWC (FP64 on CPU)
  reactiveStrength: f32,           // strength for specular/translucency/high-contrast boost
  // .x = logDepthEnabled (1.0 active, 0.0 hyperbolic), .y = near, .z = far,
  // .w = log2((far - near) + 1.0). Occupies bytes 240..255 of the 256-byte UBO.
  logDepthParams: vec4<f32>,
}

@group(0) @binding(0) var currentColor: texture_2d<f32>;
@group(0) @binding(1) var historyColor: texture_2d<f32>;
@group(0) @binding(2) var depthTex: texture_2d<f32>;
@group(0) @binding(3) var linearSampler: sampler;
@group(0) @binding(4) var<uniform> params: TAAParams;
// Per-pixel motion-vector texture, written by the model fragment shader at
// `@location(1)`. Bound to a 1×1 zero placeholder when the model velocity
// pass is inactive; the branch in `reprojectUV` reads the sample and falls
// back to depth reprojection when it is zero, which is the placeholder
// content, or when |motion| is below a threshold.
//
// rg16float layout: (R, G) is the NDC delta, current minus previous, in
// [-1, 1] per axis. The model fragment shader computes it through
// `computeMotionVectorScreenSpace` and writes it raw; this shader converts
// it to a UV delta as `(curNdc - prevNdc) * vec2(0.5, -0.5)` in
// `sampleMotionTexture` below.
@group(0) @binding(5) var motionTex: texture_2d<f32>;
// G-buffer normal-roughness, slot 1 of the MRT pipeline. When the host passes
// a real G-buffer view, the disocclusion check below gains a third rejection
// criterion: if the eye-space normal at `prevUV` diverges from the normal at
// `uv` by more than `normalRejectThreshold`, the history is treated as
// disoccluded. That catches silhouette pixels where the reprojected screen
// position points at a different surface — a foreground object that moved off
// a background — which the AABB and depth checks can miss when the depth gap
// is small but the surface orientation differs. When the host binds the 1×1
// sentinel placeholder the check is skipped and the depth and motion gates
// run alone.
@group(0) @binding(6) var gBufferNormalTex: texture_2d<f32>;
// A dedicated nearest sampler for the depth texture. WebGPU forbids pairing a
// depth sample type with a filtering sampler, and pipeline creation fails on
// it. Nearest is also the correct depth policy in its own right: bilinear
// blends across depth edges fabricate depths belonging to neither surface.
// `WebGPUGlobeDepth` and the debug depth overlay follow the same rule.
@group(0) @binding(7) var depthSampler: sampler;

// Helpers

fn rgbToLuminance(c: vec3<f32>) -> f32 {
  return dot(c, vec3<f32>(0.2126, 0.7152, 0.0722));
}

// Tonemap for neighborhood clamping — prevents HDR fireflies from
// dominating the blend. Reinhard on luminance.
fn tonemapWeight(c: vec3<f32>) -> vec3<f32> {
  return c / (1.0 + rgbToLuminance(c));
}

fn inverseTonemapWeight(c: vec3<f32>) -> vec3<f32> {
  let luma = rgbToLuminance(c);
  return c / max(1.0 - min(luma, 0.999), 1.0e-4);
}

// Convert a sampled depth value into hyperbolic WebGPU [0, 1] NDC depth so
// `inverseCurrentVpRte` reconstructs true eye-relative coordinates when the
// scene depth buffer stores logarithmic depth.
fn resolveHyperbolicDepth(sampledDepth: f32) -> f32 {
  if (params.logDepthParams.x < 0.5 || params.logDepthParams.x > 1.5) {
    return sampledDepth;
  }
  let near = params.logDepthParams.y;
  let far = params.logDepthParams.z;
  let log2FarPlusOne = params.logDepthParams.w;
  if (far <= near || log2FarPlusOne <= 0.0) {
    return sampledDepth;
  }
  let depthFromNear = exp2(sampledDepth * log2FarPlusOne) - 1.0;
  let eyeDepth = max(depthFromNear + near, near);
  return clamp((far * (eyeDepth - near)) / (eyeDepth * (far - near)), 0.0, 0.999999);
}

// Neighborhood AABB clamp
//
// Sample a 3×3 neighborhood of the current (jittered) frame and compute
// the min/max AABB in tonemapped color space. Clamp the reprojected
// history sample to this AABB to suppress ghosting from disoccluded
// regions or fast-moving objects.

struct ColorAABB {
  cMin: vec3<f32>,
  cMax: vec3<f32>,
}

fn computeNeighborhoodAABB(uv: vec2<f32>, texSize: vec2<f32>) -> ColorAABB {
  var aabbMin = vec3<f32>(1e10);
  var aabbMax = vec3<f32>(-1e10);

  for (var dy = -1; dy <= 1; dy++) {
    for (var dx = -1; dx <= 1; dx++) {
      let offset = vec2<f32>(f32(dx), f32(dy)) * texSize;
      let s = tonemapWeight(textureSampleLevel(currentColor, linearSampler, uv + offset, 0.0).rgb);
      aabbMin = min(aabbMin, s);
      aabbMax = max(aabbMax, s);
    }
  }

  return ColorAABB(aabbMin, aabbMax);
}

fn clampToAABB(color: vec3<f32>, aabb: ColorAABB) -> vec3<f32> {
  return clamp(color, aabb.cMin, aabb.cMax);
}

// Per-pixel motion-vector lookup.
//
// Sample `motionTex` at `uv` and convert the stored NDC delta into a UV
// delta. The motion texture is rg16float; (R, G) carries the per-pixel
// `(currentClipPos - previousClipPos).xy / w` computed by the model fragment
// shader. The placeholder content for non-velocity-aware geometry is (0, 0),
// treated here as no motion sample available, falling back to depth
// reprojection. A small magnitude threshold, ~1e-5 NDC or about 1/65535 of
// the texture range, absorbs precision noise.
//
// Returns vec2(0) when no usable sample is present, so the caller can detect
// the fallback case.
fn sampleMotionTexture(uv: vec2<f32>) -> vec2<f32> {
  let m = textureSampleLevel(motionTex, linearSampler, uv, 0.0).rg;
  if (abs(m.x) < 1.0e-5 && abs(m.y) < 1.0e-5) {
    return vec2<f32>(0.0);
  }
  // NDC delta → UV delta. NDC.y down-flips on the way to UV.
  return m * vec2<f32>(0.5, -0.5);
}

// Relative-to-eye depth reprojection.
//
// Given a current-frame UV and depth, reproject into the previous frame's UV
// through eye-relative space. World-space position is never reconstructed: at
// Earth scale that reconstruction quantizes to about a metre and produces
// motion vectors that drift by several pixels during an orbital fly-to. Every
// intermediate here stays within cascade and view magnitudes, at or below a
// kilometre, where f32 is exact.
//
// Returns the previous UV, falling back to `uv`, a zero motion, when
// reprojection fails: an invalid history, a point behind the previous camera,
// or an NDC outside [-1,1], which means the pixel was not visible last frame.
//
// When the per-pixel motion-vector texture has a non-zero sample for this
// pixel, it is preferred over the depth-reprojection path. Per-pixel velocity
// handles skinned, morphed, instanced and animated geometry that depth
// reprojection treats as static, because the depth path reverses camera
// motion only, not per-vertex transform deltas.
fn reprojectUV(uv: vec2<f32>) -> vec2<f32> {
  if (params.historyValid == 0u) {
    return uv;
  }

  // Per-pixel motion texture wins when present.
  let motionSample = sampleMotionTexture(uv);
  if (abs(motionSample.x) > 0.0 || abs(motionSample.y) > 0.0) {
    let prevUV = uv - motionSample;
    if (prevUV.x >= 0.0 && prevUV.x <= 1.0 &&
        prevUV.y >= 0.0 && prevUV.y <= 1.0) {
      return prevUV;
    }
    // Out-of-bounds motion → disocclusion; fall through to the depth-
    // reprojection path's own out-of-bounds guard.
  }

  // Fetch depth at the pixel centre, from the depth texture the main scene
  // wrote with the jittered projection: the inverse matrix matches, so the
  // unproject is self-consistent.
  //
  // `texture_2d<f32>` (`unfilterable-float`) uses an `f32` mip level and the
  // dedicated non-filtering `depthSampler` at binding 7.
  let rawDepth = textureSampleLevel(depthTex, depthSampler, uv, 0.0).r;

  // Slice 2 — sky reprojection (rotation-dominated).
  //
  // Before: `depth >= 1.0 → return uv` gave the skybox zero motion, so
  // rotating the camera produced a smeared copy of the stars against
  // the new frame's sky. The fix is to unproject the sky pixel at a
  // point *just* inside the far plane, reproject through
  // `previousVpRte`, and let the translation term (cameraDelta) stay
  // in the math. Sky points behave like points at very large finite
  // distance — adding a camera translation perturbs their NDC by
  // O(|cameraDelta| / farPlane), which is sub-pixel for any sane
  // camera motion and is therefore negligible. The dominant term is
  // camera rotation, which is exactly what the full VP reprojection
  // already captures.
  //
  // We CANNOT unproject at depth=1.0 directly: WebGPU NDC has z=1 at
  // the far plane and `inverse(proj) · (x, y, 1, 1)` gives a clip
  // point with w near zero, and dividing through produces Inf/NaN.
  // Clamping to 0.9999 keeps the math finite. The error this
  // introduces vs. true infinity is bounded by `(1 - 0.9999) * far`,
  // which at Cesium's far-plane (~10^8 m) is ~10^4 m — sub-pixel in
  // screen space.
  let isReverseZ = params.logDepthParams.x > 1.5;
  let depth = select(min(rawDepth, 0.9999), max(rawDepth, 1.0e-20), isReverseZ);
  let isSky = select(rawDepth >= 1.0, rawDepth <= 0.0, isReverseZ);
  let ndcDepth = resolveHyperbolicDepth(depth);

  // Build current-frame NDC. WebGPU NDC: xy in [-1,1], z in [0,1].
  let ndcCurr = vec3<f32>(uv * 2.0 - 1.0, ndcDepth);
  // Y-flip: WebGPU's framebuffer Y=0 is the top, so UV.y increasing
  // downward maps to NDC.y decreasing. Matches the CSM sampling convention.
  let ndcCurrWebGPU = vec3<f32>(ndcCurr.x, -ndcCurr.y, ndcCurr.z);

  // Unproject: current NDC → current-frame eye-relative position.
  let clipCurr = params.inverseCurrentVpRte * vec4<f32>(ndcCurrWebGPU, 1.0);
  let eyePosCurr = clipCurr.xyz / clipCurr.w;

  // Translate from current-camera-relative to previous-camera-relative.
  // cameraDelta = currentCameraWC - previousCameraWC, so:
  //   worldPos = eyePosCurr + currentCameraWC
  //            = (eyePosCurr + cameraDelta) + previousCameraWC
  //   eyePosPrev = worldPos - previousCameraWC = eyePosCurr + cameraDelta
  //
  // Sky exception: the `eyePosCurr` magnitude grows with far-plane
  // (10^7–10^8 m) while cameraDelta is bounded by per-frame camera
  // motion (≤ 10^4 m for sane paths). Adding the two in FP32 loses
  // the delta to catastrophic cancellation. For sky pixels we
  // explicitly zero the delta — the translation contribution at
  // infinity IS zero mathematically, and suppressing it keeps the
  // reprojection numerically stable.
  let delta = select(params.cameraDelta, vec3<f32>(0.0), isSky);
  let eyePosPrev = eyePosCurr + delta;

  // Reproject into previous-frame clip space.
  let clipPrev = params.previousVpRte * vec4<f32>(eyePosPrev, 1.0);
  if (clipPrev.w <= 0.0) {
    // Behind the previous camera — no valid history.
    return uv;
  }
  let ndcPrevWebGPU = clipPrev.xyz / clipPrev.w;
  // Flip Y back for UV, matching the forward transform.
  let ndcPrev = vec3<f32>(ndcPrevWebGPU.x, -ndcPrevWebGPU.y, ndcPrevWebGPU.z);
  let prevUV = ndcPrev.xy * 0.5 + 0.5;

  // Disocclusion / offscreen guard: if the pixel wasn't visible last
  // frame, the history sample would be garbage. Fall back to zero motion
  // so the neighborhood clamp can catch the mismatch.
  if (prevUV.x < 0.0 || prevUV.x > 1.0 || prevUV.y < 0.0 || prevUV.y > 1.0) {
    return uv;
  }

  // Slice 2b — strengthened disocclusion detection. The neighborhood
  // clamp already suppresses MOST ghosting, but it operates in
  // tonemap-color space and can pass occluded fragments whose history
  // colors happen to fall inside the current-frame neighborhood AABB.
  // Two extra checks catch the cases the clamp misses:
  //
  //   (1) Motion magnitude. If the motion vector exceeds a fraction
  //       of the screen, reprojection is treating the pixel as
  //       "barely visible last frame" and the history sample is
  //       almost certainly stale. Threshold matches the Halton
  //       jitter range — anything larger than ~10% of the screen is
  //       indistinguishable from a teleport at the per-pixel level.
  //
  //   (2) Depth-based occlusion test. Sample the depth at prevUV and
  //       reproject that sample back into eye-space. If the
  //       reprojected previous-depth differs from eyePosCurr by more
  //       than `disocclusionThreshold` (in eye-space units), a
  //       different surface occupied that screen pixel last frame
  //       and the history color is wrong. Skipped for sky pixels
  //       since their reprojection is approximate.
  let motion = prevUV - uv;
  let motionLen = length(motion);
  if (motionLen > 0.1) {
    return uv;
  }

  if (!isSky) {
    // Explicit f32 mip level 0.0 and the non-filtering `depthSampler`.
    let prevDepthRaw = textureSampleLevel(depthTex, depthSampler, prevUV, 0.0).r;
    let prevNotSky = select((prevDepthRaw < 0.99999), (prevDepthRaw > 0.0), isReverseZ);
    if (prevNotSky) {
      // Only check non-sky neighbors. Sky pixels can be near 1.0 even
      // when the current pixel is non-sky (legitimate occlusion of
      // sky behind near geometry), and the AABB clamp handles those.
      let prevDepthHyperbolic = resolveHyperbolicDepth(prevDepthRaw);
      let prevNdc = vec3<f32>(prevUV * 2.0 - 1.0, prevDepthHyperbolic);
      let prevNdcWebGPU = vec3<f32>(prevNdc.x, -prevNdc.y, prevNdc.z);
      let prevClipFromDepth = params.inverseCurrentVpRte * vec4<f32>(prevNdcWebGPU, 1.0);
      let prevEyePosFromDepth = prevClipFromDepth.xyz / prevClipFromDepth.w;
      // Both `prevEyePosFromDepth` (reconstructed from the current depth buffer
      // through `inverseCurrentVpRte`) and `eyePosCurr` live in the current
      // camera's eye-relative frame. Comparing them in the same coordinate
      // frame avoids false disocclusion under forward/backward camera motion,
      // while allowing tangent-plane variation proportional to lateral offset.
      let lateralSpan = length(prevEyePosFromDepth.xy - eyePosCurr.xy);
      let depthDelta = abs(length(prevEyePosFromDepth) - length(eyePosCurr));
      let disocclusionThreshold = abs(eyePosCurr.z) * 0.01 + lateralSpan * 2.0;
      if (depthDelta > max(disocclusionThreshold, 1.0)) {
        return uv;
      }

      // G-buffer normal divergence check, the final disocclusion gate: compare
      // the eye-space normal at the current pixel against the normal at
      // `prevUV`. Diverging by more than about 30 degrees, `1 - dot > 0.13`,
      // means the reprojected sample came from a different surface
      // orientation, so it is disoccluded. This catches silhouette pixels
      // where the depth gap is small but the surface tilt differs, such as a
      // wall meeting a floor.
      //
      // Sentinel-aware: skipped when either normal is the load-op-clear
      // sentinel, a length below 0.1, emitted by non-emitting pipelines such
      // as sky, billboards, labels and lines. The motion and depth gates
      // handle those pixels.
      let nCenter = textureSampleLevel(
        gBufferNormalTex, linearSampler, uv, 0.0,
      ).xyz;
      let nPrev = textureSampleLevel(
        gBufferNormalTex, linearSampler, prevUV, 0.0,
      ).xyz;
      if (length(nCenter) >= 0.1 && length(nPrev) >= 0.1) {
        let div = 1.0 - dot(normalize(nCenter), normalize(nPrev));
        // Threshold ~0.13 corresponds to ~30°. Empirically catches
        // silhouettes without false-positiving on smooth shading
        // gradients (e.g. terrain slopes where normals change
        // continuously but the surface IS continuous).
        if (div > 0.13) {
          return uv;
        }
      }
    }
  }

  return prevUV;
}

// Computes a normalized [0, 1] reactive mask that raises current-frame weight
// on mirror/low-roughness specular reflections (water, glass), translucent
// overlays/clouds, and high-frequency local contrast spikes.
fn computeReactiveWeight(
  uv: vec2<f32>,
  currentSampleRGBA: vec4<f32>,
  aabb: ColorAABB,
) -> f32 {
  var reactive: f32 = 0.0;
  let gbuf = textureSampleLevel(gBufferNormalTex, linearSampler, uv, 0.0);
  if (length(gbuf.xyz) >= 0.1) {
    let specularMask = 1.0 - smoothstep(0.04, 0.25, clamp(gbuf.a, 0.0, 1.0));
    reactive = max(reactive, specularMask * 0.7);
  }
  let translucentMask = 1.0 - smoothstep(0.85, 0.99, clamp(currentSampleRGBA.a, 0.0, 1.0));
  reactive = max(reactive, translucentMask * 0.8);
  let lumaSpan = rgbToLuminance(max(aabb.cMax - aabb.cMin, vec3<f32>(0.0)));
  let contrastMask = clamp((lumaSpan - 0.18) * 1.5, 0.0, 0.6);
  return clamp(max(reactive, contrastMask), 0.0, 1.0);
}

// Main resolve

@fragment
fn fragmentMain(@builtin(position) fragCoord: vec4<f32>) -> @location(0) vec4<f32> {
  let texSize = params.texelSize;
  let uv = fragCoord.xy * texSize;

  // Unjitter the UV to sample the current frame at the pixel center.
  let unjitteredUV = uv - params.jitterOffset;

  // Sample current frame color (jittered render, but we unjitter the UV).
  let currentSampleRGBA = textureSampleLevel(currentColor, linearSampler, unjitteredUV, 0.0);

  // Depth-based reprojection via RTE math. Falls back to identity UV on
  // invalid/disoccluded/sky pixels.
  let historyUV = reprojectUV(unjitteredUV);

  // Sample history buffer at the reprojected UV.
  let historySample = textureSampleLevel(historyColor, linearSampler, historyUV, 0.0).rgb;

  // Neighborhood clamp: prevent ghosting from disoccluded regions.
  let aabb = computeNeighborhoodAABB(unjitteredUV, texSize);
  let clampedHistory = clampToAABB(tonemapWeight(historySample), aabb);

  let reactiveWeight = computeReactiveWeight(unjitteredUV, currentSampleRGBA, aabb);
  let effectiveBlend = clamp(
    params.blendWeight + reactiveWeight * clamp(params.reactiveStrength, 0.0, 1.0),
    params.blendWeight,
    0.85,
  );

  // Blend in tonemapped space, then inverse-tonemap.
  let blended = mix(clampedHistory, tonemapWeight(currentSampleRGBA.rgb), effectiveBlend);
  let result = inverseTonemapWeight(blended);

  return vec4<f32>(result, currentSampleRGBA.a);
}

// Fullscreen vertex shader (shared with other post-process effects)

@vertex
fn vertexMain(@builtin(vertex_index) vertexIndex: u32) -> @builtin(position) vec4<f32> {
  // Fullscreen triangle covering [-1, -1] to [3, 3] (oversize triangle trick).
  let x = f32(i32(vertexIndex) / 2) * 4.0 - 1.0;
  let y = f32(i32(vertexIndex) % 2) * 4.0 - 1.0;
  return vec4<f32>(x, y, 0.0, 1.0);
}
