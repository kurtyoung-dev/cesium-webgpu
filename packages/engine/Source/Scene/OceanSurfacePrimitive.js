import {
  Cartesian3,
  Color,
  Ellipsoid,
  Frozen,
  Matrix4,
  defined,
  destroyObject,
  oneTimeWarning,
} from "@cesium/core";
import Transforms from "../Core/Transforms.js";
import VerticalDatum from "../Core/VerticalDatum.js";
import FeatureRendererKey from "../Renderer/FeatureRendererKey.js";
import {
  CELESTIAL_DEFAULT_MOON_INTENSITY,
  CELESTIAL_DEFAULT_ROUGHNESS,
  CELESTIAL_DEFAULT_SUN_INTENSITY,
} from "./CelestialWaterReflection.js";
import {
  attachOceanPrimitiveExtendedApi,
  initOceanExtendedState,
  updateOceanPrimitiveSynopticAndCelestialState,
} from "./OceanSpectrumProperties.js";
import {
  attachOceanPrimitiveCdlodApi,
  initOceanCdlodState,
  resolveEffectiveWholeEarthCdlod,
  updateOceanCdlodFrame,
} from "./OceanCdlodHelper.js";
import {
  applyEnhancedOceanHandover,
  cloneSimulationEpoch,
  computeSeaLevelOffset,
  normalizeIfftKernel,
  resolveCelestialReflection,
  resolveOceanSimulationSeconds,
} from "./OceanSurfacePrimitiveHelpers.js";
import { selectOceanAnchorView } from "./OceanSurfaceAnchor.js";
import { packOceanVesselWakes } from "./OceanVesselWakePacker.js";
import { updateOceanPrimitiveCoastalSwe } from "./CoastalShallowWaterSolver.js";
import {
  getGlobalBundledOceanBasinTensor,
  sampleOceanBasinFastPacked,
} from "./OceanBasinTensorMap.js";

