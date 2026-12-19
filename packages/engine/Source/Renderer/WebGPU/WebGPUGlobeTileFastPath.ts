/// <reference types="@webgpu/types" />
/**
 * Per-frame hoisting and steady-state / moving-camera per-tile fast path for
 * `WebGPUGlobeSurfaceRenderer.createTileCommands`.
 *
 * Eliminates redundant per-tile repacking of ~768 uniform floats, 496-float
 * dirty-span scans, pipeline/bind-group cache hashing, and TideModel ephemeris
 * evaluations across 200-450 visible terrain tiles when a tile's mesh, imagery,
 * and frame-constant parameters match the previous frame.
 *
 * @module WebGPUGlobeTileFastPath
 * @private
 */

import { getActiveDebugSentinel } from "./WebGPUGlobeFragmentDebug.js";
import {
  createCameraUniformBuffer,
  type CameraUBHost,
} from "./WebGPUGlobeSurfaceCameraUB.js";
import {
  OCEAN_WAVE_SECOND_SPEED,
  OCEAN_WAVE_TIME_PERIOD,
} from "./WebGPUGlobeSurfaceTileUB.js";
import {
  OCEAN_WAVE_SECONDS_OFFSET,
  TIME_OFFSET,
  type TileDrawDescriptor,
  type WebGPUGlobeLogicalCounters,
} from "./WebGPUGlobeSurfaceTypes.js";
import type { WebGPUGlobeTileUniformSlotPool } from "./WebGPUGlobeTileUniformSlotPool.js";
import { getTileKey } from "./WebGPUGlobeSurfaceTileBuffers.js";
import type { PreparedGlobeTileInputs } from "./WebGPUGlobeTilePassBatcher.js";
import { m4Values } from "./webgpuTypeHelpers.js";

const CAM_SIG_LEN = 39;
const TILE_STATIC_SIG_LEN = 27;

export interface GlobeTileFastFrameState {
  frameNumber: number;
  context: unknown;
  tileProvider: unknown;
  isPick: boolean;
  canUseFastPath: boolean;
  cameraUnchanged: boolean;
  tileStaticUnchanged: boolean;
  cameraSignatureVersion: number;
  tileStaticSignatureVersion: number;
  waveTime: number;
  oceanWaveSeconds: number;
  enhancedOcean: boolean;
  showWaterEffect: boolean;
  oceanCelestialReflection: boolean;
  hasWaterMaskProvider: boolean;
  camSig: Float64Array;
  prevCamSig: Float64Array;
  tileSig: Float64Array;
  prevTileSig: Float64Array;
  hasPrevFrame: boolean;
  lastTideMinuteBucket: number;
}

export interface CachedGlobeTileFastEntry {
  tileKey: string;
  slotKey: string;
  mesh: unknown;
  pipelineFastVersion: number;
  slotPoolGeneration: number;
  bindGroup3: GPUBindGroup;
  cloudShadowView: GPUTextureView | null;
  oceanNormalMapView: GPUTextureView | null;
  toroidalClipmapView: GPUTextureView | null;
  waterMaskTexture: unknown;
  wmX: number;
  wmY: number;
  wmZ: number;
  wmW: number;
  vectorData: unknown;
  vectorShow: boolean;
  imageryCount: number;
  imageryRefs: unknown[];
  imageryTextures: unknown[];
  imageryProps: number[];
  hasOceanClock: boolean;
  hasOceanTime: boolean;
  cameraSignatureVersion: number;
  tileStaticSignatureVersion: number;
  commands: TileDrawDescriptor[];
}

export function createGlobeTileFastFrameState(): GlobeTileFastFrameState {
  return {
    frameNumber: -1,
    context: null,
    tileProvider: null,
    isPick: false,
    canUseFastPath: false,
    cameraUnchanged: false,
    tileStaticUnchanged: false,
    cameraSignatureVersion: 1,
    tileStaticSignatureVersion: 1,
    waveTime: 0,
    oceanWaveSeconds: 0,
    enhancedOcean: false,
    showWaterEffect: false,
    oceanCelestialReflection: false,
    hasWaterMaskProvider: false,
    camSig: new Float64Array(CAM_SIG_LEN),
    prevCamSig: new Float64Array(CAM_SIG_LEN),
    tileSig: new Float64Array(TILE_STATIC_SIG_LEN),
    prevTileSig: new Float64Array(TILE_STATIC_SIG_LEN),
    hasPrevFrame: false,
    lastTideMinuteBucket: -1,
  };
}

function readNum(v: unknown, fallback = 0): number {
  return typeof v === "number" && Number.isFinite(v) ? v : fallback;
}

/**
 * Updates the once-per-frame signature snapshot for globe tile fast-path checks.
 */
