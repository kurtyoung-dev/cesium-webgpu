// Paired shader: Shaders/WebGPU/Environment/SkyAtmosphere.wgsl
// A change here must land with the matching change there.
// See SHADER_PAIRS_LOCKSTEP.md.
//
// - Light-direction selection is matched, not divergent: this file
//   calls `czm_getSkyAtmosphereLightDirection`; the WGSL inlines the same
//   four-arm selection as its `isLegacyOverhead` block.
//
// Structural divergence summary (full ledger in the WGSL counterpart):
// - 16-step adaptive ray-march (`rayStepLengthIncrease` in
//   AtmosphereCommon.glsl) vs WGSL's 64-step uniform-stride ray-march.
//   Same visual result.
// - GLSL has `#ifdef PER_FRAGMENT_ATMOSPHERE` branch that selects
//   between vertex-interpolated colors and per-fragment evaluation.
//   WGSL is always per-fragment.
// - GLSL has NO LUT fast-path; WGSL has a `useLut > 0.5` branch that
//   replaces the ray-march with a single inscatter LUT sample
//   (WebGL2 has no compute shaders, so no LUT bake exists).
// - GLSL has NO dual-light (sun+moon) scattering; WGSL adds moon
//   inscatter contribution scaled by phase × intensity.
// - GLSL has NO debug magenta bypass; WGSL has Tier 1 debug at
//   `u.debug.x > 0.5`.
// - Tonemap chain: GLSL gates `czm_pbrNeutralTonemapping` +
//   `czm_inverseGamma` on `#ifndef HDR` and HSB shift on `#ifdef
//   COLOR_CORRECT`. WGSL always applies the tonemap + sRGB encode and
//   gates HSB shift on |hsbShift| > 0.001 (HDR is handled via the
//   WebGPU post-process pipeline, not the sky shader).
// - GLSL has a `#ifdef GLOBE_TRANSLUCENT` brightening path in
//   SkyAtmosphereCommon; WGSL ports it as a runtime gate
//   (`u.atmosControl.w`, the globe translucency alpha) inside `skyColorForRay`.
// - 360-degree horizon twilight is present in both, with the same
//   constants and the same position in the pipeline (linear scatter space,
//   before the tonemap): `u_eclipseHorizonTwilight` here,
//   `u.eclipseControl.x` in the WGSL.

in vec3 v_outerPositionWC;

uniform vec3 u_hsbShift;

// 360-degree horizon twilight. Gain on a warm, horizon-hugging band added
// during totality, as a multiple of the sky's own luminance along the same
// ray (so it rides the eclipse scene-light dimming, the tonemap and the
// user's atmosphereLightIntensity with nothing to calibrate). Exactly 0.0
// in every frame that is not the last ~2% of a total eclipse's obscuration
// seen from inside the atmosphere, and the term is multiplied by it, so the
// historical sky is untouched. Derivation of the two constants below and of
// the tint lives in `Scene/EclipseState.js`; WGSL twin:
// `SkyAtmosphere.wgsl`'s `eclipseControl.x` block.
uniform float u_eclipseHorizonTwilight;

// atan(25 km / 60 km) — the elevation the sunlit penumbral atmosphere
// subtends from the middle of a ~120 km umbral track. Above it the observer
// is looking at umbral sky, so the band ends there.
const float ECLIPSE_TWILIGHT_ELEVATION = 0.394791119699762;
// Rayleigh transmission exp(-0.5 * (550/lambda)^4) at 650/550/450 nm,
// normalised to a peak of 1 — the same physics that reddens a sunset, over
// the long slant path out to the penumbra.
const vec3 ECLIPSE_TWILIGHT_TINT = vec3(1.0, 0.784, 0.424);

// The eclipse band is defined relative to the observer's local geodetic
// horizon, not the geocentric/radial horizon. `czm_ellipsoidInverseRadii`
// follows the active frame ellipsoid; squaring it gives the gradient weights
// for that ellipsoid's implicit surface. The two fallbacks keep a malformed
// or origin-centred camera from feeding normalize(vec3(0.0)) into asin().
vec3 getEclipseObserverUp(vec3 positionWC)
{
    vec3 radialUp = vec3(0.0, 0.0, 1.0);
    float radialMagnitudeSquared = dot(positionWC, positionWC);
    if (radialMagnitudeSquared > 0.0)
    {
        radialUp = positionWC * inversesqrt(radialMagnitudeSquared);
    }

    vec3 ellipsoidInverseRadiiSquared =
        czm_ellipsoidInverseRadii * czm_ellipsoidInverseRadii;
    vec3 geodeticGradient = positionWC * ellipsoidInverseRadiiSquared;
    float gradientMagnitudeSquared = dot(geodeticGradient, geodeticGradient);
    if (gradientMagnitudeSquared > 0.0)
    {
        return geodeticGradient * inversesqrt(gradientMagnitudeSquared);
    }
    return radialUp;
}

