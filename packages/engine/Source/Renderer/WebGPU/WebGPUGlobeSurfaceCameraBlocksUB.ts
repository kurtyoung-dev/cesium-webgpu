/// <reference types="@webgpu/types" />
/**
 * Extracted camera-uniform-buffer helper blocks for
 * `WebGPUGlobeSurfaceCameraUB`:
 *
 *   - Ellipsoid resolution and planar 2D / Columbus View / Morphing projected
 *     rectangle + `modifiedModelView` setup (`resolveGlobeEllipsoid`,
 *     `preparePlanarAndModifiedView`, `computeModifiedModelView`).
 *   - Per-tile `center3D` diagnostic logging and full-f64 high/low RTE split
 *     (`logDebugTileCenter3D`, `splitCenter3DFloat64`).
 *   - Quantized-mesh `scaleAndBias` and planar/geographic `tileRectangle` +
 *     Web Mercator / scene-mode scalar packing (`packMeshScaleAndBias`,
 *     `packTileRectangleAndPlanarMode`).
 *   - Ground-atmosphere Rayleigh/Mie/lightColor/Lambert packing, pick-color
 *     tail, underground tint + globe translucency + HDR gamma control tail,
 *     log-depth frustum stash, and ring-allocator upload (`writeUniformSlice`).
 *
 * @module WebGPUGlobeSurfaceCameraBlocksUB
 */

// Reuse the exact WebGL underground-visibility predicate (cameraUnderground /
// globe translucency / backFaceCulling off / clipping planes / clipping
// polygons / cartographic limit) rather than replicating the condition here,
// which would drift. Backend-neutral pure function.
import { Cartographic, WebMercatorProjection } from "@cesium/core";
import { isUndergroundVisible } from "../../Scene/GlobeSurfaceTileProviderRendering.js";
import { resolveGlobeSurfaceWeathering } from "../../Scene/GlobeSurfaceWeathering.js";
import { sampleActiveStormLightningBounce } from "./WebGPUOceanWeatherCoupling.js";
import { m4Values } from "./webgpuTypeHelpers.js";
import type { GPUBufferSlice } from "./WebGPUSharedTypes.js";

// Scratch state for the SCENE2D / COLUMBUS_VIEW / MORPHING projected
// tile-rectangle math. Mirrors the WebGL packer's scratch instances in
// `GlobeSurfaceTileProviderRendering.js:1139-1164`. The packer is single-
// threaded per-frame, so reusing module-level scratch is safe and avoids
// per-tile allocations.
const swCarto = new Cartographic();
const neCarto = new Cartographic();
const swProj = { x: 0, y: 0, z: 0 } as { x: number; y: number; z: number };
const neProj = { x: 0, y: 0, z: 0 } as { x: number; y: number; z: number };
const projectedTileRect = { x: 0, y: 0, z: 0, w: 0 } as {
  x: number;
  y: number;
  z: number;
  w: number;
};
const rtc2D = { x: 0, y: 0, z: 0 } as { x: number; y: number; z: number };
const DEFAULT_WGS84_INV_RADII = Object.freeze({
  x: 1.0 / 6378137.0,
  y: 1.0 / 6378137.0,
  z: 1.0 / 6356752.314245179,
});
const scratchModifiedModelView = new Float64Array(16);
const scratchRtcSource: { center?: { x: number; y: number; z: number } } = {
  center: undefined,
};
const scratchEllipsoidResult: ResolvedGlobeEllipsoid = {
  ellipsoid: undefined,
  ellipsoidInverseRadii: DEFAULT_WGS84_INV_RADII,
};
const scratchPlanarState: PlanarModifiedViewState = {
  modifiedView: scratchModifiedModelView,
  useProjectedRect: false,
  projectedRect: projectedTileRect,
};
const scratchSplitCenter3D = {
  cxHigh: 0,
  cyHigh: 0,
  czHigh: 0,
  cxLow: 0,
  cyLow: 0,
  czLow: 0,
};

