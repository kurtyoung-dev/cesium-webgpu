// General-purpose GPU ParticleSystem compute simulator with dead-list / alive-list
// SSBO management, camera-relative RTE positioning, age-interpolated color & scale,
// and direct `GPUDrawIndexedIndirectParameters` output (`[6, aliveCount, 0, 0, 0]`).
//
// Supports `subgroupBallot` / `subgroupExclusiveAdd` coalesced atomic slot emission
// when `subgroups` is enabled, with an exact per-invocation atomic fallback.

struct GPUParticle {
  position: vec3<f32>,
  age: f32,
  velocity: vec3<f32>,
  life: f32,
  color: vec4<f32>,
  scaleAndMass: vec4<f32>, // x: currentScale, y: startScale, z: endScale, w: mass
};

struct ParticleSimParams {
  emitterOriginRTE: vec3<f32>,
  deltaTime: f32,
  cameraDelta: vec3<f32>,
  dragCoefficient: f32,
  gravityAccel: vec3<f32>,
  emitCount: u32,
  windVelocity: vec3<f32>,
  maxParticles: u32,
  startColor: vec4<f32>,
  endColor: vec4<f32>,
  lifeAndSpeedRange: vec4<f32>, // x: minLife, y: maxLife, z: minSpeed, w: maxSpeed
  scaleAndSeed: vec4<f32>, // x: startScale, y: endScale, z: emitterRadius, w: randomSeed
  emitterBasis0: vec4<f32>, // xyz: combinedMatrix col0, w: emitterType (0=Sphere, 1=Circle, 2=Cone, 3=Box)
  emitterBasis1: vec4<f32>, // xyz: combinedMatrix col1, w: unused
  emitterBasis2: vec4<f32>, // xyz: combinedMatrix col2, w: unused
  emitterDims: vec4<f32>, // xyz: radius / tan(coneAngle) / box dimensions, w: unused
};

struct EmitterSample {
  worldOffset: vec3<f32>,
  worldDir: vec3<f32>,
};

@group(0) @binding(0) var<uniform> params: ParticleSimParams;
@group(0) @binding(1) var<storage, read_write> particles: array<GPUParticle>;
@group(0) @binding(2) var<storage, read_write> aliveIndicesOut: array<u32>;
@group(0) @binding(3) var<storage, read_write> indirectArgs: array<atomic<u32>>;

fn pcg(v: u32) -> u32 {
  var state = v * 747796405u + 2891336453u;
  let word = ((state >> ((state >> 28u) + 4u)) ^ state) * 277803737u;
  return (word >> 22u) ^ word;
}

fn rand01(seed: u32) -> f32 {
  return f32(pcg(seed)) / 4294967295.0;
}

fn safeNorm3(v: vec3<f32>, fallback: vec3<f32>) -> vec3<f32> {
  let lenSq = dot(v, v);
  if (lenSq > 1e-12) {
    return v * inverseSqrt(lenSq);
  }
  return fallback;
}

