/**
 * Backend-agnostic regional weather residency, dual-epoch `[t0, t1]` time
 * bracket resolver, antimeridian/polar sector coordinate math, premultiplied
 * 6-layer `rgba8unorm` regional weather array packer, `rgba16float` 3D
 * condensate packer, and constant 720-byte `CloudCondensateFrame` uniform
 * layout.
 *
 * Supports arbitrary sector bounds (including `west > east` spans straddling
 * the `+-180 deg` antimeridian), cosine-latitude polar Jacobian scaling,
 * synchronous pure-JS SHA-256 payload verification (safe on non-HTTPS LAN
 * origins without `crypto.subtle`), and zero-repack GPU `temporalAlpha`
 * interpolation when scrubbing `Clock.currentTime` inside `[t0, t1]`.
 *
 * @module Scene/Weather/WeatherRegionalResidency
 */
import type { WeatherBounds } from "./WeatherTypes.js";

export const CLOUD_CONDENSATE_UNIFORM_FLOATS = 180;
export const CLOUD_CONDENSATE_UNIFORM_BYTES = 720;
export const REGIONAL_WEATHER_ARRAY_LAYERS = 6;
export const MAX_PRECIP_NORM_MM_HR = 64.0;
export const MAX_WIND_NORM_MPS = 60.0;
const TWO_PI = 2.0 * Math.PI;
const HALF_PI = 0.5 * Math.PI;

export interface RegionalWeatherCoverageSlice {
  readonly id?: number;
  readonly bounds: WeatherBounds;
  readonly width: number;
  readonly height: number;
  readonly timeMs: number;
  readonly availableFromMs?: number;
  readonly expiresMs?: number;
  readonly coverage: Float32Array;
  readonly validity?: Float32Array;
  readonly precipitationMmHr?: Float32Array;
  readonly windU10?: Float32Array;
  readonly windV10?: Float32Array;
  readonly freezingLevelMeters?: Float32Array;
  readonly cloudBaseMeters?: Float32Array;
  readonly expectedSha256?: Uint32Array;
}

export interface RegionalFormationGuideSlice {
  readonly id?: number;
  readonly bounds: WeatherBounds;
  readonly width: number;
  readonly height: number;
  readonly timeMs: number;
  readonly availableFromMs?: number;
  readonly expiresMs?: number;
  readonly lowTendency: Float32Array;
  readonly midTendency: Float32Array;
  readonly highTendency: Float32Array;
  readonly support?: Float32Array;
  readonly upperTopMeters?: Float32Array;
  readonly cloudTopRelief?: number;
}

export interface RegionalCondensateVolume {
  readonly id?: number;
  readonly bounds: WeatherBounds;
  readonly width: number;
  readonly height: number;
  readonly depth: number;
  readonly minHeightMeters: number;
  readonly maxHeightMeters: number;
  readonly timeMs: number;
  readonly availableFromMs?: number;
  readonly expiresMs?: number;
  readonly policyMode?: number;
  readonly liquidKgKg: Float32Array;
  readonly iceKgKg: Float32Array;
  readonly subcellMask?: Uint16Array;
  readonly columnCenterEcef?: readonly [number, number, number];
  readonly expectedSha256?: Uint32Array;
}

export interface RegionalEpochRecord {
  readonly epochId: number;
  readonly timeMs: number;
  readonly availableFromMs: number;
  readonly expiresMs: number;
  readonly coverage?: RegionalWeatherCoverageSlice;
  readonly formation?: RegionalFormationGuideSlice;
  readonly condensate?: RegionalCondensateVolume;
}

export interface ResolvedRegionalBracket {
  readonly epoch0: RegionalEpochRecord;
  readonly epoch1: RegionalEpochRecord;
  readonly temporalAlpha: number;
  readonly bracketKey0: number;
  readonly bracketKey1: number;
}

export interface RegionalSectorWindow {
  readonly centerLonRad: number;
  readonly southLatRad: number;
  readonly lonSpanRad: number;
  readonly latSpanRad: number;
  readonly cosLatScale: number;
}

