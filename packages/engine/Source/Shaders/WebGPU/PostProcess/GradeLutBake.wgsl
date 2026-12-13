// Compute bake + tetrahedral apply kernels for 32^3 Oklab perceptual grading LUT.

struct GradeLutBakeUniforms {
  // x: lutSize (32), y: contrast, z: saturation, w: warmth
  params: vec4<f32>,
  // x: tint, y: hdrScale, z: shadowLift, w: highlightRoll
  tone: vec4<f32>,
};

@group(0) @binding(0) var lutOutTex: texture_storage_3d<rgba16float, write>;
@group(0) @binding(1) var<uniform> bake: GradeLutBakeUniforms;

fn srgbToLinear(c: vec3<f32>) -> vec3<f32> {
  return pow(max(c, vec3<f32>(0.0)), vec3<f32>(2.2));
}

fn linearToOklab(c: vec3<f32>) -> vec3<f32> {
  let l = pow(max(dot(vec3<f32>(0.41222147, 0.53633254, 0.05144599), c), 0.0), 0.33333334);
  let m = pow(max(dot(vec3<f32>(0.21190350, 0.68069955, 0.10739696), c), 0.0), 0.33333334);
  let s = pow(max(dot(vec3<f32>(0.08830246, 0.28171884, 0.62997870), c), 0.0), 0.33333334);
  return vec3<f32>(
    0.21045426 * l + 0.79361779 * m - 0.00407205 * s,
    1.97799850 * l - 2.42859221 * m + 0.45059371 * s,
    0.02590404 * l + 0.78277177 * m - 0.80867577 * s,
  );
}

fn oklabToLinear(lab: vec3<f32>) -> vec3<f32> {
  let l_ = lab.x + 0.39633778 * lab.y + 0.21580376 * lab.z;
  let m_ = lab.x - 0.10556135 * lab.y - 0.06385417 * lab.z;
  let s_ = lab.x - 0.08948418 * lab.y - 1.29148555 * lab.z;
  let l = l_ * l_ * l_;
  let m = m_ * m_ * m_;
  let s = s_ * s_ * s_;
  return max(
    vec3<f32>(
      4.07674166 * l - 3.30771159 * m + 0.23096993 * s,
      -1.26843800 * l + 2.60975740 * m - 0.34131940 * s,
      -0.00419609 * l - 0.70341861 * m + 1.70761470 * s,
    ),
    vec3<f32>(0.0),
  );
}

@compute @workgroup_size(4, 4, 4)
fn bakeMain(@builtin(global_invocation_id) gid: vec3<u32>) {
  let n = u32(max(bake.params.x, 1.0));
  if (gid.x >= n || gid.y >= n || gid.z >= n) {
    return;
  }
  let inv = 1.0 / max(f32(n - 1u), 1.0);
  // Square the coordinate along each channel so dark values get quadratically
  // higher LUT resolution (sqrt(L_oklab) perception warp).
  let u = vec3<f32>(gid) * inv;
  let cIn = u * u * max(bake.tone.y, 1.0);
  var lab = linearToOklab(cIn);
  let pivot = 0.58;
  let k = max(bake.params.y, 0.1);
  let dL = lab.x - pivot;
  lab.x = max(0.0, pivot + (dL * k) / (1.0 + abs(dL) * max(k - 1.0, 0.0) * 0.8));
  lab.x += bake.tone.z * (1.0 - smoothstep(0.0, 0.45, lab.x)) * 0.12;
  lab.x -= bake.tone.w * smoothstep(0.6, 1.0, lab.x) * 0.1;
  lab.y = lab.y * max(bake.params.z, 0.0) + bake.params.w * 0.04;
  lab.z = lab.z * max(bake.params.z, 0.0) + bake.tone.x * 0.04;
  let graded = oklabToLinear(lab);
  textureStore(lutOutTex, vec3<i32>(gid), vec4<f32>(graded, 1.0));
}
