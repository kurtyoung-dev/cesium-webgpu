/// <reference types="@webgpu/types" />
/**
 * True Hillaire (2020) atmosphere LUT dispatcher.
 *
 * Extracted from `WebGPUAtmosphereLUT.ts` to keep both modules concise and
 * isolated from legacy linear-UV transmittance & view-ray multiple-scatter
 * paths. Bakes horizon-warped Transmittance (256x64, 40 steps) and
 * sun-independent Multi-Scattering Psi_ms (32x32) ONLY when atmosphere medium
 * parameters change, then dispatches fast 32-step LUT-lookup SkyView.
 *
 * @module WebGPUAtmosphereHillaireLUT
 */

import { MAX_COLD_START_SKY_RETRIES } from "./WebGPUSkyLutDirection.js";
import {
  makeBindGroupLayout,
  uniformBuffer,
  storageTexture,
  texture,
  sampler,
  Stage,
} from "./WebGPUBindGroupLayoutHelpers.js";
import {
  ComputeTaskType,
  type ComputeTaskTypeValue,
} from "./WebGPUPerformanceManager.js";
import {
  ensureAtmosphereLUTResources,
  ensureHillaireLUTTextures,
  type AtmosphereLUTHost,
  type AtmosphereLUTResources,
} from "./WebGPUAtmosphereLUT.js";

export interface AtmosphereHillaireLUTParams {
  innerRadius: number;
  outerRadius: number;
  rayleighScaleHeight: number;
  mieScaleHeight: number;
  mieAnisotropy: number;
  intensity: number;
  rayleighCoefficient: [number, number, number];
  mieCoefficient: [number, number, number];
  sunDirection: [number, number, number];
  sunCosZenith?: number;
  ozoneCoefficient?: [number, number, number];
  observerAltitude?: number;
  groundAlbedo?: number;
  improvedMiePhase?: boolean;
  sphericalMultiScatter?: boolean;
  rayleighDepolarization?: number;
}

const hillaireParamsU32Views = new WeakMap<Float32Array, Uint32Array>();

function packHillaireSunParams(
  lut: AtmosphereLUTResources,
  device: GPUDevice,
  params: AtmosphereHillaireLUTParams,
): void {
  const f = lut.paramsData;
  f[0] = params.innerRadius;
  f[1] = params.outerRadius;
  f[2] = params.rayleighScaleHeight;
  f[3] = params.mieScaleHeight;
  f[4] = params.mieAnisotropy;
  f[5] = params.intensity;
  let u32 = hillaireParamsU32Views.get(f);
  if (!u32) {
    u32 = new Uint32Array(f.buffer, f.byteOffset, f.length);
    hillaireParamsU32Views.set(f, u32);
  }
  u32[6] = lut.width;
  u32[7] = lut.transmittanceHeight;
  f[8] = params.rayleighCoefficient[0];
  f[9] = params.rayleighCoefficient[1];
  f[10] = params.rayleighCoefficient[2];
  f[11] = Math.max(0.0, params.observerAltitude ?? 0.0);
  f[12] = params.mieCoefficient[0];
  f[13] = params.mieCoefficient[1];
  f[14] = params.mieCoefficient[2];
  f[15] = Math.max(0.0, Math.min(1.0, params.groundAlbedo ?? 0.3));
  f[16] = params.sunDirection[0];
  f[17] = params.sunDirection[1];
  f[18] = params.sunDirection[2];
  f[19] =
    params.sunCosZenith !== undefined
      ? params.sunCosZenith
      : params.sunDirection[1];
  const ozone = params.ozoneCoefficient;
  f[20] = ozone !== undefined ? ozone[0] : 0.0;
  f[21] = ozone !== undefined ? ozone[1] : 0.0;
  f[22] = ozone !== undefined ? ozone[2] : 0.0;
  const rhoN = Math.max(
    0.0,
    Math.min(0.5, params.rayleighDepolarization ?? 0.0),
  );
  const phaseFlags =
    (params.improvedMiePhase ? 1.0 : 0.0) +
    (params.sphericalMultiScatter ? 2.0 : 0.0);
  f[23] = phaseFlags + rhoN;
  device.queue.writeBuffer(
    lut.paramsBuffer,
    0,
    f.buffer,
    f.byteOffset,
    f.byteLength,
  );
}

function buildHillaireStaticKey(params: AtmosphereHillaireLUTParams): string {
  const oz = params.ozoneCoefficient;
  return [
    params.innerRadius.toFixed(0),
    params.outerRadius.toFixed(0),
    params.rayleighScaleHeight.toFixed(1),
    params.mieScaleHeight.toFixed(1),
    params.rayleighCoefficient[0].toExponential(4),
    params.rayleighCoefficient[1].toExponential(4),
    params.rayleighCoefficient[2].toExponential(4),
    params.mieCoefficient[0].toExponential(4),
    params.mieCoefficient[1].toExponential(4),
    params.mieCoefficient[2].toExponential(4),
    oz ? oz[0].toExponential(4) : "0",
    oz ? oz[1].toExponential(4) : "0",
    oz ? oz[2].toExponential(4) : "0",
    (params.groundAlbedo ?? 0.3).toFixed(3),
  ].join("|");
}

