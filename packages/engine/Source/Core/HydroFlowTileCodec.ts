/**
 * Binary codecs for streamed ocean current tiles (`CFW1`) and multi-component
 * tidal harmonic tile bundles (`TUV1` wrapping standard `TCG1` payloads).
 *
 * Designed for use inside PMTiles v3 hydrography archives (`FLOW_CURRENTS` and
 * `TIDE_HARMONICS_TCG1`) and offline archive builders without introducing extra
 * container formats.
 *
 * @module Core/HydroFlowTileCodec
 */

export const FLOW_TILE_MAGIC = 0x31574643; // "CFW1" little-endian
export const FLOW_TILE_VERSION = 1;
export const FLOW_TILE_HEADER_BYTES = 20;
export const FLOW_TILE_BYTES_PER_TEXEL = 6; // int16 u, int16 v, u8 turbulence, u8 tidalWeight

export const TIDE_BUNDLE_MAGIC = 0x31565554; // "TUV1" little-endian
export const TIDE_BUNDLE_VERSION = 1;
export const TIDE_BUNDLE_HEADER_BYTES = 24;
const TCG1_MAGIC = 0x31474354; // "TCG1" little-endian

export interface FlowCurrentsTileData {
  width: number;
  height: number;
  sliceCount: number;
  unitsPerMps: number;
  flags: number;
  /** Eastward velocity in m/s (`sliceCount * width * height`, row-major north-to-south). */
  uMps: Float32Array;
  /** Northward velocity in m/s (`sliceCount * width * height`, row-major north-to-south). */
  vMps: Float32Array;
  /** Normalized surface shear/turbulence in `[0, 1]`. */
  turbulence: Float32Array;
  /** Estuarine/shelf tidal current blending weight in `[0, 1]`. */
  tidalWeight: Float32Array;
}

export interface EncodeFlowCurrentsTileInput {
  width: number;
  height: number;
  sliceCount?: number;
  unitsPerMps?: number;
  flags?: number;
  uMps: Float32Array | readonly number[];
  vMps: Float32Array | readonly number[];
  turbulence?: Float32Array | readonly number[];
  tidalWeight?: Float32Array | readonly number[];
}

export interface FlowSampleResult {
  uMps: number;
  vMps: number;
  turbulence: number;
  tidalWeight: number;
  valid: boolean;
}

export interface TideHarmonicsBundleBuffers {
  elevationTcg1: ArrayBuffer | null;
  currentUTcg1: ArrayBuffer | null;
  currentVTcg1: ArrayBuffer | null;
}

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

function toExactArrayBuffer(bytes: Uint8Array | ArrayBuffer): ArrayBuffer {
  if (bytes instanceof ArrayBuffer) {
    return bytes;
  }
  if (bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength) {
    return bytes.buffer as ArrayBuffer;
  }
  return bytes.buffer.slice(
    bytes.byteOffset,
    bytes.byteOffset + bytes.byteLength,
  ) as ArrayBuffer;
}

/**
 * Encodes a 2D (or multi-slice seasonal) ocean current grid into a compact
 * `"CFW1"` binary tile payload (`6` bytes per texel before Zstd compression).
 */