export interface RegionalSectorUV {
  readonly u: number;
  readonly v: number;
  readonly inside: boolean;
  readonly edgeWeight: number;
  readonly cosLatScale: number;
}

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1,
  0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3,
  0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786,
  0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147,
  0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13,
  0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b,
  0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a,
  0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208,
  0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

function rotr32(x: number, n: number): number {
  return ((x >>> n) | (x << (32 - n))) >>> 0;
}

/**
 * Synchronous, dependency-free IEEE SHA-256 over a defensive byte snapshot.
 * Operates identically in HTTPS, HTTP LAN, and Node environments without
 * requiring `crypto.subtle`.
 */
export function computeRegionalSha256Words(input: Uint8Array): Uint32Array {
  const bytes = input.slice();
  const bitLenHi = Math.floor((bytes.length * 8) / 0x100000000) >>> 0;
  const bitLenLo = (bytes.length * 8) >>> 0;
  const paddedLength = (((bytes.length + 9 + 63) >>> 6) << 6) >>> 0;
  const padded = new Uint8Array(paddedLength);
  padded.set(bytes, 0);
  padded[bytes.length] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(paddedLength - 8, bitLenHi, false);
  view.setUint32(paddedLength - 4, bitLenLo, false);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;
  const w = new Uint32Array(64);

  for (let offset = 0; offset < paddedLength; offset += 64) {
    for (let i = 0; i < 16; i++) {
      w[i] = view.getUint32(offset + i * 4, false);
    }
    for (let i = 16; i < 64; i++) {
      const s0 =
        rotr32(w[i - 15], 7) ^ rotr32(w[i - 15], 18) ^ (w[i - 15] >>> 3);
      const s1 =
        rotr32(w[i - 2], 17) ^ rotr32(w[i - 2], 19) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }
    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;
    for (let i = 0; i < 64; i++) {
      const sum1 = rotr32(e, 6) ^ rotr32(e, 11) ^ rotr32(e, 25);
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + sum1 + ch + SHA256_K[i] + w[i]) >>> 0;
      const sum0 = rotr32(a, 2) ^ rotr32(a, 13) ^ rotr32(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (sum0 + maj) >>> 0;
      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }
    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }
  return new Uint32Array([h0, h1, h2, h3, h4, h5, h6, h7]);
}

export function verifyRegionalSha256Words(
  bytes: Uint8Array,
  expected: Uint32Array | undefined,
): boolean {
  if (!expected) {
    return true;
  }
  if (expected.length !== 8) {
    return false;
  }
  const actual = computeRegionalSha256Words(bytes);
  for (let i = 0; i < 8; i++) {
    if (actual[i] !== expected[i]) {
      return false;
    }
  }
  return true;
}

const clamp01 = (v: number): number => (v < 0.0 ? 0.0 : v > 1.0 ? 1.0 : v);
const clamp = (v: number, lo: number, hi: number): number =>
  v < lo ? lo : v > hi ? hi : v;

function wrapSignedPi(rad: number): number {
  const shifted = rad + Math.PI;
  return shifted - Math.floor(shifted / TWO_PI) * TWO_PI - Math.PI;
}

/**
 * Resolves a canonical antimeridian-safe window `(centerLonRad, southLatRad,
 * lonSpanRad, latSpanRad, cosLatScale)` from `bounds`, supporting `west > east`
 * dateline-straddling sectors and polar cosine-latitude Jacobian scaling.
 */
export function resolveRegionalSectorWindow(
  bounds: WeatherBounds,
): RegionalSectorWindow {
  let rawSpan = bounds.east - bounds.west;
  if (bounds.east < bounds.west) {
    rawSpan += TWO_PI;
  }
  const lonSpanRad = clamp(rawSpan, 1.0e-6, TWO_PI);
  const centerLonRad = wrapSignedPi(bounds.west + 0.5 * lonSpanRad);
  const southLatRad = clamp(bounds.south, -HALF_PI, HALF_PI - 1.0e-6);
  const northLatRad = clamp(bounds.north, southLatRad + 1.0e-6, HALF_PI);
  const latSpanRad = northLatRad - southLatRad;
  const midLatRad = 0.5 * (southLatRad + northLatRad);
  const cosLatScale = clamp(Math.cos(midLatRad), 0.05, 1.0);
  return {
    centerLonRad,
    southLatRad,
    lonSpanRad,
    latSpanRad,
    cosLatScale,
  };
}

