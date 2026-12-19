// Screen-Space Reflections (SSR) — WebGPU Post-Process
//
// Ray-marches in screen space to find reflected color from the depth buffer.
// Uses hierarchical tracing with binary refinement for performance.
//
// Bind group 0:
//   binding 0: color texture (previous frame or current)
//   binding 1: depth texture
//   binding 2: normal texture (eye-space normals from G-buffer or reconstructed)
//   binding 3: sampler
//   binding 4: SSR uniforms
//
// Algorithm:
//   1. Reconstruct view-space position from depth
//   2. Reflect the view direction around the surface normal
//   3. March the reflected ray through screen space (linear steps)
//   4. Binary-refine when a depth intersection is found
//   5. Fade at screen edges and based on Fresnel
//
// Reference: Efficient GPU Screen-Space Ray Tracing (Morgan McGuire, JCGT 2014)

//>>ifdef SHADER_F16
enable f16;
//>>endif

struct SSRUniforms {
  // Projection matrix for view→clip transform
  projection: mat4x4<f32>,
  // Inverse projection for clip→view
  inverseProjection: mat4x4<f32>,
  // Screen resolution: x=width, y=height, z=1/width, w=1/height
  resolution: vec4<f32>,
  // x=maxDistance, y=thickness, z=maxSteps, w=stride
  params: vec4<f32>,
  // x=fadeScreenEdge, y=fadeDistance (>=0) or -(1+framePhase) for reflection-only half-res mode,
  // z=reflectionStrength, w=fresnelPower
  params2: vec4<f32>,
  // .x flags whether `normalTex` carries valid eye-space normals or is the
  // placeholder. Below 0.5 the fragment stage computes normals from depth
  // derivatives instead of sampling the texture — a rough approximation, but
  // visually correct on reflective surfaces, where the placeholder instead
  // yields all-vertical noise.
  // .y is logActive: above 0.5 the sampled depth is log-encoded and must be
  // reversed before the unproject. .z and .w are the log-encode frustum near
  // and far. All zero keeps the hyperbolic path.
  flags: vec4<f32>,
};

@group(0) @binding(0) var colorTex: texture_2d<f32>;
@group(0) @binding(1) var depthTex: texture_2d<f32>;
@group(0) @binding(2) var normalTex: texture_2d<f32>;
@group(0) @binding(3) var texSampler: sampler;
@group(0) @binding(4) var<uniform> ssr: SSRUniforms;

struct VertexOutput {
  @builtin(position) position: vec4<f32>,
  @location(0) uv: vec2<f32>,
};

// Clip-space corner of the full-screen triangle for vertex 0, 1 or 2:
// (-1,-1), (3,-1), (-1,3). Its hypotenuse x + y = 2 passes through the NDC
// corner (1,1), so the one triangle covers all of [-1,1] x [-1,1]. Corners
// at +-1 alone, (-1,-1), (1,-1), (-1,1), would cover only the half below the
// diagonal x + y = 0. The index arrives as f32 and is matched with `select`
// so the law stays pure arithmetic.
fn ssrFullScreenCorner(vertexIndex: f32) -> vec2<f32> {
  return vec2<f32>(
    select(-1.0, 3.0, vertexIndex == 1.0),
    select(-1.0, 3.0, vertexIndex == 2.0)
  );
}

// NDC xy to the screen UV the color and depth textures are sampled with. UV
// y grows downward (row 0 is the top of the target) while NDC y grows upward,
// hence the flip. `ssrUVToNdc` is its exact inverse; the vertex stage and
// `projectToScreen` both go through this one map, so every UV in the pass is
// in the same frame.
fn ssrNdcToUV(ndc: vec2<f32>) -> vec2<f32> {
  return vec2<f32>(ndc.x * 0.5 + 0.5, 1.0 - (ndc.y * 0.5 + 0.5));
}

fn ssrUVToNdc(uv: vec2<f32>) -> vec2<f32> {
  return vec2<f32>(uv.x * 2.0 - 1.0, 1.0 - uv.y * 2.0);
}

// Full-screen triangle (3 vertices, no vertex buffer needed)
@vertex
fn vertexMain(@builtin(vertex_index) vertexIndex: u32) -> VertexOutput {
  var out: VertexOutput;
  let corner = ssrFullScreenCorner(f32(vertexIndex));
  out.position = vec4<f32>(corner, 0.0, 1.0);
  out.uv = ssrNdcToUV(corner);
  return out;
}

