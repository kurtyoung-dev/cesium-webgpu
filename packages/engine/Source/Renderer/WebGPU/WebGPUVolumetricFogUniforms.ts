/**
 * Volumetric-fog uniform packing, resource telemetry state, and 3-pass compute
 * dispatch extracted from `WebGPUVolumetricFogRenderer.ts` to keep every WebGPU
 * module under 1,000 lines.
 *
 * @module WebGPUVolumetricFogUniforms
 */

/// <reference types="@webgpu/types" />
import {
  CLOUD_AIR_LIGHT_OFFSET,
  readPublishedAtmosphereParams,
} from "./WebGPUCloudAirLight.js";
import { isHeavyCloudComputeFrame } from "./WebGPUFastClockBudget.js";
import { stageFrameBufferWrite } from "./WebGPUFrameUploadRing.js";

import { Matrix4 } from "@cesium/core";
import { isDeviceReverseZ } from "./WebGPUDepthConfig.js";
import {
  GROUND_FOG_BAND_HEIGHT,
  GROUND_FOG_PEAK_EXTINCTION,
  groundFogReferenceAltitude,
} from "./WebGPUGroundFogBand.js";
import {
  CLOUD_SHADOW_WGS84_A,
  CLOUD_SHADOW_WGS84_B,
  type CloudShadowFrame,
  writeCloudShadowViewProjectionRelativeToEye,
} from "./WebGPUCloudShadowFrame.js";
import {
  FOG_TEMPORAL_BLEND_ALPHA,
  getOrCreateFogCompositeBindGroup,
  getOrCreateFogTemporalResolveBindGroup,
  type GroundFogDiagnostics,
  type VolumetricFogResources,
} from "./WebGPUVolumetricFogBindGroups.js";

const _scratchVP = new Matrix4();
const _scratchInvVP = new Matrix4();
const _scratchReprojection = new Matrix4();

// Test the old screen coordinates of the new frustum corners. A turn in
// place, roll, zoom or off-center shift moves fog even at zero translation.
function fogViewMatches(
  history: Matrix4,
  inverse: Matrix4,
  width: number,
  height: number,
): boolean {
  const m = Matrix4.multiply(history, inverse, _scratchReprojection);
  for (let y = -1; y <= 1; y += 2) {
    for (let x = -1; x <= 1; x += 2) {
      const w = m[3] * x + m[7] * y + m[11] * 0.5 + m[15];
      if (!(w > 0.0)) {
        return false;
      }
      const dx = (m[0] * x + m[4] * y + m[8] * 0.5 + m[12]) / w - x;
      const dy = (m[1] * x + m[5] * y + m[9] * 0.5 + m[13]) / w - y;
      // NDC spans two units. Limit reuse to half a fog texel.
      if (!(dx * dx * width * width + dy * dy * height * height <= 1.0)) {
        return false;
      }
    }
  }
  return true;
}

export const VOLUMETRIC_FOG_SLEEP_HEIGHT_M = 85000.0;
export const VOLUMETRIC_FOG_WAKE_HEIGHT_M = 65000.0;

export interface VolumetricFogUpdateState {
  groundFogDiagnostics: GroundFogDiagnostics;
  temporalFrameIndex: number;
  temporalResolvedThisFrame: boolean;
  sleeping: boolean;
  prevCameraWC?: { x: number; y: number; z: number } | null;
  lastFroxelComputeFrame?: number;
  historyVP?: Matrix4;
  historySkyRevision?: number;
  historyShadowKey?: string;
  historyManagedClouds?: boolean;
  historyWindEast?: number;
  historyWindNorth?: number;
}

/**
 * Evaluates volumetric-fog orbital sleep hysteresis (`> 85 km` sleep, `< 65 km`
 * wake) without disturbing the inscribed-sphere ground-fog altitude datum.
 */
export function resolveVolumetricFogSleepState(
  camera: CesiumFrameState["camera"] | undefined,
  scene: CesiumScene | undefined,
  currentlySleeping: boolean,
): boolean {
  const cartoH = camera?.positionCartographic?.height;
  let heightM: number | null = null;
  if (typeof cartoH === "number" && Number.isFinite(cartoH)) {
    heightM = cartoH;
  } else if (camera?.positionWC) {
    const pos = camera.positionWC;
    const cMag = Math.hypot(pos.x, pos.y, pos.z);
    if (cMag > 1.0) {
      const radii = (
        scene?.globe?._ellipsoid as { radii?: CesiumCartesian3 } | undefined
      )?.radii;
      const maxR = radii ? Math.max(radii.x, radii.y, radii.z) : 6378137.0;
      heightM = cMag - maxR;
    }
  }
  if (heightM === null) {
    return currentlySleeping;
  }
  if (currentlySleeping) {
    return heightM >= VOLUMETRIC_FOG_WAKE_HEIGHT_M;
  }
  return heightM > VOLUMETRIC_FOG_SLEEP_HEIGHT_M;
}