export function updateGlobeTileFastFrameState(
  state: GlobeTileFastFrameState,
  frameState: CesiumFrameState,
  tileProvider: CesiumGlobeTileProvider,
  uniformState: CesiumUniformState,
  cloudShadowView: GPUTextureView | null,
  hasSlotPool: boolean,
): void {
  const frameNumber =
    (frameState as unknown as { frameNumber?: number }).frameNumber ?? -1;
  const isPick = frameState.passes?.pick === true;
  if (
    state.frameNumber === frameNumber &&
    state.context === frameState.context &&
    state.tileProvider === tileProvider &&
    state.isPick === isPick
  ) {
    return;
  }

  state.frameNumber = frameNumber;
  state.context = frameState.context;
  state.tileProvider = tileProvider;
  state.isPick = isPick;

  const tp = tileProvider as unknown as Record<string, unknown>;
  const fs = frameState as unknown as Record<string, unknown>;
  const cp = tp.clippingPlanes as
    { enabled?: boolean; length?: number } | undefined;
  const cpoly = tp.clippingPolygons as
    { enabled?: boolean; length?: number } | undefined;
  const hasClipping =
    Boolean(cp && cp.enabled !== false && (cp.length ?? 0) > 0) ||
    Boolean(cpoly && cpoly.enabled !== false && (cpoly.length ?? 0) > 0);
  const debugWire =
    Boolean((tp._debug as { wireframe?: boolean } | undefined)?.wireframe) ||
    fs.debugShowGlobeWireframe === true ||
    fs.debugShowTriangulation === true ||
    fs.debugShowTerrainLOD === true ||
    fs.debugShowTerrainNormals === true ||
    fs.debugShowImageryProbe === true;
  const translucent = Boolean(
    (fs.globeTranslucencyState as { translucent?: boolean } | undefined)
      ?.translucent,
  );
  const underground = fs.cameraUnderground === true;
  const hasMaterial = Boolean(tp.material);
  const hasCustomTide =
    typeof tp.oceanTideCallback === "function" || Boolean(tp.oceanTideAtlas);
  const limitRect = tp.cartographicLimitRectangle as
    | { west?: number; south?: number; east?: number; north?: number }
    | undefined;
  const hasCartoLimit = Boolean(
    limitRect &&
    ((limitRect.west ?? -Math.PI) > -Math.PI + 1e-6 ||
      (limitRect.east ?? Math.PI) < Math.PI - 1e-6 ||
      (limitRect.south ?? -Math.PI * 0.5) > -Math.PI * 0.5 + 1e-6 ||
      (limitRect.north ?? Math.PI * 0.5) < Math.PI * 0.5 - 1e-6),
  );
  const debugSentinel = getActiveDebugSentinel();
  const mode = (frameState.mode as number | undefined) ?? 3;

  state.canUseFastPath =
    hasSlotPool &&
    !isPick &&
    mode === 3 &&
    !debugWire &&
    !translucent &&
    !underground &&
    !hasMaterial &&
    !hasClipping &&
    !hasCustomTide &&
    !hasCartoLimit &&
    debugSentinel === null;

  if (!state.canUseFastPath) {
    state.cameraUnchanged = false;
    state.tileStaticUnchanged = false;
    state.hasPrevFrame = false;
    return;
  }

  const enhancedOcean = tp.enableEnhancedOcean === true;
  const showWaterEffect = tp.showWaterEffect === true;
  const oceanCelestialReflection = tp.oceanCelestialReflection === true;
  const hasWaterMaskProvider = tp.hasWaterMask === true;
  state.enhancedOcean = enhancedOcean;
  state.showWaterEffect = showWaterEffect;
  state.oceanCelestialReflection = oceanCelestialReflection;
  state.hasWaterMaskProvider = hasWaterMaskProvider;

  const rawWaveSeconds = readNum(tp.oceanWaveSeconds, 0.0);
  state.oceanWaveSeconds = rawWaveSeconds;
  state.waveTime =
    (rawWaveSeconds * OCEAN_WAVE_SECOND_SPEED) % OCEAN_WAVE_TIME_PERIOD;

  // Pack compact camera-side frame signature (exact f64 compare against prev frame).
  const cam = state.camSig;
  const mvp = m4Values(uniformState.modelViewProjectionRelativeToEye);
  const prevVp = uniformState.previousViewProjection
    ? m4Values(uniformState.previousViewProjection)
    : null;
  const camHigh = uniformState.encodedCameraPositionMCHigh;
  const camLow = uniformState.encodedCameraPositionMCLow;
  const lightDir = uniformState.lightDirectionEC;
  const ctxAny = frameState.context as unknown as
    Record<string, unknown> | undefined;
  const cloudCache = ctxAny?._cloudCache as Record<string, unknown> | undefined;
  const fsAny = frameState as unknown as {
    oceanFftActive?: boolean;
    oceanFftCoreRadiusM?: number;
    _oceanSceneWaterPrimitive?: {
      _coastalSweEnabled?: boolean;
      coastalSweEnabled?: boolean;
      _coastalSweSwashRunupM?: number;
      _coastalSweRollerFoam?: number;
      coastalSweSolver?: {
        maxSwashRunupMeters?: number;
        activeRollerFoamMean?: number;
      };
    };
    oceanSurfacePrimitive?: {
      _coastalSweEnabled?: boolean;
      coastalSweEnabled?: boolean;
      _coastalSweSwashRunupM?: number;
      _coastalSweRollerFoam?: number;
      coastalSweSolver?: {
        maxSwashRunupMeters?: number;
        activeRollerFoamMean?: number;
      };
    };
  };
  const swePrim =
    fsAny?._oceanSceneWaterPrimitive ??
    fsAny?.oceanSurfacePrimitive ??
    (
      tp as unknown as {
        _oceanPrimitive?: {
          _coastalSweEnabled?: boolean;
          coastalSweEnabled?: boolean;
          _coastalSweSwashRunupM?: number;
          _coastalSweRollerFoam?: number;
          coastalSweSolver?: {
            maxSwashRunupMeters?: number;
            activeRollerFoamMean?: number;
          };
        };
      }
    )._oceanPrimitive;
  const sweActive =
    swePrim?._coastalSweEnabled === true || swePrim?.coastalSweEnabled === true;
  let ci = 0;
  cam[ci++] = mvp[0];
  cam[ci++] = mvp[5];
  cam[ci++] = mvp[10];
  cam[ci++] = mvp[12];
  cam[ci++] = mvp[13];
  cam[ci++] = mvp[14];
  cam[ci++] = mvp[15];
  cam[ci++] = camHigh?.x ?? 0;
  cam[ci++] = camHigh?.y ?? 0;
  cam[ci++] = camHigh?.z ?? 0;
  cam[ci++] = camLow?.x ?? 0;
  cam[ci++] = camLow?.y ?? 0;
  cam[ci++] = camLow?.z ?? 0;
  cam[ci++] = lightDir?.x ?? 0;
  cam[ci++] = lightDir?.y ?? 0;
  cam[ci++] = lightDir?.z ?? 0;
  // A stationary light can change transmittance or intensity without rotating.
  const lightColor = uniformState.lightColor;
  cam[ci++] = lightColor?.x ?? 1;
  cam[ci++] = lightColor?.y ?? 1;
  cam[ci++] = lightColor?.z ?? 1;
  cam[ci++] = prevVp ? prevVp[0] : 1;
  cam[ci++] = prevVp ? prevVp[5] : 1;
  cam[ci++] = prevVp ? prevVp[12] : 0;
  cam[ci++] = prevVp ? prevVp[14] : 0;
  cam[ci++] = tp.enableLighting ? 1 : 0;
  cam[ci++] = cloudShadowView ? 1 : 0;
  cam[ci++] = readNum(cloudCache?.shadowStrength, 0);
  cam[ci++] = readNum(cloudCache?.shadowBottomMeters, 0);
  cam[ci++] = readNum(cloudCache?.shadowTopMeters, 0);
  cam[ci++] = readNum(cloudCache?.shadowRenderedFrame, 0);
  cam[ci++] = readNum(tp.surfaceWetness, 0);
  cam[ci++] = fsAny?.oceanFftActive === true ? 1 : 0;
  cam[ci++] = readNum(fsAny?.oceanFftCoreRadiusM, 0);
  cam[ci++] = readNum(tp.waterNearSurfaceTransparency, 0);
  cam[ci++] = readNum(tp.waterDiveDepthMeters, 0);
  cam[ci++] = readNum(uniformState.pixelRatio, 1);
  cam[ci++] = oceanCelestialReflection ? 1 : 0;
  cam[ci++] = readNum(tp.atmosphereLightIntensity, 10);
  cam[ci++] = sweActive
    ? readNum(
        swePrim?._coastalSweSwashRunupM ??
          swePrim?.coastalSweSolver?.maxSwashRunupMeters,
        0,
      )
    : 0;
  cam[ci] = sweActive
    ? readNum(
        swePrim?._coastalSweRollerFoam ??
          swePrim?.coastalSweSolver?.activeRollerFoamMean,
        0,
      )
    : 0;

  // Pack compact tile-static scalar signature (everything in TileUniforms except TIME_OFFSET).
  const ts = state.tileSig;
  const fog = frameState.fog as
    | {
        enabled?: boolean;
        density?: number;
        offset?: number;
        minimumBrightness?: number;
      }
    | undefined;
  const ac = frameState.atmosphericConditions as
    { weather?: { humidity?: number } } | undefined;
  const camPosWC = frameState.camera?.positionWC as
    { x: number; y: number; z: number } | undefined;
  const camDist = camPosWC
    ? Math.sqrt(
        camPosWC.x * camPosWC.x +
          camPosWC.y * camPosWC.y +
          camPosWC.z * camPosWC.z,
      )
    : 0;
  // Quantize scene time to 5-minute buckets only when enhanced equilibrium
  // tide packing is actually active (< 1 cm M2 tide step); keep 0 otherwise
  // so 600x-3600x clock animation never churns the tile fast-path cache.
  const jTime = frameState.time as
    { dayNumber?: number; secondsOfDay?: number } | undefined;
  const tideActive =
    enhancedOcean &&
    showWaterEffect &&
    hasWaterMaskProvider &&
    tp.oceanTideEnabled !== false;
  const tideMinuteBucket =
    tideActive && jTime
      ? Math.floor(
          ((jTime.dayNumber ?? 0) * 1440 + (jTime.secondsOfDay ?? 0) / 60) / 5,
        )
      : 0;

  let ti = 0;
  ts[ti++] = fog?.enabled !== false && fs.aerialPerspective !== true ? 1 : 0;
  ts[ti++] = readNum(fog?.density, 0);
  ts[ti++] = readNum(fog?.offset, 0);
  ts[ti++] = readNum(fog?.minimumBrightness, 0.03);
  ts[ti++] = readNum(ac?.weather?.humidity, 0.5);
  ts[ti++] = enhancedOcean ? 1 : 0;
  ts[ti++] = showWaterEffect ? 1 : 0;
  ts[ti++] = hasWaterMaskProvider ? 1 : 0;
  ts[ti++] = oceanCelestialReflection ? 1 : 0;
  ts[ti++] = readNum(tp.oceanSpecularIntensity, -1);
  ts[ti++] = readNum(tp.oceanWaveAmplitude, -1);
  ts[ti++] = readNum(tp.oceanWaveFrequency, -1);
  ts[ti++] = readNum(tp.oceanReflectivity, -1);
  ts[ti++] = readNum(tp.oceanFoamThreshold, -1);
  ts[ti++] = readNum(tp.oceanDarkening, -1);
  ts[ti++] = readNum(tp.nightDarkness, 1);
  ts[ti++] = tp.enableNightLights !== false ? 1 : 0;
  ts[ti++] = readNum(tp.nightIntensity, -1);
  ts[ti++] = tp.showGroundAtmosphere !== false ? 1 : 0;
  ts[ti++] = fs.useHDR === true ? 1 : 0;
  ts[ti++] = readNum(tp.verticalExaggeration, 1);
  ts[ti++] = Math.round(camDist * 0.01); // lightingFade / groundAtmo fade sensitivity (~100 m)
  ts[ti++] = readNum(fs.splitPosition, 0);
  ts[ti++] = tideMinuteBucket;
  ts[ti++] = readNum(tp.oceanMeanSeaLevelPressure, 1013.25);
  ts[ti++] = tp.oceanTideEnabled !== false ? 1 : 0;
  ts[ti] = tp.backFaceCulling !== false ? 1 : 0;

  let camSame = state.hasPrevFrame;
  if (camSame) {
    for (let i = 0; i < CAM_SIG_LEN; i++) {
      if (cam[i] !== state.prevCamSig[i]) {
        camSame = false;
        break;
      }
    }
  }
  let tileSame = state.hasPrevFrame;
  if (tileSame) {
    for (let i = 0; i < TILE_STATIC_SIG_LEN; i++) {
      if (ts[i] !== state.prevTileSig[i]) {
        tileSame = false;
        break;
      }
    }
  }

  state.cameraUnchanged = camSame;
  state.tileStaticUnchanged = tileSame;
  if (!camSame) {
    state.cameraSignatureVersion++;
    state.prevCamSig.set(cam);
  }
  if (!tileSame) {
    state.tileStaticSignatureVersion++;
    state.prevTileSig.set(ts);
  }
  state.hasPrevFrame = true;
}

