#!/usr/bin/env node
/**
 * @purpose Bakes the 0.5-degree Public-Domain Ocean/Sea vs. Inland Water Basin Tensor (`OBT1` RGBA8) from bundled Natural Earth assets.
 * @status ACTIVE
 *
 * Deterministic 100% Public-Domain offline builder producing
 * `packages/engine/Source/Assets/WaterMask/globalOceanBasinTensor.bin`
 * (`OBT1` magic `0x3154424f`, 12-byte header + 720x360 RGBA8 = 1,036,812 bytes)
 * solely from already-bundled assets:
 *   1. `Assets/WaterMask/ne50mCoastlines.bin` (connected-ocean BFS + 8-ray coastal fetch)
 *   2. `Assets/WaterMask/ne10mLakes.bin` (canonical inland lake waterTypeCode)
 *   3. `Assets/WaterMask/ne10mRivers.bin` (river mouths & inland river basin code 9)
 *   4. `Assets/WaterMask/globalBathymetryTensor.bin` (shelf-gradient beach-width prior)
 *
 * Channel packing (`RGBA8`, zero schema collision with `GlobeTerrain` / `LakeWaterClassificationProvider`):
 *   - R: Ocean/Sea basin membership (`0` strictly inland/endorheic; `255` connected world ocean/sea)
 *   - G: 8-ray coastal wave-exposure / fetch index (`0` inland/enclosed -> `255` exposed surf coast)
 *   - B: Existing canonical waterTypeCode (`0=ocean/unclassified`, `1=freshwater lake`,
 *        `2=glacial`, `3=rift`, `4=hypersaline`, `6=swamp/estuary`, `7=reservoir`, `9=river`)
 *   - A: Coastal shelf slope / sandy beach-width prior (`0` inland/sheer cliff -> `255` wide sandy beach)
 *
 * Usage:
 *   node Tools/build-ocean-basin-tensor.mjs               # write bundled file
 *   node Tools/build-ocean-basin-tensor.mjs --out <file>  # write elsewhere
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = import.meta.url.startsWith("file:")
  ? path.dirname(fileURLToPath(import.meta.url))
  : path.resolve("Tools");
const ROOT = path.resolve(__dirname, "..");

const COAST_PATH = path.join(
  ROOT,
  "packages/engine/Source/Assets/WaterMask/ne50mCoastlines.bin",
);
const LAKES_PATH = path.join(
  ROOT,
  "packages/engine/Source/Assets/WaterMask/ne10mLakes.bin",
);
const RIVERS_PATH = path.join(
  ROOT,
  "packages/engine/Source/Assets/WaterMask/ne10mRivers.bin",
);
const BATHY_PATH = path.join(
  ROOT,
  "packages/engine/Source/Assets/WaterMask/globalBathymetryTensor.bin",
);
const OUT_PATH = path.join(
  ROOT,
  "packages/engine/Source/Assets/WaterMask/globalOceanBasinTensor.bin",
);

export const MAGIC_OBT1 = 0x3154424f; // "OBT1"
const MAGIC_LWM1 = 0x314d574c;
const MAGIC_LWM2 = 0x324d574c;
const MAGIC_NE1R = 0x5231454e;
const MAGIC_GBT1 = 0x31544247;

export const OBT_WIDTH = 720;
export const OBT_HEIGHT = 360;
const SUB = 4; // 4x4 sub-cell sampling (0.125 deg ~13 km) for crisp coastal bays & peninsulas
const SUB_W = OBT_WIDTH * SUB;
const SUB_H = OBT_HEIGHT * SUB;

function clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v;
}

function parseLwmPolygons(buf) {
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const magic = view.getUint32(0, true);
  const isV2 = magic === MAGIC_LWM2;
  if (!isV2 && magic !== MAGIC_LWM1) {
    throw new Error(`Invalid LWM magic: 0x${magic.toString(16)}`);
  }
  const count = view.getUint32(4, true);
  let off = 8;
  const polys = new Array(count);
  for (let p = 0; p < count; p++) {
    let west,
      south,
      east,
      north,
      waterTypeCode = 1,
      ringCount;
    if (isV2) {
      west = view.getFloat32(off, true);
      south = view.getFloat32(off + 4, true);
      east = view.getFloat32(off + 8, true);
      north = view.getFloat32(off + 12, true);
      waterTypeCode = view.getUint8(off + 16);
      ringCount = view.getUint16(off + 18, true);
      off += 20;
    } else {
      west = view.getFloat64(off, true);
      south = view.getFloat64(off + 8, true);
      east = view.getFloat64(off + 16, true);
      north = view.getFloat64(off + 24, true);
      ringCount = view.getUint32(off + 32, true);
      off += 36;
    }
    const lonSpan = (east - west) / 65535.0;
    const latSpan = (north - south) / 65535.0;
    const rings = new Array(ringCount);
    for (let r = 0; r < ringCount; r++) {
      const vc = view.getUint32(off, true);
      off += 4;
      const ring = new Float64Array(vc * 2);
      for (let i = 0; i < vc; i++) {
        ring[i * 2] = west + view.getUint16(off, true) * lonSpan;
        ring[i * 2 + 1] = south + view.getUint16(off + 2, true) * latSpan;
        off += 4;
      }
      rings[r] = ring;
    }
    polys[p] = { west, south, east, north, waterTypeCode, rings };
  }
  return polys;
}

function parseNe1rRivers(buf) {
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  if (view.getUint32(0, true) !== MAGIC_NE1R) {
    throw new Error("Invalid NE1R magic");
  }
  const count = view.getUint32(4, true);
  let off = 8;
  const rivers = new Array(count);
  for (let r = 0; r < count; r++) {
    const west = view.getFloat64(off, true);
    const south = view.getFloat64(off + 8, true);
    const east = view.getFloat64(off + 16, true);
    const north = view.getFloat64(off + 24, true);
    off += 32;
    const baseHalfWidthRad = view.getFloat32(off, true);
    off += 4;
    const rawVc = view.getUint32(off, true);
    off += 4;
    const vc = rawVc & 0x0fffffff;
    const strahler = (rawVc >>> 28) & 0x0f || 6;
    const lonSpan = (east - west) / 65535.0;
    const latSpan = (north - south) / 65535.0;
    const coords = new Float64Array(vc * 2);
    for (let i = 0; i < vc; i++) {
      coords[i * 2] = west + view.getUint16(off, true) * lonSpan;
      coords[i * 2 + 1] = south + view.getUint16(off + 2, true) * latSpan;
      off += 6;
    }
    rivers[r] = {
      west,
      south,
      east,
      north,
      baseHalfWidthRad,
      strahler,
      coords,
    };
  }
  return rivers;
}

function pointInPolygonEvenOdd(lon, lat, poly) {
  if (
    lon < poly.west ||
    lon > poly.east ||
    lat < poly.south ||
    lat > poly.north
  ) {
    return false;
  }
  let inside = false;
  for (let r = 0; r < poly.rings.length; r++) {
    const ring = poly.rings[r];
    const n = ring.length >>> 1;
    for (let i = 0, j = n - 1; i < n; j = i++) {
      const xi = ring[i * 2];
      const yi = ring[i * 2 + 1];
      const xj = ring[j * 2];
      const yj = ring[j * 2 + 1];
      if (yi > lat !== yj > lat) {
        const xInt = xi + ((lat - yi) * (xj - xi)) / (yj - yi);
        if (lon < xInt) {
          inside = !inside;
        }
      }
    }
  }
  return inside;
}

function rasterizeLandSubGrid(coastPolys) {
  // Build coarse 36x18 spatial buckets for fast polygon lookup.
  const BCOLS = 36;
  const BROWS = 18;
  const buckets = Array.from({ length: BCOLS * BROWS }, () => []);
  for (let i = 0; i < coastPolys.length; i++) {
    const p = coastPolys[i];
    const c0 = clamp(
      Math.floor(((p.west + Math.PI) / (2 * Math.PI)) * BCOLS),
      0,
      BCOLS - 1,
    );
    const c1 = clamp(
      Math.floor(((p.east + Math.PI) / (2 * Math.PI)) * BCOLS),
      0,
      BCOLS - 1,
    );
    const r0 = clamp(
      Math.floor(((Math.PI * 0.5 - p.north) / Math.PI) * BROWS),
      0,
      BROWS - 1,
    );
    const r1 = clamp(
      Math.floor(((Math.PI * 0.5 - p.south) / Math.PI) * BROWS),
      0,
      BROWS - 1,
    );
    for (let r = r0; r <= r1; r++) {
      for (let c = c0; c <= c1; c++) {
        buckets[r * BCOLS + c].push(i);
      }
    }
  }
  const isLand = new Uint8Array(SUB_W * SUB_H);
  for (let sy = 0; sy < SUB_H; sy++) {
    const lat = Math.PI * 0.5 - ((sy + 0.5) / SUB_H) * Math.PI;
    const br = clamp(Math.floor((sy / SUB_H) * BROWS), 0, BROWS - 1);
    const rowOff = sy * SUB_W;
    for (let sx = 0; sx < SUB_W; sx++) {
      const lon = -Math.PI + ((sx + 0.5) / SUB_W) * (2 * Math.PI);
      const bc = clamp(Math.floor((sx / SUB_W) * BCOLS), 0, BCOLS - 1);
      const cand = buckets[br * BCOLS + bc];
      let land = 0;
      for (let k = 0; k < cand.length; k++) {
        if (pointInPolygonEvenOdd(lon, lat, coastPolys[cand[k]])) {
          land = 1;
          break;
        }
      }
      isLand[rowOff + sx] = land;
    }
  }
  return isLand;
}

function floodFillConnectedOceans(isLandSub) {
  // Connected-component BFS over 0.25-deg water cells seeded ONLY in connected
  // world oceans and connected marginal seas whose narrow straits can pinch at
  // 0.25 deg (Gibraltar, Bosporus, Bab-el-Mandeb, Hormuz, Danish Straits).
  // Endorheic basins (Caspian, Aral, Dead Sea, Salton Sea, Great Lakes, Lake
  // Tahoe, Lake Geneva, Lake Baikal, Lake Victoria, Lake Eyre) are NEVER seeded.
  const seedsDeg = [
    [-140.0, 0.0], // Pacific
    [-159.5, 22.5], // Central Pacific / Kauai
    [-30.0, 0.0], // Atlantic
    [80.0, -15.0], // Indian
    [0.0, 85.0], // Arctic
    [0.0, -65.0], // Southern
    [15.0, 35.0], // Mediterranean
    [34.0, 43.0], // Black Sea
    [38.0, 20.0], // Red Sea
    [51.0, 26.0], // Persian Gulf
    [19.0, 58.0], // Baltic Sea
    [-85.0, 60.0], // Hudson Bay
    [135.0, 40.0], // Sea of Japan
    [-110.0, 26.0], // Gulf of California
    [-122.42, 37.82], // San Francisco Bay (narrow Golden Gate strait)
  ];

  const oceanSub = new Uint8Array(SUB_W * SUB_H);
  const queue = new Int32Array(SUB_W * SUB_H);
  let head = 0;
  let tail = 0;

  for (const [lonDeg, latDeg] of seedsDeg) {
    const sx = clamp(
      Math.floor(((lonDeg + 180.0) / 360.0) * SUB_W),
      0,
      SUB_W - 1,
    );
    const sy = clamp(
      Math.floor(((90.0 - latDeg) / 180.0) * SUB_H),
      0,
      SUB_H - 1,
    );
    const idx = sy * SUB_W + sx;
    if (isLandSub[idx] === 0 && oceanSub[idx] === 0) {
      oceanSub[idx] = 1;
      queue[tail++] = idx;
    }
  }

  while (head < tail) {
    const cur = queue[head++];
    const cy = Math.floor(cur / SUB_W);
    const cx = cur - cy * SUB_W;
    // 4-connected BFS with periodic E-W longitude wrap.
    const nxL = cx === 0 ? SUB_W - 1 : cx - 1;
    const nxR = cx === SUB_W - 1 ? 0 : cx + 1;
    const neighbors = [
      cy * SUB_W + nxL,
      cy * SUB_W + nxR,
      cy > 0 ? (cy - 1) * SUB_W + cx : -1,
      cy + 1 < SUB_H ? (cy + 1) * SUB_W + cx : -1,
    ];
    for (let k = 0; k < 4; k++) {
      const nIdx = neighbors[k];
      if (nIdx >= 0 && isLandSub[nIdx] === 0 && oceanSub[nIdx] === 0) {
        oceanSub[nIdx] = 1;
        queue[tail++] = nIdx;
      }
    }
  }
  return oceanSub;
}

export function buildOceanBasinTensorBytes() {
  const coastPolys = parseLwmPolygons(fs.readFileSync(COAST_PATH));
  const lakePolys = parseLwmPolygons(fs.readFileSync(LAKES_PATH));
  const rivers = parseNe1rRivers(fs.readFileSync(RIVERS_PATH));
  const bathyBuf = fs.readFileSync(BATHY_PATH);
  const bathyView = new DataView(
    bathyBuf.buffer,
    bathyBuf.byteOffset,
    bathyBuf.byteLength,
  );
  if (bathyView.getUint32(0, true) !== MAGIC_GBT1) {
    throw new Error("Invalid globalBathymetryTensor.bin magic");
  }
  const bathyRgba = new Uint8Array(
    bathyBuf.buffer,
    bathyBuf.byteOffset + 12,
    OBT_WIDTH * OBT_HEIGHT * 4,
  );

  // 1. 0.25-deg land mask & connected-ocean BFS.
  const isLandSub = rasterizeLandSubGrid(coastPolys);
  const oceanSub = floodFillConnectedOceans(isLandSub);

  // Aggregate 4x4 sub-cells onto the 720x360 grid.
  const oceanCount = new Uint8Array(OBT_WIDTH * OBT_HEIGHT);
  const isOceanCell = new Uint8Array(OBT_WIDTH * OBT_HEIGHT);
  for (let y = 0; y < OBT_HEIGHT; y++) {
    const sy0 = y * SUB;
    for (let x = 0; x < OBT_WIDTH; x++) {
      const sx0 = x * SUB;
      let cnt = 0;
      for (let dy = 0; dy < SUB; dy++) {
        const sRow = (sy0 + dy) * SUB_W + sx0;
        for (let dx = 0; dx < SUB; dx++) {
          cnt += oceanSub[sRow + dx];
        }
      }
      const idx = y * OBT_WIDTH + x;
      oceanCount[idx] = cnt;
      // Any cell containing at least one connected-ocean 0.125-deg sub-sample
      // straddles or lies inside connected world ocean/sea.
      if (cnt > 0) {
        isOceanCell[idx] = 1;
      }
    }
  }

  // 2. Canonical inland lake & river codes (B channel) + river-mouth sediment boost.
  const inlandCode = new Uint8Array(OBT_WIDTH * OBT_HEIGHT);
  const riverSediment = new Uint8Array(OBT_WIDTH * OBT_HEIGHT);
  // Rasterize lake polygons onto 720x360 cells (skip coral reefs code === 8).
  for (let i = 0; i < lakePolys.length; i++) {
    const p = lakePolys[i];
    if (p.waterTypeCode === 8) continue;
    const code = clamp(p.waterTypeCode || 1, 1, 7);
    const x0 = clamp(
      Math.floor(((p.west + Math.PI) / (2 * Math.PI)) * OBT_WIDTH),
      0,
      OBT_WIDTH - 1,
    );
    const x1 = clamp(
      Math.floor(((p.east + Math.PI) / (2 * Math.PI)) * OBT_WIDTH),
      0,
      OBT_WIDTH - 1,
    );
    const y0 = clamp(
      Math.floor(((Math.PI * 0.5 - p.north) / Math.PI) * OBT_HEIGHT),
      0,
      OBT_HEIGHT - 1,
    );
    const y1 = clamp(
      Math.floor(((Math.PI * 0.5 - p.south) / Math.PI) * OBT_HEIGHT),
      0,
      OBT_HEIGHT - 1,
    );
    for (let y = y0; y <= y1; y++) {
      for (let x = x0; x <= x1; x++) {
        const idx = y * OBT_WIDTH + x;
        if (isOceanCell[idx]) continue;
        // 4x4 sub-cell test so compact alpine lakes (Tahoe, Geneva) register cleanly.
        let hit = false;
        for (let dy = 0; dy < SUB && !hit; dy++) {
          const lat = Math.PI * 0.5 - ((y * SUB + dy + 0.5) / SUB_H) * Math.PI;
          for (let dx = 0; dx < SUB; dx++) {
            const lon =
              -Math.PI + ((x * SUB + dx + 0.5) / SUB_W) * (2 * Math.PI);
            if (pointInPolygonEvenOdd(lon, lat, p)) {
              hit = true;
              break;
            }
          }
        }
        if (hit) {
          inlandCode[idx] = code;
        }
      }
    }
  }
  // Mark river cells (code = 9 where not ocean/lake) and river-mouth coastal sediment.
  for (let r = 0; r < rivers.length; r++) {
    const rv = rivers[r];
    const n = rv.coords.length >>> 1;
    for (let i = 0; i < n; i++) {
      const lon = rv.coords[i * 2];
      const lat = rv.coords[i * 2 + 1];
      const x = clamp(
        Math.floor(((lon + Math.PI) / (2 * Math.PI)) * OBT_WIDTH),
        0,
        OBT_WIDTH - 1,
      );
      const y = clamp(
        Math.floor(((Math.PI * 0.5 - lat) / Math.PI) * OBT_HEIGHT),
        0,
        OBT_HEIGHT - 1,
      );
      const idx = y * OBT_WIDTH + x;
      if (!isOceanCell[idx] && inlandCode[idx] === 0) {
        inlandCode[idx] = 9;
      }
      if (i === 0 || i === n - 1) {
        for (let dy = -1; dy <= 1; dy++) {
          const yy = y + dy;
          if (yy < 0 || yy >= OBT_HEIGHT) continue;
          for (let dx = -1; dx <= 1; dx++) {
            const xx = (x + dx + OBT_WIDTH) % OBT_WIDTH;
            const nIdx = yy * OBT_WIDTH + xx;
            riverSediment[nIdx] = Math.min(
              255,
              riverSediment[nIdx] + rv.strahler * 12,
            );
          }
        }
      }
    }
  }

  // 3. Cast 8-ray coastal wave-exposure / fetch index (G) & shelf beach-width prior (A).
  const DIRS = [
    [1, 0],
    [1, 1],
    [0, 1],
    [-1, 1],
    [-1, 0],
    [-1, -1],
    [0, -1],
    [1, -1],
  ];
  const MAX_FETCH_STEPS = 12; // ~660 km
  const out = new Uint8Array(12 + OBT_WIDTH * OBT_HEIGHT * 4);
  const hdr = new DataView(out.buffer, out.byteOffset, 12);
  hdr.setUint32(0, MAGIC_OBT1, true);
  hdr.setUint16(4, OBT_WIDTH, true);
  hdr.setUint16(6, OBT_HEIGHT, true);
  hdr.setUint32(8, 1, true); // flags = 1 (RGBA8)

  for (let y = 0; y < OBT_HEIGHT; y++) {
    const latRad = Math.PI * 0.5 - ((y + 0.5) / OBT_HEIGHT) * Math.PI;
    const cosLat = Math.max(0.15, Math.cos(latRad));
    for (let x = 0; x < OBT_WIDTH; x++) {
      const idx = y * OBT_WIDTH + x;
      const o = 12 + idx * 4;
      const oc = oceanCount[idx];

      if (oc === 0) {
        // Strictly inland / endorheic basin: 0 ocean membership, 0 fetch exposure.
        out[o] = 0;
        out[o + 1] = 0;
        out[o + 2] = inlandCode[idx];
        out[o + 3] = 0;
        continue;
      }

      // Ocean membership: 255 on open ocean/coast, 224 on narrow coastal straddle.
      const rByte = oc >= 4 ? 255 : 224;

      // 8-ray open-ocean fetch exposure (weight longest unobstructed swell corridor + mean).
      let sumSteps = 0;
      let maxSteps = 0;
      for (let d = 0; d < 8; d++) {
        const dx = DIRS[d][0];
        const dy = DIRS[d][1];
        let steps = 0;
        for (let s = 1; s <= MAX_FETCH_STEPS; s++) {
          const yy = y + dy * s;
          if (yy < 0 || yy >= OBT_HEIGHT) break;
          const xx = (x + dx * s + OBT_WIDTH) % OBT_WIDTH;
          if (oceanCount[yy * OBT_WIDTH + xx] === 0) break;
          steps = s;
        }
        sumSteps += steps;
        if (steps > maxSteps) maxSteps = steps;
      }
      const meanFrac = sumSteps / (8.0 * MAX_FETCH_STEPS);
      const maxFrac = maxSteps / MAX_FETCH_STEPS;
      // Emphasize dominant open-swell corridor so exposed coasts (Hanalei, Biarritz)
      // score >= 0.78 while sheltered bays/fjords stay low (0.15..0.45).
      const fetch01 = clamp(maxFrac * 0.65 + meanFrac * 0.35, 0.08, 1.0);
      const gByte = Math.round(fetch01 * 255);

      // Coastal slope / beach-width prior from bathymetry shelf depth & river sediment.
      const bOff = idx * 4;
      const dCenter = bathyRgba[bOff] / 255.0;
      const dLeft =
        bathyRgba[(y * OBT_WIDTH + ((x - 1 + OBT_WIDTH) % OBT_WIDTH)) * 4] /
        255.0;
      const dRight =
        bathyRgba[(y * OBT_WIDTH + ((x + 1) % OBT_WIDTH)) * 4] / 255.0;
      const dUp = bathyRgba[(Math.max(0, y - 1) * OBT_WIDTH + x) * 4] / 255.0;
      const dDown =
        bathyRgba[(Math.min(OBT_HEIGHT - 1, y + 1) * OBT_WIDTH + x) * 4] /
        255.0;
      const grad = Math.hypot((dRight - dLeft) / cosLat, dDown - dUp);
      const gentleShelf = clamp(1.0 - grad * 3.8, 0.15, 1.0);
      const sedBoost = (riverSediment[idx] / 255.0) * 0.35;
      const shallowCoastBonus = dCenter < 0.18 ? 0.25 : 0.0;
      const beachPrior = clamp(
        gentleShelf * 0.68 + sedBoost + shallowCoastBonus,
        0.1,
        1.0,
      );

      out[o] = rByte;
      out[o + 1] = gByte;
      out[o + 2] = 0; // canonical ocean/unclassified
      out[o + 3] = Math.round(beachPrior * 255);
    }
  }
  return out;
}

if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  const outIdx = process.argv.indexOf("--out");
  const target =
    outIdx >= 0 && process.argv[outIdx + 1]
      ? path.resolve(process.argv[outIdx + 1])
      : OUT_PATH;
  const bytes = buildOceanBasinTensorBytes();
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, bytes);

  // Print deterministic sanity checks across flagship beaches & endorheic lakes.
  const sample = (lonDeg, latDeg) => {
    const x = clamp(
      Math.floor(((lonDeg + 180) / 360) * OBT_WIDTH),
      0,
      OBT_WIDTH - 1,
    );
    const y = clamp(
      Math.floor(((90 - latDeg) / 180) * OBT_HEIGHT),
      0,
      OBT_HEIGHT - 1,
    );
    const o = 12 + (y * OBT_WIDTH + x) * 4;
    return {
      R_ocean: bytes[o],
      G_fetch: +(bytes[o + 1] / 255).toFixed(2),
      B_code: bytes[o + 2],
      A_beach: +(bytes[o + 3] / 255).toFixed(2),
    };
  };
  console.log(
    `Wrote ${target} (${bytes.byteLength.toLocaleString("en-US")} bytes)`,
  );
  for (const [name, lon, lat] of [
    ["Hanalei Bay", -159.5, 22.21],
    ["Biarritz", -1.56, 43.48],
    ["SF Bay", -122.42, 37.82],
    ["Reykjavik", -21.94, 64.15],
    ["Lake Tahoe", -120.03, 39.09],
    ["Lake Geneva", 6.55, 46.44],
    ["Caspian Sea", 51.0, 42.0],
    ["Dead Sea", 35.5, 31.5],
    ["Lake Superior", -87.0, 47.7],
    ["Amazon Basin", -60.0, -3.1],
  ]) {
    console.log(" ", name.padEnd(15), JSON.stringify(sample(lon, lat)));
  }
}
