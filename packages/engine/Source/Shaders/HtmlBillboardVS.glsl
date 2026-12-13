#if __VERSION__ >= 300
layout(std140) uniform czm_FrameUniformBlock {
  mat4 czm_ubo_view;
  mat4 czm_ubo_projection;
  mat4 czm_ubo_viewProjection;
  mat4 czm_ubo_inverseView;
  vec4 czm_ubo_viewport;
  vec4 czm_ubo_cameraHighAndFrame;
  vec4 czm_ubo_cameraLowAndPixelRatio;
  vec4 czm_ubo_sunDirWCAndNear;
  vec4 czm_ubo_sunDirECAndFar;
  vec4 czm_ubo_reservedTail;
};
#endif

in vec2 a_corner;
uniform mat4 u_vpRte;
uniform vec4 u_centerRelEye;
uniform vec4 u_sizeAndOffset;
uniform vec4 u_viewportSize;

out vec2 v_uv;

void main() {
  #if __VERSION__ >= 300
  vec4 clipCenter = u_vpRte * vec4(u_centerRelEye.xyz, 1.0) + (czm_ubo_viewProjection * vec4(0.0, 0.0, 0.0, 1.0)) * 0.0;
  #else
  vec4 clipCenter = u_vpRte * vec4(u_centerRelEye.xyz, 1.0);
  #endif
  vec2 vp = max(vec2(1.0), u_viewportSize.xy);
  vec2 pxHalf = 0.5 * u_sizeAndOffset.xy * u_centerRelEye.w;
  vec2 ndcOffset = vec2(
    (a_corner.x * pxHalf.x + u_sizeAndOffset.z) * 2.0 / vp.x,
    (a_corner.y * pxHalf.y + u_sizeAndOffset.w) * 2.0 / vp.y
  );
  vec4 clipPos = clipCenter;
  clipPos.x += ndcOffset.x * clipCenter.w;
  clipPos.y += ndcOffset.y * clipCenter.w;
  gl_Position = clipPos;
  v_uv = vec2(a_corner.x * 0.5 + 0.5, a_corner.y * 0.5 + 0.5);
}
