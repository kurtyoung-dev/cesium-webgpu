import {
  Cartographic,
  defined,
  JulianDate,
  VerticalExaggeration,
} from "@cesium/core";
import GeoidUndulationGrid from "../Core/GeoidUndulationGrid.js";
import TideModel from "../Core/TideModel.js";
import VerticalDatum from "../Core/VerticalDatum.js";
import { resolveCelestialWaterTail } from "./CelestialWaterReflection.js";
import {
  evaluateUnifiedTideMeters,
  sampleOceanTideAtlasHeight,
} from "./OceanTideAtlasHelper.js";

const scratchCarto = new Cartographic();

/**
 * Copy a caller-supplied simulation epoch so the ocean surface owns an
 * immutable reference independent of live clock mutation.
 *
 * @param {object} [epoch] Caller's instant, or undefined to re-adopt.
 * @returns {object|undefined} Cloned instant owned by this surface.
 * @private
 */
export function cloneSimulationEpoch(epoch) {
  return defined(epoch) ? JulianDate.clone(epoch) : undefined;
}

/**
 * Normalize an inverse-FFT kernel identifier to `"stockham"` or `"pingpong"`.
 *
 * @param {string} [kernel] Candidate kernel name.
 * @returns {string|undefined} Validated kernel identifier or undefined.
 * @private
 */
export function normalizeIfftKernel(kernel) {
  return kernel === "stockham" || kernel === "pingpong" ? kernel : undefined;
}

/**
 * Seconds of scene time elapsed since this surface's simulation epoch.
 *
 * @param {object} primitive The surface (carrying an optional `_simulationEpoch`), or anything
 *   carrying its epoch field: the law reads and writes nothing else. The field
 *   holds a {@link JulianDate}, typed structurally so the WebGPU renderer's own
 *   view of the surface satisfies it without importing the class, and marked
 *   optional because a surface that has not adopted an epoch yet is the
 *   ordinary first-frame case rather than an error.
 * @param {object} [frameState] The frame state.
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
 * Resolve the celestial-reflection uniform tail for the ocean surface.
 *
 * @param {object} primitive Ocean surface primitive.
 * @param {object} [frameState] Current frame state.
 * @returns {object} Packed celestial tail fields.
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
 * Resolve the sea-level offset in metres along local up (geoid undulation,
 * harmonic/equilibrium tide, barometric storm surge, then vertical
 * exaggeration) and publish component diagnostics on the primitive.
 *
 * @param {object} primitive Ocean surface primitive.
 * @param {Cartesian3} anchor Un-offset ellipsoid surface anchor.
 * @param {object} frameState Current frame state.
 * @param {Ellipsoid} ellipsoid Active ellipsoid.
 * @returns {number} Displaced sea-level height in metres along `_a0Up`.
 * @private
 */
export function computeSeaLevelOffset(
  primitive,
  anchor,
  frameState,
  ellipsoid,
) {
  const datum = VerticalDatum.resolve(
    primitive._verticalDatum,
    defined(primitive._globe) ? primitive._globe.terrainProvider : undefined,
  );
  primitive._resolvedVerticalDatum = datum;
  const carto = ellipsoid.cartesianToCartographic(anchor, scratchCarto);

  let undulation = 0.0;
  if (datum === VerticalDatum.GEOID) {
    const grid =
      GeoidUndulationGrid.getEgm2008?.() ??
      GeoidUndulationGrid.getLoadedEgm2008?.();
    if (defined(grid)) {
      if (defined(carto)) {
        undulation =
          typeof grid.sample === "function"
            ? grid.sample(carto.longitude, carto.latitude)
            : grid.sampleRadians?.(carto.longitude, carto.latitude);
      }
    } else if (!primitive._geoidRequested) {
      primitive._geoidRequested = true;
      GeoidUndulationGrid.loadEgm2008Async();
    }
  }
  if (!Number.isFinite(undulation)) {
    undulation = 0.0;
  }
  primitive._geoidUndulationM = undulation;

  let tide = 0.0;
  if (primitive._tideEnabled === true) {
    const unifiedTide = evaluateUnifiedTideMeters({
      time: frameState.time,
      posWC: anchor,
      lonRad: defined(carto) ? carto.longitude : undefined,
      latRad: defined(carto) ? carto.latitude : undefined,
      ellipsoid,
      tideEnabled: primitive._tideEnabled,
      tideExaggeration: primitive._tideExaggeration,
      tideCallback: primitive._tideCallback,
      harmonicTideModel: primitive._harmonicTideModel,
      tideAtlas: primitive._tideAtlas,
      creditDisplay: frameState.creditDisplay,
    });
    if (typeof unifiedTide === "number" && Number.isFinite(unifiedTide)) {
      tide = unifiedTide;
    } else {
      const callback = primitive._tideCallback;
      if (defined(callback)) {
        tide = callback(anchor, frameState.time);
      } else if (
        typeof primitive._harmonicTideModel?.evaluateHeight === "function" &&
        defined(carto)
      ) {
        tide = primitive._harmonicTideModel.evaluateHeight(
          frameState.time,
          carto.longitude,
          carto.latitude,
        );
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
  }
  primitive._tideHeightM = tide;
  primitive._lastTideHeightM = tide;

  const pressure = primitive._meanSeaLevelPressure;
  const surge = Number.isFinite(pressure) ? (1013.25 - pressure) * 0.01 : 0.0;
  primitive._surgeHeightM = surge;
  primitive._lastSurgeHeightM = surge;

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
