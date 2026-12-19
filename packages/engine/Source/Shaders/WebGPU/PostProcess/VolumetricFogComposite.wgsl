// Composite the integrated fog over the accumulated scene. A contributing
// cloud layer has its own optical path, shorter than the background path.
// An empty fog volume (zero scattering, unit transmission) leaves both alone.
//
// References:
//   - Bart Wronski, "Volumetric Fog: Unified Compute Shader Based Solution to
//     Atmospheric Scattering" (SIGGRAPH 2014 Advances in Real-Time Rendering
//     in Games) — the froxel volume this samples and the
//     scattered-light-over-transmittance composite applied below.
//   - Sebastien Hillaire, "Physically Based and Unified Volumetric Rendering
//     in Frostbite" (SIGGRAPH 2015) — the energy-conserving integration the
//     producing pass performs into that volume.
//
// Bind group layout:
//   binding 0: uniform CompositeUniforms { inverseProjection, near/far, screen size }
//   binding 1: linear sampler
//   binding 2: scene color (read)
//   binding 3: scene depth (read, linearized)
//   binding 4: integrated fog 3D texture (rgba16float)
//   bindings 5–6: premultiplied clouds and measured front/weighted metres

struct CompositeUniforms {
  inverseProjection: mat4x4<f32>,
  // x = near plane, y = far plane, z = fog end, w = depth mode
  depthParams: vec4<f32>,
  // xy = canvas, z = no cloud (0), dense grid (1), or Bayer slot + 1
  // w = compress excess in-scatter on a display target.
  screenSize: vec4<f32>,
  // x = froxel near plane (synchronized with VolumetricFog compute & temporal
  // mappers; decoupled from depthParams.x so sceneDepth decoding stays exact).
  froxelParams: vec4<f32>,
};

@group(0) @binding(0) var<uniform> u: CompositeUniforms;
@group(0) @binding(1) var samp: sampler;
@group(0) @binding(2) var sceneColor: texture_2d<f32>;
// The depth binding is a plain `texture_2d<f32>`, not `texture_depth_2d`: the
// view the renderer binds here is the scene framebuffer's float depth resolve
// texture, whose sample type is Float rather than Depth. A `texture_depth_2d`
// binding makes the composite bind group invalid — "None of the supported
// sample types (Float|UnfilterableFloat) match the expected sample types
// (Depth)" — and the procedural-cloud composite binds depth the same way,
// reading `.r`.
@group(0) @binding(3) var sceneDepth: texture_2d<f32>;
@group(0) @binding(4) var fogVolume: texture_3d<f32>;
@group(0) @binding(5) var cloudColor: texture_2d<f32>;
@group(0) @binding(6) var cloudRange: texture_2d<f32>;

struct VOut {
  @builtin(position) pos: vec4<f32>,
  @location(0) uv: vec2<f32>,
};

// Full-screen triangle covers the viewport with three vertices — no
// vertex buffer required. Vertex IDs 0, 1, 2 produce
// (-1,-1), (3,-1), (-1,3) in clip space, which clips to a full screen.
@vertex
fn vertexMain(@builtin(vertex_index) vid: u32) -> VOut {
  // `out` is a WGSL reserved keyword and invalid as an identifier, hence
  // `vout`.
  //
  // The oversized fullscreen triangle, with vertices (-1,-1), (3,-1) and
  // (-1,3), rasterizes the whole [-1,1] clip square. A triangle sized to the
  // square's corners instead leaves its hypotenuse grazing the (1,-1) corner.
  // `ProceduralClouds.wgsl::vertexMain` and the other environmental-effect
  // composites use the same oversized form.
  var vout: VOut;
  let x = f32((vid << 1u) & 2u) * 2.0 - 1.0;
  let y = f32(vid & 2u) * 2.0 - 1.0;
  vout.pos = vec4<f32>(x, y, 0.0, 1.0);
  vout.uv = vec2<f32>(x * 0.5 + 0.5, 1.0 - (y * 0.5 + 0.5));
  return vout;
}

