// Globe Terrain Shader — WebGPU
//
// Renders terrain tiles with RTE (Relative-To-Eye) positioning.
// Supports up to MAX_TEXTURES imagery layers per tile.
// Uses tile-center-relative vertex positions + u_center3D for full ECEF.
//
// References for the atmosphere terms:
//   - Eric Bruneton and Fabrice Neyret, "Precomputed Atmospheric Scattering",
//     Computer Graphics Forum 27(4), 1079 (2008) —
//     https://hal.inria.fr/inria-00288758
//     The transmittance and inscatter lookup tables the ground pass samples,
//     and the Rayleigh and Mie coefficients they are built from.
//   - Sean O'Neil, "Accurate Atmospheric Scattering", GPU Gems 2 (2005) — the
//     analytic fallback the non-lookup path follows, which is also the model
//     this project's WebGL globe uses.
//
// Features:
//   - RTE (Relative-To-Eye) precision for planetary scale
//   - Up to 4 imagery layers with alpha/brightness/contrast/saturation
//   - Day/night alpha blending per imagery layer
//   - Enhanced night rendering with city lights emission and terminator glow
//   - Lambert diffuse lighting from sun direction
//   - Fog blending (distance-based atmosphere fade)
//   - Atmosphere integration (Rayleigh-approximated horizon glow)
//   - Enhanced ocean rendering: Fresnel, deep water color, multi-octave waves,
//     foam/whitecaps, environment reflection, subsurface scattering
//   - Water mask support with smooth coastline transitions
//   - Cartographic limit rectangle clipping (discard-based)
//   - Log depth for multi-frustum precision
//   - Quantized terrain vertex decoding (TerrainQuantization.BITS12)
//   - Shadow receive (PCF shadow mapping)
//   - Clipping planes with edge highlighting
//
// Vertex data format (uncompressed, TerrainQuantization.NONE):
//   position3DAndHeight: vec4 (posX, posY, posZ, height) — relative to tile center
//   textureCoordAndEncodedNormals: vec4 (u, v, encodedNormal, webMercatorT)
//
// Vertex data format (quantized, TerrainQuantization.BITS12):
//   compressed0: vec4 (compressedXY, compressedZH, compressedUV, encodedNormal)

// Camera uniforms (group 0, binding 0).
//
// Scene mode constants (matches SceneMode.js):
//   0 = MORPHING       — transitional state during mode changes
//   1 = COLUMBUS_VIEW  — 2.5D perspective with planar projection + height
//   2 = SCENE2D        — top-down orthographic, planar projection, height=0
//   3 = SCENE3D        — full 3D perspective with RTE positioning
struct CameraUniforms {
  mvpRelativeToEye: mat4x4<f32>,
  modifiedModelView: mat4x4<f32>,
  // Projection * modifiedModelView. Used by 2D / Columbus / Morphing paths
  // where positions are planar (vec3(height, lon, lat)) and the RTE/eye
  // encoding is meaningless. Matches WebGL u_modifiedModelViewProjection.
  modifiedModelViewProjection: mat4x4<f32>,
  encodedCameraHigh: vec3<f32>,
  ellipsoidInverseRadiiX: f32,
  encodedCameraLow: vec3<f32>,
  ellipsoidInverseRadiiY: f32,
  // Tile encoding center in ECEF, emulated f64 via high/low split.
  // Raw f32 center3D (up to ~6.4e6 m for Earth) loses ~0.5 m of precision
  // per component, which defeats the RTE emulation when combined with
  // tile-local positions. Keeping the split lets the SCENE3D branch do
  // proper (center3DHigh - encodedCameraHigh) + (center3DLow - encodedCameraLow)
  // subtraction and preserve sub-meter precision at orbital altitudes.
  center3DHigh: vec3<f32>,
  ellipsoidInverseRadiiZ: f32,
  center3DLow: vec3<f32>,
  // Device pixel ratio, the WGSL counterpart of the `czm_pixelRatio`
  // automatic uniform. It reuses the padding slot after `center3DLow`, so the
  // buffer keeps its float count and every tail offset stays put. Read it
  // through `czm_pixelRatio()`: globe materials whose widths are authored in
  // CSS pixels scale by it exactly as their GLSL sources do.
  pixelRatio: f32,
  sunDirectionEC: vec3<f32>,
  enableLighting: f32,
  scaleAndBias: mat4x4<f32>,
  minMaxHeight: vec2<f32>,
  // Ellipsoid mean radius (meters) — replaces the hardcoded EARTH_RADIUS
  // constant so Mars / Moon / custom ellipsoids produce correct altitude
  // calculations. The oblate axis ratio is read from `ellipsoidInverseRadii*`.
  ellipsoidRadius: f32,
  // Dynamic vessel-wake gate in [0, 1], read by the enhanced ocean's Kelvin
  // wake. Exactly 0 unless a wake can actually be drawn: it needs
  // `globe.water.vesselWakeEnabled` AND emitter positions uploaded to this
  // shader, and that upload is not wired yet, so today it is
  // always 0. It is its own lane because it used to share `hdrControl.z` with
  // the quality-preset and relief detail bias, which let a HIGH preset alone
  // switch the wake on. This is the former `_pad3` word.
  vesselWakeGate: f32,
  // 2D / Columbus View support.
  // tileRectangle: west, south, east, north (radians)
  tileRectangle: vec4<f32>,
  // southAndNorthLatitude: x=south, y=north (radians)
  // southMercatorYAndOneOverHeight: x=southMercatorY, y=1/mercatorHeight
  southAndNorthLatitude: vec2<f32>,
  southMercatorYAndOneOverHeight: vec2<f32>,
  // sceneMode: 0=MORPH, 1=COLUMBUS, 2=2D, 3=3D
  // morphTime: 0..1 blend factor (0=2D, 1=3D)
  // useWebMercator: 1 if map projection is Web Mercator, 0 if Geographic
  // oceanTransitionDeficit: 1 while the enhanced-ocean pipelines are still
  //   compiling after `enableEnhancedOcean` was turned on at runtime, falling
  //   to 0 over about 600 ms, and 0 otherwise. The enhanced arm reads
  //   `oceanTransition = 1 - deficit`. CPU side:
  //   `WebGPUGlobeSurfaceRenderer._getOceanTransitionDeficit`. This is the
  //   former `_pad4` alignment word.
  sceneMode: f32,
  morphTime: f32,
  useWebMercator: f32,
  oceanTransitionDeficit: f32,
  // Last frame's viewProjection, captured by `UniformState.update()` before
  // it overwrites `_viewProjection` with the new camera state. Motion-vector
  // passes read this to reproject the current fragment into the previous
  // frame's NDC. On the first frame it holds `Matrix4.IDENTITY`
  // (`UniformState` constructor default), which is indistinguishable from a
  // real identity view, so motion-vector output gates on a separate
  // valid-history flag rather than on matrix contents.
  previousViewProjection: mat4x4<f32>,
  // Atmosphere parameters mirroring WebGL's `u_atmosphere*` automatic
  // uniforms (defaults from `Atmosphere.js`):
  //   xyz = light direction in WORLD coords (sun or scene light)
  //   w   = atmosphereLightIntensity (default 10.0)
  // The CPU packer writes either `czm_sunDirectionWC` (when
  // `DYNAMIC_ATMOSPHERE_LIGHTING_FROM_SUN`) or `czm_lightDirectionWC`
  // (matches the WebGL `atmosphereLightDirection` choice in GlobeVS.glsl).
  atmosphereLightDirectionAndIntensity: vec4<f32>,
  // xyz = Rayleigh scattering coefficients (m^-1 per channel)
  // w   = Rayleigh scale height (meters, default 8500)
  atmosphereRayleighCoefficientAndScale: vec4<f32>,
  // xyz = Mie scattering coefficients (m^-1 per channel — usually grey)
  // w   = Mie scale height (meters, default 1200)
  atmosphereMieCoefficientAndScale: vec4<f32>,
  // x = Mie phase anisotropy (Henyey-Greenstein g, default 0.758)
  // y = Atmosphere inner radius (meters — typically planet's max
  //     ellipsoid radius)
  // z = Atmosphere outer radius (inner + ATMOSPHERE_THICKNESS where
  //     ATMOSPHERE_THICKNESS = 111e3 m). Packed here so the WGSL doesn't
  //     repeat the constant; CPU keeps the contract single-sourced.
  // w = 1.0 when ground atmosphere shading is enabled, 0.0 otherwise.
  //     The fog/atmosphere branches in the FS gate on this so disabling
  //     atmosphere from JS (`scene.fog.enabled = false`, etc.) doesn't
  //     leak into the per-vertex ray-march cost.
  atmosphereParams: vec4<f32>,
  // Mirrors WebGL's `czm_lightColor` automatic uniform. Read by the Lambert
  // diffuse path so a scene-provided custom light color (`scene.light.color`)
  // reaches the globe. White (1,1,1) when no custom light is set. `.w` packs
  // `terrainPbrSnowlineMeters` (default 2150.0).
  lightColor: vec4<f32>,
  // Custom Lambert coefficients, supplied by the tile provider.
  // Mirrors WebGL's `u_lambertDiffuseMultiplier` and
  // `u_vertexShadowDarkness` fragment uniforms (see GlobeFS.glsl L132-133,
  // L559). When the terrain provider supplies vertex normals (e.g. STK
  // World Terrain with normals), the WebGL ENABLE_VERTEX_LIGHTING path
  // uses the formula
  //   diffuse = clamp(NdotL * lambertDiffuseMultiplier + vertexShadowDarkness, 0, 1)
  // — a direct linear ramp with no per-altitude fade.
  //
  //   x = lambertDiffuseMultiplier  (default 0.9 from Globe.js:170)
  //   y = vertexShadowDarkness      (default 0.3 from Globe.js:523)
  //   z = hasVertexNormals flag — when > 0.5, the Lambert path uses the
  //       (x, y) coefficients directly (matches WebGL ENABLE_VERTEX_LIGHTING);
  //       when <= 0.5, the Lambert path runs WebGL's ENABLE_DAYNIGHT_SHADING
  //       formula `mix(1, clamp(NdotL × 5 + 0.3, 0, 1), fade)`.
  //   w = zoomedOutOceanSpecularIntensity. Mirrors WebGL's
  //       `u_zoomedOutOceanSpecularIntensity`, which `Globe.beginFrame` sets
  //       per-frame: 0.4 when showGroundAtmosphere (the default), 0.5
  //       otherwise, 0.0 outside SCENE3D. Consumed by `computeEnhancedOcean`'s
  //       specular surfaceReflectance.
  // The day/night camera-distance fade is not carried here; it is a
  // per-tile-UB scalar, `TileUniforms.lightingFade`, packed in the same pass
  // as `nightFade*Distance`.
  lighting: vec4<f32>,
  // Renderer-wide log depth.
  //   x = frustum near, y = frustum far,
  //   z = oneOverLog2FarDepthFromNearPlusOne (the log-depth factor),
  //   w = terrainPbrWetShoreWidth (default 0.18).
  // Packed unconditionally by WebGPUGlobeSurfaceCameraUB from the live
  // frustum; the `//>>ifdef LOG_DEPTH` blocks below are the only readers, and
  // that define is set only when `isWebGPULogDepthActive(context, frameState)`
  // holds (master switch AND `frameState.useLogDepth`). When it does not — 2D,
  // Columbus View, any orthographic frustum, or `logarithmicDepthBuffer` off —
  // no `@builtin(frag_depth)` member exists in FragOutput and the globe writes
  // the rasterizer's hyperbolic NDC z, matching every sibling producer sharing
  // the attachment. See WebGPULogDepth.ts.
  logDepth: vec4<f32>,
  // The globe's registered pick-ID color, read only by `fragmentPickMain`.
  // Packed at the camera-UB tail by WebGPUGlobeSurfaceCameraUB, so it shifts
  // no existing offset. (0,0,0,0) unless `globe.pickable` is set: the pick
  // framebuffer still receives globe depth — which is what
  // `scene.pickPosition` needs, matching WebGL's `updateForPick` re-push —
  // but writes a zero pick color, leaving `scene.pick` undefined over the
  // globe as on WebGL. With `globe.pickable` set this carries the real
  // pick-ID color and `scene.pick` returns the Globe.
  pickColor: vec4<f32>,
  // Sun-view cloud beer-shadow-map projection. `cloudShadowVP` maps a world
  // (ECEF) position into the sun's orthographic clip space; the fragment
  // shader projects the fragment, reads the cloud optical-depth column from
  // `cloudShadowMap` (group 2 binding 9), and darkens the lit ground by
  // transmittance = exp(-depth·absorption). `cloudShadowControl`: x = enabled
  // (1.0 when globe.cloudCastShadows is set and a real map was rendered), y =
  // absorptionCoeff, so exp() matches the cloud render, z = strength (0..1
  // darkening scale), w = reserved. (identity, 0,0,0,0) by default, keeping
  // the fragment gate (`x > 0.5`) closed and the render unchanged.
  cloudShadowVP: mat4x4<f32>,
  cloudShadowControl: vec4<f32>,
  // Underground tint, the twin of GlobeFS' UNDERGROUND_COLOR path.
  // Mirrors WebGL's `u_undergroundColor` + `u_undergroundColorAlphaByDistance`
  // (GlobeFS.glsl lines 123-126, applied at lines 735-744).
  //   undergroundColor — globe.undergroundColor RGBA.
  //   undergroundColorAlphaByDistance — NearFarScalar packed as
  //     (near, nearValue, far, farValue).
  //   undergroundControl:
  //     x = show flag. Mirrors WebGL's `showUndergroundColor` compile-time
  //         gate: isUndergroundVisible(tileProvider, frameState) && SCENE3D
  //         && undergroundColor.alpha > 0 && (nearValue > 0 || farValue > 0).
  //     y = max(czm_eyeHeight, 0) — camera height above the ellipsoid
  //         (WebGL reads the `czm_eyeHeight` automatic uniform in the FS;
  //         the clamped value is packed CPU-side).
  //     z = ocean shore detail: 1.0 when `globe.enableOceanShoreDetail` is
  //         set (the twin of WebGL's APPLY_OCEAN_SHORE_DETAIL define),
  //         selecting the Lekner-Dorf wet-sand albedo over the linear
  //         darkening.
  //     w = reserved.
  // All-zero by default, keeping the fragment gate
  // (`undergroundControl.x > 0.5`) closed and the render unchanged when the
  // feature is off.
  undergroundColor: vec4<f32>,
  undergroundColorAlphaByDistance: vec4<f32>,
  undergroundControl: vec4<f32>,
  // Per-fragment translucent-globe alpha.
  // Mirrors WebGL's `u_frontFaceAlphaByDistance` / `u_backFaceAlphaByDistance`
  // (GlobeFS.glsl lines 112-114, applied at lines 746-751 under `#ifdef
  // TRANSLUCENT`). Each is a NearFarScalar packed (near, nearValue, far,
  // farValue) — globe.translucency.frontFaceAlpha × frontFaceAlphaByDistance
  // resolved CPU-side by GlobeTranslucencyState.update, with WebGL's
  // camera-underground front/back swap pre-applied
  // (GlobeSurfaceTileProviderRendering.js:1487-1492).
  //   translucencyControl.x = enable flag — mirrors the WebGL TRANSLUCENT
  //     compile-time define, emitted exactly when
  //     `globeTranslucencyState.translucent` (front faces translucent).
  //     y, z, w = reserved.
  // All-zero by default, keeping the fragment gate
  // (`translucencyControl.x > 0.5`) closed and the render unchanged when
  // globe.translucency is disabled.
  translucencyFrontAlphaByDistance: vec4<f32>,
  translucencyBackAlphaByDistance: vec4<f32>,
  translucencyControl: vec4<f32>,
  // `czm_gammaCorrect` gate.
  // x = 1.0 when `scene.highDynamicRange` is on (`frameState.useHDR`),
  //     mirroring WebGL's single `HDR` define, which
  //     `DerivedCommand.createHdrCommand` pushes on `scene._hdr` alone rather
  //     than on the presence of an HDR canvas. Under HDR, `czm_gammaCorrect`
  //     decodes sRGB to linear as WebGL's `#ifdef HDR` path does, so the
  //     post-process Tonemap stage — enabled on the same `highDynamicRange`
  //     flag — can tonemap and re-encode the linear radiance. Gating instead
  //     on an actual HDR canvas leaves imagery un-decoded while Tonemap still
  //     gamma-encodes it, which double-encodes into a twice-bright globe.
  //     Matches the globe's own atmosphere/fog gate
  //     (`groundAtmosphereControl.w`, also `frameState.useHDR`).
  // y = czm_gamma (uniformState.gamma, default 2.2).
  // z = water detail bias: quality preset (LOW -0.35, HIGH +0.45) plus half the
  //     bathymetric relief boost. Read by the enhanced ocean only. The vessel
  //     wake does NOT ride here; it has `vesselWakeGate`.
  // w = reserved (0.0).
  // All-zero by default, which leaves `czm_gammaCorrect` an identity no-op
  // and the SDR render unchanged.
  hdrControl: vec4<f32>,
  // Cloud-shadow cascade tail.
  // When the opt-in `cloudShadowCascades` tier is active, the cloud beer-shadow-
  // map is rendered as three cascades (near/mid/far, geometric ÷3 footprints)
  // stacked into a 512×1536 atlas bound at `cloudShadowMap`. `cloudShadowVP` (the
  // existing mid-struct field) is the NEAR cascade's world→sun-clip matrix;
  // `cloudShadowVP1`/`cloudShadowVP2` are the mid/far ones. `cloudShadowControl.w`
  // carries the cascade count (3.0 when active, 0 otherwise). The fragment
  // shader picks the finest cascade whose footprint contains the fragment.
  // All-zero with count 0 by default, so `sampleCloudGroundShadow` takes the
  // single-map branch and the render is unchanged when the tier is off.
  cloudShadowVP1: mat4x4<f32>,
  cloudShadowVP2: mat4x4<f32>,
  // x = atlas tile count (3.0 when the cascade atlas is bound, else 0).
  // y = eye-relative flag: > 0.5 means every `cloudShadowVP*` above is
  //     `worldToSunClip * translate(camera)`, so the fragment shader must
  //     project `v_positionRTE`. 0 keeps the absolute matrices and
  //     `v_positionMC` for the planar scene modes.
  // z = reserved (0.0); w = reserved (0.0).
  cloudShadowCascadeParams: vec4<f32>,
  // Celestial water reflection: the microfacet Sun glint and the moonglade the
  // FFT ocean carries in `Ocean/OceanSurface.wgsl`, ported here so the same
  // law reaches the globe's own water rather than only the opt-in surface.
  //
  //   celestialControl.x = enable. Exactly 0 unless
  //       `Globe.oceanCelestialReflection` is set, and both ocean branches
  //       then take the historical shininess-10 Phong lobe they always drew.
  //                   .y = base microfacet roughness of the near water.
  //                   .z = multiplier on the reflected solar disc.
  //                   .w = sine of the Sun's angular radius.
  //   celestialMoonDirectionAndPhase.xyz = unit direction to the Moon in EYE
  //       coordinates, or exactly zero on a frame that draws no Moon. The zero
  //       vector needs no companion flag: it drives the glint's own horizon
  //       test and the rise gate to zero on its own.
  //                                  .w  = illuminated fraction, 0 at new Moon.
  //   celestialMoonControl.x = multiplier on the reflected lunar disc.
  //                       .y = sine of the Moon's angular radius.
  //                       .z, .w = reserved.
  //
  // All-zero by default, so `celestialControl.x > 0.0` is closed and the
  // render is byte-identical to what it was before this tail existed.
  celestialControl: vec4<f32>,
  celestialMoonDirectionAndPhase: vec4<f32>,
  celestialMoonControl: vec4<f32>,
  // Eye cartographic frame — the WGSL twins of `czm_eyeCartographic`,
  // `czm_eyeToEnu` and `czm_eyeEllipsoidCurvature`, the three inputs
  // `csm_eyeToCartographicDelta` reads. Packed at the tail by
  // `WebGPUGlobeSurfaceCameraUB.writeEyeCartographicTail` (floats 244-263),
  // so every offset above — `previousViewProjection` at 100-115 included —
  // is unmoved.
  //
  // `eyeToEnu` is a `mat3x3<f32>`: WGSL lays that out as THREE vec4 columns,
  // twelve floats with a padding lane after every third, where GLSL's `mat3`
  // is nine tight ones. The packer writes three values and a zero per column
  // to match. Zero when the camera has no cartographic position, which a
  // consumer detects as a zero-determinant rotation.
  eyeCartographic: vec3<f32>,
  // The vec3's alignment lane carries the unwrapped scene wave seconds
  // (WebGL's `u_oceanWaveSeconds`) for the opt-in WATER_PROVIDER_PARITY
  // classic waves (water round 6); no other variant reads it. Written by
  // `createCameraUniformBuffer` after the eye-cartographic tail.
  oceanWaveSeconds: f32,
  eyeToEnu: mat3x3<f32>,
  eyeEllipsoidCurvature: vec2<f32>,
  rovSpotlightGain: f32,
  emergenceWetness: f32,
  // Enhanced-ocean camera lanes packed by WebGPUGlobeSurfaceWaterUB:
  //   waterCameraControl.x = near-surface transparency in [0, 1]
  //                     .y = manual dive depth in metres (>= 0)
  //                     .z = active 3D FFT ocean core radius in metres (0 when inactive)
  //                     .w = resident EGM2008 geoid undulation at eye in metres (0 on ellipsoid)
  //   waterWaveGroupControl.xy = per-tile f64 fractional wave-group phase (33396 repeats)
  //                        .zw = per-tile f64 fractional seabed-lattice phase (1000 repeats)
  waterCameraControl: vec4<f32>,
  waterWaveGroupControl: vec4<f32>,
};

@group(0) @binding(0) var<uniform> camera: CameraUniforms;

// Eclipse uniforms (group 0, binding 2).
//
// Dedicated terrain-global carrier, prepared once per logical View/frame and
// reused by every tile/pass. It deliberately does not live in CameraUniforms:
// camera UBs are per tile/pass, while this 64-byte payload changes only with
// the eclipse geometry/View. The two body vectors are geocentric so capture
// cameras can reuse the same carrier:
//   sunDirectionAndInvRange.xyz       = normalize(S_ECEF)
//   sunDirectionAndInvRange.w         = 1 / length(S_ECEF)
//   moonDirectionDeltaAndInvRange.xyz = normalize(M_ECEF) - normalize(S_ECEF)
//   moonDirectionDeltaAndInvRange.w   = 1 / length(M_ECEF)
// params.x is the five-state gate (0 inert, 1 active/custom light,
// 2 active/SunLight, 3 correction-only/SunLight, 4 correction-only/custom);
// params.y is the reciprocal of the camera-anchored eclipse factor already
// applied at the uniform source, so a fragment-local factor can divide it back
// out; params.zw and params2.w are the limb-darkening fit. params2.x is the
// radiometric floor; params2.yz carry the exposure exponent and antumbral lift.
struct EclipseUniforms {
  sunDirectionAndInvRange: vec4<f32>,
  moonDirectionDeltaAndInvRange: vec4<f32>,
  params: vec4<f32>,
  params2: vec4<f32>,
};

@group(0) @binding(2) var<uniform> eclipseUniforms: EclipseUniforms;

//>>ifdef LOG_DEPTH
// Renderer-wide log depth (Approach A). The globe shader is fully inline
// (it does not use the #import chunk system), so these mirror the canonical
// definitions in Shaders/WebGPU/chunks/functions/csm_{vertexLogDepth,
// writeLogDepth}.wgsl — keep them in sync. near/far/factor come from
// camera.logDepth (packed by WebGPUGlobeSurfaceCameraUB).
fn csm_vertexLogDepth(clipPosition: vec4<f32>, near: f32) -> f32 {
  // Linear "eye distance from near, plus one" — interpolated; the FS takes log2.
  return (clipPosition.w - near) + 1.0;
}
fn csm_updatePositionDepth(clipPosition: vec4<f32>) -> vec4<f32> {
  // Clamp clip z (WebGPU NDC [0,1]) so FP rounding at huge far/near ratios
  // can't clip a vertex before the FS writes the correct log depth.
  var coords = clipPosition;
  coords.z = clamp(coords.z / coords.w, 0.0, 1.0) * coords.w;
  return coords;
}
fn csm_writeLogDepth(depthFromNearPlusOne: f32, oneOverLog2FarDepthFromNearPlusOne: f32) -> f32 {
  return log2(depthFromNearPlusOne) * oneOverLog2FarDepthFromNearPlusOne;
}
// Per-fragment interpolated depthFromNearPlusOne, stashed by fragmentMain so
// makeFragOutput (called from ~15 sites) can write frag_depth without a param.
var<private> g_fragLogDepth: f32;
//>>endif
//>>ifdef ENHANCED_OCEAN
var<private> g_enhancedWaterNormalEC: vec3<f32>;
var<private> g_enhancedWaterRoughness: f32;
var<private> g_enhancedWaterCoverage: f32;
//>>endif

// Tile imagery uniforms (group 0, binding 1).
//
// The per-layer struct carries hue, oneOverGamma, split, colorToAlpha
// (vec4 = rgb + threshold; threshold < 0 disables) and cutoutRectangle (vec4
// in tile-UV space; zero-area disables). The layout is alignment-driven: vec4
// fields first, then a 4-scalar slot, then a second 4-scalar slot for the
// remaining per-layer scalars. 24 floats / 96 bytes per layer × 16 = 1536 B.
struct ImageryLayer {
  translationAndScale: vec4<f32>,
  texCoordsRect: vec4<f32>,
  // colorToAlpha.rgb = key color, .a = threshold (< 0 disables — matches
  // WebGL convention from GlobeSurfaceTileProviderRendering.js)
  colorToAlpha: vec4<f32>,
  // cutoutRectangle in tile-UV space (west, south, east, north). When any
  // component is non-zero AND the rectangle has positive area, fragments
  // INSIDE this rectangle have the layer's contribution skipped. Zero-area
  // disables the cutout (matches WebGL `u_dayTextureCutoutRectangles`).
  cutoutRectangle: vec4<f32>,
  alpha: f32,
  brightness: f32,
  contrast: f32,
  saturation: f32,
  // Per-layer hue rotation in radians (0 = no change).
  hue: f32,
  // 1.0 / layer.gamma — pre-divided on CPU. 1.0 = no change.
  oneOverGamma: f32,
  // SplitDirection: -1 = LEFT (only show when fragX < splitPosition),
  // 0 = NONE (always show), +1 = RIGHT (only show when fragX > splitPosition).
  split: f32,
  // The imagery tile size, in pixels, this layer's magnification fade is
  // measured against, and 0 for a layer that does not fade. Multiplied by
  // translationAndScale.zw it gives imagery texels per unit of tile texture
  // coordinate, which is what turns a screen-space UV derivative into a texel
  // footprint. Zero is the sentinel for a layer that never fades, and it agrees
  // with the arithmetic it short-circuits: a zero tile size makes the footprint
  // zero, and a footprint that is not positive is the unmeasurable case the law
  // already answers with full strength.
  nightFadeTilePixels: f32,
};

// Maximum imagery layers per draw call. WebGPU minimum guarantee for
// `maxSampledTexturesPerShaderStage` is 16, so 16 is the safe upper bound
// without device-limit probing. Tiles with >16 layers fall back to multi-pass
// rendering (handled CPU-side by WebGPUGlobeSurfaceRenderer.createTileCommands).
struct TileUniforms {
  layers: array<ImageryLayer, 16>,
  // Per-layer day/night alpha pairs (dayAlpha, nightAlpha) packed two layers
  // per vec4: dayNightAlpha[i/2].xy = layer (2i)'s pair, .zw = layer (2i+1)'s
  // pair. Array stride forced to 16 by uniform-address-space rules.
  dayNightAlpha: array<vec4<f32>, 8>,
  // Per-layer useWebMercatorT flag (>0.5 → use webMercatorT, otherwise geo V).
  // Packed 4 layers per vec4: useWebMercatorTLayer[i/4][i%4].
  useWebMercatorTLayer: array<vec4<f32>, 4>,
  layerCount: f32,
  fogDensity: f32,
  fogOffset: f32,
  fogMinimumBrightness: f32,
  waterMaskTranslationAndScale: vec4<f32>,
  cartographicLimitRect: vec4<f32>,
  nightFadeOutDistance: f32,
  nightFadeInDistance: f32,
  verticalExaggeration: f32,
  verticalExaggerationRelativeHeight: f32,
  // Flags: x=hasWaterMask, y=enableClipping, z=showOceanWaves, w=isSubsequentPass
  flags: vec4<f32>,
  // Night and ocean enhancement parameters. Every slot in these two vec4s
  // uses a negative value as the "CPU supplied nothing, use the shader
  // default" marker (see the getters below and
  // `WebGPUGlobeTunables.GLOBE_UB_UNSET`); a zero here is a real, honoured
  // zero.
  // oceanParams: x=deepR, y=deepG, z=deepB, w=fresnelPower
  oceanParams: vec4<f32>,
  // nightOceanParams: x=nightIntensity, y=oceanReflectivity, z=foamThreshold, w=oceanDarkening
  nightOceanParams: vec4<f32>,
  time: f32,
  // Modulates the fog exponential to match WebGL's
  // `czm_fog(dist, color, fogColor, scalar)`. Default 0.15.
  fogVisualDensityScalar: f32,
  // splitPosition in framebuffer pixels (matches @builtin(position).x).
  // CPU side multiplies `frameState.splitPosition` (a 0..1 fraction) by
  // `drawingBufferWidth`, mirroring WebGL's `czm_splitPosition` auto-uniform.
  splitPosition: f32,
  // WebGL's day/night camera-distance fade, `GlobeFS.glsl:642`:
  //   fade = clamp((cameraDist - fadeOutDist) / (fadeInDist - fadeOutDist), 0, 1)
  // Computed CPU-side from `globe.lightingFadeOutDistance` /
  // `lightingFadeInDistance`, because the WGSL has neither `czm_view` nor
  // `czm_frustumPlanes` to reproduce GLSL's per-scene-mode `cameraDist`.
  // 0 near the ground, where the day/night diffuse is mixed to full brightness
  // and the globe renders flat-lit as it does on WebGL; 1 at orbit, where the
  // ramp applies in full. Distinct from `groundAtmosphereControl.y`, which
  // carries the same clamp but is forced to zero whenever the
  // ground-atmosphere drape is off; the lighting fade has no such gate on
  // WebGL, so it needs its own slot.
  lightingFade: f32,
  // Per-tile controls. The first two fields are diagnostics; the third is an
  // explicit Globe appearance control:
  //   x = tileLevel — LOD depth integer (read by fragmentDebugLod)
  //   y = isolateImageryLayer — index 0..15 to render alone, or -1 for all
  //                              (read by fragmentMain when set)
  //   z = optional terminator-glow strength; 0 is the natural/parity identity
  //   w = dayNightAlphaActive — 1.0 when at least one imagery layer on this
  //       tile carries a day/night alpha away from 1.0. The twin of WebGL's
  //       per-tile `APPLY_DAY_NIGHT_ALPHA` define, which
  //       `GlobeSurfaceTileProviderRendering` derives from the same resolved
  //       per-layer values. It opens the day/night fade independently of
  //       `camera.enableLighting`, so a night imagery layer reads as night on
  //       a globe that is otherwise unlit.
  tileControls: vec4<f32>,
  // Globe hue/saturation/brightness shift. When any channel
  // is non-zero (|shift| > 0.001) the final composite color is
  // converted to HSB, shifted, and converted back. Matches the
  // WebGL path's `u_hsbShift` in GlobeFS.glsl.
  //   x = hueShift (-inf..+inf, wrapped via fract)
  //   y = saturationShift (-1..+1, clamped)
  //   z = brightnessShift (-1..+1, clamped)
  //   w = nightDarkness. Not an HSB channel: the vec3 payload above needs a
  //       fourth scalar for alignment, and that scalar was written as a
  //       constant zero and read nowhere. It now carries
  //       `globe.nightDarkness`, clamped to [0, 1] CPU-side, with 1.0 the
  //       multiplicative identity. Reusing it keeps every offset after this
  //       member fixed, which a new member would not.
  hsbShift: vec4<f32>,
  // Ground-atmosphere drape control. WebGL delivers atmospheric color over
  // the planet disk through two paths: the fog branch close to the ground,
  // and the `#else` `lightingFade` branch far from it. This slot drives the
  // far-from-ground one; without it, above roughly 800 km — where fog is
  // disabled — the disk carries no drape at all and only the SkyAtmosphere
  // shell at the limb remains visible.
  //   x = enable flag (1.0 if showGroundAtmosphere AND fade > 0)
  //   y = fade scalar (pre-computed CPU-side; same formula as
  //       GlobeFS.glsl line 391 — drives the final mix factor between
  //       imagery and atmosphere color)
  //   z = atmosphereLightIntensity
  //   w = HDR flag (frameState.useHDR), the twin of GLSL's `#ifndef HDR`
  //       around the ground-atmosphere and fog tonemap. Not free.
  groundAtmosphereControl: vec4<f32>,
  // WebGL's `u_initialColor`: `globe.baseColor` on the first pass, which is
  // what shows where no imagery is available, and transparent black on
  // subsequent multi-pass imagery passes (WebGL's `otherPassesInitialColor`).
  initialColor: vec4<f32>,
  // WebGL's `u_translucencyRectangle`
  // (GlobeFS.glsl `inTranslucencyRectangle()`): `globe.translucency.rectangle`
  // antimeridian-clipped and localized to this tile's UV space
  // (west, south, east, north), packed by WebGPUGlobeSurfaceTileUB. The
  // translucency alpha multiply only applies to fragments STRICTLY inside
  // this rectangle (matches WebGL's `>` / `<` tests). The default
  // Rectangle.MAX_VALUE localizes to a rect containing [0,1]² so every
  // fragment qualifies. All-zero when translucency is off — inert because
  // the `camera.translucencyControl.x` gate is closed then anyway.
  localizedTranslucencyRectangle: vec4<f32>,
  // Ocean-wave relative-to-eye phase decomposition. The f64-computed per-tile,
  // per-octave phase offsets fract(rectOriginNorm × Rᵢ) keep the sampled
  // ellipsoid-UV coordinate small: the absolute `euv × Rᵢ` reaches ~2.7e6 for
  // the 15 m ripple, where an f32 ulp is ~0.25 of a repeat, which stair-steps
  // the wave into bands and freezes its advection.
  // See WebGPUGlobeSurfaceTypes.ts offsets 484-491.
  //   oceanWavePhaseA: (.xy)=octave1 phase (u,v), (.zw)=octave2 phase (u,v)
  oceanWavePhaseA: vec4<f32>,
  //   oceanWavePhaseB: (.xy)=octave3 phase (u,v),
  //                    (.zw)=oceanWaveSpanNorm (normalized ellipsoid-UV tile
  //                          span: width×1/2π, height×1/π — packed to dodge the
  //                          f32 east−west cancellation that would seam scales).
  oceanWavePhaseB: vec4<f32>,
  // Half-pixel band across a draped polyline's edge over which coverage fades,
  // read by `vectorPolylineRender`. The twin of `VectorCommon.glsl`'s
  // `vectorCoverageRadius`: 0.5 when the vector provider antialiases, 0.0 when
  // it does not, and 0.0 is a real, honoured zero (a hard edge), not an
  // "unset" marker.
  //
  // WebGL carries this as a compile-time constant behind `VECTOR_ANTIALIAS`,
  // one of the shader-set flag bits. This backend cannot: the vector gate here
  // is a runtime read (see the `vectorTileData` binding comment), and a define
  // would fork every globe pipeline variant. A uniform is also the only home
  // that stays correct when the flag is toggled on a live provider — the
  // per-tile storage buffer is baked once and cached, so a value packed there
  // would go stale, while this buffer is rewritten every frame from the same
  // `vectorProvider.antialias` WebGL reads.
  vectorCoverageRadius: f32,
  // Astronomical tide height in metres at this tile (float 493, a former
  // padding word). Enhanced ocean only: the CPU writes 0 at defaults, and the
  // default coast ignores it.
  oceanTideHeight: f32,
  // Ground size, in meters, of this tile's UV domain, along each UV axis —
  // the uniform twin of `VectorCommon.glsl`'s `u_vectorMetersPerUv`, packed
  // from the same `VectorTileData.metersPerUv` the WebGL uniform map reads
  // (`GlobeSurfaceTileProviderRendering.js`). `vectorPolylineRender` needs it
  // to measure a GROUND-METRE stroke width, which is what a negative packed
  // width marks.
  //
  // WGSL gives a `vec2<f32>` an 8-byte alignment, so it starts at float 494
  // rather than 493 — float 493 is `oceanTideHeight`, declared above, and
  // the struct's total size stayed 496 floats (the tail after it took it to 500). `TILE_UNIFORM_FLOATS`
  // and `VECTOR_METERS_PER_UV_OFFSET` in `WebGPUGlobeSurfaceTypes.ts` are the
  // CPU half of that pair; `vector-layer-draping.spec.mjs` derives this
  // member's offset from THIS struct text and fails if the two drift.
  //
  // All-zero on a tile with no baked vector data. That is unreachable from
  // the metres branch (the storage buffer is then the all-zero placeholder
  // and `vectorPolylineRender` returns at the `gridWidth == 0u` gate), but
  // the branch still tests it: a zero here would drive `pixelsPerMeter` to
  // infinity and paint the whole tile, and degrading to the pixel branch is
  // the survivable failure.
  vectorMetersPerUv: vec2<f32>,
  // 1.0 when the tile has a water-mask texture on the first imagery pass,
  // whatever `globe.showWaterEffect` says (float 496, `HAS_RAW_WATER_MASK_OFFSET`).
  // The twin of WebGL's `HAS_WATER_MASK` define: GlobeFS.glsl hands the
  // sampled mask to a globe material even with the reflective ocean off,
  // while `flags.x` is the mask AND `showWaterEffect`.
  hasRawWaterMask: f32,
  // Floats 497-499: ENU tangent-space RTE terrain PBR cliff strength and
  // f64-wrapped tile-origin ENU UV phase offsets (floats 498-499, vec2 aligned).
  terrainPbrControl: f32,
  terrainEnuPhase: vec2<f32>,
};

@group(0) @binding(1) var<uniform> tile: TileUniforms;

// Textures (group 1): day imagery, 16 slots.
// WebGPU minimum guarantee for `maxSampledTexturesPerShaderStage` is 16, so
// 16 is the safe ceiling without device-limit probing. Tiles with >16 layers
// fall back to multi-pass rendering (CPU-side, see createTileCommands).
//>>ifdef GLOBE_IMAGERY_ARRAY
@group(1) @binding(0)  var dayTextureArray: texture_2d_array<f32>;
//>>else
@group(1) @binding(0)  var dayTexture0:  texture_2d<f32>;
@group(1) @binding(1)  var dayTexture1:  texture_2d<f32>;
@group(1) @binding(2)  var dayTexture2:  texture_2d<f32>;
@group(1) @binding(3)  var dayTexture3:  texture_2d<f32>;
//>>ifdef GLOBE_IMAGERY_REDUCED
// Reduced layout for default-limit adapters, where
// `maxSampledTexturesPerShaderStage` is 16 — SwiftShader CI and compat mode.
// Only dayTexture0..3 are declared; the globe's 12 non-imagery sampled
// textures bring the total to exactly 16. Multi-layer tiles multi-pass at up
// to four layers per pass, with the CPU-side slicing keyed off the renderer's
// `_imagerySlotCount`. `texSampler` stays at @binding(16) in both variants so
// the JS bind-group builder shares one shape.
//>>else
@group(1) @binding(4)  var dayTexture4:  texture_2d<f32>;
@group(1) @binding(5)  var dayTexture5:  texture_2d<f32>;
@group(1) @binding(6)  var dayTexture6:  texture_2d<f32>;
@group(1) @binding(7)  var dayTexture7:  texture_2d<f32>;
@group(1) @binding(8)  var dayTexture8:  texture_2d<f32>;
@group(1) @binding(9)  var dayTexture9:  texture_2d<f32>;
@group(1) @binding(10) var dayTexture10: texture_2d<f32>;
@group(1) @binding(11) var dayTexture11: texture_2d<f32>;
@group(1) @binding(12) var dayTexture12: texture_2d<f32>;
@group(1) @binding(13) var dayTexture13: texture_2d<f32>;
@group(1) @binding(14) var dayTexture14: texture_2d<f32>;
@group(1) @binding(15) var dayTexture15: texture_2d<f32>;
//>>endif
//>>endif
@group(1) @binding(16) var texSampler: sampler;

// Water mask and ocean normal map (group 2, merged).
//>>ifdef WATER_TOROIDAL_CLIPMAP
struct GlobeToroidalRingDesc {
  centerAndInvSpan: vec4<f32>,
  offsetAndTexelRad: vec4<f32>,
};

struct GlobeToroidalClipmapUniforms {
  rings: array<GlobeToroidalRingDesc, 5>,
  cornerTideHeights: vec4<f32>,
  clipmapControl: vec4<f32>,
};

struct ToroidalClipmapSample {
  hydro: vec4<f32>,
  bathy: vec4<f32>,
  depthMeters: f32,
  activeTexelsPerRad: f32,
  waterTypeCode: u32,
  covered: bool,
};

@group(2) @binding(0) var waterClipmapArray: texture_2d_array<f32>;
@group(2) @binding(1) var waterMaskSampler: sampler;
@group(2) @binding(12) var<uniform> toroidalClipmap: GlobeToroidalClipmapUniforms;

var<private> g_toroidalClipValid: bool = false;
var<private> g_toroidalClipSample: ToroidalClipmapSample;
var<private> g_toroidalClipLonLat: vec2<f32> = vec2<f32>(0.0);

fn sampleToroidalHydroR(lonLatRad: vec2<f32>) -> vec2<f32> {
  if (toroidalClipmap.clipmapControl.x < 0.25) {
    return vec2<f32>(0.0);
  }
  let ringDimU = textureDimensions(waterClipmapArray, 0);
  let ringDimF = vec2<f32>(ringDimU);
  let maxCoord = vec2<i32>(ringDimU) - vec2<i32>(1);
  var hasFine = false;
  var fineBlend: f32 = 0.0;
  var fineMaxAbs: f32 = 0.0;
  var fineR: f32 = 0.0;
  var fineMarine: f32 = 0.0;
  for (var i: i32 = 0; i < 5; i = i + 1) {
    let ring = toroidalClipmap.rings[i];
    let ringEval = toroidalEvalRingBlend(lonLatRad, ring.centerAndInvSpan, ring.offsetAndTexelRad);
    if (ringEval.w > 0.495) {
      continue;
    }
    let hydroLayer = i * 2;
    let rVal = textureSampleLevel(waterClipmapArray, waterMaskSampler, ringEval.xy, hydroLayer, 0.0).r;
    var marine: f32 = 0.0;
    if (rVal > 0.01) {
      let tc = clamp(vec2<i32>(ringEval.xy * ringDimF), vec2<i32>(0), maxCoord);
      let code = u32(textureLoad(waterClipmapArray, tc, hydroLayer, 0).g * 255.0 + 0.5) & 15u;
      marine = select(0.0, 1.0, code == 1u);
    }
    if (!hasFine) {
      fineR = rVal;
      fineMarine = marine;
      fineMaxAbs = ringEval.w;
      fineBlend = ringEval.z;
      hasFine = true;
      if (fineBlend <= 1.0e-4) {
        return vec2<f32>(fineR * fineMarine, fineMarine);
      }
    } else {
      let m = select(fineMarine, marine, fineBlend > 0.5 && fineMarine < 0.5);
      return vec2<f32>(mix(fineR * fineMarine, rVal * marine, fineBlend), m);
    }
  }
  if (hasFine) {
    let outerFade = 1.0 - smoothstep(0.47, 0.495, fineMaxAbs);
    return vec2<f32>(fineR * outerFade * fineMarine, fineMarine);
  }
  return vec2<f32>(0.0);
}

fn toroidalWrapLonDelta(delta: f32) -> f32 {
  return delta - round(delta * 0.15915494309) * 6.28318530718;
}

fn toroidalFragmentLonLatRad(positionMC: vec3<f32>, geoUV: vec2<f32>) -> vec2<f32> {
  if (camera.sceneMode < 2.5) {
    return vec2<f32>(
      mix(camera.tileRectangle.x, camera.tileRectangle.z, geoUV.x),
      mix(camera.tileRectangle.y, camera.tileRectangle.w, geoUV.y),
    );
  }
  let zRatio = camera.ellipsoidInverseRadiiZ / max(camera.ellipsoidInverseRadiiX, 1.0e-12);
  let dir = normalize(positionMC * vec3<f32>(1.0, 1.0, zRatio * zRatio));
  return vec2<f32>(atan2(dir.y, dir.x), asin(clamp(dir.z, -1.0, 1.0)));
}

fn toroidalEvalRingBlend(
  lonLatRad: vec2<f32>,
  centerAndInvSpan: vec4<f32>,
  offsetAndTexelRad: vec4<f32>,
) -> vec4<f32> {
  if (centerAndInvSpan.z <= 0.0 || centerAndInvSpan.w <= 0.0) {
    return vec4<f32>(0.0, 0.0, 1.0, 2.0);
  }
  let lx = toroidalWrapLonDelta(lonLatRad.x - centerAndInvSpan.x) * centerAndInvSpan.z;
  let ly = (lonLatRad.y - centerAndInvSpan.y) * centerAndInvSpan.w;
  let maxAbs = max(abs(lx), abs(ly));
  let ringUv = fract(vec2<f32>(lx, ly) + vec2<f32>(0.5) + offsetAndTexelRad.xy);
  return vec4<f32>(ringUv.x, ringUv.y, smoothstep(0.36, 0.48, maxAbs), maxAbs);
}

fn sampleToroidalClipmap5Ring(lonLatRad: vec2<f32>) -> ToroidalClipmapSample {
  var result: ToroidalClipmapSample;
  result.hydro = vec4<f32>(0.0);
  result.bathy = vec4<f32>(0.0);
  result.depthMeters = 0.0;
  result.activeTexelsPerRad = 16.0;
  result.waterTypeCode = 0u;
  result.covered = false;
  if (toroidalClipmap.clipmapControl.x < 0.25) {
    return result;
  }
  let ringDimU = textureDimensions(waterClipmapArray, 0);
  let ringDimF = vec2<f32>(ringDimU);
  let maxCoord = vec2<i32>(ringDimU) - vec2<i32>(1);
  var hasFine = false;
  var fineBlend: f32 = 0.0;
  var fineMaxAbs: f32 = 0.0;
  var fineHydro = vec4<f32>(0.0);
  var fineBathy = vec4<f32>(0.0);
  var fineDepth: f32 = 0.0;
  var fineTexelsPerRad: f32 = 16.0;
  var fineCode: u32 = 0u;

  for (var i: i32 = 0; i < 5; i = i + 1) {
    let ring = toroidalClipmap.rings[i];
    let ringEval = toroidalEvalRingBlend(lonLatRad, ring.centerAndInvSpan, ring.offsetAndTexelRad);
    let maxAbs = ringEval.w;
    if (maxAbs > 0.495) {
      continue;
    }
    let ringUv = ringEval.xy;
    let hydroLayer = i * 2;
    let bathyLayer = hydroLayer + 1;
    let hydroS = textureSampleLevel(waterClipmapArray, waterMaskSampler, ringUv, hydroLayer, 0.0);
    let bathyS = textureSampleLevel(waterClipmapArray, waterMaskSampler, ringUv, bathyLayer, 0.0);
    let depthS = bathyS.r * 13056.0 + bathyS.g * 51.0;
    let texCoord = clamp(vec2<i32>(ringUv * ringDimF), vec2<i32>(0), maxCoord);
    let nearCode = u32(textureLoad(waterClipmapArray, texCoord, hydroLayer, 0).g * 255.0 + 0.5) & 15u;
    let texelsPerRad = ringDimF.x * ring.centerAndInvSpan.z;

    if (!hasFine) {
      fineHydro = hydroS;
      fineBathy = bathyS;
      fineDepth = depthS;
      fineTexelsPerRad = texelsPerRad;
      fineCode = nearCode;
      fineMaxAbs = maxAbs;
      fineBlend = ringEval.z;
      hasFine = true;
      if (fineBlend <= 1.0e-4) {
        result.hydro = fineHydro;
        result.bathy = fineBathy;
        result.depthMeters = fineDepth;
        result.activeTexelsPerRad = fineTexelsPerRad;
        result.waterTypeCode = fineCode;
        result.covered = true;
        return result;
      }
    } else {
      result.hydro = mix(fineHydro, hydroS, fineBlend);
      result.bathy = mix(fineBathy, bathyS, fineBlend);
      result.depthMeters = mix(fineDepth, depthS, fineBlend);
      result.activeTexelsPerRad = mix(fineTexelsPerRad, texelsPerRad, fineBlend);
      result.waterTypeCode = select(fineCode, nearCode, fineBlend > 0.5 && fineCode == 0u);
      result.covered = true;
      return result;
    }
  }

  if (hasFine) {
    let outerFade = 1.0 - smoothstep(0.47, 0.495, fineMaxAbs);
    result.hydro = vec4<f32>(fineHydro.r * outerFade, fineHydro.gba);
    result.bathy = fineBathy;
    result.depthMeters = fineDepth;
    result.activeTexelsPerRad = fineTexelsPerRad;
    result.waterTypeCode = fineCode;
    result.covered = outerFade > 1.0e-3;
  }
  return result;
}

fn toroidalProceduralWaveNormal(uv: vec2<f32>, gradX: vec2<f32>, gradY: vec2<f32>) -> vec3<f32> {
  let foot = max(length(gradX), length(gradY));
  let lodAtten = 1.0 - smoothstep(0.08, 0.45, foot);
  let p0 = uv * 6.28318530718;
  let p1 = vec2<f32>(p0.x * 2.0 - p0.y, p0.x + p0.y * 2.0);
  let sx = (cos(p0.x + 0.38 * sin(p0.y)) * 0.24 + cos(p1.x) * 0.16) * lodAtten;
  let sy = (cos(p0.y - 0.38 * sin(p0.x)) * 0.24 + sin(p1.y) * 0.16) * lodAtten;
  return normalize(vec3<f32>(sx, sy, 1.0));
}
//>>else
@group(2) @binding(0) var waterMaskTexture: texture_2d<f32>;
@group(2) @binding(1) var waterMaskSampler: sampler;
@group(2) @binding(2) var oceanNormalMap: texture_2d<f32>;
@group(2) @binding(3) var oceanNormalSampler: sampler;
//>>endif
// Sun-view cloud beer-shadow map: single-channel cloud optical depth rendered
// from the sun's orthographic view. Bound unconditionally — the TypeScript
// layout always declares 9/10 — so the pipeline layout never forks; a 1×1 zero
// placeholder (optical depth 0, so transmittance 1 and no shadow) is bound when
// globe.cloudCastShadows is off. Sampled only inside the
// `cloudShadowControl.x > 0.5` gate, so the off path never reads it.
@group(2) @binding(9) var cloudShadowMap: texture_2d<f32>;
@group(2) @binding(10) var cloudShadowSampler: sampler;

// Draped vector-tile polylines and polygon fills: the WGSL twin of
// `VectorCommon.glsl`'s eight `u_vector*` sampler2D lookup tables (five for the
// polyline half and three for the polygon half, both shipped in v1.144 and
// re-gated per family in v1.145). The GLSL side uses `texelFetch` purely
// as WebGL2's stand-in for a buffer read — nearest sampling, integer
// coordinates, power-of-two padding, no filtering — and WebGPU has real
// read-only storage buffers, so the whole per-tile lookup set collapses into
// one binding instead of eight sampled textures. The collapse is forced, not
// stylistic: group 2 already charges 5 of the 12 non-imagery fragment sampled
// textures the globe layout is allowed
// (`GLOBE_NON_IMAGERY_FRAGMENT_TEXTURES`), and on a default-limit adapter
// (`maxSampledTexturesPerShaderStage` = 16, the WebGPU spec floor — SwiftShader
// CI and compat mode) the reduced 4-slot imagery layout already lands on
// exactly 16. Five more sampled textures would take it to 21 and break the
// globe pipeline outright on those devices. A storage buffer costs nothing
// against that budget.
//
// Bound unconditionally, on the same discipline as the cloud shadow map above,
// so the pipeline layout never forks per tile: tiles with no clamped vector
// data bind an all-zero header-sized placeholder whose two grid-width header
// words are 0, and `vectorPolylineRender` / `vectorPolygonRender` each return
// the untouched base color after a single u32 load. The two gates are
// independent, so a tile carrying only one family pays one load for the other.
// WebGL forks the shader instead (`#ifdef HAS_VECTOR_POLYLINES` /
// `HAS_VECTOR_POLYGONS`, shader-set flag bits `0x400000000` and
// `0x800000000`); a per-tile define here would fork every globe pipeline
// variant, so the gate is a runtime header read.
//
// Word layout (see `WebGPUVectorTileResources.ts` — the packer and this reader
// are a matched pair; neither may change alone):
//   [0] gridWidth   [1] gridHeight   [2] segmentCount   [3] primitiveCount
//   [4] cellEndOffsetsBase           [5] segmentsBase
//   [6] segmentPrimitiveIndicesBase  [7] primitivesBase
//   [8] polygonGridWidth             [9] polygonGridHeight
//  [10] polygonEdgeCount            [11] polygonCellEndOffsetsBase
//  [12] polygonEdgesBase            [13] polygonEdgePrimitiveIndicesBase
//   cell end offsets : gridWidth*gridHeight u32
//   segments         : segmentCount * 4 f32 (ax, ay, bx, by) in tile UV space
//   segment→primitive: segmentCount u32
//   primitives       : primitiveCount * VECTOR_PRIMITIVE_STRIDE words —
//                      (+0 f32 signed lineWidth, +1 u32 packed RGBA8 material
//                       color, +2 u32 packed RGBA8 pick color)
//   polygon cell ends: polygonGridWidth*polygonGridHeight u32
//   polygon edges    : polygonEdgeCount * 4 f32 (ax, ay, bx, by) in tile UV
//   polygon edge→prim: polygonEdgeCount u32
@group(2) @binding(11) var<storage, read> vectorTileData: array<u32>;
//>>ifdef GLOBE_VECTOR_CLIP
// Exact tile-UV ClippingPolygon edge/grid storage buffer (same flat-word layout
// as `vectorTileData`), bound at binding 13 so binding 12 stays reserved for
// `GlobeToroidalClipmapUniforms`. Supports `options.holes` and unlimited extents.
@group(2) @binding(13) var<storage, read> globeClippingData: array<u32>;
//>>endif
//>>ifdef ENHANCED_OCEAN
struct HydroFlowClipmapBuffer {
  header0: vec4<f32>, // (enabled, ring0W, ring0H, ring1Size)
  header1: vec4<f32>, // (ring1WestRad, ring1SouthRad, ring1InvSpanLon, ring1InvSpanLat)
  header2: vec4<f32>, // (anchorU, anchorV, anchorTurb, anchorShiftM)
  header3: vec4<f32>, // (flowTimeSec, oceanFlowScale, riverFlowScale, shiftScale)
  texels: array<vec2<u32>>,
};
@group(2) @binding(14) var<storage, read> hydroFlowBuffer: HydroFlowClipmapBuffer;

fn hydroFlowReadTexel(idx: u32) -> vec4<f32> {
  let raw = hydroFlowBuffer.texels[idx];
  return vec4<f32>(unpack2x16float(raw.x), unpack2x16float(raw.y));
}

fn hydroFlowWrapLon(delta: f32) -> f32 {
  return delta - round(delta * 0.15915494309) * 6.28318530718;
}

// Bilinearly samples the two-ring global + local hydro-flow clipmap
// (returns vec4(uEastMps, vNorthMps, surfaceShiftM, turbulence)).
// Returns zero after one float load when flow advection is disabled.
fn sampleHydroFlowClipmap(lonLatRad: vec2<f32>) -> vec4<f32> {
  if (hydroFlowBuffer.header0.x < 0.5) {
    return vec4<f32>(0.0);
  }
  let w0 = max(i32(hydroFlowBuffer.header0.y + 0.5), 1);
  let h0 = max(i32(hydroFlowBuffer.header0.z + 0.5), 1);
  let lonW = hydroFlowWrapLon(lonLatRad.x);
  let u0 = ((lonW + 3.14159265) * 0.15915494309) * f32(w0) - 0.5;
  let v0 = ((clamp(lonLatRad.y, -1.57079633, 1.57079633) + 1.57079633) * 0.31830988618) * f32(h0) - 0.5;
  let fx0 = u0 - floor(u0);
  let ix0 = ((i32(floor(u0)) % w0) + w0) % w0;
  let ix1 = (ix0 + 1) % w0;
  let iy0 = clamp(i32(floor(v0)), 0, h0 - 1);
  let iy1 = clamp(iy0 + 1, 0, h0 - 1);
  let fy0 = clamp(v0 - f32(iy0), 0.0, 1.0);
  let r00 = hydroFlowReadTexel(u32(iy0 * w0 + ix0));
  let r10 = hydroFlowReadTexel(u32(iy0 * w0 + ix1));
  let r01 = hydroFlowReadTexel(u32(iy1 * w0 + ix0));
  let r11 = hydroFlowReadTexel(u32(iy1 * w0 + ix1));
  let ring0 = mix(mix(r00, r10, fx0), mix(r01, r11, fx0), fy0);

  let invSpanLon = hydroFlowBuffer.header1.z;
  let invSpanLat = hydroFlowBuffer.header1.w;
  if (invSpanLon <= 0.0 || invSpanLat <= 0.0) {
    return ring0;
  }
  let lx = hydroFlowWrapLon(lonLatRad.x - hydroFlowBuffer.header1.x) * invSpanLon;
  let ly = (lonLatRad.y - hydroFlowBuffer.header1.y) * invSpanLat;
  if (lx <= 0.0 || lx >= 1.0 || ly <= 0.0 || ly >= 1.0) {
    return ring0;
  }
  let edgeDist = min(min(lx, 1.0 - lx), min(ly, 1.0 - ly));
  let blend1 = smoothstep(0.0, 0.15, edgeDist);
  let n1 = max(i32(hydroFlowBuffer.header0.w + 0.5), 1);
  let u1 = lx * f32(n1) - 0.5;
  let v1 = ly * f32(n1) - 0.5;
  let jx0 = clamp(i32(floor(u1)), 0, n1 - 1);
  let jx1 = clamp(jx0 + 1, 0, n1 - 1);
  let jy0 = clamp(i32(floor(v1)), 0, n1 - 1);
  let jy1 = clamp(jy0 + 1, 0, n1 - 1);
  let fx1 = clamp(u1 - f32(jx0), 0.0, 1.0);
  let fy1 = clamp(v1 - f32(jy0), 0.0, 1.0);
  let base1 = u32(w0 * h0);
  let q00 = hydroFlowReadTexel(base1 + u32(jy0 * n1 + jx0));
  let q10 = hydroFlowReadTexel(base1 + u32(jy0 * n1 + jx1));
  let q01 = hydroFlowReadTexel(base1 + u32(jy1 * n1 + jx0));
  let q11 = hydroFlowReadTexel(base1 + u32(jy1 * n1 + jx1));
  let ring1 = mix(mix(q00, q10, fx1), mix(q01, q11, fx1), fy1);
  return mix(ring0, ring1, blend1);
}
//>>ifdef WATER_TOROIDAL_CLIPMAP

// Unit river direction from the angle a toroidal clipmap texel stores in its
// blue channel; the near-field flow and the micro-surface tangent both read it.
fn toroidalRiverDirection(toroidalRiverAngle: f32) -> vec2<f32> {
  return vec2<f32>(cos(toroidalRiverAngle), sin(toroidalRiverAngle));
}
//>>endif
//>>endif

// Effects bind group (group 3): shadow receive and clipping planes.
// The `clipPlaneEqHW` slots hold the precomputed
// `dPrime[i] = d + dot(n, camera)` values for the hardware clip-distances
// pipeline variant. Slots beyond `clippingPlaneCount` (or beyond 8) carry
// +Infinity so the rasterizer never clips against them. The
// fragment-discard path ignores these fields.
struct EffectsUniforms {
    shadowMatrix: mat4x4<f32>,
    shadowMapSize: vec2<f32>,
    shadowDarkness: f32,
    shadowSoftShadows: f32,
    clippingPlaneCount: u32,
    clippingUnionMode: u32,
    clippingEdgeWidth: f32,
    clippingPolygonCount: u32,
    clippingEdgeColor: vec4<f32>,
    // Each entry is (n.xyz, dPrime); unused slots are (0,0,0,+inf).
    clipPlaneEqHW: array<vec4<f32>, 8>,
    // Atmosphere LUT control:
    //   .x = useAtmosphereLut flag (>0.5 → sample bindings 7/8 for
    //        physically-accurate transmittance + inscatter; otherwise
    //        fall back to inline Rayleigh/Mie approximation in
    //        computeAtmosphereColor)
    //   .y = innerRadius / planetRadius (meters) — used to recover
    //        altitude for LUT U/V mapping
    //   .z = atmosphere thickness (outer - inner, meters)
    //   .w = reserved
    atmosphereLutControl: vec4<f32>,
    // Cascaded shadow map control:
    //   .x = csmEnabled flag (>0.5 → sample cascade depth array at
    //        bindings 10/11 via `sampleCascadeShadow`; otherwise use
    //        the single shadow map at bindings 1/2)
    //   .y = PCF kernel radius in shadow texels.
    //        >0 → `sampleOneCascade` runs a 3x3 PCF box kernel (soft
    //        edges, matches WebGL czm_shadowVisibility USE_SOFT_SHADOWS);
    //        0 → single hardware-comparison tap (hard edge).
    //   .z/.w reserved (cascade count, moon-light flag, etc).
    // Matches `CSM_CONTROL_OFFSET` on the JS side.
    csmControl: vec4<f32>,
    // Inline edge-detection slots at offsets 272/288. The globe shader does
    // not run that stage; these two vec4s exist to keep byte-parity with the
    // shared 480-byte effects UBO packed by `WebGPUEffectsBindGroup.js`, which
    // the model fragment shader consumes. Omitting them slides
    // `pointLightControl` below onto offset 272 — the edgeControl slot, always
    // zero for globe bind groups — instead of 304, which silently disables
    // globe point-light receive.
    edgeControl: vec4<f32>,
    edgeViewport: vec4<f32>,
    // Point-light cube shadow control. Laid out identically to the model
    // shader's EffectsUniforms tail so both shaders read the same bytes from
    // the shared effects uniform buffer, which is what lets globe terrain
    // receive point-light shadows without a buffer of its own.
    //   .x = pointLightActive flag (>0.5 → sample binding 17 via
    //        `globeSamplePointShadow`)
    //   .y = far plane (light radius)
    //   .z = near plane (typically 1.0)
    //   .w = depth bias
    // Matches model shader's `pointLightControl` at offset 304.
    pointLightControl: vec4<f32>,
    // .xyz = light position relative to the active camera origin, in world
    // axes (ECEF axes for SCENE3D).
    // .w = PCF radius in cube-face texels (0 → hard sampling). Matches
    // model shader's `pointLightPositionRTE` at offset 320.
    pointLightPositionRTE: vec4<f32>,
    // Polygon-clipping atlas control and merged-extent UV remap at offsets
    // 336/352 — see the model shader's EffectsUniforms tail and
    // `WebGPUEffectsBindGroup.js`:
    //   clippingPolygonControl = (extentsCount, 1/atlasDim, inverseFlag, _)
    //   clippingPolygonExtents[i] = (south, west, invLatRange, invLonRange)
    // in spherical fastApproximateAtan2 coordinates (matches the CPU pack
    // in `ClippingPolygonCollection.packPolygonsAsFloats`).
    clippingPolygonControl: vec4<f32>,
    clippingPolygonExtents: array<vec4<f32>, 8>,
//>>ifdef ENHANCED_OCEAN
    sceneWaterOptics: vec4<f32>,
    sceneWaterSurface: vec4<f32>,
    globeWaterStyle2: vec4<f32>,
    globeVesselWakeHeader: vec4<f32>,
    globeVesselWakeEmitters: array<vec4<f32>, 16>,
//>>endif
}

// CSM Slice 1 — cascade parameters UBO. Layout matches
// `WebGPUCSMRenderer._cascadeParamsData` (272 floats, 1088 bytes):
//   offset   0: 4 × mat4<f32> cascade VP_RTE matrices (256 floats)
//   offset 256: vec4<f32> cascadeSplits (view-space far depth per cascade)
//   offset 260: vec4<f32> blendBands (blend-band width per cascade split)
//   offset 264: vec4<f32> cascadeMinBias (per-cascade NDC minimum bias)
//   offset 268: vec4<f32> cascadeMaxSlopeBias (per-cascade slope-bias ceiling)
// The VP matrices are RTE-aware — multiply by `v_positionRTE` (NOT
// reconstructed worldPos) to sample correctly at Earth scale. Placeholder
// (zero-filled) when CSM is disabled; the `effects.csmControl.x > 0.5`
// gate keeps this from being sampled in that case.
struct CSMParams {
    cascadeVP0: mat4x4<f32>,
    cascadeVP1: mat4x4<f32>,
    cascadeVP2: mat4x4<f32>,
    cascadeVP3: mat4x4<f32>,
    cascadeSplits: vec4<f32>,
    blendBands: vec4<f32>,
    cascadeMinBias: vec4<f32>,
    cascadeMaxSlopeBias: vec4<f32>,
}

@group(3) @binding(0) var<uniform> effects: EffectsUniforms;
@group(3) @binding(1) var shadowDepthTex: texture_depth_2d;
@group(3) @binding(2) var shadowCompSampler: sampler_comparison;
@group(3) @binding(3) var clippingPlaneTex: texture_2d<f32>;
@group(3) @binding(4) var clippingPlaneSampler: sampler;
@group(3) @binding(5) var polygonSDFTex: texture_2d<f32>;
@group(3) @binding(6) var polygonSDFSampler: sampler;
// Atmosphere lookup tables for fog color. The transmittance LUT gives
// Beer-Lambert attenuation for a view ray's altitude and zenith angle; the
// inscatter LUT gives the scattered sky color along that ray. Both are
// precomputed by the AtmosphereLUT compute pass from the same scattering
// parameters the SkyAtmosphere shell uses, which is what keeps terrain fog
// matching the visible atmosphere dome. Gated on
// `effects.atmosphereLutControl.x > 0.5`; placeholder 1×1 float
// textures bind here when the LUT isn't ready yet, producing a
// transmittance of 0 that makes the LUT path a no-op (falls through
// to the inline atmosphere color).
@group(3) @binding(7) var atmosphereTransmittanceLut: texture_2d<f32>;
@group(3) @binding(8) var atmosphereInscatterLut: texture_2d<f32>;
@group(3) @binding(9) var atmosphereLutSampler: sampler;
// Cascaded shadow map bindings. Always present in the layout, zero-filled
// with placeholders when cascades are disabled, so no second pipeline variant
// is needed. Sampled only when `effects.csmControl.x > 0.5` via
// `sampleCascadeShadow`.
@group(3) @binding(10) var<uniform> csmParams: CSMParams;
@group(3) @binding(11) var cascadeDepthArray: texture_depth_2d_array;
// Point-light cube depth target, shared with the model receive path. The
// shared `EffectsBindGroupLayout` in WebGPUEffectsBindGroup declares this at
// binding 17. Bound to a 1×1×6 placeholder cleared to depth 1.0 when no point
// light is active, so the bind group always validates; the
// `effects.pointLightControl.x > 0.5` gate skips sampling in that case.
@group(3) @binding(17) var pointLightCubeDepth: texture_depth_cube;

// Globe material slots, a group 2 extension. The material uniform buffer and
// its textures live at bindings 4-8 of group 2, alongside the water-mask and
// ocean-normal bindings 0-3. That keeps the total bind-group count at the
// WebGPU spec floor of 4, which matters because some implementations — Edge's
// adapter among them — report `maxBindGroups: 4` exactly. The layout matches
// the JS-side `_bindGroupLayout2` declaration.
//
// When MATERIAL_APPLY is not set, the JS side still binds placeholder
// resources to these slots so the pipeline layout does not drift between
// material and non-material pipelines. The WGSL declarations are emitted
// unconditionally; only the fragment shader's use of them is gated, via
// `//>>ifdef MATERIAL_APPLY` at the call site.
//
// The material's `MaterialUniforms` struct definition + `materialUniforms`
// var<uniform> binding are emitted by the JS-side prelude builder
// (`buildMaterialPrelude` in `WebGPUGlobeMaterial.ts`) so the per-material
// uniform shape can vary. The texture/sampler declarations are constant
// across materials (the in-tree set never exceeds two textures).
//
// The slot names are deliberately POSITIONAL, not fabric-derived. The JS side
// binds `textureNames[i]` to slot `i` (`_createWaterOceanMaterialBindGroupInner`
// in `WebGPUGlobeSurfaceRenderer.ts`), so naming a slot after one fabric's
// uniform — the retired `image` / `heights` pair — only compiled for the
// fabrics that happened to use those names, and silently mis-bound any other.
// `rewriteMaterialBody` maps each fabric's own texture name and its
// `<name>Sampler` companion onto the slot it is actually bound to.
//>>ifdef MATERIAL_APPLY
@group(2) @binding(5) var materialTexture0: texture_2d<f32>;
@group(2) @binding(6) var materialSampler0: sampler;
@group(2) @binding(7) var materialTexture1: texture_2d<f32>;
@group(2) @binding(8) var materialSampler1: sampler;
//>>endif

// Vertex input and output.
//
// The `@location(2) geodeticSurfaceNormal` slot is conditionally declared in
// all three input structs via the `GEODETIC_NORMAL` preprocessor define. When
// active, the TypeScript pipeline builder adds the matching attribute over the
// trailing 12 bytes of each tile's vertex stride, so the exaggeration branch
// in `processVertex` can use the true WGS84 geodetic normal. When inactive the
// attribute is absent and callers pass `vec3<f32>(0.0)` as the sentinel, on
// which the exaggeration branch falls back to `normalize(position3D)`.
struct VertexInput {
  @location(0) position3DAndHeight: vec4<f32>,
  @location(1) textureCoordAndEncodedNormals: vec4<f32>,
  //>>ifdef GEODETIC_NORMAL
  @location(2) geodeticSurfaceNormal: vec3<f32>,
  //>>endif
  //>>ifdef WATER_TOROIDAL_CLIPMAP
  @builtin(vertex_index) vertexIndex: u32,
  //>>endif
};

struct VertexInputQuantized {
  @location(0) compressed0: vec4<f32>,
  //>>ifdef GEODETIC_NORMAL
  @location(2) geodeticSurfaceNormal: vec3<f32>,
  //>>endif
  //>>ifdef WATER_TOROIDAL_CLIPMAP
  @builtin(vertex_index) vertexIndex: u32,
  //>>endif
};

// Separate struct for the `hasWebMercatorT && hasNormals` quantized case.
// When both are present, compressed0.w holds the compressed webMercatorT and
// the oct-encoded normal spills into a separate single-component attribute
// at location 1 — see TerrainEncoding.getAttributes:683-691. The WebGPU
// pipeline must declare location 1 as float32 so the shader can read it.
struct VertexInputQuantizedWebMercNormals {
  @location(0) compressed0: vec4<f32>,
  @location(1) compressed1: f32,
  //>>ifdef GEODETIC_NORMAL
  @location(2) geodeticSurfaceNormal: vec3<f32>,
  //>>endif
  //>>ifdef WATER_TOROIDAL_CLIPMAP
  @builtin(vertex_index) vertexIndex: u32,
  //>>endif
};

struct VertexOutput {
  @builtin(position) position: vec4<f32>,
  @location(0) v_textureCoordinates: vec3<f32>,  // (u, v_geographic, webMercatorT)
  @location(1) v_positionEC: vec3<f32>,
  @location(2) v_normalEC: vec3<f32>,
  @location(3) v_positionMC: vec3<f32>,
  @location(4) v_distance: f32,
  // RTE position (camera-relative, full RTE precision — not a lossy
  // reconstruction of worldPos). Consumed by the CSM receive path to
  // feed into the RTE-aware cascade VP matrices without the ~1m FP32
  // quantization that would occur when reconstructing worldPos =
  // positionHigh + positionLow at Earth scale. Zero in non-SCENE3D modes
  // (the CSM branch is gated on SCENE3D in WebGPUContext).
  @location(5) v_positionRTE: vec3<f32>,
  // Output of the vertex-stage ground-atmosphere ray-march. The fragment
  // shader owns the production ground-atmosphere integration and runs it per
  // fragment unconditionally, so these varyings feed only the per-vertex debug
  // visualizers (`tile.time ∈ [13.5e9,15.5e9]`); the vertex-stage march runs
  // only in that debug window and otherwise leaves them zero. Even when
  // active, the fragment shader still applies the Rayleigh and Mie phase
  // functions per fragment — the Mie phase varies sharply with view angle, so
  // it has to be evaluated per pixel — and modulates by the global light
  // intensity.
  @location(6) v_atmosphereRayleighColor: vec3<f32>,
  @location(7) v_atmosphereMieColor: vec3<f32>,
  @location(8) v_atmosphereOpacity: f32,
  // Per-vertex slope, height and aspect for globe materials, mirroring the
  // WebGL GlobeVS outputs `v_slope` / `v_aspect` / `v_height` gated by
  // `#ifdef APPLY_MATERIAL`. Emitted unconditionally: 3 floats per vertex is
  // cheaper than a separate vertex shader variant per material. Consumers:
  // ElevationRamp (.height), SlopeRamp (.slope), AspectRamp (.aspect),
  // ElevationContour (.height), ElevationBand (.height).
  @location(9) v_slope: f32,
  @location(10) v_aspect: f32,
  @location(11) v_height: f32,
  //>>ifdef LOG_DEPTH
  // Interpolated linear depthFromNearPlusOne; the FS converts it to frag_depth.
  @location(12) v_logDepth: f32,
  //>>endif
};

// Fallback used only if the CPU never uploads a real ellipsoid radius. WGS84
// equatorial radius. Shader code should prefer `camera.ellipsoidRadius`.
const EARTH_RADIUS_FALLBACK: f32 = 6378137.0;
const PI: f32 = 3.14159265358979;

// Default ocean and night parameters, substituted when the CPU supplied no
// value. "Unset" is a negative slot, never `0.0`: every tunable below has a
// legitimate zero — `Globe.nightIntensity = 0` is documented as no emission, a
// foam threshold of 0 is foam everywhere, a darkening of 0 is no darkening —
// so reading zero as "unset" makes the real zero unreachable and aliases every
// off path that writes 0.0 onto default-on.
//
// The domains are all non-negative magnitudes, so the negative half-line is
// unreachable from the API and carries "unset" without colliding with anything
// a caller can ask for. `WebGPUGlobeTunables.GLOBE_UB_UNSET` (-1.0) is the
// CPU twin of this test; the two must move together.
fn getOceanDeepColor() -> vec3<f32> {
  let p = tile.oceanParams;
  // Negative red channel = unset (the packer writes the marker to all three).
  if (p.x < 0.0) {
    return vec3<f32>(0.008, 0.045, 0.12);
  }
  return vec3<f32>(p.x, p.y, p.z);
}

fn getFresnelPower() -> f32 {
  let p = tile.oceanParams.w;
  return select(p, 5.0, p < 0.0);
}

fn getNightIntensity() -> f32 {
  let n = tile.nightOceanParams.x;
  return select(n, 2.5, n < 0.0);
}

fn getOceanReflectivity() -> f32 {
  let r = tile.nightOceanParams.y;
  return select(r, 0.04, r < 0.0);
}

fn getFoamThreshold() -> f32 {
  let f = tile.nightOceanParams.z;
  return select(f, 0.35, f < 0.0);
}

fn getOceanDarkening() -> f32 {
  let d = tile.nightOceanParams.w;
  return select(d, 0.6, d < 0.0);
}

// Relative-to-eye translation.
fn translateRelativeToEye(posHigh: vec3<f32>, posLow: vec3<f32>,
                          camHigh: vec3<f32>, camLow: vec3<f32>) -> vec4<f32> {
  let highDiff = posHigh - camHigh;
  let lowDiff = posLow - camLow;
  return vec4<f32>(highDiff + lowDiff, 1.0);
}

// Sanitizes a per-vertex `webMercatorT` against NaN, substituting the
// geographic V — the same value WebGL falls back to when `useWebMercatorT` is
// false. The CPU-side formula in
// `HeightmapTessellator.geodeticLatitudeToMercatorAngle` produces ±Infinity at
// latitude ±90°, and Cesium's per-tile normalization
// (`(mercY − southMercY) × oneOverMercatorHeight`) turns that into NaN for
// polar-spanning tiles whose south or north edge sits exactly at ±90°. WGSL's
// `step()` and `select()` follow strict IEEE on NaN and return false, which
// collapses the imagery `texCoordsAlpha` mask to zero and renders the pole as
// a black hole. WebGL's GLSL drivers deviate from strict IEEE here and treat
// NaN as always in range, so polar imagery rasterizes there despite the NaN.
// Tiles entirely within ±85° arrive finite and pass through unchanged.
fn sanitizeWebMercatorT(webMercT: f32, geoV: f32) -> f32 {
  // `x != x` is `true` iff `x` is NaN.
  return select(webMercT, geoV, webMercT != webMercT);
}

fn octDecode(encoded: f32) -> vec3<f32> {
  let temp = encoded / 256.0;
  let x01 = floor(temp) / 255.0;
  let y01 = fract(temp) * 256.0 / 255.0;
  let v2 = vec2<f32>(x01, y01) * 2.0 - 1.0;
  let vz = 1.0 - abs(v2.x) - abs(v2.y);
  var result: vec3<f32>;
  if (vz < 0.0) {
    let sx = select(-1.0, 1.0, v2.x >= 0.0);
    let sy = select(-1.0, 1.0, v2.y >= 0.0);
    result = vec3<f32>(
      (1.0 - abs(v2.y)) * sx,
      (1.0 - abs(v2.x)) * sy,
      vz
    );
  } else {
    result = vec3<f32>(v2.x, v2.y, vz);
  }
  return normalize(result);
}

// Decompresses two 12-bit values packed into a single float.
fn decompressTextureCoordinates(compressed: f32) -> vec2<f32> {
  let temp = compressed / 4096.0;
  let xZeroTo4095 = floor(temp);
  return vec2<f32>(
    xZeroTo4095 / 4095.0,
    (compressed - xZeroTo4095 * 4096.0) / 4095.0
  );
}

// Web Mercator latitude conversion.
// Maps a geographic latitude (radians) to the Y position fraction in
// Web Mercator-projected texture space, given the south Mercator Y and
// 1/mercatorHeight uniforms (computed CPU-side from the tile rectangle).
const WEB_MERCATOR_MAX_LATITUDE: f32 = 1.4844222297453324; // ±85.05113°
fn latitudeToWebMercatorFraction(latitude: f32, southMercatorY: f32, oneOverHeight: f32) -> f32 {
  let sinLat = sin(latitude);
  let mercatorY = 0.5 * log((1.0 + sinLat) / (1.0 - sinLat));
  return (mercatorY - southMercatorY) * oneOverHeight;
}

// Returns the Y fraction (0..1) along the tile rectangle for a given
// vertex texture coordinate. When tile spans large latitude range and
// Web Mercator projection is in use, the latitude is reprojected.
fn get2DYPositionFraction(textureCoordinates: vec2<f32>) -> f32 {
  if (camera.useWebMercator < 0.5) {
    // Geographic projection — direct linear V coordinate
    return textureCoordinates.y;
  }

  // Web Mercator: linear interpolation when tile is small enough
  let southLatitude = camera.southAndNorthLatitude.x;
  let northLatitude = camera.southAndNorthLatitude.y;
  let maxTileWidth: f32 = 0.003068;
  if (northLatitude - southLatitude < maxTileWidth) {
    return textureCoordinates.y;
  }

  // Reproject latitude into Mercator fraction
  let southMercatorY = camera.southMercatorYAndOneOverHeight.x;
  let oneOverHeight = camera.southMercatorYAndOneOverHeight.y;
  var lat = mix(southLatitude, northLatitude, textureCoordinates.y);
  lat = clamp(lat, -WEB_MERCATOR_MAX_LATITUDE, WEB_MERCATOR_MAX_LATITUDE);
  return latitudeToWebMercatorFraction(lat, southMercatorY, oneOverHeight);
}

// Compute planar earth position for 2D / Columbus view modes.
// Returns world-space position vec3 with X=height, Y=longitude, Z=latitude
// (matches CesiumJS WebGL convention from getPositionPlanarEarth).
fn computePlanarPosition(height: f32, textureCoordinates: vec2<f32>) -> vec3<f32> {
  let yFrac = get2DYPositionFraction(textureCoordinates);
  let west = camera.tileRectangle.x;
  let south = camera.tileRectangle.y;
  let east = camera.tileRectangle.z;
  let north = camera.tileRectangle.w;
  let lon = mix(west, east, textureCoordinates.x);
  let lat = mix(south, north, yFrac);
  return vec3<f32>(height, lon, lat);
}

// Shared vertex processing.
// webMercatorT: Web Mercator vertical texture coordinate. When no Mercator
// data is present in the vertex buffer, callers pass textureCoordinates.y
// (geographic V) as a fallback — the fragment shader's per-layer
// useWebMercatorT flag selects which one to use for sampling.
// `precomputedHeight` is the tile-local height above the ellipsoid in meters.
// Uncompressed terrain carries it directly in `position3DAndHeight.w`;
// quantized terrain reconstructs it as `zh.y * (maxH - minH) + minH` from
// the stored minMaxHeight range. Using this precomputed height in the
// Morph / Columbus branches avoids `length(position3DWC) - EARTH_RADIUS` at
// f32 precision, which is a big-minus-big cancellation at Earth scale.
// If the caller can't supply a height (mode-agnostic fallback), pass a
// negative sentinel so processVertex knows to fall back to the length-based
// computation instead of producing zero-height planar positions.
const HEIGHT_SENTINEL_UNAVAILABLE: f32 = -999999.0;

// czm_Material fabric API surface — Cluster 3 (parallel WGSL fabric)
//
// These types + helpers mirror the GLSL `czm_material`, `czm_materialInput`,
// `czm_getDefaultMaterial`, `czm_gammaCorrect` API surface. The fabric
// assembler in `MaterialHelpers.js::createWGSLMethodDefinition` produces
// a `czm_getMaterial(materialInput) -> czm_Material` function which the
// Globe pipeline cache appends to the WGSL source per-material at
// pipeline-creation time.
//
// The Globe FS calls `czm_getMaterial(materialInput)` after the imagery
// composite when `MATERIAL_APPLY` is set (the pipeline cache toggles
// this via the WGSL preprocessor on `//>>ifdef MATERIAL_APPLY`).
//
// czm_MaterialInput: per-fragment scalar inputs the material samples
//   from. Mirrors `czm_materialInput` from GlobeFS — `st`, `normalEC`,
//   `positionToEyeEC`, `tangentToEyeMatrix`, `slope`, `height`, `aspect`,
//   `waterMask`.
//
// czm_Material: per-fragment color outputs the material returns to the
//   compositor. Mirrors `czm_material`.

struct czm_MaterialInput {
  st: vec2<f32>,
  normalEC: vec3<f32>,
  positionToEyeEC: vec3<f32>,
  tangentToEyeMatrix: mat3x3<f32>,
  slope: f32,
  height: f32,
  aspect: f32,
  waterMask: f32,
};

struct czm_Material {
  diffuse: vec3<f32>,
  specular: f32,
  shininess: f32,
  normal: vec3<f32>,
  emission: vec3<f32>,
  alpha: f32,
};

fn czm_getDefaultMaterial(input: czm_MaterialInput) -> czm_Material {
  var m: czm_Material;
  m.diffuse = vec3<f32>(0.0, 0.0, 0.0);
  m.specular = 0.0;
  m.shininess = 1.0;
  m.normal = input.normalEC;
  m.emission = vec3<f32>(0.0, 0.0, 0.0);
  m.alpha = 1.0;
  return m;
}

// Device pixel ratio, the accessor form of GLSL's `czm_pixelRatio` automatic
// uniform. A fabric's WGSL body is spliced into this module, so a material can
// call this without naming the globe's camera binding; a host that later
// splices fabric WGSL elsewhere supplies its own definition of the same name.
// A line width authored in CSS pixels must be scaled by it before it is
// compared against a screen-space derivative, or the line draws at half its
// reference width on a ratio-2 display.
fn czm_pixelRatio() -> f32 {
  return camera.pixelRatio;
}

// The WGSL twin of upstream 1.145's `czm_eyeToCartographicDelta`
// (`Shaders/Builtin/Functions/eyeToCartographicDelta.glsl`), statement for
// statement — geodetic (dLon, dLat, dHeight) from the camera to a point in eye
// coordinates. Absolute world positions are too large to convert to
// cartographic at 32 bits; this works entirely in small deltas, projected onto
// the ellipsoid's equatorial and meridional planes, so it gets MORE precise as
// one zooms in. Longitude is exact for an ellipsoid of revolution; latitude is
// first-order, the meridian being an ellipse rather than a circle.
//
// This is the inline canonical copy — the same arrangement the log-depth
// helpers use above, because this module is compiled as one string and does
// not run the `#import` preprocessor. The library copy, for shaders that do,
// is `chunks/functions/csm_eyeToCartographicDelta.wgsl`, registered in
// `WGSLBuiltins.ts`; `eye-cartographic-uniforms.spec.mjs` holds all three
// texts to the same arithmetic.
//
// The three inputs come from the camera UB tail (floats 244-263), packed by
// `WebGPUGlobeSurfaceCameraUB.writeEyeCartographicTail` from `UniformState`'s
// own `eyeToEnu` / `eyeCartographic` / `eyeEllipsoidCurvature` — never
// recomputed here. `camera.eyeToEnu` is a `mat3x3<f32>`: three vec4 columns,
// not GLSL `mat3`'s nine tight floats. Zero when the camera has no
// cartographic position, which makes the rotation singular rather than stale.
fn csm_eyeToCartographicDelta(
  positionEC: vec3<f32>,
  eyeToEnu: mat3x3<f32>,
  eyeCartographic: vec3<f32>,
  eyeEllipsoidCurvature: vec2<f32>
) -> vec3<f32> {
  let cameraToVertex = eyeToEnu * positionEC;

  let cosLatitude = cos(eyeCartographic.y);
  let sinLatitude = sin(eyeCartographic.y);

  let primeVerticalRadius = 1.0 / eyeEllipsoidCurvature.x;
  let cameraEquatorialPos = vec2<f32>((primeVerticalRadius + eyeCartographic.z) * cosLatitude, 0.0);
  let vertexEquatorialPos = cameraEquatorialPos + vec2<f32>(-cameraToVertex.y * sinLatitude + cameraToVertex.z * cosLatitude, cameraToVertex.x);
  let deltaLongitude = atan2(vertexEquatorialPos.y, vertexEquatorialPos.x);

  let sinHalfLongitude = sin(deltaLongitude * 0.5);
  let dx = length(vertexEquatorialPos) * 2.0 * sinHalfLongitude * sinHalfLongitude;
  let meridionalOffset = vec3<f32>(
    0.0,
    cameraToVertex.y - dx * sinLatitude,
    cameraToVertex.z + dx * cosLatitude
  );

  let meridionalRadius = 1.0 / eyeEllipsoidCurvature.y;
  let cameraMeridionalPos = vec2<f32>(meridionalRadius + eyeCartographic.z, 0.0);
  let vertMeridionalPos = cameraMeridionalPos + vec2<f32>(meridionalOffset.z, meridionalOffset.y);
  let deltaLatitude = atan2(vertMeridionalPos.y, vertMeridionalPos.x);

  let sinHalfLatitude = sin(deltaLatitude * 0.5);
  let dz = length(vertMeridionalPos) * 2.0 * sinHalfLatitude * sinHalfLatitude;
  let deltaHeight = meridionalOffset.z + dz;

  return vec3<f32>(deltaLongitude, deltaLatitude, deltaHeight);
}

// The globe's binding of the above. A caller that has the fragment's eye-space
// position needs only that: the camera frame comes off the UB.
fn globe_eyeToCartographicDelta(positionEC: vec3<f32>) -> vec3<f32> {
  return csm_eyeToCartographicDelta(
    positionEC,
    camera.eyeToEnu,
    camera.eyeCartographic,
    camera.eyeEllipsoidCurvature
  );
}

// Vector form of gamma-correct on a single vec3.
//
// The GLSL `czm_gammaCorrect` (gammaCorrect.glsl) is gated on `#ifdef HDR` and
// is a no-op on the default SDR path. This mirrors that branch at runtime via
// `camera.hdrControl` (x = gate, y = czm_gamma). The gate is raised whenever
// `scene.highDynamicRange` is on (`frameState.useHDR`), matching WebGL's
// single HDR define and the WebGPU post-process Tonemap stage, which is
// enabled on the same flag; under HDR the sRGB-to-linear decode hands linear
// radiance to the post-process chain to tonemap and re-encode. Applying the
// decode unconditionally instead darkens every globe fragment by roughly 4.2x
// against WebGL.
fn czm_gammaCorrect(color: vec3<f32>) -> vec3<f32> {
  if (camera.hdrControl.x > 0.5) {
    return pow(max(color, vec3<f32>(0.0)), vec3<f32>(camera.hdrControl.y));
  }
  return color;
}

// vec4 overload preserves alpha unchanged. Some material `source` blocks
// call gammaCorrect on a vec4 (like the GLSL ElevationContour does);
// matching that here keeps the WGSL ports byte-clean.
fn czm_gammaCorrect4(color: vec4<f32>) -> vec4<f32> {
  return vec4<f32>(czm_gammaCorrect(color.rgb), color.a);
}

// Nishita-style ground atmosphere ray-march.
//
// Direct port of `computeScattering` from `Source/Shaders/AtmosphereCommon.glsl`
// and `computeAtmosphereScattering` from `Source/Shaders/GroundAtmosphere.glsl`.
// Runs in the vertex shader, following the WebGL pattern: per-vertex
// accumulation outputs interpolate cleanly when combined with per-fragment
// Rayleigh and Mie phase functions in the fragment shader. Interpolating after
// the phase would be wrong, because the Mie phase is sharply forward-peaked.
//
// A fixed sky-blue tint in place of this integral is not an adequate
// substitute: it has neither the right magnitude nor the
// view-direction-dependent thickness term, so the fog color collapses to the
// same value at every view angle and drags imagery toward it at low altitudes.
//
// Constants match `Source/Shaders/AtmosphereCommon.glsl`:
//   PRIMARY_STEPS_MAX = 16   — number of primary-ray sample positions
//   LIGHT_STEPS_MAX   =  4   — number of light-ray sample positions per primary
//   ATMOSPHERE_THICKNESS = 111e3, matching the GLSL; packed CPU-side.

const ATMOSPHERE_PRIMARY_STEPS_MAX: i32 = 16;
const ATMOSPHERE_LIGHT_STEPS_MAX: i32 = 4;

struct AtmosphereScattering {
  rayleigh: vec3<f32>,
  mie: vec3<f32>,
  opacity: f32,
};

// Tangent approximation matching czm_approximateTanh — quintic polynomial
// good over the |x| <= 2 range it is used in (`x` is a normalized ratio).
fn approximateTanh(x: f32) -> f32 {
  let x2 = x * x;
  return clamp(
    x * (27.0 + x2) / (27.0 + 9.0 * x2),
    -1.0,
    1.0,
  );
}

// Ray-sphere intersection at sphere centered on origin, radius r.
// Returns vec2(tStart, tStop) — tStart < tStop when intersecting,
// vec2(0, 0) when missing (the GLSL `czm_emptyRaySegment` sentinel).
// Callers check that `stop > start` to detect intersection.
//
// The formulation is precision-stable. The naive
//   `c = dot(origin, origin) - radius*radius`
// loses about 10 m for a Cesium-scale camera at 1.6e7 m, because 1.6e7 squared
// is 2.56e14, past the integer range of an f32 24-bit mantissa. WebGL carries
// the same imprecision in `czm_raySphereIntersectionInterval` and still
// renders correctly at orbit, so this is not what makes the orbital view work
// — the per-fragment ground-atmosphere path is. It is kept because it is
// cheap, and because ray-sphere intersection also serves the sky atmosphere
// LUT, the volumetric clouds and planetary collision, where the precision loss
// can matter on its own.
//
// Scaling the origin by 1/radius keeps all intermediate quantities in
// the [-10, 10] range where f32 precision is ~1e-6.
fn raySphereIntersectionInterval(
  origin: vec3<f32>,
  dir: vec3<f32>,
  radius: f32,
) -> vec2<f32> {
  let invR = 1.0 / max(radius, 1e-6);
  let originScaled = origin * invR;
  let b = 2.0 * dot(dir, originScaled);
  let c = dot(originScaled, originScaled) - 1.0;
  let disc = b * b - 4.0 * c;
  if (disc < 0.0) {
    return vec2<f32>(0.0, 0.0);
  }
  let sqrtDisc = sqrt(disc);
  // Scale t-values back to world units.
  return vec2<f32>((-b - sqrtDisc) * 0.5 * radius, (-b + sqrtDisc) * 0.5 * radius);
}

// Per-vertex Rayleigh/Mie/opacity accumulation. Mirrors
// `Source/Shaders/AtmosphereCommon.glsl::computeScattering` — same
// PRIMARY/LIGHT step counts, same soft sky/horizon split, same
// optical-depth weighting and attenuation. Returns the *unmodulated*
// per-color scattering — the fragment shader's `computeAtmosphereColor`
// multiplies by the Rayleigh/Mie PHASE functions (per-fragment, view-
// direction-dependent) and the global light intensity.
fn computeScatteringGround(
  rayOrigin: vec3<f32>,
  rayDir: vec3<f32>,
  rayLength: f32,
  lightDirection: vec3<f32>,
  atmosphereInnerRadius: f32,
) -> AtmosphereScattering {
  var out: AtmosphereScattering;
  out.rayleigh = vec3<f32>(0.0);
  out.mie = vec3<f32>(0.0);
  out.opacity = 0.0;

  // Outer shell = inner + thickness (kept in atmosphereParams.z so CPU
  // controls the constant; WebGL's value is 111 km).
  let atmosphereOuterRadius = camera.atmosphereParams.z;

  // Primary ray's intersection with the outer atmosphere shell.
  var primaryIntersect = raySphereIntersectionInterval(
    rayOrigin, rayDir, atmosphereOuterRadius,
  );
  if (primaryIntersect.y <= primaryIntersect.x) {
    // No atmosphere intersection — return zero scattering.
    return out;
  }

  // Soft horizon-vs-sky weight. Matches GLSL: `1e-7 * stop / rayLength`
  // → tanh blend. Close to 0 = near horizon (long path), close to 1 =
  // near zenith (short path).
  let xHoriz = 1e-7 * primaryIntersect.y / max(rayLength, 1.0);
  let wStopGtLprl = 0.5 * (1.0 + approximateTanh(xHoriz));

  let start0 = primaryIntersect.x;
  primaryIntersect.x = max(primaryIntersect.x, 0.0);
  primaryIntersect.y = min(primaryIntersect.y, rayLength);

  // Inside-atmosphere weight: 1 when camera is inside the shell, 0 when
  // outside. Drives step-count reduction (cheaper march when inside)
  // and ramped step length.
  let xOA = start0 - 111000.0;  // ATMOSPHERE_THICKNESS
  let wInsideAtm = 1.0 - 0.5 * (1.0 + approximateTanh(xOA));
  let primarySteps = ATMOSPHERE_PRIMARY_STEPS_MAX - i32(wInsideAtm * 12.0);
  let lightSteps = ATMOSPHERE_LIGHT_STEPS_MAX - i32(wInsideAtm * 2.0);

  var rayPositionLength = primaryIntersect.x;
  let totalRayLength = primaryIntersect.y - rayPositionLength;
  let denom = max(7.0 * wInsideAtm, f32(primarySteps));
  var rayStepLength = max(1.0 - wInsideAtm, wStopGtLprl) * totalRayLength / denom;
  // Step length grows over the march when inside-atmosphere — compensates
  // for the reduced step count at low altitudes.
  let triangleSum = f32(primarySteps * (primarySteps + 1)) * 0.5;
  let rayStepLengthIncrease = wInsideAtm *
    ((1.0 - wStopGtLprl) * totalRayLength / max(triangleSum, 1.0));

  var rayleighAccum = vec3<f32>(0.0);
  var mieAccum = vec3<f32>(0.0);
  var opticalDepth = vec2<f32>(0.0);
  let rayleighScaleHeight = camera.atmosphereRayleighCoefficientAndScale.w;
  let mieScaleHeight = camera.atmosphereMieCoefficientAndScale.w;
  let rayleighCoeff = camera.atmosphereRayleighCoefficientAndScale.rgb;
  let mieCoeff = camera.atmosphereMieCoefficientAndScale.rgb;

  for (var i: i32 = 0; i < ATMOSPHERE_PRIMARY_STEPS_MAX; i = i + 1) {
    if (i >= primarySteps) { break; }

    // Sample position along primary ray (note: GLSL increments
    // `rayPositionLength` AFTER computing samplePosition with +rayStepLength,
    // matching that subtle offset by sampling at the segment's *end*).
    let samplePosition = rayOrigin + rayDir * (rayPositionLength + rayStepLength);
    let sampleHeight = max(0.0, length(samplePosition) - atmosphereInnerRadius);

    // Density accumulation × step length (Rayleigh.x, Mie.y).
    let sampleDensity = vec2<f32>(
      exp(-sampleHeight / rayleighScaleHeight) * rayStepLength,
      exp(-sampleHeight / mieScaleHeight) * rayStepLength,
    );
    opticalDepth = opticalDepth + sampleDensity;

    // Light ray from samplePosition to its intersection with the outer
    // shell. The segment length sizes each LIGHT_STEPS sub-step.
    let lightIntersect = raySphereIntersectionInterval(
      samplePosition, lightDirection, atmosphereOuterRadius,
    );
    let lightStepLength = lightIntersect.y / max(f32(lightSteps), 1.0);
    var lightOpticalDepth = vec2<f32>(0.0);
    var lightPositionLength: f32 = 0.0;
    for (var j: i32 = 0; j < ATMOSPHERE_LIGHT_STEPS_MAX; j = j + 1) {
      if (j >= lightSteps) { break; }
      let lightPos = samplePosition + lightDirection *
        (lightPositionLength + lightStepLength * 0.5);
      let lightH = max(0.0, length(lightPos) - atmosphereInnerRadius);
      lightOpticalDepth = lightOpticalDepth + vec2<f32>(
        exp(-lightH / rayleighScaleHeight) * lightStepLength,
        exp(-lightH / mieScaleHeight) * lightStepLength,
      );
      lightPositionLength = lightPositionLength + lightStepLength;
    }

    // Attenuation along both rays — Beer-Lambert with combined optical
    // depth (Rayleigh + Mie). Each channel attenuates independently.
    let attenuation = exp(
      -((mieCoeff * (opticalDepth.y + lightOpticalDepth.y)) +
        (rayleighCoeff * (opticalDepth.x + lightOpticalDepth.x))),
    );

    rayleighAccum = rayleighAccum + sampleDensity.x * attenuation;
    mieAccum = mieAccum + sampleDensity.y * attenuation;

    rayStepLength = rayStepLength + rayStepLengthIncrease;
    rayPositionLength = rayPositionLength + rayStepLength;
  }

  out.rayleigh = rayleighCoeff * rayleighAccum;
  out.mie = mieCoeff * mieAccum;
  // Transmittance: how much light passes through the atmosphere on the
  // primary ray. WebGL: `length(exp(-(Mie*tau_m + Rayleigh*tau_r)))`.
  out.opacity = length(
    exp(-((mieCoeff * opticalDepth.y) + (rayleighCoeff * opticalDepth.x))),
  );
  return out;
}

// Wraps `computeScatteringGround` for the ground-shading case. Mirrors
// `Source/Shaders/GroundAtmosphere.glsl::computeAtmosphereScattering`:
// `atmosphereInnerRadius` = length(positionWC). The light direction
// optionally falls back to `normalize(positionWC)` when dynamic-lighting
// is disabled (matches the WebGL `czm_branchFreeTernary` choice).
fn computeAtmosphereScatteringGround(
  positionWC: vec3<f32>,
  lightDirection: vec3<f32>,
) -> AtmosphereScattering {
  let cameraWC = camera.encodedCameraHigh + camera.encodedCameraLow;
  let cameraToPosition = positionWC - cameraWC;
  let rayLength = length(cameraToPosition);
  let rayDir = select(
    vec3<f32>(0.0, 0.0, 1.0),
    cameraToPosition / max(rayLength, 1e-6),
    rayLength > 1e-6,
  );
  let innerRadius = length(positionWC);
  return computeScatteringGround(
    cameraWC,
    rayDir,
    rayLength,
    lightDirection,
    innerRadius,
  );
}

// Per-fragment phase-function combination of the per-vertex Rayleigh + Mie
// values. Mirrors `Source/Shaders/AtmosphereCommon.glsl::computeAtmosphereColor`:
// applies the Rayleigh phase (cos²θ) and the Mie phase (Henyey-Greenstein)
// then scales by the global light intensity. Returns linear HDR — the
// caller is responsible for tonemap + gamma encoding before mix.
fn computeGroundAtmosphereColor(
  cameraToPositionDir: vec3<f32>,
  lightDirection: vec3<f32>,
  rayleighColor: vec3<f32>,
  mieColor: vec3<f32>,
) -> vec3<f32> {
  let cosAngle = dot(cameraToPositionDir, lightDirection);
  let cosAngleSq = cosAngle * cosAngle;

  // Phase normalization constants match the GLSL builtins
  // (3 / (16π) for Rayleigh, 3 / (8π) for the Mie HG variant).
  let rayleighPhase = 3.0 / (50.2654824574) * (1.0 + cosAngleSq);

  let G = camera.atmosphereParams.x;  // Mie anisotropy
  let GSq = G * G;
  let denom = pow(max(1.0 + GSq - 2.0 * cosAngle * G, 1e-6), 1.5) * (2.0 + GSq);
  let miePhase = 3.0 / (25.1327412287) *
    ((1.0 - GSq) * (cosAngleSq + 1.0)) / denom;

  let rayleigh = rayleighPhase * rayleighColor;
  let mie = miePhase * mieColor;
  return (rayleigh + mie) * camera.atmosphereLightDirectionAndIntensity.w;
}

// Pipeline-overridable specialization flags:
// - `OVR_REVERSE_Z`: selects Reverse-Z (`z = 0` far plane) vs Forward-Z (`z = w`
//   far plane) for the orbital far-plane clip clamp in `processVertex`.
// - `OVR_GLOBE_ALLOW_DISCARD`: specializes out fragment `discard` paths when
//   no clipping planes, clipping polygons, cartographic limit rectangle, or
//   enhanced-ocean sea-level lid cutout is active, preserving hardware Early-Z.
override OVR_REVERSE_Z: bool = false;
override OVR_GLOBE_ALLOW_DISCARD: bool = true;

fn processVertex(position: vec3<f32>, textureCoordinates: vec2<f32>,
                 encodedNormal: f32, webMercatorT: f32,
                 precomputedHeight: f32,
                 //>>ifdef WATER_TOROIDAL_CLIPMAP
                 vertexIndex: u32,
                 //>>endif
                 geodeticSurfaceNormal: vec3<f32>) -> VertexOutput {
  var out: VertexOutput;

  // Reconstruct full-precision center as f32 for uses that don't participate
  // in RTE (exaggeration calc, fragment passthrough). The SCENE3D branch
  // below consumes the split directly so it stays in the RTE domain.
  let center3D = camera.center3DHigh + camera.center3DLow;

  // Scene mode branching
  let mode = camera.sceneMode;

  // Vertical exaggeration.
  //
  // WebGL applies exaggeration in every scene mode (GlobeVS.glsl:245-258): it
  // exaggerates the vertex height attribute
  // (`newHeight = (height − rel)*exag + rel`), offsets the 3D position along
  // the ellipsoid normal by `(newHeight − height)`, and feeds `newHeight` to
  // the planar `getPositionPlanarEarth`, which uses height as the projected X
  // axis. Mirroring it exactly is what keeps SCENE3D, COLUMBUS_VIEW and
  // MORPHING consistent; gating the position offset to `sceneMode > 2.5` and
  // feeding the planar legs raw height renders CV and morph terrain flat and
  // pops a morph between an exaggerated 3D leg and a flat planar one.
  //
  // The exaggeration applies to the height attribute (`resolvedHeight`), not
  // to `length(position3D) − radius`. Skirt vertices carry a reduced height
  // attribute (edgeHeight − skirtHeight, HeightmapTessellator.js:399), so a
  // taller skirt quad still points down below the surface and stays occluded
  // by the adjacent tile as it does in WebGL. Exaggerating the geometric
  // `length()` height instead shatters the skirts into visible vertical walls.
  let exaggeration = tile.verticalExaggeration;
  let exagRelativeHeight = tile.verticalExaggerationRelativeHeight;
  let fallbackEllipsoidR = select(
    EARTH_RADIUS_FALLBACK,
    camera.ellipsoidRadius,
    camera.ellipsoidRadius > 1.0,
  );

  // RAW (un-exaggerated) height attribute. Prefer the caller-supplied precomputed
  // height (exact when quantized decodes [minH,maxH], or when uncompressed
  // carries height in position.w); fall back to `length(rawPosition3D) − R` only
  // as a last resort (loses sub-meter precision at Earth radius). Computed from
  // the RAW position so exaggeration never feeds back into its own input.
  let rawPosition3D = position + center3D;
  let useProvidedHeight = precomputedHeight > HEIGHT_SENTINEL_UNAVAILABLE + 1.0;
  let resolvedHeight = select(
    length(rawPosition3D) - fallbackEllipsoidR,
    precomputedHeight,
    useProvidedHeight,
  );

  // Exaggerated height (WebGL `newHeight`), clamped so it cannot pass through
  // the earth's centre. Equals `resolvedHeight` when verticalExaggeration is
  // 1.0. Consumed by the planar legs and by the 3D position offset.
  let exaggeratedHeight =
    (resolvedHeight - exagRelativeHeight) * exaggeration + exagRelativeHeight;
  let planarHeight = max(exaggeratedHeight, -fallbackEllipsoidR);

  // 3D position offset along the geodetic ellipsoid normal. Applied whenever
  // exaggeration is active: the SCENE3D leg and the MORPHING 3D component both
  // consume `exaggeratedPosition`, while CV and 2D do not use it for
  // out.position, so the offset is harmless there.
  var exaggeratedPosition = position;
  if (exaggeration != 1.0) {
    // Prefer the true geodetic surface normal over the ellipsocentric
    // `normalize(rawPosition3D)`; they diverge up to 0.2° at mid-latitudes.
    // Callers with no geodetic normal pass vec3(0); dot(n,n) > 0.25 rules out
    // the zero vector AND non-unit debug noise without paying for a `length()`.
    let hasGeoNormal = dot(geodeticSurfaceNormal, geodeticSurfaceNormal) > 0.25;
    let ellipsoidNormal = select(
      normalize(rawPosition3D),
      geodeticSurfaceNormal,
      hasGeoNormal,
    );
    // WebGL's attribute-based `offset = ellipsoidNormal * (newHeight − height)`.
    // For non-skirt vertices the attribute is the terrain height, so this
    // matches a `length()`-based offset; skirts differ, but are hidden in 3D.
    exaggeratedPosition =
      position + ellipsoidNormal * (planarHeight - resolvedHeight);
  }
  //>>ifdef WATER_TOROIDAL_CLIPMAP
  if (toroidalClipmap.clipmapControl.y > 0.5) {
    let isClipmapSkirt =
      toroidalClipmap.clipmapControl.w > 0.0 &&
      f32(vertexIndex) >= toroidalClipmap.clipmapControl.w;
    if (!isClipmapSkirt && resolvedHeight < 12.0) {
      let tideSouth = mix(
        toroidalClipmap.cornerTideHeights.x,
        toroidalClipmap.cornerTideHeights.y,
        textureCoordinates.x,
      );
      let tideNorth = mix(
        toroidalClipmap.cornerTideHeights.z,
        toroidalClipmap.cornerTideHeights.w,
        textureCoordinates.x,
      );
      let cornerTide = mix(tideSouth, tideNorth, textureCoordinates.y);
      let tideWeight = 1.0 - smoothstep(-2.0, 8.0, resolvedHeight);
      let hasTideGeoNormal = dot(geodeticSurfaceNormal, geodeticSurfaceNormal) > 0.25;
      let tideNormal = select(
        normalize(rawPosition3D),
        geodeticSurfaceNormal,
        hasTideGeoNormal,
      );
      exaggeratedPosition =
        exaggeratedPosition + tideNormal * (cornerTide * tideWeight * exaggeration);
    }
  }
  //>>endif

  let position3DWC = exaggeratedPosition + center3D;

  if (mode < 0.5) {
    // MORPHING: blend between 3D and 2D positions.
    // Planar and 3D positions are not relative-to-eye in this mode, so this
    // uses modifiedModelViewProjection, matching WebGL's
    // czm_projection * modelView.
    let morphTime = camera.morphTime;
    let planar = computePlanarPosition(planarHeight, textureCoordinates);
    let position2DWC = vec4<f32>(planar, 1.0);
    let position3DWC4 = vec4<f32>(position3DWC, 1.0);
    // Manual lerp (not the builtin `mix`) — mirrors WebGL `czm_columbusViewMorph`
    // (columbusViewMorph.glsl), which deliberately avoids `mix` because on some
    // GPUs (NVidia 3070 Ti, Intel Arc A750) mix does not return exactly the
    // endpoint at morphTime 0/1, shimmering the settled globe. Exact at the
    // endpoints by construction. The unused `csm_columbusViewMorph.wgsl` chunk
    // holds the same formula for a future chunk-include refactor.
    let morphPos = vec4<f32>(
      position2DWC.xyz * (1.0 - morphTime) + position3DWC4.xyz * morphTime,
      1.0,
    );
    out.position = camera.modifiedModelViewProjection * morphPos;
    out.v_positionEC = (camera.modifiedModelView * morphPos).xyz;
  } else if (mode < 1.5) {
    // COLUMBUS_VIEW: planar with terrain height.
    let planarPos = computePlanarPosition(planarHeight, textureCoordinates);
    out.position = camera.modifiedModelViewProjection * vec4<f32>(planarPos, 1.0);
    out.v_positionEC = (camera.modifiedModelView * vec4<f32>(planarPos, 1.0)).xyz;
  } else if (mode < 2.5) {
    // SCENE2D: top-down orthographic, height forced to 0.
    let planarPos = computePlanarPosition(0.0, textureCoordinates);
    out.position = camera.modifiedModelViewProjection * vec4<f32>(planarPos, 1.0);
    out.v_positionEC = (camera.modifiedModelView * vec4<f32>(planarPos, 1.0)).xyz;
  } else {
    // SCENE3D: relative-to-centre transform, mirroring WebGL
    // getPosition3DMode (GlobeVS.glsl:122-124) and the SCENE2D/COLUMBUS
    // branches above. The big Earth-radius center→eye offset is cancelled in
    // f64 ON THE CPU: vertices are encoded tile-local (encoding.center
    // pre-subtracted) and view*center is baked into the translation column of
    // camera.modifiedModelViewProjection (computeModifiedModelView in
    // WebGPUGlobeSurfaceCameraUB). The GPU does ONE f32 mat4×vec4 over the
    // tile-LOCAL (exaggerated) position — no multi-megameter f32 op survives.
    //
    // The previous in-shader RTE assembly built `(center3DHigh-encodedCameraHigh)
    // + (center3DLow + exaggeratedPosition - encodedCameraLow)` and fed it
    // through `mvpRelativeToEye`. That decomposition only holds when
    // `exaggeratedPosition` is tile-local-SMALL. On COARSE far-LOD tiles
    // (level 0-3) the tile-local corner reaches ~5e6 m, NOT the ~50 km the old
    // comment assumed: the big residual-term add swamped the sub-meter
    // center3DLow/encodedCameraLow residuals (f32 ULP ~0.5 m at 5e6 m), and the
    // ~5e6 m rtePosition then rounded inconsistently through the matrix — so
    // adjacent coarse far/limb tiles disagreed on shared-edge clip positions
    // and the mesh tore (radial wedge-gaps → a detached upper-hemisphere ring
    // at 35-50 Mm). The RTC matrix moves the cancellation to f64-on-CPU.
    // exaggeratedPosition == position when verticalExaggeration == 1.0.
    out.position =
      camera.modifiedModelViewProjection * vec4<f32>(exaggeratedPosition, 1.0);
    out.v_positionEC =
      (camera.modifiedModelView * vec4<f32>(exaggeratedPosition, 1.0)).xyz;
    // v_positionRTE retained for CSM cascade sampling / motion-vector consumers
    // (Principle 7 scaffolding); NOT used for out.position now.
    out.v_positionRTE =
      (camera.center3DHigh - camera.encodedCameraHigh) +
      (camera.center3DLow + exaggeratedPosition - camera.encodedCameraLow);
  }
  // 2D / Columbus / Morph fall through without touching v_positionRTE;
  // initialize it to zero so the shader stays deterministic. CSM is
  // SCENE3D-only so this never participates in cascade sampling there.
  if (mode < 2.5) {
    out.v_positionRTE = vec3<f32>(0.0);
  }

  out.v_distance = length(out.v_positionEC);
  out.v_textureCoordinates = vec3<f32>(textureCoordinates, webMercatorT);
  out.v_positionMC = position3DWC;

  //>>ifdef LOG_DEPTH
  // Renderer-wide log depth: interpolate the linear depthFromNearPlusOne and
  // clamp clip-z so the FS-written log depth isn't pre-empted by clipping.
  // Computed from out.position BEFORE the clamp (the clamp only touches .z;
  // depthFromNearPlusOne uses .w). near = camera.logDepth.x.
  out.v_logDepth = csm_vertexLogDepth(out.position, camera.logDepth.x);
  out.position = csm_updatePositionDepth(out.position);
  //>>endif

  // Per-vertex ground-atmosphere ray-march. Gated on
  // `camera.atmosphereParams.w > 0.5`, set CPU-side when fog or ground
  // atmosphere is enabled, and confined to SCENE3D — 2D, Columbus View and
  // Morph use planar positions, so the world-coordinate math does not apply.
  // When skipped, the v_atmosphere* outputs stay at zero and the fragment
  // shader's additive contribution evaluates to a no-op.
  out.v_atmosphereRayleighColor = vec3<f32>(0.0);
  out.v_atmosphereMieColor = vec3<f32>(0.0);
  out.v_atmosphereOpacity = 0.0;
  // Ground-atmosphere ray-march in the vertex stage:
  // `fragmentMain` runs per-fragment at orbital altitudes (`fogDensity <= 0`)
  // where a sparse tile mesh would interpolate Rayleigh/Mie across large solid
  // angles and create mesh-pattern artifacts. Close to the ground
  // (`tile.fogDensity > 0.0`, i.e., camera inside the fog horizon), tiles are
  // dense relative to atmospheric scale height and WebGL (`GlobeFS.glsl`) runs
  // per-vertex scattering — so marching here when `tile.fogDensity > 0.0` (or
  // when the per-vertex debug visualizers `tile.time ∈ [13.5e9, 15.5e9]` are
  // active) avoids hundreds of thousands of per-fragment 16×4 Nishita marches
  // at ground level while preserving exact per-fragment parity in orbit.
  let perVertexAtmoDebugActive = tile.time > 13.5e9 && tile.time < 15.5e9;
  let groundFogPerVertexActive = tile.fogDensity > 0.0;
  if ((groundFogPerVertexActive || perVertexAtmoDebugActive) && camera.atmosphereParams.w > 0.5 && mode > 2.5) {
    // `atmosphereParams.w` carries the lighting mode:
    //   1.0 → dynamic lighting OFF → substitute normalize(positionWC)
    //   2.0 → dynamic lighting ON  → use the packed light direction
    // Mirrors WebGL GlobeFS.glsl line 494:
    //   lightDirection = czm_branchFreeTernary(
    //       dynamicLighting, atmosphereLightDirection, normalize(positionWC));
    // Without the fallback the march traces toward the real sun direction in
    // both modes, producing 7-10× more scattering on the dayside than the
    // WebGL no-dynamic-lighting reference.
    let dynamicLightingActive = camera.atmosphereParams.w > 1.5;
    let lightDir = select(
      normalize(position3DWC),
      camera.atmosphereLightDirectionAndIntensity.xyz,
      dynamicLightingActive,
    );
    let scattering = computeAtmosphereScatteringGround(position3DWC, lightDir);
    out.v_atmosphereRayleighColor = scattering.rayleigh;
    out.v_atmosphereMieColor = scattering.mie;
    out.v_atmosphereOpacity = scattering.opacity;
  }

  var normalMC = octDecode(encodedNormal);
  if (exaggeration != 1.0) {
    let hasGeoNormalN = dot(geodeticSurfaceNormal, geodeticSurfaceNormal) > 0.25;
    let exagEllipsoidNormal = select(
      normalize(rawPosition3D),
      geodeticSurfaceNormal,
      hasGeoNormalN,
    );
    let normalProj = dot(normalMC, exagEllipsoidNormal) * exagEllipsoidNormal;
    let normalRej = normalMC - normalProj;
    normalMC = normalize(normalProj + normalRej * exaggeration);
  }
  let nm = camera.modifiedModelView;
  out.v_normalEC = normalize(vec3<f32>(
    nm[0][0] * normalMC.x + nm[1][0] * normalMC.y + nm[2][0] * normalMC.z,
    nm[0][1] * normalMC.x + nm[1][1] * normalMC.y + nm[2][1] * normalMC.z,
    nm[0][2] * normalMC.x + nm[1][2] * normalMC.y + nm[2][2] * normalMC.z
  ));

  // Per-vertex slope, aspect and height for globe materials.
  // Mirrors the WebGL GlobeVS `#ifdef APPLY_MATERIAL` block (lines
  // 272-285). Slope is the angle between the surface normal and the
  // ellipsoid normal; aspect is the heading of the surface normal
  // projected onto the local east/up plane; height is the terrain
  // elevation in meters above the ellipsoid surface. Materials like
  // ElevationRamp / SlopeRamp / AspectRamp / ElevationContour /
  // ElevationBand sample these via `materialInput.height` etc.
  let ellipsoidNormal = normalize(position3DWC);
  let northPoleZ = select(
    EARTH_RADIUS_FALLBACK,
    camera.ellipsoidRadius,
    camera.ellipsoidRadius > 1.0,
  );
  let northPolePositionMC = vec3<f32>(0.0, 0.0, northPoleZ);
  let vectorEastMC = normalize(cross(northPolePositionMC - position3DWC, ellipsoidNormal));
  let dotProd = abs(dot(ellipsoidNormal, normalMC));
  out.v_slope = acos(clamp(dotProd, -1.0, 1.0));
  let normalRejected = ellipsoidNormal * dotProd;
  let normalProjected = normalMC - normalRejected;
  let aspectVector = normalize(normalProjected);
  var aspectAng = acos(clamp(dot(aspectVector, vectorEastMC), -1.0, 1.0));
  let determ = dot(cross(vectorEastMC, aspectVector), ellipsoidNormal);
  let TWO_PI: f32 = 6.283185307179586;
  aspectAng = select(aspectAng, TWO_PI - aspectAng, determ < 0.0);
  out.v_aspect = aspectAng;
  out.v_height = planarHeight;

  // Far-plane clip-space z clamp, required at orbit altitude. FP32 rounding in
  // the SCENE3D clip transform can push a front fragment's clip-space z just
  // past its w, giving NDC z > 1, which the rasterizer clips as behind the far
  // plane and which shows on screen as radial wedge-gaps through to the
  // skybox. Clamping z to w holds NDC z at or below 1 so those borderline
  // front fragments survive. Paired with `depthCompare: less-equal`, so a
  // fragment landing exactly on the far plane still passes against the cleared
  // depth.
  //
  // The clamp is load-bearing independently of the SCENE3D relative-to-centre
  // transform: removing it reintroduces the whole-globe wedge-gap tear at
  // 12 Mm. It also pins genuinely far back-limb level-0 fragments to z = 1 at
  // extreme zoom-out, which contributes to — but does not cause — the
  // far-camera ring residual; that residual is a level-0 vertex precision warp
  // inside the frustum and survives the clamp's removal.
  out.position.z = select(
    min(out.position.z, out.position.w),
    max(out.position.z, 0.0),
    OVR_REVERSE_Z,
  );

  return out;
}

// Vertex shader entry points. The GLSL counterpart is
// `Shaders/GlobeVS.glsl`, a single `void main()` with `#ifdef` variants for
// every terrain encoding; a change to these entry points has to land with a
// matching change there. See SHADER_PAIRS_LOCKSTEP.md.
//
// The two backends split the work differently, and this is the widest
// structural divergence in the globe shader pair.
//
// - WebGL `GlobeVS.glsl` is one `void main()` of roughly 286 lines that
//   handles every terrain encoding via `#ifdef` preprocessor variants:
//     QUANTIZATION_BITS12 — quantized vertex format
//     INCLUDE_WEB_MERCATOR_Y — per-vertex Mercator-T
//     ENABLE_VERTEX_LIGHTING / GENERATE_POSITION_AND_NORMAL / APPLY_MATERIAL
//       — per-vertex normal
//     GEODETIC_SURFACE_NORMALS — separate normal attribute
//     EXAGGERATION — vertical-exaggeration uniform path
//     ENABLE_CLIPPING_POLYGONS — per-vertex polygon-clip extents
//     FOG / GROUND_ATMOSPHERE / UNDERGROUND_COLOR / TRANSLUCENT
//       — per-vertex atmosphere ray-march + distance varyings
//     2D modes (Mercator / Geographic / Planar / Columbus / Morphing)
//       — runtime-generated `getPosition` / `get2DYPositionFraction`
//   The WebGL pipeline cache compiles a different shader variant per tile
//   based on the active defines.
//
// - WGSL has six explicit `@vertex` entry points, all routed through a
//   single `processVertex()` helper that contains the shared math:
//     vertexMain                       — uncompressed, no Mercator-T
//     vertexMainWebMerc                — uncompressed + Mercator-T
//     vertexMainWebMercNormals         — uncompressed + Mercator-T + normal
//     vertexMainQuantized              — BITS12, no Mercator-T
//     vertexMainQuantizedWebMerc       — BITS12 + Mercator-T
//     vertexMainQuantizedWebMercNormals — BITS12 + Mercator-T + normal
//   The pipeline cache selects the entry point based on terrain
//   encoding. Each entry decodes its specific vertex layout, then hands
//   off to `processVertex()` for the layout-agnostic math.
//
// - WGSL uses the custom `//>>ifdef FLAG_NAME / //>>else / //>>endif`
//   preprocessor implemented in `WebGPUShaderPreprocessor.ts` for
//   define-bit-driven variants such as `GEODETIC_NORMAL`. Its surface is far
//   smaller than GLSL's full preprocessor: boolean ifdefs against a uint32
//   `ShaderDefine` bitmask registered in `WebGPUShaderDefines.ts`, and the
//   define bits are stable and add-only.
//
// The split follows from those two facts. GLSL's preprocessor is rich enough
// to handle every variant inline and the WebGL pipeline cache compiles a fresh
// shader per define-set, so a new variant there costs a few `#ifdef` lines.
// WGSL has no equivalent preprocessor and WebGPU pipeline creation wants a
// single shader module with multiple entry points, so the six-entry split
// makes vertex-attribute layout an entry-point property rather than a
// preprocessor result, which fits WGSL's typed `@location` model.
//
// Both backends produce the same varyings downstream of `main()` /
// `processVertex()`:
//   position (built-in clip-space)
//   v_textureCoordinates (vec3: u, v, webMercatorT)
//   v_positionEC, v_positionMC, v_normalEC, v_normalMC
//   v_distance (when fog, atmosphere or underground is active)
//   v_atmosphereRayleighColor, v_atmosphereMieColor, v_atmosphereOpacity
//     (WGSL keeps these varyings even though per-fragment atmosphere is the
//     active path)
//   v_slope, v_aspect, v_height (when APPLY_MATERIAL is active)
// The per-fragment math downstream consumes the same varyings on both
// backends, so fragment-stage parity holds despite the vertex-stage split.
//
// Vertex shader for uncompressed terrain, used when hasWebMercatorT is false.
// The normal, if present, is in the .z component; with no normals .z is 0, the
// default fill from the float32x2 format. webMercatorT defaults to the
// geographic V (textureCoordinates.y).
//
// Every entry point routes the geodetic normal into `processVertex` through
// the same conditional expression: with `GEODETIC_NORMAL` active the real
// per-vertex attribute flows through, and otherwise the `vec3<f32>(0.0)`
// sentinel engages the ellipsocentric fallback in the exaggeration branch.
// Keeping the dispatch inline is what removes the need for six parallel
// `*_Geo` entry points.

@vertex
fn vertexMain(input: VertexInput) -> VertexOutput {
  let tc = input.textureCoordAndEncodedNormals;
  // Uncompressed vertex carries the height directly in position.w.
  return processVertex(input.position3DAndHeight.xyz, tc.xy, tc.z, tc.y,
                       input.position3DAndHeight.w,
                       //>>ifdef WATER_TOROIDAL_CLIPMAP
                       input.vertexIndex,
                       //>>endif
                       //>>ifdef GEODETIC_NORMAL
                       input.geodeticSurfaceNormal);
                       //>>else
                       vec3<f32>(0.0));
                       //>>endif
}

// Vertex shader for uncompressed terrain with webMercatorT and no normals.
// Vertex data is [u, v, webMercatorT], with webMercatorT in .z.
//
// `sanitizeWebMercatorT` replaces the NaN that
// `HeightmapTessellator.js:325` produces for vertices exactly at ±90°
// latitude: `0.5 * log((1+sin(±π/2))/(1-sin(±π/2)))` is ±Infinity in
// JavaScript, and the CPU formula then computes `±Infinity * (1 /
// mercatorHeight)`. WebGL's GLSL propagates the NaN through the per-fragment
// `step()` mask, which most drivers resolve to 1.0 against the spec, so the
// imagery still renders. WGSL is stricter: a NaN comparison in `step()`
// returns 0, which zeroes `texCoordsAlpha`, then `effectiveAlpha`, leaving the
// imagery composite contributing nothing and the pole rendered as a black hole.
@vertex
fn vertexMainWebMerc(input: VertexInput) -> VertexOutput {
  let tc = input.textureCoordAndEncodedNormals;
  let safeWebMercT = sanitizeWebMercatorT(tc.z, tc.y);
  return processVertex(input.position3DAndHeight.xyz, tc.xy, 0.0, safeWebMercT,
                       input.position3DAndHeight.w,
                       //>>ifdef WATER_TOROIDAL_CLIPMAP
                       input.vertexIndex,
                       //>>endif
                       //>>ifdef GEODETIC_NORMAL
                       input.geodeticSurfaceNormal);
                       //>>else
                       vec3<f32>(0.0));
                       //>>endif
}

// Vertex shader for uncompressed terrain with webMercatorT and normals.
// Vertex data: [u, v, webMercatorT, encodedNormal] — normal in .w, webMercT in .z.
@vertex
fn vertexMainWebMercNormals(input: VertexInput) -> VertexOutput {
  let tc = input.textureCoordAndEncodedNormals;
  let safeWebMercT = sanitizeWebMercatorT(tc.z, tc.y);
  return processVertex(input.position3DAndHeight.xyz, tc.xy, tc.w, safeWebMercT,
                       input.position3DAndHeight.w,
                       //>>ifdef WATER_TOROIDAL_CLIPMAP
                       input.vertexIndex,
                       //>>endif
                       //>>ifdef GEODETIC_NORMAL
                       input.geodeticSurfaceNormal);
                       //>>else
                       vec3<f32>(0.0));
                       //>>endif
}

// Decode the quantized-terrain normalized height (`zh.y` in [0, 1]) back
// into meters using the tile's per-encoding minMaxHeight range. Matches
// WebGL's `GlobeVS.glsl:135`: `height = height * (max - min) + min`.
fn decodeQuantizedHeight(normalizedHeight: f32) -> f32 {
  let minH = camera.minMaxHeight.x;
  let maxH = camera.minMaxHeight.y;
  return normalizedHeight * (maxH - minH) + minH;
}

// Vertex shader for quantized terrain (BITS12).
// No webMercatorT: compressed0.w = encodedNormal (or default 1.0 if no normals).
// webMercatorT defaults to geographic V.
@vertex
fn vertexMainQuantized(input: VertexInputQuantized) -> VertexOutput {
  let xy = decompressTextureCoordinates(input.compressed0.x);
  let zh = decompressTextureCoordinates(input.compressed0.y);
  let scaledPos = vec3<f32>(xy.x, xy.y, zh.x);
  let position = (camera.scaleAndBias * vec4<f32>(scaledPos, 1.0)).xyz;
  let uv = decompressTextureCoordinates(input.compressed0.z);
  return processVertex(position, uv, input.compressed0.w, uv.y,
                       decodeQuantizedHeight(zh.y),
                       //>>ifdef WATER_TOROIDAL_CLIPMAP
                       input.vertexIndex,
                       //>>endif
                       //>>ifdef GEODETIC_NORMAL
                       input.geodeticSurfaceNormal);
                       //>>else
                       vec3<f32>(0.0));
                       //>>endif
}

// Vertex shader for quantized terrain with webMercatorT and no normals.
// When hasWebMercatorT=true but hasNormals=false, compressed0.w stores the
// COMPRESSED webMercatorT. No normal available — use a hardcoded up vector.
@vertex
fn vertexMainQuantizedWebMerc(input: VertexInputQuantized) -> VertexOutput {
  let xy = decompressTextureCoordinates(input.compressed0.x);
  let zh = decompressTextureCoordinates(input.compressed0.y);
  let scaledPos = vec3<f32>(xy.x, xy.y, zh.x);
  let position = (camera.scaleAndBias * vec4<f32>(scaledPos, 1.0)).xyz;
  let uv = decompressTextureCoordinates(input.compressed0.z);
  let webMercT = decompressTextureCoordinates(input.compressed0.w).x;
  let safeWebMercT = sanitizeWebMercatorT(webMercT, uv.y);
  // 32896.0 = oct-encoded (0,0,1) up vector — prevents back-face culling
  return processVertex(position, uv, 32896.0, safeWebMercT,
                       decodeQuantizedHeight(zh.y),
                       //>>ifdef WATER_TOROIDAL_CLIPMAP
                       input.vertexIndex,
                       //>>endif
                       //>>ifdef GEODETIC_NORMAL
                       input.geodeticSurfaceNormal);
                       //>>else
                       vec3<f32>(0.0));
                       //>>endif
}

// Vertex shader for quantized terrain with webMercatorT and normals.
// Both present: compressed0.w = compressed webMercatorT; oct-encoded normal
// lives in a separate single-float attribute at location 1 (compressed1).
// This is the common production configuration for Cesium ion + Bing: this
// case previously hardcoded normal=32896.0 which flat-shaded the terrain
// (wrong Lambert, wrong terminator, wrong water mask illumination).
@vertex
fn vertexMainQuantizedWebMercNormals(
  input: VertexInputQuantizedWebMercNormals,
) -> VertexOutput {
  let xy = decompressTextureCoordinates(input.compressed0.x);
  let zh = decompressTextureCoordinates(input.compressed0.y);
  let scaledPos = vec3<f32>(xy.x, xy.y, zh.x);
  let position = (camera.scaleAndBias * vec4<f32>(scaledPos, 1.0)).xyz;
  let uv = decompressTextureCoordinates(input.compressed0.z);
  let webMercT = decompressTextureCoordinates(input.compressed0.w).x;
  let safeWebMercT = sanitizeWebMercatorT(webMercT, uv.y);
  return processVertex(position, uv, input.compressed1, safeWebMercT,
                       decodeQuantizedHeight(zh.y),
                       //>>ifdef WATER_TOROIDAL_CLIPMAP
                       input.vertexIndex,
                       //>>endif
                       //>>ifdef GEODETIC_NORMAL
                       input.geodeticSurfaceNormal);
                       //>>else
                       vec3<f32>(0.0));
                       //>>endif
}

// Fragment shader helpers

// Imagery sampling with translation and scale.
// baseUV: the per-layer UV (geographic or webMercator, selected by caller)
// Note: WebGL does NOT clamp to texCoordsRect — the sampler's clamp-to-edge
// mode handles out-of-range values. texCoordsRect is for alpha edge blending
// (not UV clamping). Previous code incorrectly clamped here, causing vertical
// stripes when texCoordsRect didn't cover the full [0,1] range.
//>>ifdef GLOBE_IMAGERY_ARRAY
fn sampleImageryArray(layerIdx: i32, samp: sampler,
                      baseUV: vec2<f32>, layer: ImageryLayer,
                      baseUV_dx: vec2<f32>, baseUV_dy: vec2<f32>) -> vec4<f32> {
  let uv = baseUV * layer.translationAndScale.zw + layer.translationAndScale.xy;
  let uv_dx = baseUV_dx * layer.translationAndScale.zw;
  let uv_dy = baseUV_dy * layer.translationAndScale.zw;
  return textureSampleGrad(dayTextureArray, samp, uv, layerIdx, uv_dx, uv_dy);
}
//>>else
fn sampleImagery(tex: texture_2d<f32>, samp: sampler,
                 baseUV: vec2<f32>, layer: ImageryLayer,
                 baseUV_dx: vec2<f32>, baseUV_dy: vec2<f32>) -> vec4<f32> {
  let uv = baseUV * layer.translationAndScale.zw + layer.translationAndScale.xy;
  // `textureSampleGrad` uses the caller-provided per-fragment UV derivatives
  // to pick the mip level. It is required because this function is called
  // after a non-uniform discard or return from the clipping planes, which
  // `textureSample` rejects; `textureSampleLevel(uv, 0.0)` is accepted there
  // but hard-locks the sampler to mip 0, bypassing the mipmap chain and
  // dropping brightness roughly 4× at orbital altitudes, where one fragment
  // covers many texels and the alias pattern under-samples the bright ones.
  //
  // Derivatives are pre-computed at fragmentMain entry (uniform CF) and
  // scaled by the per-layer `translationAndScale.zw` so each layer's
  // gradient matches its own sampling rate.
  let uv_dx = baseUV_dx * layer.translationAndScale.zw;
  let uv_dy = baseUV_dy * layer.translationAndScale.zw;
  return textureSampleGrad(tex, samp, uv, uv_dx, uv_dy);
}
//>>endif

// Select the correct V coordinate per layer based on useWebMercatorT flag
fn selectLayerUV(geoUV: vec2<f32>, webMercT: f32, useWebMerc: f32) -> vec2<f32> {
  let v = select(geoUV.y, webMercT, useWebMerc > 0.5);
  return vec2<f32>(geoUV.x, v);
}

// Picks the derivative pair matching the layer's UV space.
// Geographic-sampled layers use the `geoUV` derivative; webMercator-
// sampled layers use the `webMercUV` derivative (their V is the
// per-vertex webMercatorT, not geoUV.y, so the derivative differs).
fn selectLayerUVDerivative(
  geoDeriv: vec2<f32>,
  webMercDeriv: vec2<f32>,
  useWebMerc: f32,
) -> vec2<f32> {
  return select(geoDeriv, webMercDeriv, useWebMerc > 0.5);
}

// Compute texCoordsRect alpha mask — matches WebGL sampleAndBlend behavior.
// Returns 0.0 if tileUV is outside the texCoordsRect, 1.0 if inside.
// tileUV: the per-layer UV (geographic or webMercator) BEFORE translationAndScale.
// rect: texCoordsRect (x=west, y=south, z=east, w=north)
fn texCoordsAlpha(tileUV: vec2<f32>, rect: vec4<f32>) -> f32 {
  let inMin = step(rect.xy, tileUV);
  let inMax = step(vec2<f32>(0.0), rect.zw - tileUV);
  return inMin.x * inMin.y * inMax.x * inMax.y;
}

fn adjustColor(color: vec3<f32>, brightness: f32, contrast: f32, saturation: f32) -> vec3<f32> {
  var c = color * brightness;
  c = (c - 0.5) * contrast + 0.5;
  let gray = dot(c, vec3<f32>(0.2126, 0.7152, 0.0722));
  c = mix(vec3<f32>(gray), c, saturation);
  return clamp(c, vec3<f32>(0.0), vec3<f32>(1.0));
}

// Per-layer hue rotation in YIQ space. Mirrors `czm_hue` from
// the WebGL builtin functions (`Source/Shaders/Builtin/Functions/hue.glsl`)
// — same matrices, same atan2 + chroma decomposition. `adjustment` is in
// radians; 0 returns the input unchanged.
fn applyHueShift(rgb: vec3<f32>, adjustment: f32) -> vec3<f32> {
  let toYIQ = mat3x3<f32>(
    vec3<f32>(0.299,    0.595716,  0.211456),
    vec3<f32>(0.587,   -0.274453, -0.522591),
    vec3<f32>(0.114,   -0.321263,  0.311135),
  );
  let toRGB = mat3x3<f32>(
    vec3<f32>(1.0,  1.0,    1.0),
    vec3<f32>(0.9563, -0.2721, -1.107),
    vec3<f32>(0.6210, -0.6474,  1.7046),
  );
  let yiq = toYIQ * rgb;
  let h = atan2(yiq.z, yiq.y) + adjustment;
  let chroma = sqrt(yiq.z * yiq.z + yiq.y * yiq.y);
  let outYIQ = vec3<f32>(yiq.x, chroma * cos(h), chroma * sin(h));
  return toRGB * outYIQ;
}

// Color-to-alpha keying. Matches WebGL GlobeFS.glsl:
//   colorDiff = abs(color.rgb - colorToAlpha.rgb);
//   colorDiff.r = max-component(colorDiff);
//   alpha = (colorDiff.r < threshold) ? 0 : alpha
// `colorToAlpha.a` carries the threshold; threshold < 0 (CPU-side default)
// disables the effect cleanly (no negative threshold can mask anything since
// `colorDiff.r >= 0`).
fn applyColorToAlphaKey(texColor: vec4<f32>, colorToAlpha: vec4<f32>) -> f32 {
  let diff = abs(texColor.rgb - colorToAlpha.rgb);
  let maxComp = max(diff.r, max(diff.g, diff.b));
  return select(texColor.a, 0.0, maxComp < colorToAlpha.a);
}

// Cutout rectangle test in tile-UV space. Returns 1.0 (keep) when
// the texel is OUTSIDE the cutout rectangle, 0.0 (drop) when inside.
// Disabled (returns 1.0) when the rectangle has zero area — matches the WebGL
// CPU-side default of `Cartesian4.ZERO` for unset cutouts.
fn applyCutoutMask(tileUV: vec2<f32>, cutout: vec4<f32>) -> f32 {
  let hasCutout = (cutout.z - cutout.x) > 0.0 && (cutout.w - cutout.y) > 0.0;
  let inside = tileUV.x >= cutout.x && tileUV.x <= cutout.z &&
               tileUV.y >= cutout.y && tileUV.y <= cutout.w;
  return select(1.0, 0.0, hasCutout && inside);
}

// Split-direction screen-space mask. Mirrors WebGL GlobeFS.glsl:
//   if (split < 0 && fragX > splitPos) alpha = 0;
//   else if (split > 0 && fragX < splitPos) alpha = 0;
// Both `fragX` and `splitPositionPx` are framebuffer pixel coords. The CPU
// packer writes `frameState.splitPosition * drawingBufferWidth` into
// `tile.splitPosition` so it matches `@builtin(position).x` (gl_FragCoord).
fn applySplitMask(splitDir: f32, fragX: f32, splitPositionPx: f32) -> f32 {
  // splitDir == 0 → no split, always show.
  if (splitDir == 0.0) {
    return 1.0;
  }
  // splitDir < 0 (LEFT): keep when fragX <= splitPositionPx.
  // splitDir > 0 (RIGHT): keep when fragX >= splitPositionPx.
  if (splitDir < 0.0) {
    return select(0.0, 1.0, fragX <= splitPositionPx);
  }
  return select(0.0, 1.0, fragX >= splitPositionPx);
}

// Composites one imagery layer onto the running color/alpha pair.
// Effect application order matches WebGL `sampleAndBlend` in GlobeFS.glsl:
//   1. colorToAlpha          (key-color → alpha=0)
//   2. gamma                 (color = pow(color, 1/gamma))
//   3. split                 (alpha=0 outside the active half)
//   4. cutout                (alpha=0 inside cutout rectangle — applied as
//                             an alpha mask here vs WebGL's branchFreeTernary
//                             at the call site; effect is identical)
//   5. brightness → contrast → hue → saturation (WebGL sequence)
// Returns updated (color, alpha) and the post-effects "adjusted" color so
// callers can route it through `applyNightLightsEmission` for emission.
// Screen footprints, in imagery texels per screen pixel, between which a night
// layer fades out, and the width of that band in octaves. Exact twins of the
// three constants in Shaders/GlobeFS.glsl and of the ones
// Scene/GlobeNightImagery.js exports, which is what the packers and the specs
// read.
const NIGHT_IMAGERY_FADE_FULL_TEXELS_PER_PIXEL: f32 = 1.0 / 16.0;
const NIGHT_IMAGERY_FADE_ZERO_TEXELS_PER_PIXEL: f32 = 1.0 / 64.0;
const NIGHT_IMAGERY_FADE_BAND_OCTAVES: f32 = 2.0;

// A night layer's share of its own night alpha at a given magnification.
//
// Smoothstep over log2 of the footprint, because magnification travels in
// halvings: a ramp linear in texels would spend most of its travel in the first
// octave and step hard through the last.
//
// The clamp is what makes both endpoints exact. At the near knee the ratio is
// the band width, so t is exactly 1 and the weight is exactly 1.0 — anything
// less re-renders every view the layer is composed for. At the far knee t is
// exactly 0 and the weight is exactly 0.0; a weight that merely approaches zero
// leaves an opaque layer opaque and the wash survives, dimmer.
//
// A footprint that is not a positive number returns full strength rather than
// zero: an unmeasurable magnification must leave the layer exactly as it renders
// today, not erase it. The comparison is written on the positive side so a NaN
// footprint takes that arm.
//
// Exact twin of GlobeFS.glsl's nightImageryMagnificationFade, term for term and
// constant for constant, and of the JavaScript the packers and the specs read;
// the three are executed against each other numerically rather than compared by
// eye.
fn nightImageryMagnificationFade(texelsPerPixel: f32) -> f32 {
  let clamped = clamp(texelsPerPixel, NIGHT_IMAGERY_FADE_ZERO_TEXELS_PER_PIXEL, NIGHT_IMAGERY_FADE_FULL_TEXELS_PER_PIXEL);
  let t = log2(clamped / NIGHT_IMAGERY_FADE_ZERO_TEXELS_PER_PIXEL) / NIGHT_IMAGERY_FADE_BAND_OCTAVES;
  let weight = t * t * (3.0 - 2.0 * t);
  if (texelsPerPixel > 0.0) {
    return weight;
  }
  return 1.0;
}

// The weight for one layer on one fragment, from that fragment's own footprint.
//
// The footprint is the screen-space Jacobian of the layer's texel coordinates,
// and it is the same number on both sides of a terrain LOD seam: a tile one
// level finer carries half the texels across twice the terrain detail but is
// also half the size on screen, so texels per screen pixel cancels the level
// out. That is what makes this weight continuous where a texel count per tile
// steps.
//
// The derivatives are of the RAW tile UV, not the seam-clamped one. The clamp
// moves UVs by about 1e-6, but it can collapse both lanes of an edge quad onto
// the same value, and a zero footprint reads as unmeasurable and returns the
// layer at full strength — a bright hairline around every tile in the band.
//
// The more magnified direction governs, so a layer is never credited with
// structure it only has in one direction.
//
// A layer that does not fade carries a zero tile size and takes the early
// return. Its footprint would be zero, which the law already answers with full
// strength, so the branch changes no pixel - it keeps two square roots and a
// logarithm off every layer of every globe that has no night imagery, in the
// hottest fragment shader the engine has.
//
// Twin of GlobeFS.glsl's nightImageryFadeWeight. The one divergence the two
// shading languages force: this half must take its derivatives at fragment
// entry while control flow is still uniform and receives them as parameters,
// where the GLSL half may differentiate in place.
fn nightImageryFadeWeight(rawTileUV_dx: vec2<f32>, rawTileUV_dy: vec2<f32>, scale: vec2<f32>, tilePixels: f32) -> f32 {
  if (tilePixels <= 0.0) {
    return 1.0;
  }
  let texelScale = scale * tilePixels;
  let footprintX = length(rawTileUV_dx * texelScale);
  let footprintY = length(rawTileUV_dy * texelScale);
  return nightImageryMagnificationFade(min(footprintX, footprintY));
}

struct LayerComposite {
  color: vec3<f32>,
  alpha: f32,
  adjustedColor: vec3<f32>,  // post-effects, used for night-lights emission
  // The magnification weight this layer resolved on this fragment, and the
  // night-side opacity it therefore covers. The procedural fallback is scaled
  // by the complement of the largest coverage any layer reports, and the
  // night-lights emission is scaled by the weight, so both hand over at exactly
  // the rate the layer itself thins out at.
  nightFade: f32,
  nightCoverage: f32,
};

// The GLSL counterpart is `Shaders/GlobeFS.glsl::sampleAndBlend` (lines
// 188-334); a change to this function has to land with a matching change
// there. See SHADER_PAIRS_LOCKSTEP.md.
//
// The two differ structurally, in ways the shader language forces:
// - GLSL samples the imagery texture inside the function via
//   `texture(textureToSample, ...)`. WGSL receives the pre-sampled
//   `texSample` as a parameter, because WGSL cannot dynamically index a
//   texture array inside a function, so the 16 imagery slots are unrolled at
//   the call site in `fragmentMain`. The effect is identical.
// - GLSL returns `vec4(outColor, outAlpha)`. WGSL returns a
//   `LayerComposite { color, alpha, adjustedColor }` struct, because the
//   downstream night-lights emission path needs the post-effects color
//   separately; the GLSL backend reaches night-lights another way.
// - GLSL gates brightness, contrast, hue and saturation behind `#ifdef
//   APPLY_*` defines the pipeline cache emits per layer property. WGSL
//   evaluates all four unconditionally, with a near-1.0 fast-path skip for
//   hue and gamma, because it has no `#ifdef` preprocessor and the pipeline
//   cache keys on `ShaderDefine` bits that do not include the per-effect
//   gates. WGSL pays a few extra ops per fragment; the output matches
//   whenever the per-layer property sits at its default.
//
// Both backends use the premultiplied-alpha OVER composite:
//   sourceAlpha = effectiveAlpha
//   outAlpha    = mix(prevAlpha, 1, sourceAlpha)
//   outColor    = mix(prevColor * prevAlpha, color, sourceAlpha) / outAlpha
//
// A straight `mix(prev, color, srcA)` with `max(prevA, srcA)` is algebraically
// the same composite when `prevAlpha = 1`, but diverges on multi-frustum
// subsequent passes, where the first imagery layer arrives with
// `prevAlpha = 0` and `srcA < 1`: straight-mix attenuates that first
// contribution by srcA, while OVER gives it full brightness at
// `outAlpha = srcA`.
//
// Divide-by-zero handling differs: GLSL uses a `sign()` sentinel (L311),
// WGSL clamps the divisor to a small epsilon. The end behaviour is the same,
// because at `outAlpha = 0` the divided color is unobservable — any
// downstream blend multiplies it by zero — and the returned alpha is clamped
// to 0 via `max(outAlpha, 0.0)`.
//
// Two bounds coordinates, matching WebGL's `sampleAndBlend`:
//
// `texCoordsBoundsUV` is the per-layer selected V, the `selectLayerUV` output:
// Mercator-V (`webMercatorT`) for `useWebMercatorT=true` layers, geographic
// geoUV otherwise. It tests the `texCoordsRect` alpha mask and is the same V
// the texture sample uses. WebGL passes a single `tileTextureCoordinates`
// (`useWebMercatorT ? .xz : .xy`, `GlobeSurfaceShaderSet.js:352`) to both the
// `step()` rect test (`GlobeFS.glsl:250,253`) and the sample (`:262`). The
// cached `texCoordsRect` is Mercator-V for `useWebMercatorT=true`, since the
// CPU packer converts the rectangles to native Mercator in place before taking
// the minV/maxV fraction (`ImageryLayerHelpers.js:229-247,343-347`), so the
// test V has to be the selected V rather than the geographic one. Testing a
// Mercator-space rect against a geographic V zeroes the mask and falls back to
// the imagery base color, which reads as dark blue at the poles.
//
// `boundsUV` is the geographic geoUV, used only for the `cutoutRectangle`
// test, because the cutout packer in `WebGPUGlobeSurfaceTileUB.ts` divides by
// `tile.rectangle.height`, a geographic latitude span.
fn applyImageryLayer(
  prevColor: vec3<f32>,
  prevAlpha: f32,
  texSample: vec4<f32>,
  boundsUV: vec2<f32>,
  texCoordsBoundsUV: vec2<f32>,
  layer: ImageryLayer,
  layerMask: f32,
  fragX: f32,
  splitPositionPx: f32,
  dayNightAlpha: vec2<f32>,
  dayFade: f32,
  rawTileUV_dx: vec2<f32>,
  rawTileUV_dy: vec2<f32>,
) -> LayerComposite {
  // texCoordsRect bounds mask. GLSL: vec2 `step()` × textureAlpha at
  // lines 213-217 of sampleAndBlend. The mask is 0 outside the per-
  // layer rectangle, 1 inside.
  let texCoordsMask = texCoordsAlpha(texCoordsBoundsUV, layer.texCoordsRect);

  // Day/night alpha. GLSL gates this on the `APPLY_DAY_NIGHT_ALPHA` define
  // alone, raised per tile when a layer's resolved day or night alpha differs
  // from 1.0. WGSL evaluates unconditionally; the CPU-side packer writes
  // (1, 1) when day/night alpha isn't enabled per layer, making the mix a
  // no-op (always 1.0), and `dayFade` itself is pinned to 1.0 upstream unless
  // the same per-tile condition holds.
  // A night layer retires with magnification, per fragment: past the deepest
  // level its pyramid contains one of its texels spreads over more and more of
  // the screen, and beyond a point it is a flat wash replacing the scene rather
  // than an image of it. Every other layer packs a zero tile size, which makes
  // the footprint zero and the weight exactly 1.0, so this is the identity for
  // them and the blend is the one they had.
  let nightFade = nightImageryFadeWeight(rawTileUV_dx, rawTileUV_dy, layer.translationAndScale.zw, layer.nightFadeTilePixels);
  let effectiveNightAlpha = dayNightAlpha.y * nightFade;
  let dayNightAlphaValue = mix(effectiveNightAlpha, dayNightAlpha.x, dayFade);

  // Only a layer that asked for a day/night pair covers the night side; a pair
  // still at (1, 1) is an ordinary layer covering day and night alike, which is
  // not what the procedural fallback is the complement of. The layer's own alpha
  // rather than its rectangle mask, matching the GLSL twin.
  let nightCoverage = select(0.0, effectiveNightAlpha * layer.alpha,
    dayNightAlpha.x != 1.0 || dayNightAlpha.y != 1.0);

  // colorToAlpha key. GLSL line 230-234: `#ifdef APPLY_COLOR_TO_ALPHA`
  // zeros alpha where (R, G, B) ≈ key color. WGSL evaluates unconditionally
  // with a runtime sentinel (`colorToAlpha.a < 0` means disabled).
  var sampleAlpha = texSample.a;
  if (layer.colorToAlpha.a >= 0.0) {
    sampleAlpha = applyColorToAlphaKey(texSample, layer.colorToAlpha);
  }

  // Gamma correction. GLSL line 236-242: `#if !defined(APPLY_GAMMA)` →
  // `czm_gammaCorrect` (which is a no-op when HDR is off, otherwise a
  // pow(czm_gamma) — typically 2.2). `#else` → `pow(color, oneOverGamma)`
  // when per-layer gamma is set. WGSL gates on `abs(oneOverGamma - 1.0)
  // > 0.0001` to skip the pow when at default. GLOBE-HDR-GAMMA — the
  // default-gamma branch now routes through `czm_gammaCorrect` exactly
  // like the GLSL `#if !defined(APPLY_GAMMA)` arm: identity on the SDR
  // path (camera.hdrControl.x == 0), sRGB → linear decode under the B479
  // HDR canvas-output path. GLSL's vec4 overload leaves alpha untouched,
  // so the rgb-only call is equivalent.
  var color = texSample.rgb;
  if (abs(layer.oneOverGamma - 1.0) > 0.0001) {
    color = pow(max(color, vec3<f32>(0.0)), vec3<f32>(layer.oneOverGamma));
  } else {
    color = czm_gammaCorrect(color);
  }

  // Split mask. GLSL line 244-254: `#ifdef APPLY_SPLIT` zeros alpha on
  // the wrong half of the screen. WGSL evaluates unconditionally with
  // a layer.split sentinel (0 means disabled).
  let splitMask = applySplitMask(layer.split, fragX, splitPositionPx);

  // Cutout mask. GLSL handles cutout at the call site in `computeDayColor`
  // (which is runtime-generated by the WebGL pipeline-cache for the
  // active layer count). WGSL handles it here as part of the
  // effectiveAlpha product because the per-tile cutoutRectangle is
  // packed into the per-layer UBO struct.
  let cutoutMask = applyCutoutMask(boundsUV, layer.cutoutRectangle);

  // Per-layer effects chain: brightness → contrast → hue → saturation.
  // Matches GLSL ordering at lines 256-270 (where each is guarded by an
  // APPLY_* define). WGSL evaluates all four unconditionally; defaults
  // (brightness=1, contrast=1, hue=0, saturation=1) make each a no-op.
  var adjusted = color * layer.brightness;
  adjusted = (adjusted - 0.5) * layer.contrast + 0.5;
  if (abs(layer.hue) > 0.0001) {
    adjusted = applyHueShift(adjusted, layer.hue);
  }
  let gray = dot(adjusted, vec3<f32>(0.2125, 0.7154, 0.0721));
  adjusted = mix(vec3<f32>(gray), adjusted, layer.saturation);
  let clampedLayerColor = clamp(adjusted, vec3<f32>(0.0), vec3<f32>(1.0));

  // Effective alpha — product of all per-layer masks. GLSL: each mask
  // is multiplied into `textureAlpha` separately; same arithmetic.
  let effectiveAlpha = layerMask
                       * layer.alpha
                       * sampleAlpha
                       * texCoordsMask
                       * dayNightAlphaValue
                       * splitMask
                       * cutoutMask;

  // Premultiplied-alpha OVER composite, matching WebGL
  // GlobeFS.glsl::sampleAndBlend L309-313:
  //   sourceAlpha = effectiveAlpha
  //   outAlpha    = mix(prevAlpha, 1, sourceAlpha)
  //              = prevAlpha + (1 - prevAlpha) * sourceAlpha
  //   outColor    = mix(prevColor * prevAlpha, adjusted, sourceAlpha)
  //                / outAlpha
  //
  // At `prevAlpha = 1`, the dominant case, this reduces to
  // `mix(prevColor, adjusted, effectiveAlpha)`. At `prevAlpha = 0` — the first
  // layer of a multi-frustum subsequent pass — it reduces to `adjusted` with
  // `outAlpha = sourceAlpha`, where a straight `mix` would instead return
  // `adjusted * sourceAlpha` and attenuate that first layer.
  //
  // Divide-by-zero handling: WebGL uses a `sign()` sentinel (GlobeFS.glsl
  // L311), this clamps the divisor to a small epsilon. When outAlpha is
  // genuinely zero the divided color is unobservable, since any downstream
  // blend multiplies it by 0 or skips it, and the returned alpha is clamped to
  // 0 via `max(outAlpha, 0.0)` against floating-point underflow to negative.
  let sourceAlpha = effectiveAlpha;
  let outAlpha = mix(prevAlpha, 1.0, sourceAlpha);
  let outAlphaSafe = max(outAlpha, 1e-7);
  let outColor = mix(prevColor * prevAlpha, adjusted, sourceAlpha) / outAlphaSafe;

  return LayerComposite(outColor, max(outAlpha, 0.0), clampedLayerColor, nightFade, nightCoverage);
}

// Perceptual luminance.
fn luminance(color: vec3<f32>) -> f32 {
  return dot(color, vec3<f32>(0.2126, 0.7152, 0.0722));
}

// Samples the sun-view cloud beer-shadow map.
// Projects the fragment's world (ECEF) position into the sun's orthographic
// clip space, reads the cloud optical-depth column — the cloud thickness
// between the fragment and the sun — and returns a transmittance multiplier
// `mix(1, exp(-depth·absorption), strength)` in [0,1]. Returns 1.0, no shadow,
// when the feature is off (`cloudShadowControl.x <= 0.5`) or the fragment
// projects outside the shadow map footprint, which keeps the effect local
// rather than imposing a hard cutoff. The call site gates on
// `cloudShadowControl.x > 0.5`, so the 1×1 zero placeholder is never read in
// the default render.
// Project `worldPos` with `vp`; return the tile-local [0,1]² UV (y flipped to
// texture space) and whether it landed inside the ortho footprint.
fn cloudShadowProjectUV(vp: mat4x4<f32>, worldPos: vec3<f32>) -> vec3<f32> {
  let clip = vp * vec4<f32>(worldPos, 1.0);
  let ndc = clip.xyz / max(abs(clip.w), 1e-6);
  let uv = vec2<f32>(ndc.x * 0.5 + 0.5, 1.0 - (ndc.y * 0.5 + 0.5));
  let inside = select(0.0, 1.0,
    uv.x >= 0.0 && uv.x <= 1.0 && uv.y >= 0.0 && uv.y <= 1.0);
  return vec3<f32>(uv, inside);
}

// Picks the position operand matching the sun-view matrices the CPU published
// this frame. `cloudShadowCascadeParams.y > 0.5` means those matrices are
// relative to the eye, so the fragment must supply `v_positionRTE`, the same
// high/low camera-relative vector the vertex stage already builds for the
// cascaded shadow map. Multiplying the full-ECEF `v_positionMC` by a
// planet-scale f32 matrix is the `mvp * vec4(position, 1.0)` form the
// relative-to-eye rule forbids. Planar scene modes zero `v_positionRTE`, so the
// CPU keeps them on the absolute matrix and this returns `v_positionMC`.
fn cloudShadowPositionOperand(
  positionRTE: vec3<f32>,
  positionMC: vec3<f32>,
) -> vec3<f32> {
  if (camera.cloudShadowCascadeParams.y > 0.5) {
    return positionRTE;
  }
  return positionMC;
}

//>>ifdef ENHANCED_OCEAN
// The Sun's image on a wave requires a direct beam. The ground keeps a
// diffuse floor. Use one column for both and fade each at the map boundary.
fn sampleCloudShadowTransmission(worldPos: vec3<f32>) -> vec2<f32> {
//>>else
fn sampleCloudGroundShadow(worldPos: vec3<f32>) -> f32 {
//>>endif
  var opticalDepth: f32 = -1.0;
  var edgeFade: f32 = 1.0;
  if (camera.cloudShadowControl.w >= 1.5) {
    let p0 = cloudShadowProjectUV(camera.cloudShadowVP, worldPos);
    let p1 = cloudShadowProjectUV(camera.cloudShadowVP1, worldPos);
    let p2 = cloudShadowProjectUV(camera.cloudShadowVP2, worldPos);
    let inv3 = 1.0 / 3.0;
    if (p0.z > 0.5) {
      let av = vec2<f32>(p0.x, (p0.y + 0.0) * inv3);
      opticalDepth = textureSampleLevel(cloudShadowMap, cloudShadowSampler, av, 0.0).r;
    } else if (p1.z > 0.5) {
      let av = vec2<f32>(p1.x, (p1.y + 1.0) * inv3);
      opticalDepth = textureSampleLevel(cloudShadowMap, cloudShadowSampler, av, 0.0).r;
    } else if (p2.z > 0.5) {
      let av = vec2<f32>(p2.x, (p2.y + 2.0) * inv3);
      let ed = min(min(p2.x, 1.0 - p2.x), min(p2.y, 1.0 - p2.y));
      edgeFade = smoothstep(0.0, 0.08, ed);
      opticalDepth = textureSampleLevel(cloudShadowMap, cloudShadowSampler, av, 0.0).r;
    } else {
//>>ifdef ENHANCED_OCEAN
      return vec2<f32>(1.0);
//>>else
      return 1.0;
//>>endif
    }
  } else {
    let clip = camera.cloudShadowVP * vec4<f32>(worldPos, 1.0);
    let ndc = clip.xyz / max(abs(clip.w), 1e-6);
    let uv = vec2<f32>(ndc.x * 0.5 + 0.5, 1.0 - (ndc.y * 0.5 + 0.5));
    if (uv.x < 0.0 || uv.x > 1.0 || uv.y < 0.0 || uv.y > 1.0) {
//>>ifdef ENHANCED_OCEAN
      return vec2<f32>(1.0);
//>>else
      return 1.0;
//>>endif
    }
    let ed = min(min(uv.x, 1.0 - uv.x), min(uv.y, 1.0 - uv.y));
    edgeFade = smoothstep(0.0, 0.08, ed);
    opticalDepth = textureSampleLevel(cloudShadowMap, cloudShadowSampler, uv, 0.0).r;
  }
  let absorption = camera.cloudShadowControl.y;
  let strength = camera.cloudShadowControl.z * edgeFade;
//>>ifdef ENHANCED_OCEAN
  let direct = exp(-opticalDepth * absorption);
  let weight = clamp(strength, 0.0, 1.0);
  return vec2<f32>(
    mix(1.0, direct, weight),
    mix(1.0, max(direct, 0.30), weight),
  );
}

fn sampleCloudGroundShadow(worldPos: vec3<f32>) -> f32 {
  return sampleCloudShadowTransmission(worldPos).y;
}
//>>else
  let transmittance = max(exp(-opticalDepth * absorption), 0.30);
  return mix(1.0, transmittance, clamp(strength, 0.0, 1.0));
}
//>>endif

// Enhanced day/night rendering.
//
// The day/night ramp law: one law, two expressions, two consumers, taken from
// WebGL verbatim. `GlobeFS.glsl` carries two distinct expressions over the
// same `czm_getLambertDiffuse(L, N) * 5.0` core, and each consumer here reads
// the one its GLSL twin reads:
//
//   consumer                        GLSL                       WGSL (here)
//   imagery day/night alpha +       `1 - clamp(NdotL*5, 0, 1)` `computeDayNightFade`
//     night-lights emission gate     (GlobeFS.glsl:601)
//   ENABLE_DAYNIGHT_SHADING         `clamp(NdotL*5 + 0.3,      `computeDayNightDiffuse`
//     diffuse                         0, 1)` (GlobeFS.glsl:851)
//
// The `+ 0.3` belongs to the lighting expression alone: it is a night-side
// floor that keeps the unlit hemisphere off pitch black, not an offset on the
// alpha ramp. Collapsing both consumers onto a single
// `clamp(NdotL*5 + 0.5, 0, 1)` centres the alpha ramp on the geometric
// terminator — 0.5 night alpha at N·L = 0, where GLSL gives 1.0 — and drives
// the lighting term from a ramp WebGL does not use there. At the terminator
// that reads as 0.496 day-fade against WebGL's 0.012.
//
// `normalEC` must be the analytic geocentric surface normal in eye space
// (`dayNightNormalEC` in `fragmentMain`), never the interpolated mesh normal
// `input.v_normalEC`, which is constant on normal-less terrain and makes the
// whole term globally uniform. See the block above the call site.
//
// The imagery day/night alpha and night-lights gate is the day-side complement
// of `GlobeFS.glsl:601`'s `nightBlend`: the caller takes
// `nightBlend = 1.0 - dayFade`. Fully night at N·L <= 0; the ramp lives
// entirely on the day side and saturates at N·L = 0.2.
fn computeDayNightFade(normalEC: vec3<f32>, sunDirEC: vec3<f32>) -> f32 {
  let lambertDiffuse = max(dot(sunDirEC, normalEC), 0.0);
  return clamp(lambertDiffuse * 5.0, 0.0, 1.0);
}

// The ENABLE_DAYNIGHT_SHADING diffuse, matching `GlobeFS.glsl:851`'s
// `diffuseIntensity`. The `+ 0.3` is this expression's own night floor and
// must not leak into `computeDayNightFade` above. The caller then applies
// GLSL:852's `mix(1.0, diffuseIntensity, fade)` with the camera-distance
// `fade`, so close-camera tiles stay flat-lit.
fn computeDayNightDiffuse(normalEC: vec3<f32>, sunDirEC: vec3<f32>) -> f32 {
  let lambertDiffuse = max(dot(sunDirEC, normalEC), 0.0);
  return clamp(lambertDiffuse * 5.0 + 0.3, 0.0, 1.0);
}

// Computes the optional stylized terminator glow: a warm orange-pink tint at
// the day-night boundary. The public appearance strength defaults to zero, so
// natural atmosphere and lighting remain the default result.
//
// This term takes the raw signed `dot(N, L)` rather than either day/night
// ramp, so a change to the ramp law does not move it. GlobeFS.glsl carries the
// exact same function and evaluates it from the same analytic normal.
fn computeTerminatorGlow(normalEC: vec3<f32>, sunDirEC: vec3<f32>) -> vec3<f32> {
  let NdotL = dot(normalEC, sunDirEC);
  // Peak at the terminator (NdotL ≈ 0), fading on both sides
  let terminatorFactor = exp(-NdotL * NdotL * 40.0);
  // Warm sunset color
  let warmColor = vec3<f32>(0.95, 0.45, 0.15);
  return warmColor * terminatorFactor * 0.15;
}

// Apply emissive night lights: when a layer has nightAlpha > dayAlpha,
// the night-side imagery is treated as emissive (city lights). The
// brightness is boosted proportional to the luminance of the texel.
fn applyNightLightsEmission(
  color: vec3<f32>,
  layerColor: vec3<f32>,
  nightBlend: f32,   // 0 = day, 1 = full night
  nightAlpha: f32,
  dayAlpha: f32,
  // The alpha pair the gate reads is the layer's own, before magnification:
  // what makes a layer city lights is how it was configured, not how close the
  // camera is. This scales the emission instead, so the lights thin out with
  // the layer that carries them rather than snapping off when the faded alpha
  // crosses the gate.
  magnificationFade: f32,
) -> vec3<f32> {
  // Only apply emission when nightAlpha exceeds dayAlpha (night lights layer)
  let isNightLayer = step(dayAlpha + 0.01, nightAlpha);
  let lum = luminance(layerColor);
  let nightIntensity = getNightIntensity();
  // Emissive boost: brighten city lights on the night side
  // Higher luminance = stronger glow (city cores glow more)
  let emission = layerColor * lum * nightBlend * nightIntensity * isNightLayer * magnificationFade;
  return color + emission;
}

// Enhanced ocean and water rendering.

// Fresnel-Schlick approximation: water reflects more at grazing angles
fn fresnelSchlick(cosTheta: f32, F0: f32) -> f32 {
  return F0 + (1.0 - F0) * pow(clamp(1.0 - cosTheta, 0.0, 1.0), getFresnelPower());
}

// GGX/Trowbridge-Reitz normal distribution for physically-based specular
fn distributionGGX(NdotH: f32, roughness: f32) -> f32 {
  let a = roughness * roughness;
  let a2 = a * a;
  let NdotH2 = NdotH * NdotH;
  let denom = NdotH2 * (a2 - 1.0) + 1.0;
  return a2 / (PI * denom * denom + 0.0001);
}

// East-north-up to eye-coordinates rotation matrix.
// Port of WebGL's `czm_eastNorthUpToEyeCoordinates`
// (Builtin/Functions/eastNorthUpToEyeCoordinates.glsl). Builds a 3×3
// rotation that takes a tangent-space (east, north, up) vector to eye space,
// where the local up is the ellipsoid surface normal. `computeEnhancedOcean`
// uses it to move multi-octave wave normals from tangent space into eye space
// before perturbing the surface normal. Adding a tangent-space vector directly
// to an eye-space normal instead produces waves that follow the camera rather
// than staying anchored to the surface, which reads as a subtle mesh pattern
// on close-zoom water.
//
// `positionMC` is the world-space position (which equals model-space
// for the globe since the model matrix is identity). The east tangent
// in model space is `(-positionMC.y, positionMC.x, 0)` — the
// z-axis cross product with the radial direction.
fn eastNorthUpToEyeCoordinates(
  positionMC: vec3<f32>,
  normalEC: vec3<f32>,
) -> mat3x3<f32> {
  let tangentMC = normalize(vec3<f32>(-positionMC.y, positionMC.x, 0.0));
  // Transform the MC tangent through the view 3×3 (upper-left of
  // `modifiedModelView`) — same upper-3×3 the WGSL VS uses to compute
  // `v_normalEC` from `normalMC` at line 1158-1162. This matches
  // WebGL's `czm_normal3D × tangentMC` (czm_normal3D is the inverse-
  // transpose of the view 3×3; for the globe the view matrix is a
  // pure rotation+translation so its 3×3 IS its own inverse-transpose).
  let nm = camera.modifiedModelView;
  let tangentEC = normalize(vec3<f32>(
    nm[0][0] * tangentMC.x + nm[1][0] * tangentMC.y + nm[2][0] * tangentMC.z,
    nm[0][1] * tangentMC.x + nm[1][1] * tangentMC.y + nm[2][1] * tangentMC.z,
    nm[0][2] * tangentMC.x + nm[1][2] * tangentMC.y + nm[2][2] * tangentMC.z,
  ));
  let bitangentEC = normalize(cross(normalEC, tangentEC));
  return mat3x3<f32>(tangentEC, bitangentEC, normalEC);
}

// Ocean-wave march at physical wavelengths, with footprint-driven level of
// detail.
//
// The octaves are anchored to a global ellipsoid (longitude/latitude)
// coordinate at physical wavelengths, so they hold a constant real-world scale
// and stay resolvable down to a 50 m camera. Sampling them in tile UV instead
// is scale-invariant under terrain screen-space error — sub-pixel at every
// altitude — which turns the waves into animated mip-0 aliasing.
//
// The global coordinate is reconstructed relative-to-eye rather than used
// absolutely: `euv × Rᵢ` reaches ~2.7e6 for the 15 m ripple, where an f32 ulp
// is ~0.25 of a repeat, giving staircase bands and time advection so small it
// freezes. The CPU computes per-tile, per-octave phase offsets in f64 —
// fract(rectOriginNorm × Rᵢ) — and packs only the [0,1) remainder plus the
// normalized tile span; the shader rebuilds the coordinate from small
// quantities as `phaseᵢ + tileLocalUV × spanNorm × Rᵢ + fract(time)`. Every f32
// term then stays at or below about one tile's screen pixels while the octave
// is resolved, keeping the ulp far under 1% of a repeat.
//
//   (1) Physical-wavelength, mip- and anisotropy-aware sampling. Each octave
//       tiles the normal map Rᵢ = round(circumference / wavelengthᵢ) times per
//       globe. `textureSampleGrad` takes explicit gradients, which is legal
//       after the non-uniform coast discard, and mip-averages; with the ocean
//       sampler's maxAnisotropy of 8 it also anisotropic-filters, matching
//       WebGL's automatic LOD. Rᵢ is an integer, so the ±180° ellipsoid-UV wrap
//       is an exact repeat and the seam is invisible.
//   (2) Camera-height awareness comes from the footprint metric, repeats per
//       pixel: large on a low camera's grazing horizon, small at nadir, with no
//       hardcoded distance ramp. `waveIntensityFade` (70 km to 1 Mm) is
//       retained only for the tuned orbit sun-glint parity.
//   (3) Amplitude fade with a hard far cutoff. Each octave's tangent-space
//       `.xy` slope amplitude is scaled by its footprint weight while `.z` is
//       kept, so the perturbation fades continuously toward flat. Scaling whole
//       vectors inside `normalize` instead is a scale-invariant no-op. Once all
//       weights are negligible the march skips the fetches; the amplitude fade
//       has already driven the blend to nearly flat, so the cutoff is
//       continuous.
//
// The sampling normalizes U by 1/2π and V by 1/π, so `Rᵢ` repeats span the full
// 2π of longitude but only the π half-meridian: the meridional wavelength is
// half the zonal one, and the zonal metric wavelength shrinks further by
// cos(lat) toward the poles — the same `czm_ellipsoidTextureCoordinates`
// distortion WebGL carries. The footprint fade is computed from the actual
// per-axis UV derivatives, so it self-tracks that compression, but the
// wavelengths quoted below are equatorial zonal values: multiply by 0.5 for
// meridional, or by cos(lat) for the local zonal metric scale.
//
// The integer repeat counts and the fade band are tunable, shared with
// GlobeFS.glsl and WebGPUGlobeSurfaceTypes.OCEAN_OCTAVE_REPEATS, and pinned by
// ocean-wave-lod.spec.mjs, which extracts them from this file.
const OCEAN_CIRCUMFERENCE_M: f32 = 40075016.0; // WGS84 equatorial circumference
const OCEAN_OCTAVE_REPEATS_1: f32 = 267167.0;  // swell  ≈ 150.0 m zonal (importance 0.6)
const OCEAN_OCTAVE_REPEATS_2: f32 = 801500.0;  // medium ≈  50.0 m zonal (importance 0.3)
const OCEAN_OCTAVE_REPEATS_3: f32 = 2671668.0; // ripple ≈  15.0 m zonal (importance 0.1)
const OCEAN_OCTAVE_WEIGHT_1: f32 = 0.6;
const OCEAN_OCTAVE_WEIGHT_2: f32 = 0.3;
const OCEAN_OCTAVE_WEIGHT_3: f32 = 0.1;
// Per-octave advection velocity (repeats per unit `t`; `t` is frame-driven
// `tile.time`). fract() at the call site keeps the time offset in [0,1).
const OCEAN_ADVECT_1: vec2<f32> = vec2<f32>(0.012, 0.008);
const OCEAN_ADVECT_2: vec2<f32> = vec2<f32>(-0.008, 0.018);
const OCEAN_ADVECT_3: vec2<f32> = vec2<f32>(0.03, -0.012);
// Fade band in normal-map repeats spanned per screen pixel. Full weight at/below
// FADE_LO (repeat ≥ 2 px, resolvable); zero at/above FADE_HI (repeat ≤ 1 px,
// sub-pixel — mip has already averaged it toward flat). Spec-safe INCREASING
// smoothstep edges (WGSL leaves `smoothstep` undefined for low ≥ high).
const OCEAN_OCTAVE_FADE_LO: f32 = 0.5;
const OCEAN_OCTAVE_FADE_HI: f32 = 1.0;
// Sum-of-weights below which the whole march is skipped (perturbation ≈ flat).
const OCEAN_WAVE_MARCH_CUTOFF: f32 = 0.01;
// Must equal the maxAnisotropy of the ocean-normal sampler
// (WebGPUGlobeSurfaceLayouts.ts) - see the footprint clamp below.
const OCEAN_SAMPLER_MAX_ANISO: f32 = 8.0;

// Footprint weight for one wave octave. `repeatsPerPixel` = normal-map repeats
// spanned by one screen pixel for this octave; the octave fades as it crosses
// the sub-pixel band. MIN-axis footprint is used at the call site because, with
// anisotropic sampling on, the LIMITING resolution is the short (across-track)
// axis — the long axis is resolved by the hardware's aniso taps.
fn oceanOctaveLodWeight(repeatsPerPixel: f32) -> f32 {
  return 1.0 - smoothstep(OCEAN_OCTAVE_FADE_LO, OCEAN_OCTAVE_FADE_HI, repeatsPerPixel);
}

// Samples ocean wave normals as three physically-scaled octaves in
// relative-to-eye decomposed ellipsoid UV. `euvLocal` is geoUV × spanNorm, the
// small tile-local ellipsoid UV; `euvDx`/`euvDy` are its per-pixel derivatives;
// `phaseN` is the f64-computed per-tile, per-octave phase offset from the tile
// uniform buffer. The absolute sample coordinate `phaseN + euvLocal × Rᵢ` stays
// small enough for f32 to resolve, and adjacent tiles stay phase-continuous
// because Rᵢ is an integer and both the phase and the span come from the same
// f64 rectangle. Feeds both ocean-styling branches.
fn sampleOceanWaveNormals(
  euvLocal: vec2<f32>,
  euvDx: vec2<f32>,
  euvDy: vec2<f32>,
  phase1: vec2<f32>,
  phase2: vec2<f32>,
  phase3: vec2<f32>,
  t: f32,
) -> vec3<f32> {
  // Minimum-axis footprint, in repeats per pixel: octave repeats × UV
  // footprint. The minimum rather than the maximum, because anisotropic
  // sampling resolves the long axis and the short one sets the resolution
  // limit.
  //
  // Keying the octave weight on the pure minimum axis leaves a visible corduroy
  // aliasing band just under the horizon at extreme grazing angles: the sampler
  // resolves at most OCEAN_SAMPLER_MAX_ANISO texels of footprint elongation —
  // it is created with maxAnisotropy 8 in WebGPUGlobeSurfaceLayouts.ts, and the
  // two constants must stay in lockstep — so past that ratio the long axis
  // aliases at the min-axis LOD. The standard hardware-anisotropy clamp
  // applies: the resolvable footprint is max(minAxis, maxAxis / maxAniso).
//>>ifdef ENHANCED_OCEAN
  let lenDx = length(euvDx);
  let lenDy = length(euvDy);
  let footMinRaw = min(lenDx, lenDy);
  let footMaxRaw = max(lenDx, lenDy);
  let uvDet = abs(euvDx.x * euvDy.y - euvDx.y * euvDy.x);
  let safeFootMin = select(
    footMinRaw,
    footMaxRaw,
    footMinRaw < footMaxRaw * 0.02 || uvDet < footMaxRaw * footMaxRaw * 0.002,
  );
  let footMin = max(safeFootMin, footMaxRaw / OCEAN_SAMPLER_MAX_ANISO);
//>>else
  let footMinRaw = min(length(euvDx), length(euvDy));
  let footMaxRaw = max(length(euvDx), length(euvDy));
  let footMin = max(footMinRaw, footMaxRaw / OCEAN_SAMPLER_MAX_ANISO);
//>>endif
  let w1 = OCEAN_OCTAVE_WEIGHT_1 * oceanOctaveLodWeight(OCEAN_OCTAVE_REPEATS_1 * footMin);
  let w2 = OCEAN_OCTAVE_WEIGHT_2 * oceanOctaveLodWeight(OCEAN_OCTAVE_REPEATS_2 * footMin);
  let w3 = OCEAN_OCTAVE_WEIGHT_3 * oceanOctaveLodWeight(OCEAN_OCTAVE_REPEATS_3 * footMin);

  // (3) Hard far cutoff — all octaves faded, skip the three fetches. The
  // amplitude fade below has already driven the blend to ≈flat here, so the
  // early return is visually continuous.
  if (w1 + w2 + w3 < OCEAN_WAVE_MARCH_CUTOFF) {
    return vec3<f32>(0.0, 0.0, 1.0);
  }

  // Sample coord = phase (small, [0,1)) + tileLocal repeats (small when
  // resolved) + fract(time) (small). Gradients = euvD × Rᵢ (phase + time are
  // constant across the quad, so they don't enter the derivative).
//>>ifdef WATER_TOROIDAL_CLIPMAP
  let n1 = toroidalProceduralWaveNormal(
    phase1 + euvLocal * OCEAN_OCTAVE_REPEATS_1 + fract(t * OCEAN_ADVECT_1),
    euvDx * OCEAN_OCTAVE_REPEATS_1, euvDy * OCEAN_OCTAVE_REPEATS_1,
  );
  let n2 = toroidalProceduralWaveNormal(
    phase2 + euvLocal * OCEAN_OCTAVE_REPEATS_2 + fract(t * OCEAN_ADVECT_2),
    euvDx * OCEAN_OCTAVE_REPEATS_2, euvDy * OCEAN_OCTAVE_REPEATS_2,
  );
  let n3 = toroidalProceduralWaveNormal(
    phase3 + euvLocal * OCEAN_OCTAVE_REPEATS_3 + fract(t * OCEAN_ADVECT_3),
    euvDx * OCEAN_OCTAVE_REPEATS_3, euvDy * OCEAN_OCTAVE_REPEATS_3,
  );
//>>else
  let n1 = textureSampleGrad(
    oceanNormalMap, oceanNormalSampler,
    phase1 + euvLocal * OCEAN_OCTAVE_REPEATS_1 + fract(t * OCEAN_ADVECT_1),
    euvDx * OCEAN_OCTAVE_REPEATS_1, euvDy * OCEAN_OCTAVE_REPEATS_1,
  ).xyz * 2.0 - 1.0;
  let n2 = textureSampleGrad(
    oceanNormalMap, oceanNormalSampler,
    phase2 + euvLocal * OCEAN_OCTAVE_REPEATS_2 + fract(t * OCEAN_ADVECT_2),
    euvDx * OCEAN_OCTAVE_REPEATS_2, euvDy * OCEAN_OCTAVE_REPEATS_2,
  ).xyz * 2.0 - 1.0;
  let n3 = textureSampleGrad(
    oceanNormalMap, oceanNormalSampler,
    phase3 + euvLocal * OCEAN_OCTAVE_REPEATS_3 + fract(t * OCEAN_ADVECT_3),
    euvDx * OCEAN_OCTAVE_REPEATS_3, euvDy * OCEAN_OCTAVE_REPEATS_3,
  ).xyz * 2.0 - 1.0;
//>>endif

  // (3) AMPLITUDE fade: scale each octave's tangent-space slope (.xy) by its
  // footprint weight while KEEPING .z, then blend by importance. As a weight →
  // 0 that octave's slope contribution vanishes but its flat .z remains, so the
  // summed perturbation attenuates CONTINUOUSLY toward (0,0,1) — a true
  // amplitude fade (not the scale-invariant no-op v1 had inside `normalize`).
  let m1 = vec3<f32>(n1.xy * w1, n1.z * OCEAN_OCTAVE_WEIGHT_1);
  let m2 = vec3<f32>(n2.xy * w2, n2.z * OCEAN_OCTAVE_WEIGHT_2);
  let m3 = vec3<f32>(n3.xy * w3, n3.z * OCEAN_OCTAVE_WEIGHT_3);
  return normalize(m1 + m2 + m3);
}

//>>ifdef ENHANCED_OCEAN
fn sampleFeatheredOceanCloudShadow(worldPos: vec3<f32>) -> f32 {
  var opticalDepth: f32 = 0.0;
  let halfTex = 0.5 / 512.0;
  if (camera.cloudShadowControl.w >= 1.5) {
    let p0 = cloudShadowProjectUV(camera.cloudShadowVP, worldPos);
    let p1 = cloudShadowProjectUV(camera.cloudShadowVP1, worldPos);
    let p2 = cloudShadowProjectUV(camera.cloudShadowVP2, worldPos);
    let inv3 = 1.0 / 3.0;
    let w0 = select(0.0, 1.0 - smoothstep(0.74, 0.98, max(abs(p0.x * 2.0 - 1.0), abs(p0.y * 2.0 - 1.0))), p0.z > 0.5);
    let w1 = select(0.0, 1.0 - smoothstep(0.74, 0.98, max(abs(p1.x * 2.0 - 1.0), abs(p1.y * 2.0 - 1.0))), p1.z > 0.5);
    let w2 = select(0.0, 1.0 - smoothstep(0.72, 0.98, max(abs(p2.x * 2.0 - 1.0), abs(p2.y * 2.0 - 1.0))), p2.z > 0.5);
    let c0 = clamp(p0.xy, vec2<f32>(halfTex), vec2<f32>(1.0 - halfTex));
    let c1 = clamp(p1.xy, vec2<f32>(halfTex), vec2<f32>(1.0 - halfTex));
    let c2 = clamp(p2.xy, vec2<f32>(halfTex), vec2<f32>(1.0 - halfTex));
    let t0 = textureSampleLevel(cloudShadowMap, cloudShadowSampler, vec2<f32>(c0.x, c0.y * inv3), 0.0).r;
    let t1 = textureSampleLevel(cloudShadowMap, cloudShadowSampler, vec2<f32>(c1.x, (c1.y + 1.0) * inv3), 0.0).r;
    let t2 = textureSampleLevel(cloudShadowMap, cloudShadowSampler, vec2<f32>(c2.x, (c2.y + 2.0) * inv3), 0.0).r;
    opticalDepth = mix(mix(0.0, t2, w2), mix(t2, t1, w1), max(w1, 0.0));
    opticalDepth = mix(opticalDepth, t0, w0);
  } else {
    let p0 = cloudShadowProjectUV(camera.cloudShadowVP, worldPos);
    if (p0.z <= 0.5) {
      return 1.0;
    }
    let w0 = 1.0 - smoothstep(0.68, 0.98, max(abs(p0.x * 2.0 - 1.0), abs(p0.y * 2.0 - 1.0)));
    let c0 = clamp(p0.xy, vec2<f32>(halfTex), vec2<f32>(1.0 - halfTex));
    opticalDepth = textureSampleLevel(cloudShadowMap, cloudShadowSampler, c0, 0.0).r * w0;
  }
  let shadowFloor = select(0.18, 0.35, camera.cloudShadowControl.w >= 1.5);
  let transmittance = max(exp(-max(opticalDepth, 0.0) * camera.cloudShadowControl.y), shadowFloor);
  return mix(1.0, transmittance, clamp(camera.cloudShadowControl.z, 0.0, 1.0));
}

// The `//>>else` arm below is the shipped foam term and the uncalled shipped
// subsurface term, so the default variant stays byte-identical to the shader
// before the water landing (W-A1, `globe-terrain-default-variant-identity.spec.mjs`).
// Compute foam factor: whitecaps appear where wave normals are steep,
// modulated by a 2-phase flow-advected cellular lace filament pattern,
// downwind Langmuir circulation windrow streaks, and close-range 3D whitewater relief.
fn computeFoam(waveNormal: vec3<f32>, distFromCamera: f32) -> f32 {
  let distFade = 1.0 - smoothstep(12000.0, 65000.0, distFromCamera);
  if (distFade <= 1.0e-4) {
    return 0.0;
  }
  let waveSlope = length(waveNormal.xy);
  let steepness = max(1.0 - abs(waveNormal.z), waveSlope * 0.88);
  let closeThresholdBoost = (1.0 - smoothstep(40.0, 450.0, distFromCamera)) * 0.032;
  let threshold = clamp(getFoamThreshold() * 0.44 + closeThresholdBoost, 0.13, 0.34);
  let rawCrest = smoothstep(threshold, threshold + 0.10, steepness);
  if (rawCrest <= 1.0e-4) {
    return 0.0;
  }
  let flowClock = select(tile.time, 0.0, tile.time > 1.0e9) * 0.35;
  let flowPhase0 = fract(flowClock);
  let flowPhase1 = fract(flowClock + 0.5);
  let flowBlend = abs(2.0 * flowPhase0 - 1.0);
  let adv0 = waveNormal.xy * (20.0 + 4.0 * flowPhase0);
  let adv1 = waveNormal.xy * (20.0 + 4.0 * flowPhase1) + vec2<f32>(1.57, -1.13);
  let lacePhase = vec4<f32>(
    adv0.x + adv0.y * 0.7,
    adv1.x + adv1.y * 0.7,
    adv0.x * 0.8 - adv0.y * 1.2 + 1.5707963,
    adv1.x * 0.8 - adv1.y * 1.2 + 1.5707963,
  );
  let laceTrig = sin(lacePhase);
  let laceMix = mix(laceTrig.x * laceTrig.z, laceTrig.y * laceTrig.w, flowBlend);
  let langmuirWindrow =
    0.76 + 0.24 * cos((waveNormal.x * 14.0 - waveNormal.y * 9.0) + sin(waveNormal.y * 11.0));
  let cellularLace = clamp((0.46 + 0.54 * laceMix) * langmuirWindrow, 0.16, 1.0);
  let closeReliefGate = 1.0 - smoothstep(25.0, 260.0, distFromCamera);
  let whitewaterRelief = 1.0 + 0.32 * closeReliefGate * clamp(laceMix, -0.5, 1.0);
  let seaLevelCrestFocus = mix(0.28, 1.0, 1.0 - smoothstep(350.0, 2200.0, distFromCamera));
  let crestShape = rawCrest * (0.45 + 0.55 * rawCrest);
  let foamFactor = crestShape * cellularLace * whitewaterRelief * seaLevelCrestFocus;
  return clamp(foamFactor * distFade * 0.92, 0.0, 0.92);
}
//>>else
// Compute foam factor: whitecaps appear where wave normals are steep
fn computeFoam(waveNormal: vec3<f32>, distFromCamera: f32) -> f32 {
  // Wave steepness as deviation from straight-up
  let steepness = 1.0 - abs(waveNormal.z);
  let threshold = getFoamThreshold();
  let foamFactor = smoothstep(threshold, threshold + 0.2, steepness);
  // Fade foam at distance (not visible far away)
  let distFade = 1.0 - smoothstep(50000.0, 200000.0, distFromCamera);
  return foamFactor * distFade * 0.7;
}

// Compute subsurface scattering approximation for ocean water.
// Light passing through waves creates a bright turquoise rim.
fn computeSubsurfaceScattering(
  viewDir: vec3<f32>,
  sunDir: vec3<f32>,
  normalEC: vec3<f32>,
) -> vec3<f32> {
  // Forward-scattering: light through waves toward viewer
  let VdotL = max(dot(viewDir, -sunDir), 0.0);
  let scatter = pow(VdotL, 4.0) * 0.15;
  // Bright turquoise subsurface color
  let sssColor = vec3<f32>(0.05, 0.25, 0.35);
  // Stronger at grazing angles where light passes through wave crests
  let rimFactor = 1.0 - max(dot(viewDir, normalEC), 0.0);
  return sssColor * scatter * rimFactor;
}
//>>endif

// Celestial reflection on the globe's water: the microfacet Sun glint and the
// moonglade.
//
// This is the same law the FFT ocean runs in `Ocean/OceanSurface.wgsl`,
// carried here so it reaches the water the globe draws by default rather than
// only the opt-in surface. The two shaders are separate modules and cannot
// share a function, so the bodies below are held identical to that file's by
// `celestial-water-globe-port.spec.mjs`, which normalises the one deliberate
// difference: this file already declares `PI`, so the constant is reused
// instead of a second copy under the celestial prefix.
//
// A light source of finite angular size cannot produce a specular lobe
// narrower than its own disc, however smooth the water is. Evaluating
// Cook-Torrance against the direction to the source alone collapses the lobe
// to a sub-pixel spike as the roughness falls, which reads as a flickering dot
// rather than a glitter path, so the microfacet roughness is given a floor
// derived from the source's angular radius.
//
// The floor is half the angular radius because the microfacet that reflects a
// given direction lies half way between the light and the view: a spread of
// theta across the light direction is a spread of theta/2 across the half
// vector. The energy renormalisation that usually accompanies this widening is
// deliberately omitted -- it compensates for shifting the light to a
// representative point on the source, which this evaluation does not do, and
// applying it anyway drives the smooth-water highlight to zero.
//
// Reference: Cook and Torrance 1982 for the microfacet reflectance model,
// Walter et al. 2007 for the GGX distribution and the Smith shadowing term,
// and Karis 2013 for the Schlick approximation of Smith-GGX and the
// spherical-light roughness widening.
//
// Fresnel reflectance of sea water at normal incidence, refractive index 1.333.
const CELESTIAL_WATER_F0: f32 = 0.02;
// Half-vector factor described above.
const CELESTIAL_DISC_WIDEN: f32 = 0.5;
// Roughness floor, and the growth of roughness with distance. The wave march
// resolves less of the slope the further the fragment is, and the unresolved
// slope is exactly what a microfacet roughness stands for, so the far band
// self-roughens into a wider, dimmer path while the near water keeps a tight
// sparkle. On this ocean the resolved-slope proxy is `waveIntensity`, the
// same 70 km to 1000 km quintic fade the Phong lobe is modulated by, which is
// 1 near the surface and 0 at orbit; the FFT twin uses its patch amplitude
// fade, which has the same sense.
const CELESTIAL_MIN_ROUGHNESS: f32 = 0.02;
const CELESTIAL_DISTANCE_ROUGHEN: f32 = 0.25;
// Warm white of the reflected solar disc, unchanged from the Phong highlight
// this replaces, so enabling the feature changes the shape of the glint and
// not its hue.
const CELESTIAL_SUN_TINT: vec3<f32> = vec3<f32>(1.0, 0.98, 0.9);
// Warm grey of the reflected lunar disc. Moonlight only looks blue-white
// because the dark-adapted eye loses colour, and a blue tint here would fight
// the water's own deep colour rather than sit on it.
const CELESTIAL_MOON_TINT: vec3<f32> = vec3<f32>(0.95, 0.93, 0.85);
// The Moon has to clear this much of the sky before its reflection is drawn.
// Sine of five degrees: below it the disc is refracted, extinguished and
// usually behind whatever is on the horizon, and a reflection there reads as
// a bug rather than as moonlight.
const CELESTIAL_MOON_RISE_SIN: f32 = 0.0871557;
// Half-width of the terminator's soft band, as the sine of the Sun's altitude.
// Sine of three degrees, which is a little wider than civil twilight, so the
// night terms arrive over a few minutes of sweep instead of switching on.
const CELESTIAL_NIGHT_BAND_SIN: f32 = 0.0523360;

// How much of the night has fallen at this point on the surface: 1 well after
// sunset, 0 well before it, ramped smoothly across the terminator.
//
// The altitude is measured against the surface's own geodetic up rather than
// against the wave normal. A wave facet tilts by tens of degrees, so gating on
// it would make the terminator flicker with the swell.
fn celestialNightGate(up: vec3<f32>, sunDir: vec3<f32>) -> f32 {
  let sunAltitude = dot(up, sunDir);
  return 1.0 - smoothstep(
    -CELESTIAL_NIGHT_BAND_SIN, CELESTIAL_NIGHT_BAND_SIN, sunAltitude);
}

// GGX/Trowbridge-Reitz normal distribution.
fn celestialDistributionGGX(nDotH: f32, alpha: f32) -> f32 {
  let a2 = alpha * alpha;
  let d = nDotH * nDotH * (a2 - 1.0) + 1.0;
  return a2 / max(PI * d * d, 1.0e-8);
}

// Schlick approximation of the Smith-GGX masking term, one direction.
fn celestialSmithG1(nDotX: f32, alpha: f32) -> f32 {
  let k = alpha * 0.5;
  return nDotX / max(nDotX * (1.0 - k) + k, 1.0e-6);
}

// Reflected radiance of a celestial disc of angular radius `sinAngularRadius`,
// per unit source radiance. Zero wherever the source or the eye is below the
// surface's own horizon, so the caller needs no separate visibility term.
fn celestialGlint(
  normal: vec3<f32>,
  viewDir: vec3<f32>,
  lightDir: vec3<f32>,
  roughness: f32,
  sinAngularRadius: f32,
) -> f32 {
  let nDotL = dot(normal, lightDir);
  let nDotV = dot(normal, viewDir);
  if (nDotL <= 0.0 || nDotV <= 0.0) {
    return 0.0;
  }
  let halfVector = normalize(lightDir + viewDir);
  let nDotH = max(dot(normal, halfVector), 0.0);
  let vDotH = max(dot(viewDir, halfVector), 0.0);
  let alpha = roughness * roughness;
  let alphaPrime = clamp(
    alpha + CELESTIAL_DISC_WIDEN * sinAngularRadius, alpha, 1.0);
  let d = celestialDistributionGGX(nDotH, alphaPrime);
  let f =
    CELESTIAL_WATER_F0 + (1.0 - CELESTIAL_WATER_F0) * pow(1.0 - vDotH, 5.0);
  let g =
    celestialSmithG1(nDotV, alphaPrime) * celestialSmithG1(nDotL, alphaPrime);
  // The cosine of the reflectance equation cancels the nDotL of the microfacet
  // denominator, leaving 4 * nDotV.
  return d * f * g / max(4.0 * nDotV, 1.0e-4);
}

// The whole celestial specular contribution for one water fragment: the solar
// disc while it is day here, the lunar disc while it is night, handed over
// across the terminator by complementary weights so neither is counted twice
// and no seam frame appears between them.
//
// `upEC` is the analytic ellipsoid surface normal the caller already holds,
// the same vector `computeEnhancedOcean` receives as `normalEC` and builds
// its ENU frame from, not the wave-perturbed `waterNormal` the two glints are
// evaluated against.
//
// The water mask is the only modulation carried over from the Phong lobe this
// replaces. The zoomed-out and near specular-intensity pair is deliberately
// not: those two numbers calibrate the Phong law's amplitude, and the
// microfacet lobe carries its own Fresnel and its own intensity dials
// (`celestialControl.z`, `celestialMoonControl.x`).
fn computeCelestialWaterSpecular(
  waterNormal: vec3<f32>,
  viewDir: vec3<f32>,
  sunDirEC: vec3<f32>,
  upEC: vec3<f32>,
  waveIntensity: f32,
  waterMaskValue: f32,
) -> vec3<f32> {
  let roughness = clamp(
    camera.celestialControl.y +
      (1.0 - waveIntensity) * CELESTIAL_DISTANCE_ROUGHEN,
    CELESTIAL_MIN_ROUGHNESS,
    1.0);
  let nightGate = celestialNightGate(upEC, sunDirEC);
  let dayGate = 1.0 - nightGate;

  let sunGlint = celestialGlint(
    waterNormal,
    viewDir,
    sunDirEC,
    roughness,
    camera.celestialControl.w);
  let sunContribution =
    CELESTIAL_SUN_TINT * sunGlint * camera.celestialControl.z * dayGate;

  // The moonglade. A zero moon direction carries itself to zero through both
  // terms, and the illuminated fraction closes the last of it as the Moon goes
  // new, so no branch is needed to suppress the term.
  let moonDir = camera.celestialMoonDirectionAndPhase.xyz;
  let moonRiseGate =
    smoothstep(0.0, CELESTIAL_MOON_RISE_SIN, dot(upEC, moonDir));
  let moonGlint = celestialGlint(
    waterNormal,
    viewDir,
    moonDir,
    roughness,
    camera.celestialMoonControl.y);
  let moonContribution =
    CELESTIAL_MOON_TINT * moonGlint * camera.celestialMoonControl.x *
    camera.celestialMoonDirectionAndPhase.w * moonRiseGate * nightGate;

  return (sunContribution + moonContribution) * waterMaskValue;
}

//>>ifdef ENHANCED_OCEAN
// Evaluates a multi-directional stochastic
// wave field with a separate phase for each surface direction:
//   .xy = 2D curl-like spatial domain warp in [-1, 1] that bends wave crests
//   .z  = Longuet-Higgins wave-group amplitude envelope in [0.32, 1.36]
//   .w  = Sub-harmonic macro-swell slope perturbation in [-1, 1]
fn evaluateStochasticWaveField(
  waveCoord: vec2<f32>,
  t: f32,
  crossPhase: vec2<f32>,
) -> vec4<f32> {
  let dir0 = waveCoord - 3.0 * crossPhase;
  let dir1 = waveCoord + 5.0 * crossPhase;
  let dir2 = waveCoord - 7.0 * crossPhase;
  let p0 = vec2<f32>(
    dir0.x + dir0.y,
    dir0.x - dir0.y,
  ) + vec2<f32>(t * 0.0071, -t * 0.0053);
  let p1 = vec2<f32>(
    dir1.x * 2.0 - dir1.y,
    dir1.x + dir1.y * 2.0,
  ) + vec2<f32>(t * -0.0063, t * 0.0089);
  let p2 = vec2<f32>(
    -dir2.x + dir2.y * 2.0,
    -dir2.x * 2.0 - dir2.y,
  ) + vec2<f32>(t * 0.0047, t * 0.0061);

  let f0 = abs(fract(vec4<f32>(p0, p1)) * 2.0 - 1.0);
  let q0 = f0 * f0 * (3.0 - 2.0 * f0) * 2.0 - 1.0;

  let warpedP2 = p2 + vec2<f32>(q0.x + q0.w, q0.y - q0.z) * 0.37;
  let p3 = vec2<f32>(
    warpedP2.x * 2.0 + warpedP2.y,
    warpedP2.x - warpedP2.y * 2.0,
  ) + vec2<f32>(0.29, 0.71);
  let f1 = abs(fract(vec4<f32>(warpedP2, p3)) * 2.0 - 1.0);
  let q1 = f1 * f1 * (3.0 - 2.0 * f1) * 2.0 - 1.0;

  let warpX = (q0.x * 0.52 + q0.z * 0.31 + q1.x * 0.17);
  let warpY = (q0.y * 0.52 + q0.w * 0.31 + q1.y * 0.17);
  let groupRaw = 0.5 + 0.28 * (q0.x * q0.w + q1.x) + 0.22 * (q0.y + q1.z);
  let groupEnvelope = mix(0.32, 1.36, clamp(groupRaw, 0.0, 1.0));
  let subHarmonicSwell = (q1.x * 0.46 + q1.z * 0.34 + (q0.x - q0.z) * 0.20) * groupEnvelope;
  return vec4<f32>(warpX, warpY, groupEnvelope, subHarmonicSwell);
}

const OCEAN_GROUP_REPEATS: f32 = 33396.0;

// The seabed lattice: 1000 cells around the equator, so one cell is about
// 40 km east by 20 km north there. The seabed layers of a dive read metres
// within the cell, so their features keep metric sizes and never repeat inside
// the detail fade; the only seam is on the cell lines.
const OCEAN_SEABED_REPEATS: f32 = 1000.0;

// Rotating the whole field just rotates the visible repeat. Give the three
// surface directions separate transverse phases from the coarser tile origin.
// Integer coefficients preserve the wrap at tile boundaries and the dateline.
// A smooth triangle bends the group centres between wraps without moving the
// texture gradients or the phase of the short waves.
fn evaluateOceanWaveGroup(groupCoord: vec2<f32>, euvLocal: vec2<f32>, t: f32) -> vec4<f32> {
  let region = camera.waterWaveGroupControl.zw + euvLocal * OCEAN_SEABED_REPEATS;
  let bendCoord = vec2<f32>(
    region.x * 5.0 + region.y * 2.0,
    region.y * 5.0 - region.x * 2.0,
  );
  let tri = abs(fract(bendCoord) * 2.0 - 1.0);
  let bend = (tri * tri * (3.0 - 2.0 * tri) - 0.5) * 0.30;
  let crossPhase = vec2<f32>(-region.y, region.x);
  return evaluateStochasticWaveField(groupCoord + bend, t, crossPhase);
}

//>>ifdef WATER_TOROIDAL_CLIPMAP
//>>else
// 1.0 when the hydrography texel at `coord` is classified as a river channel
// (type code 9 in the low nibble of G), else 0.0.
fn waterMaskTexelIsRiver(coord: vec2<i32>) -> f32 {
  let g = u32(textureLoad(waterMaskTexture, coord, 0).g * 255.0 + 0.5);
  return select(0.0, 1.0, (g & 15u) == 9u);
}
//>>endif

// (a / b)^2 of the rendered ellipsoid, from its inverse radii: the factor that
// turns a geocentric direction into one whose latitude is geodetic. 1 for a
// sphere, 1.00673949674 for WGS84.
fn ellipsoidGeodeticZScale() -> f32 {
  let ratio = camera.ellipsoidInverseRadiiZ / max(camera.ellipsoidInverseRadiiX, 1.0e-12);
  return ratio * ratio;
}

// Mean radius (2a + b) / 3 of the rendered ellipsoid, in metres.
fn ellipsoidMeanRadius() -> f32 {
  return (2.0 / max(camera.ellipsoidInverseRadiiX, 1.0e-12) +
    1.0 / max(camera.ellipsoidInverseRadiiZ, 1.0e-12)) / 3.0;
}

// Distance fade of the ocean-wave perturbation and the near-surface strength
// the perturbed normal is mixed in with. Returns (.x = wave intensity fade,
// .y = wave strength, already scaled by .x).
//
// Enhanced only. The default variant keeps the shipped inline law in
// `computeEnhancedOcean`'s `//>>else` arms, the law WebGL draws, matching
// GlobeFS.glsl L794+816,
//   waveIntensity = waveFade(70000, 1e6, positionToEyeECLength)
//                 = pow(1 - linearFade(70000, 1e6, dist), 5)
//   normalTangentSpace.xy *= waveIntensity
// A non-zero floor leaves a residual tilt at orbit, and the mip-averaged
// wave-normal bias then tilts the whole sun-glint lobe coherently - about
// 10 px limb-ward of WebGL at 25 Mm. The near-surface strength is set so the
// perturbed normal - and the specular sparkle and diffuse highlight riding on
// it - has a magnitude comparable to WebGL's: WebGL applies the full
// tangent-space wave normal near the surface (`waveIntensity` is about 1 below
// 70 km), so the animated Phong glint churns visibly. A near value around 0.25
// would mix only about 24% toward the wave normal, leaving the ocean roughly
// 4x flatter and its animation nearly imperceptible. The far value and the
// fade, which reaches 0 at orbit, set the orbit sun-glint parity and are
// independent of this.
//
// This function is the shorter 24-68 km stochastic-wave law. It has no GLSL
// twin and must not reach the default path.
fn oceanWaveFade(eyeDistance: f32, distance: f32) -> vec2<f32> {
  let fadeLin = clamp((eyeDistance - 24000.0) / (68000.0 - 24000.0), 0.0, 1.0);
  let fade1 = 1.0 - fadeLin;
  let fade2 = fade1 * fade1;
  let intensity = fade2 * fade2 * fade1;
  let strength = mix(0.85, 0.05, smoothstep(10000.0, 65000.0, distance)) * intensity;
  return vec2<f32>(intensity, strength);
}

// Wave marching is skipped where the wave fade is at or below this: the
// enhanced ocean skips the invisible tail. The default variant has no skip,
// because the default globe has always run the march at every distance and
// the near-zero strength it then applies is part of the law WebGL draws.
fn oceanWaveSkipFloor() -> f32 {
  return 1.0e-5;
}

fn isEnhancedOceanDryLandFastExit(
  rawWaterMask: f32,
  wideBoundaryMask: f32,
  isFragRiver: bool,
  safeFragHeight: f32,
  eyeWaterAlt: f32,
  distance: f32,
  baseColor: vec3<f32>,
) -> bool {
  if (rawWaterMask > 1.0e-4 || wideBoundaryMask > 1.0e-4 || isFragRiver || eyeWaterAlt <= 0.15) {
    return false;
  }
  if (distance >= 120000.0) {
    return true;
  }
  let redDominantDry =
    max(baseColor.z, baseColor.y * 0.95) <= baseColor.x * 0.96 &&
    baseColor.y <= baseColor.x * 1.16 &&
    baseColor.z <= baseColor.x * 1.14;
  let uplandNonRiver =
    safeFragHeight >= 36.0 &&
    (baseColor.y <= baseColor.x * 1.16 || baseColor.z <= baseColor.x * 1.14);
  return redDominantDry || uplandNonRiver;
}

fn evaluateGlobeWaveNyquistWeight(cyclesPerPixel: f32) -> f32 {
  return 1.0 - smoothstep(0.22, 0.48, max(cyclesPerPixel, 0.0));
}

fn evaluateOrbitalWindMesoStreak(
  sphereNormalMC: vec3<f32>,
  sinLat: f32,
  windEast: f32,
  windNorth: f32,
  euvFootNorm: f32,
) -> f32 {
  let wStreakCoarse = evaluateGlobeWaveNyquistWeight(euvFootNorm * 380.0);
  if (wStreakCoarse <= 1.0e-3) {
    return 0.5;
  }
  let lonRad = atan2(sphereNormalMC.y, sphereNormalMC.x);
  let latRad = asin(sinLat);
  let mesoCoord = vec2<f32>(lonRad * cos(latRad), latRad);
  let mesoWarp = vec2<f32>(
    sin(mesoCoord.y * 140.0 + cos(mesoCoord.x * 110.0)),
    cos(mesoCoord.x * 130.0 - sin(mesoCoord.y * 120.0))
  );
  let mw = mesoCoord + mesoWarp * 0.0035;
  let coarseTerm =
    0.30 *
    wStreakCoarse *
    sin(mw.x * 380.0 * windEast + mw.y * 380.0 * windNorth + 0.7 * cos(mw.x * 240.0 - mw.y * 190.0));
  let wStreakFine = evaluateGlobeWaveNyquistWeight(euvFootNorm * 920.0);
  if (wStreakFine <= 1.0e-3) {
    return 0.5 + coarseTerm;
  }
  let fineTerm =
    0.20 *
    wStreakFine *
    cos(mw.x * 920.0 * windNorth - mw.y * 920.0 * windEast + 0.6 * sin(mw.x * 610.0 + mw.y * 540.0));
  return 0.5 + coarseTerm + fineTerm;
}

//>>endif
//>>ifdef ENHANCED_OCEAN
//>>else
//>>ifdef WATER_PROVIDER_PARITY
// water-parity-r5 begin classic-wave-helper
// The classic ocean waves of GlobeFS.glsl `computeWaterColor`, for the opt-in
// WATER_PROVIDER_PARITY variant (water round 6, seat ruling R-2026-10-23-S8):
// a globe fed by a water classification provider draws the waves a WebGL globe
// draws, while the default variant keeps the shipped march. Two layers of
// `czm_getWaterNoise` (Builtin/Functions/getWaterNoise.glsl, angle 0) over the
// fragment's ellipsoid texture coordinates, blended by eye distance, each faded
// by the shared footprint weight keyed on the coarsest tap divisor, then scaled
// by `waveFade(70000, 1e6)`. Every constant is GlobeFS.glsl's. The taps read
// the texture the way the GLSL taps do (`classicWaterNoiseTap`, water round 7).
// The enhanced variant keeps the physical-wavelength march
// (`sampleOceanWaveNormals`).
const CLASSIC_OCEAN_FREQUENCY_LOW: f32 = 825000.0;
const CLASSIC_OCEAN_SPEED_LOW: f32 = 0.004;
const CLASSIC_OCEAN_ONE_OVER_AMPLITUDE_LOW: f32 = 0.5;
const CLASSIC_OCEAN_FREQUENCY_HIGH: f32 = 125000.0;
const CLASSIC_OCEAN_SPEED_HIGH: f32 = 0.008;
const CLASSIC_OCEAN_ONE_OVER_AMPLITUDE_HIGH: f32 = 0.5;
const CLASSIC_OCEAN_GETWATERNOISE_DIVISOR: f32 = 940.0;
// GlobeFS.glsl `oceanWaveNominalFramesPerSecond`: the two speeds are per frame
// of a nominal 60 Hz clock, and the clock is scene seconds.
const CLASSIC_OCEAN_FRAMES_PER_SECOND: f32 = 60.0;

// One `czm_getWaterNoise` tap as WebGL reads it. GlobeFS.glsl samples
// `u_oceanNormalMap`, which Globe.js builds as `new Texture({ context, source })`:
// no mip chain and the default Sampler (CLAMP_TO_EDGE, LINEAR, maxAnisotropy 1),
// so every tap is a bilinear read of level 0, clamped at the edge. The WebGPU
// copy carries a full mip chain and the shared repeat sampler with
// maxAnisotropy 8 that the enhanced march needs, and a derivative-driven tap
// read a blurred mip level instead: the per-pixel wave-noise difference the
// coast-50km parity cell measured (water round 7, FND-2). Level 0 with the
// coordinate held half a texel inside the edge is CLAMP_TO_EDGE at level 0.
fn classicWaterNoiseTap(uv: vec2<f32>) -> vec4<f32> {
//>>ifdef WATER_TOROIDAL_CLIPMAP
  let n = toroidalProceduralWaveNormal(uv, vec2<f32>(0.01), vec2<f32>(0.01));
  return vec4<f32>(n * 0.5 + 0.5, 1.0);
//>>else
  let halfTexel = vec2<f32>(0.5) / vec2<f32>(textureDimensions(oceanNormalMap, 0));
  let clamped = clamp(uv, halfTexel, vec2<f32>(1.0) - halfTexel);
  return textureSampleLevel(oceanNormalMap, oceanNormalSampler, clamped, 0.0);
//>>endif
}

fn classicWaterNoise(uv: vec2<f32>, time: f32) -> vec4<f32> {
  let d2 = vec2<f32>(897.0, 983.0);
  let d3 = vec2<f32>(991.0, 877.0);
  let uv0 = fract(uv / 103.0 + time * vec2<f32>(1.0 / 17.0, 0.0));
  let uv1 = fract(uv / 107.0 + time * vec2<f32>(-1.0 / 29.0, 0.0) + vec2<f32>(0.23));
  let uv2 = fract(uv / d2 + time * vec2<f32>(1.0 / 101.0, 1.0 / 59.0) + vec2<f32>(0.51));
  let uv3 = fract(uv / d3 + time * vec2<f32>(-1.0 / 109.0, -1.0 / 57.0) + vec2<f32>(0.71));
  let noise =
    classicWaterNoiseTap(uv0) +
    classicWaterNoiseTap(uv1) +
    classicWaterNoiseTap(uv2) +
    classicWaterNoiseTap(uv3);
  return ((noise / 4.0) - 0.5) * 2.0;
}

// One screen step of the flipped coordinates (.xy) and of `normalMC.z` (.z),
// given the step `dE` of the ellipsoid coordinates, by the chain rule through
// the unit normal: d(longitude) = 2 pi dE.x, d(latitude) = pi dE.y. GLSL takes
// dFdx of the blended coordinates; WGSL cannot here (non-uniform flow), and
// the ellipsoid step alone is about 1 / cos(latitude) too large for the
// flipped coordinates the pole cap samples (5.8x at 80 degrees).
fn classicFlippedTcStep(normalMC: vec3<f32>, dE: vec2<f32>) -> vec3<f32> {
  let cosLatitude = max(length(vec2<f32>(normalMC.x, normalMC.y)), 1.0e-6);
  let dLongitude = dE.x * 6.28318530718;
  let dLatitude = dE.y * 3.14159265359;
  let dNormal = vec3<f32>(
    -normalMC.y * dLongitude - normalMC.z * normalMC.x / cosLatitude * dLatitude,
    normalMC.x * dLongitude - normalMC.z * normalMC.y / cosLatitude * dLatitude,
    cosLatitude * dLatitude,
  );
  let dFlippedX = (normalMC.z * dNormal.y - normalMC.y * dNormal.z) /
    max(normalMC.y * normalMC.y + normalMC.z * normalMC.z, 1.0e-12) * 0.15915494309;
  let dFlippedY = dNormal.x / sqrt(max(1.0 - normalMC.x * normalMC.x, 1.0e-12)) * 0.31830988618;
  return vec3<f32>(dFlippedX, dFlippedY, dNormal.z);
}

fn classicOceanWaveNormal(
  positionMC: vec3<f32>,
  ellipsoidTcDx: vec2<f32>,
  ellipsoidTcDy: vec2<f32>,
  eyeDistance: f32,
  waveSeconds: f32,
) -> vec3<f32> {
  // czm_geodeticSurfaceNormal(v_positionMC, vec3(0), vec3(1)) and the two
  // czm_ellipsoidTextureCoordinates GlobeFS.glsl blends near the pole.
  let normalMC = normalize(positionMC);
  let ellipsoidTc = vec2<f32>(
    atan2(normalMC.y, normalMC.x) * 0.15915494309 + 0.5,
    asin(clamp(normalMC.z, -1.0, 1.0)) * 0.31830988618 + 0.5,
  );
  let flippedTc = vec2<f32>(
    atan2(normalMC.y, normalMC.z) * 0.15915494309 + 0.5,
    asin(clamp(normalMC.x, -1.0, 1.0)) * 0.31830988618 + 0.5,
  );
  let poleBlend = camera.morphTime * smoothstep(0.9, 0.95, normalMC.z);
  let tc = mix(ellipsoidTc, flippedTc, poleBlend);
  // dFdx(mix(E, F, w)) = mix(dE, dF, w) + (F - E) dw, with dw the slope of
  // the smoothstep times the step of normalMC.z.
  let blendRamp = clamp((normalMC.z - 0.9) / 0.05, 0.0, 1.0);
  let poleBlendSlope = camera.morphTime * 6.0 * blendRamp * (1.0 - blendRamp) / 0.05;
  let flippedStepX = classicFlippedTcStep(normalMC, ellipsoidTcDx);
  let flippedStepY = classicFlippedTcStep(normalMC, ellipsoidTcDy);
  let tcDx = mix(ellipsoidTcDx, vec2<f32>(flippedStepX.x, flippedStepX.y), poleBlend) +
    (flippedTc - ellipsoidTc) * (poleBlendSlope * flippedStepX.z);
  let tcDy = mix(ellipsoidTcDy, vec2<f32>(flippedStepY.x, flippedStepY.y), poleBlend) +
    (flippedTc - ellipsoidTc) * (poleBlendSlope * flippedStepY.z);
  let waveIntensity = pow(1.0 - clamp((eyeDistance - 70000.0) / (1000000.0 - 70000.0), 0.0, 1.0), 5.0);
  let uvFootprint = max(length(tcDx), length(tcDy));
  let highLodWeight = oceanOctaveLodWeight(
    CLASSIC_OCEAN_FREQUENCY_HIGH / CLASSIC_OCEAN_GETWATERNOISE_DIVISOR * uvFootprint,
  );
  let lowLodWeight = oceanOctaveLodWeight(
    CLASSIC_OCEAN_FREQUENCY_LOW / CLASSIC_OCEAN_GETWATERNOISE_DIVISOR * uvFootprint,
  );
  let highAltitudeFade = clamp(eyeDistance / 60000.0, 0.0, 1.0);
  let lowAltitudeFade = 1.0 - clamp((eyeDistance - 20000.0) / (60000.0 - 20000.0), 0.0, 1.0);
  if (highAltitudeFade * highLodWeight + lowAltitudeFade * lowLodWeight < OCEAN_WAVE_MARCH_CUTOFF) {
    return vec3<f32>(0.0, 0.0, 1.0);
  }
  let waveClockFrames = waveSeconds * CLASSIC_OCEAN_FRAMES_PER_SECOND;
  let noiseHigh = classicWaterNoise(
    tc * CLASSIC_OCEAN_FREQUENCY_HIGH,
    waveClockFrames * CLASSIC_OCEAN_SPEED_HIGH,
  );
  let noiseLow = classicWaterNoise(
    tc * CLASSIC_OCEAN_FREQUENCY_LOW,
    waveClockFrames * CLASSIC_OCEAN_SPEED_LOW,
  );
  let high = vec3<f32>(noiseHigh.xy * highLodWeight, noiseHigh.z * CLASSIC_OCEAN_ONE_OVER_AMPLITUDE_HIGH);
  let low = vec3<f32>(noiseLow.xy * lowLodWeight, noiseLow.z * CLASSIC_OCEAN_ONE_OVER_AMPLITUDE_LOW);
  let blended = normalize(highAltitudeFade * high + lowAltitudeFade * low);
  return normalize(vec3<f32>(blended.x * waveIntensity, blended.y * waveIntensity, blended.z));
}
// water-parity-r5 end classic-wave-helper
//>>endif
//>>endif
// Full enhanced ocean rendering pipeline, following WebGL
// `computeWaterColor` semantics: `color = imageryColor + diffuseHighlight +
// ... + specular`, so imagery is preserved and highlights are added to it.
// Replacing imagery with a deep-color blend such as
// `mix(baseColor * darkening, deepColor, 0.6)` instead dims aerial ocean
// imagery by roughly 5× at every ocean fragment.
//
// The path is:
//   1. Sample wave normals, only at low altitude with ocean waves enabled
//   2. Compute diffuse and specular highlights from the active scene light
//   3. Add the highlights to the imagery base color, without replacing it
//   4. Smooth the coast transition by water-mask alpha
//
// At orbit, with no waves or no lighting, the contribution is essentially
// nothing, matching WebGL at its default settings.
fn computeEnhancedOcean(
  baseColor: vec3<f32>,
  positionEC: vec3<f32>,
  positionMC: vec3<f32>,
  normalEC: vec3<f32>,
  sunDirEC: vec3<f32>,
  uv: vec2<f32>,
  // Derivatives of `uv` (= geoUV), hoisted to fragment entry, for the
  // wave-march pixel-footprint octave LOD. `fwidth` is illegal at this call
  // site, downstream of the non-uniform coast discard, so they are threaded in
  // from uniform control flow, matching the water-mask antialiasing pattern.
  uvDx: vec2<f32>,
  uvDy: vec2<f32>,
  waterMaskValue: f32,
  lightingFade: f32,
  distance: f32,
//>>ifdef ENHANCED_OCEAN
  bedHeight: f32,
//>>endif
) -> vec3<f32> {
  let viewDir = normalize(-positionEC);

  // Perturbed normal from multi-octave wave normals. `waveN` is the sampled
  // tangent-space normal; its .z component — `tsPerturbationRatio` in WebGL's
  // nomenclature — is needed for the nonDiffuseHighlight below, so it is
  // captured outside the gate as well.
  //
  // `waveN` is rotated from tangent space to eye space through the ENU matrix,
  // matching WebGL's `normalEC_water = enuToEye * normalTangentSpace` at
  // GlobeFS.glsl::computeWaterColor L814. Folding it in as
  // `normalize(normalEC + waveN * waveStrength)` mixes a tangent-space vector
  // into an eye-space one without rotating it, which anchors the waves to
  // camera orientation rather than the surface and shows as a moving mesh
  // pattern when the camera orbits a coastline.
  var waterNormal = normalEC;
//>>ifdef ENHANCED_OCEAN
  var waveTangentSlope = vec2<f32>(0.0, 0.0);
//>>endif
  var foamFactor: f32 = 0.0;
  var tsPerturbationRatio: f32 = 1.0; // 1.0 = flat, 0.0 = vertical wave
//>>ifdef WATER_TOROIDAL_CLIPMAP
  let showOceanWaves = tile.flags.z > 0.5 || toroidalClipmap.clipmapControl.x > 0.75;
//>>else
  let showOceanWaves = tile.flags.z > 0.5;
//>>endif
//>>ifdef ENHANCED_OCEAN
  // Under any debug sentinel, where tile.time is hijacked past 1e9, the wave
  // clock freezes at 0 so A/B bypass captures share one wave phase instead of
  // inheriting the sentinel value. Production, at tile.time below 1e6,
  // selects the real clock.
  let t = select(tile.time, 0.0, tile.time > 1.0e9);
  let positionToEyeECLength = length(positionEC);
  let waveFade = oceanWaveFade(positionToEyeECLength, distance);
  let waveIntensityFade = waveFade.x;
  let enuToEye = eastNorthUpToEyeCoordinates(positionMC, normalEC);
  let spanNorm = tile.oceanWavePhaseB.zw;
  let euvLocal = uv * spanNorm;
  let euvDx = uvDx * spanNorm;
  let euvDy = uvDy * spanNorm;
  let euvFootNorm = max(length(euvDx), length(euvDy));
  var waveN = vec3<f32>(0.0, 0.0, 1.0);

  if (showOceanWaves && waveIntensityFade > oceanWaveSkipFloor()) {
    // Relative-to-eye decomposed ellipsoid wave UV. The f64-computed per-tile,
    // per-octave phase offsets and the normalized tile span come from the tile
    // uniform buffer, packed to keep every f32 quantity small. The shader
    // reconstructs only tile-local quantities: euvLocal = geoUV × spanNorm, the
    // small tile-relative ellipsoid UV, and its per-pixel derivatives
    // euvD = spanNorm × geoUV-derivative, which are seam-free because they
    // avoid the f32 east-west cancellation. The packer takes the span from the
    // tile's geodetic rectangle in every scene mode, so 2D and Columbus View
    // reconstruct the same coordinates as 3D.
    waveN = sampleOceanWaveNormals(
      euvLocal, euvDx, euvDy,
      tile.oceanWavePhaseA.xy, tile.oceanWavePhaseA.zw, tile.oceanWavePhaseB.xy,
      t,
    );
    waveTangentSlope = waveN.xy;
    let waveStrength = waveFade.y;
    // ENU.up is normalEC, so `enuToEye * (0,0,1) = normalEC`: a flat wave
    // normal of (0, 0, 1) leaves `waterNormal` equal to `normalEC` and
    // perturbs nothing. Non-zero waveN.xy tilts the normal around the local
    // east/north tangent frame.
    let waveNormalEC = enuToEye * waveN;
    waterNormal = normalize(mix(normalEC, waveNormalEC, waveStrength));
    foamFactor = computeFoam(waveN, distance) * waterMaskValue;
    // The daytime ocean brightness fix (the default arm below carries its
    // label): `tsPerturbationRatio` MUST come from the
    // DISTANCE-FADED tangent-space wave normal, matching WebGL GlobeFS.glsl
    // L818-819: `normalTangentSpace.xy *= waveIntensity; normalize(...)` before
    // `tsPerturbationRatio = normalTangentSpace.z` (L835). As the camera pulls
    // away, `waveIntensityFade → 0`, so the faded normal → (0,0,1) and the
    // ratio → 1 → `(1 - tsPerturbationRatio) → 0`, killing `nonDiffuseHighlight`
    // at mid/orbit range exactly as WebGL does. The PRE-FIX code used the RAW
    // `waveN.z` (never faded), so the ratio stayed < 1 at orbit and the
    // low-light `nonDiffuseHighlight` (peaks as NdotL→0, i.e. the night side)
    // blew the ocean out to saturated cyan once the highlight taper was
    // corrected. Byte-identical to the raw `waveN.z` at close zoom where
    // `waveIntensityFade ≈ 1`.
    let tsFadedNormal = normalize(vec3<f32>(waveTangentSlope * waveIntensityFade, waveN.z));
    tsPerturbationRatio = tsFadedNormal.z;
  }
//>>else
//>>ifdef WATER_PROVIDER_PARITY
  // water-parity-r5 begin classic-waves
  // The opt-in WATER_PROVIDER_PARITY variant draws the waves GlobeFS.glsl
  // `computeWaterColor` draws (water round 6): `classicOceanWaveNormal` is
  // that function's two `czm_getWaterNoise` layers, and the eye-space normal
  // and the perturbation ratio are taken from it exactly as WebGL takes them
  // (`normalEC = enuToEye * normalTangentSpace`,
  // `tsPerturbationRatio = normalTangentSpace.z`). The default variant keeps
  // the physical-wavelength march (the `//>>else` arm below).
  if (showOceanWaves) {
    // GlobeFS.glsl's clock: the unwrapped scene seconds
    // (`camera.oceanWaveSeconds`, WebGL's `u_oceanWaveSeconds`). `tile.time`
    // wraps every 1777.8 s, a period the czm_getWaterNoise tap rates are not
    // commensurate with, so a wrapped clock pops the whole sea at each wrap.
    // Under any debug sentinel, where tile.time is hijacked past 1e9, the
    // clock freezes at 0 so A/B bypass captures share one wave phase.
    let waveSeconds = select(camera.oceanWaveSeconds, 0.0, tile.time > 1.0e9);
    // The derivatives of the ellipsoid texture coordinates are the tile-UV
    // derivatives scaled by the tile's normalized span, taken in uniform
    // control flow by the caller; `classicOceanWaveNormal` carries them
    // through the pole-cap flip.
    let spanNorm = tile.oceanWavePhaseB.zw;
    let normalTangentSpace = classicOceanWaveNormal(
      positionMC,
      uvDx * spanNorm,
      uvDy * spanNorm,
      length(positionEC),
      waveSeconds,
    );
    let enuToEye = eastNorthUpToEyeCoordinates(positionMC, normalEC);
    waterNormal = enuToEye * normalTangentSpace;
    foamFactor = computeFoam(normalTangentSpace, distance);
    tsPerturbationRatio = normalTangentSpace.z;
  }
  // water-parity-r5 end classic-waves
//>>else
  if (showOceanWaves) {
    // Under any debug sentinel, where tile.time is hijacked past 1e9, the wave
    // clock freezes at 0 so A/B bypass captures share one wave phase instead of
    // inheriting the sentinel value. Production, at tile.time below 1e6,
    // selects the real clock.
    let t = select(tile.time, 0.0, tile.time > 1.0e9);
    // Relative-to-eye decomposed ellipsoid wave UV. The f64-computed per-tile,
    // per-octave phase offsets and the normalized tile span come from the tile
    // uniform buffer, packed to keep every f32 quantity small. The shader
    // reconstructs only tile-local quantities: euvLocal = geoUV × spanNorm, the
    // small tile-relative ellipsoid UV, and its per-pixel derivatives
    // euvD = spanNorm × geoUV-derivative, which are seam-free because they
    // avoid the f32 east-west cancellation. Planar 2D and Columbus View modes
    // pack a projected-metres span, so euvD blows up, the footprint fade
    // collapses every octave, and the ocean renders flat.
    let spanNorm = tile.oceanWavePhaseB.zw;
    let euvLocal = uv * spanNorm;
    let euvDx = uvDx * spanNorm;
    let euvDy = uvDy * spanNorm;
    let waveN = sampleOceanWaveNormals(
      euvLocal, euvDx, euvDy,
      tile.oceanWavePhaseA.xy, tile.oceanWavePhaseA.zw, tile.oceanWavePhaseB.xy,
      t,
    );
    // Fades the wave perturbation to exactly zero far from the surface,
    // matching WebGL GlobeFS.glsl L794+816:
    //   waveIntensity = waveFade(70000, 1e6, positionToEyeECLength)
    //                 = pow(1 - linearFade(70000, 1e6, dist), 5)
    //   normalTangentSpace.xy *= waveIntensity
    // A non-zero floor leaves a residual tilt at orbit, and the mip-averaged
    // wave-normal bias then tilts the whole sun-glint lobe coherently — about
    // 10 px limb-ward of WebGL at 25 Mm.
    let waveFadeLin = clamp(
      (length(positionEC) - 70000.0) / (1000000.0 - 70000.0),
      0.0,
      1.0,
    );
    let waveIntensityFade = pow(1.0 - waveFadeLin, 5.0);
    // The near-surface wave-normal strength is set so the perturbed normal —
    // and the specular sparkle and diffuse highlight riding on it — has a
    // magnitude comparable to WebGL's. WebGL's computeWaterColor applies the
    // full tangent-space wave normal near the surface (GlobeFS.glsl L818,
    // `normalTangentSpace.xy *= waveIntensity` with `waveIntensity ≈ 1` below
    // roughly 70 km), so the animated Phong glint churns visibly. A near value
    // around 0.25 mixes only about 24% toward the wave normal, leaving the
    // ocean roughly 4× flatter and its frame-driven animation nearly
    // imperceptible. The far value and `waveIntensityFade`, which reaches 0 at
    // orbit, set the orbit sun-glint parity and are independent of this.
    let waveStrength = mix(0.85, 0.05, smoothstep(10000.0, 500000.0, distance)) *
      waveIntensityFade;
    let enuToEye = eastNorthUpToEyeCoordinates(positionMC, normalEC);
    // ENU.up is normalEC, so `enuToEye * (0,0,1) = normalEC`: a flat wave
    // normal of (0, 0, 1) leaves `waterNormal` equal to `normalEC` and
    // perturbs nothing. Non-zero waveN.xy tilts the normal around the local
    // east/north tangent frame.
    let waveNormalEC = enuToEye * waveN;
    waterNormal = normalize(mix(normalEC, waveNormalEC, waveStrength));
    foamFactor = computeFoam(waveN, distance);
    // Q10-DAYTIME-OCEAN-BRIGHTNESS — `tsPerturbationRatio` MUST come from the
    // DISTANCE-FADED tangent-space wave normal, matching WebGL GlobeFS.glsl
    // L818-819: `normalTangentSpace.xy *= waveIntensity; normalize(...)` before
    // `tsPerturbationRatio = normalTangentSpace.z` (L835). As the camera pulls
    // away, `waveIntensityFade → 0`, so the faded normal → (0,0,1) and the
    // ratio → 1 → `(1 - tsPerturbationRatio) → 0`, killing `nonDiffuseHighlight`
    // at mid/orbit range exactly as WebGL does. The PRE-FIX code used the RAW
    // `waveN.z` (never faded), so the ratio stayed < 1 at orbit and the
    // low-light `nonDiffuseHighlight` (peaks as NdotL→0, i.e. the night side)
    // blew the ocean out to saturated cyan once the highlight taper was
    // corrected. Byte-identical to the raw `waveN.z` at close zoom where
    // `waveIntensityFade ≈ 1`.
    let tsFadedNormal = normalize(vec3<f32>(waveN.xy * waveIntensityFade, waveN.z));
    tsPerturbationRatio = tsFadedNormal.z;
  }
//>>endif
//>>endif

//>>ifdef ENHANCED_OCEAN
  let sphereDir = normalize(positionMC * vec3<f32>(1.0, 1.0, ellipsoidGeodeticZScale()));
  let mesoLat = asin(clamp(sphereDir.z, -1.0, 1.0));
  let mesoLon = atan2(sphereDir.y, sphereDir.x);
  let lonLatDeg2D = vec2<f32>(mesoLon * 57.2957795, mesoLat * 57.2957795);
//>>ifdef WATER_TOROIDAL_CLIPMAP
  var clipHydro = g_toroidalClipSample;
  if (!g_toroidalClipValid) {
    clipHydro = sampleToroidalClipmap5Ring(vec2<f32>(mesoLon, mesoLat));
  }
  let hasHydroRgba = clipHydro.covered && clipHydro.waterTypeCode > 0u;
  let hydroTypeCode: u32 = select(clipHydro.waterTypeCode, 0u, clipHydro.waterTypeCode == 1u);
  let hydroUpperNibble: u32 = u32(clamp(clipHydro.depthMeters / 12.0, 0.0, 15.0));
  let wmMetaBilinear = vec4<f32>(
    clipHydro.hydro.r,
    clipHydro.hydro.g,
    sqrt(clamp(clipHydro.depthMeters / 11000.0, 0.0, 1.0)),
    clamp((1.0 - clipHydro.hydro.a) * 0.96 + 0.01, 0.01, 0.97),
  );
  let wmLoaded = vec4<f32>(clipHydro.hydro.r, clipHydro.hydro.g, clipHydro.hydro.b, 0.5);
//>>else
  let wmHydroTS = tile.waterMaskTranslationAndScale;
  let wmHydroUVUnflipped = uv * wmHydroTS.zw + wmHydroTS.xy;
  let wmHydroUV = vec2<f32>(wmHydroUVUnflipped.x, 1.0 - wmHydroUVUnflipped.y);
  let wmMetaBilinear = textureSampleLevel(waterMaskTexture, waterMaskSampler, wmHydroUV, 0.0);
  let hasHydroRgba = wmMetaBilinear.a < 0.99;
  var packedHydroG: u32 = 0u;
  var wmLoaded = vec4<f32>(0.0);
  if (hasHydroRgba) {
    let wmTexDim = textureDimensions(waterMaskTexture, 0);
    let wmTexCoord = clamp(
      vec2<i32>(wmHydroUV * vec2<f32>(wmTexDim)),
      vec2<i32>(0),
      vec2<i32>(wmTexDim) - vec2<i32>(1),
    );
    wmLoaded = textureLoad(waterMaskTexture, wmTexCoord, 0);
    packedHydroG = u32(wmLoaded.g * 255.0 + 0.5);
  }
  let hydroTypeCode = packedHydroG & 15u;
  let hydroUpperNibble = (packedHydroG >> 4u) & 15u;
//>>endif
  let isHydroRiver = hasHydroRgba && hydroTypeCode == 9u;
  let isHydroLake = hasHydroRgba && hydroTypeCode >= 1u && hydroTypeCode <= 7u;
  let worldRep1 = tile.oceanWavePhaseA.xy + euvLocal * OCEAN_OCTAVE_REPEATS_1;
  let worldRep2 = tile.oceanWavePhaseA.zw + euvLocal * OCEAN_OCTAVE_REPEATS_2;
  let worldRep3 = tile.oceanWavePhaseB.xy + euvLocal * OCEAN_OCTAVE_REPEATS_3;
  let worldGroupRep = camera.waterWaveGroupControl.xy + euvLocal * OCEAN_GROUP_REPEATS;
  let hydroFlowActive = hydroFlowBuffer.header0.x > 0.5;
  var hydroFlow = vec4<f32>(0.0);
  var hydroCosLatInv: f32 = 1.0;
  var oceanCurrentShift = vec2<f32>(0.0);
  if (hydroFlowActive) {
    hydroFlow = sampleHydroFlowClipmap(vec2<f32>(mesoLon, mesoLat));
    hydroCosLatInv = 1.0 / max(cos(mesoLat), 0.2);
    oceanCurrentShift =
      vec2<f32>(hydroFlow.x * hydroCosLatInv, hydroFlow.y) *
      (hydroFlowBuffer.header3.y * 0.018);
  }

  if (showOceanWaves && waveIntensityFade > 1.0e-5) {
    let rotLenDx = length(euvDx);
    let rotLenDy = length(euvDy);
    let rotMinRaw = min(rotLenDx, rotLenDy);
    let rotMaxRaw = max(rotLenDx, rotLenDy);
    let rotUvDet = abs(euvDx.x * euvDy.y - euvDx.y * euvDy.x);
    let safeRotMin = select(
      rotMinRaw,
      rotMaxRaw,
      rotMinRaw < rotMaxRaw * 0.02 || rotUvDet < rotMaxRaw * rotMaxRaw * 0.002,
    );
    let footMinRot = max(safeRotMin, rotMaxRaw / OCEAN_SAMPLER_MAX_ANISO);
    // Sub-harmonic (~240 m) and macro-swell (~537 m) octaves remain resolvable
    // at medium and high zoom-out altitudes after the 15 m and 50 m chop fade,
    // breaking up the 150 m base normal-map grid on the integer-periodic ~1.2 km
    // wave-group lattice with stochastic domain warping and Longuet-Higgins
    // wave-group modulation.
    let scaleA: f32 = 1.6180340;
    let scaleB: f32 = 2.4142136;
    let subScaleA: f32 = 1.0 / scaleA;
    let subScaleB: f32 = 0.2763932;
    let subHarmonicDistFade = 1.0 - smoothstep(20000.0, 52000.0, distance);
    let wRot1 = select(
      OCEAN_OCTAVE_WEIGHT_1 *
        oceanOctaveLodWeight(OCEAN_OCTAVE_REPEATS_1 * subScaleA * footMinRot) *
        subHarmonicDistFade,
      0.0,
      isHydroRiver,
    );
    let wRot2 = select(
      OCEAN_OCTAVE_WEIGHT_1 *
        oceanOctaveLodWeight(OCEAN_OCTAVE_REPEATS_1 * subScaleB * footMinRot) *
        subHarmonicDistFade,
      0.0,
      isHydroRiver,
    );
    if (wRot1 + wRot2 > OCEAN_WAVE_MARCH_CUTOFF) {
      let stochasticWave = evaluateOceanWaveGroup(worldGroupRep, euvLocal, t);
      let domainWarp = stochasticWave.xy;
      let groupEnvelope = stochasticWave.z;
      let gGroupX = euvDx * OCEAN_GROUP_REPEATS;
      let gGroupY = euvDy * OCEAN_GROUP_REPEATS;
      let cA: f32 = 0.6000000;
      let sA: f32 = 0.8000000;
      let rotAx = worldGroupRep.x * 3.0 - worldGroupRep.y * 4.0;
      let rotAy = worldGroupRep.x * 4.0 + worldGroupRep.y * 3.0;
      let coordRotA =
        vec2<f32>(rotAx, rotAy) +
        domainWarp * 0.42 +
        fract(t * (vec2<f32>(-0.019, 0.023) - oceanCurrentShift));
      let gradAx = vec2<f32>(gGroupX.x * 3.0 - gGroupX.y * 4.0, gGroupX.x * 4.0 + gGroupX.y * 3.0);
      let gradAy = vec2<f32>(gGroupY.x * 3.0 - gGroupY.y * 4.0, gGroupY.x * 4.0 + gGroupY.y * 3.0);
//>>ifdef WATER_TOROIDAL_CLIPMAP
      let rawRotA = toroidalProceduralWaveNormal(coordRotA, gradAx, gradAy);
//>>else
      let rawRotA = textureSampleGrad(
        oceanNormalMap, oceanNormalSampler, coordRotA, gradAx, gradAy,
      ).xyz * 2.0 - 1.0;
//>>endif
      let slopeRotA = vec2<f32>(
        rawRotA.x * cA + rawRotA.y * sA,
        -rawRotA.x * sA + rawRotA.y * cA,
      );

      let cB: f32 = 0.8944272;
      let sB: f32 = -0.4472136;
      let rotBx = worldGroupRep.x * 2.0 + worldGroupRep.y;
      let rotBy = -worldGroupRep.x + worldGroupRep.y * 2.0;
      let coordRotB =
        vec2<f32>(rotBx, rotBy) -
        vec2<f32>(domainWarp.y, -domainWarp.x) * 0.36 +
        fract(t * (vec2<f32>(0.014, -0.011) - oceanCurrentShift * 0.72));
      let gradBx = vec2<f32>(gGroupX.x * 2.0 + gGroupX.y, -gGroupX.x + gGroupX.y * 2.0);
      let gradBy = vec2<f32>(gGroupY.x * 2.0 + gGroupY.y, -gGroupY.x + gGroupY.y * 2.0);
//>>ifdef WATER_TOROIDAL_CLIPMAP
      let rawRotB = toroidalProceduralWaveNormal(coordRotB, gradBx, gradBy);
//>>else
      let rawRotB = textureSampleGrad(
        oceanNormalMap, oceanNormalSampler, coordRotB, gradBx, gradBy,
      ).xyz * 2.0 - 1.0;
//>>endif
      let slopeRotB = vec2<f32>(
        rawRotB.x * cB + rawRotB.y * sB,
        -rawRotB.x * sB + rawRotB.y * cB,
      );

      let macroSwellSlope = vec2<f32>(
        stochasticWave.w * 0.14,
        (domainWarp.x - domainWarp.y) * stochasticWave.w * 0.11,
      ) * wRot2;
      let combinedSlope =
        (waveN.xy * (0.28 * groupEnvelope) +
          slopeRotA * (wRot1 * 0.58 * groupEnvelope) +
          slopeRotB * (wRot2 * 0.62) +
          macroSwellSlope);
      let deGriddedWaveN = normalize(vec3<f32>(combinedSlope, 1.0));
      let subHarmonicBlend = clamp((wRot1 + wRot2) * 1.15, 0.0, 1.0);
      waveN = normalize(mix(waveN, deGriddedWaveN, subHarmonicBlend));
    }
    // Near-field (< 2 km) variance-preserving dual-phase Vlachos advection on
    // rivers and tidal estuaries (+1 normal tap only), blending downhill channel
    // velocity with reversing estuarine tidal currents near sea level.
    var riverRapidFoam: f32 = 0.0;
    if (hydroFlowActive && isHydroRiver && distance < 2000.0) {
//>>ifdef WATER_TOROIDAL_CLIPMAP
      let hasNearRiverAngle = clipHydro.hydro.b > 0.002;
      let nearRiverAngle = (clipHydro.hydro.b - 0.5) * 6.2831853;
      let rawNearRiverDir = select(
        vec2<f32>(0.0),
        toroidalRiverDirection(nearRiverAngle),
        hasNearRiverAngle,
      );
//>>else
      let rawNearRiverDir = vec2<f32>(
        wmLoaded.b * 2.0 - 1.0,
        (wmLoaded.a * 255.0 - 125.0) * 0.0080645,
      );
//>>endif
      let riverDirLen = length(rawNearRiverDir);
      let riverUnitDir = select(
        vec2<f32>(0.7071, 0.7071),
        rawNearRiverDir / max(riverDirLen, 1.0e-4),
        riverDirLen > 0.05,
      );
      let riverSpeedMps = mix(0.4, 3.4, clamp(f32(hydroUpperNibble) / 15.0, 0.0, 1.0));
      let estuaryAlpha = (1.0 - smoothstep(0.5, 4.0, bedHeight)) * 0.85;
      let combinedFlow = mix(
        riverUnitDir * riverSpeedMps,
        hydroFlow.xy,
        estuaryAlpha,
      ) * hydroFlowBuffer.header3.z;
      let flowMag = length(combinedFlow);
      let flowUvVel = vec2<f32>(combinedFlow.x * hydroCosLatInv, combinedFlow.y) * 0.065;
      let flowCycle = t * 0.55;
      let phase0 = fract(flowCycle);
      let phase1 = fract(flowCycle + 0.5);
      let triBlend = abs(2.0 * phase0 - 1.0);
      let varPreserve = inverseSqrt(max(triBlend * triBlend + (1.0 - triBlend) * (1.0 - triBlend), 0.25));
      let gradR3x = euvDx * OCEAN_OCTAVE_REPEATS_3;
      let gradR3y = euvDy * OCEAN_OCTAVE_REPEATS_3;
      let uvP0 = worldRep3 - flowUvVel * phase0;
      let uvP1 = worldRep3 - flowUvVel * phase1 + vec2<f32>(0.37, 0.61);
//>>ifdef WATER_TOROIDAL_CLIPMAP
      let rn0 = toroidalProceduralWaveNormal(uvP0, gradR3x, gradR3y);
      let rn1 = toroidalProceduralWaveNormal(uvP1, gradR3x, gradR3y);
//>>else
      let rn0 = textureSampleGrad(oceanNormalMap, oceanNormalSampler, uvP0, gradR3x, gradR3y).xyz * 2.0 - 1.0;
      let rn1 = textureSampleGrad(oceanNormalMap, oceanNormalSampler, uvP1, gradR3x, gradR3y).xyz * 2.0 - 1.0;
//>>endif
      let riverRippleXY = mix(rn0.xy, rn1.xy, triBlend) * varPreserve;
      let nearFade = (1.0 - smoothstep(1200.0, 2000.0, distance)) * smoothstep(0.20, 0.55, waterMaskValue);
      waveN = normalize(vec3<f32>(mix(waveN.xy, riverRippleXY * (0.45 + 0.22 * clamp(flowMag, 0.0, 3.0)), nearFade * 0.82), waveN.z));
      riverRapidFoam = smoothstep(0.95, 2.8, flowMag) * nearFade * smoothstep(0.08, 0.32, length(riverRippleXY)) * 0.55;
    }
    let shoreWaveShoaling = mix(0.24, 1.0, smoothstep(0.16, 0.84, waterMaskValue));
    let lakeWaveFetch =
      mix(0.35, 0.58, clamp(f32(hydroUpperNibble) / 12.0, 0.0, 1.0)) *
      shoreWaveShoaling;
//>>ifdef WATER_TOROIDAL_CLIPMAP
    let harborShelter = select(
      1.0,
      mix(0.28, 1.0, smoothstep(0.55, 0.96, clipHydro.hydro.r) * smoothstep(6.0, 32.0, clipHydro.depthMeters)),
      clipHydro.covered && !isHydroLake && !isHydroRiver,
    );
//>>else
    let nearHarborProxy = 1.0 - smoothstep(150.0, 2200.0, distance);
    let harborShelter = select(
      mix(1.0, mix(0.36, 0.62, smoothstep(0.55, 0.99, waterMaskValue)), nearHarborProxy),
      1.0,
      isHydroLake || isHydroRiver,
    );
//>>endif
    let waveBiomeScale = select(
      select(shoreWaveShoaling * harborShelter, lakeWaveFetch, isHydroLake),
      select(0.22, 0.42, hydroFlowActive && distance < 2000.0) * smoothstep(0.30, 0.62, waterMaskValue),
      isHydroRiver,
    );
    let capDistFade =
      (1.0 - smoothstep(140.0, 560.0, distance)) *
      smoothstep(0.35, 0.72, waterMaskValue) *
      select(1.0, 0.35, isHydroRiver);
    if (capDistFade > 0.01) {
      let capGrad1x = euvDx * (OCEAN_OCTAVE_REPEATS_3 * 5.0);
      let capGrad1y = euvDy * (OCEAN_OCTAVE_REPEATS_3 * 5.0);
      let capGrad2x = euvDx * (OCEAN_OCTAVE_REPEATS_3 * 12.0);
      let capGrad2y = euvDy * (OCEAN_OCTAVE_REPEATS_3 * 12.0);
      let capUv1 = fract(worldRep3 * 5.0 + fract(t * vec2<f32>(0.31, -0.24)));
      let capUv2 = fract(worldRep3 * 12.0 + fract(t * vec2<f32>(-0.47, 0.39)));
//>>ifdef WATER_TOROIDAL_CLIPMAP
      let capN1 = toroidalProceduralWaveNormal(capUv1, capGrad1x, capGrad1y);
      let capN2 = toroidalProceduralWaveNormal(capUv2, capGrad2x, capGrad2y);
//>>else
      let capN1 = textureSampleGrad(oceanNormalMap, oceanNormalSampler, capUv1, capGrad1x, capGrad1y).xyz * 2.0 - 1.0;
      let capN2 = textureSampleGrad(oceanNormalMap, oceanNormalSampler, capUv2, capGrad2x, capGrad2y).xyz * 2.0 - 1.0;
//>>endif
      let capSlope = (capN1.xy * 0.56 + capN2.xy * 0.44) * capDistFade * 0.78;
      waveN = normalize(vec3<f32>(waveN.xy + capSlope, waveN.z));
    }
    waveTangentSlope = waveN.xy * waveBiomeScale;
    let waveStrength = waveFade.y * waveBiomeScale;
    let waveNormalEC = enuToEye * waveN;
    waterNormal = normalize(mix(normalEC, waveNormalEC, waveStrength));
    let currentShearFoam = select(
      0.0,
      hydroFlow.w * 0.20 * hydroFlowBuffer.header3.y * (1.0 - smoothstep(20000.0, 120000.0, distance)),
      hydroFlowActive && !isHydroRiver,
    );
    foamFactor = clamp(
      computeFoam(waveN, distance) * waterMaskValue * harborShelter * harborShelter * select(1.0, 0.0, isHydroRiver) +
        currentShearFoam * waterMaskValue +
        riverRapidFoam,
      0.0,
      1.0,
    );
    let tsFadedNormal = normalize(vec3<f32>(waveTangentSlope * waveIntensityFade, waveN.z));
    tsPerturbationRatio = tsFadedNormal.z;
  }
  let heuristicBiomeAltGate = 1.0 - smoothstep(65000.0, 260000.0, distance);
  let biomeHydro = evaluateMultiBiomeHydroOptics(
    lonLatDeg2D,
    waterMaskValue,
    bedHeight,
  ) * heuristicBiomeAltGate;
  let swampCdomWeight = select(
    biomeHydro.x,
    max(biomeHydro.x, 0.85),
    hydroTypeCode == 6u,
  );
  let glacialLakeWeight = select(
    select(biomeHydro.y, 0.0, isHydroRiver || hydroTypeCode == 1u),
    max(biomeHydro.y, 0.92),
    hydroTypeCode == 2u,
  );
  let riftLakeWeight = select(
    select(biomeHydro.z, 0.0, isHydroRiver || hydroTypeCode == 1u),
    max(biomeHydro.z, 0.90),
    hydroTypeCode == 3u,
  );
  let hypersalineWeight = select(
    biomeHydro.w,
    max(biomeHydro.w, 0.92),
    hydroTypeCode == 4u || hydroTypeCode == 5u,
  );
  let nonSwampBiomeWeight = clamp(
    glacialLakeWeight + riftLakeWeight + hypersalineWeight,
    0.0,
    1.0,
  );
  let swampBiomeGate = swampCdomWeight * smoothstep(0.30, 0.42, waterMaskValue);
  let multiBiomeGate =
    clamp(swampCdomWeight + nonSwampBiomeWeight, 0.0, 1.0) *
    smoothstep(0.30, 0.42, waterMaskValue);

  let waveHighlightColor = mix(
    vec3<f32>(0.3, 0.45, 0.6),
    vec3<f32>(0.18, 0.14, 0.06),
    swampCdomWeight * 0.85,
  );
  let NdotL = max(dot(waterNormal, sunDirEC), 0.0);
  let highlightFade = 1.0 - clamp(lightingFade, 0.0, 1.0);
  let oceanTransition = 1.0 - clamp(camera.oceanTransitionDeficit, 0.0, 1.0);
  let flightToSurfaceHandover = 1.0 - smoothstep(3000.0, 12000.0, distance);
  let eyeWaterAltitude = camera.eyeCartographic.z - camera.waterCameraControl.w - tile.oceanTideHeight;
  let allAltitudeCoastGate = 1.0 - smoothstep(800000.0, 2000000.0, eyeWaterAltitude);
  let coastalWashSuppress = max(
    flightToSurfaceHandover,
    allAltitudeCoastGate,
  );
  let orbitWashKeep = mix(0.22, 0.08, coastalWashSuppress) * oceanTransition;
  let tidalCoastGate =
    smoothstep(0.42, 0.62, waterMaskValue) *
    (1.0 - smoothstep(1.5, 3.0, bedHeight)) *
    (1.0 - multiBiomeGate);
  let tidalShift = clamp(tile.oceanTideHeight * 0.045, -0.14, 0.14) * tidalCoastGate;
  let tidalWaterMask = clamp(waterMaskValue + tidalShift, 0.0, 1.0);
  let hydroTideShift = select(
    0.0,
    clamp(hydroFlow.z * hydroFlowBuffer.header3.w * 0.045, -0.14, 0.14) * tidalCoastGate,
    hydroFlowActive && abs(tile.oceanTideHeight) < 1.0e-5,
  );
  let tidalWaterMaskHydro = clamp(tidalWaterMask + hydroTideShift, 0.0, 1.0);
  let baseLumaEarly = dot(baseColor, vec3<f32>(0.299, 0.587, 0.114));
  let inlandRiverSpecGate =
    smoothstep(0.18, 0.32, (baseColor.g - baseColor.r) / max(baseColor.r, 0.004)) *
    smoothstep(0.16, 0.28, (baseColor.b - baseColor.r) / max(baseColor.r, 0.004)) *
    smoothstep(-0.22, -0.10, (baseColor.b - baseColor.g) / max(baseColor.g, 0.004)) *
    smoothstep(0.006, 0.016, baseLumaEarly) *
    (1.0 - smoothstep(0.058, 0.082, baseLumaEarly));
  let riverMask = select(0.0, smoothstep(0.20, 0.65, waterMaskValue), isHydroRiver);
  let riverAltitudeFade = select(
    1.0,
    (1.0 - smoothstep(18000.0, 75000.0, distance)) *
      (1.0 - smoothstep(12000.0, 50000.0, eyeWaterAltitude)) *
      riverMask,
    hasHydroRgba && hydroTypeCode == 9u,
  );
  let openWaterMask =
    max(
      select(
        smoothstep(0.16, 0.84, tidalWaterMask),
        smoothstep(0.16, 0.84, tidalWaterMaskHydro),
        hydroFlowActive && abs(tile.oceanTideHeight) < 1.0e-5,
      ),
      multiBiomeGate,
    ) * riverAltitudeFade;

  // Satellite imagery spectral water index: prevents coarse vector water-mask
  // polygon chords from painting straight blue segments across curved sandy
  // beaches or coastal foliage across sea-level, in-flight, stratospheric, and orbital regimes (10.2).
  let elevatedLakeKeep = select(0.0, 1.0, bedHeight > 25.0 && waterMaskValue > 0.45);
  let fjordGeoidReliefPad = 4.5 * step(0.9425, abs(camera.eyeCartographic.y)) * step(0.85, waterMaskValue);
  let seaLevelHillReject = max(
    max(
      mix(
        1.0 - smoothstep(1.5 + fjordGeoidReliefPad, 6.0 + fjordGeoidReliefPad, bedHeight),
        1.0,
        clamp(max(multiBiomeGate * 2.5, elevatedLakeKeep), 0.0, 1.0),
      ),
      inlandRiverSpecGate,
    ),
    riverMask,
  );
  let deepCanyonShadowWater =
    step(0.9425, abs(camera.eyeCartographic.y)) *
    step(0.85, waterMaskValue) *
    (1.0 - smoothstep(0.016, 0.038, baseLumaEarly));
  let greenCanopyExcess =
    ((baseColor.g - max(baseColor.r * 1.04, baseColor.b * 1.10)) /
      max(baseColor.g, 0.006)) *
    smoothstep(0.018, 0.055, baseLumaEarly) *
    smoothstep(0.0, 0.08, (baseColor.r - baseColor.b) / max(baseColor.g, 0.008));
  let greenCanopyReject = 1.0 - smoothstep(0.015, 0.24, greenCanopyExcess);
  let turquoiseWaterNonVeg =
    max(
      nonSwampBiomeWeight *
        max(
          smoothstep(
            -0.06,
            0.04,
            (max(baseColor.b, baseColor.g * 0.88) - baseColor.g * 0.72) /
              max(baseColor.g, 0.008),
          ) *
            smoothstep(
              -0.04,
              0.08,
              (max(baseColor.b, baseColor.g * 0.94) - baseColor.r * 0.92) /
                max(baseColor.r, 0.008),
            ),
          hypersalineWeight * (1.0 - smoothstep(0.055, 0.12, baseLumaEarly)),
        ),
      smoothstep(0.0, 0.08, (baseColor.g * 0.96 - baseColor.r) / max(baseColor.r, 0.006)) *
        (1.0 - smoothstep(0.025, 0.065, baseLumaEarly)),
    );
  let nonVegetationGate =
    max(
      max(
        smoothstep(
          -0.22,
          -0.02,
          (baseColor.b - baseColor.g * 0.78) / max(baseColor.g, 0.006),
        ),
        turquoiseWaterNonVeg,
      ),
      deepCanyonShadowWater,
    ) *
    greenCanopyReject *
    seaLevelHillReject;
  let blueOverRedGate = max(
    smoothstep(
      -0.14,
      -0.01,
      (max(baseColor.b, baseColor.g * 0.94) - baseColor.r * 0.90) /
        max(baseColor.r, 0.006),
    ),
    deepCanyonShadowWater,
  );
  let waterChroma = clamp(
    ((baseColor.b * 1.25 + baseColor.g * 0.35 - baseColor.r * 1.05) /
      max(baseColor.r + baseColor.g + baseColor.b, 0.08) *
      3.0 +
      0.55) *
      nonVegetationGate *
      blueOverRedGate,
    0.0,
    1.0,
  );
  let darkWaterGate =
    (1.0 - smoothstep(0.015, 0.055, baseLumaEarly)) *
    greenCanopyReject *
    nonVegetationGate *
    blueOverRedGate;
  let verifiedCoastGate =
    smoothstep(0.20, 0.78, waterMaskValue) *
    greenCanopyReject *
    nonVegetationGate *
    seaLevelHillReject;
  let deepMaskDryCheck = nonVegetationGate * blueOverRedGate;
  let deepMaskInterior =
    smoothstep(0.38, 0.84, waterMaskValue) *
    greenCanopyReject *
    seaLevelHillReject *
    deepMaskDryCheck;
  let inlandSpectralGate =
    nonSwampBiomeWeight *
    greenCanopyReject *
    smoothstep(0.30, 0.42, waterMaskValue);
  let unverifiedWaterGate = max(max(waterChroma, darkWaterGate), deepMaskInterior);
  let imageryWaterGate = max(
    mix(
      1.0,
      unverifiedWaterGate,
      coastalWashSuppress * oceanTransition,
    ),
    max(
      riverMask * greenCanopyReject,
      max(
        max(swampBiomeGate, elevatedLakeKeep * smoothstep(0.52, 0.72, waterMaskValue)) * greenCanopyReject,
        max(inlandSpectralGate, verifiedCoastGate),
      ),
    ),
  );
  let coastalEffectiveMask = openWaterMask * imageryWaterGate;

  let diffuseHighlight =
    waveHighlightColor * NdotL * coastalEffectiveMask * highlightFade * orbitWashKeep;

  var oceanContribution = diffuseHighlight;

  let localEnuMeters = worldRep1;
  var toksvigSpecScale: f32 = 1.0;
  var surfAerationBoost: f32 = 0.0;
  let trochoidGate = 1.0 - smoothstep(180.0, 2400.0, distance);
  let trochoidSharpness =
    1.0 + 0.42 * trochoidGate * smoothstep(0.10, 0.26, length(waveTangentSlope));
  let reefGlintReject =
    (1.0 - smoothstep(0.26, 0.40, baseColor.r / max(baseColor.b, 0.02))) *
    (1.0 - smoothstep(0.38, 0.54, baseLumaEarly)) *
    smoothstep(0.76, 0.88, baseColor.g / max(baseColor.b, 0.02));
  let reefTurquoiseBoost = clamp(
    (baseColor.g * 0.60 + baseColor.b * 0.55 - baseColor.r * 1.20) * reefGlintReject,
    0.0,
    0.45,
  );
  let foreshoreGlintWash =
    smoothstep(0.32, 0.52, baseLumaEarly) *
    (1.0 - smoothstep(0.64, 0.94, (baseColor.b - baseColor.r) / max(baseColor.b, 0.02))) *
    (1.0 - clamp(reefTurquoiseBoost * 5.0, 0.0, 1.0));
  let shoreTransitionGate =
    max(
      smoothstep(0.025, 0.14, reefTurquoiseBoost) * (1.0 - smoothstep(0.18, 0.42, reefTurquoiseBoost)),
      smoothstep(0.05, 0.25, bedHeight) * (1.0 - smoothstep(0.85, 1.60, bedHeight)),
    ) *
    (1.0 - foreshoreGlintWash * 0.96) *
    select(1.0, 0.0, isHydroRiver) *
    imageryWaterGate;

  // Hoisted diurnal / sunrise / twilight / night-gate basis shared between
  // wave-facet scattering and sky/specular reflections (reusing enuToEye[0] as eastEC).
  let rawSunAlt = dot(normalEC, sunDirEC);
  let eastEC = enuToEye[0];
  let sunEastAlign = dot(sunDirEC, eastEC);
  let eastWestSunriseFactor = smoothstep(-0.18, 0.18, sunEastAlign);
  let twilightBlueHourGate =
    smoothstep(-0.12, -0.05, rawSunAlt) *
    (1.0 - smoothstep(-0.005, 0.040, rawSunAlt));
  let deepHorizonSunGate =
    smoothstep(-0.04, 0.005, rawSunAlt) *
    (1.0 - smoothstep(0.035, 0.095, rawSunAlt));
  let goldenHourGate =
    smoothstep(0.04, 0.095, rawSunAlt) *
    (1.0 - smoothstep(0.16, 0.36, rawSunAlt));
  let sunHorizonWarmth = clamp(deepHorizonSunGate + goldenHourGate, 0.0, 1.0);
  let solarNoonGate = smoothstep(0.84, 0.96, rawSunAlt);
  let nightBiolumGate = celestialNightGate(normalEC, sunDirEC);
  let oceanPosRTE = vec3<f32>(
    dot(camera.modifiedModelView[0].xyz, positionEC),
    dot(camera.modifiedModelView[1].xyz, positionEC),
    dot(camera.modifiedModelView[2].xyz, positionEC),
  );
  var oceanShadow = vec2<f32>(1.0);
  if (camera.cloudShadowControl.x > 0.5) {
    oceanShadow = sampleCloudShadowTransmission(
      cloudShadowPositionOperand(oceanPosRTE, positionMC),
    );
  }
  let oceanCloudScales = evaluateEnhancedOceanCloudScales(oceanShadow.y);
  let oceanCloudTrans = oceanCloudScales.x;
  let oceanCloudColumnScale = oceanCloudScales.y;
  // Water-column light includes diffuse sky. Keep the direct lobe on its
  // own transmission and soften distant shadows only for the broad body.
  var waterBodyScale = 1.0;
  if (camera.cloudShadowControl.x > 0.5) {
    var columnScale = oceanCloudColumnScale;
    if (camera.cloudShadowControl.w >= 1.5 || distance > 180000.0) {
      let shadowPoint = cloudShadowPositionOperand(oceanPosRTE, positionMC);
      columnScale = evaluateEnhancedOceanCloudScales(sampleFeatheredOceanCloudShadow(shadowPoint)).y;
    }
    waterBodyScale = mix(1.0, columnScale, smoothstep(0.0, 0.08, rawSunAlt));
    oceanContribution *= oceanCloudTrans;
  }

  if (showOceanWaves) {
    let surfRollers =
      computeShoreSurfRollersAndSwash(
        waterMaskValue,
        bedHeight,
        t,
        distance,
        localEnuMeters,
      ) * shoreTransitionGate;
    let uplandRapidsGate =
      smoothstep(18.0, 85.0, bedHeight) *
      smoothstep(0.32, 0.44, waterMaskValue) *
      (1.0 - smoothstep(0.52, 0.68, waterMaskValue)) *
      (1.0 - nonSwampBiomeWeight) *
      (1.0 - smoothstep(4000.0, 18000.0, distance));
    let rapidsFoam = uplandRapidsGate * clamp(length(waveTangentSlope) * 3.2, 0.15, 0.72);
    surfAerationBoost = (surfRollers.z + rapidsFoam * 0.65) * imageryWaterGate;
    let rawFoam = select(0.0, foamFactor / max(waterMaskValue, 1.0e-4), waterMaskValue > 1.0e-4);
    foamFactor = max(
      rawFoam * openWaterMask * trochoidSharpness * imageryWaterGate,
      max(surfRollers.x, rapidsFoam) * coastalEffectiveMask,
    );
    let bubblePlumeColor =
      vec3<f32>(0.06, 0.58, 0.46) *
      surfRollers.z *
      coastalEffectiveMask *
      highlightFade *
      oceanTransition;
    var wetSandDarken = -baseColor * (0.45 * surfRollers.w) * oceanTransition;
    if (camera.undergroundControl.z > 0.5) {
      wetSandDarken =
        (evaluateLeknerDorfWetAlbedo(baseColor, surfRollers.w) - baseColor) *
        oceanTransition;
    }
    oceanContribution += bubblePlumeColor + wetSandDarken * waterBodyScale;
    let uvFootprint = max(length(uvDx), length(uvDy)) * tile.oceanWavePhaseB.z;
    let normalVariance = clamp(uvFootprint * uvFootprint * 2.5e9, 0.0, 0.22);
    toksvigSpecScale = 1.0 / (1.0 + normalVariance * 4.5);
    toksvigSpecScale = mix(toksvigSpecScale, 1.35, surfRollers.w);

    let solarDirectGateEarly = smoothstep(-0.03, 0.05, rawSunAlt);
    let sunsetHighlightEarly = mix(
      vec3<f32>(1.15, 0.34, 0.08),
      vec3<f32>(1.12, 0.76, 0.24),
      goldenHourGate,
    );
    let sunriseHighlightEarly = mix(
      vec3<f32>(1.08, 0.52, 0.44),
      vec3<f32>(1.08, 0.78, 0.48),
      goldenHourGate,
    );
    let horizonHighlightColor = mix(
      sunsetHighlightEarly,
      sunriseHighlightEarly,
      eastWestSunriseFactor,
    );
    let diurnalWaveHighlight = mix(
      mix(waveHighlightColor, horizonHighlightColor, sunHorizonWarmth * 0.92),
      vec3<f32>(0.28, 0.36, 0.78),
      twilightBlueHourGate * 0.88,
    );
    let nonDiffuseHighlight =
      mix(
        diurnalWaveHighlight * 5.0 * (1.0 - tsPerturbationRatio),
        vec3<f32>(0.0),
        NdotL,
      ) *
      mix(1.0, 0.14, nightBiolumGate * (1.0 - twilightBlueHourGate));
    oceanContribution +=
      nonDiffuseHighlight * coastalEffectiveMask * highlightFade * orbitWashKeep;
    let sssSolarTint = mix(
      vec3<f32>(1.0, 1.0, 1.0),
      mix(vec3<f32>(1.35, 0.72, 0.38), vec3<f32>(1.30, 1.05, 0.62), goldenHourGate),
      sunHorizonWarmth * 0.75,
    );
    oceanContribution +=
      computeSubsurfaceScattering(viewDir, sunDirEC, waterNormal) *
      sssSolarTint *
      solarDirectGateEarly *
      oceanCloudTrans *
      (1.0 + 0.55 * flightToSurfaceHandover) *
      trochoidSharpness *
      coastalEffectiveMask *
      highlightFade *
      oceanTransition;
  }

  var solarDirectTintOut = vec3<f32>(1.0, 0.99, 0.96);
  if (sunHorizonWarmth > 1.0e-4) {
    let sunriseDirectTint = mix(
      vec3<f32>(1.16, 0.54, 0.44),
      vec3<f32>(1.06, 0.84, 0.58),
      smoothstep(0.01, 0.18, rawSunAlt),
    );
    let sunsetDirectTint = mix(
      vec3<f32>(1.26, 0.34, 0.08),
      vec3<f32>(1.14, 0.78, 0.26),
      smoothstep(0.04, 0.16, rawSunAlt),
    );
    let horizonDirectTint = mix(sunsetDirectTint, sunriseDirectTint, eastWestSunriseFactor);
    solarDirectTintOut = mix(
      vec3<f32>(1.0, 0.99, 0.96),
      horizonDirectTint,
      sunHorizonWarmth,
    );
  }
  let solarDirectTint = solarDirectTintOut;
  let moonDirEC = vec3<f32>(
    camera.celestialMoonDirectionAndPhase.x,
    camera.celestialMoonDirectionAndPhase.y,
    camera.celestialMoonDirectionAndPhase.z,
  );
  let moonPhase = clamp(camera.celestialMoonDirectionAndPhase.w, 0.0, 1.0);
  let moonAlt = dot(normalEC, moonDirEC);
  let moonDaySuppress = 1.0 - smoothstep(-0.04, 0.12, rawSunAlt);
  let moonUpGate =
    smoothstep(0.0, CELESTIAL_MOON_RISE_SIN, moonAlt) *
    moonPhase *
    nightBiolumGate *
    moonDaySuppress;
  let nightDarkFloor = select(
    1.0,
    max(tile.hsbShift.w, 0.12),
    tile.hsbShift.w < 1.0 && camera.enableLighting > 0.5,
  );
  let nightLitDiffuse = select(
    1.0,
    select(
      mix(1.0, 0.30, clamp(tile.lightingFade, 0.0, 1.0)),
      max(camera.lighting.y, 0.25),
      camera.lighting.z > 0.5,
    ),
    camera.enableLighting > 0.5,
  );
  let terminatorDayFade = clamp(rawSunAlt * 5.0, 0.0, 1.0);
  let terminatorCompBoost = select(
    1.0,
    mix(
      1.0,
      2.45,
      (1.0 - terminatorDayFade) * max(sunHorizonWarmth, twilightBlueHourGate),
    ),
    camera.enableLighting > 0.5,
  );
  let postOceanNightScale = max(
    mix(1.0, nightDarkFloor * nightLitDiffuse, nightBiolumGate),
    0.08,
  );
  let nocturnalBoost = 1.0 / postOceanNightScale;

  // Specular sun-glint, ported one-to-one from WebGL
  // GlobeFS.glsl::computeWaterColor L839-842.
  let waveIntensity = waveIntensityFade;
  let waterNormalDeltaLen = length(waterNormal - normalEC);
  let oneMinusTsRatio = 1.0 - tsPerturbationRatio;
  if (!globe_debugBypassActive(26.0e9)) {
    let toReflectedLight = reflect(-sunDirEC, waterNormal);
    let reflViewDot = max(dot(toReflectedLight, viewDir), 0.0);
    let rvd2 = reflViewDot * reflViewDot;
    let rvd4 = rvd2 * rvd2;
    let specularIntensity = rvd4 * rvd4 * rvd2;
    let zoomedOutSpec: f32 = camera.lighting.w * 0.12;
    let nearSpec: f32 = 0.5 * toksvigSpecScale;
    let surfaceReflectance =
      mix(zoomedOutSpec, nearSpec, waveIntensity) * coastalEffectiveMask;
    oceanContribution +=
      solarDirectTint * (specularIntensity * surfaceReflectance) * terminatorCompBoost * oceanCloudTrans;
    if (sunHorizonWarmth > 1.0e-4 || twilightBlueHourGate > 1.0e-4) {
      let lowSunGlitter =
        (rvd2 * reflViewDot) *
        sunHorizonWarmth *
        surfaceReflectance *
        0.75;
      let waveFacetActivity = clamp(
        waterNormalDeltaLen * 9.5 + oneMinusTsRatio * 4.8,
        0.0,
        1.0,
      );
      let vgBase = 1.0 - max(dot(normalEC, viewDir), 0.0);
      let viewGrazing = vgBase * mix(1.0, vgBase, 0.65);
      let sunsetFacetColor = mix(
        vec3<f32>(1.32, 0.34, 0.06),
        vec3<f32>(1.18, 0.80, 0.22),
        goldenHourGate,
      );
      let sunriseFacetColor = mix(
        vec3<f32>(1.18, 0.52, 0.44),
        vec3<f32>(1.12, 0.82, 0.48),
        goldenHourGate,
      );
      let horizonFacetColor = mix(
        sunsetFacetColor,
        sunriseFacetColor,
        eastWestSunriseFactor,
      );
      let horizonWaveFacetGlow =
        horizonFacetColor *
        (0.08 + 0.72 * waveFacetActivity + 0.36 * max(dot(waterNormal, sunDirEC), 0.0)) *
        (0.35 + 0.65 * viewGrazing) *
        sunHorizonWarmth *
        terminatorCompBoost *
        coastalEffectiveMask *
        highlightFade *
        oceanTransition *
        0.48;
      let twilightFacetColor = mix(
        vec3<f32>(0.34, 0.32, 0.78),
        vec3<f32>(0.58, 0.36, 0.76),
        eastWestSunriseFactor,
      );
      let twilightWaveGlow =
        twilightFacetColor *
        (0.10 + 0.68 * waveFacetActivity) *
        (0.35 + 0.65 * viewGrazing) *
        twilightBlueHourGate *
        terminatorCompBoost *
        coastalEffectiveMask *
        highlightFade *
        oceanTransition *
        0.42;
      oceanContribution +=
        (horizonFacetColor * lowSunGlitter * terminatorCompBoost + horizonWaveFacetGlow) * oceanCloudTrans +
        twilightWaveGlow * oceanCloudColumnScale;
    }
    if (solarNoonGate > 1.0e-4) {
      let wnSun1 = max(dot(waterNormal, sunDirEC), 0.0);
      let wnSun2 = wnSun1 * wnSun1;
      let wnSun4 = wnSun2 * wnSun2;
      let noonWaveSparkle =
        clamp(oneMinusTsRatio * 5.5 + waterNormalDeltaLen * 6.0, 0.0, 1.0) *
        (wnSun4 * wnSun4 * wnSun4) *
        solarNoonGate *
        coastalEffectiveMask *
        highlightFade *
        oceanTransition *
        0.22;
      oceanContribution += vec3<f32>(0.88, 0.98, 1.04) * noonWaveSparkle * oceanCloudTrans;
    }
    if (waveIntensity < 0.999) {
      oceanContribution +=
        solarDirectTint *
        computeCoxMunkOrbitalGlint(
          normalEC,
          viewDir,
          sunDirEC,
          positionMC,
          enuToEye,
          waveIntensity,
          coastalEffectiveMask,
          euvFootNorm,
        ) * oceanTransition * oceanCloudTrans;
    }
  }

  if (camera.celestialControl.x > 0.0) {
    oceanContribution += computeCelestialWaterSpecular(
      waterNormal,
      viewDir,
      sunDirEC,
      normalEC,
      waveIntensity,
      coastalEffectiveMask * mix(oceanShadow.x, 1.0, nightBiolumGate));
    let reflectDirEC = 2.0 * dot(waterNormal, viewDir) * waterNormal - viewDir;
    let reflectDirWC = vec3<f32>(
      dot(camera.modifiedModelView[0].xyz, reflectDirEC),
      dot(camera.modifiedModelView[1].xyz, reflectDirEC),
      dot(camera.modifiedModelView[2].xyz, reflectDirEC),
    );
    let siderealPhase = select(camera.oceanWaveSeconds, 0.0, tile.time > 1.0e9) * 7.2921159e-5;
    let lunarGlareVeil = evaluateNocturnalLunarGlareAttenuation(
      reflectDirEC,
      moonDirEC,
      moonPhase * smoothstep(0.0, CELESTIAL_MOON_RISE_SIN, moonAlt),
      normalEC,
    );
    let coupledCelestialRoughness = clamp(
      camera.celestialControl.y +
        (1.0 - waveIntensity) * CELESTIAL_DISTANCE_ROUGHEN,
      CELESTIAL_MIN_ROUGHNESS,
      1.0,
    );
    oceanContribution += evaluateEnhancedGlobeStarGlint(
      reflectDirWC,
      waterNormal,
      viewDir,
      normalize(positionMC),
      coupledCelestialRoughness,
      nightBiolumGate * oceanCloudTrans * coastalEffectiveMask * oceanTransition * lunarGlareVeil,
      siderealPhase,
    );
  }
  let camAlt = max(
    eyeWaterAltitude - select(0.0, max(bedHeight, 0.0), isHydroLake || isHydroRiver || bedHeight > 25.0),
    0.1,
  );
  if (moonUpGate > 1.0e-4) {
    let lunarCloseHandover = 1.0 - smoothstep(4000.0, 28000.0, camAlt);
    let toReflectedMoon = reflect(-moonDirEC, waterNormal);
    let directMoonAlign = max(dot(toReflectedMoon, viewDir), 0.0);
    let wavePerturbMag = clamp(
      waterNormalDeltaLen * 8.5 + oneMinusTsRatio * 4.5,
      0.0,
      1.0,
    );
    let vgg1 = 1.0 - max(dot(normalEC, viewDir), 0.0);
    let viewGrazingGlade = vgg1 * vgg1;
    let dma2 = directMoonAlign * directMoonAlign;
    let dma4 = dma2 * dma2;
    let dma8 = dma4 * dma4;
    let lunarFacetGlint =
      (dma8 * 0.42 + (dma8 * dma8 * dma8 * dma4) * 0.68) * lunarCloseHandover +
      wavePerturbMag * (0.24 + 0.36 * viewGrazingGlade);
    let lunarWaveRim =
      (max(dot(waterNormal, moonDirEC), 0.0) * 0.16 * wavePerturbMag + wavePerturbMag * 0.28) *
      (0.45 + 0.55 * viewGrazingGlade) *
      lunarCloseHandover;
    let lunarGladeRadiance =
      vec3<f32>(0.76, 0.88, 1.0) *
      (lunarFacetGlint + lunarWaveRim) *
      moonUpGate *
      coastalEffectiveMask *
      highlightFade *
      oceanTransition;
    oceanContribution += lunarGladeRadiance * min(nocturnalBoost, 2.2);
    let highAltMoonDamp = smoothstep(8000.0, 55000.0, camAlt);
    if (highAltMoonDamp > 0.0) {
      let compressedMoonSpec =
        (oceanContribution / (vec3<f32>(1.0) + oceanContribution * 1.85)) * 0.58;
      oceanContribution = mix(oceanContribution, compressedMoonSpec, highAltMoonDamp);
    }
  }

  // Physical dielectric Fresnel, Snell-refracted slant optical path length,
  // separate absorption (sigma_a) and scattering (sigma_s), and Gordon's
  // ocean-optics multiple-scattering equilibrium reflectance (9.1 - 9.3).
  let jerlovExtinction = vec3<f32>(0.045, 0.015, 0.008);
  let shallowWaterColor = vec3<f32>(0.04, 0.28, 0.38);
  let deepColor = getOceanDeepColor();
  let darkening = getOceanDarkening();

  let cosView = max(dot(normalEC, viewDir), 0.1);
  let cosSun = max(dot(normalEC, sunDirEC), 0.1);
  let diurnalWaterIllum = mix(1.0, 0.28 + 0.32 * moonUpGate, nightBiolumGate);
  let nDotVWater = clamp(dot(waterNormal, viewDir), 0.02, 1.0);
  let rawBathyTensor = evaluateHeuristicBathymetryFallback(
    vec3<f32>(lonLatDeg2D.x, lonLatDeg2D.y, 1.0),
    waterMaskValue,
    bedHeight,
  );
  let decodedLakeDepth = f32(hydroUpperNibble * hydroUpperNibble) * 6.5;
  let decodedOceanDepth = wmMetaBilinear.b * wmMetaBilinear.b * 11000.0;
  let decodedOceanClarity = clamp((wmMetaBilinear.a * 255.0 - 1.0) / 248.0, 0.0, 1.0);
  let decodedOceanTurbidity = mix(1.92, 0.52, decodedOceanClarity);
  let oceanBathyDepth = select(
    rawBathyTensor.x,
    max(rawBathyTensor.x, decodedOceanDepth * smoothstep(0.72, 0.96, waterMaskValue)),
    hasHydroRgba && hydroTypeCode == 0u && wmMetaBilinear.b > 0.002,
  );
  let oceanBathyTurbidity = select(
    rawBathyTensor.y,
    mix(rawBathyTensor.y, decodedOceanTurbidity, 0.72),
    hasHydroRgba && hydroTypeCode == 0u && wmMetaBilinear.b > 0.002,
  );
  let riverChannelDepth = clamp(f32(hydroUpperNibble) * 1.4, 2.5, 18.0);
  let bathyTensor = vec2<f32>(
    select(
      select(
        select(oceanBathyDepth, max(rawBathyTensor.x, decodedLakeDepth), isHydroLake),
        riverChannelDepth,
        isHydroRiver,
      ),
      8.0,
      hydroTypeCode == 8u,
    ),
    select(
      select(oceanBathyTurbidity, mix(1.55, 1.15, swampCdomWeight), isHydroRiver),
      0.58,
      hydroTypeCode == 8u,
    ),
  );
  let brineEta = mix(1.333333, 1.355, hypersalineWeight);
  let surfaceFresnel = fresnelDielectric(nDotVWater, brineEta);
  let refractedViewDir = refract(-viewDir, waterNormal, 0.75);
  let refractedCosView = max(-dot(refractedViewDir, normalEC), 0.08);
  let waterDepth = max(
    bathyTensor.x + max(tile.oceanTideHeight, 0.0) * 0.35,
    max(-bedHeight + tile.oceanTideHeight * 0.25, 0.0),
  );
  let refractedPathLength = waterDepth / refractedCosView;
  let opticalPath = refractedPathLength + waterDepth / cosSun;

  // Separate physical absorption sigma_a and scattering sigma_s with surf
  // aeration, coastal sediment turbidity, Case-2 CDOM humic tannins, and glacial rock-flour coupling.
  let cdomTanninAbsorption = vec3<f32>(0.045, 0.34, 1.38) * swampCdomWeight;
  let sigmaA = vec3<f32>(0.042, 0.012, 0.006) * bathyTensor.y + cdomTanninAbsorption;
  let sedimentGate = smoothstep(1.35, 1.95, bathyTensor.y);
  let glacialRockFlourGlow =
    vec3<f32>(0.08, 0.58, 0.64) * glacialLakeWeight * (0.45 + 0.55 * cosSun);
  let sigmaS =
    vec3<f32>(0.004, 0.014, 0.022) * bathyTensor.y * (1.0 - swampCdomWeight * 0.85) +
    vec3<f32>(0.012, 0.052, 0.044) * surfAerationBoost * 0.45 +
    vec3<f32>(0.024, 0.032, 0.018) * sedimentGate * 0.55 +
    vec3<f32>(0.018, 0.115, 0.128) * glacialLakeWeight;
  let sigmaT = max(sigmaA + sigmaS, vec3<f32>(1.0e-4));
  let backScatter = 0.22 * sigmaS;
  let gordonEquilibriumAlbedo =
    clamp((1.32 * backScatter) / max(sigmaA + backScatter, vec3<f32>(1.0e-4)), vec3<f32>(0.0), vec3<f32>(0.42));
  let transmittance = exp(-max(jerlovExtinction * bathyTensor.y, sigmaT * 0.65) * opticalPath);

  let underwaterClock = t;
  // World-pinned seabed coordinate in metres (east, north) within the seabed
  // lattice cell: the per-tile f64 cell phase plus the tile-local offset, scaled
  // by the cell size; east is scaled by cos(latitude) so it is metric there
  // too. A fixed point of the seabed keeps its value under a camera pan, and
  // adjacent tiles agree at their shared edge.
  let seabedRep = camera.waterWaveGroupControl.zw + euvLocal * OCEAN_SEABED_REPEATS;
  let seabedCellMeters =
    vec2<f32>(6.2831853, 3.1415927) * ellipsoidMeanRadius() / OCEAN_SEABED_REPEATS;
  // The half-cell offset keeps the cell lines off the antimeridian and the
  // equator.
  let seabedMeters =
    fract(seabedRep + vec2<f32>(0.5)) * seabedCellMeters * vec2<f32>(length(sphereDir.xy), 1.0);
  // Fetch-limited JONSWAP wave attenuation and Strahler channel-tangent river/estuary flow advection.
  let fetchWaveAttenuation =
    mix(0.28, 1.0, smoothstep(0.42, 0.68, waterMaskValue)) *
    (1.0 - swampCdomWeight * 0.88) *
    (1.0 - hypersalineWeight * 0.35) *
    select(1.0, 0.08, isHydroRiver);
  let microSurfaceGate = 1.0 - smoothstep(90.0, 320.0, distance);
  var catsPawGust: f32 = 0.5;
  var surfactantSlick: f32 = 0.0;
  if (microSurfaceGate > 1.0e-4) {
    let microPhase = fract(worldRep2) * 6.2831853;
    var riverFlowAdvection = vec2<f32>(0.0);
    if (waterMaskValue < 0.78 || hydroTypeCode == 9u) {
//>>ifdef WATER_TOROIDAL_CLIPMAP
      let hasToroidalRiverDir = isHydroRiver && clipHydro.hydro.b > 0.002;
      let toroidalRiverAngle = (clipHydro.hydro.b - 0.5) * 6.2831853;
      let decodedRiverTangent = select(
        vec2<f32>(0.0),
        toroidalRiverDirection(toroidalRiverAngle),
        hasToroidalRiverDir,
      );
//>>else
      let riverTangentSample = select(wmMetaBilinear, wmLoaded, hasHydroRgba);
      let decodedRiverTangent = vec2<f32>(
        riverTangentSample.b * 2.0 - 1.0,
        (riverTangentSample.a * 255.0 - 125.0) * 0.0080645,
      );
//>>endif
      let fallbackRiverTangent =
        vec2<f32>(-waveTangentSlope.y, waveTangentSlope.x) + vec2<f32>(0.6, 0.8);
      let riverChannelTangent = normalize(
        select(
          fallbackRiverTangent,
          decodedRiverTangent,
          hasHydroRgba && hydroTypeCode == 9u && length(decodedRiverTangent) > 0.05,
        ),
      );
      let strahlerChannelGate = select(
        smoothstep(0.30, 0.48, waterMaskValue) *
          (1.0 - smoothstep(0.48, 0.78, waterMaskValue)),
        clamp(f32(hydroUpperNibble) * 0.09, 0.25, 1.0) *
          smoothstep(0.20, 0.45, waterMaskValue),
        hasHydroRgba && hydroTypeCode == 9u,
      );
      let riverFlowWave = sin(vec2<f32>(
        microPhase.x * 6.0 - underwaterClock * 2.1,
        microPhase.y * 6.0 - underwaterClock * 2.1,
      ));
      riverFlowAdvection =
        riverChannelTangent *
        dot(riverFlowWave, riverChannelTangent) *
        smoothstep(0.04, 0.45, bedHeight) *
        strahlerChannelGate;
    }
    let microAdv = riverFlowAdvection * 0.25;
    let microTrigA = sin(vec4<f32>(
      microPhase.y * 2.0 + microAdv.y + underwaterClock * 0.11,
      microPhase.x * 2.0 + microAdv.x - underwaterClock * 0.09 + 1.5707963,
      microPhase.y * 3.0 + microAdv.y,
      microPhase.x * 3.0 + microAdv.x + 1.5707963,
    ));
    let gustPhase = microPhase * 2.0 + microTrigA.xy * 1.35 + vec2<f32>(underwaterClock * 0.14, -underwaterClock * 0.09);
    let microTrigB = sin(vec4<f32>(
      gustPhase.x + 0.8 * microTrigA.y,
      gustPhase.y * 2.0 - 0.7 * microTrigA.x + 1.5707963,
      microPhase.x * 5.0 + 1.6 * microTrigA.z,
      microPhase.y * 4.0 - 1.5 * microTrigA.w + 1.5707963,
    ));
    catsPawGust = mix(
      0.5,
      0.5 + 0.32 * microTrigB.x + 0.18 * microTrigB.y,
      microSurfaceGate * fetchWaveAttenuation,
    );
    let slickField = microTrigB.z * microTrigB.w;
    surfactantSlick = smoothstep(0.55, 0.88, slickField) * microSurfaceGate;
  }
  let slickDamping = 1.0 - 0.16 * surfactantSlick;

  // Swamp duckweed/azolla cellular mats, biogenic thin-film iridescence,
  // hypersaline halite salt-crust shoreline rim, and tectonic rift methane-bubble ice.
  var frondMicro: f32 = 0.5;
  var duckweedPatchNoise: f32 = 0.5;
  var swampDuckweedMat: f32 = 0.0;
  var biogenicIridescence = vec3<f32>(0.0);
  var haliteSaltCrustRim = vec3<f32>(0.0);
  var riftMethaneIce = vec3<f32>(0.0);
  if (swampCdomWeight + hypersalineWeight + riftLakeWeight > 1.0e-4) {
    let swampGroupPhase = fract(worldGroupRep) * 6.2831853;
    let spWarp = waveTangentSlope * 0.42;
    let phaseVecA = vec4<f32>(
      swampGroupPhase.x * 2.0 + swampGroupPhase.y + spWarp.x,
      swampGroupPhase.x * 3.0 - swampGroupPhase.y * 2.0 + spWarp.y,
      swampGroupPhase.x * 4.0 - swampGroupPhase.y * 3.0 - spWarp.x,
      swampGroupPhase.x * 3.0 + swampGroupPhase.y * 4.0 + spWarp.y,
    );
    let trigA = sin(phaseVecA);
    let sp1 = trigA.xy * 0.92 + trigA.zw * 0.45;
    let phaseVecB = vec4<f32>(
      swampGroupPhase.x + swampGroupPhase.y + sp1.x,
      swampGroupPhase.x * 3.0 - swampGroupPhase.y * 2.0 + sp1.y + trigA.w * 0.65,
      swampGroupPhase.x * 5.0 + swampGroupPhase.y * 4.0 + sp1.x - trigA.z * 0.55,
      swampGroupPhase.x * 6.0 - swampGroupPhase.y * 5.0 + sp1.y + trigA.x * 0.75,
    );
    let trigB = cos(phaseVecB);
    let sloughMacro = 0.5 + 0.5 * trigB.x;
    let matMeso = 0.5 + 0.5 * trigB.y;
    frondMicro = 0.5 + 0.5 * trigB.z;
    duckweedPatchNoise = clamp(
      sloughMacro * 0.48 + matMeso * 0.34 + frondMicro * 0.18,
      0.0,
      1.0,
    );
    let riverChannelFlowGate =
      smoothstep(0.65, 0.82, waterMaskValue);
    let swampLittoralBand =
      smoothstep(0.48, 0.55, waterMaskValue) *
      (1.0 - smoothstep(0.56, 0.72, waterMaskValue));
    swampDuckweedMat =
      swampCdomWeight *
      (1.0 - riverChannelFlowGate) *
      greenCanopyReject *
      smoothstep(0.48, 0.56, waterMaskValue) *
      clamp(
        swampLittoralBand * smoothstep(0.48, 0.74, duckweedPatchNoise) * 0.28 +
          smoothstep(0.62, 0.86, duckweedPatchNoise) * 0.22,
        0.0,
        0.34,
      );
    biogenicIridescence =
      (vec3<f32>(0.5) + 0.5 * cos(vec3<f32>(0.0, 2.1, 4.2) + 14.0 * nDotVWater)) *
      swampCdomWeight *
      smoothstep(0.48, 0.54, waterMaskValue) *
      (1.0 - smoothstep(0.54, 0.76, waterMaskValue)) *
      0.11;
    let haliteCrystalTex = 0.68 + 0.20 * trigB.w + 0.12 * trigA.z;
    let haliteShoreBand = max(
      smoothstep(0.44, 0.50, waterMaskValue) * (1.0 - smoothstep(0.50, 0.62, waterMaskValue)),
      (1.0 - smoothstep(0.08, 0.28, waterChroma)) * smoothstep(0.46, 0.58, waterMaskValue) * 0.75,
    );
    haliteSaltCrustRim =
      vec3<f32>(0.90, 0.92, 0.95) *
      hypersalineWeight *
      haliteShoreBand *
      haliteCrystalTex *
      0.82;
    let riftShoreGate =
      smoothstep(0.46, 0.52, waterMaskValue) *
      (1.0 - smoothstep(0.52, 0.62, waterMaskValue));
    let riftIceCrystal =
      clamp(0.5 + 0.35 * trigB.w + 0.15 * trigA.w, 0.0, 1.0) *
      riftShoreGate;
    riftMethaneIce =
      vec3<f32>(0.72, 0.88, 0.98) *
      riftLakeWeight *
      riftIceCrystal *
      0.34;
  }

  let closeTransparencyGate = 1.0 - smoothstep(1200.0, 18000.0, distance);
  let waterTypeClarity = clamp(1.55 - 0.62 * bathyTensor.y, 0.12, 1.0);
  let benthicVisibility =
    closeTransparencyGate *
    (1.0 - surfaceFresnel) *
    waterTypeClarity *
    (1.0 - smoothstep(3.5, 28.0, waterDepth));
  var reefShoalPattern: f32 = 0.5;
  if (benthicVisibility > 1.0e-4) {
    let reefPhase = fract(worldGroupRep) * 6.2831853;
    let reefWarp = vec2<f32>(
      sin(reefPhase.y * 2.0 + cos(reefPhase.x * 2.0)),
      cos(reefPhase.x * 2.0 - sin(reefPhase.y * 3.0)),
    ) * 0.35;
    reefShoalPattern = clamp(
      0.5 +
        0.30 * sin(reefPhase.x * 3.0 + reefPhase.y * 2.0 + reefWarp.x) +
        0.20 * cos(reefPhase.x * 5.0 - reefPhase.y * 4.0 + reefWarp.y),
      0.0,
      1.0,
    );
  }
  let refractedRipple = clamp(
    1.0 + (waveTangentSlope.x * 0.28 + waveTangentSlope.y * 0.22) * closeTransparencyGate,
    0.90,
    1.10,
  );
  let sandbarTint = vec3<f32>(0.64, 0.68, 0.56) * refractedRipple;
  let coralLagoonTint =
    mix(vec3<f32>(0.04, 0.34, 0.44), vec3<f32>(0.16, 0.58, 0.60), reefShoalPattern) *
    refractedRipple;
  let turbidEstuaryTint = vec3<f32>(0.18, 0.28, 0.22);
  let shallowFloorSynth = mix(
    mix(sandbarTint, coralLagoonTint, smoothstep(2.0, 10.5, waterDepth)),
    turbidEstuaryTint,
    sedimentGate,
  );
  let shallowShoreShelf = 1.0 - smoothstep(0.32, 0.44, waterMaskValue);
  let swampTanninBody =
    vec3<f32>(0.085, 0.052, 0.016) + vec3<f32>(0.145, 0.088, 0.022) * cosSun;
  let glacialFjordBody =
    mix(
      vec3<f32>(0.05, 0.43, 0.53),
      vec3<f32>(0.22, 0.62, 0.60),
      shallowShoreShelf,
    ) *
    (0.45 + 0.55 * cosSun) +
    glacialRockFlourGlow * 0.28;
  let riftGrabenBody =
    mix(
      vec3<f32>(0.018, 0.095, 0.26),
      vec3<f32>(0.06, 0.34, 0.46),
      shallowShoreShelf,
    ) *
    (0.45 + 0.55 * cosSun);
  let hypersalineBrineBody =
    mix(
      vec3<f32>(0.12, 0.50, 0.48),
      vec3<f32>(0.03, 0.24, 0.36),
      smoothstep(0.46, 0.58, waterMaskValue),
    ) *
    (0.45 + 0.55 * cosSun);
  let turbidWaterBody = mix(
    mix(
      shallowWaterColor * 0.52 + gordonEquilibriumAlbedo * (0.20 + 0.32 * cosSun) + glacialRockFlourGlow * 0.45,
      vec3<f32>(0.14, 0.25, 0.21),
      smoothstep(1.4, 2.0, bathyTensor.y),
    ),
    swampTanninBody,
    swampCdomWeight * 0.92,
  );
  let nearSurfaceTrans = clamp(camera.waterCameraControl.x, 0.0, 1.0);
  let proximityTransparency = (1.0 - smoothstep(2.0, 480.0, camAlt)) * nearSurfaceTrans * (1.0 - 0.35 * surfaceFresnel);
  let seaLevelColumnPurity = (1.0 - smoothstep(18.0, 85.0, camAlt)) * smoothstep(0.50, 0.62, waterMaskValue) * nonVegetationGate * (1.0 - proximityTransparency * 0.92);
  // Wave-peak-to-trough subsurface thickness translucency:
  // troughs deepen toward cobalt-sapphire while elevated wave crests glow emerald-cyan.
  let crestHeightProxy = clamp(
    (1.0 - tsPerturbationRatio) * 7.5 + max(dot(waterNormal.xy, sunDirEC.xy), 0.0) * 0.42,
    0.0,
    1.0,
  );
  let waterDetailScale = clamp(1.0 + camera.hdrControl.z * 0.45, 0.65, 1.85);
  let harborTranslucencyDamp = mix(0.38, 1.0, smoothstep(180.0, 1800.0, distance));
  let crestToTroughTranslucency =
    mix(vec3<f32>(-0.006, -0.012, -0.018), vec3<f32>(0.022, 0.26, 0.34), crestHeightProxy) *
    (0.35 + 0.65 * seaLevelColumnPurity) *
    flightToSurfaceHandover *
    (1.0 - swampCdomWeight * 0.85) *
    waterDetailScale *
    harborTranslucencyDamp;
  let duckweedBasePalette = mix(
    vec3<f32>(0.15, 0.28, 0.06),
    vec3<f32>(0.28, 0.44, 0.10),
    smoothstep(0.42, 0.82, duckweedPatchNoise),
  );
  let duckweedColor =
    mix(duckweedBasePalette, vec3<f32>(0.26, 0.19, 0.07), frondMicro * 0.32) *
    (0.45 + 0.55 * cosSun);
  let waveSlopeContrast = clamp(
    dot(waterNormal - normalEC, normalize(sunDirEC - viewDir * 0.45)) * 2.2,
    -0.18,
    0.24,
  );
  let openOceanWaterBody =
    mix(
      turbidWaterBody,
      deepColor,
      (1.0 - exp(-0.045 * waterDepth)) *
        (1.0 - swampCdomWeight * 0.92) *
        (1.0 - glacialLakeWeight * 0.92) *
        (1.0 - hypersalineWeight * 0.85),
    );
  let multiBiomeBody =
    mix(
      mix(
        mix(openOceanWaterBody, glacialFjordBody, glacialLakeWeight),
        riftGrabenBody + riftMethaneIce,
        riftLakeWeight,
      ),
      hypersalineBrineBody,
      hypersalineWeight,
    ) *
      (1.0 + waveSlopeContrast * (1.0 - swampCdomWeight * 0.75)) +
    crestToTroughTranslucency;
  let rawWaterBodyColor =
    mix(multiBiomeBody, duckweedColor, swampDuckweedMat) *
    diurnalWaterIllum;
  let shallowShelfFactor = 1.0 - smoothstep(2.0, 45.0, waterDepth);
  let aerialGlintWash =
    foreshoreGlintWash *
    (1.0 - nonSwampBiomeWeight) *
    smoothstep(0.18, 0.88, waterMaskValue) *
    (1.0 - smoothstep(2.0, 8.0, bedHeight)) *
    (1.0 - smoothstep(2800.0, 4500.0, camAlt)) *
    imageryWaterGate *
    0.18;
  let unlitNightImageryDim = mix(
    1.0,
    0.22 + 0.14 * moonUpGate,
    nightBiolumGate * select(1.0, 0.0, tile.hsbShift.w < 1.0),
  );
  let diurnalSkyAuthority = clamp(
    max(sunHorizonWarmth * 0.78, twilightBlueHourGate * 0.84),
    0.0,
    1.0,
  );
  let orbitDepthFilter = smoothstep(18000.0, 90000.0, camAlt);
  let oceanReflScale = clamp(getOceanReflectivity() / 0.04, 0.20, 2.5);
  let imageryCoastBlend =
    (1.0 - orbitDepthFilter) *
    (1.0 - clamp(multiBiomeGate * 2.2, 0.0, 1.0)) *
    (1.0 - diurnalSkyAuthority * 0.75) *
    (1.0 - nightBiolumGate * 0.75);
  let imageryHarmonizedBody =
    baseColor * vec3<f32>(0.82, 0.95, 1.04) * diurnalWaterIllum +
    rawWaterBodyColor * 0.22 +
    crestToTroughTranslucency * 0.65;
  let waterBodyColor = mix(
    rawWaterBodyColor,
    imageryHarmonizedBody,
    imageryCoastBlend * (1.0 - seaLevelColumnPurity * 0.80) * 0.42,
  );
  var diurnalBaseTint = vec3<f32>(unlitNightImageryDim);
  if (diurnalSkyAuthority > 1.0e-4) {
    let horizonBodyTint = mix(
      vec3<f32>(0.64, 0.88, 1.14),
      vec3<f32>(0.88, 1.04, 1.06),
      goldenHourGate,
    );
    let twilightBodyTint = mix(
      vec3<f32>(0.46, 0.62, 1.18),
      vec3<f32>(0.54, 0.60, 1.16),
      eastWestSunriseFactor,
    );
    diurnalBaseTint =
      mix(
        mix(vec3<f32>(1.0), horizonBodyTint, sunHorizonWarmth * 0.65),
        twilightBodyTint,
        twilightBlueHourGate * 0.78,
      ) * unlitNightImageryDim;
  }
  let isCarbonateShoal =
    smoothstep(0.04, 0.18, reefTurquoiseBoost) *
    (1.0 - smoothstep(12.0, 28.0, waterDepth));
  let nonShoalOcean = 1.0 - isCarbonateShoal * 0.88;
  let deglintedBase = mix(
    baseColor * diurnalBaseTint,
    waterBodyColor * diurnalBaseTint,
    max(aerialGlintWash * 0.92, diurnalSkyAuthority * 0.64),
  );

  let baseLuma = dot(deglintedBase, vec3<f32>(0.299, 0.587, 0.114));
  let synthFloorBlend =
    benthicVisibility * (1.0 - smoothstep(0.06, 0.22, baseLuma)) * 0.68;
  let refractedBase = deglintedBase * mix(1.0, refractedRipple, benthicVisibility * 0.35);
  let effectiveBedColor = mix(refractedBase, shallowFloorSynth * diurnalWaterIllum, synthFloorBlend);

  let physicalBedAtten = (1.0 - darkening * (1.0 - 0.65 * benthicVisibility)) * transmittance;
  let imageryPreservingAtten = mix(
    physicalBedAtten,
    vec3<f32>(0.90, 0.96, 1.01),
    imageryCoastBlend * 0.82,
  );
  let attenuatedBed = effectiveBedColor * imageryPreservingAtten;
  let coastalOpacityRamp = smoothstep(0.48, 0.58, waterMaskValue);
  let baseTransWeight =
    mix(transmittance.g, transmittance.b, 0.35) *
    (1.0 - 0.72 * surfaceFresnel * closeTransparencyGate) *
    (1.0 - seaLevelColumnPurity * 0.94);
  let grazingObliqueWater =
    smoothstep(5500.0, 13000.0, distance) *
    (1.0 - smoothstep(0.18, 0.46, cosView)) *
    smoothstep(0.65, 0.90, waterMaskValue) *
    smoothstep(4.5, 14.0, waterDepth) *
    nonShoalOcean;

  // Stratospheric & Orbital Mesoscale Swell + In-Flight & Orbital Beer-Lambert Transmittance
  let mesoBandWeight =
    smoothstep(9000.0, 24000.0, camAlt) *
    (1.0 - smoothstep(180000.0, 650000.0, camAlt)) *
    evaluateGlobeWaveNyquistWeight(euvFootNorm * 6800.0);
  var mesoSurfaceMod = vec3<f32>(0.0);
  if (mesoBandWeight > 1.0e-4) {
    let mesoStochastic = evaluateStochasticWaveField(worldGroupRep, underwaterClock * 0.35, vec2<f32>(0.0));
    let mesoMetric = vec2<f32>(
      (sphereDir.x - sphereDir.y) * 0.70710678,
      sphereDir.z + (sphereDir.x + sphereDir.y) * 0.35,
    ) * ellipsoidMeanRadius();
    let mesoWarp = vec2<f32>(
      sin(mesoMetric.y * 0.00025 + cos(mesoMetric.x * 0.00022)),
      cos(mesoMetric.x * 0.00024 - sin(mesoMetric.y * 0.00027)),
    ) + mesoStochastic.xy * 1.45;
    let mesoPos = mesoMetric + mesoWarp * 340.0;
    let mesoSwellNyquist = 1.0 - smoothstep(0.22, 0.48, max(max(length(euvDx), length(euvDy)) * 8500.0, 0.0));
    let mesoSwellWave =
      (0.52 * sin(mesoPos.x * 0.0011 + mesoPos.y * 0.00075 - underwaterClock * 0.25) +
        0.48 * cos(mesoPos.x * 0.00065 - mesoPos.y * 0.00125 + underwaterClock * 0.18)) *
      mesoSwellNyquist *
      mesoStochastic.z +
      mesoStochastic.w * 0.35;
    let mesoWindStreak =
      0.5 +
      0.32 * sin(mesoPos.x * 0.00042 + mesoPos.y * 0.00031 + 0.45 * cos(mesoPos.x * 0.00028 - mesoPos.y * 0.00036)) +
      0.18 * cos(mesoPos.x * 0.00085 - mesoPos.y * 0.00064);
    mesoSurfaceMod =
      vec3<f32>(0.010, 0.022, 0.036) *
      (mesoSwellWave * 0.38 + (mesoWindStreak - 0.5) * 0.68 * mesoStochastic.z) *
      mesoBandWeight *
      highlightFade;
  }

  let coastalSwellBand =
    smoothstep(160.0, 900.0, camAlt) *
    (1.0 - smoothstep(8000.0, 24000.0, camAlt)) *
    (1.0 - smoothstep(0.52, 0.72, waterMaskValue)) *
    shoreTransitionGate *
    evaluateGlobeWaveNyquistWeight(euvFootNorm * OCEAN_OCTAVE_REPEATS_1);
  var coastalSwellTrain: f32 = 0.0;
  if (coastalSwellBand > 1.0e-4) {
    let swellStochastic = evaluateStochasticWaveField(worldGroupRep, underwaterClock, vec2<f32>(0.0));
    let swellPhase = fract(worldRep1) * 6.2831853;
    coastalSwellTrain =
      sin(
        swellPhase.x +
          swellPhase.y +
          (swellStochastic.x + swellStochastic.y) * 0.90 +
          (waveTangentSlope.x - waveTangentSlope.y) * 2.4 -
          underwaterClock * 1.15,
      ) *
      swellStochastic.z *
      coastalSwellBand *
      0.42;
  }

  let coastalHomogenizeGate = max(
    max(
      clamp(multiBiomeGate * 2.5, 0.0, 1.0),
      smoothstep(45.0, 90.0, bedHeight) * smoothstep(0.35, 0.65, waterMaskValue) * 0.92,
    ),
    max(
      smoothstep(0.24, 0.94, waterMaskValue) * smoothstep(35.0, 140.0, waterDepth) * 0.24,
      grazingObliqueWater * 0.92,
    ),
  );
  let elevatedInlandBasin = select(
    0.0,
    smoothstep(0.35, 0.65, waterMaskValue),
    isHydroLake || bedHeight > 45.0,
  );
  let inFlightDepthColumn =
    max(
      max(
        max(
          smoothstep(1.8, 8.5, waterDepth) * coastalHomogenizeGate,
          elevatedInlandBasin * 0.88,
        ),
        max(
          smoothstep(0.24, 0.94, waterMaskValue) * smoothstep(35.0, 140.0, waterDepth) * nonShoalOcean * 0.22,
          grazingObliqueWater * 0.88,
        ),
      ) *
        (1.0 - clamp(reefTurquoiseBoost * isCarbonateShoal * 2.8, 0.0, 0.92)),
      aerialGlintWash * 0.35,
    ) *
    (1.0 - isCarbonateShoal * 0.88) *
    smoothstep(8.0, 450.0, camAlt) *
    (1.0 - orbitDepthFilter);
  let columnFilterWeight = clamp(
    max(orbitDepthFilter, max(inFlightDepthColumn * 0.58, aerialGlintWash * 0.55)),
    0.0,
    1.0,
  );
  let spectralFilter = mix(
    vec3<f32>(1.0, 1.0, 1.0),
    vec3<f32>(
      mix(0.36, 0.90, shallowShelfFactor),
      mix(0.72, 0.98, shallowShelfFactor),
      mix(0.94, 1.04, shallowShelfFactor),
    ),
    columnFilterWeight,
  );
  let deepSapphireFloor = vec3<f32>(0.016, 0.068, 0.165) * (0.35 + 0.65 * cosSun) * diurnalWaterIllum;
  let inFlightVolumeScatter =
    vec3<f32>(0.014, 0.092, 0.172) *
    (0.40 + 0.60 * cosSun) *
    diurnalWaterIllum *
    inFlightDepthColumn *
    0.34;
  let shoalReefKeep = 1.0 - inFlightDepthColumn * nonShoalOcean * 0.85;
  let microAtollRim =
    vec3<f32>(0.028, 0.18, 0.22) *
    smoothstep(0.02, 0.24, reefTurquoiseBoost) *
    (1.0 - smoothstep(0.20, 0.44, reefTurquoiseBoost)) *
    shoalReefKeep *
    max(orbitDepthFilter, inFlightDepthColumn);
  let inFlightWaterFloor =
    mix(waterBodyColor * diurnalBaseTint * 0.72, deepSapphireFloor, orbitDepthFilter) *
    max(orbitDepthFilter, inFlightDepthColumn);
  let filteredImageryBase =
    max(mix(deglintedBase, effectiveBedColor, synthFloorBlend) * spectralFilter, inFlightWaterFloor) +
    inFlightVolumeScatter +
    vec3<f32>(0.0, 0.10, 0.14) * reefTurquoiseBoost * shoalReefKeep * max(orbitDepthFilter, inFlightDepthColumn) +
    microAtollRim +
    haliteSaltCrustRim +
    vec3<f32>(0.010, 0.024, 0.036) * coastalSwellTrain * highlightFade +
    mesoSurfaceMod;
  let oceanColumnHomogenize = max(
    inFlightDepthColumn * mix(0.10, 0.55 * coastalHomogenizeGate, nonShoalOcean),
    max(aerialGlintWash * 0.45, diurnalSkyAuthority * 0.62),
  ) * (1.0 - proximityTransparency * 0.78);
  let spectralFilteredImagery = mix(
    filteredImageryBase,
    waterBodyColor * diurnalBaseTint + inFlightVolumeScatter * 0.65,
    oceanColumnHomogenize,
  );

  var polarIceAndGlacial = vec4<f32>(0.0);
  if (abs(sphereDir.z) > 0.805 && waterMaskValue > 0.40) {
    polarIceAndGlacial = computePolarSeaIceAndGlacialPlume(positionMC, uv, waterMaskValue);
  }
  let verifiedSedimentWater = sedimentGate * imageryWaterGate * blueOverRedGate;
  let inFlightImageryKeep =
    max(smoothstep(55.0, 240.0, camAlt), proximityTransparency * 0.92) *
    (1.0 - smoothstep(650000.0, 1500000.0, camAlt)) *
    (1.0 - aerialGlintWash * 0.48) *
    (1.0 - elevatedInlandBasin * 0.80) *
    (1.0 - grazingObliqueWater * 0.86) *
    (1.0 - nightBiolumGate * 0.65) *
    (1.0 - diurnalSkyAuthority * 0.78) *
    (1.0 - max(verifiedSedimentWater * 0.78, polarIceAndGlacial.w * 0.85));
  let transWeight = clamp(
    mix(
      mix(
        mix(baseTransWeight, 1.0 - seaLevelColumnPurity * 0.94, (1.0 - coastalOpacityRamp) * closeTransparencyGate),
        mix(0.86, 0.76, nearSurfaceTrans),
        inFlightImageryKeep,
      ),
      0.96,
      proximityTransparency,
    ) * (1.0 - nightBiolumGate * 0.65),
    0.0,
    1.0,
  );
  let riftShelfFade = smoothstep(0.45, 0.56, waterMaskValue);
  let riftOpticalScale = mix(0.32, 0.96, riftShelfFade);
  let glacialOpticalScale = 0.92;
  let biomeOpticalAuthority = clamp(
    swampCdomWeight * 0.94 +
      glacialLakeWeight * glacialOpticalScale +
      riftLakeWeight * riftOpticalScale +
      hypersalineWeight * 0.22 * smoothstep(0.55, 0.80, waterMaskValue) +
      verifiedSedimentWater * 0.78,
    0.0,
    1.0,
  );
  let rawBlendedBase = mix(
    mix(
      mix(
        waterBodyColor * diurnalBaseTint,
        attenuatedBed,
        transWeight * (1.0 - max(aerialGlintWash * 0.45, oceanColumnHomogenize * 0.55)),
      ),
      spectralFilteredImagery,
      inFlightImageryKeep * 0.88,
    ),
    waterBodyColor * diurnalBaseTint + haliteSaltCrustRim,
    biomeOpticalAuthority,
  );
  let baySeaLevelGate = max(imageryWaterGate, seaLevelColumnPurity);
  let effectiveCoastalGate = max(
    max(
      baySeaLevelGate,
      verifiedSedimentWater *
        (1.0 - smoothstep(0.4, 2.0, bedHeight)) *
        smoothstep(0.32, 0.52, waterMaskValue),
    ),
    polarIceAndGlacial.w * greenCanopyReject,
  );
  let polarBlendedBase = mix(
    rawBlendedBase,
    polarIceAndGlacial.xyz * diurnalWaterIllum,
    polarIceAndGlacial.w,
  );

  // Grazing-angle dielectric Fresnel sky reflection coupled with local terrain,
  // cliff, and riparian canopy horizon-cone reflection (`localHorizonReflection`),
  // cat's-paw gusts, surfactant slicks, and intertidal wet-mudflat thin-film sheen.
  let reflectRayEC = reflect(-viewDir, waterNormal);
  let reflectElev = clamp(dot(reflectRayEC, normalEC), -0.25, 1.0);
  let shoreHorizonGate =
    (1.0 - smoothstep(0.42, 0.52, waterMaskValue)) *
    (1.0 - smoothstep(0.06, 0.34, reflectElev)) *
    (1.0 - glacialLakeWeight) *
    flightToSurfaceHandover;
  let canopyCliffTint =
    mix(vec3<f32>(0.08, 0.19, 0.10), vec3<f32>(0.18, 0.16, 0.14), smoothstep(0.3, 2.5, bedHeight)) *
    (0.35 + 0.65 * cosSun) *
    diurnalWaterIllum;
  let waveSlopeReflect = clamp(
    waterNormalDeltaLen * 9.5 + oneMinusTsRatio * 4.5,
    0.0,
    1.0,
  );
  let nvSky = clamp(nDotVWater, 0.0, 1.0);
  let daySkyTint = mix(
    vec3<f32>(0.52, 0.72, 0.92),
    vec3<f32>(0.14, 0.34, 0.62) * (1.0 + 0.14 * solarNoonGate),
    nvSky / (nvSky + 0.25 * (1.0 - nvSky)),
  );
  let rawNightSkyTint =
    mix(vec3<f32>(0.08, 0.15, 0.28), vec3<f32>(0.02, 0.05, 0.12), nDotVWater) *
    (0.42 + 0.68 * moonUpGate * (1.0 - 0.58 * smoothstep(10000.0, 55000.0, camAlt))) *
    min(nocturnalBoost, 2.2);
  let nightSkyTint = evaluateNocturnalHorizonHazeSeparation(
    rawNightSkyTint,
    distance,
    nightBiolumGate * (1.0 - twilightBlueHourGate),
  );
  var goldenHorizonTintOut = vec3<f32>(0.0);
  var twilightSkyTintOut = vec3<f32>(0.0);
  if (sunHorizonWarmth > 1.0e-4 || twilightBlueHourGate > 1.0e-4) {
    let sunAzimuthAlign = clamp(
      dot(
        normalize(reflectRayEC - normalEC * dot(reflectRayEC, normalEC) + vec3<f32>(1.0e-5)),
        normalize(sunDirEC - normalEC * dot(sunDirEC, normalEC) + vec3<f32>(1.0e-5)),
      ),
      0.0,
      1.0,
    );
    let sunAzimuthAlignCurve = sunAzimuthAlign * mix(0.82, 1.0, sunAzimuthAlign);
    let sunriseHorizonTint =
      mix(
        vec3<f32>(0.56, 0.58, 0.82),
        vec3<f32>(1.14, 0.72, 0.56),
        sunAzimuthAlignCurve,
      ) *
      (0.45 + 0.55 * (1.0 - nDotVWater)) *
      terminatorCompBoost;
    let sunsetDeepTint = mix(
      vec3<f32>(0.62, 0.44, 0.72),
      vec3<f32>(1.28, 0.54, 0.22),
      sunAzimuthAlignCurve,
    );
    let goldenWarmTint = mix(
      vec3<f32>(0.58, 0.62, 0.80),
      vec3<f32>(1.18, 0.80, 0.44),
      sunAzimuthAlignCurve,
    );
    let sunsetHorizonTint =
      mix(sunsetDeepTint, goldenWarmTint, goldenHourGate) *
      (0.45 + 0.55 * (1.0 - nDotVWater)) *
      terminatorCompBoost;
    let goldenHorizonTint = mix(sunsetHorizonTint, sunriseHorizonTint, eastWestSunriseFactor);
    goldenHorizonTintOut = goldenHorizonTint;
    let twilightSkyTint =
      mix(
        vec3<f32>(0.14, 0.26, 0.66),
        mix(vec3<f32>(0.48, 0.24, 0.58), vec3<f32>(0.64, 0.36, 0.66), eastWestSunriseFactor),
        0.35 + 0.65 * sunAzimuthAlign,
      ) *
      terminatorCompBoost;
    twilightSkyTintOut = twilightSkyTint;
  }
  let skyReflectTint = mix(
    mix(
      mix(daySkyTint, goldenHorizonTintOut, sunHorizonWarmth * 0.88),
      nightSkyTint,
      nightBiolumGate * (1.0 - twilightBlueHourGate),
    ),
    twilightSkyTintOut,
    twilightBlueHourGate * 0.90,
  );
  let diurnalBodyHorizonGlow =
    (goldenHorizonTintOut * sunHorizonWarmth * 0.16 +
      twilightSkyTintOut * twilightBlueHourGate * 0.14) *
    (0.18 + 0.82 * waveSlopeReflect);
  let blendedBase = mix(
    baseColor,
    polarBlendedBase * mix(1.0, terminatorCompBoost * 0.72, diurnalSkyAuthority) + diurnalBodyHorizonGlow,
    effectiveCoastalGate,
  );
  let localHorizonReflection = mix(
    skyReflectTint,
    canopyCliffTint,
    clamp(shoreHorizonGate * (0.45 + 0.45 * swampCdomWeight) * (1.0 - diurnalSkyAuthority * 0.75), 0.0, 0.78),
  );
  let diurnalFresnel = mix(
    surfaceFresnel,
    max(surfaceFresnel, (0.14 + 0.28 * waveSlopeReflect) + 0.22 * (1.0 - nDotVWater)),
    diurnalSkyAuthority,
  );
  let seaLevelSkyBoost =
    mix(0.78, mix(0.24, 0.48, diurnalSkyAuthority), inFlightImageryKeep) *
    (0.82 + 0.36 * catsPawGust) *
    slickDamping *
    (1.0 - swampDuckweedMat * 0.88) *
    (1.0 - polarIceAndGlacial.w * 0.75) *
    (1.0 - proximityTransparency * cosView * 0.62);
  let intertidalMudflatSheen =
    localHorizonReflection *
    diurnalFresnel *
    sedimentGate *
    smoothstep(0.04, 0.25, bedHeight) *
    (1.0 - smoothstep(0.44, 0.58, waterMaskValue)) *
    0.34;
  let regionalSkyHandover = max(
    flightToSurfaceHandover,
    (1.0 - smoothstep(10000.0, 42000.0, distance)) * 0.36,
  );
  let fresnelSkyContribution =
    (localHorizonReflection * diurnalFresnel * seaLevelSkyBoost * oceanReflScale * regionalSkyHandover * coastalEffectiveMask +
     intertidalMudflatSheen * effectiveCoastalGate +
     biogenicIridescence) *
    highlightFade *
    oceanTransition;

  // Foam-shadowed seafloor caustics (9.7) gated on steep downward viewing angles
  // so grazing-angle sea-level waves stay free of seafloor caustic blotches.
  let foamCausticShadow = 1.0 - clamp(foamFactor * 0.75, 0.0, 0.75);
  let steepDownwardViewGate = smoothstep(0.42, 0.78, cosView);
  var benthicOptics = vec3<f32>(0.0);
  if (
    steepDownwardViewGate * effectiveCoastalGate > 1.0e-4 &&
    distance < 450.0 &&
    (waterDepth < 55.0 || camAlt > 15.5)
  ) {
    let causticWorldPhase = fract(worldRep3) * 6.2831853;
    let periodicCausticUV =
      vec2<f32>(sin(causticWorldPhase.x), cos(causticWorldPhase.y)) * 0.45 +
      waveTangentSlope * 0.25;
    // The lens waterline and droplets belong to the camera, so they read the
    // fragment's offset from the eye (east/north, or eye-space (x, -z) when the
    // ENU frame is unset), not the world-locked caustic phase.
    let lensEnuFromEye = (camera.eyeToEnu * positionEC).xy;
    let lensEnuMeters = select(
      vec2<f32>(positionEC.x, -positionEC.z),
      lensEnuFromEye,
      dot(lensEnuFromEye, lensEnuFromEye) > 1.0e-2,
    );
    let lensUV = vec2<f32>(sin(lensEnuMeters.x * 0.35), cos(lensEnuMeters.y * 0.35)) * 0.45;
    benthicOptics =
      computeUnderwaterVerticalOpticsAndBenthic(
        waterDepth,
        normalEC,
        viewDir,
        sunDirEC,
        periodicCausticUV,
        lensUV,
        underwaterClock,
        distance,
      ) *
      (1.0 - surfaceFresnel * 0.85) *
      foamCausticShadow *
      steepDownwardViewGate *
      effectiveCoastalGate *
      oceanCloudColumnScale;
  }
  let waterOffset = (blendedBase - baseColor) * openWaterMask * oceanTransition;
  oceanContribution +=
    waterOffset * waterBodyScale +
    fresnelSkyContribution +
    benthicOptics * openWaterMask * oceanTransition;
  foamFactor =
    foamFactor *
    slickDamping *
    fetchWaveAttenuation *
    (1.0 - swampDuckweedMat) *
    (1.0 - polarIceAndGlacial.w) *
    oceanTransition;
  let dynamicWakeControl = clamp(camera.vesselWakeGate, 0.0, 1.0);
  let wakeDistGate = 1.0 - smoothstep(1800.0, 6500.0, distance);
  if (
    wakeDistGate > 1.0e-4 &&
    waterMaskValue > 0.54 &&
    dynamicWakeControl > 1.0e-3 &&
    effects.globeVesselWakeHeader.x > 0.5
  ) {
    let kelvinEnuFromEye = (camera.eyeToEnu * positionEC).xy;
    let kelvinWake = computeKelvinVesselWake(
      kelvinEnuFromEye,
      effects.globeVesselWakeHeader.y,
      waterMaskValue * coastalEffectiveMask * wakeDistGate * dynamicWakeControl,
    );
    oceanContribution += vec3<f32>(0.018, 0.065, 0.085) * kelvinWake.x * oceanTransition;
    foamFactor = max(foamFactor, kelvinWake.y * 0.78 * oceanTransition);
  }

  // Nighttime dinoflagellate bioluminescence on agitated coastal surf & whitecaps,
  // plus nearshore nocturnal coastal city-light reflection across wave facets.
  let biolumEmission =
    vec3<f32>(0.02, 0.72, 1.0) * foamFactor * nightBiolumGate * nocturnalBoost * 0.38;
  let coastalNightReflect =
    evaluateGlobeCoastalNightReflection(
      baseColor,
      getNightIntensity(),
      surfaceFresnel,
      waterNormal,
      normalEC,
      viewDir,
      waterMaskValue,
      nightBiolumGate,
      oceanCloudColumnScale,
      distance,
    ) *
    nocturnalBoost *
    oceanTransition;
  oceanContribution += biolumEmission + coastalNightReflect;

  // Foam: white overlay with green-white forward scatter at thin edges (9.4)
  // and grazing-angle crest spindrift mist (12.2).
  let foamEdgeScatter = vec3<f32>(0.60, 0.92, 0.82) * foamFactor * (1.0 - foamFactor) * 0.18;
  let oneMinusNDotV = 1.0 - nDotVWater;
  let crestSpindrift =
    vec3<f32>(0.76, 0.88, 0.96) *
    foamFactor *
    (oneMinusNDotV * oneMinusNDotV * oneMinusNDotV) *
    flightToSurfaceHandover *
    0.26;
  oceanContribution += foamEdgeScatter + crestSpindrift;
  let foamColor = vec3<f32>(0.88, 0.93, 0.96);

  var color = baseColor * waterBodyScale + oceanContribution;
  color = mix(color, foamColor * waterBodyScale, foamFactor);
  let rawViewCosUp = clamp(dot(normalEC, viewDir), 0.0, 1.0);
  let submergedEyePlanar = vec2<f32>(positionEC.x, -positionEC.z);
  color = computeSubmergedVolumeComposite(
    color,
    waterDepth,
    nDotVWater,
    waveTangentSlope,
    seabedMeters,
    submergedEyePlanar,
    rawViewCosUp,
    underwaterClock,
    distance,
    waterMaskValue,
    oceanTransition,
  );

  let gbufNormalMix = mix(0.36, 0.72, 1.0 - smoothstep(220.0, 950.0, distance));
  g_enhancedWaterNormalEC = normalize(mix(normalEC, waterNormal, gbufNormalMix));
  g_enhancedWaterRoughness = clamp(
    0.02 + foamFactor * 0.20,
    0.02,
    0.28,
  );
  return color;
//>>else
  // Classic WebGL-parity ocean styling, the default.
  // Faithful port of GlobeFS.glsl::computeWaterColor, non-HDR path L807-878.
  // The gate covers styling only: the shared wave march above has already
  // produced the perturbed eye-space normal (`waterNormal`, WebGL's
  // `enuToEye * normalTangentSpace`) and `tsPerturbationRatio` (WebGL's
  // `normalTangentSpace.z`), so both branches ride identical waves and differ
  // only in how they derive colour. This branch reproduces WebGL's shading
  // model — imagery preserved, with wave-diffuse, non-diffuse and Phong
  // specular added — and omits the WebGPU-only additions (foam whitecaps,
  // subsurface scattering, GGX, deep colour), so default water reads like
  // WebGL water. WebGPU tone-maps HDR downstream, so like the enhanced branch
  // this does not reproduce the WebGL `#ifdef HDR` composition. See
  // WebGPUShaderDefines.ShaderDefineHi.ENHANCED_OCEAN.
  let classicWaveHighlightColor = vec3<f32>(0.3, 0.45, 0.6);
  // czm_getLambertDiffuse(sunDirEC, waterNormal) * maskValue (GlobeFS L849).
  let classicDiffuseIntensity =
    max(dot(waterNormal, sunDirEC), 0.0) * waterMaskValue;
  // diffuseHighlight = waveHighlightColor * diffuseIntensity * (1 - fade)
  // (GlobeFS L850). `lightingFade` is WebGL's atmosphere camera-distance
  // `fade` (the SAME clamp GlobeFS L428 computes, passed by the caller).
  let classicDiffuseHighlight =
    classicWaveHighlightColor *
    classicDiffuseIntensity *
    (1.0 - clamp(lightingFade, 0.0, 1.0));
  // nonDiffuseHighlight: only under SHOW_OCEAN_WAVES (GlobeFS L852-859 #ifdef);
  // the #else path is vec3(0.0), reproduced by leaving the var at zero when
  // waves are off. Mix factor is the mask-scaled `diffuseIntensity` (GlobeFS
  // L856), NOT the raw NdotL.
  var classicNonDiffuseHighlight = vec3<f32>(0.0);
  if (showOceanWaves) {
    classicNonDiffuseHighlight = mix(
      classicWaveHighlightColor * 5.0 * (1.0 - tsPerturbationRatio),
      vec3<f32>(0.0),
      classicDiffuseIntensity,
    );
  }
  // czm_getSpecular(sunDirEC, viewDir, waterNormal, 10) (GlobeFS L862):
  //   pow(max(dot(reflect(-L, N), V), 0), 10)
  let classicToReflectedLight = reflect(-sunDirEC, waterNormal);
  let classicSpecularIntensity =
    pow(max(dot(classicToReflectedLight, viewDir), 0.0), 10.0);
  // surfaceReflectance = mix(0, mix(zoomedOut, oceanSpec, waveIntensity), mask)
  //   = mix(zoomedOut, oceanSpec, waveIntensity) * mask (GlobeFS L863).
  // waveIntensity = waveFade(70000, 1e6, |positionToEyeEC|)
  //   = pow(1 - clamp((len-70000)/(1e6-70000),0,1), 5) (GlobeFS L782-786, L816).
  let classicPositionToEyeECLength = length(positionEC);
  let classicWaveFadeLin = clamp(
    (classicPositionToEyeECLength - 70000.0) / (1000000.0 - 70000.0),
    0.0,
    1.0,
  );
  let classicWaveIntensity = pow(1.0 - classicWaveFadeLin, 5.0);
  // `camera.lighting.w` mirrors WebGL's u_zoomedOutOceanSpecularIntensity
  // (Globe.beginFrame — 0.4 with ground atmosphere, 0.5 otherwise, 0 outside
  // SCENE3D); the GLSL const oceanSpecularIntensity = 0.5 (GlobeFS L800).
  let classicSurfaceReflectance =
    mix(camera.lighting.w, 0.5, classicWaveIntensity) * waterMaskValue;
  let classicSpecular = classicSpecularIntensity * classicSurfaceReflectance;
  // Celestial reflection, the same runtime-gated addition the enhanced arm
  // above carries. Both arms take it because only one of them is ever
  // compiled: `ENHANCED_OCEAN` is a preprocessor define and
  // `Globe.enableEnhancedOcean` defaults false, so the classic branch here is
  // the ocean a default globe actually draws. Porting one arm would have left
  // the feature unreachable from the default scene.
  // Non-HDR composition: imagery + all three highlight terms (GlobeFS L875).
  var classicColor = baseColor +
    classicDiffuseHighlight +
    classicNonDiffuseHighlight +
    vec3<f32>(classicSpecular);
  if (camera.celestialControl.x > 0.0) {
    classicColor += computeCelestialWaterSpecular(
      waterNormal,
      viewDir,
      sunDirEC,
      normalEC,
      classicWaveIntensity,
      waterMaskValue);
  }
  return classicColor;
//>>endif
}

//>>ifdef ENHANCED_OCEAN
// Exact unpolarized dielectric Fresnel reflectance for air-to-water (eta ≈ 1.333333)
// and water-to-air interfaces: the Fresnel equations for unpolarized light,
// F = (Rs^2 + Rp^2) / 2 with Rs and Rp from Snell's law (total internal
// reflection returns 1).
fn fresnelDielectric(cosI: f32, eta: f32) -> f32 {
  let c = clamp(cosI, 0.0, 1.0);
  let sin2T = (1.0 - c * c) / (eta * eta);
  if (sin2T >= 1.0) {
    return 1.0;
  }
  let cosT = sqrt(max(0.0, 1.0 - sin2T));
  let rS = (c - eta * cosT) / max(c + eta * cosT, 1.0e-5);
  let rP = (eta * c - cosT) / max(eta * c + cosT, 1.0e-5);
  return clamp(0.5 * (rS * rS + rP * rP), 0.0, 1.0);
}

// Compute subsurface scattering approximation for ocean water.
// Combines narrow forward rim scattering with a broad forward-scatter lobe
// max(0, dot(sunDir, -viewDir) + 0.3)^2 and (1 - Fresnel) transmission so
// backlit and cross-lit wave crests glow emerald-cyan.
fn computeSubsurfaceScattering(
  viewDir: vec3<f32>,
  sunDir: vec3<f32>,
  normalEC: vec3<f32>,
) -> vec3<f32> {
  let VdotL = max(dot(viewDir, -sunDir), 0.0);
  let VdotL2 = VdotL * VdotL;
  let broadForward = max(0.0, dot(sunDir, -viewDir) + 0.3);
  let broadLobe = broadForward * broadForward * 0.14;
  let scatter = (VdotL2 * VdotL2) * 0.15 + broadLobe;
  let sssColor = vec3<f32>(0.04, 0.28, 0.36);
  let cosV = clamp(dot(viewDir, normalEC), 0.0, 1.0);
  let rimFactor = (1.0 - cosV) * (1.0 - fresnelDielectric(cosV, 1.333333) * 0.55);
  return sssColor * scatter * rimFactor;
}

// Direct-beam and diffuse-column cloud transmittance scales for enhanced ocean
// specular highlights, subsurface forward-scatter, and shallow benthic optics.
fn evaluateEnhancedOceanCloudScales(cloudTrans: f32) -> vec2<f32> {
  let t = clamp(cloudTrans, 0.0, 1.0);
  return vec2<f32>(t, 0.28 + 0.72 * t);
}

// Lekner and Dorf (1988, Appl. Opt. 27) nonlinear porous internal-reflection
// wet-substrate darkening for intertidal sand and rock (n_water^2 = 1.777).
fn evaluateLeknerDorfWetAlbedo(albedo: vec3<f32>, wetness: f32) -> vec3<f32> {
  let w = clamp(wetness, 0.0, 1.0);
  if (w <= 0.0) {
    return albedo;
  }
  let c = clamp(albedo, vec3<f32>(0.001, 0.001, 0.001), vec3<f32>(0.999, 0.999, 0.999));
  let wet = c / max(vec3<f32>(1.777, 1.777, 1.777) - c * 0.777, vec3<f32>(0.15, 0.15, 0.15));
  return albedo + (wet - albedo) * w;
}

// Nearshore 2D SWE swash runup amplification (.x) and breaking roller beach foam (.y).
// Returns (baseSwashRunup, 0.0) unchanged when SWE runup and roller foam are zero.
fn evaluateCoastalSweShorelineSwash(
  baseSwashRunup: f32,
  swashTime: f32,
  swashDistFade: f32,
  sweRunupM: f32,
  sweRollerFoam: f32,
  wetMask: f32,
) -> vec2<f32> {
  if (sweRunupM <= 0.0 && sweRollerFoam <= 0.0) {
    return vec2<f32>(baseSwashRunup, 0.0);
  }
  let swePhase = 0.5 + 0.5 * sin(swashTime * 2.2);
  let boostedRunup =
    baseSwashRunup +
    min(sweRunupM * 0.075 + sweRollerFoam * 0.025, 0.14) * swePhase * swashDistFade;
  let beachFoam = clamp(
    wetMask * (sweRollerFoam * 0.42 + min(sweRunupM, 1.5) * 0.14) * swashDistFade,
    0.0,
    0.68,
  );
  return vec2<f32>(boostedRunup, beachFoam);
}

// Stiles-Holladay / CIE disability-glare washout of dim star glints around the
// Moon's reflected direction, scaled by lunar phase and horizon clearance.
fn evaluateNocturnalLunarGlareAttenuation(
  reflectDir: vec3<f32>,
  moonDir: vec3<f32>,
  moonPhase: f32,
  upDir: vec3<f32>
) -> f32 {
  let phase = clamp(moonPhase, 0.0, 1.0);
  if (phase <= 1.0e-4 || dot(moonDir, moonDir) <= 1.0e-6) {
    return 1.0;
  }
  let moonN = normalize(moonDir);
  let moonUp = smoothstep(0.0, 0.0871557, dot(upDir, moonN));
  if (moonUp <= 0.0) {
    return 1.0;
  }
  let cosSep = clamp(dot(normalize(reflectDir), moonN), -1.0, 1.0);
  if (cosSep <= 0.0) {
    return 1.0;
  }
  let sinHalf2 = max(0.5 * (1.0 - cosSep), 0.0);
  let theta2 = 4.0 * sinHalf2 * (1.0 + 0.3333333 * sinHalf2);
  let stiles = (0.018 / (theta2 + 0.0022)) * (cosSep * cosSep);
  return 1.0 / (1.0 + clamp(stiles * phase * moonUp, 0.0, 12.0));
}

// Nearshore nocturnal coastal city-light reflection across wave-sloped water,
// weighted by dielectric Fresnel, vertical wave-slope streak elongation toward
// the viewer, shore-band decay, and overhead cloud transmittance.
fn evaluateGlobeCoastalNightReflection(
  imageryRgb: vec3<f32>,
  nightIntensity: f32,
  fresnel: f32,
  waterNormalEC: vec3<f32>,
  upEC: vec3<f32>,
  viewDirEC: vec3<f32>,
  waterMaskValue: f32,
  nightGate: f32,
  cloudScale: f32,
  distance: f32
) -> vec3<f32> {
  if (nightIntensity <= 0.0 || nightGate <= 1.0e-4 || distance >= 32000.0) {
    return vec3<f32>(0.0, 0.0, 0.0);
  }
  let shoreBand =
    smoothstep(0.02, 0.28, waterMaskValue) *
    (1.0 - smoothstep(0.46, 0.92, waterMaskValue)) *
    (1.0 - smoothstep(3500.0, 28000.0, distance));
  if (shoreBand <= 1.0e-4) {
    return vec3<f32>(0.0, 0.0, 0.0);
  }
  let cityLum = dot(max(imageryRgb, vec3<f32>(0.0, 0.0, 0.0)), vec3<f32>(0.2126, 0.7152, 0.0722));
  let citySource = smoothstep(0.03, 0.42, cityLum) * clamp(nightIntensity * 0.4, 0.0, 2.5);
  if (citySource <= 1.0e-4) {
    return vec3<f32>(0.0, 0.0, 0.0);
  }
  let viewHorizRaw = viewDirEC - upEC * dot(viewDirEC, upEC);
  let viewHorizLen = length(viewHorizRaw);
  let viewHoriz = select(upEC, viewHorizRaw / max(viewHorizLen, 1.0e-5), viewHorizLen > 1.0e-4);
  let slopeAlongView = abs(dot(waterNormalEC - upEC, viewHoriz));
  let streakBoost = 1.0 + 3.4 * clamp(slopeAlongView * 5.5, 0.0, 1.0);
  let warmTint = max(imageryRgb, vec3<f32>(0.0, 0.0, 0.0)) * 0.55 + vec3<f32>(1.0, 0.68, 0.34) * cityLum * 0.65;
  return warmTint * (citySource * clamp(fresnel, 0.02, 1.0) * streakBoost * shoreBand * clamp(nightGate, 0.0, 1.0) * clamp(cloudScale, 0.15, 1.0) * 0.32);
}

// Hillaire (2016) near-vs-far nocturnal horizon haze separation: keeps near-field
// nocturnal water (< 2 km) deep dark indigo while blending warm nocturnal horizon
// airglow smoothly across 2 km .. 35 km slant range.
fn evaluateNocturnalHorizonHazeSeparation(
  nightSkyColor: vec3<f32>,
  eyeDist: f32,
  nightWeight: f32
) -> vec3<f32> {
  let nw = clamp(nightWeight, 0.0, 1.0);
  if (nw <= 1.0e-4) {
    return nightSkyColor;
  }
  let farHaze = smoothstep(2000.0, 35000.0, max(eyeDist, 0.0));
  let nearScale = 0.52 + 0.48 * farHaze;
  let horizonAirglow = vec3<f32>(0.018, 0.026, 0.044) * farHaze;
  let separated = nightSkyColor * nearScale + horizonAirglow;
  return nightSkyColor + (separated - nightSkyColor) * nw;
}

// Procedural nocturnal bright-star microfacet glint splat on calm open water.
// Evaluates an octahedral upper-hemisphere star lattice rotated by sidereal
// phase with Planckian B-V color tinting, Kasten-Young (1989) spherical airmass
// chromatic slant extinction, and Tatarskii (1961) scintillation.
fn evaluateEnhancedGlobeStarGlint(
  reflectDirWC: vec3<f32>,
  normalEC: vec3<f32>,
  viewDirEC: vec3<f32>,
  upWC: vec3<f32>,
  roughness: f32,
  starGate: f32,
  siderealPhase: f32
) -> vec3<f32> {
  if (starGate <= 0.0 || dot(normalEC, viewDirEC) <= 0.0 || dot(reflectDirWC, upWC) <= 0.01) {
    return vec3<f32>(0.0, 0.0, 0.0);
  }
  let calmGate = 1.0 - smoothstep(0.03, 0.22, roughness);
  if (calmGate <= 0.0) {
    return vec3<f32>(0.0, 0.0, 0.0);
  }
  let cosP = cos(siderealPhase);
  let sinP = sin(siderealPhase);
  let celDir = normalize(
    vec3<f32>(
      reflectDirWC.x * cosP - reflectDirWC.y * sinP,
      reflectDirWC.x * sinP + reflectDirWC.y * cosP,
      reflectDirWC.z
    )
  );
  let invL1 = 1.0 / max(abs(celDir.x) + abs(celDir.y) + abs(celDir.z), 1.0e-6);
  let ox0 = celDir.x * invL1;
  let oy0 = celDir.y * invL1;
  let octX = select(ox0, (1.0 - abs(oy0)) * select(-1.0, 1.0, ox0 >= 0.0), celDir.z < 0.0);
  let octY = select(oy0, (1.0 - abs(ox0)) * select(-1.0, 1.0, oy0 >= 0.0), celDir.z < 0.0);
  let cellId = floor((vec2<f32>(octX, octY) * 0.5 + vec2<f32>(0.5, 0.5)) * 34.0);
  let r1 = sin(dot(cellId, vec2<f32>(127.1, 311.7))) * 43758.5453;
  let r2 = sin(dot(cellId, vec2<f32>(269.5, 183.3))) * 43758.5453;
  let r3 = sin(dot(cellId, vec2<f32>(419.2, 371.9))) * 43758.5453;
  let h1 = r1 - floor(r1);
  let h2 = r2 - floor(r2);
  let h3 = r3 - floor(r3);
  let presence = smoothstep(0.50, 0.995, h1);
  if (presence <= 0.0) {
    return vec3<f32>(0.0, 0.0, 0.0);
  }
  let starOct = ((cellId + vec2<f32>(0.22 + 0.56 * h2, 0.22 + 0.56 * h3)) / 34.0) * 2.0 - vec2<f32>(1.0, 1.0);
  let sz = 1.0 - abs(starOct.x) - abs(starOct.y);
  let sx = select(starOct.x, (1.0 - abs(starOct.y)) * select(-1.0, 1.0, starOct.x >= 0.0), sz < 0.0);
  let sy = select(starOct.y, (1.0 - abs(starOct.x)) * select(-1.0, 1.0, starOct.y >= 0.0), sz < 0.0);
  let starCel = normalize(vec3<f32>(sx, sy, sz));
  let starWorld = vec3<f32>(starCel.x * cosP + starCel.y * sinP, -starCel.x * sinP + starCel.y * cosP, starCel.z);
  let sinElev = clamp(dot(starWorld, upWC), 0.0, 1.0);
  if (sinElev <= 0.005) {
    return vec3<f32>(0.0, 0.0, 0.0);
  }
  let elevRad = 1.5707963 - sqrt(max(1.0 - sinElev, 0.0)) * (1.5707963 - 0.2121144 * sinElev + 0.0742610 * sinElev * sinElev);
  let elevDeg = elevRad * 57.2957795;
  let kyDenom = sinElev + 0.50572 * pow(max(elevDeg + 6.07995, 0.5), -1.6364);
  let airmass = clamp(1.0 / max(kyDenom, 0.02631579), 1.0, 38.0);
  let slantExtinction = exp2(-vec3<f32>(0.055, 0.105, 0.195) * (max(airmass - 1.0, 0.0) * 1.44269504));
  let horizonGate = smoothstep(0.008, 0.06, sinElev);
  let scintAmp = min(pow(airmass, 0.8333333), 6.0) * 0.035 * select(0.0, 1.0, abs(siderealPhase) > 1.0e-7);
  let scintMod = clamp(1.0 + scintAmp * sin(siderealPhase * 92000.0 + h1 * 37.7 + h2 * 19.3), 0.55, 1.45);
  let align = dot(reflectDirWC, starWorld);
  let coneSigma = 0.0022 + roughness * 0.045;
  let lobe = exp2(-max(1.0 - align, 0.0) / max(coneSigma * coneSigma, 1.0e-7) * 1.44269504);
  let bv = clamp(h3, 0.0, 1.0);
  let hotTint = vec3<f32>(0.74, 0.86, 1.0) + (vec3<f32>(1.0, 0.97, 0.90) - vec3<f32>(0.74, 0.86, 1.0)) * clamp(bv * 2.0, 0.0, 1.0);
  let starTint = (hotTint + (vec3<f32>(1.0, 0.78, 0.56) - hotTint) * clamp(bv * 2.0 - 1.0, 0.0, 1.0)) * slantExtinction;
  let magFlux = (0.18 + 1.65 * presence * presence) * lobe * calmGate * horizonGate * scintMod * starGate;
  return starTint * magFlux;
}

// Anisotropic wind-vector Cox and Munk (1954, J. Opt. Soc. Am. 44) orbital
// sunglint distribution for
// high-altitude and orbital regimes (> 70 km to 35,000+ km). Evaluates the
// directional sea-surface slope variance along local upwind and crosswind
// axes derived from planetary wind belts (trade winds, mid-latitude westerlies,
// and polar easterlies).
fn computeCoxMunkOrbitalGlint(
  normalEC: vec3<f32>,
  viewDir: vec3<f32>,
  sunDirEC: vec3<f32>,
  positionMC: vec3<f32>,
  enuToEye: mat3x3<f32>,
  waveIntensity: f32,
  waterMaskValue: f32,
  euvFootNorm: f32,
) -> vec3<f32> {
  let orbitWeight = clamp(1.0 - waveIntensity, 0.0, 1.0) * waterMaskValue;
  if (orbitWeight <= 1.0e-5) {
    return vec3<f32>(0.0);
  }
  let nDotL = dot(normalEC, sunDirEC);
  let nDotV = dot(normalEC, viewDir);
  if (nDotL <= 0.0 || nDotV <= 0.0) {
    return vec3<f32>(0.0);
  }
  let sphereNormalMC = normalize(positionMC);
  let sinLat = clamp(sphereNormalMC.z, -1.0, 1.0);
  let absLat = abs(sinLat);
  let latSign = select(-1.0, 1.0, sinLat >= 0.0);

  let tradeToWesterly = smoothstep(0.42, 0.58, absLat);
  let westerlyToPolar = smoothstep(0.80, 0.90, absLat);
  let windEast = mix(mix(-0.85, 0.88, tradeToWesterly), -0.90, westerlyToPolar);
  let windNorth = mix(
    mix(-0.52 * latSign, 0.47 * latSign, tradeToWesterly),
    -0.43 * latSign,
    westerlyToPolar
  );
  let mesoStreak = evaluateOrbitalWindMesoStreak(
    sphereNormalMC,
    sinLat,
    windEast,
    windNorth,
    euvFootNorm
  );
  let windSpeed =
    mix(mix(7.5, 10.5, tradeToWesterly), 8.0, westerlyToPolar) *
    (0.74 + 0.52 * mesoStreak);

  let upwindEC = normalize(enuToEye[0].xyz * windEast + enuToEye[1].xyz * windNorth);
  let crosswindEC = normalize(cross(normalEC, upwindEC));

  let halfVec = normalize(sunDirEC + viewDir);
  let nDotH = max(dot(normalEC, halfVec), 0.05);
  let vDotH = max(dot(viewDir, halfVec), 0.0);

  let sigmaUp2 = max(0.003 + 0.00316 * windSpeed, 1.0e-4);
  let sigmaCross2 = max(0.003 + 0.00192 * windSpeed, 1.0e-4);

  let slopeUp = dot(halfVec, upwindEC) / nDotH;
  let slopeCross = dot(halfVec, crosswindEC) / nDotH;
  let exponent =
    -0.5 * ((slopeUp * slopeUp) / sigmaUp2 + (slopeCross * slopeCross) / sigmaCross2);
  let pdf = exp(max(exponent, -40.0)) / (2.0 * PI * sqrt(sigmaUp2 * sigmaCross2));

  let omVdotH = 1.0 - vDotH;
  let omVdotH2 = omVdotH * omVdotH;
  let fresnel = 0.02 + 0.98 * (omVdotH2 * omVdotH2 * omVdotH);
  let nDotH4 = (nDotH * nDotH) * (nDotH * nDotH);
  let glintBrdf = (pdf * fresnel) / max(4.0 * nDotH4 * max(nDotV, 0.15), 1.0e-4);

  let glintScale =
    clamp(glintBrdf * 0.10, 0.0, 0.85) * camera.lighting.w * orbitWeight;
  return vec3<f32>(1.0, 0.96, 0.88) * glintScale;
}

// Shore-propagating breaking surf rollers, shore-normal wave refraction (-grad SDF),
// subsurface jade-emerald aerated bubble plumes (4.5 s decay), and asymmetric
// uprush/backwash wet-sand mirror swash with leading meniscus bead and contact shadow (9.5).
fn computeShoreSurfRollersAndSwash(
  waterMaskValue: f32,
  bedHeight: f32,
  time: f32,
  distance: f32,
  localEnuMeters: vec2<f32>,
) -> vec4<f32> {
  let surfDistFade = 1.0 - smoothstep(2500.0, 7500.0, distance);
  if (surfDistFade <= 1.0e-4 || waterMaskValue <= 0.34) {
    return vec4<f32>(0.0);
  }
  // Gate surf rollers on low-elevation coastal terrain so high cliffs and flat interior
  // ocean tiles stay clean while shorelines receive breaking surf rollers.
  let hasShallowBathymetry = bedHeight < 1.2 && bedHeight > -15.0;
  if (!hasShallowBathymetry) {
    return vec4<f32>(0.0);
  }
  let coastalBand =
    smoothstep(0.38, 0.48, waterMaskValue) *
    (1.0 - smoothstep(0.60, 0.80, waterMaskValue));
  let shallowDepth = clamp(mix(0.4, 8.0, smoothstep(0.42, 0.76, waterMaskValue)), 0.0, 12.0);
  let bathyBand =
    (1.0 - smoothstep(1.5, 10.5, shallowDepth)) *
    coastalBand;
  let surfZone = max(coastalBand * 0.48, bathyBand * 0.78) * surfDistFade;
  if (surfZone <= 1.0e-4) {
    return vec4<f32>(0.0);
  }
  // Shore-aligned wave refraction along -grad(d_SDF) coupled with world-space Eikonal
  // phase integration so shoaling wave trains bend around headlands and never jump at tile seams.
  let shoalingRefraction = 1.0 - smoothstep(0.44, 0.78, waterMaskValue);
  let surfCoord = (1.0 - waterMaskValue) * 42.0;
  let surfWorldPhase = fract(localEnuMeters) * 6.2831853;
  let eikonalWorldPhase = surfWorldPhase.x + surfWorldPhase.y;
  let alongShorePhase = surfWorldPhase.x * 2.0 - surfWorldPhase.y;
  let baseRefracted = surfCoord * 0.52 * (0.85 + 0.32 * shoalingRefraction);
  let refractedCoord = baseRefracted + eikonalWorldPhase;
  let peelingBreakerShoulder =
    0.58 + 0.42 * sin(surfCoord * 0.65 + cos(alongShorePhase - time * 0.65));
  let phase1 = refractedCoord - time * 2.6 + peelingBreakerShoulder * 1.15;
  let phase2 = baseRefracted * 1.85 + eikonalWorldPhase * 2.0 - time * 3.7 + 1.3 - peelingBreakerShoulder * 0.85;
  let phase3 = baseRefracted * 2.65 + eikonalWorldPhase * 3.0 - time * 3.1 + 2.4 + peelingBreakerShoulder * 0.65;
  let s1 = max(0.0, sin(phase1 + 0.58 * sin(phase1)));
  let s2 = max(0.0, sin(phase2 + 0.45 * sin(phase2)));
  let s3 = max(0.0, sin(phase3));
  let s1_2 = s1 * s1;
  let s2_2 = s2 * s2;
  let s3_2 = s3 * s3;
  let crest1 = (s1_2 * s1_2 * s1_2) * peelingBreakerShoulder;
  let crest2 = s2_2 * s2_2 * s2_2;
  let crest3 = (s3_2 * s3_2 * s3_2) * smoothstep(0.48, 0.74, waterMaskValue);

  // Asymmetric swash uprush (SWASH_UP = 0.40) and backwash (SWASH_DOWN = 0.55)
  // with leading bubbly meniscus bead and 15 cm wetting contact shadow.
  let swashCycle = fract(time / 4.5);
  let swashUp = smoothstep(0.0, 0.40, swashCycle);
  let swashDown = 1.0 - smoothstep(0.40, 0.95, swashCycle);
  let swashReach = select(swashDown, swashUp, swashCycle < 0.40);
  let meniscusBead = exp(-abs(shallowDepth - swashReach * 1.8) * 3.5) * surfZone * 0.35;
  let wettingContactShadow =
    smoothstep(0.0, 0.15, shallowDepth - swashReach * 1.8) *
    (1.0 - smoothstep(0.15, 0.45, shallowDepth - swashReach * 1.8)) *
    surfDistFade;

  let surfFoam = clamp(
    (crest1 * 0.82 + crest2 * 0.46 + crest3 * 0.34 + meniscusBead) * surfZone,
    0.0,
    0.90,
  );
  let rollerSlopeMod = cos(phase1) * surfZone * 0.42;

  // Subsurface aerated jade-emerald bubble plumes (4.5 s trailing decay behind rollers)
  let plumePhase = fract(phase1 / (2.0 * PI));
  let bubblePlume = exp(-plumePhase * 4.2) * surfZone * (0.65 + 0.25 * peelingBreakerShoulder);

  // Intertidal receding wet-sand mirror swash thin film (roughness = 0.04, 45% darkening)
  let swashBand =
    smoothstep(0.35, 0.44, waterMaskValue) *
    (1.0 - smoothstep(0.49, 0.56, waterMaskValue));
  let swashDrain = exp(-swashCycle * 2.4);
  let wetSandMirror = clamp(swashBand * swashDrain * surfDistFade + wettingContactShadow * 0.35, 0.0, 1.0);

  return vec4<f32>(surfFoam, rollerSlopeMod, bubblePlume, wetSandMirror);
}

// Planetary polar sea ice (|lat| > 62 deg: frazil slush -> Voronoi pancake floes
// -> consolidated pack ice) and high-latitude coastal glacial rock-flour (Jerlov 7C)
// milky-cyan meltwater plumes.
fn computePolarSeaIceAndGlacialPlume(
  positionMC: vec3<f32>,
  uv: vec2<f32>,
  waterMaskValue: f32,
) -> vec4<f32> {
  let absSinLat = abs(clamp(normalize(positionMC).z, -1.0, 1.0));
  let waterGate = smoothstep(0.40, 0.54, waterMaskValue);
  if (absSinLat < 0.809 || waterGate < 1.0e-4) {
    return vec4<f32>(0.0);
  }
  let metricP =
    positionMC.xy * 0.00045 +
    vec2<f32>(positionMC.z * 0.00027, -positionMC.z * 0.00033);
  let rotA = vec2<f32>(
    metricP.x * 0.80 - metricP.y * 0.60,
    metricP.x * 0.60 + metricP.y * 0.80,
  );
  let warpA =
    abs(fract(rotA * 0.29 + vec2<f32>(0.17, 0.43)) * 2.0 - 1.0) -
    vec2<f32>(0.5);
  let rotB =
    vec2<f32>(
      metricP.x * 0.36 + metricP.y * 0.93,
      -metricP.x * 0.93 + metricP.y * 0.36,
    ) +
    warpA.yx * 0.45;
  let warpB =
    abs(fract(rotB * 0.47 + vec2<f32>(0.53, 0.29)) * 2.0 - 1.0) -
    vec2<f32>(0.5);
  let leadChannel = smoothstep(0.10, 0.48, length(warpA - warpB) * 0.7071);
  // Glacial fjord rock-flour (Jerlov 7C) milky-cyan plume in subpolar/polar coasts (|lat| > 54 deg),
  // modulated by tile-seamless world-space advective eddies rather than tile-bounded waterMaskValue.
  let fjordGate =
    smoothstep(0.809, 0.88, absSinLat) *
    mix(0.68, 0.78, leadChannel);
  let glacialPlume = mix(
    vec3<f32>(0.018, 0.095, 0.175),
    vec3<f32>(0.12, 0.38, 0.48),
    fjordGate * 0.65,
  );

  // Polar sea ice transition above 62 deg latitude (sin(62 deg) ≈ 0.8829)
  let iceConc = smoothstep(0.8829, 0.975, absSinLat);
  let shoreIceShelf = mix(0.38, 0.72, 1.0 - leadChannel);
  let pancakeFloe =
    smoothstep(0.15, 0.78, iceConc) *
    shoreIceShelf *
    leadChannel;
  let packIce =
    smoothstep(0.76, 0.96, iceConc) *
    mix(0.25, 0.75, shoreIceShelf) *
    mix(0.45, 1.0, leadChannel);
  let iceCover = clamp(
    max(pancakeFloe * 0.42, packIce * 0.48),
    0.0,
    0.52,
  );
  let iceColor =
    mix(
      vec3<f32>(0.42, 0.60, 0.74),
      vec3<f32>(0.78, 0.88, 0.95),
      clamp(packIce + shoreIceShelf * 0.35, 0.0, 1.0),
    ) * iceCover;
  let polarWeight =
    waterGate * clamp(max(iceConc * 0.88, fjordGate * 0.85), 0.0, 0.92);

  return vec4<f32>(GlacialAndIceCombine(glacialPlume, iceColor, iceCover), polarWeight);
}

fn GlacialAndIceCombine(
  glacialPlume: vec3<f32>,
  iceColor: vec3<f32>,
  iceCover: f32,
) -> vec3<f32> {
  return glacialPlume * (1.0 - iceCover) + iceColor;
}

// HEURISTIC depth and Jerlov-turbidity fallback, used only when the water-mask
// payload carries no depth (`wmMetaBilinear.b` is zero). It is not survey data
// and not the planetary bathymetry tensor: it is built from hard longitude
// sector cuts (-20, -10 and 60 degrees), latitude belts, shoreline SDF and
// terrain elevation, with hand-set trench (6,800 m) and rift (1,642 m) depths.
// The payload path (`decodedOceanDepth`) wins wherever it has a value.
fn evaluateHeuristicBathymetryFallback(
  lonLatDeg: vec3<f32>,
  waterMaskValue: f32,
  bedHeight: f32,
) -> vec2<f32> {
  let lonDeg = lonLatDeg.x;
  let latDeg = lonLatDeg.y;
  let absLat = abs(latDeg);

  let sdfShelfDepth = mix(1.2, 14.0, smoothstep(0.18, 0.96, waterMaskValue));
  var depthM = max(sdfShelfDepth, max(-bedHeight, 0.0));
  var turbidityScale = mix(1.35, 0.95, smoothstep(0.24, 0.78, waterMaskValue));

  // Global hydro-morphological belt envelopes derived from latitude, elevation, and shoreline SDF:
  let tropicalCarbonateBelt =
    (1.0 - smoothstep(20.0, 29.5, absLat)) *
    smoothstep(0.46, 0.64, waterMaskValue) *
    (1.0 - smoothstep(0.68, 0.85, waterMaskValue)) *
    (1.0 - smoothstep(1.5, 8.0, abs(bedHeight)));
  let estuarineRiverBelt =
    smoothstep(0.30, 0.48, waterMaskValue) *
    (1.0 - smoothstep(0.50, 0.64, waterMaskValue)) *
    (1.0 - smoothstep(6.0, 24.0, abs(bedHeight)));
  let inlandTectonicGraben =
    smoothstep(45.0, 420.0, bedHeight) *
    smoothstep(0.46, 0.58, waterMaskValue);
  let riftGrabenDropoff = mix(3.5, 1642.0, smoothstep(0.45, 0.54, waterMaskValue));

  // WMTS-coherent spatial sector culling across three disjoint longitude bands.
  if (lonDeg < -20.0) {
    depthM = mix(depthM, 14.0, tropicalCarbonateBelt * 0.65);
    turbidityScale = mix(turbidityScale, 0.64, tropicalCarbonateBelt);
    turbidityScale = mix(turbidityScale, 1.88, estuarineRiverBelt);
    depthM = mix(depthM, 380.0 * smoothstep(0.45, 0.58, waterMaskValue), inlandTectonicGraben * 0.65);
    turbidityScale = mix(turbidityScale, 0.54, inlandTectonicGraben * 0.65);
  } else if (lonDeg >= -10.0 && lonDeg <= 60.0) {
    let endorheicDepression =
      smoothstep(8.0, 35.0, -bedHeight) *
      smoothstep(0.45, 0.62, waterMaskValue);
    depthM = mix(depthM, 38.0 * smoothstep(0.45, 0.62, waterMaskValue), endorheicDepression);
    turbidityScale = mix(turbidityScale, 1.38, endorheicDepression);
    depthM = mix(depthM, riftGrabenDropoff, inlandTectonicGraben * 0.72);
    turbidityScale = mix(turbidityScale, 0.50, inlandTectonicGraben * 0.72);
    turbidityScale = mix(turbidityScale, 1.85, estuarineRiverBelt);
  } else if (lonDeg > 60.0) {
    let pelagicTrenchGate =
      smoothstep(0.72, 0.95, waterMaskValue) *
      smoothstep(150.0, 1200.0, -bedHeight);
    depthM = mix(depthM, 18.0, tropicalCarbonateBelt * 0.65);
    turbidityScale = mix(turbidityScale, 0.72, tropicalCarbonateBelt);
    depthM = mix(depthM, 6800.0, pelagicTrenchGate);
    depthM = mix(depthM, riftGrabenDropoff, inlandTectonicGraben * 0.75);
    turbidityScale = mix(turbidityScale, 0.48, inlandTectonicGraben * 0.75);
    turbidityScale = mix(turbidityScale, 1.90, estuarineRiverBelt);
  }

  return vec2<f32>(depthM, turbidityScale);
}

// Evaluates multi-biome hydro-optical category weights globally from elevation,
// latitude belt, and shoreline SDF:
//   .x = swampCdomWeight (humic tannin wetlands & blackwater floodplains)
//   .y = glacialLakeWeight (alpine & proglacial rock-flour basins)
//   .z = riftLakeWeight (deep tectonic graben rift lakes)
//   .w = hypersalineWeight (endorheic halite brine basins)
fn evaluateMultiBiomeHydroOptics(
  lonLatDeg: vec2<f32>,
  waterMaskValue: f32,
  bedHeight: f32,
) -> vec4<f32> {
  let lonDeg = lonLatDeg.x;
  let latDeg = lonLatDeg.y;
  let absLat = abs(latDeg);

  // Sub-sea-level endorheic rift depressions (e.g. < -35 m) and high-altitude arid salars (> 3500 m in subtropics)
  let subSeaEndorheicBrine =
    smoothstep(35.0, 180.0, -bedHeight) *
    (1.0 - smoothstep(34.0, 44.0, absLat)) *
    smoothstep(0.32, 0.52, waterMaskValue);
  let highAltitudeSalarBrine =
    smoothstep(3400.0, 3900.0, bedHeight) *
    smoothstep(14.0, 19.0, absLat) *
    (1.0 - smoothstep(26.0, 34.0, absLat)) *
    smoothstep(0.32, 0.52, waterMaskValue);
  let aridBasinPlayaBrine =
    smoothstep(1180.0, 1320.0, bedHeight) *
    (1.0 - smoothstep(1320.0, 1450.0, bedHeight)) *
    smoothstep(35.0, 39.0, absLat) *
    (1.0 - smoothstep(42.5, 46.5, absLat)) *
    smoothstep(0.32, 0.52, waterMaskValue);
  let hypersalineWeight = clamp(
    max(max(subSeaEndorheicBrine, highAltitudeSalarBrine), aridBasinPlayaBrine),
    0.0,
    1.0,
  );

  // Deep tectonic graben / cratonic rift basins: inland elevation (150 m - 1650 m) with open-water fetch
  var sectorRiftScale: f32 = 0.55;
  if (lonDeg < -40.0) {
    sectorRiftScale = 0.22;
  } else if (lonDeg >= 0.0 && lonDeg <= 55.0) {
    sectorRiftScale = 0.85;
  } else if (lonDeg > 65.0) {
    sectorRiftScale = 0.90;
  }
  let riftLakeWeight =
    smoothstep(160.0, 420.0, bedHeight) *
    (1.0 - smoothstep(1550.0, 1720.0, bedHeight)) *
    smoothstep(0.50, 0.66, waterMaskValue) *
    (1.0 - hypersalineWeight) *
    sectorRiftScale;

  let globalTropicalWetland =
    smoothstep(0.2, 2.5, bedHeight) *
    (1.0 - smoothstep(12.0, 28.0, bedHeight)) *
    (1.0 - smoothstep(24.0, 33.5, absLat)) *
    smoothstep(0.44, 0.54, waterMaskValue) *
    (1.0 - smoothstep(0.58, 0.78, waterMaskValue)) *
    (1.0 - hypersalineWeight) *
    0.72;
  let swampCdomWeight = clamp(globalTropicalWetland, 0.0, 1.0);

  let globalAlpineGlacial =
    max(
      smoothstep(480.0, 1350.0, bedHeight) * smoothstep(36.0, 48.0, absLat),
      smoothstep(54.0, 62.0, absLat) * smoothstep(0.38, 0.54, waterMaskValue) * (1.0 - smoothstep(0.62, 0.78, waterMaskValue)),
    ) *
    (1.0 - riftLakeWeight * 0.85) *
    (1.0 - hypersalineWeight);
  let glacialLakeWeight = clamp(globalAlpineGlacial, 0.0, 1.0);

  return vec4<f32>(
    swampCdomWeight,
    glacialLakeWeight,
    riftLakeWeight * clamp(1.0 - max(bedHeight - 1680.0, 0.0) * 0.005, 0.0, 1.0),
    hypersalineWeight,
  );
}

// Shallow epipelagic photic zone (`0.2 m < waterDepth < 65 m`) seafloor caustic
// network with dual-focal-depth cusp interference (shallowFocalPlane + deepFocalPlane)
// and RGB chromatic phase dispersion (`n_R = 1.331, n_G = 1.334, n_B = 1.338`) (9.7).
fn computePhoticSeafloorCaustics(
  uv: vec2<f32>,
  waterDepth: f32,
  cosSun: f32,
  time: f32,
  distance: f32,
) -> vec3<f32> {
  let distFade = 1.0 - smoothstep(120.0, 420.0, distance);
  let depthWindow =
    smoothstep(0.15, 1.5, waterDepth) * (1.0 - smoothstep(24.0, 55.0, waterDepth));
  let weight = distFade * depthWindow * smoothstep(0.05, 0.30, cosSun);
  if (weight <= 1.0e-4) {
    return vec3<f32>(0.0);
  }
  let slopeMag = length(uv);
  let focusBase = clamp(0.30 + slopeMag * 2.4, 0.0, 1.25);
  let phaseU = (uv.x * 11.5 - uv.y * 8.2) + sin(time * 0.95) * 0.5;
  let phaseV = (uv.x * 8.8 + uv.y * 12.4) - cos(time * 0.82) * 0.5;
  let scrBase = clamp(1.0 - abs(sin(phaseU * 1.331) * cos(phaseV * 1.331)), 0.0, 1.0);
  let scgBase = clamp(1.0 - abs(sin(phaseU * 1.334 + 0.16) * cos(phaseV * 1.334 - 0.12)), 0.0, 1.0);
  let scbBase = clamp(1.0 - abs(sin(phaseU * 1.338 + 0.32) * cos(phaseV * 1.338 - 0.24)), 0.0, 1.0);
  let scr2 = scrBase * scrBase;
  let scg2 = scgBase * scgBase;
  let scb2 = scbBase * scbBase;
  let shallowCuspR = scr2 * scr2 * scrBase;
  let shallowCuspG = scg2 * scg2 * scgBase;
  let shallowCuspB = scb2 * scb2 * scbBase;
  let shallowFocalPlane = vec3<f32>(shallowCuspR, shallowCuspG, shallowCuspB);
  let deepFocalPlane = sqrt(shallowFocalPlane) * 0.68;
  let focalDepthBlend = smoothstep(2.5, 14.0, waterDepth);
  let dualDepthCaustics = mix(shallowFocalPlane, deepFocalPlane, focalDepthBlend);
  let depthAtten = exp(-vec3<f32>(0.055, 0.020, 0.010) * waterDepth);
  return dualDepthCaustics * focusBase * depthAtten * (0.42 * weight);
}

// Analytical Lord Kelvin 19.47 deg (arcsin(1/3), tan(alpha) ~= 0.35355) vessel V-wake
// and turbulent stern propeller wash evaluated in camera-local ENU meters from up to
// 8 CPU-packed `GlobeWater` emitters (`effects.globeVesselWakeEmitters`).
fn evaluateGlobeVesselWakeSingle(
  localEnu: vec2<f32>,
  e0: vec4<f32>,
  e1: vec4<f32>,
  phaseTime: f32,
  openWaterGate: f32,
) -> vec2<f32> {
  if (openWaterGate <= 0.12) {
    return vec2<f32>(0.0, 0.0);
  }
  let speedMps = max(e1.x, 0.0);
  let hullLengthM = max(e1.y, 2.0);
  let beamM = max(e1.z, 1.0);
  let intensity = clamp(e1.w, 0.0, 4.0);
  let speedGate = smoothstep(0.35, 3.2, speedMps) * intensity;
  if (speedGate <= 1.0e-4) {
    return vec2<f32>(0.0, 0.0);
  }
  let rel = localEnu - e0.xy;
  let maxTrail = clamp(hullLengthM * 14.0 + speedMps * 32.0, 120.0, 2800.0);
  let halfBeam = 0.5 * beamM;
  let maxWakeRadius = maxTrail * 1.12 + beamM * 1.5 + 8.0;
  if (dot(rel, rel) > maxWakeRadius * maxWakeRadius) {
    return vec2<f32>(0.0, 0.0);
  }
  let s = -(rel.x * e0.z + rel.y * e0.w);
  let r = abs(-rel.x * e0.w + rel.y * e0.z);
  if (s <= -halfBeam || s > maxTrail || r > max(s, 0.0) * 0.42 + beamM * 1.5) {
    return vec2<f32>(0.0, 0.0);
  }
  let sAft = max(s, 0.0);
  let armRatio = max(r - halfBeam * 0.35, 0.0) / max(sAft * 0.3535534 + halfBeam * 0.5, 1.0);
  let cuspEnvelope =
    smoothstep(0.42, 0.96, armRatio) *
    (1.0 - smoothstep(1.0, 1.20, armRatio));
  let longitudinalDecay =
    (1.0 / (1.0 + sAft / max(hullLengthM * 3.5, 18.0))) *
    smoothstep(-halfBeam * 0.5, hullLengthM * 0.45, s) *
    (1.0 - smoothstep(maxTrail * 0.72, maxTrail, sAft));
  let k0 = clamp(9.80665 / max(speedMps * speedMps, 2.25), 0.025, 0.65);
  let omega = sqrt(9.80665 * k0);
  let wakePhase = fract(vec3<f32>(
    (r * 1.4142 - sAft * 0.50) * k0 * 0.1591549 - phaseTime * omega * 0.1591549,
    sAft * k0 * 0.1591549 - phaseTime * omega * 0.1591549 + 0.25,
    sAft * 0.18 - phaseTime * 0.55
  ));
  let wakeTri = 1.0 - abs(wakePhase * 4.0 - 2.0);
  let divergentWave = wakeTri.x * cuspEnvelope;
  let transverseWave = wakeTri.y * (1.0 - smoothstep(0.0, 0.98, armRatio)) * 0.55;
  let wakeH =
    (divergentWave + transverseWave) * longitudinalDecay * openWaterGate * speedGate * 0.42;
  let propSpread = max(halfBeam * halfBeam + sAft * beamM * 0.08, 1.0);
  let propWashCore =
    clamp(1.0 - (r * r) / propSpread, 0.0, 1.0) *
    (0.65 + 0.35 * wakeTri.z) *
    smoothstep(0.0, hullLengthM * 0.25, sAft);
  let foam =
    clamp(abs(divergentWave) * cuspEnvelope * 1.12 + propWashCore * 0.85, 0.0, 1.0) *
    longitudinalDecay *
    openWaterGate *
    min(speedGate, 1.5);
  return vec2<f32>(wakeH, foam);
}

fn computeKelvinVesselWake(
  localEnu: vec2<f32>,
  phaseTime: f32,
  openWaterGate: f32,
) -> vec2<f32> {
  let emitterCount = min(i32(max(effects.globeVesselWakeHeader.x, 0.0) + 0.5), 8);
  if (emitterCount <= 0 || openWaterGate <= 0.12) {
    return vec2<f32>(0.0, 0.0);
  }
  var totalWakeHeight: f32 = 0.0;
  var maxCuspFoam: f32 = 0.0;
  for (var i: i32 = 0; i < 8; i = i + 1) {
    if (i >= emitterCount) {
      break;
    }
    let w = evaluateGlobeVesselWakeSingle(
      localEnu,
      effects.globeVesselWakeEmitters[i * 2],
      effects.globeVesselWakeEmitters[i * 2 + 1],
      phaseTime,
      openWaterGate
    );
    totalWakeHeight = totalWakeHeight + w.x;
    maxCuspFoam = max(maxCuspFoam, w.y);
  }
  return vec2<f32>(totalWakeHeight, maxCuspFoam);
}

// Continuous 3-zone vertical underwater optical profile (Epipelagic Photic 0-200 m,
// Mesopelagic Twilight 200-1000 m, Bathypelagic/Abyssal/Hadal 1000-11000 m),
// Snell's Window 48.6 deg critical cone & Total Internal Reflection (TIR),
// split-lens waterline meniscus, wave-coupled volumetric god-rays, ROV headlamp
// color restoration, procedural benthic micro-relief, and CCD (~ 4500 m) grading.
// Gated on `ShaderDefineHi.UNDERWATER_OPTICS` (Tier 2 lazy async pipeline below +500 m)
// so orbital and aviation shaders compile only the lightweight shallow caustic return.
fn computeUnderwaterVerticalOpticsAndBenthic(
  waterDepth: f32,
  normalEC: vec3<f32>,
  viewDir: vec3<f32>,
  sunDirEC: vec3<f32>,
  uv: vec2<f32>,
  lensUV: vec2<f32>,
  time: f32,
  distance: f32,
) -> vec3<f32> {
  let cosSun = max(dot(normalEC, sunDirEC), 0.0);
  let caustics = computePhoticSeafloorCaustics(uv, waterDepth, cosSun, time, distance);
//>>ifdef UNDERWATER_OPTICS
  let eyeHeight = camera.eyeCartographic.z - camera.waterCameraControl.w - tile.oceanTideHeight;
  let uwAltitudeEnvelope =
    (1.0 - smoothstep(380.0, 495.0, eyeHeight)) *
    (1.0 - smoothstep(2.6, 3.0, eyeHeight) * (1.0 - smoothstep(15.5, 16.2, eyeHeight)));
  if (uwAltitudeEnvelope <= 1.0e-4) {
    return caustics;
  }
  // Snell's window critical cone (sin(theta_crit) = 1.0 / 1.333333 -> cos_crit ≈ 0.661438)
  // with prismatic RGB dispersion (n_R = 1.331, n_G = 1.334, n_B = 1.338)
  let cosThetaI = clamp(abs(dot(normalEC, viewDir)), 0.0, 1.0);
  let sin2ThetaI = max(0.0, 1.0 - cosThetaI * cosThetaI);
  let snellRimR = smoothstep(0.68, 0.96, 1.771561 * sin2ThetaI) * (1.0 - step(1.0, 1.771561 * sin2ThetaI));
  let snellRimG = smoothstep(0.70, 0.98, 1.779556 * sin2ThetaI) * (1.0 - step(1.0, 1.779556 * sin2ThetaI));
  let snellRimB = smoothstep(0.72, 0.995, 1.790244 * sin2ThetaI) * (1.0 - step(1.0, 1.790244 * sin2ThetaI));
  let snellDispersion =
    vec3<f32>(0.09 * snellRimR, 0.16 * snellRimG, 0.24 * snellRimB) * exp(-0.022 * waterDepth);

  // Split-lens wavy waterline meniscus & camera emergence lens-droplet rivulets (h_cam in [-2.5 m, +2.5 m])
  let emergenceWetness = clamp(camera.emergenceWetness, 0.0, 1.0);
  var meniscusGlowAcc = vec3<f32>(0.0);
  if (distance < 40.0 && (abs(eyeHeight) < 2.5 || (emergenceWetness > 0.0 && abs(eyeHeight) < 12.0))) {
    let meniscusBand = 1.0 - smoothstep(0.0, 2.5, abs(eyeHeight));
    let meniscusWaveLine = 0.5 + 0.5 * sin(lensUV.x * 6.0 + time * 2.4);
    let dropletStreak = clamp(sin(lensUV.x * 24.0 + lensUV.y * 12.0 + time * 1.9), 0.0, 1.0);
    let meniscusDropletRivulets =
      dropletStreak *
      dropletStreak *
      max(
        smoothstep(-0.2, 2.2, eyeHeight) * meniscusBand,
        emergenceWetness * (1.0 - smoothstep(0.0, 12.0, abs(eyeHeight))),
      );
    meniscusGlowAcc =
      (vec3<f32>(0.12, 0.50, 0.66) * meniscusBand * meniscusWaveLine +
       vec3<f32>(0.22, 0.68, 0.84) * meniscusDropletRivulets * 0.65) *
      (1.0 - smoothstep(0.0, 40.0, distance));
  }
  let meniscusGlow = meniscusGlowAcc;

  // Wave-coupled volumetric god-rays in upper photic zone (< 80 m)
  var volumetricGodRaysAcc = vec3<f32>(0.0);
  if (distance < 450.0) {
    let shaftMod = clamp(0.5 + 1.8 * (uv.x + uv.y), 0.0, 1.0);
    volumetricGodRaysAcc =
      vec3<f32>(0.04, 0.24, 0.34) *
      (shaftMod * shaftMod) *
      cosSun *
      exp(-0.028 * waterDepth) *
      (1.0 - smoothstep(90.0, 450.0, distance));
  }
  let volumetricGodRays = volumetricGodRaysAcc;

  // Carbonate Compensation Depth (CCD ~ 4500 m) & pelagic zone transition + ROV headlamp
  var deepColumnTerms = vec3<f32>(0.0);
  if (waterDepth > 180.0) {
    let twilightWeight =
      smoothstep(180.0, 260.0, waterDepth) * (1.0 - smoothstep(850.0, 1050.0, waterDepth));
    let twilightBlueScatter =
      vec3<f32>(0.002, 0.018, 0.065) * exp(-0.0045 * max(waterDepth - 200.0, 0.0)) * twilightWeight;

    let ccdTransition = smoothstep(3800.0, 5000.0, waterDepth);
    let hadalTransition = smoothstep(5800.0, 7500.0, waterDepth);
    let deepInspectionGate = 1.0 - smoothstep(35.0, 120.0, eyeHeight);
    let abyssalTint =
      mix(vec3<f32>(0.015, 0.025, 0.045), vec3<f32>(0.055, 0.085, 0.125), ccdTransition * (0.3 + 0.7 * deepInspectionGate)) *
      (1.0 - 0.25 * hadalTransition) *
      smoothstep(200.0, 1200.0, waterDepth);

    // Color-restoring ROV headlamp in deep water (< -200 m, smooth spotlight cone)
    let rovSpotlightGain = select(0.25, camera.rovSpotlightGain, camera.rovSpotlightGain > 0.001);
    let rovRangeGate =
      smoothstep(180.0, 250.0, waterDepth) *
      deepInspectionGate *
      (1.0 - smoothstep(35.0, 130.0, distance)) *
      rovSpotlightGain;
    let so0 = clamp(length(uv) * 2.8, 0.0, 1.0);
    let snowOrganic = so0 * so0 * so0;
    let rovHeadlampRestore =
      (vec3<f32>(0.36, 0.25, 0.14) * exp(-vec3<f32>(0.022, 0.010, 0.005) * distance) +
       vec3<f32>(0.03, 0.26, 0.40) * snowOrganic) *
      rovRangeGate;
    deepColumnTerms = twilightBlueScatter - abyssalTint + rovHeadlampRestore;
  }

  // Close-range (< 150 m) procedural benthic micro-relief driven by organic wave normals
  var benthicMicroReliefAcc = vec3<f32>(0.0);
  if (distance < 150.0) {
    let reliefDetailScale = clamp(1.0 + camera.hdrControl.z * 0.45, 0.65, 1.85);
    let microFade = (1.0 - smoothstep(45.0, 150.0, distance)) * reliefDetailScale;
    let sandRipple = uv.x * (1.0 - smoothstep(15.0, 90.0, waterDepth));
    let coralRelief = clamp(length(uv) * 2.2, 0.0, 1.0) * (1.0 - smoothstep(14.0, 45.0, waterDepth));
    benthicMicroReliefAcc =
      (vec3<f32>(0.045, 0.040, 0.028) * sandRipple + vec3<f32>(0.055, 0.095, 0.080) * coralRelief) * microFade;
  }
  let benthicMicroRelief = benthicMicroReliefAcc;

  return caustics +
    (snellDispersion + deepColumnTerms +
      meniscusGlow + volumetricGodRays + benthicMicroRelief) *
      uwAltitudeEnvelope;
//>>else
  return caustics;
//>>endif
}

fn computeSubmergedVolumeComposite(
  surfaceColor: vec3<f32>,
  waterDepth: f32,
  nDotVWater: f32,
  waveTangentSlope: vec2<f32>,
  seabedMeters: vec2<f32>,
  eyePlanar: vec2<f32>,
  viewCosUp: f32,
  underwaterClock: f32,
  distance: f32,
  waterMaskValue: f32,
  oceanTransition: f32,
) -> vec3<f32> {
//>>ifdef UNDERWATER_OPTICS
  var color = surfaceColor;
  let rawEyeH = camera.eyeCartographic.z - camera.waterCameraControl.w - tile.oceanTideHeight;
  let nearSurfaceTrans = clamp(camera.waterCameraControl.x, 0.0, 1.0);
  let diveDepth = max(max(0.0, camera.waterCameraControl.y), select(0.0, -rawEyeH, rawEyeH < 0.0));
  let camEyeH = select(
    rawEyeH,
    18.0,
    diveDepth > 0.01 || (nearSurfaceTrans > 0.01 && rawEyeH >= 0.0 && rawEyeH <= 180.0),
  );
  if (camEyeH < 16.0 || camEyeH > 40.0) {
    return surfaceColor;
  }
  if (
    diveDepth <= 0.01 &&
    nearSurfaceTrans <= 0.01 &&
    rawEyeH > 22.5 &&
    waterDepth < 1500.0
  ) {
    return surfaceColor;
  }
  // Two coordinates drive this composite. The seabed layers (sand, coral,
  // kelp, rock, colonies, spores) and the surface refraction of the floor read
  // the world-pinned `seabedMeters`, at their metric sizes. The view-angle
  // effects (god-ray fan, Snell window, marine snow, ROV beams) read the view
  // ray: `eyePlanar` is the fragment's eye-space (x, -z), so `horizAngle` is its
  // horizontal angle off the view axis and does not change when the camera
  // pans.
  let horizAngle = eyePlanar.x / max(distance, 14.0);
  let rteWaveRefract = vec2<f32>(
    sin(seabedMeters.y * 0.18 + underwaterClock * 0.65),
    cos(seabedMeters.x * 0.18 - underwaterClock * 0.55),
  ) * 0.12;
  let manualDiveGate = smoothstep(0.0, 2.5, diveDepth);
  let nearSurfaceSeeThrough =
    (1.0 - smoothstep(2.0, 180.0, max(rawEyeH, 0.0))) *
    nearSurfaceTrans *
    smoothstep(0.15, 0.65, viewCosUp) *
    (1.0 - manualDiveGate * 0.85) *
    0.54;
  let presetGateKeep = 1.0 - max(manualDiveGate, nearSurfaceTrans * 0.95);
  let presetPhoticGate =
    smoothstep(7.0, 11.0, waterDepth) *
    (1.0 - smoothstep(24.0, 36.0, waterDepth)) *
    smoothstep(16.0, 17.5, rawEyeH) *
    (1.0 - smoothstep(20.0, 22.5, rawEyeH)) *
    presetGateKeep;
  let manualPhoticGate =
    manualDiveGate *
    (1.0 - smoothstep(55.0, 180.0, diveDepth)) *
    (1.0 - smoothstep(120.0, 480.0, waterDepth));
  let seeThroughPhoticGate =
    nearSurfaceSeeThrough *
    (1.0 - smoothstep(80.0, 260.0, waterDepth));
  let photicDiveGate =
    clamp(max(presetPhoticGate, max(manualPhoticGate, seeThroughPhoticGate)), 0.0, 1.0) *
    waterMaskValue *
    oceanTransition;
  if (photicDiveGate > 1.0e-3) {
    // Layer 1: Foreground carbonate sandbars, 3D coral mounds & wave-surge-swaying benthic kelp/seagrass fronds.
    let sp = seabedMeters * 0.11 + rteWaveRefract;
    let warpP = vec2<f32>(
      sin(sp.y * 1.8 + 0.7 * cos(sp.x * 1.5) + underwaterClock * 0.22),
      cos(sp.x * 1.8 - 0.7 * sin(sp.y * 1.5) - underwaterClock * 0.18),
    );
    let wp = sp + warpP * 0.62;
    let detailFade = 1.0 - smoothstep(30.0, 105.0, distance);
    let fineFade = 1.0 - smoothstep(24.0, 68.0, distance);
    let sandRipplePhase = wp.x * 6.4 + wp.y * 2.8 + sin(wp.y * 3.6) * 0.9;
    let sandRippleWave = sin(sandRipplePhase) * detailFade;
    let sandRippleSlope = cos(sandRipplePhase) * detailFade;
    let sandGrain =
      (0.5 + 0.5 * sin(wp.x * 19.0 - wp.y * 15.0) * cos(wp.x * 14.0 + wp.y * 21.0)) * fineFade;
    let reefSand =
      vec3<f32>(0.78, 0.72, 0.56) *
      (0.84 + 0.14 * sandRippleWave + 0.06 * sandGrain) *
      (0.92 + 0.10 * sandRippleSlope);

    let coralMacro =
      0.46 * sin(wp.x * 1.7 - wp.y * 1.3 + sin(wp.y * 1.6)) +
      0.34 * cos(wp.x * 1.2 + wp.y * 2.1 - cos(wp.x * 1.5));
    let coralMeso =
      0.28 * (1.0 - abs(sin(wp.x * 4.2 + wp.y * 3.5 + 0.6 * sin(wp.y * 4.8)))) * detailFade;
    let coralPolypBump =
      0.16 * sin(wp.x * 12.5 + wp.y * 10.2) * cos(wp.x * 9.8 - wp.y * 13.4) * fineFade;
    let coralField = coralMacro + coralMeso + coralPolypBump;
    let coralPatchMask = smoothstep(-0.04, 0.38, coralField);
    let coralCrown = smoothstep(0.16, 0.64, coralField);
    let coralSlopeLight = clamp(
      0.65 + 0.35 * cos(wp.x * 1.7 - wp.y * 1.3) + 0.25 * coralMeso,
      0.30,
      1.25,
    );
    let creviceAO = mix(0.22, 1.22, smoothstep(-0.32, 0.52, coralField)) * coralSlopeLight;
    let reefCoral = mix(
      vec3<f32>(0.07, 0.35, 0.40),
      mix(vec3<f32>(0.42, 0.28, 0.20), vec3<f32>(0.20, 0.56, 0.50), coralCrown),
      clamp(0.5 + 0.5 * sin(wp.x * 3.8 - wp.y * 3.1 + coralPolypBump * 3.0), 0.0, 1.0),
    );
    let kelpCanopySway =
      smoothstep(0.12, 0.58, sandRippleWave * 0.65 - coralMacro * 0.45) *
      (1.0 - coralCrown * 0.80) *
      detailFade;
    let kelpChlorophyllColor =
      mix(vec3<f32>(0.04, 0.24, 0.12), vec3<f32>(0.11, 0.48, 0.22), 0.5 + 0.5 * sandRippleSlope);
    let creviceShadowTint = vec3<f32>(0.012, 0.075, 0.135);
    let seabedAlbedo = mix(
      mix(reefSand, kelpChlorophyllColor, kelpCanopySway * 0.58),
      mix(creviceShadowTint, reefCoral, clamp(creviceAO * 0.82, 0.0, 1.0)),
      coralPatchMask,
    );

    // Triplanar dual-focal-depth chromatic caustics focused onto coral crowns and sand ripples.
    let c1 = wp.x * 3.2 + wp.y * 1.6 + underwaterClock * 1.15;
    let c2 = -wp.x * 2.1 + wp.y * 2.9 - underwaterClock * 0.95;
    let c3 = -wp.x * 1.3 - wp.y * 3.5 + underwaterClock * 0.82;
    let ridgeA = 1.0 - abs(sin(c1 + 0.62 * sin(c2)));
    let ridgeB = 1.0 - abs(sin(c2 + 0.62 * sin(c3)));
    let ridgeC = 1.0 - abs(sin(c3 + 0.62 * sin(c1)));
    let cf0 = clamp((ridgeA * ridgeB + ridgeB * ridgeC + ridgeC * ridgeA) * 0.54, 0.0, 1.0);
    let causticFocus = cf0 * cf0 * cf0;
    let cdr0 = clamp(1.0 - abs(sin(c1 + 0.18 + 0.62 * sin(c2))), 0.0, 1.0);
    let causticDispR = cdr0 * cdr0 * cdr0;
    let cdb0 = clamp(1.0 - abs(sin(c2 - 0.22 + 0.62 * sin(c3))), 0.0, 1.0);
    let causticDispB = cdb0 * cdb0 * cdb0;
    let causticBase = computePhoticSeafloorCaustics(wp * 0.22, 5.5, 0.90, underwaterClock, min(distance, 110.0));
    let causticCrownBoost = mix(0.42, 1.28, clamp(creviceAO, 0.0, 1.2));
    let causticWeb =
      (vec3<f32>(0.38, 0.86, 0.98) * causticFocus +
       vec3<f32>(0.16 * causticDispR, 0.06 * causticFocus, 0.22 * causticDispB) +
       causticBase * 0.38) *
      1.28 *
      causticCrownBoost *
      (1.0 - smoothstep(40.0, 120.0, distance));
    let litReefFloor = seabedAlbedo * vec3<f32>(0.44, 0.78, 0.88) + causticWeb;

    // Layer 2: Mid-water exponential pelagic cyan-azure fog veil & perspective crepuscular god-rays.
    let fogDist = max(distance - 16.0, 0.0);
    let fogTrans = exp(-vec3<f32>(0.032, 0.0085, 0.0048) * fogDist);
    let horizonLook = clamp(1.0 - viewCosUp * 1.45, 0.0, 1.0);
    let volumeScatter = mix(
      vec3<f32>(0.018, 0.34, 0.52),
      vec3<f32>(0.075, 0.66, 0.82),
      horizonLook,
    );
    let fanRayCoord = horizAngle * 7.5 + sin(viewCosUp * 4.5 + underwaterClock * 0.22) * 0.35;
    let fanShaftA = 0.5 + 0.5 * sin(fanRayCoord + 0.55 * cos(fanRayCoord * 1.7 - underwaterClock * 0.30));
    let fanShaftB = 0.5 + 0.5 * cos(fanRayCoord * 2.3 - 0.45 * sin(eyePlanar.y * 0.04) + underwaterClock * 0.24);
    let fanShaftProd = fanShaftA * fanShaftB;
    let crepuscularGodRays =
      vec3<f32>(0.11, 0.44, 0.54) *
      (fanShaftProd * fanShaftProd) *
      smoothstep(0.12, 0.78, horizonLook) *
      (1.0 - smoothstep(0.88, 0.99, horizonLook));

    // Layer 3: Upper-screen overhead Snell's Window sky dome, 48.6 deg RGB dispersion arc & TIR canopy.
    let canopyLook = 1.0 - smoothstep(0.04, 0.28, viewCosUp);
    let snellRadial = length(vec2<f32>(horizAngle * 1.15, (viewCosUp - 0.04) * 3.2));
    // The window's brightness ripple is view-fixed: the floor warp above, taken
    // along the eye-planar coordinate instead of the seabed one.
    let snellRippleSp =
      eyePlanar * 0.11 +
      vec2<f32>(
        sin(eyePlanar.y * 0.18 + underwaterClock * 0.65),
        cos(eyePlanar.x * 0.18 - underwaterClock * 0.55),
      ) * 0.12;
    let snellRippleX =
      snellRippleSp.x +
      0.62 * sin(snellRippleSp.y * 1.8 + 0.7 * cos(snellRippleSp.x * 1.5) + underwaterClock * 0.22);
    let snellSkyDisc = (1.0 - smoothstep(0.28, 0.68, snellRadial)) * canopyLook;
    let snellArcR = smoothstep(0.46, 0.62, snellRadial) * (1.0 - smoothstep(0.62, 0.76, snellRadial));
    let snellArcG = smoothstep(0.50, 0.66, snellRadial) * (1.0 - smoothstep(0.66, 0.80, snellRadial));
    let snellArcB = smoothstep(0.54, 0.70, snellRadial) * (1.0 - smoothstep(0.70, 0.86, snellRadial));
    let snellWindowArc =
      (vec3<f32>(0.32, 0.82, 0.96) * snellSkyDisc * 0.55 +
       vec3<f32>(0.24 * snellArcR, 0.28 * snellArcG, 0.38 * snellArcB) * canopyLook) *
      (0.75 + 0.25 * sin(snellRippleX * 2.5 + underwaterClock * 1.4));

    // 3D velocity-advected multi-depth parallax marine snow & rising micro-bubbles.
    let hydrosolA = sin(horizAngle * 28.0 + viewCosUp * 22.0 - underwaterClock * 0.55);
    let hydrosolB = cos(horizAngle * 34.0 - viewCosUp * 26.0 + underwaterClock * 0.42);
    let hs0 = clamp(hydrosolA * hydrosolB, 0.0, 1.0);
    let hs2 = hs0 * hs0;
    let hs4 = hs2 * hs2;
    let marineSnowParallax =
      vec3<f32>(0.18, 0.58, 0.68) *
      (hs4 * hs4) *
      (1.0 - smoothstep(20.0, 95.0, distance)) *
      0.28;

    let photicVolumeColor =
      litReefFloor * fogTrans +
      volumeScatter * (1.0 - fogTrans) +
      crepuscularGodRays +
      snellWindowArc +
      marineSnowParallax;
    color = mix(color, photicVolumeColor, photicDiveGate);
  }
  let presetAbyssalGate =
    smoothstep(1500.0, 3500.0, waterDepth) *
    smoothstep(22.0, 26.0, rawEyeH) *
    (1.0 - smoothstep(32.0, 40.0, rawEyeH)) *
    presetGateKeep;
  let manualAbyssalGate =
    manualDiveGate *
    max(smoothstep(35.0, 140.0, diveDepth), smoothstep(60.0, 260.0, waterDepth));
  let seeThroughAbyssalGate =
    nearSurfaceSeeThrough *
    smoothstep(60.0, 260.0, waterDepth);
  let abyssalDiveGate =
    clamp(max(presetAbyssalGate, max(manualAbyssalGate, seeThroughAbyssalGate)), 0.0, 1.0) *
    waterMaskValue *
    oceanTransition;
  if (abyssalDiveGate > 1.0e-3) {
    // Pitch-black bathypelagic/abyssal void outside ROV artificial illumination and bioluminescence.
    let abyssalVoid = vec3<f32>(0.002, 0.006, 0.014);
    let spAbyss = seabedMeters * 0.085 + rteWaveRefract * 0.25;
    let abyssWarp = vec2<f32>(
      sin(spAbyss.y * 1.4 + cos(spAbyss.x * 1.2) + underwaterClock * 0.06),
      cos(spAbyss.x * 1.4 - sin(spAbyss.y * 1.2) - underwaterClock * 0.05),
    );
    let wpAbyss = spAbyss + abyssWarp * 0.65;
    let rockDetailFade = 1.0 - smoothstep(38.0, 125.0, distance);

    // 3D fractured pillow-basalt crags, terraced scarps, and hydrothermal mineral crusts.
    let ridgeMacroA = 1.0 - abs(sin(wpAbyss.x * 1.35 + wpAbyss.y * 0.95 + 0.55 * sin(wpAbyss.y * 1.4)));
    let ridgeMacroB = 1.0 - abs(cos(wpAbyss.x * 0.95 - wpAbyss.y * 1.45 + 0.50 * cos(wpAbyss.x * 1.2)));
    let boulderMeso =
      (0.5 + 0.5 * sin(wpAbyss.x * 3.8 + wpAbyss.y * 2.9) * cos(wpAbyss.x * 2.7 - wpAbyss.y * 4.1)) *
      rockDetailFade;
    let rockMicroGrain =
      (0.5 + 0.5 * sin(wpAbyss.x * 11.5 - wpAbyss.y * 9.8) * cos(wpAbyss.x * 8.4 + wpAbyss.y * 12.6)) *
      rockDetailFade;
    let reliefDetailScale = clamp(1.0 + camera.hdrControl.z * 0.45, 0.65, 1.85);
    let basaltHeight =
      ridgeMacroA * 0.48 +
      ridgeMacroB * 0.32 +
      (boulderMeso * 0.14 + rockMicroGrain * 0.06) * reliefDetailScale;
    let basaltCreviceAO = smoothstep(0.24, 0.82, basaltHeight);
    let rockFaceSlope = clamp(
      0.55 + 0.45 * cos(wpAbyss.x * 1.35 + wpAbyss.y * 0.95) + 0.30 * (boulderMeso - 0.5),
      0.20,
      1.30,
    );
    let hydrothermalOchre = smoothstep(0.48, 0.84, sin(wpAbyss.x * 1.2 - wpAbyss.y * 1.6 + boulderMeso));
    let basaltSubstrate = mix(
      vec3<f32>(0.025, 0.032, 0.048),
      mix(vec3<f32>(0.18, 0.15, 0.13), vec3<f32>(0.38, 0.23, 0.13), hydrothermalOchre),
      basaltCreviceAO,
    );

    // Directed dual-ROV volumetric headlamp cones (port & starboard booms aimed at foreground floor).
    let rovSpotlightGain = select(0.25, camera.rovSpotlightGain, camera.rovSpotlightGain > 0.001);
    let leftBeamDist = length(vec2<f32>((horizAngle + 0.17) * 1.45, (viewCosUp - 0.46) * 1.75));
    let rightBeamDist = length(vec2<f32>((horizAngle - 0.17) * 1.45, (viewCosUp - 0.46) * 1.75));
    let leftCone = exp(-leftBeamDist * leftBeamDist * 3.6);
    let rightCone = exp(-rightBeamDist * rightBeamDist * 3.6);
    let rovDualBeamCone =
      clamp(leftCone + rightCone * 0.95, 0.0, 1.35) *
      (1.0 - smoothstep(34.0, 118.0, distance)) *
      smoothstep(0.10, 0.28, viewCosUp) *
      rovSpotlightGain;
    let rovBeamAtten = exp(-vec3<f32>(0.022, 0.0095, 0.0048) * max(distance - 22.0, 0.0));
    let rovLitFloor =
      basaltSubstrate *
      vec3<f32>(1.52, 1.16, 0.82) *
      (0.28 + 0.92 * basaltCreviceAO * rockFaceSlope) *
      rovBeamAtten *
      rovDualBeamCone *
      1.95;

    // Localized multi-spectral bioluminescent colonies and emissive rock bounce.
    let colonyPatchA = smoothstep(
      0.38,
      0.76,
      sin(wpAbyss.x * 0.55 + wpAbyss.y * 0.42) * cos(wpAbyss.x * 0.38 - wpAbyss.y * 0.62),
    );
    let colonyPatchB = smoothstep(
      0.36,
      0.74,
      cos(wpAbyss.x * 0.48 - wpAbyss.y * 0.52 + 1.1) * sin(wpAbyss.x * 0.60 + wpAbyss.y * 0.35),
    );
    let fc0 = clamp(1.0 - abs(sin(wpAbyss.x * 2.2 + wpAbyss.y * 1.7 + 0.8 * sin(wpAbyss.y * 2.1))), 0.0, 1.0);
    let fc2 = fc0 * fc0;
    let fc4 = fc2 * fc2;
    let fissureCrack =
      (fc4 * fc4 * fc0) *
      (1.0 - basaltCreviceAO * 0.65) *
      colonyPatchA;
    let pna0 = clamp(0.5 + 0.5 * sin(wpAbyss.x * 5.4 + wpAbyss.y * 4.6) * cos(wpAbyss.x * 4.8 - wpAbyss.y * 5.8), 0.0, 1.0);
    let pna2 = pna0 * pna0;
    let pna4 = pna2 * pna2;
    let polypNodesA =
      (pna4 * pna4 * pna2) *
      basaltCreviceAO *
      colonyPatchA;
    let pnb0 = clamp(0.5 + 0.5 * cos(wpAbyss.x * 5.1 - wpAbyss.y * 5.5) * sin(wpAbyss.x * 6.2 + wpAbyss.y * 4.2), 0.0, 1.0);
    let pnb2 = pnb0 * pnb0;
    let pnb4 = pnb2 * pnb2;
    let polypNodesB =
      (pnb4 * pnb4 * pnb2) *
      basaltCreviceAO *
      colonyPatchB;
    let anm0 = clamp(0.5 + 0.5 * sin(wpAbyss.x * 4.2 - wpAbyss.y * 3.8) * cos(wpAbyss.x * 3.6 + wpAbyss.y * 4.5), 0.0, 1.0);
    let anm2 = anm0 * anm0;
    let anm4 = anm2 * anm2;
    let amberNodeMask =
      (anm4 * anm4 * anm2 * anm0) *
      colonyPatchB;
    let pulseWave = 0.76 + 0.24 * sin(underwaterClock * 1.35 + wpAbyss.x * 0.8 + wpAbyss.y * 0.6);
    let biolumDistFade = 1.0 - smoothstep(38.0, 165.0, distance);
    let biolumBenthicVeins =
      (vec3<f32>(0.02, 0.92, 1.08) * (fissureCrack * 0.85 + polypNodesA * 0.95) +
       vec3<f32>(0.72, 0.16, 0.98) * polypNodesB * 0.92 +
       vec3<f32>(0.98, 0.56, 0.10) * amberNodeMask * 0.82) *
      pulseWave *
      biolumDistFade *
      smoothstep(0.08, 0.26, viewCosUp);

    let cyanColonyGlow = (fissureCrack * 0.45 + colonyPatchA * basaltCreviceAO * 0.32);
    let violetColonyGlow = colonyPatchB * basaltCreviceAO * 0.34;
    let lumenEmissiveBounce =
      basaltSubstrate *
      (vec3<f32>(0.04, 0.62, 0.82) * cyanColonyGlow + vec3<f32>(0.48, 0.12, 0.72) * violetColonyGlow) *
      rockFaceSlope *
      biolumDistFade *
      smoothstep(0.08, 0.26, viewCosUp) *
      2.15;

    // Pelagic bioluminescent jelly/spore plankton & dual-ROV volumetric Tyndall backscatter cones.
    let snowWaveA = sin(wpAbyss.x * 4.5 + wpAbyss.y * 3.1 - underwaterClock * 0.42 + 1.2 * sin(wpAbyss.y * 2.2));
    let snowWaveB = cos(wpAbyss.x * 3.7 - wpAbyss.y * 5.2 + underwaterClock * 0.34 - 1.1 * cos(wpAbyss.x * 2.6));
    let sm0 = clamp(snowWaveA * snowWaveB, 0.0, 1.0);
    let sm2 = sm0 * sm0;
    let sm4 = sm2 * sm2;
    let sporeMask = (sm4 * sm4 * sm0) * (1.0 - smoothstep(25.0, 145.0, distance));
    let sporeTint = mix(
      vec3<f32>(0.04, 0.86, 1.0),
      vec3<f32>(0.64, 0.22, 0.98),
      clamp(0.5 + 0.5 * sin(wpAbyss.x * 2.0 + wpAbyss.y * 1.5), 0.0, 1.0),
    );
    let biolumPelagicSpores = sporeTint * sporeMask * 0.85;
    let rovVolumetricShafts =
      vec3<f32>(0.024, 0.098, 0.168) *
      rovDualBeamCone *
      (0.80 + 0.20 * sin(horizAngle * 14.0 + underwaterClock * 0.4));

    let submergenceDarkening = max(presetAbyssalGate, smoothstep(18.0, 95.0, diveDepth));
    let surfaceSeeThroughFloor =
      basaltSubstrate *
      vec3<f32>(0.32, 0.68, 0.88) *
      (0.38 + 0.88 * basaltCreviceAO * rockFaceSlope);
    let abyssalVolumeColor =
      mix(surfaceSeeThroughFloor, abyssalVoid, submergenceDarkening) +
      rovLitFloor * (0.35 + 0.65 * submergenceDarkening) +
      (biolumBenthicVeins + lumenEmissiveBounce + biolumPelagicSpores + rovVolumetricShafts) *
        (0.22 + 0.78 * submergenceDarkening);
    color = mix(color, abyssalVolumeColor, abyssalDiveGate);
  }
  return color;
//>>else
  return surfaceColor;
//>>endif
}
//>>endif
// Fog & Atmosphere

// OPEN-5 fix: matches WebGL's `czm_fog(distance, color, fogColor, modifier)`
// formula from `fog.glsl`. The modifier (fogVisualDensityScalar, default 0.15)
// reduces the exponential so that horizontal viewing angles at low altitude
// don't produce an opaque fog wall. Without the modifier the exponent is
// `scalar^2`, which is ~6.7x stronger than the WebGL path at low density.
fn computeFog(distance: f32, fogDensity: f32, modifier: f32) -> f32 {
  let scalar = distance * fogDensity;
  return clamp(1.0 - exp(-((modifier * scalar + modifier) * (scalar * (1.0 + modifier)))), 0.0, 1.0);
}

// LUT-sampled atmosphere color for terrain fog. Uses the same
// (cosViewZenith, altitude) U/V mapping as SkyAtmosphere.wgsl's
// `sampleScatteringLut`, so ground fog and sky atmosphere share a
// consistent color / transmittance per view direction + altitude.
//
// worldPos: fragment world-space position (tile center + relative)
// cameraWC: camera world-space position (reconstructed from
//           encodedCameraHigh + encodedCameraLow in the caller)
//
// Returns vec4(inscatterRGB, transmittanceScalar) where:
//   .rgb = additive atmosphere color that should be added to or
//          mixed-toward for fog
//   .a   = approximate transmittance along the view ray (0 = fully
//          absorbed, 1 = clear). The caller may use this to dim
//          terrain contribution through thick fog.
//
// The caller is responsible for checking `effects.atmosphereLutControl.x
// > 0.5` before consuming this result — when disabled the placeholder
// textures produce zero inscatter and zero transmittance, which the
// fog path treats as "no LUT info".
fn sampleAtmosphereFogLut(
  worldPos: vec3<f32>,
  cameraWC: vec3<f32>,
) -> vec4<f32> {
  let innerRadius = effects.atmosphereLutControl.y;
  let thickness = max(1.0, effects.atmosphereLutControl.z);
  // Camera altitude and view direction drive the LUT lookup, through the
  // CAMERA's altitude + the camera-to-fragment view direction, which
  // matches how SkyAtmosphere samples the same table for the visible
  // shell. Ground fog then matches the sky color the user sees
  // through the same pixel.
  let viewVec = worldPos - cameraWC;
  let viewDir = normalize(viewVec);
  let upDir = normalize(cameraWC);
  let cosViewZenith = clamp(dot(viewDir, upDir), -1.0, 1.0);
  let cameraAltitude = max(0.0, length(cameraWC) - innerRadius);
  let uCoord = clamp(cosViewZenith * 0.5 + 0.5, 0.0, 1.0);
  let vCoord = clamp(cameraAltitude / thickness, 0.0, 1.0);

  // Transmittance LUT: .rgb = attenuation along the ray. Take the
  // average channel for a scalar extinction factor (most terrain fog
  // blends monochromatically along the view ray).
  let tSample = textureSampleLevel(
    atmosphereTransmittanceLut, atmosphereLutSampler,
    vec2<f32>(uCoord, vCoord), 0.0,
  );
  let transmittance = clamp((tSample.r + tSample.g + tSample.b) / 3.0, 0.0, 1.0);

  // Inscatter LUT: .rgb = sky color along the ray (Rayleigh + Mie
  // pre-integrated with the current sun direction).
  let iSample = textureSampleLevel(
    atmosphereInscatterLut, atmosphereLutSampler,
    vec2<f32>(uCoord, vCoord), 0.0,
  );

  // Orbital-falloff — atmosphere fog shouldn't apply when the camera
  // is way above the atmosphere (the sky shell handles that). Mirrors
  // the logic in SkyAtmosphere::sampleScatteringLut.
  // Orbit falloff: same fix as SkyAtmosphere::sampleScatteringLut — use
  // innerRadius instead of thickness as the scale-height so the ground
  // fog stays perceptible up to ~3 planet radii. Previous thickness-
  // scaled exp(-x/160km) collapsed to zero by LEO. Camera inside the
  // shell (cameraAltitude < thickness) gets falloff = 1, unchanged.
  let excessAltitude = max(0.0, cameraAltitude - thickness);
  let orbitScaleHeight = max(thickness, effects.atmosphereLutControl.y);
  let orbitFalloff = exp(-excessAltitude / orbitScaleHeight);

  // Intensity scaling. The inscatter LUT is baked intensity-free —
  // `SkyAtmosphere::sampleScatteringLut` multiplies by `u.intensity` at
  // fragment time — and globe fog wants the same texel scaled by
  // `Globe.atmosphereLightIntensity`, which the CPU packs into
  // `tile.groundAtmosphereControl.z` (default 10.0).
  //
  // Scaling by that uniform rather than by a constant rescale factor is what
  // makes a customized intensity work at all: a constant tuned for the default
  // configuration keeps assuming the default globe intensity, so a scene
  // setting `globe.atmosphereLightIntensity = 20` gets ground fog half as
  // bright as it asked for, and the post-tonemap mix saturates the imagery to
  // a uniform tan.
  let groundIntensity = max(0.0, tile.groundAtmosphereControl.z);
  return vec4<f32>(iSample.rgb * orbitFalloff * groundIntensity, transmittance);
}

// Enhanced atmosphere color with Rayleigh phase and Mie forward scattering
fn computeAtmosphereColor(
  positionEC: vec3<f32>,
  normalEC: vec3<f32>,
  sunDirEC: vec3<f32>,
) -> vec3<f32> {
  let viewDir = normalize(-positionEC);
  let cosAngle = dot(viewDir, normalEC);

  // Rayleigh scattering: blue scattered light
  let rayleighPhase = 0.75 * (1.0 + cosAngle * cosAngle);
  let skyBlue = vec3<f32>(0.18, 0.38, 0.72) * rayleighPhase;

  // Mie forward scattering: sun glow near horizon
  let cosTheta = dot(viewDir, sunDirEC);
  // Henyey-Greenstein phase function approximation (g=0.76)
  let g = 0.76;
  let g2 = g * g;
  let miePhase = (1.0 - g2) / pow(1.0 + g2 - 2.0 * g * cosTheta, 1.5);
  let sunGlow = vec3<f32>(0.95, 0.65, 0.30) * miePhase * 0.05;

  return skyBlue * 0.3 + sunGlow;
}

// Khronos PBR Neutral tonemap — port of WebGL czm_pbrNeutralTonemapping
// (packages/engine/Source/Shaders/Builtin/Functions/pbrNeutralTonemapping.glsl).
// Identity for inputs ≤ 0.76; gentle peak compression with saturation
// preservation above. Used by the FOG branch below to bring linear-HDR
// atmosphere color into SDR display space before mixing with sRGB
// imagery, matching WebGL GlobeFS.glsl's `czm_pbrNeutralTonemapping ->
// czm_inverseGamma` pair under `#ifndef HDR`.
fn pbrNeutralTonemapAtmosphere(color: vec3<f32>) -> vec3<f32> {
  let startCompression = 0.8 - 0.04;
  let desaturation = 0.15;
  let x = min(color.r, min(color.g, color.b));
  let offset = select(0.04, x - 6.25 * x * x, x < 0.08);
  var c = color - vec3<f32>(offset);
  let peak = max(c.r, max(c.g, c.b));
  if (peak < startCompression) { return c; }
  let d = 1.0 - startCompression;
  let newPeak = 1.0 - d * d / (peak + d - startCompression);
  c = c * (newPeak / peak);
  let g = 1.0 - 1.0 / (desaturation * (peak - newPeak) + 1.0);
  return mix(c, vec3<f32>(newPeak), vec3<f32>(g));
}

// Shadow & Clipping (unchanged from previous version)

fn globeShadowPCF(uv: vec2<f32>, depth: f32, texelSize: vec2<f32>) -> f32 {
  // Sample unconditionally (uniform control flow). Use
  // textureSampleCompareLevel (explicit LOD) so it's valid even
  // when called from non-uniform branches.
  var shadow: f32 = 0.0;
  for (var x: i32 = -1; x <= 1; x++) {
    for (var y: i32 = -1; y <= 1; y++) {
      let offset = vec2<f32>(f32(x), f32(y)) * texelSize;
      shadow += textureSampleCompareLevel(shadowDepthTex, shadowCompSampler, uv + offset, depth);
    }
  }
  let pcf = shadow / 9.0;
  // Out-of-bounds → fully lit.
  let outOfBounds = uv.x < 0.0 || uv.x > 1.0 || uv.y < 0.0 || uv.y > 1.0 || depth > 1.0;
  return select(pcf, 1.0, outOfBounds);
}

// CSM Slice 1 — cascade sampling helpers. Duplicated inline from
// ShadowReceiveCSM.wgsl (the WGSL preprocessor's include path isn't
// wired for this shader yet; primitive-side receivers can share the
// file via the #include path once Slice 2 lands). The logic is
// identical: pick the smallest cascade whose far split covers the
// fragment, sample its VP-reprojected position, blend across the
// split boundary to hide seams.
fn selectCascade(viewDepth: f32, splits: vec4<f32>) -> u32 {
  if (viewDepth < splits.x) { return 0u; }
  if (viewDepth < splits.y) { return 1u; }
  if (viewDepth < splits.z) { return 2u; }
  return 3u;
}

fn getCascadeVP(idx: u32) -> mat4x4<f32> {
  switch (idx) {
    case 0u: { return csmParams.cascadeVP0; }
    case 1u: { return csmParams.cascadeVP1; }
    case 2u: { return csmParams.cascadeVP2; }
    default: { return csmParams.cascadeVP3; }
  }
}

// Per-cascade slope-scaled depth bias. Scales with the angle between the
// surface normal and the light direction (grazing surfaces need more
// bias to prevent acne); floored by the per-cascade minimum bias.
fn cascadeDepthBias(cascadeIdx: u32, normal: vec3<f32>, lightDir: vec3<f32>) -> f32 {
  let nDotL = clamp(dot(normalize(normal), normalize(lightDir)), 0.0, 1.0);
  let minBias = csmParams.cascadeMinBias[cascadeIdx];
  let maxSlope = csmParams.cascadeMaxSlopeBias[cascadeIdx];
  let slopeBias = maxSlope * (1.0 - nDotL);
  return max(minBias, slopeBias);
}

// Sample one cascade. `eyePos` is the camera-relative RTE position (NOT
// reconstructed worldPos); the cascade VP is RTE-aware.
fn sampleOneCascade(eyePos: vec3<f32>, cascadeIdx: u32, depthBias: f32) -> f32 {
  let vp = getCascadeVP(cascadeIdx);
  let clipPos = vp * vec4<f32>(eyePos, 1.0);
  let ndc = clipPos.xyz / clipPos.w;
  // WebGPU viewport Y-flip: during cast, a fragment at NDC +y lands at
  // framebuffer y=0 (top). Texture coord UV.y = 0 is the top row, so
  // receive-side sampling must flip: `uv.y = (1 - ndc.y) / 2`. The
  // single-map path above (`globeComputeShadowFactor`) has the same
  // flip — matching its convention keeps the cascade behavior
  // consistent when a scene toggles between single-map and CSM.
  let uv = vec2<f32>(ndc.x * 0.5 + 0.5, 1.0 - (ndc.y * 0.5 + 0.5));
  let depth = ndc.z - depthBias;
  // Fully lit if outside the cascade's XY footprint OR past the far
  // plane (depth > 1) OR behind the light's near plane (depth < 0 —
  // which can happen when the cascade eye sits deep in the terrain
  // and a nearby fragment projects behind the ortho near clip).
  if (uv.x < 0.0 || uv.x > 1.0 || uv.y < 0.0 || uv.y > 1.0 ||
      depth > 1.0 || depth < 0.0) {
    return 1.0;
  }
  // CSM-PCF-SOFT: soften the cascade edge with a 3x3 PCF box kernel,
  // matching WebGL's czm_shadowVisibility USE_SOFT_SHADOWS path. The
  // kernel radius (in shadow texels) is effects.csmControl.y; 0 keeps
  // the original single hardware-comparison tap (hard edge).
  let csmPcfRadius = effects.csmControl.y;
  if (csmPcfRadius <= 0.0) {
    return textureSampleCompareLevel(
      cascadeDepthArray, shadowCompSampler, uv, i32(cascadeIdx), depth);
  }
  let csmDim = vec2<f32>(textureDimensions(cascadeDepthArray, 0));
  let csmTexel = csmPcfRadius / max(csmDim, vec2<f32>(1.0));
  var csmVis = 0.0;
  for (var sx: i32 = -1; sx <= 1; sx++) {
    for (var sy: i32 = -1; sy <= 1; sy++) {
      let csmOff = vec2<f32>(f32(sx), f32(sy)) * csmTexel;
      csmVis = csmVis + textureSampleCompareLevel(
          cascadeDepthArray, shadowCompSampler, uv + csmOff, i32(cascadeIdx), depth);
    }
  }
  return csmVis * (1.0 / 9.0);
}

fn sampleCascadeShadow(
  eyePos: vec3<f32>,
  viewDepth: f32,
  normal: vec3<f32>,
  lightDir: vec3<f32>,
) -> f32 {
  let cascadeIdx = selectCascade(viewDepth, csmParams.cascadeSplits);
  let bias0 = cascadeDepthBias(cascadeIdx, normal, lightDir);
  let s0 = sampleOneCascade(eyePos, cascadeIdx, bias0);

  // Blend with next cascade when inside the blend band near the split.
  let splitDist = csmParams.cascadeSplits[cascadeIdx];
  let blendBand = csmParams.blendBands[cascadeIdx];
  let blendStart = splitDist - blendBand;
  if (viewDepth > blendStart && cascadeIdx < 3u) {
    let nextIdx = cascadeIdx + 1u;
    let bias1 = cascadeDepthBias(nextIdx, normal, lightDir);
    let s1 = sampleOneCascade(eyePos, nextIdx, bias1);
    let blendT = smoothstep(blendStart, splitDist, viewDepth);
    return mix(s0, s1, blendT);
  }
  return s0;
}

// CSM shadow factor, RTE precision path. `eyePos` is v_positionRTE from
// the vertex stage — camera-relative, full RTE precision. `viewDepth` is
// |v_positionEC.z|. Normal + light dir are eye-space (both live in the
// same space, so nDotL is frame-invariant).
fn globeComputeShadowFactorCSM(
  eyePos: vec3<f32>,
  viewDepth: f32,
  normal: vec3<f32>,
  lightDir: vec3<f32>,
) -> f32 {
  if (effects.shadowDarkness >= 1.0) { return 1.0; }
  let visibility = sampleCascadeShadow(eyePos, viewDepth, normal, lightDir);
  return mix(effects.shadowDarkness, 1.0, visibility);
}

// Point-light cube-shadow sample, adapted from `samplePointShadow` in
// ModelPBRComplete.wgsl. The math is identical: pick the dominant cube-face
// axis, derive the depth value the cast pipeline wrote at that axis distance,
// and sample the cube with `direction = fragRTE - lightRTE`. A 5-tap cross PCF
// runs when
// `pointLightPositionRTE.w > 0` for soft shadows; zero radius drops
// to a single hardware-comparison sample.
//
// Globe-specific: `v_positionRTE` is already the camera-relative world-axis
// fragment vector. The CPU packs the light relative to the same camera origin
// in f64, so the shader never reconstructs either absolute ECEF operand.
fn globeSamplePointShadow(fragRTE: vec3<f32>) -> f32 {
  let lightRTE = effects.pointLightPositionRTE.xyz;
  let direction = fragRTE - lightRTE;
  let absDir = abs(direction);
  let lightDistanceSquared = dot(direction, direction);
  let axisDist = max(absDir.x, max(absDir.y, absDir.z));
  let nearPlane = effects.pointLightControl.z;
  let farPlane = effects.pointLightControl.y;
  let depthBias = effects.pointLightControl.w;
  // The point-light radius is spherical; axisDist is retained only for the
  // cube-camera perspective-depth reconstruction.
  if (lightDistanceSquared >= farPlane * farPlane) { return 1.0; }
  let depthRange = farPlane - nearPlane;
  let zNdcWebGpu =
    farPlane / depthRange - (farPlane * nearPlane) / (axisDist * depthRange);
  // The convention-aware shadow transform preserves WebGPU z in [0,1] —
  // compare the raw [0,1] value directly, matching ModelPBRComplete.wgsl's
  // samplePointShadow and chunks/functions/csm_samplePointShadow.wgsl.
  let zAttached = zNdcWebGpu;
  let refDepth = clamp(zAttached - depthBias, 0.0, 1.0);
  let pcfRadius = effects.pointLightPositionRTE.w;
  if (pcfRadius <= 0.0) {
    return textureSampleCompareLevel(
      pointLightCubeDepth,
      shadowCompSampler,
      direction,
      refDepth,
    );
  }
  // 5-tap cross PCF — perturb along the two axes tangent to the
  // dominant cube face so all taps stay on the same face's depth
  // texels (cross-face perturbation would compare against texels
  // written by a different per-face camera and produce seam banding).
  var minorA: vec3<f32>;
  var minorB: vec3<f32>;
  if (absDir.x >= absDir.y && absDir.x >= absDir.z) {
    minorA = vec3<f32>(0.0, 1.0, 0.0);
    minorB = vec3<f32>(0.0, 0.0, 1.0);
  } else if (absDir.y >= absDir.z) {
    minorA = vec3<f32>(1.0, 0.0, 0.0);
    minorB = vec3<f32>(0.0, 0.0, 1.0);
  } else {
    minorA = vec3<f32>(1.0, 0.0, 0.0);
    minorB = vec3<f32>(0.0, 1.0, 0.0);
  }
  // One projected cube-face texel spans 2/N. Scale the meter-space raw
  // direction by its dominant axis so the minor-axis perturbation moves the
  // requested radius in face texels rather than vanishing at Earth scale.
  let offset =
    2.0 * axisDist * pcfRadius / max(effects.shadowMapSize.x, 1.0);
  var sum = 0.0;
  sum = sum + textureSampleCompareLevel(
    pointLightCubeDepth, shadowCompSampler, direction, refDepth,
  );
  sum = sum + textureSampleCompareLevel(
    pointLightCubeDepth, shadowCompSampler, direction + minorA * offset, refDepth,
  );
  sum = sum + textureSampleCompareLevel(
    pointLightCubeDepth, shadowCompSampler, direction - minorA * offset, refDepth,
  );
  sum = sum + textureSampleCompareLevel(
    pointLightCubeDepth, shadowCompSampler, direction + minorB * offset, refDepth,
  );
  sum = sum + textureSampleCompareLevel(
    pointLightCubeDepth, shadowCompSampler, direction - minorB * offset, refDepth,
  );
  return sum * 0.2;
}

fn globeComputeShadowFactorPointLight(fragRTE: vec3<f32>) -> f32 {
  if (effects.shadowDarkness >= 1.0) { return 1.0; }
  let visibility = globeSamplePointShadow(fragRTE);
  return mix(effects.shadowDarkness, 1.0, visibility);
}

fn globeComputeShadowFactor(positionEC: vec3<f32>) -> f32 {
  if (effects.shadowDarkness >= 1.0) { return 1.0; }
  let shadowPos = effects.shadowMatrix * vec4<f32>(positionEC, 1.0);
  // `effects.shadowMatrix` lands DIRECTLY in WebGPU shadow-texture space —
  // `ShadowMap.getViewProjection` already folds in the NDC-to-texture
  // scale/bias and `toWebGPUShadowReceiveMatrix` applies the v-origin flip on
  // the CPU (see `WebGPUShadowReceiveTransform.ts`). Re-applying `*0.5 + 0.5`
  // here squeezes every lookup into the wrong quadrant, which leaves the globe
  // receiving no sun shadow at all. The cascade path below differs on purpose:
  // it is handed a raw clip-space cascade view-projection and does the full
  // remap itself.
  let coord = shadowPos.xyz / shadowPos.w;
  let uv = coord.xy;
  let texelSize = 1.0 / effects.shadowMapSize;
  // Sample shadow UNCONDITIONALLY to satisfy uniform control flow
  // requirement. textureSampleCompareLevel uses explicit LOD 0 so it
  // doesn't need implicit derivatives (safe from non-uniform flow).
  let rawVisibility = textureSampleCompareLevel(
    shadowDepthTex, shadowCompSampler, uv, coord.z,
  );
  // Bounds check: outside shadow map → fully lit (no shadow).
  let outOfBounds = uv.x < 0.0 || uv.x > 1.0 || uv.y < 0.0 || uv.y > 1.0 || coord.z > 1.0;
  var visibility: f32;
  if (effects.shadowSoftShadows > 0.5) {
    visibility = globeShadowPCF(uv, coord.z, texelSize);
  } else {
    visibility = select(rawVisibility, 1.0, outOfBounds);
  }
  return mix(effects.shadowDarkness, 1.0, visibility);
}

// Clipping planes, the twin of the `clip()` that `getClippingFunction.js`
// generates for GlobeFS. The packer uploads every plane already in EYE space
// (`WebGPUClippingPlaneCollection.ts`), so the position tested must be the
// eye-space `v_positionEC`, as WebGL tests `czm_windowToEyeCoordinates`.
// Distance to one packed plane, in metres; dividing by the normal's length is
// the renormalisation `czm_transformPlane` applies before the dot product.
fn globeClipPlaneDistance(positionEC: vec3<f32>, plane: vec4<f32>) -> f32 {
  return (dot(positionEC, plane.xyz) + plane.w) / length(plane.xyz);
}

// The running (clipAmount, clipped) pair. Union keeps the nearest distance and
// clips when ANY plane is at or behind it; intersection keeps the farthest,
// floored at the 0 WebGL starts from, and clips only when EVERY plane does.
fn globeClipPlanesSeed(isUnion: bool) -> vec2<f32> {
  return select(vec2<f32>(0.0, 1.0), vec2<f32>(3.0e38, 0.0), isUnion);
}

fn globeClipPlanesStep(state: vec2<f32>, planeDistance: f32, isUnion: bool) -> vec2<f32> {
  let clipped = select(0.0, 1.0, planeDistance <= 0.0);
  if (isUnion) {
    return vec2<f32>(min(state.x, planeDistance), max(state.y, clipped));
  }
  return vec2<f32>(max(state.x, planeDistance), min(state.y, clipped));
}

fn globeClipPlanesState(positionEC: vec3<f32>) -> vec2<f32> {
  let count = effects.clippingPlaneCount;
  let isUnion = effects.clippingUnionMode == 1u;
  var state = globeClipPlanesSeed(isUnion);
  for (var i: u32 = 0u; i < count; i++) {
    let texelU = (f32(i) + 0.5) / f32(count);
    let planeData = textureSampleLevel(clippingPlaneTex, clippingPlaneSampler,
                                       vec2<f32>(texelU, 0.5), 0.0);
    state = globeClipPlanesStep(state, globeClipPlaneDistance(positionEC, planeData), isUnion);
  }
  return state;
}

fn globeClipByPlanes(positionEC: vec3<f32>) -> bool {
  if (effects.clippingPlaneCount == 0u) { return false; }
  return globeClipPlanesState(positionEC).y > 0.5;
}

// `czm_metersPerPixel(positionEC)` without the viewport and frustum uniforms
// this module does not carry: one pixel's extent on the plane of constant eye
// depth through the fragment, from the eye-position screen derivatives the
// caller takes in uniform control flow. Under perspective the step along the
// view ray is removed (`x/z` is screen-affine, so this is exactly
// `2 * depth * tan(halfFov) / viewport`); orthographically `x` is screen-affine.
fn globeClipMetersPerPixel(positionEC: vec3<f32>, positionECDx: vec3<f32>,
                           positionECDy: vec3<f32>, perspective: bool,
                           pixelRatio: f32) -> f32 {
  let rayScale = select(0.0, 1.0 / positionEC.z, perspective);
  let widthDx = positionECDx.x - positionEC.x * positionECDx.z * rayScale;
  let widthDy = positionECDy.x - positionEC.x * positionECDy.z * rayScale;
  let heightDx = positionECDx.y - positionEC.y * positionECDx.z * rayScale;
  let heightDy = positionECDy.y - positionEC.y * positionECDy.z * rayScale;
  let pixelWidth = length(vec2<f32>(widthDx, widthDy));
  let pixelHeight = length(vec2<f32>(heightDx, heightDy));
  return max(pixelWidth, pixelHeight) * pixelRatio;
}

// Polygon signed-distance-field clipping, a parity port of
// `modelClipByPolygon` in ModelPBRComplete.wgsl, which in turn folds the WebGL
// pipeline's `GlobeVS.glsl` ENABLE_CLIPPING_POLYGONS region selection (via
// `czm_approximateSphericalCoordinates`) and `Builtin/Functions/clipPolygons.glsl`
// atlas sampling into a single fragment function. Upstream 1.145 deleted
// `clipPolygons.glsl` (and `PolygonSignedDistanceFS.glsl`, `czm_clipPolygons`'s
// other GLSL home below) along with the WebGL SDF-clipping algorithm they
// implemented — this comment block cites them for historical provenance of
// the WebGPU-only port, not as live files to consult (C-18, `-07` item 11).
//
// The input frame is load-bearing: it is the fragment's full ECEF world-space
// position (`v_positionMC`, which the vertex stage assigns from `position3DWC`,
// the same input WebGL feeds `czm_approximateSphericalCoordinates`). The
// (lat, lon) has to be computed with the same `fastApproximateAtan2` curve used
// by the CPU pack (`ClippingPolygonCollection.packPolygonsAsFloats`) and by the
// SDF compute pass, not an exact `atan2` or geodetic conversion, or the lookup
// drifts against the precomputed extents. An exact geocentric `atan2` against a
// whole-globe equirectangular UV mapping never matches the per-extent atlas the
// SDF is authored in.

fn czm_fastApproximateAtanScalar(x: f32) -> f32 {
  // ShaderFastLibs Drobot atan over [0, 1]. Same coefficients as
  // `Builtin/Functions/fastApproximateAtan.glsl`.
  return x * (-0.1784 * x - 0.0663 * x * x + 1.0301);
}

fn czm_fastApproximateAtan2(x: f32, y: f32) -> f32 {
  // Range-reduction matches the WebGL CG reference path; keep it bit
  // identical to `Builtin/Functions/fastApproximateAtan.glsl` so the
  // fragment-side (lat, lon) lines up with the CPU-packed extents.
  let t0 = abs(x);
  let opp0 = abs(y);
  let adjacent = max(t0, opp0);
  let opposite = min(t0, opp0);
  var t = czm_fastApproximateAtanScalar(opposite / adjacent);
  let PI_2: f32 = 1.5707963267948966;
  let PI_F: f32 = 3.14159265358979;
  if (abs(y) > abs(x)) { t = PI_2 - t; }
  if (x < 0.0) { t = PI_F - t; }
  if (y < 0.0) { t = -t; }
  return t;
}

// Per-fragment lunar shadow on the globe.
//
// The CPU owns the expensive once-per-View limb-darkening fit and publishes
// geocentric body directions/inverse ranges. The fragment path reconstructs
// only the direct exaggerated ECEF varying scaled by those inverse ranges.
// Its sub-metre f32 quantization is tiny relative to the eclipse footprint,
// and no pass-camera reconstruction or near-parallel body subtraction occurs.
const GLOBE_ECLIPSE_SOLAR_RADIUS: f32 = 695700000.0;
const GLOBE_ECLIPSE_LUNAR_RADIUS: f32 = 1737400.0;
const GLOBE_ECLIPSE_F32_SAFETY_FACTOR: f32 = 0.999996185302734375;

// Uniform-disc (geometric) obscuration: exact support branches plus the
// closed-form circle/circle lens overlap in the partial regime.
fn globe_eclipseGeometricObscuration(rs: f32, ro: f32, d: f32) -> f32 {
  if (d >= rs + ro) {
    return 0.0;
  }
  if (d + rs <= ro) {
    return 1.0;
  }
  if (d + ro <= rs) {
    let ratio = ro / rs;
    return ratio * ratio;
  }

  let d2 = d * d;
  let rs2 = rs * rs;
  let ro2 = ro * ro;
  let alpha = acos(clamp((d2 + rs2 - ro2) / (2.0 * d * rs), -1.0, 1.0));
  let beta = acos(clamp((d2 + ro2 - rs2) / (2.0 * d * ro), -1.0, 1.0));
  let product = max(
    (-d + rs + ro) * (d + rs - ro) *
      (d - rs + ro) * (d + rs + ro),
    0.0,
  );
  let lens = rs2 * alpha + ro2 * beta - 0.5 * sqrt(product);
  let piF: f32 = 3.14159265358979;
  return clamp(lens / (piF * rs2), 0.0, 1.0);
}

// Geometric obscuration -> the CPU-fitted limb-darkened flux fraction.
// h(0)=0 and h(1)=1 structurally for every coefficient set.
fn globe_eclipseLimbDarken(a: f32) -> f32 {
  return a + a * (1.0 - a) * (
    eclipseUniforms.params.z +
    eclipseUniforms.params.w * a +
    eclipseUniforms.params2.w * a * a
  );
}

// Absolute per-fragment radiance factor G(O_frag). positionMC is the
// exaggerated ECEF globe position. Scaling it before astronomical subtraction
// keeps the common-ray operands conditioned while remaining pass-camera
// independent; the CPU closes params.x in every projected scene mode.
fn globe_eclipseFragmentFactor(positionMC: vec3<f32>) -> f32 {
  let sunInvRange = eclipseUniforms.sunDirectionAndInvRange.w;
  let moonInvRange = eclipseUniforms.moonDirectionDeltaAndInvRange.w;
  if (sunInvRange <= 0.0 || moonInvRange <= 0.0) {
    return 1.0;
  }

  // s = (S - P) / |S|. v_positionMC is already the exaggerated ECEF
  // position emitted by the globe VS. Its sub-metre f32 quantization is tiny
  // relative to the eclipse footprint and avoids reintroducing the retired
  // coarse-tile camera-RTE reconstruction.
  let pScaledSun = positionMC * sunInvRange;
  let s = eclipseUniforms.sunDirectionAndInvRange.xyz - pScaledSun;

  // D = m - s, where m = (M - P) / |M|. The geocentric direction delta
  // cancels the two near-parallel unit vectors on the CPU in f64; the shader
  // adds only the range-difference position term in the same RTE form.
  let invRangeDelta = sunInvRange - moonInvRange;
  let D =
    eclipseUniforms.moonDirectionDeltaAndInvRange.xyz +
    positionMC * invRangeDelta;

  // |m|² = |s + D|² and dot(s,m) = |s|² + dot(s,D). These identities
  // avoid materializing a second nearly-parallel body vector.
  let s2 = dot(s, s);
  let sDotD = dot(s, D);
  let moon2 = s2 + 2.0 * sDotD + dot(D, D);
  if (s2 <= 0.0 || moon2 <= 0.0) {
    return 1.0;
  }

  // Exact local support reject. With ks=sin(rs)|s| and km=sin(ro)|m|:
  //   |s||m|cos(rs+ro)
  //     = sqrt((s²-ks²)(m²-km²)) - ks*km.
  // Therefore overlap requires q=dot(s,m)+ks*km > 0 and q² greater than
  // the radicand. The safety factor expands support under permitted WGSL f32
  // fusion/reassociation; false positives reach the exact lens test below.
  let dotSunMoon = s2 + sDotD;
  let sunAngularScale = GLOBE_ECLIPSE_SOLAR_RADIUS * sunInvRange;
  let moonAngularScale = GLOBE_ECLIPSE_LUNAR_RADIUS * moonInvRange;
  let supportDot = dotSunMoon + sunAngularScale * moonAngularScale;
  let supportRadicand =
    max(s2 - sunAngularScale * sunAngularScale, 0.0) *
    max(moon2 - moonAngularScale * moonAngularScale, 0.0);
  if (
    supportDot <= 0.0 ||
    supportDot * supportDot <=
      GLOBE_ECLIPSE_F32_SAFETY_FACTOR * supportRadicand
  ) {
    return 1.0;
  }

  // Reject the antipodal angular overlap with an exact ray/ellipsoid limb
  // test. Transform P and the Sun ray by the rendered globe's inverse radii;
  // an inward ray is visible only if its closest point clears the unit sphere.
  // This is correct for WGS84/custom oblateness and elevated terrain.
  let ellipsoidInverseRadii = vec3<f32>(
    camera.ellipsoidInverseRadiiX,
    camera.ellipsoidInverseRadiiY,
    camera.ellipsoidInverseRadiiZ,
  );
  let ellipsoidPosition = positionMC * ellipsoidInverseRadii;
  let ellipsoidSunRay = s * ellipsoidInverseRadii;
  let ellipsoidRayLength2 = dot(ellipsoidSunRay, ellipsoidSunRay);
  let ellipsoidPositionDotRay = dot(ellipsoidPosition, ellipsoidSunRay);
  if (ellipsoidRayLength2 <= 0.0) {
    return 1.0;
  }
  if (ellipsoidPositionDotRay < 0.0) {
    let ellipsoidLimb = cross(ellipsoidPosition, ellipsoidSunRay);
    let closestEllipsoidRadius2 =
      dot(ellipsoidLimb, ellipsoidLimb) / ellipsoidRayLength2;
    if (
      closestEllipsoidRadius2 < GLOBE_ECLIPSE_F32_SAFETY_FACTOR
    ) {
      return 1.0;
    }
  }

  let sunDistanceScaled = sqrt(s2);
  let moonDistanceScaled = sqrt(moon2);
  let rs = asin(clamp(
    sunAngularScale / sunDistanceScaled,
    0.0,
    1.0,
  ));
  let ro = asin(clamp(
    moonAngularScale / moonDistanceScaled,
    0.0,
    1.0,
  ));

  // Well-conditioned signed-angle magnitude. cross(s,D) == cross(s,m), and
  // the denominator is dot(s,m). Unlike acos(dot(normalize(s),normalize(m))),
  // atan2 retains the ~1e-4-radian separation that defines the umbral edge.
  let separation = atan2(length(cross(s, D)), dotSunMoon);
  let geometric = globe_eclipseGeometricObscuration(rs, ro, separation);
  if (geometric <= 0.0) {
    return 1.0;
  }

  var obscuration: f32;
  if (geometric >= 1.0) {
    obscuration = 1.0;
  } else {
    let antumbraInner = rs - ro;
    if (antumbraInner > 0.0 && separation <= antumbraInner) {
      let t = separation / antumbraInner;
      obscuration = clamp(
        globe_eclipseLimbDarken(geometric) +
          eclipseUniforms.params2.z * (1.0 - t * t),
        0.0,
        1.0,
      );
    } else {
      obscuration = clamp(globe_eclipseLimbDarken(geometric), 0.0, 1.0);
    }
  }

  let visible = 1.0 - obscuration;
  let flux =
    visible + eclipseUniforms.params2.x * (1.0 - visible);
  return pow(flux, eclipseUniforms.params2.y);
}

fn globeClipByPolygon(positionWC: vec3<f32>) -> bool {
  let polyCount = effects.clippingPolygonCount;
  if (polyCount == 0u) { return false; }
  let extentsCount = u32(effects.clippingPolygonControl.x);
  if (extentsCount == 0u) { return false; }
  let invDim = effects.clippingPolygonControl.y;
  if (invDim <= 0.0) { return false; }

  let PI_F: f32 = 3.14159265358979;
  let TWO_PI: f32 = 6.28318530717958;
  // Project into plane with vertical-axis latitude — same form as
  // `czm_approximateSphericalCoordinates` in `Builtin/Functions`.
  let magXY = sqrt(positionWC.x * positionWC.x + positionWC.y * positionWC.y);
  let latitudeApproximation = czm_fastApproximateAtan2(magXY, positionWC.z);
  var longitudeApproximation = czm_fastApproximateAtan2(positionWC.x, positionWC.y);
  // GLSL VS does `czm_branchFreeTernary(lon < pi, lon, lon - twoPi)`.
  if (longitudeApproximation >= PI_F) {
    longitudeApproximation = longitudeApproximation - TWO_PI;
  }

  // Iterate merged-extent groups. Mirrors the GLSL VS region selection
  // (0.01 threshold avoids sampling on the extent boundary where the
  // SDF generator's edge cases behave poorly).
  var bestRegion: i32 = -1;
  var bestRectUv: vec2<f32> = vec2<f32>(0.0, 0.0);
  let regionCount = min(extentsCount, 8u);
  for (var r: u32 = 0u; r < regionCount; r = r + 1u) {
    let extents = effects.clippingPolygonExtents[r];
    // extents.xy = (south, west); extents.zw = (invLatRange, invLonRange).
    let rectUv = vec2<f32>(
      (longitudeApproximation - extents.y) * extents.w,
      (latitudeApproximation - extents.x) * extents.z,
    );
    let threshold: f32 = 0.01;
    if (rectUv.x > threshold &&
        rectUv.y > threshold &&
        rectUv.x < (1.0 - threshold) &&
        rectUv.y < (1.0 - threshold)) {
      bestRegion = i32(r);
      bestRectUv = rectUv;
      // Merged-extent coalescing means a fragment is contained in at most
      // one group, so first-match is equivalent to GLSL's last-match.
      break;
    }
  }
  // Fragments outside every region's bounding rectangle respect the
  // inverse flag — matches the GLSL `czm_clipPolygons` early-return path
  // (`#ifdef CLIPPING_INVERSE discard; #endif return;`).
  let inverseFlagEarly = effects.clippingPolygonControl.z;
  let invertedDiscardOutside = inverseFlagEarly >= 0.5;
  if (bestRegion < 0) { return invertedDiscardOutside; }
  if (bestRectUv.x <= 0.0 || bestRectUv.y <= 0.0 ||
      bestRectUv.x >= 1.0 || bestRectUv.y >= 1.0) {
    return invertedDiscardOutside;
  }

  // Atlas slot math — mirrors `czm_clipPolygons`:
  //   textureOffset = (regionIndex % dim, regionIndex / dim) / dim
  //   uv            = textureOffset + rectUv / dim
  // `invDim = 1/dim` is precomputed on the JS side.
  let dimF = 1.0 / invDim;
  let regionF = f32(bestRegion);
  let col = regionF - dimF * floor(regionF / dimF);
  let row = floor(regionF / dimF);
  let textureOffset = vec2<f32>(col, row) * invDim;
  let uv = clamp(
    textureOffset + bestRectUv * invDim,
    vec2<f32>(0.0),
    vec2<f32>(1.0),
  );

  let sdfValue = textureSampleLevel(
    polygonSDFTex, polygonSDFSampler, uv, 0.0).r;
  // SDF encoding: 0.5 = on edge, < 0.5 = inside polygon, > 0.5 = outside.
  //   default (inverse = 0): discard inside polygon (cutout — matches
  //     the non-`CLIPPING_INVERSE` branch of `czm_clipPolygons`);
  //   inverse = 1: discard outside polygon (keep only inside).
  let inverseFlag = effects.clippingPolygonControl.z;
  let discardInside = inverseFlag < 0.5;
  if (discardInside) {
    return sdfValue < 0.5;
  }
  return sdfValue > 0.5;
}

// Fragment shader.

// G-buffer multiple-render-target output struct.
//
// Slot 0 (@location(0)) is the scene framebuffer color. Slot 1 (@location(1))
// is the G-buffer normal-roughness texture: xyz = eye-space normal,
// w = roughness.
//
// The pipeline's slot-1 target is `{format: "rgba16float", writeMask: 0xf}`
// whenever MRT mode is on (see WebGPUGlobeSurfacePipelines.ts). Every return
// path in the fragment entry points below must go through `makeFragOutput` so
// the slot-1 emit is consistent: declaring a writable target slot without
// emitting the matching @location raises `GPUPipelineError: Color target has
// no corresponding fragment output` at pipeline creation time.
struct FragOutput {
  @location(0) color: vec4<f32>,
  //>>ifdef CAPTURE_MODE
  //>>else
  @location(1) normalRoughness: vec4<f32>,
  //>>endif
  //>>ifdef LOG_DEPTH
  @builtin(frag_depth) depth: f32,
  //>>endif
};

// Packs the slot-1 attachment. Roughness is a 0.5 placeholder until per-material
// roughness is piped through the globe pipeline. Debug entry points pass a
// sentinel (0,0,0,*) when no real normal is available; consumers such as
// ambient occlusion check `length(xyz) < 0.01` and fall back to the
// depth-derived path for those pixels.
fn makeFragOutput(color: vec4<f32>, normalEC: vec3<f32>) -> FragOutput {
  var out: FragOutput;
  out.color = color;
  //>>ifdef CAPTURE_MODE
  //>>else
  //>>ifdef ENHANCED_OCEAN
  let gbufWaterW = clamp(g_enhancedWaterCoverage, 0.0, 1.0);
  let gbufNormalEC = select(
    normalEC,
    normalize(mix(normalEC, g_enhancedWaterNormalEC, gbufWaterW)),
    gbufWaterW > 1.0e-3,
  );
  let gbufRoughness = mix(0.90, g_enhancedWaterRoughness, gbufWaterW);
  out.normalRoughness = vec4<f32>(gbufNormalEC, gbufRoughness);
  //>>else
  out.normalRoughness = vec4<f32>(normalEC, 0.5);
  //>>endif
  //>>endif
  //>>ifdef LOG_DEPTH
  // Write logarithmic frag depth. g_fragLogDepth (the interpolated
  // depthFromNearPlusOne) is stashed at the top of fragmentMain so every
  // return path through makeFragOutput emits it without a parameter.
  // factor = camera.logDepth.z (oneOverLog2FarDepthFromNearPlusOne).
  out.depth = csm_writeLogDepth(g_fragLogDepth, camera.logDepth.z);
  //>>endif
  return out;
}

// Globe terrain pick entry point. Outputs the globe's
// pick color (packed at the camera-UB tail) into the single-target pick FBO.
// Rendered by the pick-pass pipeline, whose `buildPickPipelineDescriptor`
// strips the G-buffer slot-1 target, blend and MSAA from the color descriptor.
//
// Under the pick-fleet LOG_DEPTH module — compiled only when
// `isWebGPUPickLogDepthActive`, which is a separate master switch from the
// scene log switch — the globe pick writes the same log frag_depth its color
// sibling `makeFragOutput` writes: the interpolated `input.v_logDepth` through
// `csm_writeLogDepth` with factor `camera.logDepth.z`. Keeping the whole pick
// fleet on one encoding in the shared pick framebuffer is what lets nearer pick
// producers occlude farther ones. The `//>>else` branch is a single
// @location(0) output matching a bare vec4 return. There is no near-discard,
// because the color sibling has none.
//
// Pick over the globe is opt-in, and `globe.pickable` is the switch — but not
// by keeping the globe out of the pick pass. The command is attached for every
// selected tile whenever a pick pass is running
// (`GlobeSurfaceTileProviderRendering.addWebGPUDrawCommandsForTile`, gated on
// `cmdDesc.pickPipeline` and the pass, with no `pickable` test;
// `updateWebGPUForPick` rebuilds them unconditionally and says why: terrain
// classification picking needs the depth). What `globe.pickable` selects is the
// VALUE of the tail this entry point reads: `Globe.beginFrame` mirrors the
// globe's registered pick-ID color onto the tile provider only when the flag is
// set, and `WebGPUGlobeSurfaceCameraUB` packs (0,0,0,0) otherwise. A zero pick
// color resolves to no object, so `scene.pick` stays undefined over the globe by
// default, matching WebGL, and returns the Globe only when the app opts in —
// while the draw still contributes depth either way. `scene.pickPosition` reads
// the main-pass globe-depth texture rather than this framebuffer, so it works
// over terrain regardless.
//
// (This paragraph used to say the command was dispatched only when `pickable`
// was set. It never was; the conclusion was right and the mechanism was not.
// The difference is load-bearing for the draped-vector composite below, which
// needs the pick pass to reach vector-carrying tiles that the globe itself is
// not answering for.)
//
// The clipping-plane discard IS mirrored here, so a surface the planes cut away
// neither answers a pick nor occludes one, as in WebGL's pick variant. The
// cartographic-limit and clipping-polygon discards are not mirrored yet.
//
// Draped vector polygons and polylines DO get their own pick color here, over
// the globe's, through `vectorPickColorOver` — the twin of the `command.pickId`
// WebGL sets per vector-carrying tile. That is an addition to the opt-in above rather than
// a change to it: the vector answers only where a vector is actually draped and
// carries a pick id, and every other fragment still writes `camera.pickColor`.
struct PickFragOutput {
  @location(0) color: vec4<f32>,
  //>>ifdef LOG_DEPTH
  @builtin(frag_depth) depth: f32,
  //>>endif
};

@fragment
fn fragmentPickMain(input: VertexOutput) -> PickFragOutput {
  var out: PickFragOutput;
  // Screen-space Jacobian of the raw, unclamped tile UV, taken HERE at
  // fragment entry for the same reason `fragmentMain` hoists its own: WGSL
  // forbids a derivative builtin under non-uniform control flow and the vector
  // path is gated on a storage-buffer read, which is non-uniform by definition.
  let vectorUV_dx = dpdx(input.v_textureCoordinates.xy);
  let vectorUV_dy = dpdy(input.v_textureCoordinates.xy);
  if (OVR_GLOBE_ALLOW_DISCARD && globeClipByPlanes(input.v_positionEC)) { discard; }
  // Run the drape searches for their effect on `vectorPickPrimitiveIndex`; the
  // composited color is discarded. This is not an extra pass bolted onto pick —
  // it is what WebGL already does, where the pick variant of the globe shader
  // runs the WHOLE color fragment shader (`czm_non_pick_main`) and then
  // evaluates `command.pickId`, which is how the GLSL global this reads gets
  // set over there too. Polygons run first, as in `fragmentMain`, so a line
  // drawn over a fill answers for itself. A tile with nothing draped early-outs
  // on the placeholder buffer's zero `gridWidth` after one u32 load.
  _ = vectorPolygonRender(input.v_textureCoordinates.xy, vec4<f32>(0.0));
  _ = vectorPolylineRender(
    input.v_textureCoordinates.xy,
    vectorUV_dx,
    vectorUV_dy,
    vec4<f32>(0.0),
  );
  out.color = vectorPickColorOver(camera.pickColor);
  //>>ifdef LOG_DEPTH
  out.depth = csm_writeLogDepth(input.v_logDepth, camera.logDepth.z);
  //>>endif
  return out;
}

// Draped vector-tile polylines and polygon fills, the WGSL twin of
// VectorCommon.glsl.

// Header word indices into `vectorTileData`. Mirrored by
// `VECTOR_TILE_HEADER_*` in `WebGPUVectorTileResources.ts`.
const VECTOR_TILE_GRID_WIDTH: u32 = 0u;
const VECTOR_TILE_GRID_HEIGHT: u32 = 1u;
const VECTOR_TILE_SEGMENT_COUNT: u32 = 2u;
const VECTOR_TILE_PRIMITIVE_COUNT: u32 = 3u;
const VECTOR_TILE_CELL_END_BASE: u32 = 4u;
const VECTOR_TILE_SEGMENTS_BASE: u32 = 5u;
const VECTOR_TILE_SEGMENT_PRIMITIVE_BASE: u32 = 6u;
const VECTOR_TILE_PRIMITIVES_BASE: u32 = 7u;
// The polygon family's own header words. It carries its OWN grid dimensions:
// `packPolylineGrid` and `packPolygonGrid` size their grids from their own
// geometry counts and routinely disagree on the same tile.
const VECTOR_TILE_POLYGON_GRID_WIDTH: u32 = 8u;
const VECTOR_TILE_POLYGON_GRID_HEIGHT: u32 = 9u;
const VECTOR_TILE_POLYGON_EDGE_COUNT: u32 = 10u;
const VECTOR_TILE_POLYGON_CELL_END_BASE: u32 = 11u;
const VECTOR_TILE_POLYGON_EDGES_BASE: u32 = 12u;
const VECTOR_TILE_POLYGON_EDGE_PRIMITIVE_BASE: u32 = 13u;

// Words per record in the primitives run. Mirrored by
// `VECTOR_PRIMITIVE_STRIDE` in `WebGPUVectorTileResources.ts`, which is what
// the packer strides by; the two are a matched pair and neither may change
// alone. Declared once here and read through `vectorPrimitiveRecord` below, so
// the stride appears in exactly one expression on this side.
const VECTOR_PRIMITIVE_STRIDE: u32 = 3u;

// One primitive's material and identity, as the primitives run stores it.
struct VectorPrimitiveRecord {
  // Magnitude is the FULL stroke width; a negative marks a width in ground
  // meters rather than screen pixels (`VectorPipeline.packPolylineCollectionData`).
  signedWidth: f32,
  color: vec4<f32>,
  // Zero when the tile has no pick data for this primitive — see
  // `vectorPickColorOver`.
  pickColor: vec4<f32>,
}

// Read one primitive record. Every consumer of the primitives run goes through
// here, which is what keeps the stride and the word order in one place.
//
// `unpack4x8unorm` yields (r, g, b, a) from the low byte upward, which is the
// order the packer writes both color words in.
fn vectorPrimitiveRecord(
  primitivesBase: u32,
  primitiveIndex: u32,
) -> VectorPrimitiveRecord {
  let p = primitivesBase + primitiveIndex * VECTOR_PRIMITIVE_STRIDE;
  var record: VectorPrimitiveRecord;
  record.signedWidth = bitcast<f32>(vectorTileData[p]);
  record.color = unpack4x8unorm(vectorTileData[p + 1u]);
  if (VECTOR_PRIMITIVE_STRIDE >= 3u) {
    record.pickColor = unpack4x8unorm(vectorTileData[p + 2u]);
  } else {
    record.pickColor = vec4<f32>(0.0);
  }
  return record;
}

// Primitive index of the topmost vector draped over this fragment, or -1 for
// none. The twin of the `int vectorPickPrimitiveIndex = -1` global
// `VectorCommon.glsl` declares at its top: `vectorPolylineRender` writes it
// where the GLSL writes its own, and `vectorPickColorOver` reads it. A
// `var<private>` is instantiated and re-initialized per invocation, so each
// fragment starts at -1 exactly as the GLSL global does.
var<private> vectorPickPrimitiveIndex: i32 = -1;

// UV-space offset from the closest point on the segment to p.
// Line-for-line port of `VectorCommon.glsl::vectorOffsetToLine`.
fn vectorOffsetToLine(p: vec2<f32>, lineSegment: vec4<f32>) -> vec2<f32> {
  let a = lineSegment.xy;
  let b = lineSegment.zw;
  let ab = b - a;
  let abLengthSquared = dot(ab, ab);
  if (abLengthSquared < 1.0e-8) {
    return p - a;
  }
  let t = clamp(dot(p - a, ab) / abLengthSquared, 0.0, 1.0);
  return p - (a + t * ab);
}

// mat2x2 is column-major in both WGSL and GLSL: m[0] is the first COLUMN, so
// the matrix is [[m[0].x, m[1].x], [m[0].y, m[1].y]] and
// det = m[0].x*m[1].y - m[1].x*m[0].y.
fn vectorDeterminant2x2(m: mat2x2<f32>) -> f32 {
  return m[0].x * m[1].y - m[1].x * m[0].y;
}

// Largest UV-Jacobian condition number (ratio of singular values) this shader
// will still invert. Above it the matrix carries no usable pixel metric and the
// fragment is abandoned. See `vectorPolylineRender` for why an exactly-zero
// determinant is not a sufficient test. Must match
// `VectorCommon.glsl::VECTOR_UV_JACOBIAN_MAX_CONDITION`.
const VECTOR_UV_JACOBIAN_MAX_CONDITION: f32 = 1.0e3;

// ‖m‖_F² — the squared Frobenius norm, i.e. σmax² + σmin². Paired with
// `vectorDeterminant2x2` (= σmax·σmin) it gives the condition number as
// ‖m‖_F² / |det| = κ + 1/κ, with no square root and no dependence on the
// matrix's overall scale.
fn vectorNormSquared2x2(m: mat2x2<f32>) -> f32 {
  return dot(m[0], m[0]) + dot(m[1], m[1]);
}

// WGSL has no `inverse()` builtin (GLSL does — `VectorCommon.glsl` line 37).
//
// PRECONDITION: `det` is the caller's `vectorDeterminant2x2(m)` and is already
// known non-singular. `vectorPolylineRender` tests it and abandons the whole
// vector path when it is zero — the test CANNOT live in here.
//
// This function has no way to say "no line is ever within range", so any matrix
// it could return for a singular input is wrong. The zero matrix — the obvious
// safe-looking choice — is the worst of them: `screenFromUv * offsetUv` becomes
// the zero vector, so `length(...) < lineWidth` is true for the first segment
// in the cell however far away that segment is, and the fragment gets painted.
// Terrain skirt quads have an exactly singular UV Jacobian, so that fallback
// paints every skirt fragment of a vector-carrying tile with the tile's first
// segment colour.
fn vectorInverse2x2(m: mat2x2<f32>, det: f32) -> mat2x2<f32> {
  let invDet = 1.0 / det;
  return mat2x2<f32>(
    vec2<f32>(m[1].y * invDet, -m[0].y * invDet),
    vec2<f32>(-m[1].x * invDet, m[0].x * invDet),
  );
}

// Drape clamped vector polylines onto the terrain surface. The fragment's
// tile UV picks a grid cell, then only that cell's line segments (packed in
// tile-local UV space) are tested for proximity. Within the line width, the
// vector color is alpha-composited over the terrain (no discard).
//
// Port of `VectorCommon.glsl::vectorPolylineRender`, with two deliberate
// deviations, both forced by WGSL rules rather than by choice:
//
//   1. The screen-space Jacobian is passed IN (`uvDx`/`uvDy`) instead of taken
//      with `dFdx`/`dFdy` inside the function. WGSL's uniformity analysis
//      rejects a derivative builtin reached through non-uniform control flow,
//      and every read from a `var<storage>` is non-uniform by definition — so
//      the header gate below would make an inline `dpdx` a shader-creation
//      error. The caller takes them at fragment entry while control flow is
//      still uniform (the same discipline `geoUV_dx`/`geoUV_dy` already use
//      for `textureSampleGrad`).
//   2. The five texelFetch tables are one storage buffer (see the binding
//      comment at the top of this file).
//
// The loop bound is clamped against the header's own `segmentCount`: a
// corrupt or stale offset must not turn a per-fragment loop unbounded.
fn vectorPolylineRender(
  vectorUv: vec2<f32>,
  uvDx: vec2<f32>,
  uvDy: vec2<f32>,
  baseColor: vec4<f32>,
) -> vec4<f32> {
  let gridWidth = vectorTileData[VECTOR_TILE_GRID_WIDTH];
  let gridHeight = vectorTileData[VECTOR_TILE_GRID_HEIGHT];
  // Placeholder buffer (or a tile with no clamped vector geometry): one load,
  // one compare, done. This is the default path on every globe fragment.
  if (gridWidth == 0u || gridHeight == 0u) {
    return baseColor;
  }

  let segmentCount = vectorTileData[VECTOR_TILE_SEGMENT_COUNT];
  let primitiveCount = vectorTileData[VECTOR_TILE_PRIMITIVE_COUNT];
  if (segmentCount == 0u || primitiveCount == 0u) {
    return baseColor;
  }

  let cellEndBase = vectorTileData[VECTOR_TILE_CELL_END_BASE];
  let segmentsBase = vectorTileData[VECTOR_TILE_SEGMENTS_BASE];
  let segmentPrimitiveBase = vectorTileData[VECTOR_TILE_SEGMENT_PRIMITIVE_BASE];
  let primitivesBase = vectorTileData[VECTOR_TILE_PRIMITIVES_BASE];

  // `VectorCommon.glsl`'s `vectorCoverageRadius`, delivered as a uniform
  // rather than a compile-time constant. Clamped against a negative, which
  // would invert the saturation test below into an early break on the first
  // segment.
  let coverageRadius = max(tile.vectorCoverageRadius, 0.0);

  // Inverse UV-per-pixel Jacobian: measures line distance in screen pixels so
  // width stays constant under anisotropic (oblique) foreshortening.
  //
  // A SINGULAR Jacobian has no inverse and therefore no pixel-space distance at
  // all, so the only correct answer for the fragment is "no line is in range".
  // This is not a theoretical case: terrain SKIRT quads hit it on every tile.
  // `HeightmapTessellator` computes a skirt vertex's `u`/`v` from the UNMOVED
  // edge latitude/longitude (the skirt offset is applied to the position
  // afterwards), so a north/south skirt quad carries a bit-identical `v` at all
  // four corners — both screen derivatives of `v` are exactly 0 and so is the
  // determinant. GLSL's `inverse()` divides by that zero, every comparison
  // against the resulting Inf/NaN is false, and WebGL silently drapes nothing;
  // the WGSL twin has to say so explicitly.
  //
  // A zero-matrix fallback collapses the distance to 0, which is `< lineWidth`
  // for the first segment in the cell regardless of where that segment is, so
  // the entire skirt ring of every vector-carrying tile gets painted with that
  // tile's first segment colour, drawn as faint lines along the tile-row
  // boundaries.
  //
  // An exactly-zero determinant is not a sufficient test on either backend. The
  // shader never sees the skirt's exact algebra; it sees `dpdx`/`dpdy` of a
  // perspective-interpolated varying, and interpolating a bit-identical
  // attribute still divides by the interpolated 1/w, so the recovered `v` lands
  // within an ulp or so of the edge value rather than on it. On a skirt seen
  // edge-on at nadir the quad's screen footprint collapses, which amplifies
  // that residue and inflates the `u` derivatives, so the determinant is small
  // but non-zero, the exact test lets it through, and the inverted matrix
  // reports a pixel distance far shorter than the true one — painting the
  // fragment with a segment tens or hundreds of pixels away.
  //
  // The rejection is therefore on the condition number, which is what "this
  // matrix carries no usable pixel metric" actually means. ‖M‖_F² / |det| is
  // exactly κ + 1/κ for
  // a 2x2: scale-invariant, sqrt-free, and unmovable by tile size, zoom or line
  // width. A skirt lands in the 1e4..1e6 band because its small singular value
  // is pure interpolation residue; legitimate grazing foreshortening on a drawn
  // tile stays under ~100 (past ~1e3 the tile is thinner than a pixel and has
  // nothing to drape). The determinant term still catches the exactly-singular
  // case, including the all-zero matrix that the ratio test cannot see.
  let uvJacobian = mat2x2<f32>(uvDx, uvDy);
  let uvJacobianDet = vectorDeterminant2x2(uvJacobian);
  let uvJacobianNormSquared = vectorNormSquared2x2(uvJacobian);
  if (abs(uvJacobianDet) < 1.0e-20 ||
      uvJacobianNormSquared > VECTOR_UV_JACOBIAN_MAX_CONDITION * abs(uvJacobianDet)) {
    return baseColor;
  }
  let screenFromUv = vectorInverse2x2(uvJacobian, uvJacobianDet);

  // GROUND-METRE widths. `VectorCommon.glsl:141-147`:
  //
  //   mat2 metersFromUv = mat2(u_vectorMetersPerUv.x, 0.0, 0.0, u_vectorMetersPerUv.y);
  //   float pixelsPerMeter = 1.0 / max(length(metersFromUv * dFdx(vectorUv)),
  //                                    length(metersFromUv * dFdy(vectorUv)));
  //
  // `metersFromUv` is diagonal, so the product is a componentwise scale and no
  // matrix is needed here. The derivatives are the SAME `uvDx`/`uvDy` the
  // caller already hoisted to fragment entry, so unlike the GLSL this needs no
  // "computed unconditionally to stay in uniform control flow" note — there is
  // no derivative builtin left in this function to keep uniform.
  //
  // WebGL selects the three arms with `VECTOR_WIDTH_IN_METERS` /
  // `VECTOR_WIDTH_MIXED_UNITS` (shader-set flag bits derived from
  // `vectorData.hasMeterWidths` / `hasPixelWidths`). This backend runs the
  // MIXED arm unconditionally instead, per primitive, on the sign that is
  // already in the packed width: a pixels-only tile has no negative width and
  // therefore takes the pixel arm on every primitive, byte-identically to
  // before, and a metres-only tile takes the metres arm on every primitive.
  // One runtime branch covers all three GLSL arms and forks no pipeline
  // variant, which is the same reasoning `vectorCoverageRadius` is a uniform
  // for rather than a define.
  let metersPerUv = tile.vectorMetersPerUv;
  let metersDx = length(metersPerUv * uvDx);
  let metersDy = length(metersPerUv * uvDy);
  let metersPerPixel = max(metersDx, metersDy);
  // The GLSL divides by that maximum with no guard, because its metres arm is
  // compiled out unless the tile actually baked a metres width — and a tile
  // that did always carries a positive `metersPerUv`. Here the arm is always
  // present, so state the precondition: an unwritten (all-zero) uniform would
  // make `pixelsPerMeter` infinite and flood the tile with the first segment's
  // colour. Falling back to the pixel arm is the survivable failure, and it is
  // unreachable in every configuration that can produce a negative width.
  let metersUsable = metersPerPixel > 0.0;
  let pixelsPerMeter = 1.0 / metersPerPixel;

  // `i32(f32)` truncates toward zero, matching GLSL's `int(float)`.
  let cellX = u32(clamp(i32(vectorUv.x * f32(gridWidth)), 0, i32(gridWidth) - 1));
  let cellY = u32(clamp(i32(vectorUv.y * f32(gridHeight)), 0, i32(gridHeight) - 1));
  let cellIndex = cellX + cellY * gridWidth;

  // GLSL reads the packed header (gridW, gridH, end0, end1, …) with a +2 / +1
  // bias; here the end-offset array is its own run, so cell i's end is
  // `cellEnd[i]` and its start is `cellEnd[i - 1]` (0 for cell 0).
  var indexEnd = vectorTileData[cellEndBase + cellIndex];
  var indexStart = 0u;
  if (cellIndex != 0u) {
    indexStart = vectorTileData[cellEndBase + cellIndex - 1u];
  }
  indexEnd = min(indexEnd, segmentCount);
  indexStart = min(indexStart, indexEnd);

  // Signed distance to the nearest edge, negative inside the line. Consecutive
  // segments overlap at their shared vertex, so only the nearest is composited;
  // compositing each in turn would darken the joints.
  var nearestEdgeDistance = 1.0e30;
  var nearestPrimitiveIndex = 0u;

  for (var i = indexStart; i < indexEnd; i = i + 1u) {
    let s = segmentsBase + i * 4u;
    let segment = vec4<f32>(
      bitcast<f32>(vectorTileData[s]),
      bitcast<f32>(vectorTileData[s + 1u]),
      bitcast<f32>(vectorTileData[s + 2u]),
      bitcast<f32>(vectorTileData[s + 3u]),
    );

    let primitiveIndex = min(
      vectorTileData[segmentPrimitiveBase + i],
      primitiveCount - 1u,
    );
    // The width crosses as a signed VALUE, matching the R32F width texture
    // `VectorCommon.glsl` reads: the magnitude is the FULL stroke width, so
    // the distance test is against half of it, and a negative marks a width in
    // ground meters (`VectorPipeline.packPolylineCollectionData` negates when
    // `collection.widthUnits === "meters"`).
    let lineWidth = vectorPrimitiveRecord(
      primitivesBase,
      primitiveIndex,
    ).signedWidth;
    let halfWidth = abs(lineWidth) * 0.5;

    let offsetUv = vectorOffsetToLine(vectorUv, segment);
    // The two arms of `VectorCommon.glsl:192-198`. Both end in PIXELS: the
    // metres arm measures the offset and the half-width on the ground and then
    // converts the whole signed distance with `pixelsPerMeter`, so the coverage
    // ramp below is one unit system whatever a width was authored in.
    var edgeDistance = length(screenFromUv * offsetUv) - halfWidth;
    if (lineWidth < 0.0 && metersUsable) {
      edgeDistance =
        (length(metersPerUv * offsetUv) - halfWidth) * pixelsPerMeter;
    }

    if (edgeDistance < nearestEdgeDistance) {
      nearestEdgeDistance = edgeDistance;
      nearestPrimitiveIndex = primitiveIndex;
    }

    // Coverage is saturated; no further segment can raise it. Only the nearest
    // segment supplies the color, so overlapping translucent lines do not blend.
    if (nearestEdgeDistance <= -coverageRadius) {
      break;
    }
  }

  // Also the empty-cell exit: an untouched `nearestEdgeDistance` is 1.0e30.
  if (nearestEdgeDistance > coverageRadius) {
    return baseColor;
  }

  // `smoothstep(low, high, x)` is undefined when its two edges coincide, which
  // is exactly what a zero radius gives. GLSL never reaches that case because
  // `#ifdef VECTOR_ANTIALIAS` picks the constant at compile time; a runtime
  // radius needs the branch to reproduce both behaviours.
  var coverage = 1.0;
  if (coverageRadius > 0.0) {
    coverage = 1.0 - smoothstep(-coverageRadius, coverageRadius, nearestEdgeDistance);
  }

  // The nearest draped primitive is also what the pick pass answers with, so
  // publish it here — the same statement, at the same point in the composite,
  // that `VectorCommon.glsl::vectorPolylineRender` makes just before it reads
  // the color texture.
  vectorPickPrimitiveIndex = i32(nearestPrimitiveIndex);

  // Alpha-composite vector over terrain.
  var vectorColor = vectorPrimitiveRecord(
    primitivesBase,
    nearestPrimitiveIndex,
  ).color;
  vectorColor.a = vectorColor.a * coverage;
  return vectorColor * vec4<f32>(vectorColor.aaa, 1.0)
    + baseColor * (1.0 - vectorColor.a);
}

// Pick color of the vector draped over this fragment, or the surface's own
// where none is. The WGSL twin of `VectorCommon.glsl::vectorPickColorOver`,
// which `GlobeSurfaceTileProviderRendering.js` installs on the WebGL globe as
// `command.pickId = "vectorPickColorOver(vec4(0.0))"`, per tile, for exactly
// the tiles whose `vectorData.show` is set.
//
// That per-tile opt-in survives here without a command-level test, because on
// this backend the same fact is in the data: a tile with nothing draped binds
// the 56-byte all-zero placeholder, `vectorPolylineRender` early-outs on its
// zero `gridWidth` after one u32 load, the index below is still -1, and the
// pick pass writes exactly what it wrote before this function existed.
//
// The surface color passed in is this backend's `camera.pickColor` rather than
// WebGL's literal `vec4(0.0)`. `globe.pickable` decides whether the globe
// answers for itself — `Globe.beginFrame` packs a zero tail when it is false,
// which is the default — and a draped line is not a reason to take that
// decision away from it.
//
// A zero pick word is the CPU bake's "this primitive has no pick id":
// `VectorPipeline._writePickColor` writes `Color.fromRgba(0)` when the
// collection was constructed without `allowPicking`, and the same zeros are
// what a tile baked before `BufferPrimitiveCollection._updatePickIds` first ran
// carries until the pick-id write dirties the collection and it re-bakes. In
// neither case has anything asked to shadow the globe's own answer, so the
// surface color stands. The backends can differ on that only when
// `globe.pickable` is true, which the WebGL globe path has never honored.
fn vectorPickColorOver(surfacePickColor: vec4<f32>) -> vec4<f32> {
  if (vectorPickPrimitiveIndex < 0) {
    return surfacePickColor;
  }
  let primitivesBase = vectorTileData[VECTOR_TILE_PRIMITIVES_BASE];
  let pickColor = vectorPrimitiveRecord(
    primitivesBase,
    u32(vectorPickPrimitiveIndex),
  ).pickColor;
  if (all(pickColor == vec4<f32>(0.0))) {
    return surfacePickColor;
  }
  return pickColor;
}

// True if a horizontal +x ray from p crosses the edge. The half-open interval
// (> vs <=) counts a ray through a shared vertex exactly once.
// Line-for-line port of `VectorCommon.glsl::vectorEdgeCrossesRay`.
fn vectorEdgeCrossesRay(edge: vec4<f32>, p: vec2<f32>) -> bool {
  if ((edge.y > p.y) == (edge.w > p.y)) {
    return false;
  }

  let t = (p.y - edge.y) / (edge.w - edge.y);
  let xIntersect = edge.x + t * (edge.z - edge.x);
  return p.x < xIntersect;
}

// Composites a polygon's fill over baseColor when the pixel is inside it. A
// negative index (empty cell or first iteration) or an outside pixel is a
// no-op. Port of `VectorCommon.glsl::vectorCompositePolygonFill`; the primitive
// index is signed for the same reason it is there — -1 is the "no group yet"
// sentinel, and the buffer's own indices are unsigned.
fn vectorCompositePolygonFill(
  baseColor: vec4<f32>,
  primitivesBase: u32,
  primitiveIndex: i32,
  inside: bool,
) -> vec4<f32> {
  if (!inside || primitiveIndex < 0) {
    return baseColor;
  }

  // The fill the pixel ends up under is what the pick pass answers with, as
  // `VectorCommon.glsl::vectorCompositePolygonFill` publishes it.
  vectorPickPrimitiveIndex = primitiveIndex;

  let fillColor = vectorPrimitiveRecord(
    primitivesBase,
    u32(primitiveIndex),
  ).color;
  return fillColor * vec4<f32>(fillColor.aaa, 1.0)
    + baseColor * (1.0 - fillColor.a);
}

// Drape vector polygon fills onto the terrain surface. The fragment's
// tile UV picks a grid cell whose edges were clipped to the cell on the CPU,
// forming closed loops, so an even-odd horizontal ray cast within the cell
// decides coverage. Edges arrive grouped by primitive; each covering
// primitive's fill color is alpha-composited in primitive order (no discard).
//
// Port of `VectorCommon.glsl::vectorPolygonRender`, with the same single
// deliberate deviation the polyline twin carries: the three texelFetch tables
// are three runs of one storage buffer. There is no Jacobian here — polygon
// coverage is a pure inside/outside test with no width and no anti-aliasing —
// so unlike its polyline sibling this function needs no derivative hoisting and
// takes none.
//
// The loop bound is clamped against the header's own `polygonEdgeCount`: a
// corrupt or stale offset must not turn a per-fragment loop unbounded.
fn vectorPolygonRender(vectorUv: vec2<f32>, baseColor: vec4<f32>) -> vec4<f32> {
  let gridWidth = vectorTileData[VECTOR_TILE_POLYGON_GRID_WIDTH];
  let gridHeight = vectorTileData[VECTOR_TILE_POLYGON_GRID_HEIGHT];
  // Placeholder buffer, a tile with no clamped polygons, or a polyline-only
  // tile: one load, one compare, done. This is the default path on every globe
  // fragment, and it is what makes a polyline-only tile byte-identical to what
  // it rendered before this function existed.
  if (gridWidth == 0u || gridHeight == 0u) {
    return baseColor;
  }

  let edgeCount = vectorTileData[VECTOR_TILE_POLYGON_EDGE_COUNT];
  let primitiveCount = vectorTileData[VECTOR_TILE_PRIMITIVE_COUNT];
  if (edgeCount == 0u || primitiveCount == 0u) {
    return baseColor;
  }

  let cellEndBase = vectorTileData[VECTOR_TILE_POLYGON_CELL_END_BASE];
  let edgesBase = vectorTileData[VECTOR_TILE_POLYGON_EDGES_BASE];
  let edgePrimitiveBase =
    vectorTileData[VECTOR_TILE_POLYGON_EDGE_PRIMITIVE_BASE];
  let primitivesBase = vectorTileData[VECTOR_TILE_PRIMITIVES_BASE];

  // `i32(f32)` truncates toward zero, matching GLSL's `int(float)`.
  let cellX = u32(clamp(i32(vectorUv.x * f32(gridWidth)), 0, i32(gridWidth) - 1));
  let cellY = u32(clamp(i32(vectorUv.y * f32(gridHeight)), 0, i32(gridHeight) - 1));
  let cellIndex = cellX + cellY * gridWidth;

  // GLSL's `vectorCellRange` reads the packed header (gridW, gridH, end0, …)
  // with a +2 / +1 bias; here the end-offset array is its own run, so cell i's
  // end is `cellEnd[i]` and its start is `cellEnd[i - 1]` (0 for cell 0).
  var indexEnd = vectorTileData[cellEndBase + cellIndex];
  var indexStart = 0u;
  if (cellIndex != 0u) {
    indexStart = vectorTileData[cellEndBase + cellIndex - 1u];
  }
  indexEnd = min(indexEnd, edgeCount);
  indexStart = min(indexStart, indexEnd);

  var color = baseColor;
  var currentPrimitive = -1;
  var inside = false;

  for (var i = indexStart; i < indexEnd; i = i + 1u) {
    let e = edgesBase + i * 4u;
    let edge = vec4<f32>(
      bitcast<f32>(vectorTileData[e]),
      bitcast<f32>(vectorTileData[e + 1u]),
      bitcast<f32>(vectorTileData[e + 2u]),
      bitcast<f32>(vectorTileData[e + 3u]),
    );

    let primitiveIndex = i32(min(
      vectorTileData[edgePrimitiveBase + i],
      primitiveCount - 1u,
    ));

    // A new primitive means the previous group is complete: composite it,
    // then start counting the new one fresh.
    if (primitiveIndex != currentPrimitive) {
      color = vectorCompositePolygonFill(
        color,
        primitivesBase,
        currentPrimitive,
        inside,
      );
      currentPrimitive = primitiveIndex;
      inside = false;
    }

    if (vectorEdgeCrossesRay(edge, vectorUv)) {
      inside = !inside;
    }
  }

  // The last primitive group has no trailing edge to trigger its composite.
  return vectorCompositePolygonFill(
    color,
    primitivesBase,
    currentPrimitive,
    inside,
  );
}

//>>ifdef GLOBE_VECTOR_CLIP
// Exact tile-UV even-odd polygon clip (port of `VectorCommon.glsl::vectorClip`)
// over `globeClippingData`. Groups edges by non-negative `primitiveIndex` so
// `options.holes` cancel within their own polygon while overlapping polygons
// UNION cleanly, with no 8-extent limit.
fn globeVectorClip(vectorUv: vec2<f32>, inverse: bool) -> bool {
  let gridWidth = globeClippingData[VECTOR_TILE_POLYGON_GRID_WIDTH];
  let gridHeight = globeClippingData[VECTOR_TILE_POLYGON_GRID_HEIGHT];
  if (gridWidth == 0u || gridHeight == 0u) {
    return inverse;
  }
  let edgeCount = globeClippingData[VECTOR_TILE_POLYGON_EDGE_COUNT];
  if (edgeCount == 0u) {
    return inverse;
  }
  let cellEndBase = globeClippingData[VECTOR_TILE_POLYGON_CELL_END_BASE];
  let edgesBase = globeClippingData[VECTOR_TILE_POLYGON_EDGES_BASE];
  let edgePrimitiveBase =
    globeClippingData[VECTOR_TILE_POLYGON_EDGE_PRIMITIVE_BASE];

  let cellX = u32(clamp(i32(vectorUv.x * f32(gridWidth)), 0, i32(gridWidth) - 1));
  let cellY = u32(clamp(i32(vectorUv.y * f32(gridHeight)), 0, i32(gridHeight) - 1));
  let cellIndex = cellX + cellY * gridWidth;

  var indexEnd = globeClippingData[cellEndBase + cellIndex];
  var indexStart = 0u;
  if (cellIndex != 0u) {
    indexStart = globeClippingData[cellEndBase + cellIndex - 1u];
  }
  indexEnd = min(indexEnd, edgeCount);
  indexStart = min(indexStart, indexEnd);

  var currentPrimitive: i32 = -1;
  var inside: bool = false;

  for (var i: u32 = indexStart; i < indexEnd; i = i + 1u) {
    let e = edgesBase + i * 4u;
    let edge = vec4<f32>(
      bitcast<f32>(globeClippingData[e]),
      bitcast<f32>(globeClippingData[e + 1u]),
      bitcast<f32>(globeClippingData[e + 2u]),
      bitcast<f32>(globeClippingData[e + 3u]),
    );
    let primitiveIndex = i32(globeClippingData[edgePrimitiveBase + i]);
    if (primitiveIndex != currentPrimitive) {
      if (inside) {
        return !inverse;
      }
      currentPrimitive = primitiveIndex;
      inside = false;
    }
    if (vectorEdgeCrossesRay(edge, vectorUv)) {
      inside = !inside;
    }
  }

  if (inside) {
    return !inverse;
  }
  return inverse;
}
//>>endif
// GLOBE-UNDERGROUND-COLOR — port of GlobeFS.glsl `interpolateByDistance`
// (lines 159-167). nearFarScalar packs (near, nearValue, far, farValue);
// returns the value interpolated by the clamped distance ramp. Prefixed
// `globe_` (like globe_rgbToHsb) to avoid collisions if this shader ends up
// in a module graph with other WGSL that ports the same GLSL helper.
fn globe_interpolateByDistance(nearFarScalar: vec4<f32>, distance: f32) -> f32 {
  let startDistance = nearFarScalar.x;
  let startValue = nearFarScalar.y;
  let endDistance = nearFarScalar.z;
  let endValue = nearFarScalar.w;
  let t = clamp((distance - startDistance) / (endDistance - startDistance), 0.0, 1.0);
  return mix(startValue, endValue, t);
}

// Debug-only per-term bypass predicate.
// `CesiumDebug.globeFragmentDebug('bypass-*')` writes sentinels 21e9..27e9
// into `tile.time` (registry: WebGPUGlobeFragmentDebug.ts). Unlike the
// visualization modes, the bypass modes do not short-circuit
// fragmentMain — the full shading path runs with exactly ONE term skipped,
// so `diag-globe-belowsurface-decomp.mjs` can attribute the WebGL↔WebGPU
// signed-dRGB residual per term. Production output is untouched: the
// sentinel writer is pragma-stripped and the real `tile.time` is
// < 1e6, so every predicate is false (one uniform compare per site).
fn globe_debugBypassActive(sentinel: f32) -> bool {
  return tile.time > sentinel - 0.5e9 && tile.time < sentinel + 0.5e9;
}

@fragment
fn fragmentMain(
  input: VertexOutput,
  // GLOBE-UNDERGROUND-COLOR — rasterizer facing (gl_FrontFacing analogue).
  // The underground tint applies to BACK-facing fragments only (the inside
  // of the globe seen from below), matching GlobeFS.glsl `czm_backFacing()`.
  // The globe pipeline uses frontFace: "ccw" (WebGL default winding), so the
  // builtin's semantics match gl_FrontFacing exactly.
  @builtin(front_facing) frontFacing: bool,
) -> FragOutput {
  // Hoisted to the top of the function so every return path, including the
  // roughly 30 early debug returns below, has a real eye-space normal to emit
  // on slot 1. The vertex shader always writes v_normalEC, so the read is safe
  // regardless of the hasNormals pipeline variant.
//>>ifdef GLOBE_MATERIAL_LIGHTING
  var normalEC = normalize(input.v_normalEC);
//>>else
  let normalEC = normalize(input.v_normalEC);
//>>endif
  // Clamp the interpolated texture coordinates to [0,1], matching WebGL
  // GlobeFS.glsl line 396:
  //   `computeDayColor(u_initialColor, clamp(v_textureCoordinates, 0.0, 1.0), ...)`
  // (upstream's workaround for rasterizer interpolation overshoot at tile
  // edges: fragments on shared tile boundaries can see UVs epsilon-outside
  // [0,1] even though the VS emits exactly 0/1). Without the clamp the
  // overshoot fails the `texCoordsAlpha` step-mask (rect is typically
  // (0,0,1,1)), zeroing every imagery layer for that fragment and exposing
  // the dark-blue `initialColor` (0, 0, 0.5), which draws as dashed tile-seam
  // grid lines and accounts for 62% of the mid-zoom residual against WebGL.
  // The clamp moves UVs by at most ~1e-6, invisible everywhere except the seam
  // mask.
  var geoUV = clamp(input.v_textureCoordinates.xy, vec2<f32>(0.0), vec2<f32>(1.0));
  var webMercT = clamp(input.v_textureCoordinates.z, 0.0, 1.0);
  // The 'bypass-seam-clamp' debug mode (25e9) reverts to
  // the raw, unclamped interpolated UVs so the seam-clamp delta can be
  // measured in isolation. `tile.time` is uniform, so control flow stays
  // uniform and the dpdx/dpdy below remain valid. Never taken in production.
  if (globe_debugBypassActive(25.0e9)) {
    geoUV = input.v_textureCoordinates.xy;
    webMercT = input.v_textureCoordinates.z;
  }

  //>>ifdef LOG_DEPTH
  // Stash the interpolated log-depth varying so makeFragOutput (called from
  // ~15 return sites, including the early debug returns) can write frag_depth.
  g_fragLogDepth = input.v_logDepth;
  //>>endif

  // Per-fragment UV derivatives, computed at fragment entry
  // while control flow is still uniform. Used by `sampleImagery` calls
  // below via `textureSampleGrad`, which is the only WGSL sampling
  // function that picks a mip level (via the gradient magnitude) AND
  // is legal to call after non-uniform discard/return. The previous
  // `textureSampleLevel(uv, 0.0)` formulation hard-locked sampling to
  // mip 0 — the WebGPU/WebGL ~4× brightness gap at orbital altitudes
  // was the alias pattern under-sampling bright pixels.
  let geoUV_dx = dpdx(geoUV);
  let geoUV_dy = dpdy(geoUV);
  // For webMercatorT-sampled layers the V coordinate is the per-vertex
  // varying instead of geoUV.y, so its derivative is also needed.
  let webMercUV_dx = vec2<f32>(geoUV_dx.x, dpdx(webMercT));
  let webMercUV_dy = vec2<f32>(geoUV_dy.x, dpdy(webMercT));
//>>ifdef ENHANCED_OCEAN
  // Screen-space derivatives of the eye-space position, taken here while
  // control flow is uniform. The FFT lid below reads the face orientation they
  // give, to drop the vertical skirt walls of tiles under the FFT ocean.
  let lidPositionDx = dpdx(input.v_positionEC);
  let lidPositionDy = dpdy(input.v_positionEC);
  var enhancedWaterSkyKeep: f32 = 0.0;
  var shadedWaterCoverage = 0.0;
  g_enhancedWaterNormalEC = normalEC;
  g_enhancedWaterRoughness = 0.5;
  g_enhancedWaterCoverage = 0.0;
//>>endif
  // Screen-space Jacobian of the raw, unclamped tile UV, for the
  // draped vector-polyline width test near the end of this function.
  // GlobeFS.glsl passes `v_textureCoordinates.xy` unclamped to
  // `vectorPolylineRender`, so the derivative is taken on the raw varying too
  // (the seam clamp moves UVs by ~1e-6 but would zero the derivative on a
  // fragment whose whole quad clamps to the same edge value).
  // Taken HERE, at fragment entry, because WGSL forbids a derivative builtin
  // under non-uniform control flow and the vector path is gated on a
  // storage-buffer read, which is non-uniform by definition. Same reason
  // `geoUV_dx`/`geoUV_dy` are hoisted.
  let vectorUV_dx = dpdx(input.v_textureCoordinates.xy);
  let vectorUV_dy = dpdy(input.v_textureCoordinates.xy);
  // Eye-position derivatives for the clipping-plane edge band's pixel metric.
  let clipPositionEC_dx = dpdx(input.v_positionEC);
  let clipPositionEC_dy = dpdy(input.v_positionEC);
  // The night layer's magnification fade differentiates the same raw varying,
  // for the same reason: the seam clamp can collapse both lanes of an edge quad
  // onto one value, and a zero footprint reads as unmeasurable and returns the
  // layer at full strength — a bright hairline around every tile in the band.
  // The Mercator-sampled V is the raw varying's own third component here, where
  // webMercUV_dx above takes the clamped one for mip selection.
  let rawGeoUV_dx = vectorUV_dx;
  let rawGeoUV_dy = vectorUV_dy;
  let rawWebMercUV_dx = vec2<f32>(vectorUV_dx.x, dpdx(input.v_textureCoordinates.z));
  let rawWebMercUV_dy = vec2<f32>(vectorUV_dy.x, dpdy(input.v_textureCoordinates.z));

  // Helper: select geographic V or webMercatorT per layer.
  // Matches WebGL's u_dayTextureUseWebMercatorT. Packed 4 layers
  // per vec4 (`useWebMercatorTLayer[i/4][i%4]`); read all 16 here so the
  // per-layer blocks below stay branch-light.

  // UV debug visualization: Red=U, Green=V, Blue=webMercT
  // Triggered via tile.time > 1.0e9 (debug sentinel — `waveTime` is
  // `secsSinceEpoch % 1_000_000` so any threshold below 1 000 000 is
  // hit 90 %+ of the time and silently masquerades as the production
  // render output. Bumped to 1 e9 so a JS-side caller has to push the
  // value WAY past the natural range to opt in.)
  if (tile.time > 1.0e9 && tile.time < 1.5e9) {
    return makeFragOutput(vec4<f32>(geoUV.x, geoUV.y, webMercT, 1.0), normalEC);
  }
  // texCoordsAlpha debug. Trigger via tile.time in [1.5e9, 2.5e9].
  // Shows red = alpha mask for layer 0 (white means alpha=1, black=0),
  // green = the V coord clamped to [0,1], blue = layer 0 rect.y (minV).
  if (tile.time > 1.5e9 && tile.time < 2.5e9) {
    if (u32(tile.layerCount) >= 1u) {
      let r = tile.layers[0].texCoordsRect;
      let alpha = texCoordsAlpha(geoUV, r);
      return makeFragOutput(vec4<f32>(alpha, geoUV.y, r.y, 1.0), normalEC);
    }
    return makeFragOutput(vec4<f32>(1.0, 0.0, 1.0, 1.0), normalEC); // magenta = no layer
  }
  // layerCount debug. Trigger via tile.time in [2.5e9, 3.5e9].
  // Red = layer count / 16. Green = layer 0 alpha. Blue = layer 1 alpha
  // (if it exists). Each visible non-magenta tile should show layer 0
  // OR layer 1 alpha=1 for any given V, but never both 0.
  if (tile.time > 2.5e9 && tile.time < 3.5e9) {
    let lc = u32(tile.layerCount);
    let a0 = select(0.0, texCoordsAlpha(geoUV, tile.layers[0].texCoordsRect), lc >= 1u);
    let a1 = select(0.0, texCoordsAlpha(geoUV, tile.layers[1].texCoordsRect), lc >= 2u);
    return makeFragOutput(vec4<f32>(f32(lc) / 16.0, a0, a1, 1.0), normalEC);
  }
  // Direct imagery sample debug. Trigger via tile.time in
  // [3.5e9, 4.5e9]. Shows raw sample from layer 0 (no compositing,
  // no alpha mask). Confirms whether the reprojected texture content
  // itself is black or correct.
  if (tile.time > 3.5e9 && tile.time < 4.5e9) {
    if (u32(tile.layerCount) >= 1u) {
      let useWMT = tile.useWebMercatorTLayer[0].x;
      let uv = selectLayerUV(geoUV, webMercT, useWMT);
      let uv_dx = selectLayerUVDerivative(geoUV_dx, webMercUV_dx, useWMT);
      let uv_dy = selectLayerUVDerivative(geoUV_dy, webMercUV_dy, useWMT);
      //>>ifdef GLOBE_IMAGERY_ARRAY
      let tex = sampleImageryArray(0, texSampler, uv, tile.layers[0], uv_dx, uv_dy);
      //>>else
      let tex = sampleImagery(dayTexture0, texSampler, uv, tile.layers[0], uv_dx, uv_dy);
      //>>endif
      return makeFragOutput(vec4<f32>(tex.rgb, 1.0), normalEC);
    }
    return makeFragOutput(vec4<f32>(1.0, 0.0, 1.0, 1.0), normalEC);
  }
  // Explicit mip level debug. Forces sampling at mip 4 to
  // verify the mipmap chain exists and contains valid imagery. If the
  // output here matches sample0 then either mipmaps aren't generated
  // or the sampler isn't picking them. If different from sample0, the
  // chain IS valid and the issue is LOD selection / derivative magnitude.
  if (tile.time > 16.5e9 && tile.time < 17.5e9) {
    if (u32(tile.layerCount) >= 1u) {
      let useWMT = tile.useWebMercatorTLayer[0].x;
      let uv = selectLayerUV(geoUV, webMercT, useWMT);
      let scaledUV = uv * tile.layers[0].translationAndScale.zw +
        tile.layers[0].translationAndScale.xy;
      //>>ifdef GLOBE_IMAGERY_ARRAY
      let tex = textureSampleLevel(dayTextureArray, texSampler, scaledUV, 0, 4.0);
      //>>else
      let tex = textureSampleLevel(dayTexture0, texSampler, scaledUV, 4.0);
      //>>endif
      return makeFragOutput(vec4<f32>(tex.rgb, 1.0), normalEC);
    }
    return makeFragOutput(vec4<f32>(1.0, 0.0, 1.0, 1.0), normalEC);
  }
  // Visualize derivative magnitude as grayscale.
  // log2(max(|dx|, |dy|) * texSize) approximates the LOD value the
  // sampler computes. Should grow with camera distance.
  if (tile.time > 17.5e9 && tile.time < 18.5e9) {
    if (u32(tile.layerCount) >= 1u) {
      let useWMT = tile.useWebMercatorTLayer[0].x;
      let uv_dx = selectLayerUVDerivative(geoUV_dx, webMercUV_dx, useWMT);
      let uv_dy = selectLayerUVDerivative(geoUV_dy, webMercUV_dy, useWMT);
      let scale = tile.layers[0].translationAndScale.zw;
      let dx = uv_dx * scale;
      let dy = uv_dy * scale;
      let maxDeriv = max(max(abs(dx.x), abs(dx.y)), max(abs(dy.x), abs(dy.y)));
      // Encode log2(maxDeriv * 256) / 10 as gray (assumes 256x256 imagery).
      let lod = log2(max(maxDeriv * 256.0, 1e-6)) / 10.0 + 0.5;
      return makeFragOutput(vec4<f32>(lod, lod, lod, 1.0), normalEC);
    }
    return makeFragOutput(vec4<f32>(1.0, 0.0, 1.0, 1.0), normalEC);
  }
  // Eye cartographic frame certificate. Trigger via [27.5e9, 28.5e9]
  // (`CesiumDebug.globeFragmentDebug('eye-carto-frame')`).
  //
  // The three uniforms this reads are packed by the live camera-UB packer at
  // floats 244-263 and are otherwise consumed only by callers that do not
  // exist yet (the model clipping and model vector-lookup twins). This mode is
  // what makes the packing checkable in a real frame rather than only in Node:
  // it certifies the frame as it ARRIVES ON THE GPU, which is the half a
  // CPU-side spec cannot see.
  //
  // PASS is pure green. Each failure mode paints its own channel:
  //   R — how far `camera.eyeToEnu`'s columns are from orthonormal, ×1e4.
  //       A packer that wrote the mat3x3 as nine tight floats (GLSL `mat3`'s
  //       layout) instead of three vec4 columns lands column 1 inside column
  //       0's padding lane; the result is not a rotation and this saturates.
  //   B — |det - 1|, ×1e4. Separates a mirrored or scaled basis from a
  //       merely non-orthogonal one.
  //   magenta (R and B both saturated) — the tail is all zeros: never
  //       written, or the camera has no cartographic position and the packer
  //       zeroed it. A zero matrix gives BOTH |dot(c,c) - 1| = 1 AND
  //       |det - 1| = 1, so red and blue saturate together. The delta then
  //       divides by a zero curvature and returns NaN, not zero — a consumer
  //       must test determinant(eyeToEnu) != 0 BEFORE calling it.
  //   black — the basis IS a rotation but the delta failed anyway (non-zero
  //       selfResidual, or a non-finite fragment delta): suspect
  //       eyeEllipsoidCurvature, not the mat3x3 packing.
  // The delta function is evaluated on this fragment's real eye-space
  // position, not only on the origin, so the call cannot be folded away.
  if (tile.time > 27.5e9 && tile.time < 28.5e9) {
    let enu = camera.eyeToEnu;
    let c0 = enu[0];
    let c1 = enu[1];
    let c2 = enu[2];
    let orthoResidual =
      max(max(abs(dot(c0, c0) - 1.0), abs(dot(c1, c1) - 1.0)),
      max(max(abs(dot(c2, c2) - 1.0), abs(dot(c0, c1))),
          max(abs(dot(c0, c2)), abs(dot(c1, c2)))));
    let detError = abs(determinant(enu) - 1.0);
    // The delta from the camera to the camera is exactly zero for any frame
    // the packer wrote correctly — an end-to-end round trip through both
    // curvature reciprocals and the eye height.
    let selfDelta = globe_eyeToCartographicDelta(vec3<f32>(0.0, 0.0, 0.0));
    let selfResidual = abs(selfDelta.x) + abs(selfDelta.y) + abs(selfDelta.z);
    // And on this fragment, where the answer is not known in closed form but
    // must still be a finite longitude.
    let fragDelta = globe_eyeToCartographicDelta(input.v_positionEC);
    let piF: f32 = 3.14159265358979;
    let fragFinite = fragDelta.x == fragDelta.x && abs(fragDelta.x) <= piF;
    let ok = orthoResidual < 1.0e-4 && detError < 1.0e-4 &&
             selfResidual < 1.0e-4 && fragFinite;
    return makeFragOutput(vec4<f32>(
      clamp(orthoResidual * 1.0e4, 0.0, 1.0),
      select(0.0, 1.0, ok),
      clamp(detError * 1.0e4, 0.0, 1.0),
      1.0), normalEC);
  }
  // Direct imagery sample for layer 1.
  if (tile.time > 4.5e9 && tile.time < 5.5e9) {
    if (u32(tile.layerCount) >= 2u) {
      let useWMT = tile.useWebMercatorTLayer[0].y;
      let uv = selectLayerUV(geoUV, webMercT, useWMT);
      let uv_dx = selectLayerUVDerivative(geoUV_dx, webMercUV_dx, useWMT);
      let uv_dy = selectLayerUVDerivative(geoUV_dy, webMercUV_dy, useWMT);
      //>>ifdef GLOBE_IMAGERY_ARRAY
      let tex = sampleImageryArray(1, texSampler, uv, tile.layers[1], uv_dx, uv_dy);
      //>>else
      let tex = sampleImagery(dayTexture1, texSampler, uv, tile.layers[1], uv_dx, uv_dy);
      //>>endif
      return makeFragOutput(vec4<f32>(tex.rgb, 1.0), normalEC);
    }
    return makeFragOutput(vec4<f32>(0.0, 1.0, 1.0, 1.0), normalEC); // cyan = no layer 1
  }
  // texSample.a debug. Visualize the imagery's alpha channel
  // for layer 0. RED = layer 0's tex.a. If alpha is 0, the composite
  // multiplier kills imagery contribution → BLACK output even with
  // valid texCoordsMask.
  if (tile.time > 5.5e9 && tile.time < 6.5e9) {
    if (u32(tile.layerCount) >= 1u) {
      let useWMT = tile.useWebMercatorTLayer[0].x;
      let uv = selectLayerUV(geoUV, webMercT, useWMT);
      let uv_dx = selectLayerUVDerivative(geoUV_dx, webMercUV_dx, useWMT);
      let uv_dy = selectLayerUVDerivative(geoUV_dy, webMercUV_dy, useWMT);
      //>>ifdef GLOBE_IMAGERY_ARRAY
      let tex = sampleImageryArray(0, texSampler, uv, tile.layers[0], uv_dx, uv_dy);
      //>>else
      let tex = sampleImagery(dayTexture0, texSampler, uv, tile.layers[0], uv_dx, uv_dy);
      //>>endif
      return makeFragOutput(vec4<f32>(tex.a, tex.a, tex.a, 1.0), normalEC);
    }
    return makeFragOutput(vec4<f32>(1.0, 0.0, 1.0, 1.0), normalEC);
  }
  // tex.a for layer 1. Used to discriminate which texture
  // upload path has alpha=0. Reprojected layers force alpha=1; direct uploads
  // via uploadImageSource for opaque JPEGs may have alpha=0.
  if (tile.time > 6.5e9 && tile.time < 7.5e9) {
    if (u32(tile.layerCount) >= 2u) {
      let useWMT = tile.useWebMercatorTLayer[0].y;
      let uv = selectLayerUV(geoUV, webMercT, useWMT);
      let uv_dx = selectLayerUVDerivative(geoUV_dx, webMercUV_dx, useWMT);
      let uv_dy = selectLayerUVDerivative(geoUV_dy, webMercUV_dy, useWMT);
      //>>ifdef GLOBE_IMAGERY_ARRAY
      let tex = sampleImageryArray(1, texSampler, uv, tile.layers[1], uv_dx, uv_dy);
      //>>else
      let tex = sampleImagery(dayTexture1, texSampler, uv, tile.layers[1], uv_dx, uv_dy);
      //>>endif
      return makeFragOutput(vec4<f32>(tex.a, tex.a, tex.a, 1.0), normalEC);
    }
    return makeFragOutput(vec4<f32>(0.0, 1.0, 1.0, 1.0), normalEC); // cyan = no layer 1
  }

  // Compute shadow factor early — textureSampleCompare must be called
  // from uniform control flow (before any non-uniform discard/return).
  // camera.enableLighting is a uniform value so this branch is uniform.
  // Routes through the cascaded-shadow path when enabled. The world-space
  // fragment position follows the atmosphere LUT convention
  // (`v_positionMC + cameraWC`); view-space depth is the magnitude of
  // `v_positionEC.z`, for a right-handed view with the camera at the origin
  // looking down -Z.
  //
  // Shadow receive is applied independently of `enableLighting`, matching
  // WebGL's `ShadowMapShader.js`, which injects
  // `out_FragColor.rgb *= visibility;` unconditionally and never wraps the
  // shadow multiply in the lighting `#ifdef`. Gating this block on
  // `camera.enableLighting > 0.5` instead leaves a scene with directional
  // lighting disabled — a common isolation setup — showing no cast shadow at
  // all, even with the cast depth map populated. The shadow factor is computed
  // whenever any shadow mode is active (point-light, cascaded or single-map)
  // and applied once to the final color below, at `color *= shadowFactor`.
  var shadowFactor: f32 = 1.0;
  // Single-shadow-map presence is signalled by `shadowDarkness < 1.0`
  // (the default 1.0 means "no darkening / no shadow map bound"; the
  // single-map self-gate at the top of `globeComputeShadowFactor` checks
  // the same value). Point-light and CSM each carry their own active flag.
  let shadowModeActive =
    effects.pointLightControl.x > 0.5 ||
    effects.csmControl.x > 0.5 ||
    effects.shadowDarkness < 1.0;
  if (shadowModeActive) {
    if (effects.pointLightControl.x > 0.5) {
      // Point-light cube-shadow path. `v_positionRTE` and the packed light are
      // camera-relative in the same world-axis frame, which preserves
      // point-shadow direction and distance without an absolute f32 ECEF
      // reconstruction. Takes priority over the cascaded path when both are
      // enabled; combining point and sun shadows would need an OR-combine,
      // which is unimplemented.
      shadowFactor = globeComputeShadowFactorPointLight(input.v_positionRTE);
    } else if (effects.csmControl.x > 0.5) {
      // RTE precision path — feed the camera-relative position straight
      // into the RTE-aware cascade VP. No reconstruction of worldPos =
      // positionHigh + positionLow (which would lose ~1m at Earth scale
      // and cause acne on the tightest cascade). Normal + sun direction
      // are both in eye space, which keeps nDotL frame-invariant for
      // slope-bias calculation.
      let viewDepth = abs(input.v_positionEC.z);
      shadowFactor = globeComputeShadowFactorCSM(
        input.v_positionRTE,
        viewDepth,
        input.v_normalEC,
        camera.sunDirectionEC,
      );
    } else {
      shadowFactor = globeComputeShadowFactor(input.v_positionEC);
    }
  }

  // Clipping planes discard.
  if (OVR_GLOBE_ALLOW_DISCARD && globeClipByPlanes(input.v_positionEC)) { discard; }

  // Polygon SDF clipping, matching czm_clipPolygons.
  // GLOBE-CLIPPOLY-GEODETIC — full atlas-aware port shared with the model
  // path; see `globeClipByPolygon` above. `v_positionMC` is the fragment's
  // full ECEF world position (GlobeVS feeds the same `position3DWC` into
  // `czm_approximateSphericalCoordinates`). WebGL has no polygon edge
  // highlight on the globe (discard only), so none is applied here.
  if (OVR_GLOBE_ALLOW_DISCARD && effects.clippingPolygonCount > 0u) {
//>>ifdef GLOBE_VECTOR_CLIP
    if (globeClippingData[VECTOR_TILE_POLYGON_GRID_WIDTH] > 0u) {
      if (globeVectorClip(input.v_textureCoordinates.xy, effects.clippingPolygonControl.z >= 0.5)) { discard; }
    } else if (globeClipByPolygon(input.v_positionMC)) {
      discard;
    }
//>>else
    if (globeClipByPolygon(input.v_positionMC)) { discard; }
//>>endif
  }

  // Cartographic limit rectangle clipping.
  if (OVR_GLOBE_ALLOW_DISCARD && tile.flags.y > 0.5) {
    let clampRect = tile.cartographicLimitRect;
    if (geoUV.x < clampRect.x || geoUV.x > clampRect.z ||
        geoUV.y < clampRect.y || geoUV.y > clampRect.w) {
      discard;
    }
  }

  // Clipping edge highlight, after every discard so a fragment WebGL drops is
  // never drawn as edge. GlobeFS compares the combined clip amount in PIXELS
  // (`clip()` divides by `czm_metersPerPixel`) with the edge width in pixels.
  if (effects.clippingPlaneCount > 0u && effects.clippingEdgeWidth > 0.0) {
    // The projection w row is (0,0,-1,0) under perspective and (0,0,0,1)
    // orthographically, so the MVP w row is a unit vector or zero in xyz.
    let mvp = camera.modifiedModelViewProjection;
    let clipPerspective = abs(mvp[0].w) + abs(mvp[1].w) + abs(mvp[2].w) > 0.5;
    let metersPerPixel = globeClipMetersPerPixel(input.v_positionEC,
      clipPositionEC_dx, clipPositionEC_dy, clipPerspective, camera.pixelRatio);
    if (globeClipPlanesState(input.v_positionEC).x / metersPerPixel <
        effects.clippingEdgeWidth) {
      return makeFragOutput(effects.clippingEdgeColor, normalEC);
    }
  }

  let isSubsequentPass = tile.flags.w > 0.5;

  // Base color: `globe.baseColor` (tile.initialColor — WebGL's
  // `u_initialColor`) for the first pass, transparent for subsequent
  // multi-pass imagery, where the CPU packer zeroes the slot.
  // previously hardcoded vec3(0.04, 0.04, 0.06), which rendered
  // rgb(10,10,15) where WebGL rendered the configured baseColor.
  var color: vec3<f32> = tile.initialColor.rgb;
  var alpha: f32 = tile.initialColor.a;
//>>ifdef ENHANCED_OCEAN
  var landFraction = 1.0;
//>>endif

  // `normalEC` is hoisted to the top of the
  // function for the G-buffer emit. Reuse it here instead of normalizing
  // again.
  let normal = normalEC;
  let sunDir = normalize(camera.sunDirectionEC);

  // The day/night family — the imagery day/night alpha (`dayFade`), the
  // night-lights emission gate (`nightBlend`), the DAYNIGHT_SHADING Lambert
  // term and `computeTerminatorGlow` — reads the analytic geocentric surface
  // normal recomputed here per fragment, not the interpolated mesh normal
  // `input.v_normalEC`.
  //
  // `v_normalEC` is `octDecode(encodedNormal)` pushed through the view 3×3. On
  // terrain with no vertex normals the encoded normal is not a normal at all:
  // `vertexMain` reads it from the `.z` of a `float32x2`-declared attribute
  // (`WebGPUGlobeSurfacePipelines.ts:270-289`), so it holds the WebGPU default
  // 0.0 and `octDecode(0.0)` is (0, 0, -1); the quantized webMercatorT entry
  // point passes the literal 32896.0, or (0, 0, +1), purely to keep faces from
  // being culled. Both are constant model-space vectors along the spin axis, so
  // `dot(N, L)` collapses to one number for the whole globe and every day/night
  // term goes globally uniform — measurable as a day-fade slope of 0.000 across
  // the terminator. Every provider this fork can stand up offline reports
  // `hasVertexNormals === false` (`EllipsoidTerrainProvider.js:154`,
  // `CustomHeightmapTerrainProvider.js:216`,
  // `ArcGISTiledElevationTerrainProvider.js:425`), so that is the default path.
  //
  // The recompute is unconditional because WebGL's law leaves no arm for which
  // the mesh normal is right. `GlobeSurfaceShaderSet.js:435-442` emits
  // `ENABLE_VERTEX_LIGHTING` and `ENABLE_DAYNIGHT_SHADING` as mutually
  // exclusive arms of `if (hasVertexNormals)`:
  //   • no vertex normals → `ENABLE_DAYNIGHT_SHADING`, and `GlobeFS.glsl:595-597`
  //     computes `normalMC = czm_geodeticSurfaceNormal(v_positionMC, vec3(0),
  //     vec3(1))` — which with `oneOverRadiiSquared = (1,1,1)` is exactly
  //     `normalize(v_positionMC)` — then `normalEC = czm_normal3D * normalMC`,
  //     per fragment. The day/night alpha at `:600` and the day/night diffuse
  //     both consume that analytic normal.
  //   • vertex normals → `ENABLE_VERTEX_LIGHTING`, which drives the DIFFUSE
  //     from the mesh normal. The imagery day/night alpha does not follow that
  //     split: it is gated on `APPLY_DAY_NIGHT_ALPHA` alone and reads the same
  //     analytic normal in both arms, so the ramp exists on vertex-normal
  //     terrain too, on both backends.
  // Recomputing analytically without a gate needs no new `ShaderDefine` bit:
  // the expression sits at `//>>ifdef` depth 0 and expands identically under
  // every define set.
  //
  // The VERTEX_LIGHTING Lambert below keeps `normal`, because that term really
  // is WebGL's mesh-normal term. Only the day/night alpha is analytic on both
  // backends and in every lighting arm.
  //
  // SPACE. `camera.modifiedModelView`'s upper-3×3 is the view rotation (RTE
  // only offsets the translation column), so a `w = 0` transform reproduces
  // `czm_normal3D` for the identity-model globe — the same reduction the ocean
  // path documents at its `sphereNormalMC` derivation below, and the same 3×3
  // the vertex stage already uses to build `v_normalEC`. `sunDir` is eye-space
  // (`camera.sunDirectionEC`), so both operands share a frame. `v_positionMC`
  // is the absolute ECEF position in every scene mode (the vertex stage assigns
  // it from `position3DWC`), matching GLSL's `v_positionMC` exactly.
  let dayNightNormalEC = normalize(
    (camera.modifiedModelView *
      vec4<f32>(normalize(input.v_positionMC), 0.0)).xyz,
  );
  // In SCENE2D / COLUMBUS_VIEW, modifiedModelView incorporates 2D projection
  // rotation/swizzle rather than 3D view rotation; evaluate the day/night
  // terminator in world space using ECEF normal and world light direction so
  // 2D rotation does not spin the terminator.
  let dayNightNormal = select(
    dayNightNormalEC,
    normalize(input.v_positionMC),
    camera.sceneMode < 2.5,
  );
  let dayNightSunDir = select(
    sunDir,
    normalize(camera.atmosphereLightDirectionAndIntensity.xyz),
    camera.sceneMode < 2.5,
  );

  // Day/night fade factor: 0 = night, 1 = day.
  //
  // Two independent conditions open it, and they answer different questions.
  //
  // `camera.enableLighting` is the lighting question. The WebGL GlobeFS applies
  // day/night shading inside `#ifdef ENABLE_DAYNIGHT_SHADING`, which the
  // JS-side pragma extractor only emits when `globe.enableLighting === true`.
  // With the default `enableLighting = false` WebGL skips the fade and renders
  // the globe uniformly daylit; applying it unconditionally here made the night
  // side roughly four times darker than WebGL on every default-configured demo.
  //
  // `tile.tileControls.w` is the imagery question, and it is not derivable from
  // the first. A layer that asks to be visible only at night — the day/night
  // alpha pair — needs the terminator even on an unlit globe, because without
  // it `dayFade` is pinned at 1.0, the pair collapses to `dayAlpha`, and a
  // `dayAlpha = 0` night layer is invisible at every longitude. The flag is the
  // twin of WebGL's `APPLY_DAY_NIGHT_ALPHA` define: both are raised per tile
  // when a layer's resolved day or night alpha differs from 1.0, so neither
  // backend pays for the ramp on a globe that never asked for it.
  // `tile.hsbShift.w` is the third question, and it is the complement of the
  // second rather than its negation: the procedural night fallback supplies the
  // share of the night side the layers leave uncovered, so it needs the
  // terminator wherever a floor below 1.0 has been asked for at all — which
  // includes tiles the second term also opens, and tiles where the share the
  // layers cover is only resolved per fragment further down. WebGL opens the same ramp on the
  // same third condition, as the second alternative of its `nightBlend` guard.
  //
  // `computeDayNightFade` keeps its single call site. All three consumers read
  // the one ramp; a second evaluation would be a second copy of a law that is
  // contracted to exist exactly once.
  var dayFade: f32;
  var nightBlend: f32;
  if (camera.enableLighting > 0.5 || tile.tileControls.w > 0.5 || tile.hsbShift.w < 1.0) {
    dayFade = computeDayNightFade(dayNightNormal, dayNightSunDir);
    nightBlend = 1.0 - dayFade;
  } else {
    dayFade = 1.0;
    nightBlend = 0.0;
  }

  // Composite imagery layers.
  // Sixteen layer slots. Each layer block applies the same effect chain via
  // `applyImageryLayer`:
  //   colorToAlpha → gamma → split → cutout → brightness/contrast/saturation/hue
  // The 16 blocks are unrolled because WGSL forbids dynamic indexing of
  // texture bindings; the per-pass `count` gate skips inactive slots so
  // the cost of the unused branches is one comparison + a structurally-zero
  // mask in the helper.
  let count = u32(tile.layerCount);

  // Debug: imagery layer isolation. Negative => all layers render
  // (production). 0..15 => only that layer's slot in the current pass
  // contributes to the composite.
  let isolate = i32(tile.tileControls.y);

  // The largest night-side opacity any imagery layer resolves on this fragment.
  // The procedural darkening below supplies the complement, so the night side is
  // darkened once whether the darkening comes from a layer or from the fallback.
  // Per fragment because the magnification fade producing it is: two adjacent
  // terrain tiles a level apart carry the same magnification and must hand over
  // at the same rate, which a per-tile scalar cannot express.
  var nightImageryCoverage = 0.0;

  // Pixel-space split position (in framebuffer coords, matches @builtin(position).x).
  let splitPositionPx = tile.splitPosition;
  let fragX = input.position.x;

  // Per-layer composite block — one per binding because WGSL can't index
  // textures dynamically. The dayNightAlpha pairs are packed two per vec4:
  //   layers 0..1 → tile.dayNightAlpha[0].(xy, zw)
  //   layers 2..3 → tile.dayNightAlpha[1].(xy, zw)
  //   …
  //   layers 14..15 → tile.dayNightAlpha[7].(xy, zw)
  // useWebMercatorT packed 4-per-vec4: tile.useWebMercatorTLayer[i/4][i%4].
  //>>ifdef GLOBE_IMAGERY_ARRAY
  let cappedCount = min(count, 16u);
  for (var li: u32 = 0u; li < cappedCount; li = li + 1u) {
    let layer = tile.layers[li];
    let useWMT = tile.useWebMercatorTLayer[li >> 2u][li & 3u];
    let uv = selectLayerUV(geoUV, webMercT, useWMT);
    let uv_dx = selectLayerUVDerivative(geoUV_dx, webMercUV_dx, useWMT);
    let uv_dy = selectLayerUVDerivative(geoUV_dy, webMercUV_dy, useWMT);
    let tex = sampleImageryArray(i32(li), texSampler, uv, layer, uv_dx, uv_dy);
    let dnaPair = tile.dayNightAlpha[li >> 1u];
    let dna = select(dnaPair.xy, dnaPair.zw, (li & 1u) == 1u);
    let mask = select(0.0, 1.0, (isolate < 0) || (isolate == i32(li)));
    let rawUV_dx = selectLayerUVDerivative(rawGeoUV_dx, rawWebMercUV_dx, useWMT);
    let rawUV_dy = selectLayerUVDerivative(rawGeoUV_dy, rawWebMercUV_dy, useWMT);
    let arrLayer = applyImageryLayer(color, alpha, tex, geoUV, uv, layer, mask, fragX, splitPositionPx, dna, dayFade, rawUV_dx, rawUV_dy);
    color = arrLayer.color; alpha = arrLayer.alpha;
    nightImageryCoverage = max(nightImageryCoverage, arrLayer.nightCoverage);
    color = applyNightLightsEmission(color, arrLayer.adjustedColor, nightBlend, dna.y, dna.x, arrLayer.nightFade);
  }
  //>>else
  if (count >= 1u) {
    let layer = tile.layers[0];
    let useWMT = tile.useWebMercatorTLayer[0].x;
    let uv = selectLayerUV(geoUV, webMercT, useWMT);
    let uv_dx = selectLayerUVDerivative(geoUV_dx, webMercUV_dx, useWMT);
    let uv_dy = selectLayerUVDerivative(geoUV_dy, webMercUV_dy, useWMT);
    let tex = sampleImagery(dayTexture0, texSampler, uv, layer, uv_dx, uv_dy);
    let dna = tile.dayNightAlpha[0].xy;
    let mask = select(0.0, 1.0, isolate < 0 || isolate == 0);
    let rawUV_dx = selectLayerUVDerivative(rawGeoUV_dx, rawWebMercUV_dx, useWMT);
    let rawUV_dy = selectLayerUVDerivative(rawGeoUV_dy, rawWebMercUV_dy, useWMT);
    let r = applyImageryLayer(color, alpha, tex, geoUV, uv, layer, mask, fragX, splitPositionPx, dna, dayFade, rawUV_dx, rawUV_dy);
    color = r.color; alpha = r.alpha;
    nightImageryCoverage = max(nightImageryCoverage, r.nightCoverage);
    color = applyNightLightsEmission(color, r.adjustedColor, nightBlend, dna.y, dna.x, r.nightFade);
  }
  if (count >= 2u) {
    let layer = tile.layers[1];
    let useWMT = tile.useWebMercatorTLayer[0].y;
    let uv = selectLayerUV(geoUV, webMercT, useWMT);
    let uv_dx = selectLayerUVDerivative(geoUV_dx, webMercUV_dx, useWMT);
    let uv_dy = selectLayerUVDerivative(geoUV_dy, webMercUV_dy, useWMT);
    let tex = sampleImagery(dayTexture1, texSampler, uv, layer, uv_dx, uv_dy);
    let dna = tile.dayNightAlpha[0].zw;
    let mask = select(0.0, 1.0, isolate < 0 || isolate == 1);
    let rawUV_dx = selectLayerUVDerivative(rawGeoUV_dx, rawWebMercUV_dx, useWMT);
    let rawUV_dy = selectLayerUVDerivative(rawGeoUV_dy, rawWebMercUV_dy, useWMT);
    let r = applyImageryLayer(color, alpha, tex, geoUV, uv, layer, mask, fragX, splitPositionPx, dna, dayFade, rawUV_dx, rawUV_dy);
    color = r.color; alpha = r.alpha;
    nightImageryCoverage = max(nightImageryCoverage, r.nightCoverage);
    color = applyNightLightsEmission(color, r.adjustedColor, nightBlend, dna.y, dna.x, r.nightFade);
  }
  if (count >= 3u) {
    let layer = tile.layers[2];
    let useWMT = tile.useWebMercatorTLayer[0].z;
    let uv = selectLayerUV(geoUV, webMercT, useWMT);
    let uv_dx = selectLayerUVDerivative(geoUV_dx, webMercUV_dx, useWMT);
    let uv_dy = selectLayerUVDerivative(geoUV_dy, webMercUV_dy, useWMT);
    let tex = sampleImagery(dayTexture2, texSampler, uv, layer, uv_dx, uv_dy);
    let dna = tile.dayNightAlpha[1].xy;
    let mask = select(0.0, 1.0, isolate < 0 || isolate == 2);
    let rawUV_dx = selectLayerUVDerivative(rawGeoUV_dx, rawWebMercUV_dx, useWMT);
    let rawUV_dy = selectLayerUVDerivative(rawGeoUV_dy, rawWebMercUV_dy, useWMT);
    let r = applyImageryLayer(color, alpha, tex, geoUV, uv, layer, mask, fragX, splitPositionPx, dna, dayFade, rawUV_dx, rawUV_dy);
    color = r.color; alpha = r.alpha;
    nightImageryCoverage = max(nightImageryCoverage, r.nightCoverage);
    color = applyNightLightsEmission(color, r.adjustedColor, nightBlend, dna.y, dna.x, r.nightFade);
  }
  if (count >= 4u) {
    let layer = tile.layers[3];
    let useWMT = tile.useWebMercatorTLayer[0].w;
    let uv = selectLayerUV(geoUV, webMercT, useWMT);
    let uv_dx = selectLayerUVDerivative(geoUV_dx, webMercUV_dx, useWMT);
    let uv_dy = selectLayerUVDerivative(geoUV_dy, webMercUV_dy, useWMT);
    let tex = sampleImagery(dayTexture3, texSampler, uv, layer, uv_dx, uv_dy);
    let dna = tile.dayNightAlpha[1].zw;
    let mask = select(0.0, 1.0, isolate < 0 || isolate == 3);
    let rawUV_dx = selectLayerUVDerivative(rawGeoUV_dx, rawWebMercUV_dx, useWMT);
    let rawUV_dy = selectLayerUVDerivative(rawGeoUV_dy, rawWebMercUV_dy, useWMT);
    let r = applyImageryLayer(color, alpha, tex, geoUV, uv, layer, mask, fragX, splitPositionPx, dna, dayFade, rawUV_dx, rawUV_dy);
    color = r.color; alpha = r.alpha;
    nightImageryCoverage = max(nightImageryCoverage, r.nightCoverage);
    color = applyNightLightsEmission(color, r.adjustedColor, nightBlend, dna.y, dna.x, r.nightFade);
  }
  //>>ifdef GLOBE_IMAGERY_REDUCED
  // Reduced layout
  // carries four imagery slots per pass; slots 4..15 don't exist. The CPU
  // multi-pass slicer caps `tile.layerCount` at four, so the blocks above
  // still composite every layer in this pass without feature loss.
  //>>else
  if (count >= 5u) {
    let layer = tile.layers[4];
    let useWMT = tile.useWebMercatorTLayer[1].x;
    let uv = selectLayerUV(geoUV, webMercT, useWMT);
    let uv_dx = selectLayerUVDerivative(geoUV_dx, webMercUV_dx, useWMT);
    let uv_dy = selectLayerUVDerivative(geoUV_dy, webMercUV_dy, useWMT);
    let tex = sampleImagery(dayTexture4, texSampler, uv, layer, uv_dx, uv_dy);
    let dna = tile.dayNightAlpha[2].xy;
    let mask = select(0.0, 1.0, isolate < 0 || isolate == 4);
    let rawUV_dx = selectLayerUVDerivative(rawGeoUV_dx, rawWebMercUV_dx, useWMT);
    let rawUV_dy = selectLayerUVDerivative(rawGeoUV_dy, rawWebMercUV_dy, useWMT);
    let r = applyImageryLayer(color, alpha, tex, geoUV, uv, layer, mask, fragX, splitPositionPx, dna, dayFade, rawUV_dx, rawUV_dy);
    color = r.color; alpha = r.alpha;
    nightImageryCoverage = max(nightImageryCoverage, r.nightCoverage);
    color = applyNightLightsEmission(color, r.adjustedColor, nightBlend, dna.y, dna.x, r.nightFade);
  }
  if (count >= 6u) {
    let layer = tile.layers[5];
    let useWMT = tile.useWebMercatorTLayer[1].y;
    let uv = selectLayerUV(geoUV, webMercT, useWMT);
    let uv_dx = selectLayerUVDerivative(geoUV_dx, webMercUV_dx, useWMT);
    let uv_dy = selectLayerUVDerivative(geoUV_dy, webMercUV_dy, useWMT);
    let tex = sampleImagery(dayTexture5, texSampler, uv, layer, uv_dx, uv_dy);
    let dna = tile.dayNightAlpha[2].zw;
    let mask = select(0.0, 1.0, isolate < 0 || isolate == 5);
    let rawUV_dx = selectLayerUVDerivative(rawGeoUV_dx, rawWebMercUV_dx, useWMT);
    let rawUV_dy = selectLayerUVDerivative(rawGeoUV_dy, rawWebMercUV_dy, useWMT);
    let r = applyImageryLayer(color, alpha, tex, geoUV, uv, layer, mask, fragX, splitPositionPx, dna, dayFade, rawUV_dx, rawUV_dy);
    color = r.color; alpha = r.alpha;
    nightImageryCoverage = max(nightImageryCoverage, r.nightCoverage);
    color = applyNightLightsEmission(color, r.adjustedColor, nightBlend, dna.y, dna.x, r.nightFade);
  }
  if (count >= 7u) {
    let layer = tile.layers[6];
    let useWMT = tile.useWebMercatorTLayer[1].z;
    let uv = selectLayerUV(geoUV, webMercT, useWMT);
    let uv_dx = selectLayerUVDerivative(geoUV_dx, webMercUV_dx, useWMT);
    let uv_dy = selectLayerUVDerivative(geoUV_dy, webMercUV_dy, useWMT);
    let tex = sampleImagery(dayTexture6, texSampler, uv, layer, uv_dx, uv_dy);
    let dna = tile.dayNightAlpha[3].xy;
    let mask = select(0.0, 1.0, isolate < 0 || isolate == 6);
    let rawUV_dx = selectLayerUVDerivative(rawGeoUV_dx, rawWebMercUV_dx, useWMT);
    let rawUV_dy = selectLayerUVDerivative(rawGeoUV_dy, rawWebMercUV_dy, useWMT);
    let r = applyImageryLayer(color, alpha, tex, geoUV, uv, layer, mask, fragX, splitPositionPx, dna, dayFade, rawUV_dx, rawUV_dy);
    color = r.color; alpha = r.alpha;
    nightImageryCoverage = max(nightImageryCoverage, r.nightCoverage);
    color = applyNightLightsEmission(color, r.adjustedColor, nightBlend, dna.y, dna.x, r.nightFade);
  }
  if (count >= 8u) {
    let layer = tile.layers[7];
    let useWMT = tile.useWebMercatorTLayer[1].w;
    let uv = selectLayerUV(geoUV, webMercT, useWMT);
    let uv_dx = selectLayerUVDerivative(geoUV_dx, webMercUV_dx, useWMT);
    let uv_dy = selectLayerUVDerivative(geoUV_dy, webMercUV_dy, useWMT);
    let tex = sampleImagery(dayTexture7, texSampler, uv, layer, uv_dx, uv_dy);
    let dna = tile.dayNightAlpha[3].zw;
    let mask = select(0.0, 1.0, isolate < 0 || isolate == 7);
    let rawUV_dx = selectLayerUVDerivative(rawGeoUV_dx, rawWebMercUV_dx, useWMT);
    let rawUV_dy = selectLayerUVDerivative(rawGeoUV_dy, rawWebMercUV_dy, useWMT);
    let r = applyImageryLayer(color, alpha, tex, geoUV, uv, layer, mask, fragX, splitPositionPx, dna, dayFade, rawUV_dx, rawUV_dy);
    color = r.color; alpha = r.alpha;
    nightImageryCoverage = max(nightImageryCoverage, r.nightCoverage);
    color = applyNightLightsEmission(color, r.adjustedColor, nightBlend, dna.y, dna.x, r.nightFade);
  }
  if (count >= 9u) {
    let layer = tile.layers[8];
    let useWMT = tile.useWebMercatorTLayer[2].x;
    let uv = selectLayerUV(geoUV, webMercT, useWMT);
    let uv_dx = selectLayerUVDerivative(geoUV_dx, webMercUV_dx, useWMT);
    let uv_dy = selectLayerUVDerivative(geoUV_dy, webMercUV_dy, useWMT);
    let tex = sampleImagery(dayTexture8, texSampler, uv, layer, uv_dx, uv_dy);
    let dna = tile.dayNightAlpha[4].xy;
    let mask = select(0.0, 1.0, isolate < 0 || isolate == 8);
    let rawUV_dx = selectLayerUVDerivative(rawGeoUV_dx, rawWebMercUV_dx, useWMT);
    let rawUV_dy = selectLayerUVDerivative(rawGeoUV_dy, rawWebMercUV_dy, useWMT);
    let r = applyImageryLayer(color, alpha, tex, geoUV, uv, layer, mask, fragX, splitPositionPx, dna, dayFade, rawUV_dx, rawUV_dy);
    color = r.color; alpha = r.alpha;
    nightImageryCoverage = max(nightImageryCoverage, r.nightCoverage);
    color = applyNightLightsEmission(color, r.adjustedColor, nightBlend, dna.y, dna.x, r.nightFade);
  }
  if (count >= 10u) {
    let layer = tile.layers[9];
    let useWMT = tile.useWebMercatorTLayer[2].y;
    let uv = selectLayerUV(geoUV, webMercT, useWMT);
    let uv_dx = selectLayerUVDerivative(geoUV_dx, webMercUV_dx, useWMT);
    let uv_dy = selectLayerUVDerivative(geoUV_dy, webMercUV_dy, useWMT);
    let tex = sampleImagery(dayTexture9, texSampler, uv, layer, uv_dx, uv_dy);
    let dna = tile.dayNightAlpha[4].zw;
    let mask = select(0.0, 1.0, isolate < 0 || isolate == 9);
    let rawUV_dx = selectLayerUVDerivative(rawGeoUV_dx, rawWebMercUV_dx, useWMT);
    let rawUV_dy = selectLayerUVDerivative(rawGeoUV_dy, rawWebMercUV_dy, useWMT);
    let r = applyImageryLayer(color, alpha, tex, geoUV, uv, layer, mask, fragX, splitPositionPx, dna, dayFade, rawUV_dx, rawUV_dy);
    color = r.color; alpha = r.alpha;
    nightImageryCoverage = max(nightImageryCoverage, r.nightCoverage);
    color = applyNightLightsEmission(color, r.adjustedColor, nightBlend, dna.y, dna.x, r.nightFade);
  }
  if (count >= 11u) {
    let layer = tile.layers[10];
    let useWMT = tile.useWebMercatorTLayer[2].z;
    let uv = selectLayerUV(geoUV, webMercT, useWMT);
    let uv_dx = selectLayerUVDerivative(geoUV_dx, webMercUV_dx, useWMT);
    let uv_dy = selectLayerUVDerivative(geoUV_dy, webMercUV_dy, useWMT);
    let tex = sampleImagery(dayTexture10, texSampler, uv, layer, uv_dx, uv_dy);
    let dna = tile.dayNightAlpha[5].xy;
    let mask = select(0.0, 1.0, isolate < 0 || isolate == 10);
    let rawUV_dx = selectLayerUVDerivative(rawGeoUV_dx, rawWebMercUV_dx, useWMT);
    let rawUV_dy = selectLayerUVDerivative(rawGeoUV_dy, rawWebMercUV_dy, useWMT);
    let r = applyImageryLayer(color, alpha, tex, geoUV, uv, layer, mask, fragX, splitPositionPx, dna, dayFade, rawUV_dx, rawUV_dy);
    color = r.color; alpha = r.alpha;
    nightImageryCoverage = max(nightImageryCoverage, r.nightCoverage);
    color = applyNightLightsEmission(color, r.adjustedColor, nightBlend, dna.y, dna.x, r.nightFade);
  }
  if (count >= 12u) {
    let layer = tile.layers[11];
    let useWMT = tile.useWebMercatorTLayer[2].w;
    let uv = selectLayerUV(geoUV, webMercT, useWMT);
    let uv_dx = selectLayerUVDerivative(geoUV_dx, webMercUV_dx, useWMT);
    let uv_dy = selectLayerUVDerivative(geoUV_dy, webMercUV_dy, useWMT);
    let tex = sampleImagery(dayTexture11, texSampler, uv, layer, uv_dx, uv_dy);
    let dna = tile.dayNightAlpha[5].zw;
    let mask = select(0.0, 1.0, isolate < 0 || isolate == 11);
    let rawUV_dx = selectLayerUVDerivative(rawGeoUV_dx, rawWebMercUV_dx, useWMT);
    let rawUV_dy = selectLayerUVDerivative(rawGeoUV_dy, rawWebMercUV_dy, useWMT);
    let r = applyImageryLayer(color, alpha, tex, geoUV, uv, layer, mask, fragX, splitPositionPx, dna, dayFade, rawUV_dx, rawUV_dy);
    color = r.color; alpha = r.alpha;
    nightImageryCoverage = max(nightImageryCoverage, r.nightCoverage);
    color = applyNightLightsEmission(color, r.adjustedColor, nightBlend, dna.y, dna.x, r.nightFade);
  }
  if (count >= 13u) {
    let layer = tile.layers[12];
    let useWMT = tile.useWebMercatorTLayer[3].x;
    let uv = selectLayerUV(geoUV, webMercT, useWMT);
    let uv_dx = selectLayerUVDerivative(geoUV_dx, webMercUV_dx, useWMT);
    let uv_dy = selectLayerUVDerivative(geoUV_dy, webMercUV_dy, useWMT);
    let tex = sampleImagery(dayTexture12, texSampler, uv, layer, uv_dx, uv_dy);
    let dna = tile.dayNightAlpha[6].xy;
    let mask = select(0.0, 1.0, isolate < 0 || isolate == 12);
    let rawUV_dx = selectLayerUVDerivative(rawGeoUV_dx, rawWebMercUV_dx, useWMT);
    let rawUV_dy = selectLayerUVDerivative(rawGeoUV_dy, rawWebMercUV_dy, useWMT);
    let r = applyImageryLayer(color, alpha, tex, geoUV, uv, layer, mask, fragX, splitPositionPx, dna, dayFade, rawUV_dx, rawUV_dy);
    color = r.color; alpha = r.alpha;
    nightImageryCoverage = max(nightImageryCoverage, r.nightCoverage);
    color = applyNightLightsEmission(color, r.adjustedColor, nightBlend, dna.y, dna.x, r.nightFade);
  }
  if (count >= 14u) {
    let layer = tile.layers[13];
    let useWMT = tile.useWebMercatorTLayer[3].y;
    let uv = selectLayerUV(geoUV, webMercT, useWMT);
    let uv_dx = selectLayerUVDerivative(geoUV_dx, webMercUV_dx, useWMT);
    let uv_dy = selectLayerUVDerivative(geoUV_dy, webMercUV_dy, useWMT);
    let tex = sampleImagery(dayTexture13, texSampler, uv, layer, uv_dx, uv_dy);
    let dna = tile.dayNightAlpha[6].zw;
    let mask = select(0.0, 1.0, isolate < 0 || isolate == 13);
    let rawUV_dx = selectLayerUVDerivative(rawGeoUV_dx, rawWebMercUV_dx, useWMT);
    let rawUV_dy = selectLayerUVDerivative(rawGeoUV_dy, rawWebMercUV_dy, useWMT);
    let r = applyImageryLayer(color, alpha, tex, geoUV, uv, layer, mask, fragX, splitPositionPx, dna, dayFade, rawUV_dx, rawUV_dy);
    color = r.color; alpha = r.alpha;
    nightImageryCoverage = max(nightImageryCoverage, r.nightCoverage);
    color = applyNightLightsEmission(color, r.adjustedColor, nightBlend, dna.y, dna.x, r.nightFade);
  }
  if (count >= 15u) {
    let layer = tile.layers[14];
    let useWMT = tile.useWebMercatorTLayer[3].z;
    let uv = selectLayerUV(geoUV, webMercT, useWMT);
    let uv_dx = selectLayerUVDerivative(geoUV_dx, webMercUV_dx, useWMT);
    let uv_dy = selectLayerUVDerivative(geoUV_dy, webMercUV_dy, useWMT);
    let tex = sampleImagery(dayTexture14, texSampler, uv, layer, uv_dx, uv_dy);
    let dna = tile.dayNightAlpha[7].xy;
    let mask = select(0.0, 1.0, isolate < 0 || isolate == 14);
    let rawUV_dx = selectLayerUVDerivative(rawGeoUV_dx, rawWebMercUV_dx, useWMT);
    let rawUV_dy = selectLayerUVDerivative(rawGeoUV_dy, rawWebMercUV_dy, useWMT);
    let r = applyImageryLayer(color, alpha, tex, geoUV, uv, layer, mask, fragX, splitPositionPx, dna, dayFade, rawUV_dx, rawUV_dy);
    color = r.color; alpha = r.alpha;
    nightImageryCoverage = max(nightImageryCoverage, r.nightCoverage);
    color = applyNightLightsEmission(color, r.adjustedColor, nightBlend, dna.y, dna.x, r.nightFade);
  }
  if (count >= 16u) {
    let layer = tile.layers[15];
    let useWMT = tile.useWebMercatorTLayer[3].w;
    let uv = selectLayerUV(geoUV, webMercT, useWMT);
    let uv_dx = selectLayerUVDerivative(geoUV_dx, webMercUV_dx, useWMT);
    let uv_dy = selectLayerUVDerivative(geoUV_dy, webMercUV_dy, useWMT);
    let tex = sampleImagery(dayTexture15, texSampler, uv, layer, uv_dx, uv_dy);
    let dna = tile.dayNightAlpha[7].zw;
    let mask = select(0.0, 1.0, isolate < 0 || isolate == 15);
    let rawUV_dx = selectLayerUVDerivative(rawGeoUV_dx, rawWebMercUV_dx, useWMT);
    let rawUV_dy = selectLayerUVDerivative(rawGeoUV_dy, rawWebMercUV_dy, useWMT);
    let r = applyImageryLayer(color, alpha, tex, geoUV, uv, layer, mask, fragX, splitPositionPx, dna, dayFade, rawUV_dx, rawUV_dy);
    color = r.color; alpha = r.alpha;
    nightImageryCoverage = max(nightImageryCoverage, r.nightCoverage);
    color = applyNightLightsEmission(color, r.adjustedColor, nightBlend, dna.y, dna.x, r.nightFade);
  }
  //>>endif
  //>>endif

  // Post-composite color debug. Trigger via tile.time in
  // [7.5e9, 8.5e9]. Returns the imagery-composited color BEFORE all
  // material/atmosphere/HSB/fog effects. If this shows clean imagery
  // but production shows black, the bug is in the subsequent effects.
  if (tile.time > 7.5e9 && tile.time < 8.5e9) {
    return makeFragOutput(vec4<f32>(color, 1.0), normalEC);
  }
  // Post-composite alpha debug. Trigger via [8.5e9, 9.5e9].
  // Returns the accumulated alpha as grayscale. If alpha is 0 here,
  // the imagery composite produced no contribution.
  if (tile.time > 8.5e9 && tile.time < 9.5e9) {
    return makeFragOutput(vec4<f32>(alpha, alpha, alpha, 1.0), normalEC);
  }

  // Subsequent passes only apply imagery — skip all effects
  if (isSubsequentPass) {
    // On terrain without vertex normals (camera.lighting.z <= 0.5), input.v_normalEC
  // decodes octDecode(0.0) = (0, 0, -1) (Earth's South Pole) in view space. Use
  // the analytic ellipsoid eye-space normal (dayNightNormalEC) for the G-buffer
  // so SSR and deferred passes receive true upward terrain/water normals.
  let gbufBaseNormalEC = select(dayNightNormalEC, normalEC, camera.lighting.z > 0.5);
  return makeFragOutput(vec4<f32>(color, alpha), gbufBaseNormalEC);
  }

  // Globe material composite.
  // Builds a `czm_MaterialInput` from per-fragment values and calls
  // `czm_getMaterial`, which is either the per-material function appended
  // to the source by the pipeline cache (when a globe.material is bound)
  // or the default-material stub (when none is bound, returns
  // diffuse=0, alpha=0 — a no-op alpha blend).
  //
  // The `MATERIAL_APPLY` define is set CPU-side when `globe.material` is
  // non-null. When unset, the call site below is preprocessed out and
  // the material composite is skipped entirely (zero cost when no
  // material is bound).
  //>>ifdef MATERIAL_APPLY
  var matInput: czm_MaterialInput;
  matInput.st = geoUV;
  //>>ifdef GLOBE_MATERIAL_LIGHTING
  // Reuse the `normalEC` hoisted at the top of the function.
  let baseNormalEC = normalize(normalEC);
  matInput.normalEC = baseNormalEC;
  matInput.positionToEyeEC = -input.v_positionEC;
  // tangentToEyeMatrix: east-north-up frame at the fragment, transformed
  // to eye space (matching GLSL `czm_eastNorthUpToEyeCoordinates`).
  if (camera.sceneMode > 2.5) {
    let tEastRaw = vec3<f32>(-input.v_positionMC.y, input.v_positionMC.x, 0.0);
    let tEastMC = select(
      vec3<f32>(1.0, 0.0, 0.0),
      normalize(tEastRaw),
      dot(tEastRaw, tEastRaw) > 1.0e-8,
    );
    let tEastEC = normalize(
      (camera.modifiedModelView * vec4<f32>(tEastMC, 0.0)).xyz,
    );
    let tNorthEC = normalize(cross(baseNormalEC, tEastEC));
    matInput.tangentToEyeMatrix = mat3x3<f32>(tEastEC, tNorthEC, baseNormalEC);
  } else {
    let tEastEC = vec3<f32>(1.0, 0.0, 0.0);
    let tNorthEC = normalize(cross(baseNormalEC, tEastEC));
    matInput.tangentToEyeMatrix = mat3x3<f32>(tEastEC, tNorthEC, baseNormalEC);
  }
  //>>else
  // Reuse the `normalEC` hoisted at the top of the function.
  matInput.normalEC = normalEC;
  matInput.positionToEyeEC = -input.v_positionEC;
  // tangentToEyeMatrix: east-north-up frame at the fragment, transformed
  // to eye space. WebGL builds it via `czm_eastNorthUpToEyeCoordinates`;
  // the substitution here is the identity, because none of the in-tree globe
  // materials consume it (BumpMap/NormalMap target Primitive surfaces,
  // not the globe). If a future globe material needs a true tangent
  // frame, route the east/north/up basis through additional VS outputs.
  matInput.tangentToEyeMatrix = mat3x3<f32>(
    vec3<f32>(1.0, 0.0, 0.0),
    vec3<f32>(0.0, 1.0, 0.0),
    vec3<f32>(0.0, 0.0, 1.0),
  );
  //>>endif
  matInput.slope = input.v_slope;
  matInput.height = input.v_height;
  matInput.aspect = input.v_aspect;
  // GlobeFS.glsl's `materialInput.waterMask = mask` under HAS_WATER_MASK:
  // the tile coordinates translated and scaled into the mask, V flipped, the
  // red channel. Gated on the mask alone, not on `flags.x`, because WebGL hands
  // the material the mask with `globe.showWaterEffect` off (the water-mask
  // elevation demo turns it off). Without a mask it stays 0.0 (GLSL leaves the
  // member unwritten).
  var matWaterMask = 0.0;
  //>>ifdef WATER_TOROIDAL_CLIPMAP
  if (toroidalClipmap.clipmapControl.x > 0.25) {
    matWaterMask = sampleToroidalClipmap5Ring(
      toroidalFragmentLonLatRad(input.v_positionMC, geoUV),
    ).hydro.r;
  }
  //>>else
  if (tile.hasRawWaterMask > 0.5) {
    let matWmTS = tile.waterMaskTranslationAndScale;
    let matWaterUVUnflipped = geoUV * matWmTS.zw + matWmTS.xy;
    let matWaterUV = vec2<f32>(matWaterUVUnflipped.x, 1.0 - matWaterUVUnflipped.y);
    matWaterMask = textureSampleLevel(waterMaskTexture, waterMaskSampler, matWaterUV, 0.0).r;
  }
  //>>endif
  matInput.waterMask = matWaterMask;
  let m = czm_getMaterial(matInput);
  //>>ifdef GLOBE_MATERIAL_LIGHTING
  if (dot(m.normal, m.normal) > 1.0e-6) {
    normalEC = normalize(m.normal);
  }
  color = mix(color, m.diffuse, m.alpha) + m.emission;
  if (camera.enableLighting > 0.5) {
    let normalDelta = normalEC - baseNormalEC;
    if (dot(normalDelta, normalDelta) > 1.0e-5) {
      let perturbedNdotL = max(dot(normalEC, sunDir), 0.0);
      let baseNdotL = max(dot(baseNormalEC, sunDir), 0.2);
      color = color * clamp(perturbedNdotL / baseNdotL, 0.25, 2.0);
    }
  }
  if (m.specular > 0.0) {
    let matViewDirEC = normalize(matInput.positionToEyeEC);
    let matHalfVecEC = normalize(sunDir + matViewDirEC);
    let matSpec = pow(
      max(dot(normalEC, matHalfVecEC), 0.0),
      max(m.shininess, 1.0),
    ) * m.specular;
    color = color + matSpec * camera.lightColor.rgb * max(m.alpha, 0.0);
  }
  //>>else
  color = mix(color, m.diffuse, m.alpha);
  //>>endif
  alpha = max(alpha, m.alpha);
  //>>endif

  // Water mask and ocean rendering. The GLSL counterpart is called from
  // `Shaders/GlobeFS.glsl` around lines 433-495 and implemented at
  // `GlobeFS.glsl` L777-849 as `computeWaterColor`, gated by
  // `#ifdef SHOW_REFLECTIVE_OCEAN`. A change to this block has to land with a
  // matching change there. See SHADER_PAIRS_LOCKSTEP.md.
  //
  // Both backends use an additive blend:
  //   `color = imageryColor + diffuseHighlight + nonDiffuseHighlight + specular`
  // Imagery is preserved as the base and ocean highlights are added to it. A
  // replacement blend such as `mix(imagery, deepColor × darkening, 0.6)` dims
  // aerial ocean imagery by roughly 5× at orbit altitudes.
  //
  // `computeWaterColor` is hand-written GLSL, not output of Cesium's
  // material-system codegen, so both halves of this pair need manual
  // line-by-line edits.
  //
  // `computeEnhancedOcean` is `//>>ifdef ENHANCED_OCEAN`-gated at the styling
  // boundary: the shared wave march (`sampleOceanWaveNormals` feeding
  // `waterNormal`, `tsPerturbationRatio` and `foamFactor`) runs unconditionally
  // for both branches, and only the colour derivation is gated. The
  // `//>>ifdef` branch is the enhanced look; the `//>>else` branch is a
  // faithful port of WebGL's classic `computeWaterColor` and is the default,
  // with the hi word clear. Divergences 5-7 below are therefore
  // enhanced-branch only, and the default branch matches WebGL. The bit is
  // `ShaderDefineHi.ENHANCED_OCEAN`, OR'd in when `Globe.enableEnhancedOcean`
  // (default false) is set.
  //
  // Structural divergences, separate from the matched algorithm:
  //
  // 1. **Gating**. GLSL: `#if defined(HAS_WATER_MASK) && (defined(SHOW_
  //    REFLECTIVE_OCEAN) || defined(APPLY_MATERIAL))`. WGSL: runtime
  //    `tile.flags.x > 0.5` (CPU-side: `showReflectiveOcean =
  //    hasWaterMask && tileProvider.showWaterEffect === true`).
  // 2. **Water-mask resource realization**. Both shaders apply the same
  //    post-translation UV Y-flip. On WebGPU the globe borrows the native
  //    GPUTexture already realized by Texture/WebGLStubTexture whenever it
  //    belongs to the same GPUDevice; the rare cross-device fallback upload
  //    preserves the same source-row order.
  // 3. **Function home**. GLSL `computeWaterColor` is hand-written in
  //    GlobeFS.glsl L777-849 behind `#ifdef SHOW_REFLECTIVE_OCEAN`.
  //    WGSL `computeEnhancedOcean` is hand-inlined in this shader
  //    (lines 1861-1933). Both require manual line-by-line edits;
  //    neither is generated.
  // 4. **Wave-normal source**. GLSL uses `czm_getWaterNoise(
  //    u_oceanNormalMap, textureCoordinates × oceanFrequency*, time, 0)`
  //    with two altitude layers and `czm_ellipsoidTextureCoordinates(
  //    normalMC)` for globe-consistent wrapping. The WGSL march samples in the
  //    same global ellipsoid (lon/lat) UV, at integer repeat counts
  //    (`OCEAN_OCTAVE_REPEATS_*`, about 150/50/15 m), decomposed
  //    relative-to-eye through CPU-packed f64 phase offsets for f32 precision.
  //    Both backends mip-average — WGSL through `textureSampleGrad` plus a
  //    sampler maxAnisotropy of 8, GLSL through `texture()` auto-LOD — and
  //    apply a footprint amplitude fade with a hard cutoff. The fade band, in
  //    repeats per pixel, and the cutoff are shared and pinned by
  //    ocean-wave-lod.spec.mjs. The per-layer scale is deliberately not
  //    shared: WGSL picks physical wavelengths, while GLSL keeps
  //    czm_getWaterNoise with its fade keyed on the effective divisor. Wave
  //    appearance is therefore similar but not identical, and strict pixel
  //    parity is not a goal here.
  // 5. **Specular model**. Matched in both branches: each uses the
  //    `czm_getSpecular` Phong lobe
  //    (`pow(max(dot(reflect(-L, N), V), 0), 10)`) times the
  //    waveIntensity-modulated `surfaceReflectance`, unconditionally, with no
  //    enableLighting gate and no orbit fade. A GGX lobe with an orbit fade
  //    suppresses the zoomed-out sun glint WebGL shows at orbital altitudes.
  //    `distributionGGX` remains defined but unused.
  // 6. **Foam (whitecaps)**. Enhanced branch only. WGSL's `computeFoam`
  //    overlays white pixels where wave normals are steep; GLSL has no
  //    equivalent, and the classic `//>>else` default branch omits it, so foam
  //    renders only when `Globe.enableEnhancedOcean` is set.
//>>ifdef ENHANCED_OCEAN
  // 7. **Subsurface scattering**. WGSL has `computeSubsurfaceScattering`,
  //    called from the enhanced branch only (the default branch omits it);
  //    GLSL has no equivalent.
  // 8. **Default path unchanged**. Everything this file adds beyond the
  //    classic port lives under `ENHANCED_OCEAN`, and each `//>>else` arm is
  //    the text a default globe has always run: the shorter 24-68 km wave law
  //    (`oceanWaveFade`), the wave-footprint guard in
  //    `sampleOceanWaveNormals`, the bay sea-level gate, the coast feather
  //    floor and tide shift, the swash and wet-sand fringe, and the Kelvin
  //    wake. None has a GLSL twin. The preprocessed default variants (every lo
  //    combination at `definesHi` 0) are byte-identical to the shader before
  //    the water landing outside the two uniform structs, whose differences are
  //    comments and the four renamed padding words; the opt-in
  //    `WATER_PROVIDER_PARITY` variant adds GlobeFS.glsl's waves and coast band
  //    (`globe-terrain-default-variant-identity.spec.mjs`);
  //    `globe-classic-ocean-default-parity.spec.mjs` pins the laws.
//>>else
  // 7. **Subsurface scattering**. WGSL has `computeSubsurfaceScattering`
  //    defined but currently unused (neither branch calls it) — scaffolding
  //    for future enhancement; GLSL has no equivalent.
//>>endif
  //
  // Enhanced water mask and ocean rendering.
//>>ifdef WATER_TOROIDAL_CLIPMAP
    g_toroidalClipValid = false;
    if (tile.flags.x > 0.5 || (toroidalClipmap.clipmapControl.x > 0.75 && tile.flags.w < 0.5)) {
      let clipLonLat = toroidalFragmentLonLatRad(input.v_positionMC, geoUV);
      let clipSample = sampleToroidalClipmap5Ring(clipLonLat);
      g_toroidalClipLonLat = clipLonLat;
      g_toroidalClipSample = clipSample;
      g_toroidalClipValid = true;
      let wmTS = select(
        tile.waterMaskTranslationAndScale,
        vec4<f32>(0.0, 0.0, 1.0, 1.0),
        tile.waterMaskTranslationAndScale.z <= 0.0,
      );
      let waterUVUnflipped = geoUV * wmTS.zw + wmTS.xy;
      let waterUV = vec2<f32>(waterUVUnflipped.x, 1.0 - waterUVUnflipped.y);
//>>else
    if (tile.flags.x > 0.5) {
      let wmTS = tile.waterMaskTranslationAndScale;
      let waterUVUnflipped = geoUV * wmTS.zw + wmTS.xy;
      let waterUV = vec2<f32>(waterUVUnflipped.x, 1.0 - waterUVUnflipped.y);
//>>endif
//>>ifdef ENHANCED_OCEAN
//>>ifdef WATER_TOROIDAL_CLIPMAP
      let wmDim = vec2<f32>(
        max(clipSample.activeTexelsPerRad * max(tile.oceanWavePhaseB.z * 6.2831853, 1.0e-4), 16.0),
      );
      let tileEdgeDist = min(min(geoUV.x, 1.0 - geoUV.x), min(geoUV.y, 1.0 - geoUV.y));
      let orthometricHeight = input.v_height - camera.waterCameraControl.w;
      let safeFragHeight = select(
        orthometricHeight,
        max(orthometricHeight, 0.0),
        (tileEdgeDist < 0.035 || orthometricHeight < -445.0) && orthometricHeight < 0.0,
      );
      var rawWaterMask = clipSample.hydro.r;
      var isFragRiver = clipSample.waterTypeCode == 9u;
      var isFragInlandWater =
        (clipSample.waterTypeCode >= 2u && clipSample.waterTypeCode <= 4u) ||
        clipSample.waterTypeCode == 6u ||
        clipSample.waterTypeCode == 7u ||
        isFragRiver;
      var fragRiverFraction = select(0.0, 1.0, isFragRiver);
      var wideBoundaryMask = rawWaterMask;
//>>else
      let wmDim = vec2<f32>(textureDimensions(waterMaskTexture, 0));
      let tileEdgeDist = min(min(geoUV.x, 1.0 - geoUV.x), min(geoUV.y, 1.0 - geoUV.y));
      let orthometricHeight = input.v_height - camera.waterCameraControl.w;
      let safeFragHeight = select(
        orthometricHeight,
        max(orthometricHeight, 0.0),
        (tileEdgeDist < 0.035 || orthometricHeight < -445.0) && orthometricHeight < 0.0,
      );
      let wmSample0 = textureSampleLevel(waterMaskTexture, waterMaskSampler, waterUV, 0.0);
      var rawWaterMask = wmSample0.r;
      var isFragRiver = false;
      var isFragInlandWater = false;
      var fragRiverFraction = 0.0;
      if (wmSample0.a < 0.99 && wmDim.x > 1.5) {
        let wmFragCoord = clamp(
          vec2<i32>(waterUV * wmDim),
          vec2<i32>(0),
          vec2<i32>(wmDim) - vec2<i32>(1),
        );
        let wmFragG = u32(textureLoad(waterMaskTexture, wmFragCoord, 0).g * 255.0 + 0.5);
        let wmHydroCode = wmFragG & 15u;
        isFragRiver = wmHydroCode == 9u;
        isFragInlandWater =
          (wmHydroCode >= 1u && wmHydroCode <= 4u) ||
          wmHydroCode == 6u ||
          wmHydroCode == 7u ||
          isFragRiver;
        // The river share of the four texels around the sample, weighted as
        // the bilinear mask sample is, so the river floor below fades across a
        // river/land texel edge instead of switching at the nearest texel.
        // Pure open water (rawWaterMask >= 0.995, non-river) and pure dry land
        // (rawWaterMask <= 0.001, non-river) cannot have a river neighbor.
        if (isFragRiver || (rawWaterMask > 0.001 && rawWaterMask < 0.995)) {
          let riverTc = waterUV * wmDim - 0.5;
          let riverF = riverTc - floor(riverTc);
          let riverBase = vec2<i32>(floor(riverTc));
          let riverMax = vec2<i32>(wmDim) - vec2<i32>(1);
          let river00 = waterMaskTexelIsRiver(clamp(riverBase, vec2<i32>(0), riverMax));
          let river10 = waterMaskTexelIsRiver(clamp(riverBase + vec2<i32>(1, 0), vec2<i32>(0), riverMax));
          let river01 = waterMaskTexelIsRiver(clamp(riverBase + vec2<i32>(0, 1), vec2<i32>(0), riverMax));
          let river11 = waterMaskTexelIsRiver(clamp(riverBase + vec2<i32>(1, 1), vec2<i32>(0), riverMax));
          fragRiverFraction = mix(mix(river00, river10, riverF.x), mix(river01, river11, riverF.x), riverF.y);
        }
      }
      var wideBoundaryMask = rawWaterMask;
      if (
        !isFragRiver &&
        wmDim.x > 1.5 &&
        rawWaterMask < 0.998 &&
        (rawWaterMask > 0.002 || (abs(safeFragHeight) < 16.0 && input.v_distance < 85000.0))
      ) {
        let invWm = 1.0 / wmDim;
        if (rawWaterMask > 0.002) {
          // 4-tap hardware-bilinear cubic B-spline filter (Sigg & Hadwiger 2005)
          // for isotropic C2-continuous shoreline SDF reconstruction.
          let tc = waterUV * wmDim - 0.5;
          let baseTc = floor(tc);
          let f = tc - baseTc;
          let f2 = f * f;
          let f3 = f2 * f;
          let omf = 1.0 - f;
          let w0 = (omf * omf * omf) * 0.16666667;
          let w1 = (3.0 * f3 - 6.0 * f2 + 4.0) * 0.16666667;
          let w3 = f3 * 0.16666667;
          let g0 = w0 + w1;
          let g1 = 1.0 - g0;
          let h0 = (baseTc - 0.5 + w1 / max(g0, vec2<f32>(1.0e-5))) * invWm;
          let h1 = (baseTc + 1.5 + w3 / max(g1, vec2<f32>(1.0e-5))) * invWm;
          let s00 = textureSampleLevel(waterMaskTexture, waterMaskSampler, vec2<f32>(h0.x, h0.y), 0.0).r;
          let s10 = textureSampleLevel(waterMaskTexture, waterMaskSampler, vec2<f32>(h1.x, h0.y), 0.0).r;
          let s01 = textureSampleLevel(waterMaskTexture, waterMaskSampler, vec2<f32>(h0.x, h1.y), 0.0).r;
          let s11 = textureSampleLevel(waterMaskTexture, waterMaskSampler, vec2<f32>(h1.x, h1.y), 0.0).r;
          rawWaterMask = mix(mix(s11, s01, g0.x), mix(s10, s00, g0.x), g0.y);
        }
        // Wide multi-tap rotated spatial smoothing with continuous world-space
        // Hermite domain warping to round off coarse vector coastline polygon chords.
        let wpPhaseA = fract(vec2<f32>(
          input.v_positionMC.x * 0.0014 + input.v_positionMC.z * 0.0011,
          input.v_positionMC.y * 0.0016 - input.v_positionMC.x * 0.0012,
        )) * 2.0 - 1.0;
        let wpTriA = 1.0 - abs(wpPhaseA) * 2.0;
        let wpWaveA = wpTriA * (1.5 - 0.5 * wpTriA * wpTriA);
        let wpPhaseB = fract(vec2<f32>(
          input.v_positionMC.y * 0.0037 + input.v_positionMC.z * 0.0029,
          input.v_positionMC.z * 0.0041 - input.v_positionMC.y * 0.0033,
        )) * 2.0 - 1.0;
        let wpTriB = 1.0 - abs(wpPhaseB) * 2.0;
        let wpWaveB = wpTriB * (1.5 - 0.5 * wpTriB * wpTriB);
        // Compact, border-feathered coastal blur (1.8-2.8 texels): no ghost
        // plateaus and no tile-border clamp seams against 1x1 dry tiles.
        let wmEdgeFade = smoothstep(
          0.0,
          0.028,
          min(min(waterUV.x, 1.0 - waterUV.x), min(waterUV.y, 1.0 - waterUV.y)),
        );
        let smoothRadius = clamp(
          mix(1.8, 2.8, 1.0 - smoothstep(2000.0, 45000.0, input.v_distance)) * invWm,
          invWm * 1.1,
          vec2<f32>(0.022),
        ) * wmEdgeFade;
        let warpedWaterUV = clamp(
          waterUV + (wpWaveA * 0.65 + wpWaveB * 0.35) * smoothRadius * 0.32,
          vec2<f32>(0.001),
          vec2<f32>(0.999),
        );
        let b0 = textureSampleLevel(
          waterMaskTexture,
          waterMaskSampler,
          clamp(warpedWaterUV + vec2<f32>(0.85, 0.52) * smoothRadius, vec2<f32>(0.001), vec2<f32>(0.999)),
          0.0,
        ).r;
        let b1 = textureSampleLevel(
          waterMaskTexture,
          waterMaskSampler,
          clamp(warpedWaterUV + vec2<f32>(-0.85, -0.52) * smoothRadius, vec2<f32>(0.001), vec2<f32>(0.999)),
          0.0,
        ).r;
        let b2 = textureSampleLevel(
          waterMaskTexture,
          waterMaskSampler,
          clamp(warpedWaterUV + vec2<f32>(-0.52, 0.85) * smoothRadius, vec2<f32>(0.001), vec2<f32>(0.999)),
          0.0,
        ).r;
        let b3 = textureSampleLevel(
          waterMaskTexture,
          waterMaskSampler,
          clamp(warpedWaterUV + vec2<f32>(0.52, -0.85) * smoothRadius, vec2<f32>(0.001), vec2<f32>(0.999)),
          0.0,
        ).r;
        wideBoundaryMask = (rawWaterMask * 1.5 + b0 + b1 + b2 + b3) * 0.18181818;
        rawWaterMask = mix(rawWaterMask, wideBoundaryMask, 0.42 * wmEdgeFade);
      }
//>>endif
      let eyeWaterAltFast =
        camera.eyeCartographic.z -
        camera.waterCameraControl.w -
        tile.oceanTideHeight -
        camera.waterCameraControl.y;
      let skirtUvDet = abs(rawGeoUV_dx.x * rawGeoUV_dy.y - rawGeoUV_dx.y * rawGeoUV_dy.x);
      let skirtUvNormSq = dot(rawGeoUV_dx, rawGeoUV_dx) + dot(rawGeoUV_dy, rawGeoUV_dy);
      let isWaterSkirtWall =
        orthometricHeight < 10.0 &&
        (skirtUvDet < 1.0e-20 ||
          skirtUvNormSq > 800.0 * skirtUvDet ||
          (tileEdgeDist < 0.035 &&
            abs(dot(normalize(cross(lidPositionDx, lidPositionDy)), dayNightNormalEC)) < 0.32));
      let flatDarkAlpineCove =
        safeFragHeight > 45.0 &&
        abs(dot(normalize(cross(lidPositionDx, lidPositionDy)), dayNightNormalEC)) > 0.9985 &&
        max(color.r, max(color.g, color.b)) < 0.032 &&
        color.b >= color.r * 0.78 &&
        color.g <= max(color.b * 1.55, 0.016);
      let slopedGreenTerrain =
        rawWaterMask <= 1.0e-4 &&
        wideBoundaryMask <= 1.0e-4 &&
        !isFragRiver &&
        !flatDarkAlpineCove &&
        eyeWaterAltFast > 0.15 &&
        safeFragHeight > 12.0 &&
        color.g > color.b * 1.08 &&
        color.g > color.r * 0.96;
      let dryLandFastExit =
        slopedGreenTerrain ||
        isEnhancedOceanDryLandFastExit(
          rawWaterMask,
          select(wideBoundaryMask, max(wideBoundaryMask, 0.02), flatDarkAlpineCove),
          isFragRiver,
          safeFragHeight,
          eyeWaterAltFast,
          input.v_distance,
          color,
        );
      var waterMask: f32 = 0.0;
      if (!dryLandFastExit) {
      let fragLuma = dot(color, vec3<f32>(0.299, 0.587, 0.114));
      let fragGreenExcess =
        ((color.g - max(color.r * 1.04, color.b * 1.10)) / max(color.g, 0.006)) *
        smoothstep(0.018, 0.055, fragLuma) *
        smoothstep(0.0, 0.08, (color.r - color.b) / max(color.g, 0.008));
      // Keep golden and pale-neutral dry beach sand out of submergedSeagrassKeep and
      // baySeaLevelGate, so coarse water-mask texels never notch dry sand.
      let goldenBeachSand =
        smoothstep(0.11, 0.22, (color.r - color.b) / max(color.r, 0.004)) *
        smoothstep(0.045, 0.14, fragLuma) *
        (1.0 - smoothstep(0.08, 0.20, fragGreenExcess)) *
        (1.0 - smoothstep(2.5, 6.5, abs(safeFragHeight)));
      let brightDryBeach =
        smoothstep(0.20, 0.65, safeFragHeight) *
        smoothstep(0.11, 0.22, fragLuma) *
        smoothstep(-0.04, 0.04, (color.r - color.b) / max(color.r, 0.004)) *
        (1.0 - smoothstep(0.08, 0.20, fragGreenExcess)) *
        (1.0 - smoothstep(2.5, 6.5, abs(safeFragHeight)));
      let beachSandKeep = max(goldenBeachSand, brightDryBeach);
      let baySeaLevelGate =
        smoothstep(-2.5, -0.2, safeFragHeight) *
        smoothstep(0.46, 0.52, rawWaterMask) *
        (1.0 - smoothstep(0.15, 1.20, safeFragHeight)) *
        (1.0 - smoothstep(12000.0, 35000.0, input.v_distance)) *
        (1.0 - beachSandKeep * 0.95);
      var fragLonLatDeg = vec2<f32>(0.0);
      var fragBiome = vec4<f32>(0.0);
      if (rawWaterMask > 0.25) {
        let fragSphereDir = normalize(input.v_positionMC * vec3<f32>(1.0, 1.0, ellipsoidGeodeticZScale()));
        fragLonLatDeg = vec2<f32>(
          atan2(fragSphereDir.y, fragSphereDir.x) * 57.2957795,
          asin(clamp(fragSphereDir.z, -1.0, 1.0)) * 57.2957795,
        );
        fragBiome = evaluateMultiBiomeHydroOptics(fragLonLatDeg, rawWaterMask, safeFragHeight);
      }
      let submergedSeagrassKeep =
        smoothstep(0.54, 0.66, rawWaterMask) *
        (1.0 - smoothstep(0.4, 1.5, abs(safeFragHeight))) *
        (1.0 - beachSandKeep);
      let isWaterTileCrease = isWaterSkirtWall && rawWaterMask > 0.50;
      let fragNonVeg = select(
        max(
          1.0 - smoothstep(0.03, 0.12, fragGreenExcess),
          submergedSeagrassKeep,
        ),
        1.0,
        isWaterTileCrease,
      );
      let deepShadowMarineKeep =
        smoothstep(0.82, 0.94, rawWaterMask) *
        (1.0 - smoothstep(5.5, 11.0, abs(safeFragHeight))) *
        (1.0 - smoothstep(0.018, 0.042, fragLuma));
      let warmDryLandReject = select(
        max(
          1.0 -
            smoothstep(0.01, 0.08, (color.r - max(color.b, color.g * 0.92)) / max(color.r, 0.004)) *
              smoothstep(0.002, 0.008, fragLuma),
          max(deepShadowMarineKeep, submergedSeagrassKeep),
        ),
        1.0,
        isWaterTileCrease,
      );
      let reqBlueRatio = mix(
        mix(1.20, 1.44, smoothstep(0.025, 0.10, fragLuma)),
        1.10,
        max(fragBiome.y * smoothstep(0.045, 0.085, fragLuma), fragBiome.z),
      );
      let reqGreenRatio = mix(0.96, 1.08, smoothstep(0.015, 0.045, fragLuma));
      let greenOverRedWater = smoothstep(0.02, 0.12, (color.g - color.r * reqGreenRatio) / max(color.r, 0.004));
      let closeOrthoGate = 1.0 - smoothstep(45000.0, 120000.0, input.v_distance);
      let inlandNotConifer =
        1.0 -
        smoothstep(0.008, 0.055, (color.g - max(color.r * 1.02, color.b * 1.02)) / max(color.g, 0.006)) *
          (1.0 - smoothstep(0.22, 0.36, (color.b - color.r) / max(color.r, 0.006)));
      let strongBlueCyanWater =
        smoothstep(0.01, 0.10, (max(color.b, color.g * 0.92) - color.r * reqBlueRatio) / max(color.r, 0.004)) *
        greenOverRedWater *
        smoothstep(0.003, 0.010, fragLuma) *
        (1.0 - smoothstep(0.52, 0.68, fragLuma)) *
        fragNonVeg *
        inlandNotConifer *
        warmDryLandReject;
      let bayGreenOverRed = smoothstep(0.005, 0.08, (color.g - color.r * 0.96) / max(color.r, 0.004));
      let coastalBayWater =
        (1.0 - smoothstep(1.8, 6.8, abs(safeFragHeight))) *
        smoothstep(0.008, 0.075, (max(color.b, color.g * 0.95) - color.r * 0.98) / max(color.r, 0.004)) *
        bayGreenOverRed *
        smoothstep(0.003, 0.010, fragLuma) *
        (1.0 - smoothstep(0.46, 0.64, fragLuma)) *
        fragNonVeg *
        inlandNotConifer *
        warmDryLandReject;
      let hasRealTerrainSlope =
        abs(input.v_slope - acos(clamp(abs(normalize(input.v_positionMC).z), 0.0, 1.0))) > 0.002;
      let isSeaLevelTileEdge = isWaterSkirtWall;
      let flatWaterSlopeKeep = select(
        1.0,
        1.0 - smoothstep(0.035, 0.085, input.v_slope),
        hasRealTerrainSlope && !isSeaLevelTileEdge,
      );
      let inlandRiverImageryWater =
        flatWaterSlopeKeep *
        smoothstep(0.18, 0.32, (color.g - color.r) / max(color.r, 0.004)) *
        smoothstep(0.16, 0.28, (color.b - color.r) / max(color.r, 0.004)) *
        smoothstep(-0.22, -0.10, (color.b - color.g) / max(color.g, 0.004)) *
        smoothstep(0.006, 0.016, fragLuma) *
        (1.0 - smoothstep(0.058, 0.082, fragLuma)) *
        fragNonVeg *
        warmDryLandReject;
      let fragRiverMask = fragRiverFraction * smoothstep(0.20, 0.65, rawWaterMask);
      let verifiedRawWaterMask = select(
        rawWaterMask,
        max(
          fragRiverMask,
          rawWaterMask * mix(1.0, max(inlandRiverImageryWater, strongBlueCyanWater), closeOrthoGate),
        ),
        isFragRiver,
      );
      let lowElevationKeep = max(
        1.0 - smoothstep(14.0, 36.0, safeFragHeight),
        flatWaterSlopeKeep * smoothstep(0.10, 0.26, (color.b - color.r) / max(color.r, 0.004)),
      );
      let outsideMaskGate = max(
        smoothstep(0.08, 0.44, max(verifiedRawWaterMask, select(wideBoundaryMask, 0.0, isFragRiver))),
        flatWaterSlopeKeep *
          lowElevationKeep *
          smoothstep(0.004, 0.024, fragLuma) *
          smoothstep(-0.04, 0.06, (max(color.b, color.g * 0.90) - color.g * 0.82) / max(color.g, 0.006)) *
          smoothstep(0.02, 0.12, (max(color.b, color.g * 0.94) - color.r * 0.96) / max(color.r, 0.006)),
      );
      let orthoWaterSupplement =
        closeOrthoGate *
        max(
          outsideMaskGate * max(strongBlueCyanWater * 0.88, coastalBayWater * 0.84),
          select(0.0, flatWaterSlopeKeep * fragNonVeg * 0.86, flatDarkAlpineCove),
        );
      let isFlatElevatedLake =
        isFragInlandWater ||
        (safeFragHeight > 45.0 && flatWaterSlopeKeep > 0.85 && max(verifiedRawWaterMask, orthoWaterSupplement) > 0.45);
      let inlandLakeKeep = select(0.0, 1.0, isFlatElevatedLake);
      let nonSwampDryReject = mix(
        warmDryLandReject,
        1.0,
        clamp(
          max(
            max(fragBiome.x * 6.0, fragRiverMask),
            smoothstep(45.0, 90.0, safeFragHeight) * flatWaterSlopeKeep * smoothstep(0.48, 0.68, verifiedRawWaterMask),
          ),
          0.0,
          1.0,
        ),
      );
      let coastalKarstElevationReject =
        (1.0 -
          smoothstep(14.0, 28.0, safeFragHeight) *
            step(0.85, verifiedRawWaterMask) *
            (1.0 - smoothstep(45.0, 90.0, safeFragHeight) * flatWaterSlopeKeep) *
            (1.0 - clamp(dot(fragBiome, vec4<f32>(1.0)) * 4.0, 0.0, 1.0))) *
        mix(1.0, flatWaterSlopeKeep, step(18.0, safeFragHeight));
      let defaultWaterMask = max(
        max(verifiedRawWaterMask, baySeaLevelGate) *
          mix(
            1.0,
            fragNonVeg * coastalKarstElevationReject * nonSwampDryReject,
            closeOrthoGate,
          ),
        max(orthoWaterSupplement * coastalKarstElevationReject, closeOrthoGate * inlandRiverImageryWater * 0.86),
      );
      let inlandBlueOverRed =
        smoothstep(0.10, 0.22, (max(color.b, color.g * 0.92) - color.r) / max(color.r, 0.006)) *
        smoothstep(0.08, 0.18, (color.b - color.r) / max(color.r, 0.006));
      let glacialLumaGate = mix(
        smoothstep(0.032, 0.048, fragLuma),
        smoothstep(0.012, 0.022, fragLuma),
        smoothstep(0.35, 0.48, verifiedRawWaterMask),
      );
      let highLatFjordWallReject =
        1.0 - smoothstep(18.0, 45.0, safeFragHeight) * step(58.0, abs(fragLonLatDeg.y));
      let fragIsLakeWater =
        max(smoothstep(0.28, 0.45, verifiedRawWaterMask), fragBiome.y * 0.85) *
        flatWaterSlopeKeep *
        highLatFjordWallReject *
        inlandNotConifer *
        inlandBlueOverRed *
        glacialLumaGate *
        fragNonVeg *
        warmDryLandReject *
        (1.0 - smoothstep(0.52, 0.68, fragLuma));
      let fragIsRiftWater =
        flatWaterSlopeKeep *
        smoothstep(0.35, 0.48, verifiedRawWaterMask) *
        inlandNotConifer *
        smoothstep(0.08, 0.18, (color.b - color.r) / max(color.r, 0.006)) *
        smoothstep(-0.01, 0.05, (color.b - color.g * 0.96) / max(color.g, 0.006)) *
        smoothstep(0.006, 0.016, fragLuma) *
        (1.0 - smoothstep(0.48, 0.64, fragLuma)) *
        fragNonVeg *
        warmDryLandReject;
      let fragIsSwampWater =
        fragNonVeg *
        (1.0 - smoothstep(0.32, 0.46, fragLuma));
      let fragIsBrineWater =
        flatWaterSlopeKeep *
        max(
          smoothstep(0.30, 0.48, verifiedRawWaterMask) *
            smoothstep(0.06, 0.16, (max(color.g, color.b) - color.r) / max(color.r, 0.004)) *
            (1.0 - smoothstep(0.08, 0.14, fragLuma)) *
            warmDryLandReject,
          smoothstep(0.35, 0.55, verifiedRawWaterMask) *
            fragNonVeg *
            warmDryLandReject *
            0.92,
        );
      let verifiedLakeInteriorKeep =
        smoothstep(0.50, 0.72, verifiedRawWaterMask) *
        flatWaterSlopeKeep *
        inlandLakeKeep *
        fragNonVeg *
        warmDryLandReject;
      let seaLevelMarineKeep = select(
        defaultWaterMask *
          smoothstep(0.60, 0.82, verifiedRawWaterMask) *
          (1.0 - smoothstep(5.5, 11.0, abs(safeFragHeight))),
        defaultWaterMask,
        isWaterSkirtWall && verifiedRawWaterMask > 0.55,
      );
      let afterGlacialMask = mix(
        defaultWaterMask,
        max(max(fragIsLakeWater, verifiedLakeInteriorKeep), seaLevelMarineKeep),
        fragBiome.y,
      );
      let afterLakeMask = mix(afterGlacialMask, max(fragIsRiftWater, verifiedLakeInteriorKeep), fragBiome.z);
      let afterBrineMask = mix(afterLakeMask, max(fragIsBrineWater, verifiedLakeInteriorKeep), fragBiome.w);
      waterMask = mix(afterBrineMask, defaultWaterMask * fragIsSwampWater, fragBiome.x);
      }
//>>ifdef CAPTURE_MODE
//>>else
      // Inside the FFT ocean's core, on a water texel, the globe draws neither
      // its own sea, which sits on the resolved sea-level datum
      // (`waterCameraControl.w`: the EGM2008 undulation at the eye on geoid
      // terrain, 0 on the ellipsoid), nor any tile skirt below it, at any
      // depth. Skirts are exactly vertical walls (skirt vertices are the edge
      // vertices lowered along the surface normal), so a face within about
      // 3 degrees of vertical is a skirt; a real seabed below the datum keeps
      // drawing for the FFT ocean to see through the water.
      let lidHeightAboveDatum = input.v_height - camera.waterCameraControl.w;
      let lidUpEC = vec3<f32>(camera.eyeToEnu[0].z, camera.eyeToEnu[1].z, camera.eyeToEnu[2].z);
      let lidFaceNormal = normalize(cross(lidPositionDx, lidPositionDy));
      let lidSkirtWall = abs(dot(lidFaceNormal, lidUpEC)) < 0.05;
      let deepOpenOceanDiscard =
        (waterMask > 0.97 && lidHeightAboveDatum > -2.0 && input.v_distance < 650.0) ||
        (waterMask > 0.80 && lidSkirtWall);
      if (
        OVR_GLOBE_ALLOW_DISCARD &&
        camera.waterCameraControl.z > 0.0 &&
        lidHeightAboveDatum < 2.0 &&
        deepOpenOceanDiscard
      ) {
        let fftHorizontalEnu = (camera.eyeToEnu * input.v_positionEC).xy;
        if (length(fftHorizontalEnu) < camera.waterCameraControl.z) {
          discard;
        }
      }
//>>endif
//>>else
//>>ifdef WATER_TOROIDAL_CLIPMAP
      let waterMask = clipSample.hydro.r;
//>>else
      let waterMask = textureSampleLevel(waterMaskTexture, waterMaskSampler, waterUV, 0.0).r;
//>>endif
//>>endif

    // NS-WATER-MASK-COAST-AA — screen-space anti-aliased coast coverage.
    // The water mask is a low-resolution bitmap; a single bilinear sample
    // resolves the coastline at texel granularity, so at low zoom (a mask
    // texel spanning ~1 screen pixel) the water/land boundary aliases into
    // a jagged staircase and, at high zoom, kinks at each bilinear-patch
    // seam. The coverage smoothstep is widened by the mask's screen-space
    // rate of change so the boundary feathers over ~1 screen pixel (killing
    // the staircase), while the 0.2 floor keeps the high-zoom bilinear ramp
    // soft. This never moves the 0.5 isoline, so the coast stays spatially
    // accurate and both land (mask≈0 → coverage 0) and open-ocean (mask≈1 →
    // coverage 1) interiors are byte-identical to a hard step.
    //
    // WGSL forbids `fwidth` here (this is downstream of non-uniform
    // discards), so the mask's per-pixel footprint is reconstructed from the
      // UV derivatives hoisted to fragment entry (geoUV_dx/geoUV_dy, computed
      // in uniform control flow). The post-transform Y flip reverses one
      // derivative component's sign, which does not change the vector lengths
      // below. One screen pixel therefore still steps
      // `geoUV_d* * wmTS.zw * wmDim` texels; near a coast the bilinear mask
      // changes ≈1.0 per texel, making this the fwidth(mask) analogue. Twin of
      // the GLSL fwidth path in GlobeFS.glsl.
//>>ifdef ENHANCED_OCEAN
//>>else
//>>ifdef WATER_TOROIDAL_CLIPMAP
    let wmDim = vec2<f32>(
      max(clipSample.activeTexelsPerRad * max(tile.oceanWavePhaseB.z * 6.2831853, 1.0e-4), 16.0),
    );
//>>else
    let wmDim = vec2<f32>(textureDimensions(waterMaskTexture, 0));
//>>endif
//>>endif
    let maskTexelDx = geoUV_dx * wmTS.zw * wmDim;
    let maskTexelDy = geoUV_dy * wmTS.zw * wmDim;
    let maskScreenGrad = length(maskTexelDx) + length(maskTexelDy);
    // Cap the band at 0.5: at band=0.5 the smoothstep spans the full [0,1]
    // mask range, so open ocean (mask=1 → coverage 1) and land (mask=0 →
    // coverage 0) interiors stay EXACTLY unchanged — a wider band would clip
    // `smoothstep(0.5-band, 0.5+band, 1.0)` below 1 and dim the open-ocean
    // effect. The 0.2 floor reproduces the prior smoothstep(0.3,0.7) feather
    // at close zoom (byte-identical there); the band only grows for AA as the
    // mask footprint per pixel increases at lower zoom.
//>>ifdef ENHANCED_OCEAN
    // The default arm below is the coast the globe has always drawn and the
    // one the GLSL twin draws, so a default globe is unchanged. The enhanced
    // arm (ENHANCED_OCEAN) widens the feather (0.22 floor, up to 0.36 near the
    // coast) and moves the 0.5 isoline with the astronomical tide
    // (`tile.oceanTideHeight`); it has no GLSL twin.
//>>endif
//>>ifdef ENHANCED_OCEAN
    let coastBand = clamp(max(maskScreenGrad * 1.5, 0.22), 0.22, 0.5);
    let smoothCoastBand = max(
      coastBand,
      mix(0.36, 0.22, smoothstep(8000.0, 65000.0, input.v_distance)),
    );
    let coastalTideGate =
      smoothstep(0.44, 0.56, waterMask) *
      (1.0 - smoothstep(1.5, 3.0, safeFragHeight));
    let tideShift = clamp(tile.oceanTideHeight * 0.05, -0.15, 0.15) * coastalTideGate;
    let coastThreshold = clamp(0.5 - tideShift, 0.2, 0.8);
    let coastCoverage = smoothstep(coastThreshold - smoothCoastBand, coastThreshold + smoothCoastBand, waterMask);
//>>else
//>>ifdef WATER_PROVIDER_PARITY
    // water-parity-r5 begin coast-band
    // GlobeFS.glsl's law, fwidth(mask) * 1.5 clamped to [0.2, 0.5] (water
    // round 5, FND-1). fwidth is illegal here (downstream of non-uniform
    // discards), so the mask's own screen-space change is taken as forward
    // differences one pixel along each screen axis, through the hoisted UV
    // derivatives (the V flip negates the y component). The texel footprint
    // this replaces stands in for fwidth(mask) only where the mask changes by
    // about 1.0 per texel (a binary terrain mask); over the coastline and lake
    // masks, whose distance field ramps across about 12 texels, it widened the
    // band to the full 0..1 ramp and drew a coast 2.5 times wider than WebGL.
//>>ifdef WATER_TOROIDAL_CLIPMAP
    let lonLatSpan = max(
      tile.oceanWavePhaseB.zw * vec2<f32>(6.2831853, 3.14159265),
      vec2<f32>(1.0e-6),
    );
    let toroidalMaskFwidth =
      abs(sampleToroidalClipmap5Ring(clipLonLat + geoUV_dx * lonLatSpan).hydro.r - waterMask) +
      abs(sampleToroidalClipmap5Ring(clipLonLat + geoUV_dy * lonLatSpan).hydro.r - waterMask);
    let coastBand = clamp(toroidalMaskFwidth * 1.5, 0.2, 0.5);
//>>else
    let wmUvDx = vec2<f32>(geoUV_dx.x * wmTS.z, -geoUV_dx.y * wmTS.w);
    let wmUvDy = vec2<f32>(geoUV_dy.x * wmTS.z, -geoUV_dy.y * wmTS.w);
    let maskFwidth =
      abs(textureSampleLevel(waterMaskTexture, waterMaskSampler, waterUV + wmUvDx, 0.0).r - waterMask) +
      abs(textureSampleLevel(waterMaskTexture, waterMaskSampler, waterUV + wmUvDy, 0.0).r - waterMask);
    let coastBand = clamp(maskFwidth * 1.5, 0.2, 0.5);
//>>endif
    // water-parity-r5 end coast-band
//>>else
    let coastBand = clamp(maskScreenGrad * 1.5, 0.2, 0.5);
//>>endif
    let coastCoverage = smoothstep(0.5 - coastBand, 0.5 + coastBand, waterMask);
//>>endif

    if (coastCoverage > 0.0) {
//>>ifdef ENHANCED_OCEAN
      landFraction = 1.0 - coastCoverage;
//>>endif
      // GLOBE-POLAR-STRETCH-POLISH — WebGL's computeWaterColor receives
      // the ANALYTIC sphere normal, not the terrain mesh vertex normal:
      // GlobeFS.glsl L382-383 computes
      //   normalMC = czm_geodeticSurfaceNormal(v_positionMC, vec3(0), vec3(1))
      //            = normalize(v_positionMC)
      //   normalEC = czm_normal3D * normalMC
      // and feeds THAT into the enuToEye frame + specular. Passing the
      // interpolated mesh normal instead tilted the orbit sun-glint lobe
      // ~10 px limb-ward vs WebGL. The upper-3x3 of modifiedModelView is
      // the view rotation (RTE only offsets the translation column), so
      // a w=0 transform reproduces czm_normal3D for the identity-model
      // globe.
//>>ifdef ENHANCED_OCEAN
      // `dayNightNormalEC` is that same analytic normal, computed once above.
      let oceanNormalEC = dayNightNormalEC;
//>>else
      let sphereNormalMC = normalize(input.v_positionMC);
      let oceanNormalEC = normalize(
        (camera.modifiedModelView * vec4<f32>(sphereNormalMC, 0.0)).xyz,
      );
//>>endif
      // Q10-DAYTIME-OCEAN-BRIGHTNESS — pass WebGL's atmosphere camera-distance
      // `fade` (packed as `groundAtmosphereControl.y` = the lightingFade clamp,
      // identical to GlobeFS.glsl L428) for the ocean highlight taper, NOT the
      // day/night `dayFade` (which is 1.0 when enableLighting is off → would
      // zero the daytime diffuseHighlight). See computeEnhancedOcean header.
//>>ifdef ENHANCED_OCEAN
      let skirtSafeFloor = vec3<f32>(0.012, 0.042, 0.068);
      let oceanBaseColor = select(
        color,
        select(max(color, skirtSafeFloor), skirtSafeFloor, eyeWaterAltFast <= 0.5),
        isWaterSkirtWall,
      );
      let oceanColor = computeEnhancedOcean(
        oceanBaseColor, input.v_positionEC, input.v_positionMC, oceanNormalEC, sunDir,
        geoUV, geoUV_dx, geoUV_dy, waterMask,
        select(tile.groundAtmosphereControl.y, tile.lightingFade, camera.enableLighting > 0.5 && camera.lighting.z <= 0.5),
        input.v_distance, safeFragHeight
      );
      // Apply mesoscale wind-gust catspaw / wave-trough variation on far-field
      // enhanced ocean and feather cloud shadows without double-darkening.
      let macroPhaseA = sin(input.v_positionMC.x * 0.0019 + input.v_positionMC.y * 0.0013) *
        cos(input.v_positionMC.z * 0.0017 - input.v_positionMC.x * 0.0011);
      let macroPhaseB = sin(input.v_positionMC.y * 0.0043 - input.v_positionMC.z * 0.0031) *
        cos(input.v_positionMC.x * 0.0037 + input.v_positionMC.z * 0.0029);
      let farMacroMod = 1.0 + (macroPhaseA * 0.075 + macroPhaseB * 0.045) *
        smoothstep(1200.0, 12000.0, input.v_distance) *
        (1.0 - smoothstep(80000.0, 350000.0, input.v_distance));
      let shadedOceanColor = oceanColor * farMacroMod;
      let fftHorizontalDist = length((camera.eyeToEnu * input.v_positionEC).xy);
      let insideFftLid =
        camera.waterCameraControl.z > 0.0 &&
        (input.v_height - camera.waterCameraControl.w) < 2.0 &&
        fftHorizontalDist < camera.waterCameraControl.z;
      let fftCoastalSeabedBlend = select(
        1.0,
        smoothstep(camera.waterCameraControl.z * 0.82, camera.waterCameraControl.z, fftHorizontalDist),
        insideFftLid,
      );
      let oceanMixWeight = coastCoverage * fftCoastalSeabedBlend;
      // Feather the ocean effect in over the anti-aliased coast band.
      let wfk1 = 1.0 - clamp(dot(oceanNormalEC, normalize(-input.v_positionEC)), 0.0, 1.0);
      let waterFresnelKeep = wfk1 * wfk1 * wfk1;
      enhancedWaterSkyKeep =
        oceanMixWeight *
        clamp(0.55 + 0.45 * waterFresnelKeep, 0.0, 0.95) *
        smoothstep(-0.14, 0.04, dot(oceanNormalEC, sunDir));
      g_enhancedWaterCoverage = oceanMixWeight;
      shadedWaterCoverage = oceanMixWeight;
      color = mix(color, shadedOceanColor, oceanMixWeight);
//>>else
      let oceanColor = computeEnhancedOcean(
        color, input.v_positionEC, input.v_positionMC, oceanNormalEC, sunDir,
        geoUV, geoUV_dx, geoUV_dy, waterMask, tile.groundAtmosphereControl.y,
        input.v_distance
      );
      // Feather the ocean effect in over the anti-aliased coast band.
      color = mix(color, oceanColor, coastCoverage);
//>>endif
    }
//>>ifdef ENHANCED_OCEAN

    // Swash run-up, foaming beach wash, and the receding wet-sand mirror film
    // the surf leaves behind. Enhanced-only, zero-SFU, strictly
    // marine-gated (`!isFragInlandWater && safeFragHeight <= 12.0`) so alpine
    // lakes and rivers stay 100% calm. Uses a synchronized T=10.5s surf-set
    // clock + piecewise-quadratic C^1 Hunt (1959) uprush/backwash trajectory
    // paired with dual-tau thin-film mirror (1.6 s -> G-buffer roughness 0.045)
    // and porous damp-sand darkening (12.0 s) Pade decays.
    if (!dryLandFastExit && !isFragInlandWater && safeFragHeight <= 12.0) {
      let swashTime = select(tile.time, 0.0, tile.time > 1.0e9);
      let swashDistFade = 1.0 - smoothstep(12000.0, 48000.0, input.v_distance);
      // Alongshore organic scallop modulation (zero-SFU triangle-Hermite) so
      // swash tongues surge asynchronously along curved sandy coves.
      let alongPhase = fract(
        (input.v_positionMC.x * 0.011 + input.v_positionMC.y * 0.009 - input.v_positionMC.z * 0.007),
      );
      let alongTri = abs(alongPhase * 2.0 - 1.0);
      let alongScallop = 1.0 - alongTri * alongTri * (3.0 - 2.0 * alongTri);
      let swashCycle = fract(swashTime * 0.0952381 + alongScallop * 0.14);
      let setTri = abs(fract(swashTime * 0.0190476 + alongScallop * 0.06) * 2.0 - 1.0);
      let setEnv = 0.62 + 0.52 * (1.0 - setTri * setTri * (3.0 - 2.0 * setTri));
      let uprushT = clamp(swashCycle * 3.5714286, 0.0, 1.0);
      let drainT = clamp((swashCycle - 0.28) * 1.3888889, 0.0, 1.0);
      let waveSwash =
        select(
          (1.0 - drainT) * (1.0 - drainT),
          uprushT * (2.0 - uprushT),
          swashCycle < 0.28,
        ) * setEnv;
      let baseSwashRunup = 0.055 * waveSwash * swashDistFade;
      let sweRunupM = max(camera.celestialMoonControl.z, 0.0);
      let sweRollerFoam = clamp(camera.celestialMoonControl.w, 0.0, 2.0);
      let swashRunup = evaluateCoastalSweShorelineSwash(
        baseSwashRunup,
        swashTime,
        swashDistFade,
        sweRunupM,
        sweRollerFoam,
        0.0,
      ).x;
      // The wide band (its lower edge below the coast, a taller beach gate
      // and a distance fade) applies when the ocean shore detail is on
      // (undergroundControl.z); otherwise the band runs from the coast to the
      // swash line on the low beach gate.
      let wideWetBand = camera.undergroundControl.z > 0.5;
      // Seed beachHydro from the pre-reject coastal blur wideBoundaryMask (taken
      // before warmDryLandReject zeroes waterMask on sand), so wet sand and swash
      // light up on World Terrain with no extra texture taps.
      var beachHydro = max(waterMask, select(waterMask, wideBoundaryMask, wideWetBand));
//>>ifdef WATER_TOROIDAL_CLIPMAP
      if (wideWetBand && input.v_distance < 8000.0 && safeFragHeight < 6.5) {
        let offRad = 0.0000016;
        let hNE = sampleToroidalHydroR(clipLonLat + vec2<f32>(offRad, offRad)).x;
        let hNW = sampleToroidalHydroR(clipLonLat + vec2<f32>(-offRad, offRad)).x;
        let hSE = sampleToroidalHydroR(clipLonLat + vec2<f32>(offRad, -offRad)).x;
        let hSW = sampleToroidalHydroR(clipLonLat + vec2<f32>(-offRad, -offRad)).x;
        let blurH = 0.25 * (hNE + hNW + hSE + hSW);
        let sandChromaKeep = smoothstep(-0.06, 0.05, color.r - color.g * 0.90);
        beachHydro = mix(waterMask, max(waterMask * 0.45 + blurH * 0.55, blurH * (0.48 + 0.52 * sandChromaKeep)), 0.88);
      }
//>>endif
      let wetSandLower = select(
        coastThreshold,
        0.14,
        wideWetBand,
      );
      let wetSandUpper = select(
        clamp(0.5 + max(swashRunup, 0.0), 0.45, 0.65),
        clamp(0.68 + max(swashRunup, 0.0), 0.48, 0.84),
        wideWetBand,
      );
      let beachSlopeGate = select(
        smoothstep(0.05, 0.25, safeFragHeight) *
          (1.0 - smoothstep(0.85, 1.60, safeFragHeight)),
        smoothstep(-0.18, 0.04, safeFragHeight) *
          (1.0 - smoothstep(0.42, 0.78, safeFragHeight)),
        wideWetBand,
      );
      if ((tideShift < 0.0 || swashRunup > 0.0 || wetSandLower < coastThreshold) && beachSlopeGate > 0.0 && beachHydro >= wetSandLower && beachHydro < wetSandUpper) {
        let beachGreenEx =
          ((color.g - max(color.r * 1.03, color.b * 1.08)) / max(color.g, 0.006)) *
          smoothstep(0.015, 0.045, dot(color, vec3<f32>(0.299, 0.587, 0.114)));
        let beachNotGrass = 1.0 - smoothstep(0.02, 0.09, beachGreenEx);
        let sandPref = select(
          1.0,
          smoothstep(-0.04, 0.05, color.r - color.g * 0.92) * beachNotGrass,
          wideWetBand,
        );
        let sandAllow = beachNotGrass * (0.12 + 0.88 * sandPref);
        let wetMid = select(
          0.5 * (coastThreshold + wetSandUpper),
          0.32,
          wideWetBand,
        );
        let wetIntertidalFactor =
          smoothstep(wetSandLower, wetMid, beachHydro) *
          (1.0 - smoothstep(wetMid, wetSandUpper, beachHydro));
        let nearWaterBlend = select(
          1.0 - coastCoverage,
          1.0 - smoothstep(0.46, 0.58, beachHydro),
          wideWetBand,
        );
        let wetMask = nearWaterBlend * wetIntertidalFactor * beachSlopeGate * sandAllow * select(1.0, swashDistFade, wideWetBand);
        // Active swash front position in beachHydro space (smaller mask = higher
        // up the beach). Smoothly advances on uprush and drains on backwash.
        let swashFrontMask = clamp(
          select(coastThreshold - 0.02 - 0.06 * waveSwash, 0.40 - 0.18 * waveSwash, wideWetBand),
          0.18,
          0.42,
        );
        let activeSheetMask =
          smoothstep(swashFrontMask - 0.035, swashFrontMask + 0.045, beachHydro) *
          nearWaterBlend *
          beachSlopeGate *
          sandAllow *
          swashDistFade;
        // Zero-SFU 3-octave rotated triangle-Hermite halftoned receding foam web
        // (0.38 / 0.87 / 1.95 m^-1, pure fract/abs/cubic -> 0 SFUs).
        let pSw = input.v_positionMC;
        let tri1A = abs(fract(pSw.x * 0.38 + pSw.y * 0.29 + swashCycle * 0.36) * 2.0 - 1.0);
        let tri1B = abs(fract(-pSw.y * 0.35 + pSw.z * 0.31 - swashCycle * 0.24) * 2.0 - 1.0);
        let oct1 = (1.0 - tri1A * tri1A * (3.0 - 2.0 * tri1A)) * 0.55 + (1.0 - tri1B * tri1B * (3.0 - 2.0 * tri1B)) * 0.45;
        let tri2A = abs(fract(pSw.x * 0.74 - pSw.z * 0.56 + swashCycle * 0.52) * 2.0 - 1.0);
        let tri2B = abs(fract(pSw.y * 0.87 + pSw.x * 0.42 - swashCycle * 0.38) * 2.0 - 1.0);
        let oct2 = (1.0 - tri2A * tri2A * (3.0 - 2.0 * tri2A)) * 0.52 + (1.0 - tri2B * tri2B * (3.0 - 2.0 * tri2B)) * 0.48;
        let tri3 = abs(fract(pSw.x * 1.48 + pSw.y * 1.26 - pSw.z * 1.12 + swashCycle * 0.75) * 2.0 - 1.0);
        let oct3 = 1.0 - tri3 * tri3 * (3.0 - 2.0 * tri3);
        let foamCellLace = smoothstep(0.38, 0.76, oct1 * 0.50 + oct2 * 0.34 + oct3 * 0.16);
        let leadingRimBand =
          smoothstep(swashFrontMask - 0.032, swashFrontMask + 0.008, beachHydro) *
          (1.0 - smoothstep(swashFrontMask + 0.016, swashFrontMask + 0.075, beachHydro));
        let swashLeadingFoam =
          leadingRimBand *
          nearWaterBlend *
          beachSlopeGate *
          sandAllow *
          swashDistFade *
          (0.62 + 0.38 * foamCellLace) *
          clamp(0.60 + 0.58 * waveSwash, 0.0, 1.0) *
          select(0.0, 0.86, wideWetBand);
        let swashVeilFoam =
          activeSheetMask *
          foamCellLace *
          (0.38 + 0.44 * (1.0 - drainT)) *
          select(0.0, 0.54, wideWetBand);
        let uMirror = max(swashCycle - 0.28, 0.0) * 2.4;
        let tauMirrorDecay = 1.0 / (1.0 + uMirror + 0.5 * uMirror * uMirror);
        let uDamp = swashCycle * 0.34;
        let tauDampDecay = 1.0 / (1.0 + uDamp + 0.5 * uDamp * uDamp);
        let mirrorFilmZone =
          clamp(
            activeSheetMask * 0.95 +
              wetMask * smoothstep(wetSandLower + 0.03, coastThreshold - 0.04, beachHydro) * (0.45 + 0.55 * tauMirrorDecay),
            0.0,
            1.0,
          );
        let viewDir = normalize(-input.v_positionEC);
        // Use true terrain slope normal when vertex normals exist, falling back
        // to analytic ellipsoid normal on smooth-ellipsoid globes.
        let beachNormalEC = normalize(
          select(dayNightNormalEC, normalEC, camera.lighting.z > 0.5),
        );
        let wetF1 = 1.0 - clamp(dot(beachNormalEC, viewDir), 0.0, 1.0);
        let wetF2 = wetF1 * wetF1;
        let wetFresnel = 0.02 + 0.98 * (wetF2 * wetF2 * wetF1);
        let wsDot = max(dot(reflect(-sunDir, beachNormalEC), viewDir), 0.0);
        let ws2 = wsDot * wsDot;
        let ws4 = ws2 * ws2;
        let ws8 = ws4 * ws4;
        let ws16 = ws8 * ws8;
        let thinFilmSpec =
          (ws16 * ws16 * ws16) *
          (0.065 + 0.115 * tauMirrorDecay) *
          max(wetMask, mirrorFilmZone);
        let wetSunGate = smoothstep(-0.08, 0.24, dot(beachNormalEC, sunDir));
        let wetSkySheen =
          vec3<f32>(0.38, 0.56, 0.78) *
          wetFresnel *
          (0.56 + 0.44 * tauMirrorDecay) *
          max(wetMask * 0.90, mirrorFilmZone * 1.15) *
          wetSunGate;
        let dampWeight = clamp(
          wetMask * (0.86 + 0.14 * tauDampDecay) + mirrorFilmZone * 0.56,
          0.0,
          1.0,
        );
        color =
          evaluateLeknerDorfWetAlbedo(color, dampWeight) +
          vec3<f32>(1.0, 0.97, 0.90) * thinFilmSpec +
          wetSkySheen;
        var swashFoamTotal = clamp(swashLeadingFoam + swashVeilFoam, 0.0, 0.92);
        if (sweRunupM > 0.0 || sweRollerFoam > 0.0) {
          let sweSwash = evaluateCoastalSweShorelineSwash(
            baseSwashRunup,
            swashTime,
            swashDistFade,
            sweRunupM,
            sweRollerFoam,
            wetMask,
          );
          swashFoamTotal = max(swashFoamTotal, sweSwash.y);
        }
        if (swashFoamTotal > 1.0e-3) {
          let foamLit = vec3<f32>(0.93, 0.96, 0.99) * (0.42 + 0.58 * wetSunGate);
          color = mix(color, foamLit, swashFoamTotal);
        }
        // Emit glossy thin-film mirror roughness (0.045 -> damp 0.42 -> dry 0.90)
        // and terrain beach normal into Slot-1 G-buffer strictly on intertidal
        // wet sand (zero SSR leak onto upper beach or coastal grass).
        let wetSsrCoverage = clamp(
          max(mirrorFilmZone * 0.95, wetMask * (0.42 + 0.52 * tauMirrorDecay)) *
            (1.0 - swashFoamTotal * 0.88),
          0.0,
          1.0,
        );
        let wetSsrGate = smoothstep(0.18, 0.58, wetSsrCoverage) * beachNotGrass;
        if (wetSsrGate > 0.01) {
          let wetTargetRough = mix(0.42, 0.045, clamp(mirrorFilmZone * 0.85 + tauMirrorDecay * 0.35, 0.0, 1.0));
          let mergedCov = max(g_enhancedWaterCoverage, wetSsrGate);
          let priorShare = clamp(g_enhancedWaterCoverage / max(mergedCov, 1.0e-4), 0.0, 1.0);
          g_enhancedWaterRoughness = mix(wetTargetRough, g_enhancedWaterRoughness, priorShare);
          g_enhancedWaterNormalEC = normalize(mix(beachNormalEC, g_enhancedWaterNormalEC, priorShare));
          g_enhancedWaterCoverage = mergedCov;
        }
      }
    }
//>>endif
  }

  // Lighting and shadow receive. The GLSL counterpart is
  // `Shaders/GlobeFS.glsl` around lines 515-524 for lighting; shadows are
  // injected by the WebGL pipeline cache via `ShadowMapShader.js` and are not
  // present in the GlobeFS.glsl source. A change to this block has to land
  // with a matching change there. See SHADER_PAIRS_LOCKSTEP.md.
  //
  // The day/night arm runs WebGL's law verbatim; the coefficients are not
  // reinterpreted here.
  //
  // - WebGL has three mutually exclusive lighting variants gated by
  //   #ifdef:
  //     ENABLE_VERTEX_LIGHTING — diffuse with `u_lambertDiffuseMultiplier`
  //       and `u_vertexShadowDarkness` uniforms; multiplies by
  //       `czm_lightColor`. Used for tile-provider-driven custom
  //       lighting.
  //     ENABLE_DAYNIGHT_SHADING — `clamp(NdotL × 5 + 0.3, 0, 1)`, mixed with
  //       full brightness by the camera-distance `fade` so close-camera tiles
  //       are flat-lit and orbit tiles get full day/night.
  //     (neither) — pass-through, no shading.
  //
  // - WGSL has one runtime gate (`camera.enableLighting > 0.5`) selecting
  //   between the same two arms via `camera.lighting.z` (hasVertexNormals):
  //     lighting.z > 0.5 → `clamp(NdotL × lighting.x + lighting.y, 0, 1)`
  //       (WebGL's ENABLE_VERTEX_LIGHTING formula, mesh normal)
  //     lighting.z ≤ 0.5 → `mix(1.0, computeDayNightDiffuse(dayNightNormalEC,
  //       sunDir), tile.lightingFade)` (WebGL's ENABLE_DAYNIGHT_SHADING
  //       formula, analytic normal, same camera-distance mix)
  //   Then optionally adds `computeTerminatorGlow(dayNightNormalEC, sunDir)`,
  //   the same explicit appearance contribution as GlobeFS.glsl.
  //
  // Both backends run `clamp(NdotL × 5 + 0.3, 0, 1)` on the DAYNIGHT arm,
  // mixed toward 1.0 by the camera-distance fade, and the imagery day/night
  // alpha ramp is the separate `clamp(NdotL × 5, 0, 1)` on both. Both feed the
  // day/night term the analytic geocentric normal recomputed per fragment and
  // the VERTEX_LIGHTING term the interpolated mesh normal. `tile.lightingFade`
  // carries WebGL's camera-distance clamp (GlobeFS.glsl:620-644, :852), packed
  // CPU-side in `WebGPUGlobeSurfaceTileUB.ts` because the WGSL has neither
  // `czm_view` nor `czm_frustumPlanes`; without it the night side stays dark at
  // every altitude.
  //
  // Structural divergences:
  //
  // 1. **Gating mechanism.** GLSL uses three #ifdef variants, WGSL a single
  //    runtime gate. Shape only — the same three outcomes are reachable.
  // 2. **Custom light color.** GLSL multiplies by `czm_lightColor`; WGSL
  //    multiplies by `camera.lightColor.rgb`, packed from
  //    `uniformState.lightColor`. The default white (1,1,1) leaves scenes
  //    without a custom `scene.light` unaffected.
  // 3. **Terminator glow.** Both backends add the same optional warm colour
  //    band at the day/night boundary; WGSL reads its strength at runtime.
  // 4. **Shadow receive.** GLSL carries no shadow code: the WebGL pipeline
  //    cache injects shadow-sampling GLSL through `ShadowMapShader.js` per
  //    pipeline, from the shadow-map config. WGSL inlines three shadow paths
  //    directly —
  //      `globeComputeShadowFactorPointLight` (cube-shadow point light)
  //      `globeComputeShadowFactorCSM` (cascaded shadow maps)
  //      `globeComputeShadowFactor` (single-map default)
  //    gated at the top of `fragmentMain`. The pipeline-cache model forces the
  //    difference: WebGL injects per-config GLSL strings, WebGPU compiles a
  //    fixed shader with runtime gates.
  // 5. **Vertex-normal gating.** WebGL emits ENABLE_VERTEX_LIGHTING instead of
  //    ENABLE_DAYNIGHT_SHADING, so its day/night imagery alpha does not exist
  //    at all on vertex-normal terrain, where WGSL still applies the ramp.
  // 6. **Vertex-lighting customization.** The GLSL ENABLE_VERTEX_LIGHTING path
  //    uses `u_lambertDiffuseMultiplier` and `u_vertexShadowDarkness` for
  //    tile-provider-driven shading. WGSL bridges those through
  //    `camera.lighting.x/y` and gates between the WebGL
  //    ENABLE_VERTEX_LIGHTING formula (a direct `NdotL × mult + darkness`) and
  //    the DAYNIGHT_SHADING analogue via `camera.lighting.z`, the
  //    hasVertexNormals flag from `terrainProvider.hasVertexNormals`.
  //
  // Fragment-local eclipse factors. A camera-anchored factor has already been
  // applied at the uniform source to selected radiance producers: the absolute
  // factor is for an undimmed term, while the relative one divides that camera
  // factor back out before applying this fragment's. The uniform gate is zero
  // in ordinary and non-3D frames, leaving both exact identities.
  var eclipseAbsolute: f32 = 1.0;
  var eclipseRelative: f32 = 1.0;
  if (eclipseUniforms.params.x > 0.5) {
    // Gates 3 and 4 restore only the producers the uniform-source factor
    // dimmed, without paying common-ray, ellipsoid-horizon, overlap or
    // limb-fit arithmetic.
    if (eclipseUniforms.params.x < 2.5) {
      eclipseAbsolute = globe_eclipseFragmentFactor(input.v_positionMC);
    }
    eclipseRelative = eclipseAbsolute * eclipseUniforms.params.y;
  }

  // Procedural night darkening, for the share of the night side no imagery
  // layer covers.
  //
  // `tile.hsbShift.w` carries `globe.nightDarkness`, the floor the fallback
  // aims at. The share the layers actually cover is `nightImageryCoverage`,
  // resolved per fragment while they composited: where a night layer covers the
  // night side completely the term resolves to 1.0, because the night
  // appearance comes from the layer there and darkening it a second time would
  // dim the city lights; where the layer has faded out — past the deepest level
  // its pyramid contains, where one texel spreads across the screen — the full
  // darkness comes back; and in between the two hand over continuously instead
  // of stepping, including across a terrain LOD seam, which a share folded from
  // one tile's texel count could not. GLSL reads the same floor and resolves
  // the same per-fragment share, and derives its `APPLY_NIGHT_DARKNESS` define
  // from the floor alone.
  //
  // Ahead of the lighting branch rather than after it, because every term in
  // that branch is a multiply while the terminator glow it ends with is an ADD:
  // scattered light, which ground albedo must not dim. GlobeFS.glsl puts the
  // twin ahead of its own three lighting arms for the same reason, which leaves
  // the two backends the same product in the same order.
  //
  // No `lightingFade` mix, unlike the day/night diffuse inside the branch.
  // That fade flat-lights the globe near the ground, which is upstream's
  // behaviour for the LIGHTING term and the opposite of what this term exists
  // to do.
  if (tile.hsbShift.w < 1.0) {
    // Written as a mix rather than as `1 + (floor - 1) * (1 - coverage)`
    // because only this form is EXACT at both ends in f32. That one reaches the
    // floor through a subtract and a multiply, and at the shipped 0.15 the round
    // trip lands two units in the last place low - on every fragment no night
    // layer covers, which is every street-altitude frame and every globe that
    // switched the night imagery off. This returns the floor's own bits at zero
    // coverage and exactly 1.0 at full coverage, so the uncovered path is the
    // identity of what the packer sent and the covered path is the identity of
    // the colour underneath it.
    let effectiveNightDarkness = mix(tile.hsbShift.w, 1.0, clamp(nightImageryCoverage, 0.0, 1.0));
    color = color * mix(1.0, effectiveNightDarkness, nightBlend);
  }

//>>ifdef GLOBE_TERRAIN_PBR_SYNTHESIS
  // Pre-lighting ENU terrain PBR synthesis (cliff rock strata, aspect snowline,
  // and raw water-mask wet shoreline) so synthesized albedo receives physical
  // diffuse lighting and shadows before atmospheric/tonemap passes.
  if (tile.terrainPbrControl > 1.0e-4) {
    var pbrWaterMask: f32 = 0.0;
//>>ifdef WATER_TOROIDAL_CLIPMAP
    if (tile.hasRawWaterMask > 0.5 && (tile.flags.x > 0.5 || (toroidalClipmap.clipmapControl.x > 0.75 && tile.flags.w < 0.5))) {
      if (g_toroidalClipValid) {
        pbrWaterMask = g_toroidalClipSample.hydro.r;
      } else {
        pbrWaterMask = sampleToroidalClipmap5Ring(
          toroidalFragmentLonLatRad(input.v_positionMC, geoUV),
        ).hydro.r;
      }
    }
//>>else
    if (tile.hasRawWaterMask > 0.5 && tile.flags.x > 0.5) {
      let wmTS = tile.waterMaskTranslationAndScale;
      let wUv = vec2<f32>(
        geoUV.x * wmTS.z + wmTS.x,
        1.0 - (geoUV.y * wmTS.w + wmTS.y),
      );
      pbrWaterMask = textureSampleLevel(
        waterMaskTexture,
        waterMaskSampler,
        wUv,
        0.0,
      ).r;
    }
//>>endif
    color = globe_applyEnuTerrainPbrSynthesis(
      color,
      input.v_positionMC,
      geoUV,
      normalEC,
      dayNightNormalEC,
      input.v_height,
      input.v_distance,
      pbrWaterMask,
      tile.terrainPbrControl,
    );
  }
//>>endif
//>>ifdef ENHANCED_OCEAN
  var cloudShadowDirectShare = 1.0;
//>>endif
  // Lambert diffuse lighting and shadow receive.
  if (camera.enableLighting > 0.5) {
    // WebGL's two lighting arms read two different normals, as the normal-source
    // block above sets out: ENABLE_VERTEX_LIGHTING is the mesh-normal term and
    // ENABLE_DAYNIGHT_SHADING is the analytic-normal term. Each branch below
    // takes the one its WebGL twin takes — this one the mesh normal, the
    // DAYNIGHT arm the analytic `dayNightNormalEC`, inside
    // `computeDayNightDiffuse`.
    let NdotL = max(dot(normal, sunDir), 0.0);
    var diffuse: f32;
    if (camera.lighting.z > 0.5) {
      // VERTEX_LIGHTING path: terrain has vertex normals.
      // Direct linear ramp using tile-provider-supplied coefficients,
      // matching WebGL GlobeFS.glsl ENABLE_VERTEX_LIGHTING (L559):
      //   diffuse = clamp(NdotL × lambertDiffuseMultiplier
      //                   + vertexShadowDarkness, 0, 1)
      // WebGL has no `fade`/`dayFade` mix in this path (the night-side
      // ambient is `vertexShadowDarkness` itself), so WGSL mirrors that.
      // Shadow is applied to the FINAL color after this block (matching
      // WebGL's `out_FragColor.rgb *= visibility`), NOT folded into the
      // Lambert term — so the lit term here is shadow-free.
      let lambertTerm = NdotL * camera.lighting.x;
      diffuse = clamp(lambertTerm + camera.lighting.y, 0.0, 1.0);
//>>ifdef ENHANCED_OCEAN
      if (camera.cloudShadowControl.x > 0.5) {
        // Use the clamped result so saturated slopes never gain light in shade.
        cloudShadowDirectShare = 1.0 - landFraction * clamp(camera.lighting.y / max(diffuse, 1.0e-6), 0.0, 1.0);
      }
//>>endif
    } else {
      // DAYNIGHT_SHADING arm: terrain has no vertex normals.
      //
      // CLT-B4 (CO-18) — WebGL's law verbatim, GlobeFS.glsl:851-852:
      //   diffuseIntensity = clamp(czm_getLambertDiffuse(L, N) * 5.0 + 0.3, 0, 1);
      //   diffuseIntensity = mix(1.0, diffuseIntensity, fade);
      // It reads the ANALYTIC normal (GlobeFS.glsl:595-597), it is a DIFFERENT
      // expression from the imagery-alpha ramp (`+ 0.3`, not the bare ramp),
      // and it is mixed toward FULL brightness by the camera-distance `fade` —
      // so a close camera renders a flat-lit globe on both backends and only at
      // orbit does the terminator appear in the lighting term.
      //
      // WHAT THIS REPLACED, and what the replacement is worth. The previous
      // expression was `mix(0.025, dayNightNdotL * 0.88 + 0.12, dayFade)`: a
      // second law, driven by the imagery-alpha ramp, with no camera-distance
      // term at all. `probe-daynight-terminator-law.mjs` run 2 (tip
      // `679cbf5173`) measured lane D's night/day luminance ratio at two
      // altitudes; WebGL read 1.000 (3 Mm) and 0.300 (25 Mm), which are EXACTLY
      // this expression's closed form — `mix(1, 0.3, 0) / 1` and `0.3 / 1` —
      // because 3 Mm sits below `lightingFadeOutDistance` (π/2 × Rmin ≈
      // 9.98 Mm ⇒ fade 0) and 25 Mm above `lightingFadeInDistance` (π × Rmin ≈
      // 19.97 Mm ⇒ fade 1). WebGPU read 0.312 / 0.0896 against it.
      //
      // Shadow is applied to the FINAL color below, not folded into this term
      // (matching WebGL's `out_FragColor.rgb *= visibility`).
      let dayNightDiffuse = computeDayNightDiffuse(dayNightNormal, dayNightSunDir);
      diffuse = mix(1.0, dayNightDiffuse, clamp(tile.lightingFade, 0.0, 1.0));
    }
    // `camera.lightColor` mirrors WebGL's `czm_lightColor`
    // automatic uniform. Scene-provided custom light colors (e.g.
    // `scene.light.color = Color.ORANGE`) now propagate to the globe
    // diffuse term on WebGPU, matching GlobeFS.glsl ENABLE_VERTEX_LIGHTING
    // and ENABLE_DAYNIGHT_SHADING which both multiply by `czm_lightColor`.
    // Default is (1,1,1) so non-customized scenes are unchanged.
//>>ifdef ENHANCED_OCEAN
    let effectiveWaterDiffuse = mix(diffuse, max(diffuse, 0.92), enhancedWaterSkyKeep);
    color = color * effectiveWaterDiffuse * camera.lightColor.rgb;
//>>else
    color = color * diffuse * camera.lightColor.rgb;
//>>endif

    // The surface product carries S2 only for active/correction SunLight
    // gates 2/3. Custom-light gates 1/4 keep the absolute surface factor;
    // dividing a factor it never carried would invert the eclipse.
    color = color * select(
      eclipseAbsolute,
      eclipseRelative,
      eclipseUniforms.params.x > 1.5 &&
        eclipseUniforms.params.x < 3.5,
    );

    // The additive terminator glow contains no S2-scaled light quantity. It
    // peaks at N·L ≈ 0 and therefore uses the geocentric analytic normal, not
    // local terrain slope. Zero is the default identity and branches before
    // computeTerminatorGlow's exp(); enabled values use the same law and
    // eclipseAbsolute factor as GlobeFS.glsl.
    let terminatorGlowStrength = max(tile.tileControls.z, 0.0);
    if (terminatorGlowStrength > 0.0) {
      color +=
        computeTerminatorGlow(dayNightNormal, dayNightSunDir) *
        terminatorGlowStrength *
        eclipseAbsolute;
    }
  } else {
    // Raw imagery/ocean surface: S2 never reached it.
    color = color * eclipseAbsolute;
  }

  // Apply the shadow receive
  // ONCE to the final color, independent of `enableLighting`. Mirrors
  // WebGL's `ShadowMapShader.js`: `out_FragColor.rgb *= visibility;` runs
  // outside the lighting branch, so cast shadows darken the surface even
  // when directional lighting is off. `shadowFactor` is 1.0 (no-op) when no
  // shadow mode is active, so lighting-only scenes are unchanged.
  color = color * shadowFactor;

  // Darken lit ground under the procedural clouds by
  // the sun-view beer shadow map. Gated on `cloudShadowControl.x` so the default
  // (globe.cloudCastShadows off) leaves `color` byte-identical (the placeholder is
  // never read). The position operand follows the frame the CPU
  // published: eye-relative `v_positionRTE` in SCENE3D, absolute `v_positionMC`
  // in the planar modes.
  if (camera.cloudShadowControl.x > 0.5) {
    // Height + sunlit hemisphere gate: peaks above the deck and nightside
    // fragments never receive shadows from clouds below or antipodal clouds.
//>>ifdef ENHANCED_OCEAN
    let shadowBottom = camera.translucencyControl.y;
    let shadowTop = camera.translucencyControl.z;
    let shellFraction = (input.v_height - shadowBottom) / max(shadowTop - shadowBottom, 0.001);
    let cloudShadowHeightGate =
      select(
        0.0,
        1.0 - smoothstep(0.0, 1.0, shellFraction),
        shadowTop > shadowBottom,
      ) *
      smoothstep(0.0, 0.08, dot(dayNightNormalEC, sunDir));
//>>else
    let cloudShadowHeightGate =
      (1.0 - smoothstep(1800.0, 5600.0, input.v_height)) *
      smoothstep(0.0, 0.08, dot(dayNightNormalEC, sunDir));
//>>endif
    let rawShadow = sampleCloudGroundShadow(
      cloudShadowPositionOperand(input.v_positionRTE, input.v_positionMC),
    );
    let gatedShadow = mix(1.0, rawShadow, cloudShadowHeightGate);
    let coolTint = mix(vec3<f32>(0.86, 0.91, 1.0), vec3<f32>(1.0), gatedShadow);
//>>ifdef ENHANCED_OCEAN
    // Only the unshaded terrain fraction still needs the terrain receiver so
    // enhanced ocean water never takes a second cloud shadow.
    cloudShadowDirectShare *= 1.0 - shadedWaterCoverage;
    color = color * mix(vec3<f32>(1.0), gatedShadow * coolTint, cloudShadowDirectShare);
//>>else
    color = color * (gatedShadow * coolTint);
//>>endif
  }
//>>ifdef GLOBE_SURFACE_WEATHERING
  {
    let snowCover = clamp(camera.hdrControl.w, 0.0, 1.0);
    let wetness = clamp(camera.cloudShadowCascadeParams.z, 0.0, 1.0);
    if (snowCover > 1.0e-5 || wetness > 1.0e-5) {
      var swWaterMask: f32 = 0.0;
//>>ifdef WATER_TOROIDAL_CLIPMAP
      if (tile.flags.x > 0.5 || (toroidalClipmap.clipmapControl.x > 0.75 && tile.flags.w < 0.5)) {
        if (g_toroidalClipValid) {
          swWaterMask = g_toroidalClipSample.hydro.r;
        } else {
          swWaterMask = sampleToroidalClipmap5Ring(
            toroidalFragmentLonLatRad(input.v_positionMC, geoUV),
          ).hydro.r;
        }
      }
//>>else
      if (tile.flags.x > 0.5) {
        let wmTS = tile.waterMaskTranslationAndScale;
        let wUv = vec2<f32>(
          geoUV.x * wmTS.z + wmTS.x,
          1.0 - (geoUV.y * wmTS.w + wmTS.y),
        );
        swWaterMask = textureSampleLevel(
          waterMaskTexture,
          waterMaskSampler,
          wUv,
          0.0,
        ).r;
      }
//>>endif
      let dryMask = 1.0 - smoothstep(0.35, 0.65, swWaterMask);
      if (dryMask > 1.0e-3) {
        color = globe_applySurfaceWeathering(
          color,
          input.v_positionMC,
          input.v_positionEC,
          normalEC,
          dayNightNormalEC,
          sunDir,
          input.v_height,
          input.v_distance,
          snowCover * dryMask,
          wetness * dryMask,
          geoUV,
        );
      }
    }
  }
//>>endif

  // Ground atmosphere and fog. The GLSL counterpart is
  // `Shaders/GlobeFS.glsl` around lines 512-603; a change to this block has to
  // land with a matching change there. See SHADER_PAIRS_LOCKSTEP.md.
  //
  // Structural divergences, all intentional:
  //
  // 1. **Pipeline gating.** GLSL guards the whole block with
  //    `#if defined(GROUND_ATMOSPHERE) || defined(FOG)`; the per-vertex
  //    vs per-fragment scattering split with `#ifdef
  //    PER_FRAGMENT_GROUND_ATMOSPHERE`; the day/night atmo darkening with
  //    `#if defined(DYNAMIC_ATMOSPHERE_LIGHTING) && (ENABLE_VERTEX_LIGHTING
  //    || ENABLE_DAYNIGHT_SHADING)`. WGSL gates everything at runtime via
  //    UBO scalars (`tile.fogDensity > 0`, `tile.groundAtmosphereControl.x
  //    > 0.5`, `camera.atmosphereParams.w > 1.5`). Both produce identical
  //    output for matching state; the WGSL pays a few extra branches per
  //    fragment that the GLSL avoids at shader-compile time.
  //
  // 2. **Per-vertex vs per-fragment ray-march.** GLSL switches between
  //    `v_atmosphereRayleighColor` / `v_atmosphereMieColor` varyings and
  //    a per-fragment `computeAtmosphereScattering` call based on the
  //    `PER_FRAGMENT_GROUND_ATMOSPHERE` define (set CPU-side when
  //    `cameraDist > nightFadeOutDistance` ≈ 10 Mm). WGSL always goes
  //    per-fragment, through `computeAtmosphereScatteringGround`, because the
  //    per-vertex path produces a mesh-pattern artifact at orbit altitudes:
  //    interpolated optical depths diverge across triangles spanning the limb.
  //    The per-vertex varyings remain in the WGSL vertex shader in case the
  //    close-camera optimization is reintroduced.
  //
  // 3. **LUT integration.** WGSL adds a path that samples a
  //    compute-shader-pre-computed atmosphere LUT when available
  //    (`effects.atmosphereLutControl.x > 0.5`) and falls back to the
  //    inline Rayleigh/Mie analytic when not. GLSL has no equivalent —
  //    always uses the inline analytic. Output is identical when the
  //    LUT is unavailable (placeholder path); when LUT is active the
  //    WGSL output is physically more accurate but WebGL has no way to
  //    match (no compute shaders in WebGL2).
  //
  // 4. **HDR gating.** Both backends skip the inline tonemap under HDR
  //    so the post-process chain can do it. GLSL: `#ifndef HDR`. WGSL:
  //    `tile.groundAtmosphereControl.w > 0.5`. Same semantics, different
  //    gate mechanism.
  //
  // 5. **Exposure constant.** Both backends use exposure = 2.0 for the
  //    `1 - exp(-exposure × finalAtmoColor)` tonemap. GLSL spells this
  //    as `fExposure = 2.0` (global const); WGSL spells it as a local
  //    `let exposure: f32 = 2.0;`. Same value.
  //
  // Fog blending and ground atmosphere.
  // Matches WebGL `czm_fog(distance, color, fogColor)`: mixes color toward
  // fogColor by the fog amount and leaves alpha alone. Upstream does not drop
  // alpha at high fog, and dropping it turns distant terrain transparent,
  // exposing the black skybox behind it whenever the camera tilts toward the
  // horizon — the opposite of what fog should do.
  //
  // When the atmosphere LUT is available — compute is supported and the
  // SkyAtmosphere feature renderer has dispatched the compute pass at least
  // once — sample the inscatter
  // LUT for a physically-accurate fog color that matches the visible
  // sky dome exactly. Otherwise fall back to the inline
  // Rayleigh/Mie approximation — both paths use the same `fogAmount`
  // mix factor so switching between them at runtime doesn't pop.
  let fogDensity = tile.fogDensity;
  let groundAtmosphereEnabled = tile.groundAtmosphereControl.x > 0.5;
  if (frontFacing && (fogDensity > 0.0 || groundAtmosphereEnabled)) {
    // Atmosphere color comes from the shared LUT (Rayleigh + Mie pre-
    // integrated for the current sun direction) or the cheap analytic
    // fallback when ground scattering (`camera.atmosphereParams.w > 0.5`) is
    // disabled. Same sampling logic for both delivery paths so switching
    // between fog and far-from-ground drape at the 800-km threshold is seamless.
    var atmosphereColor: vec3<f32> = vec3<f32>(0.0);
    var atmosphereOpacity: f32 = 0.0;
    if (camera.atmosphereParams.w <= 0.5) {
      if (effects.atmosphereLutControl.x > 0.5) {
        // Reconstruct camera world position from the RTE-encoded camera.
        // A single-precision subtract is enough here, because it feeds into
        // a texture sample, not a transform.
        let cameraWC = camera.encodedCameraHigh + camera.encodedCameraLow;
        // v_positionMC is already the absolute ECEF position used by the
        // ground-atmosphere path below. Adding cameraWC a second time displaces
        // LUT sampling by the camera's ECEF vector and makes fog camera-relative.
        let fragmentWorldPos = input.v_positionMC;
        let lut = sampleAtmosphereFogLut(fragmentWorldPos, cameraWC);
        // Use the LUT's inscatter directly when it returns meaningful
        // magnitude; the placeholder texture produces zero, which falls
        // back cleanly in that case.
        let lutLuminance = max(lut.r, max(lut.g, lut.b));
        if (lutLuminance > 0.001) {
          atmosphereColor = lut.rgb;
          atmosphereOpacity = clamp(1.0 - lut.a, 0.0, 1.0);
        } else {
          atmosphereColor = computeAtmosphereColor(
            input.v_positionEC, normal, sunDir,
          );
        }
      } else {
        atmosphereColor = computeAtmosphereColor(
          input.v_positionEC, normal, sunDir,
        );
      }
    }

    // Ground atmosphere: per-vertex ray-march in `vertexMain` when close to the
    // ground (`fogDensity > 0.0 && camera.sceneMode > 2.5`), matching WebGL
    // `GlobeFS.glsl` when `PER_FRAGMENT_GROUND_ATMOSPHERE` is unset; and
    // per-fragment ray-march at orbit distances (`fogDensity <= 0.0`) so
    // limb-tile triangle interpolation never produces mesh-pattern artifacts.
    var groundAtmoColor: vec3<f32>;
    var groundAtmoOpacity: f32 = atmosphereOpacity;
    var groundAtmoLightDir: vec3<f32> = vec3<f32>(0.0, 0.0, 1.0);
    if (camera.atmosphereParams.w > 0.5) {
      let cameraWC = camera.encodedCameraHigh + camera.encodedCameraLow;
      let positionWC = input.v_positionMC;
      let viewDir = normalize(positionWC - cameraWC);
      // `w > 1.5` → dynamic lighting active (use the resolved sun /
      // scene-light direction); `w == 1.0` → static lighting, fall
      // back to per-fragment `normalize(positionWC)` to match WebGL's
      // `czm_branchFreeTernary(dynamicLighting, …, normalize(positionWC))`
      // at GlobeFS.glsl line 494.
      let dynamicLightingActive = camera.atmosphereParams.w > 1.5;
      let lightDir = select(
        normalize(positionWC),
        camera.atmosphereLightDirectionAndIntensity.xyz,
        dynamicLightingActive,
      );
      groundAtmoLightDir = lightDir;
      if (fogDensity > 0.0 && camera.sceneMode > 2.5) {
        // Ground-level FOG branch: consume per-vertex Nishita scattering from
        // `vertexMain` (matches WebGL GlobeFS.glsl per-vertex path when close
        // to the ground, avoiding ~1M per-fragment 16x4 ray marches per frame).
        groundAtmoColor = computeGroundAtmosphereColor(
          viewDir,
          lightDir,
          input.v_atmosphereRayleighColor,
          input.v_atmosphereMieColor,
        );
        groundAtmoOpacity = input.v_atmosphereOpacity;
      } else {
        // Orbital drape branch (`fogDensity <= 0.0` or non-3D): keep per-
        // fragment ray march so sparse coarse tiles stay artifact-free.
        let perFragScattering = computeAtmosphereScatteringGround(positionWC, lightDir);
        groundAtmoColor = computeGroundAtmosphereColor(
          viewDir,
          lightDir,
          perFragScattering.rayleigh,
          perFragScattering.mie,
        );
        groundAtmoOpacity = perFragScattering.opacity;
      }
    } else {
      groundAtmoColor = atmosphereColor;
    }

    // The air column above the surface shadow is solar radiance too. The
    // Nishita ground-scattering producer already carries the scene-scaled
    // atmosphere intensity, while the analytic fallback and the LUT do not, so
    // the relative or absolute factor is selected at the producer boundary and
    // the geometric opacity is left untouched.
    let atmoCarriesSceneFactor = camera.atmosphereParams.w > 0.5;
    groundAtmoColor = groundAtmoColor * select(
      eclipseAbsolute,
      eclipseRelative,
      atmoCarriesSceneFactor,
    );

    if (fogDensity > 0.0) {
      // FOG branch — close to the ground. Mirrors GlobeFS.glsl lines
      // 519-533: `czm_fog(distance, color, fogColor, scalar)` mixes
      // imagery toward atmosphere color by a distance-driven scalar.
      let fogAmount = computeFog(input.v_distance, fogDensity, tile.fogVisualDensityScalar);
      var fogColor = groundAtmoColor;
      // The night-fog darken factor follows WebGL's gating.
      // WebGL `GlobeFS.glsl` lines 522-526:
      //
      //   #if defined(DYNAMIC_ATMOSPHERE_LIGHTING) &&
      //       (defined(ENABLE_VERTEX_LIGHTING) ||
      //        defined(ENABLE_DAYNIGHT_SHADING))
      //     float darken = clamp(dot(normalize(czm_viewerPositionWC),
      //                              atmosphereLightDirection),
      //                          u_minimumBrightness, 1.0);
      //     fogColor *= darken;
      //   #endif
      //
      // The gate is load-bearing. An ungated
      // `nightFogDimming = mix(0.05, 1.0, dayFade)` with a
      // `max(fogColor * nightFogDimming, fogMinimumBrightness)` floor dims fog
      // to `fogMinimumBrightness` (default 0.03) in scenes with the default
      // `enableLighting = false`, where WebGL leaves fog at full brightness so
      // the dim ground-atmosphere contribution still lets imagery through.
      // That floor tonemaps and gamma-encodes to about 24 sRGB and overwrites
      // every imagery pixel at high fog density, flattening the whole
      // below-horizon area to a uniform (24, 24, 24) grey.
      //
      // `camera.atmosphereParams.w > 1.5` mirrors the WebGL `dynamicLighting`
      // bool, encoded 0 off, 1 static, 2 lit. With dynamic lighting active the
      // multiplier is `clamp(dot(viewerNormalized, lightDir),
      // minimumBrightness, 1.0)`; otherwise the fog color stays at full
      // brightness, matching WebGL's ungated path.
      if (camera.atmosphereParams.w > 1.5) {
        let viewerNormalized = normalize(
          camera.encodedCameraHigh + camera.encodedCameraLow,
        );
        let lightDir = camera.atmosphereLightDirectionAndIntensity.xyz;
        let minBrightness = max(tile.fogMinimumBrightness, 0.0);
        let darken = clamp(dot(viewerNormalized, lightDir), minBrightness, 1.0);
        fogColor = fogColor * darken;
      }
      // HDR-aware tonemap + gamma encode. Mirrors WebGL GlobeFS.glsl
      // `#ifndef HDR` — under HDR the inline tonemap is SKIPPED so the
      // post-process chain can compress the linear-radiance HDR pixels.
      // `tile.groundAtmosphereControl.w` carries the HDR flag.
      if (tile.groundAtmosphereControl.w < 0.5) {
        fogColor = pbrNeutralTonemapAtmosphere(fogColor);
        fogColor = pow(max(fogColor, vec3<f32>(0.0)), vec3<f32>(1.0 / 2.2));
      }
      // The 'bypass-fog' debug mode (27e9) skips the fog
      // mix so the near-ground atmosphere term (the branch below-surface
      // scenes actually take — v_distance is megameters underground, so
      // fogAmount saturates) can be measured in isolation.
      if (!globe_debugBypassActive(27.0e9)) {
        color = mix(color, fogColor, fogAmount);
      }
      // Alpha intentionally untouched — terrain stays opaque through fog.
    } else if (groundAtmosphereEnabled) {
      // Far-from-ground drape — mirrors the WebGL `#else` branch of
      // `#if defined(GROUND_ATMOSPHERE) || defined(FOG)` in GlobeFS.glsl
      // (lines 535-563). FOG is undefined whenever the camera is above
      // Fog.maxHeight (default 800 km), but GROUND_ATMOSPHERE may still
      // be enabled. Without this branch the entire atmospheric drape goes
      // missing at orbital altitudes and only the SkyAtmosphere shell at the
      // limb remains visible.
      //
      //   transmittance = 0.5 + clamp(1 - opacity, 0, 1)  — brightens
      //     the rim where the view ray takes a longer path through the
      //     atmosphere (limb glow). The LUT-sampled opacity is 0 when
      //     compute isn't available, so transmittance defaults to 1.5.
      //   finalAtmosphereColor = imagery + atmosphereColor × transmittance
      //   finalAtmosphereColor = 1 - exp(-exposure × finalAtmosphereColor)
      //     — per-channel Reinhard-ish tonemap, default exposure = 1.
      //   color = mix(imagery, finalAtmosphereColor, fade)
      //     — fade scalar is pre-computed CPU-side; ramps from 0 at the
      //     fog threshold up to 1 at lightingFadeInDistance (~20 Mm).
      let transmittanceModifier: f32 = 0.5;
      // Use the per-vertex opacity from the Nishita march when atmosphere is
      // enabled, falling through to the LUT-sampled opacity, or the 0 default,
      // when it is disabled.
      let opacityForDrape = select(
        atmosphereOpacity,
        clamp(1.0 - groundAtmoOpacity, 0.0, 1.0),
        camera.atmosphereParams.w > 0.5,
      );
      let transmittance = transmittanceModifier + opacityForDrape;
      // The drape math here is WebGL's, unscaled:
      // `color + atmoColor * transmittance`, combined with the `darken` and
      // `sunlitAtmosphereIntensity` mixes from GlobeFS.glsl lines 546-554.
      // There are no empirical correction factors in this branch, because the
      // light direction is corrected at the source instead — see the vertex
      // path and the CPU `atmosphereParams.w` packing. Tracing toward the
      // packed sun direction in both lighting modes over-accumulates radiance,
      // since WebGL under the default DynamicAtmosphereLighting.NONE
      // substitutes `normalize(positionWC)` per vertex: every vertex then sees
      // a straight-up light ray, optical depth stays uniform, and the
      // integrated radiance lands in the 0.3-0.6 range that matches orbital
      // photography. Capping and rescaling the radiance downstream treats the
      // symptom; the ray-march itself is equivalent to
      // `AtmosphereCommon.glsl::computeScattering`.
      var finalAtmosphereColor = color + groundAtmoColor * transmittance;

      // WebGL GlobeFS.glsl lines 546-554 — the day/night atmosphere
      // mix that produces the correct night-side darkening + day-side
      // limb glow gradient. Only applied when dynamic lighting is
      // active (matches the `#if defined(DYNAMIC_ATMOSPHERE_LIGHTING)
      // && (ENABLE_VERTEX_LIGHTING || ENABLE_DAYNIGHT_SHADING)`
      // GLSL guard).
      //
      //   darken = clamp(dot(normalize(positionWC), lightDir), 0, 1)
      //     1 on sun-facing surface → use full imagery + atmo
      //     0 on night side          → use unmodulated atmo (no imagery
      //                                contribution, terrain colors fall
      //                                back to dim Rayleigh glow)
      //   sunlitAtmosphereIntensity = camera-distance fade. At ground
      //     level the lit/unlit mix favors the unmodulated atmo (atmo
      //     is the dominant visual); at orbit it favors the lit
      //     `finalAtmosphereColor`.
      //
      // `tile.nightFadeOutDistance` / `tile.nightFadeInDistance` carry
      // the camera-distance fade ramp (Globe.js defaults:
      // π/2 × Rmin = ~10 Mm, 5π/2 × Rmin = ~50 Mm). Per-fragment
      // `cameraDist` ≈ distance from camera to surface point,
      // computed from the encoded RTE pair. Floor at 0.05 mirrors
      // GlobeFS.glsl line 550 (clamp lower bound).
      if (camera.atmosphereParams.w > 1.5) {
        let cameraWC2 = camera.encodedCameraHigh + camera.encodedCameraLow;
        let positionWC2 = input.v_positionMC;
        let darken = clamp(
          dot(normalize(positionWC2), groundAtmoLightDir),
          0.0,
          1.0,
        );
        let darkenedAtmo = mix(groundAtmoColor, finalAtmosphereColor, darken);
        let cameraDist = length(positionWC2 - cameraWC2);
        let fadeOut = tile.nightFadeOutDistance;
        let fadeIn = tile.nightFadeInDistance;
        let fadeSpan = max(fadeIn - fadeOut, 1.0);
        let sunlitIntensity = clamp(
          (cameraDist - fadeOut) / fadeSpan,
          0.05,
          1.0,
        );
        finalAtmosphereColor = mix(darkenedAtmo, finalAtmosphereColor, sunlitIntensity);
      }
      // HDR-aware output. Mirrors WebGL GlobeFS.glsl `#ifndef HDR` —
      // under HDR the inline exp tonemap is SKIPPED so the post-process
      // chain can do the compression on linear-radiance HDR pixels.
      // Without this gate, demos that enable HDR (`Atmosphere.html` sets
      // `scene.highDynamicRange = true`) collapse to a uniform tan
      // because the inline `1 - exp(-2 × x)` saturates every channel
      // before the post-process tonemap gets a chance.
      //
      // `tile.groundAtmosphereControl.w` carries the HDR flag CPU-side
      // (Scene mirrors `scene._hdr` onto `frameState.useHDR`). When
      // off, exposure = 2.0 matches the WebGL Reinhard constant from
      // GlobeFS.glsl line 302; when on, the post-process receives the
      // raw linear-HDR color and let it tonemap downstream.
      var draped: vec3<f32>;
      if (tile.groundAtmosphereControl.w > 0.5) {
        let satW = vec3<f32>(0.2125, 0.7154, 0.0721);
        let satIntensity = vec3<f32>(dot(finalAtmosphereColor, satW));
        draped = mix(satIntensity, finalAtmosphereColor, 1.6);
      } else {
        let exposure: f32 = 2.0;
        draped = vec3<f32>(1.0) - exp(-exposure * finalAtmosphereColor);
      }
      let fadeAmount = tile.groundAtmosphereControl.y;
      // Visualize per-vertex v_atmosphereRayleighColor via [13.5e9, 14.5e9].
      if (tile.time > 13.5e9 && tile.time < 14.5e9) {
        return makeFragOutput(vec4<f32>(input.v_atmosphereRayleighColor, 1.0), normalEC);
      }
      // Visualize per-vertex v_atmosphereMieColor via [14.5e9, 15.5e9].
      if (tile.time > 14.5e9 && tile.time < 15.5e9) {
        return makeFragOutput(vec4<f32>(input.v_atmosphereMieColor, 1.0), normalEC);
      }
      // Visualize viewDir via [15.5e9, 16.5e9]. Maps from [-1,1] to [0,1].
      if (tile.time > 15.5e9 && tile.time < 16.5e9) {
        let cameraWC2 = camera.encodedCameraHigh + camera.encodedCameraLow;
        let positionWC2 = input.v_positionMC;
        let viewDir2 = normalize(positionWC2 - cameraWC2);
        return makeFragOutput(vec4<f32>(viewDir2 * 0.5 + 0.5, 1.0), normalEC);
      }
      // Debug: visualize fadeAmount as grayscale via [9.5e9, 10.5e9].
      // If fadeAmount = 1 (white), the imagery is fully replaced by drape.
      if (tile.time > 9.5e9 && tile.time < 10.5e9) {
        return makeFragOutput(vec4<f32>(fadeAmount, fadeAmount, fadeAmount, 1.0), normalEC);
      }
      // Debug: visualize draped color via [10.5e9, 11.5e9].
      if (tile.time > 10.5e9 && tile.time < 11.5e9) {
        return makeFragOutput(vec4<f32>(draped, 1.0), normalEC);
      }
      // Debug: visualize groundAtmoColor only via [11.5e9, 12.5e9].
      if (tile.time > 11.5e9 && tile.time < 12.5e9) {
        return makeFragOutput(vec4<f32>(groundAtmoColor, 1.0), normalEC);
      }
      // Debug: visualize transmittance via [12.5e9, 13.5e9].
      if (tile.time > 12.5e9 && tile.time < 13.5e9) {
        return makeFragOutput(vec4<f32>(transmittance / 5.0, transmittance / 5.0, transmittance / 5.0, 1.0), normalEC);
      }
      // The 'bypass-drape' debug mode (24e9) skips the
      // far-from-ground ground-atmosphere drape replacement so the drape /
      // limb-width term can be measured in isolation.
      if (!globe_debugBypassActive(24.0e9)) {
        color = mix(color, draped, fadeAmount);
      }
    }
  }
//>>ifdef GLOBE_SURFACE_WEATHERING
  {
    let rainbowStrength = clamp(camera.cloudShadowCascadeParams.w, 0.0, 1.0);
    if (rainbowStrength > 1.0e-5) {
      color = globe_applyAiryRainbow(
        color,
        input.v_positionEC,
        dayNightNormalEC,
        sunDir,
        input.v_distance,
        rainbowStrength,
      );
    }
  }
//>>endif

  // Underground tint blend.
  // Mirrors GlobeFS.glsl lines 735-744 (`#ifdef UNDERGROUND_COLOR`): when
  // the camera can see under the surface and the fragment is back-facing
  // (the inside of the globe), alpha-blend `undergroundColor` over the
  // shaded terrain color, with the blend alpha ramped by the fragment's
  // distance beyond the camera's height above the ellipsoid
  // (`undergroundColorAlphaByDistance` NearFarScalar). The show flag
  // (`undergroundControl.x`) is computed CPU-side with the exact WebGL
  // `showUndergroundColor` condition, so above-ground / default renders
  // never enter this branch (byte-identical off path).
  // The 'bypass-underground' debug mode (22e9) skips the
  // underground tint blend so its residual share can be measured.
  if (camera.undergroundControl.x > 0.5 && !frontFacing &&
      !globe_debugBypassActive(22.0e9)) {
    // WebGL: distanceFromEllipsoid = max(czm_eyeHeight, 0.0) — packed
    // pre-clamped in undergroundControl.y.
    let distanceFromEllipsoid = camera.undergroundControl.y;
    let undergroundDistance = max(input.v_distance - distanceFromEllipsoid, 0.0);
    let blendAmount = globe_interpolateByDistance(
      camera.undergroundColorAlphaByDistance,
      undergroundDistance,
    );
    let undergroundColor = vec4<f32>(
      camera.undergroundColor.rgb,
      camera.undergroundColor.a * blendAmount,
    );
    // czm_alphaBlend(source, dest) = source×vec4(source.aaa, 1) + dest×(1 − source.a)
    let blended = undergroundColor * vec4<f32>(
      undergroundColor.a, undergroundColor.a, undergroundColor.a, 1.0,
    ) + vec4<f32>(color, alpha) * (1.0 - undergroundColor.a);
    color = blended.rgb;
    alpha = blended.a;
  }

  // Draped clamped vector polygons, then polylines.
  // Mirrors GlobeFS.glsl's `#ifdef HAS_VECTOR_LAYER` block, which composites
  // `vectorPolygonRender` and then `vectorPolylineRender` over the shaded
  // terrain, AFTER the underground tint and BEFORE the translucency alpha
  // ramp — the ordering matters twice over. Between the two families it is
  // what puts a road's stroke ON TOP of the area fill it crosses rather than
  // under it; against the globe it is because a draped vector over a
  // translucent globe must fade with the globe rather than punch through it.
  // Unconditional calls: each early-outs on its own zero grid-width header
  // word (the placeholder buffer's, or a tile carrying only the other family),
  // so the no-vector-data path costs one u32 load each.
  let vectorPolygonComposited = vectorPolygonRender(
    input.v_textureCoordinates.xy,
    vec4<f32>(color, alpha),
  );
  let vectorComposited = vectorPolylineRender(
    input.v_textureCoordinates.xy,
    vectorUV_dx,
    vectorUV_dy,
    vectorPolygonComposited,
  );
  color = vectorComposited.rgb;
  alpha = vectorComposited.a;

  // Per-fragment translucent-globe alpha.
  // Mirrors GlobeFS.glsl lines 746-751 (`#ifdef TRANSLUCENT`): inside the
  // translucency rectangle, scale the fragment's alpha by the front- or
  // back-face NearFarScalar ramp (`interpolateByDistance`) evaluated at the
  // fragment's eye distance. The translucent multi-pass pipelines — depth-only
  // pre-pass, translucent back-face, translucent front-face — supply the alpha
  // blend state; this alpha value is what makes the blend actually
  // translucent. The gate stays closed (control.x = 0) unless
  // `globeTranslucencyState.translucent`, leaving the default render unchanged.
  // The 'bypass-translucency' debug mode (23e9) skips the
  // per-fragment translucency alpha ramp so its residual share can be
  // measured (the multi-pass blend pipelines still run; only the FS alpha
  // multiply is bypassed).
  if (camera.translucencyControl.x > 0.5 &&
      !globe_debugBypassActive(23.0e9)) {
    let tRect = tile.localizedTranslucencyRectangle;
    if (geoUV.x > tRect.x && geoUV.x < tRect.z &&
        geoUV.y > tRect.y && geoUV.y < tRect.w) {
      var alphaByDistance = camera.translucencyBackAlphaByDistance;
      if (frontFacing) {
        alphaByDistance = camera.translucencyFrontAlphaByDistance;
      }
      alpha = alpha * globe_interpolateByDistance(alphaByDistance, input.v_distance);
    }
  }

  // Storm lightning ground bounce. `translucencyControl.w` carries the flash
  // intensity and is 0.0 when no storm is flashing, so the block is skipped.
  if (camera.translucencyControl.w > 0.001) {
    let stormFlash = camera.translucencyControl.w * exp(-input.v_distance * 1.6e-5);
    color = color + vec3<f32>(0.22, 0.28, 0.46) * stormFlash * (0.35 + color * 1.15);
  }

  // Globe hue, saturation and brightness shift. Matches the
  // WebGL GlobeFS.glsl `u_hsbShift` application. Applied AFTER fog so
  // the user's tonal grading touches both imagery and atmospheric
  // haze — same behavior as the reference WebGL path.
  let hsbShift = tile.hsbShift.xyz;
  if (abs(hsbShift.x) > 0.001 || abs(hsbShift.y) > 0.001 || abs(hsbShift.z) > 0.001) {
    var hsb = globe_rgbToHsb(color);
    hsb.x = fract(hsb.x + hsbShift.x);
    hsb.y = clamp(hsb.y + hsbShift.y, 0.0, 1.0);
    hsb.z = clamp(hsb.z + hsbShift.z, 0.0, 1.0);
    color = globe_hsbToRgb(hsb);
  }

  // End-of-fragment force-bright debug. Trigger via
  // [18.5e9, 19.5e9]. Forces output to (1,0,0,1) regardless of any
  // prior shading. If the displayed canvas pixel is dim red instead of
  // bright red, something between FS output and display is dimming
  // (canvas format, color space, post-process). If bright red, the
  // dimming is in the fragment shading path.
  if (tile.time > 18.5e9 && tile.time < 19.5e9) {
    return makeFragOutput(vec4<f32>(1.0, 0.0, 0.0, 1.0), normalEC);
  }
  // Water-effect-trigger debug. Trigger via [19.5e9, 20.5e9].
  // Renders ocean fragments RED, land fragments GREEN. Verifies the
  // `flags.x` gate is correctly identifying water against land tiles.
  if (tile.time > 19.5e9 && tile.time < 20.5e9) {
//>>ifdef WATER_TOROIDAL_CLIPMAP
      if (tile.flags.x > 0.5 || (toroidalClipmap.clipmapControl.x > 0.75 && tile.flags.w < 0.5)) {
        let waterMask = sampleToroidalClipmap5Ring(
          toroidalFragmentLonLatRad(input.v_positionMC, geoUV),
        ).hydro.r;
//>>else
      if (tile.flags.x > 0.5) {
        let wmTS = tile.waterMaskTranslationAndScale;
        let waterUVUnflipped = geoUV * wmTS.zw + wmTS.xy;
        let waterUV = vec2<f32>(waterUVUnflipped.x, 1.0 - waterUVUnflipped.y);
        let waterMask = textureSampleLevel(
        waterMaskTexture, waterMaskSampler, waterUV, 0.0,
      ).r;
//>>endif
      if (waterMask > 0.01) {
        return makeFragOutput(vec4<f32>(1.0, 0.0, 0.0, 1.0), normalEC); // red = water + reflective ocean enabled
      }
      return makeFragOutput(vec4<f32>(0.5, 0.5, 0.0, 1.0), normalEC); // yellow = tile has water mask but fragment is land
    }
    return makeFragOutput(vec4<f32>(0.0, 1.0, 0.0, 1.0), normalEC); // green = no reflective ocean for this tile
  }

  // On terrain without vertex normals (camera.lighting.z <= 0.5), input.v_normalEC
  // decodes octDecode(0.0) = (0, 0, -1) (Earth's South Pole) in view space. Use
  // the analytic ellipsoid eye-space normal (dayNightNormalEC) for the G-buffer
  // so SSR and deferred passes receive true upward terrain/water normals.
  let gbufBaseNormalEC = select(dayNightNormalEC, normalEC, camera.lighting.z > 0.5);
  return makeFragOutput(vec4<f32>(color, alpha), gbufBaseNormalEC);
}

// RGB and HSB conversion helpers for the hue/saturation/brightness
// globe-level tonal shift. Module-scoped and prefixed `globe_` so they
// don't collide with the rgbToHsb/hsbToRgb pair in SkyAtmosphere.wgsl
// (WGSL doesn't have namespaces — the globe + sky shaders can end up
// in the same module graph via shared pipelines).
fn globe_rgbToHsb(c: vec3<f32>) -> vec3<f32> {
  let maxC = max(c.r, max(c.g, c.b));
  let minC = min(c.r, min(c.g, c.b));
  let delta = maxC - minC;
  var h: f32 = 0.0;
  var s: f32 = 0.0;
  let b = maxC;
  if (delta > 0.001) {
    s = delta / maxC;
    if (c.r >= maxC) { h = (c.g - c.b) / delta; }
    else if (c.g >= maxC) { h = 2.0 + (c.b - c.r) / delta; }
    else { h = 4.0 + (c.r - c.g) / delta; }
    h = h / 6.0;
    if (h < 0.0) { h += 1.0; }
  }
  return vec3<f32>(h, s, b);
}

fn globe_hsbToRgb(hsb: vec3<f32>) -> vec3<f32> {
  let h = fract(hsb.x) * 6.0;
  let s = clamp(hsb.y, 0.0, 1.0);
  let b = clamp(hsb.z, 0.0, 1.0);
  let i = floor(h);
  let f = h - i;
  let p = b * (1.0 - s);
  let q = b * (1.0 - s * f);
  let t = b * (1.0 - s * (1.0 - f));
  let ii = i32(i) % 6;
  if (ii == 0) { return vec3<f32>(b, t, p); }
  if (ii == 1) { return vec3<f32>(q, b, p); }
  if (ii == 2) { return vec3<f32>(p, b, t); }
  if (ii == 3) { return vec3<f32>(p, q, b); }
  if (ii == 4) { return vec3<f32>(t, p, b); }
  return vec3<f32>(b, p, q);
}
//>>ifdef GLOBE_TERRAIN_PBR_SYNTHESIS
fn globe_hash21EnuPbr(p: vec2<f32>) -> f32 {
  var p3 = fract(vec3<f32>(p.x, p.y, p.x) * 0.1031);
  p3 += dot(p3, p3.yzx + vec3<f32>(33.33));
  return fract((p3.x + p3.y) * p3.z);
}

fn globe_valueNoise2EnuPbr(uv: vec2<f32>) -> f32 {
  let i = floor(uv);
  let f = fract(uv);
  let u = f * f * (vec2<f32>(3.0) - 2.0 * f);
  let a = globe_hash21EnuPbr(i);
  let b = globe_hash21EnuPbr(i + vec2<f32>(1.0, 0.0));
  let c = globe_hash21EnuPbr(i + vec2<f32>(0.0, 1.0));
  let d = globe_hash21EnuPbr(i + vec2<f32>(1.0, 1.0));
  return mix(mix(a, b, u.x), mix(c, d, u.x), u.y);
}

fn globe_applyEnuTerrainPbrSynthesis(
  baseColor: vec3<f32>,
  posMC: vec3<f32>,
  geoUV: vec2<f32>,
  surfNormalEC: vec3<f32>,
  geodeticUpEC: vec3<f32>,
  heightM: f32,
  distM: f32,
  waterMask: f32,
  cliffStrength: f32,
) -> vec3<f32> {
  var c = baseColor;
  let nEC = surfNormalEC * inverseSqrt(max(dot(surfNormalEC, surfNormalEC), 1.0e-8));
  let upEC = geodeticUpEC * inverseSqrt(max(dot(geodeticUpEC, geodeticUpEC), 1.0e-8));
  let upDotN = clamp(dot(nEC, upEC), 0.0, 1.0);
  // Orthonormal ENU frame derived in model space with polar pinch fade.
  let upMC = normalize(posMC);
  let polarSafeFade = 1.0 - smoothstep(0.90, 0.98, abs(upMC.z));
  let northRefMC = select(vec3<f32>(0.0, 0.0, 1.0), vec3<f32>(0.0, 1.0, 0.0), abs(upMC.z) > 0.92);
  let eastMC = normalize(cross(northRefMC, upMC));
  let northMC = normalize(cross(upMC, eastMC));
  let mv = mat3x3<f32>(
    camera.modifiedModelView[0].xyz,
    camera.modifiedModelView[1].xyz,
    camera.modifiedModelView[2].xyz,
  );
  let northEC = normalize(mv * northMC);
  let detailFade = 1.0 - smoothstep(8000.0, 85000.0, distM);
  let enuSpan = max(tile.oceanWavePhaseB.zw, vec2<f32>(1.0e-7));
  let rtcEnuUv =
    tile.terrainEnuPhase + geoUV * enuSpan * vec2<f32>(200000.0, 100000.0);

  // Slope-driven biplanar cliff rock strata in tile-RTC ENU + elevation space.
  let cliffSlope = (1.0 - smoothstep(0.42, 0.80, upDotN)) * clamp(cliffStrength, 0.0, 1.0);
  if (cliffSlope > 1.0e-4 && detailFade > 1.0e-3) {
    let coarseRock = globe_valueNoise2EnuPbr(rtcEnuUv * 8.0);
    let fineStrata = sin(heightM * 0.34 + coarseRock * 3.8 + rtcEnuUv.x * 2.0) * 0.5 + 0.5;
    let rockTone = mix(vec3<f32>(0.18, 0.16, 0.15), vec3<f32>(0.34, 0.31, 0.28), fineStrata);
    c = mix(c, rockTone, cliffSlope * detailFade * 0.72);
  }

  // Elevation + pole-facing aspect snowline onset (NH north, SH south).
  let hemiSign = select(-1.0, 1.0, posMC.z >= 0.0);
  let poleAspect = dot(nEC - upEC, northEC * hemiSign) * polarSafeFade;
  let snowlineBaseM = select(2150.0, camera.lightColor.w, camera.lightColor.w > 1.0);
  let snowOnset = smoothstep(snowlineBaseM, snowlineBaseM + 800.0, heightM + poleAspect * 240.0);
  let snowHold = smoothstep(0.50, 0.78, upDotN);
  let snowAmount = snowOnset * snowHold * clamp(cliffStrength * 1.1, 0.0, 1.0);
  if (snowAmount > 1.0e-4) {
    c = mix(c, vec3<f32>(0.88, 0.92, 0.96), snowAmount * 0.82);
  }

  // Coastline raw water-mask SDF wet-shoreline darkening.
  let wetShoreWidth = max(select(0.18, camera.logDepth.w, camera.logDepth.w > 1.0e-4), 1.0e-3);
  let shoreBand =
    select(0.0, clamp(1.0 - abs(waterMask - 0.30) / wetShoreWidth, 0.0, 1.0), tile.hasRawWaterMask > 0.5 && waterMask > 0.02 && waterMask < 0.55);
  if (shoreBand > 1.0e-4) {
    c = c * (1.0 - 0.38 * shoreBand);
  }
  return c;
}
//>>endif
//>>ifdef GLOBE_SURFACE_WEATHERING
// Pure-ALU (zero transcendental SFU) Mikkelsen weight^7 hex-tiling, snow
// accumulation with cliff rejection, Lekner-Dorf (1988) porous rain wetness
// plus puddle Fresnel and cliff runnels, and cosine-space Airy primary/secondary
// rainbow dispersion. References: Mikkelsen JCGT 2022, HuberyLL/ponlai (MIT),
// and Rolandjg/fableflight (MIT).
fn globe_hash21Alu(p: vec2<f32>) -> f32 {
  var p3 = fract(vec3<f32>(p.x, p.y, p.x) * 0.1031);
  p3 += dot(p3, p3.yzx + vec3<f32>(33.33));
  return fract((p3.x + p3.y) * p3.z);
}

fn globe_hexVertexGrain(cell: vec2<f32>, localUv: vec2<f32>) -> f32 {
  let h0 = globe_hash21Alu(cell);
  let h1 = globe_hash21Alu(cell + vec2<f32>(17.3, 41.7));
  let rotCos = h0 * 2.0 - 1.0;
  let rotSin = (h1 * 2.0 - 1.0) * 0.85;
  let uvR = vec2<f32>(
    localUv.x * rotCos - localUv.y * rotSin,
    localUv.x * rotSin + localUv.y * rotCos,
  ) + vec2<f32>(h0 * 13.7, h1 * 29.1);
  let f = fract(uvR * 3.5);
  let u = f * f * (vec2<f32>(3.0) - 2.0 * f);
  let c00 = globe_hash21Alu(floor(uvR * 3.5));
  let c10 = globe_hash21Alu(floor(uvR * 3.5) + vec2<f32>(1.0, 0.0));
  let c01 = globe_hash21Alu(floor(uvR * 3.5) + vec2<f32>(0.0, 1.0));
  let c11 = globe_hash21Alu(floor(uvR * 3.5) + vec2<f32>(1.0, 1.0));
  return mix(mix(c00, c10, u.x), mix(c01, c11, u.x), u.y);
}

fn globe_hexTilingMicroGrain(uv: vec2<f32>) -> f32 {
  let skew = vec2<f32>(uv.x + uv.y * 0.57735027, uv.y * 1.15470054);
  let iSkew = floor(skew);
  let fSkew = skew - iSkew;
  let upper = fSkew.x + fSkew.y > 1.0;
  let v0 = select(iSkew, iSkew + vec2<f32>(1.0, 0.0), upper);
  let v1 = select(iSkew + vec2<f32>(1.0, 0.0), iSkew + vec2<f32>(0.0, 1.0), upper);
  let v2 = select(iSkew + vec2<f32>(0.0, 1.0), iSkew + vec2<f32>(1.0, 1.0), upper);
  let b0 = max(select(1.0 - fSkew.x - fSkew.y, 1.0 - fSkew.y, upper), 0.0);
  let b1 = max(select(fSkew.x, 1.0 - fSkew.x, upper), 0.0);
  let b2 = max(select(fSkew.y, fSkew.x + fSkew.y - 1.0, upper), 0.0);
  let b0_2 = b0 * b0; let w0Raw = b0_2 * b0_2 * b0_2 * b0;
  let b1_2 = b1 * b1; let w1Raw = b1_2 * b1_2 * b1_2 * b1;
  let b2_2 = b2 * b2; let w2Raw = b2_2 * b2_2 * b2_2 * b2;
  let invSum = 1.0 / max(w0Raw + w1Raw + w2Raw, 1.0e-8);
  let w0 = w0Raw * invSum;
  let w1 = w1Raw * invSum;
  let w2 = w2Raw * invSum;
  var accum = 0.0;
  if (w0 > 0.002) { accum += w0 * globe_hexVertexGrain(v0, uv); }
  if (w1 > 0.002) { accum += w1 * globe_hexVertexGrain(v1, uv); }
  if (w2 > 0.002) { accum += w2 * globe_hexVertexGrain(v2, uv); }
  return accum;
}

fn globe_applySurfaceWeathering(
  baseColor: vec3<f32>,
  posMC: vec3<f32>,
  posEC: vec3<f32>,
  surfNormalEC: vec3<f32>,
  geodeticUpEC: vec3<f32>,
  sunDirEC: vec3<f32>,
  heightM: f32,
  distM: f32,
  snowCover: f32,
  wetness: f32,
  geoUV: vec2<f32>,
) -> vec3<f32> {
  var c = baseColor;
  let nLenInv = inverseSqrt(max(dot(surfNormalEC, surfNormalEC), 1.0e-8));
  let nEC = surfNormalEC * nLenInv;
  let upLenInv = inverseSqrt(max(dot(geodeticUpEC, geodeticUpEC), 1.0e-8));
  let upEC = geodeticUpEC * upLenInv;
  let upDotN = clamp(dot(nEC, upEC), 0.0, 1.0);
  let viewInv = inverseSqrt(max(dot(posEC, posEC), 1.0e-6));
  let toEyeEC = -posEC * viewInv;
  // Tangent hex coordinates in ~20 m tile-RTC ENU cells using f64-wrapped origin phase.
  let enuSpan = tile.oceanWavePhaseB.zw;
  var hexUv: vec2<f32>;
  if (enuSpan.x > 0.0 && enuSpan.y > 0.0) {
    hexUv = (tile.terrainEnuPhase + geoUV * enuSpan * vec2<f32>(200000.0, 100000.0)) * 10.0;
  } else {
    let refAxis = select(vec3<f32>(0.0, 0.0, 1.0), vec3<f32>(1.0, 0.0, 0.0), abs(posMC.z) > 5.5e6);
    let eastRaw = cross(refAxis, posMC);
    let eastMC = eastRaw * inverseSqrt(max(dot(eastRaw, eastRaw), 1.0e-6));
    let northRaw = cross(posMC, eastMC);
    let northMC = northRaw * inverseSqrt(max(dot(northRaw, northRaw), 1.0e-6));
    hexUv = vec2<f32>(dot(posMC, eastMC), dot(posMC, northMC)) * 0.055;
  }
  let detailFade = 1.0 - smoothstep(4500.0, 45000.0, distM);
  let hexGrain = mix(0.5, globe_hexTilingMicroGrain(hexUv), detailFade);

  // 1. Lekner & Dorf (1988) porous rain wetness + puddles + cliff runnels
  if (wetness > 1.0e-5) {
    let baseLuma = dot(c, vec3<f32>(0.2126, 0.7152, 0.0722));
    let porousScale = mix(1.0, 0.44 + 0.36 * clamp(baseLuma, 0.0, 1.0), wetness);
    let puddleSlope = smoothstep(0.86, 0.98, upDotN);
    let puddleMask = wetness * puddleSlope * smoothstep(0.38, 0.72, hexGrain);
    c = c * porousScale * (1.0 - 0.18 * puddleMask);

    let cliffSlope = (1.0 - smoothstep(0.45, 0.78, upDotN)) * detailFade;
    if (cliffSlope > 1.0e-3) {
      let runnelPhase = fract(hexUv.x * 6.5 + hexGrain * 1.4);
      let rTri = abs(runnelPhase * 2.0 - 1.0);
      let streak = (1.0 - rTri * rTri * (3.0 - 2.0 * rTri));
      let flowPhase = fract(heightM * 0.18 - tile.oceanWavePhaseA.x * 0.22 + hexGrain);
      let fTri = abs(flowPhase * 2.0 - 1.0);
      let pulse = 0.55 + 0.45 * (1.0 - fTri * fTri * (3.0 - 2.0 * fTri));
      let runnelMask = wetness * cliffSlope * streak * pulse;
      c = c * (1.0 - 0.14 * runnelMask) + vec3<f32>(0.035, 0.042, 0.050) * runnelMask;
    }

    let wetNormal = mix(nEC, upEC, puddleMask * 0.85);
    let wnNorm = wetNormal * inverseSqrt(max(dot(wetNormal, wetNormal), 1.0e-6));
    let nDotV = clamp(dot(wnNorm, toEyeEC), 0.0, 1.0);
    let omv = 1.0 - nDotV;
    let omv2 = omv * omv;
    let fresnel = 0.02 + 0.98 * (omv2 * omv2 * omv);
    let hRaw = sunDirEC + toEyeEC;
    let hVec = hRaw * inverseSqrt(max(dot(hRaw, hRaw), 1.0e-6));
    let nDotH = clamp(dot(wnNorm, hVec), 0.0, 1.0);
    let h2 = nDotH * nDotH; let h4 = h2 * h2; let h16 = h4 * h4; let h64 = h16 * h16;
    let sunUp = clamp(dot(upEC, sunDirEC) * 3.0 + 0.15, 0.0, 1.0);
    let skySheen = vec3<f32>(0.52, 0.64, 0.78) * (0.18 + 0.45 * sunUp);
    // Pure-ALU RainCollision concentric splash rings on sky-exposed flat surfaces
    let rainExpGate = wetness * smoothstep(0.84, 0.96, upDotN) * detailFade;
    var splashRing = 0.0;
    if (rainExpGate > 1.0e-3) {
      let rcUv = hexUv * 38.0;
      let rcCell = floor(rcUv);
      let rcFrac = rcUv - rcCell - vec2<f32>(0.5);
      let rcSeed = globe_hash21Alu(rcCell);
      let rcCyc = fract(tile.oceanWavePhaseA.x * 1.45 + rcSeed);
      let rcDistSq = dot(rcFrac, rcFrac);
      let rcRad = 0.08 + 0.42 * rcCyc;
      let rcBand = clamp(1.0 - abs(rcDistSq - rcRad * rcRad) * 28.0, 0.0, 1.0);
      splashRing = rcBand * (1.0 - rcCyc) * step(0.45, rcSeed) * rainExpGate;
    }
    c = mix(c, skySheen, fresnel * (0.25 * wetness + 0.65 * puddleMask)) +
      vec3<f32>(1.0, 0.96, 0.90) * ((h64 * (0.12 * wetness + 0.55 * puddleMask) + splashRing * 0.22) * sunUp);
  }

  // 2. Snow accumulation with steep-cliff rejection, 0.25m track relief, & crystal glints
  if (snowCover > 1.0e-5) {
    let slopeHold = smoothstep(0.46, 0.78, upDotN);
    let altBoost = smoothstep(-50.0, 1400.0, heightM) * 0.22;
    let driftThreshold = clamp(1.0 - (snowCover + altBoost) * slopeHold, 0.0, 1.0);
    let snowMask = smoothstep(
      max(driftThreshold - 0.18, 0.0),
      min(driftThreshold + 0.14, 1.0),
      0.22 + 0.78 * hexGrain,
    ) * slopeHold * clamp(snowCover * 1.35, 0.0, 1.0);
    if (snowMask > 1.0e-4) {
      let nDotL = clamp(dot(nEC, sunDirEC), 0.0, 1.0);
      let snowShade = mix(
        vec3<f32>(0.60, 0.68, 0.80),
        vec3<f32>(0.92, 0.95, 0.98),
        clamp(0.25 + 0.75 * nDotL, 0.0, 1.0),
      );
      let sparkleHash = globe_hash21Alu(floor(hexUv * 28.0));
      let hRaw = sunDirEC + toEyeEC;
      let hVec = hRaw * inverseSqrt(max(dot(hRaw, hRaw), 1.0e-6));
      let nDotH = clamp(dot(nEC, hVec), 0.0, 1.0);
      let s2 = nDotH * nDotH; let s8 = s2 * s2 * s2 * s2; let s32 = s8 * s8 * s8 * s8;
      let sparkle = smoothstep(0.86, 0.99, sparkleHash) * s32 * detailFade * nDotL * 0.65;
      c = mix(c, snowShade + vec3<f32>(sparkle), snowMask);
    }
  }
  return c;
}

fn globe_padeLobe(mu: f32, center: f32, invWidth: f32) -> f32 {
  let d = (mu - center) * invWidth;
  let d2 = d * d;
  return 1.0 / (1.0 + d2 + 0.5 * d2 * d2);
}

fn globe_applyAiryRainbow(
  baseColor: vec3<f32>,
  posEC: vec3<f32>,
  geodeticUpEC: vec3<f32>,
  sunDirEC: vec3<f32>,
  distM: f32,
  rainbowStrength: f32,
) -> vec3<f32> {
  let rayInv = inverseSqrt(max(dot(posEC, posEC), 1.0e-6));
  let rayDirEC = posEC * rayInv;
  let sunInv = inverseSqrt(max(dot(sunDirEC, sunDirEC), 1.0e-6));
  let sDir = sunDirEC * sunInv;
  let upInv = inverseSqrt(max(dot(geodeticUpEC, geodeticUpEC), 1.0e-6));
  let upEC = geodeticUpEC * upInv;
  let sunUp = dot(upEC, sDir);
  let sunGate = smoothstep(-0.02, 0.10, sunUp) * (1.0 - smoothstep(0.68, 0.92, sunUp));
  if (sunGate <= 1.0e-4) {
    return baseColor;
  }
  let antiSolarCos = dot(rayDirEC, -sDir);
  if (antiSolarCos < 0.52 || antiSolarCos > 0.84) {
    return baseColor;
  }
  let distKm = max(distM * 0.001, 0.0);
  let hazeGate = distKm / (distKm + 1.6);
  let gain = rainbowStrength * sunGate * hazeGate * 0.28;
  // Primary bow (~40.6 deg violet to ~42.3 deg red) + inner supernumerary fringe
  let pR = globe_padeLobe(antiSolarCos, 0.73963, 72.0);
  let pG = globe_padeLobe(antiSolarCos, 0.75011, 76.0);
  let pB = globe_padeLobe(antiSolarCos, 0.75927, 78.0);
  let sup = globe_padeLobe(antiSolarCos, 0.76850, 95.0) * 0.22;
  // Secondary bow (~50.4 deg red to ~53.2 deg violet, inverted dispersion)
  let sR = globe_padeLobe(antiSolarCos, 0.63742, 46.0) * 0.36;
  let sG = globe_padeLobe(antiSolarCos, 0.61841, 46.0) * 0.36;
  let sB = globe_padeLobe(antiSolarCos, 0.59902, 46.0) * 0.36;
  // Alexander's dark band between primary and secondary bows
  let alexBand =
    smoothstep(0.642, 0.665, antiSolarCos) *
    (1.0 - smoothstep(0.715, 0.736, antiSolarCos));
  let darkened = baseColor * (1.0 - 0.045 * alexBand * rainbowStrength * sunGate * hazeGate);
  let bowRgb = vec3<f32>(
    pR + sR + sup * 0.55,
    pG + sG + sup * 0.35,
    pB + sB + sup,
  );
  return darkened + bowRgb * gain;
}
//>>endif