export interface ResolvedGlobeEllipsoid {
  ellipsoid:
    | {
        maximumRadius?: number;
        oneOverRadii?: { x: number; y: number; z: number };
      }
    | undefined;
  ellipsoidInverseRadii: { x: number; y: number; z: number };
}

export interface PlanarModifiedViewState {
  modifiedView: Float64Array;
  useProjectedRect: boolean;
  projectedRect: { x: number; y: number; z: number; w: number };
}

/**
 * Resolve the globe tile provider's active ellipsoid and its inverse radii
 * (defaulting to WGS84 inverse radii when absent).
 *
 * @private
 */
export function resolveGlobeEllipsoid(
  tileProvider: CesiumGlobeTileProvider,
): ResolvedGlobeEllipsoid {
  const ellipsoid =
    (
      tileProvider as CesiumGlobeTileProvider & {
        tilingScheme?: {
          ellipsoid?: {
            maximumRadius?: number;
            oneOverRadii?: { x: number; y: number; z: number };
          };
        };
        _ellipsoid?: {
          maximumRadius?: number;
          oneOverRadii?: { x: number; y: number; z: number };
        };
        ellipsoid?: {
          maximumRadius?: number;
          oneOverRadii?: { x: number; y: number; z: number };
        };
      }
    ).tilingScheme?.ellipsoid ??
    (
      tileProvider as CesiumGlobeTileProvider & {
        _ellipsoid?: {
          maximumRadius?: number;
          oneOverRadii?: { x: number; y: number; z: number };
        };
      }
    )._ellipsoid ??
    (
      tileProvider as CesiumGlobeTileProvider & {
        ellipsoid?: {
          maximumRadius?: number;
          oneOverRadii?: { x: number; y: number; z: number };
        };
      }
    ).ellipsoid;
  scratchEllipsoidResult.ellipsoid = ellipsoid;
  scratchEllipsoidResult.ellipsoidInverseRadii =
    ellipsoid?.oneOverRadii ?? DEFAULT_WGS84_INV_RADII;
  return scratchEllipsoidResult;
}

/**
 * Prepare the planar projected tile rectangle (for SCENE2D / COLUMBUS_VIEW /
 * MORPHING) and build the per-tile `modifiedModelView` matrix against the
 * matching RTC center.
 *
 * Mirrors upstream WebGL's `GlobeSurfaceTileProviderRendering.js:1120,1139-1164`.
 * Outside SCENE3D the planar vertex path operates on projected meters, not raw
 * radians, so both the `tileRectangle` uniform and the `rtc` used by
 * `modifiedModelView` are resolved in projected space. In MORPHING (mode 0),
 * a plain view with no center baked is used so the morph branch matches WebGL's
 * `czm_modelView`. In SCENE3D, `mesh.encoding?.center ?? mesh.center` is used
 * so `modifiedModelViewProjection` bakes the authoritative vertex encoding
 * center.
 *
 * @private
 */
