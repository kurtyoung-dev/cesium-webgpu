// Persistent world-scrolling 4-channel vessel wake accumulation compute shader.
// R = aerated foam density, G = Kelvin displacement height, B/A = horizontal chop velocity.

struct WakeScrollUniforms {
  // xy: scroll texel delta, z: decay factor [0..1], w: texelMeters
  scrollAndDecay: vec4<f32>,
  // x: emitterCount, y: gridSize, z: gridHalfExtentM, w: dtSeconds
  gridInfo: vec4<f32>,
  east: vec4<f32>,
  north: vec4<f32>,
};

struct OceanVesselEmitter {
  posRteAndSpeed: vec4<f32>,
  headingAndLength: vec4<f32>,
  params: vec4<f32>,
};

@group(0) @binding(0) var wakePrevTex: texture_2d<f32>;
@group(0) @binding(1) var wakeNextTex: texture_storage_2d<rgba16float, write>;
@group(0) @binding(2) var<uniform> cfg: WakeScrollUniforms;
@group(0) @binding(3) var<storage, read> emitters: array<OceanVesselEmitter, 16>;

const TAN_KELVIN_HALF_ANGLE: f32 = 0.35355339; // 1/sqrt(8) -> 19.47 deg half-wedge

@compute @workgroup_size(8, 8, 1)
fn scrollMain(@builtin(global_invocation_id) gid: vec3<u32>) {
  let size = u32(max(cfg.gridInfo.y, 1.0));
  if (gid.x >= size || gid.y >= size) {
    return;
  }

  let dims = vec2<i32>(i32(size), i32(size));
  let prevCoord = vec2<i32>(gid.xy) + vec2<i32>(round(cfg.scrollAndDecay.xy));
  var acc = vec4<f32>(0.0);
  if (
    prevCoord.x >= 0 &&
    prevCoord.y >= 0 &&
    prevCoord.x < dims.x &&
    prevCoord.y < dims.y
  ) {
    acc = textureLoad(wakePrevTex, prevCoord, 0) * clamp(cfg.scrollAndDecay.z, 0.0, 0.995);
  }

  let halfExt = max(cfg.gridInfo.z, 1.0);
  let uv = (vec2<f32>(gid.xy) + vec2<f32>(0.5)) / f32(size);
  let cellOffsetEN = (uv - vec2<f32>(0.5)) * (2.0 * halfExt);
  let eCount = min(i32(cfg.gridInfo.x), 16);

  for (var i: i32 = 0; i < 16; i++) {
    if (i >= eCount) { break; }
    let em = emitters[i];
    let speed = em.posRteAndSpeed.w;
    let inten = em.params.x;
    if (inten <= 1.0e-4) { continue; }
    let hullLen = max(em.headingAndLength.w, 2.0);
    let beam = max(em.params.y, 1.0);
    let shipEN = vec2<f32>(
      dot(em.posRteAndSpeed.xyz, cfg.east.xyz),
      dot(em.posRteAndSpeed.xyz, cfg.north.xyz),
    );
    let hENRaw = vec2<f32>(
      dot(em.headingAndLength.xyz, cfg.east.xyz),
      dot(em.headingAndLength.xyz, cfg.north.xyz),
    );
    let hLenSq = dot(hENRaw, hENRaw);
    let fwd = select(vec2<f32>(1.0, 0.0), hENRaw * inverseSqrt(max(hLenSq, 1.0e-8)), hLenSq > 1.0e-8);
    let right = vec2<f32>(fwd.y, -fwd.x);
    let rel = cellOffsetEN - shipEN;
    let sAlong = -dot(rel, fwd); // positive astern of bow
    let lat = dot(rel, right);

    if (sAlong >= -beam * 0.6 && sAlong <= hullLen * 12.0) {
      let wedgeCenter = max(sAlong, 0.0) * TAN_KELVIN_HALF_ANGLE;
      let armDist = abs(abs(lat) - wedgeCenter);
      let armWidth = max(beam * 0.45 + 0.06 * max(sAlong, 0.0), cfg.scrollAndDecay.w * 1.25);
      let kelvinArm = exp(-(armDist * armDist) / (armWidth * armWidth));
      let washWidth = max(beam * 0.5 + 0.04 * max(sAlong, 0.0), cfg.scrollAndDecay.w);
      let sternWash = exp(-(lat * lat) / (washWidth * washWidth)) * smoothstep(hullLen * 0.35, hullLen * 0.8, sAlong);
      let longFade = exp(-max(sAlong, 0.0) / max(hullLen * 5.0, 20.0));
      let speedGate = clamp(speed / 6.0, 0.15, 1.5);
      let phase = max(sAlong, 0.0) * 0.45 - em.params.z * 2.5;
      let waveH = (kelvinArm * cos(phase) * 0.45 + sternWash * 0.12) * longFade * speedGate * inten;
      let foam = clamp((kelvinArm * 0.65 + sternWash * 0.85) * longFade * speedGate * inten, 0.0, 1.0);
      let chopVel = (right * sign(lat) * kelvinArm * 0.6 + (-fwd) * sternWash * 0.5) * speedGate * inten;
      acc.r = max(acc.r, foam);
      acc.g = clamp(acc.g + waveH * clamp(cfg.gridInfo.w * 4.0, 0.15, 1.0), -2.5, 2.5);
      acc.b = clamp(acc.b + chopVel.x * 0.25, -8.0, 8.0);
      acc.a = clamp(acc.a + chopVel.y * 0.25, -8.0, 8.0);
    }
  }

  textureStore(wakeNextTex, vec2<i32>(gid.xy), acc);
}
