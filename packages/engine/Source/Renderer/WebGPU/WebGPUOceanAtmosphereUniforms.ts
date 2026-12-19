/// <reference types="@webgpu/types" />
/** Cloud shadows and sky lighting shared by all FFT ocean draws. @private */
import {
  writeCloudShadowViewProjectionRelativeToEye,
  type CloudShadowFrame,
} from "./WebGPUCloudShadowFrame.js";
import type { WebGPUContext } from "./WebGPUContext.js";
import {
  CLOUD_SHADOW_CASCADE_COUNT,
  type CloudCache,
} from "./WebGPUCloudCacheTypes.js";
import type { OceanDrawState } from "./WebGPUOceanComputeChain.js";
import { packLiveAtmosphericOceanSkyProbe } from "./WebGPUOceanSkyDomeProbe.js";
import {
  applyStormCouplingToOceanAtmosphere,
  applyStormLightningToOceanSky,
} from "./WebGPUOceanWeatherCoupling.js";

export type OceanDrawContext = WebGPUContext &
  Pick<CesiumGraphicsContext, "_cloudCache">;

export interface OceanAtmosphereSource {
  _celestialEnable?: number;
  _starGlintIntensity?: number;
  _siderealPhaseRad?: number;
  _rainCapillaryDamp?: number;
  _rainSplashRoughnessBoost?: number;
  _macroAoStrength?: number;
  _enhancedHandoverFadeOut?: number;
  _synopticState?: {
    cloudCoverage: number;
    cloudTransmittance: number;
    gustVariance?: number;
  };
  _octSkyProbe?: {
    weights: ArrayLike<number>;
    zenithTint?: readonly [number, number, number];
    horizonTint?: readonly [number, number, number];
    zenithColor?: readonly [number, number, number];
    horizonColor?: readonly [number, number, number];
    cloudCoverage: number;
    blendWeight: number;
  };
}

function isValidOceanShadowPublication(
  cloud: CloudCache | undefined,
  device: GPUDevice | undefined,
  us: CesiumUniformState | null | undefined,
  logicalView: object | undefined,
  activeEncoder: GPUCommandEncoder | null | undefined,
): cloud is CloudCache {
  if (!cloud) {
    return false;
  }
  if (device && cloud.device && cloud.device !== device) {
    return false;
  }
  const frame = us?.frameState as
    (CesiumFrameState & { view?: object }) | undefined;
  if (frame?.mode !== undefined && frame.mode !== 3) {
    return false;
  }
  if (
    cloud.shadowPendingWrite &&
    (cloud.shadowPublicationFrame !== frame?.frameNumber ||
      cloud.shadowPendingWrite.encoder !== activeEncoder ||
      !cloud.shadowPendingWrite.lease.usable)
  ) {
    return false;
  }
  if (
    (logicalView || frame?.view || cloud.shadowPublicationView) &&
    (cloud.shadowPublicationView !== (frame?.view ?? logicalView) ||
      (logicalView && frame?.view && frame.view !== logicalView))
  ) {
    return false;
  }
  if (
    cloud.shadowPublicationFrame !== undefined &&
    frame?.frameNumber !== undefined &&
    cloud.shadowPublicationFrame !== frame.frameNumber &&
    cloud.shadowPublicationFrame !== frame.frameNumber - 1
  ) {
    return false;
  }
  return true;
}

// Texture selection and projection must fall back together. An incomplete
// atlas cannot supply coordinates for a binding that now holds a single map.
function hasCompleteOceanShadowAtlas(cloud: CloudCache): boolean {
  return (
    cloud.shadowCascadeActive &&
    !!cloud.shadowCascadeView &&
    cloud.shadowCascadeFrames.length === CLOUD_SHADOW_CASCADE_COUNT &&
    cloud.shadowCascadeFrames.every((frame) => frame.valid)
  );
}

export function resolveLiveCloudShadowView(
  context: OceanDrawContext,
  device: GPUDevice | undefined = context._device,
  draw?: OceanDrawState,
): GPUTextureView | null {
  const cc = context._cloudCache;
  if (
    !isValidOceanShadowPublication(
      cc,
      device,
      context.uniformState,
      draw?.logicalView,
      context.currentCommandEncoder ?? context._currentCommandEncoder,
    )
  ) {
    return null;
  }
  if (hasCompleteOceanShadowAtlas(cc)) {
    return cc.shadowCascadeView;
  }
  if (cc.shadowActive && cc.shadowView && cc.shadowFrame?.valid) {
    return cc.shadowView;
  }
  return null;
}

export function resolveOceanWindMacroScale(
  source: {
    _windSpeed?: number;
    _macroVariationStrength?: number;
    _synopticState?: { gustVariance?: number };
  },
  wLen: number,
): number {
  if (!(wLen > 1.0e-6)) {
    return 0.0;
  }
  const wSpd = source._windSpeed ?? 0.0;
  const macroGain = Math.max(
    0.0,
    Math.min(2.0, source._macroVariationStrength ?? 1.0),
  );
  if (wSpd <= 3.2 || macroGain <= 0.0) {
    return 1.0 / wLen;
  }
  const gust = Math.max(
    0.0,
    Math.min(1.0, source._synopticState?.gustVariance ?? 0.0),
  );
  const effWind = wSpd * (1.0 + 0.35 * gust);
  const t = Math.max(0.0, Math.min(1.0, (effWind - 3.2) / 8.3));
  const chopFactor = Math.min(1.5, t * t * (3.0 - 2.0 * t) * macroGain);
  return (1.0 + chopFactor) / wLen;
}