fn sampleEmitterShape(r0: f32, r1: f32, r2: f32) -> EmitterSample {
  let emitterType = u32(round(clamp(params.emitterBasis0.w, 0.0, 3.0)));
  let dims = params.emitterDims.xyz;
  let radiusFallback = max(params.scaleAndSeed.z, 0.0);
  var localPos = vec3<f32>(0.0);
  var localDir = vec3<f32>(0.0, 0.0, 1.0);

  if (emitterType == 1u) {
    // CircleEmitter: uniform radius in [0, radius] on XY plane, velocity along +Z.
    let theta = r0 * 6.28318530718;
    let rad = select(radiusFallback, dims.x, (dims.x > 0.0)) * r1;
    localPos = vec3<f32>(rad * cos(theta), rad * sin(theta), 0.0);
    localDir = vec3<f32>(0.0, 0.0, 1.0);
  } else if (emitterType == 2u) {
    // ConeEmitter: origin at tip, velocity toward random point on base disc of radius tan(angle) at z = 1.
    let theta = r0 * 6.28318530718;
    let tanAngle = max(dims.x, 0.0);
    let rad = tanAngle * r1;
    localPos = vec3<f32>(0.0, 0.0, 0.0);
    localDir = safeNorm3(
      vec3<f32>(rad * cos(theta), rad * sin(theta), 1.0),
      vec3<f32>(0.0, 0.0, 1.0),
    );
  } else if (emitterType == 3u) {
    // BoxEmitter: uniform in [-dim/2, +dim/2], radial velocity from box center.
    localPos = vec3<f32>(
      (r0 - 0.5) * dims.x,
      (r1 - 0.5) * dims.y,
      (r2 - 0.5) * dims.z,
    );
    localDir = safeNorm3(localPos, vec3<f32>(0.0, 0.0, 1.0));
  } else {
    // SphereEmitter: spherical coordinates matching SphereEmitter.js.
    let theta = r0 * 6.28318530718;
    let phi = r1 * 3.14159265359;
    let rad = select(radiusFallback, dims.x, (dims.x > 0.0)) * r2;
    let sinPhi = sin(phi);
    let unitSphere = vec3<f32>(cos(theta) * sinPhi, sin(theta) * sinPhi, cos(phi));
    localPos = unitSphere * rad;
    localDir = safeNorm3(unitSphere, vec3<f32>(0.0, 0.0, 1.0));
  }

  let b0 = params.emitterBasis0.xyz;
  let b1 = params.emitterBasis1.xyz;
  let b2 = params.emitterBasis2.xyz;
  let hasBasis = (dot(b0, b0) + dot(b1, b1) + dot(b2, b2)) > 1e-12;
  let c0 = select(vec3<f32>(1.0, 0.0, 0.0), b0, hasBasis);
  let c1 = select(vec3<f32>(0.0, 1.0, 0.0), b1, hasBasis);
  let c2 = select(vec3<f32>(0.0, 0.0, 1.0), b2, hasBasis);

  var out: EmitterSample;
  out.worldOffset = c0 * localPos.x + c1 * localPos.y + c2 * localPos.z;
  out.worldDir = safeNorm3(
    c0 * localDir.x + c1 * localDir.y + c2 * localDir.z,
    vec3<f32>(0.0, 0.0, 1.0),
  );
  return out;
}

@compute @workgroup_size(1)
fn resetParticleIndirectArgs(@builtin(global_invocation_id) gid: vec3<u32>) {
  if (gid.x == 0u) {
    // Indexed billboard quad: indexCount = 6, instanceCount = 0, firstIndex = 0,
    // baseVertex = 0, firstInstance = 0, plus emittedThisFrame counter at [5].
    atomicStore(&indirectArgs[0], 6u);
    atomicStore(&indirectArgs[1], 0u);
    atomicStore(&indirectArgs[2], 0u);
    atomicStore(&indirectArgs[3], 0u);
    atomicStore(&indirectArgs[4], 0u);
    atomicStore(&indirectArgs[5], 0u);
  }
}

@compute @workgroup_size(256)
fn simulateAndCompactParticles(@builtin(global_invocation_id) gid: vec3<u32>) {
  let idx = gid.x;
  if (idx >= params.maxParticles) {
    return;
  }

  var p = particles[idx];
  let dt = params.deltaTime;
  var alive = p.life > 0.0 && p.age < p.life;

  if (!alive && params.emitCount > 0u) {
    let claimed = atomicAdd(&indirectArgs[5], 1u);
    if (claimed < params.emitCount) {
      let seedBase = idx * 19u + u32(params.scaleAndSeed.w * 4096.0) + claimed * 31u;
      let r0 = rand01(seedBase + 0u);
      let r1 = rand01(seedBase + 1u);
      let r2 = rand01(seedBase + 2u);
      let r3 = rand01(seedBase + 3u);
      let r4 = rand01(seedBase + 4u);

      let sample = sampleEmitterShape(r0, r1, r2);
      let speed = mix(params.lifeAndSpeedRange.z, params.lifeAndSpeedRange.w, r3);
      let life = max(1e-3, mix(params.lifeAndSpeedRange.x, params.lifeAndSpeedRange.y, r4));

      p.position = params.emitterOriginRTE + sample.worldOffset;
      p.velocity = sample.worldDir * speed;
      p.age = 0.0;
      p.life = life;
      p.color = params.startColor;
      p.scaleAndMass = vec4<f32>(
        params.scaleAndSeed.x,
        params.scaleAndSeed.x,
        params.scaleAndSeed.y,
        1.0,
      );
      alive = true;
    }
  }

  if (alive) {
    p.age = p.age + dt;
    if (p.age >= p.life) {
      p.life = 0.0;
      alive = false;
    } else {
      p.position = p.position - params.cameraDelta;
      let relVel = p.velocity - params.windVelocity;
      let drag = -params.dragCoefficient * relVel;
      p.velocity = p.velocity + (params.gravityAccel + drag) * dt;
      p.position = p.position + p.velocity * dt;

      let normAge = clamp(p.age / p.life, 0.0, 1.0);
      p.color = mix(params.startColor, params.endColor, normAge);
      p.scaleAndMass.x = mix(p.scaleAndMass.y, p.scaleAndMass.z, normAge);

      let outSlot = atomicAdd(&indirectArgs[1], 1u);
      aliveIndicesOut[outSlot] = idx;
    }
  }

  particles[idx] = p;
}