function imageryLayersMatchEntry(
  surfaceTile: CesiumGlobeSurfaceTile,
  entry: CachedGlobeTileFastEntry,
): boolean {
  const col = surfaceTile.imagery;
  const colLen = col ? col.length : 0;
  let readyIdx = 0;
  for (let i = 0; i < colLen; i++) {
    const ti = col[i];
    const ready = ti?.readyImagery;
    if (!ready || !ready.imageryLayer) {
      continue;
    }
    if (readyIdx >= entry.imageryCount) {
      return false;
    }
    if (entry.imageryRefs[readyIdx] !== ready) {
      return false;
    }
    const readyAny = ready as unknown as Record<string, unknown>;
    const curTex = ti.useWebMercatorT
      ? (readyAny._webgpuMercatorTexture ??
        readyAny._webgpuReprojectedTexture ??
        readyAny.image ??
        null)
      : (readyAny._webgpuReprojectedTexture ?? readyAny.image ?? null);
    if (entry.imageryTextures[readyIdx] !== curTex) {
      return false;
    }
    const layer = ready.imageryLayer as unknown as Record<string, unknown>;
    const pBase = readyIdx * 9;
    const p = entry.imageryProps;
    if (
      typeof layer.alpha === "function" ||
      typeof layer.brightness === "function" ||
      typeof layer.contrast === "function" ||
      typeof layer.saturation === "function" ||
      typeof layer.hue === "function" ||
      typeof layer.gamma === "function" ||
      typeof layer.dayAlpha === "function" ||
      typeof layer.nightAlpha === "function" ||
      layer.show === false ||
      readNum(layer.alpha, 1) !== p[pBase] ||
      readNum(layer.brightness, 1) !== p[pBase + 1] ||
      readNum(layer.contrast, 1) !== p[pBase + 2] ||
      readNum(layer.saturation, 1) !== p[pBase + 3] ||
      readNum(layer.hue, 0) !== p[pBase + 4] ||
      readNum(layer.gamma, 1) !== p[pBase + 5] ||
      readNum(layer.dayAlpha, 1) !== p[pBase + 6] ||
      readNum(layer.nightAlpha, 1) !== p[pBase + 7] ||
      (ti.useWebMercatorT ? 1 : 0) !== p[pBase + 8]
    ) {
      return false;
    }
    readyIdx++;
  }
  return readyIdx === entry.imageryCount;
}

