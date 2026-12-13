// AMD FidelityFX Super Resolution 1.0 (EASU 12-tap + RCAS 5-tap) GLSL twin.
// Reference: GPUOpen-Effects/FidelityFX-FSR (MIT License, Copyright (c) 2021
// Advanced Micro Devices, Inc.) & Rolandjg/fableflight (MIT).

uniform sampler2D colorTexture;
uniform float sharpness;
uniform float inputResolutionScale;
uniform float rcasEnabled;

in vec2 v_textureCoordinates;

vec3 fsrLoadClamped(ivec2 coord, ivec2 maxCoord)
{
    ivec2 c = clamp(coord, ivec2(0), maxCoord);
    return clamp(texelFetch(colorTexture, c, 0).rgb, vec3(0.0), vec3(65000.0));
}

float fsrLuma(vec3 rgb)
{
    return 0.5 * rgb.g + 0.25 * (rgb.r + rgb.b);
}

float easuTapWeight(vec2 offset, vec2 dir, vec2 scale, float lobe)
{
    vec2 rot = vec2(
        offset.x * dir.x + offset.y * dir.y,
        -offset.x * dir.y + offset.y * dir.x
    ) * scale;
    float d2 = min(dot(rot, rot), 4.0);
    float wBase = 0.25 * d2 - 1.0;
    return (lobe * d2 - 1.0) * (wBase * wBase);
}

vec3 evaluateEasuDirPair(float lA, float lB, float lC, float lD, float lE, float w)
{
    float dx = lC - lB;
    float dy = lE - lD;
    float lenX = max(abs(lC - lA) + abs(lA - lB), 1.0e-5);
    float lenY = max(abs(lE - lA) + abs(lA - lD), 1.0e-5);
    float fx = clamp(abs(dx) / lenX, 0.0, 1.0);
    float fy = clamp(abs(dy) / lenY, 0.0, 1.0);
    return vec3(dx * w, dy * w, (fx * fx + fy * fy) * 0.5 * w);
}

vec3 evaluateEasu12Tap(vec2 uv, ivec2 texDims, ivec2 cropMax)
{
    vec2 srcSize = vec2(cropMax + ivec2(1));
    vec2 srcCoord = uv * srcSize - vec2(0.5);
    vec2 baseF = floor(srcCoord);
    vec2 fp = srcCoord - baseF;
    ivec2 p = ivec2(baseF);

    vec3 b = fsrLoadClamped(p + ivec2(0, -1), cropMax);
    vec3 c = fsrLoadClamped(p + ivec2(1, -1), cropMax);
    vec3 e = fsrLoadClamped(p + ivec2(-1, 0), cropMax);
    vec3 f = fsrLoadClamped(p + ivec2(0, 0), cropMax);
    vec3 g = fsrLoadClamped(p + ivec2(1, 0), cropMax);
    vec3 h = fsrLoadClamped(p + ivec2(2, 0), cropMax);
    vec3 i = fsrLoadClamped(p + ivec2(-1, 1), cropMax);
    vec3 j = fsrLoadClamped(p + ivec2(0, 1), cropMax);
    vec3 k = fsrLoadClamped(p + ivec2(1, 1), cropMax);
    vec3 l = fsrLoadClamped(p + ivec2(2, 1), cropMax);
    vec3 n = fsrLoadClamped(p + ivec2(0, 2), cropMax);
    vec3 o = fsrLoadClamped(p + ivec2(1, 2), cropMax);

    vec3 d0 = evaluateEasuDirPair(fsrLuma(f), fsrLuma(e), fsrLuma(g), fsrLuma(b), fsrLuma(j), (1.0 - fp.x) * (1.0 - fp.y));
    vec3 d1 = evaluateEasuDirPair(fsrLuma(g), fsrLuma(f), fsrLuma(h), fsrLuma(c), fsrLuma(k), fp.x * (1.0 - fp.y));
    vec3 d2 = evaluateEasuDirPair(fsrLuma(j), fsrLuma(i), fsrLuma(k), fsrLuma(f), fsrLuma(n), (1.0 - fp.x) * fp.y);
    vec3 d3 = evaluateEasuDirPair(fsrLuma(k), fsrLuma(j), fsrLuma(l), fsrLuma(g), fsrLuma(o), fp.x * fp.y);
    vec3 dirSum = d0 + d1 + d2 + d3;

    float dirLen2 = dirSum.x * dirSum.x + dirSum.y * dirSum.y;
    vec2 dir = dirLen2 > 3.0e-6 ? dirSum.xy * inversesqrt(max(dirLen2, 1.0e-8)) : vec2(1.0, 0.0);
    float edgeAmt = clamp(dirSum.z, 0.0, 1.0);
    float stretch = (1.0 / max(abs(dir.x), abs(dir.y))) - 1.0;
    vec2 invLen = vec2(1.0 / max(1.0 + stretch * edgeAmt, 0.5), 1.0 / max(1.0 - 0.5 * edgeAmt, 0.5));
    float lobe = 0.5 - 0.29 * edgeAmt;

    float wb = easuTapWeight(vec2(0.0, -1.0) - fp, dir, invLen, lobe);
    float wc = easuTapWeight(vec2(1.0, -1.0) - fp, dir, invLen, lobe);
    float we = easuTapWeight(vec2(-1.0, 0.0) - fp, dir, invLen, lobe);
    float wf = easuTapWeight(vec2(0.0, 0.0) - fp, dir, invLen, lobe);
    float wg = easuTapWeight(vec2(1.0, 0.0) - fp, dir, invLen, lobe);
    float wh = easuTapWeight(vec2(2.0, 0.0) - fp, dir, invLen, lobe);
    float wi = easuTapWeight(vec2(-1.0, 1.0) - fp, dir, invLen, lobe);
    float wj = easuTapWeight(vec2(0.0, 1.0) - fp, dir, invLen, lobe);
    float wk = easuTapWeight(vec2(1.0, 1.0) - fp, dir, invLen, lobe);
    float wl = easuTapWeight(vec2(2.0, 1.0) - fp, dir, invLen, lobe);
    float wn = easuTapWeight(vec2(0.0, 2.0) - fp, dir, invLen, lobe);
    float wo = easuTapWeight(vec2(1.0, 2.0) - fp, dir, invLen, lobe);

    vec3 accum = b * wb + c * wc + e * we + f * wf + g * wg + h * wh +
                 i * wi + j * wj + k * wk + l * wl + n * wn + o * wo;
    float wSum = wb + wc + we + wf + wg + wh + wi + wj + wk + wl + wn + wo;
    vec3 min4 = min(min(f, g), min(j, k));
    vec3 max4 = max(max(f, g), max(j, k));
    return clamp(accum / max(abs(wSum), 1.0e-5), min4, max4);
}

