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
  moonDirection: vec3<f32>,      // 88-90, world space
  aerialStrength: f32,           // 91 — aerial-perspective strength
  aerialColor: vec3<f32>,        // 92-94 — horizon inscatter haze tint (time-of-day keyed)
  moonStrength: f32,             // 95, phase and lunar eclipse included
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
  //   Outside the extended front, marchStepGrowth=1.0 gives zero exponent and
  //     cloudMarchIntervalBoundary
  //     (CloudMarchSampling.wgsl) returns its near-weighted quadratic: interval
  //     widths grow linearly along the ray, uniform only when the chord is no
  //     longer than max(entry distance, deck thickness). Not a no-op.
  //   maxRayDistance=0.0  → the `> 0.0` far-cap guard is false, so tEnd is
  //     untouched (a no-op).
  // When opted in, the sampling comb grows exponentially along the ray so
  // far shell samples, which subtend one or two pixels, coarsen; and the march
  // stops past maxRayDistance, where clouds are sub-pixel. There is no WebGL
  // twin: this is a cost/quality dial with no visual-parity requirement.
  marchStepGrowth: f32,          // 144 — growth above the default sampling distribution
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
//>>ifdef CLOUD_SINGLE_PLANET
  return true;
//>>else
//>>ifdef CLOUD_SINGLE_DECK_FULL
  return true;
//>>else
  return (u32(cloud.qualityFlags) & QF_PLANET_DENSITY) != 0u;
//>>endif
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
  let coverageThreshold = 1.0 - cloudEffectiveCoverage(effectiveCoverage);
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
  let coverageThreshold = 1.0 - cloudEffectiveCoverage(effectiveCoverage);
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

// The RTE origin already carries the camera's wind in double precision.
// Apply only the change of local basis to arrive at the same material
// point from any camera. Weather coordinates stay in geographic space.
fn cloudSampleWindNoise(worldPos: vec3<f32>) -> vec3<f32> {
//>>ifdef CLOUD_GEOGRAPHIC_WIND
  if (cloud.materialFlowEnabled > 0.5) {
    return cloudMaterialNoiseOffset(worldPos);
  }
//>>else
//>>endif
  let eye = cloudEnuBasis(cloud.cameraPosition);
  let point = cloudEnuBasis(worldPos);
  let delta = (point.east - eye.east) * cloud.windDirection.x +
    (point.north - eye.north) * cloud.windDirection.y;
  return delta * (cloud.windSpeed * cloud.time * CLOUD_DENSITY_WORLD_TO_NOISE);
}

fn cloudSampleNoiseCoordinates(
  input: CloudDensityCoordinates, shift: vec3<f32>,
) -> CloudDensityCoordinates {
  var result = advanceCloudDensityCoordinates(input, shift, cloud.puffSize);
  // Cache lookups use the physical sample position.
  result.canonical = input.canonical;
  return result;
}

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
  let materialOffset = cloudSampleWindNoise(worldPos);
  let coordinates = cloudSampleNoiseCoordinates(inputCoordinates, materialOffset);
  let morphologyCoordinate = inputMorphologyCoordinate + materialOffset;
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
  let coverageThreshold = 1.0 - cloudEffectiveCoverage(effectiveCoverage);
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
  let orbitalErosionFade = mix(1.0, 0.48, cloudSatelliteWeight());
  let erosionLo = worleyDetail * cloud.erosionStrength * orbitalErosionFade * cloudWeatherErosionWeight(heightFraction, sample.material);
//>>else
  let orbitalErosionFade = mix(1.0, 0.48, cloudSatelliteWeight());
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

// Fade unresolved erosion octaves back to the broad band.
fn cloudBillowFbm(detail: vec4<f32>, level: f32, weights: vec2<f32>) -> f32 {
  let hfFade = 1.0 - smoothstep(1.0, 2.6, level);
  return
    detail.r * (1.0 - (weights.x + weights.y) * hfFade) +
    detail.g * (weights.x * hfFade) +
    detail.b * (weights.y * hfFade);
}