#ifndef PER_FRAGMENT_ATMOSPHERE
in vec3 v_mieColor;
in vec3 v_rayleighColor;
in float v_opacity;
in float v_translucent;
#endif

#ifdef SKY_ATMOSPHERE_ANALYTIC_EXT
const float SKY_LINEAR_HDR_EXPOSURE_SCALE = 0.2;

float interleavedGradientNoiseSky(vec2 fragCoord) {
    vec2 shifted = fragCoord + vec2(u_skyAnalyticOptIn3.w * 5.588238);
    return fract(52.9829189 * fract(dot(shifted, vec2(0.06711056, 0.00583715))));
}

float ditherHash12Sky(vec2 p) {
    vec3 p3 = fract(vec3(p.x, p.y, p.x) * 0.1031);
    p3 += dot(p3, p3.yzx + vec3(33.33));
    return fract((p3.x + p3.y) * p3.z);
}

vec3 tpdfDitherSky(vec2 fragCoord, float strength) {
    float r1 = ditherHash12Sky(fragCoord);
    float r2 = ditherHash12Sky(fragCoord + vec2(11.13, 47.79));
    return vec3((r1 - r2) * (strength / 255.0));
}

float bennettRefractionRadians(float apparentElevationRad, float observerAlt) {
    float elevDeg = apparentElevationRad * (180.0 / SKY_ANALYTIC_PI);
    if (elevDeg >= 89.9 || elevDeg < -2.5) {
        return 0.0;
    }
    float hSafe = max(-2.0, elevDeg);
    float argDeg = hSafe + 10.3 / (hSafe + 5.11);
    float tanArg = tan(argDeg * (SKY_ANALYTIC_PI / 180.0));
    if (tanArg <= 1.0e-6) {
        return 0.0;
    }
    float arcminutes = max(0.0, 1.02 / tanArg);
    float pressureScale = exp(-max(0.0, observerAlt) / 8500.0);
    return (arcminutes / 60.0) * (SKY_ANALYTIC_PI / 180.0) * pressureScale;
}

vec3 applyHorizonRefraction(vec3 rayDir, vec3 upObs, float observerAlt) {
    float cosEl = clamp(dot(rayDir, upObs), -1.0, 1.0);
    float apparentEl = asin(cosEl);
    float bend = bennettRefractionRadians(apparentEl, observerAlt);
    if (bend <= 1.0e-7) {
        return rayDir;
    }
    vec3 horiz = rayDir - upObs * cosEl;
    float hLen = length(horiz);
    if (hLen <= 1.0e-5) {
        return rayDir;
    }
    float newEl = apparentEl - bend;
    return normalize((horiz / hLen) * cos(newEl) + upObs * sin(newEl));
}

vec4 computeBeltOfVenusAndEarthShadow(vec3 rayDir, vec3 sunDir, vec3 upObs, float strength) {
    float sunElev = dot(sunDir, upObs);
    float twilightGate = exp(-pow((sunElev + 0.03) / 0.09, 2.0));
    float antiSun = clamp(-dot(rayDir, sunDir), 0.0, 1.0);
    float viewElev = asin(clamp(dot(rayDir, upObs), -1.0, 1.0));
    float arch = exp(-pow((viewElev - 0.11) / 0.08, 2.0)) * antiSun;
    float shadowWedge = exp(-pow(max(viewElev, 0.0) / 0.075, 2.0)) * antiSun;
    vec3 beltRgb = vec3(0.92, 0.42, 0.54) * (arch * twilightGate * strength * 0.35);
    float shadowMul = mix(1.0, 0.35, clamp(shadowWedge * twilightGate * strength, 0.0, 1.0));
    return vec4(beltRgb, shadowMul);
}

