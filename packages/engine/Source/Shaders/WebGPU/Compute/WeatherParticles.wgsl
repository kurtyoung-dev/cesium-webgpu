// Particle positions stay relative to the camera in world orientation. The CPU
// subtracts successive camera positions in FP64. East, north and geodetic up
// orient spawning, gravity, turbulence and ground tests within this small frame.

struct Particle {
  position: vec3<f32>,
  lifetime: f32,
  velocity: vec3<f32>,
  size: f32,
};

struct WeatherParams {
  cameraDelta: vec3<f32>,
  deltaTime: f32,           // Fixed simulation step, in seconds.
  wind: vec4<f32>,          // World direction and speed in m/s.
  gravity: vec4<f32>,       // Geodetic down and acceleration in m/s².
  spawnVolume: vec4<f32>,   // Half extents (east, up, north) and slot count.
  typeParams: vec4<f32>,    // Type, emission intensity, lifetime and size. A
                            // fractional half on the type selects the storm rain look.
  groundParams: vec4<f32>,  // Ground height relative to eye, turbulence, range, tick.
  eastAndSteps: vec4<f32>,  // East and tick count. A negative count reseeds.
};

@group(0) @binding(0) var<storage, read_write> particles: array<Particle>;
@group(0) @binding(1) var<uniform> params: WeatherParams;

const TICK_MASK = 0x00ffffffu;

fn pcgHash(input: u32) -> u32 {
  let state = input * 747796405u + 2891336453u;
  let word = ((state >> ((state >> 28u) + 4u)) ^ state) * 277803737u;
  return (word >> 22u) ^ word;
}

fn randomFloat(seed: u32) -> f32 {
  return f32(pcgHash(seed) >> 8u) * (1.0 / 16777216.0);
}

// The slot and tick identify emission independently of dispatch or frame rate.
fn emissionSeed(slot: u32, tick: u32) -> u32 {
  return pcgHash(slot) ^ pcgHash(tick + 0x9e3779b9u);
}

fn outsideVolume(position: vec3<f32>, up: vec3<f32>, isVirga: bool) -> bool {
  let range = select(params.groundParams.z, max(params.groundParams.z, 1450.0), isVirga);
  return dot(position, up) < params.groundParams.x || dot(position, position) > range * range;
}

fn spawnParticle(slot: u32, seed: u32, up: vec3<f32>, east: vec3<f32>, north: vec3<f32>) -> Particle {
  var p: Particle;
  let extents = params.spawnVolume.xyz;
  let floor = max(-extents.y, params.groundParams.x);
  if (floor >= extents.y) { return p; }

  let weatherKind = u32(params.typeParams.x);
  let stormLook = fract(params.typeParams.x) > 0.25;
  let isVirga = stormLook && weatherKind == 0u && slot < 2048u;
  if (isVirga) {
    // Distant translucent rain-virga curtain ribbons in a 180..1,250 m outer annulus.
    let ang = randomFloat(seed + 1u) * 6.2831853;
    let dist = mix(180.0, 1250.0, sqrt(randomFloat(seed + 3u)));
    let virgaUp = mix(max(floor, -90.0), max(extents.y, 320.0), randomFloat(seed + 2u));
    p.position = east * (cos(ang) * dist) + north * (sin(ang) * dist) + up * virgaUp;
    let speed = randomFloat(seed + 4u);
    let windSlant = params.wind.xyz * clamp(params.wind.w * 0.48, 2.6, 8.0);
    p.velocity = windSlant - up * (10.0 + 6.0 * speed);
    // Negative size tags outer virga ribbons so WeatherParticleRender widens them & bypasses near rainFarFade.
    p.size = -max(params.typeParams.w, 0.5) * (0.9 + 1.3 * speed);
    p.lifetime = params.typeParams.z * (1.2 + 0.8 * speed);
    return p;
  }

  // Distribute births through the visible column. Falling only from its top
  // can exhaust short particle lifetimes before they reach the viewer.
  let eastOffset = (2.0 * randomFloat(seed + 1u) - 1.0) * extents.x;
  let upOffset = mix(floor, extents.y, randomFloat(seed + 2u));
  let northOffset = (2.0 * randomFloat(seed + 3u) - 1.0) * extents.z;
  p.position = east * eastOffset + up * upOffset + north * northOffset;
  let speed = randomFloat(seed + 4u);
  let lateral = east * (speed - 0.5) + north * (randomFloat(seed + 5u) - 0.5);
  let size = params.typeParams.w;
  switch (weatherKind) {
    case 0u: {  // Rain
      if (stormLook) {
        // Storm rain with a 12-25 deg wind-driven slant.
        let windSlant = params.wind.xyz * clamp(params.wind.w * 0.45, 2.4, 7.5);
        p.velocity = windSlant + lateral * 1.8 - up * (10.0 + 12.0 * speed);
      } else {
        p.velocity = lateral * 2.0 - up * (8.0 + 12.0 * speed);
      }
      p.size = size * (0.8 + 0.4 * speed);
    }
    case 1u: {  // Snow
      p.velocity = lateral * 3.0 - up * (0.5 + 1.5 * speed);
      p.size = size * (0.5 + speed);
    }
    case 2u: {  // Fog
      p.velocity = lateral * 0.5 + up * (randomFloat(seed + 6u) - 0.5) * 0.1;
      p.size = size * (2.0 + speed * 4.0);
    }
    default: {  // Hail
      p.velocity = lateral * 1.5 - up * (10.0 + 15.0 * speed);
      p.size = size * (1.2 + speed * 0.8);
    }
  }
  p.lifetime = params.typeParams.z * (0.5 + speed);
  return p;
}

