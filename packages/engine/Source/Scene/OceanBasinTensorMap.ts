/**
 * Global Ocean/Sea vs. Inland Water Basin Tensor (`OBT1` RGBA8) runtime parser,
 * global registry, and coastal surf-eligibility evaluator.
 *
 * Strictly stays inside `Scene/` with zero WebGPU imports (`CLAUDE.md` Principle 2).
 *
 * Channel layout (`720x360` RGBA8, 0.5-deg equirectangular, north-to-south, -180..+180 deg):
 *   - R: Ocean/Sea basin membership (`0` strictly inland/endorheic -> `255` connected ocean/sea)
 *   - G: 8-ray coastal wave-exposure / fetch index (`0` inland/enclosed -> `255` exposed coast)
 *   - B: Canonical inland waterTypeCode (`0=ocean`, `1=freshwater lake`, `2=glacial`,
 *        `3=rift`, `4=hypersaline`, `6=swamp/estuary`, `7=reservoir`, `9=river`)
 *   - A: Coastal shelf slope / sandy beach-width prior (`0` inland/cliff -> `255` wide sandy beach)
 *
 * @module Scene/OceanBasinTensorMap
 */

export const MAGIC_OBT1 = 0x3154424f; // "OBT1"
export const ORTHOMETRIC_OCEAN_FUSE_METERS = 12.0;

export interface DecodedOceanBasinState {
  /** 0.0 (strictly inland/endorheic) to 1.0 (connected world ocean/marginal sea). */
  oceanMembership01: number;
  /** 0.0 (calm lake / enclosed) to 1.0 (fully exposed open-ocean surf coast). */
  fetchExposure01: number;
  /** Canonical GlobeTerrain / LakeWaterClassificationProvider water type code. */
  canonicalWaterCode: number;
  /** 0.0 (inland / steep cliff) to 1.0 (wide gentle sandy beach shelf). */
  beachSlopePrior01: number;
}

export interface OceanBasinTensorSet {
  readonly width: number;
  readonly height: number;
  readonly basinBytes: Uint8Array;
  sample(longitudeRad: number, latitudeRad: number): DecodedOceanBasinState;
}

let _globalBundledOceanBasinTensor: OceanBasinTensorSet | undefined;

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

/** Returns the globally registered bundled ocean/inland basin tensor if loaded. */
export function getGlobalBundledOceanBasinTensor():
  OceanBasinTensorSet | undefined {
  return _globalBundledOceanBasinTensor;
}

/** Registers or clears the global bundled ocean/inland basin tensor. */
export function setGlobalBundledOceanBasinTensor(
  tensor: OceanBasinTensorSet | undefined,
): void {
  _globalBundledOceanBasinTensor = tensor;
}

/**
 * Samples the `OBT1` ocean/inland basin tensor at `(longitudeRad, latitudeRad)`
 * using nearest-cell canonical code and fast nearest/sub-cell membership/fetch
 * so sharp coastal-vs-inland boundaries never bleed ocean fetch across narrow
 * land barriers (e.g. Dead Sea / Salton Sea / Lake Tahoe).
 */
export function sampleOceanBasinTensor(
  tensor: OceanBasinTensorSet,
  longitudeRad: number,
  latitudeRad: number,
): DecodedOceanBasinState {
  const w = tensor.width;
  const h = tensor.height;
  let u = (longitudeRad + Math.PI) / (2.0 * Math.PI);
  u = u - Math.floor(u);
  const v = clamp((Math.PI * 0.5 - latitudeRad) / Math.PI, 0.0, 1.0 - 1e-12);
  const x = clamp(Math.floor(u * w), 0, w - 1);
  const y = clamp(Math.floor(v * h), 0, h - 1);
  const o = (y * w + x) * 4;
  const bytes = tensor.basinBytes;
  return {
    oceanMembership01: bytes[o] / 255.0,
    fetchExposure01: bytes[o + 1] / 255.0,
    canonicalWaterCode: bytes[o + 2],
    beachSlopePrior01: bytes[o + 3] / 255.0,
  };
}

/**
 * Fast byte-level lookup returning `(oceanMembershipByte << 8) | fetchByte`
 * without allocating a result object inside hot 256x256 tile raster loops.
 */
export function sampleOceanBasinFastPacked(
  tensor: OceanBasinTensorSet,
  longitudeRad: number,
  latitudeRad: number,
): number {
  const w = tensor.width;
  const h = tensor.height;
  let u = (longitudeRad + Math.PI) / (2.0 * Math.PI);
  u = u - Math.floor(u);
  const v = clamp((Math.PI * 0.5 - latitudeRad) / Math.PI, 0.0, 1.0 - 1e-12);
  const x = clamp(Math.floor(u * w), 0, w - 1);
  const y = clamp(Math.floor(v * h), 0, h - 1);
  const o = (y * w + x) * 4;
  const bytes = tensor.basinBytes;
  return (bytes[o] << 16) | (bytes[o + 1] << 8) | bytes[o + 2];
}

/**
 * Parses an `OBT1` (`0x3154424f`) binary buffer (`Assets/WaterMask/globalOceanBasinTensor.bin`)
 * into an {@link OceanBasinTensorSet}.
 */
export function parseBundledOceanBasinTensor(
  buffer: ArrayBuffer,
): OceanBasinTensorSet {
  if (buffer.byteLength < 12) {
    throw new Error("parseBundledOceanBasinTensor: buffer too small (< 12B)");
  }
  const view = new DataView(buffer);
  const magic = view.getUint32(0, true);
  if (magic !== MAGIC_OBT1) {
    throw new Error(
      `parseBundledOceanBasinTensor: invalid magic 0x${magic.toString(16)}`,
    );
  }
  const width = view.getUint16(4, true);
  const height = view.getUint16(6, true);
  const expectedPayload = width * height * 4;
  if (buffer.byteLength !== 12 + expectedPayload) {
    throw new Error(
      `parseBundledOceanBasinTensor: payload size mismatch (${buffer.byteLength - 12} !== ${expectedPayload})`,
    );
  }
  const basinBytes = new Uint8Array(buffer, 12, expectedPayload);
  const tensorSet: OceanBasinTensorSet = {
    width,
    height,
    basinBytes,
    sample(lonRad: number, latRad: number): DecodedOceanBasinState {
      return sampleOceanBasinTensor(tensorSet, lonRad, latRad);
    },
  };
  return tensorSet;
}

/**
 * Evaluates authoritative ocean-surf eligibility (`0.0` for all inland lakes,
 * endorheic seas, rivers, and elevated reservoirs > +12 m orthometric ASL;
 * `fetchExposure01` for connected ocean/sea coastlines).
 */
export function evaluateSurfEligibility(
  tensor: OceanBasinTensorSet | undefined,
  longitudeRad: number,
  latitudeRad: number,
  waterTypeCode = 1,
  orthometricElevationM = 0.0,
): number {
  if (waterTypeCode !== 1) {
    return 0.0;
  }
  if (
    Number.isFinite(orthometricElevationM) &&
    orthometricElevationM > ORTHOMETRIC_OCEAN_FUSE_METERS
  ) {
    return 0.0;
  }
  if (!tensor) {
    return 1.0;
  }
  const sample = sampleOceanBasinTensor(tensor, longitudeRad, latitudeRad);
  if (sample.oceanMembership01 < 0.5) {
    return 0.0;
  }
  return clamp(sample.fetchExposure01, 0.0, 1.0);
}
