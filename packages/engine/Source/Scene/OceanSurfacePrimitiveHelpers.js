import Cartographic from "../Core/Cartographic.js";
import defined from "../Core/defined.js";
import GeoidUndulationGrid from "../Core/GeoidUndulationGrid.js";
import JulianDate from "../Core/JulianDate.js";
import TideModel from "../Core/TideModel.js";
import VerticalDatum from "../Core/VerticalDatum.js";
import VerticalExaggeration from "../Core/VerticalExaggeration.js";
import { resolveCelestialWaterTail } from "./CelestialWaterReflection.js";
import { sampleOceanTideAtlasHeight } from "./OceanTideAtlasHelper.js";

const scratchCarto = new Cartographic();

/**
 * Copy an epoch a caller supplied, so this surface owns it.
 *
 * The obvious things to pin an epoch to are `viewer.clock.currentTime` and
 * `frameState.time`, and the engine rewrites BOTH of those in place rather
 * than replacing them. An epoch holding either reference would advance with the
 * clock, the elapsed time would stay at zero, and the surface would freeze —
 * the same failure the adoption path clones to avoid, arriving through the door
 * marked "pinned". Copying here makes the pin mean what it says.
 *
 * @param {object} [epoch] The caller's instant, or undefined to re-adopt.
 * @returns {object|undefined} An instant this surface owns.
 * @private
 */
export function cloneSimulationEpoch(epoch) {
  return defined(epoch) ? JulianDate.clone(epoch) : undefined;
}

// The two inverse-FFT kernels the WebGPU renderer keeps; anything else is not
// a kernel name and yields undefined, so the caller keeps its current value.
export function normalizeIfftKernel(kernel) {
  return kernel === "stockham" || kernel === "pingpong" ? kernel : undefined;
}

/**
 * Seconds of SCENE time elapsed since this surface's simulation epoch.
 *
 * The FFT surface is a simulation, so its phase belongs to the clock the scene
 * is showing, not to how many times the renderer has been called. Driving it
 * from a frame counter divided by an assumed sixty hertz made the surface
 * frame-rate dependent, unpinnable — a paused clock still evolved it — and
 * decoupled from every other time-dependent thing in the scene. It also made
 * any capture that was not frame-locked meaningless, because two pages that
 * had rendered a different number of frames were showing different seas.
 *
 * The epoch is adopted from the first frame that carries a time and then kept,
 * so the returned value starts at zero and advances with the clock: a pinned
 * clock returns the same number every frame and a running one advances at real
 * rate. Adoption clones once; every later frame is a subtraction and allocates
 * nothing.
 *
 * @param {Object} primitive The surface (carrying an optional `_simulationEpoch`), or anything
 *   carrying its epoch field: the law reads and writes nothing else. The field
 *   holds a {@link JulianDate}, typed structurally so the WebGPU renderer's own
 *   view of the surface satisfies it without importing the class, and marked
 *   optional because a surface that has not adopted an epoch yet is the
 *   ordinary first-frame case rather than an error.
 * @param {FrameState} [frameState] The frame state.
 * @returns {number|undefined} Elapsed scene seconds, or <code>undefined</code>
 *   when the frame carries no time — the caller's signal to take its own
 *   fallback rather than to guess an epoch.
 * @private
 */
export function resolveOceanSimulationSeconds(primitive, frameState) {
  const now = frameState?.time;
  if (!defined(now)) {
    return undefined;
  }
  let epoch = primitive._simulationEpoch;
  if (!defined(epoch)) {
    epoch = JulianDate.clone(now);
    primitive._simulationEpoch = epoch;
    return 0.0;
  }
  return JulianDate.secondsDifference(now, epoch);
}

/**
 * Resolve the celestial-reflection tail of the ocean uniform buffer.
 *
 * Returns the tail's values in packing order. Every one of them is exactly 0
 * while the feature is off -- not merely small. Nothing the shader reads
 * therefore differs from what it read before the tail existed, and the fragment
 * stays on the historical highlight it has always drawn.
 *
 * The law itself lives in {@link module:CelestialWaterReflection}, shared with
 * the globe's own water-mask ocean, which packs the same eight values into its
 * camera uniform buffer. This function is the FFT surface's adapter onto it:
 * it names which properties carry the controls and supplies the Moon in WORLD
 * coordinates, which is the frame `OceanSurface.wgsl` evaluates in.
 *
 * Extracted from `update` and exported by name so the off contract can be
 * executed by a node spec rather than asserted, without standing up a WebGPU
 * context -- the same split `computeSeaLevelOffset` already makes.
 *
 * @param {OceanSurfacePrimitive} primitive The primitive.
 * @param {FrameState} [frameState] The frame state, read for the Moon's
 *   direction and illuminated fraction. Absent means no Moon.
 * @returns {{enable: number, roughness: number, sunIntensity: number, sinAngularRadius: number, moonDirection: object, moonPhase: number, moonIntensity: number, moonSinAngularRadius: number}}
 *   The packed tail.
 * @private
 */