/**
 * Evaluates normalized `[0, 1]^2` regional sector coordinates `(u, v)` with row 0
 * at `north`, periodic signed wrapping across `+-180 deg`, polar Jacobian metric
 * scaling, and a smooth cosine boundary ramp (`edgeWeight` in `[0, 1]`).
 */
export function evaluateRegionalSectorUV(
  lonRad: number,
  latRad: number,
  bounds: WeatherBounds,
  edgeFeatherFraction = 0.08,
): RegionalSectorUV {
  const win = resolveRegionalSectorWindow(bounds);
  const deltaLon = wrapSignedPi(lonRad - win.centerLonRad);
  const u = 0.5 + deltaLon / win.lonSpanRad;
  const v = 1.0 - (latRad - win.southLatRad) / win.latSpanRad;
  const cosLatScale = clamp(
    Math.cos(clamp(latRad, -HALF_PI, HALF_PI)),
    0.05,
    1.0,
  );
  const inside = u >= 0.0 && u <= 1.0 && v >= 0.0 && v <= 1.0;
  if (!inside) {
    return { u, v, inside: false, edgeWeight: 0.0, cosLatScale };
  }
  const feather = clamp(edgeFeatherFraction, 1.0e-4, 0.45);
  const borderU = Math.min(u, 1.0 - u) / feather;
  const borderV = Math.min(v, 1.0 - v) / feather;
  const t = clamp01(Math.min(borderU, borderV));
  const edgeWeight = 0.5 - 0.5 * Math.cos(Math.PI * t);
  return { u, v, inside: true, edgeWeight, cosLatScale };
}

/** Encode an IEEE-754 float32 into IEEE-754 binary16 bits (`Uint16`). */
export function float32ToFloat16Bits(val: number): number {
  if (!Number.isFinite(val)) {
    return Number.isNaN(val) ? 0x7e00 : val > 0 ? 0x7c00 : 0xfc00;
  }
  const sign = val < 0 || Object.is(val, -0) ? 0x8000 : 0;
  const abs = Math.abs(val);
  if (abs === 0) {
    return sign;
  }
  if (abs >= 65520.0) {
    return sign | 0x7bff;
  }
  if (abs < 6.103515625e-5) {
    const sub = Math.round(abs * 16777216.0);
    return sign | Math.min(0x03ff, sub);
  }
  const exp = Math.floor(Math.log2(abs));
  const mant = Math.round((abs / Math.pow(2, exp) - 1.0) * 1024.0);
  let biasedExp = exp + 15;
  let mantBits = mant;
  if (mantBits >= 1024) {
    biasedExp += 1;
    mantBits = 0;
  }
  if (biasedExp >= 31) {
    return sign | 0x7bff;
  }
  return sign | (biasedExp << 10) | (mantBits & 0x03ff);
}

function sampleFloatGridBilinear(
  grid: Float32Array | undefined,
  srcW: number,
  srcH: number,
  u: number,
  v: number,
  fallback: number,
): number {
  if (!grid || grid.length < srcW * srcH || srcW <= 0 || srcH <= 0) {
    return fallback;
  }
  const fx = clamp(u * srcW - 0.5, 0.0, srcW - 1.0);
  const fy = clamp(v * srcH - 0.5, 0.0, srcH - 1.0);
  const x0 = Math.floor(fx);
  const y0 = Math.floor(fy);
  const x1 = Math.min(srcW - 1, x0 + 1);
  const y1 = Math.min(srcH - 1, y0 + 1);
  const tx = fx - x0;
  const ty = fy - y0;
  const a = grid[y0 * srcW + x0];
  const b = grid[y0 * srcW + x1];
  const c = grid[y1 * srcW + x0];
  const d = grid[y1 * srcW + x1];
  if (
    !Number.isFinite(a) ||
    !Number.isFinite(b) ||
    !Number.isFinite(c) ||
    !Number.isFinite(d)
  ) {
    return Number.isFinite(a) ? a : fallback;
  }
  return (
    (a * (1.0 - tx) + b * tx) * (1.0 - ty) + (c * (1.0 - tx) + d * tx) * ty
  );
}