/**
 * Attempts to reuse a tile's cached `TileDrawDescriptor[]` and patch only
 * changed dynamic uniform fields in the persistent slot pool.
 * Returns `null` on any cache miss so the full command builder runs unchanged.
 */
export function tryReuseGlobeTileFastCommand(
  frameSnap: GlobeTileFastFrameState,
  cache: WeakMap<object, CachedGlobeTileFastEntry>,
  slotPool: WebGPUGlobeTileUniformSlotPool,
  camHost: CameraUBHost,
  device: GPUDevice,
  tile: { level: number; x: number; y: number; rectangle: CesiumRectangle },
  tileKey: string,
  surfaceTile: CesiumGlobeSurfaceTile,
  tileProvider: CesiumGlobeTileProvider,
  frameState: CesiumFrameState,
  uniformState: CesiumUniformState,
  pipelineFastVersion: number,
  bindGroup3: GPUBindGroup,
  cloudShadowView: GPUTextureView | null,
  oceanNormalMapView: GPUTextureView | null,
  toroidalClipmapView: GPUTextureView | null,
  hasTileBuffer: boolean,
): TileDrawDescriptor[] | null {
  if (!frameSnap.canUseFastPath) {
    return null;
  }
  const entry = cache.get(surfaceTile);
  if (!entry) {
    return null;
  }
  const mesh = surfaceTile.renderedMesh;
  const vecData = surfaceTile.vectorData as { show?: boolean } | undefined;
  if (
    !mesh ||
    !hasTileBuffer ||
    entry.tileKey !== tileKey ||
    entry.mesh !== mesh ||
    entry.pipelineFastVersion !== pipelineFastVersion ||
    entry.slotPoolGeneration !== slotPool.generation ||
    entry.bindGroup3 !== bindGroup3 ||
    entry.cloudShadowView !== cloudShadowView ||
    entry.oceanNormalMapView !== oceanNormalMapView ||
    entry.toroidalClipmapView !== toroidalClipmapView ||
    entry.waterMaskTexture !== surfaceTile.waterMaskTexture ||
    entry.vectorData !== surfaceTile.vectorData ||
    entry.vectorShow !== (vecData?.show === true)
  ) {
    return null;
  }
  const wm = surfaceTile.waterMaskTranslationAndScale;
  if (
    (wm?.x ?? 0) !== entry.wmX ||
    (wm?.y ?? 0) !== entry.wmY ||
    (wm?.z ?? 0) !== entry.wmZ ||
    (wm?.w ?? 0) !== entry.wmW
  ) {
    return null;
  }
  if (!slotPool.hasInitializedSlot(entry.slotKey)) {
    return null;
  }
  if (!imageryLayersMatchEntry(surfaceTile, entry)) {
    return null;
  }
  // If frame-level tile scalars changed (e.g. fog, lightingFade, tide bucket),
  // fall back to full TileUB pack once and refresh the entry.
  if (
    entry.tileStaticSignatureVersion !== frameSnap.tileStaticSignatureVersion
  ) {
    return null;
  }

  // Update camera slot: 1-float patch when camera is static; fast CameraUB repack when moving.
  if (entry.cameraSignatureVersion === frameSnap.cameraSignatureVersion) {
    slotPool.patchCameraSlotFloat(
      entry.slotKey,
      OCEAN_WAVE_SECONDS_OFFSET,
      entry.hasOceanClock ? frameSnap.oceanWaveSeconds : 0.0,
    );
  } else {
    createCameraUniformBuffer(
      camHost,
      device,
      uniformState,
      surfaceTile,
      tileProvider,
      mesh,
      frameState,
      tile,
      entry.slotKey,
    );
    entry.cameraSignatureVersion = frameSnap.cameraSignatureVersion;
  }

  // Patch animated ocean wave time (1 single float = 4 bytes) in TileUniforms.
  slotPool.patchTileSlotFloat(
    entry.slotKey,
    TIME_OFFSET,
    entry.hasOceanTime ? frameSnap.waveTime : 0.0,
  );
  return entry.commands;
}

