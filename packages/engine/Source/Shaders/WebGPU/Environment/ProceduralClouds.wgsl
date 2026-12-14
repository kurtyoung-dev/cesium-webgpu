// Procedural Volumetric Clouds — WebGPU
//
// Ray-marches through a spherical cloud shell around the planet to render
// physically-inspired volumetric clouds. Uses layered FBM noise for cloud
// density and lighting with beer-powder approximation for light absorption.
//
// Architecture:
//   - Rendered as a full-screen pass after the globe but before post-processing
//   - Uses depth buffer to stop rays at terrain
//   - Cloud shell defined by inner/outer radius above ellipsoid surface
//   - Multiple noise octaves for detail at different scales
//   - Phase function for silver lining and forward scattering
//   - Temporal reprojection for performance (render at half-res, blend)
//
// References:
//   - "The Real-Time Volumetric Cloudscapes of Horizon Zero Dawn" (Schneider, SIGGRAPH 2015)
//   - "Nubis: Authoring Real-Time Volumetric Cloudscapes" (Schneider, SIGGRAPH 2017)
//
// The module carries exactly one compile-time variant. Every
// `//>>ifdef CLOUD_MARCH_EMIT_RECONSTRUCTION` block below is deleted by
// `WebGPUShaderPreprocessor.preprocess(source, 0, definesHi)` unless the caller
// sets `ShaderDefineHi.CLOUD_MARCH_EMIT_RECONSTRUCTION`, and each such block
// keeps the non-emitting code as its `//>>else`, so at `definesHi = 0` the
// emitted WGSL differs from the non-emitting module only by the removed
// directive lines. `cloud-march-emission.spec.mjs` executes that equality
// rather than assuming it.
//
// WGSL register allocation is static, so code added unconditionally to this
// module inflates the register footprint of the full-resolution march, the
// beer-shadow map, the cascade atlas and the god-ray mask, none of which
// produce a reconstruction attachment. Only the half-resolution march pipeline
// compiles the bit, so anything added outside a variant block is paid by all
// five.

// Field order and byte offsets are locked to the packer in
// WebGPUProceduralCloudRenderer.ts: new fields take a fresh 16-byte row at the
// end and existing offsets never move. The number in each trailing comment is
// that field's float index in the packer's write order.
struct CloudUniforms {
  // Camera
  inverseProjection: mat4x4<f32>,
  inverseView: mat4x4<f32>,
  cameraPosition: vec3<f32>,
  time: f32,
  // Sun
  sunDirection: vec3<f32>,
  sunIntensity: f32,
  // Cloud layer definition
  cloudLayerBottom: f32,    // meters above surface (default 1500)
  cloudLayerTop: f32,       // meters above surface (default 4000)
  planetRadius: f32,        // earth radius in meters
  coverage: f32,            // 0-1, global cloud coverage
  // Quality
  maxSteps: f32,            // ray march steps (default 64)
  lightSteps: f32,          // light march steps (default 6)
  densityMultiplier: f32,   // density scale (default 0.3)
  absorptionCoeff: f32,     // light absorption (default 0.04)
  // Visual
  windDirection: vec2<f32>, // normalized wind XZ direction
  windSpeed: f32,           // meters/sec
  silverLiningIntensity: f32,
  // Colors
  cloudBaseColor: vec3<f32>,
  _pad0: f32,
  cloudTopColor: vec3<f32>,
  _pad1: f32,
  // Screen info
  resolution: vec2<f32>,
  // These two occupy the aligned vec2 pad that preceded them, so the uniform's
  // byte size and every later field offset are unchanged.
  planetPolarRadius: f32,        // WGS84 semi-minor axis (6356752.314245179 m)
  cameraGeodeticHeight: f32,     // CPU-f64 Cartographic height, stored as f32
  // Weather-map seam, floats 64-79.
  weatherMapEnabled: f32,        // 64 — >0.5 → sample the weather map per position
  weatherStrength: f32,          // 65 — per-cell coverage multiplier (folds in cloudCoverage)
  phaseG2: f32,                  // 66 — dual-lobe back-scatter g
  phaseBlend: f32,               // 67 — forward/back lobe blend weight
  weatherTexBounds: vec4<f32>,   // 68-71 — minLon, minLat, lonRange, latRange (radians)
  // Scalar pads rather than a vec3, so 72-75 stay byte-exact: a vec3 here takes
  // 16-byte alignment and would jump to float 76, breaking the packer lock.
  phaseG1: f32,                  // 72 — dual-lobe forward-scatter g (silver lining)
  ambientIntensity: f32,         // 73 — sky/ground ambient intensity
  qualityFlags: f32,             // 74 — tier bitfield (read via u32())
  // 0 skips the baked-path detail-erosion curl warp entirely, which is the
  // default; above 0 it is the amplitude of the analytic curl-noise domain warp
  // applied to the detail sample position.
  curlAmplitude: f32,            // 75 — curl warp amplitude (0 = off, default)
  // 76-79 are four scalars on one 16-byte stride, occupying the bytes a single
  // vec4 would.
  frameCounter: f32,             // 76 — Bayer/cone 16-phase + IGN 64-phase
  curlFrequency: f32,            // 77 — curl-noise swirl wavelength (noise-space scale)
  lightSampleScale: f32,         // 78 — light-march step-count and cone-radius scale
  erosionStrength: f32,          // 79 — mean-preserving erosion strength
  skyAmbientColor: vec3<f32>,    // 80-82 — blue-sky ambient (lights cloud tops)
  _padB: f32,                    // 83
  groundAmbientColor: vec3<f32>, // 84-86 — ground-bounce ambient (lights cloud bottoms)
  _padC: f32,                    // 87
  _padSunLight: vec3<f32>,       // 88-90 — unread (the sun colour is per sample)
  aerialStrength: f32,           // 91 — aerial-perspective strength
  aerialColor: vec3<f32>,        // 92-94 — horizon inscatter haze tint (time-of-day keyed)
  _padD: f32,                    // 95
  // Live dials for quantities that would otherwise be shader constants: all
  // scalar f32 across one 16-byte row 96-99 and a second 100-103. The packer
  // supplies a nominal default for each, so an untouched dial is a no-op.
  puffSize: f32,                 // 96 — baked base puff size (shape-domain scale)
  exposure: f32,                 // 97 — Reinhard tone-map exposure
  msDecayA: f32,                 // 98 — multi-scatter contribution per octave
  msDecayB: f32,                 // 99 — multi-scatter extinction per octave
  msDecayC: f32,                 // 100 — multi-scatter eccentricity per octave
  // Per-genus vertical-density profile, 101-104. The default genus is CUMULUS,
  // whose profileShape is BILLOWY and whose scales are 1.0, so the neutral
  // setting is the plain height gradient.
  profileShape: f32,             // 101 — 0=SLAB / 1=BILLOWY / 2=TOWERING_ANVIL
  profileDensityScale: f32,      // 102 — per-genus density vs CUMULUS (1.0 = neutral)
  profileExtinction: f32,        // 103 — per-genus optical extinction scale vs CUMULUS (1.0 = neutral); scales absorptionCoeff in the light march + view-ray transmittance
  anvilBias: f32,                // 104 — TOWERING_ANVIL upper-flare bias (0 = none)
  // Depth occlusion needs the frustum planes to reverse the log depth.
  nearPlane: f32,                // 105 — camera frustum near
  farPlane: f32,                 // 106 — camera frustum far
  // Scales how strongly the weather map's G (genus), B (base) and A
  // (density-bias) channels modulate the cloud model. A neutral map cell
  // (G=0.5, B=0, A=0.5) is a no-op at any strength, so either a neutral map or
  // weatherMapEnabled=0 leaves the model driven by coverage alone.
  weatherChannelStrength: f32,   // 107 — G/B/A influence scale (0 = R channel only)
  // Atmosphere-LUT coupling, 108-111:
  //   aerialLutMode=0  → heuristic ~60 km LDR aerial lerp
  //   ambientLutMode=0 → constant sky/ground ambient lerp
  // Both self-heal: even with the mode flag set, the WGSL falls back to the
  // constant branch when the sampled LUT radiance is ~0, which is what an
  // unbaked LUT reads as (skyAtmosphere off, for instance), so a stray
  // "physical" flag cannot black out the clouds.
  aerialLutMode: f32,            // 108 — 0 heuristic / 1 physical (finite spectral air light, CloudAirLight.wgsl)
  ambientLutMode: f32,           // 109 — 0 constant / 1 sky-LUT (up/down hemispheres of the multiple-scattering LUT)
  atmosphereThickness: f32,      // 110 — m; must equal the LUT bake's ATMOSPHERE_THICKNESS (111e3)
  _padE: f32,                    // 111 — pad to the 16-byte row
  // Multi-deck shell march, 112-119. At multiDeck=0 the fragment marches exactly
  // one shell from cloudLayerBottom/Top and these deck-bounds floats are never
  // read. Above 0 it marches up to three shells (low, mid, high) from these
  // bounds and composites them front-to-back, near deck over far, premultiplied.
  // Bounds come from CloudTypeProfile.CloudDeck.bounds — low [0,2 km], mid
  // [2,7 km], high [5,13 km] — packed by the JS renderer.
  multiDeck: f32,                // 112 — 0 single shell (default) / >0 march low/mid/high
  _padF: f32,                    // 113 — pad
  deckBoundsLow: vec2<f32>,      // 114-115 — LOW deck [bottom, top] (m above surface)
  deckBoundsMid: vec2<f32>,      // 116-117 — MID deck [bottom, top]
  deckBoundsHigh: vec2<f32>,     // 118-119 — HIGH deck [bottom, top]
  // Camera-relative high-precision march, 120-127: the relative-to-eye high/low
  // split of the camera world position, from which the planet centre relative to
  // the camera is -(high + low). Read only inside the high-precision branch,
  // which is active unless `globe.cloudHighPrecision` is explicitly false. The
  // .xyz carry the split and the pads keep each on a 16-byte (vec4) stride.
  encodedCameraHigh: vec3<f32>,  // 120-122 — high part of the camera world position
  _padG: f32,                    // 123 — pad to the 16-byte row
  encodedCameraLow: vec3<f32>,   // 124-126 — low part (refinement) of the camera position
  _padH: f32,                    // 127 — pad to the 16-byte row
  // Pendulous "mamma" pouches on the cloud underside, 128-131. At
  // mammatusStrength=0 mammatusFactor() early-returns 1.0, so density is
  // untouched and these floats are never read past the guard. The factor is a
  // per-position multiplier in [0,1] applied identically in the full density and
  // in the cloudBaseDensity oracle, which is what keeps the `base >= full`
  // empty-space-skip invariant true.
  mammatusStrength: f32,         // 128 — 0 off (default) / >0 underside pouch carve depth
  mammatusScale: f32,            // 129 — horizontal lobe frequency (pouch size; 1.0 neutral)
  mammatusDepth: f32,            // 130 — underside band height fraction the pouches occupy
  _padI: f32,                    // 131 — pad to the 16-byte row
  // Species and varieties as bounded density shaping over the baked density
  // field, 132-135. At speciesMode=0 speciesFactor() early-returns 1.0, so
  // density is untouched and these floats are never read past the guard. The
  // factor is a per-position multiplier in [0,1] applied identically in the full
  // density and in the cloudBaseDensity oracle, preserving `base >= full`. A
  // per-genus gate lives in JS, so the shader sees a non-zero mode only when the
  // user opts a deck into a species.
  speciesMode: f32,              // 132 — 0 off / 1 lenticularis / 2 fibratus-uncinus
  speciesStrength: f32,          // 133 — shaping depth (0 off → 1.0 factor; clamped 0..1)
  speciesScale: f32,             // 134 — feature frequency (lens/filament size; 1.0 neutral)
  speciesParam: f32,             // 135 — mode extra: uncinus fallstreak hook shear (mode 2)
  // Supplementary features, the sibling of the mammatus and species dials above,
  // 136-139; each is a bounded density-shaping mode. At featureMode=0
  // featureFactor() early-returns 1.0, so density is untouched and these floats
  // are never read past the guard. The factor is a per-position [0,1] multiplier
  // applied identically in the full density and in the cloudBaseDensity oracle,
  // preserving `base >= full`. A per-genus gate lives in JS, so the shader sees a
  // non-zero mode only when the user opts a deck into a feature.
  featureMode: f32,              // 136 — 0 off / 1 asperitas / 2 fluctus / 3 arcus / 4 virga
  featureStrength: f32,          // 137 — shaping depth (0 off → 1.0 factor; clamped 0..1)
  featureScale: f32,             // 138 — feature frequency (wave/streak size; 1.0 neutral)
  featureParam: f32,             // 139 — mode extra (fluctus shear / arcus width / virga reach)
  // Special clouds, 140-143. Unlike the mammatus, species and feature dials,
  // which multiply density, this multiplies the per-sample cloud colour by an
  // iridescent tint, rendering the two "shining" high-altitude forms:
  // noctilucent (mesospheric, an electric silvery-blue billow shell) and
  // nacreous (stratospheric mother-of-pearl, pastel iridescent bands keyed to
  // the sun/view scattering angle). The deck is placed at mesospheric or
  // stratospheric altitude through the multi-deck deckBoundsHigh bounds; these
  // fields supply only the shading. At specialShadeMode=0 specialShadeTint()
  // early-returns vec3(1.0), so the colour is multiplied by the IEEE 754
  // identity and these floats are never read past the guard. The tint applies to
  // the view-ray radiance in marchDeck only, not to density or to the
  // cloudBaseDensity oracle, so `base >= full` is untouched.
  specialShadeMode: f32,         // 140 — 0 off / 1 noctilucent / 2 nacreous
  specialShadeStrength: f32,     // 141 — tint blend depth (0 off → vec3(1.0); clamped 0..1)
  specialShadeScale: f32,        // 142 — band/iridescence spatial frequency (1.0 neutral)
  specialShadeParam: f32,        // 143 — mode extra (nacreous spectral cycling frequency)
  // Two orbit-cost dials for the view-ray march in marchDeck, 144-147:
  //   marchStepGrowth=1.0 → growthExponent is 0, so cloudMarchIntervalBoundary
  //     (CloudMarchSampling.wgsl) returns its near-weighted quadratic: interval
  //     widths grow linearly along the ray, uniform only when the chord is no
  //     longer than max(entry distance, deck thickness). Not a no-op.
  //   maxRayDistance=0.0  → the `> 0.0` far-cap guard is false, so tEnd is
  //     untouched (a no-op).
  // When opted in, the sampling comb grows exponentially along the ray so
  // far shell samples, which subtend one or two pixels, coarsen; and the march
  // stops past maxRayDistance, where clouds are sub-pixel. There is no WebGL
  // twin: this is a cost/quality dial with no visual-parity requirement.
  marchStepGrowth: f32,          // 144 — march step growth (1.0 = quadratic comb, > 1.0 = exponential)
  maxRayDistance: f32,           // 145 — far cap on the view march in meters (0 = off, infinite)
  _padJ: f32,                    // 146 — pad to the 16-byte row
  _padK: f32,                    // 147 — pad to the 16-byte row
  // CPU-f64 density-domain phases at the current camera origin. The primary
  // march adds only camera-relative metre offsets in f32, keeping a raw
  // full-ECEF conversion out of the density hot path. Three independent rows
  // carry the seeded shape, warp and detail coordinate transforms.
  densityShapeOriginPhase: vec3<f32>, // 148-150
  _padL: f32,                         // 151
  densityWarpOriginPhase: vec3<f32>,  // 152-154
  _padM: f32,                         // 155
  densityDetailOriginPhase: vec3<f32>,// 156-158
  _padN: f32,                         // 159
  // Unwrapped canonical morphology origin, encoded high/low after CPU-f64 wind
  // advection. The analytic species and feature factors build their wind frame
  // from the unrotated x/z plane, so they must read this rather than a wrapped
  // texture coordinate.
  densityMorphologyOriginHigh: vec3<f32>, // 160-162
  _padO: f32,                              // 163
  densityMorphologyOriginLow: vec3<f32>,  // 164-166
  _padP: f32,                              // 167
  // Per-genus cloud morphology, 168-171. These carry the two axes of
  // Scene/CloudTypeProfile.js that shape an ice genus — the fibrous/puffy
  // `erosion` style and the per-genus Henyey-Greenstein `phaseG` — so a cirrus
  // genus reads as sheared filaments with a forward-peaked phase rather than as
  // a faint scaled-down cumulus.
  //
  // The default genus is CUMULUS, which is puffy and whose phaseG is the
  // baseline, so genusFibreStrength and genusPhaseDelta are both exactly 0:
  // genusFibreFactor early-returns 1.0, genusErosionHeightWeight early-returns
  // `1.0 - h`, genusForwardG early-returns cloud.phaseG1, and neither anisotropy
  // nor shear is read past those guards. The fibre factor is a per-position
  // multiplier in [0,1] applied identically in the full density and in the
  // cloudBaseDensity oracle, preserving `base >= full`.
  genusFibreStrength: f32,       // 168 — 0 PUFFY/off (default) .. 1 fully fibrous carve
  genusFibreAnisotropy: f32,     // 169 — filament length:width aspect along the wind (>= 1)
  genusFibreShear: f32,          // 170 — fallstreak along-wind lag per unit shell height
  genusPhaseDelta: f32,          // 171 — per-genus HG forward-lobe g offset vs CUMULUS (0 neutral)
  // Tier lighting dials, 172-175. These are the three
  // `CloudTierPreset` fields that previously existed only inside
  // WebGPUCloudTierPresets.ts with nothing reading them: the shader hard-coded
  // `powder = 0.5` at the one multiScatterLight call site and had no isotropic
  // or ambient floor at all, so the tier table's lighting column was
  // decorative. The SLOT NUMBERS are the contract between this struct and the
  // renderer's packing site — a decomposition may move either line, but a slot
  // may only be renamed or repurposed in place, never moved.
  //
  // THE THREE DO NOT SHARE A NEUTRAL VALUE, which is the one thing to know
  // before assuming a preset change here is inert:
  //
  //   * `isotropicFloor` and `ambientFloor` are neutral at 0, applied behind an
  //     explicit `> 0.0` guard — the same idiom `genusForwardG` uses at its
  //     delta-0 early return — so 0 keeps the historical expression bit-for-bit
  //     BY CONSTRUCTION, not by arithmetic luck.
  //   * `powderStrength` is neutral at 0.5, because 0.5 is the literal it
  //     replaced. A preset carrying anything else moves the image.
  //
  // The tier table is the authority on which values ship and is deliberately not
  // restated here — a value copied into a comment in another file is a second
  // source of truth, and the quality path keeps exactly one.
  // For the same reason there is no shader-side "0 means use 0.5" fallback: if a
  // tier should render the historical powder signature, the tier says 0.5.
  // The shipped presets carry the neutral values above, so the three dials are
  // inert until a tier deliberately moves one.
  powderStrength: f32,           // 172 — `powder` argument of multiScatterLight (neutral: 0.5)
  isotropicFloor: f32,           // 173 — lower bound on the per-octave phase (neutral: 0)
  ambientFloor: f32,             // 174 — per-channel lower bound on the ambient fill (neutral: 0)
  _padQ: f32,                    // 175
  materialFlowAge: f32,          // 176 — bounded seconds from the published UTC slice
  materialFlowEnabled: f32,      // 177
  weatherTransitionWeight: f32, // 178 — current snapshot contribution
  previousMaterialFlowAge: f32,  // 179 — bounded seconds from the previous flow epoch
  airRayleigh: vec4<f32>,        // 180-183 — scattering coefficient and scale height
  airMie: vec4<f32>,             // 184-187 — scattering coefficient and scale height
  airOzonePhase: vec4<f32>,      // 188-191 — absorption coefficient and Mie anisotropy
  airLightControl: vec4<f32>,    // 192-195 — intensity, LUT readiness/domain and pad
};