function writeCoverageLayerBytes(
  dst: Uint8Array,
  layerIndex: number,
  atlasW: number,
  atlasH: number,
  slice: RegionalWeatherCoverageSlice | undefined,
): void {
  const planeBytes = atlasW * atlasH * 4;
  const baseOffset = layerIndex * planeBytes;
  if (!slice) {
    dst.fill(0, baseOffset, baseOffset + planeBytes);
    return;
  }
  const srcW = slice.width;
  const srcH = slice.height;
  for (let y = 0; y < atlasH; y++) {
    const v = (y + 0.5) / atlasH;
    for (let x = 0; x < atlasW; x++) {
      const u = (x + 0.5) / atlasW;
      const rawVal = slice.validity
        ? sampleFloatGridBilinear(slice.validity, srcW, srcH, u, v, 0.0)
        : 1.0;
      const val = clamp01(rawVal);
      const cov = clamp01(
        sampleFloatGridBilinear(slice.coverage, srcW, srcH, u, v, 0.0),
      );
      const precip = clamp01(
        sampleFloatGridBilinear(
          slice.precipitationMmHr,
          srcW,
          srcH,
          u,
          v,
          0.0,
        ) / MAX_PRECIP_NORM_MM_HR,
      );
      const u10 = sampleFloatGridBilinear(slice.windU10, srcW, srcH, u, v, 0.0);
      const v10 = sampleFloatGridBilinear(slice.windV10, srcW, srcH, u, v, 0.0);
      const windNorm = clamp01(Math.hypot(u10, v10) / MAX_WIND_NORM_MPS);
      const idx = baseOffset + (y * atlasW + x) * 4;
      // Premultiply R, B, A by validity G so hardware bilinear taps never dilute
      // valid observations across unobserved border cells.
      dst[idx] = Math.round(cov * val * 255.0);
      dst[idx + 1] = Math.round(val * 255.0);
      dst[idx + 2] = Math.round(precip * val * 255.0);
      dst[idx + 3] = Math.round(windNorm * val * 255.0);
    }
  }
}

function writeFormationGuideLayersBytes(
  dst: Uint8Array,
  tendencyLayerIndex: number,
  reliefLayerIndex: number,
  atlasW: number,
  atlasH: number,
  slice: RegionalFormationGuideSlice | undefined,
): void {
  const planeBytes = atlasW * atlasH * 4;
  const tendOffset = tendencyLayerIndex * planeBytes;
  const reliefOffset = reliefLayerIndex * planeBytes;
  if (!slice) {
    dst.fill(0, tendOffset, tendOffset + planeBytes);
    dst.fill(0, reliefOffset, reliefOffset + planeBytes);
    return;
  }
  const srcW = slice.width;
  const srcH = slice.height;
  const hasTendencyArrays = Boolean(
    slice.lowTendency || slice.midTendency || slice.highTendency,
  );
  const defaultSupport = hasTendencyArrays ? 1.0 : 0.0;
  for (let y = 0; y < atlasH; y++) {
    const v = (y + 0.5) / atlasH;
    for (let x = 0; x < atlasW; x++) {
      const u = (x + 0.5) / atlasW;
      const sup = clamp01(
        slice.support
          ? sampleFloatGridBilinear(slice.support, srcW, srcH, u, v, 0.0)
          : defaultSupport,
      );
      const low = clamp01(
        sampleFloatGridBilinear(slice.lowTendency, srcW, srcH, u, v, 1.0),
      );
      const mid = clamp01(
        sampleFloatGridBilinear(slice.midTendency, srcW, srcH, u, v, 1.0),
      );
      const high = clamp01(
        sampleFloatGridBilinear(slice.highTendency, srcW, srcH, u, v, 1.0),
      );
      const idx = (y * atlasW + x) * 4;
      dst[tendOffset + idx] = Math.round(low * sup * 255.0);
      dst[tendOffset + idx + 1] = Math.round(mid * sup * 255.0);
      dst[tendOffset + idx + 2] = Math.round(high * sup * 255.0);
      dst[tendOffset + idx + 3] = Math.round(sup * 255.0);

      if (slice.upperTopMeters) {
        const topMeters = clamp(
          sampleFloatGridBilinear(slice.upperTopMeters, srcW, srcH, u, v, 0.0),
          0.0,
          32767.5,
        );
        const halfMeters = Math.round(topMeters * 2.0) & 0xffff;
        dst[reliefOffset + idx] = halfMeters & 0xff;
        dst[reliefOffset + idx + 1] = (halfMeters >>> 8) & 0xff;
        dst[reliefOffset + idx + 2] = Math.round(sup * 255.0);
        dst[reliefOffset + idx + 3] = 255;
      } else {
        dst[reliefOffset + idx] = 0;
        dst[reliefOffset + idx + 1] = 0;
        dst[reliefOffset + idx + 2] = 0;
        dst[reliefOffset + idx + 3] = 0;
      }
    }
  }
}

