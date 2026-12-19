//>>ifdef CLOUD_REALIZED_PREVIEW
// With no weather source or clipmap, there is no ridge signal. Keep the
// coverage-dependent wisp extinction in the shared orbital march.
fn cloudOrbitalRelief(
  mid: vec3<f32>, height: f32, sun: vec3<f32>,
) -> vec3<f32> {
  return vec3<f32>(0.0, 0.0, 1.0 - smoothstep(0.18, 0.52, cloud.coverage));
}
//>>endif