// Canonical csm_postDepth supplies logDepthReverse.
//>>include "chunks/functions/csm_postDepth"

// The sampled depth as hyperbolic NDC z. The shared depth texture is
// log-encoded by default (renderer-wide log depth), so it is reversed before
// unprojecting. WebGPUSSREffect packs the flag only when the master switch
// and useLogDepth are on AND a valid encode frustum is stashed; flags.y < 0.5
// passes the depth through unchanged, the hyperbolic path.
fn ssrNdcDepth(depth: f32) -> f32 {
  if (ssr.flags.y > 0.5 && ssr.flags.y < 1.5) {
    return logDepthReverse(depth, ssr.flags.z, ssr.flags.w);
  }
  return depth;
}

// Reconstruct view-space position from depth and UV. Under renderer-wide log
// depth (`flags.y == 1`, `near = 0.1, far = 1e10`), converting `eyeDist` back
// through hyperbolic `ndcZ = 1 - near/eyeDist` and multiplying by
// `inverseProjection` loses ~13 bits of mantissa at 400..700 m due to
// `10 - 10 * ndcZ` cancellation. Instead, decode `eyeDist` directly from the
// log depth and intersect a well-conditioned mid-frustum unprojected view ray
// (`ndcZ = 0.5`) at `view.z = -eyeDist`. Gated on `ndcZ != depth` from
// `ssrNdcDepth` so `ssrNdcDepth` remains the single log-depth authority.
fn reconstructViewPosition(uv: vec2<f32>, depth: f32) -> vec3<f32> {
  let ndcXY = ssrUVToNdc(uv);
  let ndcZ = ssrNdcDepth(depth);
  let logNear = ssr.flags.z;
  let logFar = ssr.flags.w;
  let log2Range = log2(max(logFar - logNear, 0.0) + 1.0);
  let eyeDist = max(exp2(depth * log2Range) - 1.0 + logNear, max(logNear, 1.0e-5));
  let pRef = ssr.inverseProjection * vec4<f32>(ndcXY, 0.5, 1.0);
  let vRef = pRef.xyz / pRef.w;
  let logView = vRef * (-eyeDist / min(vRef.z, -1.0e-6));
  let ndc = vec4<f32>(ndcXY, ndcZ, 1.0);
  let viewPos = ssr.inverseProjection * ndc;
  let hypView = viewPos.xyz / viewPos.w;
  let useDirectLog = (ndcZ != depth) && (logFar > logNear);
  return select(hypView, logView, useDirectLog);
}

// Fast scalar view-space Z reconstruction for SSR ray-march, bisection, and
// bilateral depth taps (avoids 2x mat4x4*vec4 and per-step log2() overhead).
fn reconstructViewZ(depth: f32, log2Range: f32, useDirectLog: bool) -> f32 {
  if (useDirectLog) {
    let logNear = ssr.flags.z;
    return -max(exp2(depth * log2Range) - 1.0 + logNear, max(logNear, 1.0e-5));
  }
  let c2 = ssr.inverseProjection[2];
  let c3 = ssr.inverseProjection[3];
  return (c2.z * depth + c3.z) / (c2.w * depth + c3.w);
}

// Project view-space position to screen UV + depth
fn projectToScreen(viewPos: vec3<f32>) -> vec3<f32> {
  let clipPos = ssr.projection * vec4<f32>(viewPos, 1.0);
  if (clipPos.w <= 1.0e-6) {
    return vec3<f32>(-1.0, -1.0, -1.0);
  }
  return vec3<f32>(ssrNdcToUV(clipPos.xy / clipPos.w), clipPos.z / clipPos.w);
}

// One step of the hit refinement's bisection. `diff` is the ray-minus-scene
// depth difference at `pos`; `hitDiff` is the one at the march step that
// detected the hit. While `pos` is on the hit's side of the depth crossing the
// crossing lies behind it, so the walk steps back by `halfStep`; once it is on
// the other side it steps forward. Repeating this with `halfStep` halved each
// time keeps the crossing within the last step taken.
fn ssrBisectStep(
  pos: vec3<f32>,
  halfStep: vec3<f32>,
  diff: f32,
  hitDiff: f32,
) -> vec3<f32> {
  return select(pos + halfStep, pos - halfStep, (diff > 0.0) == (hitDiff > 0.0));
}

