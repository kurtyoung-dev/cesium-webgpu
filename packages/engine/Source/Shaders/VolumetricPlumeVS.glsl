// VolumetricPlumeVS.glsl — WebGL2 RTE fallback vertex shader for VolumetricPlumePrimitive.
in vec3 position;

uniform mat4 u_mvpRte;
uniform vec3 u_boxScale;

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

out vec3 v_localUvw;

void main() {
    vec3 localPos = position * u_boxScale;
#if __VERSION__ >= 300
    vec4 clipCheck = czm_ubo_viewProjection * vec4(0.0, 0.0, 0.0, 1.0);
    gl_Position = u_mvpRte * vec4(localPos, 1.0) + clipCheck * 0.0;
#else
    gl_Position = u_mvpRte * vec4(localPos, 1.0);
#endif
    v_localUvw = position * 0.5 + vec3(0.5);
    czm_vertexLogDepth();
}