/**
 * An opt-in GPU FFT spectral ocean surface. A camera-anchored ENU grid patch is
 * displaced by an animated FFT wave field synthesized on the GPU, then shaded
 * with a Fresnel water BRDF and Jacobian foam.
 *
 * WebGPU only: on WebGL no feature renderer resolves and the primitive renders
 * nothing. It is off by default at the facade level, and runs its compute chain
 * only while it is in the scene with <code>show === true</code>.
 *
 * The backend-agnostic scene logic — anchor computation, ENU snapping for
 * world-anchored UVs, vertical-datum and tide offset, sun and parameter
 * packing — runs here, ahead of the backend branch, and the WebGPU renderer
 * consumes the packed <code>_</code>-prefixed fields. Because the datum and
 * tide offset moves the anchor, which the renderer already splits high/low into
 * <code>OceanUniforms.anchorHigh</code> / <code>anchorLow</code>, the relative-
 * to-eye encoding absorbs it and no WGSL changes; a WebGL2 FFT fallback would
 * inherit the offset for free.
 *
 * Vertical datum and tide. Anchoring at
 * <code>scaleToGeodeticSurface(camera)</code> puts the patch at ellipsoidal
 * height 0, while real terrain publishes orthometric heights, so Cesium World
 * Terrain's baked sea sits on the geoid — a disagreement of 101.64 m at the Sri
 * Lanka coast, where the patch floats above the baked sea as a raised water
 * plateau. The anchor is therefore displaced along <code>_a0Up</code> by
 *
 *     h  = geoidUndulation(anchor)          // 0 when the datum is ELLIPSOID
 *        + tideHeight(time, anchor) * tideExaggeration
 *     h' = (h - relativeHeight) * verticalExaggeration + relativeHeight
 *
 * in that order. The exaggeration map is applied last because the ocean lid is
 * itself displaced by it: at exaggeration 3.0 an Indian-coast lid moves from
 * -104 m to -313 m, exactly <code>(h - 0) * 3</code>. Composing the other way
 * leaves the patch behind at high exaggeration.
 *
 * With <code>verticalDatum</code> resolving to ELLIPSOID and the tide term 0,
 * <code>h</code> is exactly 0, and at the default exaggeration (1.0, relative
 * height 0) so is <code>h'</code>, leaving the anchor bit-for-bit where it
 * would be without this feature.
 *
 * @alias OceanSurfacePrimitive
 * @constructor
 *
 * @param {object} [options] Options.
 * @param {boolean} [options.show=true] Whether the ocean is drawn.
 * @param {number} [options.patchLength=250] FFT tile length L (meters).
 * @param {number} [options.patchExtent=3000] Rendered patch half-... full extent (meters).
 * @param {number} [options.windSpeed=12] Wind speed U (m/s) — sea maturity.
 * @param {number} [options.windDirection=0] Wind direction (radians, 0 = +east
 *   of the patch frame, which starts on true east and turns from it by the
 *   meridian convergence at each anchor rebase).
 * @param {number} [options.detailScale=2] Gain on the small-scale detail bands.
 * @param {number} [options.foamStrength=1] Gain on the Jacobian foam.
 * @param {number} [options.bathymetryDepthMeters] Seabed depth at the patch, if
 *   already known; otherwise set by {@link OceanSurfacePrimitive#applyBathymetryTensor}.
 * @param {number} [options.bathymetryJerlovType] Jerlov water type at the patch.
 * @param {number} [options.amplitude=4] Phillips spectrum amplitude constant.
 * @param {number} [options.choppiness=1] Horizontal displacement scale (lambda).
 * @param {number} [options.heightScale=1] Vertical displacement gain.
 * @param {Color} [options.deepColor] Deep-water base color.
 * @param {Color} [options.shallowColor] Sky/shallow tint color.
 * @param {string} [options.verticalDatum=VerticalDatum.AUTO] Sea-level datum,
 *   one of {@link VerticalDatum}. `AUTO` derives it from `options.globe`'s
 *   terrain provider.
 * @param {boolean} [options.tideEnabled=true] Whether the tide term is added.
 *   `false` makes it exactly 0.
 * @param {number} [options.tideExaggeration=1] Multiplier on the tide term.
 *   1.0 is true scale; above 1 is explicitly stylised.
 * @param {Function} [options.tideCallback] `(positionWC, time) => metres`,
 *   replacing the built-in {@link TideModel}.
 * @param {Globe} [options.globe] Owning globe, read for its
 *   `terrainProvider` when the datum is `AUTO` and, once the globe's water
 *   facade exists, for its vessel wake emitters.
 * @param {boolean} [options.celestialReflection=false] Whether the water
 *   reflects the sky's light sources through a microfacet lobe instead of
 *   the historical Blinn-Phong highlight. Off writes a zeroed uniform tail
 *   and leaves the shader on its historical branch.
 * @param {number} [options.celestialRoughness=0.06] Base microfacet
 *   roughness of the water at the near patch, clamped to [0.02, 1]. Larger
 *   values spread the glitter path; the shader raises it further with
 *   distance as the wave slope stops being resolvable.
 * @param {number} [options.celestialSunIntensity=1] Multiplier on the
 *   reflected solar disc. Only read while `celestialReflection` is true.
 * @param {number} [options.celestialMoonIntensity=0.35] Multiplier on the
 *   reflected lunar disc, before the illuminated fraction and the night
 *   ramp. An appearance dial, not a photometric ratio.
 * @param {string} [options.ifftKernel="stockham"] The inverse-FFT kernel,
 *   `"stockham"` or `"pingpong"`. WebGPU only.
 * @param {string} [options.spectrumModel="jonswap"] WebGPU only; experimental. Wave spectrum formulation (`"jonswap"` or `"phillips"`).
 * @param {number[]} [options.cascadeLengths=[250,42,7]] WebGPU only; experimental. Three-cascade tile lengths in metres.
 * @param {number} [options.foamDecayTau=2.75] WebGPU only; experimental. Temporal whitecap decay constant in seconds.
 * @param {number} [options.jonswapGamma=3.3] WebGPU only; experimental. JONSWAP peak enhancement factor.
 * @param {number} [options.jonswapFetchMeters=120000] WebGPU only; experimental. Wind fetch length in metres.
 * @param {number} [options.directionalSpreadExponent=8.0] WebGPU only; experimental. Mitsuyasu directional spreading exponent.
 * @param {object|ArrayBuffer} [options.tideAtlas] WebGPU only; experimental. Pre-loaded `TCG1` harmonic tide atlas or buffer.
 * @param {boolean} [options.underwaterGodRays=false] WebGPU only; experimental. Whether volumetric light shafts are ray-marched and composited while the camera is just below the surface.
 * @param {boolean} [options.underwaterWaveCeiling=false] WebGPU only; experimental. Whether a camera below the surface sees the wave field from underneath through a two-sided, non-depth-writing ocean pipeline.
 * @param {boolean} [options.windMacroVariation=false] WebGPU only; experimental. Whether the wind direction and macro chop gain are passed to the surface shader for wind-aligned macro chop, de-tiling and surf direction.
 * @param {boolean} [options.enableTierCoupling=false] WebGPU only; experimental. Whether the active water tier is resolved each frame and synoptic wind and bathymetry are coupled into the wave state.
 * @param {boolean} [options.spdMipPyramid=false] WebGPU only; experimental. Whether the displacement and slope mip pyramids are reduced by four single-pass downsample dispatches instead of one merge dispatch per level.
 * @param {boolean} [options.skyCloudReflectionProbe=false] WebGPU only; experimental. Whether a live sky, cloud and storm reflection probe is baked for the surface every few frames.
 * @param {boolean} [options.throttleSpectrumRebake=false] WebGPU only; experimental. Whether a changed wave spectrum is rebaked at most every 120 ms instead of on the next frame.
 * @experimental This feature is not final and is subject to change without Cesium's standard deprecation policy.
 */