@group(0) @binding(0) var colorTex: texture_2d<f32>;
@group(0) @binding(1) var depthTex: texture_2d<f32>;
@group(0) @binding(2) var texSampler: sampler;
@group(0) @binding(3) var<uniform> cloud: CloudUniforms;
// Global lat/lon weather field (R = coverage, G = type, B = base, A =
// density-bias). Declared texture_2d_array with depth 1 so per-deck layers can
// be added later without changing the binding.
@group(0) @binding(4) var weatherTex: texture_2d_array<f32>;
@group(0) @binding(5) var weatherSampler: sampler;
// Baked 3D noise — shape 128³ and detail 32³ — with their shared sampler. The
// density evaluation reads these instead of the live fbmNoise/worleyF1 pair
// whenever the baked-noise quality bit is set.
@group(0) @binding(6) var cloudShapeTex: texture_3d<f32>;
@group(0) @binding(7) var cloudDetailTex: texture_3d<f32>;
@group(0) @binding(8) var cloudNoiseSampler: sampler;
// Precomputed atmosphere LUTs, shared with SkyAtmosphere. Bound unconditionally
// so the pipeline and bind-group layout never fork; the renderer binds 1×1
// placeholders when the LUTs are not allocated. The shader samples them only
// when the corresponding mode flag is set and the sampled radiance is non-zero,
// because an unbaked LUT reads all-zero and the constant fallback runs instead.
// Same 256×128 sun-relative sky-view domain as SkyAtmosphere's bindings 5 and 6;
// the transmittance LUT is 256×64.
//   9  — sun-relative sky-view single-scatter inscatter (ambient sky fill;
//        the physical air light integrates its own path in CloudAirLight.wgsl)
//   10 — sun-relative multiple-scattering sky radiance (ambient hemispheres)
//   11 — transmittance (altitude × cosZenith) for cloud-color attenuation
//   12 — linear LUT sampler (clamp-to-edge)
@group(0) @binding(9) var cloudSkyViewLut: texture_2d<f32>;
@group(0) @binding(10) var cloudMultipleScatterLut: texture_2d<f32>;
@group(0) @binding(11) var cloudTransmittanceLut: texture_2d<f32>;
@group(0) @binding(12) var cloudLutSampler: sampler;
// Sun-view beer-shadow-map pass uniforms, bound only in the dedicated shadow
// pipeline's bind group at binding 13. The main cloud color pass never declares
// it: WebGPU validates bindings per entry point, so a fragment that does not
// reference one does not need it in the pipeline layout. The shadow pass reuses
// the same `CloudUniforms` at binding 3 and the same weather and noise bindings
// 4-8, so its density evaluation is the code the visible march runs and the cast
// shadow tracks the rendered cloud field exactly.
struct CloudShadowUniforms {
  // Inverse of the sun-view orthographic view-projection, expressed relative to
  // the camera (clip → camera-relative world). `WebGPUCloudShadowFrame` cancels
  // the planet-scale translation in CPU `f64`, so reconstructing a shadow-map
  // column here yields a small camera-relative vector rather than a full-ECEF
  // `f32` position. Every downstream quantity — shell roots, height fraction,
  // density domains — then stays in the same relative-to-eye frame the visible
  // march uses: `encodedCameraHigh/Low` plus the CPU-`f64` density origin phases.
  sunViewInvVpRelativeToEye: mat4x4<f32>,
  // xyz = normalized sun direction (world); w = light-march step count for the
  // optical-depth accumulation along the sun ray (kept low — this is a coarse map).
  sunDirAndSteps: vec4<f32>,
};
@group(0) @binding(13) var<uniform> cloudShadow: CloudShadowUniforms;

struct VertexOutput {
  @builtin(position) position: vec4<f32>,
  @location(0) uv: vec2<f32>,
};

const PI: f32 = 3.14159265358979;
// Cloud-base normalization band; must equal CLOUD_BASE_NORM_METERS in
// WeatherTexPacker.ts. The packer stores B = baseMetres / 12000 and the shader
// reverses it to metres before converting to a shell-thickness fraction.
const CLOUD_BASE_NORM_METERS: f32 = 12000.0;

// Bit layout of `qualityFlags`, float 74. Unpack with `u32(cloud.qualityFlags)`.
const QF_NOISE_BAKED: u32 = 1u;     // bit 0
const QF_HALF_RES: u32 = 2u;        // bit 1
const QF_TEMPORAL: u32 = 4u;        // bit 2
const QF_JITTER: u32 = 8u;          // bit 3
const QF_OCTAVES_SHIFT: u32 = 4u;   // bits 4-6
// DEPRECATED IN PLACE. Bit 7 has neither a producer nor a
// consumer: `CLOUD_QF_PROFILE_ON` is declared at WebGPUCloudTierPresets.ts:214
// and never OR-ed into slot 74, and nothing here reads QF_PROFILE_ON. It is
// kept, not deleted — the define space is add-only and a reordered or reclaimed
// bit silently aliases every cached pipeline and module keyed on the mask. The
// per-texel genus profile it was reserved for is not implemented; until both
// halves of it exist, bit 7 stays reserved. Do not reuse bit 7.
const QF_PROFILE_ON: u32 = 128u;    // bit 7 — deprecated in place, no producer/consumer
// Atmosphere-LUT coupling. The JS renderer sets these only when the
// corresponding mode flag is 'physical' or 'sky-lut'; the shader additionally
// gates each on a non-zero LUT radiance, so an unbaked LUT falls back to the
// constant path.
const QF_AERIAL_LUT: u32 = 256u;    // bit 8 — physical aerial (finite spectral air light)
const QF_AMBIENT_LUT: u32 = 512u;   // bit 9 — sky-LUT cloud ambient (multiple-scattering LUT)
const QF_LIGHT_CONE: u32 = 1024u;   // bit 10 — cone-sampled light march
const QF_MULTI_DECK: u32 = 2048u;   // bit 11 — multi-deck shell march
// Set unless `globe.cloudHighPrecision` is explicitly false, which keeps the
// world-coordinate branch available as a comparison route.
const QF_HIGH_PRECISION: u32 = 4096u; // bit 12 — camera-relative high-precision march (1<<12)
const QF_PLANET_DENSITY: u32 = 8192u; // bit 13 — planet-anchored baked density

// Ordered 4×4 Bayer matrix, normalized 0..1 — the standard recursive dither
// pattern. It jitters the half-res sample point by a sub-pixel offset within
// each 2×2 full-res footprint, cycled per frame on `cloud.frameCounter`
// (float 76). Decorrelating the half-res grid (Wronski, "Volumetric Atmospheric
// Scattering", GDC 2014) breaks up the blocky 2× under-sampling so the bilateral
// upscale reconstructs soft volumetric forms instead of a hard checkerboard. The
// 16-tap table is indexed by `frameCounter mod 16`.
const BAYER4: array<f32, 16> = array<f32, 16>(
   0.0 / 16.0,  8.0 / 16.0,  2.0 / 16.0, 10.0 / 16.0,
  12.0 / 16.0,  4.0 / 16.0, 14.0 / 16.0,  6.0 / 16.0,
   3.0 / 16.0, 11.0 / 16.0,  1.0 / 16.0,  9.0 / 16.0,
  15.0 / 16.0,  7.0 / 16.0, 13.0 / 16.0,  5.0 / 16.0
);

// Jimenez 2014 analytic interleaved-gradient noise (IGN), shared with this
// repository's volumetric-fog renderer. This is blue-noise-like screen noise,
// not spatiotemporal blue noise, and it needs no texture, sampler, bind group or
// external asset. The golden-ratio frame rotation gives the temporally-resolved
// tiers a 64-frame decorrelated sequence; the full-resolution path stays at
// frame zero, where there is no history to average the variation away.
fn interleavedGradientNoise(
  pixelCoord: vec2<f32>,
  frameIndex: f32,
) -> f32 {
  let temporalOffset =
    5.588238 * fract(frameIndex * 0.6180339887);
  let p = floor(pixelCoord) + vec2<f32>(temporalOffset);
  return fract(
    52.9829189 *
    fract(0.06711056 * p.x + 0.00583715 * p.y)
  );
}

fn cloudRaySamplePhase(pixelCoord: vec2<f32>) -> f32 {
  let flags = u32(cloud.qualityFlags);
  if ((flags & QF_JITTER) == 0u) {
    return 0.5;
  }

  // Animate only where a temporal history exists to filter the variation. The
  // full-resolution cinematic tier uses a deterministic spatial phase instead,
  // and a lower tier without temporal history clears the jitter flag and takes
  // the midpoint, so the ray phase never introduces unfiltered sparkle.
  var frameIndex = 0.0;
  if ((flags & QF_TEMPORAL) != 0u) {
    frameIndex = cloud.frameCounter;
  }
  return interleavedGradientNoise(pixelCoord, frameIndex);
}

// Full-screen triangle
@vertex
fn vertexMain(@builtin(vertex_index) vid: u32) -> VertexOutput {
  var out: VertexOutput;
  // Oversized fullscreen triangle — vertices (-1,-1), (3,-1), (-1,3) — so the
  // whole [-1,1] clip square sits inside the triangle and every screen pixel is
  // shaded. An exact-fit triangle (-1,-1), (1,-1), (-1,1) coincides with three
  // NDC corners and covers only the lower-left half, x + y <= 0, leaving the
  // upper-right half unrasterized behind a hard corner-to-corner diagonal. `uv`
  // is an affine function of the clip xy, so it interpolates 0..1 across the
  // visible square either way.
  let x = f32((vid << 1u) & 2u) * 2.0 - 1.0;
  let y = f32(vid & 2u) * 2.0 - 1.0;
  out.position = vec4<f32>(x, y, 0.0, 1.0);
  out.uv = vec2<f32>(x * 0.5 + 0.5, 1.0 - (y * 0.5 + 0.5));
  return out;
}

// Hash functions for noise
fn hash3(p: vec3<f32>) -> f32 {
  var q = fract(p * 0.1031);
  q += dot(q, q.zyx + 31.32);
  return fract((q.x + q.y) * q.z);
}

fn hash33(p: vec3<f32>) -> vec3<f32> {
  var q = fract(p * vec3<f32>(0.1031, 0.1030, 0.0973));
  q += dot(q, q.yxz + 33.33);
  return fract((q.xxy + q.yxx) * q.zyx);
}

// Value noise 3D
//>>ifdef CLOUD_MORPHOLOGY_BASE_ONLY
fn valueNoise(p: vec3<f32>) -> f32 {
  return 0.0;
}
//>>else
fn valueNoise(p: vec3<f32>) -> f32 {
  let i = floor(p);
  let f = fract(p);
  let u = f * f * (3.0 - 2.0 * f); // smoothstep

  return mix(
    mix(mix(hash3(i + vec3<f32>(0, 0, 0)), hash3(i + vec3<f32>(1, 0, 0)), u.x),
        mix(hash3(i + vec3<f32>(0, 1, 0)), hash3(i + vec3<f32>(1, 1, 0)), u.x), u.y),
    mix(mix(hash3(i + vec3<f32>(0, 0, 1)), hash3(i + vec3<f32>(1, 0, 1)), u.x),
        mix(hash3(i + vec3<f32>(0, 1, 1)), hash3(i + vec3<f32>(1, 1, 1)), u.x), u.y),
    u.z
  );
}
//>>endif

// FBM (fractal Brownian motion) noise — 5 octaves
//>>ifdef CLOUD_NOISE_BAKED_ONLY

//>>else
fn fbmNoise(p: vec3<f32>) -> f32 {
  var val: f32 = 0.0;
  var amp: f32 = 0.5;
  var freq: f32 = 1.0;
  var pos = p;
  for (var i: i32 = 0; i < 5; i++) {
    val += amp * valueNoise(pos * freq);
    freq *= 2.0;
    amp *= 0.5;
    pos += vec3<f32>(0.0, 0.0, 0.13);
  }
  return val;
}
//>>endif

// Worley (cellular) noise 3D — F1 distance.
// Distance to the nearest feature point, one per cell and hashed, over the 3×3×3
// neighbourhood. High between cells and low at feature points, so subtracting it
// carves the inter-lobe gaps and leaves the rounded cauliflower lobes that value
// noise alone cannot produce. 27 taps; reuses hash33.
//
// The result is used only as subtractive erosion. Remapping the base shape by
// Worley instead — `remap(perlin, worleyLow - 1, 1, 0, 1)` — raises the density
// floor and over-densifies the deck; erosion can carve detail but never add
// density, so it cannot reach that failure.
//>>ifdef CLOUD_MORPHOLOGY_BASE_ONLY
fn worleyF1(p: vec3<f32>) -> f32 {
  return 0.0;
}
//>>else
fn worleyF1(p: vec3<f32>) -> f32 {
  let id = floor(p);
  let fd = fract(p);
  var minDistSq: f32 = 1.0;
  for (var x: i32 = -1; x <= 1; x++) {
    for (var y: i32 = -1; y <= 1; y++) {
      for (var z: i32 = -1; z <= 1; z++) {
        let offset = vec3<f32>(f32(x), f32(y), f32(z));
        let featurePoint = offset + hash33(id + offset);
        let diff = featurePoint - fd;
        minDistSq = min(minDistSq, dot(diff, diff));
      }
    }
  }
  return sqrt(min(minDistSq, 1.0));
}
//>>endif

// Analytic curl-noise domain warp.
// Curl of a three-component value-noise vector potential, evaluated by central
// differences. curl(F) = (∂Fz/∂y − ∂Fy/∂z, ∂Fx/∂z − ∂Fz/∂x, ∂Fy/∂x − ∂Fx/∂y) is
// divergence-free, so warping a sample position by it produces the swirling,
// incompressible, tendril-like advection that gives Schneider/Nubis cloud edges
// their wispy, turbulent character instead of fBm's blobby erosion. The
// potential is `valueNoise`, already periodic-friendly here, offset by large
// constants per component so the three scalar fields decorrelate. The call sites
// guard on curlAmplitude > 0, so this is not evaluated at all when the warp is
// off; at amplitude 0 the offset would be exactly vec3(0) in any case.
//>>ifdef CLOUD_MORPHOLOGY_BASE_ONLY
fn curlPotential(p: vec3<f32>) -> vec3<f32> {
  return vec3<f32>(0.0);
}
//>>else
fn curlPotential(p: vec3<f32>) -> vec3<f32> {
  return vec3<f32>(
    valueNoise(p),
    valueNoise(p + vec3<f32>(31.41, 17.27, 47.53)),
    valueNoise(p + vec3<f32>(-19.13, 83.71, -5.29)),
  );
}
//>>endif

//>>ifdef CLOUD_MORPHOLOGY_BASE_ONLY
fn curlNoise3(p: vec3<f32>) -> vec3<f32> {
  return vec3<f32>(0.0);
}
//>>else
fn curlNoise3(p: vec3<f32>) -> vec3<f32> {
  let e = 0.35; // finite-difference epsilon (noise-space units)
  let dx = vec3<f32>(e, 0.0, 0.0);
  let dy = vec3<f32>(0.0, e, 0.0);
  let dz = vec3<f32>(0.0, 0.0, e);
  let px0 = curlPotential(p - dx);
  let px1 = curlPotential(p + dx);
  let py0 = curlPotential(p - dy);
  let py1 = curlPotential(p + dy);
  let pz0 = curlPotential(p - dz);
  let pz1 = curlPotential(p + dz);
  let inv2e = 1.0 / (2.0 * e);
  let curl = vec3<f32>(
    (py1.z - py0.z) - (pz1.y - pz0.y),
    (pz1.x - pz0.x) - (px1.z - px0.z),
    (px1.y - px0.y) - (py1.x - py0.x),
  ) * inv2e;
  return curl;
}
//>>endif

// ECEF world position to weather-map UV.
// Equirectangular longitude and ellipsoid surface-normal latitude. The radial
// projection is homogeneous, so direction-only footprint queries share the
// weather grid's coordinates. It approximates geodetic latitude above the
// surface; v is flipped so texture row 0 is north.
//
// The seam contract has two halves: the CPU twin is `weatherUVFromLonLat` in
// Scene/Weather/WeatherMapSeam.ts, and the producers write texel centres,
// ((tx + 0.5) / texW, (ty + 0.5) / texH). `weather-map-seam.spec.mjs` pins them
// together, so neither can be edited alone. Across the dateline the sampler is
// addressModeU="repeat", filtering texel texW-1 against texel 0 at ±180°, which
// is seam-free only because the producers are periodic in longitude. At the
// poles the sampler is addressModeV="clamp-to-edge" and the producers collapse
// the polar-cap rows to one longitude value, so the pole is single-valued.
//>>ifdef CLOUD_REALIZED_PREVIEW
//>>else
fn worldToWeatherUV(worldPos: vec3<f32>) -> vec2<f32> {
  let geographic = cloudWeatherNormalCoordinates(worldPos, cloudShellAxes(0.0));
  let r = max(length(vec2<f32>(geographic.x, geographic.y)), 1e-20);
  // Pole guard: on the spin axis (x = y = 0) atan2 is indeterminate in WGSL and
  // may yield NaN, and a NaN texture coordinate propagates into coverage and
  // then into density for a straight-down polar view. The polar rows are
  // longitude-constant, so any finite longitude reads the same texel there and 0
  // is a safe substitute.
  let axial = worldPos.x * worldPos.x + worldPos.y * worldPos.y;
  let lon = select(0.0, atan2(worldPos.y, worldPos.x), axial > 1e-12);
  let lat = atan2(geographic.z, r);
  let b = cloud.weatherTexBounds;
  let u = (lon - b.x) / b.z;
  let v = 1.0 - (lat - b.y) / b.w;
  return vec2<f32>(u, v);
}
//>>endif

// Cloud density at a world-space point
fn remap(v: f32, lo: f32, hi: f32, a: f32, b: f32) -> f32 {
  return a + (v - lo) * (b - a) / (hi - lo);
}

// Is the baked-3D-texture density core active? (qualityFlags bit 0)
fn noiseBakedEnabled() -> bool {
//>>ifdef CLOUD_NOISE_BAKED_ONLY
  return true;
//>>else
  return (u32(cloud.qualityFlags) & QF_NOISE_BAKED) != 0u;
//>>endif
}

//>>ifdef CLOUD_REALIZED_PREVIEW
//>>else
fn planetDensityEnabled() -> bool {
//>>ifdef CLOUD_SINGLE_DECK_FULL
  return true;
//>>else
  return (u32(cloud.qualityFlags) & QF_PLANET_DENSITY) != 0u;
//>>endif
}
//>>endif

// Is the half-res render path active? (qualityFlags bit 1). When set, the
// raymarch renders into a 0.5× rgba16float offscreen target and emits
// premultiplied cloud radiance and alpha, leaving the scene-color composite to
// the bilateral upscale pass. When clear, the full-res draw(3) composites
// straight to the canvas. The bit gates which return branch fragmentMain takes,
// and the JS renderer keys the pipeline's color-target format — canvas format
// against rgba16float — on the same tier resolve.
fn halfResEnabled() -> bool {
  return (u32(cloud.qualityFlags) & QF_HALF_RES) != 0u;
}

// Convert the ray interval one density sample represents into an explicit
// 3D-texture mip. The rotated density domains are orthonormal, so their scalar
// world-to-domain scale is sufficient. A footprint covering at most one level-0
// voxel returns exactly LOD 0. The internal oracle and the live-noise path stay
// exact mip-0 routes; only the planet-domain baked branch may select
// lower-frequency levels.
fn cloudNoiseMipLevel(
  footprintMeters: f32,
  domainUnitsPerMeter: f32,
  baseResolution: u32,
  levelCount: u32,
) -> f32 {
  let coveredLevel0Voxels =
    max(footprintMeters, 0.0) *
    abs(domainUnitsPerMeter) *
    f32(baseResolution);
  let maxMip = f32(max(i32(levelCount) - 1, 0));
  // Bias one mip toward detail: filtering starts only once the integration
  // interval spans more than two level-0 voxels. This limits over-blur before
  // the nonlinear coverage threshold while still suppressing undersampling.
  return clamp(
    log2(max(coveredLevel0Voxels, 1.0)) - 1.0,
    0.0,
    maxMip,
  );
}

struct CloudNoiseMipLevels {
  shape: f32,
  warp: f32,
  detail: f32,
}

//>>ifdef CLOUD_REALIZED_PREVIEW
//>>else
fn cloudDensityMipLevels(footprintMeters: f32) -> CloudNoiseMipLevels {
  if (!planetDensityEnabled() || !noiseBakedEnabled()) {
    return CloudNoiseMipLevels(0.0, 0.0, 0.0);
  }

  // Query each bound texture's descriptor metadata once per macro sample.
  // Both detail-domain consumers share the same resolution/level count.
  let shapeResolution = textureDimensions(cloudShapeTex).x;
  let shapeLevelCount = textureNumLevels(cloudShapeTex);
  let detailResolution = textureDimensions(cloudDetailTex).x;
  let detailLevelCount = textureNumLevels(cloudDetailTex);
  return CloudNoiseMipLevels(
    cloudNoiseMipLevel(
      footprintMeters,
      CLOUD_DENSITY_WORLD_TO_NOISE * cloud.puffSize,
      shapeResolution,
      shapeLevelCount,
    ),
    cloudNoiseMipLevel(
      footprintMeters,
      CLOUD_DENSITY_WORLD_TO_NOISE *
        cloud.puffSize *
        CLOUD_DENSITY_WARP_RATIO,
      detailResolution,
      detailLevelCount,
    ),
    cloudNoiseMipLevel(
      footprintMeters,
      CLOUD_DENSITY_WORLD_TO_NOISE * CLOUD_DENSITY_DETAIL_RATIO,
      detailResolution,
      detailLevelCount,
    ),
  );
}
//>>endif