export function preparePlanarAndModifiedView(
  uniformState: CesiumUniformState,
  mesh: CesiumTerrainMesh,
  frameState: CesiumFrameState | undefined,
  tile:
    | { level: number; x: number; y: number; rectangle: CesiumRectangle }
    | undefined,
): PlanarModifiedViewState {
  const sceneMode = frameState?.mode ?? 3;
  const isPlanarMode = sceneMode !== 3; // true for MORPHING / CV / 2D
  const useRTCShift = sceneMode === 1 || sceneMode === 2; // CV or 2D
  const mapProjection = frameState?.mapProjection as
    | {
        project: (
          c: Cartographic,
          result?: { x: number; y: number; z: number },
        ) => { x: number; y: number; z: number };
      }
    | undefined;
  const tileRect = tile?.rectangle;
  let usePlanarMv = false;
  const useProjectedRect = Boolean(isPlanarMode && mapProjection && tileRect);
  if (isPlanarMode && mapProjection && tileRect) {
    swCarto.longitude = tileRect.west;
    swCarto.latitude = tileRect.south;
    swCarto.height = 0;
    neCarto.longitude = tileRect.east;
    neCarto.latitude = tileRect.north;
    neCarto.height = 0;
    mapProjection.project(swCarto, swProj);
    mapProjection.project(neCarto, neProj);

    projectedTileRect.x = swProj.x;
    projectedTileRect.y = swProj.y;
    projectedTileRect.z = neProj.x;
    projectedTileRect.w = neProj.y;

    if (useRTCShift) {
      // rtc.x = 0 (height axis is X in planar earth convention).
      // rtc.y/z = projected tile center, then shift rect to be relative.
      rtc2D.x = 0;
      rtc2D.y = (projectedTileRect.z + projectedTileRect.x) * 0.5;
      rtc2D.z = (projectedTileRect.w + projectedTileRect.y) * 0.5;
      projectedTileRect.x -= rtc2D.y;
      projectedTileRect.y -= rtc2D.z;
      projectedTileRect.z -= rtc2D.y;
      projectedTileRect.w -= rtc2D.z;
      usePlanarMv = true;
    }
  }

  scratchRtcSource.center = usePlanarMv
    ? rtc2D
    : sceneMode === 0 /* MORPHING */
      ? undefined
      : (mesh.encoding?.center ?? mesh.center);
  scratchPlanarState.modifiedView = computeModifiedModelView(
    uniformState,
    scratchRtcSource,
    scratchModifiedModelView,
  );
  scratchPlanarState.useProjectedRect = useProjectedRect;
  scratchPlanarState.projectedRect = projectedTileRect;
  return scratchPlanarState;
}

/**
 * Emit throttled per-tile `center3D` diagnostic metadata under debug builds.
 *
 * @private
 */
export function logDebugTileCenter3D(
  shouldLog: boolean,
  surfaceTile: CesiumGlobeSurfaceTile,
  mesh: CesiumTerrainMesh,
  center: { x: number; y: number; z: number },
  tile:
    | { level: number; x: number; y: number; rectangle: CesiumRectangle }
    | undefined,
): void {
  if (!shouldLog) {
    return;
  }
  const mag = Math.sqrt(
    (center.x || 0) * (center.x || 0) +
      (center.y || 0) * (center.y || 0) +
      (center.z || 0) * (center.z || 0),
  );
  // "fill" meshes are stored separately on `surfaceTile.fill.mesh`, not on
  // `surfaceTile.mesh`. Check both.
  const fillMesh = surfaceTile.fill?.mesh;
  const isFillByRef = mesh === fillMesh;
  const isCachedMesh = mesh === surfaceTile.mesh;
  const meshCtor = mesh?.constructor?.name ?? "?";
  const encCtor = mesh?.encoding?.constructor?.name ?? "?";
  const tdCtor =
    (surfaceTile.data as { constructor?: { name?: string } } | undefined)
      ?.constructor?.name ?? "?";
  //>>includeStart('debug', pragmas.debug);
  console.log(
    `[WebGPU:GlobeTile] center3D tile=${tile?.level}_${tile?.x}_${tile?.y} ` +
      `meshCtor=${meshCtor} encCtor=${encCtor} terrainDataCtor=${tdCtor} ` +
      `isFillByRef=${isFillByRef} isCachedMesh=${isCachedMesh} ` +
      `magKm=${(mag / 1000).toFixed(3)} ` +
      `center.xyz=(${(center.x || 0).toFixed(1)},${(center.y || 0).toFixed(1)},${(center.z || 0).toFixed(1)}) ` +
      `quantized=${!!mesh.encoding?.quantization}`,
  );
  //>>includeEnd('debug');
}

/**
 * Split a full-f64 `center3D` Cartesian into high/low components matching
 * `EncodedCartesian3.encode` (`2^16` grid with sign-symmetric floor) so the
 * SCENE3D RTE assembly in `GlobeTerrain.wgsl` preserves sub-centimetre
 * precision.
 *
 * @private
 */