function OceanSurfacePrimitive(options) {
  options = options ?? Frozen.EMPTY_OBJECT;

  /**
   * Whether the ocean is drawn.
   * @type {boolean}
   */
  this.show = options.show ?? true;

  /**
   * Whether volumetric light shafts are ray-marched at quarter resolution and
   * composited over the scene while the camera is between 0.05 m and 80 m below
   * the surface. WebGPU only.
   * @type {boolean}
   * @default false
   * @experimental This feature is not final and is subject to change without Cesium's standard deprecation policy.
   */
  this.underwaterGodRays = options.underwaterGodRays ?? false;

  /**
   * Whether a camera more than 0.05 m below the surface draws the wave field
   * through a two-sided pipeline that does not write depth, so the surface is
   * visible from underneath. When false the surface pipeline used above the
   * water is used at every depth. WebGPU only.
   * @type {boolean}
   * @default false
   * @experimental This feature is not final and is subject to change without Cesium's standard deprecation policy.
   */
  this.underwaterWaveCeiling = options.underwaterWaveCeiling ?? false;

  /**
   * Whether the wind direction, scaled by the macro chop gain, is passed to the
   * surface shader. The shader uses it for wind-aligned macro chop, texture
   * de-tiling and the direction of bathymetric surf. When false those uniform
   * slots are zero. WebGPU only.
   * @type {boolean}
   * @default false
   * @experimental This feature is not final and is subject to change without Cesium's standard deprecation policy.
   */
  this.windMacroVariation = options.windMacroVariation ?? false;

  /**
   * Whether the active water tier is resolved each frame and synoptic wind,
   * bathymetry and hydrography are coupled into the unified wave state.
   * WebGPU only.
   * @type {boolean}
   * @default false
   * @experimental This feature is not final and is subject to change without Cesium's standard deprecation policy.
   */
  this.enableTierCoupling = options.enableTierCoupling ?? false;

  /**
   * Whether the displacement and slope mip pyramids are reduced by four
   * single-pass downsample dispatches. When <code>false</code>, or when that
   * pipeline is not available, one merge dispatch builds each mip level.
   * WebGPU only; read every frame.
   * @type {boolean}
   * @default false
   * @experimental This feature is not final and is subject to change without Cesium's standard deprecation policy.
   */
  this.spdMipPyramid = options.spdMipPyramid ?? false;

  /**
   * Whether a live 128x64 octahedral sky, cloud and storm reflection probe is
   * baked in the ocean's compute pass every few frames and reflected by the
   * surface. When <code>false</code> the surface reflects its analytic sky
   * probe and no probe is allocated or baked. WebGPU only; read every frame.
   * @type {boolean}
   * @default false
   * @experimental This feature is not final and is subject to change without Cesium's standard deprecation policy.
   */
  this.skyCloudReflectionProbe = options.skyCloudReflectionProbe ?? false;

  /**
   * Whether a changed wave spectrum (wind, amplitude, cascade lengths) is
   * rebaked at most every 120 ms of wall-clock time once a first bake exists,
   * instead of on the next frame. WebGPU only; read every frame.
   * @type {boolean}
   * @default false
   * @experimental This feature is not final and is subject to change without Cesium's standard deprecation policy.
   */
  this.throttleSpectrumRebake = options.throttleSpectrumRebake ?? false;

  /**
   * Whether instanced parametric curling beach-surf wave ribbons render along
   * low-altitude (`< 140 m`) exposed ocean coastlines (`surfEligibility > 0.35`).
   * Off by default (zero allocations or draws on lakes, rivers, or default pages).
   * WebGPU only.
   * @type {boolean}
   * @default false
   * @experimental This feature is not final and is subject to change without Cesium's standard deprecation policy.
   */
  this.enableShorebreakRibbons = options.enableShorebreakRibbons ?? false;

  // ── Renderer-consumed packed fields (scene-logic-extractor outputs). ──
  this._enabled = true;
  this._resolutionN = 256;
  this._patchLength = options.patchLength ?? 379.0;
  initOceanExtendedState(this, options);
  initOceanCdlodState(this, options);
  this._patchExtent = options.patchExtent ?? 3000.0;
  this._gravity = 9.81;
  const windDir = options.windDirection ?? 0.0;
  this._windDirX = Math.cos(windDir);
  this._windDirZ = Math.sin(windDir);
  this._windSpeed = options.windSpeed ?? 12.0;
  this._amplitude = options.amplitude ?? 1.0;
  this._smallWave = this._baseSmallWave ?? 1.0;
  this._dirDamp = 0.15;
  this._choppiness = options.choppiness ?? 1.0;
  this._heightScale = options.heightScale ?? 1.0;
  this._foamThreshold = 0.6;
  this._foamScale = 1.2;
  this._foamStrength = options.foamStrength ?? 1.0;
  this._detailScale = options.detailScale ?? 2.0;
  this._bathymetryDepthM = options.bathymetryDepthMeters;
  this._bathymetryJerlovType = options.bathymetryJerlovType;
  this._timeSpeed = options.timeSpeed ?? 1.0;
  this._ifftKernel = normalizeIfftKernel(options.ifftKernel) ?? "stockham";

  const deep = options.deepColor ?? new Color(0.02, 0.08, 0.13, 1.0);
  this._deepColor = {
    x: deep.red ?? deep.x ?? 0.02,
    y: deep.green ?? deep.y ?? 0.08,
    z: deep.blue ?? deep.z ?? 0.13,
  };
  const shallow = options.shallowColor ?? new Color(0.05, 0.22, 0.32, 1.0);
  this._shallowColor = { x: shallow.red, y: shallow.green, z: shallow.blue };

  // Per-frame anchor state.
  this._anchor = new Cartesian3();
  this._east = new Cartesian3();
  this._north = new Cartesian3();
  this._up = new Cartesian3();
  this._uvOffsetX = 0.0;
  this._uvOffsetY = 0.0;
  this._phaseOffsetX = 0.0;
  this._phaseOffsetY = 0.0;
  // The 42 m and 7 m cascades carry their own wrapped phase, in units of their
  // own tile length, as [cascade 1 east, cascade 1 north, cascade 2 east,
  // cascade 2 north]. A rebase drops whole tiles of each cascade separately,
  // which a single cascade-0 phase cannot do for lengths that do not divide it.
  this._cascadePhaseOffsets = new Float64Array(4);
  this._cascadeUvOffsets = new Float64Array(4);
  this._sunDirection = new Cartesian3(0.0, 0.0, 1.0);
  this._invRadius = 1.0 / 6371000.0;
  this._celestialReflection = options.celestialReflection === true;
  this._celestialRoughness =
    options.celestialRoughness ?? CELESTIAL_DEFAULT_ROUGHNESS;
  this._celestialSunIntensity =
    options.celestialSunIntensity ?? CELESTIAL_DEFAULT_SUN_INTENSITY;
  this._celestialMoonIntensity =
    options.celestialMoonIntensity ?? CELESTIAL_DEFAULT_MOON_INTENSITY;
  this._celestialEnable = 0.0;
  this._celestialResolvedRoughness = 0.0;
  this._celestialResolvedSunIntensity = 0.0;
  this._celestialSinAngularRadius = 0.0;
  this._celestialMoonDirection = { x: 0.0, y: 0.0, z: 0.0 };
  this._celestialMoonPhase = 0.0;
  this._celestialResolvedMoonIntensity = 0.0;
  this._celestialMoonSinAngularRadius = 0.0;
  this._paramsDirty = true;

  // Fixed anchor reference (A0) + its ENU basis for world-anchored UVs.
  this._activeAnchorState = undefined;
  this._viewAnchors = undefined;
  this._contextAnchors = undefined;
  this._a0 = undefined;
  this._a0East = new Cartesian3();
  this._a0North = new Cartesian3();
  this._a0Up = new Cartesian3();

  this._verticalDatum = options.verticalDatum ?? VerticalDatum.AUTO;
  this._tideEnabled = options.tideEnabled ?? true;
  this._tideExaggeration = options.tideExaggeration ?? 1.0;
  this._tideCallback = options.tideCallback;
  /** Owning globe; read for `terrainProvider` under `AUTO` and, once its water facade exists, its vessel wakes. */
  this._globe = options.globe;
  this._geoidRequested = false;
  // Published per-frame diagnostics — the acceptance probe reads these, and
  // they are the only way to see the split between the two offset terms.
  this._resolvedVerticalDatum = VerticalDatum.ELLIPSOID;
  this._geoidUndulationM = 0.0;
  this._tideHeightM = 0.0;
  this._surgeHeightM = 0.0;
  this._lastTideHeightM = 0.0;
  this._lastSurgeHeightM = 0.0;
  this._anchorHeightM = 0.0;
  this._enhancedHandoverFadeOut = 0.0;
  this._meanSeaLevelPressure = options.meanSeaLevelPressure ?? 1013.25;

  this._webgpuCache = undefined;
  this._destroyOceanResources = undefined;
  // Simulation epoch. Undefined means "adopt the first frame's scene time",
  // which gives a freshly enabled ocean a repeatable phase origin instead of
  // whatever offset the clock happens to be at. It is an origin, not a calm:
  // the spectrum is fully developed at phase zero. A caller may pin it — a
  // capture that has to reproduce one surface across two pages does exactly
  // that — and clearing it re-adopts on the next frame.
  this._simulationEpoch = cloneSimulationEpoch(options.simulationEpoch);
  this._epochPinned = defined(this._simulationEpoch);
}

