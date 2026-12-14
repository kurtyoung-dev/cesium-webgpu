// WeatherParticleRender.wgsl — Render weather particles as camera-facing quads
//
// Reads the particle storage buffer from the compute simulation and renders
// each alive particle as a billboard-style screen-aligned quad.
//
// RTE precision — particle.position is camera-relative (see
// `WeatherParticles.wgsl` header). Clip space is computed via
// `mvpRelativeToEye` (translation-zeroed view-projection) so particles
// project without materializing an absolute world-space position on
// the GPU. cameraRight/cameraUp are direction vectors — they can be
// added to a camera-relative position without precision loss because
// they're bounded by `particle.size` (meters).
//
// Particle struct (32 bytes):
//   position: vec3<f32>  (camera-relative)
//   lifetime: f32        (remaining seconds, <0 = dead)
//   velocity: vec3<f32>  (m/s)
//   size: f32            (world-space radius)

struct Particle {
  position: vec3<f32>,
  lifetime: f32,
  velocity: vec3<f32>,
  size: f32,
};

struct CameraUniforms {
  // View-projection with the translation column zeroed. Safe to
  // multiply against eye-relative positions without losing bits
  // through a large translation add.
  mvpRelativeToEye: mat4x4<f32>,
  cameraRight: vec3<f32>,
  // Scene-depth occlusion mode:
  //   0.0 = disabled (no scene depth view bound)
  //   1.0 = logarithmic depth ([near, far] in depthNearFar.xy)
  //   2.0 = 32-bit Reverse-Z (near = 1, far = 0)
  //   3.0 = Forward-Z hyperbolic (near = 0, far = 1)
  depthMode: f32,
  cameraUp: vec3<f32>,
  // 1.0 selects the storm rain look: thin streaks fading with distance and
  // distant virga ribbons. 0.0 draws the default rain streaks.
  stormLook: f32,
  // .x = frustum near, .y = frustum far for log-depth reversal.
  depthNearFar: vec3<f32>,
  maxLifetime: f32,
  viewportSize: vec2<f32>,
  weatherType: u32,
  particleAlpha: f32,
  // Previous frame's view-projection for TAA and motion-vector reprojection,
  // sourced from `UniformState._previousViewProjection` as an f32 matrix.
  previousViewProjection: mat4x4<f32>,
};

@group(0) @binding(0) var<storage, read> particles: array<Particle>;
@group(0) @binding(1) var<uniform> cam: CameraUniforms;
@group(0) @binding(2) var sceneDepthTex: texture_2d<f32>;

struct VertexOutput {
  @builtin(position) position: vec4<f32>,
  @location(0) uv: vec2<f32>,
  @location(1) alpha: f32,
  @location(2) weatherType: f32,
};

// Quad corner offsets (2 triangles)
const QUAD_OFFSETS = array<vec2<f32>, 6>(
  vec2<f32>(-0.5, -0.5),
  vec2<f32>( 0.5, -0.5),
  vec2<f32>( 0.5,  0.5),
  vec2<f32>(-0.5, -0.5),
  vec2<f32>( 0.5,  0.5),
  vec2<f32>(-0.5,  0.5),
);

const QUAD_UVS = array<vec2<f32>, 6>(
  vec2<f32>(0.0, 0.0),
  vec2<f32>(1.0, 0.0),
  vec2<f32>(1.0, 1.0),
  vec2<f32>(0.0, 0.0),
  vec2<f32>(1.0, 1.0),
  vec2<f32>(0.0, 1.0),
);

fn reverseSceneLogDepth(logZ: f32, near: f32, far: f32) -> f32 {
  if (far <= near) {
    return logZ;
  }
  let log2FarDepthFromNearPlusOne = log2((far - near) + 1.0);
  let depthFromNear = exp2(logZ * log2FarDepthFromNearPlusOne) - 1.0;
  let depthFromCamera = depthFromNear + near;
  return far * (1.0 - near / depthFromCamera) / (far - near);
}