export function splitCenter3DFloat64(center: {
  x: number;
  y: number;
  z: number;
}): {
  cxHigh: number;
  cyHigh: number;
  czHigh: number;
  cxLow: number;
  cyLow: number;
  czLow: number;
} {
  const splitShift = 65536.0; // 2^16
  const cxHigh =
    center.x >= 0.0
      ? Math.floor(center.x / splitShift) * splitShift
      : -Math.floor(-center.x / splitShift) * splitShift;
  const cyHigh =
    center.y >= 0.0
      ? Math.floor(center.y / splitShift) * splitShift
      : -Math.floor(-center.y / splitShift) * splitShift;
  const czHigh =
    center.z >= 0.0
      ? Math.floor(center.z / splitShift) * splitShift
      : -Math.floor(-center.z / splitShift) * splitShift;
  scratchSplitCenter3D.cxHigh = cxHigh;
  scratchSplitCenter3D.cyHigh = cyHigh;
  scratchSplitCenter3D.czHigh = czHigh;
  scratchSplitCenter3D.cxLow = center.x - cxHigh;
  scratchSplitCenter3D.cyLow = center.y - cyHigh;
  scratchSplitCenter3D.czLow = center.z - czHigh;
  return scratchSplitCenter3D;
}

/**
 * Pack the 4x4 quantized-mesh `scaleAndBias` decompression matrix (16 floats),
 * falling back to identity for uncompressed terrain meshes.
 *
 * @private
 */
export function packMeshScaleAndBias(
  data: Float32Array,
  offset: number,
  encoding: CesiumTerrainMesh["encoding"],
): number {
  if (encoding && encoding.matrix) {
    const sbm = m4Values(encoding.matrix);
    for (let i = 0; i < 16; i++) {
      data[offset++] = sbm[i];
    }
  } else {
    for (let i = 0; i < 16; i++) {
      data[offset++] = i % 5 === 0 ? 1.0 : 0.0;
    }
  }
  return offset;
}

/**
 * Pack `tileRectangle` (vec4), `southAndNorthLatitude` (vec2),
 * `southMercatorYAndOneOverHeight` (vec2), `sceneMode` (f32), `morphTime`
 * (f32), and `useWebMercator` (f32) — 11 floats at offsets 88..98.
 *
 * @private
 */
export function packTileRectangleAndPlanarMode(
  data: Float32Array,
  offset: number,
  rectangle: CesiumRectangle | undefined,
  useProjectedRect: boolean,
  projectedRect: { x: number; y: number; z: number; w: number },
  frameState: CesiumFrameState | undefined,
): number {
  if (useProjectedRect && rectangle) {
    data[offset++] = projectedRect.x;
    data[offset++] = projectedRect.y;
    data[offset++] = projectedRect.z;
    data[offset++] = projectedRect.w;
  } else if (rectangle) {
    data[offset++] = rectangle.west;
    data[offset++] = rectangle.south;
    data[offset++] = rectangle.east;
    data[offset++] = rectangle.north;
  } else {
    data[offset++] = 0;
    data[offset++] = 0;
    data[offset++] = 0;
    data[offset++] = 0;
  }

  // southAndNorthLatitude (vec2)
  if (rectangle) {
    data[offset++] = rectangle.south;
    data[offset++] = rectangle.north;
  } else {
    data[offset++] = 0;
    data[offset++] = 0;
  }

  // southMercatorYAndOneOverHeight (vec2)
  if (rectangle) {
    const south = Math.max(rectangle.south, -1.4844222297453324);
    const north = Math.min(rectangle.north, 1.4844222297453324);
    const sinS = Math.sin(south);
    const sinN = Math.sin(north);
    const southMercY = 0.5 * Math.log((1 + sinS) / (1 - sinS));
    const northMercY = 0.5 * Math.log((1 + sinN) / (1 - sinN));
    const height = northMercY - southMercY;
    data[offset++] = southMercY;
    data[offset++] = height > 1e-9 ? 1.0 / height : 0.0;
  } else {
    data[offset++] = 0;
    data[offset++] = 0;
  }

  // sceneMode (f32): 0=MORPH, 1=COLUMBUS, 2=2D, 3=3D
  data[offset++] = frameState?.mode ?? 3;
  // morphTime (f32): 0..1, used for morphing transitions
  data[offset++] = frameState?.morphTime ?? 1.0;
  // useWebMercator (f32): tested with `instanceof` rather than constructor.name
  // so minified release builds keep Web Mercator latitude spacing in 2D/CV/morph.
  const projection = frameState?.mapProjection;
  const isWebMercator = projection instanceof WebMercatorProjection;
  data[offset++] = isWebMercator ? 1.0 : 0.0;
  return offset;
}