//>>// __SUBGROUP_BLOCK_START__
@compute @workgroup_size(256)
fn simulateAndCompactParticlesSubgroup(@builtin(global_invocation_id) gid: vec3<u32>) {
  let idx = gid.x;
  let inBounds = idx < params.maxParticles;

  var p: GPUParticle;
  if (inBounds) {
    p = particles[idx];
  }
  let dt = params.deltaTime;
  var alive = inBounds && p.life > 0.0 && p.age < p.life;

  if (inBounds && !alive && params.emitCount > 0u) {
    let claimed = atomicAdd(&indirectArgs[5], 1u);
    if (claimed < params.emitCount) {
      let seedBase = idx * 19u + u32(params.scaleAndSeed.w * 4096.0) + claimed * 31u;
      let r0 = rand01(seedBase + 0u);
      let r1 = rand01(seedBase + 1u);
      let r2 = rand01(seedBase + 2u);
      let r3 = rand01(seedBase + 3u);
      let r4 = rand01(seedBase + 4u);

      let sample = sampleEmitterShape(r0, r1, r2);
      let speed = mix(params.lifeAndSpeedRange.z, params.lifeAndSpeedRange.w, r3);
      let life = max(1e-3, mix(params.lifeAndSpeedRange.x, params.lifeAndSpeedRange.y, r4));

      p.position = params.emitterOriginRTE + sample.worldOffset;
      p.velocity = sample.worldDir * speed;
      p.age = 0.0;
      p.life = life;
      p.color = params.startColor;
      p.scaleAndMass = vec4<f32>(
        params.scaleAndSeed.x,
        params.scaleAndSeed.x,
        params.scaleAndSeed.y,
        1.0,
      );
      alive = true;
    }
  }

  if (alive) {
    p.age = p.age + dt;
    if (p.age >= p.life) {
      p.life = 0.0;
      alive = false;
    } else {
      p.position = p.position - params.cameraDelta;
      let relVel = p.velocity - params.windVelocity;
      let drag = -params.dragCoefficient * relVel;
      p.velocity = p.velocity + (params.gravityAccel + drag) * dt;
      p.position = p.position + p.velocity * dt;

      let normAge = clamp(p.age / p.life, 0.0, 1.0);
      p.color = mix(params.startColor, params.endColor, normAge);
      p.scaleAndMass.x = mix(p.scaleAndMass.y, p.scaleAndMass.z, normAge);
    }
  }

  // Coalesce alive-list atomic reservation across the subgroup via subgroupExclusiveAdd.
  let vote = select(0u, 1u, alive);
  let sgRank = subgroupExclusiveAdd(vote);
  let sgAliveTotal = subgroupAdd(vote);
  let isLeader = subgroupElect();
  var sgBase: u32 = 0u;
  if (isLeader && sgAliveTotal > 0u) {
    sgBase = atomicAdd(&indirectArgs[1], sgAliveTotal);
  }
  sgBase = subgroupBroadcastFirst(sgBase);

  if (alive) {
    aliveIndicesOut[sgBase + sgRank] = idx;
  }
  if (inBounds) {
    particles[idx] = p;
  }
}
//>>// __SUBGROUP_BLOCK_END__
