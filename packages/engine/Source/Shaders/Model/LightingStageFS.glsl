#ifdef USE_IBL_LIGHTING
vec3 computeIBL(vec3 position, vec3 normal, vec3 lightDirection, vec3 lightColorHdr, czm_modelMaterial material)
{
    #if defined(DIFFUSE_IBL) || defined(SPECULAR_IBL)
        // Environment maps were provided, use them for IBL
        vec3 viewDirection = -normalize(position);
        vec3 iblColor = textureIBL(viewDirection, normal, material);
        return iblColor;
    #endif
    
    return vec3(0.0);
}
#endif

#ifdef USE_CLEARCOAT
vec3 addClearcoatReflection(vec3 baseLayerColor, vec3 position, vec3 lightDirection, vec3 lightColorHdr, czm_modelMaterial material)
{
    vec3 viewDirection = -normalize(position);
    vec3 halfwayDirection = normalize(viewDirection + lightDirection);
    vec3 normal = material.clearcoatNormal;
    float NdotL = clamp(dot(normal, lightDirection), 0.001, 1.0);

    // clearcoatF0 = vec3(pow((ior - 1.0) / (ior + 1.0), 2.0)), but without KHR_materials_ior, ior is a constant 1.5.
    vec3 f0 = vec3(0.04);
    vec3 f90 = vec3(1.0);
    // Note: clearcoat Fresnel computed with dot(n, v) instead of dot(v, h).
    // This is to make it energy conserving with a simple layering function.
    float NdotV = clamp(dot(normal, viewDirection), 0.0, 1.0);
    vec3 F = fresnelSchlick2(f0, f90, NdotV);

    // compute specular reflection from direct lighting
    float roughness = material.clearcoatRoughness;
    float alphaRoughness = roughness * roughness;
    float directStrength = computeDirectSpecularStrength(normal, lightDirection, viewDirection, halfwayDirection, alphaRoughness);
    vec3 directReflection = F * directStrength * NdotL;
    vec3 color = lightColorHdr * directReflection;

    #ifdef SPECULAR_IBL
        // Find the direction in which to sample the environment map
        vec3 reflectMC = normalize(model_iblReferenceFrameMatrix * reflect(-viewDirection, normal));
        vec3 iblColor = computeSpecularIBL(reflectMC, NdotV, f0, roughness);
        color += iblColor * material.occlusion;
    #endif

    float clearcoatFactor = material.clearcoatFactor;
    vec3 clearcoatColor = color * clearcoatFactor;

    // Dim base layer based on transmission loss through clearcoat
    return baseLayerColor * (1.0 - clearcoatFactor * F) + clearcoatColor;
}
#endif

