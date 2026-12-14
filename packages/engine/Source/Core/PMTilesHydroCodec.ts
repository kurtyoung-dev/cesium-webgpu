/**
 * Hilbert-indexed PMTiles v3 binary codec, varint directory encoder/decoder,
 * synthetic archive builder, and concurrent-stream gzip decompressor.
 * @module Core/PMTilesHydroCodec
 */
export const PMTILES_HEADER_BYTES = 127;
export const PMTILES_MAGIC = "PMTiles";
export const PMTILES_VERSION = 3;
export const PMTilesCompression = Object.freeze({
  UNKNOWN: 0,
  NONE: 1,
  GZIP: 2,
  BROTLI: 3,
  ZSTD: 4,
} as const);
export const PMTilesTileType = Object.freeze({
  UNKNOWN: 0,
  MVT: 1,
  PNG: 2,
  JPEG: 3,
  WEBP: 4,
  AVIF: 5,
  HYDRO_PACKED: 100,
  FLOW_CURRENTS: 101,
  TIDE_HARMONICS_TCG1: 102,
} as const);
export const DEFAULT_HYDRO_PMTILES_CREDIT_HTML =
  "HydroSHEDS HydroLAKES / HydroRIVERS (CC-BY 4.0); GEBCO Bathymetry (CC0)";

const HEADER_U64_KEYS =
  "rootDirOffset,rootDirBytes,jsonMetadataOffset,jsonMetadataBytes,leafDirsOffset,leafDirsBytes,tileDataOffset,tileDataBytes,numAddressedTiles,numTileEntries,numTileContents".split(
    ",",
  );
const HEADER_U8_KEYS =
  "internalCompression,tileCompression,tileType,minZoom,maxZoom".split(",");
const HEADER_DEG_KEYS = "minLonDeg,minLatDeg,maxLonDeg,maxLatDeg".split(",");

export type PMTilesHeader = Record<string, number | boolean> & {
  specVersion: number;
  rootDirOffset: number;
  rootDirBytes: number;
  jsonMetadataOffset: number;
  jsonMetadataBytes: number;
  leafDirsOffset: number;
  leafDirsBytes: number;
  tileDataOffset: number;
  tileDataBytes: number;
  numAddressedTiles: number;
  numTileEntries: number;
  numTileContents: number;
  clustered: boolean;
  internalCompression: number;
  tileCompression: number;
  tileType: number;
  minZoom: number;
  maxZoom: number;
  minLonDeg: number;
  minLatDeg: number;
  maxLonDeg: number;
  maxLatDeg: number;
  centerZoom: number;
  centerLonDeg: number;
  centerLatDeg: number;
};
export type PMTilesEntry = Record<
  "tileId" | "offset" | "length" | "runLength",
  number
>;
export type PMTilesZxy = Record<"z" | "x" | "y", number>;
export type PMTilesDecompressor = (
  b: Uint8Array,
  c: number,
) => Promise<Uint8Array>;
export type PMTilesCompressor = (b: Uint8Array, c: number) => Uint8Array;
export type SyntheticPMTilesTileInput = PMTilesZxy & {
  data: Uint8Array;
  runLength?: number;
};
export interface BuildPMTilesArchiveOptions {
  tiles: SyntheticPMTilesTileInput[];
  leafSize?: number;
  maxRootEntries?: number;
  minZoom?: number;
  maxZoom?: number;
  tileType?: number;
  internalCompression?: number;
  tileCompression?: number;
  compressor?: PMTilesCompressor;
  jsonMetadata?: Record<string, unknown>;
  boundsDeg?: [number, number, number, number];
  centerDeg?: [number, number, number];
}

function rotHilbert(
  s: number,
  xy: [number, number],
  rx: number,
  ry: number,
): void {
  if (ry === 0) {
    if (rx === 1) {
      [xy[0], xy[1]] = [s - 1 - xy[0], s - 1 - xy[1]];
    }
    [xy[0], xy[1]] = [xy[1], xy[0]];
  }
}

