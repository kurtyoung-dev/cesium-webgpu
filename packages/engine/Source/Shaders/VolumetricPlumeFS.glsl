// VolumetricPlumeFS.glsl — WebGL2 analytical Beer-Lambert + HG + heat plume fallback.
in vec3 v_localUvw;

uniform vec4 u_cameraLocal;
uniform vec4 u_sunAndPhase;
uniform vec4 u_baseColor;
uniform vec4 u_heatAndTime;

float hgPhase(float cosTheta, float g) {
    float g2 = g * g;
    float denom = max(1.0 + g2 - 2.0 * g * cosTheta, 0.001);
    return (1.0 - g2) / (4.0 * 3.14159265 * pow(denom, 1.5));
}

void main() {
    vec3 exitUvw = clamp(v_localUvw, vec3(0.0), vec3(1.0));
    vec3 rayOrigin = u_cameraLocal.xyz;
    vec3 rayVec = exitUvw - rayOrigin;
    float rayVecLenSq = dot(rayVec, rayVec);
    if (rayVecLenSq <= 1.0e-10) {
        discard;
    }
    float rayDist = sqrt(rayVecLenSq);
    vec3 rayDir = rayVec / rayDist;
    vec3 signDir = mix(vec3(1.0), vec3(-1.0), lessThan(rayDir, vec3(0.0)));
    vec3 safeDir = mix(rayDir, signDir * 1.0e-6, lessThan(abs(rayDir), vec3(1.0e-6)));
    vec3 invDir = 1.0 / safeDir;
    vec3 t0 = (vec3(0.0) - rayOrigin) * invDir;
    vec3 t1 = (vec3(1.0) - rayOrigin) * invDir;
    vec3 tSmall = min(t0, t1);
    vec3 tLarge = max(t0, t1);
    float tNear = max(max(tSmall.x, tSmall.y), tSmall.z);
    float tFar = min(min(tLarge.x, tLarge.y), tLarge.z);
    float tEnter = max(tNear, 0.0);
    float tExit = max(tFar, tEnter);
    float raySpan = tExit - tEnter;
    if (raySpan <= 1.0e-4) {
        discard;
    }
    float phase = hgPhase(dot(rayDir, normalize(u_sunAndPhase.xyz)), clamp(u_sunAndPhase.w, -0.85, 0.85));

    vec3 accum = vec3(0.0);
    float transmittance = 1.0;
    float sigma = max(u_cameraLocal.w, 0.1);
    float timeSec = u_heatAndTime.y;
    const int STEPS = 12;
    float stepLen = raySpan / float(STEPS);

    for (int i = 0; i < STEPS; ++i) {
        vec3 uvw = rayOrigin + rayDir * (tEnter + (float(i) + 0.5) * stepLen);
        if (any(lessThan(uvw, vec3(0.0))) || any(greaterThan(uvw, vec3(1.0)))) {
            continue;
        }
        float edgeDist = min(min(min(uvw.x, 1.0 - uvw.x), min(uvw.y, 1.0 - uvw.y)), min(uvw.z, 1.0 - uvw.z));
        float edgeFade = smoothstep(0.0, 0.14, edgeDist);
        vec2 swirl = uvw.xy - vec2(0.5) + vec2(0.08 * sin(uvw.z * 7.0 - timeSec * 1.5), 0.06 * cos(uvw.z * 6.0 - timeSec * 1.1));
        float radial = length(swirl) / mix(0.16, 0.42, uvw.z);
        float density = max(0.0, 1.0 - radial * radial) * (1.0 - 0.55 * uvw.z) * edgeFade;
        if (density > 0.001) {
            float stepAbsorb = exp(-density * sigma * stepLen * 4.2);
            float temp = clamp((1.0 - uvw.z * 1.65) * (1.0 - radial * 0.8), 0.0, 1.2) * edgeFade;
            vec3 scatterCol = u_baseColor.rgb * (0.45 + 0.9 * phase);
            vec3 emitCol = vec3(temp * 1.4, temp * temp * 0.65, temp * temp * temp * 0.18) * u_heatAndTime.x;
            accum += transmittance * (scatterCol + emitCol) * (1.0 - stepAbsorb);
            transmittance *= stepAbsorb;
            if (transmittance < 0.02) {
                break;
            }
        }
    }

    float alpha = clamp((1.0 - transmittance) * u_baseColor.a, 0.0, 0.96);
    if (alpha <= 0.0001) {
        discard;
    }
    out_FragColor = vec4(accum, alpha);
    czm_writeLogDepth();
}