/**
 * Packs a dual-epoch `[epoch0, epoch1]` regional coverage + formation guide
 * bracket into a uniform `(atlasW, atlasH, 6)` `rgba8unorm` byte buffer.
 */
export function packRegionalWeatherArrayLayers(
  epoch0: RegionalEpochRecord,
  epoch1: RegionalEpochRecord,
): {
  readonly width: number;
  readonly height: number;
  readonly bytes: Uint8Array;
} {
  const atlasW = Math.max(
    1,
    epoch0.coverage?.width ?? 0,
    epoch1.coverage?.width ?? 0,
    epoch0.formation?.width ?? 0,
    epoch1.formation?.width ?? 0,
  );
  const atlasH = Math.max(
    1,
    epoch0.coverage?.height ?? 0,
    epoch1.coverage?.height ?? 0,
    epoch0.formation?.height ?? 0,
    epoch1.formation?.height ?? 0,
  );
  const bytes = new Uint8Array(
    atlasW * atlasH * 4 * REGIONAL_WEATHER_ARRAY_LAYERS,
  );
  writeCoverageLayerBytes(bytes, 0, atlasW, atlasH, epoch0.coverage);
  writeCoverageLayerBytes(bytes, 1, atlasW, atlasH, epoch1.coverage);
  writeFormationGuideLayersBytes(bytes, 2, 3, atlasW, atlasH, epoch0.formation);
  writeFormationGuideLayersBytes(bytes, 4, 5, atlasW, atlasH, epoch1.formation);
  return { width: atlasW, height: atlasH, bytes };
}

/**
 * Packs a 3D GOES+HRRR regional condensate volume into `rgba16float` (`Uint16Array`
 * length `W * H * D * 4`), converting liquid (`r_eff = 10 um`) and ice
 * (`r_eff = 30 um`) mixing ratios with standard scale-height air density into
 * physical extinction (`m^-1`).
 */
export function packRegionalCondensateFloat16(
  volume: RegionalCondensateVolume,
): Uint16Array {
  const w = Math.max(1, volume.width | 0);
  const h = Math.max(1, volume.height | 0);
  const d = Math.max(1, volume.depth | 0);
  const out = new Uint16Array(w * h * d * 4);
  const minH = Number.isFinite(volume.minHeightMeters)
    ? volume.minHeightMeters
    : 1000.0;
  const maxH = Number.isFinite(volume.maxHeightMeters)
    ? Math.max(minH + 1.0, volume.maxHeightMeters)
    : minH + 8000.0;
  // 3 / (2 * rho_water * r_eff): liquid 10 um -> 150 m^2/kg, ice 30 um -> 54.5 m^2/kg
  const kLiquid = 150.0;
  const kIce = 54.5;
  for (let z = 0; z < d; z++) {
    const zFrac = d > 1 ? z / (d - 1) : 0.0;
    const altMeters = minH + zFrac * (maxH - minH);
    const rhoAir = 1.225 * Math.exp(-Math.max(0.0, altMeters) / 8400.0);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const cell = (z * h + y) * w + x;
        const qLiq = Math.max(0.0, volume.liquidKgKg[cell] ?? 0.0);
        const qIce = Math.max(0.0, volume.iceKgKg[cell] ?? 0.0);
        const sigmaLiq = rhoAir * qLiq * kLiquid;
        const sigmaIce = rhoAir * qIce * kIce;
        const sigmaTot = sigmaLiq + sigmaIce;
        const iceFraction = sigmaTot > 1.0e-8 ? sigmaIce / sigmaTot : 0.0;
        const maskBits = volume.subcellMask ? volume.subcellMask[cell] : 0x01ff;
        const certifiedWet =
          maskBits === 0x01ff && sigmaTot > 1.0e-5 ? 1.0 : 0.0;
        const dst = cell * 4;
        out[dst] = float32ToFloat16Bits(sigmaTot);
        out[dst + 1] = float32ToFloat16Bits(iceFraction);
        out[dst + 2] = float32ToFloat16Bits(maskBits & 0x01ff);
        out[dst + 3] = float32ToFloat16Bits(certifiedWet);
      }
    }
  }
  return out;
}