// Baked cloud base shape: one trilinear fetch of the shape texture's R channel,
// the contrast-stretched Perlin fBm the bake wrote. It stands in for the live
// `fbmNoise` base and is not Worley-remapped, because a remap raises the mean
// and over-densifies the deck; the Worley stays subtractive erosion through
// the detail texture in the full density. Shared by the full density and
// the cloudBaseDensity skip oracle so the two agree before erosion, which is
// what makes `base >= full` hold — the full density subtracts erosion, the
// oracle does not. The `repeat` sampler tiles the periodic bake through world
// space.
fn bakedBase(
  coordinates: CloudDensityCoordinates,
  mipLevels: CloudNoiseMipLevels,
) -> f32 {
  // Domain-warp the lookup by a slow low-frequency offset, sampled from the
  // detail texture at a large period, so the baked texture's ~3.3 km tiling grid
  // bends into organic shapes instead of reading as a repeating lattice. A
  // spatially-varying weather map normally masks the repeat; this keeps it
  // hidden when the weather map is off. The warp preserves the single-sample
  // contrast — there is no octave-blend smoothing — so the billowy puffs
  // survive. A puffSize below 1 enlarges the base puffs, because the texture
  // then covers more world per tile, so the deck reads as fluffy cumulus rather
  // than fine dapple; the detail erosion stays fine, giving big lobes with
  // cauliflower edges. The warp and its sample scale track puffSize so the
  // de-tiling stays proportional.
  let w = textureSampleLevel(
    cloudDetailTex,
    cloudNoiseSampler,
    coordinates.warp,
    mipLevels.warp,
  ).rgb;
  let uvw = coordinates.shape + (w - vec3<f32>(0.5)) * 0.5;
  return textureSampleLevel(
    cloudShapeTex,
    cloudNoiseSampler,
    uvw,
    mipLevels.shape,
  ).r;
}

// Baked lookup for the routes that do not use the planet-anchored domain: the
// live-noise path and the bit-13-off baked path. Keeping it separate from
// `bakedBase` guarantees those never observe a generated mip or a rotated
// domain, which is also what makes them a usable same-build oracle.
//>>ifdef CLOUD_REALIZED_PREVIEW
//>>else
fn legacyBakedBase(samplePos: vec3<f32>) -> f32 {
  let SHAPE_SCALE = cloud.puffSize;
  let s = samplePos * SHAPE_SCALE;
  let w = textureSampleLevel(
    cloudDetailTex, cloudNoiseSampler, s * 0.32, 0.0
  ).rgb;
  let uvw = s + (w - vec3<f32>(0.5)) * 0.5;
  return textureSampleLevel(
    cloudShapeTex, cloudNoiseSampler, uvw, 0.0
  ).r;
}
//>>endif

// The unrotated harmonic coordinate construction, used by the same-build oracle
// and the live-noise fallback. It is kept separate from CloudDensityDomain.wgsl
// so the bit-13-off route stays exact.
//>>ifdef CLOUD_REALIZED_PREVIEW
//>>else
fn legacyCloudDensityCoordinates(worldNoise: vec3<f32>) -> CloudDensityCoordinates {
  let shape = worldNoise * cloud.puffSize;
  return CloudDensityCoordinates(
    worldNoise,
    shape,
    shape * 0.32,
    worldNoise * 5.0,

//>>ifdef CLOUD_WEATHER_POPULATIONS
0,
//>>else
//>>endif
);
}
//>>endif

//>>ifdef CLOUD_REALIZED_PREVIEW
//>>else
fn cloudDensityCoordinatesAtWorld(
  worldPos: vec3<f32>,
  windOffset: vec3<f32>,
) -> CloudDensityCoordinates {
  let worldNoise =
    (worldPos + windOffset) * CLOUD_DENSITY_WORLD_TO_NOISE;
  if (planetDensityEnabled() && noiseBakedEnabled()) {
    return cloudDensityCoordinatesFromWorldNoise(worldNoise, cloud.puffSize);
  }
  return legacyCloudDensityCoordinates(worldNoise);
}
//>>endif

// Primary-view relative-to-eye path: the CPU-f64 phases already include the
// camera origin and the wind, so the shader adds only the small camera-relative
// sample displacement. `cloudDensityRelativeWithFootprint`, the beer-shadow
// producer, calls this; the primary march inlines the same reconstruction per
// ray.
fn cloudDensityCoordinatesAtRelative(
  relativeWorld: vec3<f32>,
) -> CloudDensityCoordinates {
  let relativeNoise = relativeWorld * CLOUD_DENSITY_WORLD_TO_NOISE;
  return cloudDensityCoordinatesFromOriginPhases(
    relativeNoise,
    cloud.puffSize,
    cloud.densityShapeOriginPhase,
    cloud.densityWarpOriginPhase,
    cloud.densityDetailOriginPhase,
  );
}

//>>ifdef CLOUD_REALIZED_PREVIEW
//>>else
fn advanceDensityCoordinates(
  coordinates: CloudDensityCoordinates,
  worldDelta: vec3<f32>,
) -> CloudDensityCoordinates {
  let noiseDelta = worldDelta * CLOUD_DENSITY_WORLD_TO_NOISE;
  if (planetDensityEnabled() && noiseBakedEnabled()) {
    return advanceCloudDensityCoordinates(
      coordinates, noiseDelta, cloud.puffSize
    );
  }
  return CloudDensityCoordinates(
    coordinates.canonical + noiseDelta,
    coordinates.shape + noiseDelta * cloud.puffSize,
    coordinates.warp + noiseDelta * cloud.puffSize * 0.32,
    coordinates.detail + noiseDelta * 5.0,

//>>ifdef CLOUD_WEATHER_POPULATIONS
0,
//>>else
//>>endif
);
}
//>>endif

// Camera-relative morphology origin, paired with
// cloudDensityCoordinatesAtRelative above.
fn cloudMorphologyCoordinateAtRelative(
  relativeWorld: vec3<f32>,
) -> vec3<f32> {
  let relativeNoise = relativeWorld * CLOUD_DENSITY_WORLD_TO_NOISE;
  return cloud.densityMorphologyOriginHigh +
    (cloud.densityMorphologyOriginLow + relativeNoise);
}

fn advanceCloudMorphologyCoordinate(
  coordinate: vec3<f32>,
  worldDelta: vec3<f32>,
) -> vec3<f32> {
  return coordinate + worldDelta * CLOUD_DENSITY_WORLD_TO_NOISE;
}

fn cloudMorphologyCoordinateAtWorld(
  worldPos: vec3<f32>,
  windOffset: vec3<f32>,
) -> vec3<f32> {
  return (worldPos + windOffset) * CLOUD_DENSITY_WORLD_TO_NOISE;
}

// Height gradients, ENU morphology (fibrous/mammatus/species/features/iridescence),
// and WeatherChannels helpers live in CloudFieldAndStamps.wgsl.

// Same-build control. These two functions carry the density evaluation for the
// live-noise and bit-13-off baked routes in full, and are not routed through the
// macro and domain helpers, so comparing against them detects a regression in
// those helpers as well as in the rotated texture coordinates.
//>>ifdef CLOUD_REALIZED_PREVIEW
//>>else
fn legacyCloudDensity(
  worldPos: vec3<f32>,
//>>ifdef CLOUD_WEATHER_VERTICAL
  shellHeightFraction: f32,
//>>else
  heightFraction: f32,
//>>endif
  deckBottom: f32,
  deckTop: f32,
) -> f32 {
  let windOffset =
    vec3<f32>(cloud.windDirection.x, 0.0, cloud.windDirection.y) *
    cloud.windSpeed *
    cloud.time;
  let samplePos = (worldPos + windOffset) * 0.0003;

  var effectiveCoverage = cloud.coverage;
  var wch = makeWeatherChannels(1.0, 0.0, cloud.profileShape);
  if (cloud.weatherMapEnabled > 0.5) {
    let wuv = worldToWeatherUV(worldPos);
    let wsample = textureSampleLevel(
      weatherTex, weatherSampler, wuv, 0, 0.0
    );
    effectiveCoverage = clamp(
      wsample.r * cloud.weatherStrength, 0.0, 1.0
    );
    wch = decodeWeatherChannels(wsample.gba, deckTop - deckBottom);
  }
//>>ifdef CLOUD_REGIONAL_WEATHER_COVERAGE
  effectiveCoverage = cloudRegionalCoverageOverride(worldPos, effectiveCoverage);
//>>endif

//>>ifdef CLOUD_WEATHER_MATERIAL
  wch.material = cloudWeatherMaterialAt(worldPos, -1, vec2<f32>(0.0));
  wch.densityScale *= wch.material.shape.z;
//>>else
//>>endif
  var density: f32;
//>>ifdef CLOUD_NOISE_BAKED_ONLY
  density = legacyBakedBase(samplePos);
//>>else
  if (noiseBakedEnabled()) {
    density = legacyBakedBase(samplePos);
  } else {
    density = fbmNoise(samplePos);
  }
//>>endif
  let orbitalMacroBlend = smoothstep(30000.0, 80000.0, cloud.cameraGeodeticHeight);
  density = cloudOrbitalMacroBase(worldPos, density, orbitalMacroBlend);
  // Low-altitude baked noise (mean 0.431) uses the power-law effective coverage
  // curve; in orbit with the live synoptic weather map, cloudOrbitalMacroBase
  // spans [0.14..1.0], so blend to a direct synoptic ramp that keeps clear
  // subtropical high bowls (ws.r < 0.08) crisp deep blue while letting frontal
  // comma heads & cold-front arcs read cleanly.
  let coverageThreshold = 1.0 - cloudEffectiveCoverage(effectiveCoverage);
  if (orbitalMacroBlend > 0.001 && cloud.weatherMapEnabled > 0.5) {
    // Feather thin outflow veils down to 0.012 coverage instead of a hard 0.05 cutout knee.
    let orbThreshold = 1.0 - pow(clamp((effectiveCoverage - 0.012) / 0.94, 0.0, 1.0), 0.74);
    density = mix(
      density,
      clamp(density - (orbThreshold - coverageThreshold), 0.0, 1.0),
      orbitalMacroBlend,
    );
  }
  density = cloudCoverageGate(density, coverageThreshold);
//>>ifdef CLOUD_WEATHER_MATERIAL
  density = cloudWeatherVarianceBudget(density, coverageThreshold, wch.material);
//>>else
  density = applyGenusBaseVarianceBudget(density, coverageThreshold);
//>>endif

//>>ifdef CLOUD_WEATHER_VERTICAL
  let profile = cloudRegionalProfile(worldPos, mix(deckBottom, deckTop, shellHeightFraction), wch);
  let heightFraction = profile.x;
  density *= profile.y;
//>>else
  let hForGradient = clamp(
    (heightFraction - wch.baseShiftFrac) /
      max(1.0 - wch.baseShiftFrac, 1e-3),
    0.0,
    1.0,
  );
  let heightGradient = cloudChannelsGradient(hForGradient, wch);
  density *= heightGradient;
//>>endif
//>>ifdef CLOUD_WEATHER_MATERIAL
  let genusFibre = cloudWeatherFibreFactor(samplePos, heightFraction, wch.material, 0.0, worldPos);
//>>else
  let genusFibre = genusFibreFactor(samplePos, heightFraction);
//>>endif
//>>ifdef CLOUD_REGIONAL_FORMATION_GUIDE
  density *= genusFibre * cloudRegionalFormationFactor(worldPos, heightFraction, deckBottom, deckTop, density);
//>>else
  density *= genusFibre;
//>>endif

//>>ifdef CLOUD_NOISE_BAKED_ONLY
  if (true) {
    var detailPos = samplePos * 5.0;
    if (cloud.curlAmplitude > 0.0) {
      let warp =
        curlNoise3(samplePos * cloud.curlFrequency) *
        (cloud.curlAmplitude * 2.0);
      detailPos = detailPos + warp;
    }
    let detail = textureSampleLevel(
      cloudDetailTex, cloudNoiseSampler, detailPos, 0.0
    );
    let worleyDetail = 1.0 - detail.r;
//>>ifdef CLOUD_WEATHER_MATERIAL
    let erosionLo =
      worleyDetail * cloud.erosionStrength *
      cloudWeatherErosionWeightFor(wch, heightFraction);
//>>else
    let erosionLo =
      worleyDetail * cloud.erosionStrength *
      genusErosionDepthScale() *
      genusErosionHeightWeight(heightFraction);
//>>endif
    density = clamp(
      remap(density, erosionLo, 1.0, 0.0, 1.0), 0.0, 1.0
    );
  }
//>>else
  if (noiseBakedEnabled()) {
    var detailPos = samplePos * 5.0;
    if (cloud.curlAmplitude > 0.0) {
      let warp =
        curlNoise3(samplePos * cloud.curlFrequency) *
        (cloud.curlAmplitude * 2.0);
      detailPos = detailPos + warp;
    }
    let detail = textureSampleLevel(
      cloudDetailTex, cloudNoiseSampler, detailPos, 0.0
    );
    let worleyDetail = 1.0 - detail.r;
//>>ifdef CLOUD_WEATHER_MATERIAL
    let erosionLo =
      worleyDetail * cloud.erosionStrength *
      cloudWeatherErosionWeightFor(wch, heightFraction);
//>>else
    let erosionLo =
      worleyDetail * cloud.erosionStrength *
      genusErosionDepthScale() *
      genusErosionHeightWeight(heightFraction);
//>>endif
    density = clamp(
      remap(density, erosionLo, 1.0, 0.0, 1.0), 0.0, 1.0
    );
  } else {
    let worleyDetail = worleyF1(
      samplePos * 5.0 + windOffset * 0.001
    );
//>>ifdef CLOUD_WEATHER_MATERIAL
    density -= worleyDetail * 0.18 * cloudWeatherErosionWeightFor(wch, heightFraction);
//>>else
    density -= worleyDetail * 0.18 * genusErosionDepthScale() *
      genusErosionHeightWeight(heightFraction);
//>>endif
    density = max(density, 0.0);
  }
//>>endif

  return density *
    cloud.densityMultiplier *
    cloud.profileDensityScale *
    wch.densityScale *
    mammatusFactor(samplePos, heightFraction) *
    speciesFactor(samplePos, heightFraction) *
    featureFactor(samplePos, heightFraction);
}
//>>endif

//>>ifdef CLOUD_REALIZED_PREVIEW
//>>else
fn legacyCloudBaseDensity(
  worldPos: vec3<f32>,
//>>ifdef CLOUD_WEATHER_VERTICAL
  shellHeightFraction: f32,
//>>else
  heightFraction: f32,
//>>endif
  deckBottom: f32,
  deckTop: f32,
) -> f32 {
  let windOffset =
    vec3<f32>(cloud.windDirection.x, 0.0, cloud.windDirection.y) *
    cloud.windSpeed *
    cloud.time;
  let samplePos = (worldPos + windOffset) * 0.0003;

  var effectiveCoverage = cloud.coverage;
  var wch = makeWeatherChannels(1.0, 0.0, cloud.profileShape);
  if (cloud.weatherMapEnabled > 0.5) {
    let wuv = worldToWeatherUV(worldPos);
    let wsample = textureSampleLevel(
      weatherTex, weatherSampler, wuv, 0, 0.0
    );
    effectiveCoverage = clamp(
      wsample.r * cloud.weatherStrength, 0.0, 1.0
    );
    wch = decodeWeatherChannels(wsample.gba, deckTop - deckBottom);
  }
//>>ifdef CLOUD_REGIONAL_WEATHER_COVERAGE
  effectiveCoverage = cloudRegionalCoverageOverride(worldPos, effectiveCoverage);
//>>endif

//>>ifdef CLOUD_WEATHER_MATERIAL
  wch.material = cloudWeatherMaterialAt(worldPos, -1, vec2<f32>(0.0));
  wch.densityScale *= wch.material.shape.z;
//>>else
//>>endif
  var density: f32;
//>>ifdef CLOUD_NOISE_BAKED_ONLY
  density = legacyBakedBase(samplePos);
//>>else
  if (noiseBakedEnabled()) {
    density = legacyBakedBase(samplePos);
  } else {
    density = fbmNoise(samplePos);
  }
//>>endif
  let orbitalMacroBlend = smoothstep(30000.0, 80000.0, cloud.cameraGeodeticHeight);
  density = cloudOrbitalMacroBase(worldPos, density, orbitalMacroBlend);
  // Low-altitude baked noise (mean 0.431) uses the power-law effective coverage
  // curve; in orbit with the live synoptic weather map, cloudOrbitalMacroBase
  // spans [0.14..1.0], so blend to a direct synoptic ramp that keeps clear
  // subtropical high bowls (ws.r < 0.08) crisp deep blue while letting frontal
  // comma heads & cold-front arcs read cleanly.
  let coverageThreshold = 1.0 - cloudEffectiveCoverage(effectiveCoverage);
  if (orbitalMacroBlend > 0.001 && cloud.weatherMapEnabled > 0.5) {
    // Feather thin outflow veils down to 0.012 coverage instead of a hard 0.05 cutout knee.
    let orbThreshold = 1.0 - pow(clamp((effectiveCoverage - 0.012) / 0.94, 0.0, 1.0), 0.74);
    density = mix(
      density,
      clamp(density - (orbThreshold - coverageThreshold), 0.0, 1.0),
      orbitalMacroBlend,
    );
  }
  density = cloudCoverageGate(density, coverageThreshold);
//>>ifdef CLOUD_WEATHER_MATERIAL
  density = cloudWeatherVarianceBudget(density, coverageThreshold, wch.material);
//>>else
  density = applyGenusBaseVarianceBudget(density, coverageThreshold);
//>>endif
//>>ifdef CLOUD_WEATHER_VERTICAL
  let profile = cloudRegionalProfile(worldPos, mix(deckBottom, deckTop, shellHeightFraction), wch);
  let heightFraction = profile.x;
  density *= profile.y;
//>>else
  let hForGradient = clamp(
    (heightFraction - wch.baseShiftFrac) /
      max(1.0 - wch.baseShiftFrac, 1e-3),
    0.0,
    1.0,
  );
  let heightGradient = cloudChannelsGradient(hForGradient, wch);
  density *= heightGradient;
//>>endif
//>>ifdef CLOUD_WEATHER_MATERIAL
  let genusFibre = cloudWeatherFibreFactor(samplePos, heightFraction, wch.material, 0.0, worldPos);
//>>else
  let genusFibre = genusFibreFactor(samplePos, heightFraction);
//>>endif
//>>ifdef CLOUD_REGIONAL_FORMATION_GUIDE
  density *= genusFibre * cloudRegionalFormationFactor(worldPos, heightFraction, deckBottom, deckTop, density);
//>>else
  density *= genusFibre;
//>>endif
  return density *
    cloud.densityMultiplier *
    cloud.profileDensityScale *
    wch.densityScale *
    mammatusFactor(samplePos, heightFraction) *
    speciesFactor(samplePos, heightFraction) *
    featureFactor(samplePos, heightFraction);
}
//>>endif

// One evaluation of coverage, base noise, vertical profile and every morphology
// factor. The adaptive fine path reuses this same macro sample for both the
// conservative base oracle and the eroded full density, so the weather, noise
// and morphology work is paid once rather than twice, and `base >= full` becomes
// structural instead of a convention two call sites have to keep.
struct CloudMacroSample {
//>>ifdef CLOUD_WEATHER_MATERIAL
  material: CloudWeatherMaterial,
//>>else
//>>endif
  preErosion: f32,
  densityFactor: f32,
  coordinates: CloudDensityCoordinates,
  morphologyCoordinate: vec3<f32>,
  detailMipLevel: f32,
//>>ifdef CLOUD_WEATHER_VERTICAL
  profileHeight: f32,
//>>else
//>>endif
};

fn cloudWindOffset() -> vec3<f32> {
  return cloudWindOffsetEnu(cloud.cameraPosition);
}