function ensureHillaireBindGroups(
  lut: AtmosphereLUTResources,
  device: GPUDevice,
): boolean {
  // The two Hillaire textures are created here, on the first Hillaire
  // dispatch, and never with the default LUTs.
  ensureHillaireLUTTextures(lut, device);
  const transmittanceWarpedView = lut.transmittanceWarpedView;
  const multiScatterPsiView = lut.multiScatterPsiView;
  if (!transmittanceWarpedView || !multiScatterPsiView) {
    return false;
  }
  if (!lut.extendedSampler) {
    lut.extendedSampler = device.createSampler({
      label: "AtmosphereLUT_Extended_Sampler",
      magFilter: "linear",
      minFilter: "linear",
      addressModeU: "clamp-to-edge",
      addressModeV: "clamp-to-edge",
    });
  }
  if (!lut.hillaireTransmittanceBgl) {
    lut.hillaireTransmittanceBgl = makeBindGroupLayout(
      device,
      "AtmosphereHillaire_Transmittance_BGL",
      [
        uniformBuffer(0, Stage.COMPUTE),
        storageTexture(2, Stage.COMPUTE, "rgba16float"),
      ],
    );
    lut.hillaireTransmittanceBg = device.createBindGroup({
      label: "AtmosphereHillaire_Transmittance_BG",
      layout: lut.hillaireTransmittanceBgl,
      entries: [
        { binding: 0, resource: { buffer: lut.paramsBuffer } },
        { binding: 2, resource: transmittanceWarpedView },
      ],
    });
  }
  if (!lut.hillaireMsPsiBgl) {
    lut.hillaireMsPsiBgl = makeBindGroupLayout(
      device,
      "AtmosphereHillaire_MsPsi_BGL",
      [
        uniformBuffer(0, Stage.COMPUTE),
        sampler(1, Stage.COMPUTE, "filtering"),
        texture(3, Stage.COMPUTE),
        storageTexture(4, Stage.COMPUTE, "rgba16float"),
      ],
    );
    lut.hillaireMsPsiBg = device.createBindGroup({
      label: "AtmosphereHillaire_MsPsi_BG",
      layout: lut.hillaireMsPsiBgl,
      entries: [
        { binding: 0, resource: { buffer: lut.paramsBuffer } },
        { binding: 1, resource: lut.extendedSampler },
        { binding: 3, resource: transmittanceWarpedView },
        { binding: 4, resource: multiScatterPsiView },
      ],
    });
  }
  if (!lut.hillaireSkyViewBgl) {
    lut.hillaireSkyViewBgl = makeBindGroupLayout(
      device,
      "AtmosphereHillaire_SkyView_BGL",
      [
        uniformBuffer(0, Stage.COMPUTE),
        sampler(1, Stage.COMPUTE, "filtering"),
        texture(3, Stage.COMPUTE),
        texture(5, Stage.COMPUTE),
        storageTexture(6, Stage.COMPUTE, "rgba16float"),
      ],
    );
    lut.hillaireSkyViewBg = createSkyViewGroup(lut, device, false);
  }
  return true;
}

function createSkyViewGroup(
  lut: AtmosphereLUTResources,
  device: GPUDevice,
  moon: boolean,
): GPUBindGroup {
  return device.createBindGroup({
    label: moon
      ? "AtmosphereHillaire_MoonSkyView_BG"
      : "AtmosphereHillaire_SkyView_BG",
    layout: lut.hillaireSkyViewBgl!,
    entries: [
      {
        binding: 0,
        resource: { buffer: moon ? lut.moonParamsBuffer : lut.paramsBuffer },
      },
      { binding: 1, resource: lut.extendedSampler! },
      { binding: 3, resource: lut.transmittanceWarpedView },
      { binding: 5, resource: lut.multiScatterPsiView },
      { binding: 6, resource: moon ? lut.moonInscatterView : lut.skyViewView },
    ],
  });
}

function runCompute(
  host: AtmosphereLUTHost,
  encoder: GPUCommandEncoder,
  taskType: ComputeTaskTypeValue,
  bg: GPUBindGroup,
  bgl: GPUBindGroupLayout,
  x: number,
  y: number,
  entryPoint: string,
): boolean {
  const groups = [{ index: 0, bindGroup: bg }];
  const layouts = [bgl];
  if (typeof host.dispatchComputeIfReady === "function") {
    return host.dispatchComputeIfReady(
      encoder,
      taskType,
      groups,
      x,
      y,
      1,
      entryPoint,
      layouts,
    );
  }
  host.dispatchCompute(encoder, taskType, groups, x, y, 1, entryPoint, layouts);
  return true;
}

function dispatchSkyView(
  host: AtmosphereLUTHost,
  encoder: GPUCommandEncoder,
  lut: AtmosphereLUTResources,
  group: GPUBindGroup,
): boolean {
  return runCompute(
    host,
    encoder,
    ComputeTaskType.ATMOSPHERE_HILLAIRE_LUT,
    group,
    lut.hillaireSkyViewBgl!,
    Math.ceil(lut.width / 16),
    Math.ceil(lut.inscatterHeight / 16),
    "computeSkyViewHillaire",
  );
}

