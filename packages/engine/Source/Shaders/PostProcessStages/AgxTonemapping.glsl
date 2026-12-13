uniform sampler2D colorTexture;

in vec2 v_textureCoordinates;

#ifdef AUTO_EXPOSURE
uniform sampler2D autoExposure;
#else
uniform float exposure;
#endif
uniform float purkinjeStrength;
uniform float scotopicTintStrength;
uniform float preExposureInvScale;

vec3 applyMesopicPurkinjeShift(vec3 cIn, float strength, float tintStrength)
{
    vec3 c = max(cIn, vec3(0.0));
    float photopicY = dot(c, vec3(0.2126, 0.7152, 0.0722));
    if (photopicY >= 0.04 || strength <= 0.0)
    {
        return c;
    }
    float mesopicW = (1.0 - smoothstep(0.0004, 0.04, photopicY)) * clamp(strength, 0.0, 1.0);
    float scotopicY = dot(c, vec3(0.062, 0.608, 0.330));
    float tintAmt = clamp(tintStrength > 0.0 ? tintStrength : 0.65, 0.0, 1.0);
    vec3 rodTint = mix(vec3(1.0), vec3(0.72, 0.96, 1.38), tintAmt);
    return max(mix(c, vec3(scotopicY) * rodTint, mesopicW), vec3(0.0));
}

// AgX-style tone mapping: the approach of Troy Sobotka's AgX (an inset matrix,
// a log2 exposure encoding, a sigmoid, an outset matrix) with this engine's own
// numbers. Every constant below is printed by Tools/derive-agx-tone-mapper.mjs,
// which derives the matrices from the Rec. 709 primaries and the D65 white
// point in CIE 1976 u'v' and the curve's range and powers from criteria on
// the codes the engine shows through its display encode at the default gamma;
// the Oklab matrices are Bjorn Ottosson's. Scene-linear Rec. 709 in, display-linear
// [0, 1] out; czm_inverseGamma follows in main.
const vec3 AGX_INSET_0 = vec3(0.822240932, 0.118860097, 0.0588989708);
const vec3 AGX_INSET_1 = vec3(0.0777541263, 0.841410694, 0.0808351796);
const vec3 AGX_INSET_2 = vec3(0.0695826909, 0.103553162, 0.826864147);
const vec3 AGX_OUTSET_0 = vec3(1.24962119, -0.148856796, -0.100764391);
const vec3 AGX_OUTSET_1 = vec3(-0.10084623, 1.20161062, -0.100764391);
const vec3 AGX_OUTSET_2 = vec3(-0.10084623, -0.148856796, 1.24970303);
const vec3 AGX_LUMA = vec3(0.212639006, 0.715168679, 0.0721923154);
const float AGX_SCENE_MAX = 735.143753;
const float AGX_LOG_FLOOR = 0.0000050772151;
const float AGX_LOG_SCALE = 0.0434333168;
const float AGX_LOG_OFFSET = 0.763884814;
const float AGX_PIVOT_IN = 0.656433777;
const float AGX_PIVOT_OUT = 0.458656447;
const float AGX_SLOPE = 3.32711097;
const float AGX_TOE_SCALE = 0.504147581;
const float AGX_TOE_POWER = 1.3565;
const float AGX_SHOULDER_SCALE = 0.546552144;
const float AGX_SHOULDER_POWER = 4.2964;
const float AGX_DISPLAY_GAMMA = 2.2;
const float AGX_HUE_KEEP = 1.0;
const float AGX_SATURATION = 1.0;
const float AGX_ROLLOFF = 0.0;
const float AGX_ROLLOFF_START = 0.85;
const float AGX_CHROMA_FLOOR = 0.000001;
const vec3 AGX_OKLAB_M1_0 = vec3(0.412221471, 0.536332536, 0.0514459929);
const vec3 AGX_OKLAB_M1_1 = vec3(0.211903498, 0.680699545, 0.107396957);
const vec3 AGX_OKLAB_M1_2 = vec3(0.0883024619, 0.281718838, 0.629978701);
const vec3 AGX_OKLAB_M2_0 = vec3(0.210454255, 0.793617785, -0.0040720468);
const vec3 AGX_OKLAB_M2_1 = vec3(1.9779985, -2.42859221, 0.45059371);
const vec3 AGX_OKLAB_M2_2 = vec3(0.0259040371, 0.782771766, -0.808675766);
const vec3 AGX_OKLAB_M2_INV_0 = vec3(0.999999998, 0.396337792, 0.215803758);
const vec3 AGX_OKLAB_M2_INV_1 = vec3(1.00000001, -0.105561342, -0.0638541748);
const vec3 AGX_OKLAB_M2_INV_2 = vec3(1.00000005, -0.0894841821, -1.29148554);
const vec3 AGX_OKLAB_M1_INV_0 = vec3(4.07674166, -3.30771159, 0.230969929);
const vec3 AGX_OKLAB_M1_INV_1 = vec3(-1.268438, 2.6097574, -0.341319396);
const vec3 AGX_OKLAB_M1_INV_2 = vec3(-0.00419608654, -0.703418614, 1.7076147);

