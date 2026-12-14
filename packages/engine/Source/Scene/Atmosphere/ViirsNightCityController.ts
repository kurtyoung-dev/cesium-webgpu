/**
 * Scene-layer controller for opt-in VIIRS Black Marble + Overture Maps linear
 * pre-tonemap city illumination and skyglow contributors.
 *
 * Strictly free of `Renderer/WebGPU` imports so both WebGPU and WebGL scenes
 * observe the same deterministic state on `frameState.nightCityLights`.
 *
 * @module Scene/Atmosphere/ViirsNightCityController
 */

import {
  evaluateViirsSurfaceEmission,
  extractViirsSkyGlowContributors,
  packViirsSkyGlowUniformsRTE,
  type ViirsCityCellInput,
  type ViirsSurfaceEmissionResult,
} from "./ViirsBlackMarbleCoupler.js";
import {
  MAX_SKYGLOW_CONTRIBUTORS,
  type SkyGlowContributor,
} from "./BlackMarbleSkyGlow.js";
import {
  computeViirsStreamingTileKey,
  GLOBAL_VIIRS_CITY_CORRIDORS,
  queryGlobalViirsCells,
  type ViirsTileProvider,
} from "./ViirsGlobalCatalog.js";

export {
  computeViirsStreamingTileKey,
  GLOBAL_VIIRS_CITY_CORRIDORS,
  queryGlobalViirsCells,
  type ViirsTileProvider,
};

export interface NightCityLightsConfig {
  enabled?: boolean;
  cells?: ReadonlyArray<ViirsCityCellInput>;
  /**
   * [WIP] Enables the built-in 64-corridor global NASA VIIRS Black Marble
   * catalog so any night-side region on Earth automatically feeds the nearest
   * skyglow contributors as the camera orbits.
   */
  globalCatalog?: boolean;
  /** Multiplier applied to `globalCatalog` corridor radiances (default `1.0`). */
  radianceScale?: number;
  /** Optional async VIIRS tile-streaming hook (bounded 16-tile LRU cache). */
  tileProvider?: ViirsTileProvider;
  representativeRadianceNwCm2Sr?: number;
  roadDensity?: number;
  buildingFraction?: number;
  ledFraction?: number;
}

export interface PublishedNightCityLightsState {
  readonly enabled: boolean;
  readonly wip: true;
  readonly mode: "global-catalog" | "manual-cells";
  readonly activeRegionName?: string;
  readonly activeTileKey?: string;
  readonly contributorCount: number;
  readonly contributors: ReadonlyArray<SkyGlowContributor>;
  readonly skyGlowUniformsRTE: Float32Array;
  readonly surfaceEmission: ViirsSurfaceEmissionResult;
}

interface SceneViirsStreamCache {
  readonly tiles: Map<string, readonly ViirsCityCellInput[]>;
  readonly inFlight: Set<string>;
}

const _packedByScene = new WeakMap<object, Float32Array>();
const _streamCacheByScene = new WeakMap<object, SceneViirsStreamCache>();

/**
 * Updates opt-in VIIRS night-city lighting state on `frameState.nightCityLights`.
 * Strict no-op unless `scene.nightCityLights?.enabled === true`.
 */
