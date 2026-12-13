// AmbientOcclusionGenerate — Screen-space ambient occlusion (HBAO variant).
// Samples depth buffer in a hemisphere around each pixel to estimate occlusion.
// Based on the CesiumJS GLSL SSAO which uses horizon-based sampling with
// a random rotation per pixel to reduce banding.
//
// When `frustum.w > 0.5` — the `useGBufferNormal` flag the JS side sets while
// `scene.deferredLighting === true` — the shader reads the surface normal
// from the G-buffer at `@binding(4)` rather than reconstructing it from depth
// by central differences. That gives clean normals at silhouette edges, where
// the central-difference path inherits the producer's depth-discontinuity
// ring; drops a five-depth-sample reconstruction per fragment that duplicates
// what the G-buffer producer already did centrally; and keeps the normal
// consistent across every consumer, since SSR and clustered lighting read the
// same G-buffer. With the flag at 0, the default, the depth-reconstruction
// path runs and non-deferred scenes are unchanged.

//>>ifdef SHADER_F16
enable f16;
//>>endif

struct VertexOutput {
  @builtin(position) position: vec4<f32>,
  @location(0) uv: vec2<f32>,
};

struct SSAOUniforms {
  // x = intensity, y = bias, z = lengthCap, w = stepCount
  params0: vec4<f32>,
  // x = directionCount, y = 1/width, z = 1/height, w = randomTexSize
  params1: vec4<f32>,
  // x = near, y = far, z = logActive, w = useGBufferNormal flag (1.0 → on)
  frustum: vec4<f32>,
  // x = full-sample-pattern landing switch; yzw = padding
  _pad: vec4<f32>,
};

@group(0) @binding(0) var depthTexture: texture_2d<f32>;
@group(0) @binding(1) var randomTexture: texture_2d<f32>;
@group(0) @binding(2) var texSampler: sampler;
@group(0) @binding(3) var<uniform> uniforms: SSAOUniforms;
// The G-buffer normal+roughness texture is always bound
// (a 1×1 placeholder when the producer is off) so the bind-group
// layout stays stable across the flag's two states.
@group(0) @binding(4) var gBufferNormalTexture: texture_2d<f32>;

//>>include "chunks/functions/csm_postDepth"
//>>include "chunks/functions/csm_loadDepthUv"

// Reconstructs inverse projection from viewport to simplified reconstruction
// For WebGPU, we pass frustum params directly
fn readDepth(uv: vec2<f32>) -> f32 {
  // Unfiltered integer texel fetch via `textureLoad` decouples `depthTexture`
  // (`unfilterable-float`: 1x depth-only aspect or MSAA `r32float` resolve)
  // from the shared filtering `texSampler` and validates inside non-uniform
  // control flow.
  let raw = loadDepthUv(uv);
  let near = uniforms.frustum.x;
  let far = uniforms.frustum.y;
  if (uniforms.frustum.z > 1.5) {
    if (raw <= 0.0) {
      return far;
    }
    return (near * far) / max(near + raw * (far - near), 1e-12);
  }
  var d = raw;
  if (uniforms.frustum.z > 0.5) {
    d = logDepthReverse(raw, near, far);
  }
  return near * far / (far - d * (far - near));
}

fn pixelToEye(screenCoord: vec2<f32>) -> vec3<f32> {
  let uv = screenCoord * vec2<f32>(uniforms.params1.y, uniforms.params1.z);
  let depth = readDepth(uv);
  let xy = 2.0 * uv - vec2<f32>(1.0);
  // Simplified eye-space reconstruction
  return vec3<f32>(xy * depth, -depth);
}

