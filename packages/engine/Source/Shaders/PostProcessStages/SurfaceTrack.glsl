// Analytical screen-space snow/mud track deformation composite stage (WebGL2 twin)
uniform sampler2D colorTexture;
uniform sampler2D depthTexture;
uniform vec3 u_eastWC;
uniform vec3 u_northWC;
uniform vec3 u_upWC;
uniform vec3 u_sunDirectionWC;
uniform float u_strength;
uniform vec4 u_stamp0;
uniform vec4 u_stamp1;
in vec2 v_textureCoordinates;

vec2 evalStampRelief(vec2 relEN, vec4 st) {
    if (st.w <= 0.0) {
        return vec2(0.0);
    }
    float cH = cos(st.z);
    float sH = sin(st.z);
    vec2 d = relEN - st.xy;
    float fwd = d.x * cH + d.y * sH;
    float lat = abs(-d.x * sH + d.y * cH);
    float hw = max(st.w, 0.25);
    if (abs(fwd) > hw * 2.5 || lat > hw * 2.0) {
        return vec2(0.0);
    }
    float along = 1.0 - smoothstep(hw * 0.8, hw * 2.4, abs(fwd));
    float trough = (1.0 - smoothstep(hw * 0.5, hw * 0.95, lat)) * along * 0.85;
    float bermDist = abs(lat - hw * 1.45) / max(hw * 0.65, 0.2);
    float berm = max(0.0, 1.0 - bermDist * bermDist) * along * 0.725;
    return vec2(-trough, berm);
}

void main() {
    vec3 baseCol = texture(colorTexture, v_textureCoordinates).rgb;
    if (u_strength <= 1.0e-5) {
        out_FragColor = vec4(baseCol, 1.0);
        return;
    }
    float rawD = czm_readDepth(depthTexture, v_textureCoordinates);
    if (rawD >= 0.999999) {
        out_FragColor = vec4(baseCol, 1.0);
        return;
    }
    vec4 eyePos = czm_windowToEyeCoordinates(gl_FragCoord.xy, rawD);
    vec3 relWC = czm_inverseViewRotation * (eyePos.xyz / max(abs(eyePos.w), 1.0e-6));
    vec2 relEN = vec2(dot(relWC, u_eastWC), dot(relWC, u_northWC));
    vec2 t0 = evalStampRelief(relEN, u_stamp0);
    vec2 t1 = evalStampRelief(relEN, u_stamp1);
    float trough = min(t0.x, t1.x);
    float berm = max(t0.y, t1.y);
    float ao = 1.0 - clamp(-trough * 0.45 * u_strength, 0.0, 0.65);
    float nDotL = clamp(dot(normalize(u_upWC), normalize(u_sunDirectionWC)), 0.0, 1.0);
    float lit = berm * (0.15 + 0.85 * nDotL) * 0.28 * u_strength;
    out_FragColor = vec4(baseCol * ao + vec3(lit * 0.94, lit * 0.97, lit), 1.0);
}