//>>ifdef CLOUD_REALIZED_PREVIEW
//>>else
fn cloudMacroSampleAt(
  worldPos: vec3<f32>,
  inputCoordinates: CloudDensityCoordinates,
  inputMorphologyCoordinate: vec3<f32>,
//>>ifdef CLOUD_WEATHER_VERTICAL
  shellHeightFraction: f32,
//>>else
  heightFraction: f32,
//>>endif
  deckBottom: f32,
  deckTop: f32,
  footprintMeters: f32,
) -> CloudMacroSample {
//>>ifdef CLOUD_GEOGRAPHIC_WIND
  // All view and lighting probes enter with unadvected coordinates. Apply the
  // same geographic material backtrace once, independently at each position.
  let materialOffset = cloudMaterialNoiseOffset(worldPos);
  let coordinates = advanceCloudDensityCoordinates(inputCoordinates, materialOffset, cloud.puffSize);
  let morphologyCoordinate = inputMorphologyCoordinate + materialOffset;
//>>else
  let coordinates = inputCoordinates;
  let morphologyCoordinate = inputMorphologyCoordinate;
//>>endif
  // Weather remains anchored to its published geographic slice.
//>>ifdef CLOUD_WEATHER_POPULATIONS
  let populationWeather = cloudPopulationWeather(worldPos, inputCoordinates.population);
//>>else
//>>endif
  var effectiveCoverage = cloud.coverage;
  var wch = makeWeatherChannels(1.0, 0.0, cloud.profileShape);
  if (cloud.weatherMapEnabled > 0.5) {
//>>ifdef CLOUD_WEATHER_POPULATIONS
    let wsample = populationWeather.control;
//>>else
    let wuv = worldToWeatherUV(worldPos);
//>>ifdef CLOUD_WEATHER_TRANSITION
    let wsample = cloudWeatherTransitionSample(wuv);
//>>else
    let wsample = textureSampleLevel(weatherTex, weatherSampler, wuv, 0, 0.0);
//>>endif
//>>endif
    effectiveCoverage = clamp(wsample.r * cloud.weatherStrength, 0.0, 1.0);
    wch = decodeWeatherChannels(wsample.gba, deckTop - deckBottom);
  }
//>>ifdef CLOUD_REGIONAL_WEATHER_COVERAGE
  effectiveCoverage = cloudRegionalCoverageOverride(worldPos, effectiveCoverage);
//>>endif

//>>ifdef CLOUD_SPATIAL_OCCUPANCY
  if (cloudSpatialSampleEmpty(coordinates.canonical, footprintMeters, effectiveCoverage)) {
    return CloudMacroSample(
//>>ifdef CLOUD_WEATHER_MATERIAL
      cloudDefaultWeatherMaterial(),
//>>else
//>>endif
      0.0, 0.0, coordinates, morphologyCoordinate, 0.0,
//>>ifdef CLOUD_WEATHER_VERTICAL
      0.0,
//>>else
//>>endif
    );
  }
//>>else
//>>endif
//>>ifdef CLOUD_MORPHOLOGY_BASE_ONLY
//>>endif
  var mipLevels = CloudNoiseMipLevels(0.0, 0.0, 0.0);
//>>ifdef CLOUD_WEATHER_MATERIAL
  var materialPopulation = -1;
//>>ifdef CLOUD_WEATHER_POPULATIONS
  materialPopulation = inputCoordinates.population;
//>>else
//>>endif
  wch.material = cloudWeatherMaterialAt(worldPos, materialPopulation, cloudWeatherMaterialCoverage(worldPos, materialPopulation));
  wch.densityScale *= wch.material.shape.z;
//>>else
//>>endif
  var density: f32;
//>>ifdef CLOUD_NOISE_BAKED_ONLY
  mipLevels = cloudDensityMipLevels(footprintMeters);
  density = bakedBase(coordinates, mipLevels);
//>>else
  if (noiseBakedEnabled()) {
    mipLevels = cloudDensityMipLevels(footprintMeters);
    density = bakedBase(coordinates, mipLevels);
  } else {
    density = fbmNoise(coordinates.canonical);
  }
//>>endif
  let orbitalMacroBlend = smoothstep(30000.0, 80000.0, cloud.cameraGeodeticHeight);
  density = cloudOrbitalMacroBase(worldPos, density, orbitalMacroBlend);
  // Low-altitude baked noise (mean 0.431) uses the power-law effective coverage
  // curve; in orbit with the live synoptic weather map, cloudOrbitalMacroBase
  // spans [0.14..1.0], so blend to a direct synoptic ramp that keeps clear
  // subtropical high bowls (ws.r < 0.08) crisp deep blue while letting frontal
  // comma heads & cold-front arcs read cleanly.
  let coverageThreshold = 1.0 - cloudEffectiveCoverage(effectiveCoverage);
  if (orbitalMacroBlend > 0.001 && cloud.weatherMapEnabled > 0.5) {
    // Feather thin outflow veils down to 0.012 coverage instead of a hard 0.05 cutout knee.
    let orbThreshold = 1.0 - pow(clamp((effectiveCoverage - 0.012) / 0.94, 0.0, 1.0), 0.74);
    density = mix(
      density,
      clamp(density - (orbThreshold - coverageThreshold), 0.0, 1.0),
      orbitalMacroBlend,
    );
  }
  density = cloudCoverageGate(density, coverageThreshold);
//>>ifdef CLOUD_WEATHER_MATERIAL
  density = cloudWeatherVarianceBudget(density, coverageThreshold, wch.material);
//>>else
  density = applyGenusBaseVarianceBudget(density, coverageThreshold);
//>>endif

//>>ifdef CLOUD_WEATHER_VERTICAL
//>>ifdef CLOUD_WEATHER_POPULATIONS
  let profile = cloudPopulationProfile(mix(deckBottom, deckTop, shellHeightFraction), wch, populationWeather, inputCoordinates.population);
//>>else
  let profile = cloudRegionalProfile(worldPos, mix(deckBottom, deckTop, shellHeightFraction), wch);
//>>endif
  let heightFraction = profile.x;
  density *= profile.y;
//>>else
  let hForGradient = clamp(
    (heightFraction - wch.baseShiftFrac) /
      max(1.0 - wch.baseShiftFrac, 1e-3),
    0.0,
    1.0,
  );
  density *= cloudChannelsGradient(hForGradient, wch);
//>>endif
//>>ifdef CLOUD_WEATHER_MATERIAL
  let genusFibre = cloudWeatherFibreFactor(morphologyCoordinate, heightFraction, wch.material, 0.0, worldPos);
//>>else
  let genusFibre = genusFibreFactor(morphologyCoordinate, heightFraction);
//>>endif
//>>ifdef CLOUD_REGIONAL_FORMATION_GUIDE
  density *= genusFibre * cloudRegionalFormationFactor(worldPos, heightFraction, deckBottom, deckTop, density);
//>>else
  density *= genusFibre;
//>>endif

  let factor =
    cloud.densityMultiplier *
    cloud.profileDensityScale *
    wch.densityScale *
    mammatusFactor(morphologyCoordinate, heightFraction) *
    speciesFactor(morphologyCoordinate, heightFraction) *
    featureFactor(morphologyCoordinate, heightFraction);
  return CloudMacroSample(
//>>ifdef CLOUD_WEATHER_MATERIAL
    wch.material,
//>>else
//>>endif
    density,
    factor,
    coordinates,
    morphologyCoordinate,
    mipLevels.detail,
//>>ifdef CLOUD_WEATHER_VERTICAL
    heightFraction,
//>>else
//>>endif
  );
}
//>>endif

fn cloudBaseFromMacro(sample: CloudMacroSample) -> f32 {
  return sample.preErosion * sample.densityFactor;
}

fn cloudDensityFromMacro(
  sample: CloudMacroSample,
//>>ifdef CLOUD_WEATHER_VERTICAL
  shellHeightFraction: f32,
//>>else
  heightFraction: f32,
//>>endif
) -> f32 {
//>>ifdef CLOUD_SPATIAL_OCCUPANCY
  if (sample.densityFactor == 0.0) { return 0.0; }
//>>else
//>>endif
//>>ifdef CLOUD_WEATHER_VERTICAL
  let heightFraction = sample.profileHeight;
//>>else
//>>endif
//>>ifdef CLOUD_NOISE_BAKED_ONLY
//>>endif
  var density = sample.preErosion;
  var detailPos = sample.coordinates.detail;
  if (cloud.curlAmplitude > 0.0) {
    let warp = curlNoise3(
      sample.morphologyCoordinate * cloud.curlFrequency
    ) * (cloud.curlAmplitude * 2.0);
    detailPos = detailPos + warp;
  }
  let detail = textureSampleLevel(
    cloudDetailTex,
    cloudNoiseSampler,
    detailPos,
    sample.detailMipLevel,
  );
  let worleyDetail = 1.0 - detail.r;
//>>ifdef CLOUD_WEATHER_MATERIAL
  let orbitalErosionFade = mix(1.0, 0.48, smoothstep(30000.0, 80000.0, cloud.cameraGeodeticHeight));
  let erosionLo = worleyDetail * cloud.erosionStrength * orbitalErosionFade * cloudWeatherErosionWeight(heightFraction, sample.material);
//>>else
  let orbitalErosionFade = mix(1.0, 0.48, smoothstep(30000.0, 80000.0, cloud.cameraGeodeticHeight));
  let erosionLo =
    worleyDetail * cloud.erosionStrength * orbitalErosionFade *
    genusErosionDepthScale() *
    genusErosionHeightWeight(heightFraction);
//>>endif
//>>ifdef CLOUD_DENSITY_MOMENTS
  density = cloudErodedDensity(density, erosionLo);
//>>else
  density = clamp(remap(density, erosionLo, 1.0, 0.0, 1.0), 0.0, 1.0);
//>>endif
  return density * sample.densityFactor;
}

//>>ifdef CLOUD_TOROIDAL_CLIPMAP
fn cloudDensityFromMacroClipmap(
  sample: CloudMacroSample,
  erosionH: f32,
  clipDensity: f32,
  clipWeight: f32,
  orbitalBlend: f32,
  activeFrontDeck: bool,
) -> f32 {
//>>ifdef CLOUD_SPATIAL_OCCUPANCY
  if (sample.densityFactor == 0.0) { return 0.0; }
//>>endif
  var density = sample.preErosion;
  var detailPos = sample.coordinates.detail;
  if (cloud.curlAmplitude > 0.0) {
    let warp = curlNoise3(
      sample.morphologyCoordinate * cloud.curlFrequency
    ) * (cloud.curlAmplitude * 2.0);
    detailPos = detailPos + warp;
  }
  let detail = textureSampleLevel(
    cloudDetailTex,
    cloudNoiseSampler,
    detailPos,
    sample.detailMipLevel,
  );
  // Zero-extra-fetch cauliflower Worley carving with MIP-gated high octaves so
  // distant 10-60 km towers stay silky billowing lobes with zero Nyquist dots.
  let hfFade = 1.0 - smoothstep(1.0, 2.6, sample.detailMipLevel);
  let billowFbm =
    detail.r * (1.0 - 0.32 * hfFade) +
    detail.g * (0.24 * hfFade) +
    detail.b * (0.08 * hfFade);
  let lowAltWeight = clipWeight * (1.0 - smoothstep(0.05, 0.35, orbitalBlend));
  let worleyDetail = mix(1.0 - detail.r, 1.0 - billowFbm, lowAltWeight);
  let orbitalErosionFade = mix(1.0, 0.48, smoothstep(30000.0, 80000.0, cloud.cameraGeodeticHeight));
  // Preserve solid convective cores while carving crisp exterior cauliflower lobes
  // deeply into the outer 55% of the Dimensional Profile shell.
  let skinCarve = mix(1.0, 0.44, smoothstep(0.22, 0.78, clipDensity));
  let frontFloor = select(0.26, 0.36, activeFrontDeck);
  let effErosion = mix(
    cloud.erosionStrength,
    max(cloud.erosionStrength, frontFloor) * skinCarve,
    lowAltWeight,
  );
//>>ifdef CLOUD_WEATHER_MATERIAL
  let heightWeight = mix(
    cloudWeatherErosionWeight(erosionH, sample.material),
    mix(0.68, 1.05, clamp(erosionH, 0.0, 1.0)),
    lowAltWeight * select(0.40, 0.75, activeFrontDeck),
  );
  let erosionLo = worleyDetail * effErosion * orbitalErosionFade * heightWeight;
//>>else
  let heightWeight = mix(
    genusErosionDepthScale() * genusErosionHeightWeight(erosionH),
    mix(0.68, 1.05, clamp(erosionH, 0.0, 1.0)),
    lowAltWeight * select(0.40, 0.75, activeFrontDeck),
  );
  let erosionLo = worleyDetail * effErosion * orbitalErosionFade * heightWeight;
//>>endif
//>>ifdef CLOUD_DENSITY_MOMENTS
  density = cloudErodedDensity(density, erosionLo);
//>>else
  density = clamp(remap(density, erosionLo, 1.0, 0.0, 1.0), 0.0, 1.0);
//>>endif
  return density * sample.densityFactor;
}
//>>endif

fn cloudDensityAtCoordinates(
  worldPos: vec3<f32>,
  coordinates: CloudDensityCoordinates,
  morphologyCoordinate: vec3<f32>,
  heightFraction: f32,
  deckBottom: f32,
  deckTop: f32,
  footprintMeters: f32,
) -> f32 {
//>>ifdef CLOUD_DENSITY_SAMPLE_CACHE
  let cached = cloudCachedDensity(coordinates.canonical / CLOUD_DENSITY_WORLD_TO_NOISE,
    deckBottom, deckTop, footprintMeters, heightFraction);
  if (cached.y >= 1.0) { return cached.x; }
//>>else
//>>endif
  let macroSample = cloudMacroSampleAt(
    worldPos, coordinates, morphologyCoordinate,
    heightFraction, deckBottom, deckTop, footprintMeters
  );
//>>ifdef CLOUD_DENSITY_SAMPLE_CACHE
  return mix(cloudDensityFromMacro(macroSample, heightFraction), cached.x, cached.y);
//>>else
//>>ifdef CLOUD_REGIONAL_CONDENSATE
  let relSamplePos = select(
    (worldPos - cloud.encodedCameraHigh) - cloud.encodedCameraLow,
    coordinates.canonical / CLOUD_DENSITY_WORLD_TO_NOISE,
    highPrecisionEnabled(),
  );
  let condSample = cloudRegionalCondensateSample(worldPos, relSamplePos, deckBottom, deckTop, heightFraction);
  let baseMacroDensity = cloudDensityFromMacro(macroSample, heightFraction);
  let targetCondDensity = select(
    condSample.x,
    max(baseMacroDensity, condSample.x * 0.65),
    baseMacroDensity > 0.001,
  );
  return mix(baseMacroDensity, targetCondDensity, condSample.y);
//>>else
  return cloudDensityFromMacro(macroSample, heightFraction);
//>>endif
//>>endif
}

// Raw-world wrappers keep the non-relative-to-eye route on the same mathematical
// density field. They are the explicit `cloudHighPrecision = false` escape path
// and the same-build oracle for the camera-relative twin below, which is what
// the shadow producer reads through. `cloudDensity` itself has no caller —
// `cloudDensityWithFootprint` is the one the escape path reaches — and is kept
// as the zero-footprint entry point of that pair; the shader compiler strips an
// uncalled function, so it costs nothing at runtime.
//>>ifdef CLOUD_REALIZED_PREVIEW
//>>else
fn cloudDensity(
  worldPos: vec3<f32>,
  heightFraction: f32,
  deckBottom: f32,
  deckTop: f32,
) -> f32 {
  if (!planetDensityEnabled() || !noiseBakedEnabled()) {
//>>ifdef CLOUD_REGIONAL_CONDENSATE
    let relSamplePos = (worldPos - cloud.encodedCameraHigh) - cloud.encodedCameraLow;
    let condSample = cloudRegionalCondensateSample(worldPos, relSamplePos, deckBottom, deckTop, heightFraction);
    return mix(legacyCloudDensity(worldPos, heightFraction, deckBottom, deckTop), condSample.x, condSample.y);
//>>else
    return legacyCloudDensity(
      worldPos, heightFraction, deckBottom, deckTop
    );
//>>endif
  }
  let windOffset = cloudWindOffset();
  let coordinates = cloudDensityCoordinatesAtWorld(worldPos, windOffset);
  let morphologyCoordinate =
    cloudMorphologyCoordinateAtWorld(worldPos, windOffset);
  return cloudDensityAtCoordinates(
    worldPos, coordinates, morphologyCoordinate,
    heightFraction, deckBottom, deckTop, 0.0
  );
}
//>>endif

//>>ifdef CLOUD_REALIZED_PREVIEW
//>>else
fn cloudDensityWithFootprint(
  worldPos: vec3<f32>,
  heightFraction: f32,
  deckBottom: f32,
  deckTop: f32,
  footprintMeters: f32,
) -> f32 {
  if (!planetDensityEnabled() || !noiseBakedEnabled()) {
//>>ifdef CLOUD_REGIONAL_CONDENSATE
    let relSamplePos = (worldPos - cloud.encodedCameraHigh) - cloud.encodedCameraLow;
    let condSample = cloudRegionalCondensateSample(worldPos, relSamplePos, deckBottom, deckTop, heightFraction);
    return mix(legacyCloudDensity(worldPos, heightFraction, deckBottom, deckTop), condSample.x, condSample.y);
//>>else
    return legacyCloudDensity(
      worldPos, heightFraction, deckBottom, deckTop
    );
//>>endif
  }
  let windOffset = cloudWindOffset();
  let coordinates = cloudDensityCoordinatesAtWorld(worldPos, windOffset);
  let morphologyCoordinate =
    cloudMorphologyCoordinateAtWorld(worldPos, windOffset);
  return cloudDensityAtCoordinates(
    worldPos, coordinates, morphologyCoordinate,
    heightFraction, deckBottom, deckTop, footprintMeters
  );
}
//>>endif

// The camera-relative twin of cloudDensityWithFootprint, and the density entry
// point the beer-shadow-map producer uses.
//
// The visible march reconstructs its domains from CPU-`f64` origin phases plus a
// small camera-relative displacement. Reconstructing a full-ECEF `vec3<f32>`
// sample and rebuilding the periodic texture domains from that instead is a
// different approximation of the same field, and a shadow cast from a
// differently-approximated field does not line up with the rendered cloud, so
// both go through this one owner.
//
// `relativePos` is the sample position relative to the camera — the frame
// `encodedCameraHigh/Low` and the origin phases are anchored at. The world
// position is reconstructed in high-then-low order for the geographic weather
// lookup alone.
//>>ifdef CLOUD_REALIZED_PREVIEW
//>>else
fn cloudDensityRelativeWithFootprint(
  relativePos: vec3<f32>,
  centerHigh: vec3<f32>,
  centerLow: vec3<f32>,
  heightFraction: f32,
  deckBottom: f32,
  deckTop: f32,
  footprintMeters: f32,
) -> f32 {
  let worldPos = (relativePos - centerHigh) - centerLow;
  if (!planetDensityEnabled() || !noiseBakedEnabled()) {
//>>ifdef CLOUD_REGIONAL_CONDENSATE
    let condSample = cloudRegionalCondensateSample(worldPos, relativePos, deckBottom, deckTop, heightFraction);
    return mix(legacyCloudDensity(worldPos, heightFraction, deckBottom, deckTop), condSample.x, condSample.y);
//>>else
    return legacyCloudDensity(
      worldPos, heightFraction, deckBottom, deckTop
    );
//>>endif
  }
  let coordinates = cloudDensityCoordinatesAtRelative(relativePos);
  let morphologyCoordinate = cloudMorphologyCoordinateAtRelative(relativePos);
  return cloudDensityAtCoordinates(
    worldPos, coordinates, morphologyCoordinate,
    heightFraction, deckBottom, deckTop, footprintMeters
  );
}
//>>endif

// The cheap no-erosion base oracle in standalone form, for empty-space skipping
// in a shadow march. It has no caller: the visible march reaches the same
// quantity through `cloudBaseFromMacro`, and the shadow map does not yet skip
// empty space. It is kept because that skipping needs this shape rather than the
// macro-sample one, and the shader compiler strips an uncalled function.
//>>ifdef CLOUD_REALIZED_PREVIEW
//>>else
fn cloudBaseDensity(
  worldPos: vec3<f32>,
  heightFraction: f32,
  deckBottom: f32,
  deckTop: f32,
) -> f32 {
  if (!planetDensityEnabled() || !noiseBakedEnabled()) {
    return legacyCloudBaseDensity(
      worldPos, heightFraction, deckBottom, deckTop
    );
  }
  let windOffset = cloudWindOffset();
  let coordinates = cloudDensityCoordinatesAtWorld(worldPos, windOffset);
  let morphologyCoordinate =
    cloudMorphologyCoordinateAtWorld(worldPos, windOffset);
  let macroSample = cloudMacroSampleAt(
    worldPos, coordinates, morphologyCoordinate,
    heightFraction, deckBottom, deckTop, 0.0
  );
  return cloudBaseFromMacro(macroSample);
}
//>>endif

// Ray-sphere intersection, sphere centred at the planet origin.
// The naive form `c = dot(ro,ro) - radius*radius` subtracts two ~4e13 f32
// values, since camera and shell are both ~6.4e6 m from the planet centre, so
// the discriminant loses about seven significant digits and the cloud-layer
// silhouette reads as fuzzy and shimmering at grazing angles from altitude. This
// stable form builds the closest-approach (perpendicular) vector first and
// squares that, so dot(cp,cp) carries the small perpendicular distance without
// the big-number cancellation, and the roots come back as tClosest ± halfChord
// with no -b + sqrtD cancellation. It returns the same (near, far) pair as the
// naive form, computed more precisely.
//
// Reference: Haines et al., "Precision Improvements for Ray/Sphere
// Intersection", Ray Tracing Gems ch. 7.
//
// A residual remains: near-radial rays still need `radius - |ro|`, a ~1e3 m
// difference of two ~6.4e6 m magnitudes that f32 cannot fully resolve, and
// removing it needs double-precision emulation from a high/low camera split.
// That residual is about a metre and has not been observed as an artifact.
//
// Ellipsoid shell math lives in CloudGeometryENU.wgsl; phase, cone light march,
// multi-octave Beer-Powder, and atmosphere LUT helpers live in CloudLightingAndTransport.wgsl.