const OCEAN_SLEEP_MIN_HEIGHT_M = -80.0;
const OCEAN_SLEEP_MAX_HEIGHT_M = 15000.0;
const OCEAN_ORBITAL_MAX_HEIGHT_M = 1.0e8;

const scratchSubpoint = new Cartesian3();
const scratchEnu = new Matrix4();
const scratchDelta = new Cartesian3();
const scratchTmp = new Cartesian3();
const scratchEast = new Cartesian3();
const scratchPreviousEast = new Cartesian3();

function wrapUnitPhase(value) {
  const r = value % 1.0;
  return r < 0.0 ? r + 1.0 : r;
}

// Tile length in metres of cascade 1 or 2, the length the cascade is
// synthesised and sampled at, or undefined when the primitive carries no
// usable length for it (the constructor and the setter always store three
// positive lengths); such a cascade keeps a zero offset.
function cascadeLengthOf(primitive, cascade) {
  const length = primitive._cascadeLengths?.[cascade];
  return typeof length === "number" && length > 0.0 ? length : undefined;
}

function resetCascadePhases(primitive) {
  primitive._cascadePhaseOffsets.fill(0.0);
  primitive._cascadeUvOffsets.fill(0.0);
}

// Folds the offset of the outgoing anchor into each detail cascade's phase,
// modulo one of that cascade's own tiles.
function carryCascadePhases(primitive, offE, offN) {
  const phase = primitive._cascadePhaseOffsets;
  for (let cascade = 1; cascade <= 2; cascade++) {
    const length = cascadeLengthOf(primitive, cascade);
    if (length === undefined) {
      continue;
    }
    const i = 2 * (cascade - 1);
    phase[i] = wrapUnitPhase(phase[i] + offE / length);
    phase[i + 1] = wrapUnitPhase(phase[i + 1] + offN / length);
  }
}

// The sampled offset of cascades 1 and 2. The textures repeat, so only the
// offset modulo one tile matters; wrapping it keeps the f32 uniform exact to
// about 1e-7 of a tile however far the camera is from the anchor.
function resolveCascadeUvOffsets(primitive, offE, offN) {
  const phase = primitive._cascadePhaseOffsets;
  const uv = primitive._cascadeUvOffsets;
  for (let cascade = 1; cascade <= 2; cascade++) {
    const length = cascadeLengthOf(primitive, cascade);
    if (length === undefined) {
      continue;
    }
    const i = 2 * (cascade - 1);
    uv[i] = wrapUnitPhase(phase[i] + offE / length);
    uv[i + 1] = wrapUnitPhase(phase[i + 1] + offN / length);
  }
}

function establishAnchorBasis(primitive, subpoint, ellipsoid) {
  primitive._a0 = Cartesian3.clone(subpoint, primitive._a0 ?? new Cartesian3());
  Transforms.eastNorthUpToFixedFrame(primitive._a0, ellipsoid, scratchEnu);
  Matrix4.getColumn(scratchEnu, 0, primitive._a0East);
  Matrix4.getColumn(scratchEnu, 1, primitive._a0North);
  Matrix4.getColumn(scratchEnu, 2, primitive._a0Up);
  Cartesian3.normalize(primitive._a0East, primitive._a0East);
  Cartesian3.normalize(primitive._a0North, primitive._a0North);
  Cartesian3.normalize(primitive._a0Up, primitive._a0Up);
}