export function zxyToTileId(z: number, x: number, y: number): number {
  if (!Number.isInteger(z) || z < 0 || z > 26) {
    throw new RangeError(`PMTiles zoom out of range [0, 26]: ${z}`);
  }
  const dim = 2 ** z;
  if (
    !Number.isInteger(x) ||
    !Number.isInteger(y) ||
    x < 0 ||
    y < 0 ||
    x >= dim ||
    y >= dim
  ) {
    throw new RangeError(`Bad PMTiles z=${z}: (${x}, ${y})`);
  }
  if (z === 0) {
    return 0;
  }
  const xy: [number, number] = [x, y];
  let idx = 0;
  for (let s = dim / 2; s >= 1; s /= 2) {
    const [rx, ry] = [Math.floor(xy[0] / s), Math.floor(xy[1] / s)];
    idx += s * s * ((3 * rx) ^ ry);
    [xy[0], xy[1]] = [xy[0] - s * rx, xy[1] - s * ry];
    rotHilbert(s, xy, rx, ry);
  }
  return (4 ** z - 1) / 3 + idx;
}

export function tileIdToZxy(tileId: number): PMTilesZxy {
  if (!Number.isInteger(tileId) || tileId < 0) {
    throw new RangeError(`Invalid PMTiles tileId: ${tileId}`);
  }
  if (tileId === 0) {
    return { z: 0, x: 0, y: 0 };
  }
  for (let z = 0, acc = 0; z <= 26; z++) {
    const count = 4 ** z;
    if (tileId < acc + count) {
      const xy: [number, number] = [0, 0];
      for (
        let s = 1, t = tileId - acc;
        s < 2 ** z;
        s *= 2, t = Math.floor(t / 4)
      ) {
        const rx = Math.floor(t / 2) % 2;
        const ry = (t % 2) ^ rx;
        rotHilbert(s, xy, rx, ry);
        [xy[0], xy[1]] = [xy[0] + s * rx, xy[1] + s * ry];
      }
      return { z, x: xy[0], y: xy[1] };
    }
    acc += count;
  }
  throw new RangeError(`PMTiles tileId exceeds zoom 26: ${tileId}`);
}

function getU64(v: DataView, off: number): number {
  const val = v.getUint32(off + 4, true) * 4294967296 + v.getUint32(off, true);
  if (!Number.isSafeInteger(val)) {
    throw new RangeError(`uint64 overflow ${off}`);
  }
  return val;
}

function setU64(v: DataView, off: number, val: number): void {
  if (!Number.isSafeInteger(val) || val < 0) {
    throw new RangeError(`Bad uint64: ${val}`);
  }
  v.setUint32(off, val >>> 0, true);
  v.setUint32(off + 4, Math.floor(val / 4294967296) >>> 0, true);
}

export function parsePMTilesHeader(
  bytes: ArrayBuffer | Uint8Array,
): PMTilesHeader {
  const u8 =
    bytes instanceof Uint8Array
      ? bytes
      : new Uint8Array(bytes, 0, bytes.byteLength);
  if (u8.byteLength < PMTILES_HEADER_BYTES) {
    throw new Error(`PMTiles header requires ${PMTILES_HEADER_BYTES} bytes`);
  }
  const magic = new TextDecoder().decode(u8.subarray(0, 7));
  if (magic !== PMTILES_MAGIC) {
    throw new Error(`Invalid PMTiles magic: ${magic}`);
  }
  if (u8[7] !== PMTILES_VERSION) {
    throw new Error(`Unsupported PMTiles version: ${u8[7]}`);
  }
  const v = new DataView(u8.buffer, u8.byteOffset, PMTILES_HEADER_BYTES);
  const out: Record<string, number | boolean> = {
    specVersion: u8[7],
    clustered: u8[96] === 1,
    centerZoom: u8[118],
    centerLonDeg: v.getInt32(119, true) * 1e-7,
    centerLatDeg: v.getInt32(123, true) * 1e-7,
  };
  HEADER_U64_KEYS.forEach((k, i) => (out[k] = getU64(v, 8 + i * 8)));
  HEADER_U8_KEYS.forEach((k, i) => (out[k] = u8[97 + i]));
  HEADER_DEG_KEYS.forEach(
    (k, i) => (out[k] = v.getInt32(102 + i * 4, true) * 1e-7),
  );
  return out as PMTilesHeader;
}