/**
 * Pack the 24 ground-atmosphere and Lambert lighting floats at offsets 116..139:
 *   - `atmosphereLightDirectionAndIntensity` (vec4, 116..119)
 *   - `atmosphereRayleighCoefficientAndScaleHeight` (vec4, 120..123)
 *   - `atmosphereMieCoefficientAndScaleHeight` (vec4, 124..127)
 *   - `atmosphereParams` (vec4: anisotropy, innerRadius, outerRadius, mode, 128..131)
 *   - `lightColor` (vec4, 132..135)
 *   - `lighting` (vec4: lambertDiffuseMultiplier, vertexShadowDarkness,
 *     hasVertexNormals, zoomedOutOceanSpecularIntensity, 136..139)
 *
 * @private
 */
export function packGroundAtmosphereAndLighting(
  data: Float32Array,
  offset: number,
  tileProvider: CesiumGlobeTileProvider,
  uniformState: CesiumUniformState,
  atmoActive: boolean,
  dynamicLightingActive: boolean,
): number {
  const tp = tileProvider as unknown as {
    atmosphereLightIntensity?: number;
    atmosphereRayleighCoefficient?: { x: number; y: number; z: number };
    atmosphereMieCoefficient?: { x: number; y: number; z: number };
    atmosphereRayleighScaleHeight?: number;
    atmosphereMieScaleHeight?: number;
    atmosphereMieAnisotropy?: number;
    dynamicAtmosphereLightingFromSun?: boolean;
    lambertDiffuseMultiplier?: number;
    vertexShadowDarkness?: number;
    zoomedOutOceanSpecularIntensity?: number;
    terrainPbrSnowlineMeters?: number;
    terrainProvider?: { hasVertexNormals?: boolean };
  };
  const us = uniformState as unknown as {
    sunDirectionWC?: { x: number; y: number; z: number };
    lightDirectionWC?: { x: number; y: number; z: number };
    lightColor?: { x: number; y: number; z: number };
  };

  const lightWC = tp.dynamicAtmosphereLightingFromSun
    ? (us.sunDirectionWC ?? us.lightDirectionWC)
    : (us.lightDirectionWC ?? us.sunDirectionWC);
  data[offset++] = lightWC?.x ?? 0.0;
  data[offset++] = lightWC?.y ?? 0.0;
  data[offset++] = lightWC?.z ?? 1.0;
  data[offset++] = tp.atmosphereLightIntensity ?? 10.0;

  const rC = tp.atmosphereRayleighCoefficient;
  data[offset++] = rC?.x ?? 5.5e-6;
  data[offset++] = rC?.y ?? 13.0e-6;
  data[offset++] = rC?.z ?? 28.4e-6;
  data[offset++] = tp.atmosphereRayleighScaleHeight ?? 10000.0;

  const mC = tp.atmosphereMieCoefficient;
  data[offset++] = mC?.x ?? 21.0e-6;
  data[offset++] = mC?.y ?? 21.0e-6;
  data[offset++] = mC?.z ?? 21.0e-6;
  data[offset++] = tp.atmosphereMieScaleHeight ?? 3200.0;

  data[offset++] = tp.atmosphereMieAnisotropy ?? 0.9;
  const innerRadius =
    (
      tileProvider as unknown as {
        ellipsoid?: { maximumRadius?: number };
        _ellipsoid?: { maximumRadius?: number };
      }
    )?.ellipsoid?.maximumRadius ??
    (
      tileProvider as unknown as {
        _ellipsoid?: { maximumRadius?: number };
      }
    )?._ellipsoid?.maximumRadius ??
    6378137.0;
  data[offset++] = innerRadius;
  // ATMOSPHERE_THICKNESS = 111e3 m — kept in sync with AtmosphereCommon.glsl.
  data[offset++] = innerRadius + 111000.0;
  data[offset++] = atmoActive ? (dynamicLightingActive ? 2.0 : 1.0) : 0.0;

  // czm_lightColor (vec4, offset 132-135)
  const lc = us.lightColor;
  if (lc) {
    data[offset++] = lc.x;
    data[offset++] = lc.y;
    data[offset++] = lc.z;
  } else {
    data[offset++] = 1.0;
    data[offset++] = 1.0;
    data[offset++] = 1.0;
  }
  // `lightColor.w` (float 135) carries `terrainPbrSnowlineMeters` (unread by Lambert).
  data[offset++] =
    typeof tp.terrainPbrSnowlineMeters === "number"
      ? tp.terrainPbrSnowlineMeters
      : 2150.0;

  // lighting (vec4, offset 136-139)
  const lambertMult = tp.lambertDiffuseMultiplier;
  const shadowDark = tp.vertexShadowDarkness;
  data[offset++] = typeof lambertMult === "number" ? lambertMult : 0.9;
  data[offset++] = typeof shadowDark === "number" ? shadowDark : 0.3;
  const hasNormals = !!tp.terrainProvider?.hasVertexNormals;
  data[offset++] = hasNormals ? 1.0 : 0.0;
  const zoomedOutSpec = tp.zoomedOutOceanSpecularIntensity;
  data[offset++] = typeof zoomedOutSpec === "number" ? zoomedOutSpec : 0.5;
  return offset;
}