// Carries the outgoing anchor's east axis `previousEast` into the frame just
// established at the new anchor by parallel transport: the new east is the old
// east projected into the new tangent plane and normalised, and north =
// up x east; the up axis stays the true up of the new anchor. The true
// east-north-up frame there is turned about the vertical by the meridian
// convergence (dLon * sin(lat)), which would move every cascade at a sea point
// by its distance from the camera's ground point times that angle; the
// transported frame keeps every cascade in place at any latitude and stays
// continuous over a pole. The patch frame, and with it the spectrum's wind
// heading, then drifts from true east by that angle per rebase. The true frame
// is kept when the old east is (nearly) normal to the new tangent plane.
function transportAnchorEast(primitive, previousEast) {
  const up = primitive._a0Up;
  const east = Cartesian3.multiplyByScalar(
    up,
    Cartesian3.dot(previousEast, up),
    scratchEast,
  );
  Cartesian3.subtract(previousEast, east, east);
  const length = Cartesian3.magnitude(east);
  if (!(length > 1.0e-6)) {
    return;
  }
  Cartesian3.divideByScalar(east, length, primitive._a0East);
  Cartesian3.cross(up, primitive._a0East, primitive._a0North);
  Cartesian3.normalize(primitive._a0North, primitive._a0North);
}

/**
 * Resets the ENU reference anchor and accumulated spectral UV phase.
 *
 * @private
 */
OceanSurfacePrimitive.prototype.resetAnchor = function () {
  this._activeAnchorState = undefined;
  this._viewAnchors = undefined;
  this._contextAnchors = undefined;
  this._a0 = undefined;
  this._phaseOffsetX = 0.0;
  this._phaseOffsetY = 0.0;
  this._uvOffsetX = 0.0;
  this._uvOffsetY = 0.0;
  resetCascadePhases(this);
};

/**
 * Called each frame by the scene's primitive collection. Computes the RTE
 * anchor + ENU frame + world-anchored UV offset, then dispatches to the WebGPU
 * feature renderer.
 */