export function serializePMTilesHeader(h: PMTilesHeader): Uint8Array {
  const out = new Uint8Array(PMTILES_HEADER_BYTES);
  const v = new DataView(out.buffer);
  out.set(new TextEncoder().encode(PMTILES_MAGIC), 0);
  out[7] = h.specVersion;
  out[96] = h.clustered ? 1 : 0;
  HEADER_U64_KEYS.forEach((k, i) => setU64(v, 8 + i * 8, h[k] as number));
  HEADER_U8_KEYS.forEach((k, i) => (out[97 + i] = (h[k] as number) & 255));
  HEADER_DEG_KEYS.forEach((k, i) =>
    v.setInt32(102 + i * 4, Math.round((h[k] as number) * 1e7), true),
  );
  out[118] = h.centerZoom & 255;
  v.setInt32(119, Math.round(h.centerLonDeg * 1e7), true);
  v.setInt32(123, Math.round(h.centerLatDeg * 1e7), true);
  return out;
}

function readVarint(buf: Uint8Array, c: { offset: number }): number {
  let val = 0;
  let mult = 1;
  while (c.offset < buf.length) {
    const b = buf[c.offset++];
    val += (b & 127) * mult;
    if (!Number.isSafeInteger(val)) {
      throw new RangeError("PMTiles varint overflow");
    }
    if ((b & 128) === 0) {
      return val;
    }
    mult *= 128;
  }
  throw new Error("Truncated varint in PMTiles directory");
}

function pushVarint(out: number[], val: number): void {
  if (!Number.isSafeInteger(val) || val < 0) {
    throw new RangeError(`Bad varint: ${val}`);
  }
  let rem = val;
  while (rem >= 128) {
    out.push((rem % 128) | 128);
    rem = Math.floor(rem / 128);
  }
  out.push(rem);
}

export function decodePMTilesDirectory(bytes: Uint8Array): PMTilesEntry[] {
  const c = { offset: 0 };
  const n = readVarint(bytes, c);
  const entries: PMTilesEntry[] = new Array(n);
  let lastId = 0;
  for (let i = 0; i < n; i++) {
    lastId += readVarint(bytes, c);
    entries[i] = { tileId: lastId, offset: 0, length: 0, runLength: 0 };
  }
  for (let i = 0; i < n; i++) {
    entries[i].runLength = readVarint(bytes, c);
  }
  for (let i = 0; i < n; i++) {
    entries[i].length = readVarint(bytes, c);
  }
  for (let i = 0; i < n; i++) {
    const r = readVarint(bytes, c);
    const contig = i > 0 && r === 0;
    entries[i].offset = contig
      ? entries[i - 1].offset + entries[i - 1].length
      : r === 0
        ? 0
        : r - 1;
  }
  return entries;
}

export function encodePMTilesDirectory(
  entries: readonly PMTilesEntry[],
): Uint8Array {
  const bytes: number[] = [];
  pushVarint(bytes, entries.length);
  let lastId = 0;
  for (let i = 0; i < entries.length; i++) {
    const d = entries[i].tileId - lastId;
    if (d < 0) {
      throw new Error("PMTiles directory entries must be sorted");
    }
    pushVarint(bytes, d);
    lastId = entries[i].tileId;
  }
  for (let i = 0; i < entries.length; i++) {
    pushVarint(bytes, entries[i].runLength);
  }
  for (let i = 0; i < entries.length; i++) {
    pushVarint(bytes, entries[i].length);
  }
  for (let i = 0; i < entries.length; i++) {
    const contig =
      i > 0 &&
      entries[i].offset === entries[i - 1].offset + entries[i - 1].length;
    pushVarint(bytes, contig ? 0 : entries[i].offset + 1);
  }
  return Uint8Array.from(bytes);
}