// Per-deck march result. `hazed` is the LDR tone-mapped and aerial-hazed cloud
// color for this deck; `alpha` is 1 - transmittance, the deck's coverage. For a
// single shell the front-to-back composite over one deck reduces to
// `mix(sceneColor, hazed, alpha)`.
struct DeckResult {
  hazed: vec3<f32>,
  alpha: f32,
//>>ifdef CLOUD_MARCH_EMIT_RECONSTRUCTION
  // Per-sample reconstruction emission, present only in the emitting variant.
  // Register footprint is a static property of the module, so these two
  // accumulators and every line that touches them are deleted by the
  // preprocessor for the full-resolution march, the shadow map, the cascade
  // atlas and the god-ray mask, none of which read them.
  //
  //   frontDistance       nearest sample distance that actually contributed
  //                       extinction, metres; -1 when the deck contributed
  //                       nothing. This is the channel a mean depth cannot
  //                       provide for separated overlapping volumes.
  //   weightedDistanceSum Σ wᵢ·tᵢ over this deck's own transmittance weights,
  //                       where wᵢ = (1 - exp(-σᵢ·Δ)) · Tᵢ is the weight the
  //                       radiance accumulation already uses. Their sum is the
  //                       deck's alpha by construction, so the
  //                       transmittance-weighted mean distance is this divided
  //                       by `alpha` — an accumulation rather than an estimate
  //                       from an assumed uniform extinction.
  frontDistance: f32,
  weightedDistanceSum: f32,
//>>endif
};