// The renderer writes logarithmic depth to the shared depth-resolve texture,
// the same one the procedural clouds reverse, so this reuses the
// renderer-wide log-depth to eye-distance reversal — byte-compatible with
// `ProceduralClouds.wgsl::logDepthToEyeDistance` and
// `csm_reverseLogDepthToEye`. A perspective reverse-Z `linearizeDepth` here
// would map fragments to the wrong froxel depth band, visibly misplacing the
// god rays and the height fog.
fn logDepthToEyeDistance(logZ: f32, near: f32, far: f32) -> f32 {
  let log2FarDepthFromNearPlusOne = log2((far - near) + 1.0);
  let depthFromNear = exp2(logZ * log2FarDepthFromNearPlusOne) - 1.0;
  return depthFromNear + near;
}

// The quarter grid marches one of four half-resolution pixel centers.
// Match the temporal reconstruction phase, including odd target sizes.
fn marchPosition(uv: vec2<f32>) -> vec2<f32> {
  let halfPixel = uv * vec2<f32>(textureDimensions(cloudColor, 0)) - 0.5;
  if (u.screenSize.z == 1.0) {
    return halfPixel;
  }
  let offsets = array<vec2<f32>, 4>(
    vec2<f32>(0.0, 0.0), vec2<f32>(1.0, 1.0),
    vec2<f32>(1.0, 0.0), vec2<f32>(0.0, 1.0),
  );
  return (halfPixel - offsets[u32(u.screenSize.z) - 2u]) * 0.5;
}

// RG32F has no portable filtering sampler. Normalize only over valid rays
// in front of the opaque surface. Never interpolate the empty (-1,-1) pair.
fn visibleDistance(uv: vec2<f32>, background: f32) -> vec2<f32> {
  let coord = marchPosition(uv);
  let base = vec2<i32>(floor(coord));
  let f = fract(coord);
  let last = vec2<i32>(textureDimensions(cloudRange, 0)) - 1;
  var sum = vec2<f32>(0.0);
  for (var y = 0; y < 2; y++) {
    let wy = select(1.0 - f.y, f.y, y == 1);
    for (var x = 0; x < 2; x++) {
      let pos = clamp(base + vec2<i32>(x, y), vec2<i32>(0), last);
      let d = textureLoad(cloudRange, pos, 0).rg;
      if (d.x > 0.0 && d.x < background && d.y > 0.0) {
        let w = wy * select(1.0 - f.x, f.x, x == 1);
        sum += vec2<f32>(min(d.y, background), 1.0) * w;
      }
    }
  }
  return vec2<f32>(sum.x / max(sum.y, 1e-6), sum.y);
}

// The integrator steps in metres along a unit ray. A perspective depth
// resolve measures only the forward component. Parallel views have no slope.
fn fogRayDistance(eye: f32, ray: vec3<f32>, perspective: bool) -> f32 {
  let radial = eye * (length(ray) / max(abs(ray.z), 1e-6));
  return select(eye, radial, perspective);
}

// Each texel holds the cumulative integral through its far boundary.
// Boundary k+1 belongs at the center of texel k, even after trilinear filtering.
fn fogCoordinate(distanceM: f32, near: f32, end: f32, slices: f32) -> f32 {
  let start = max(near, 1e-3);
  let t = log2(max(distanceM / start, 1e-3)) / log2(max(end / start, 1.0001));
  return max(0.0, min(t, 1.0) - 0.5 / slices);
}

// Reserve the last fifth of the display range for highlights. When the
// attenuated scene already exceeds the knee, compress only the additional
// light. The rational shoulder joins with unit slope and leaves HDR alone.
fn fogDisplayLight(color: vec3<f32>, scatter: vec3<f32>) -> vec3<f32> {
  if (u.screenSize.w < 0.5) {
    return color;
  }
  let excess = max(color - max(color - scatter, vec3<f32>(0.8)), vec3<f32>(0.0));
  let room = max(vec3<f32>(1.0) - color + excess, vec3<f32>(0.0));
  return color - excess * excess / max(room + excess, vec3<f32>(1e-6));
}