export function findPMTilesEntry(
  entries: readonly PMTilesEntry[],
  id: number,
): PMTilesEntry | null {
  let lo = 0;
  let hi = entries.length - 1;
  let cand = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    if (entries[mid].tileId <= id) {
      cand = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  if (cand < 0) {
    return null;
  }
  const e = entries[cand];
  return e.runLength === 0 || id < e.tileId + e.runLength ? e : null;
}

function getNodeZlib():
  | {
      gunzip: (
        b: Uint8Array,
        cb: (e: Error | null, r: Uint8Array) => void,
      ) => void;
      gzipSync: (b: Uint8Array) => Uint8Array;
      zstdDecompress?: (
        b: Uint8Array,
        cb: (e: Error | null, r: Uint8Array) => void,
      ) => void;
      zstdCompressSync?: (b: Uint8Array) => Uint8Array;
    }
  | undefined {
  const g = globalThis as {
    process?: { getBuiltinModule?: (id: string) => unknown };
  };
  return g.process?.getBuiltinModule?.("node:zlib") as ReturnType<
    typeof getNodeZlib
  >;
}

export type PMTilesZstdDecompressorHook = (
  bytes: Uint8Array,
) => Promise<Uint8Array | null> | Uint8Array | null;

let _zstdDecompressorHook: PMTilesZstdDecompressorHook | null = null;

/**
 * Register a pure-Rust WASM Zstandard decompressor hook (wired automatically by
 * `Scene/WasmZstdBridge.js`) without introducing `Core -> Scene` module imports.
 */
export function registerPMTilesZstdDecompressor(
  hook: PMTilesZstdDecompressorHook | null,
): void {
  _zstdDecompressorHook = hook;
}

function decodeSimpleZstdRawOrRle(bytes: Uint8Array): Uint8Array | null {
  if (bytes.byteLength < 5) {
    return null;
  }
  const magic =
    (bytes[0] | (bytes[1] << 8) | (bytes[2] << 16) | (bytes[3] << 24)) >>> 0;
  if (magic !== 0xfd2fb528) {
    return null;
  }
  const fhd = bytes[4];
  const fcsFlag = (fhd >> 6) & 3;
  const singleSegment = ((fhd >> 5) & 1) !== 0;
  const hasChecksum = ((fhd >> 2) & 1) !== 0;
  const dictFlag = fhd & 3;
  let pos = 5 + (singleSegment ? 0 : 1);
  pos += dictFlag === 0 ? 0 : dictFlag === 1 ? 1 : dictFlag === 2 ? 2 : 4;
  pos +=
    fcsFlag === 0
      ? singleSegment
        ? 1
        : 0
      : fcsFlag === 1
        ? 2
        : fcsFlag === 2
          ? 4
          : 8;
  const chunks: Uint8Array[] = [];
  let total = 0;
  let lastBlock = false;
  while (!lastBlock) {
    if (pos + 3 > bytes.byteLength) {
      return null;
    }
    const bh = bytes[pos] | (bytes[pos + 1] << 8) | (bytes[pos + 2] << 16);
    pos += 3;
    lastBlock = (bh & 1) !== 0;
    const bType = (bh >> 1) & 3;
    const bSize = bh >>> 3;
    if (bType === 0) {
      if (pos + bSize > bytes.byteLength) {
        return null;
      }
      chunks.push(bytes.subarray(pos, pos + bSize));
      pos += bSize;
      total += bSize;
    } else if (bType === 1) {
      if (pos + 1 > bytes.byteLength) {
        return null;
      }
      const rle = new Uint8Array(bSize);
      rle.fill(bytes[pos++]);
      chunks.push(rle);
      total += bSize;
    } else {
      return null;
    }
  }
  if (hasChecksum && pos + 4 > bytes.byteLength) {
    return null;
  }
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.byteLength;
  }
  return out;
}