export function packOceanAtmosphereUniforms(
  us: CesiumUniformState | null | undefined,
  context: OceanDrawContext,
  source: OceanAtmosphereSource | null | undefined,
  ad: Float32Array,
  device: GPUDevice | undefined = context._device,
  draw?: OceanDrawState,
): void {
  const camPos = us?.cameraPosition;
  const eyeX = camPos?.x ?? 0.0;
  const eyeY = camPos?.y ?? 0.0;
  const eyeZ = camPos?.z ?? 0.0;
  const cc = context._cloudCache;
  const validShadow = isValidOceanShadowPublication(
    cc,
    device,
    us ?? context.uniformState,
    draw?.logicalView,
    context.currentCommandEncoder ?? context._currentCommandEncoder,
  )
    ? cc
    : undefined;
  let shadowMode = 0.0;
  let shadowFrame: CloudShadowFrame | null = null;
  if (validShadow && hasCompleteOceanShadowAtlas(validShadow)) {
    const camAltApprox = Math.max(
      0.0,
      Math.hypot(eyeX, eyeY, eyeZ) - 6371000.0,
    );
    const preferredIdx = camAltApprox > 7500.0 ? 2 : 1;
    shadowMode = preferredIdx === 2 ? 3.0 : 2.0;
    shadowFrame = validShadow.shadowCascadeFrames[preferredIdx]!;
  } else if (
    validShadow?.shadowActive &&
    validShadow.shadowView &&
    validShadow.shadowFrame?.valid
  ) {
    shadowMode = 1.0;
    shadowFrame = validShadow.shadowFrame;
  }
  if (shadowFrame) {
    writeCloudShadowViewProjectionRelativeToEye(
      ad,
      0,
      shadowFrame,
      eyeX,
      eyeY,
      eyeZ,
    );
  } else {
    ad.fill(0.0, 0, 16);
    ad[0] = 1.0;
    ad[5] = 1.0;
    ad[10] = 1.0;
    ad[15] = 1.0;
  }

  const synTrans = source?._synopticState?.cloudTransmittance;
  ad[16] = shadowMode;
  ad[17] = shadowMode > 0.0 ? (validShadow?.shadowAbsorption ?? 0.04) : 0.0;
  ad[18] = shadowMode > 0.0 ? (validShadow?.shadowStrength ?? 1.0) : 0.0;
  ad[19] =
    typeof synTrans === "number" && Number.isFinite(synTrans)
      ? Math.max(0.02, Math.min(1.0, synTrans))
      : 1.0;

  const celOn = (source?._celestialEnable ?? 0.0) > 0.0;
  ad[20] = celOn ? Math.max(0.0, source?._starGlintIntensity ?? 0.0) : 0.0;
  ad[21] = celOn ? (source?._siderealPhaseRad ?? 0.0) : 0.0;
  const rainDamp = Math.max(
    0.25,
    Math.min(1.0, source?._rainCapillaryDamp ?? 1.0),
  );
  const aoStrength = Math.max(
    0.0,
    Math.min(2.0, source?._macroAoStrength ?? 1.0),
  );
  ad[22] =
    aoStrength === 1.0
      ? rainDamp
      : aoStrength <= 0.0
        ? -rainDamp
        : rainDamp + 4.0 * Math.max(1.0, Math.round(aoStrength * 100.0));
  ad[23] = Math.max(
    0.0,
    Math.min(0.08, source?._rainSplashRoughnessBoost ?? 0.0),
  );
  applyStormCouplingToOceanAtmosphere(context, camPos, ad);

  const probe = source?._octSkyProbe;
  const zTint = probe?.zenithTint ?? probe?.zenithColor;
  const hTint = probe?.horizonTint ?? probe?.horizonColor;
  if (
    probe &&
    zTint &&
    hTint &&
    probe.blendWeight > 0.0 &&
    probe.weights.length >= 16
  ) {
    for (let i = 0; i < 16; i++) {
      ad[24 + i] = probe.weights[i];
    }
    ad[40] = zTint[0];
    ad[41] = zTint[1];
    ad[42] = zTint[2];
    ad[43] = Math.max(0.0, Math.min(1.0, probe.blendWeight));
    ad[44] = hTint[0];
    ad[45] = hTint[1];
    ad[46] = hTint[2];
    ad[47] = Math.max(0.0, Math.min(1.0, probe.cloudCoverage));
  } else {
    const sunDir = us?.sunDirectionWC ?? us?.lightDirectionWC;
    const packedLive = packLiveAtmosphericOceanSkyProbe(
      sunDir,
      camPos,
      source?._synopticState?.cloudCoverage ?? 0.0,
      ad,
    );
    if (!packedLive) {
      ad.fill(0.0, 24, 48);
    }
  }
  applyStormLightningToOceanSky(context, camPos, ad);
  if (ad.length >= 52) {
    const linearHdr =
      (draw as { _linearHdr?: boolean } | undefined)?._linearHdr === true;
    const rawHandoverFade = source?._enhancedHandoverFadeOut;
    ad[48] = linearHdr ? 1.0 : 0.0;
    ad[49] =
      typeof rawHandoverFade === "number" && Number.isFinite(rawHandoverFade)
        ? Math.max(0.0, Math.min(1.0, rawHandoverFade))
        : 0.0;
    ad[50] = 0.0;
    ad[51] = 0.0;
  }
}
