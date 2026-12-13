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

// AgX tonemapping (Troy Sobotka AgX inset/outset transform, [5/6] Pade rational
// sigmoid in log2 exposure space centered at 18% middle grey, and Bjorn Ottosson
// Oklab perceptual chroma gamut compression for intense specular highlights).
float agxPade56Channel(float x)
{
    float xc = clamp(x, 0.0, 1.0);
    float z = (xc - 0.5) * 6.0;
    float z2 = z * z;
    float num = z * (1.0 + z2 * (0.12121212 + z2 * 0.002020202));
    float den = 1.0 + z2 * (0.45454545 + z2 * (0.02020202 + z2 * 0.0000962001));
    return clamp(0.5 + (num / den) * 0.50249617, 0.0, 1.0);
}

vec3 agxTonemap(vec3 colorIn)
{
    vec3 c = max(colorIn, vec3(0.0));
    if (c.r + c.g + c.b <= 1.0e-9) {
        return vec3(0.0);
    }
    vec3 inset = vec3(
        dot(vec3(0.84247906, 0.07843360, 0.07908734), c),
        dot(vec3(0.04232824, 0.87846864, 0.07920312), c),
        dot(vec3(0.04237565, 0.07843360, 0.87919075), c)
    );
    vec3 ev = clamp(
        (log2(max(inset, vec3(1.0e-6))) + vec3(10.72393)) * (1.0 / 16.5),
        vec3(0.0),
        vec3(1.0)
    );
    vec3 s = vec3(agxPade56Channel(ev.r), agxPade56Channel(ev.g), agxPade56Channel(ev.b));
    vec3 lin = pow(max(s, vec3(0.0)), vec3(2.4));
    vec3 outset = clamp(
        vec3(
            dot(vec3(1.19686992, -0.09803771, -0.09883221), lin),
            dot(vec3(-0.05289446, 1.15190755, -0.09901309), lin),
            dot(vec3(-0.05296853, -0.09803771, 1.15100623), lin)
        ),
        vec3(0.0),
        vec3(1.0)
    );
    float lCone = pow(max(dot(vec3(0.41222147, 0.53633253, 0.05144599), outset), 0.0), 0.33333334);
    float mCone = pow(max(dot(vec3(0.21190349, 0.68069955, 0.10739696), outset), 0.0), 0.33333334);
    float sCone = pow(max(dot(vec3(0.08830246, 0.28171884, 0.62997870), outset), 0.0), 0.33333334);
    float okL = 0.21045426 * lCone + 0.79361779 * mCone - 0.00407205 * sCone;
    float chromaScale = 1.08 - 0.66 * smoothstep(0.89, 1.0, okL);
    float okA = (1.97799849 * lCone - 2.42859220 * mCone + 0.45059371 * sCone) * chromaScale;
    float okB = (0.02590404 * lCone + 0.78277177 * mCone - 0.80867577 * sCone) * chromaScale;
    float lOut = okL + 0.39633778 * okA + 0.21580376 * okB;
    float mOut = okL - 0.10556135 * okA - 0.06385417 * okB;
    float sOut = okL - 0.08948418 * okA - 1.29148555 * okB;
    float lc = lOut * lOut * lOut;
    float mc = mOut * mOut * mOut;
    float sc = sOut * sOut * sOut;
    return clamp(
        vec3(
            4.07674166 * lc - 3.30771159 * mc + 0.23096993 * sc,
            -1.26843800 * lc + 2.60975740 * mc - 0.34131940 * sc,
            -0.00419609 * lc - 0.70341861 * mc + 1.70761470 * sc
        ),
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
