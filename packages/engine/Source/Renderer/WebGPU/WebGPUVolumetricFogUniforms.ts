/**
 * Volumetric-fog uniform packing, resource telemetry state, and 3-pass compute
 * dispatch extracted from `WebGPUVolumetricFogRenderer.ts` to keep every WebGPU
 * module under 1,000 lines.
 *
 * @module WebGPUVolumetricFogUniforms
 */

/// <reference types="@webgpu/types" />
import { stageFrameBufferWrite } from "./WebGPUFrameUploadRing.js";

import { Matrix4 } from "@cesium/core";
import { isDeviceReverseZ } from "./WebGPUDepthConfig.js";
import {
  GROUND_FOG_BAND_HEIGHT,
  GROUND_FOG_PEAK_EXTINCTION,
  groundFogReferenceAltitude,
} from "./WebGPUGroundFogBand.js";
import {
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

export const VOLUMETRIC_FOG_SLEEP_HEIGHT_M = 85000.0;
export const VOLUMETRIC_FOG_WAKE_HEIGHT_M = 65000.0;

export interface VolumetricFogUpdateState {
  groundFogDiagnostics: GroundFogDiagnostics;
  temporalFrameIndex: number;
  temporalResolvedThisFrame: boolean;
  sleeping: boolean;
  prevCameraWC?: { x: number; y: number; z: number } | null;
  lastFroxelComputeFrame?: number;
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

  r.paramsData[4] = frameState.camera?.frustum?.near ?? 1.0;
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
  let invVP: ArrayLike<number> | undefined =
    context.uniformState?.inverseViewProjection;
  if (!invVP && camera) {
    const projection =
      camera.frustum.getProjectionMatrix?.(context.clipSpaceConvention) ??
      camera.frustum.projectionMatrix;
    Matrix4.multiply(projection, camera.viewMatrix, _scratchVP);
    Matrix4.inverse(_scratchVP, _scratchInvVP);
    invVP = _scratchInvVP;
  }
  if (invVP) {
    for (let i = 0; i < 16; i++) {
      r.paramsData[12 + i] = invVP[i];
    }
  } else {
    for (let i = 0; i < 16; i++) {
      r.paramsData[12 + i] = i % 5 === 0 ? 1.0 : 0.0;
    }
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
  r.paramsData[71] = 0.0;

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
  const vol = volColl?.volumetric;
  const cloudsEnabled =
    volColl?.renderMode === 1 &&
    vol?.enabled === true &&
    (vol?.cloudCoverage ?? 0) > 0;
  const cloudShadowEnable = cloudsEnabled ? 1.0 : 0.0;
  r.paramsData[72] = cloudShadowEnable;
  r.paramsData[73] = vol?.cloudLayerBottom ?? 1500;
  r.paramsData[74] = vol?.cloudLayerTop ?? 4000;
  r.paramsData[75] = vol?.cloudCoverage ?? 0.5;

  const weather = ac?.weather as
    | {
        windDirection?: { x: number; y: number; z: number };
        windSpeed?: number;
      }
    | undefined;
  const wd = weather?.windDirection;
  r.paramsData[76] = wd?.x ?? 0;
  r.paramsData[77] = wd?.z ?? 0;
  r.paramsData[78] = weather?.windSpeed ?? 0;
  const julianTime = (
    frameState.time as unknown as
      | {
          getValue?: () => { dayNumber?: number; secondsOfDay?: number };
        }
      | undefined
  )?.getValue?.();
  // Rebase Julian time in f64 modulo one day so f32 wind offsets retain sub-ms
  // precision instead of blowing up at ~2.13e11 seconds.
  const julianDayMod = (((julianTime?.dayNumber ?? 0) % 10) + 10) % 10;
  const elapsedSecondsF64 =
    (julianDayMod * 86400.0 + (julianTime?.secondsOfDay ?? 0)) % 86400.0;
  r.paramsData[79] = elapsedSecondsF64;

  r.paramsData[80] = vol?.cloudDensity ?? 0.3;
  r.paramsData[81] = 0.04;
  r.paramsData[82] = 0.0003;
  // Opt-in in-cloud / storm camera immersion vapor strength (0.0 when cloudGodRays is off).
  const cloudGodRaysRequested = vf?.cloudGodRays === true;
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
  if (iblAmbientEnabled) {
    const perfMgr = (
      context as unknown as {
        performanceManager?: {
          ensureAtmosphereLUTResources?: (d: GPUDevice) => {
            transmittanceView?: GPUTextureView;
          } | null;
        };
      }
    ).performanceManager;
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
  r.paramsData[88] = iblAmbientEnabled ? 1.0 : 0.0;
  r.paramsData[89] = 111000.0;
  r.paramsData[90] = ambientStrengthValue;
  r.paramsData[91] = 0.0;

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
        shadowActive?: boolean;
        shadowView?: GPUTextureView | null;
        shadowAbsorption?: number;
        shadowStrength?: number;
        shadowFrame?: CloudShadowFrame;
        weatherDispatchedFrame?: number;
        shadowRenderedFrame?: number;
      };
    }
  )?._cloudCache;
  // When opt-in temporal crepuscular god rays are already warmed and camera
  // motion is smooth, pace 3D froxel compute to 15 Hz (every 4th frame) and
  // avoid colliding with synoptic weather or cloud-shadow GPU passes (with a
  // 6-frame ceiling); composite() still blends the filtered volume at 60 Hz.
  const prevCamFog = state.prevCameraWC;
  const fogCamMoveSq = prevCamFog
    ? (cx - prevCamFog.x) * (cx - prevCamFog.x) +
      (cy - prevCamFog.y) * (cy - prevCamFog.y) +
      (cz - prevCamFog.z) * (cz - prevCamFog.z)
    : Infinity;
  const fnNum = frameState.frameNumber;
  const hasFrameNum = typeof fnNum === "number";
  const fogWeatherBusy =
    hasFrameNum && cloudCacheForFog?.weatherDispatchedFrame === fnNum;
  const fogShadowBusy =
    hasFrameNum && cloudCacheForFog?.shadowRenderedFrame === fnNum;
  const framesSinceFog =
    hasFrameNum && typeof state.lastFroxelComputeFrame === "number"
      ? fnNum - state.lastFroxelComputeFrame
      : 999;
  if (
    temporalEnabled &&
    cloudGodRaysRequested &&
    r.temporalHistoryAllocated &&
    !r.temporalFirstFrame &&
    fogCamMoveSq < 2500.0 &&
    hasFrameNum &&
    (framesSinceFog < 4 ||
      ((fogWeatherBusy || fogShadowBusy) && framesSinceFog < 6))
  ) {
    state.temporalResolvedThisFrame = true;
    return;
  }
  if (hasFrameNum) {
    state.lastFroxelComputeFrame = fnNum;
  }
  const cloudShadowHiFiOn =
    vf?.cloudShadowHiFi === true &&
    cloudCacheForFog?.shadowActive === true &&
    !!cloudCacheForFog.shadowView &&
    cloudCacheForFog.shadowFrame?.valid === true;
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
  const desiredBeerShadowView = cloudShadowHiFiOn
    ? cloudCacheForFog!.shadowView!
    : r.beerShadowPlaceholderView;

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
  r.paramsData[123] = 0.0;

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
      const us = (
        context as unknown as {
          uniformState?: { previousViewProjection?: ArrayLike<number> };
        }
      ).uniformState;
      const prevCam = state.prevCameraWC;
      const prevCx = prevCam?.x ?? cx;
      const prevCy = prevCam?.y ?? cy;
      const prevCz = prevCam?.z ?? cz;
      const prevVP = us?.previousViewProjection;
      if (prevVP) {
        // Fold prevVP * vec4(prevCameraWC, 1.0) into column 3 in f64 so the
        // compute pass operates purely on small camera-relative f32 offsets.
        for (let i = 0; i < 12; i++) {
          td[i] = prevVP[i];
        }
        for (let row = 0; row < 4; row++) {
          td[12 + row] =
            prevVP[row] * prevCx +
            prevVP[4 + row] * prevCy +
            prevVP[8 + row] * prevCz +
            prevVP[12 + row];
        }
      } else {
        for (let i = 0; i < 16; i++) {
          td[i] = i % 5 === 0 ? 1.0 : 0.0;
        }
      }
      if (invVP) {
        for (let i = 0; i < 16; i++) {
          td[16 + i] = invVP[i];
        }
      } else {
        for (let i = 0; i < 16; i++) {
          td[16 + i] = i % 5 === 0 ? 1.0 : 0.0;
        }
      }
      td[32] = cx;
      td[33] = cy;
      td[34] = cz;
      td[35] = innerRadius;
      td[36] = r.width;
      td[37] = r.height;
      td[38] = r.depth;
      td[39] = reverseZActive ? 1.0 : 0.0;
      td[40] = frameState.camera?.frustum?.near ?? 1.0;
      td[41] = froxelMaxDistance;
      td[42] = FOG_TEMPORAL_BLEND_ALPHA;
      td[43] = r.temporalFirstFrame ? 1.0 : 0.0;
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

  if (state.prevCameraWC) {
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