// March one cloud shell [deckBottom, deckTop] along the view ray and return its
// tone-mapped, aerial-hazed color and alpha. The scene composite is the caller's,
// since it differs between the single shell and the front-to-back stack.
// `marchSamplePhase` of 0.5 samples interval midpoints; the jitter tier supplies
// a spatial or temporal phase instead. A ray that misses the shell, or whose
// layer is fully occluded by depth, returns alpha 0 and contributes nothing to
// the composite.
//>>ifdef CLOUD_REALIZED_PREVIEW
//>>else
fn marchDeck(
  rayOrigin: vec3<f32>,
  rayDir: vec3<f32>,
  sceneDepth: f32,
  deckBottom: f32,
  deckTop: f32,
  msOctaves: i32,
  centerHigh: vec3<f32>,
  centerLow: vec3<f32>,
  marchSamplePhase: f32,
) -> DeckResult {
//>>ifdef CLOUD_REGIONAL_WEATHER_COVERAGE
  let resolvedViewRay = resolveCloudViewRayGeometry(rayOrigin, rayDir, centerLow);
//>>endif
  var result: DeckResult;
  result.hazed = vec3<f32>(0.0);
  result.alpha = 0.0;
//>>ifdef CLOUD_MARCH_EMIT_RECONSTRUCTION
  // -1 is the contract's "no cloud on this ray" sentinel, and it must survive
  // every early return below (shell miss, depth occlusion, degenerate interval)
  // rather than reading as distance zero.
  result.frontDistance = -1.0;
  result.weightedDistanceSum = 0.0;
//>>endif

  // Cloud shells follow WGS84's oblate figure rather than using the equatorial
  // radius as a sphere at every latitude. Expand shell bounds automatically
  // when tall Nubis3 storm stamps (15 km Supercell Cb / Hurricane) are active,
  // while keeping the background cumulus profile inside [deckBottom, deckTop].
  var effDeckBottom = deckBottom;
  var effDeckTop = deckTop;
//>>ifdef CLOUD_TOROIDAL_CLIPMAP
  // Expand outer shell independently for convective 12 km synoptic cold-front
  // clipmap towers (`reserved5.x`) only when the 3D clipmap is active below
  // orbital altitude, plus hero storm stamps (`flagsAndStorms.y`) at any height.
  if (cloudClipmap.upAndWeight.w > 0.01 && cloudClipmap.reserved5.x > effDeckTop) {
    effDeckTop = cloudClipmap.reserved5.x;
  }
  if (cloudClipmap.flagsAndStorms.y > 0.5) {
    if (cloudClipmap.flagsAndStorms.w > effDeckTop) {
      effDeckTop = cloudClipmap.flagsAndStorms.w;
    }
    if (cloudClipmap.reserved0.x < effDeckBottom) {
      effDeckBottom = cloudClipmap.reserved0.x;
    }
  }
//>>endif
  let innerAxes = cloudShellAxes(effDeckBottom);
  let outerAxes = cloudShellAxes(effDeckTop);
  let innerInverseAxes = vec3<f32>(1.0) / innerAxes;
  let outerInverseAxes = vec3<f32>(1.0) / outerAxes;

  // Intersect the ray with the two oblate shell boundaries. The high-precision
  // branch works camera-relative from a high/low centre; the other branch works
  // in world coordinates. Both use the same WGS84 geometry.
  var tInner: vec2<f32>;
  var tOuter: vec2<f32>;
//>>ifdef CLOUD_REGIONAL_WEATHER_COVERAGE
  if (highPrecisionEnabled()) {
    tInner = rayEllipsoidIntersectRTE(resolvedViewRay.dir, centerHigh, resolvedViewRay.centerLow, innerAxes);
    tOuter = rayEllipsoidIntersectRTE(resolvedViewRay.dir, centerHigh, resolvedViewRay.centerLow, outerAxes);
  } else {
    tInner = rayEllipsoidIntersect(resolvedViewRay.origin, resolvedViewRay.dir, innerAxes);
    tOuter = rayEllipsoidIntersect(resolvedViewRay.origin, resolvedViewRay.dir, outerAxes);
  }
  if (tOuter.x < 0.0 && tOuter.y < 0.0) {
    return result;
  }
  var tStart: f32;
  var tEnd: f32;
  if (resolvedViewRay.isOrtho) {
    if (tInner.x < 0.0 && tInner.y > 0.0) {
      tStart = max(tInner.y, 0.0);
      tEnd = tOuter.y;
    } else if (tOuter.x >= 0.0) {
      tStart = max(tOuter.x, 0.0);
      tEnd = select(tOuter.y, min(tOuter.y, tInner.x), tInner.x > tStart);
    } else {
      tStart = 0.0;
      tEnd = select(tOuter.y, min(tOuter.y, tInner.x), tInner.x > 0.0);
    }
  } else {
    let cameraAltitude = cloud.cameraGeodeticHeight;
    if (cameraAltitude < effDeckBottom) {
      tStart = max(tInner.y, 0.0);
      tEnd = tOuter.y;
    } else if (cameraAltitude > effDeckTop) {
      tStart = max(tOuter.x, 0.0);
      tEnd = select(tOuter.y, min(tOuter.y, tInner.x), tInner.x > tStart);
    } else {
      tStart = 0.0;
      tEnd = select(tOuter.y, min(tOuter.y, tInner.x), tInner.x > 0.0);
    }
  }
//>>ifdef CLOUD_REVERSE_Z_DEPTH
  if (sceneDepth > 0.0) {
    let cameraForward = normalize(-cloud.inverseView[2].xyz);
    let safeNear = max(cloud.nearPlane, 1.0e-4);
    let safeFar = max(cloud.farPlane, safeNear + 1.0);
    if (resolvedViewRay.isOrtho) {
      let tSceneHit = max(0.0, (1.0 - clamp(sceneDepth, 0.0, 1.0)) * (safeFar - safeNear));
      tEnd = min(tEnd, tSceneHit);
    } else {
      let nearOverFar = safeNear / safeFar;
      let eyeDist = safeNear / max(nearOverFar + sceneDepth * (1.0 - nearOverFar), 1.0e-12);
      let tSceneHit = eyeDist / max(dot(rayDir, cameraForward), 1e-6);
      tEnd = min(tEnd, tSceneHit);
    }
  }
//>>else
  if (sceneDepth < 0.999999) {
    let cameraForward = normalize(-cloud.inverseView[2].xyz);
    let eyeDist = logDepthToEyeDistance(sceneDepth, cloud.nearPlane, cloud.farPlane);
    if (resolvedViewRay.isOrtho) {
      let tSceneHit = max(0.0, eyeDist - max(cloud.nearPlane, 0.0));
      tEnd = min(tEnd, tSceneHit);
    } else {
      let tSceneHit = eyeDist / max(dot(rayDir, cameraForward), 1e-6);
      tEnd = min(tEnd, tSceneHit);
    }
  }
//>>endif
  if (cloud.maxRayDistance > 0.0) {
    tEnd = min(tEnd, cloud.maxRayDistance);
  }
  if (tStart >= tEnd || tEnd <= 0.0) {
    return result;
  }
  let steps = i32(cloud.maxSteps);
  let sunDir = normalize(cloud.sunDirection);
  let cosTheta = dot(resolvedViewRay.dir, sunDir);
//>>else
  if (highPrecisionEnabled()) {
    tInner = rayEllipsoidIntersectRTE(rayDir, centerHigh, centerLow, innerAxes);
    tOuter = rayEllipsoidIntersectRTE(rayDir, centerHigh, centerLow, outerAxes);
  } else {
    tInner = rayEllipsoidIntersect(rayOrigin, rayDir, innerAxes);
    tOuter = rayEllipsoidIntersect(rayOrigin, rayDir, outerAxes);
  }

  // No intersection with the shell — transparent (no contribution).
  if (tOuter.x < 0.0 && tOuter.y < 0.0) {
    return result;
  }

  // The CPU already has the f64 WGS84 Cartographic height. Reusing it avoids a
  // per-deck GPU conversion, and avoids the polar misclassification a spherical
  // `length(p) - planetRadius` height would produce.
  let cameraAltitude = cloud.cameraGeodeticHeight;
  var tStart: f32;
  var tEnd: f32;

  if (cameraAltitude < effDeckBottom) {
    // Below clouds: cross the inner boundary before entering the cloud shell.
    tStart = max(tInner.y, 0.0);
    tEnd = tOuter.y;
  } else if (cameraAltitude > effDeckTop) {
    // A ray may cross the outer shell without reaching the inner boundary.
    tStart = max(tOuter.x, 0.0);
    tEnd = select(tOuter.y, min(tOuter.y, tInner.x), tInner.x > tStart);
  } else {
    // Stop at the first forward boundary, whether the ray points in or out.
    tStart = 0.0;
    tEnd = select(tOuter.y, min(tOuter.y, tInner.x), tInner.x > 0.0);
  }

  // Depth occlusion. Stop the march at opaque scene geometry — globe, terrain,
  // tiles — so clouds do not render through the Earth. `sceneDepth` is the
  // renderer-wide log depth; convert its eye-axis distance to the normalized
  // ray parameter before clamping tEnd. Sky pixels carry the cleared far depth,
  // so no clamp applies and the full sky shell still marches. If terrain
  // sits in front of the whole layer, tEnd clamps below tStart and the early-out
  // below returns transparent. Nothing writes depth: clouds are a translucent
  // over-composite.
//>>ifdef CLOUD_REVERSE_Z_DEPTH
  if (sceneDepth > 0.0) {
    let cameraForward = normalize(-cloud.inverseView[2].xyz);
    let safeNear = max(cloud.nearPlane, 1.0e-4);
    let safeFar = max(cloud.farPlane, safeNear + 1.0);
    let nearOverFar = safeNear / safeFar;
    let eyeDist = safeNear / max(nearOverFar + sceneDepth * (1.0 - nearOverFar), 1.0e-12);
    let tSceneHit = eyeDist / max(dot(rayDir, cameraForward), 1e-6);
    tEnd = min(tEnd, tSceneHit);
  }
//>>else
  if (sceneDepth < 0.999999) {
    let cameraForward = normalize(-cloud.inverseView[2].xyz);
    let tSceneHit = logDepthToEyeDistance(sceneDepth, cloud.nearPlane, cloud.farPlane) /
      max(dot(rayDir, cameraForward), 1e-6);
    tEnd = min(tEnd, tSceneHit);
  }
//>>endif

  // Far cap. Stop the march past a distance where the cloud shell subtends a
  // fraction of a pixel, since those samples cost full march budget for
  // sub-pixel return. At 0 the guard is false and tEnd is untouched.
  if (cloud.maxRayDistance > 0.0) {
    tEnd = min(tEnd, cloud.maxRayDistance);
  }

  if (tStart >= tEnd || tEnd <= 0.0) {
    return result; // transparent (this deck contributes nothing)
  }

  // Cloud march
  let steps = i32(cloud.maxSteps);
  let sunDir = normalize(cloud.sunDirection);
  let cosTheta = dot(rayDir, sunDir);
//>>endif
  // Orbital fast path: smoothly reduce step budget from full volumetric march
  // to <= 8 steps (ordinary) / <= 12 steps (hero storm) across 30..80 km altitude.
  let orbitalBlend = smoothstep(30000.0, 80000.0, cloud.cameraGeodeticHeight);
  var orbitalStormHero = false;
//>>ifdef CLOUD_TOROIDAL_CLIPMAP
  orbitalStormHero = cloudClipmap.flagsAndStorms.y > 0.5;
//>>endif
  let orbitalSteps = min(steps, select(8, 12, orbitalStormHero));
  let effectiveSteps = max(i32(round(mix(f32(steps), f32(orbitalSteps), orbitalBlend))), 4);
  let layerThickness = effDeckTop - effDeckBottom;

  // Adaptive coarse-to-fine march with empty-space skipping. The skip oracle is
  // a cheap, smooth, conservative low-detail density — the base shape, with no
  // Worley and no detail fetch: coarse jumps probe only that through empty
  // space; on the first base hit the march backs up one coarse step and refines
  // to steps four times smaller; it snaps back to coarse only once the base
  // shape is gone. Driving the skip from the full density instead truncates
  // clouds, because an erosion pocket has zero full density while the cloud
  // continues through it. Fine samples integrate the full eroded density on the
  // same grid a fixed march would use — fineStep is that march's step size, and
  // the back-up keeps the fine grid aligned to tStart + k·fineStep — so the
  // image is the fixed march's, with cheap base taps replacing full taps over
  // empty space at a quarter of the count. `maxSteps` governs the fine budget.
  var marchLength = tEnd - tStart;
  var stormActiveDeck = false;
  var activeFrontDeck = false;
//>>ifdef CLOUD_TOROIDAL_CLIPMAP
  stormActiveDeck = cloudClipmap.flagsAndStorms.y > 0.5 && orbitalBlend < 0.25;
  activeFrontDeck = cloudClipmap.upAndWeight.w > 0.25 && effDeckTop > deckTop + 500.0 && orbitalBlend < 0.25;
//>>endif
  let frontFineStep = stormActiveDeck;
  if (activeFrontDeck) {
    tEnd = min(tEnd, tStart + 145000.0);
    marchLength = max(tEnd - tStart, 1.0);
  }
  let rawGrowthExponent = clamp(log(max(cloud.marchStepGrowth, 1.0)) * f32(effectiveSteps), 0.0, 8.0);
  let growthExponent = select(rawGrowthExponent, min(rawGrowthExponent, 1.15), activeFrontDeck);
  var interval = 0.0;
  var processedInterval = 0.0;
  // Coarse probes span four intervals of the same near-to-far distribution.

  var transmittance: f32 = 1.0;
  var weightedColor = vec3<f32>(0.0);
  var visibleDistanceSum = 0.0;
  var visibleAltitudeSum = 0.0;
//>>ifdef CLOUD_DENSITY_MOMENTS
  var filteredOpticalMoments = vec3<f32>(0.0);
  var filteredOccupied = 0.0;
  var filteredTransmittance = 1.0;
//>>else
//>>endif

  var t: f32 = tStart;
  var tProcessed: f32 = tStart; // furthest point already examined at fine resolution
  var fine: bool = tStart <= layerThickness || orbitalBlend > 0.25;
  var emptyRun: i32 = 0;
  var guard: i32 = 0;
  // Uniform half-interval stepping throughout hero storm & active convective front
  // decks eliminates step-size discontinuities and far-anvil diagonal stippling.
  var nextFineStepFrac: f32 = select(1.0, 0.5, frontFineStep);
  let maxIter: i32 = steps * 3; // permanent loop sentinel (coarse skips + fine)
  let windOffset = cloudWindOffset();
  let usePlanetDensity = planetDensityEnabled() && noiseBakedEnabled();
  // The camera-relative density coordinate is affine along this view ray.
  // Transform each per-metre increment once per pixel, rather than paying three
  // mat3 multiplies on every (often empty) march probe.
//>>ifdef CLOUD_REGIONAL_WEATHER_COVERAGE
  let rayNoisePerMeter = resolvedViewRay.dir * CLOUD_DENSITY_WORLD_TO_NOISE;
  let orthoNoiseOffset = resolvedViewRay.orthoOffset * CLOUD_DENSITY_WORLD_TO_NOISE;
  var orthoShapePhaseOffset = vec3<f32>(0.0);
  var orthoWarpPhaseOffset = vec3<f32>(0.0);
  var orthoDetailPhaseOffset = vec3<f32>(0.0);
//>>else
  let rayNoisePerMeter = rayDir * CLOUD_DENSITY_WORLD_TO_NOISE;
//>>endif
  var shapeRayPhasePerMeter = vec3<f32>(0.0);
  var warpRayPhasePerMeter = vec3<f32>(0.0);
  var detailRayPhasePerMeter = vec3<f32>(0.0);
  if (usePlanetDensity && highPrecisionEnabled()) {
//>>ifdef CLOUD_REGIONAL_WEATHER_COVERAGE
    orthoShapePhaseOffset =
      CLOUD_DENSITY_SHAPE_ROTATION *
      (orthoNoiseOffset * cloud.puffSize);
    orthoWarpPhaseOffset =
      CLOUD_DENSITY_WARP_ROTATION *
      (orthoNoiseOffset * cloud.puffSize * CLOUD_DENSITY_WARP_RATIO);
    orthoDetailPhaseOffset =
      CLOUD_DENSITY_DETAIL_ROTATION *
      (orthoNoiseOffset * CLOUD_DENSITY_DETAIL_RATIO);
//>>endif
    shapeRayPhasePerMeter =
      CLOUD_DENSITY_SHAPE_ROTATION *
      (rayNoisePerMeter * cloud.puffSize);
    warpRayPhasePerMeter =
      CLOUD_DENSITY_WARP_ROTATION *
      (
        rayNoisePerMeter *
        cloud.puffSize *
        CLOUD_DENSITY_WARP_RATIO
      );
    detailRayPhasePerMeter =
      CLOUD_DENSITY_DETAIL_ROTATION *
      (rayNoisePerMeter * CLOUD_DENSITY_DETAIL_RATIO);
  }
//>>ifdef CLOUD_TOROIDAL_CLIPMAP
  var sunShapePhasePerMeter = vec3<f32>(0.0);
  if (usePlanetDensity && highPrecisionEnabled() && orbitalBlend < 0.35) {
    sunShapePhasePerMeter =
      CLOUD_DENSITY_SHAPE_ROTATION *
      ((sunDir * CLOUD_DENSITY_WORLD_TO_NOISE) * cloud.puffSize);
  }
//>>endif
//>>ifdef CLOUD_REGIONAL_CONDENSATE
//>>ifdef CLOUD_REGIONAL_WEATHER_COVERAGE
  let rayReachesCondensate = cloudRayMayReachCondensate(resolvedViewRay.orthoOffset, resolvedViewRay.dir);
//>>else
  let rayReachesCondensate = cloudRayMayReachCondensate(vec3<f32>(0.0), rayDir);
//>>endif
//>>endif

  // Hoisted once-per-ray orbital 3D ridge shading (sun-tangent synoptic +
  // mesoscale 6 km / 16 km relief) and wispy outflow classification.
  var orbitalRidgeOcc: f32 = 0.0;
  var orbitalRidgeFacing: f32 = 0.0;
  var orbitalWispMask: f32 = 0.0;
  if (orbitalBlend > 0.001) {
//>>ifdef CLOUD_REGIONAL_WEATHER_COVERAGE
    let orbitMidPos = resolvedViewRay.origin + resolvedViewRay.dir * (0.5 * (tStart + tEnd));
//>>else
    let orbitMidPos = rayOrigin + rayDir * (0.5 * (tStart + tEnd));
//>>endif
    let midLenSq = dot(orbitMidPos, orbitMidPos);
    if (midLenSq > 1.0e8) {
      let upMid = orbitMidPos * inverseSqrt(midLenSq);
      let sunHorizRaw = sunDir - upMid * dot(sunDir, upMid);
      let sunHorizLen = length(sunHorizRaw);
      let sunHorizGate = smoothstep(0.02, 0.25, sunHorizLen);
      let sunHoriz = select(
        vec3<f32>(1.0, 0.0, 0.0),
        sunHorizRaw / max(sunHorizLen, 1.0e-4),
        sunHorizLen > 1.0e-4,
      );
      let advPhase = vec3<f32>(cloud.windDirection.x, cloud.windDirection.y, 0.35)
        * (cloud.windSpeed * cloud.time * 1.0e-5);
      let m0 = cloudOrbitalPlanetaryFbm(upMid, advPhase);
      let m05 = cloudOrbitalPlanetaryFbm(normalize(orbitMidPos + sunHoriz * 6000.0), advPhase);
      let m1 = cloudOrbitalPlanetaryFbm(normalize(orbitMidPos + sunHoriz * 16000.0), advPhase);
      let mesoOcc = (max(0.0, m05 - m0) * 1.35 + max(0.0, m1 - m0) * 0.95) * sunHorizGate;
      let mesoFacing = clamp((m0 - m05) * 2.1 + (m0 - m1) * 1.1, -0.55, 0.65) * sunHorizGate;
      var synOcc: f32 = 0.0;
      var synFacing: f32 = 0.0;
      if (cloud.weatherMapEnabled > 0.5) {
        let wuv0 = worldToWeatherUV(orbitMidPos);
        let wuv1 = worldToWeatherUV(orbitMidPos + sunHoriz * 42000.0);
        let wuv2 = worldToWeatherUV(orbitMidPos + sunHoriz * 95000.0);
//>>ifdef CLOUD_WEATHER_TRANSITION
        let ws0 = cloudWeatherTransitionSample(wuv0);
        let ws1 = cloudWeatherTransitionSample(wuv1);
        let ws2 = cloudWeatherTransitionSample(wuv2);
//>>else
        let ws0 = textureSampleLevel(weatherTex, weatherSampler, wuv0, 0, 0.0);
        let ws1 = textureSampleLevel(weatherTex, weatherSampler, wuv1, 0, 0.0);
        let ws2 = textureSampleLevel(weatherTex, weatherSampler, wuv2, 0, 0.0);
//>>endif
        let h0 = clamp(ws0.r * cloud.weatherStrength, 0.0, 1.0) * (0.45 + 0.55 * ws0.g);
        let h1 = clamp(ws1.r * cloud.weatherStrength, 0.0, 1.0) * (0.45 + 0.55 * ws1.g);
        let h2 = clamp(ws2.r * cloud.weatherStrength, 0.0, 1.0) * (0.45 + 0.55 * ws2.g);
        synOcc = (max(0.0, h1 - h0) * 1.65 + max(0.0, h2 - h0) * 1.05) * sunHorizGate;
        synFacing = clamp((h0 - h1) * 2.8, -0.55, 0.65) * sunHorizGate;
        // Classify thin outflow, warm-front feather edges, and open-cell marine decks
        // for two-regime wispy orbital extinction (alpha ~0.18..0.58 vs dense cores ~0.95).
        let coreMass = clamp(ws0.r * cloud.weatherStrength, 0.0, 1.0) * (0.48 + 0.52 * ws0.g);
        orbitalWispMask = 1.0 - smoothstep(0.18, 0.52, coreMass);
      } else {
        orbitalWispMask = 1.0 - smoothstep(0.45, 0.78, m0);
      }
      orbitalRidgeOcc = synOcc + mesoOcc;
      orbitalRidgeFacing = clamp(synFacing * 0.7 + mesoFacing * 0.55, -0.55, 0.65);
    }
  }

  loop {
    if (t >= tEnd) { break; }
    if (transmittance < 0.01) { break; }
    guard = guard + 1;
    if (guard > maxIter) { break; }

    // Perspective growth uses normalized interval boundaries so refinement
    // revisits the same samples and the finite budget reaches the far boundary.
    let fineStepFrac = select(1.0, nextFineStepFrac, fine);
    let coarseSpan = select(select(4.0, 3.5, activeFrontDeck), 2.5, stormActiveDeck);
    let fineBoundary = tStart + cloudMarchIntervalBoundary(
      interval + fineStepFrac, f32(effectiveSteps), marchLength, tStart, layerThickness, growthExponent);
    let coarseBoundary = tStart + cloudMarchIntervalBoundary(
      interval + coarseSpan, f32(effectiveSteps), marchLength, tStart, layerThickness, growthExponent);
    let curFineStep = max(min(fineBoundary, tEnd) - t, 0.0001);
    let curCoarseStep = max(min(coarseBoundary, tEnd) - t, curFineStep);

//>>ifdef CLOUD_SPATIAL_OCCUPANCY
//>>ifdef CLOUD_REGIONAL_WEATHER_COVERAGE
    if (cloudSpatialSpanEmpty(resolvedViewRay.dir, t, min(coarseBoundary, tEnd))) {
      interval = min(interval + 4.0, f32(effectiveSteps));
      processedInterval = interval;
      t = min(coarseBoundary, tEnd);
      tProcessed = t;
      emptyRun = 0;
      continue;
    }
//>>else
    if (cloudSpatialSpanEmpty(rayDir, t, min(coarseBoundary, tEnd))) {
      interval = min(interval + 4.0, f32(effectiveSteps));
      processedInterval = interval;
      t = min(coarseBoundary, tEnd);
      tProcessed = t;
      emptyRun = 0;
      continue;
    }
//>>endif
//>>else
//>>endif
    let curStep = select(curCoarseStep, curFineStep, fine);
    // The sample phase shifts only the sample within the current interval. `t`,
    // `tProcessed`, the coarse backtracking and the interval bounds are
    // untouched, and the base and full density share this exact position.
    let sampleDistance = t + marchSamplePhase * curStep;
//>>ifdef CLOUD_REGIONAL_WEATHER_COVERAGE
    let sampleOffset = resolvedViewRay.dir * sampleDistance;
    let sampleCameraRelOffset = resolvedViewRay.orthoOffset + sampleOffset;
    let samplePos = resolvedViewRay.origin + sampleOffset;
    var heightFraction: f32;
    if (highPrecisionEnabled()) {
      heightFraction = ellipsoidShellHeightFractionRTE(
        sampleOffset, centerHigh, resolvedViewRay.centerLow,
        innerInverseAxes, outerInverseAxes
      );
    } else {
      heightFraction = ellipsoidShellHeightFraction(
        samplePos, innerInverseAxes, outerInverseAxes
      );
    }
    let orthoPixelMeters = 2.0 * abs(cloud.inverseProjection[1].y) / max(cloud.resolution.y, 1.0);
    let viewPixelFootprint = select(
      cloudViewPixelFootprint(sampleDistance, cloud.inverseProjection[1].y, cloud.resolution.y),
      orthoPixelMeters,
      resolvedViewRay.isOrtho,
    );
//>>else
    let sampleOffset = rayDir * sampleDistance;
    let samplePos = rayOrigin + sampleOffset;
    // Resolve the vertical profile against the same oblate boundaries used for
    // intersection. The world-space noise domain remains unchanged.
    var heightFraction: f32;
    if (highPrecisionEnabled()) {
      heightFraction = ellipsoidShellHeightFractionRTE(
        sampleOffset, centerHigh, centerLow,
        innerInverseAxes, outerInverseAxes
      );
    } else {
      heightFraction = ellipsoidShellHeightFraction(
        samplePos, innerInverseAxes, outerInverseAxes
      );
    }
//>>endif

    // Only the baked planet domain takes the single-evaluation macro route. The
    // live-noise and bit-13-off baked routes run the standalone functions above,
    // which is what makes them a same-build functionality oracle rather than
    // just a coordinate toggle.
    var densityCoordinates = CloudDensityCoordinates(
      vec3<f32>(0.0),
      vec3<f32>(0.0),
      vec3<f32>(0.0),
      vec3<f32>(0.0),

//>>ifdef CLOUD_WEATHER_POPULATIONS
0,
//>>else
//>>endif
);
    var morphologyCoordinate = vec3<f32>(0.0);
    var macroSample = CloudMacroSample(
//>>ifdef CLOUD_WEATHER_MATERIAL
      cloudDefaultWeatherMaterial(),
//>>else
//>>endif
      0.0,
      0.0,
      densityCoordinates,
      morphologyCoordinate,
      0.0,
//>>ifdef CLOUD_WEATHER_VERTICAL
      heightFraction,
//>>else
//>>endif
    );
    var base: f32 = 0.0;
    let sampleAltM = mix(effDeckBottom, effDeckTop, heightFraction);
    let deckHeightFraction = clamp(
      (sampleAltM - deckBottom) / max(deckTop - deckBottom, 1.0),
      0.0,
      1.0,
    );
    var clipmapSample = CloudClipmapSample(0.0, 0.0, 1.0, 0.0);
//>>ifdef CLOUD_PRIMARY_DENSITY_CACHE
//>>ifdef CLOUD_REGIONAL_WEATHER_COVERAGE
    let primaryDensity = cloudPrimaryDensityAt(sampleCameraRelOffset, deckBottom, deckTop,
      viewPixelFootprint,
      curFineStep, heightFraction, sampleDistance, fine);
//>>else
    let primaryDensity = cloudPrimaryDensityAt(sampleOffset, deckBottom, deckTop,
      cloudViewPixelFootprint(sampleDistance, cloud.inverseProjection[1].y, cloud.resolution.y),
      curFineStep, heightFraction, sampleDistance, fine);
//>>endif
//>>else
//>>endif
//>>ifdef CLOUD_DENSITY_MOMENTS
//>>ifdef CLOUD_REGIONAL_WEATHER_COVERAGE
    let distantDensity = cloudDistantDensityAt(
      samplePos, heightFraction, deckBottom, deckTop,
      viewPixelFootprint, resolvedViewRay.dir,
    );
//>>else
    let distantDensity = cloudDistantDensityAt(
      samplePos, heightFraction, deckBottom, deckTop,
      cloudViewPixelFootprint(sampleDistance, cloud.inverseProjection[1].y, cloud.resolution.y), rayDir,
    );
//>>endif
//>>else
//>>endif
    if (usePlanetDensity) {
      if (highPrecisionEnabled()) {
//>>ifdef CLOUD_REGIONAL_WEATHER_COVERAGE
        let relativeNoise = orthoNoiseOffset + rayNoisePerMeter * sampleDistance;
        densityCoordinates = CloudDensityCoordinates(
          relativeNoise,
          wrapCloudDensityDomain(
            cloud.densityShapeOriginPhase +
            orthoShapePhaseOffset +
            shapeRayPhasePerMeter * sampleDistance
          ),
          wrapCloudDensityDomain(
            cloud.densityWarpOriginPhase +
            orthoWarpPhaseOffset +
            warpRayPhasePerMeter * sampleDistance
          ),
          vec3<f32>(0.0),

//>>ifdef CLOUD_WEATHER_POPULATIONS
0,
//>>else
//>>endif
);
//>>else
        let relativeNoise = rayNoisePerMeter * sampleDistance;
        densityCoordinates = CloudDensityCoordinates(
          relativeNoise,
          wrapCloudDensityDomain(
            cloud.densityShapeOriginPhase +
            shapeRayPhasePerMeter * sampleDistance
          ),
          wrapCloudDensityDomain(
            cloud.densityWarpOriginPhase +
            warpRayPhasePerMeter * sampleDistance
          ),
          vec3<f32>(0.0),

//>>ifdef CLOUD_WEATHER_POPULATIONS
0,
//>>else
//>>endif
);
//>>endif
        morphologyCoordinate =
          cloud.densityMorphologyOriginHigh +
          (cloud.densityMorphologyOriginLow + relativeNoise);
      } else {
        densityCoordinates =
          cloudDensityCoordinatesAtWorld(samplePos, windOffset);
        morphologyCoordinate =
          cloudMorphologyCoordinateAtWorld(samplePos, windOffset);
      }
//>>ifdef CLOUD_DENSITY_MOMENTS
      if (distantDensity.blend < 1.0) {
//>>else
//>>endif
//>>ifdef CLOUD_PRIMARY_DENSITY_CACHE
      if (primaryDensity.y < 1.0) {
//>>else
//>>endif
//>>ifdef CLOUD_REGIONAL_WEATHER_COVERAGE
      macroSample = cloudMacroSampleAt(
        samplePos,
        densityCoordinates,
        morphologyCoordinate,
        deckHeightFraction,
        deckBottom,
        deckTop,
        select(
          cloudDensityLodFootprint(sampleDistance, cloud.inverseProjection[1].y, cloud.resolution.y, curFineStep),
          min(max(2.0 * abs(cloud.inverseProjection[1].y) / max(cloud.resolution.y, 1.0), 0.0), max(curFineStep, 0.0)),
          abs(cloud.inverseProjection[3][3] - 1.0) < 1.0e-3 && abs(cloud.inverseProjection[2][3]) < 1.0e-5 && abs(cloud.inverseProjection[2][2]) > 1.0e-3 && cloud.inverseProjection[3][2] < 0.0,
        ),
      );
//>>else
      macroSample = cloudMacroSampleAt(
        samplePos,
        densityCoordinates,
        morphologyCoordinate,
        deckHeightFraction,
        deckBottom,
        deckTop,
        // The pixel footprint, clamped to the fine interval: from orbit the pixel
        // is far wider than the interval and would blur the noise to its mean
        // before the coverage gate (see cloudDensityLodFootprint).
        cloudDensityLodFootprint(sampleDistance, cloud.inverseProjection[1].y, cloud.resolution.y, curFineStep),
      );
//>>endif
      // Keep non-convective background cumulus strictly within [deckBottom, deckTop]
      // BEFORE merging 3D clipmap cold-front towers (up to 12.5 km) so convective
      // fronts survive cleanly when effDeckTop > deckTop.
      if (effDeckTop > deckTop + 1.0 || effDeckBottom < deckBottom - 1.0) {
        let bgInBand = smoothstep(deckBottom - 150.0, deckBottom + 150.0, sampleAltM)
          * (1.0 - smoothstep(deckTop - 150.0, deckTop + 150.0, sampleAltM));
        macroSample.preErosion *= bgInBand;
      }
      base = cloudBaseFromMacro(macroSample);
      // Authoritatively fuse 3-ring 128x128x32 Nubis3 Dimensional-Profile clipmap
      // once on the primary view march (avoids 6x duplication inside lightMarchCone).
      // Inside the authoritative Ring 0/1 footprint (weight -> 1.0), clipGate guarantees
      // clipmap == 0 => nonStormBase == 0 so metric 3D SDF sphere-tracing never carves clouds.
      clipmapSample = sampleCloudClipmapOverlay(
        samplePos,
        sampleAltM,
      );
      if (clipmapSample.weight > 0.001) {
        let clipGate = smoothstep(0.0, 0.055, clipmapSample.density);
        // Preserve full high-frequency Worley cauliflower detail from macroSample
        // while softening the outer 625 m clipmap skin (0 extra base fetches).
        var towerMacroMod = 1.0;
        if (clipmapSample.density > 0.001) {
          macroSample.densityFactor = max(
            macroSample.densityFactor,
            cloud.densityMultiplier * cloud.profileDensityScale,
          );
          if (activeFrontDeck) {
            towerMacroMod = clamp(0.74 + 0.54 * clipmapSample.detailMask, 0.65, 1.22);
          }
        }
        let clipSoft = pow(clamp(clipmapSample.density, 0.0, 1.0), 1.08);
        let billowEnvelope = clamp(0.42 + 0.74 * macroSample.preErosion, 0.25, 1.12);
        let clipTarget = clamp(
          max(
            macroSample.preErosion * 0.86 + clipSoft * 0.42,
            clipSoft * 0.92 * billowEnvelope * towerMacroMod,
          ),
          0.0,
          1.0,
        ) * clipGate;
        macroSample.preErosion = mix(
          macroSample.preErosion,
          clipTarget,
          clipmapSample.weight,
        );
        base = cloudBaseFromMacro(macroSample);
      }
//>>ifdef CLOUD_PRIMARY_DENSITY_CACHE
      }
      // Positive filtered mass retains integration support; it never permits
      // a coarse skip or certifies that a point or interval is empty.
      if (primaryDensity.y > 0.0) { base = max(base, 0.0002); }
//>>else
//>>endif
//>>ifdef CLOUD_DENSITY_MOMENTS
      }
      // A positive filtered contribution cannot be declared empty by the point oracle.
      if (distantDensity.blend > 0.0 && distantDensity.moments.x * distantDensity.densityFactor > 0.0) {
        base = max(base, 0.0002);
      }
//>>else
//>>endif
    } else {
      base = legacyCloudBaseDensity(
        samplePos, heightFraction, deckBottom, deckTop
      );
    }
//>>ifdef CLOUD_REGIONAL_CONDENSATE
    var condSample = vec2<f32>(0.0);
    if (rayReachesCondensate) {
//>>ifdef CLOUD_REGIONAL_WEATHER_COVERAGE
      condSample = cloudRegionalCondensateSample(
        samplePos, sampleCameraRelOffset, deckBottom, deckTop, heightFraction
      );
//>>else
      condSample = cloudRegionalCondensateSample(
        samplePos, sampleOffset, deckBottom, deckTop, heightFraction
      );
//>>endif
      base = max(base, condSample.x * condSample.y);
    }
//>>endif

    let stormSample = evaluateCloudStormStamps(
      samplePos,
      heightFraction,
      effDeckBottom,
      effDeckTop,
    );
    if (stormSample.overrideWeight > 0.001) {
      base = mix(base, stormSample.densityOverride, stormSample.overrideWeight);
    }
    base = max(base, stormSample.densityAdd);

    if (!fine) {
      // Metric anisotropic 3D SDF empty-space sphere-trace jump when outside
      // storms and inside the authoritative clipmap volume.
      if (base <= 0.0001) {
//>>ifdef CLOUD_REGIONAL_WEATHER_COVERAGE
        let sdfRayDir = resolvedViewRay.dir;
//>>else
        let sdfRayDir = rayDir;
//>>endif
        let sdfJumpM = sampleCloudClipmapSafeJumpMeters(samplePos, sampleAltM, sdfRayDir);
        if (sdfJumpM > curCoarseStep) {
          let jumpedInterval = max(
            floor(cloudMarchIntervalForDistance(
              (t - tStart) + sdfJumpM,
              f32(effectiveSteps),
              marchLength,
              tStart,
              layerThickness,
              growthExponent,
            )),
            interval + 4.0,
          );
          interval = min(jumpedInterval, f32(effectiveSteps));
          processedInterval = interval;
          t = min(
            tStart + cloudMarchIntervalBoundary(
              interval, f32(effectiveSteps), marchLength, tStart, layerThickness, growthExponent),
            tEnd,
          );
          tProcessed = t;
          continue;
        }
      }
      // Coarse skip. On the first base hit, step back one coarse step (clamped to
      // tStart so the near cloud edge isn't read before the layer) and refine.
      if (base > 0.0001) {
        fine = true;
        emptyRun = 0;
        let nearFrontFrac = mix(0.62, 1.0, smoothstep(12000.0, 26000.0, t));
        nextFineStepFrac = select(select(1.0, nearFrontFrac, activeFrontDeck), 0.5, stormActiveDeck);
        // Back up one coarse step to catch the cloud edge the coarse sample
        // stepped over — but never below tProcessed, so the march can't stall by
        // re-entering an already-examined span (the cause of early-out + empty).
        interval = max(interval - 4.0, processedInterval);
        t = max(tStart + cloudMarchIntervalBoundary(
          interval, f32(effectiveSteps), marchLength, tStart, layerThickness, growthExponent), tProcessed);
        continue;
      }
      interval = min(interval + coarseSpan, f32(effectiveSteps));
      t = min(coarseBoundary, tEnd);
      continue;
    }

    // Fine phase. Snap back to coarse only once the base shape has been gone for
    // consecutive samples (keep active fronts fine across interior pockets so
    // thin flanks never stair-step on coarse boundaries).
    if (base <= 0.0001) {
      emptyRun = emptyRun + 1;
      let remItersEmpty = maxIter - guard;
      let remStepsEmpty = i32(ceil(max(f32(effectiveSteps) - interval, 0.0)));
      let nearFrontFracEmpty = mix(0.62, 1.0, smoothstep(12000.0, 26000.0, t));
      nextFineStepFrac = select(
        select(1.0, nearFrontFracEmpty, activeFrontDeck && remItersEmpty > remStepsEmpty + 8),
        0.5,
        stormActiveDeck && remItersEmpty > remStepsEmpty + 8,
      );
      let snapBackLimit = select(2, 4, activeFrontDeck);
      if (!frontFineStep && emptyRun >= snapBackLimit && t - tStart >= layerThickness * 0.5) {
        fine = false;
        emptyRun = 0;
      }
      interval = min(interval + fineStepFrac, f32(effectiveSteps));
      processedInterval = interval;
      t = min(fineBoundary, tEnd);
      tProcessed = t;
      continue;
    }
    emptyRun = 0;

    // Inside the cloud shape — integrate the full eroded density. An erosion
    // pocket, where that is 0, contributes nothing but stays in the fine phase.
    var density: f32;
//>>ifdef CLOUD_TOROIDAL_CLIPMAP
    var localCauliFbm = 0.5;
    var cauliDomeFacing = 0.5;
//>>endif
//>>ifdef CLOUD_DENSITY_MOMENTS
    var detailedDensity = 0.0;
//>>else
//>>endif
    if (usePlanetDensity) {
      // The coarse/base probe never reads erosion detail. Materialize the third
      // rotated domain only after the base oracle confirms an occupied fine
      // sample; the per-ray transformed increment was already computed above.
      if (highPrecisionEnabled()) {
//>>ifdef CLOUD_REGIONAL_WEATHER_COVERAGE
        let detailCoordinate = wrapCloudDensityDomain(
          cloud.densityDetailOriginPhase +
          orthoDetailPhaseOffset +
          detailRayPhasePerMeter * sampleDistance
        );
//>>else
        let detailCoordinate = wrapCloudDensityDomain(
          cloud.densityDetailOriginPhase +
          detailRayPhasePerMeter * sampleDistance
        );
//>>endif
        densityCoordinates.detail = detailCoordinate;
//>>ifdef CLOUD_GEOGRAPHIC_WIND
        // The deferred detail input was zero when the shared macro evaluator
        // applied transport; its result contains only the material phase.
        macroSample.coordinates.detail = wrapCloudDensityDomain(
          detailCoordinate + macroSample.coordinates.detail
        );
//>>else
        macroSample.coordinates.detail = detailCoordinate;
//>>endif
      }
//>>ifdef CLOUD_PRIMARY_DENSITY_CACHE
      if (primaryDensity.y < 1.0) {
//>>else
//>>endif
//>>ifdef CLOUD_DENSITY_MOMENTS
      density = distantDensity.moments.x * distantDensity.densityFactor;
      if (distantDensity.blend < 1.0) {
        detailedDensity = cloudDensityFromMacro(macroSample, deckHeightFraction);
        density = mix(detailedDensity, density, distantDensity.blend);
      }
//>>else
//>>ifdef CLOUD_TOROIDAL_CLIPMAP
      let erosionH = select(
        deckHeightFraction,
        heightFraction * 0.82,
        activeFrontDeck && sampleAltM > deckTop - 600.0,
      );
      if (activeFrontDeck && clipmapSample.weight > 0.05 && stormSample.densityAdd <= 0.005) {
        // Carve bold 350-1,100 m cumulonimbus cauliflower turrets on the occupied
        // fine branch using crisp MIP-filtered cloudShapeTex (5.6x domain scale).
        let cauliMip = clamp(log2(max(sampleDistance * 0.00008, 1.0)), 0.0, 1.4);
        let shTurret = textureSampleLevel(
          cloudShapeTex,
          cloudNoiseSampler,
          wrapCloudDensityDomain(densityCoordinates.shape * 5.6),
          cauliMip,
        );
        localCauliFbm = shTurret.r * 0.50 + shTurret.g * 0.34 + shTurret.b * 0.16;
        let skinW = mix(0.88, 0.16, smoothstep(0.16, 0.72, clipmapSample.density));
        let turretCarve = (1.0 - smoothstep(0.28, 0.62, localCauliFbm)) * 0.58 * skinW * clipmapSample.weight;
        macroSample.preErosion = clamp(remap(macroSample.preErosion, turretCarve, 1.0, 0.0, 1.0), 0.0, 1.0);
      }
      density = cloudDensityFromMacroClipmap(
        macroSample,
        erosionH,
        clipmapSample.density,
        clipmapSample.weight,
        orbitalBlend,
        activeFrontDeck,
      );
      if (activeFrontDeck) {
        // Keep close/mid convective cold-front walls opaque and sculpted
        // without hard density cliffs that introduce raymarch shell banding.
        let coreBodyBoost = mix(1.04, 1.36, smoothstep(0.10, 0.56, clipmapSample.density));
        density *= coreBodyBoost;
      }
//>>else
      density = cloudDensityFromMacro(macroSample, heightFraction);
//>>endif
//>>endif
//>>ifdef CLOUD_PRIMARY_DENSITY_CACHE
        density = mix(density, primaryDensity.x, primaryDensity.y);
      } else { density = primaryDensity.x; }
//>>else
//>>endif
    } else {
      density = legacyCloudDensity(
        samplePos, deckHeightFraction, deckBottom, deckTop
      );
    }
//>>ifdef CLOUD_REGIONAL_CONDENSATE
    if (condSample.y > 0.0) {
      let targetCondDensity = select(
        condSample.x,
        max(density, condSample.x * 0.65),
        density > 0.001,
      );
      density = mix(density, targetCondDensity, condSample.y);
    }
//>>endif
    if (stormSample.overrideWeight > 0.001) {
      density = mix(density, stormSample.densityOverride, stormSample.overrideWeight);
    }
    density = max(density, stormSample.densityAdd);
    // Nubis3 wispiness shear-feathering: high-wispiness upper decks & sheared edges
    // soften dense cumulus puffs into lighter fibrous trails.
    if (clipmapSample.weight > 0.05 && stormSample.densityAdd <= 0.005) {
      let wispScale = mix(1.0, 1.0 - clipmapSample.wispiness * 0.28, clipmapSample.weight);
      density = density * wispScale;
    }
    var contributes = density > 0.001;
//>>ifdef CLOUD_DENSITY_MOMENTS
    contributes = contributes || (distantDensity.blend > 0.0 && distantDensity.moments.x * distantDensity.densityFactor > 0.0);
//>>else
//>>endif
    if (contributes) {
      // Light contribution. The multi-scatter octaves fold the phase in per
      // octave, so the returned value already carries it.
      let sunlight = cloudLocalSunlight(samplePos, sunDir);
      var lightOpticalDepth = 0.0;
      if (dot(sunlight, sunlight) > 0.0) {
        if (orbitalBlend < 0.99) {
//>>ifdef CLOUD_TOROIDAL_CLIPMAP
          let clipmapOwnsLighting =
            activeFrontDeck &&
            clipmapSample.weight > 0.72 &&
            orbitalBlend < 0.35 &&
            transmittance > 0.04 &&
            stormSample.densityAdd <= 0.005;
          if (!clipmapOwnsLighting) {
//>>endif
//>>ifdef CLOUD_CONTRIBUTION_LIGHTING
//>>ifdef CLOUD_DENSITY_MOMENTS
          let lightingWeight = 1.0;
//>>else
          let lightingWeight = cloudLightingBudgetWeight(density, curFineStep, transmittance, cosTheta);
//>>endif
//>>else
//>>endif
//>>ifdef CLOUD_DIRECTIONAL_LIGHTING
          lightOpticalDepth = cloudDirectionalLight(
//>>ifdef CLOUD_CONTRIBUTION_LIGHTING
            lightingWeight,
//>>else
//>>endif
            deckHeightFraction, deckBottom, deckTop, densityCoordinates, morphologyCoordinate);
//>>else
          lightOpticalDepth = lightMarch(
//>>ifdef CLOUD_CONTRIBUTION_LIGHTING
            lightingWeight,
//>>else
//>>endif
            samplePos, deckHeightFraction, deckBottom, deckTop,
            densityCoordinates, morphologyCoordinate,
          );
//>>endif
//>>ifdef CLOUD_TOROIDAL_CLIPMAP
          }
          if (
            clipmapSample.weight > 0.05 &&
            orbitalBlend < 0.45 &&
            transmittance > 0.04 &&
            stormSample.densityAdd <= 0.005
          ) {
            let sunUpClip = dot(normalize(samplePos), sunDir);
            let dClip1 = sampleCloudClipmapDensityFast(
              sampleOffset + sunDir * 750.0,
              sampleAltM + sunUpClip * 750.0,
            );
            let dClip2 = sampleCloudClipmapDensityFast(
              sampleOffset + sunDir * 2400.0,
              sampleAltM + sunUpClip * 2400.0,
            );
            // 3rd far clipmap tap (5.8 km) gives towering 12 km cold-front walls
            // authentic multi-kilometer tower-on-tower self-shadowing.
            let dClip3 = sampleCloudClipmapDensityFast(
              sampleOffset + sunDir * 5800.0,
              sampleAltM + sunUpClip * 5800.0,
            );
            // Subtract outer trilinear voxel skirt (0.18) so sun-facing turret
            // skins stay luminous warm-white while shadowed leeward walls & canyons
            // drop into deep cobalt-indigo occlusion.
            let clipMacroTau = clamp(
              (max(dClip1 - 0.18, 0.0) * 24.0 + max(dClip2 - 0.14, 0.0) * 82.0 + max(dClip3 - 0.12, 0.0) * 125.0)
                * cloud.densityMultiplier * 0.21 * clipmapSample.weight,
              0.0,
              26.0,
            );
            var cauliSunTau = 0.0;
            if (
              usePlanetDensity &&
              highPrecisionEnabled() &&
              orbitalBlend < 0.35 &&
              transmittance > 0.12 &&
              density > 0.01
            ) {
              // Directional sun-slope + self-shadow across 2 MIP-filtered cauliflower
              // taps at 5.6x domain scale (matching localCauliFbm exactly so fbm0 - localCauliFbm
              // is a true directional finite-difference dome gradient with 0 extra fetches).
              let sunMip = clamp(log2(max(sampleDistance * 0.00009, 1.0)), 0.0, select(2.2, 1.3, activeFrontDeck));
              let shBase = densityCoordinates.shape * 5.6;
              let shStep = sunShapePhasePerMeter * 5.6;
              let st0 = textureSampleLevel(
                cloudShapeTex,
                cloudNoiseSampler,
                wrapCloudDensityDomain(shBase + shStep * 190.0),
                sunMip,
              );
              let st1 = textureSampleLevel(
                cloudShapeTex,
                cloudNoiseSampler,
                wrapCloudDensityDomain(shBase + shStep * 880.0),
                min(sunMip + 0.5, 3.0),
              );
              let fbm0 = st0.r * 0.50 + st0.g * 0.34 + st0.b * 0.16;
              let fbm1 = st1.r * 0.50 + st1.g * 0.34 + st1.b * 0.16;
              cauliDomeFacing = clamp(0.5 + (localCauliFbm - fbm0) * 4.2, 0.0, 1.0);
              let slopeOcc0 = clamp((fbm0 - localCauliFbm) * 5.4, 0.0, 1.0);
              let lobe1 = smoothstep(0.38, 0.76, fbm1) * smoothstep(0.08, 0.48, dClip1);
              let occScale = (0.34 + 0.66 * max(clipmapSample.density, dClip1))
                * max(cloud.densityMultiplier, 0.25) * clipmapSample.weight;
              cauliSunTau = (slopeOcc0 * select(22.0, 26.0, activeFrontDeck) + lobe1 * select(18.0, 20.0, activeFrontDeck)) * occScale;
            }
            let fusedClipTau = cauliSunTau + clipMacroTau;
            let aboveDeckW = select(
              smoothstep(deckTop - 500.0, deckTop + 300.0, sampleAltM),
              smoothstep(deckBottom, deckBottom + 1100.0, sampleAltM),
              activeFrontDeck,
            );
            if (clipmapOwnsLighting) {
              lightOpticalDepth = fusedClipTau;
            } else {
              lightOpticalDepth = mix(
                max(lightOpticalDepth * 0.65, fusedClipTau * 0.75),
                fusedClipTau,
                aboveDeckW * 0.92,
              );
            }
          }
//>>endif
        }
        if (orbitalBlend > 0.001) {
          let sunUp = max(dot(normalize(samplePos), sunDir), 0.08);
          let deckThick = max(deckTop - deckBottom, 500.0);
          let distToTop = min(max((1.0 - deckHeightFraction) * deckThick / max(sunUp, 0.22), 0.0), 1400.0);
          let ridgeTau = orbitalRidgeOcc * (0.55 + 0.95 * (1.0 - sunUp)) * 34.0;
          let orbitalOpticalDepth = density * (distToTop * 0.095 + min(curFineStep, 500.0) * 0.055) + ridgeTau;
          lightOpticalDepth = mix(lightOpticalDepth, orbitalOpticalDepth, orbitalBlend);
        }
        if (stormSample.densityAdd > 0.005 || stormSample.overrideWeight > 0.05) {
          // True 3D directional storm extinction (anvil-on-updraft & eyewall self-shadow)
          // blended cleanly with analytic vertical fallback outside the extinction box.
          let stormSunUp = max(dot(normalize(samplePos), sunDir), 0.16);
          let stormRemaining = max((1.0 - heightFraction) * layerThickness, 0.0);
          let altCurve = pow(max(1.0 - heightFraction, 0.0), 1.15);
          let analyticStormTau = density * min(stormRemaining / stormSunUp, 14000.0) * (0.048 + 0.055 * altCurve);
          let ext3d = sampleCloudStormExtinction(samplePos);
          let stormOptical = mix(
            analyticStormTau,
            max(ext3d.x * 0.42, analyticStormTau * 0.28),
            ext3d.y,
          );
          lightOpticalDepth = max(lightOpticalDepth, stormOptical);
        }
      }
      // `powder` is the resolved tier's `powderStrength`, slot 172.
      // It was the literal 0.5 here while `CloudTierPreset.powderStrength`
      // existed with no reader, which made the tier table's lighting column
      // decorative and pinned every tier to one powder signature. A preset
      // carrying 0.5 reproduces this line exactly; any other value moves the
      // image. The slot declaration at 172 carries why the neutral value is left
      // to the preset table rather than defaulted here.
      let msLight = multiScatterLight(
        lightOpticalDepth, cosTheta, cloud.powderStrength, msOctaves,
//>>ifdef CLOUD_WEATHER_MATERIAL
        cloudWeatherMaterialAt(samplePos, -1, vec2<f32>(0.0)).fibrePhase.w,
//>>else
//>>endif
      );

      // Directional optical-depth silver lining: bright forward-scattering rim
      // around optically thin cloud edges facing the sun, instead of uniform flat glow.
      let fwdRimCone = pow(max(cosTheta, 0.0), 8.0);
      let opticalRim = exp(-lightOpticalDepth * effectiveAbsorption() * 1.45);
      let densityRim = clamp(1.0 - density * 2.2, 0.12, 1.0);
      let silverLining = cloud.silverLiningIntensity
                       * (0.22 + 1.65 * fwdRimCone) * opticalRim * densityRim;

      // Nubis3 calibrated multi-scatter relief with soft-shoulder crown rolloff:
      // blazing warm-ivory sunlit cauliflower crowns (~0.94-0.98) with modeled
      // mid-lit slopes (0.58-0.82) and deep dramatic cobalt-indigo undersides (~0.18-0.32).
      let effAbsBounce = effectiveAbsorption();
      let bounceHeight = select(deckHeightFraction, heightFraction, activeFrontDeck);
      let directSunLobe = exp(-lightOpticalDepth * effAbsBounce * select(1.95, 2.40, activeFrontDeck));
      let multiScatterBleed = exp(-lightOpticalDepth * effAbsBounce * 0.42);
      var cauliLobeRelief = 1.0;
//>>ifdef CLOUD_TOROIDAL_CLIPMAP
      if (activeFrontDeck) {
        let turretPeak = smoothstep(0.22, 0.74, localCauliFbm);
        cauliLobeRelief = mix(0.32, 1.58, clamp(turretPeak * 0.46 + cauliDomeFacing * 0.66, 0.0, 1.0));
      }
//>>endif
      let nubisPowderDarken = 1.0 - 0.36 * exp(-density * curFineStep * 0.055);
      let rawDirectBounce = select(13.5, 14.5, activeFrontDeck) * directSunLobe * cauliLobeRelief * nubisPowderDarken;
      let shapedDirectBounce = rawDirectBounce / (1.0 + rawDirectBounce * 0.068);
      let sunlitBackscatterBounce = (1.0 - orbitalBlend)
        * (shapedDirectBounce + select(0.56, 0.34, activeFrontDeck) * multiScatterBleed)
        * (0.14 + 0.86 * smoothstep(0.05, 0.54, bounceHeight));
      let scatteredLight = (msLight + silverLining + sunlitBackscatterBounce) * cloud.sunIntensity;

      // Height-based color gradient (darker base, brighter top)
//>>ifdef CLOUD_WEATHER_VERTICAL
      var shadingHeight = macroSample.profileHeight;
      if (usePlanetDensity == false) {
        shadingHeight = cloudRegionalProfile(samplePos, mix(deckBottom, deckTop, deckHeightFraction),
          makeWeatherChannels(1.0, 0.0, cloud.profileShape)).x;
      }
      var cloudColor = mix(cloud.cloudBaseColor, cloud.cloudTopColor, shadingHeight);
//>>else
      var cloudColor = mix(cloud.cloudBaseColor, cloud.cloudTopColor, bounceHeight);
//>>endif
      if (activeFrontDeck) {
        var frontLobeContrast = 0.0;
//>>ifdef CLOUD_TOROIDAL_CLIPMAP
        frontLobeContrast = (localCauliFbm - 0.44) * 0.30 + (cauliDomeFacing - 0.5) * 0.44;
//>>endif
        let frontCol = mix(
          vec3<f32>(0.11, 0.19, 0.37),
          vec3<f32>(1.0, 0.992, 0.972),
          clamp(smoothstep(0.05, 0.68, bounceHeight) * 0.24 + directSunLobe * 0.86 + frontLobeContrast, 0.0, 1.0),
        );
        cloudColor = mix(cloudColor, frontCol, 0.92);
      }
      // From orbit, top-down viewing observes sunlit upper cloud decks with
      // sculpted 3D relief: cool sky-blue valley shadow on leeward slopes and
      // crisp warm-white crests on sun-facing convective ridges.
      let orbitalCrestMix = clamp(
        smoothstep(0.08, 0.84, deckHeightFraction) * 0.46
        + 0.54 * clamp(0.48 + orbitalRidgeFacing * 1.48 - orbitalRidgeOcc * 1.15, 0.0, 1.0),
        0.0,
        1.0,
      );
      let orbitalReliefColor = mix(
        vec3<f32>(0.36, 0.49, 0.72),
        vec3<f32>(1.0, 0.996, 0.988),
        orbitalCrestMix,
      );
      cloudColor = mix(cloudColor, orbitalReliefColor, orbitalBlend * 0.88);

      // Accumulate. The view-ray extinction carries the same per-genus
      // profileExtinction the light march uses, so a genus that absorbs more is
      // also more opaque along the view ray: denser genera read consistently
      // darker and more opaque, thin genera wispier.
      // Two-regime wispy orbital extinction: thin outflow & open-cell marine decks
      // stay gossamer translucent (alpha ~0.12..0.52) while frontal cores stay crisp.
      let viewExtDensity = density * mix(
        1.0,
        mix(0.14, 0.64, clamp(density * 2.8, 0.0, 1.0)),
        orbitalBlend * orbitalWispMask * 0.88,
      );
      var sampleTransmittance = exp(-viewExtDensity * curFineStep * effectiveAbsorption());
//>>ifdef CLOUD_DENSITY_MOMENTS
      if (distantDensity.blend > 0.0) {
        // Correlated column moments retain clear area across fine intervals.
        // Independent per-step averages would fill those gaps as steps increase.
        filteredOpticalMoments += cloudOpticalMomentIncrement(
          distantDensity.moments, distantDensity.densityFactor * curFineStep * effectiveAbsorption()
        );
        filteredOccupied = max(filteredOccupied, distantDensity.moments.w);
        let columnTransmittance = min(filteredTransmittance,
          cloudColumnMomentTransmittance(filteredOpticalMoments, filteredOccupied));
        let filteredStepTransmittance = columnTransmittance / max(filteredTransmittance, 1e-6);
        filteredTransmittance = columnTransmittance;
        let directTransmittance = exp(-detailedDensity * curFineStep * effectiveAbsorption());
        sampleTransmittance = mix(directTransmittance, filteredStepTransmittance, distantDensity.blend);
      }
//>>else
//>>endif
      let sampleWeight = (1.0 - sampleTransmittance) * transmittance;
      // The representative distance takes the interval this sample stands for,
      // not the jittered point inside it: the sample phase dithers where the
      // density is read, and must not also move the range the air light is
      // integrated over (unit 3450's per-pixel phase spread, W2 round 9).
      visibleDistanceSum += sampleWeight * cloudVisibleIntervalDistance(t, curStep);
      visibleAltitudeSum += sampleWeight * (deckBottom + heightFraction * layerThickness);
//>>ifdef CLOUD_MARCH_EMIT_RECONSTRUCTION
      // Accumulate the reconstruction depth from the weight the radiance uses,
      // at the same sample position. Nothing here re-derives a distance or
      // re-samples the density: the emission is a running sum over work the
      // march already did, which is why the added cost is two fused multiply-adds
      // and a compare rather than another traversal.
      if (result.frontDistance < 0.0) {
        result.frontDistance = sampleDistance;
      }
      result.weightedDistanceSum =
        result.weightedDistanceSum + sampleWeight * sampleDistance;
//>>endif

      // Sky-ambient gradient and ground bounce. The blue sky lights the cloud
      // tops, at heightFraction 1, and the warm ground bounce lights the bottoms,
      // at 0, so the anti-sun shadow side reads as soft grey-blue instead of
      // near-black. It is part of the HDR radiance, so it tone-maps with the sun
      // term.
      //
      // When `ambientLutMode` is set and the multiple-scattering sky LUT is
      // baked, the constant blue/grey lerp is replaced by real time-of-day sky
      // radiance: the LUT is sampled in the up hemisphere for the sky fill on
      // cloud tops and in the down hemisphere for the ground bounce on their
      // bottoms, then lerped by heightFraction as the constant path does. It
      // falls back to the constant lerp when the LUT reads ~0.
      var skyAmbColor = cloud.skyAmbientColor;
      var groundAmbColor = cloud.groundAmbientColor;
      if ((u32(cloud.qualityFlags) & QF_AMBIENT_LUT) != 0u) {
        let localUp = normalize(samplePos);
        let ambientLutWeight = cloudAmbientSkyViewWeight(localUp, sunDir);
        if (ambientLutWeight > 0.0) {
          // Total sky radiance in each hemisphere is the sun-relative
          // single-scatter sky-view term plus the multiple-scattering residual,
          // which share a sky-view domain. The single-scatter term carries the
          // warm sunset and cool noon color; multiple scattering adds the diffuse
          // fill. The up hemisphere lights the cloud tops, down the bottoms.
          let skyHDR =
            cloudSampleSkyViewLut(localUp, localUp, sunDir)
            + cloudSampleMultipleScatterLut(localUp, localUp, sunDir);
          let skyLum = cloudLutLuminance(skyHDR);
          if (skyLum > 1e-5) {
            let groundHDR =
              cloudSampleSkyViewLut(localUp, -localUp, sunDir)
              + cloudSampleMultipleScatterLut(localUp, -localUp, sunDir);
            let groundLum = max(cloudLutLuminance(groundHDR), 1e-5);
            // Replace only the ambient hue and chroma with the real sky's, keeping
            // each constant ambient's nominal brightness, so `ambientIntensity`
            // remains the magnitude knob and the energy cannot blow out while the
            // tint tracks the true time-of-day sky: warm undersides at sunset,
            // blue at noon.
            skyAmbColor = mix(skyAmbColor,
              (skyHDR / skyLum) * cloudLutLuminance(cloud.skyAmbientColor), ambientLutWeight);
            groundAmbColor = mix(groundAmbColor,
              (groundHDR / groundLum) * cloudLutLuminance(cloud.groundAmbientColor), ambientLutWeight);
          }
        }
      }
//>>ifdef CLOUD_WEATHER_VERTICAL
      var ambient = mix(groundAmbColor, skyAmbColor, shadingHeight)
//>>else
      var ambient = mix(groundAmbColor, skyAmbColor, heightFraction)
//>>endif
                  * cloud.ambientIntensity;
      // Ambient floor, slot 174. Both ambient sources can reach zero —
      // the constant path when `ambientIntensity` is dialled down, and the
      // `QF_AMBIENT_LUT` path wherever the sky-view LUT is dark — and a cloud
      // lit by neither sun nor ambient composites as a black hole in the sky
      // rather than as an unlit cloud. This is the per-tier lower bound on that
      // fill, per channel so it cannot tint. Guarded so that a preset carrying 0
      // keeps the historical expression bit-for-bit; any non-zero value moves the
      // image, which is the wiring working rather than a regression.
      if (cloud.ambientFloor > 0.0) {
        ambient = max(ambient, vec3<f32>(cloud.ambientFloor));
      }

      // Tint the direct-sun term by the time-of-day sun color, warm near the
      // horizon and neutral at noon; the ambient keeps its own sky and ground
      // color. The noctilucent and nacreous iridescent tint then reshades the
      // whole sample radiance, direct sun and ambient together, rather than the
      // albedo alone — a multiplicative albedo tint is overwhelmed by the
      // additive ambient and silver-lining terms, so it would have no authority
      // over the sample color. With the mode off, specialShadeTint() returns
      // vec3(1.0). The comparison route uses the unadvected samplePos
      // coordinate; the planet-anchored route uses its stable encoded morphology
      // origin, never a wrapped or rotated texture domain.
      var specialShadeCoordinate = samplePos * 0.0003;
      if (usePlanetDensity) {
        specialShadeCoordinate = morphologyCoordinate;
      }
      let specialTint = specialShadeTint(
        specialShadeCoordinate,
        heightFraction,
        cosTheta
      );
      // Nubis3 Dimensional-Profile volumetric crevice AO + vertical overhead AO + thin-edge inner scatter glow.
      var dimAo = 1.0;
      var innerEdgeGlow = 0.0;
      if (clipmapSample.weight > 0.05) {
        let dp = clamp(clipmapSample.density, 0.0, 1.0);
        let vertAo = mix(0.46, 1.06, pow(clamp(bounceHeight, 0.0, 1.0), 0.72));
        let coreAo = mix(0.48, 1.08, pow(clamp(1.0 - dp * 0.85, 0.0, 1.0), 0.72));
        dimAo = mix(1.0, coreAo * vertAo, clipmapSample.weight);
        innerEdgeGlow = smoothstep(0.34, 0.05, dp) * clipmapSample.weight
          * pow(max(cosTheta, 0.0), 3.0) * opticalRim * 0.24 * cloud.sunIntensity;
      }
      let lightningRadiance = vec3<f32>(0.74, 0.86, 1.48) * stormSample.lightningGlow;
      // Daylight-gated satellite cloud-top scattering in orbit: multi-scattered
      // optically thick cloud tops reflect sunlit Lambertian radiance toward the
      // spaceborne camera while smoothly crossing the sunset terminator to dark.
      let localDaylight = cloudLocalDaylight(samplePos, sunDir);
      let sampleSunDot = dot(normalize(samplePos), sunDir);
      let sampleSunUp = max(sampleSunDot, 0.0);
      let topRelief = mix(0.26, 1.48, deckHeightFraction)
        * clamp(1.0 + 0.95 * orbitalRidgeFacing - 0.82 * orbitalRidgeOcc, 0.14, 2.25)
        * exp(-lightOpticalDepth * effectiveAbsorption() * 0.38);
      let orbitalDiffuseTop = orbitalBlend
        * (0.22 + 1.55 * pow(sampleSunUp, 0.62))
        * topRelief
        * cloud.sunIntensity;
      let orbitalTwilightW = orbitalBlend
        * smoothstep(-0.06, 0.04, sampleSunDot)
        * (1.0 - smoothstep(0.08, 0.24, sampleSunDot));
      let orbitalTwilightGlow = vec3<f32>(0.68, 0.32, 0.16)
        * orbitalTwilightW * topRelief * cloud.sunIntensity;
      let orbitalSatelliteLift = mix(
        1.0,
        1.05,
        orbitalBlend * smoothstep(0.05, 0.35, localDaylight),
      );
      // Subtle nocturnal starlight / moonlit airglow floor on orbital nightside
      // clouds (eclipse-scaled via ambientIntensity, exposure-compensated so
      // low exposure for sunIntensity=10 does not crush night clouds to black).
      let nightHemisphereW =
        (1.0 - smoothstep(-0.08, 0.04, sampleSunDot)) *
        smoothstep(0.0, 0.5, orbitalBlend) *
        clamp(cloud.ambientIntensity * 2.5, 0.0, 1.0);
      let invCloudExp = 1.0 / max(cloud.exposure, 0.08);
      let nocturnalAirglow =
        vec3<f32>(0.092, 0.162, 0.315) * invCloudExp *
        nightHemisphereW *
        mix(0.75, 1.25, deckHeightFraction);
      weightedColor += ((cloudColor * sunlight * (scatteredLight + innerEdgeGlow + orbitalDiffuseTop) +
                       orbitalTwilightGlow +
                       ambient * dimAo * localDaylight + nocturnalAirglow) * orbitalSatelliteLift
                     * specialTint + lightningRadiance) * sampleWeight;
      transmittance *= sampleTransmittance;
    }

    // Budget-safe uniform fine stepping: keeps 0.5-interval storm & active front
    // resolution consistent across entry and interior (zero anvil stipple/banding).
    let nextInterval = min(interval + fineStepFrac, f32(effectiveSteps));
    let remainingIters = maxIter - guard;
    let remainingSteps = i32(ceil(max(f32(effectiveSteps) - nextInterval, 0.0)));
    let nearFrontFracNext = mix(0.62, 1.0, smoothstep(12000.0, 26000.0, t));
    nextFineStepFrac = select(
      select(1.0, nearFrontFracNext, activeFrontDeck && remainingIters > remainingSteps + 8),
      0.5,
      stormActiveDeck && remainingIters > remainingSteps + 8,
    );
    interval = nextInterval;
    processedInterval = interval;
    t = min(fineBoundary, tEnd);
    tProcessed = t;
  }

//>>ifdef CLOUD_REGIONAL_WEATHER_COVERAGE
  let resolved = cloudResolveDeck(
    resolvedViewRay.origin, resolvedViewRay.dir, sunDir, tStart, tEnd, deckBottom, deckTop,
    weightedColor, transmittance, visibleDistanceSum, visibleAltitudeSum
  );
//>>else
  let resolved = cloudResolveDeck(
    rayOrigin, rayDir, sunDir, tStart, tEnd, deckBottom, deckTop,
    weightedColor, transmittance, visibleDistanceSum, visibleAltitudeSum
  );
//>>endif
  result.hazed = resolved.rgb;
  result.alpha = resolved.a;
  return result;
}
//>>endif