// Screen-edge fade: attenuate reflections near viewport borders
fn screenEdgeFade(uv: vec2<f32>) -> f32 {
  let fadeWidth = ssr.params2.x; // default 0.1
  let edgeDist = min(
    min(uv.x, 1.0 - uv.x),
    min(uv.y, 1.0 - uv.y)
  );
  return smoothstep(0.0, fadeWidth, edgeDist);
}

// Fresnel factor for reflection strength (physical Schlick F0 floor + grazing ramp).
// Defaults to 0.18 for backward compatibility; callers may pack an explicit water/
// dielectric F0 via `scene.ssrFresnelF0` encoded as `flags.x = 2.0 + F0`.
fn fresnelFade(NdotV: f32) -> f32 {
  let power = ssr.params2.w; // default 5.0
  let f0: f32 = select(0.18, clamp(ssr.flags.x - 2.0, 0.0, 0.99), ssr.flags.x >= 1.5);
  return f0 + (1.0 - f0) * pow(1.0 - clamp(NdotV, 0.0, 1.0), power);
}

fn loadDepthUv(uv: vec2<f32>) -> f32 {
  let dims = textureDimensions(depthTex);
  let maxCoord = vec2<i32>(max(dims, vec2<u32>(1u))) - vec2<i32>(1);
  let coord = clamp(vec2<i32>(uv * vec2<f32>(dims)), vec2<i32>(0), maxCoord);
  return textureLoad(depthTex, coord, 0).r;
}

fn isSsrSkyDepth(d: f32) -> bool {
  return select(d >= 0.999 || d <= 1.0e-5, d <= 0.0, ssr.flags.y > 1.5);
}

fn evaluateSsrBeckmannNormal(
  pixelCoord: vec2<f32>,
  normal: vec3<f32>,
  viewDir: vec3<f32>,
  roughness: f32,
  framePhase: f32,
) -> vec3<f32> {
  if (roughness <= 0.02) {
    return normal;
  }
  let jitteredCoord = pixelCoord + vec2<f32>(framePhase * 5.588238, framePhase * 3.171573);
  let u1 = fract(0.5 + jitteredCoord.x * 0.75487766 + jitteredCoord.y * 0.56984029);
  let u2 = fract(0.5 + jitteredCoord.x * 0.56984029 + jitteredCoord.y * 0.75487766);
  let alpha = clamp(roughness * roughness, 0.0004, 0.36);
  let phi = u1 * 6.2831853;
  let r = alpha * 0.18 * sqrt(max(-log(max(1.0 - u2 * 0.85, 1.0e-4)), 0.0));
  let upRef = select(vec3<f32>(0.0, 1.0, 0.0), vec3<f32>(1.0, 0.0, 0.0), abs(normal.y) > 0.9);
  let tangent = normalize(cross(upRef, normal));
  let bitangent = cross(normal, tangent);
  let microN = normalize(normal + tangent * (cos(phi) * r) + bitangent * (sin(phi) * r));
  return select(normal, microN, dot(-viewDir, microN) > 0.02);
}

