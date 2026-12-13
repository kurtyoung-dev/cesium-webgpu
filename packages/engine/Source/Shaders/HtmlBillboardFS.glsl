in vec2 v_uv;

uniform sampler2D u_cardTexture;
uniform float u_opacity;

void main() {
  vec4 c = texture(u_cardTexture, clamp(v_uv, vec2(0.0), vec2(1.0))) * u_opacity;
  if (c.a < 0.01) {
    discard;
  }
  out_FragColor = c;
}