/**
 * Records a freshly built single-pass opaque 3D tile command into the fast cache.
 */
export function recordGlobeTileFastEntry(
  frameSnap: GlobeTileFastFrameState,
  cache: WeakMap<object, CachedGlobeTileFastEntry>,
  slotPool: WebGPUGlobeTileUniformSlotPool | null | undefined,
  tileKey: string,
  surfaceTile: CesiumGlobeSurfaceTile,
  readyLayers: CesiumTileImagery[],
  pipelineFastVersion: number,
  bindGroup3: GPUBindGroup,
  cloudShadowView: GPUTextureView | null,
  oceanNormalMapView: GPUTextureView | null,
  toroidalClipmapView: GPUTextureView | null,
  commands: TileDrawDescriptor[],
): void {
  if (
    !frameSnap.canUseFastPath ||
    !slotPool ||
    commands.length !== 1 ||
    !surfaceTile.renderedMesh
  ) {
    return;
  }
  const slotKey = `${tileKey}:p0`;
  if (!slotPool.hasInitializedSlot(slotKey)) {
    return;
  }
  const count = readyLayers.length;
  const imageryRefs = new Array<unknown>(count);
  const imageryTextures = new Array<unknown>(count);
  const imageryProps = new Array<number>(count * 9);
  for (let i = 0; i < count; i++) {
    const ti = readyLayers[i];
    const ready = ti.readyImagery;
    const layer = ready?.imageryLayer as unknown as
      Record<string, unknown> | undefined;
    if (
      !ready ||
      !layer ||
      layer.show === false ||
      typeof layer.alpha === "function" ||
      typeof layer.brightness === "function" ||
      typeof layer.contrast === "function" ||
      typeof layer.saturation === "function" ||
      typeof layer.hue === "function" ||
      typeof layer.gamma === "function" ||
      typeof layer.dayAlpha === "function" ||
      typeof layer.nightAlpha === "function"
    ) {
      return;
    }
    imageryRefs[i] = ready;
    const readyAny = ready as unknown as Record<string, unknown>;
    imageryTextures[i] = ti.useWebMercatorT
      ? (readyAny._webgpuMercatorTexture ??
        readyAny._webgpuReprojectedTexture ??
        readyAny.image ??
        null)
      : (readyAny._webgpuReprojectedTexture ?? readyAny.image ?? null);
    const base = i * 9;
    imageryProps[base] = readNum(layer.alpha, 1);
    imageryProps[base + 1] = readNum(layer.brightness, 1);
    imageryProps[base + 2] = readNum(layer.contrast, 1);
    imageryProps[base + 3] = readNum(layer.saturation, 1);
    imageryProps[base + 4] = readNum(layer.hue, 0);
    imageryProps[base + 5] = readNum(layer.gamma, 1);
    imageryProps[base + 6] = readNum(layer.dayAlpha, 1);
    imageryProps[base + 7] = readNum(layer.nightAlpha, 1);
    imageryProps[base + 8] = ti.useWebMercatorT ? 1 : 0;
  }
  const hasWaterTex = surfaceTile.waterMaskTexture !== undefined;
  const showReflective =
    frameSnap.hasWaterMaskProvider && hasWaterTex && frameSnap.showWaterEffect;
  const hasOceanClock =
    showReflective ||
    frameSnap.enhancedOcean ||
    frameSnap.oceanCelestialReflection;
  const wm = surfaceTile.waterMaskTranslationAndScale;
  const vecData = surfaceTile.vectorData as { show?: boolean } | undefined;
  cache.set(surfaceTile, {
    tileKey,
    slotKey,
    mesh: surfaceTile.renderedMesh,
    pipelineFastVersion,
    slotPoolGeneration: slotPool.generation,
    bindGroup3,
    cloudShadowView,
    oceanNormalMapView,
    toroidalClipmapView,
    waterMaskTexture: surfaceTile.waterMaskTexture,
    wmX: wm?.x ?? 0,
    wmY: wm?.y ?? 0,
    wmZ: wm?.z ?? 0,
    wmW: wm?.w ?? 0,
    vectorData: surfaceTile.vectorData,
    vectorShow: vecData?.show === true,
    imageryCount: count,
    imageryRefs,
    imageryTextures,
    imageryProps,
    hasOceanClock,
    hasOceanTime: hasOceanClock,
    cameraSignatureVersion: frameSnap.cameraSignatureVersion,
    tileStaticSignatureVersion: frameSnap.tileStaticSignatureVersion,
    commands,
  });
}