/**
 * Pack the globe pick-ID color tail (vec4, offsets 144..147) read by
 * `GlobeTerrain.wgsl::fragmentPickMain`.
 *
 * @private
 */
export function packGlobePickColor(
  data: Float32Array,
  offset: number,
  tileProvider: CesiumGlobeTileProvider,
): number {
  const pickColor = (
    tileProvider as unknown as {
      _webgpuGlobePickColor?: {
        red: number;
        green: number;
        blue: number;
        alpha: number;
      } | null;
    }
  )?._webgpuGlobePickColor;
  if (pickColor) {
    data[offset++] = pickColor.red;
    data[offset++] = pickColor.green;
    data[offset++] = pickColor.blue;
    data[offset++] = pickColor.alpha;
  } else {
    data[offset++] = 0.0;
    data[offset++] = 0.0;
    data[offset++] = 0.0;
    data[offset++] = 0.0;
  }
  return offset;
}

/**
 * Pack the 28 floats at offsets 168..195:
 *   - Underground tint tail (168..179): `undergroundColor` (vec4) +
 *     `undergroundColorAlphaByDistance` (vec4) + `undergroundControl` (vec4).
 *   - Translucent-globe alpha tail (180..191):
 *     `translucencyFrontAlphaByDistance` (vec4) +
 *     `translucencyBackAlphaByDistance` (vec4) + `translucencyControl` (vec4).
 *   - `hdrControl` tail (192..195): `useHDR` gate, `czm_gamma`, water
 *     `detailBias`, and reserved `0.0`.
 *
 * @private
 */