OceanSurfacePrimitive.prototype.update = function (frameState) {
  if (!this.show) {
    return;
  }
  const context = frameState.context;
  if (!defined(context) || !context.isWebGPU) {
    return; // WebGPU-only; no-op on WebGL.
  }

  const ellipsoid = Ellipsoid.WGS84;
  const cameraPos = frameState.camera.positionWC;
  // Sea-level point under the camera (height 0 datum).
  const subpoint = ellipsoid.scaleToGeodeticSurface(cameraPos, scratchSubpoint);
  if (!defined(subpoint)) {
    return; // camera at the center — nothing to anchor.
  }

  // Establish (or reset) the fixed anchor reference A0 + its ENU basis.
  // Direct updates without a named context retain the primitive's implicit view.
  selectOceanAnchorView(this, frameState.view ?? context.id ?? this);
  const patchExtent = this._patchExtent;
  const L = this._patchLength;
  if (!defined(this._a0)) {
    establishAnchorBasis(this, subpoint, ellipsoid);
    this._phaseOffsetX = 0.0;
    this._phaseOffsetY = 0.0;
    this._cascadePhaseOffsets.fill(0.0);
  }

  // Offset of the current subpoint from A0, projected onto A0's ENU plane.
  Cartesian3.subtract(subpoint, this._a0, scratchDelta);
  let offE = Cartesian3.dot(scratchDelta, this._a0East);
  let offN = Cartesian3.dot(scratchDelta, this._a0North);
  // Synchronously rebase A0 when the camera crosses 4 * patchExtent, wrapping
  // the accumulated phase of every cascade modulo one of its own tiles so f32
  // UV coordinates stay bounded over arbitrarily long flights without skipping
  // a rendered frame. The frame is carried to the new anchor by parallel
  // transport, so no cascade shifts at a fixed sea point at any latitude.
  if (
    Math.abs(offE) > patchExtent * 4.0 ||
    Math.abs(offN) > patchExtent * 4.0
  ) {
    let carried = false;
    if (Math.abs(offE) <= L * 256.0 && Math.abs(offN) <= L * 256.0) {
      this._phaseOffsetX = wrapUnitPhase(this._phaseOffsetX + offE / L);
      this._phaseOffsetY = wrapUnitPhase(this._phaseOffsetY + offN / L);
      carryCascadePhases(this, offE, offN);
      carried = true;
    } else {
      // A jump beyond the carry keeps no phase, so it also keeps the true
      // east-north-up frame of the new ground point, re-aligning the
      // spectrum's wind heading with true east.
      this._phaseOffsetX = 0.0;
      this._phaseOffsetY = 0.0;
      this._cascadePhaseOffsets.fill(0.0);
    }
    const previousEast = Cartesian3.clone(this._a0East, scratchPreviousEast);
    establishAnchorBasis(this, subpoint, ellipsoid);
    offE = 0.0;
    offN = 0.0;
    if (carried) {
      transportAnchorEast(this, previousEast);
    }
  }

  Cartesian3.clone(subpoint, this._anchor);
  this._uvOffsetX = this._phaseOffsetX + offE / L;
  this._uvOffsetY = this._phaseOffsetY + offN / L;
  resolveCascadeUvOffsets(this, offE, offN);

  // Sea-level datum + tide. Applied along `_a0Up` — the patch's own vertical
  // axis — so the whole cap translates rather than tilting. Evaluated at the
  // UN-offset anchor: displacing along the surface normal does not change the
  // anchor's longitude/latitude, so there is no circularity.
  const seaLevelOffset = computeSeaLevelOffset(
    this,
    this._anchor,
    frameState,
    ellipsoid,
  );
  if (seaLevelOffset !== 0.0) {
    Cartesian3.multiplyByScalar(this._a0Up, seaLevelOffset, scratchTmp);
    Cartesian3.add(this._anchor, scratchTmp, this._anchor);
  }

  Cartesian3.clone(this._a0East, this._east);
  Cartesian3.clone(this._a0North, this._north);
  Cartesian3.clone(this._a0Up, this._up);

  // Local curvature radius from the geodetic surface radius at the anchor.
  // Taken after the sea-level offset, so the spherical cap is the sphere the
  // patch actually sits on.
  const anchorMag = Cartesian3.magnitude(this._anchor);
  this._invRadius = anchorMag > 1.0 ? 1.0 / anchorMag : 1.0 / 6371000.0;

  // Sun direction (world). Fall back to a high-east sun for a lively specular.
  const us = context.uniformState;
  const sunWC =
    defined(us) && defined(us.sunDirectionWC) ? us.sunDirectionWC : undefined;
  if (defined(sunWC) && Cartesian3.magnitude(sunWC) > 0.5) {
    Cartesian3.clone(sunWC, this._sunDirection);
  } else {
    Cartesian3.multiplyByScalar(this._a0Up, 1.0, this._sunDirection);
    Cartesian3.multiplyByScalar(this._a0East, 0.4, scratchTmp);
    Cartesian3.add(this._sunDirection, scratchTmp, this._sunDirection);
    Cartesian3.normalize(this._sunDirection, this._sunDirection);
  }

  // Compute camera height relative to the local sea-level anchor. This is the
  // one place the FFT ocean decides to sleep: compute and surface draw stop
  // when submerged deeper than 80 m (where the surface ceiling is optically
  // extinct) or above 15 km (where the globe shader renders the ocean). The
  // height is above the SEA SURFACE, not the ellipsoid: under the AUTO/GEOID
  // datum the sea sits at the geoid undulation (about -104 m at the Indian
  // coast), so an ellipsoidal-height test would put the ocean to sleep for a
  // camera that is above the water.
  Cartesian3.subtract(cameraPos, this._anchor, scratchDelta);
  const heightAboveSeaM = Cartesian3.dot(scratchDelta, this._up);
  this._cameraSubmergedDepthM = Math.max(0.0, -heightAboveSeaM);
  frameState._oceanSceneWaterPrimitive = this;
  frameState._oceanSceneWaterFrame = frameState.frameNumber;
  const effectiveWholeEarth =
    resolveEffectiveWholeEarthCdlod(this, heightAboveSeaM) === true;
  // Sleep FFT compute and draw strictly inland: when all 9 cells of the 3x3
  // +/-0.5 deg basin-tensor neighbourhood around the camera nadir have zero
  // ocean membership. Standalone oceans and coastal views stay live.
  let strictlyInlandSleep = false;
  if (
    defined(this._globe) &&
    heightAboveSeaM >= OCEAN_SLEEP_MIN_HEIGHT_M &&
    heightAboveSeaM < 5000.0 &&
    Math.abs(seaLevelOffset) < 200.0
  ) {
    const basinTensor = getGlobalBundledOceanBasinTensor();
    const camCarto = frameState.camera?.positionCartographic;
    if (defined(basinTensor) && defined(camCarto)) {
      const stepRad = (0.5 * Math.PI) / 180.0;
      let anyOcean = false;
      for (let dy = -1; dy <= 1 && !anyOcean; dy++) {
        const latS = Math.max(
          -Math.PI * 0.499,
          Math.min(Math.PI * 0.499, camCarto.latitude + dy * stepRad),
        );
        for (let dx = -1; dx <= 1; dx++) {
          if (
            sampleOceanBasinFastPacked(
              basinTensor,
              camCarto.longitude + dx * stepRad,
              latS,
            ) >>>
              16 >
            0
          ) {
            anyOcean = true;
            break;
          }
        }
      }
      strictlyInlandSleep = !anyOcean;
    }
  }
  this._fftComputeActive =
    !strictlyInlandSleep &&
    heightAboveSeaM >= OCEAN_SLEEP_MIN_HEIGHT_M &&
    heightAboveSeaM <= OCEAN_SLEEP_MAX_HEIGHT_M;
  const enhancedSleep = applyEnhancedOceanHandover(this, heightAboveSeaM);
  if (enhancedSleep) {
    this._fftComputeActive = false;
  }
  // Cap both planar and wholeEarthCdlod at OCEAN_SLEEP_MAX_HEIGHT_M (15 km) so
  // high-altitude and orbital views hand off seamlessly to unified GlobeTerrain.wgsl
  // with zero ellipsoid-sag continent holes, polka-dot tile grids, or polar rings.
  if (
    enhancedSleep ||
    strictlyInlandSleep ||
    heightAboveSeaM < OCEAN_SLEEP_MIN_HEIGHT_M ||
    heightAboveSeaM > OCEAN_SLEEP_MAX_HEIGHT_M
  ) {
    if (
      !(frameState.oceanFftCoreRadiusM > 0.0) ||
      frameState._oceanSceneWaterPrimitive === this
    ) {
      frameState.oceanFftActive = false;
      frameState.oceanFftCoreRadiusM = 0.0;
    }
    return;
  }
  void effectiveWholeEarth;
  void OCEAN_ORBITAL_MAX_HEIGHT_M;

  const celestial = resolveCelestialReflection(this, frameState);
  this._celestialEnable = celestial.enable;
  this._celestialResolvedRoughness = celestial.roughness;
  this._celestialResolvedSunIntensity = celestial.sunIntensity;
  this._celestialSinAngularRadius = celestial.sinAngularRadius;
  this._celestialMoonDirection = celestial.moonDirection;
  this._celestialMoonPhase = celestial.moonPhase;
  this._celestialResolvedMoonIntensity = celestial.moonIntensity;
  this._celestialMoonSinAngularRadius = celestial.moonSinAngularRadius;
  updateOceanPrimitiveSynopticAndCelestialState(this, frameState, ellipsoid);

  updateOceanCdlodFrame(this, frameState, cameraPos, ellipsoid);

  // The non-creating field: a standalone primitive must not build the water
  // facade of a globe that never opted in to water.
  const globeWater = defined(this._globe) ? this._globe._water : undefined;
  const wakePhaseSeconds = resolveOceanSimulationSeconds(this, frameState);
  const wakeCount = packOceanVesselWakes(
    {
      globeWater: globeWater,
      anchor: this._anchor,
      east: this._east,
      north: this._north,
      up: this._up,
      seaLevelOffsetM: seaLevelOffset,
      cameraWC: cameraPos,
      ellipsoid: ellipsoid,
      simulationSeconds: wakePhaseSeconds,
    },
    this._vesselWakeData,
  );
  this._vesselWakeCount = typeof wakeCount === "number" ? wakeCount : 0;
  this._vesselWakeIntensity =
    this._vesselWakeCount > 0 && defined(globeWater)
      ? globeWater.vesselWakeIntensity
      : 0.0;
  if (this._coastalSweEnabled === true) {
    updateOceanPrimitiveCoastalSwe(
      this,
      wakePhaseSeconds,
      ellipsoid,
      Boolean(context?.isWebGPU),
    );
  } else {
    this._coastalSweSwashRunupM = 0.0;
    this._coastalSweRollerFoam = 0.0;
  }

  const fr = context.getFeatureRenderer(FeatureRendererKey.FFT_OCEAN);
  if (defined(fr)) {
    if (defined(fr.destroy)) {
      // The primitive-wide disposer is independent of the view and its context.
      this._destroyOceanResources = fr.destroy;
    }
    const commandCount = frameState.commandList?.length;
    fr.update(this, frameState);
    if (defined(commandCount) && frameState.commandList.length > commandCount) {
      // The camera-centered cores overlap. Keep the widest queued surface.
      frameState.oceanFftActive = true;
      const activeCoreRadius = effectiveWholeEarth
        ? 11500.0
        : patchExtent * 0.7;
      frameState.oceanFftCoreRadiusM = Math.max(
        frameState.oceanFftCoreRadiusM ?? 0.0,
        activeCoreRadius,
      );
    }
  } else if (this.show) {
    oneTimeWarning(
      "oceanSurfacePrimitive.webgpuOnly",
      "OceanSurfacePrimitive FFT ocean surface requires WebGPU and is ignored in WebGL2.",
    );
  }
};