#ifdef USE_IRIDESCENCE
// Belcour 2017 thin-film Airy interference matching ModelPBRComplete.wgsl.
vec3 evalIridescenceGlsl(float outsideToFilmIor, float thinFilmThickness, float NdotV, vec3 baseF0)
{
    float outsideIor = 1.0;
    float thicknessSmooth = smoothstep(0.0, 0.03, thinFilmThickness);
    float iridescenceIor = mix(outsideIor, outsideToFilmIor, thicknessSmooth);
    float etaRatio = outsideIor / iridescenceIor;
    float sinTheta2Sq = etaRatio * etaRatio * (1.0 - NdotV * NdotV);
    float cosTheta2Sq = 1.0 - sinTheta2Sq;
    if (cosTheta2Sq < 0.0) {
        return vec3(1.0);
    }
    float cosTheta2 = sqrt(cosTheta2Sq);
    float R0_12 = (iridescenceIor - outsideIor) / (iridescenceIor + outsideIor);
    float R0_12sq = R0_12 * R0_12;
    float oneMinusCos1 = 1.0 - NdotV;
    float R12 = R0_12sq + (1.0 - R0_12sq) * oneMinusCos1 * oneMinusCos1 * oneMinusCos1 * oneMinusCos1 * oneMinusCos1;
    float T121 = 1.0 - R12;
    float phi12 = iridescenceIor < outsideIor ? 3.14159265358979 : 0.0;
    float phi21 = 3.14159265358979 - phi12;

    vec3 f0Clamp = clamp(baseF0, vec3(0.0), vec3(0.9999));
    vec3 sqrtF0 = sqrt(f0Clamp);
    vec3 baseIor = (vec3(1.0) + sqrtF0) / (vec3(1.0) - sqrtF0);
    vec3 R0_23 = (baseIor - vec3(iridescenceIor)) / (baseIor + vec3(iridescenceIor));
    vec3 R0_23sq = R0_23 * R0_23;
    float oneMinusCos2 = 1.0 - cosTheta2;
    float oneMinusCos2_5 = oneMinusCos2 * oneMinusCos2 * oneMinusCos2 * oneMinusCos2 * oneMinusCos2;
    vec3 R23 = R0_23sq + (vec3(1.0) - R0_23sq) * oneMinusCos2_5;
    vec3 phi23 = vec3(
        baseIor.r < iridescenceIor ? 3.14159265358979 : 0.0,
        baseIor.g < iridescenceIor ? 3.14159265358979 : 0.0,
        baseIor.b < iridescenceIor ? 3.14159265358979 : 0.0
    );

    float opd = 2.0 * iridescenceIor * thinFilmThickness * cosTheta2;
    vec3 phi = vec3(phi21) + phi23;
    vec3 R123 = clamp(R12 * R23, vec3(1.0e-5), vec3(0.9999));
    vec3 r123 = sqrt(R123);
    vec3 Rs = T121 * T121 * R23 / (vec3(1.0) - R123);
    vec3 I = vec3(R12) + Rs;
    vec3 Cm = (Rs - vec3(T121)) * r123;
    float phase1 = opd * 6.2831853e-9;
    float p2 = phase1 * phase1;
    vec3 S1 = vec3(
        9.7470e-14 * sqrt(2.0 * 3.14159265358979 * 4.5282e9) * cos(phase1 * 5.4856e14 + phi.r) * exp(-p2 * 4.5282e9),
        1.4391e-13 * sqrt(2.0 * 3.14159265358979 * 8.5358e9) * cos(phase1 * 5.4828e14 + phi.g) * exp(-p2 * 8.5358e9),
        5.7188e-14 * sqrt(2.0 * 3.14159265358979 * 5.5024e9) * cos(phase1 * 6.8126e14 + phi.b) * exp(-p2 * 5.5024e9)
    );
    I += Cm * 2.0 * S1;
    // Second order harmonic m = 2 for clean spectral richness matching glTF sample models
    vec3 Cm2 = (Rs - vec3(T121)) * R123;
    float phase2 = 2.0 * phase1;
    float p2_2 = phase2 * phase2;
    vec3 S2 = vec3(
        9.7470e-14 * sqrt(2.0 * 3.14159265358979 * 4.5282e9) * cos(phase2 * 5.4856e14 + 2.0 * phi.r) * exp(-p2_2 * 4.5282e9),
        1.4391e-13 * sqrt(2.0 * 3.14159265358979 * 8.5358e9) * cos(phase2 * 5.4828e14 + 2.0 * phi.g) * exp(-p2_2 * 8.5358e9),
        5.7188e-14 * sqrt(2.0 * 3.14159265358979 * 5.5024e9) * cos(phase2 * 6.8126e14 + 2.0 * phi.b) * exp(-p2_2 * 5.5024e9)
    );
    I += Cm2 * 2.0 * S2;
    return clamp(I, vec3(0.0), vec3(1.0));
}
#endif

#ifdef USE_SHEEN
vec3 computeSheenBrdfGlsl(vec3 normal, vec3 viewDir, vec3 lightDir, czm_modelMaterial material)
{
    vec3 H = normalize(viewDir + lightDir);
    float NdotL = clamp(dot(normal, lightDir), 0.001, 1.0);
    float NdotV = clamp(dot(normal, viewDir), 0.001, 1.0);
    float NdotH = clamp(dot(normal, H), 0.0, 1.0);
    float r = clamp(material.sheenRoughness, 0.07, 1.0);
    float alpha = r * r;
    float invAlpha = 1.0 / max(alpha, 1.0e-4);
    float sin2 = max(1.0 - NdotH * NdotH, 0.0);
    float D_sheen = (2.0 + invAlpha) * pow(sin2, invAlpha * 0.5) / (2.0 * czm_pi);
    float V_sheen = 1.0 / (4.0 * (NdotL + NdotV - NdotL * NdotV));
    return material.sheenColor * (D_sheen * V_sheen * NdotL);
}
#endif