fn getNormal(posEC: vec3<f32>, coord: vec2<f32>) -> vec3<f32> {
  // Phase 8a Slice 4 fast-path: read from G-buffer when available.
  // `frustum.w > 0.5` means the JS-side has bound a real G-buffer view
  // (the producer compute pass populated it this frame). The
  // producer's silhouette-aware reconstruction (Slice 3) produces
  // cleaner normals than the depth-only central-difference fallback
  // below, especially at object edges.
  //
  // The G-buffer .xyz is eye-space normal; .w is roughness (unused
  // here — AO doesn't care about roughness). The producer emits a
  // (0,0,0,1) sentinel for sky/discontinuity pixels; we fall back to
  // depth reconstruction at those.
  if (uniforms.frustum.w > 0.5) {
    let texelSize = vec2<f32>(uniforms.params1.y, uniforms.params1.z);
    let uv = coord * texelSize;
    let nSample = textureSampleLevel(
      gBufferNormalTexture, texSampler, uv, 0.0,
    );
    // Sentinel check: producer emits (0,0,0,*) for sky/depth-clear and
    // for high-gradient samples it couldn't safely reconstruct. Fall
    // back to depth reconstruction in those cases — they're rare and
    // the SSAO doesn't sample many of them.
    let lenSq = dot(nSample.xyz, nSample.xyz);
    if (lenSq > 0.01) {
      return normalize(nSample.xyz);
    }
  }

  // Depth-reconstruction fallback (original path). Used when the
  // G-buffer producer is off OR when the producer emitted a sentinel
  // at this pixel.
  let posLeft  = pixelToEye(coord + vec2<f32>(-1.0, 0.0));
  let posRight = pixelToEye(coord + vec2<f32>( 1.0, 0.0));
  let posUp    = pixelToEye(coord + vec2<f32>( 0.0, 1.0));
  let posDown  = pixelToEye(coord + vec2<f32>( 0.0, -1.0));

  let dx = select(posRight - posEC, posEC - posLeft,
                  abs(posLeft.z - posEC.z) < abs(posRight.z - posEC.z));
  let dy = select(posUp - posEC, posEC - posDown,
                  abs(posDown.z - posEC.z) < abs(posUp.z - posEC.z));

  return normalize(cross(dx, dy));
}

@vertex
fn vertexMain(@builtin(vertex_index) vertexIndex: u32) -> VertexOutput {
  var output: VertexOutput;
  let x = f32(i32(vertexIndex & 1u) * 4 - 1);
  let y = f32(i32(vertexIndex >> 1u) * 4 - 1);
  output.position = vec4<f32>(x, y, 0.0, 1.0);
  output.uv = vec2<f32>((x + 1.0) * 0.5, (1.0 - y) * 0.5);
  return output;
}

const PI: f32 = 3.14159265359;

// Convert the sample radius the uniforms carry in eye-space metres into the
// per-step stride the march walks in screen pixels. This reconstruction places
// one pixel at `2 * texelWidth * depth` metres, so dividing the radius by that
// scale makes the whole march span the same eye-space reach at every depth —
// the falloff below then compares distances against the same metres value it
// was written for. Without the conversion the march covers `lengthCap` PIXELS,
// which collapses inside one texel wherever a pixel is wider than the cap. The
// one-pixel floor keeps consecutive samples off the centre's own texel, where
// the fetch returns no depth the march has not already read and the step
// vector carries no occlusion.
fn marchStepPixels(
  lengthCapMeters: f32,
  eyeDepth: f32,
  texelWidth: f32,
  stepDenominator: f32,
) -> f32 {
  let metersPerPixel = 2.0 * texelWidth * max(eyeDepth, 0.01);
  let radiusPixels = lengthCapMeters / metersPerPixel;
  return max(radiusPixels / max(stepDenominator, 1.0), 1.0);
}