/**
 * Applies local atmospheric and marine environmental parameters sampled from an
 * environmental tensor set or state at the specified geographic coordinates.
 *
 * @param {object} tensors The environmental tensor set or state.
 * @param {number} longitudeRad Longitude in radians.
 * @param {number} latitudeRad Latitude in radians.
 * @returns {object|undefined} The sampled environmental state applied.
 */
OceanSurfacePrimitive.prototype.applyEnvironmentalTensor = function (
  tensors,
  longitudeRad,
  latitudeRad,
) {
  if (!defined(tensors)) {
    return undefined;
  }
  const state =
    typeof tensors.sample === "function"
      ? tensors.sample(longitudeRad, latitudeRad)
      : tensors;
  // Each of these is a real accessor below; assigning a name that has no
  // accessor would create an inert expando and leave the spectrum untouched.
  if (defined(state.windSpeed)) {
    this.windSpeed = state.windSpeed;
  }
  if (defined(state.windHeadingRad)) {
    this.windDirection = state.windHeadingRad;
  }
  if (defined(state.pressureHpa)) {
    this.meanSeaLevelPressure = state.pressureHpa;
  }
  return state;
};

/**
 * Applies local bathymetry, water optical clarity, and seabed substrate sampled from a
 * bathymetry tensor set or state at the specified geographic coordinates.
 *
 * @param {object} tensors The bathymetry tensor set or state.
 * @param {number} longitudeRad Longitude in radians.
 * @param {number} latitudeRad Latitude in radians.
 * @returns {object|undefined} The sampled bathymetry state applied.
 */
OceanSurfacePrimitive.prototype.applyBathymetryTensor = function (
  tensors,
  longitudeRad,
  latitudeRad,
) {
  if (!defined(tensors)) {
    return undefined;
  }
  const state =
    typeof tensors.sample === "function"
      ? tensors.sample(longitudeRad, latitudeRad)
      : tensors;
  if (defined(state.depthMeters)) {
    if (this._bathymetryDepthM !== state.depthMeters) {
      this._bathymetryDepthM = state.depthMeters;
      this._paramsDirty = true;
    }
  }
  if (defined(state.jerlovType)) {
    this._bathymetryJerlovType = state.jerlovType;
  }
  return state;
};

/**
 * @returns {boolean} true (this object was destroyed).
 */
OceanSurfacePrimitive.prototype.isDestroyed = function () {
  return false;
};

/**
 * Frees GPU resources owned by the ocean feature renderer.
 */
