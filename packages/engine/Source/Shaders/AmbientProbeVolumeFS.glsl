// AmbientProbeVolumeFS.glsl — WebGL2 directional SH-L2 analytical ambient irradiance fallback.
in vec3 v_localUvw;

uniform vec4 u_skyZenithAndWeight;
uniform vec4 u_skyHorizonAndIntensity;
uniform vec4 u_groundAlbedoAndOcc;
uniform vec4 u_sunColorAndElev;
uniform vec4 u_cameraLocal;
uniform vec4 u_sunDirLocal;

void main() {
    vec3 uvw = clamp(v_localUvw, vec3(0.0), vec3(1.0));
    float edgeDist = min(min(min(uvw.x, 1.0 - uvw.x), min(uvw.y, 1.0 - uvw.y)), min(uvw.z, 1.0 - uvw.z));
    float fade = smoothstep(0.0, 0.22, edgeDist);
    if (fade <= 0.0001) {
        discard;
    }

    float skyVis = clamp(0.28 + 0.72 * uvw.z, 0.12, 1.0);
    float centerDist = length(uvw.xy - vec2(0.5));
    float canyonFactor = smoothstep(0.65, 0.05, centerDist) * u_groundAlbedoAndOcc.w;
    float sunVis = clamp(max(0.0, u_sunColorAndElev.w + 0.15) * (1.0 - 0.5 * canyonFactor) * skyVis, 0.0, 1.0);

    vec3 viewVec = normalize(u_cameraLocal.xyz - uvw);
    vec3 hemiN = vec3(uvw.xy - vec2(0.5), 0.5 + 0.5 * uvw.z);
    vec3 n = normalize(mix(hemiN, viewVec, 0.35));
    vec3 s = normalize(u_sunDirLocal.xyz);
    float sDotN = max(0.0, dot(s, n));
    float shLobe = 0.75 + 0.35 * n.z + 0.45 * sDotN * sDotN;

    vec3 skyBase = mix(u_skyHorizonAndIntensity.rgb, u_skyZenithAndWeight.rgb, clamp(uvw.z, 0.0, 1.0)) * skyVis;
    vec3 sunBounce = u_sunColorAndElev.rgb * u_groundAlbedoAndOcc.rgb * sunVis * 0.45;
    float intensity = u_skyHorizonAndIntensity.w;
    float skyWeight = u_skyZenithAndWeight.w;
    vec3 irradiance = max((skyBase + sunBounce) * shLobe * intensity * skyWeight, vec3(0.0));
    float alpha = clamp(fade * 0.32 * intensity, 0.0, 0.45);
    out_FragColor = vec4(irradiance * alpha, alpha);
    czm_writeLogDepth();
}