fn sampleSsrGrazingSafeBilateral(
  hitUV: vec2<f32>,
  centerEyeDist: f32,
  roughness: f32,
  NdotV: f32,
  log2Range: f32,
  useDirectLog: bool,
) -> vec3<f32> {
  let centerColor = textureSampleLevel(colorTex, texSampler, hitUV, 0.0).rgb;
  let graze = clamp(1.0 - NdotV, 0.0, 1.0);
  if (roughness <= 0.005 && graze <= 0.15) {
    return centerColor;
  }
  let lowRoughCrisp = smoothstep(0.02, 0.14, roughness);
  let baseRadiusX = clamp(0.32 + roughness * 1.4, 0.32, 0.95);
  let baseRadiusY = clamp(
    mix(0.28, 0.62, lowRoughCrisp) +
      graze * graze * mix(0.45, 1.05, lowRoughCrisp) +
      roughness * 2.0,
    0.28,
    1.55,
  );
  let refDepth = max(centerEyeDist, 1.0e-3);
  // Karis/Reinhard tone-weighted luma suppresses rgba16float HDR fireflies
  // while remaining transparent for SDR inputs (cLumaRaw << 1 -> karisW ~= 1).
  let cLumaRaw = max(dot(centerColor, vec3<f32>(0.2126, 0.7152, 0.0722)), 0.0);
  let cLumaTm = cLumaRaw / (1.0 + cLumaRaw);
  let centerKarisW = 1.0 / (1.0 + cLumaRaw);
  var sumColor = centerColor * centerKarisW;
  var sumWeight: f32 = centerKarisW;
  let offsets = array<vec2<f32>, 4>(
    vec2<f32>(1.0, 0.0),
    vec2<f32>(-1.0, 0.0),
    vec2<f32>(0.0, 1.0),
    vec2<f32>(0.0, -1.0),
  );
  // Crisp capillary-safe bilateral A-Trous filter: keeps harbor water reflections
  // sharp (<= 1.55 px vertical footprint, single 1x pass on low-roughness water)
  // so wave normals shatter reflections into crisp horizontal sparkling ribbons.
  let maxLevels: i32 = select(2, 1, roughness < 0.12);
  for (var level: i32 = 0; level < maxLevels; level++) {
    let levelMult = select(1.0, 2.0, level == 1);
    let stepUV = ssr.resolution.zw * vec2<f32>(baseRadiusX * levelMult, baseRadiusY * levelMult);
    let kernelWeight = select(0.65, 0.35, level == 1);
    for (var k: i32 = 0; k < 4; k++) {
      let suv = clamp(hitUV + offsets[k] * stepUV, vec2<f32>(0.001), vec2<f32>(0.999));
      let sd = loadDepthUv(suv);
      if (!isSsrSkyDepth(sd)) {
        let sEyeDist = abs(reconstructViewZ(sd, log2Range, useDirectLog));
        let sColor = textureSampleLevel(colorTex, texSampler, suv, 0.0).rgb;
        let sLumaRaw = max(dot(sColor, vec3<f32>(0.2126, 0.7152, 0.0722)), 0.0);
        let sLumaTm = sLumaRaw / (1.0 + sLumaRaw);
        let dLuma = abs(sLumaTm - cLumaTm);
        let karisW = 1.0 / (1.0 + sLumaRaw);
        let wDepth = exp(-9.0 * abs(centerEyeDist - sEyeDist) / refDepth);
        let wColor = exp(-3.5 * dLuma);
        let waterlineGuard = select(1.0, 0.25, offsets[k].y > 0.0 && sEyeDist < centerEyeDist * 0.985);
        let w = kernelWeight * wDepth * wColor * waterlineGuard * karisW;
        sumColor += sColor * w;
        sumWeight += w;
      }
    }
  }
  return sumColor / max(sumWeight, 1.0e-4);
}