export function packUndergroundTranslucencyAndHdr(
  data: Float32Array,
  offset: number,
  tileProvider: CesiumGlobeTileProvider,
  uniformState: CesiumUniformState,
  frameState: CesiumFrameState | undefined,
  sceneMode: number,
  detailBias: number,
): number {
  const ugTp = tileProvider as unknown as {
    undergroundColor?: {
      red: number;
      green: number;
      blue: number;
      alpha: number;
    };
    undergroundColorAlphaByDistance?: {
      near: number;
      nearValue: number;
      far: number;
      farValue: number;
    };
  };
  const ugColor = ugTp.undergroundColor;
  const ugAlphaByDistance = ugTp.undergroundColorAlphaByDistance;
  const showUndergroundColor =
    frameState !== undefined &&
    sceneMode === 3 /* SCENE3D */ &&
    ugColor !== undefined &&
    ugColor.alpha > 0.0 &&
    ugAlphaByDistance !== undefined &&
    (ugAlphaByDistance.nearValue > 0.0 || ugAlphaByDistance.farValue > 0.0) &&
    isUndergroundVisible(tileProvider, frameState) === true;
  if (showUndergroundColor && ugColor && ugAlphaByDistance) {
    data[offset++] = ugColor.red;
    data[offset++] = ugColor.green;
    data[offset++] = ugColor.blue;
    data[offset++] = ugColor.alpha;
    data[offset++] = ugAlphaByDistance.near;
    data[offset++] = ugAlphaByDistance.nearValue;
    data[offset++] = ugAlphaByDistance.far;
    data[offset++] = ugAlphaByDistance.farValue;
    data[offset++] = 1.0; // x = show flag
    data[offset++] = Math.max(uniformState.eyeHeight ?? 0.0, 0.0);
    data[offset++] = 0.0;
    data[offset++] = 0.0;
  } else {
    for (let i = 0; i < 12; i++) {
      data[offset++] = 0.0;
    }
  }

  const translucencyState = (
    frameState as
      | {
          globeTranslucencyState?: {
            translucent?: boolean;
            frontFaceAlphaByDistance?: {
              near: number;
              nearValue: number;
              far: number;
              farValue: number;
            };
            backFaceAlphaByDistance?: {
              near: number;
              nearValue: number;
              far: number;
              farValue: number;
            };
          };
        }
      | undefined
  )?.globeTranslucencyState;
  const translucencyFront = translucencyState?.frontFaceAlphaByDistance;
  const translucencyBack = translucencyState?.backFaceAlphaByDistance;
  const lightningBounce = frameState?.context
    ? sampleActiveStormLightningBounce(
        frameState.context,
        frameState.camera?.positionWC ?? uniformState.cameraPosition,
      )
    : 0.0;
  if (
    translucencyState?.translucent === true &&
    translucencyFront &&
    translucencyBack
  ) {
    const translucencyCameraUnderground =
      (frameState as { cameraUnderground?: boolean } | undefined)
        ?.cameraUnderground === true;
    const frontFinal = translucencyCameraUnderground
      ? translucencyBack
      : translucencyFront;
    const backFinal = translucencyCameraUnderground
      ? translucencyFront
      : translucencyBack;
    data[offset++] = frontFinal.near;
    data[offset++] = frontFinal.nearValue;
    data[offset++] = frontFinal.far;
    data[offset++] = frontFinal.farValue;
    data[offset++] = backFinal.near;
    data[offset++] = backFinal.nearValue;
    data[offset++] = backFinal.far;
    data[offset++] = backFinal.farValue;
    data[offset++] = 1.0; // x = TRANSLUCENT gate
    data[offset++] = 0.0;
    data[offset++] = 0.0;
    data[offset++] = lightningBounce;
  } else {
    for (let i = 0; i < 11; i++) {
      data[offset++] = 0.0;
    }
    data[offset++] = lightningBounce;
  }

  const useHdr =
    (frameState as { useHDR?: boolean } | undefined)?.useHDR === true;
  const resolvedSurfaceWeather = resolveGlobeSurfaceWeathering(
    tileProvider as Parameters<typeof resolveGlobeSurfaceWeathering>[0],
    frameState as Parameters<typeof resolveGlobeSurfaceWeathering>[1],
  );
  const snowCover =
    typeof resolvedSurfaceWeather?.snowCover === "number"
      ? resolvedSurfaceWeather.snowCover
      : 0.0;
  data[offset++] = useHdr ? 1.0 : 0.0;
  data[offset++] = (uniformState as { gamma?: number }).gamma ?? 2.2;
  data[offset++] = detailBias;
  data[offset++] = snowCover;
  return offset;
}

/**
 * Stash the valid log-depth encode near/far pair and pre-derived log2 factor
 * onto `uniformState` so general primitive camera packs and depth-sample
 * classifiers read the exact frustum encoded by the globe pass.
 *
 * @private
 */