@fragment
fn fragmentMain(input: VOut) -> @location(0) vec4<f32> {
  let texSize = vec2<f32>(textureDimensions(sceneColor, 0));
  let pixelCoord = vec2<i32>(input.uv * texSize);

  // Sample scene color (no filtering needed — we're at exact pixel coords).
  let scene = textureLoad(sceneColor, pixelCoord, 0);

  // Decode forward eye depth for log, reverse-Z and forward-Z resolves.
  let rawDepth = textureLoad(sceneDepth, pixelCoord, 0).r;
  let near = max(u.depthParams.x, 1.0e-4);
  let far = max(u.depthParams.y, near + 1.0);
  let froxelMaxDistance = u.depthParams.z;
  let depthMode = u.depthParams.w;
  var linearDepth: f32;
  if (depthMode > 1.5) {
    let ratio = near / far;
    linearDepth = near / max(1.0 - rawDepth * (1.0 - ratio), 1.0e-12);
  } else if (depthMode > 0.5) {
    let ratio = near / far;
    linearDepth = near / max(ratio + rawDepth * (1.0 - ratio), 1.0e-12);
  } else {
    linearDepth = logDepthToEyeDistance(rawDepth, near, far);
  }

  let ndc = input.uv * vec2<f32>(2.0, -2.0) + vec2<f32>(-1.0, 1.0);
  let ray = (u.inverseProjection * vec4<f32>(ndc, 0.5, 1.0)).xyz;
  let perspective = u.inverseProjection[2].w != 0.0;
  let background = fogRayDistance(linearDepth, ray, perspective);
  let froxelNear = select(near, max(u.froxelParams.x, 1.0e-4), u.froxelParams.x > 0.0);
  let slices = f32(textureDimensions(fogVolume, 0).z);
  let depthFraction = fogCoordinate(background, froxelNear, froxelMaxDistance, slices);

  // Sample the integrated fog volume.
  //   xyz = scattered light, w = transmittance
  let fogSample = textureSampleLevel(
    fogVolume,
    samp,
    vec3<f32>(input.uv, depthFraction),
    0.0,
  );
  let scatteredLight = fogSample.rgb;
  let transmittance = fogSample.a;

  // Fog in an opening extends to the same surface used for cloud occlusion.
  let composited = scene.rgb * transmittance + scatteredLight;
  let backgroundFog = fogDisplayLight(composited, scatteredLight);
  if (u.screenSize.z < 0.5) {
    return vec4<f32>(backgroundFog, scene.a);
  }

  // The scene alpha belongs to the background. Read premultiplied cloud
  // light from the same resolved layer used by the cloud upscale pass.
  let cloud = textureSampleLevel(cloudColor, samp, input.uv, 0.0);
  if (cloud.a <= 0.0) {
    return vec4<f32>(backgroundFog, scene.a);
  }

  let hit = visibleDistance(input.uv, background);
  if (hit.y <= 0.0 || hit.x >= froxelMaxDistance) {
    return vec4<f32>(backgroundFog, scene.a);
  }

  let cloudW = fogCoordinate(hit.x, froxelNear, froxelMaxDistance, slices);
  let atCloud = textureSampleLevel(fogVolume, samp, vec3<f32>(input.uv, cloudW), 0.0);
  // Replace only the fog assigned to the cloud. The uncovered fraction
  // still sees the original atmosphere all the way to the background.
  let covered = clamp(cloud.a, 0.0, 1.0);
  let delta = (atCloud.rgb - scatteredLight) * covered
            + (atCloud.a - transmittance) * min(scene.rgb, cloud.rgb);
  let support = smoothstep(0.0, 0.5, hit.y);
  let color = composited + support * delta;
  let scatter = mix(fogSample.rgb, atCloud.rgb, support * covered);
  return vec4<f32>(fogDisplayLight(color, scatter), scene.a);
}