/**
 * The Moon and Sun see the same medium. Copy the current solar parameters
 * into the independent lunar buffer before changing the viewing geometry.
 * Only the solar view publishes a revision to the daylight consumers.
 */
export function dispatchMoonSkyView(
  host: AtmosphereLUTHost,
  encoder: GPUCommandEncoder,
  device: GPUDevice,
  direction: [number, number, number],
  moonCosZenith: number,
  altitude: number,
): boolean {
  const lut = host._atmosphereLutResources;
  if (
    !host._context.supportsComputeShaders ||
    lut?.device !== device ||
    !lut.hillaireStaticReady ||
    !lut.hillaireSkyViewActive ||
    !lut.hillaireSkyViewBgl ||
    !lut.extendedSampler
  ) {
    return false;
  }
  const f = lut.moonParamsData;
  f.set(lut.paramsData);
  f[11] = Math.max(altitude, 0);
  f.set(direction, 16);
  f[19] = moonCosZenith;
  device.queue.writeBuffer(
    lut.moonParamsBuffer,
    0,
    f.buffer,
    f.byteOffset,
    f.byteLength,
  );
  lut.hillaireMoonSkyViewBg ??= createSkyViewGroup(lut, device, true);
  return dispatchSkyView(host, encoder, lut, lut.hillaireMoonSkyViewBg);
}

export function dispatchAtmosphereHillaireLUT(
  host: AtmosphereLUTHost,
  encoder: GPUCommandEncoder,
  device: GPUDevice,
  params: AtmosphereHillaireLUTParams,
): boolean {
  if (!host._context.supportsComputeShaders) {
    return false;
  }
  const res = ensureAtmosphereLUTResources(host, device);
  if (!res || !host._atmosphereLutResources) {
    return false;
  }
  const lut = host._atmosphereLutResources;

  packHillaireSunParams(lut, device, params);
  if (!ensureHillaireBindGroups(lut, device)) {
    return false;
  }

  const staticKey = buildHillaireStaticKey(params);
  let staticOk = true;
  if (!lut.hillaireStaticReady || lut.hillaireStaticKey !== staticKey) {
    const wgsX = Math.ceil(lut.width / 16);
    const wgsT = Math.ceil(lut.transmittanceHeight / 16);
    if (!lut.bindGroupLayout) {
      lut.bindGroupLayout = makeBindGroupLayout(device, "AtmosphereLUT_BGL", [
        uniformBuffer(0, Stage.COMPUTE),
        storageTexture(1, Stage.COMPUTE, "rgba16float"),
        storageTexture(2, Stage.COMPUTE, "rgba16float"),
      ]);
    }
    if (!lut.bindGroup) {
      lut.bindGroup = device.createBindGroup({
        label: "AtmosphereLUT_BG_Sun",
        layout: lut.bindGroupLayout,
        entries: [
          { binding: 0, resource: { buffer: lut.paramsBuffer } },
          { binding: 1, resource: lut.transmittanceView },
          { binding: 2, resource: lut.inscatterView },
        ],
      });
    }
    const legacyTOk = runCompute(
      host,
      encoder,
      ComputeTaskType.ATMOSPHERE_LUT,
      lut.bindGroup,
      lut.bindGroupLayout,
      wgsX,
      wgsT,
      "computeTransmittance",
    );
    const warpedTOk = runCompute(
      host,
      encoder,
      ComputeTaskType.ATMOSPHERE_HILLAIRE_LUT,
      lut.hillaireTransmittanceBg!,
      lut.hillaireTransmittanceBgl!,
      wgsX,
      wgsT,
      "computeTransmittanceHillaire",
    );
    const msPsiOk = runCompute(
      host,
      encoder,
      ComputeTaskType.ATMOSPHERE_HILLAIRE_LUT,
      lut.hillaireMsPsiBg!,
      lut.hillaireMsPsiBgl!,
      4,
      4,
      "computeMultiScatterPsiHillaire",
    );
    staticOk = legacyTOk && warpedTOk && msPsiOk;
    if (staticOk) {
      lut.hillaireStaticKey = staticKey;
      lut.hillaireStaticReady = true;
    }
  }

  const svOk =
    staticOk && dispatchSkyView(host, encoder, lut, lut.hillaireSkyViewBg!);
  if (svOk) {
    lut.hillaireSkyViewActive = true;
    lut.skyViewRevision++;
    lut.coldStartSkyViewRetries = 0;
  } else if (
    lut.skyViewRevision === 0 &&
    (lut.coldStartSkyViewRetries ?? 0) < MAX_COLD_START_SKY_RETRIES
  ) {
    // The static tables can still be compiling when the first view is
    // requested. Either sky writer can supply a previous view on later misses.
    lut.coldStartSkyViewRetries = (lut.coldStartSkyViewRetries ?? 0) + 1;
    host.invalidateAtmosphereLUT?.();
  }
  return svOk;
}