/**
 * The renderer state the once-a-frame reuse below reads and writes. Every
 * member is read only while the uniform slot pool serves the frame.
 */
export interface GlobeTileFrameReuseHost extends CameraUBHost {
  readonly _tileUniformSlotPool: WebGPUGlobeTileUniformSlotPool | null;
  readonly _cloudShadowView: GPUTextureView | null;
  readonly _oceanNormalMapView: GPUTextureView | null;
  readonly _toroidalClipmapView: GPUTextureView | null;
  readonly _tileBufferCache: { has(key: string): boolean };
  readonly _pipelineFastVersion: number;
  readonly _oceanTier: { readonly deficit: number };
  _getOrCreateFrameEffectsBindGroup(
    device: GPUDevice,
    frameState: CesiumFrameState,
    tileProvider: CesiumGlobeTileProvider,
    uniformState: CesiumUniformState,
  ): GPUBindGroup;
}

/**
 * What one globe renderer remembers between the tiles of a frame: the key of
 * the frame context it last prepared, the effects bind group it last shared,
 * and the fast path's frame snapshot and per-tile cache.
 */
export interface GlobeTileFrameReuse {
  fastFrame: GlobeTileFastFrameState;
  fastCache: WeakMap<object, CachedGlobeTileFastEntry>;
  slotPool: WebGPUGlobeTileUniformSlotPool | null;
  eligible: boolean;
  counters: WebGPUGlobeLogicalCounters | null;
  frameNumber: number;
  context: unknown;
  isPick: boolean;
  enhancedOcean: unknown;
  toroidal: unknown;
  preparedFrameNumber: number;
  preparedContext: unknown;
  preparedTileProvider: unknown;
  preparedIsPick: boolean;
  preparedEnhancedOcean: unknown;
  preparedToroidal: unknown;
  effectsBindGroup: GPUBindGroup | null;
  effectsFrameNumber: number;
  effectsContext: unknown;
  effectsTileProvider: unknown;
  effectsIsPick: boolean;
  effectsCloudShadowView: GPUTextureView | null;
}