function encodeDoubleToHighLow(value: number): [number, number] {
  const high = Math.fround(value);
  const low = Math.fround(value - high);
  return [high, low];
}

/**
 * Packs the constant 720-byte (`180 x f32`) `CloudCondensateFrame` uniform buffer
 * shared across `ext[16..18]`, keeping byte length fixed at `720 B` across all
 * shader permutations and pipeline transitions.
 */
export function packCloudCondensateFrameUniform(
  target: Float32Array,
  bracket: ResolvedRegionalBracket | null,
  atlasW: number,
  atlasH: number,
  cloudTopReliefOverride = 0.0,
): Float32Array {
  if (target.length < CLOUD_CONDENSATE_UNIFORM_FLOATS) {
    throw new RangeError(
      "CloudCondensateFrame requires 180 floats (720 bytes).",
    );
  }
  target.fill(0.0, 0, CLOUD_CONDENSATE_UNIFORM_FLOATS);
  if (!bracket) {
    return target;
  }
  const alpha = clamp01(bracket.temporalAlpha);
  const cov = bracket.epoch0.coverage ?? bracket.epoch1.coverage;
  if (cov) {
    const win = resolveRegionalSectorWindow(cov.bounds);
    target[0] = win.centerLonRad;
    target[1] = win.southLatRad;
    target[2] = win.lonSpanRad;
    target[3] = win.latSpanRad;
    target[4] = 1.0;
    target[5] = alpha;
    target[6] = 1.0 / Math.max(1, atlasW);
    target[7] = 1.0 / Math.max(1, atlasH);
    target[31] = win.cosLatScale;
    target[35] = 0.08;
  }

  const form = bracket.epoch0.formation ?? bracket.epoch1.formation;
  if (form) {
    const win = resolveRegionalSectorWindow(form.bounds);
    const hasUpper =
      Boolean(bracket.epoch0.formation?.upperTopMeters) ||
      Boolean(bracket.epoch1.formation?.upperTopMeters);
    const relief = clamp01(
      cloudTopReliefOverride > 0.0
        ? cloudTopReliefOverride
        : (form.cloudTopRelief ?? 0.0),
    );
    target[8] = win.centerLonRad;
    target[9] = win.southLatRad;
    target[10] = win.lonSpanRad;
    target[11] = win.latSpanRad;
    target[12] = 1.0;
    target[13] = hasUpper ? 1.0 : 0.0;
    target[14] = alpha;
    target[15] = relief;
    if (!cov) {
      target[6] = 1.0 / Math.max(1, atlasW);
      target[7] = 1.0 / Math.max(1, atlasH);
      target[31] = win.cosLatScale;
      target[35] = 0.08;
    }
  }

  const cond = bracket.epoch0.condensate ?? bracket.epoch1.condensate;
  if (cond) {
    const win = resolveRegionalSectorWindow(cond.bounds);
    const condMinH = Number.isFinite(cond.minHeightMeters)
      ? cond.minHeightMeters
      : 1000.0;
    const condMaxH = Number.isFinite(cond.maxHeightMeters)
      ? Math.max(condMinH + 1.0, cond.maxHeightMeters)
      : condMinH + 8000.0;
    const policyMode = Number.isFinite(cond.policyMode)
      ? (cond.policyMode as number)
      : 1.0;
    target[16] = win.centerLonRad;
    target[17] = win.southLatRad;
    target[18] = win.lonSpanRad;
    target[19] = win.latSpanRad;
    target[20] = Math.max(1, cond.width | 0);
    target[21] = Math.max(1, cond.height | 0);
    target[22] = Math.max(1, cond.depth | 0);
    target[23] = condMinH;
    target[24] = policyMode;
    target[25] = condMaxH;
    target[26] = alpha;
    target[27] = 1.0;

    const centerLat = win.southLatRad + 0.5 * win.latSpanRad;
    const sinLat = Math.sin(centerLat);
    const cosLat = Math.cos(centerLat);
    const wgs84A = 6378137.0;
    const wgs84B = 6356752.314245179;
    const wgs84E2 = 1.0 - (wgs84B * wgs84B) / (wgs84A * wgs84A);
    const primeVerticalN = wgs84A / Math.sqrt(1.0 - wgs84E2 * sinLat * sinLat);
    const ecef = cond.columnCenterEcef ?? [
      primeVerticalN * cosLat * Math.cos(win.centerLonRad),
      primeVerticalN * cosLat * Math.sin(win.centerLonRad),
      primeVerticalN * (1.0 - wgs84E2) * sinLat,
    ];
    const [hx, lx] = encodeDoubleToHighLow(ecef[0]);
    const [hy, ly] = encodeDoubleToHighLow(ecef[1]);
    const [hz, lz] = encodeDoubleToHighLow(ecef[2]);
    target[28] = hx;
    target[29] = hy;
    target[30] = hz;
    target[31] = win.cosLatScale;
    target[32] = lx;
    target[33] = ly;
    target[34] = lz;
    target[35] = 0.08;

    const lonEdges = Math.min(21, Math.max(2, cond.width + 1));
    for (let i = 0; i < lonEdges; i++) {
      const lon =
        win.centerLonRad -
        0.5 * win.lonSpanRad +
        (i / Math.max(1, lonEdges - 1)) * win.lonSpanRad;
      const base = 36 + i * 4;
      target[base] = -Math.sin(lon);
      target[base + 1] = Math.cos(lon);
      target[base + 2] = 0.0;
      target[base + 3] = lon;
    }
    const latEdges = Math.min(15, Math.max(2, cond.height + 1));
    for (let j = 0; j < latEdges; j++) {
      const lat =
        win.southLatRad + (j / Math.max(1, latEdges - 1)) * win.latSpanRad;
      const base = 120 + j * 4;
      target[base] = 0.0;
      target[base + 1] = 0.0;
      target[base + 2] = Math.sin(lat);
      target[base + 3] = lat;
    }
  }
  return target;
}