// 2-stage hybrid contact-first ray march with binary refinement (`Eomer-P0-1`, `P0-2`, `P1-6`)
fn traceRay(
  origin: vec3<f32>,
  direction: vec3<f32>,
  normal: vec3<f32>,
  roughness: f32,
  pixelCoord: vec2<f32>,
  originUV: vec2<f32>,
  NdotV: f32,
  framePhase: f32,
  log2Range: f32,
  useDirectLog: bool,
) -> vec4<f32> {
  let maxDist = ssr.params.x;       // default 200.0
  let thickness = ssr.params.y;     // default 0.5
  let maxSteps = i32(ssr.params.z); // default 96
  let stride = ssr.params.w;        // default 2.0

  // Scale effective reach with eye depth so distant horizontal water can still
  // reach reflectors beyond 200 m while keeping Scene.ssrMaxDistance linear.
  let rangeScale = clamp(abs(origin.z) / 140.0, 1.0, 3.5);
  let effectiveMaxDist = maxDist * rangeScale;
  if (effectiveMaxDist <= 0.0 || maxSteps <= 0 || stride <= 0.0) {
    return vec4<f32>(0.0);
  }

  // Bias slightly off-surface along normal to prevent 1-texel self-intersection.
  let surfaceBias = max(0.05, abs(origin.z) * 0.001);
  var rayPos = origin + normal * surfaceBias;
  var traveled: f32 = 0.0;

  var hitUV = vec2<f32>(0.0);
  var hitEyeDist: f32 = 0.0;
  var hit = false;

  // Stage 1 (Contact Pass): tight near-contact steps lock piers & building bases
  // onto their reflections with zero gap; Stage 2 spans the remaining reach.
  let contactSteps = min(16, maxSteps / 4);
  let farSteps = max(maxSteps - contactSteps, 1);
  let contactMaxDist = min(effectiveMaxDist * 0.08, 48.0);
  let contactMeanStep = contactMaxDist / f32(max(contactSteps, 1));
  let farMeanStep = max(stride * rangeScale, max(effectiveMaxDist - contactMaxDist, 1.0) / f32(farSteps));
  let contactDenom = f32(max(contactSteps - 1, 1));
  let farDenom = f32(max(farSteps - 1, 1));
  let jitterCoord = pixelCoord + vec2<f32>(framePhase * 5.588238, framePhase * 3.171573);
  let ignJitter = 0.15 + 0.70 * fract(52.9829189 * fract(0.06711056 * jitterCoord.x + 0.00583715 * jitterCoord.y));
  let selfHitTol = 1.5 * max(ssr.resolution.z, ssr.resolution.w);

  for (var i: i32 = 0; i < maxSteps; i++) {
    let inContact = i < contactSteps;
    var curStepLen: f32;
    if (inContact) {
      let tc = f32(i) / contactDenom;
      curStepLen = contactMeanStep * (0.35 + 1.30 * tc);
    } else {
      let tf = f32(i - contactSteps) / farDenom;
      curStepLen = farMeanStep * (0.30 + 1.40 * tf);
    }
    let stepScale = select(1.0, ignJitter, i == 0);
    let appliedStepLen = curStepLen * stepScale;
    let prevPos = rayPos;
    rayPos += direction * appliedStepLen;
    let curStep = rayPos - prevPos;
    traveled += appliedStepLen;

    // Check max distance and guard against crossing behind the camera plane (w <= 0)
    if (traveled > effectiveMaxDist || rayPos.z >= -1.0e-3) { break; }

    let effectiveThickness = select(
      max(thickness, curStepLen * 1.85),
      max(thickness * 0.6, curStepLen * 1.45),
      inContact,
    );
    let screenCoord = projectToScreen(rayPos);
    let uv = screenCoord.xy;

    // Out of screen bounds
    if (uv.x < 0.0 || uv.x > 1.0 || uv.y < 0.0 || uv.y > 1.0) { break; }
    if (i == 0 && length(uv - originUV) <= selfHitTol) { continue; }

    let sampleDepth = loadDepthUv(uv);
    if (isSsrSkyDepth(sampleDepth)) { continue; }
    let sampleViewZ = reconstructViewZ(sampleDepth, log2Range, useDirectLog);

    // In right-handed eye space (-Z forward), a ray that has crossed behind
    // the sampled surface satisfies rayPos.z < sampleViewZ, i.e., positive
    // penetration `sampleViewZ - rayPos.z`.
    let depthDiff = sampleViewZ - rayPos.z;

    // Hit: ray is behind the surface within effectiveThickness
    if (depthDiff > 0.0 && depthDiff < effectiveThickness) {
      hitUV = uv;
      hitEyeDist = abs(sampleViewZ);
      hit = true;

      // Binary refinement: three depth samples steer four bisection steps starting
      // from half of this iteration's `curStep` vector (1/16 step precision).
      var refinedPos = rayPos;
      var refinedStep = curStep * 0.5;
      var refinedDiff = depthDiff;
      for (var r: i32 = 0; r < 3; r++) {
        refinedPos = ssrBisectStep(refinedPos, refinedStep, refinedDiff, depthDiff);
        refinedStep *= 0.5;
        if (refinedPos.z >= -1.0e-3) {
          refinedDiff = -1.0;
          continue;
        }

        let rScreen = projectToScreen(refinedPos);
        if (
          rScreen.x >= 0.0 && rScreen.x <= 1.0 &&
          rScreen.y >= 0.0 && rScreen.y <= 1.0
        ) {
          let rDepth = loadDepthUv(rScreen.xy);
          if (!isSsrSkyDepth(rDepth)) {
            let rViewZ = reconstructViewZ(rDepth, log2Range, useDirectLog);
            refinedDiff = rViewZ - refinedPos.z;
            hitEyeDist = abs(rViewZ);
          } else {
            refinedDiff = -1.0;
          }
        } else {
          refinedDiff = -1.0;
        }
      }
      refinedPos = ssrBisectStep(refinedPos, refinedStep, refinedDiff, depthDiff);
      if (refinedPos.z < -1.0e-3) {
        hitUV = clamp(projectToScreen(refinedPos).xy, vec2<f32>(0.0), vec2<f32>(1.0));
      }
      break;
    }
  }

  if (!hit) { return vec4<f32>(0.0); }

  let reflectedColor = sampleSsrGrazingSafeBilateral(
    hitUV, hitEyeDist, roughness, NdotV, log2Range, useDirectLog,
  );
  let edgeFade = screenEdgeFade(hitUV);
  let distFade = 1.0 - smoothstep(effectiveMaxDist * 0.7, effectiveMaxDist, traveled);

  return vec4<f32>(reflectedColor, edgeFade * distFade);
}