export function createGlobeTileFrameReuse(): GlobeTileFrameReuse {
  return {
    fastFrame: createGlobeTileFastFrameState(),
    fastCache: new WeakMap(),
    slotPool: null,
    eligible: false,
    counters: null,
    frameNumber: -1,
    context: null,
    isPick: false,
    enhancedOcean: false,
    toroidal: null,
    preparedFrameNumber: -1,
    preparedContext: null,
    preparedTileProvider: null,
    preparedIsPick: false,
    preparedEnhancedOcean: false,
    preparedToroidal: null,
    effectsBindGroup: null,
    effectsFrameNumber: -1,
    effectsContext: null,
    effectsTileProvider: null,
    effectsIsPick: false,
    effectsCloudShadowView: null,
  };
}

/**
 * Keys this tile's call and reports whether the frame context prepared for an
 * earlier tile of the same frame serves it. Reuse needs a positive frame
 * number. Logical counters only observe: a counted frame takes the same
 * reuse and fast-path decisions as an uncounted one, and the caller counts
 * a reuse only where it skips the preparation.
 */
export function canReuseGlobeTileFramePrep(
  reuse: GlobeTileFrameReuse,
  frameState: CesiumFrameState,
  tileProvider: CesiumGlobeTileProvider,
  logicalCounters: WebGPUGlobeLogicalCounters | null,
): boolean {
  const frameNumber =
    (frameState as unknown as { frameNumber?: number }).frameNumber ?? -1;
  reuse.frameNumber = frameNumber;
  reuse.eligible = frameNumber > 0;
  reuse.counters = logicalCounters;
  reuse.context = frameState.context;
  reuse.isPick = frameState.passes?.pick === true;
  reuse.enhancedOcean = tileProvider.enableEnhancedOcean ?? false;
  reuse.toroidal = tileProvider.toroidalHydroClipmap ?? null;
  return (
    reuse.eligible &&
    reuse.preparedFrameNumber === frameNumber &&
    reuse.preparedContext === reuse.context &&
    reuse.preparedTileProvider === tileProvider &&
    reuse.preparedIsPick === reuse.isPick &&
    reuse.preparedEnhancedOcean === reuse.enhancedOcean &&
    reuse.preparedToroidal === reuse.toroidal
  );
}