/**
 * Packs per-frame fog / ground-fog / IBL-ambient / hi-fi cloud shadow uniforms
 * and encodes the density, scattering, integrate, and optional temporal passes.
 */
export function packAndDispatchVolumetricFogUpdate(
  context: CesiumGraphicsContext,
  frameState: CesiumFrameState,
  scene: CesiumScene,
  r: VolumetricFogResources,
  ensureTemporalHistoryFn: (res: VolumetricFogResources) => boolean,
  state: VolumetricFogUpdateState,
): void {
  const device: GPUDevice = context.device;
  const ac = frameState.atmosphericConditions;
  const vf = ac && ac.volumetricFog ? ac.volumetricFog : undefined;
  const groundFog =
    ac && ac.effects && ac.effects.groundFog ? ac.effects.groundFog : undefined;
  const groundFogActive = groundFog?.enabled === true;
  const fogMasterOn = vf?.enabled === true;

  r.paramsU32[0] = r.width;
  r.paramsU32[1] = r.height;
  r.paramsU32[2] = r.depth;
  r.paramsU32[3] = 0;

  const cameraNear = frameState.camera?.frustum?.near ?? 1.0;
  r.paramsData[4] = cameraNear;
  const froxelMaxDistance = vf?.maxDistance ?? 50000;
  r.paramsData[5] = froxelMaxDistance;
  r.paramsData[6] = fogMasterOn ? (vf?.density ?? 1.0) : 0.0;
  r.paramsData[7] = vf?.falloff ?? 0.0001;

  const albedo = vf?.fogAlbedo ?? { r: 0.9, g: 0.92, b: 0.95 };
  r.paramsData[8] = albedo.r;
  r.paramsData[9] = albedo.g;
  r.paramsData[10] = albedo.b;
  r.paramsData[11] = vf?.fogAnisotropy ?? 0.3;

  const camera = frameState.camera;
  // Density and history both unproject two points and subtract them. Keep
  // both points relative to the eye before truncating either to f32.
  const viewVP = _scratchVP;
  const relative = context.uniformState?.viewProjectionRelativeToEye;
  if (relative) {
    for (let i = 0; i < 16; i++) {
      viewVP[i] = relative[i];
    }
  } else if (camera && context.uniformState?.inverseViewProjection) {
    // Some contexts expose only the combined inverse. Recover the view
    // origin from its matching view, then fold it into the clip transform.
    const eye = Matrix4.inverseTransformation(camera.viewMatrix, _scratchInvVP);
    Matrix4.inverse(context.uniformState.inverseViewProjection, viewVP);
    for (let row = 0; row < 4; row++) {
      viewVP[12 + row] +=
        viewVP[row] * eye[12] +
        viewVP[4 + row] * eye[13] +
        viewVP[8 + row] * eye[14];
    }
  } else if (camera) {
    const projection =
      camera.frustum.getProjectionMatrix?.(context.clipSpaceConvention) ??
      camera.frustum.projectionMatrix;
    const view = _scratchInvVP;
    for (let i = 0; i < 16; i++) {
      view[i] = camera.viewMatrix[i];
    }
    view[12] = view[13] = view[14] = 0;
    Matrix4.multiply(projection, view, viewVP);
  } else {
    Matrix4.clone(Matrix4.IDENTITY, viewVP);
  }
  const invVP = Matrix4.inverse(viewVP, _scratchInvVP);
  // Map clip depth 1 to an interior point. Infinite-far projections have
  // w = 0 at that endpoint. Both ray probes keep the same x/y and order.
  for (let i = 8; i < 12; i++) {
    invVP[i] *= 0.5;
  }
  for (let i = 0; i < 16; i++) {
    r.paramsData[12 + i] = invVP[i];
  }

  const shadowMaps = frameState.shadowMaps;
  let activeShadowMap: CesiumShadowMap | null = null;
  if (Array.isArray(shadowMaps) && shadowMaps.length > 0) {
    activeShadowMap = shadowMaps[0] as CesiumShadowMap;
  }
  let sunShadowMatrix: ArrayLike<number> | null = null;
  let realShadowView: GPUTextureView | null = null;
  if (activeShadowMap?._shadowMapMatrix) {
    sunShadowMatrix = activeShadowMap._shadowMapMatrix;
    const shadowCache = activeShadowMap._webgpuCache;
    if (shadowCache?.depthTextureView) {
      realShadowView = shadowCache.depthTextureView;
    }
  }
  if (sunShadowMatrix) {
    for (let i = 0; i < 16; i++) {
      r.paramsData[28 + i] = sunShadowMatrix[i];
    }
  } else {
    for (let i = 0; i < 16; i++) {
      r.paramsData[28 + i] = i % 5 === 0 ? 1.0 : 0.0;
    }
  }

  const camPos = camera?.positionWC;
  const cx = camPos?.x ?? 0;
  const cy = camPos?.y ?? 0;
  const cz = camPos?.z ?? 0;
  r.paramsData[44] = cx;
  r.paramsData[45] = cy;
  r.paramsData[46] = cz;
  const globeEllipsoid = scene?.globe?._ellipsoid as
    { radii: CesiumCartesian3 } | undefined;
  const innerRadius = globeEllipsoid
    ? Math.min(
        globeEllipsoid.radii.x,
        globeEllipsoid.radii.y,
        globeEllipsoid.radii.z,
      )
    : 6356752;
  r.paramsData[47] = innerRadius;

  const cMag = Math.sqrt(cx * cx + cy * cy + cz * cz);
  const cameraAltitude = cMag - innerRadius;
  const invMag = cMag > 0 ? 1.0 / cMag : 0.0;
  const upX = cx * invMag;
  const upY = cy * invMag;
  const upZ = cz * invMag;
  r.paramsData[64] = upX;
  r.paramsData[65] = upY;
  r.paramsData[66] = upZ;
  r.paramsData[67] = cameraAltitude;
  r.paramsData[68] = cMag > 0 ? 1.0 / (2.0 * cMag) : 0.0;

  r.paramsData[69] = 0.0;
  let groundFogTerrainHeight = 0.0;
  if (groundFogActive && cMag > 0) {
    const globeWithHeight = scene?.globe as
      | {
          getHeight?: (cartographic: {
            longitude: number;
            latitude: number;
            height: number;
          }) => number | undefined;
        }
      | undefined;
    const cartographic = camera?.positionCartographic;
    const terrainHeight =
      cartographic && globeWithHeight?.getHeight
        ? (globeWithHeight.getHeight(cartographic) ?? 0.0)
        : 0.0;
    groundFogTerrainHeight = terrainHeight;
    const radii = globeEllipsoid?.radii;
    r.paramsData[69] = groundFogReferenceAltitude(
      upX,
      upY,
      upZ,
      radii?.x ?? 6378137,
      radii?.y ?? 6378137,
      radii?.z ?? 6356752,
      innerRadius,
      terrainHeight,
    );
  }

  r.paramsData[70] = 0.0;
  const surfaceRelativeAltitude = vf?.surfaceRelativeAltitude === true;
  if (surfaceRelativeAltitude && cMag > 0) {
    const radii = globeEllipsoid?.radii;
    r.paramsData[70] = groundFogReferenceAltitude(
      upX,
      upY,
      upZ,
      radii?.x ?? 6378137,
      radii?.y ?? 6378137,
      radii?.z ?? 6356752,
      innerRadius,
      0.0,
    );
  }
  // The cloud march uses WGS84 axes. Other globe figures retain the fog
  // proxy's inscribed sphere, including when the shortest axis is y.
  const cloudShellRadii =
    globeEllipsoid?.radii ??
    (scene?.globe && (scene.globe.ellipsoid?.radii ?? scene.ellipsoid?.radii));
  const customCloudRadius =
    cloudShellRadii &&
    (cloudShellRadii.x !== CLOUD_SHADOW_WGS84_A ||
      cloudShellRadii.y !== CLOUD_SHADOW_WGS84_A ||
      cloudShellRadii.z !== CLOUD_SHADOW_WGS84_B)
      ? globeEllipsoid
        ? innerRadius
        : Math.min(cloudShellRadii.x, cloudShellRadii.y, cloudShellRadii.z)
      : undefined;
  r.paramsData[71] = customCloudRadius ?? CLOUD_SHADOW_WGS84_B;

  const sunDir = frameState.sunDirectionWC;
  r.paramsData[48] = sunDir?.x ?? 0;
  r.paramsData[49] = sunDir?.y ?? 0;
  r.paramsData[50] = sunDir?.z ?? 1;
  r.paramsData[51] = 1.0;

  const moonDir = frameState.moonDirectionWC;
  r.paramsData[52] = moonDir?.x ?? 0;
  r.paramsData[53] = moonDir?.y ?? 0;
  r.paramsData[54] = moonDir?.z ?? 1;
  const moonPhase = frameState.moonPhaseFraction ?? 1.0;
  const moonIntensity = ac?.lighting?.moonIntensity ?? 0.05;
  r.paramsData[55] = moonPhase * moonIntensity;

  const occlusionEnabled = vf?.enableScatteringOcclusion === true;
  r.paramsData[56] = occlusionEnabled ? 1.0 : 0.0;
  const ambientStrengthValue = groundFogActive
    ? Math.max(vf?.ambientStrength ?? 0, 0.7)
    : (vf?.ambientStrength ?? 0.05);
  r.paramsData[57] = ambientStrengthValue;
  r.paramsData[58] = realShadowView ? 1.0 : 0.0;
  r.paramsData[59] = activeShadowMap?.darkness ?? 0.3;

  const varyingRaw = ac?.varyingAtmosphereDensity;
  const varying = typeof varyingRaw === "object" ? varyingRaw : undefined;
  const varyingEnabled = varying?.enabled === true;
  r.paramsData[60] = varyingEnabled ? 1.0 : 0.0;
  r.paramsData[61] = varying?.noiseScale ?? 5000;
  r.paramsData[62] = varying?.noiseStrength ?? 0.3;
  const reverseZActive =
    (context as unknown as { _reverseZ?: boolean })._reverseZ === true ||
    isDeviceReverseZ(device) === true;
  r.paramsData[63] = reverseZActive ? 1.0 : 0.0;

  const volColl = (
    scene as unknown as {
      globe?: {
        defaultCloudCollection?: {
          show?: boolean;
          renderMode?: number;
          volumetric?: {
            enabled?: boolean;
            cloudCoverage?: number;
            cloudDensity?: number;
            cloudLayerBottom?: number;
            cloudLayerTop?: number;
          };
        };
      };
    }
  ).globe?.defaultCloudCollection;
  // Treat a hidden collection as absent for all managed fog inputs,
  // including the layer bounds and density used by the fallback.
  const vol = volColl?.show === false ? undefined : volColl?.volumetric;
  const cloudsEnabled =
    volColl?.renderMode === 1 &&
    vol?.enabled === true &&
    (vol?.cloudCoverage ?? 0) > 0;
  const cloudShadowEnable = cloudsEnabled ? 1.0 : 0.0;
  r.paramsData[72] = cloudShadowEnable;
  r.paramsData[73] = vol?.cloudLayerBottom ?? 1500;
  r.paramsData[74] = vol?.cloudLayerTop ?? 4000;
  r.paramsData[75] = vol?.cloudCoverage ?? 0.5;

  // An absent scalar motion sample leaves the enabled proxy stationary.
  const wind = context._cloudCache?.scalarWind;
  const currentWind =
    wind?.frame !== undefined && wind.frame === frameState.frameNumber;
  r.paramsData[76] = currentWind ? wind.east : 0;
  r.paramsData[77] = currentWind ? wind.north : 0;
  r.paramsData[78] = 0;
  r.paramsData[79] = 0;

  r.paramsData[80] = vol?.cloudDensity ?? 0.3;
  r.paramsData[81] = 0.04;
  r.paramsData[82] = 0.0003;
  // Opt-in in-cloud / storm camera immersion vapor strength (0.0 when cloudGodRays is off).
  const cloudGodRaysRequested = vf?.cloudGodRays === true;
  // Push froxelNear out to 180 m strictly when cloudGodRaysRequested
  // (without groundFog) so all 96 log-Z slices resolve 180 m..36 km shafts instead
  // of wasting 50% of depth slices in the first 190 m. Synchronized identically
  // across paramsData[4], temporalUniformData[40], and compositeUniformData[24].
  const froxelNear =
    cloudGodRaysRequested && !groundFogActive
      ? Math.min(
          Math.max(cameraNear, 180.0),
          Math.max(froxelMaxDistance * 0.25, cameraNear),
        )
      : cameraNear;
  r.paramsData[4] = froxelNear;
  let cameraCloudVapor = 0.0;
  if (cloudGodRaysRequested && cloudsEnabled) {
    const camHeight = camera?.positionCartographic?.height ?? cameraAltitude;
    const cBot = vol?.cloudLayerBottom ?? 1500;
    const cTop = vol?.cloudLayerTop ?? 4000;
    if (camHeight >= cBot - 150 && camHeight <= cTop + 150) {
      const inBand = Math.min(
        (camHeight - (cBot - 150)) / 350.0,
        (cTop + 150 - camHeight) / 350.0,
      );
      cameraCloudVapor = Math.max(
        0.0,
        Math.min(1.0, inBand * (vol?.cloudCoverage ?? 0.5) * 1.15),
      );
    }
  }
  r.paramsData[83] = cameraCloudVapor;

  const groundFogIntensity =
    typeof groundFog?.intensity === "number" ? groundFog.intensity : 0.0;
  r.paramsData[84] = groundFogActive ? 1.0 : 0.0;
  r.paramsData[85] = groundFogIntensity;
  r.paramsData[86] = GROUND_FOG_BAND_HEIGHT;
  r.paramsData[87] = GROUND_FOG_PEAK_EXTINCTION;

  const diagnostics = state.groundFogDiagnostics;
  diagnostics.active = groundFogActive === true;
  diagnostics.intensity = groundFogIntensity;
  diagnostics.bandHeight = GROUND_FOG_BAND_HEIGHT;
  diagnostics.peakDensity = GROUND_FOG_PEAK_EXTINCTION;
  diagnostics.referenceAltitude = r.paramsData[69];
  diagnostics.terrainHeight = groundFogTerrainHeight;
  diagnostics.cameraAltitude = cameraAltitude;
  diagnostics.ambientStrength = ambientStrengthValue;
  diagnostics.albedo.r = albedo.r;
  diagnostics.albedo.g = albedo.g;
  diagnostics.albedo.b = albedo.b;
  diagnostics.anisotropy = r.paramsData[11];
  diagnostics.surfaceRelativeAltitude = surfaceRelativeAltitude;
  diagnostics.baseSurfaceAltitude = r.paramsData[70];

  const iblAmbientEnabled = vf?.iblAmbient === true;
  let realTransmittanceView: GPUTextureView | null = null;
  let skyView: GPUTextureView | undefined;
  let skyViewRevision: number | undefined;
  if (iblAmbientEnabled) {
    const perfMgr = (
      context as unknown as {
        performanceManager?: {
          getAtmosphereExtendedLUTViews?: () => {
            skyViewView: GPUTextureView;
            skyViewReady: boolean;
            skyViewRevision?: number;
          } | null;
          ensureAtmosphereLUTResources?: (d: GPUDevice) => {
            transmittanceView?: GPUTextureView;
          } | null;
        };
      }
    ).performanceManager;
    const views = perfMgr?.getAtmosphereExtendedLUTViews?.();
    if (views?.skyViewReady && cloudGodRaysRequested) {
      skyView = views.skyViewView;
      skyViewRevision = views.skyViewRevision;
    }
    if (perfMgr?.ensureAtmosphereLUTResources) {
      const res = perfMgr.ensureAtmosphereLUTResources(device);
      if (res?.transmittanceView) {
        realTransmittanceView = res.transmittanceView;
      }
    }
  }
  let realShBuffer: GPUBuffer | null = null;
  if (iblAmbientEnabled) {
    const envManager = (
      scene as unknown as {
        environmentMapManager?: { _webgpuSHBuffer?: GPUBuffer | null };
      }
    ).environmentMapManager;
    if (envManager?._webgpuSHBuffer) {
      realShBuffer = envManager._webgpuSHBuffer;
    }
  }
  const published = realTransmittanceView
    ? readPublishedAtmosphereParams(context)
    : undefined;
  const thickness = published ? published[1] - published[0] : 0;
  r.paramsData[88] = iblAmbientEnabled ? 1.0 : 0.0;
  r.paramsData[89] =
    Number.isFinite(thickness) && thickness > 0 ? thickness : 111000.0;
  r.paramsData[90] = ambientStrengthValue;

  const temporalEnabled = vf?.temporal === true;
  r.paramsData[92] = temporalEnabled ? 1.0 : 0.0;
  r.paramsData[93] = state.temporalFrameIndex % 64;
  // Opt-in lean resolve: the integrate pass skips slices of negligible optical
  // depth and the temporal resolve clamps against six neighbours instead of
  // twenty-six. Off, both lanes are zero and every slice and neighbour is read.
  const leanTemporalResolve =
    (vf as { leanTemporalResolve?: boolean } | undefined)
      ?.leanTemporalResolve === true;
  r.paramsData[94] = leanTemporalResolve ? 1.0 : 0.0;
  r.paramsData[95] = 0.0;

  const cloudCacheForFog = (
    frameState.context as unknown as {
      _cloudCache?: {
        linearHdrActive?: boolean;
        uniformData?: Float32Array;
        shadowActive?: boolean;
        shadowView?: GPUTextureView | null;
        shadowAbsorption?: number;
        shadowStrength?: number;
        shadowFrame?: CloudShadowFrame;
        weatherDispatchedFrame?: number;
        shadowRenderedFrame?: number;
        shadowLastRenderKey?: string;
        shadowSize?: number;
      };
    }
  )?._cloudCache;
  const cloudShadowHiFiOn =
    vf?.cloudShadowHiFi === true &&
    cloudCacheForFog?.shadowActive === true &&
    !!cloudCacheForFog.shadowView &&
    cloudCacheForFog.shadowFrame?.valid === true;
  const directionalSky = cloudShadowHiFiOn ? skyView : undefined;
  const skyMode = directionalSky
    ? cloudCacheForFog?.linearHdrActive
      ? 2
      : 1
    : 0;
  const boundSky = directionalSky ?? r.iblTransmittancePlaceholderView;
  // The cloud frame already resolved the baked Sun, light switch and
  // eclipse. A missing bake must keep the original unit-light fallback.
  const airLight = directionalSky ? cloudCacheForFog?.uniformData : undefined;
  const flux =
    airLight?.[CLOUD_AIR_LIGHT_OFFSET + 13] === 1
      ? airLight[CLOUD_AIR_LIGHT_OFFSET + 12]
      : -1;
  const beamIntensity = Number.isFinite(flux) && flux >= 0 ? flux : -1;
  // A new sky or shadow can be written into the same texture view.
  // Cascades update separately. Fog samples the single sun-view map.
  const skyRevision = directionalSky ? skyViewRevision : undefined;
  const shadowKey = cloudShadowHiFiOn
    ? cloudCacheForFog?.shadowLastRenderKey
    : undefined;
  const shadowChanged = state.historyShadowKey !== shadowKey;
  const desiredBeerShadowView = cloudShadowHiFiOn
    ? cloudCacheForFog!.shadowView!
    : r.beerShadowPlaceholderView;
  const shadowReplaced =
    r.scatteringBoundBeerShadowView !== desiredBeerShadowView;
  // Refresh small shadow movements without throwing away the jitter history.
  // A seek larger than a shadow texel invalidates the old illumination.
  const shadowSize = cloudCacheForFog?.shadowSize ?? 0;
  const shadowTexel =
    shadowSize > 0
      ? (2 * (cloudCacheForFog?.shadowFrame?.halfExtent ?? 0)) / shadowSize
      : Infinity;
  const windShift =
    currentWind &&
    shadowChanged &&
    state.historyWindEast !== undefined &&
    state.historyWindNorth !== undefined
      ? Math.hypot(
          wind.east - state.historyWindEast,
          wind.north - state.historyWindNorth,
        )
      : 0;
  const fogNowMs =
    typeof performance !== "undefined" ? performance.now() : Date.now();
  const windShiftThrottle = state as { lastWindInvalidateMs?: number };
  const windShiftInvalidated =
    windShift > shadowTexel &&
    (windShiftThrottle.lastWindInvalidateMs === undefined ||
      fogNowMs - windShiftThrottle.lastWindInvalidateMs >= 50.0);
  if (windShiftInvalidated) {
    windShiftThrottle.lastWindInvalidateMs = fogNowMs;
  }
  // A previous dispatch can contain fallback shadows or immersion vapor
  // even when neither frame has a high fidelity shadow texture.
  const sameLighting =
    state.historyManagedClouds === cloudsEnabled &&
    r.integrateBoundSkyView === boundSky &&
    r.paramsData[91] === skyMode &&
    state.historySkyRevision === skyRevision &&
    r.paramsData[123] === beamIntensity &&
    !shadowReplaced &&
    !windShiftInvalidated;
  r.paramsData[91] = skyMode;

  // A history sample and its view belong to the same fog dispatch. The
  // scene may have presented several intermediate frames since that write.
  const prevCamFog = state.prevCameraWC;
  const fnNum = frameState.frameNumber;
  const hasFrameNum = typeof fnNum === "number";
  const age =
    hasFrameNum && state.lastFroxelComputeFrame !== undefined
      ? fnNum - state.lastFroxelComputeFrame
      : Infinity;
  const heavy = isHeavyCloudComputeFrame(context, fnNum);
  const busy =
    cloudCacheForFog?.weatherDispatchedFrame === fnNum ||
    cloudCacheForFog?.shadowRenderedFrame === fnNum;
  const paced = cloudGodRaysRequested && age < (busy ? 6 : 4);
  const historyValid =
    temporalEnabled &&
    sameLighting &&
    r.temporalHistoryAllocated &&
    !r.temporalFirstFrame &&
    state.historyVP !== undefined &&
    r.temporalUniformData[40] === r.paramsData[4] &&
    r.temporalUniformData[41] === r.paramsData[5] &&
    r.temporalUniformData[39] === r.paramsData[63];
  if (
    historyValid &&
    !shadowChanged &&
    state.historyVP &&
    prevCamFog &&
    age >= 0 &&
    age < 6 &&
    (heavy || paced) &&
    Math.hypot(cx - prevCamFog.x, cy - prevCamFog.y, cz - prevCamFog.z) <
      (heavy ? 120.0 : 50.0) &&
    fogViewMatches(state.historyVP, invVP, r.width, r.height)
  ) {
    state.temporalResolvedThisFrame = true;
    return;
  }
  r.paramsData[96] = cloudShadowHiFiOn ? 1.0 : 0.0;
  r.paramsData[97] = cloudCacheForFog?.shadowAbsorption ?? 0.04;
  r.paramsData[98] = cloudCacheForFog?.shadowStrength ?? 1.0;
  r.paramsData[99] = cloudShadowHiFiOn && cloudGodRaysRequested ? 1.0 : 0.0;
  if (cloudShadowHiFiOn && cloudCacheForFog?.shadowFrame) {
    writeCloudShadowViewProjectionRelativeToEye(
      r.paramsData,
      100,
      cloudCacheForFog.shadowFrame,
      cx,
      cy,
      cz,
    );
  } else {
    for (let i = 0; i < 16; i++) {
      r.paramsData[100 + i] = i % 5 === 0 ? 1.0 : 0.0;
    }
  }
  const multiScatterEnabled = vf?.multiScatter === true;
  const rawOctaves =
    typeof vf?.msOctaves === "number" ? Math.round(vf.msOctaves) : 1;
  const msOctaves = Math.max(1, Math.min(8, rawOctaves));
  r.paramsData[116] = multiScatterEnabled ? 1.0 : 0.0;
  r.paramsData[117] = msOctaves;
  r.paramsData[118] = 0.5;
  r.paramsData[119] = 0.5;
  r.paramsData[120] = 0.5;
  r.paramsData[121] = 2.0;
  const msGroundPeak = groundFogActive
    ? GROUND_FOG_PEAK_EXTINCTION * groundFogIntensity
    : 0.0;
  const msBaseDensity = Math.max(
    fogMasterOn ? (vf?.density ?? 1.0) : 0.0,
    msGroundPeak,
    1e-4,
  );
  r.paramsData[122] = 3.0 / msBaseDensity;
  r.paramsData[123] = beamIntensity;

  // Preserve the camera residual for the froxel-to-sun shell intersection.
  r.paramsData[124] = cx - r.paramsData[44];
  r.paramsData[125] = cy - r.paramsData[45];
  r.paramsData[126] = cz - r.paramsData[46];
  r.paramsData[127] = customCloudRadius ?? CLOUD_SHADOW_WGS84_A;

  if (r.integrateBindGroup === null || r.integrateBoundSkyView !== boundSky) {
    r.integrateBindGroup = device.createBindGroup({
      label: "VolumetricFog_IntegrateBindGroup",
      layout: r.integrateBindGroupLayout,
      entries: [
        { binding: 0, resource: { buffer: r.paramsBuffer } },
        { binding: 4, resource: r.scatteringView },
        { binding: 5, resource: r.integratedView },
        { binding: 9, resource: r.iblLutSampler },
        { binding: 13, resource: boundSky },
      ],
    });
    r.integrateBoundSkyView = boundSky;
  }
  const desiredShadowView = realShadowView ?? r.shadowPlaceholderView;
  const desiredTransmittanceView =
    realTransmittanceView ?? r.iblTransmittancePlaceholderView;
  const desiredShBuffer = realShBuffer ?? r.iblShPlaceholderBuffer;
  if (
    r.scatteringBoundShadowView !== desiredShadowView ||
    r.scatteringBoundTransmittanceView !== desiredTransmittanceView ||
    r.scatteringBoundShBuffer !== desiredShBuffer ||
    r.scatteringBoundBeerShadowView !== desiredBeerShadowView
  ) {
    r.scatteringBindGroup = device.createBindGroup({
      label: "VolumetricFog_ScatteringBindGroup",
      layout: r.scatteringBindGroupLayout,
      entries: [
        { binding: 0, resource: { buffer: r.paramsBuffer } },
        { binding: 2, resource: r.densityView },
        { binding: 3, resource: r.scatteringView },
        { binding: 6, resource: desiredShadowView },
        { binding: 7, resource: r.shadowComparisonSampler },
        { binding: 8, resource: desiredTransmittanceView },
        { binding: 9, resource: r.iblLutSampler },
        { binding: 10, resource: { buffer: desiredShBuffer } },
        { binding: 11, resource: desiredBeerShadowView },
        { binding: 12, resource: r.beerShadowSampler },
      ],
    });
    r.scatteringBoundShadowView = desiredShadowView;
    r.scatteringBoundTransmittanceView = desiredTransmittanceView;
    r.scatteringBoundShBuffer = desiredShBuffer;
    r.scatteringBoundBeerShadowView = desiredBeerShadowView;
  }

  const mainComputeEncoder = (
    context as unknown as { _currentCommandEncoder?: GPUCommandEncoder }
  )._currentCommandEncoder;
  const useMainCompute = !!mainComputeEncoder;
  if (useMainCompute) {
    stageFrameBufferWrite(
      device,
      r.paramsBuffer,
      0,
      r.paramsData.buffer,
      r.paramsData.byteOffset,
      r.paramsData.byteLength,
    );
  } else {
    device.queue.writeBuffer(
      r.paramsBuffer,
      0,
      r.paramsData.buffer,
      r.paramsData.byteOffset,
      r.paramsData.byteLength,
    );
  }
  const encoder =
    mainComputeEncoder ??
    device.createCommandEncoder({
      label: "VolumetricFog_ComputeEncoder",
    });

  const wgX = Math.ceil(r.width / 8);
  const wgY = Math.ceil(r.height / 8);
  const wgZ = r.depth;

  {
    const pass = encoder.beginComputePass({
      label: "VolumetricFog_DensityPass",
    });
    pass.setPipeline(r.densityPipeline);
    pass.setBindGroup(0, r.densityBindGroup);
    pass.dispatchWorkgroups(wgX, wgY, wgZ);
    pass.end();
  }
  {
    const pass = encoder.beginComputePass({
      label: "VolumetricFog_ScatteringPass",
    });
    pass.setPipeline(r.scatteringPipeline);
    pass.setBindGroup(0, r.scatteringBindGroup);
    pass.dispatchWorkgroups(wgX, wgY, wgZ);
    pass.end();
  }
  {
    const pass = encoder.beginComputePass({
      label: "VolumetricFog_IntegratePass",
    });
    pass.setPipeline(r.integratePipeline);
    pass.setBindGroup(0, r.integrateBindGroup);
    pass.dispatchWorkgroups(wgX, wgY, 1);
    pass.end();
  }

  state.temporalResolvedThisFrame = false;
  if (temporalEnabled && ensureTemporalHistoryFn(r)) {
    const readIdx = r.temporalRead & 1;
    const writeIdx = readIdx ^ 1;
    const readSampleView = r.temporalHistorySampleView[readIdx];
    const writeStorageView = r.temporalHistoryStorageView[writeIdx];
    if (readSampleView && writeStorageView) {
      const td = r.temporalUniformData;
      const prevCam = state.prevCameraWC;
      const prevCx = prevCam?.x ?? cx;
      const prevCy = prevCam?.y ?? cy;
      const prevCz = prevCam?.z ?? cz;
      const prevVP = state.historyVP ?? viewVP;
      for (let i = 0; i < 16; i++) {
        td[i] = prevVP[i];
        td[16 + i] = invVP[i];
      }
      td[32] = cx;
      td[33] = cy;
      td[34] = cz;
      td[35] = innerRadius;
      td[36] = r.width;
      td[37] = r.height;
      td[38] = r.depth;
      td[39] = reverseZActive ? 1.0 : 0.0;
      td[40] = froxelNear;
      td[41] = froxelMaxDistance;
      td[42] = FOG_TEMPORAL_BLEND_ALPHA;
      td[43] = historyValid ? 0.0 : 1.0;
      td[44] = cx - prevCx;
      td[45] = cy - prevCy;
      td[46] = cz - prevCz;
      td[47] = leanTemporalResolve ? 1.0 : 0.0;
      if (useMainCompute) {
        stageFrameBufferWrite(
          device,
          r.temporalUniformBuffer,
          0,
          td.buffer,
          td.byteOffset,
          td.byteLength,
        );
      } else {
        device.queue.writeBuffer(
          r.temporalUniformBuffer,
          0,
          td.buffer,
          td.byteOffset,
          td.byteLength,
        );
      }

      const temporalResolveBindGroup = getOrCreateFogTemporalResolveBindGroup(
        device,
        r,
        r.integratedSampleView,
        readSampleView,
        writeStorageView,
      );

      const tPass = encoder.beginComputePass({
        label: "VolumetricFog_TemporalResolvePass",
      });
      tPass.setPipeline(r.temporalResolvePipeline);
      tPass.setBindGroup(0, temporalResolveBindGroup);
      tPass.dispatchWorkgroups(wgX, wgY, wgZ);
      tPass.end();

      state.historyVP = Matrix4.clone(viewVP, state.historyVP);
      state.lastFroxelComputeFrame = fnNum;
      state.historySkyRevision = skyRevision;
      state.historyShadowKey = shadowKey;
      state.historyManagedClouds = cloudsEnabled;
      // A paced update can reuse a throttled map after the wind advances.
      // Keep the displacement that belongs to the map until it is replaced.
      if (shadowChanged || shadowReplaced) {
        state.historyWindEast = currentWind ? wind.east : undefined;
        state.historyWindNorth = currentWind ? wind.north : undefined;
      }
      r.temporalRead = writeIdx;
      r.temporalFirstFrame = false;
      state.temporalResolvedThisFrame = true;
    }
  } else if (!temporalEnabled && r.temporalHistoryAllocated) {
    r.temporalHistoryTexture[0]?.destroy();
    r.temporalHistoryTexture[1]?.destroy();
    r.temporalHistoryTexture = [null, null];
    r.temporalHistoryStorageView = [null, null];
    r.temporalHistorySampleView = [null, null];
    r.temporalHistoryAllocated = false;
  }

  if (!state.temporalResolvedThisFrame) {
    state.historyVP = undefined;
  } else if (state.prevCameraWC) {
    state.prevCameraWC.x = cx;
    state.prevCameraWC.y = cy;
    state.prevCameraWC.z = cz;
  } else {
    state.prevCameraWC = { x: cx, y: cy, z: cz };
  }
  state.temporalFrameIndex++;

  if (!useMainCompute) {
    device.queue.submit([encoder.finish()]);
  }
}

export { getOrCreateFogCompositeBindGroup };