export function encodeFlowCurrentsTile(
  input: EncodeFlowCurrentsTileInput,
): Uint8Array {
  const width = Math.max(1, input.width | 0);
  const height = Math.max(1, input.height | 0);
  const sliceCount = Math.max(1, (input.sliceCount ?? 1) | 0);
  const unitsPerMps = Math.max(
    1,
    Math.min(65535, (input.unitsPerMps ?? 1000) | 0),
  );
  const flags = (input.flags ?? 0) & 0xffff;
  const total = width * height * sliceCount;

  if (input.uMps.length < total || input.vMps.length < total) {
    throw new RangeError(
      `Flow tile velocity arrays shorter than ${total} texels (${width}x${height}x${sliceCount}).`,
    );
  }

  const out = new Uint8Array(
    FLOW_TILE_HEADER_BYTES + total * FLOW_TILE_BYTES_PER_TEXEL,
  );
  const dv = new DataView(out.buffer, out.byteOffset, out.byteLength);
  dv.setUint32(0, FLOW_TILE_MAGIC, true);
  dv.setUint16(4, FLOW_TILE_VERSION, true);
  dv.setUint16(6, width, true);
  dv.setUint16(8, height, true);
  dv.setUint16(10, sliceCount, true);
  dv.setUint16(12, unitsPerMps, true);
  dv.setUint16(14, flags, true);
  dv.setUint32(16, 0, true);

  let pos = FLOW_TILE_HEADER_BYTES;
  for (let i = 0; i < total; i++) {
    const uRaw = Number.isFinite(input.uMps[i]) ? input.uMps[i] : 0.0;
    const vRaw = Number.isFinite(input.vMps[i]) ? input.vMps[i] : 0.0;
    const uQ = clamp(Math.round(uRaw * unitsPerMps), -32767, 32767);
    const vQ = clamp(Math.round(vRaw * unitsPerMps), -32767, 32767);
    const turb = input.turbulence
      ? clamp(Math.round((input.turbulence[i] || 0) * 255), 0, 255)
      : 0;
    const tidalW = input.tidalWeight
      ? clamp(Math.round((input.tidalWeight[i] ?? 1) * 255), 0, 255)
      : 255;

    dv.setInt16(pos, uQ, true);
    dv.setInt16(pos + 2, vQ, true);
    out[pos + 4] = turb;
    out[pos + 5] = tidalW;
    pos += FLOW_TILE_BYTES_PER_TEXEL;
  }
  return out;
}

/**
 * Decodes a `"CFW1"` ocean current tile payload.
 */
export function decodeFlowCurrentsTile(
  bytes: Uint8Array | ArrayBuffer,
): FlowCurrentsTileData {
  const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  if (u8.byteLength < FLOW_TILE_HEADER_BYTES) {
    throw new RangeError("Flow currents tile is truncated (< 20 bytes).");
  }
  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  const magic = dv.getUint32(0, true);
  if (magic !== FLOW_TILE_MAGIC) {
    throw new RangeError(
      `Invalid flow tile magic 0x${magic.toString(16)}; expected "CFW1".`,
    );
  }
  const version = dv.getUint16(4, true);
  if (version !== FLOW_TILE_VERSION) {
    throw new RangeError(`Unsupported flow tile version ${version}.`);
  }
  const width = dv.getUint16(6, true);
  const height = dv.getUint16(8, true);
  const sliceCount = dv.getUint16(10, true);
  const unitsPerMps = dv.getUint16(12, true);
  const flags = dv.getUint16(14, true);
  if (width < 1 || height < 1 || sliceCount < 1 || unitsPerMps < 1) {
    throw new RangeError("Malformed flow currents tile dimensions.");
  }
  const total = width * height * sliceCount;
  const expected = FLOW_TILE_HEADER_BYTES + total * FLOW_TILE_BYTES_PER_TEXEL;
  if (u8.byteLength < expected) {
    throw new RangeError(
      `Flow currents tile truncated: ${u8.byteLength} < ${expected} bytes.`,
    );
  }

  const uMps = new Float32Array(total);
  const vMps = new Float32Array(total);
  const turbulence = new Float32Array(total);
  const tidalWeight = new Float32Array(total);
  const invScale = 1.0 / unitsPerMps;
  const inv255 = 1.0 / 255.0;

  let pos = FLOW_TILE_HEADER_BYTES;
  for (let i = 0; i < total; i++) {
    uMps[i] = dv.getInt16(pos, true) * invScale;
    vMps[i] = dv.getInt16(pos + 2, true) * invScale;
    turbulence[i] = u8[pos + 4] * inv255;
    tidalWeight[i] = u8[pos + 5] * inv255;
    pos += FLOW_TILE_BYTES_PER_TEXEL;
  }

  return {
    width,
    height,
    sliceCount,
    unitsPerMps,
    flags,
    uMps,
    vMps,
    turbulence,
    tidalWeight,
  };
}

/**
 * Bilinearly samples a decoded `FlowCurrentsTileData` at normalized tile
 * coordinates `u in [0, 1]` (west->east), `v in [0, 1]` (north->south), and
 * seasonal phase `seasonPhase01 in [0, 1)`. Zero-allocation when `out` is provided.
 */