//>>ifdef CLOUD_REGIONAL_CONDENSATE
fn cloudClipmapErode(value: f32, lower: f32) -> f32 {
  return clamp(remap(value, lower, 1.0, 0.0, 1.0), 0.0, 1.0);
}
//>>endif
fn cloudDensityFromMacroClipmap(
  viewScale: ptr<function, vec2<f32>>,
  sample: CloudMacroSample,
  erosionH: f32,
  clipDensity: f32,
  clipWeight: f32,
  orbitalBlend: f32,
  activeFrontDeck: bool,
  resolvedWeight: f32,
  surfaceDetail: vec4<f32>,
  hasSurfaceDetail: bool,
//>>ifdef CLOUD_REGIONAL_CONDENSATE
  providerDensity: ptr<function, f32>,
//>>endif
) -> f32 {
//>>ifdef CLOUD_SPATIAL_OCCUPANCY
  if (sample.densityFactor == 0.0) { return 0.0; }
//>>endif
  var density = sample.preErosion;
  // Uncurled erosion reads the same material texel as the turret surface.
  var detail = surfaceDetail;
  if (!hasSurfaceDetail || cloud.curlAmplitude > 0.0) {
    var detailPos = sample.coordinates.detail;
    if (cloud.curlAmplitude > 0.0) {
      let warp = curlNoise3(
        sample.morphologyCoordinate * cloud.curlFrequency
      ) * (cloud.curlAmplitude * 2.0);
      detailPos = detailPos + warp;
    }
    detail = textureSampleLevel(
      cloudDetailTex,
      cloudNoiseSampler,
      detailPos,
      sample.detailMipLevel,
    );
  }
  // Zero-extra-fetch cauliflower Worley carving with MIP-gated high octaves so
  // distant 10-60 km towers stay silky billowing lobes with zero Nyquist dots.
  let billowFbm = cloudBillowFbm(detail, sample.detailMipLevel, vec2<f32>(0.24, 0.08));
  let lowAltWeight = clipWeight * (1.0 - smoothstep(0.05, 0.35, orbitalBlend));
  let worleyDetail = mix(1.0 - detail.r, 1.0 - billowFbm, lowAltWeight);
  let orbitalErosionFade = mix(1.0, 0.48, cloudSatelliteWeight());
  // Preserve solid convective cores while carving crisp exterior cauliflower lobes
  // deeply into the outer 55% of the Dimensional Profile shell.
  let skinCarve = mix(1.0, 0.36, smoothstep(0.28, 0.84, clipDensity));
  let frontFloor = select(0.30, 0.44, activeFrontDeck);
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
//>>ifdef CLOUD_REGIONAL_CONDENSATE
  density = cloudClipmapErode(density, erosionLo);
//>>else
  density = clamp(remap(density, erosionLo, 1.0, 0.0, 1.0), 0.0, 1.0);
//>>endif
//>>endif
  // Where a short interval resolves the erosion field, vary the bulk
  // extinction across the same billows. The bounded multiplier keeps
  // clear cells clear and leaves some scattering even in deep hollows.
  let fill = cloudCellMassScale(billowFbm, resolvedWeight);
  *viewScale = vec2<f32>(resolvedWeight, fill);
//>>ifdef CLOUD_REGIONAL_CONDENSATE
  if (*providerDensity >= 0.0) {
    *providerDensity = cloudClipmapErode(*providerDensity, erosionLo) * sample.densityFactor * fill;
  }
//>>endif
  return density * sample.densityFactor * fill;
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

//>>ifdef CLOUD_MARCH_EMIT_RECONSTRUCTION
// The radiance weight is the opacity contributed by this sample. Keep its
// position for reprojection separately from the air-light interval midpoint.
fn accumulateCloudDepth(
  result: ptr<function, DeckResult>,
  sampleDistance: f32,
  sampleWeight: f32,
) {
  if ((*result).frontDistance < 0.0 && sampleWeight > 0.0) {
    (*result).frontDistance = sampleDistance;
  }
  (*result).weightedDistanceSum += sampleWeight * sampleDistance;
}
//>>endif

// March one cloud shell [deckBottom, deckTop] along the view ray and return its
// tone-mapped, aerial-hazed color and alpha. The scene composite is the caller's,
// since it differs between the single shell and the front-to-back stack.
// `marchSamplePhase` of 0.5 samples interval midpoints; the jitter tier supplies
// a spatial or temporal phase instead. A ray that misses the shell, or whose
// layer is fully occluded by depth, returns alpha 0 and contributes nothing to
// the composite.
// A ray grazing the lower ellipsoid can enter the same layer twice.
// The second interval starts only after the empty chord, before occlusion.
fn cloudHasReturnInterval(inner: vec2<f32>, stop: f32, limit: f32) -> bool {
  // The stacked compositor sorts entire layers by first entry. Without
  // interleaving, a far upper bank would cover a nearer lower deck.
  if (multiDeckEnabled()) {
    return false;
  }
  return inner.x > 0.0 && stop == inner.x && inner.y > stop && inner.y < limit;
}

// The aerial resolve already supplies up to CLOUD_AERIAL_MAX of air light.
// Beyond that optical depth the background sky supplies the remainder.
fn cloudBankContrast(opticalDepth: f32) -> f32 {
  return min(1.0, exp(-opticalDepth) / (1.0 - CLOUD_AERIAL_MAX));
}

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
  // Convective towers follow the projected footprint even outside the grid.
  // Hero storm stamps can extend the shell at any height.
  if (cloudClipmap.reserved5.x > effDeckTop) {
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
  // Use the same shell and depth limits for both sides of a grazing ray.
//>>ifdef CLOUD_REGIONAL_WEATHER_COVERAGE
  let shellDir = resolvedViewRay.dir;
  let shellOrigin = resolvedViewRay.origin;
  let shellLow = resolvedViewRay.centerLow;
  let ortho = resolvedViewRay.isOrtho;
//>>else
  let shellDir = rayDir;
  let shellOrigin = rayOrigin;
  let shellLow = centerLow;
  let ortho = false;
//>>endif
  if (highPrecisionEnabled()) {
    tInner = rayEllipsoidIntersectRTE(shellDir, centerHigh, shellLow, innerAxes);
    tOuter = rayEllipsoidIntersectRTE(shellDir, centerHigh, shellLow, outerAxes);
  } else {
    tInner = rayEllipsoidIntersect(shellOrigin, shellDir, innerAxes);
    tOuter = rayEllipsoidIntersect(shellOrigin, shellDir, outerAxes);
  }
  if (tOuter.y <= 0.0) {
    return result;
  }
  // The CPU supplies WGS84 cartographic height for perspective. Each
  // orthographic pixel has its own origin and therefore its own altitude.
  let below = select(cloud.cameraGeodeticHeight < effDeckBottom,
    tInner.x < 0.0 && tInner.y > 0.0, ortho);
  var tStart = max(select(tOuter.x, tInner.y, below), 0.0);
  var tEnd = tOuter.y;
  // On a sky pixel the far limit remains the outer ellipsoid. Both
  // intervals must stop at opaque terrain, geometry or the range cap.
//>>ifdef CLOUD_REVERSE_Z_DEPTH
  if (sceneDepth > 0.0) {
    let cameraForward = normalize(-cloud.inverseView[2].xyz);
    let safeNear = max(cloud.nearPlane, 1.0e-4);
    let safeFar = max(cloud.farPlane, safeNear + 1.0);
    if (ortho) {
      let tSceneHit = max(0.0, (1.0 - clamp(sceneDepth, 0.0, 1.0)) * (safeFar - safeNear));
      tEnd = min(tEnd, tSceneHit);
    } else {
      let nearOverFar = safeNear / safeFar;
      let eyeDist = safeNear / max(nearOverFar + sceneDepth * (1.0 - nearOverFar), 1.0e-12);
      let tSceneHit = eyeDist / max(dot(shellDir, cameraForward), 1e-6);
      tEnd = min(tEnd, tSceneHit);
    }
  }
//>>else
  if (sceneDepth < 0.999999) {
    let cameraForward = normalize(-cloud.inverseView[2].xyz);
    let eyeDist = logDepthToEyeDistance(sceneDepth, cloud.nearPlane, cloud.farPlane);
    if (ortho) {
      let tSceneHit = max(0.0, eyeDist - max(cloud.nearPlane, 0.0));
      tEnd = min(tEnd, tSceneHit);
    } else {
      let tSceneHit = eyeDist / max(dot(shellDir, cameraForward), 1e-6);
      tEnd = min(tEnd, tSceneHit);
    }
  }
//>>endif
  if (cloud.maxRayDistance > 0.0) {
    tEnd = min(tEnd, cloud.maxRayDistance);
  }
  let firstEntry = tStart;
  let rayLimit = tEnd;
  if (tInner.x > tStart && tInner.y > tInner.x) {
    tEnd = min(tEnd, tInner.x);
  }
  if (tStart >= tEnd || tEnd <= 0.0) {
    return result;
  }
  let steps = i32(cloud.maxSteps);
  let sunDir = normalize(cloud.sunDirection);
  let cosTheta = dot(shellDir, sunDir);
  // Reduce sampling only when the projected pixel can no longer resolve towers.
  let orbitalBlend = cloudSatelliteWeight();
  var highAltStepBlend = 0.0;
  var orbitalStormHero = false;
//>>ifdef CLOUD_TOROIDAL_CLIPMAP
  orbitalStormHero = cloudClipmap.flagsAndStorms.y > 0.5;
//>>endif
  let orbitalSteps = min(steps, select(8, 12, orbitalStormHero));
  let layerThickness = effDeckTop - effDeckBottom;

//>>ifdef CLOUD_REALIZED_PREVIEW
//>>else
//>>ifdef CLOUD_WEATHER_VERTICAL
//>>else
//>>ifdef CLOUD_WEATHER_POPULATIONS
//>>else
  // Three-layer wind-tensor orbital cloud path and its debug visualizer
  // (no cost and no change when debugWindMode == 0):
  //   - Layer 0: coverage / genus / baseShift / opticalDensity (RK2 advected in Pass 2)
  //   - Layer 1 (850 hPa): u_low, v_low, w_vert (+updraft/-downdraft), vort_conv
  //   - Layer 2 (250 hPa): u_upper, v_upper, topHeight, cirrusOutflowApron
  //   - Dual-phase periodic flowmap advection (bounded <= 35 km, ZERO folding at 1x-600x)
  //   - Dynamics-driven 3-tap curved streamline LIC + updraft cauliflower turrets +
  //     downdraft dry-slot clearing + post-frontal wind-aligned open-cell honeycombs.
  if (
    (orbitalBlend >= 0.99 || cloud.cameraGeodeticHeight >= 210000.0) &&
    !orbitalStormHero &&
    cloud.weatherMapEnabled > 0.5 &&
    !multiDeckEnabled()
  ) {
    let tMidOrb = mix(tStart, tEnd, 0.36);
    let pOrb = rayOrigin + rayDir * tMidOrb;
    let uOrb = normalize(pOrb);
    let wUv0 = worldToWeatherUV(pOrb);
    let w0 = textureSampleLevel(weatherTex, weatherSampler, wUv0, 0, 0.0);
    let numWeatherLayers = textureNumLayers(weatherTex);
    let hasDualLayer = cloud.weatherMapEnabled > 1.5 && numWeatherLayers >= 2u;
    let hasTriLayer = cloud.weatherMapEnabled > 1.5 && numWeatherLayers >= 3u;
    var w1 = vec4<f32>(0.5, 0.5, clamp(w0.g * 0.72 + w0.r * 0.20, 0.12, 0.95), w0.b * 4.5);
    var w2 = vec4<f32>(0.5, 0.5, clamp(w0.g * 0.72 + w0.r * 0.20, 0.12, 0.95), w0.b * 4.5);
    if (hasTriLayer) {
      w1 = textureSampleLevel(weatherTex, weatherSampler, wUv0, 1, 0.0);
      w2 = textureSampleLevel(weatherTex, weatherSampler, wUv0, 2, 0.0);
    } else if (hasDualLayer) {
      w1 = textureSampleLevel(weatherTex, weatherSampler, wUv0, 1, 0.0);
      w2 = w1;
    }

    // Decode 850 hPa lower wind, vertical velocity w, vorticity, 250 hPa jet, top height & cirrus apron.
    let flowLow2 = (w1.rg - vec2<f32>(0.5)) * 2.083;
    let flowLowMag = length(flowLow2);
    let flowLowDir2 = select(vec2<f32>(0.92, 0.38), flowLow2 / max(flowLowMag, 1.0e-4), flowLowMag > 0.05);
    let wVert = select(clamp((w0.g - 0.45) * 0.8, -0.6, 0.8), (w1.b - 0.5) * 2.083, hasTriLayer);
    let vortConv = select(0.0, (w1.a - 0.5) * 2.083, hasTriLayer);
    let flowUpp2 = select(flowLow2, (w2.rg - vec2<f32>(0.5)) * 2.083, hasTriLayer);
    let flowUppMag = length(flowUpp2);
    let flowUppDir2 = select(vec2<f32>(0.94, 0.34), flowUpp2 / max(flowUppMag, 1.0e-4), flowUppMag > 0.05);
    let shear2 = flowUpp2 - flowLow2;
    let shearMag = length(shear2);
    let shearDir2 = select(flowUppDir2, shear2 / max(shearMag, 1.0e-4), shearMag > 0.06);
    let topHeightNorm = select(w1.b, w2.b, hasTriLayer);

    // Exact Nyquist surface pixel footprint (km) guarded for perspective vs ortho.
    let isPersp = abs(cloud.inverseProjection[2].w) > 1.0e-6;
    let viewCos = max(abs(dot(uOrb, rayDir)), 0.14);
    let camPxMeters = select(
      2.0 * abs(cloud.inverseProjection[1].y) / max(cloud.resolution.y, 1.0),
      cloudViewPixelFootprint(tMidOrb, cloud.inverseProjection[1].y, cloud.resolution.y),
      isPersp,
    );
    let pxKm = clamp((camPxMeters * 0.001) / max(viewCos, 0.25), 0.02, 25.0);

    let debugWindMode = (u32(cloud.qualityFlags) >> 14u) & 7u;
    let covMacro = clamp(w0.r * (0.45 + 1.10 * cloud.coverage), 0.0, 1.0);
    if (covMacro <= 0.045 && debugWindMode == 0u) {
      return result;
    }

    // Local tangent ENU & 3D synoptic vector basis.
    let eRaw = vec3<f32>(-uOrb.y, uOrb.x, 0.0);
    let eLen = length(eRaw);
    let eOrb = select(vec3<f32>(1.0, 0.0, 0.0), eRaw / max(eLen, 1.0e-5), eLen > 1.0e-4);
    let nOrb = normalize(cross(uOrb, eOrb));
    let flowDir3 = normalize(eOrb * flowLowDir2.x + nOrb * flowLowDir2.y);
    let flowVec3 = eOrb * flowLow2.x + nOrb * flowLow2.y;
    let shearDir3 = normalize(eOrb * shearDir2.x + nOrb * shearDir2.y);

    // Render base clouds when debugWindMode is OFF (0) or Composite + Clouds (1).
    var baseCloudRgb = vec3<f32>(0.0);
    var baseCloudAlpha = 0.0;
    if ((debugWindMode == 0u || debugWindMode == 1u) && covMacro > 0.045) {
      // Dual-phase periodic flowmap advection: a tangential pull of at most 35 km
      // along the 850 hPa streamlines, crossfaded so vortices never fold.
      let flowCycleT = cloud.time * (1.0 / 900.0);
      let phaseA = fract(flowCycleT);
      let phaseB = fract(flowCycleT + 0.5);
      let phaseBlend = smoothstep(0.0, 1.0, abs(2.0 * phaseA - 1.0));
      let dispA = (phaseA - 0.5) * 0.0105;
      let dispB = (phaseB - 0.5) * 0.0105;
      let driftRad = cloud.time * 0.00000035;
      let cD = cos(driftRad);
      let sD = sin(driftRad);
      let uAdv = vec3<f32>(uOrb.x * cD - uOrb.y * sD, uOrb.x * sD + uOrb.y * cD, uOrb.z);
      let uFlowA = normalize(uAdv - flowVec3 * dispA);
      let uFlowB = normalize(uAdv - flowVec3 * dispB);

      let lod1 = clamp(log2(max(pxKm / 1.45, 1.0)), 0.35, 3.0);
      let s1A = textureSampleLevel(cloudShapeTex, cloudNoiseSampler, uFlowA * 24.0 + vec3<f32>(0.17, 0.31, 0.47), lod1);
      let s1B = textureSampleLevel(cloudShapeTex, cloudNoiseSampler, uFlowB * 24.0 + vec3<f32>(0.17, 0.31, 0.47), lod1);
      let varGain = mix(1.0, 1.32, 1.0 - abs(2.0 * phaseBlend - 1.0));
      let s1Raw = mix(s1A, s1B, phaseBlend);
      let s1 = clamp(vec4<f32>(0.44) + (s1Raw - vec4<f32>(0.44)) * varGain, vec4<f32>(0.0), vec4<f32>(1.0));
      // Soft flow-sheared macro curl (kept strictly below Nyquist warp limit on p3
      // so fine cumulus domes NEVER fold into marbled-paper fingerprint squiggles!).
      let curlWarpMacro = (eOrb * (s1.g - 0.5) + nOrb * (s1.b - 0.5)) * 0.0036 - flowVec3 * (0.0024 * (s1.r - 0.44));
      let curlWarpFine = (eOrb * (s1.g - 0.5) + nOrb * (s1.b - 0.5)) * 0.0013;
      let uW = normalize(uAdv + curlWarpMacro);
      let uWFine = normalize(uAdv + curlWarpFine);
      let uWFlowA = normalize(uFlowA + curlWarpMacro * 0.55);
      let uWFlowB = normalize(uFlowB + curlWarpMacro * 0.55);

      // Dynamics-driven regime weights from 3-layer wind tensor (updraft, downdraft, shear, open-cell).
      let updraftW = smoothstep(0.10, 0.62, wVert);
      let downdraftErode = 1.0 - smoothstep(-0.44, -0.06, wVert);
      let cellBand = smoothstep(0.08, 0.24, covMacro) * (1.0 - smoothstep(0.48, 0.68, covMacro))
        * (1.0 - smoothstep(0.42, 0.62, w0.g)) * (1.0 - smoothstep(0.32, 0.52, topHeightNorm))
        * (1.0 - updraftW * 0.85);
      let convBand = clamp(max(smoothstep(0.56, 0.86, w0.g) * smoothstep(0.30, 0.74, covMacro), updraftW * smoothstep(0.28, 0.70, covMacro)), 0.0, 1.0);
      let shearRibbonW = clamp(
        (1.0 - convBand * 0.68) * (1.0 - cellBand * 0.88) *
        smoothstep(0.10, 0.62, flowLowMag + shearMag * 0.50 + max(vortConv, 0.0) * 0.25),
        0.0,
        1.0,
      );

      // Octave 2 (F = 68, 93.7 km period): Nyquist-safe coherent 3-tap streamline LIC per
      // flow phase along 850 hPa spiral + 250 hPa shear, smoothly blended by phaseBlend.
      let lod2 = clamp(log2(max(pxKm / 0.62, 1.0)), 0.45, 2.4);
      let p2A = uWFlowA * 68.0;
      let p2B = uWFlowB * 68.0;
      var s2: vec4<f32>;
      if (shearRibbonW > 0.08) {
        let licDir = normalize(flowDir3 + shearDir3 * (0.35 * clamp(shearMag, 0.0, 1.0)));
        let licStep = licDir * 0.11;
        let s2MA = textureSampleLevel(cloudShapeTex, cloudNoiseSampler, p2A - licStep, lod2);
        let s2CA = textureSampleLevel(cloudShapeTex, cloudNoiseSampler, p2A, lod2);
        let s2PA = textureSampleLevel(cloudShapeTex, cloudNoiseSampler, p2A + licStep, lod2);
        let s2MB = textureSampleLevel(cloudShapeTex, cloudNoiseSampler, p2B - licStep, lod2);
        let s2CB = textureSampleLevel(cloudShapeTex, cloudNoiseSampler, p2B, lod2);
        let s2PB = textureSampleLevel(cloudShapeTex, cloudNoiseSampler, p2B + licStep, lod2);
        let licA = s2MA * 0.27 + s2CA * 0.46 + s2PA * 0.27;
        let licB = s2MB * 0.27 + s2CB * 0.46 + s2PB * 0.27;
        let s2Lic = mix(licA, licB, phaseBlend);
        s2 = mix(mix(s2CA, s2CB, phaseBlend), s2Lic, shearRibbonW);
      } else {
        let s2A = textureSampleLevel(cloudShapeTex, cloudNoiseSampler, p2A, lod2);
        let s2B = textureSampleLevel(cloudShapeTex, cloudNoiseSampler, p2B, lod2);
        s2 = mix(s2A, s2B, phaseBlend);
      }

      // Octave 3 (F = 165, 38.6 km period): Nyquist-clamped 2-tap symmetric sheared-ribbon LIC
      // (strictly <= 2 fetches on shearRibbonW > 0.22, C0-continuous on both boundaries).
      let lod3 = clamp(log2(max(pxKm / 0.34, 1.0)), 0.55, 3.2);
      let p3 = uWFine * 165.0 + vec3<f32>(0.29, 0.53, 0.11);
      let bandNyquistW = 1.0 - smoothstep(4.5, 11.0, pxKm);
      let bandMix = shearRibbonW * bandNyquistW;
      var s3: vec4<f32>;
      var rainbandRidge = 0.5;
      if (shearRibbonW > 0.22 && bandNyquistW > 0.01) {
        let licDir3 = normalize(flowDir3 + shearDir3 * (0.30 * clamp(shearMag, 0.0, 1.0)));
        let crossBand3 = normalize(cross(uOrb, licDir3));
        let rampStep = smoothstep(0.22, 0.58, shearRibbonW) * smoothstep(0.01, 0.15, bandNyquistW);
        let fineStep = (licDir3 * 0.095 + crossBand3 * ((s1.g - 0.5) * 0.020)) * rampStep;
        let s3Raw = (textureSampleLevel(cloudShapeTex, cloudNoiseSampler, p3 - fineStep * 0.5, lod3) + textureSampleLevel(cloudShapeTex, cloudNoiseSampler, p3 + fineStep * 0.5, lod3)) * 0.5;
        let s3Means = vec4<f32>(0.431, 0.54, 0.50, 0.50);
        s3 = clamp(s3Means + (s3Raw - s3Means) * mix(1.0, 1.15, rampStep), vec4<f32>(0.0), vec4<f32>(1.0));
        rainbandRidge = s3.r;
      } else {
        s3 = textureSampleLevel(cloudShapeTex, cloudNoiseSampler, p3, lod3);
        rainbandRidge = s3.r;
      }
      var detailMod = 0.5;
      if (pxKm < 0.35) {
        let detailTexDim = f32(max(textureDimensions(cloudDetailTex, 0).x, 1u));
        let detailTexelKm = (6371.0 / 1200.0) / detailTexDim;
        let lod4 = clamp(log2(max(pxKm / max(detailTexelKm, 1.0e-4), 1.0)), 0.2, 2.5);
        let s4 = textureSampleLevel(cloudDetailTex, cloudNoiseSampler, uWFine * 1200.0, lod4);
        let leoWeight = 1.0 - smoothstep(0.10, 0.35, pxKm);
        detailMod = mix(0.5, s4.r * 0.55 + s4.g * 0.30 + s4.b * 0.15, leoWeight);
      }

      // Silky multi-scale GOES-16 cloud texture: broad mesoscale spiral bands (s1.r + s2.r)
      // carry the wispy filament structure; fine FBM (s3.r) adds soft cotton granulation,
      // while Worley dome bumps (s3.g) are gated strictly to convective updrafts.
      let convUpW = convBand * updraftW;
      let silkyGrain = s2.r * 0.50 + s3.r * mix(0.46, 0.32, convUpW) + s3.g * mix(0.04, 0.18, convUpW);
      let mesoBand = s1.r * 0.38 + s2.r * 0.50 + s2.g * 0.12;
      let granularBillow = smoothstep(0.16, 0.80, silkyGrain * 0.44 + mesoBand * 0.56 + (detailMod - 0.5) * 0.16);
      let turretDome = smoothstep(0.14, 0.80, s3.r * 0.48 + s3.g * 0.28 + s2.r * 0.24 + (detailMod - 0.5) * 0.18);
      let stratBand = smoothstep(0.18, 0.78, s2.r * 0.50 + s1.r * 0.26 + mix(s3.r, rainbandRidge, bandMix) * 0.24);

      // Octave 5: Soft cottony post-frontal open-cell marine Sc honeycombs & cloud streets
      var openCellDensity = 0.0;
      if (cellBand > 0.02) {
        let lodCell = clamp(log2(max(pxKm / 0.85, 1.0)), 0.45, 2.1);
        let streetW = smoothstep(0.30, 0.88, flowLowMag) * 0.0022;
        let uCellCoord = normalize(uWFine + flowDir3 * ((s2.r - 0.431) * streetW)) * 66.0 + vec3<f32>(0.41, 0.19, 0.63);
        let sCell = textureSampleLevel(cloudShapeTex, cloudNoiseSampler, uCellCoord, lodCell);
        let polyWall = 1.0 - smoothstep(0.22, 0.55, sCell.g);
        let cellBeads = smoothstep(0.22, 0.80, s3.r * 0.56 + s2.r * 0.44);
        let isolatedPuffs = smoothstep(0.62, 0.88, s3.r * 0.55 + s3.g * 0.45) * (1.0 - polyWall) * 0.32;
        openCellDensity = clamp(polyWall * (0.26 + 1.12 * cellBeads) + isolatedPuffs, 0.0, 1.38);
      }

      // Carve organic spiral rainband gaps inside cyclone shields (mesoGapMod 0.62..1.28)
      // so broad shields break into feathered curved filaments instead of white slabs.
      let mesoGapMod = mix(0.62 + 0.66 * stratBand, 0.92 + 0.32 * turretDome, convBand * updraftW);
      let frontMod = mix(
        mix(0.30 + 0.98 * granularBillow, 0.24 + 1.06 * stratBand, shearRibbonW * 0.72) * mesoGapMod,
        0.42 + 1.04 * turretDome,
        convBand * 0.72,
      );
      let regimeCov = mix(
        covMacro * frontMod,
        covMacro * openCellDensity * 1.24,
        cellBand * 0.88,
      ) * (1.0 - downdraftErode * 0.64);
      let effectiveCov = clamp(smoothstep(0.05, 0.90, regimeCov), 0.0, 1.0);
      if (effectiveCov > 0.012) {
        // Gentle powdery GOES-16 dome relief (strong strictly on convective updraft turrets,
        // silky & low-contrast on stratiform shields — ZERO embossed Worley fish-scales!).
        let baseTopKm = topHeightNorm * 15.0 + updraftW * 1.8;
        let fineBumpKm = (turretDome * (1.1 + 2.4 * convBand * updraftW) + stratBand * 0.8) * effectiveCov;
        let h0Km = baseTopKm * effectiveCov + fineBumpKm;
        let sunElev = dot(uOrb, sunDir);
        let sunTanRaw = sunDir - uOrb * sunElev;
        let sunTanLen = length(sunTanRaw);
        let sunTan = select(eOrb, sunTanRaw / max(sunTanLen, 1.0e-5), sunTanLen > 1.0e-4);
        let tanSunElev = max(sunElev, 0.08) / max(sqrt(max(1.0 - sunElev * sunElev, 0.01)), 0.12);

        let dMicroKm = clamp(pxKm * 3.0, 3.8, 7.2);
        let dMesoKm = clamp(pxKm * 5.5, 8.0, 16.0);
        let p2SunA = (uWFlowA + sunTan * (dMesoKm / 6371.0)) * 68.0;
        let p2SunB = (uWFlowB + sunTan * (dMesoKm / 6371.0)) * 68.0;
        let s2Sun = mix(
          textureSampleLevel(cloudShapeTex, cloudNoiseSampler, p2SunA, lod2 + 0.35),
          textureSampleLevel(cloudShapeTex, cloudNoiseSampler, p2SunB, lod2 + 0.35),
          phaseBlend,
        );
        let p3Sun = (uWFine + sunTan * (dMicroKm / 6371.0)) * 165.0 + vec3<f32>(0.29, 0.53, 0.11);
        let s3Sun = textureSampleLevel(cloudShapeTex, cloudNoiseSampler, p3Sun, lod3 + 0.35);
        let domeSun = s2Sun.r * 0.50 + s3Sun.r * mix(0.46, 0.32, convUpW) + s3Sun.g * mix(0.04, 0.18, convUpW);
        let reliefStrength = 0.54 + 1.28 * convUpW + 0.36 * bandMix;
        let microRelief = clamp((silkyGrain - domeSun) * reliefStrength, -0.55, 0.65);

        let distsKm = array<f32, 3>(8.0, 24.0, 64.0);
        var hNearKm = h0Km;
        var hMidKm = h0Km;
        var maxShadowExcess = 0.0;
        let topLayerIdx = select(1, 2, hasTriLayer);
        for (var tap: i32 = 0; tap < 3; tap = tap + 1) {
          let dKm = distsKm[tap];
          let pUp = pOrb + sunTan * (dKm * 1000.0);
          let uvUp = worldToWeatherUV(pUp);
          let w0Up = textureSampleLevel(weatherTex, weatherSampler, uvUp, 0, 0.0);
          var topUpKm = clamp(w0Up.g * 0.72 + w0Up.r * 0.20, 0.12, 0.95) * 15.0;
          if (hasDualLayer) {
            topUpKm = textureSampleLevel(weatherTex, weatherSampler, uvUp, topLayerIdx, 0.0).b * 15.0;
          }
          let covUp = clamp(w0Up.r * (0.45 + 1.10 * cloud.coverage), 0.0, 1.0);
          let hUpKm = topUpKm * smoothstep(0.06, 0.72, covUp) + 1.55 * smoothstep(0.50, 0.84, w0Up.g) * covUp;
          if (tap == 0) { hNearKm = hUpKm; }
          if (tap == 1) { hMidKm = hUpKm; }
          let rayHeightKm = h0Km + dKm * tanSunElev;
          maxShadowExcess = max(maxShadowExcess, (hUpKm - rayHeightKm) * (1.0 - f32(tap) * 0.15));
        }
        let selfShadow = exp(-max(maxShadowExcess, 0.0) * 0.80);
        let slopeMacro = clamp((h0Km - hNearKm) * 0.40 + (h0Km - hMidKm) * 0.22, -0.88, 0.96);
        let sunSlope = clamp(microRelief * 0.46 + slopeMacro * 0.54, -0.94, 1.0);

        var cirrusShadow = 1.0;
        if (hasDualLayer && sunElev > 0.02 && h0Km < 10.5) {
          let parallaxM = ((11.0 - h0Km) * 1000.0) / max(sunElev, 0.16);
          let pCirUp = pOrb + sunDir * min(parallaxM, 95000.0);
          let cirApron = textureSampleLevel(weatherTex, weatherSampler, worldToWeatherUV(pCirUp), topLayerIdx, 0.0).a;
          cirrusShadow = 1.0 - clamp(cirApron * 0.34, 0.0, 0.34);
        }

        let localSun = cloudLocalSunlight(pOrb, sunDir);
        let localDay = cloudLocalDaylight(pOrb, sunDir);
        let sunUpPos = max(sunElev, 0.0);
        let crestMix = clamp(
          0.46 + sunSlope * 0.44 + smoothstep(2.4, 13.5, h0Km) * 0.24 + silkyGrain * 0.14 - (1.0 - selfShadow) * 0.50,
          0.0,
          1.0,
        );
        let leeCol = vec3<f32>(0.28, 0.39, 0.58);
        let crestCol = vec3<f32>(1.0, 0.996, 0.988);
        let albedoOrb = mix(leeCol, crestCol, crestMix);
        let directFactor = (0.34 + 2.18 * pow(sunUpPos, 0.64)) * mix(0.48, 1.26, crestMix) * (0.40 + 0.60 * selfShadow) * cirrusShadow;
        let directRad = albedoOrb * localSun * directFactor * cloud.sunIntensity;
        let ambOrb = mix(cloud.groundAmbientColor, cloud.skyAmbientColor, clamp(h0Km / 14.0, 0.15, 1.0))
          * cloud.ambientIntensity * 0.72 * localDay * (0.50 + 0.50 * selfShadow);
        let twiW = smoothstep(-0.06, 0.04, sunElev) * (1.0 - smoothstep(0.08, 0.24, sunElev));
        let twiGlow = vec3<f32>(0.92, 0.42, 0.20) * twiW * (0.42 + 0.58 * crestMix) * cloud.sunIntensity;
        let nightHemi = (1.0 - smoothstep(-0.08, 0.04, sunElev)) * clamp(cloud.ambientIntensity / 1.5, 0.0, 1.0);
        let nightGlow = vec3<f32>(0.08, 0.14, 0.28) * (1.0 / max(cloud.exposure, 0.08)) * nightHemi;
        let rawOrbRad = directRad + ambOrb + twiGlow + nightGlow;
        let shadedOrb = rawOrbRad / (vec3<f32>(1.0) + max(rawOrbRad, vec3<f32>(0.0)) * 0.032);

        let optDenOrb = clamp(0.6 + w0.a * 0.8 + updraftW * 0.24, 0.35, 1.55) * max(cloud.densityMultiplier, 0.08);
        let tauView = effectiveCov * optDenOrb * (1.42 + 0.98 * smoothstep(2.0, 12.0, h0Km)) / pow(viewCos, 0.55);
        let orbTrans = exp(-tauView * 2.42);
        let orbOpacity = clamp(1.0 - orbTrans, 0.0, 1.0);
        let resolvedOrb = cloudResolveDeck(
          rayOrigin,
          rayDir,
          sunDir,
          tMidOrb,
          tEnd,
          deckBottom,
          deckTop,
          shadedOrb * orbOpacity,
          orbTrans,
          orbOpacity * tMidOrb,
          orbOpacity * (deckBottom + h0Km * 1000.0),
        );
        baseCloudRgb = resolvedOrb.rgb;
        baseCloudAlpha = resolvedOrb.a;
      }
    }

    if (debugWindMode == 0u) {
      result.hazed = baseCloudRgb;
      result.alpha = baseCloudAlpha;
//>>ifdef CLOUD_MARCH_EMIT_RECONSTRUCTION
      // The orbital shortcut assigns the full deck opacity to one sample.
      // Its moment must accompany that opacity when cirrus lies in front.
      accumulateCloudDepth(&result, tMidOrb, baseCloudAlpha);
//>>endif
      return result;
    }

    // Live GPU Wind-Tensor Debug Visualizer (Modes 1..4, uniform equal-area spherical vector grid —
    // cellDeg uses frame-uniform cameraGeodeticHeight instead of per-pixel pxKm so zero Moire stretch!).
    let latD = asin(clamp(uOrb.z, -1.0, 1.0));
    let lonD = atan2(uOrb.y, uOrb.x);
    let cellDeg = clamp(cloud.cameraGeodeticHeight * 0.00000088, 1.25, 3.2);
    let dLat = cellDeg * (3.14159265 / 180.0);
    let latCenter = floor(latD / dLat + 0.5) * dLat;
    let cosCenter = max(cos(latCenter), 0.16);
    let dLon = dLat / cosCenter;
    let lonCenter = floor(lonD / dLon + 0.5) * dLon;
    let localP = vec2<f32>((lonD - lonCenter) * cosCenter / dLat, (latD - latCenter) / dLat);

    // Evaluate crisp antialiased chevron arrows for 850 hPa low wind & 250 hPa upper jet.
    let alongLow = dot(localP, flowLowDir2);
    let perpLow = localP.x * (-flowLowDir2.y) + localP.y * flowLowDir2.x;
    let halfLenLow = clamp(0.13 + flowLowMag * 0.24, 0.13, 0.38);
    let shaftLow = smoothstep(0.044, 0.020, abs(perpLow))
      * smoothstep(-halfLenLow - 0.03, -halfLenLow + 0.02, alongLow)
      * smoothstep(halfLenLow + 0.01, halfLenLow - 0.03, alongLow);
    let headLow = smoothstep(0.046, 0.018, abs(abs(perpLow) - (halfLenLow - alongLow) * 0.75))
      * smoothstep(halfLenLow - 0.16, halfLenLow - 0.12, alongLow)
      * smoothstep(halfLenLow + 0.02, halfLenLow - 0.01, alongLow);
    let arrowLow = clamp(max(shaftLow, headLow) * smoothstep(0.05, 0.16, flowLowMag), 0.0, 1.0);

    let alongUpp = dot(localP, flowUppDir2);
    let perpUpp = localP.x * (-flowUppDir2.y) + localP.y * flowUppDir2.x;
    let halfLenUpp = clamp(0.13 + flowUppMag * 0.24, 0.13, 0.38);
    let shaftUpp = smoothstep(0.040, 0.018, abs(perpUpp))
      * smoothstep(-halfLenUpp - 0.03, -halfLenUpp + 0.02, alongUpp)
      * smoothstep(halfLenUpp + 0.01, halfLenUpp - 0.03, alongUpp);
    let headUpp = smoothstep(0.042, 0.016, abs(abs(perpUpp) - (halfLenUpp - alongUpp) * 0.75))
      * smoothstep(halfLenUpp - 0.15, halfLenUpp - 0.11, alongUpp)
      * smoothstep(halfLenUpp + 0.02, halfLenUpp - 0.01, alongUpp);
    let arrowUpp = clamp(max(shaftUpp, headUpp) * smoothstep(0.06, 0.18, flowUppMag), 0.0, 1.0);

    // Diverging updraft (+w warm orange/crimson) vs downdraft (-w cyan/cobalt) palette.
    let wUp = clamp(wVert * 1.35, 0.0, 1.0);
    let wDn = clamp(-wVert * 1.35, 0.0, 1.0);
    let vertMapCol = mix(
      mix(vec3<f32>(0.08, 0.10, 0.14), vec3<f32>(0.04, 0.56, 1.00), wDn),
      mix(vec3<f32>(1.00, 0.28, 0.06), vec3<f32>(1.00, 0.92, 0.22), smoothstep(0.45, 0.95, wUp)),
      wUp,
    );
    // Speed heatmap for 850 hPa wind (navy -> teal -> emerald -> gold -> crimson).
    let spdN = clamp(flowLowMag * 0.92, 0.0, 1.0);
    let spdCol = mix(
      mix(vec3<f32>(0.03, 0.08, 0.24), vec3<f32>(0.04, 0.58, 0.62), smoothstep(0.0, 0.35, spdN)),
      mix(vec3<f32>(0.96, 0.80, 0.12), vec3<f32>(0.98, 0.18, 0.10), smoothstep(0.65, 1.0, spdN)),
      smoothstep(0.35, 0.78, spdN),
    );
    // Shear heatmap for 250 hPa jet & vertical shear |v_upper - v_low|.
    let shrN = clamp(shearMag * 0.78, 0.0, 1.0);
    let shrCol = mix(
      mix(vec3<f32>(0.06, 0.04, 0.22), vec3<f32>(0.62, 0.12, 0.68), smoothstep(0.0, 0.45, shrN)),
      vec3<f32>(1.00, 0.86, 0.18),
      smoothstep(0.45, 1.0, shrN),
    );

    // Scale debug luminance cleanly for HDR + AgX legibility.
    let dbgGain = 1.45;
    var dbgRgb = vec3<f32>(0.0);
    var dbgAlpha = 0.0;
    if (debugWindMode == 1u) {
      // Mode 1: Composite + Clouds (clouds + translucent updraft/downdraft + 850 hPa gold/white & 250 hPa magenta arrows).
      let tintA = clamp(max(wUp, wDn) * 0.36, 0.0, 0.38);
      let arrowCol = mix(vec3<f32>(1.00, 0.92, 0.30), vec3<f32>(1.00, 0.35, 0.88), arrowUpp * 0.55) * dbgGain;
      let arrowA = clamp(max(arrowLow * 0.95, arrowUpp * 0.55), 0.0, 1.0);
      let fieldPremul = vertMapCol * (dbgGain * tintA);
      let baseOverField = baseCloudRgb + fieldPremul * (1.0 - baseCloudAlpha);
      let baseOverFieldA = baseCloudAlpha + tintA * (1.0 - baseCloudAlpha);
      dbgRgb = mix(baseOverField, arrowCol, arrowA);
      dbgAlpha = clamp(max(baseOverFieldA, arrowA), 0.0, 1.0);
    } else if (debugWindMode == 2u) {
      // Mode 2: 850 hPa Lower Spiral Wind Speed + Vorticity Rim + Crisp White Spiral Arrows.
      let vortRing = vec3<f32>(1.0, 0.42, 0.18) * max(vortConv, 0.0) * 0.22
        + vec3<f32>(0.18, 0.72, 1.0) * max(-vortConv, 0.0) * 0.22;
      let field = (spdCol + vortRing) * dbgGain;
      let col = mix(field, vec3<f32>(1.0, 1.0, 1.0) * (dbgGain * 1.4), arrowLow);
      dbgAlpha = 0.84;
      dbgRgb = col * dbgAlpha;
    } else if (debugWindMode == 3u) {
      // Mode 3: Vertical Motion w (Updrafts crimson/gold vs Downdrafts cyan/cobalt) + Wind Ticks.
      let col = mix(vertMapCol * dbgGain, vec3<f32>(1.0, 1.0, 1.0) * (dbgGain * 1.25), arrowLow * 0.82);
      dbgAlpha = 0.84;
      dbgRgb = col * dbgAlpha;
    } else {
      // Mode 4: 250 hPa Upper Jet & Vertical Wind Shear (gold 250 hPa vs cyan 850 hPa arrows).
      var col = shrCol * dbgGain;
      col = mix(col, vec3<f32>(0.22, 0.94, 1.00) * (dbgGain * 1.25), arrowLow * 0.75);
      col = mix(col, vec3<f32>(1.00, 0.94, 0.24) * (dbgGain * 1.45), arrowUpp * 0.95);
      dbgAlpha = 0.86;
      dbgRgb = col * dbgAlpha;
    }
    result.hazed = dbgRgb;
    result.alpha = dbgAlpha;
    return result;
  }
//>>ifdef CLOUD_TOROIDAL_CLIPMAP
//>>ifdef CLOUD_REGIONAL_WEATHER_COVERAGE
//>>else
//>>ifdef CLOUD_RESOLVED_COLUMN
//>>else
  if (!orbitalStormHero && cloud.weatherMapEnabled > 0.5 && !multiDeckEnabled()) { highAltStepBlend = smoothstep(80000.0, 200000.0, cloud.cameraGeodeticHeight); }
//>>endif
//>>endif
//>>endif
//>>endif
//>>endif
//>>endif
  let lightOrbitalBlend = max(orbitalBlend, highAltStepBlend);
  let baseEffectiveSteps = mix(f32(steps), f32(orbitalSteps), orbitalBlend);
  let effectiveSteps = max(i32(round(mix(baseEffectiveSteps, min(baseEffectiveSteps, f32(min(steps, 16))), highAltStepBlend))), 4);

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
  activeFrontDeck = effDeckTop > deckTop + 500.0 && orbitalBlend < 0.70;
  // Share the transition from a shallow deck to a resolved tower across density and sunlight.
  let tower = smoothstep(500.0, 1000.0, effDeckTop - deckTop);
//>>endif
  let frontDetail = 1.0 - smoothstep(0.05, 0.70, orbitalBlend);
  var interiorGain = 1.0;
  if (activeFrontDeck && tStart < 650.0) {
    let axes = cloudShellAxes(0.0);
    let normal = rayOrigin / (axes * axes);
    let localUp = normal / max(length(normal), 1e-12);
    interiorGain = cloudInteriorLight(dot(rayDir, localUp), cosTheta);
  }
  var growthExponent = clamp(log(max(cloud.marchStepGrowth, 1.0)) * f32(effectiveSteps), 0.0, 8.0);
  if (activeFrontDeck) {
    // Stretching the lattice to every ray's shell exit paints horizontal
    // bands across vertical walls. Clip intervals at the exit without moving
    // earlier samples. About half the default intervals cover the first 16 km.
    marchLength = mix(marchLength, 145000.0, frontDetail);
    tEnd = min(tEnd, tStart + marchLength);
    growthExponent = mix(growthExponent, mix(4.15, 8.0, growthExponent / 8.0), frontDetail);
  }
  var interval = 0.0;
//>>ifdef CLOUD_TOROIDAL_CLIPMAP
  var splitEnd = 0.0;
  var wallSplit = false;
//>>endif
  var processedInterval = 0.0;
  // A distance-dependent stride must rewind to the actual start of the last probe.
  var previousCoarseInterval = 0.0;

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
  var bankContrast = 1.0;
  var beforeGap = 1.0;
  var tProcessed: f32 = tStart; // furthest point already examined at fine resolution
  var fine: bool = tStart <= layerThickness || orbitalBlend > 0.25;
  var emptyRun: i32 = 0;
  var guard: i32 = 0;
  let maxIter: i32 = steps * 3; // permanent loop sentinel (coarse skips + fine)
  let windOffset = cloudWindOffset();
  let usePlanetDensity = planetDensityEnabled() && noiseBakedEnabled();
  // Only the plain single layer takes its full density from the column.
  // Keep the complete march when another field contributes to extinction.
  var columnOnly = true;
//>>ifdef CLOUD_REGIONAL_CONDENSATE
  columnOnly = false;
//>>endif
//>>ifdef CLOUD_DENSITY_MOMENTS
  columnOnly = false;
//>>endif
//>>ifdef CLOUD_PRIMARY_DENSITY_CACHE
  columnOnly = false;
//>>endif
  var canClassifyColumn = false;
  var deckBillows = 0.0;
  var rayHitsStorm = false;
  var tStormEntry = 1.0e30;
  var tStormExit = -1.0;
//>>ifdef CLOUD_TOROIDAL_CLIPMAP
  // Conservative per-ray union of storm bounding spheres (sheared anvil and
  // cirrus included; a camera inside a storm is handled; tornadoes are skipped).
  let stormCountRay = min(cloudStormStamps.header.x, 32u);
  if (stormCountRay > 0u) {
    for (var si: u32 = 0u; si < stormCountRay; si = si + 1u) {
      let st = cloudStormStamps.stamps[si];
      let stype = st.eastAndType.w;
      if (stype < 0.5 || abs(stype - STORM_TORNADO) < 0.5) {
        continue;
      }
      let shearV = st.eastAndType.xyz * st.shearAndWind.x + st.northAndIntensity.xyz * st.shearAndWind.y;
      let topA = max(st.altitudes.y, 6000.0);
      let midRel = st.centerRelAndRadius.xyz + shearV * 0.45 + st.upAndTime.xyz * (topA * 0.5);
      let anvilR = max(st.shearAndWind.w, st.altitudes.w * 2.2);
      let hRad = max(st.centerRelAndRadius.w, anvilR * 1.35) + length(st.shearAndWind.xy) * 0.45;
      let vRad = topA * 0.5 + 1500.0;
      let sRad = sqrt(hRad * hRad + vRad * vRad) + 2000.0;
      let oc = -midRel;
      let b = dot(oc, rayDir);
      let c = dot(oc, oc) - sRad * sRad;
      let disc = b * b - c;
      if (disc > 0.0) {
        let hc = sqrt(disc);
        let t0 = max(-b - hc, tStart);
        let t1 = min(-b + hc, tEnd);
        if (t1 > t0) {
          rayHitsStorm = true;
          tStormEntry = min(tStormEntry, t0);
          tStormExit = max(tStormExit, t1);
        }
      }
    }
  }
//>>ifdef CLOUD_RESOLVED_COLUMN
  canClassifyColumn = columnOnly;
//>>else
  canClassifyColumn = columnOnly && !rayHitsStorm;
//>>endif
  // A stamp outside this ray can disable empty-space skips, but it cannot
  // change how a distant sunlit wall is shaded. Test local stamp influence below.
  var columnSunWeight = select(0.0, 1.0 - smoothstep(0.35, 0.45, orbitalBlend),
    columnOnly && usePlanetDensity && !multiDeckEnabled());
//>>ifdef CLOUD_DIRECTIONAL_LIGHTING
  columnSunWeight = 0.0;
//>>endif
//>>ifdef CLOUD_CONTRIBUTION_LIGHTING
  columnSunWeight = 0.0;
//>>endif
  // Resolve the ordinary deck only where its single column owns the light.
  if (!activeFrontDeck && highPrecisionEnabled()) {
    deckBillows = columnSunWeight * (1.0 - smoothstep(0.05, 0.35, orbitalBlend));
  }
  let baseDeckBillows = deckBillows;
//>>endif
  let minColumnFactor = cloud.densityMultiplier * cloud.profileDensityScale;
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
//>>ifdef CLOUD_REGIONAL_CONDENSATE
//>>ifdef CLOUD_REGIONAL_WEATHER_COVERAGE
  let rayReachesCondensate = cloudRayMayReachCondensate(resolvedViewRay.orthoOffset, resolvedViewRay.dir);
//>>else
  let rayReachesCondensate = cloudRayMayReachCondensate(vec3<f32>(0.0), rayDir);
//>>endif
//>>endif

  let palette = cloudAmbientPalette(sunDir);
  // Hoisted once-per-ray orbital 3D ridge shading (sun-tangent synoptic +
  // mesoscale 6 km / 16 km relief) and wispy outflow classification.
  var orbitalRidgeOcc: f32 = 0.0;
  var orbitalRidgeFacing: f32 = 0.0;
  var orbitalWispMask: f32 = 0.0;
  var orbitalEntrySlope = 0.0;
//>>ifdef CLOUD_REGIONAL_WEATHER_COVERAGE
  let orbitalOrigin = resolvedViewRay.origin;
  let orbitalDir = resolvedViewRay.dir;
//>>else
  let orbitalOrigin = rayOrigin;
  let orbitalDir = rayDir;
//>>endif
  if (lightOrbitalBlend > 0.001) {
    let entryUp = normalize(orbitalOrigin + orbitalDir * tStart);
    orbitalEntrySlope = -dot(entryUp, orbitalDir);
    let midOffset = orbitalDir * (0.5 * (tStart + tEnd));
    let mid = orbitalOrigin + midOffset;
    if (dot(mid, mid) > 1e8) {
      let relief = cloudOrbitalRelief(mid, 0.5 * (deckBottom + deckTop), sunDir);
      orbitalRidgeOcc = relief.x;
      orbitalRidgeFacing = relief.y;
      orbitalWispMask = relief.z;
    }
  }

  loop {
    if (transmittance < 0.01) { break; }
    if (t >= tEnd) {
      if (!cloudHasReturnInterval(tInner, tEnd, rayLimit)) { break; }
      // A cleared depth pixel can still point through the planet.
      // Reject that path before considering the second bank.
      var ground: vec2<f32>;
      if (highPrecisionEnabled()) {
        ground = rayEllipsoidIntersectRTE(shellDir, centerHigh, shellLow, cloudShellAxes(0.0));
      } else {
        ground = rayEllipsoidIntersect(shellOrigin, shellDir, cloudShellAxes(0.0));
      }
      if (ground.y > 0.0) { break; }
      // The clear chord can cross hundreds of kilometres of dense air.
      // Use its curved column only on sky rays. A solid surface behind
      // cloud must never show through because of this contrast correction.
      beforeGap = transmittance;
//>>ifdef CLOUD_REVERSE_Z_DEPTH
      let sky = sceneDepth <= 0.0;
//>>else
      let sky = sceneDepth >= 0.999999;
//>>endif
      // Spectral air transport integrates the whole path without a cap.
      let cappedAir = (u32(cloud.qualityFlags) & QF_AERIAL_LUT) == 0u;
      if (sky && cappedAir && cloud.aerialStrength > 0.0) {
        let axes = cloudShellAxes(0.0);
        let up = normalize((shellOrigin + shellDir * tEnd) / (axes * axes));
        let airColumn = cloudCurvedAirColumnMeters(
          effDeckBottom, dot(up, shellDir), tInner.y - tEnd,
          cloudAirCurvatureRadius(up, shellDir),
        );
        bankContrast = cloudBankContrast(airColumn * CLOUD_AERIAL_EXTINCTION_PER_M * cloud.aerialStrength);
      }
      // Reset only the sampling grid. Preserve the near optical integral,
      // first hit, absolute distances and the original iteration budget.
      tStart = tInner.y;
      tEnd = rayLimit;
      marchLength = tEnd - tStart;
      interval = 0.0;
      processedInterval = 0.0;
      previousCoarseInterval = 0.0;
//>>ifdef CLOUD_TOROIDAL_CLIPMAP
      splitEnd = 0.0;
      wallSplit = false;
//>>endif
      t = tStart;
      tProcessed = t;
      fine = true;
      emptyRun = 0;
    }
    guard = guard + 1;
    if (guard > maxIter) { break; }

    // Perspective growth uses normalized interval boundaries so refinement
    // revisits the same samples and the finite budget reaches the far boundary.
    // A multi-kilometre coarse stride can miss a whole turret. Let the
    // distance field reject empty probes without moving the sample lattice.
    let distantFront = smoothstep(28000.0, 68000.0, t);
    let inStormSpan = stormActiveDeck && rayHitsStorm && t >= tStormEntry - 2000.0 && t <= tStormExit + 2000.0;
    let coarseSpan = select(select(4.0, mix(1.25, 3.5, distantFront), activeFrontDeck), 2.5, inStormSpan);
    // Compute the stride here for entry, resumed and rewound intervals alike.
    // The first 150 m can be opaque. Resolve the local light gradient before
    // a single jittered sample accounts for almost all of the radiance.
    let localStep = mix(0.18, 0.54, smoothstep(0.0, 150.0, t));
    let frontStep = mix(localStep, 1.0, distantFront);
    let requestedStep = select(select(1.0, frontStep, activeFrontDeck), select(0.5, 1.0, emptyRun >= 2), inStormSpan);
    let stepsLeft = i32(ceil(max(f32(effectiveSteps) - interval, 0.0)));
    var fineStepFrac = select(1.0, requestedStep, fine && maxIter - guard >= stepsLeft + 8);
//>>ifdef CLOUD_TOROIDAL_CLIPMAP
    // A split spends one extra iteration. Complete its second half even
    // when it crosses the refinement limit or consumes the last spare
    // iteration. The remaining unsplit intervals retain their phase.
    if (splitEnd > interval) {
      fineStepFrac = splitEnd - interval;
      splitEnd = 0.0;
    } else if (fine && activeFrontDeck && !inStormSpan && highPrecisionEnabled() &&
        columnSunWeight > 0.0 &&
        cloudSplitFrontStep(t, steps, requestedStep, transmittance, emptyRun) &&
        maxIter - guard >= stepsLeft + 9) {
      wallSplit = t >= 480.0;
      splitEnd = interval + fineStepFrac;
      fineStepFrac *= 0.5;
    } else {
      wallSplit = false;
    }
//>>endif
    let fineBoundary = tStart + cloudMarchIntervalBoundary(
      interval + fineStepFrac, f32(effectiveSteps), marchLength, tStart, layerThickness, growthExponent);
    var coarseBoundary = fineBoundary;
//>>ifdef CLOUD_SPATIAL_OCCUPANCY
    let needCoarse = true;
//>>else
    let needCoarse = !fine;
//>>endif
    if (needCoarse) {
      coarseBoundary = tStart + cloudMarchIntervalBoundary(
        interval + coarseSpan, f32(effectiveSteps), marchLength, tStart, layerThickness, growthExponent);
      if (!fine && rayHitsStorm && t < tStormEntry && coarseBoundary > tStormEntry) {
        coarseBoundary = max(fineBoundary, tStormEntry);
      }
    }
    let curFineStep = max(min(fineBoundary, tEnd) - t, 0.0001);
    let curCoarseStep = max(min(coarseBoundary, tEnd) - t, curFineStep);

//>>ifdef CLOUD_SPATIAL_OCCUPANCY
//>>ifdef CLOUD_REGIONAL_WEATHER_COVERAGE
    // Global coverage bounds cannot certify an empty interval on a regional page.
//>>else
    if (cloudSpatialSpanEmpty(rayDir, t, min(coarseBoundary, tEnd))) {
      interval = min(interval + coarseSpan, f32(effectiveSteps));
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
    // A large phase change through a nearby cell alternates which lobe
    // occludes the sky. Narrow the phase on short, well-resolved intervals.
    // Keep the jittered position common to density, wind, light and depth.
    var samplePhase = marchSamplePhase;
//>>ifdef CLOUD_TOROIDAL_CLIPMAP
    var resolvedCell = 0.0;
    if (activeFrontDeck && fine && columnOnly && usePlanetDensity &&
        highPrecisionEnabled() && !multiDeckEnabled()) {
      resolvedCell = (1.0 - smoothstep(160.0, 480.0, t))
        * (1.0 - smoothstep(60.0, 150.0, curStep)) * frontDetail;
      samplePhase = mix(marchSamplePhase, 0.5, 0.90 * resolvedCell);
    }
//>>endif
    let sampleDistance = t + samplePhase * curStep;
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
    var columnAdded = 0.0;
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
      var readOverlay = true;
//>>ifdef CLOUD_DENSITY_MOMENTS
      readOverlay = distantDensity.blend < 1.0;
//>>endif
//>>ifdef CLOUD_PRIMARY_DENSITY_CACHE
      readOverlay = readOverlay && primaryDensity.y < 1.0;
//>>endif
      if (readOverlay) {
        // Look up the column first. A fully weighted zero suppresses the
        // macro field at this point. Other sources can still supply density.
//>>ifdef CLOUD_REGIONAL_WEATHER_COVERAGE
        // A parent brick says nothing about a dated weather page.
        clipmapSample = sampleCloudClipmapOverlay(samplePos, sampleAltM);
//>>else
//>>ifdef CLOUD_RESOLVED_COLUMN
        // A direct atlas read costs less here than testing the brick first.
        clipmapSample = sampleCloudClipmapOverlay(samplePos, sampleAltM);
//>>else
        // Preserve the normal coarse miss below, including its rewind
        // position, budget and next distance-dependent stride.
        if (!fine && canClassifyColumn &&
            cloudProbeBrickEmpty(samplePos - cloud.cameraPosition, sampleAltM)) {
          clipmapSample = CloudClipmapSample(0.0, 1.0, 1.0, 0.0);
        } else {
          clipmapSample = sampleCloudClipmapOverlay(samplePos, sampleAltM);
        }
//>>endif
//>>endif
      }
      if (canClassifyColumn && clipmapSample.weight == 1.0 &&
          (clipmapSample.density == 0.0 ||
           (!fine && clipmapSample.density >= 0.055 && minColumnFactor >= 0.01))) {
        // A coarse hit only requests refinement. At the gate shoulder the
        // clip target is at least 0.42 * pow(0.055, 1.08). Even at the minimum
        // factor this exceeds 0.0001. Fine samples retain full erosion.
        base = clipmapSample.density;
      } else {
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
        // Skip the 3D macro noise in empty storm-anvil air above deckTop; convective
        // towers (clipmapSample.density > 0.001) keep it.
        let bgInBand = select(
          1.0,
          smoothstep(deckBottom - 150.0, deckBottom + 150.0, sampleAltM) *
            (1.0 - smoothstep(deckTop - 150.0, deckTop + 150.0, sampleAltM)),
          effDeckTop > deckTop + 1.0 || effDeckBottom < deckBottom - 1.0,
        );
        if (bgInBand > 0.001 || (clipmapSample.weight > 0.001 && clipmapSample.density > 0.001)) {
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
        macroSample.preErosion *= bgInBand;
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
          let preGrid = macroSample.preErosion;
          macroSample.preErosion = mix(preGrid, clipTarget, clipmapSample.weight);
          columnAdded = max(0.0, macroSample.preErosion - preGrid);
        }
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
      }
//>>ifdef CLOUD_REALIZED_PREVIEW
//>>else
    } else {
      base = legacyCloudBaseDensity(
        samplePos, heightFraction, deckBottom, deckTop
      );
//>>endif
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

//>>ifdef CLOUD_RESOLVED_COLUMN
    let stormSample = CloudStormStampSample(0.0, 0.0, 0.0, 0.0, 0.0, 0.0);
//>>else
    var stormSample = CloudStormStampSample(0.0, 0.0, 0.0, 0.0, 0.0, 0.0);
    if (rayHitsStorm && sampleDistance >= tStormEntry - 2000.0 && sampleDistance <= tStormExit + 2000.0) {
      stormSample = evaluateCloudStormStamps(
        samplePos,
        heightFraction,
        effDeckBottom,
        effDeckTop,
      );
    }
//>>endif
    if (stormSample.overrideWeight > 0.001) {
      base = mix(base, stormSample.densityOverride, stormSample.overrideWeight);
    }
    base = max(base, stormSample.densityAdd);

    if (!fine) {
      // Coarse skip. On the first base hit, step back one coarse step (clamped to
      // tStart so the near cloud edge isn't read before the layer) and refine.
      if (base > 0.0001) {
        fine = true;
        emptyRun = 0;
        // Back up one coarse step to catch the cloud edge the coarse sample
        // stepped over — but never below tProcessed, so the march can't stall by
        // re-entering an already-examined span (the cause of early-out + empty).
        interval = max(previousCoarseInterval, processedInterval);
        t = max(tStart + cloudMarchIntervalBoundary(
          interval, f32(effectiveSteps), marchLength, tStart, layerThickness, growthExponent), tProcessed);
        continue;
      }
      previousCoarseInterval = interval;
      interval = min(interval + coarseSpan, f32(effectiveSteps));
      t = min(coarseBoundary, tEnd);
      continue;
    }

    // Fine phase. Snap back to coarse only once the base shape has been gone for
    // consecutive samples (keep active fronts fine across interior pockets so
    // thin flanks never stair-step on coarse boundaries).
    if (base <= 0.0001) {
      emptyRun = emptyRun + 1;
      let snapBackLimit = select(2, 4, activeFrontDeck);
      if (!stormActiveDeck && emptyRun >= snapBackLimit && t - tStart >= layerThickness * 0.5) {
        fine = false;
        emptyRun = 0;
      }
      interval = min(interval + fineStepFrac, f32(effectiveSteps));
      processedInterval = interval;
      t = min(fineBoundary, tEnd);
      tProcessed = t;
      continue;
    }
//>>ifdef CLOUD_TOROIDAL_CLIPMAP
    if (inStormSpan && emptyRun >= 2 && fineStepFrac > 0.55 && maxIter - guard >= stepsLeft + 10) {
      if (emptyRun >= 3) {
        interval = max(interval - 0.5, 0.0);
        t = tStart + cloudMarchIntervalBoundary(interval, f32(effectiveSteps), marchLength, tStart, layerThickness, growthExponent);
        emptyRun = -1;
      } else { emptyRun = 0; }
      continue;
    }
//>>endif
    emptyRun = 0;

    // Inside the cloud shape — integrate the full eroded density. An erosion
    // pocket, where that is 0, contributes nothing but stays in the fine phase.
    var density: f32;
//>>ifdef CLOUD_REGIONAL_CONDENSATE
//>>ifdef CLOUD_TOROIDAL_CLIPMAP
    // A negative reference uses the ordinary detailed-density selector.
    var providerDensity = -1.0;
//>>endif
//>>endif
    var localIrradiance = 1.0;
    var ambientFill = 0.0;
    var bounceCorrection = 0.0;
    var surfaceWeight = select(0.0, 1.0, activeFrontDeck);
//>>ifdef CLOUD_TOROIDAL_CLIPMAP
    // Resolved fraction and mass multiplier of the current view sample.
    var viewScale = vec2<f32>(0.0, 1.0);
    // Resolve directional light over half the distance to the first sun tap.
    // In the first view interval the surrounding cell supplies the remainder.
    let stampInfluence = max(stormSample.densityAdd, stormSample.overrideWeight);
    let unstamped = 1.0 - smoothstep(0.0, 0.005, stampInfluence);
    let towerWeight = columnSunWeight * clipmapSample.weight * unstamped *
      smoothstep(0.06, 0.24, clipmapSample.density) *
      smoothstep(650.0, 1300.0, sampleDistance) *
      smoothstep(0.08, 0.42, transmittance);
    let halfInterval = 95.0;
    let centre = t + 0.5 * curFineStep;
    let footprint = smoothstep(0.0, halfInterval, centre);
    let directFraction = transmittance * footprint;
    let scatteredCell = resolvedCell * (1.0 - directFraction);
    let localFill = scatteredCell * smoothstep(0.08, 0.42, clipmapSample.density);
    // The parent coordinate is periodic. An integer harmonic keeps both
    // sides of each wrap continuous for the view and the solar difference.
    let turretScale = 2.0;
    // Share a wider footprint across the view and both sunlight taps when
    // individual lobes on a distant tower no longer resolve on screen.
    let wall = select(0.0, unstamped, activeFrontDeck && highPrecisionEnabled());
    let wallWeight = towerWeight * wall;
    let turretMip = clamp(
      log2(max(sampleDistance * mix(0.00008, 0.00048, wall), 1.0)),
      0.0, mix(1.4, 3.5, wall),
    );
    // Filter unresolved erosion before it displaces the billow and its solar taps.
    macroSample.detailMipLevel = max(macroSample.detailMipLevel, wall * min(1.5 * turretMip, 2.75));
    var localCauliFbm = 0.5;
    var cauliDomeFacing = 0.5;
    deckBillows = baseDeckBillows * (1.0 - smoothstep(36000.0, 64000.0, sampleDistance));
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
        // The coarse sample already holds the material shift in this domain.
        macroSample.coordinates.detail = wrapCloudDensityDomain(
          detailCoordinate + macroSample.coordinates.detail
        );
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
      var surfaceDetail = vec4<f32>(0.0);
      var hasSurfaceDetail = false;
      let erosionH = select(
        deckHeightFraction,
        heightFraction * 0.82,
        activeFrontDeck && sampleAltM > deckTop - 600.0,
      );
      if (deckBillows > 0.0) {
        surfaceWeight = deckBillows * smoothstep(0.05, 0.20, clipmapSample.weight) * unstamped;
      }
      if (surfaceWeight > 0.0 && clipmapSample.weight > 0.05 && stormSample.densityAdd <= 0.005) {
        let shTurret = cloudTurretShapeSample(macroSample, turretScale, turretMip, &surfaceDetail);
        hasSurfaceDetail = true;
        localCauliFbm = mix(0.5, cloudTurretFbm(shTurret), surfaceWeight);
        if (activeFrontDeck) {
//>>ifdef CLOUD_REGIONAL_CONDENSATE
          let uncarvedBase = macroSample.preErosion;
//>>endif
          // The coarse profile can supply more condensate than the resolved
          // weather field. Remove only that addition in entrained air.
          let dryWeight = tower * frontDetail * smoothstep(0.05, 0.20, clipmapSample.weight)
            * unstamped;
          macroSample.preErosion -= columnAdded * dryWeight
            * cloudColumnDryFraction(shTurret.a, clipmapSample.density);
          let skinW = mix(0.88, 0.16, smoothstep(0.16, 0.72, clipmapSample.density));
          let turretCarve = (1.0 - smoothstep(0.28, 0.62, localCauliFbm)) * 0.58 * skinW * clipmapSample.weight * frontDetail;
//>>ifdef CLOUD_REGIONAL_CONDENSATE
          if (condSample.y > 0.0 && macroSample.densityFactor > 0.0 && uncarvedBase > macroSample.preErosion) {
            providerDensity = cloudClipmapErode(uncarvedBase, turretCarve);
          }
          macroSample.preErosion = cloudClipmapErode(macroSample.preErosion, turretCarve);
//>>else
          macroSample.preErosion = clamp(remap(macroSample.preErosion, turretCarve, 1.0, 0.0, 1.0), 0.0, 1.0);
//>>endif
        }
      }
      let cellWeight = resolvedCell * clipmapSample.weight
        * smoothstep(0.12, 0.42, clipmapSample.density) * unstamped
        * (1.0 - smoothstep(0.1, 0.6, macroSample.detailMipLevel));
      density = cloudDensityFromMacroClipmap(
        &viewScale,
        macroSample,
        erosionH,
        clipmapSample.density,
        clipmapSample.weight,
        orbitalBlend,
        activeFrontDeck,
        cellWeight,
        surfaceDetail,
        hasSurfaceDetail,
//>>ifdef CLOUD_REGIONAL_CONDENSATE
        &providerDensity,
//>>endif
      );
      if (activeFrontDeck) {
        // Keep close/mid convective cold-front walls opaque and sculpted
        // without hard density cliffs that introduce raymarch shell banding.
        let coreBodyBoost = mix(1.04, 1.36, smoothstep(0.10, 0.56, clipmapSample.density));
//>>ifdef CLOUD_REGIONAL_CONDENSATE
        providerDensity *= mix(1.0, coreBodyBoost, frontDetail);
//>>endif
        density *= mix(1.0, coreBodyBoost, frontDetail);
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
//>>ifdef CLOUD_REALIZED_PREVIEW
//>>else
    } else {
      density = legacyCloudDensity(
        samplePos, deckHeightFraction, deckBottom, deckTop
      );
//>>endif
    }
//>>ifdef CLOUD_REGIONAL_CONDENSATE
    if (condSample.y > 0.0) {
      let targetCondDensity = select(
        condSample.x,
        max(density, condSample.x * 0.65),
//>>ifdef CLOUD_TOROIDAL_CLIPMAP
        select(density, providerDensity, providerDensity >= 0.0) > 0.001,
//>>else
        density > 0.001,
//>>endif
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
      // Accumulate. The view-ray extinction carries the same per-genus
      // profileExtinction the light march uses, so a genus that absorbs more is
      // also more opaque along the view ray: denser genera read consistently
      // darker and more opaque, thin genera wispier.
      // View-ray-resolution orbital mesoscale synthesizer (0 extra texture bindings,
      // 0 low-altitude cost): carves crisp open-cell marine stratocumulus honeycomb
      // walls, gossamer semi-transparent outflow veils, and bumpy convective cold-front
      // cauliflower tops straight at screen resolution from the synoptic weather state.
      var orbitalDetailScale = 1.0;
      var orbitalReliefAmp = 1.0;
//>>ifdef CLOUD_REALIZED_PREVIEW
//>>else
      if (orbitalBlend > 0.02 && cloud.weatherMapEnabled > 0.5) {
        let orbWs = textureSampleLevel(weatherTex, weatherSampler, worldToWeatherUV(samplePos), 0, 0.0);
        let orbUnit = normalize(samplePos);
        let orbWarpN = textureSampleLevel(cloudShapeTex, cloudNoiseSampler, orbUnit * 16.0 + vec3<f32>(0.17, 0.31, 0.47), 0.5);
        let orbWarp = (orbWarpN.rgb - vec3<f32>(0.5)) * 0.018;
        let orbCellN = textureSampleLevel(cloudShapeTex, cloudNoiseSampler, (orbUnit + orbWarp) * 78.0, 0.0);
        let orbFineN = textureSampleLevel(cloudShapeTex, cloudNoiseSampler, (orbUnit + orbWarp * 0.5) * 190.0, 0.0);
        // 1. Interconnected polygonal open-cell marine stratocumulus honeycomb rings
        // (softly carved across continuous post-frontal sheets, never chunky isolated dots).
        let cellBand = smoothstep(0.14, 0.32, orbWs.r) * (1.0 - smoothstep(0.56, 0.78, orbWs.r))
          * (1.0 - smoothstep(0.52, 0.74, orbWs.g)) * (1.0 - smoothstep(0.025, 0.065, orbWs.b));
        let ringWall = smoothstep(0.42, 0.20, orbCellN.g);
        let ringBeads = smoothstep(0.24, 0.76, orbFineN.r * 0.58 + orbCellN.b * 0.42);
        let honeycombMask = clamp(0.06 + ringWall * (0.42 + 1.24 * ringBeads), 0.05, 1.48);
        // 2. Gossamer semi-transparent warm-front / cyclone outflow veils.
        let veilBand = smoothstep(0.022, 0.085, orbWs.b) * smoothstep(0.58, 0.18, orbWs.g);
        let veilStreaks = mix(0.22, 0.78, smoothstep(0.26, 0.76, orbCellN.r * 0.58 + orbFineN.g * 0.42));
        // 3. Convective cold-front cauliflower turrets & crisp cyclone-canopy filament relief.
        let convBand = smoothstep(0.56, 0.86, orbWs.g) * smoothstep(0.40, 0.82, orbWs.r);
        let convTurret = mix(0.68, 1.38, smoothstep(0.24, 0.74, orbCellN.r * 0.52 + orbFineN.r * 0.48));
        let regScale = mix(mix(1.0, honeycombMask, cellBand * 0.78), veilStreaks, veilBand * 0.62);
        orbitalDetailScale = mix(1.0, mix(regScale, convTurret, convBand * 0.74), orbitalBlend);
        orbitalReliefAmp = mix(1.0, 1.0 + convBand * 0.78 + cellBand * 0.32, orbitalBlend);
      }
//>>endif
      // Two-regime wispy orbital extinction: thin outflow & open-cell marine decks
      // stay gossamer translucent (alpha ~0.12..0.52) while frontal cores stay crisp.
      let viewExtDensity = density * orbitalDetailScale * mix(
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
      // Light contribution. The multi-scatter octaves fold the phase in per
      // octave, so the returned value already carries it.
      let sampleSunDot = dot(normalize(samplePos), sunDir);
      let directSource = cloudDirectSource(
        samplePos, cloudLocalSunlight(samplePos, sunDir), sampleSunDot, orbitalBlend, sampleAltM,
      );
      let lunar = directSource.w > 0.0;
      let lightDirection = select(sunDir, cloud.moonDirection, lunar);
      let lightCosine = select(cosTheta, dot(orbitalDir, cloud.moonDirection), lunar);
      var lightOpticalDepth = 0.0;
      let diffuseScale = 0.38;
      var orbitalDiffuseDepth = 0.0;
//>>ifdef CLOUD_TOROIDAL_CLIPMAP
      let shadeSurfaceWeight = select(baseDeckBillows * smoothstep(0.05, 0.20, clipmapSample.weight) * unstamped, surfaceWeight, activeFrontDeck);
//>>endif
      if (dot(directSource.xyz, directSource.xyz) > 0.0) {
        if (lightOrbitalBlend < 0.99) {
//>>ifdef CLOUD_TOROIDAL_CLIPMAP
          var skipBgLightForStorm = false;
//>>ifdef CLOUD_RESOLVED_COLUMN
          // Resolved single-deck columns carry weight one even beyond the
          // grid. The draw excludes the orbital fade and any active stamps.
          let columnWeight = 1.0;
//>>else
          let stormWeight = max(stormSample.densityAdd, stormSample.overrideWeight);
          let columnWeight = columnSunWeight * clipmapSample.weight
            * (1.0 - smoothstep(0.0, 0.005, stormWeight));
//>>ifdef CLOUD_WEATHER_VERTICAL
//>>else
//>>ifdef CLOUD_REGIONAL_CONDENSATE
//>>else
          skipBgLightForStorm = stormWeight > 0.005 && !lunar && cloudClipmap.reserved1.w > 0.5 &&
            ((sampleAltM <= deckBottom - 150.0 && stormSample.overrideWeight > 0.05) ||
             (sampleAltM >= deckTop + (deckTop - deckBottom) * 0.75 && sampleSunDot >= 0.0) ||
             stormSample.overrideWeight >= 0.55);
//>>endif
//>>endif
//>>endif
          if (columnWeight < 1.0 && !skipBgLightForStorm) {
//>>endif
//>>ifdef CLOUD_CONTRIBUTION_LIGHTING
//>>ifdef CLOUD_DENSITY_MOMENTS
          let lightingWeight = 1.0;
//>>else
          let lightingWeight = cloudLightingBudgetWeight(density, curFineStep, transmittance, lightCosine);
//>>endif
//>>else
//>>endif
//>>ifdef CLOUD_DIRECTIONAL_LIGHTING
          lightOpticalDepth = cloudDirectionalLight(
//>>ifdef CLOUD_CONTRIBUTION_LIGHTING
            lightingWeight,
//>>else
//>>endif
            deckHeightFraction, deckBottom, deckTop, densityCoordinates, morphologyCoordinate,
            lightDirection, lunar,
          );
//>>else
          lightOpticalDepth = lightMarch(
//>>ifdef CLOUD_CONTRIBUTION_LIGHTING
            lightingWeight,
//>>else
//>>endif
            samplePos, deckHeightFraction, deckBottom, deckTop,
            densityCoordinates, morphologyCoordinate, lightDirection, marchSamplePhase,
          );
//>>endif
//>>ifdef CLOUD_TOROIDAL_CLIPMAP
          }
          if (columnWeight > 0.0) {
//>>ifdef CLOUD_REGIONAL_WEATHER_COVERAGE
            let lightOffset = sampleCameraRelOffset;
//>>else
            let lightOffset = sampleOffset;
//>>endif
            let sunColumns = cloudSunColumns(samplePos, lightOffset, sampleAltM, lightDirection);
            let dClip1 = sunColumns.x;
            let openProfile = max(sunColumns - vec3<f32>(0.18, 0.14, 0.12), vec3<f32>(0.0));
            var clipMacroTau = min(26.0, dot(openProfile, vec3<f32>(24.0, 82.0, 125.0))
              * cloud.densityMultiplier * 0.21);
            if (activeFrontDeck && !lunar && towerWeight > 0.0) {
              clipMacroTau = cloudTowerSunDepth(
                openProfile, cloudTowerTransport(), effectiveAbsorption(), clipMacroTau, towerWeight,
              );
            }
            var cauliSunTau = 0.0;
            let cauliDistFade = 1.0 - smoothstep(select(32000.0, 16000.0, lunar), select(56000.0, 32000.0, lunar), sampleDistance);
            if (usePlanetDensity && highPrecisionEnabled() && orbitalBlend < 0.35 && transmittance > 0.12 && density > 0.01) {
              if (cauliDistFade > 0.0) {
              // Match the visible surface's frequency and mip at the near tap.
              let sunMip = mix(clamp(log2(max(sampleDistance * 0.00009, 1.0)), 0.0, 2.2),
                turretMip, surfaceWeight);
              let savedSurfaceWeight = surfaceWeight;
              surfaceWeight *= 1.0 - smoothstep(14000.0, 26000.0, sampleDistance);
              let shBase = densityCoordinates.shape * turretScale;
              // Keep both offsets local to the occupied sample. The selected
              // source drives the shape, material and wind along the same ray.
              let shapeStep = CLOUD_DENSITY_SHAPE_ROTATION *
                ((lightDirection * CLOUD_DENSITY_WORLD_TO_NOISE) * cloud.puffSize);
              let nearOffset = cloudTurretSunDetailOffset(lightDirection, 190.0);
              let farOffset = cloudTurretSunDetailOffset(lightDirection, 880.0);
              let shStep = shapeStep * turretScale;
              let nearShift = cloudSampleWindNoise(samplePos + lightDirection * 190.0);
              let farShift = cloudSampleWindNoise(samplePos + lightDirection * 880.0);
              let shapeScale = cloud.puffSize * turretScale;
              var nearShape = wrapCloudDensityDomain(shBase + shStep * 190.0 +
                CLOUD_DENSITY_SHAPE_ROTATION * (nearShift * shapeScale));
              var farShape = wrapCloudDensityDomain(shBase + shStep * 880.0 +
                CLOUD_DENSITY_SHAPE_ROTATION * (farShift * shapeScale));
              if (surfaceWeight > 0.0) {
                let nearPhase = cloudTurretSunDetailPhase(densityCoordinates.detail, nearOffset, nearShift);
                let farPhase = cloudTurretSunDetailPhase(densityCoordinates.detail, farOffset, farShift);
                let nearDetail = textureSampleLevel(cloudDetailTex, cloudNoiseSampler, nearPhase, macroSample.detailMipLevel);
                let farDetail = textureSampleLevel(cloudDetailTex, cloudNoiseSampler, farPhase, macroSample.detailMipLevel);
                // Fade the displacement before wrapping across a texture seam.
                nearShape = cloudTurretSurfaceCoordinate(
                  nearShape, mix(vec4<f32>(0.5), nearDetail, surfaceWeight));
                farShape = cloudTurretSurfaceCoordinate(
                  farShape, mix(vec4<f32>(0.5), farDetail, surfaceWeight));
              }
              let st0 = textureSampleLevel(cloudShapeTex, cloudNoiseSampler, nearShape, sunMip);
              let st1 = textureSampleLevel(cloudShapeTex, cloudNoiseSampler, farShape, min(sunMip + 0.5, 3.0));
              let fbm0 = cloudTurretFbm(st0);
              surfaceWeight = savedSurfaceWeight;
              let fbm1 = cloudTurretFbm(st1);
              let relief = (1.0 - smoothstep(0.25, 0.35, orbitalBlend)) * cauliDistFade;
              cauliDomeFacing = 0.5 + columnWeight * relief
                * clamp((localCauliFbm - fbm0) * mix(4.2, 2.1, wallWeight * (1.0 - 0.75 * min(turretMip, 1.0))), -0.5, 0.5);
              let slopeOcc0 = cloudLobeOcclusion(
                fbm0 - localCauliFbm, dClip1, max(localFill, 0.6 * wallWeight),
              );
              let lobe1 = smoothstep(0.38, 0.76, fbm1) * smoothstep(0.08, 0.48, dClip1);
              let occScale = (0.34 + 0.66 * max(clipmapSample.density, dClip1))
                * max(cloud.densityMultiplier, 0.25) * relief;
              cauliSunTau = (slopeOcc0 * select(22.0, 26.0, activeFrontDeck) + lobe1 * select(18.0, 20.0, activeFrontDeck)) * occScale;
              if (!activeFrontDeck) {
                cauliSunTau += cloudHollowDepth(localCauliFbm, cauliDomeFacing, surfaceWeight) * occScale;
              }
              }
              if (cauliDistFade < 1.0) {
                let meanOccScale = (0.34 + 0.66 * max(clipmapSample.density, dClip1)) * max(cloud.densityMultiplier, 0.25) * (1.0 - smoothstep(0.25, 0.35, orbitalBlend));
                let meanSlopeOcc0 = select(0.15, 0.115 * (0.75 + 0.25 * clamp(dClip1, 0.0, 1.0)), activeFrontDeck);
                let meanLobe1 = 0.18 * smoothstep(0.08, 0.48, dClip1);
                let meanHollow = select(cloudHollowDepth(0.47, 0.45, shadeSurfaceWeight), 0.0, activeFrontDeck);
                cauliSunTau += (meanSlopeOcc0 * select(22.0, 26.0, activeFrontDeck) + meanLobe1 * select(18.0, 20.0, activeFrontDeck) + meanHollow) * meanOccScale * (1.0 - cauliDistFade);
              }
            }
            // The first lobe tap is 190 m away. In a resolved front the
            // nearest erosion sample can cover most of the screen. Estimate
            // the occupied part of the first 95 m from the surrounding cell
            // so one hollow cannot open the entire light path. Preserve the
            // view multiplier for the solar replacement below.
            let core = smoothstep(0.12, 0.74, clipmapSample.density);
            let exposed = smoothstep(0.05, 0.85, clipmapSample.density - dClip1);
            let cellMass = halfInterval * clipmapSample.density * cloud.densityMultiplier * core;
            let resolvedSun = lunar == false && viewScale.x > 0.0
              && cloud.curlAmplitude == 0.0 && stampInfluence == 0.0;
            let occupied = viewScale.y * cloudCellIncidentMass(cellMass, resolvedSun);
            let support = resolvedCell * unstamped * smoothstep(0.08, 0.42, clipmapSample.density);
            let nearDepth = mix(halfInterval * density * core, occupied, support);
            var localColumn = cloudLocalColumnDepth(nearDepth, exposed);
            // Centre the near footprint on the view interval and evaluate
            // wind at that point on the solar ray. Keep the texture offset
            // camera relative. Fade out before curl can warp it by a texel.
            let curlFade = 1.0 - smoothstep(0.0, 1.0 / 32.0, 2.0 * cloud.curlAmplitude);
            if (activeFrontDeck && highPrecisionEnabled() && curlFade > 0.0 &&
                t < 650.0 && curFineStep < 150.0) {
              let sunOffset = lightDirection * (0.5 * halfInterval);
              let nearOffset = rayNoisePerMeter * (centre - sampleDistance)
                + sunOffset * CLOUD_DENSITY_WORLD_TO_NOISE;
              let shift = cloudSampleWindNoise(samplePos + nearOffset / CLOUD_DENSITY_WORLD_TO_NOISE);
              let nearPhase = CLOUD_DENSITY_DETAIL_ROTATION *
                ((nearOffset + shift) * CLOUD_DENSITY_DETAIL_RATIO);
              // Average the incident light over a finite footprint. A point
              // measurement here can darken the whole image as the eye crosses
              // a single erosion texel. Extinction still resolves that texel.
              let detailTexelsPerMetre = f32(textureDimensions(cloudDetailTex).x)
                * CLOUD_DENSITY_WORLD_TO_NOISE * CLOUD_DENSITY_DETAIL_RATIO;
              let lightMip = max(macroSample.detailMipLevel,
                log2(max(1.0, 0.5 * halfInterval * detailTexelsPerMetre)));
              let nearDetail = textureSampleLevel(
                cloudDetailTex, cloudNoiseSampler,
                wrapCloudDensityDomain(densityCoordinates.detail + nearPhase),
                lightMip,
              );
              // The broad octave already shapes the visible surface. The
              // shorter two bands cover the 42-84 m solar footprint here.
              let billow = cloudBillowFbm(nearDetail, lightMip, vec2<f32>(0.40, 0.50));
              // Bound the change relative to the mean diffuse transmission.
              let meanDepth = halfInterval * clipmapSample.density * minColumnFactor;
              let deltaTau = min(1.2, meanDepth * effectiveAbsorption())
                * (2.0 * smoothstep(0.30, 0.70, billow) - 1.0);
              let response = 2.0 / (1.0 + exp(deltaTau));
              let influence = columnWeight * curlFade * (1.0 - smoothstep(50.0, 150.0, curFineStep))
                * (1.0 - smoothstep(0.1, 0.6, macroSample.detailMipLevel));
              // Average across this interval. The view integral already
              // accounts for the light lost on the way to its front face.
              let throughStep = 0.5 * (1.0 + sampleTransmittance);
              localIrradiance = mix(1.0, response, influence * footprint * throughStep);
              if (resolvedSun) {
                ambientFill = resolvedCell;
                let solarBillow = cloudBillowFbm(nearDetail, lightMip, vec2<f32>(0.24, 0.08));
                let solarColumn = cloudCellSunDepth(nearDepth, exposed, viewScale, solarBillow, localFill);
                localColumn = mix(localColumn, solarColumn, resolvedCell);
              }
            }
            // The broad bounce represents the last scattering order. The
            // long solar column has already scattered the direct beam, so
            // transport the bounce with the remaining extinction fraction.
            // Keep the resolved near lobe and its finite footprint intact.
            if (activeFrontDeck && !lunar && towerWeight > 0.0) {
              // A sun-facing slope can leave the billow before the first 95 m.
              // Shorten only that segment. Keep every shadow farther up the ray.
              localColumn *= 1.0 - tower * towerWeight * smoothstep(0.5, 1.0, cauliDomeFacing);
              bounceCorrection = -columnWeight * towerWeight * clipMacroTau *
                cloudTowerReturn(
                  clipmapSample.density, dClip1, clipMacroTau * effectiveAbsorption(),
                  lightCosine, cloud.phaseG1, cloudTowerBounceReturn(cloud.msDecayB, msOctaves),
                );
            }
            let columnDepth = cauliSunTau + clipMacroTau + localColumn;
            lightOpticalDepth = mix(lightOpticalDepth, columnDepth, columnWeight);
          }
//>>endif
        }
        if (lightOrbitalBlend > 0.001) {
          let up = normalize(samplePos);
          let sunUp = max(dot(up, lightDirection), 0.08);
          // The mean inward slope estimates the vertical column across the
          // curved shell. At tangency the prefix still contains sunward cloud.
          let viewUp = max(0.0, 0.5 * (orbitalEntrySlope - dot(up, orbitalDir)));
          let pathRatio = viewUp / max(sunUp, 0.22);
          let columnDepth = cloudOrbitalSunDepth(transmittance, sampleTransmittance, pathRatio);
          let ridgeTau = orbitalRidgeOcc * (0.55 + 0.95 * (1.0 - sunUp)) * 34.0;
          let absorb = effectiveAbsorption();
          // Integrate the broader diffuse lobe at its own extinction. Raising
          // the already averaged direct light to this power overlights ridges.
          let diffuseColumn = cloudOrbitalSunDepth(
            transmittance, sampleTransmittance, diffuseScale * pathRatio,
          );
          orbitalDiffuseDepth = mix(
            diffuseScale * lightOpticalDepth * absorb,
            diffuseColumn + diffuseScale * ridgeTau * absorb,
            lightOrbitalBlend,
          );
          let orbitalOpticalDepth = columnDepth / max(absorb, 1e-6) + ridgeTau;
          lightOpticalDepth = mix(lightOpticalDepth, orbitalOpticalDepth, lightOrbitalBlend);
        }
        if (stormSample.densityAdd > 0.005 || stormSample.overrideWeight > 0.05) {
          // True 3D directional storm extinction (anvil-on-updraft & eyewall self-shadow)
          // blended cleanly with analytic vertical fallback outside the extinction box.
          let stormSunUp = max(dot(normalize(samplePos), lightDirection), 0.16);
          let stormRemaining = max((1.0 - heightFraction) * layerThickness, 0.0);
          let altCurve = pow(max(1.0 - heightFraction, 0.0), 1.15);
          let analyticStormTau = density * min(stormRemaining / stormSunUp, 14000.0) * (0.048 + 0.055 * altCurve);
          // The extinction volume is solar. Use the analytic slant column
          // when the direction follows the Moon.
          let ext3d = sampleCloudStormExtinction(samplePos);
          let stormExtScale = mix(0.42, 0.82, clamp(stormSample.supercellBaseDarken, 0.0, 1.0));
          let stormOptical = mix(
            analyticStormTau,
            max(ext3d.x * stormExtScale, analyticStormTau * 0.28),
            select(ext3d.y, 0.0, lunar),
          );
          lightOpticalDepth = max(lightOpticalDepth, stormOptical);
        }
      }
//>>ifdef CLOUD_TOROIDAL_CLIPMAP
      surfaceWeight = shadeSurfaceWeight;
//>>endif
      // `powder` is the resolved tier's `powderStrength`, slot 172.
      // It was the literal 0.5 here while `CloudTierPreset.powderStrength`
      // existed with no reader, which made the tier table's lighting column
      // decorative and pinned every tier to one powder signature. A preset
      // carrying 0.5 reproduces this line exactly; any other value moves the
      // image. The slot declaration at 172 carries why the neutral value is left
      // to the preset table rather than defaulted here.
      let msLight = multiScatterLight(
        lightOpticalDepth, lightCosine, cloud.powderStrength, msOctaves,
//>>ifdef CLOUD_WEATHER_MATERIAL
        cloudWeatherMaterialAt(samplePos, -1, vec2<f32>(0.0)).fibrePhase.w,
//>>else
//>>endif
      );

      // Directional optical-depth silver lining: bright forward-scattering rim
      // around optically thin cloud edges facing the sun, instead of uniform flat glow.
      let fwdRimCone = pow(max(lightCosine, 0.0), 8.0);
      let opticalRim = exp(-lightOpticalDepth * effectiveAbsorption() * 1.45);
      let densityRim = clamp(1.0 - density * 2.2, 0.12, 1.0);
      let silverLining = cloud.silverLiningIntensity
                       * (0.22 + 1.65 * fwdRimCone) * opticalRim * densityRim;

      // Nubis3 calibrated multi-scatter relief with soft-shoulder crown rolloff:
      // blazing warm-ivory sunlit cauliflower crowns (~0.94-0.98) with modeled
      // mid-lit slopes (0.58-0.82) and deep dramatic cobalt-indigo undersides (~0.18-0.32).
      let effAbsBounce = effectiveAbsorption();
      let bounceHeight = select(deckHeightFraction, heightFraction, activeFrontDeck);
      let bounceDepth = lightOpticalDepth + bounceCorrection;
      let directSunLobe = exp(-bounceDepth * effAbsBounce * mix(1.95, 1.58, surfaceWeight));
      let multiScatterBleed = exp(-lightOpticalDepth * effAbsBounce * 0.38);
      var cauliLobeRelief = 1.0;
      var powderSpan = curFineStep;
//>>ifdef CLOUD_TOROIDAL_CLIPMAP
      // Keep the same solar footprint through both halves of a wall
      // sample, including the one that crosses the refinement boundary.
      powderSpan = mix(curFineStep, halfInterval, select(resolvedCell, 1.0, wallSplit));
      // The finer integral already smooths point shadows. Preserve
      // more of the broad shading across the cloud face.
      let reliefWeight = (1.0 - 0.4 * wallWeight) - 0.375 * localFill
        * (1.0 - smoothstep(0.5, 1.0, cauliDomeFacing));
      if (surfaceWeight > 0.0) {
        let turretPeak = smoothstep(0.20, 0.74, localCauliFbm);
        let relief = mix(0.24, 1.66, clamp(turretPeak * 0.48 + cauliDomeFacing * 0.68, 0.0, 1.0));
        cauliLobeRelief = mix(1.0, relief, surfaceWeight * reliefWeight);
      }
//>>endif
      let nubisPowderDarken = 1.0 - 0.36 * exp(-density * powderSpan * 0.055);
      let rawDirectBounce = mix(8.2, 6.0, surfaceWeight) * directSunLobe * cauliLobeRelief * nubisPowderDarken;
      let shapedDirectBounce = rawDirectBounce / (1.0 + rawDirectBounce * 0.105);
      let sunlitBackscatterBounce = (1.0 - orbitalBlend)
        * (shapedDirectBounce + mix(0.56, 0.76, surfaceWeight) * multiScatterBleed)
        * (0.16 + 0.84 * smoothstep(0.04, 0.48, bounceHeight));
      // Resolve the diffuse light near the eye. Keep the direct rim separate.
      let embeddedScatter = (1.0 - smoothstep(120.0, 650.0, sampleDistance))
        * smoothstep(0.08, 0.42, clipmapSample.density) * frontDetail;
      // The midpoint faces the Sun. In a resolved cell the sky and ground
      // illuminate a hemisphere and retain their mean transmission instead.
      let cellLight = mix(1.0, localIrradiance, embeddedScatter);
      let angularGain = mix(1.0, interiorGain, embeddedScatter);
      let diffuseGain = angularGain * cellLight;
      let ambientGain = angularGain * mix(cellLight, 1.0, ambientFill);
      let scatteredLight = (msLight * diffuseGain
        + silverLining + sunlitBackscatterBounce * cellLight) * cloud.sunIntensity;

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
      if (surfaceWeight > 0.0) {
        var frontLobeContrast = 0.0;
//>>ifdef CLOUD_TOROIDAL_CLIPMAP
        frontLobeContrast = reliefWeight * (
          (localCauliFbm - 0.44) * 0.30 + (cauliDomeFacing - 0.5) * 0.44);
//>>endif
        let frontCol = mix(
          vec3<f32>(0.11, 0.17, 0.34),
          vec3<f32>(1.0, 0.992, 0.972),
          clamp(smoothstep(0.04, 0.56, bounceHeight) * 0.24 + directSunLobe * 0.94 + multiScatterBleed * 0.22 + frontLobeContrast, 0.0, 1.0),
        );
        cloudColor = mix(cloudColor, frontCol, 0.90 * surfaceWeight);
      }
      // From orbit, top-down viewing observes sunlit upper cloud decks with
      // sculpted 3D relief: cool slate-blue leeward shadows contrasting against
      // warm-ivory sunlit convective ridges (no flat white washout).
      let orbitalCrestMix = clamp(
        smoothstep(0.06, 0.88, deckHeightFraction) * 0.34
        + 0.66 * clamp(0.38 + (orbitalRidgeFacing * 1.95 - orbitalRidgeOcc * 1.55) * orbitalReliefAmp, 0.0, 1.0),
        0.0,
        1.0,
      );
      let orbitalReliefColor = mix(
        vec3<f32>(0.18, 0.29, 0.50),
        vec3<f32>(1.0, 0.994, 0.980),
        orbitalCrestMix,
      );
      cloudColor = mix(cloudColor, orbitalReliefColor, orbitalBlend * 0.90);

      let sampleWeight = (1.0 - sampleTransmittance) * transmittance * bankContrast;
      // The representative distance takes the interval this sample stands for,
      // not the jittered point inside it: the sample phase dithers where the
      // density is read, and must not also move the range the air light is
      // integrated over (unit 3450's per-pixel phase spread, W2 round 9).
      visibleDistanceSum += sampleWeight * cloudVisibleIntervalDistance(t, curStep);
      visibleAltitudeSum += sampleWeight * (deckBottom + heightFraction * layerThickness);
//>>ifdef CLOUD_MARCH_EMIT_RECONSTRUCTION
      accumulateCloudDepth(&result, sampleDistance, sampleWeight);
//>>endif

      let ambientColors = cloudAmbientColorsAt(palette, samplePos, sunDir);
      let groundAmbColor = ambientColors[0];
      let skyAmbColor = ambientColors[1];
//>>ifdef CLOUD_WEATHER_VERTICAL
      let ambientHeight = shadingHeight;
//>>else
      let ambientHeight = heightFraction;
//>>endif
      var ambient = mix(groundAmbColor, skyAmbColor, ambientHeight) * cloud.ambientIntensity;
//>>ifdef CLOUD_TOROIDAL_CLIPMAP
      // Near the eye the resolved cell already estimates diffuse light.
      // Overhead samples belong to the same single column as the sun ray.
      if (activeFrontDeck && towerWeight > 0.0) {
//>>ifdef CLOUD_REGIONAL_WEATHER_COVERAGE
        let skyOffset = sampleCameraRelOffset;
//>>else
        let skyOffset = sampleOffset;
//>>endif
        let skyFraction = cloudTowerSkylight(
          samplePos, skyOffset, sampleAltM, ambientHeight, towerWeight,
        );
        ambient += skyAmbColor * (cloud.ambientIntensity * (skyFraction - ambientHeight));
      }
//>>endif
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
        specialShadeCoordinate = macroSample.morphologyCoordinate;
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
        let vertAo = mix(0.32, 1.06, pow(clamp(bounceHeight, 0.0, 1.0), 0.72));
        let coreAo = mix(0.34, 1.08, pow(clamp(1.0 - dp * 0.85, 0.0, 1.0), 0.72));
        dimAo = mix(1.0, coreAo * vertAo, clipmapSample.weight);
        innerEdgeGlow = smoothstep(0.36, 0.04, dp) * clipmapSample.weight
          * pow(max(lightCosine, 0.0), 3.0) * opticalRim * 0.34 * cloud.sunIntensity;
      }
      let lightningRadiance = vec3<f32>(0.74, 0.86, 1.48) * stormSample.lightningGlow;
      let rainCurtainW = smoothstep(0.02, 0.34, stormSample.rainShaft);
      if (rainCurtainW > 0.001) {
        let virgaTint = mix(vec3<f32>(0.34, 0.40, 0.50), vec3<f32>(0.15, 0.20, 0.29), rainCurtainW);
        cloudColor = mix(cloudColor, virgaTint, rainCurtainW * 0.76);
        dimAo *= mix(1.0, 0.52, rainCurtainW);
      }
      // Supercell-scoped brooding slate-indigo underside shadow (leaves hurricanes & lenticulars sunlit).
      let scBaseDarkW = clamp(stormSample.supercellBaseDarken * (1.0 - directSunLobe * 0.65), 0.0, 1.0);
      if (scBaseDarkW > 0.001) {
        cloudColor = mix(cloudColor, vec3<f32>(0.08, 0.12, 0.20), scBaseDarkW * 0.72);
        dimAo *= mix(1.0, 0.38, scBaseDarkW);
      }
      // Daylight-gated satellite cloud-top scattering in orbit: multi-scattered
      // optically thick cloud tops reflect sunlit Lambertian radiance toward the
      // spaceborne camera while smoothly crossing the sunset terminator to dark.
      let localDaylight = cloudLocalDaylight(samplePos, sunDir);
      let sampleSunUp = max(sampleSunDot, 0.0);
      let topRelief = mix(0.22, 1.38, deckHeightFraction)
        * clamp(0.92 + 1.05 * orbitalRidgeFacing - 0.92 * orbitalRidgeOcc, 0.14, 2.15)
        * exp(-max(orbitalDiffuseDepth, lightOpticalDepth * effectiveAbsorption() * diffuseScale));
      // Smooth orbital highlight shoulder under linear HDR: sunlit cloud tops keep
      // their relief (0.20 lee -> 0.85 stratus -> 1.85 crown) instead of clipping.
      let rawOrbitalTop = (0.16 + 1.02 * pow(sampleSunUp, 0.68)) * topRelief * cloud.sunIntensity;
      let orbitalDiffuseTop = orbitalBlend * (rawOrbitalTop / (1.0 + max(rawOrbitalTop, 0.0) * 0.042));
      let orbitalTwilightW = orbitalBlend
        * smoothstep(-0.06, 0.04, sampleSunDot)
        * (1.0 - smoothstep(0.08, 0.24, sampleSunDot));
      let orbitalTwilightGlow = vec3<f32>(0.68, 0.32, 0.16)
        * orbitalTwilightW * topRelief * cloud.sunIntensity;
      let orbitalSatelliteLift = mix(
        1.0,
        0.96,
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
      // Optical-depth-gated gold rim scatter on thin sun-facing cloud edges at
      // sunset; deep shadowed cores keep the twilight colour.
      let sunsetRimW = (1.0 - orbitalBlend) * select(1.0, 0.0, lunar)
        * smoothstep(-0.04, 0.03, sampleSunDot) * (1.0 - smoothstep(0.08, 0.22, sampleSunDot));
      let thinRimGate = smoothstep(0.58, 0.05, clamp(clipmapSample.density, 0.0, 1.0)) * opticalRim;
      let sunsetRimGlow = mix(vec3<f32>(1.0, 0.38, 0.10), vec3<f32>(1.0, 0.72, 0.26), fwdRimCone)
        * sunsetRimW * thinRimGate * (0.18 + 0.82 * directSunLobe) * (0.28 + 1.45 * fwdRimCone)
        * cloud.sunIntensity * 0.48;
      let sunsetCoreShade = mix(
        vec3<f32>(1.0),
        vec3<f32>(0.68, 0.56, 0.92),
        sunsetRimW * (1.0 - directSunLobe) * smoothstep(0.18, 0.62, clamp(clipmapSample.density, 0.0, 1.0)) * 0.55,
      );
      ambient *= sunsetCoreShade;
      // Low-altitude nocturnal lunar hemisphere bounce + Linear-HDR calibration:
      // when sun is below the horizon (localDaylight -> 0), moonlit marine clouds
      // still receive cool twilight/lunar sky bounce and silver rim scattering so
      // they remain clearly legible above AgX's dark toe without affecting daylight.
      let lunarNightW = (1.0 - smoothstep(-0.14, -0.02, sampleSunDot))
        * (1.0 - orbitalBlend) * clamp(cloud.moonStrength * 5.0, 0.0, 1.0);
      let lunarSkyBounce = mix(
        vec3<f32>(0.016, 0.028, 0.062),
        vec3<f32>(0.064, 0.098, 0.168),
        clamp(bounceHeight, 0.0, 1.0),
      ) * lunarNightW * dimAo * (0.55 + 0.45 * multiScatterBleed);
      // Cool forward-scattering rim glow on thin moonlit cloud flanks, only under
      // lunar illumination (zero in daylight).
      let lunarRimGlow = vec3<f32>(0.78, 0.88, 1.06)
        * select(0.0, 1.0, lunar) * lunarNightW * thinRimGate
        * (0.22 + 0.78 * directSunLobe) * (0.35 + 1.65 * fwdRimCone)
        * cloud.moonStrength * 0.85;
//>>ifdef CLOUD_LINEAR_HDR
      let lunarDirectScale = select(1.0, 2.25, lunar);
      let lunarBounceScale = 0.92;
//>>else
      let lunarDirectScale = 1.0;
      let lunarBounceScale = 0.35;
//>>endif
      weightedColor += ((cloudColor * directSource.xyz * lunarDirectScale * (scatteredLight + innerEdgeGlow + orbitalDiffuseTop) +
                       orbitalTwilightGlow + sunsetRimGlow + lunarRimGlow +
                       ambient * dimAo * ambientGain * localDaylight + nocturnalAirglow +
                       lunarSkyBounce * lunarBounceScale) * orbitalSatelliteLift
                     * specialTint + lightningRadiance) * sampleWeight;
      transmittance *= sampleTransmittance;
    }

    interval = min(interval + fineStepFrac, f32(effectiveSteps));
    processedInterval = interval;
    t = min(fineBoundary, tEnd);
    tProcessed = t;
  }

  // Apply the same far-bank weight to opacity, radiance and depth.
  transmittance = mix(beforeGap, transmittance, bankContrast);
//>>ifdef CLOUD_REGIONAL_WEATHER_COVERAGE
  let resolved = cloudResolveDeck(
    resolvedViewRay.origin, resolvedViewRay.dir, sunDir, firstEntry, tEnd, deckBottom, deckTop,
    weightedColor, transmittance, visibleDistanceSum, visibleAltitudeSum
  );
//>>else
  let resolved = cloudResolveDeck(
    rayOrigin, rayDir, sunDir, firstEntry, tEnd, deckBottom, deckTop,
    weightedColor, transmittance, visibleDistanceSum, visibleAltitudeSum
  );
//>>endif
  result.hazed = resolved.rgb;
  result.alpha = resolved.a;
  return result;
}

// Is the multi-deck shell march active? (qualityFlags bit 11). When clear, which
// is the default, fragmentMain marches exactly one shell from
// cloud.cloudLayerBottom/Top and composites it over the scene directly.
fn multiDeckEnabled() -> bool {
//>>ifdef CLOUD_SINGLE_PLANET
  return false;
//>>else
//>>ifdef CLOUD_SINGLE_DECK_FULL
  return false;
//>>else
  return (u32(cloud.qualityFlags) & QF_MULTI_DECK) != 0u;
//>>endif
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
// Each depth weight is the same opacity contribution used for radiance.
fn deckReconstructionDepth(result: DeckResult) -> vec2<f32> {
  if (result.frontDistance < 0.0 || result.alpha <= 0.0) {
    return vec2<f32>(-1.0, -1.0);
  }
  return vec2<f32>(
    result.frontDistance,
    result.weightedDistanceSum / max(result.alpha, CLOUD_EMIT_MIN_ALPHA)
  );
}

// Preserve the full opacity of faint cirrus. Only guard against a divisor
// small enough for f32 hardware to flush to zero. A larger floor would place
// the weighted position in front of the first contributing sample.
const CLOUD_EMIT_MIN_ALPHA: f32 = 1.1754943508222875e-38;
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
  deckTop = max(deckTop, cloudClipmap.reserved5.x);
  if (cloudClipmap.flagsAndStorms.y > 0.5) {
    if (cloudClipmap.flagsAndStorms.w > deckTop) {
      deckTop = cloudClipmap.flagsAndStorms.w;
    }
    if (cloudClipmap.reserved0.x < deckBottom) {
      deckBottom = cloudClipmap.reserved0.x;
    }
  }
//>>endif
  // Reconstruct the column this shadow texel covers. NDC z = 0 is an arbitrary
  // plane in the orthographic frustum, and only a ray origin on the column is
  // needed: intersecting the sun ray with the boundaries re-anchors it onto the
  // shell. UV 0..1 maps to NDC -1..1, flipped for WebGPU's y-down convention.
  let ndc = vec3<f32>(input.uv.x * 2.0 - 1.0, 1.0 - input.uv.y * 2.0, 0.0);
  let columnH = cloudShadow.sunViewInvVpRelativeToEye * vec4<f32>(ndc, 1.0);
  let columnRelative = columnH.xyz / columnH.w;
  // Compute screen-space derivatives unconditionally in uniform control flow
  // before any early-return shadow branch (WGSL uniformity requirement).
  let dx = dpdx(columnRelative);
  let dy = dpdy(columnRelative);

  // Fast analytic orbital shadow (sunDirAndSteps.w <= 1.5): one visible-cap
  // optical-depth step (about 2-3 fetches per texel) instead of the 3D noise march.
  if (cloudShadow.sunDirAndSteps.w <= 1.5 && cloud.weatherMapEnabled > 0.5) {
    let midAxes = cloudShellAxes(mix(deckBottom, deckTop, 0.45));
    let rayDirS = -normalize(cloudShadow.sunDirAndSteps.xyz);
    let centerHighS = -cloud.encodedCameraHigh;
    let centerLowS = -cloud.encodedCameraLow;
    var tHit: vec2<f32>;
    if (highPrecisionEnabled()) {
      tHit = rayEllipsoidIntersectRTE(rayDirS, centerHighS, centerLowS - columnRelative, midAxes);
    } else {
      tHit = rayEllipsoidIntersect(cloud.cameraPosition + columnRelative, rayDirS, midAxes);
    }
    if (tHit.y < 0.0) {
      return 0.0;
    }
    let tMid = max(tHit.x, 0.0);
    let hitPos = cloud.cameraPosition + columnRelative + rayDirS * tMid;
    let wUv = worldToWeatherUV(hitPos);
    let w0 = textureSampleLevel(weatherTex, weatherSampler, wUv, 0, 0.0);
    let cov = clamp(w0.r * (0.45 + 1.10 * cloud.coverage), 0.0, 1.0);
    if (cov <= 0.04) {
      return 0.0;
    }
    // Correlated orbital ocean shadow: octave 1 (F=42), octave 2 (F=190) and the
    // gated open-cell walls (F=72) match the visible march, so shadows align with it.
    let unitHit = normalize(hitPos);
    let eRawS = vec3<f32>(-unitHit.y, unitHit.x, 0.0);
    let eLenS = length(eRawS);
    let eHit = select(vec3<f32>(1.0, 0.0, 0.0), eRawS / max(eLenS, 1.0e-5), eLenS > 1.0e-4);
    let nHit = normalize(cross(unitHit, eHit));
    var topShadowNorm = clamp(w0.g * 0.72 + w0.r * 0.20, 0.12, 0.95);
    var wVertShadow = 0.0;
    var flowLow2S = vec2<f32>(0.0);
//>>ifdef CLOUD_WEATHER_VERTICAL
//>>else
    let shadowLayers = textureNumLayers(weatherTex);
    if (cloud.weatherMapEnabled > 1.5 && shadowLayers >= 3u) {
      let w1S = textureSampleLevel(weatherTex, weatherSampler, wUv, 1, 0.0);
      flowLow2S = (w1S.rg - vec2<f32>(0.5)) * 2.083;
      wVertShadow = (w1S.b - 0.5) * 2.083;
      topShadowNorm = textureSampleLevel(weatherTex, weatherSampler, wUv, 2, 0.0).b;
    } else if (cloud.weatherMapEnabled > 1.5 && shadowLayers >= 2u) {
      let w1S = textureSampleLevel(weatherTex, weatherSampler, wUv, 1, 0.0);
      flowLow2S = (w1S.rg - vec2<f32>(0.5)) * 2.083;
      topShadowNorm = w1S.b;
    }
//>>endif
    let flowVec3S = eHit * flowLow2S.x + nHit * flowLow2S.y;
    let flowCycleTS = cloud.time * (1.0 / 900.0);
    let phaseAS = fract(flowCycleTS);
    let phaseBS = fract(flowCycleTS + 0.5);
    let phaseBlendS = smoothstep(0.0, 1.0, abs(2.0 * phaseAS - 1.0));
    let dispAS = (phaseAS - 0.5) * 0.0105;
    let dispBS = (phaseBS - 0.5) * 0.0105;
    let driftRadS = cloud.time * 0.00000035;
    let cDS = cos(driftRadS);
    let sDS = sin(driftRadS);
    let uAdvS = vec3<f32>(unitHit.x * cDS - unitHit.y * sDS, unitHit.x * sDS + unitHit.y * cDS, unitHit.z);
    let uFlowAS = normalize(uAdvS - flowVec3S * dispAS);
    let uFlowBS = normalize(uAdvS - flowVec3S * dispBS);
    let s1SA = textureSampleLevel(cloudShapeTex, cloudNoiseSampler, uFlowAS * 24.0 + vec3<f32>(0.17, 0.31, 0.47), 1.0);
    let s1SB = textureSampleLevel(cloudShapeTex, cloudNoiseSampler, uFlowBS * 24.0 + vec3<f32>(0.17, 0.31, 0.47), 1.0);
    let s1S = mix(s1SA, s1SB, phaseBlendS);
    let curlWarpS = (eHit * (s1S.g - 0.5) + nHit * (s1S.b - 0.5)) * 0.0036 - flowVec3S * (0.0024 * (s1S.r - 0.44));
    let uWFlowAS = normalize(uFlowAS + curlWarpS * 0.55);
    let uWFlowBS = normalize(uFlowBS + curlWarpS * 0.55);
    let s2S = mix(
      textureSampleLevel(cloudShapeTex, cloudNoiseSampler, uWFlowAS * 68.0, 1.0),
      textureSampleLevel(cloudShapeTex, cloudNoiseSampler, uWFlowBS * 68.0, 1.0),
      phaseBlendS,
    );
    let uWFineS = normalize(uAdvS + (eHit * (s1S.g - 0.5) + nHit * (s1S.b - 0.5)) * 0.0013);
    let cellBandS = smoothstep(0.08, 0.24, cov) * (1.0 - smoothstep(0.48, 0.68, cov))
      * (1.0 - smoothstep(0.42, 0.62, w0.g)) * (1.0 - smoothstep(0.32, 0.52, topShadowNorm));
    var shadowMod = 0.42 + 0.88 * smoothstep(0.18, 0.78, s2S.r * 0.56 + s1S.r * 0.30 + s2S.g * 0.14);
    if (cellBandS > 0.02) {
      let sCellS = textureSampleLevel(cloudShapeTex, cloudNoiseSampler, uWFineS * 66.0 + vec3<f32>(0.41, 0.19, 0.63), 0.6);
      let polyWallS = 1.0 - smoothstep(0.22, 0.55, sCellS.g);
      shadowMod = mix(shadowMod, polyWallS * (0.28 + 1.12 * s2S.r), cellBandS * 0.88);
    }
    let downdraftShadowCut = 1.0 - (1.0 - smoothstep(-0.44, -0.06, wVertShadow)) * 0.64;
    let effectiveCov = smoothstep(0.05, 0.84, cov * shadowMod * downdraftShadowCut);
    let sunCos = max(dot(unitHit, -rayDirS), 0.16);
    let pathM = min((deckTop - deckBottom) / sunCos, 22000.0);
    let optDen = clamp(0.6 + w0.a * 0.8, 0.35, 1.55) * max(cloud.densityMultiplier, 0.05);
    return clamp(effectiveCov * optDen * pathM * 0.0115, 0.0, 80.0);
  }

  // One planetary texel spans about 25 km. Integrating the central ray and
  // interpolating its optical depth would give a single tower that footprint.
  // Average transmitted sunlight first, then encode it for existing receivers.
  if (cloudShadow.sunDirAndSteps.w == 2.0 && dot(dx, dx) > 4000.0 * 4000.0) {
    var sun = 0.0;
    for (var y = -1; y <= 1; y++) {
      for (var x = -1; x <= 1; x++) {
        let offset = (f32(x) * dx + f32(y) * dy) / 3.0;
        let depth = cloudShadowColumnDepth(columnRelative + offset, deckBottom, deckTop);
        sun += exp(-0.04 * depth);
      }
    }
    return -log(max(sun / 9.0, 1e-5)) / 0.04;
  }
  return cloudShadowColumnDepth(columnRelative, deckBottom, deckTop);
//>>endif
}

fn cloudShadowColumnDepth(columnRelative: vec3<f32>, deckBottom: f32, deckTop: f32) -> f32 {
  let innerAxes = cloudShellAxes(deckBottom);
  let outerAxes = cloudShellAxes(deckTop);
  let innerInverseAxes = vec3<f32>(1.0) / innerAxes;
  let outerInverseAxes = vec3<f32>(1.0) / outerAxes;
  let centerHigh = -cloud.encodedCameraHigh;
  let centerLow = -cloud.encodedCameraLow;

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

  let span = cloudShadowSunwardInterval(tOuter, tInner);
  let tStart = span.x;
  let tEnd = span.y;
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
      let shadowWorldPos = (sampleRelative - centerHigh) - centerLow;
      let shadowAltM = mix(deckBottom, deckTop, hf);
      var baseD = 0.0;
      var usedClipFast = false;
//>>ifdef CLOUD_TOROIDAL_CLIPMAP
//>>ifdef CLOUD_WEATHER_VERTICAL
//>>else
//>>ifdef CLOUD_REGIONAL_CONDENSATE
//>>else
//>>ifdef CLOUD_REGIONAL_WEATHER_COVERAGE
//>>else
      if (!multiDeckEnabled() && planetDensityEnabled() && noiseBakedEnabled() && cloudClipmap.flagsAndStorms.y < 0.5) {
        let clipFast = cloudReadCachedColumnDensityOnly(sampleRelative, shadowAltM, cloudClipmap, cloudClipmapAtlas, cloudClipmapSampler, true);
        if (clipFast.y >= 0.99) {
          usedClipFast = true;
          if (clipFast.x > 0.0) {
            baseD = clipFast.x * cloud.densityMultiplier * max(cloud.profileDensityScale, 0.0)
              * mix(0.46, 0.72, smoothstep(0.06, 0.55, clipFast.x)) * smoothstep(0.0, 0.06, clipFast.x);
          }
        }
      }
//>>endif
//>>endif
//>>endif
//>>endif
      if (!usedClipFast) {
        let shadowClip = sampleCloudClipmapOverlay(shadowWorldPos, shadowAltM);
        if (shadowClip.weight != 1.0 || shadowClip.density != 0.0) {
          baseD = cloudDensityRelativeWithFootprint(
            sampleRelative,
            centerHigh,
            centerLow,
            hf,
            deckBottom,
            deckTop,
            stepSize,
          );
          if (shadowClip.weight > 0.001) {
            let clipGateS = smoothstep(0.0, 0.06, shadowClip.density);
            let clipTargetD = mix(baseD, shadowClip.density * cloud.densityMultiplier * 0.86, 0.42) * clipGateS;
            baseD = mix(baseD, clipTargetD, shadowClip.weight);
          }
        }
      }
      var combinedD = baseD;
//>>ifdef CLOUD_TOROIDAL_CLIPMAP
      if (cloudClipmap.flagsAndStorms.y > 0.5) {
        let shadowStorm = evaluateCloudStormStamps(
          shadowWorldPos,
          hf,
          deckBottom,
          deckTop,
        );
        combinedD = max(mix(baseD, shadowStorm.densityOverride, shadowStorm.overrideWeight), shadowStorm.densityAdd);
      }
//>>endif
      opticalDepth += combinedD * stepSize;
//>>ifdef CLOUD_TOROIDAL_CLIPMAP
      if (opticalDepth >= 400.0) { break; }
//>>endif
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
}
//>>endif