fn advanceParticle(particle: Particle, tick: u32, up: vec3<f32>, east: vec3<f32>, north: vec3<f32>) -> Particle {
  var p = particle;
  let dt = params.deltaTime;
  let local = vec3<f32>(dot(p.position, east), dot(p.position, up), dot(p.position, north));
  let phase = f32(tick) * dt * 0.5;
  let noise = sin(local * 0.01 + phase) * cos(local.zxy * 0.013 + phase * 1.3) * params.groundParams.y;
  let turbulence = east * noise.x + up * noise.y + north * noise.z;
  let wind = params.wind.xyz * params.wind.w;
  p.velocity += (params.gravity.xyz * params.gravity.w + wind * 0.1) * dt;
  switch (u32(params.typeParams.x)) {
    case 0u: { p.velocity += turbulence * 0.5 * dt; }
    case 1u: { p.velocity = (p.velocity + turbulence * 3.0 * dt) * (1.0 - 2.0 * dt); }
    case 2u: {
      let drift = turbulence * 0.5 + wind;
      p.velocity = drift - up * dot(drift, up) * 0.9;
    }
    default: { p.velocity += turbulence * 0.3 * dt; }
  }
  p.position += p.velocity * dt;
  p.lifetime -= dt;
  if (outsideVolume(p.position, up, p.size < 0.0)) { p.lifetime = 0.0; }
  return p;
}

@compute @workgroup_size(256)
fn updateParticles(@builtin(global_invocation_id) gid: vec3<u32>) {
  let slot = gid.x;
  if (slot >= u32(params.spawnVolume.w)) { return; }
  let up = -params.gravity.xyz;
  let east = params.eastAndSteps.xyz;
  let north = cross(up, east);
  let lastTick = u32(params.groundParams.w);
  let intensity = params.typeParams.y;
  var p: Particle;

  if (params.eastAndSteps.w < 0.0) {
    // A seek or teleport starts a deterministic spatial population at the
    // target tick. Spread ages so the whole column does not fade in together.
    let seed = emissionSeed(slot, lastTick);
    if (randomFloat(seed) < intensity) {
      p = spawnParticle(slot, seed, up, east, north);
      p.lifetime *= randomFloat(seed + 7u);
    }
  } else {
    p = particles[slot];
    if (p.lifetime > 0.0) {
      // Translate once per camera move, including when the clock is paused.
      p.position -= params.cameraDelta;
      if (outsideVolume(p.position, up, p.size < 0.0)) { p.lifetime = 0.0; }
    }
    let count = u32(min(params.eastAndSteps.w, 30.0));
    let probability = intensity * params.deltaTime * 10.0;
    for (var i = 0u; i < count; i++) {
      let tick = (lastTick + 1u - count + i) & TICK_MASK;
      if (p.lifetime > 0.0) { p = advanceParticle(p, tick, up, east, north); }
      if (p.lifetime <= 0.0) {
        let seed = emissionSeed(slot, tick);
        if (randomFloat(seed) < probability) { p = spawnParticle(slot, seed, up, east, north); }
      }
    }
  }
  particles[slot] = p;
}
