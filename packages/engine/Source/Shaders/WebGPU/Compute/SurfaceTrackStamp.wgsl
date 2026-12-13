// Toroidal 2048x2048 0.25m snow/mud vehicle & landing-gear track deformation compute shader.
// Writes mass-conserving trough (< 0) and lateral displaced berm (> 0) pairs via pack2x16float.

struct TrackStampUniforms {
  // x: texelsPerMeter (4.0), y: gridSize (2048), z: decayFactor, w: emitterCount
  gridParams: vec4<f32>,
  // xy: camera-anchor scroll in texels, z: activeFlag, w: rainReset
  scrollAndMode: vec4<f32>,
  // Per-stamp records: xy = world-relative pos (m), z = headingRad, w = halfWidthM
  stamps: array<vec4<f32>, 8>,
};

@group(0) @binding(0) var<uniform> cfg: TrackStampUniforms;
@group(0) @binding(1) var<storage, read_write> trackCells: array<u32>;

@compute @workgroup_size(8, 8, 1)
fn clearMain(@builtin(global_invocation_id) gid: vec3<u32>) {
  let size = u32(max(cfg.gridParams.y, 1.0));
  if (gid.x >= size || gid.y >= size) {
    return;
  }
  trackCells[gid.y * size + gid.x] = pack2x16float(vec2<f32>(0.0, 0.0));
}

@compute @workgroup_size(8, 8, 1)
fn stampMain(@builtin(global_invocation_id) gid: vec3<u32>) {
  let size = u32(max(cfg.gridParams.y, 1.0));
  if (gid.x >= size || gid.y >= size) {
    return;
  }
  let idx = gid.y * size + gid.x;
  var cur = unpack2x16float(trackCells[idx]) * clamp(cfg.gridParams.z, 0.0, 0.999);

  let invScale = 1.0 / max(cfg.gridParams.x, 1.0e-3);
  let halfSizeM = f32(size) * 0.5 * invScale;
  let cellM = (vec2<f32>(gid.xy) + vec2<f32>(0.5)) * invScale - vec2<f32>(halfSizeM);
  let count = min(i32(cfg.gridParams.w), 8);

  for (var i: i32 = 0; i < 8; i++) {
    if (i >= count) { break; }
    let s = cfg.stamps[i];
    let cH = cos(s.z);
    let sH = sin(s.z);
    let d = cellM - s.xy;
    let fwdDist = d.x * cH + d.y * sH;
    let latDist = abs(-d.x * sH + d.y * cH);
    let hw = max(s.w, 0.25);
    if (abs(fwdDist) <= hw * 2.5 && latDist <= hw * 2.0) {
      let along = 1.0 - smoothstep(hw * 0.8, hw * 2.4, abs(fwdDist));
      // Mass-conserving trough + two lateral displaced berms (integral(berm - trough) ~= 0)
      let troughMask = 1.0 - smoothstep(hw * 0.5, hw * 0.95, latDist);
      let bermCenter = hw * 1.45;
      let bermDist = abs(latDist - bermCenter) / max(hw * 0.65, 0.2);
      let bermMask = max(0.0, 1.0 - bermDist * bermDist);
      cur.x = min(cur.x, -troughMask * along * 0.85);
      cur.y = max(cur.y, bermMask * along * 0.725);
    }
  }

  trackCells[idx] = pack2x16float(clamp(cur, vec2<f32>(-1.0, 0.0), vec2<f32>(0.0, 1.0)));
}