OceanSurfacePrimitive.prototype.destroy = function () {
  if (
    defined(this._coastalSweSolver) &&
    typeof this._coastalSweSolver.destroy === "function" &&
    !this._coastalSweSolver.isDestroyed()
  ) {
    this._coastalSweSolver.destroy();
  }
  this._coastalSweSolver = undefined;
  this._destroyOceanResources?.(this);
  this._destroyOceanResources = undefined;
  return destroyObject(this);
};

Object.defineProperties(OceanSurfacePrimitive.prototype, {
  /**
   * Wind speed U (m/s) the wave spectrum is generated for. Setting it
   * regenerates the spectrum.
   * @memberof OceanSurfacePrimitive.prototype
   * @type {number}
   * @default 12
   */
  windSpeed: {
    get: function () {
      return this._windSpeed;
    },
    set: function (v) {
      if (Number.isFinite(v) && this._windSpeed !== v) {
        this._windSpeed = v;
        this._paramsDirty = true;
      }
    },
  },

  /**
   * Wind direction in radians (0 = +east, counter-clockwise), the direction the
   * wave spectrum is aligned to, in the patch frame: its east is true east when
   * the anchor is established and turns from it by the meridian convergence at
   * each anchor rebase. Setting it regenerates the spectrum.
   * @memberof OceanSurfacePrimitive.prototype
   * @type {number}
   * @default 0
   */
  windDirection: {
    get: function () {
      return Math.atan2(this._windDirZ, this._windDirX);
    },
    set: function (v) {
      if (Number.isFinite(v)) {
        const east = Math.cos(v);
        const north = Math.sin(v);
        if (this._windDirX !== east || this._windDirZ !== north) {
          this._windDirX = east;
          this._windDirZ = north;
          this._paramsDirty = true;
        }
      }
    },
  },

  /**
   * Deep-water linear RGB base tint for the FFT ocean surface. Accepts either
   * a {@link Color} (`{ red, green, blue }`) or `{ x, y, z }`.
   * @memberof OceanSurfacePrimitive.prototype
   * @type {object}
   */
  deepColor: {
    get: function () {
      return this._deepColor;
    },
    set: function (v) {
      if (defined(v)) {
        const r = v.red ?? v.x;
        const g = v.green ?? v.y;
        const b = v.blue ?? v.z;
        if (Number.isFinite(r) && Number.isFinite(g) && Number.isFinite(b)) {
          this._deepColor = { x: r, y: g, z: b };
        }
      }
    },
  },

  /**
   * WebGPU only, like the surface itself. The inverse-FFT kernel the wave
   * field is transformed with: `"stockham"` runs the row and column transforms
   * as two dispatches with every stage in workgroup memory; `"pingpong"` runs
   * the historical one-dispatch-per-stage path (32 dispatches a frame). Both
   * read the same twiddle table and produce the same field. Other values are
   * ignored. Takes effect on the next frame, without regenerating the spectrum.
   * @memberof OceanSurfacePrimitive.prototype
   * @type {string}
   * @default "stockham"
   */
  ifftKernel: {
    get: function () {
      return this._ifftKernel;
    },
    set: function (v) {
      this._ifftKernel = normalizeIfftKernel(v) ?? this._ifftKernel;
    },
  },

  /**
   * Mean sea level atmospheric pressure in hectopascals (hPa) / millibars (mbar).
   * Default 1013.25. Drives the physical inverse barometer storm surge effect.
   * Pressure moves the sea level only; it does not enter the wave spectrum, so
   * setting it does not regenerate the spectrum.
   * @memberof OceanSurfacePrimitive.prototype
   * @type {number}
   * @default 1013.25
   */
  meanSeaLevelPressure: {
    get: function () {
      return this._meanSeaLevelPressure;
    },
    set: function (v) {
      if (typeof v === "number" && Number.isFinite(v)) {
        this._meanSeaLevelPressure = Math.max(800.0, Math.min(1100.0, v));
      }
    },
  },

  /**
   * Barometric storm surge height in metres resulting from the inverse barometer effect.
   * @memberof OceanSurfacePrimitive.prototype
   * @type {number}
   * @readonly
   */
  surgeHeightMeters: {
    get: function () {
      return this._surgeHeightM;
    },
  },

  /**
   * Seabed bathymetric depth in metres at the patch anchor from the last applied bathymetry tensor.
   * @memberof OceanSurfacePrimitive.prototype
   * @type {number|undefined}
   * @readonly
   */
  bathymetryDepthMeters: {
    get: function () {
      return this._bathymetryDepthM;
    },
  },

  /**
   * Jerlov optical water clarity type at the patch anchor from the last applied bathymetry tensor.
   * @memberof OceanSurfacePrimitive.prototype
   * @type {number|undefined}
   * @readonly
   */
  bathymetryJerlovType: {
    get: function () {
      return this._bathymetryJerlovType;
    },
  },
});

attachOceanPrimitiveExtendedApi(OceanSurfacePrimitive);
attachOceanPrimitiveCdlodApi(OceanSurfacePrimitive);

// Named side exports so node specs can execute three laws without standing up
// a WebGPU context: the composition ORDER of the sea-level offset (geoid ->
// tide*exaggeration -> the vertical exaggeration map), the exact-zero
// off-contract of the celestial-reflection tail, and the simulation clock the
// wave phase advances on. All three are the kind of claim that must be proven
// rather than asserted, and the third is additionally the renderer's own
// dependency — it imports the clock from here rather than carrying a copy.
// `@internal`, not public API.
export {
  cloneSimulationEpoch,
  computeSeaLevelOffset,
  resolveCelestialReflection,
  resolveOceanSimulationSeconds,
};
export default OceanSurfacePrimitive;
