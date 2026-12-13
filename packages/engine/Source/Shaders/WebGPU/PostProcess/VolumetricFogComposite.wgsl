// VolumetricFogComposite.wgsl — Phase 5a infrastructure pass.
//
// Samples the integrated volumetric fog 3D texture in screen UV +
// linearized depth, applies the standard alpha-over composite
// (`out = sceneColor * transmittance + scatteredLight`), and writes
// to the output color attachment.
//
// Phase 5a contract: the integrated 3D texture is cleared to
// `(0, 0, 0, 1)` (zero scattered light, full transmittance) so the
// composite is visually identical to passing the scene color through
// unchanged. Phase 5b/5c populate the texture with real density and
// scattered light values; the composite math doesn't change.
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
//   binding 0: uniform CompositeUniforms { invViewProj, near/far, screen size }
//   binding 1: linear sampler
//   binding 2: scene color (read)
//   binding 3: scene depth (read, linearized)
//   binding 4: integrated fog 3D texture (rgba16float)

struct CompositeUniforms {
  // Inverse view-projection matrix — used to reconstruct the world-space
  // ray direction at each fragment so far/near are correctly mapped
  // into the froxel grid's depth slicing.
  invViewProjection: mat4x4<f32>,
  // x = near plane, y = far plane, z = froxelMaxDistance, w = unused
  depthParams: vec4<f32>,
  // x = screen width, y = screen height, z = unused, w = unused
  screenSize: vec4<f32>,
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

@fragment
fn fragmentMain(input: VOut) -> @location(0) vec4<f32> {
  let texSize = vec2<f32>(textureDimensions(sceneColor, 0));
  let pixelCoord = vec2<i32>(input.uv * texSize);

  // Sample scene color (no filtering needed — we're at exact pixel coords).
  let scene = textureLoad(sceneColor, pixelCoord, 0);

  // Sample scene depth (.r of the float resolve texture) → positive eye-space
  // distance along the view ray across log-depth (0), Reverse-Z (1), and
  // Forward-Z hyperbolic (2) modes.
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

  // Map the linearized depth to the froxel grid's W coordinate using
  // the same log slicing the compute kernels use:
  //   linearDepth = near × pow(maxDistance/near, t)
  //   ⇒ t       = log(linearDepth/near) / log(maxDistance/near)
  // The composite must match the kernel's slicing or scattering will
  // sample at the wrong depth band and produce visibly wrong god rays.
  let logRatio = log(max(linearDepth / max(near, 1e-3), 1e-3))
               / log(max(froxelMaxDistance / max(near, 1e-3), 1.0001));
  let depthFraction = clamp(logRatio, 0.0, 1.0);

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

  // Standard alpha-over composite. Phase 5a clears the volume to
  // (0,0,0,1) so this is visually a no-op; Phase 5b/5c fill in the
  // real values and the same equation produces god rays + height fog.
  let composited = scene.rgb * transmittance + scatteredLight;
  return vec4<f32>(composited, scene.a);
}