@vertex
fn vertexMain(
  @builtin(vertex_index) vertexIndex: u32,
  @builtin(instance_index) instanceIndex: u32,
) -> VertexOutput {
  var output: VertexOutput;

  let p = particles[instanceIndex];

  // Dead particle — move off-screen
  if (p.lifetime <= 0.0) {
    output.position = vec4<f32>(0.0, 0.0, -2.0, 1.0);
    output.uv = vec2<f32>(0.0);
    output.alpha = 0.0;
    output.weatherType = 0.0;
    return output;
  }

  let centerClip = cam.mvpRelativeToEye * vec4<f32>(p.position, 1.0);
  if (centerClip.w <= 0.15) {
    output.position = vec4<f32>(0.0, 0.0, -2.0, 1.0);
    output.uv = vec2<f32>(0.0);
    output.alpha = 0.0;
    output.weatherType = 0.0;
    return output;
  }

  let cornerIdx = vertexIndex % 6u;
  let corner = QUAD_OFFSETS[cornerIdx];

  let rightClipXY = (cam.mvpRelativeToEye * vec4<f32>(cam.cameraRight, 0.0)).xy;
  let pxPerRad = max(length(rightClipXY * 0.5 * cam.viewportSize), 1.0);
  let metersPerPixel = centerClip.w / pxPerRad;

  let distSq = dot(p.position, p.position);
  let viewDir = select(
    vec3<f32>(0.0, 0.0, -1.0),
    p.position * inverseSqrt(max(distSq, 1.0e-6)),
    distSq > 1.0e-6,
  );
  // Differentiate clip.xy / clip.w so rain streaks align with perspective-projected drop motion.
  let wAxis = vec3<f32>(cam.mvpRelativeToEye[0].w, cam.mvpRelativeToEye[1].w, cam.mvpRelativeToEye[2].w);
  let clipW = dot(wAxis, p.position) + cam.mvpRelativeToEye[3].w;
  var motion = p.velocity;
  if (clipW > 0.0001) {
    motion -= p.position * (dot(wAxis, p.velocity) / clipW);
  }
  let projected = vec2<f32>(dot(motion, cam.cameraRight), dot(motion, cam.cameraUp));
  let projectedSpeed = length(projected);
  let velPerp = p.velocity - viewDir * dot(p.velocity, viewDir);
  let velPerpLen = length(velPerp);

  var axisRight = cam.cameraRight;
  var axisUp = cam.cameraUp;
  var quadWidth = p.size;
  var quadHeight = p.size;
  var coverageScale = 1.0;

  let isVirga = cam.weatherType == 0u && p.size < 0.0;
  let absSize = abs(p.size);

  switch (cam.weatherType) {
    case 0u: {
      if (projectedSpeed > 0.0001) {
        let along = projected / projectedSpeed;
        let across = vec2<f32>(along.y, -along.x);
        axisUp = cam.cameraRight * along.x + cam.cameraUp * along.y;
        axisRight = cam.cameraRight * across.x + cam.cameraUp * across.y;
      }
      if (isVirga) {
        // Distant wind-slanted translucent rain-virga curtain ribbon (180..1,250 m).
        quadWidth = max(absSize * 12.0, 6.0);
        quadHeight = max(absSize * 85.0, 48.0);
        coverageScale = 0.16;
      } else if (cam.stormLook < 0.5) {
        let worldWidth = max(p.size * 0.16, 0.05);
        let foreshorten = clamp(projectedSpeed / max(length(p.velocity), 0.0001), 0.18, 1.0);
        let worldHeight = max(p.size * 1.85 * foreshorten, max(projectedSpeed, velPerpLen) * 0.095);
        quadWidth = max(worldWidth, 2.8 * metersPerPixel);
        quadHeight = max(worldHeight, 11.0 * metersPerPixel * foreshorten);
        coverageScale = clamp(worldWidth / max(quadWidth, 1.0e-4), 0.36, 1.0);
      } else {
        let worldWidth = max(absSize * 0.08, 0.018);
        let foreshorten = clamp(projectedSpeed / max(length(p.velocity), 0.0001), 0.18, 1.0);
        let worldHeight = max(absSize * 1.85 * foreshorten, max(projectedSpeed, velPerpLen) * 0.09);
        let minRainPx = mix(11.0, 4.0, smoothstep(24.0, 180.0, centerClip.w));
        quadWidth = max(worldWidth, 0.85 * metersPerPixel);
        quadHeight = max(worldHeight, minRainPx * metersPerPixel * foreshorten);
        coverageScale = clamp(worldWidth / max(quadWidth, 1.0e-4), 0.04, 1.0);
      }
    }
    case 1u: {
      let worldDiam = max(p.size * 0.32, 0.12);
      let clampedDiam = max(worldDiam, 3.2 * metersPerPixel);
      quadWidth = clampedDiam;
      quadHeight = clampedDiam;
      coverageScale = clamp(worldDiam / max(clampedDiam, 1.0e-4), 0.30, 1.0);
    }
    case 2u: {
      let worldDiam = max(p.size * 2.4, 1.0);
      quadWidth = max(worldDiam, 6.0 * metersPerPixel);
      quadHeight = quadWidth;
      coverageScale = 1.0;
    }
    case 3u: {
      if (velPerpLen > 0.25) {
        axisUp = -velPerp / velPerpLen;
        let side = cross(viewDir, axisUp);
        let sideLen = length(side);
        axisRight = select(cam.cameraRight, side / sideLen, sideLen > 1.0e-4);
      }
      let worldWidth = max(p.size * 0.22, 0.08);
      let worldHeight = max(p.size * 0.65, velPerpLen * 0.028);
      quadWidth = max(worldWidth, 2.8 * metersPerPixel);
      quadHeight = max(worldHeight, 4.5 * metersPerPixel);
      coverageScale = clamp(worldWidth / max(quadWidth, 1.0e-4), 0.30, 1.0);
    }
    default: {}
  }

  let eyeRelativePos = p.position
    + axisRight * corner.x * quadWidth
    + axisUp * corner.y * quadHeight;

  output.position = cam.mvpRelativeToEye * vec4<f32>(eyeRelativePos, 1.0);
  output.uv = QUAD_UVS[cornerIdx];

  // Alpha: fade in/out based on lifetime and distance from camera
  let lifeFraction = clamp(p.lifetime / max(cam.maxLifetime, 0.01), 0.0, 1.0);
  let fadeIn = smoothstep(0.0, 0.08, lifeFraction);
  let fadeOut = smoothstep(0.0, 0.15, 1.0 - lifeFraction);
  let nearLensFade = smoothstep(0.6, 3.0, centerClip.w);
  let rainNearFarFade = smoothstep(220.0, 26.0, centerClip.w);
  let virgaFade = smoothstep(140.0, 260.0, centerClip.w) * smoothstep(1450.0, 650.0, centerClip.w);
  let rainFarFade = select(1.0, select(rainNearFarFade, virgaFade, isVirga), cam.weatherType == 0u && cam.stormLook > 0.5);
  output.alpha = fadeIn * fadeOut * nearLensFade * rainFarFade * coverageScale * cam.particleAlpha;

  output.weatherType = f32(cam.weatherType);
  return output;
}