/** Concurrent streaming gzip / WASM Zstandard decompression without Web Streams backpressure stalls. */
export function decompressPMTilesBytes(
  bytes: Uint8Array,
  comp: number,
): Promise<Uint8Array> {
  if (comp === PMTilesCompression.NONE || comp === PMTilesCompression.UNKNOWN) {
    return Promise.resolve(bytes);
  }
  if (comp === PMTilesCompression.GZIP) {
    if (typeof DecompressionStream !== "undefined") {
      const copy = new Uint8Array(bytes.byteLength);
      copy.set(bytes);
      const st = new Blob([copy])
        .stream()
        .pipeThrough(new DecompressionStream("gzip"));
      return new Response(st).arrayBuffer().then((ab) => new Uint8Array(ab));
    }
    const zlib = getNodeZlib();
    if (zlib) {
      return new Promise<Uint8Array>((resolve, reject) => {
        zlib.gunzip(bytes, (e, r) =>
          e
            ? reject(e)
            : resolve(new Uint8Array(r.buffer, r.byteOffset, r.byteLength)),
        );
      });
    }
  }
  if (comp === PMTilesCompression.ZSTD) {
    if (_zstdDecompressorHook) {
      return Promise.resolve(_zstdDecompressorHook(bytes)).then((res) => {
        if (res) {
          return res;
        }
        return Promise.reject(
          new Error("PMTiles ZSTD decompressor hook returned null"),
        );
      });
    }
    if (typeof DecompressionStream !== "undefined") {
      try {
        const ds = new DecompressionStream("zstd" as CompressionFormat);
        const copy = new Uint8Array(bytes.byteLength);
        copy.set(bytes);
        const st = new Blob([copy]).stream().pipeThrough(ds);
        return new Response(st).arrayBuffer().then((ab) => new Uint8Array(ab));
      } catch {
        // Fall through to node:zlib / Raw-RLE decoder
      }
    }
    const zlib = getNodeZlib();
    if (zlib && typeof zlib.zstdDecompress === "function") {
      const zstdFn = zlib.zstdDecompress;
      return new Promise<Uint8Array>((resolve, reject) => {
        zstdFn(bytes, (e, r) =>
          e
            ? reject(e)
            : resolve(new Uint8Array(r.buffer, r.byteOffset, r.byteLength)),
        );
      });
    }
    const simple = decodeSimpleZstdRawOrRle(bytes);
    if (simple) {
      return Promise.resolve(simple);
    }
  }
  return Promise.reject(new Error(`Unsupported PMTiles compression: ${comp}`));
}

function defaultCompress(bytes: Uint8Array, comp: number): Uint8Array {
  if (comp === PMTilesCompression.NONE || comp === PMTilesCompression.UNKNOWN) {
    return bytes;
  }
  const zlib = getNodeZlib();
  if (comp === PMTilesCompression.GZIP && zlib) {
    const r = zlib.gzipSync(bytes);
    return new Uint8Array(r.buffer, r.byteOffset, r.byteLength);
  }
  if (
    comp === PMTilesCompression.ZSTD &&
    zlib &&
    typeof zlib.zstdCompressSync === "function"
  ) {
    const r = zlib.zstdCompressSync(bytes);
    return new Uint8Array(r.buffer, r.byteOffset, r.byteLength);
  }
  throw new Error(
    `Provide options.compressor for PMTiles compression: ${comp}`,
  );
}

function bytesEq(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) {
    return false;
  }
  for (let i = 0; i < a.byteLength; i++) {
    if (a[i] !== b[i]) {
      return false;
    }
  }
  return true;
}