@fragment
fn fragmentMain(input: VertexOutput) -> @location(0) vec4<f32> {
  let uv = input.uv;
  let reflectionOnly = ssr.params2.y < -0.5;
  let framePhase = select(0.0, -(ssr.params2.y + 1.0), reflectionOnly);
  var originalColor = vec3<f32>(0.0);
  if (!reflectionOnly) {
    originalColor = textureSampleLevel(colorTex, texSampler, uv, 0.0).rgb;
  }
  let missOutput = select(vec4<f32>(originalColor, 1.0), vec4<f32>(0.0), reflectionOnly);

  let depth = loadDepthUv(uv);

  // Sky (depth == 1.0 or 0.0 depending on reversed-Z) — no reflection
  let isSky = select(
    depth >= 0.999 || depth <= 0.001,
    depth <= 0.0,
    ssr.flags.y > 1.5,
  );
  if (isSky) {
    return missOutput;
  }

  let viewPos = reconstructViewPosition(uv, depth);

  // When the host hasn't bound a real normal G-buffer (`flags.x < 0.5`),
  // reconstruct the surface normal from neighbor-pixel view positions. This
  // is a coarse approximation but produces visually plausible reflections on
  // horizontal/vertical surfaces. Binding a real normal G-buffer would
  // replace this reconstruction outright; none is produced yet.
  var normal: vec3<f32>;
  var roughness: f32 = 0.0;
  if (ssr.flags.x < 0.5) {
    let invRes = ssr.resolution.zw;
    let uvDxPos = uv + vec2<f32>(invRes.x, 0.0);
    let depthDxPos = loadDepthUv(uvDxPos);
    var dPosDx: vec3<f32>;
    if (!isSsrSkyDepth(depthDxPos)) {
      dPosDx = reconstructViewPosition(uvDxPos, depthDxPos) - viewPos;
    } else {
      let uvDxNeg = uv - vec2<f32>(invRes.x, 0.0);
      let depthDxNeg = loadDepthUv(uvDxNeg);
      if (isSsrSkyDepth(depthDxNeg)) {
        return missOutput;
      }
      dPosDx = viewPos - reconstructViewPosition(uvDxNeg, depthDxNeg);
    }
    let uvDyPos = uv + vec2<f32>(0.0, invRes.y);
    let depthDyPos = loadDepthUv(uvDyPos);
    var dPosDy: vec3<f32>;
    if (!isSsrSkyDepth(depthDyPos)) {
      dPosDy = reconstructViewPosition(uvDyPos, depthDyPos) - viewPos;
    } else {
      let uvDyNeg = uv - vec2<f32>(0.0, invRes.y);
      let depthDyNeg = loadDepthUv(uvDyNeg);
      if (isSsrSkyDepth(depthDyNeg)) {
        return missOutput;
      }
      dPosDy = viewPos - reconstructViewPosition(uvDyNeg, depthDyNeg);
    }
    let n = cross(dPosDy, dPosDx);
    let nLenSq = dot(n, n);
    if (nLenSq < 1.0e-8) {
      return missOutput;
    }
    normal = n * inverseSqrt(nLenSq);
  } else {
    // Read the eye-space normal directly from the G-buffer. It is rgba16float
    // written by `GBufferNormalsFromDepth.wgsl` with normals already in the
    // signed [-1, 1] range, so no `* 2 - 1` decode is needed. Applying one —
    // as if the packing were UNORM — silently halves every component and
    // offsets it by -1, producing wrong-direction reflections on any surface
    // whose normal is not near (0.5, 0.5, 0.5) in encoded space.
    //
    // Sentinel check: the producer emits (0,0,0,*) for sky, depth-clear and
    // high-gradient pixels. Those are skipped — no useful normal to reflect.
    let normalRoughness = textureSampleLevel(normalTex, texSampler, uv, 0.0);
    let normalSample = normalRoughness.xyz;
    let normalLen = length(normalSample);
    if (normalLen < 0.1) {
      return missOutput;
    }
    normal = normalSample / normalLen;
    // Read roughness from the G-buffer's `.w` channel plus Toksvig shortening
    // variance from half-res bilinear normal filtering on choppy water.
    let toksvigRough = clamp((1.0 - min(normalLen, 1.0)) * 2.0, 0.0, 0.45);
    roughness = clamp(normalRoughness.w + toksvigRough, 0.0, 1.0);
    if (roughness > 0.6) {
      return missOutput;
    }
  }
  let viewDir = normalize(viewPos);
  let NdotV = abs(dot(normal, -viewDir));

  // Reflect the view direction around the Beckmann micro-roughness facet normal
  let microNormal = evaluateSsrBeckmannNormal(input.position.xy, normal, viewDir, roughness, framePhase);
  let reflectDir = reflect(viewDir, microNormal);

  // Skip rays pointing beneath the surface or strongly back toward the camera
  // (keeps steep downward lookdowns up to reflectDir.z <= 0.60 intact).
  if (dot(reflectDir, normal) <= 0.0 || reflectDir.z > 0.60) {
    return missOutput;
  }

  // Trace the reflected ray (hoist log-depth scalars once per fragment)
  let log2Range = log2(max(ssr.flags.w - ssr.flags.z, 0.0) + 1.0);
  let useDirectLog = (ssrNdcDepth(depth) != depth) && (ssr.flags.w > ssr.flags.z);
  let result = traceRay(
    viewPos, reflectDir, normal, roughness, input.position.xy, uv, NdotV, framePhase,
    log2Range, useDirectLog,
  );

  // Combine with the Fresnel-weighted reflection strength and the roughness
  // attenuation. Roughness comes from the G-buffer when `flags.x > 0.5`, and
  // falls back to 0.0, a mirror, on the depth-fallback path, where there is
  // no roughness signal.
  let reflectionStrength = ssr.params2.z; // default 0.5
  let fresnel = fresnelFade(NdotV);
  // Smooth → 1.0 reflectance contribution; rough → fades toward 0.
  // We already early-returned for roughness > 0.6 above, so the
  // roughness here is in [0, 0.6]. Map linearly to a [1, 0] attenuator
  // so mid-roughness surfaces still contribute reduced SSR.
  let roughnessAttenuation = 1.0 - smoothstep(0.12, 0.60, roughness);
  let viewZFade = 1.0 - smoothstep(0.25, 0.60, reflectDir.z);
  let blendFactor = clamp(result.a * fresnel * reflectionStrength * roughnessAttenuation * viewZFade, 0.0, 1.0);

//>>ifdef SHADER_F16
  let f16Max = vec3<f32>(65000.0);
  let hitClamped = clamp(result.rgb, vec3<f32>(0.0), f16Max);
  if (reflectionOnly) {
    return vec4<f32>(vec3<f32>(vec3<f16>(hitClamped)), blendFactor);
  }
  let orig16 = vec3<f16>(clamp(originalColor, vec3<f32>(0.0), f16Max));
  let hit16 = vec3<f16>(hitClamped);
  let finalColor = mix(orig16, hit16, f16(blendFactor));
  return vec4<f32>(vec3<f32>(finalColor), 1.0);
//>>else
  if (reflectionOnly) {
    return vec4<f32>(result.rgb, blendFactor);
  }
  let finalColor = mix(originalColor, result.rgb, blendFactor);
  return vec4<f32>(finalColor, 1.0);
//>>endif
}