// Is the multi-deck shell march active? (qualityFlags bit 11). When clear, which
// is the default, fragmentMain marches exactly one shell from
// cloud.cloudLayerBottom/Top and composites it over the scene directly.
fn multiDeckEnabled() -> bool {
//>>ifdef CLOUD_SINGLE_DECK_FULL
  return false;
//>>else
  return (u32(cloud.qualityFlags) & QF_MULTI_DECK) != 0u;
//>>endif
}

//>>ifdef CLOUD_MARCH_EMIT_RECONSTRUCTION
// The emitting march's multiple render targets. `@location(0)` carries exactly
// what the single-output `fragmentMain` writes; `@location(1)` is the `depth`
// attachment, slot 1, rg32float, written by the march itself rather than
// estimated afterwards. The estimating producer cannot write it in the same pass
// it reads it from, so ownership moves here rather than being duplicated.
struct CloudMarchOutput {
  @location(0) color: vec4<f32>,
  // R = front (nearest contributing) distance, G = transmittance-weighted mean
  // distance, both metres; (-1, -1) when the ray carries no cloud.
  @location(1) depth: vec2<f32>,
};

// Resolve one deck's emission into the attachment's (front, weighted) pair.
// `Σwᵢ = α` by construction, so the division is the exact weighted mean of the
// marched sample distances; the floor only keeps a zero-alpha deck, already
// screened by the sentinel, from dividing by zero.
fn deckReconstructionDepth(result: DeckResult) -> vec2<f32> {
  if (result.frontDistance < 0.0 || result.alpha <= 0.0) {
    return vec2<f32>(-1.0, -1.0);
  }
  return vec2<f32>(
    result.frontDistance,
    result.weightedDistanceSum / max(result.alpha, CLOUD_EMIT_MIN_ALPHA)
  );
}