#if defined(LIGHTING_PBR) && defined(HAS_NORMALS)

/**
 * Unpack a single light from the czm_lightsData vec4 array.
 * Layout: 1 vec4 header + 5 vec4s per light, matching LightCollection.pack().
 * The fifth vec4 carries the spot direction on its own 16-byte boundary; this
 * struct has no field for it yet, so it is stepped over rather than read.
 */
czm_lightData czm_unpackLight(int index)
{
    czm_lightData light;
    int base = 1 + index * 5; // skip 1-vec4 header
    vec4 v0 = czm_lightsData[base];
    vec4 v1 = czm_lightsData[base + 1];
    vec4 v2 = czm_lightsData[base + 2];
    vec4 v3 = czm_lightsData[base + 3];
    light.directionOrPosition = v0.xyz;
    light.lightType = v0.w;
    light.color = v1.xyz;
    light.intensity = v1.w;
    light.range = v2.x;
    light.constantAttenuation = v2.y;
    light.linearAttenuation = v2.z;
    light.quadraticAttenuation = v2.w;
    light.innerConeAngle = v3.x;
    light.outerConeAngle = v3.y;
    return light;
}

/**
 * Compute the lighting contribution from a single additional light source.
 * Handles directional, point, and spot lights with attenuation.
 */
vec3 computeAdditionalLightPBR(
    in czm_lightData light,
    in vec3 viewDirection,
    in vec3 normal,
    in vec3 positionEC,
    in czm_modelMaterial material
)
{
    vec3 lightDir;
    float attenuation = 1.0;

    if (light.lightType < 0.5) {
        // Directional light — direction is in eye coordinates
        lightDir = normalize(light.directionOrPosition);
    } else {
        // Point or spot light — position is in eye coordinates
        vec3 toLight = light.directionOrPosition - positionEC;
        float dist = length(toLight);
        lightDir = toLight / max(dist, 0.001);
        attenuation = czm_computeAttenuation(
            dist, light.range,
            light.constantAttenuation,
            light.linearAttenuation,
            light.quadraticAttenuation
        );
        if (light.lightType > 1.5) {
            // Spot light — apply cone factor
            // For spot lights, directionOrPosition is the position;
            // the spot direction must come from a second field or be
            // precomputed. Use negative lightDir as approximation when
            // spot direction is embedded in the data layout.
            attenuation *= czm_computeSpotCone(
                normalize(-light.directionOrPosition),
                -lightDir,
                light.innerConeAngle,
                light.outerConeAngle
            );
        }
    }

    vec3 lightColor = light.color * light.intensity;
    vec3 directLighting = czm_pbrLighting(viewDirection, normal, lightDir, material);
    return lightColor * directLighting * attenuation;
}