export function buildPMTilesArchive(
  options: BuildPMTilesArchiveOptions,
): Uint8Array {
  const iComp = options.internalCompression ?? PMTilesCompression.NONE;
  const tComp = options.tileCompression ?? PMTilesCompression.NONE;
  const compFn = options.compressor ?? defaultCompress;
  const pack = (raw: Uint8Array, c: number): Uint8Array =>
    c === PMTilesCompression.NONE || c === PMTilesCompression.UNKNOWN
      ? raw
      : compFn(raw, c);
  const sorted = [...options.tiles]
    .map((t) => ({
      id: zxyToTileId(t.z, t.x, t.y),
      z: t.z,
      data: t.data,
      run: Math.max(1, Math.trunc(t.runLength ?? 1)),
    }))
    .sort((a, b) => a.id - b.id);

  let minZ = options.minZoom ?? 255,
    maxZ = options.maxZoom ?? 0,
    tOff = 0,
    addressed = 0;
  const entries: PMTilesEntry[] = [],
    chunks: Uint8Array[] = [];
  const buckets = new Map<
    string,
    Array<{ offset: number; length: number; bytes: Uint8Array }>
  >();

  for (const it of sorted) {
    minZ = Math.min(minZ, it.z);
    maxZ = Math.max(maxZ, it.z);
    const cTile = pack(it.data, tComp);
    let h = 0x811c9dc5;
    for (let i = 0; i < cTile.byteLength; i++) {
      h = Math.imul(h ^ cTile[i], 0x01000193) >>> 0;
    }
    const key = `${cTile.byteLength}:${h}`,
      bucket = buckets.get(key);
    let stored = bucket?.find((c) => bytesEq(c.bytes, cTile));
    if (!stored) {
      stored = { offset: tOff, length: cTile.byteLength, bytes: cTile };
      if (bucket) {
        bucket.push(stored);
      } else {
        buckets.set(key, [stored]);
      }
      chunks.push(cTile);
      tOff += cTile.byteLength;
    }
    entries.push({
      tileId: it.id,
      offset: stored.offset,
      length: stored.length,
      runLength: it.run,
    });
    addressed += it.run;
  }
  if (sorted.length === 0) {
    minZ = options.minZoom ?? 0;
    maxZ = options.maxZoom ?? 0;
  }

  let rootBytes: Uint8Array,
    leafOff = 0;
  const leafChunks: Uint8Array[] = [],
    leafSz = options.leafSize ?? 0;
  const maxRoot = options.maxRootEntries ?? leafSz;
  if (
    leafSz > 0 &&
    entries.length > Math.max(1, maxRoot > 0 ? maxRoot : leafSz)
  ) {
    const ptrs: PMTilesEntry[] = [];
    for (let i = 0; i < entries.length; i += leafSz) {
      const slice = entries.slice(i, i + leafSz);
      const leaf = pack(encodePMTilesDirectory(slice), iComp);
      ptrs.push({
        tileId: slice[0].tileId,
        offset: leafOff,
        length: leaf.byteLength,
        runLength: 0,
      });
      leafChunks.push(leaf);
      leafOff += leaf.byteLength;
    }
    rootBytes = pack(encodePMTilesDirectory(ptrs), iComp);
  } else {
    rootBytes = pack(encodePMTilesDirectory(entries), iComp);
  }

  const defMeta = {
    name: "planetary-hydro-clipmap",
    attribution: DEFAULT_HYDRO_PMTILES_CREDIT_HTML,
  };
  const metaBytes = pack(
    new TextEncoder().encode(JSON.stringify(options.jsonMetadata ?? defMeta)),
    iComp,
  );
  const rootOff = PMTILES_HEADER_BYTES,
    metaOff = rootOff + rootBytes.byteLength;
  const leafStart = metaOff + metaBytes.byteLength,
    tileStart = leafStart + leafOff;
  const [minLonDeg, minLatDeg, maxLonDeg, maxLatDeg] = options.boundsDeg ?? [
    -180, -90, 180, 90,
  ];
  const [centerZoom, centerLonDeg, centerLatDeg] = options.centerDeg ?? [
    minZ,
    0,
    0,
  ];
  const u64Vals = [
    rootOff,
    rootBytes.byteLength,
    metaOff,
    metaBytes.byteLength,
    leafStart,
    leafOff,
    tileStart,
    tOff,
    addressed,
    entries.length,
    chunks.length,
  ];
  const u8Vals = [
    iComp,
    tComp,
    options.tileType ?? PMTilesTileType.HYDRO_PACKED,
    minZ,
    maxZ,
  ];
  const degVals = [minLonDeg, minLatDeg, maxLonDeg, maxLatDeg];
  const hdrObj: Record<string, number | boolean> = {
    specVersion: PMTILES_VERSION,
    clustered: true,
    centerZoom,
    centerLonDeg,
    centerLatDeg,
  };
  HEADER_U64_KEYS.forEach((k, i) => (hdrObj[k] = u64Vals[i]));
  HEADER_U8_KEYS.forEach((k, i) => (hdrObj[k] = u8Vals[i]));
  HEADER_DEG_KEYS.forEach((k, i) => (hdrObj[k] = degVals[i]));
  const archive = new Uint8Array(tileStart + tOff);
  archive.set(serializePMTilesHeader(hdrObj as PMTilesHeader), 0);
  archive.set(rootBytes, rootOff);
  archive.set(metaBytes, metaOff);
  let cur = leafStart;
  for (const lf of leafChunks) {
    archive.set(lf, cur);
    cur += lf.byteLength;
  }
  cur = tileStart;
  for (const ch of chunks) {
    archive.set(ch, cur);
    cur += ch.byteLength;
  }
  return archive;
}