export function stashGlobeLogDepthEncode(
  uniformState: CesiumUniformState,
  ldNear: number,
  ldFar: number,
  ldFactor: number,
): void {
  if (ldFar > ldNear) {
    const usStash = uniformState as unknown as {
      _logDepthEncodeNearFar: Float32Array | null;
      _logDepthEncodeFactor: number;
    };
    if (!usStash._logDepthEncodeNearFar) {
      usStash._logDepthEncodeNearFar = new Float32Array(2);
    }
    usStash._logDepthEncodeNearFar[0] = ldNear;
    usStash._logDepthEncodeNearFar[1] = ldFar;
    usStash._logDepthEncodeFactor = ldFactor;
  }
}

/**
 * Upload a CPU-staged Float32Array slice through the per-frame ring
 * allocator. Falls back to a fresh `createBuffer` when the allocator
 * isn't yet attached to the context (very first frame).
 *
 * Returns a `{ buffer, offset, size }` triple sized to the requested
 * `bufferSize`, not to the allocator's 256-aligned slot size, so the caller's
 * bind-group entry binds exactly the WGSL struct width.
 *
 * Pure free function — no host needed.
 */
export function writeUniformSlice(
  device: GPUDevice,
  frameState: CesiumFrameState | undefined,
  data: Float32Array,
  bufferSize: number,
  label: string,
): GPUBufferSlice {
  const ctx = frameState?.context as
    | (CesiumGraphicsContext & {
        uniformAllocator?: {
          allocate(size: number): { buffer: GPUBuffer; offset: number };
          allocateAndWrite?(
            data: ArrayBuffer | ArrayBufferView,
            allocationSize?: number,
          ): { buffer: GPUBuffer; offset: number };
        };
      })
    | undefined;
  const allocator = ctx?.uniformAllocator;
  const writeBytes = Math.min(data.byteLength, bufferSize);

  if (allocator) {
    const uploadData =
      writeBytes === data.byteLength
        ? data
        : new Uint8Array(data.buffer, data.byteOffset, writeBytes);
    const alloc = allocator.allocateAndWrite
      ? allocator.allocateAndWrite(uploadData, bufferSize)
      : allocator.allocate(bufferSize);
    if (!allocator.allocateAndWrite) {
      device.queue.writeBuffer(
        alloc.buffer,
        alloc.offset,
        data.buffer,
        data.byteOffset,
        writeBytes,
      );
    }
    return { buffer: alloc.buffer, offset: alloc.offset, size: bufferSize };
  }

  const buffer = device.createBuffer({
    label,
    size: bufferSize,
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
  });
  device.queue.writeBuffer(buffer, 0, data.buffer, data.byteOffset, writeBytes);
  return { buffer, offset: 0, size: bufferSize };
}

/**
 * Build the per-tile `modifiedModelView` matrix that the globe-terrain
 * vertex shader uses as `v_positionEC = modifiedModelView × position_tile_local`
 * — equivalent to `view × (position_tile_local + mesh.center)`.
 *
 * Mirrors WebGL `GlobeSurfaceTileProviderRendering.js#L1120,L406-L414`,
 * which reads `rtc = mesh.center` and feeds it to `u_modifiedModelView`.
 *
 * Pure free function — no host needed.
 */
export function computeModifiedModelView(
  uniformState: CesiumUniformState,
  mesh: CesiumTerrainMesh | { center?: { x: number; y: number; z: number } },
  out?: Float64Array,
): Float64Array {
  const view = uniformState.view;
  const center = mesh?.center;
  const result = out ?? new Float64Array(16);
  for (let i = 0; i < 16; i++) {
    result[i] = view[i];
  }
  if (!center) {
    return result;
  }

  result[12] += view[0] * center.x + view[4] * center.y + view[8] * center.z;
  result[13] += view[1] * center.x + view[5] * center.y + view[9] * center.z;
  result[14] += view[2] * center.x + view[6] * center.y + view[10] * center.z;

  return result;
}