/** Records the key of the frame context just prepared, when reuse may serve it. */
export function rememberGlobeTileFramePrep(
  reuse: GlobeTileFrameReuse,
  tileProvider: CesiumGlobeTileProvider,
): void {
  if (!reuse.eligible) {
    return;
  }
  reuse.preparedFrameNumber = reuse.frameNumber;
  reuse.preparedContext = reuse.context;
  reuse.preparedTileProvider = tileProvider;
  reuse.preparedIsPick = reuse.isPick;
  reuse.preparedEnhancedOcean = reuse.enhancedOcean;
  reuse.preparedToroidal = reuse.toroidal;
}

/**
 * One effects bind group for all tiles of a frame: the one shared earlier in
 * the frame while its key holds, else a new one from the renderer, which is
 * kept for the frame's later tiles.
 */
export function resolveSharedGlobeFrameEffects(
  reuse: GlobeTileFrameReuse,
  host: GlobeTileFrameReuseHost,
  device: GPUDevice,
  frameState: CesiumFrameState,
  tileProvider: CesiumGlobeTileProvider,
  uniformState: CesiumUniformState,
): GPUBindGroup {
  if (
    reuse.eligible &&
    reuse.effectsBindGroup !== null &&
    reuse.effectsFrameNumber === reuse.frameNumber &&
    reuse.effectsContext === frameState.context &&
    reuse.effectsTileProvider === tileProvider &&
    reuse.effectsIsPick === reuse.isPick &&
    reuse.effectsCloudShadowView === host._cloudShadowView
  ) {
    return reuse.effectsBindGroup;
  }
  const bindGroup = host._getOrCreateFrameEffectsBindGroup(
    device,
    frameState,
    tileProvider,
    uniformState,
  );
  if (reuse.eligible) {
    reuse.effectsBindGroup = bindGroup;
    reuse.effectsFrameNumber = reuse.frameNumber;
    reuse.effectsContext = frameState.context;
    reuse.effectsTileProvider = tileProvider;
    reuse.effectsIsPick = reuse.isPick;
    reuse.effectsCloudShadowView = host._cloudShadowView;
  }
  return bindGroup;
}

/**
 * The tile's cached commands with their dynamic uniforms patched, or null when
 * the fast path cannot serve it and the full command builder must run.
 */
export function tryGlobeTileFastCommands(
  reuse: GlobeTileFrameReuse,
  host: GlobeTileFrameReuseHost,
  device: GPUDevice,
  tile: { level: number; x: number; y: number; rectangle: CesiumRectangle },
  surfaceTile: CesiumGlobeSurfaceTile,
  tileProvider: CesiumGlobeTileProvider,
  frameState: CesiumFrameState,
  uniformState: CesiumUniformState,
  bindGroup3: GPUBindGroup,
): TileDrawDescriptor[] | null {
  const slotPool = host._tileUniformSlotPool;
  reuse.slotPool = slotPool;
  if (!reuse.eligible || slotPool === null) {
    return null;
  }
  updateGlobeTileFastFrameState(
    reuse.fastFrame,
    frameState,
    tileProvider,
    uniformState,
    host._cloudShadowView,
    true,
  );
  const tileKey = getTileKey(tile);
  const commands = tryReuseGlobeTileFastCommand(
    reuse.fastFrame,
    reuse.fastCache,
    slotPool,
    host,
    device,
    tile,
    tileKey,
    surfaceTile,
    tileProvider,
    frameState,
    uniformState,
    host._pipelineFastVersion,
    bindGroup3,
    host._cloudShadowView,
    host._oceanNormalMapView,
    host._toroidalClipmapView,
    host._tileBufferCache.has(tileKey),
  );
  const counters = reuse.counters;
  if (commands !== null && counters) {
    counters.fastPathTileHits = (counters.fastPathTileHits ?? 0) + 1;
  }
  return commands;
}

/**
 * Caches the commands the full builder just made for a single-pass tile that
 * drew the production pipeline with no deferral, debug view, wireframe,
 * translucency or ocean-tier deficit, so later frames can take the fast path.
 */
export function recordGlobeTileFastCommands(
  reuse: GlobeTileFrameReuse,
  host: GlobeTileFrameReuseHost,
  inputs: PreparedGlobeTileInputs,
  surfaceTile: CesiumGlobeSurfaceTile,
  bindGroup3: GPUBindGroup,
  commands: TileDrawDescriptor[],
  drewProductionOnly: boolean,
): void {
  if (
    !reuse.eligible ||
    reuse.slotPool === null ||
    inputs.passCount !== 1 ||
    !drewProductionOnly ||
    inputs.flags.debugWireframe ||
    inputs.flags.globeTranslucent ||
    host._oceanTier.deficit !== 0
  ) {
    return;
  }
  recordGlobeTileFastEntry(
    reuse.fastFrame,
    reuse.fastCache,
    reuse.slotPool,
    inputs.tileKey,
    surfaceTile,
    inputs.readyLayers,
    host._pipelineFastVersion,
    bindGroup3,
    host._cloudShadowView,
    host._oceanNormalMapView,
    host._toroidalClipmapView,
    commands,
  );
}