let _wasmHilbertBatch:
  | ((
      zArray: Uint8Array,
      xArray: Uint32Array,
      yArray: Uint32Array,
      out: Float64Array,
    ) => boolean)
  | null = null;

/**
 * Registers a Scene-layer WASM batch PMTiles Hilbert converter, keeping `Core/`
 * free of `Scene/` imports.
 */
export function registerPMTilesWasmHilbertBatch(
  fn:
    | ((
        zArray: Uint8Array,
        xArray: Uint32Array,
        yArray: Uint32Array,
        out: Float64Array,
      ) => boolean)
    | null,
): void {
  _wasmHilbertBatch = fn;
}

/**
 * Batch-convert XYZ coordinates to PMTiles v3 Hilbert tile IDs (`NaN` for invalid
 * zoom/coordinates), accelerating batches `>= 64` via the registered WASM kernel.
 */
export function zxyToTileIdBatch(
  zArray: Uint8Array,
  xArray: Uint32Array,
  yArray: Uint32Array,
): Float64Array {
  const count = Math.min(zArray.length, xArray.length, yArray.length);
  const out = new Float64Array(count);
  if (count === 0) {
    return out;
  }
  if (count >= 64 && _wasmHilbertBatch?.(zArray, xArray, yArray, out)) {
    return out;
  }

  for (let i = 0; i < count; i++) {
    try {
      out[i] = zxyToTileId(zArray[i], xArray[i], yArray[i]);
    } catch {
      out[i] = Number.NaN;
    }
  }
  return out;
}

export default Object.freeze({
  PMTILES_HEADER_BYTES,
  PMTILES_MAGIC,
  PMTILES_VERSION,
  PMTilesCompression,
  PMTilesTileType,
  DEFAULT_HYDRO_PMTILES_CREDIT_HTML,
  zxyToTileId,
  zxyToTileIdBatch,
  tileIdToZxy,
  parsePMTilesHeader,
  serializePMTilesHeader,
  decodePMTilesDirectory,
  encodePMTilesDirectory,
  findPMTilesEntry,
  decompressPMTilesBytes,
  registerPMTilesZstdDecompressor,
  registerPMTilesWasmHilbertBatch,
  buildPMTilesArchive,
});