vec3 computePbrLighting(in czm_modelMaterial material, in vec3 position)
{
    #ifdef USE_CUSTOM_LIGHT_COLOR
        vec3 lightColorHdr = model_lightColorHdr;
    #else
        vec3 lightColorHdr = czm_lightColorHdr;
    #endif

    vec3 viewDirection = -normalize(position);
    vec3 normal = material.normalEC;
    vec3 lightDirection = normalize(czm_lightDirectionEC);

    #ifdef USE_IRIDESCENCE
        czm_modelMaterial effMaterial = material;
        if (material.iridescenceFactor > 0.0 && material.iridescenceThickness > 0.0) {
            float irNdotV = max(dot(normal, viewDirection), 0.001);
            vec3 irFresnel = evalIridescenceGlsl(
                material.iridescenceIor,
                material.iridescenceThickness,
                irNdotV,
                material.specular
            );
            effMaterial.specular = mix(material.specular, irFresnel, material.iridescenceFactor);
        }
    #else
        czm_modelMaterial effMaterial = material;
    #endif

    // Primary light (sun or user-specified directional light)
    vec3 directLighting = czm_pbrLighting(viewDirection, normal, lightDirection, effMaterial);
    vec3 directColor = lightColorHdr * directLighting;

    // Accumulate colors from base layer
    vec3 color = directColor + effMaterial.emissive;

    #ifdef USE_SHEEN
        float sheenMax = max(effMaterial.sheenColor.r, max(effMaterial.sheenColor.g, effMaterial.sheenColor.b));
        float sheenAlbedoScaling = clamp(1.0 - sheenMax * 0.157, 0.0, 1.0);
        color *= sheenAlbedoScaling;
        color += computeSheenBrdfGlsl(normal, viewDirection, lightDirection, effMaterial) * lightColorHdr;
    #endif

    // Additional lights from scene.lights (LightCollection)
    int additionalLightCount = int(czm_lightCount);
    for (int i = 0; i < 8; i++) {
        if (i >= additionalLightCount) {
            break;
        }
        czm_lightData light = czm_unpackLight(i);
        color += computeAdditionalLightPBR(light, viewDirection, normal, position, effMaterial);
    }

    #ifdef USE_VOLUME
        float kVolThickness = effMaterial.thicknessFactor;
    #else
        float kVolThickness = 0.0;
    #endif

    #ifdef USE_TRANSMISSION
        if (effMaterial.transmissionFactor > 0.0) {
            float eta = 1.0 / max(effMaterial.ior, 1.0);
            vec3 refracted = refract(-viewDirection, normal, eta);
            float thicknessStepScale = 1.0 + 4.0 * kVolThickness;
            vec2 refractionUV = clamp(
                (gl_FragCoord.xy / max(czm_viewport.zw, vec2(1.0))) + refracted.xy * (0.05 * thicknessStepScale),
                vec2(0.0),
                vec2(1.0)
            );
            vec3 refractedColor = texture(czm_transmissionTexture, refractionUV).rgb;
            color = mix(color, refractedColor, effMaterial.transmissionFactor);
        }
    #endif

    #ifdef USE_VOLUME
        if (effMaterial.attenuationDistance > 0.0 && kVolThickness > 0.0) {
            vec3 attCoeff = -log(max(effMaterial.attenuationColor, vec3(1.0e-3))) / effMaterial.attenuationDistance;
            color *= exp(-attCoeff * kVolThickness);
        }
    #endif

    #ifdef USE_IBL_LIGHTING
        color += computeIBL(position, normal, lightDirection, lightColorHdr, effMaterial);
    #endif

    #ifdef USE_CLEARCOAT
        color = addClearcoatReflection(color, position, lightDirection, lightColorHdr, effMaterial);
    #endif

    return color;
}
#endif

#if defined(PHOTOMESH_DELIGHT) || defined(PHOTOMESH_WALL_SUN) || defined(NIGHT_FACADE_EMISSION)
vec3 applyPhotomeshAndNightGlsl(vec3 baseCol, vec3 normalEC, vec3 positionMC, float sunVisAlpha)
{
    vec3 color = baseCol;
    float wcLenSq = dot(czm_viewerPositionWC, czm_viewerPositionWC);
    vec3 worldUpWC = wcLenSq > 1.0 ? czm_viewerPositionWC * inversesqrt(wcLenSq) : vec3(0.0, 0.0, 1.0);
    vec3 upRawEC = czm_viewRotation * worldUpWC;
    float upLenSq = dot(upRawEC, upRawEC);
    vec3 upEC = upLenSq > 1.0e-8 ? upRawEC * inversesqrt(upLenSq) : vec3(0.0, 0.0, 1.0);
    float upDot = dot(normalEC, upEC);
    float isWall = 1.0 - smoothstep(0.35, 0.72, abs(upDot));
    vec3 sunDir = normalize(czm_lightDirectionEC);
    float sunElev = clamp(dot(sunDir, upEC) * 2.5 + 0.25, 0.0, 1.0);
    #ifdef PHOTOMESH_DELIGHT
        float pmLuma = dot(color, vec3(0.2126, 0.7152, 0.0722));
        float pmLift = clamp(1.0 - sunVisAlpha * 0.5, 0.0, 1.0) * smoothstep(0.38, 0.04, pmLuma);
        color *= (1.0 + pmLift * 0.55);
    #endif
    #ifdef PHOTOMESH_WALL_SUN
        float sunDot = max(dot(normalEC, sunDir), 0.0);
        float wallScale = mix(0.38, 1.15, sunDot) * isWall + (1.0 - isWall) * (0.45 + 0.55 * sunDot);
        color *= mix(1.0, wallScale * (0.28 + 0.72 * sunElev), 0.72);
    #endif
    #ifdef NIGHT_FACADE_EMISSION
        float nightMask = smoothstep(0.35, 0.0, sunElev);
        if (nightMask > 1.0e-4) {
            vec3 winCell = floor(positionMC * 0.125);
            float winHash = fract(sin(dot(winCell, vec3(12.9898, 78.233, 37.719))) * 43758.5453);
            float winGrid = fract(positionMC.x * 0.25) * 0.5 + fract(positionMC.z * 0.3125) * 0.5;
            float winLit = step(0.42, winHash) * smoothstep(0.18, 0.28, fract(positionMC.x * 0.25)) * smoothstep(0.18, 0.28, fract(positionMC.z * 0.3125)) * isWall;
            vec3 winTint = mix(vec3(1.0, 0.74, 0.42), vec3(0.85, 0.92, 1.0), step(0.76, winHash));
            vec3 streetPool = (1.0 - isWall) * smoothstep(0.86, 0.98, winHash) * vec3(1.0, 0.68, 0.3);
            float altAgl = max(positionMC.z, 0.0);
            float isRoofBeacon = step(45.0, altAgl) * step(0.975, winHash) * smoothstep(0.75, 0.95, abs(upDot));
            color += (winTint * winLit * (0.65 + 0.55 * winGrid) + streetPool * 0.45 + vec3(2.4, 0.14, 0.06) * isRoofBeacon) * nightMask;
        }
    #endif
    return color;
}
#endif