export function sampleFlowCurrentsTile(
  tile: FlowCurrentsTileData,
  uNorm: number,
  vNorm: number,
  seasonPhase01: number,
  out: FlowSampleResult,
): FlowSampleResult {
  const w = tile.width;
  const h = tile.height;
  const plane = w * h;
  const x = clamp(uNorm, 0.0, 1.0) * Math.max(0, w - 1);
  const y = clamp(vNorm, 0.0, 1.0) * Math.max(0, h - 1);
  const x0 = Math.floor(x);
  const y0 = Math.floor(y);
  const x1 = Math.min(w - 1, x0 + 1);
  const y1 = Math.min(h - 1, y0 + 1);
  const fx = x - x0;
  const fy = y - y0;
  const w00 = (1.0 - fx) * (1.0 - fy);
  const w10 = fx * (1.0 - fy);
  const w01 = (1.0 - fx) * fy;
  const w11 = fx * fy;

  const idx00 = y0 * w + x0;
  const idx10 = y0 * w + x1;
  const idx01 = y1 * w + x0;
  const idx11 = y1 * w + x1;

  const sc = tile.sliceCount;
  if (sc <= 1) {
    out.uMps =
      tile.uMps[idx00] * w00 +
      tile.uMps[idx10] * w10 +
      tile.uMps[idx01] * w01 +
      tile.uMps[idx11] * w11;
    out.vMps =
      tile.vMps[idx00] * w00 +
      tile.vMps[idx10] * w10 +
      tile.vMps[idx01] * w01 +
      tile.vMps[idx11] * w11;
    out.turbulence =
      tile.turbulence[idx00] * w00 +
      tile.turbulence[idx10] * w10 +
      tile.turbulence[idx01] * w01 +
      tile.turbulence[idx11] * w11;
    out.tidalWeight =
      tile.tidalWeight[idx00] * w00 +
      tile.tidalWeight[idx10] * w10 +
      tile.tidalWeight[idx01] * w01 +
      tile.tidalWeight[idx11] * w11;
    out.valid = true;
    return out;
  }

  const wrapped = ((seasonPhase01 % 1.0) + 1.0) % 1.0;
  const sf = wrapped * sc;
  const s0 = Math.floor(sf) % sc;
  const s1 = (s0 + 1) % sc;
  const st = sf - Math.floor(sf);
  const o0 = s0 * plane;
  const o1 = s1 * plane;

  const u0 =
    tile.uMps[o0 + idx00] * w00 +
    tile.uMps[o0 + idx10] * w10 +
    tile.uMps[o0 + idx01] * w01 +
    tile.uMps[o0 + idx11] * w11;
  const u1 =
    tile.uMps[o1 + idx00] * w00 +
    tile.uMps[o1 + idx10] * w10 +
    tile.uMps[o1 + idx01] * w01 +
    tile.uMps[o1 + idx11] * w11;
  const v0 =
    tile.vMps[o0 + idx00] * w00 +
    tile.vMps[o0 + idx10] * w10 +
    tile.vMps[o0 + idx01] * w01 +
    tile.vMps[o0 + idx11] * w11;
  const v1 =
    tile.vMps[o1 + idx00] * w00 +
    tile.vMps[o1 + idx10] * w10 +
    tile.vMps[o1 + idx01] * w01 +
    tile.vMps[o1 + idx11] * w11;
  const t0 =
    tile.turbulence[o0 + idx00] * w00 +
    tile.turbulence[o0 + idx10] * w10 +
    tile.turbulence[o0 + idx01] * w01 +
    tile.turbulence[o0 + idx11] * w11;
  const t1 =
    tile.turbulence[o1 + idx00] * w00 +
    tile.turbulence[o1 + idx10] * w10 +
    tile.turbulence[o1 + idx01] * w01 +
    tile.turbulence[o1 + idx11] * w11;
  const tw0 =
    tile.tidalWeight[o0 + idx00] * w00 +
    tile.tidalWeight[o0 + idx10] * w10 +
    tile.tidalWeight[o0 + idx01] * w01 +
    tile.tidalWeight[o0 + idx11] * w11;
  const tw1 =
    tile.tidalWeight[o1 + idx00] * w00 +
    tile.tidalWeight[o1 + idx10] * w10 +
    tile.tidalWeight[o1 + idx01] * w01 +
    tile.tidalWeight[o1 + idx11] * w11;

  out.uMps = u0 + (u1 - u0) * st;
  out.vMps = v0 + (v1 - v0) * st;
  out.turbulence = t0 + (t1 - t0) * st;
  out.tidalWeight = tw0 + (tw1 - tw0) * st;
  out.valid = true;
  return out;
}