// One channel of the curve: a piecewise algebraic sigmoid through the pivot
// (middle grey in, middle grey out), the toe below it and the shoulder above,
// giving the signal the engine shows (code / 255 at its default gamma), then
// the power DISPLAY_GAMMA back to display-linear.
float agxCurve(float u)
{
    float t = AGX_SLOPE * (u - AGX_PIVOT_IN);
    float scale = t < 0.0 ? AGX_TOE_SCALE : AGX_SHOULDER_SCALE;
    float power = t < 0.0 ? AGX_TOE_POWER : AGX_SHOULDER_POWER;
    float v = AGX_PIVOT_OUT + t / pow(1.0 + pow(abs(t) / scale, power), 1.0 / power);
    return pow(max(v, 0.0), AGX_DISPLAY_GAMMA);
}

// Moves a colour with a negative channel toward its own luminance until that
// channel is zero, which keeps the hue where a plain clamp would turn it.
vec3 agxFitGamut(vec3 c)
{
    float lowest = min(c.x, min(c.y, c.z));
    if (lowest >= 0.0)
    {
        return c;
    }
    float luma = dot(AGX_LUMA, c);
    if (luma <= 0.0)
    {
        return vec3(0.0);
    }
    return vec3(luma) + (c - vec3(luma)) * (luma / (luma - lowest));
}

vec3 agxToOklab(vec3 c)
{
    vec3 lms = vec3(dot(AGX_OKLAB_M1_0, c), dot(AGX_OKLAB_M1_1, c), dot(AGX_OKLAB_M1_2, c));
    vec3 root = pow(max(lms, vec3(0.0)), vec3(1.0 / 3.0));
    return vec3(dot(AGX_OKLAB_M2_0, root), dot(AGX_OKLAB_M2_1, root), dot(AGX_OKLAB_M2_2, root));
}

vec3 agxFromOklab(vec3 lab)
{
    vec3 root = vec3(dot(AGX_OKLAB_M2_INV_0, lab), dot(AGX_OKLAB_M2_INV_1, lab), dot(AGX_OKLAB_M2_INV_2, lab));
    vec3 lms = root * root * root;
    return vec3(dot(AGX_OKLAB_M1_INV_0, lms), dot(AGX_OKLAB_M1_INV_1, lms), dot(AGX_OKLAB_M1_INV_2, lms));
}

vec3 agxTonemap(vec3 colorIn)
{
    // At or above AGX_SCENE_MAX a channel already puts every inset channel at
    // the top of the encoding: the clamp changes no finite result and makes an
    // infinite channel finite.
    vec3 scene = min(max(colorIn, vec3(0.0)), vec3(AGX_SCENE_MAX));
    if (scene.x + scene.y + scene.z <= 0.0)
    {
        return vec3(0.0);
    }
    vec3 inset = vec3(dot(AGX_INSET_0, scene), dot(AGX_INSET_1, scene), dot(AGX_INSET_2, scene));
    vec3 u = clamp(
        log2(max(inset, vec3(AGX_LOG_FLOOR))) * AGX_LOG_SCALE + vec3(AGX_LOG_OFFSET),
        vec3(0.0),
        vec3(1.0)
    );
    vec3 curved = vec3(agxCurve(u.x), agxCurve(u.y), agxCurve(u.z));
    vec3 outset = agxFitGamut(
        vec3(dot(AGX_OUTSET_0, curved), dot(AGX_OUTSET_1, curved), dot(AGX_OUTSET_2, curved))
    );
    // In Oklab the result keeps its lightness and chroma and takes the scene
    // colour's hue (AGX_HUE_KEEP = 1); saturation and the highlight roll-off
    // scale the chroma.
    vec3 lab = agxToOklab(outset);
    vec3 sceneLab = agxToOklab(scene);
    float chroma = length(vec2(lab.y, lab.z));
    vec2 ownHue = vec2(lab.y, lab.z) / max(chroma, AGX_CHROMA_FLOOR);
    vec2 sceneHue = vec2(sceneLab.y, sceneLab.z)
        / max(length(vec2(sceneLab.y, sceneLab.z)), AGX_CHROMA_FLOOR);
    vec2 hue = ownHue * (1.0 - AGX_HUE_KEEP) + sceneHue * AGX_HUE_KEEP;
    float rolloff = 1.0 - AGX_ROLLOFF * smoothstep(AGX_ROLLOFF_START, 1.0, lab.x);
    vec2 ab = hue * (chroma * AGX_SATURATION * rolloff / max(length(hue), AGX_CHROMA_FLOOR));
    return clamp(
        agxFitGamut(agxFromOklab(vec3(lab.x, ab.x, ab.y))),
        vec3(0.0),
        vec3(1.0)
    );
}

void main()
{
    vec4 fragmentColor = texture(colorTexture, v_textureCoordinates);
    vec3 color = fragmentColor.rgb;
    if (preExposureInvScale > 0.0)
    {
        color *= preExposureInvScale;
    }

#ifdef AUTO_EXPOSURE
    color /= texture(autoExposure, vec2(0.5)).r;
#else
    color *= vec3(exposure);
#endif
    if (purkinjeStrength > 0.0)
    {
        color = applyMesopicPurkinjeShift(color, purkinjeStrength, scotopicTintStrength);
    }
    color = agxTonemap(color);
    color = czm_inverseGamma(color);

    out_FragColor = vec4(color, fragmentColor.a);
}