vec3 evaluateRcas(vec3 nTap, vec3 sTap, vec3 wTap, vec3 eTap, vec3 cTap, float sharpnessStops)
{
    vec3 min4 = min(min(nTap, sTap), min(wTap, eTap));
    vec3 max4 = max(max(nTap, sTap), max(wTap, eTap));
    vec3 minC = min(min4, cTap);
    vec3 maxC = max(max4, cTap);
    float ampR = min(minC.r, 1.0 - min(maxC.r, 1.0)) / max(max4.r, 1.0e-4);
    float ampG = min(minC.g, 1.0 - min(maxC.g, 1.0)) / max(max4.g, 1.0e-4);
    float ampB = min(minC.b, 1.0 - min(maxC.b, 1.0)) / max(max4.b, 1.0e-4);
    float peak = -1.0 / mix(8.0, 5.0, clamp(1.0 - sharpnessStops * 0.5, 0.0, 1.0));
    float lobeRaw = max(max(ampR * peak, ampG * peak), ampB * peak);
    float w = clamp(lobeRaw * exp2(-clamp(sharpnessStops, 0.0, 2.0)), -0.1875, 0.0);
    return clamp((w * (nTap + sTap + wTap + eTap) + cTap) / max(1.0 + 4.0 * w, 0.25), vec3(0.0), vec3(65000.0));
}

void main()
{
    ivec2 texDims = textureSize(colorTexture, 0);
    float scale = clamp(inputResolutionScale > 0.0 ? inputResolutionScale : 1.0, 0.25, 1.0);
    ivec2 cropMax = max(ivec2(floor(vec2(texDims) * scale + 0.5)) - ivec2(1), ivec2(0));
    vec2 outTexel = 1.0 / max(vec2(texDims), vec2(1.0));
    vec3 cTap = evaluateEasu12Tap(v_textureCoordinates, texDims, cropMax);
    if (rcasEnabled > 0.5 && sharpness >= 0.0)
    {
        vec3 nTap = evaluateEasu12Tap(v_textureCoordinates + vec2(0.0, -outTexel.y), texDims, cropMax);
        vec3 sTap = evaluateEasu12Tap(v_textureCoordinates + vec2(0.0, outTexel.y), texDims, cropMax);
        vec3 wTap = evaluateEasu12Tap(v_textureCoordinates + vec2(-outTexel.x, 0.0), texDims, cropMax);
        vec3 eTap = evaluateEasu12Tap(v_textureCoordinates + vec2(outTexel.x, 0.0), texDims, cropMax);
        cTap = evaluateRcas(nTap, sTap, wTap, eTap, cTap, sharpness);
    }
    out_FragColor = vec4(cTap, 1.0);
}
