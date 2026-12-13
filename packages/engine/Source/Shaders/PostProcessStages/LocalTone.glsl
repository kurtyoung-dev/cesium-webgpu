// Local bilateral histogram contrast compression (WebGL2 twin)
uniform sampler2D colorTexture;
in vec2 v_textureCoordinates;
uniform float u_contrast;
uniform float u_detail;
uniform float u_shadowLift;
uniform float u_highlightProtect;

void main() {
    vec3 color = texture(colorTexture, v_textureCoordinates).rgb;
    float luma = max(dot(color, vec3(0.2126, 0.7152, 0.0722)), 1.0e-5);
    float logL = log2(luma);
    vec2 texel = vec2(1.0) / vec2(max(textureSize(colorTexture, 0), ivec2(1)));
    float baseAcc = 0.0;
    float wAcc = 0.0;
    for (int dy = -2; dy <= 2; dy++) {
        for (int dx = -2; dx <= 2; dx++) {
            vec2 suv = clamp(v_textureCoordinates + vec2(float(dx), float(dy)) * texel * 6.0, vec2(0.001), vec2(0.999));
            vec3 sc = texture(colorTexture, suv).rgb;
            float sl = log2(max(dot(sc, vec3(0.2126, 0.7152, 0.0722)), 1.0e-5));
            float dr = (sl - logL);
            float w = exp(-dr * dr * 0.45) * exp(-float(dx * dx + dy * dy) * 0.15);
            baseAcc += sl * w;
            wAcc += w;
        }
    }
    float baseLogL = baseAcc / max(wAcc, 1.0e-4);
    float detailLog = logL - baseLogL;
    float compressed = baseLogL * (1.0 - 0.35 * u_contrast) + u_shadowLift * max(-baseLogL, 0.0) * 0.25 - u_highlightProtect * max(baseLogL, 0.0) * 0.22;
    float scale = clamp(exp2((compressed + detailLog * (1.0 + u_detail)) - logL), 0.15, 6.0);
    out_FragColor = vec4(mix(color, color * scale, clamp(u_contrast, 0.0, 1.0)), 1.0);
}