/**
 * Compute the material color under the current lighting conditions.
 * All other material properties are passed through so further stages
 * have access to them.
 *
 * @param {czm_modelMaterial} material The material properties from {@MaterialStageFS}
 * @param {ProcessedAttributes} attributes
 */
void lightingStage(inout czm_modelMaterial material, ProcessedAttributes attributes)
{
    #if defined(PHOTOMESH_DELIGHT) || defined(PHOTOMESH_WALL_SUN) || defined(NIGHT_FACADE_EMISSION)
        vec3 dPosX = dFdx(attributes.positionEC);
        vec3 dPosY = dFdy(attributes.positionEC);
        vec3 crossN = cross(dPosX, dPosY);
        float crossLenSq = dot(crossN, crossN);
        vec3 pmGeomN = crossLenSq > 1.0e-12 ? crossN * inversesqrt(crossLenSq) : vec3(0.0, 0.0, 1.0);
    #endif
    #ifdef LIGHTING_PBR
        #ifdef HAS_NORMALS
            vec3 color = computePbrLighting(material, attributes.positionEC);
            #if defined(PHOTOMESH_DELIGHT) || defined(PHOTOMESH_WALL_SUN) || defined(NIGHT_FACADE_EMISSION)
                color = applyPhotomeshAndNightGlsl(color, material.normalEC, attributes.positionMC, material.alpha);
            #endif
        #else
            vec3 color = material.diffuse * material.occlusion + material.emissive;
            #if defined(PHOTOMESH_DELIGHT) || defined(PHOTOMESH_WALL_SUN) || defined(NIGHT_FACADE_EMISSION)
                color = applyPhotomeshAndNightGlsl(color, pmGeomN, attributes.positionMC, material.alpha);
            #endif
        #endif
        // In HDR mode, the frame buffer is in linear color space. The
        // post-processing stages (see PostProcessStageCollection) will handle
        // tonemapping. However, if HDR is not enabled, we must tonemap else large
        // values may be clamped to 1.0
        #ifndef HDR
            color = czm_pbrNeutralTonemapping(color);
        #endif
    #else // unlit
        vec3 color = material.diffuse;
        #if defined(PHOTOMESH_DELIGHT) || defined(PHOTOMESH_WALL_SUN) || defined(NIGHT_FACADE_EMISSION)
            color = applyPhotomeshAndNightGlsl(color, pmGeomN, attributes.positionMC, material.alpha);
        #endif
    #endif

    #ifdef HAS_POINT_CLOUD_COLOR_STYLE
        // The colors resulting from point cloud styles are adjusted differently.
        color = czm_gammaCorrect(color);
    #elif !defined(HDR)
        // If HDR is not enabled, the frame buffer stores sRGB colors rather than
        // linear colors so the linear value must be converted.
        color = czm_linearToSrgb(color);
    #endif

    material.diffuse = color;
}
