in vec3 position;
out vec3 v_texCoord;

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

void main()
{
    vec3 p = czm_viewRotation * (czm_temeToPseudoFixed * (czm_entireFrustum.y * position));
#if __VERSION__ >= 300
    gl_Position = czm_ubo_projection * vec4(p, 1.0);
#else
    gl_Position = czm_projection * vec4(p, 1.0);
#endif
    v_texCoord = position.xyz;
}
