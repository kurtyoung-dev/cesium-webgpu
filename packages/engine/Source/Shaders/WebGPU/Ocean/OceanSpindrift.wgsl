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
  // xyz: local east WC, w: patchLengthM
  eastAndPatchL: vec4<f32>,
  // xyz: local north WC, w: uvOffsetX
  northAndUvOffX: vec4<f32>,
  // x: uvOffsetY, y: hasLiveCrestField (1 when Displacement+FoamMap bound), z: stormBoost, w: pad
  uvOffYAndFlags: vec4<f32>,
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
@group(0) @binding(3) var dispTex: texture_2d_array<f32>;
@group(0) @binding(4) var foamTex: texture_2d_array<f32>;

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
      let radial = (rnd.xy - vec2<f32>(0.5)) * 220.0;
      let upDir = normalize(cfg.upAndIntensity.xyz);
      let eastDir = normalize(cfg.eastAndPatchL.xyz);
      let northDir = normalize(cfg.northAndUvOffX.xyz);
      var crestOffset = vec3<f32>(0.0, 0.25 + rnd.z * 0.6, 0.0);
      var crestBoost = 1.0;
      if (cfg.uvOffYAndFlags.y > 0.5) {
        let patchL = max(cfg.eastAndPatchL.w, 1.0);
        let uv = fract(radial / patchL + vec2<f32>(cfg.northAndUvOffX.w, cfg.uvOffYAndFlags.x));
        let dims = vec2<i32>(max(textureDimensions(dispTex, 0), vec2<u32>(1u)));
        let tc = clamp(vec2<i32>(uv * vec2<f32>(dims)), vec2<i32>(0), dims - vec2<i32>(1));
        let dSample = textureLoad(dispTex, tc, 0, 0);
        let fSample = textureLoad(foamTex, tc, 0, 0);
        let crestGate = max(fSample.x, max(dSample.w, clamp(dSample.y * 0.45, 0.0, 1.0)));
        if (crestGate < 0.14 && cfg.uvOffYAndFlags.z < 0.5) {
          p.posAndAge.w = 0.0;
          particles[gid.x] = p;
          return;
        }
        crestOffset = vec3<f32>(dSample.x, max(dSample.y, 0.05) + 0.18 + rnd.z * 0.45, dSample.z);
        crestBoost = 0.75 + 0.75 * clamp(crestGate, 0.0, 1.0);
      }
      p.posAndAge = vec4<f32>(
        cfg.anchorAndBudget.xyz + eastDir * (radial.x + crestOffset.x) + northDir * (radial.y + crestOffset.z) + upDir * crestOffset.y,
        0.02 + rnd.z * 0.35,
      );
      p.velAndSize = vec4<f32>(
        cfg.windAndTime.xyz * (0.65 + 0.5 * rnd.x) + upDir * ((2.0 + 3.4 * rnd.y) * crestBoost),
        (0.11 + 0.22 * rnd.z) * (0.85 + 0.35 * crestBoost),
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
