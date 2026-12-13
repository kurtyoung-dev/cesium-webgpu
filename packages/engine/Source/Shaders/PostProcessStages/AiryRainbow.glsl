// Wave-optical Airy spectral rainbow LUT stage (WebGL2 twin)
uniform sampler2D colorTexture;
uniform sampler2D depthTexture;
uniform sampler2D u_airyLutTex;
uniform vec3 u_sunDirectionWC;
uniform float u_intensity;
uniform float u_dropletRadiusMm;
in vec2 v_textureCoordinates;

void main() {
    vec3 color = texture(colorTexture, v_textureCoordinates).rgb;
    if (u_intensity <= 1.0e-5) {
        out_FragColor = vec4(color, 1.0);
        return;
    }
    vec4 rayEC = czm_windowToEyeCoordinates(gl_FragCoord.xy, 1.0);
    vec3 dirEC = normalize(rayEC.xyz / max(abs(rayEC.w), 1.0e-6));
    vec3 dirWC = normalize((czm_inverseViewRotation * dirEC));
    float cosAnti = clamp(dot(dirWC, -normalize(u_sunDirectionWC)), -1.0, 1.0);
    float deg = degrees(acos(cosAnti));
    if (deg < 38.0 || deg > 54.0) {
        out_FragColor = vec4(color, 1.0);
        return;
    }
    float rawD = czm_readDepth(depthTexture, v_textureCoordinates);
    float depthW = mix(0.45, 1.0, clamp(rawD, 0.0, 1.0));
    float u = clamp((deg - 38.0) / 16.0, 0.0, 1.0);
    float v = clamp((u_dropletRadiusMm - 0.15) / 1.30, 0.0, 1.0);
    vec4 lut = texture(u_airyLutTex, vec2(u, v));
    out_FragColor = vec4(color * (1.0 - lut.a * clamp(u_intensity, 0.0, 1.0)) + lut.rgb * (u_intensity * depthW * 0.55), 1.0);
}