export function resolveCelestialReflection(primitive, frameState) {
  return resolveCelestialWaterTail(
    {
      enabled: primitive._celestialReflection === true,
      roughness: primitive._celestialRoughness,
      sunIntensity: primitive._celestialSunIntensity,
      moonIntensity: primitive._celestialMoonIntensity,
    },
    frameState?.moonDirectionWC,
    frameState?.moonPhaseFraction,
  );
}

/**
 * Resolve the sea-level offset (metres along the local up) for this frame and
 * publish its components on the primitive.
 *
 * Extracted from `update` so the composition order — geoid, then tide, then
 * the vertical-exaggeration map — is stated once, in one place, and can be
 * pinned by a node spec without standing up a scene.
 *
 * @param {OceanSurfacePrimitive} primitive The primitive.
 * @param {Cartesian3} anchor The un-offset anchor (on the ellipsoid surface).
 * @param {FrameState} frameState The frame state.
 * @param {Ellipsoid} ellipsoid The ellipsoid.
 * @returns {number} Metres to displace the anchor along `_a0Up`. Exactly 0
 *   when both terms are 0 and the exaggeration is identity.
 * @private
 */
export function computeSeaLevelOffset(
  primitive,
  anchor,
  frameState,
  ellipsoid,
) {
  // ── Datum term ──
  const datum = VerticalDatum.resolve(
    primitive._verticalDatum,
    defined(primitive._globe) ? primitive._globe.terrainProvider : undefined,
  );
  primitive._resolvedVerticalDatum = datum;

  let undulation = 0.0;
  if (datum === VerticalDatum.GEOID) {
    const grid = GeoidUndulationGrid.getEgm2008();
    if (defined(grid)) {
      const carto = ellipsoid.cartesianToCartographic(anchor, scratchCarto);
      if (defined(carto)) {
        undulation = grid.sample(carto.longitude, carto.latitude);
      }
    } else if (!primitive._geoidRequested) {
      // Lazy one-shot fetch of the ~508 KiB bundled grid. Until it lands the
      // undulation stays 0, i.e. the pre-fix behaviour; `GlobeWaterOcean`
      // kicks the same load on enable so the common path never sees it.
      primitive._geoidRequested = true;
      GeoidUndulationGrid.loadEgm2008Async();
    }
  }
  if (!Number.isFinite(undulation)) {
    undulation = 0.0;
  }
  primitive._geoidUndulationM = undulation;

  // ── Tide term ──
  let tide = 0.0;
  if (primitive._tideEnabled === true) {
    const callback = primitive._tideCallback;
    if (defined(callback)) {
      tide = callback(anchor, frameState.time);
    } else {
      const atlasTide = sampleOceanTideAtlasHeight(
        primitive,
        anchor,
        frameState.time,
        ellipsoid,
        frameState,
      );
      tide =
        typeof atlasTide === "number" && Number.isFinite(atlasTide)
          ? atlasTide
          : TideModel.equilibriumHeight(frameState.time, anchor);
    }
    if (!Number.isFinite(tide)) {
      tide = 0.0;
    }
    const exaggeration = primitive._tideExaggeration;
    tide *= Number.isFinite(exaggeration) ? exaggeration : 1.0;
  }
  primitive._tideHeightM = tide;

  // ── Barometric storm surge (Inverse Barometer Effect) ──
  const pressure = primitive._meanSeaLevelPressure;
  const surge = Number.isFinite(pressure) ? (1013.25 - pressure) * 0.01 : 0.0;
  primitive._surgeHeightM = surge;

  // Compose with scene.verticalExaggeration so the patch tracks the terrain's
  // ocean lid, which that exaggeration displaces.
  let height = undulation + tide + surge;
  let scale = frameState.verticalExaggeration;
  let relative = frameState.verticalExaggerationRelativeHeight;
  scale = Number.isFinite(scale) ? scale : 1.0;
  relative = Number.isFinite(relative) ? relative : 0.0;
  if (height !== 0.0 || scale !== 1.0) {
    height = VerticalExaggeration.getHeight(height, scale, relative);
  }
  if (!Number.isFinite(height)) {
    height = 0.0;
  }
  primitive._anchorHeightM = height;
  return height;
}

export default computeSeaLevelOffset;
