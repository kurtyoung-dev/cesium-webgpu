// GPU compute simulation and indirect-drawn billboard shader for crest & bow Spindrift sea-spray droplets.

struct SpindriftSimUniforms {
  mvpRelativeToEye: mat4x4<f32>,
  // xyz: cameraRightEC, w: dtSeconds
  rightAndDt: vec4<f32>,
  // xyz: cameraUpEC, w: particleCapacity (up to 100000)
  upAndCapacity: vec4<f32>,
  // xyz: windVecWC (m/s), w: spawnSeedTime
  windAndTime: vec4<f32>,
  // xyz: upWC, w: intensity [0..2]
  upAndIntensity: vec4<f32>,
  // xyz: anchorRelEye, w: activeSpawnBudget
  anchorAndBudget: vec4<f32>,
  // xyz: sunColor, w: fogDensity
  sunAndFog: vec4<f32>,
};

struct SpindriftParticle {
  // xyz: RTE position, w: ageSeconds (<= 0 inactive)
  posAndAge: vec4<f32>,
  // xyz: velocity (m/s), w: dropletSizeMeters
  velAndSize: vec4<f32>,
};

struct DrawIndirectArgs {
  vertexCount: u32,
  instanceCount: atomic<u32>,
  firstVertex: u32,
  firstInstance: u32,
};

@group(0) @binding(0) var<uniform> cfg: SpindriftSimUniforms;
@group(0) @binding(1) var<storage, read_write> particles: array<SpindriftParticle>;
@group(0) @binding(2) var<storage, read_write> indirectArgs: DrawIndirectArgs;

fn hash13u(idx: u32, seed: u32) -> vec3<f32> {
  var x = idx ^ (seed * 747796405u + 2891336453u);
  x = ((x >> ((x >> 28u) + 4u)) ^ x) * 277803737u;
  let a = f32((x ^ (x >> 22u)) & 0xFFFFu) / 65535.0;
  let b = f32(((x * 1597334677u) >> 16u) & 0xFFFFu) / 65535.0;
  let c = f32(((x * 2246822519u) >> 16u) & 0xFFFFu) / 65535.0;
  return vec3<f32>(a, b, c);
}

@compute @workgroup_size(64)
fn resetArgsMain(@builtin(global_invocation_id) gid: vec3<u32>) {
  if (gid.x == 0u) {
    indirectArgs.vertexCount = 6u;
    atomicStore(&indirectArgs.instanceCount, 0u);
    indirectArgs.firstVertex = 0u;
    indirectArgs.firstInstance = 0u;
  }
}

@compute @workgroup_size(64)
fn simulateMain(@builtin(global_invocation_id) gid: vec3<u32>) {
  let cap = u32(max(cfg.upAndCapacity.w, 1.0));
  if (gid.x >= cap) {
    return;
  }

  let budget = u32(clamp(cfg.anchorAndBudget.w, 0.0, cfg.upAndCapacity.w));
  let dt = clamp(cfg.rightAndDt.w, 0.0, 0.1);
  let inten = clamp(cfg.upAndIntensity.w, 0.0, 2.0);
  var p = particles[gid.x];

  if (p.posAndAge.w <= 0.0 || p.posAndAge.w > 2.4) {
    if (gid.x < budget && inten > 0.01) {
      let rnd = hash13u(gid.x, u32(cfg.windAndTime.w * 60.0) + 17u);
      let radial = (rnd.xy - vec2<f32>(0.5)) * 180.0;
      let upDir = normalize(cfg.upAndIntensity.xyz);
      let eastApprox = normalize(cross(upDir, vec3<f32>(0.0, 0.0, 1.0) + vec3<f32>(1.0e-4, 0.0, 0.0)));
      let northApprox = cross(upDir, eastApprox);
      p.posAndAge = vec4<f32>(
        cfg.anchorAndBudget.xyz + eastApprox * radial.x + northApprox * radial.y + upDir * (0.25 + rnd.z * 0.8),
        0.02 + rnd.z * 0.35,
      );
      p.velAndSize = vec4<f32>(
        cfg.windAndTime.xyz * (0.65 + 0.5 * rnd.x) + upDir * (2.2 + 3.5 * rnd.y),
        0.12 + 0.22 * rnd.z,
      );
      particles[gid.x] = p;
      atomicAdd(&indirectArgs.instanceCount, 1u);
    } else {
      p.posAndAge.w = 0.0;
      particles[gid.x] = p;
    }
    return;
  }

  let upDir = normalize(cfg.upAndIntensity.xyz);
  let relWind = cfg.windAndTime.xyz - p.velAndSize.xyz;
  let accel = upDir * (-9.81) + relWind * 1.45;
  p.velAndSize = vec4<f32>(p.velAndSize.xyz + accel * dt, p.velAndSize.w);
  p.posAndAge = vec4<f32>(p.posAndAge.xyz + p.velAndSize.xyz * dt, p.posAndAge.w + dt);
  particles[gid.x] = p;

  if (p.posAndAge.w > 0.0 && p.posAndAge.w <= 2.4 && gid.x < budget) {
    atomicMax(&indirectArgs.instanceCount, gid.x + 1u);
  }
}

struct VertexOutput {
  @builtin(position) position: vec4<f32>,
  @location(0) quadUv: vec2<f32>,
  @location(1) alpha: f32,
};

@vertex
fn vertexMain(
  @builtin(vertex_index) vertexIndex: u32,
  @location(0) posAndAge: vec4<f32>,
  @location(1) velAndSize: vec4<f32>,
) -> VertexOutput {
  var out: VertexOutput;
  if (posAndAge.w <= 0.0 || posAndAge.w > 2.4 || cfg.upAndIntensity.w <= 0.01) {
    out.position = vec4<f32>(2.0, 2.0, 2.0, 1.0);
    out.quadUv = vec2<f32>(0.0);
    out.alpha = 0.0;
    return out;
  }
  let corners = array<vec2<f32>, 6>(
    vec2<f32>(-1.0, -1.0),
    vec2<f32>( 1.0, -1.0),
    vec2<f32>( 1.0,  1.0),
    vec2<f32>(-1.0, -1.0),
    vec2<f32>( 1.0,  1.0),
    vec2<f32>(-1.0,  1.0),
  );
  let c = corners[vertexIndex % 6u];
  let right = normalize(cfg.rightAndDt.xyz);
  let up = normalize(cfg.upAndCapacity.xyz);
  let worldPos = posAndAge.xyz + (right * c.x + up * c.y) * velAndSize.w;
  out.position = cfg.mvpRelativeToEye * vec4<f32>(worldPos, 1.0);
  out.quadUv = c;
  let lifeT = clamp(posAndAge.w / 2.4, 0.0, 1.0);
  out.alpha = sin(lifeT * 3.14159265) * clamp(cfg.upAndIntensity.w, 0.0, 1.0) * 0.42;
  return out;
}

@fragment
fn fragmentMain(input: VertexOutput) -> @location(0) vec4<f32> {
  let r2 = dot(input.quadUv, input.quadUv);
  if (r2 >= 1.0 || input.alpha <= 1.0e-4) {
    discard;
  }
  let soft = (1.0 - r2) * (1.0 - r2);
  let rgb = cfg.sunAndFog.rgb * (0.72 + 0.28 * soft);
  return vec4<f32>(rgb, soft * input.alpha);
}