// Alpha floor for the emission division. Well below the `transmittance < 0.01`
// early-out and below any alpha that survives `density > 0.001`, so it never
// participates in a value the attachment publishes — it exists so a deck that
// set `frontDistance` and then had its weight cancel cannot produce a NaN.
const CLOUD_EMIT_MIN_ALPHA: f32 = 1.0e-6;
//>>endif

// Sun-view beer shadow map.
// Rasterized from the sun's orthographic view into a low-res single-channel
// target. Each shadow-map texel reconstructs the camera-relative point on its
// column, through the frame owner's eye-relative inverse view-projection, then
// marches the cloud density along the sun ray across the full shell thickness,
// accumulating optical depth as Σ density·stepSize. Consumers project a point
// into the map and read transmittance = exp(-opticalDepth · absorption), the
// cloud thickness between that point and the sun.
//
// Both branches intersect the same expanded oblate shells `cloudShellAxes` gives
// the primary march. Treating the shell as two equatorial-radius spheres with a
// height of `length(p) - planetRadius` instead marches, at high latitude, a slab
// several deck thicknesses above the shell the visible march renders — WGS84's
// polar axis is ~21.4 km shorter — so the sun ray meets no cloud and the cast
// shadow silently vanishes.
//
// The `cloudHighPrecision = false` escape route reconstructs the column point in
// absolute coordinates as a comparison oracle, on the same WGS84 geometry,
// mirroring how `marchDeck` handles its own branch. The high-precision route
// keeps the column point and the density domains camera-relative, so the map is
// cast by the field the visible march renders; an absolute `vec3<f32>` from an
// `f32` matrix whose translation column is itself ~6.4e6 m is not.
//
// The accumulated optical depth is clamped for an f16 target: well under 65504
// and inside a range exp() resolves. Absorption is applied by the consumers, so
// what is stored is the raw density-times-length integral.
//>>ifdef CLOUD_REALIZED_PREVIEW
//>>else
@fragment
fn cloudShadowMain(input: VertexOutput) -> @location(0) f32 {
//>>ifdef CLOUD_WEATHER_POPULATIONS
  return cloudPopulationShadowDepth(input);
//>>else

//>>ifdef CLOUD_WEATHER_VERTICAL
  var deckBottom = cloud.deckBoundsLow.x;
  var deckTop = cloud.deckBoundsLow.y;
//>>else
  var deckBottom = cloud.cloudLayerBottom;
  var deckTop = cloud.cloudLayerTop;
//>>endif

  // The same oblate boundaries the visible march intersects. Expand when tall
  // storm stamps are active so Supercells and Hurricanes cast shadows cleanly.
//>>ifdef CLOUD_TOROIDAL_CLIPMAP
  if (cloudClipmap.flagsAndStorms.y > 0.5) {
    if (cloudClipmap.flagsAndStorms.w > deckTop) {
      deckTop = cloudClipmap.flagsAndStorms.w;
    }
    if (cloudClipmap.reserved0.x < deckBottom) {
      deckBottom = cloudClipmap.reserved0.x;
    }
  }
//>>endif
  let innerAxes = cloudShellAxes(deckBottom);
  let outerAxes = cloudShellAxes(deckTop);
  let innerInverseAxes = vec3<f32>(1.0) / innerAxes;
  let outerInverseAxes = vec3<f32>(1.0) / outerAxes;
  let centerHigh = -cloud.encodedCameraHigh;
  let centerLow = -cloud.encodedCameraLow;

  // Reconstruct the column this shadow texel covers. NDC z = 0 is an arbitrary
  // plane in the orthographic frustum, and only a ray origin on the column is
  // needed: intersecting the sun ray with the boundaries re-anchors it onto the
  // shell. UV 0..1 maps to NDC -1..1, flipped for WebGPU's y-down convention.
  let ndc = vec3<f32>(input.uv.x * 2.0 - 1.0, 1.0 - input.uv.y * 2.0, 0.0);
  let columnH = cloudShadow.sunViewInvVpRelativeToEye * vec4<f32>(ndc, 1.0);
  let columnRelative = columnH.xyz / columnH.w;

  let sunDir = normalize(cloudShadow.sunDirAndSteps.xyz);
  // `sunDir` points at the sun, so the sun ray travels toward the surface as
  // -sunDir. March from the column's entry at the outer shell down to the inner.
  let rayDir = -sunDir;

  var tOuter: vec2<f32>;
  var tInner: vec2<f32>;
  if (highPrecisionEnabled()) {
    // Planet centre relative to the COLUMN point. The exact high term is kept
    // untouched and the small column displacement is folded into the low term,
    // preserving the high-then-low cancellation order.
    let columnCenterLow = centerLow - columnRelative;
    tOuter = rayEllipsoidIntersectRTE(rayDir, centerHigh, columnCenterLow, outerAxes);
    tInner = rayEllipsoidIntersectRTE(rayDir, centerHigh, columnCenterLow, innerAxes);
  } else {
    let columnPoint = cloud.cameraPosition + columnRelative;
    tOuter = rayEllipsoidIntersect(columnPoint, rayDir, outerAxes);
    tInner = rayEllipsoidIntersect(columnPoint, rayDir, innerAxes);
  }

  if (tOuter.y < 0.0) {
    // Column misses the shell entirely (sun grazing past the limb) — no shadow.
    return 0.0;
  }
  // Enter at the near outer-shell crossing (clamped to in-front), exit at the far
  // outer crossing OR the near inner crossing if the ray dips below the inner shell.
  var tStart = max(tOuter.x, 0.0);
  var tEnd = tOuter.y;
  if (tInner.x > 0.0) { tEnd = min(tEnd, tInner.x); }
  if (tEnd <= tStart) {
    return 0.0;
  }

//>>ifdef CLOUD_DEEP_SHADOW_CACHE
  let cachedColumn = cloudDeepShadowRead(columnRelative + rayDir * tEnd, deckBottom, deckTop, 0.0);
  if (cachedColumn.y >= 1.0) { return clamp(cachedColumn.x, 0.0, 8000.0); }
//>>else
//>>ifdef CLOUD_REGIONAL_CONDENSATE
  let shadowMayReachCondensate = cloudRayMayReachCondensate(columnRelative + rayDir * tStart, rayDir);
  if (!shadowMayReachCondensate && cloud.weatherMapEnabled <= 0.5 && cloud.coverage <= 0.001) {
    return 0.0;
  }
//>>endif
//>>endif
  // Fast 1-tap planetary synoptic shadow path when camera is in orbit (> 250 km)
  // with weather map active and no active hero storm stamps.
  if (cloudShadow.sunDirAndSteps.w <= 1.5 && cloud.weatherMapEnabled > 0.5) {
    let tMid = 0.5 * (tStart + tEnd);
    let sampleRelative = columnRelative + rayDir * tMid;
    let shadowWorldPos = (sampleRelative - centerHigh) - centerLow;
    let shUnit = normalize(shadowWorldPos);
    let sunElevS = dot(shUnit, sunDir);
    let sunGateS = smoothstep(0.03, 0.24, sunElevS);
    if (sunGateS <= 0.001) {
      return 0.0;
    }
    let wuvS = worldToWeatherUV(shadowWorldPos);
//>>ifdef CLOUD_WEATHER_TRANSITION
    let wsS = cloudWeatherTransitionSample(wuvS);
//>>else
    let wsS = textureSampleLevel(weatherTex, weatherSampler, wuvS, 0, 0.0);
//>>endif
    let effCovS = clamp(wsS.r * cloud.weatherStrength, 0.0, 1.0);
    let synCovS = smoothstep(0.03, 0.94, effCovS);
    let advPhaseS = vec3<f32>(cloud.windDirection.x, cloud.windDirection.y, 0.35)
      * (cloud.windSpeed * cloud.time * 1.0e-5);
    let fbmS = cloudOrbitalPlanetaryFbm(shUnit, advPhaseS);
    let fbmShadowMask = smoothstep(1.0 - synCovS, min(1.0 - synCovS + 0.35, 1.0), fbmS)
      * smoothstep(0.12, 0.48, synCovS);
    let colThickS = min(tEnd - tStart, 3600.0);
    // Output true density-length optical depth matching the non-orbital path
    // so consumers applying exp(-tau * 0.04) render crisp 25-55% orbital drop-shadows.
    let planetaryTau = fbmShadowMask * fbmShadowMask * (0.45 + 0.55 * wsS.g)
      * colThickS * cloud.densityMultiplier * 0.036 * sunGateS;
    return clamp(planetaryTau, 0.0, 90.0);
  }
  let steps = max(2, i32(cloudShadow.sunDirAndSteps.w));
  let stepSize = (tEnd - tStart) / f32(steps);
  var opticalDepth: f32 = 0.0;
  for (var i: i32 = 0; i < steps; i = i + 1) {
    let t = tStart + (f32(i) + 0.5) * stepSize;
    let sampleRelative = columnRelative + rayDir * t;
    if (highPrecisionEnabled()) {
      let hf = ellipsoidShellHeightFractionRTE(
        sampleRelative, centerHigh, centerLow,
        innerInverseAxes, outerInverseAxes
      );
      var baseD = cloudDensityRelativeWithFootprint(
        sampleRelative,
        centerHigh,
        centerLow,
        hf,
        deckBottom,
        deckTop,
        stepSize,
      );
      let shadowWorldPos = cloud.cameraPosition + sampleRelative;
      let shadowAltM = mix(deckBottom, deckTop, hf);
      let shadowClip = sampleCloudClipmapOverlay(shadowWorldPos, shadowAltM);
      if (shadowClip.weight > 0.001) {
        let clipGateS = smoothstep(0.0, 0.06, shadowClip.density);
        let clipTargetD = mix(baseD, shadowClip.density * cloud.densityMultiplier * 0.86, 0.42) * clipGateS;
        baseD = mix(baseD, clipTargetD, shadowClip.weight);
      }
      let shadowStorm = evaluateCloudStormStamps(
        shadowWorldPos,
        hf,
        deckBottom,
        deckTop,
      );
      let combinedD = max(mix(baseD, shadowStorm.densityOverride, shadowStorm.overrideWeight), shadowStorm.densityAdd);
      opticalDepth += combinedD * stepSize;
    } else {
      let samplePos = cloud.cameraPosition + sampleRelative;
      let hf = ellipsoidShellHeightFraction(
        samplePos, innerInverseAxes, outerInverseAxes
      );
      opticalDepth += cloudDensityWithFootprint(
        samplePos,
        hf,
        deckBottom,
        deckTop,
        stepSize,
      ) * stepSize;
    }
  }
  // Clamp to keep the f16 store finite and the consumer's exp() in range. The
  // raw integral over a dense ~2.5 km shell at densityMultiplier ~0.3 is of
  // order 10² to 10³, so a cap well under the f16 maximum leaves headroom while
  // stopping a runaway density from writing a NaN into the map.
//>>ifdef CLOUD_DEEP_SHADOW_CACHE
  return clamp(mix(opticalDepth, cachedColumn.x, cachedColumn.y), 0.0, 8000.0);
//>>else
  return clamp(opticalDepth, 0.0, 8000.0);
//>>endif
//>>endif
}
//>>endif