@fragment
fn fragmentMain(in: VertexOutput) -> @location(0) vec4<f32> {
  let intensity = uniforms.params0.x;
  let bias = uniforms.params0.y;
  let lengthCap = uniforms.params0.z;
  let stepCount = i32(uniforms.params0.w);
  let directionCount = i32(uniforms.params1.x);
  let texelSize = vec2<f32>(uniforms.params1.y, uniforms.params1.z);
  let randomTexSize = uniforms.params1.w;

  let screenCoord = in.uv / texelSize;
  let posEC = pixelToEye(screenCoord);
  let maxValidDepth = uniforms.frustum.y - lengthCap;

  // Early exit for sky / far-frustum pixels matching the WebGL stage.
  if (-posEC.z > maxValidDepth) {
    return vec4<f32>(1.0);
  }

  let normalEC = getNormal(posEC, screenCoord);

  // Fetch random rotation from tiled random texture.
  //
  // `textureSampleLevel` (not `textureSample`): WGSL forbids `textureSample`
  // from non-uniform control flow because it computes derivatives across
  // the fragment quad. The sky-pixel early-exit above is non-uniform, so
  // the validator rejects the implicit-LOD form. The random rotation
  // texture has a single mip and we don't need derivatives — explicit
  // level 0 is byte-equivalent and validates from any control-flow state.
  let randomUV = fract(screenCoord / randomTexSize);
  let randomVal =
    textureSampleLevel(randomTexture, texSampler, randomUV, 0.0).xy;

  //>>ifdef SHADER_F16
  var ao: f16 = 0.0h;
  //>>else
  var ao = 0.0;
  //>>endif
  let fullSamplePattern = uniforms._pad.x > 0.5;
  // The false branch preserves the historical 8-direction/16-step caps.
  // The true branch leaves both uniform counts unbounded, matching WebGL2.
  var executedDirectionCount = directionCount;
  var executedStepCount = stepCount;
  if (!fullSamplePattern) {
    executedDirectionCount = min(directionCount, 8);
    executedStepCount = min(stepCount, 16);
  }

  // Legacy used the uniform step count even when its loop was capped. Full
  // mode divides the radius by the count the loop actually executes.
  let stepLenDenominator = select(
    stepCount,
    executedStepCount,
    fullSamplePattern,
  );
  let stepLen = marchStepPixels(
    lengthCap,
    -posEC.z,
    texelSize.x,
    f32(stepLenDenominator),
  );

  // The stride above is a real pixel count, so a march that starts near a
  // frame edge can walk past it. The depth texture is read through the shared
  // post-process sampler, which declares no address mode and therefore clamps
  // to edge: an off-screen fetch returns the border texel's depth while
  // `pixelToEye` reconstructs the lateral position from the unclamped
  // coordinate, fabricating an occluder that the falloff still weights. Bound
  // the march the way the WebGL stage does.
  let viewportSize = vec2<f32>(1.0, 1.0) / texelSize;

  for (var d: i32 = 0; d < executedDirectionCount; d = d + 1) {
    let angle = (f32(d) + randomVal.x) * PI / f32(directionCount);
    let dir2D = vec2<f32>(cos(angle), sin(angle));

    for (var s: i32 = 1; s <= executedStepCount; s = s + 1) {
      let sampleOffset = dir2D * (f32(s) * stepLen + randomVal.y);
      let sampleCoord = screenCoord + sampleOffset;
      // Stop this direction once it steps off the screen; every later step
      // along it only goes further out.
      if (any(sampleCoord != clamp(sampleCoord, vec2<f32>(0.0), viewportSize))) {
        break;
      }
      let samplePos = pixelToEye(sampleCoord);

      let diff = samplePos - posEC;
      let dist = length(diff);
      let diffNorm = diff / max(dist, 0.0001);

      let cosAngle = dot(normalEC, diffNorm) - bias;
      let distFactor = 1.0 - clamp(dist / lengthCap, 0.0, 1.0);
      let validSample = select(0.0, 1.0, -samplePos.z <= maxValidDepth);

      //>>ifdef SHADER_F16
      ao += f16(max(cosAngle, 0.0) * distFactor * validSample);
      //>>else
      ao += max(cosAngle, 0.0) * distFactor * validSample;
      //>>endif
    }
  }

  let executedSampleCount = executedDirectionCount * executedStepCount;
  //>>ifdef SHADER_F16
  if (fullSamplePattern) {
    ao = f16(f32(ao) / f32(executedSampleCount));
  } else {
    ao = ao / f16(f32(directionCount * stepCount));
  }
  ao = clamp(1.0h - ao * f16(intensity), 0.0h, 1.0h);

  let aoF32 = f32(ao);
  return vec4<f32>(aoF32, aoF32, aoF32, 1.0);
  //>>else
  if (fullSamplePattern) {
    ao = ao / f32(executedSampleCount);
  } else {
    ao = ao / f32(directionCount * stepCount);
  }
  ao = clamp(1.0 - ao * intensity, 0.0, 1.0);

  return vec4<f32>(ao, ao, ao, 1.0);
  //>>endif
}