@fragment
fn fragmentMain(input: VertexOutput) -> @location(0) vec4<f32> {
  if (input.alpha < 0.001) {
    discard;
  }

  // Occlude precipitation behind opaque terrain and 3D Tiles geometry using the
  // single-sample resolved scene depth buffer.
  if (cam.depthMode > 0.5) {
    let depthDims = textureDimensions(sceneDepthTex, 0);
    if (depthDims.x > 1u && depthDims.y > 1u) {
      let screenUv = clamp(
        input.position.xy / max(cam.viewportSize, vec2<f32>(1.0)),
        vec2<f32>(0.0),
        vec2<f32>(0.999999),
      );
      let depthCoord = vec2<i32>(screenUv * vec2<f32>(depthDims));
      let rawSceneDepth = textureLoad(sceneDepthTex, depthCoord, 0).r;
      if (cam.depthMode > 1.5 && cam.depthMode < 2.5) {
        // 32-bit Reverse-Z: larger Z is closer to the camera (sky = 0.0).
        if (rawSceneDepth > input.position.z + 1.0e-6) {
          discard;
        }
      } else if (cam.depthMode > 0.5 && cam.depthMode < 1.5) {
        // Logarithmic depth: convert scene depth back to Forward-Z hyperbolic NDC.
        let sceneNdcZ = reverseSceneLogDepth(
          rawSceneDepth,
          cam.depthNearFar.x,
          cam.depthNearFar.y,
        );
        if (sceneNdcZ < input.position.z - 1.0e-6) {
          discard;
        }
      } else {
        // Forward-Z hyperbolic: smaller Z is closer to the camera (sky = 1.0).
        if (rawSceneDepth < input.position.z - 1.0e-6) {
          discard;
        }
      }
    }
  }

  let uv = input.uv;
  let weatherType = u32(input.weatherType + 0.5);

  var color: vec4<f32>;

  switch (weatherType) {
    case 0u: {
      let dx = abs(uv.x - 0.5) * 2.0;
      if (cam.stormLook > 0.5) {
        // Storm rain: fine atmospheric motion-blurred streak (subdued translucent mist)
        let streakX = 1.0 - smoothstep(0.0, 0.92, dx);
        let streakY = smoothstep(0.0, 0.24, uv.y) * (1.0 - smoothstep(0.56, 1.0, uv.y));
        let streak = streakX * streakY;
        color = vec4<f32>(0.80, 0.86, 0.92, streak * input.alpha * 0.32);
      } else {
        // Rain: anti-aliased motion-blurred silver-blue streak
        let streakX = 1.0 - smoothstep(0.0, 0.95, dx);
        let streakY = smoothstep(0.0, 0.22, uv.y) * (1.0 - smoothstep(0.52, 1.0, uv.y));
        let streak = streakX * streakY;
        color = vec4<f32>(0.86, 0.91, 0.98, streak * input.alpha * 0.92);
      }
    }
    case 1u: {
      // Snow: soft bright circular snowflake
      let dist = length(uv - vec2<f32>(0.5)) * 2.0;
      let flake = pow(clamp(1.0 - dist, 0.0, 1.0), 1.6);
      color = vec4<f32>(0.96, 0.98, 1.0, flake * input.alpha * 0.92);
    }
    case 2u: {
      // Fog: very soft large atmospheric wisp
      let dist = length(uv - vec2<f32>(0.5));
      let fog = (1.0 - smoothstep(0.0, 0.5, dist)) * 0.3;
      color = vec4<f32>(0.85, 0.85, 0.88, fog * input.alpha);
    }
    case 3u: {
      // Hail: crisp icy pellet streak
      let dx = abs(uv.x - 0.5) * 2.0;
      let dy = abs(uv.y - 0.5) * 2.0;
      let pellet = (1.0 - smoothstep(0.15, 0.9, dx)) * (1.0 - smoothstep(0.2, 0.95, dy));
      color = vec4<f32>(0.86, 0.91, 0.98, pellet * input.alpha * 0.90);
    }
    default: {
      color = vec4<f32>(1.0, 1.0, 1.0, input.alpha);
    }
  }

  return color;
}
