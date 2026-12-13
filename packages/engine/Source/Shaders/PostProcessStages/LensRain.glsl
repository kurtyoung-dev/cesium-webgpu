// Optical camera-lens Furmidge rain droplets with slip advection (WebGL2 twin)
uniform sampler2D colorTexture;
uniform float u_timeSeconds;
uniform float u_intensity;
uniform float u_aspectRatio;
uniform float u_defocus;
uniform float u_dropletDensity;
in vec2 v_textureCoordinates;

vec2 rainHash2(vec2 p) {
    return fract(sin(vec2(dot(p, vec2(127.1, 311.7)), dot(p, vec2(269.5, 183.3)))) * 43758.5453);
}

vec3 dropLayer(vec2 uv, float scale, float t) {
    // Advect continuous grid before cell assignment so droplets never clip at cell boundaries.
    vec2 stAdv = uv * vec2(u_aspectRatio, 1.0) * scale - vec2(0.0, t * 0.24);
    vec2 h = rainHash2(floor(stAdv));
    float cyc = fract(t * (0.25 + 0.30 * h.x) + h.y);
    float slip = smoothstep(0.35, 0.95, cyc);
    vec2 dropOffset = (h - vec2(0.5)) * 0.28 + vec2(sin(cyc * 6.283 + h.x * 6.283) * 0.04 * slip, (slip - 0.5) * 0.18);
    vec2 d = (fract(stAdv) - vec2(0.5)) - dropOffset;
    float rad = 0.165 * clamp(0.68 + 0.32 * h.y, 0.55, 1.0);
    float mask = smoothstep(rad, rad * 0.55, length(d * vec2(1.08, 0.90)));
    return vec3((d / max(rad, 1.0e-3)) * mask, mask);
}

void main() {
    vec3 baseCol = texture(colorTexture, v_textureCoordinates).rgb;
    if (u_intensity <= 1.0e-5) {
        out_FragColor = vec4(baseCol, 1.0);
        return;
    }
    vec3 d1 = dropLayer(v_textureCoordinates, max(u_dropletDensity, 6.0), u_timeSeconds);
    vec2 uvR = clamp(v_textureCoordinates - d1.xy * 0.018 * u_intensity * max(u_defocus, 1.0), vec2(0.001), vec2(0.999));
    vec3 refr = texture(colorTexture, uvR).rgb;
    out_FragColor = vec4(mix(baseCol, refr * (1.0 + 0.08 * d1.z), clamp(d1.z * u_intensity, 0.0, 1.0)), 1.0);
}