/**
 * Multi-epoch stale-while-revalidate regional weather bracket store.
 * Retains up to `maxEpochs` sorted slices and resolves `[epoch0, epoch1,
 * temporalAlpha]` for animated or scrubbed `sceneTimeMs` without clearing active
 * regional weather on intermediate clock ticks.
 */
export class RegionalWeatherResidency {
  private _epochs: RegionalEpochRecord[] = [];
  private _nextId = 1;
  private readonly _maxEpochs: number;

  constructor(maxEpochs = 8) {
    this._maxEpochs = Math.max(2, maxEpochs | 0);
  }

  get epochCount(): number {
    return this._epochs.length;
  }

  clear(): void {
    this._epochs = [];
  }

  ingestEpoch(input: {
    readonly timeMs: number;
    readonly availableFromMs?: number;
    readonly expiresMs?: number;
    readonly coverage?: RegionalWeatherCoverageSlice;
    readonly formation?: RegionalFormationGuideSlice;
    readonly condensate?: RegionalCondensateVolume;
  }): RegionalEpochRecord | null {
    if (!Number.isFinite(input.timeMs)) {
      return null;
    }
    if (input.coverage?.expectedSha256) {
      const raw = new Uint8Array(
        input.coverage.coverage.buffer,
        input.coverage.coverage.byteOffset,
        input.coverage.coverage.byteLength,
      );
      if (!verifyRegionalSha256Words(raw, input.coverage.expectedSha256)) {
        return null;
      }
    }
    if (input.condensate?.expectedSha256) {
      const raw = new Uint8Array(
        input.condensate.liquidKgKg.buffer,
        input.condensate.liquidKgKg.byteOffset,
        input.condensate.liquidKgKg.byteLength,
      );
      if (!verifyRegionalSha256Words(raw, input.condensate.expectedSha256)) {
        return null;
      }
    }
    const record: RegionalEpochRecord = Object.freeze({
      epochId: this._nextId++,
      timeMs: input.timeMs,
      availableFromMs: input.availableFromMs ?? input.timeMs - 6 * 3600000,
      expiresMs: input.expiresMs ?? input.timeMs + 6 * 3600000,
      coverage: input.coverage,
      formation: input.formation,
      condensate: input.condensate,
    });
    const existingIdx = this._epochs.findIndex(
      (e) => e.timeMs === record.timeMs,
    );
    if (existingIdx >= 0) {
      this._epochs[existingIdx] = record;
    } else {
      this._epochs.push(record);
      this._epochs.sort((a, b) => a.timeMs - b.timeMs);
      while (this._epochs.length > this._maxEpochs) {
        this._epochs.shift();
      }
    }
    return record;
  }