vec3 computeLimbAirglow(vec3 rayOrigin, vec3 rayDir, vec3 sunDir, float innerRadius, float intensity) {
    float b = dot(rayOrigin, rayDir);
    vec3 closest = (b < 0.0) ? (rayOrigin - rayDir * b) : rayOrigin;
    float closestLen = length(closest);
    float tangentAlt = closestLen - innerRadius;
    if (tangentAlt < 40000.0 || tangentAlt > 420000.0) {
        return vec3(0.0);
    }
    float dzG = (tangentAlt - 95000.0) / 9000.0;
    float dzR = (tangentAlt - 240000.0) / 35000.0;
    float wGreen = exp(-0.5 * dzG * dzG);
    float wRed = exp(-0.5 * dzR * dzR);
    vec3 limbNorm = normalize(closest);
    float nightGate = smoothstep(0.18, -0.25, dot(limbNorm, sunDir));
    float limbFactor = (b < 0.0)
        ? (0.5 + 0.5 * smoothstep(0.0, -250000.0, b))
        : (0.5 * exp(-max(b / max(length(rayOrigin), 1.0), 0.0) * 10.0));
    vec3 emission =
        vec3(0.28, 0.95, 0.38) * (wGreen * 0.18) +
        vec3(0.92, 0.22, 0.16) * (wRed * 0.08);
    return emission * (intensity * nightGate * limbFactor);
}

vec3 computeZodiacalLight(vec3 rayDir, vec3 sunDir, vec3 upObs, float intensity) {
    float nightGate = smoothstep(0.02, -0.18, dot(upObs, sunDir));
    if (nightGate <= 0.001) {
        return vec3(0.0);
    }
    vec3 eclipticNorth = normalize(vec3(0.0, -sin(23.4393 * SKY_ANALYTIC_PI / 180.0), cos(23.4393 * SKY_ANALYTIC_PI / 180.0)));
    float absLat = abs(dot(rayDir, eclipticNorth));
    float eclipticBand = exp(-absLat * absLat * 14.0);
    float cosElong = dot(rayDir, sunDir);
    float cone = pow(max(cosElong, 0.0), 3.0) * eclipticBand * 0.85;
    float anti = clamp((-cosElong - 0.85) / 0.15, 0.0, 1.0);
    float gegenschein = anti * anti * exp(-absLat * absLat * 45.0) * 0.35;
    float rel = 0.04 * eclipticBand + cone + gegenschein;
    return vec3(1.0, 0.94, 0.84) * (rel * intensity * nightGate * 0.05);
}

vec3 computeMilkyWayGlow(vec3 rayDir, vec3 sunDir, vec3 upObs, float moonPhase, float intensity) {
    if (intensity <= 0.0) {
        return vec3(0.0);
    }
    float nightGate = 1.0 - smoothstep(-0.18, -0.02, dot(upObs, sunDir));
    if (nightGate <= 0.001) {
        return vec3(0.0);
    }
    vec3 dir = normalize(rayDir);
    vec3 galacticNorth = normalize(vec3(-0.867666, -0.198076, 0.455984));
    vec3 galacticCenter = normalize(vec3(-0.054876, -0.873437, -0.483835));
    float b = asin(clamp(dot(dir, galacticNorth), -1.0, 1.0));
    float planeBand = exp(-(b * b) / (2.0 * 0.14 * 0.14));
    float centerAlign = max(dot(dir, galacticCenter), 0.0);
    float coreWeight = pow(centerAlign, 2.2);
    float dustPhase = dot(dir, vec3(17.3, 29.7, 41.1));
    float rift = 0.65 + 0.35 * sin(dustPhase) * cos(b * 18.0);
    vec3 bandTint = mix(
        vec3(0.55, 0.65, 0.85),
        vec3(0.95, 0.85, 0.72),
        coreWeight
    );
    float moonWashout = 1.0 - 0.55 * clamp(moonPhase, 0.0, 1.0);
    return bandTint * (planeBand * (0.45 + 0.9 * coreWeight) * rift * intensity * nightGate * moonWashout * 0.06);
}
#endif