/**
 * Wraps up to three standard `TCG1` constituent grids (elevation, east tidal
 * current, north tidal current) into a 4-byte-aligned `"TUV1"` tile bundle.
 */
export function encodeTideHarmonicsBundle(input: {
  elevationTcg1?: Uint8Array | ArrayBuffer | null;
  currentUTcg1?: Uint8Array | ArrayBuffer | null;
  currentVTcg1?: Uint8Array | ArrayBuffer | null;
}): Uint8Array {
  const toU8 = (v: Uint8Array | ArrayBuffer | null | undefined): Uint8Array =>
    !v ? new Uint8Array(0) : v instanceof Uint8Array ? v : new Uint8Array(v);
  const eta = toU8(input.elevationTcg1);
  const u = toU8(input.currentUTcg1);
  const v = toU8(input.currentVTcg1);

  const align4 = (n: number): number => (n + 3) & ~3;
  const offEta = TIDE_BUNDLE_HEADER_BYTES;
  const offU = align4(offEta + eta.byteLength);
  const offV = align4(offU + u.byteLength);
  const totalBytes = offV + v.byteLength;

  const out = new Uint8Array(totalBytes);
  const dv = new DataView(out.buffer, out.byteOffset, out.byteLength);
  dv.setUint32(0, TIDE_BUNDLE_MAGIC, true);
  dv.setUint32(4, TIDE_BUNDLE_VERSION, true);
  dv.setUint32(8, eta.byteLength, true);
  dv.setUint32(12, u.byteLength, true);
  dv.setUint32(16, v.byteLength, true);
  dv.setUint32(20, 0, true);

  if (eta.byteLength > 0) {
    out.set(eta, offEta);
  }
  if (u.byteLength > 0) {
    out.set(u, offU);
  }
  if (v.byteLength > 0) {
    out.set(v, offV);
  }
  return out;
}

/**
 * Decodes either a `"TUV1"` multi-component bundle or a bare `"TCG1"` elevation
 * payload into aligned `ArrayBuffer` slices ready for `new TideConstituentGrid()`.
 */
export function decodeTideHarmonicsBundle(
  bytes: Uint8Array | ArrayBuffer,
): TideHarmonicsBundleBuffers {
  const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  if (u8.byteLength < 8) {
    throw new RangeError("Tide harmonics tile payload is truncated.");
  }
  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  const magic = dv.getUint32(0, true);
  if (magic === TCG1_MAGIC) {
    return {
      elevationTcg1: toExactArrayBuffer(u8),
      currentUTcg1: null,
      currentVTcg1: null,
    };
  }
  if (magic !== TIDE_BUNDLE_MAGIC) {
    throw new RangeError(
      `Invalid tide harmonics tile magic 0x${magic.toString(16)}; expected "TUV1" or "TCG1".`,
    );
  }
  if (u8.byteLength < TIDE_BUNDLE_HEADER_BYTES) {
    throw new RangeError("TUV1 header is truncated.");
  }
  const version = dv.getUint32(4, true);
  if (version !== TIDE_BUNDLE_VERSION) {
    throw new RangeError(`Unsupported TUV1 version ${version}.`);
  }
  const etaLen = dv.getUint32(8, true);
  const uLen = dv.getUint32(12, true);
  const vLen = dv.getUint32(16, true);
  const align4 = (n: number): number => (n + 3) & ~3;
  const offEta = TIDE_BUNDLE_HEADER_BYTES;
  const offU = align4(offEta + etaLen);
  const offV = align4(offU + uLen);
  if (offV + vLen > u8.byteLength) {
    throw new RangeError("TUV1 payload exceeds tile byte length.");
  }

  const sliceBuf = (off: number, len: number): ArrayBuffer | null =>
    len > 0
      ? (u8.buffer.slice(
          u8.byteOffset + off,
          u8.byteOffset + off + len,
        ) as ArrayBuffer)
      : null;

  return {
    elevationTcg1: sliceBuf(offEta, etaLen),
    currentUTcg1: sliceBuf(offU, uLen),
    currentVTcg1: sliceBuf(offV, vLen),
  };
}
