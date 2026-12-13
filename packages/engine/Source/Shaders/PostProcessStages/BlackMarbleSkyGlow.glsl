// Four-altitude Black Marble night city skyglow dome stage (WebGL2 twin)
uniform sampler2D colorTexture;
uniform float u_nightFactor;
uniform float u_intensity;
uniform float u_cameraAltitudeMeters;
uniform vec4 u_contributor0;
uniform vec4 u_contributor1;
in vec2 v_textureCoordinates;

vec3 accumCity(vec3 rayWC, vec4 c, float altW) {
    if (abs(c.w) <= 1.0e-5) {
        return vec3(0.0);
    }
    float dist = max(length(c.xyz), 1.0);
    float align = max(dot(rayWC, c.xyz / dist), 0.0);
    float halo = pow(align, 6.0) * 0.65 + pow(align, 2.0) * 0.35;
    vec3 tint = c.w >= 0.0 ? vec3(1.0, 0.62, 0.24) : vec3(0.88, 0.78, 0.62);
    return tint * (abs(c.w) * halo / (1.0 + dist * dist * 1.2e-10) * altW);
}

void main() {
    vec3 color = texture(colorTexture, v_textureCoordinates).rgb;
    float gate = clamp(u_nightFactor * u_intensity, 0.0, 2.0);
    if (gate <= 1.0e-5) {
        out_FragColor = vec4(color, 1.0);
        return;
    }
    vec4 rayEC = czm_windowToEyeCoordinates(gl_FragCoord.xy, 1.0);
    vec3 rayWC = normalize(czm_inverseViewRotation * normalize(rayEC.xyz / max(abs(rayEC.w), 1.0e-6)));
    float h = max(u_cameraAltitudeMeters, 0.0);
    float altW = 0.42 * exp(-h / 1800.0) + 0.30 * exp(-abs(h - 1500.0) / 3500.0) + 0.19 * exp(-abs(h - 4500.0) / 7000.0) + 0.09 * exp(-abs(h - 15000.0) / 14000.0);
    vec3 glow = accumCity(rayWC, u_contributor0, altW) + accumCity(rayWC, u_contributor1, altW);
    out_FragColor = vec4(color + glow * (gate * 0.28), 1.0);
}