  resolveBracket(
    sceneTimeMs: number | undefined,
    enableBracketInterpolation = true,
  ): ResolvedRegionalBracket | null {
    if (this._epochs.length === 0) {
      return null;
    }
    if (sceneTimeMs === undefined || !Number.isFinite(sceneTimeMs)) {
      const latest = this._epochs[this._epochs.length - 1];
      return {
        epoch0: latest,
        epoch1: latest,
        temporalAlpha: 0.0,
        bracketKey0: latest.epochId,
        bracketKey1: latest.epochId,
      };
    }
    const valid = this._epochs.filter(
      (e) => sceneTimeMs >= e.availableFromMs && sceneTimeMs <= e.expiresMs,
    );
    const pool = valid.length > 0 ? valid : this._epochs;
    if (!enableBracketInterpolation || pool.length === 1) {
      let nearest = pool[0];
      let bestDist = Math.abs(sceneTimeMs - nearest.timeMs);
      for (let i = 1; i < pool.length; i++) {
        const d = Math.abs(sceneTimeMs - pool[i].timeMs);
        if (d < bestDist) {
          bestDist = d;
          nearest = pool[i];
        }
      }
      return {
        epoch0: nearest,
        epoch1: nearest,
        temporalAlpha: 0.0,
        bracketKey0: nearest.epochId,
        bracketKey1: nearest.epochId,
      };
    }
    if (sceneTimeMs <= pool[0].timeMs) {
      const e1 = pool[1];
      return {
        epoch0: pool[0],
        epoch1: e1,
        temporalAlpha: 0.0,
        bracketKey0: pool[0].epochId,
        bracketKey1: e1.epochId,
      };
    }
    const last = pool[pool.length - 1];
    if (sceneTimeMs >= last.timeMs) {
      const prev = pool[pool.length - 2];
      return {
        epoch0: prev,
        epoch1: last,
        temporalAlpha: 1.0,
        bracketKey0: prev.epochId,
        bracketKey1: last.epochId,
      };
    }
    let idx = 0;
    while (idx + 1 < pool.length && pool[idx + 1].timeMs < sceneTimeMs) {
      idx++;
    }
    const e0 = pool[idx];
    const e1 = pool[Math.min(pool.length - 1, idx + 1)];
    const span = Math.max(1.0, e1.timeMs - e0.timeMs);
    const alpha = clamp01((sceneTimeMs - e0.timeMs) / span);
    return {
      epoch0: e0,
      epoch1: e1,
      temporalAlpha: alpha,
      bracketKey0: e0.epochId,
      bracketKey1: e1.epochId,
    };
  }
}