void main (void)
{
    float lightEnum = u_radiiAndDynamicAtmosphereColor.z;
    // The natural-sky selector. Its NONE arm is the astronomical sun; only
    // the explicit LEGACY_OVERHEAD mode still substitutes local up. See
    // `Builtin/Functions/getSkyAtmosphereLightDirection.glsl` for the root
    // cause (view-locked Mie forward peak, 4869.9x at the default g = 0.9).
    // WGSL twin: the `isLegacyOverhead` block in SkyAtmosphere.wgsl.
    vec3 lightDirection = czm_getSkyAtmosphereLightDirection(v_outerPositionWC, lightEnum);

#ifdef SKY_ATMOSPHERE_ANALYTIC_EXT
    float ellipsoidRadiiDifference = czm_ellipsoidRadii.x - czm_ellipsoidRadii.z;
    float distanceAdjustMin = czm_ellipsoidRadii.x / 4.0;
    float distanceAdjustMax = czm_ellipsoidRadii.x;
    float distanceAdjustModifier = ellipsoidRadiiDifference / 2.0;
    float distanceAdjust = distanceAdjustModifier * clamp((czm_eyeHeight - distanceAdjustMin) / (distanceAdjustMax - distanceAdjustMin), 0.0, 1.0);
    float radiusAdjust = (ellipsoidRadiiDifference / 4.0) + distanceAdjust;
    float atmosphereInnerRadius = (length(czm_viewerPositionWC) - czm_eyeHeight) - radiusAdjust;

    vec3 cameraToPositionWC = v_outerPositionWC - czm_viewerPositionWC;
    float primaryRayLength = length(cameraToPositionWC);
    vec3 rawRayDir = normalize(cameraToPositionWC);
    vec3 upObsGlobal = getEclipseObserverUp(czm_viewerPositionWC);
    vec3 rayDir = (u_skyAnalyticOptIn0.w > 0.5)
        ? applyHorizonRefraction(rawRayDir, upObsGlobal, max(0.0, czm_eyeHeight))
        : rawRayDir;
    czm_ray primaryRay = czm_ray(czm_viewerPositionWC, rayDir);

    vec3 rayleighColor = vec3(0.0);
    vec3 mieColor = vec3(0.0);
    float opacity = 0.0;
    float translucent = 0.0;
    vec4 color = vec4(0.0);

    #if defined(GLOBE_TRANSLUCENT)
        czm_raySegment primaryRayEarthIntersect = czm_raySphereIntersectionInterval(primaryRay, vec3(0.0), atmosphereInnerRadius + radiusAdjust);
        if (primaryRayEarthIntersect.start > 0.0 && primaryRayEarthIntersect.stop > 0.0) {
            vec3 direction = normalize(v_outerPositionWC);
            czm_ray ellipsoidRay = czm_ray(v_outerPositionWC, -direction);
            czm_raySegment ellipsoidIntersection = czm_rayEllipsoidIntersectionInterval(ellipsoidRay, vec3(0.0), czm_ellipsoidInverseRadii);
            vec3 onEarth = v_outerPositionWC - (direction * ellipsoidIntersection.start);
            float angle = dot(normalize(czm_viewerPositionWC), normalize(onEarth));
            opacity = interpolateByDistance(vec4(0.0, 1.0, czm_ellipsoidRadii.x, 0.0), length(czm_viewerPositionWC - onEarth));
            rayleighColor = mix(vec3(0.0), vec3(0.1, 0.2, 0.3), exp(-angle) * opacity);
            translucent = 1.0;
            color = computeAtmosphereColor(v_outerPositionWC, lightDirection, rayleighColor, vec3(0.0), opacity);
        }
    #endif

    bool hasUpperGlow =
        (u_skyAnalyticOptIn1.w > 0.0) ||
        (u_skyAnalyticOptIn2.x > 0.0) ||
        (u_skyAnalyticOptIn3.x > 0.0);
    vec3 nightRadiance = vec3(0.0);

    if (translucent == 0.0) {
        float jitterUnit = (u_skyAnalyticOptIn1.y > 0.0)
            ? interleavedGradientNoiseSky(gl_FragCoord.xy)
            : 0.5;
        computeScatteringAnalytic(
            primaryRay,
            primaryRayLength,
            lightDirection,
            atmosphereInnerRadius,
            jitterUnit,
            rayleighColor,
            mieColor,
            opacity
        );

        vec3 rgb = computeAtmosphereColorAnalytic(rayDir, lightDirection, rayleighColor, mieColor);

        if (u_skyAnalyticOptIn0.y > 0.5 && u_skyAnalyticOptIn3.y > 0.001) {
            vec3 moonDir = normalize(u_skyAnalyticMoonDirWC.xyz);
            vec3 moonRayleigh;
            vec3 moonMie;
            float moonOpacity;
            computeScatteringAnalytic(
                primaryRay,
                primaryRayLength,
                moonDir,
                atmosphereInnerRadius,
                jitterUnit,
                moonRayleigh,
                moonMie,
                moonOpacity
            );
            vec3 moonRgb = computeAtmosphereColorAnalytic(rayDir, moonDir, moonRayleigh, moonMie);
            rgb += moonRgb * (u_skyAnalyticOptIn3.y * u_skyAnalyticOptIn3.z);
        }

        if (u_skyAnalyticOptIn1.z > 0.0) {
            vec4 beltShadow = computeBeltOfVenusAndEarthShadow(rayDir, lightDirection, upObsGlobal, u_skyAnalyticOptIn1.z);
            rgb = rgb * beltShadow.a + beltShadow.rgb;
        }

        if (u_skyAnalyticOptIn1.w > 0.0) {
            vec3 ag = computeLimbAirglow(czm_viewerPositionWC, rayDir, lightDirection, atmosphereInnerRadius, u_skyAnalyticOptIn1.w);
            rgb += ag;
            nightRadiance += ag;
        }

        if (u_skyAnalyticOptIn2.x > 0.0) {
            vec3 zl = computeZodiacalLight(rayDir, lightDirection, upObsGlobal, u_skyAnalyticOptIn2.x);
            rgb += zl;
            nightRadiance += zl;
        }

        if (u_skyAnalyticOptIn3.x > 0.0) {
            vec3 mw = computeMilkyWayGlow(rayDir, lightDirection, upObsGlobal, u_skyAnalyticOptIn3.y, u_skyAnalyticOptIn3.x);
            rgb += mw;
            nightRadiance += mw;
        }

        float cameraHeight = czm_eyeHeight + atmosphereInnerRadius;
        float atmosphereOuterRadius = atmosphereInnerRadius + ATMOSPHERE_THICKNESS;
        float altitudeOpacity = clamp((atmosphereOuterRadius - cameraHeight) / (atmosphereOuterRadius - atmosphereInnerRadius), 0.0, 1.0);
        float nightAlpha = clamp(dot(normalize(v_outerPositionWC), lightDirection), 0.0, 1.0);
        if (u_skyAnalyticOptIn0.y > 0.5 && u_skyAnalyticOptIn3.y > 0.001) {
            float moonNight = clamp(dot(normalize(v_outerPositionWC), normalize(u_skyAnalyticMoonDirWC.xyz)), 0.0, 1.0) * u_skyAnalyticOptIn3.y;
            nightAlpha = max(nightAlpha, moonNight);
        }
        opacity = altitudeOpacity * pow(nightAlpha, 0.5);
        color = vec4(rgb, opacity);
    }

    if (u_eclipseHorizonTwilight > 0.0 && translucent == 0.0) {
        vec3 upWC = getEclipseObserverUp(czm_viewerPositionWC);
        vec3 rayDirWC = normalize(v_outerPositionWC - czm_viewerPositionWC);
        float elevation = asin(clamp(dot(rayDirWC, upWC), -1.0, 1.0));
        float band = max(0.0, 1.0 - max(elevation, 0.0) / ECLIPSE_TWILIGHT_ELEVATION);
        band *= band;
        float skyLuminance = dot(color.rgb, vec3(0.2126, 0.7152, 0.0722));
        color.rgb += skyLuminance * ECLIPSE_TWILIGHT_TINT * (u_eclipseHorizonTwilight * band);
    }

    bool linearHdrMode = u_skyAnalyticOptIn2.w > 0.5;
    if (linearHdrMode) {
        color.rgb = max(color.rgb * SKY_LINEAR_HDR_EXPOSURE_SCALE, vec3(0.0));
        nightRadiance = max(nightRadiance * SKY_LINEAR_HDR_EXPOSURE_SCALE, vec3(0.0));
    } else {
        #ifndef HDR
            color.rgb = czm_pbrNeutralTonemapping(color.rgb);
            color.rgb = czm_inverseGamma(color.rgb);
            nightRadiance = czm_pbrNeutralTonemapping(nightRadiance);
            nightRadiance = czm_inverseGamma(nightRadiance);
        #endif

        #ifdef COLOR_CORRECT
            const bool ignoreBlackPixels = true;
            color.rgb = czm_applyHSBShift(color.rgb, u_hsbShift, ignoreBlackPixels);
        #endif

        #ifndef HDR
            if (u_skyAnalyticOptIn1.x > 0.0) {
                color.rgb = clamp(color.rgb + tpdfDitherSky(gl_FragCoord.xy, u_skyAnalyticOptIn1.x), vec3(0.0), vec3(1.0));
            }
        #endif
    }

    if (translucent == 0.0) {
        float baseAlpha;
        if (linearHdrMode) {
            float boundedBlue = clamp(1.0 - exp(-max(color.b, 0.0)), 0.0, 1.0);
            baseAlpha = clamp(mix(boundedBlue, 1.0, color.a), 0.0, 1.0);
            if (hasUpperGlow) {
                float nightPeak = max(nightRadiance.r, max(nightRadiance.g, nightRadiance.b));
                float colorPeak = max(color.r, max(color.g, color.b));
                float boundedPeak = clamp(1.0 - exp(-max(max(nightPeak, colorPeak), 0.0)), 0.0, 1.0);
                baseAlpha = clamp(max(baseAlpha, boundedPeak), 0.0, 1.0);
            }
        } else {
            baseAlpha = mix(color.b, 1.0, color.a);
            if (hasUpperGlow) {
                float nightPeak = max(nightRadiance.r, max(nightRadiance.g, nightRadiance.b));
                baseAlpha = max(baseAlpha, nightPeak);
            }
        }
        color.a = baseAlpha * smoothstep(0.0, 1.0, czm_morphTime);
    }

    out_FragColor = color;
#else
    vec3 mieColor;
    vec3 rayleighColor;
    float opacity;
    float translucent;

    #ifdef PER_FRAGMENT_ATMOSPHERE
        computeAtmosphereScattering(
            v_outerPositionWC,
            lightDirection,
            rayleighColor,
            mieColor,
            opacity,
            translucent
        );
    #else
        mieColor = v_mieColor;
        rayleighColor = v_rayleighColor;
        opacity = v_opacity;
        translucent = v_translucent;
    #endif

    vec4 color = computeAtmosphereColor(v_outerPositionWC, lightDirection, rayleighColor, mieColor, opacity);

    // 360-degree horizon twilight, added in linear scatter space (before
    // the tonemap) so it composites exactly like the scattering it
    // augments. Azimuth-independent by construction: nothing in the band
    // profile references the sun direction, which is the whole point —
    // inside the umbra the surrounding penumbra lights the horizon all the
    // way round. `translucent == 0.0` mirrors the WGSL, whose
    // translucent-globe branch returns before this point.
    if (u_eclipseHorizonTwilight > 0.0 && translucent == 0.0)
    {
        vec3 upWC = getEclipseObserverUp(czm_viewerPositionWC);
        vec3 rayDirWC = normalize(v_outerPositionWC - czm_viewerPositionWC);
        float elevation = asin(clamp(dot(rayDirWC, upWC), -1.0, 1.0));
        float band = max(0.0, 1.0 - max(elevation, 0.0) / ECLIPSE_TWILIGHT_ELEVATION);
        band *= band;
        float skyLuminance = dot(color.rgb, vec3(0.2126, 0.7152, 0.0722));
        color.rgb += skyLuminance * ECLIPSE_TWILIGHT_TINT * (u_eclipseHorizonTwilight * band);
    }

    #ifndef HDR
        color.rgb = czm_pbrNeutralTonemapping(color.rgb);
        color.rgb = czm_inverseGamma(color.rgb);
    #endif

    #ifdef COLOR_CORRECT
        const bool ignoreBlackPixels = true;
        color.rgb = czm_applyHSBShift(color.rgb, u_hsbShift, ignoreBlackPixels);
    #endif

    // For the parts of the sky atmosphere that are not behind a translucent globe,
    // we mix in the default opacity so that the sky atmosphere still appears at distance.
    // This is needed because the opacity in the sky atmosphere is initially adjusted based
    // on the camera height.
    if (translucent == 0.0) {
        color.a = mix(color.b, 1.0, color.a) * smoothstep(0.0, 1.0, czm_morphTime);
    }

    out_FragColor = color;
#endif
}