export function updateSceneNightCityLights(
  scene: {
    nightCityLights?: NightCityLightsConfig;
    _frameState?: Record<string, unknown>;
  },
  frameState: Record<string, unknown> & {
    camera?: { positionWC?: { x: number; y: number; z: number } };
    context?: {
      uniformState?: { sunDirectionWC?: { x: number; y: number; z: number } };
    };
  },
): PublishedNightCityLightsState | null {
  const cfg = scene?.nightCityLights;
  if (!cfg || cfg.enabled !== true) {
    if (frameState) {
      frameState.nightCityLights = undefined;
    }
    return null;
  }

  let packed = _packedByScene.get(scene);
  if (!packed) {
    packed = new Float32Array(MAX_SKYGLOW_CONTRIBUTORS * 4);
    _packedByScene.set(scene, packed);
  }
  packed.fill(0);

  const camPos = frameState.camera?.positionWC ?? {
    x: 6378137.0,
    y: 0.0,
    z: 0.0,
  };

  let activeRegionName: string | undefined;
  let activeTileKey: string | undefined;
  let globalRepRadiance: number | undefined;
  const useGlobalCatalog = cfg.globalCatalog === true;
  let cells: ReadonlyArray<ViirsCityCellInput> = cfg.cells ?? [];

  if (useGlobalCatalog || typeof cfg.tileProvider === "function") {
    const merged: ViirsCityCellInput[] = cells.length > 0 ? [...cells] : [];
    if (useGlobalCatalog) {
      const queried = queryGlobalViirsCells(camPos, {
        radianceScale: cfg.radianceScale ?? 1.0,
        ledFractionOverride: cfg.ledFraction,
      });
      for (let i = 0; i < queried.cells.length; i++) {
        merged.push(queried.cells[i]);
      }
      activeRegionName = queried.nearestCorridorName
        ? `${queried.nearestCorridorName} (${queried.nearestRegion ?? "Global"})`
        : undefined;
      globalRepRadiance = queried.representativeRadianceNwCm2Sr;
    }

    if (typeof cfg.tileProvider === "function") {
      let streamCache = _streamCacheByScene.get(scene);
      if (!streamCache) {
        streamCache = { tiles: new Map(), inFlight: new Set() };
        _streamCacheByScene.set(scene, streamCache);
      }
      const tileReq = computeViirsStreamingTileKey(camPos);
      activeTileKey = tileReq.tileKey;
      const cached = streamCache.tiles.get(tileReq.tileKey);
      if (cached) {
        for (let i = 0; i < cached.length; i++) {
          merged.push(cached[i]);
        }
      } else if (!streamCache.inFlight.has(tileReq.tileKey)) {
        streamCache.inFlight.add(tileReq.tileKey);
        const cacheRef = streamCache;
        Promise.resolve(cfg.tileProvider(tileReq))
          .then((tileCells) => {
            cacheRef.inFlight.delete(tileReq.tileKey);
            if (cacheRef.tiles.size >= 16) {
              const oldest = cacheRef.tiles.keys().next().value;
              if (oldest !== undefined) {
                cacheRef.tiles.delete(oldest);
              }
            }
            cacheRef.tiles.set(tileReq.tileKey, tileCells ?? []);
          })
          .catch(() => {
            cacheRef.inFlight.delete(tileReq.tileKey);
            cacheRef.tiles.set(tileReq.tileKey, []);
          });
      }
    } else if (useGlobalCatalog) {
      activeTileKey = computeViirsStreamingTileKey(camPos).tileKey;
    }

    cells = merged;
  }

  const contributors = extractViirsSkyGlowContributors(cells, camPos);
  const packedCount = packViirsSkyGlowUniformsRTE(cells, camPos, packed);

  const camLen = Math.hypot(camPos.x, camPos.y, camPos.z) || 1.0;
  const sunDir = frameState.context?.uniformState?.sunDirectionWC ?? {
    x: 0.0,
    y: 1.0,
    z: 0.0,
  };
  const sunLen = Math.hypot(sunDir.x, sunDir.y, sunDir.z) || 1.0;
  const sunElevationSin =
    (sunDir.x * camPos.x + sunDir.y * camPos.y + sunDir.z * camPos.z) /
    (sunLen * camLen);
  const surfaceEmission = evaluateViirsSurfaceEmission({
    viirsRadianceNwCm2Sr:
      cfg.representativeRadianceNwCm2Sr ??
      globalRepRadiance ??
      (contributors.length > 0 ? contributors[0].radiance * 60.0 : 0.0),
    roadDensity: cfg.roadDensity ?? 0.5,
    buildingFraction: cfg.buildingFraction ?? 0.4,
    cameraDistanceMeters: Math.max(10.0, camLen - 6371000.0),
    sunElevationSin,
    ledFraction: cfg.ledFraction ?? 0.35,
  });

  const published: PublishedNightCityLightsState = {
    enabled: true,
    wip: true,
    mode: useGlobalCatalog ? "global-catalog" : "manual-cells",
    activeRegionName,
    activeTileKey,
    contributorCount: Math.min(contributors.length, packedCount),
    contributors,
    skyGlowUniformsRTE: packed,
    surfaceEmission,
  };
  frameState.nightCityLights = published;
  return published;
}
