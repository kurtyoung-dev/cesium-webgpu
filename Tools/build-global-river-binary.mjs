#!/usr/bin/env node
// build-global-river-binary.mjs
// @purpose Generates the packed NE1R global river & delta centerlines binary (packages/engine/Source/Assets/WaterMask/ne10mRivers.bin) for RiverWaterClassificationProvider.
// @status ACTIVE
//
// Converts the Natural Earth 1:10m rivers + lake centerlines (PUBLIC DOMAIN) into
// the compact NE1R binary (`packages/engine/Source/Assets/WaterMask/ne10mRivers.bin`)
// consumed by `RiverWaterClassificationProvider` (`globe.riverWaterMask`).
//
// By default (and under `--input`), ONLY public-domain Natural Earth polylines are
// written, with Lake Centerline features excluded and physical half-widths calibrated
// from `scalerank`, `min_zoom`, major trunk names, and delta/distributary branch
// detection.
//
// The 22 embedded `CANONICAL_WORLD_RIVERS` trunks are AUTHORED approximations: their
// coordinate tables and mouth half-widths were typed in by hand in this repository
// and are written ONLY when `--fallback-canonical` is explicitly passed.
//
// Failure behaviour: the build never writes a silent canonical-only file. If the
// Natural Earth download fails (or `--input` cannot be read) the tool prints the
// error and exits non-zero without writing. A canonical-only file is written only
// when `--fallback-canonical` is passed, and the tool prints a banner saying so.
//
// Source pinning: the download reads natural-earth-vector at commit `ca96624a`
// (`ca96624a56bd078437bca8184e78163e5039ad19`) pinned in
// `Tools/lib/natural-earth-pinned.mjs`, and a download whose SHA-256 differs from
// the pinned one is refused. The bundled binary is baked directly from that pinned
// source by this tool. A local `--input` that is not the pinned file is built with
// a warning.
//
// Usage:
//   node Tools/build-global-river-binary.mjs                      # download + convert (pure Natural Earth)
//   node Tools/build-global-river-binary.mjs --input <file>       # a local
//       ne_10m_rivers_lake_centerlines.geojson (offline rebuild)
//   node Tools/build-global-river-binary.mjs --out <file>         # override output path
//   node Tools/build-global-river-binary.mjs --fallback-canonical # 22 authored trunks only
//
// Width taper: the 0.3 -> 1.0 downstream width ramp is applied to the `--fallback-canonical`
// authored trunks only (each runs headwater to mouth). A Natural Earth piece is a fragment
// of a river with no known direction, so it keeps one constant width.
//
// Format (little-endian, magic "NE1R" = 0x5231454E):
//   uint32 magic 0x5231454E ("NE1R")
//   uint32 riverCount
//   per river segment:
//     float64 west, south, east, north   (RADIANS, padded by max halfWidthRad)
//     float32 baseHalfWidthRad           (RADIANS, mouth/trunk half-width)
//     uint32  vertexCount
//     vertexCount × (uint16 u, uint16 v, uint16 widthScaleQ16)
//       6 bytes/vertex:
//         lon = west + (u / 65535) * (east - west)
//         lat = south + (v / 65535) * (north - south)
//         halfWidthRad = baseHalfWidthRad * (widthScaleQ16 / 65535)

import fs from "node:fs";
import path from "node:path";
import {
  fetchPinnedNaturalEarthSource,
  readNaturalEarthSource,
} from "./lib/natural-earth-pinned.mjs";

const MAGIC_NE1R = 0x5231454e; // "NE1R"
const RAD = Math.PI / 180.0;
const EARTH_RADIUS_M = 6378137.0;

const DEFAULT_OUT = path.join(
  "packages",
  "engine",
  "Source",
  "Assets",
  "WaterMask",
  "ne10mRivers.bin",
);

/**
 * Authored major world river trunks and distributaries (hand-typed approximations;
 * see the file header for provenance). Coordinates are [lonDeg, latDeg] ordered from
 * headwaters to mouth/delta so channel width tapers naturally from source to estuary.
 */
const CANONICAL_WORLD_RIVERS = [
  {
    name: "Amazon Mainstem",
    mouthHalfWidthMeters: 6500,
    coords: [
      [-73.25, -3.75],
      [-70.02, -4.22],
      [-67.95, -3.15],
      [-65.1, -2.55],
      [-62.6, -3.8],
      [-60.15, -3.26],
      [-59.95, -3.175],
      [-59.75, -3.11],
      [-59.45, -3.13],
      [-58.45, -3.12],
      [-56.73, -2.4],
      [-55.5, -2.1],
      [-54.71, -2.42],
      [-52.95, -1.75],
      [-51.2, -1.15],
      [-50.1, -0.15],
    ],
  },
  {
    name: "Rio Negro",
    mouthHalfWidthMeters: 4200,
    coords: [
      [-64.0, -0.5],
      [-61.8, -1.9],
      [-60.75, -2.85],
      [-60.48, -3.02],
      [-60.18, -3.1],
      [-59.95, -3.16],
    ],
  },
  {
    name: "Amazon South Delta (Para)",
    mouthHalfWidthMeters: 5200,
    coords: [
      [-52.95, -1.75],
      [-51.4, -1.85],
      [-49.8, -1.72],
      [-48.5, -1.45],
      [-48.0, -0.75],
    ],
  },
  {
    name: "Nile Mainstem",
    mouthHalfWidthMeters: 450,
    coords: [
      [32.88, 0.42],
      [32.3, 2.25],
      [31.58, 4.85],
      [31.65, 9.52],
      [32.75, 13.18],
      [32.53, 15.6],
      [33.98, 17.68],
      [31.8, 18.55],
      [30.5, 19.15],
      [31.38, 21.85],
      [32.89, 24.09],
      [32.65, 25.7],
      [31.18, 27.18],
      [31.23, 30.05],
      [30.36, 31.45],
    ],
  },
  {
    name: "Nile Damietta Delta Branch",
    mouthHalfWidthMeters: 220,
    coords: [
      [31.23, 30.05],
      [31.38, 30.72],
      [31.81, 31.51],
    ],
  },
  {
    name: "Mississippi Mainstem",
    mouthHalfWidthMeters: 2400,
    coords: [
      [-95.2, 47.24],
      [-93.26, 44.98],
      [-91.25, 43.8],
      [-90.58, 41.51],
      [-90.19, 38.63],
      [-89.15, 36.98],
      [-90.05, 35.15],
      [-91.05, 33.4],
      [-91.4, 31.55],
      [-91.19, 30.45],
      [-90.07, 29.95],
      [-89.25, 29.15],
    ],
  },
  {
    name: "Atchafalaya River",
    mouthHalfWidthMeters: 2200,
    coords: [
      [-91.8, 30.98],
      [-91.68, 30.45],
      [-91.52, 30.05],
      [-91.457, 29.875],
      [-91.38, 29.68],
      [-91.28, 29.48],
    ],
  },
  {
    name: "Missouri River",
    mouthHalfWidthMeters: 1500,
    coords: [
      [-111.5, 45.93],
      [-108.5, 47.6],
      [-104.0, 48.0],
      [-100.78, 46.81],
      [-97.4, 42.85],
      [-95.86, 41.26],
      [-94.58, 39.1],
      [-92.17, 38.58],
      [-90.19, 38.82],
    ],
  },
  {
    name: "Yangtze (Chang Jiang)",
    mouthHalfWidthMeters: 4200,
    coords: [
      [97.2, 33.0],
      [101.7, 26.55],
      [104.62, 28.77],
      [106.55, 29.56],
      [108.4, 30.8],
      [111.28, 30.69],
      [113.1, 29.45],
      [114.3, 30.59],
      [116.0, 29.72],
      [117.65, 30.95],
      [118.78, 32.06],
      [120.88, 31.98],
      [121.85, 31.45],
    ],
  },
  {
    name: "Ganges-Padma-Meghna",
    mouthHalfWidthMeters: 4800,
    coords: [
      [78.16, 29.95],
      [80.33, 26.45],
      [81.85, 25.43],
      [83.01, 25.32],
      [85.14, 25.61],
      [87.95, 24.8],
      [89.7, 23.85],
      [90.65, 23.15],
      [90.82, 22.35],
    ],
  },
  {
    name: "Brahmaputra-Jamuna",
    mouthHalfWidthMeters: 4200,
    coords: [
      [91.1, 29.3],
      [94.3, 29.5],
      [95.3, 27.8],
      [93.7, 26.65],
      [91.74, 26.19],
      [89.95, 25.75],
      [89.7, 23.85],
    ],
  },
  {
    name: "Danube",
    mouthHalfWidthMeters: 1600,
    coords: [
      [9.99, 48.4],
      [12.1, 49.02],
      [14.29, 48.31],
      [16.37, 48.21],
      [17.11, 48.15],
      [19.04, 47.5],
      [18.88, 45.55],
      [20.45, 44.82],
      [22.67, 44.63],
      [25.97, 43.85],
      [28.03, 45.43],
      [29.68, 45.16],
    ],
  },
  {
    name: "Rhine",
    mouthHalfWidthMeters: 1200,
    coords: [
      [9.52, 47.15],
      [7.59, 47.56],
      [7.79, 48.58],
      [8.27, 50.0],
      [7.6, 50.36],
      [6.96, 50.94],
      [6.77, 51.23],
      [5.86, 51.85],
      [4.48, 51.9],
      [4.1, 51.98],
    ],
  },
  {
    name: "Mekong",
    mouthHalfWidthMeters: 2800,
    coords: [
      [100.1, 20.35],
      [102.13, 19.89],
      [102.6, 17.97],
      [104.8, 16.55],
      [105.8, 15.12],
      [105.95, 13.95],
      [104.92, 11.56],
      [105.8, 10.25],
      [106.65, 9.8],
    ],
  },
  {
    name: "Congo",
    mouthHalfWidthMeters: 4500,
    coords: [
      [25.88, -1.95],
      [25.2, 0.52],
      [21.5, 2.15],
      [18.28, 0.05],
      [16.18, -3.15],
      [15.27, -4.32],
      [13.45, -5.85],
      [12.4, -6.05],
    ],
  },
  {
    name: "Parana-Rio de la Plata",
    mouthHalfWidthMeters: 4800,
    coords: [
      [-51.4, -20.4],
      [-54.58, -25.52],
      [-58.83, -27.47],
      [-60.53, -31.73],
      [-60.64, -32.95],
      [-58.4, -34.35],
      [-57.5, -34.85],
    ],
  },
  {
    name: "Volga",
    mouthHalfWidthMeters: 2200,
    coords: [
      [35.9, 56.86],
      [39.87, 57.63],
      [44.0, 56.33],
      [49.12, 55.79],
      [49.4, 53.5],
      [46.03, 51.53],
      [44.51, 48.71],
      [48.04, 46.35],
      [47.9, 45.75],
    ],
  },
  {
    name: "St. Lawrence",
    mouthHalfWidthMeters: 3800,
    coords: [
      [-76.3, 44.23],
      [-74.8, 45.0],
      [-73.56, 45.51],
      [-72.55, 46.35],
      [-71.21, 46.81],
      [-69.7, 47.85],
      [-68.5, 48.6],
      [-66.4, 49.45],
    ],
  },
  {
    name: "Columbia",
    mouthHalfWidthMeters: 2100,
    coords: [
      [-117.8, 48.6],
      [-119.9, 47.4],
      [-119.2, 45.93],
      [-121.18, 45.6],
      [-122.68, 45.62],
      [-123.83, 46.19],
    ],
  },
  {
    name: "Niger",
    mouthHalfWidthMeters: 2400,
    coords: [
      [-9.3, 11.4],
      [-8.0, 12.65],
      [-4.2, 16.25],
      [-1.5, 16.95],
      [2.11, 13.51],
      [4.65, 9.8],
      [6.73, 7.8],
      [6.45, 5.4],
      [6.05, 4.32],
    ],
  },
  {
    name: "Orinoco",
    mouthHalfWidthMeters: 3400,
    coords: [
      [-67.6, 5.65],
      [-67.45, 7.89],
      [-65.4, 7.65],
      [-63.55, 8.12],
      [-62.65, 8.35],
      [-60.85, 8.6],
    ],
  },
  {
    name: "Thames Estuary",
    mouthHalfWidthMeters: 1600,
    coords: [
      [-1.25, 51.75],
      [-0.97, 51.46],
      [-0.48, 51.44],
      [-0.12, 51.5],
      [0.37, 51.45],
      [0.82, 51.49],
    ],
  },
];

function densifyCoords(coords, maxStepDeg = 0.25) {
  const out = [];
  for (let i = 0; i < coords.length - 1; i++) {
    const [lon0, lat0] = coords[i];
    const [lon1, lat1] = coords[i + 1];
    const dist = Math.hypot(lon1 - lon0, lat1 - lat0);
    const steps = Math.max(1, Math.ceil(dist / maxStepDeg));
    for (let s = 0; s < steps; s++) {
      const t = s / steps;
      out.push([lon0 + (lon1 - lon0) * t, lat0 + (lat1 - lat0) * t]);
    }
  }
  out.push(coords[coords.length - 1]);
  return out;
}

function packRiverRecord(river) {
  const dense = densifyCoords(river.coords, 0.2);
  if (dense.length < 2) {
    return null;
  }
  const baseHalfWidthRad = river.mouthHalfWidthMeters / EARTH_RADIUS_M;
  let west = Infinity;
  let south = Infinity;
  let east = -Infinity;
  let north = -Infinity;
  for (const [lonDeg, latDeg] of dense) {
    const lon = lonDeg * RAD;
    const lat = latDeg * RAD;
    if (lon < west) west = lon;
    if (lat < south) south = lat;
    if (lon > east) east = lon;
    if (lat > north) north = lat;
  }
  const pad = baseHalfWidthRad * 2.5 + 1e-4;
  west -= pad;
  south -= pad;
  east += pad;
  north += pad;

  const lonSpan = Math.max(east - west, 1e-9);
  const latSpan = Math.max(north - south, 1e-9);

  const vertices = [];
  const n = dense.length;
  for (let i = 0; i < n; i++) {
    const [lonDeg, latDeg] = dense[i];
    const lon = lonDeg * RAD;
    const lat = latDeg * RAD;
    const u = Math.max(
      0,
      Math.min(65535, Math.round(((lon - west) / lonSpan) * 65535)),
    );
    const v = Math.max(
      0,
      Math.min(65535, Math.round(((lat - south) / latSpan) * 65535)),
    );
    // Downstream width progression from 0.30 at headwater to 1.0 at mouth/estuary,
    // for the authored trunks only; a Natural Earth piece keeps a constant width.
    const progress = n > 1 ? i / (n - 1) : 1.0;
    const widthScale =
      river.taper === false ? 1.0 : 0.3 + 0.7 * Math.pow(progress, 0.75);
    const wQ = Math.max(1, Math.min(65535, Math.round(widthScale * 65535)));
    vertices.push([u, v, wQ]);
  }

  const strahlerOrder =
    river.strahlerOrder ??
    Math.max(
      2,
      Math.min(
        12,
        Math.round(
          Math.log2(Math.max(river.mouthHalfWidthMeters, 25) / 20) + 3,
        ),
      ),
    );

  return {
    west,
    south,
    east,
    north,
    baseHalfWidthRad,
    strahlerOrder,
    vertices,
  };
}

function dpSimplifyLine(pts, sqTol) {
  if (pts.length <= 2) return pts;
  const keep = new Uint8Array(pts.length);
  keep[0] = 1;
  keep[pts.length - 1] = 1;
  const stack = [[0, pts.length - 1]];
  while (stack.length > 0) {
    const [first, last] = stack.pop();
    let maxSqDist = 0;
    let index = 0;
    const x0 = pts[first][0];
    const y0 = pts[first][1];
    const dx = pts[last][0] - x0;
    const dy = pts[last][1] - y0;
    const lenSq = dx * dx + dy * dy;
    for (let i = first + 1; i < last; i++) {
      let px = pts[i][0] - x0;
      let py = pts[i][1] - y0;
      if (lenSq > 0) {
        const t = Math.max(0, Math.min(1, (px * dx + py * dy) / lenSq));
        px -= t * dx;
        py -= t * dy;
      }
      const d = px * px + py * py;
      if (d > maxSqDist) {
        index = i;
        maxSqDist = d;
      }
    }
    if (maxSqDist > sqTol) {
      keep[index] = 1;
      stack.push([first, index], [index, last]);
    }
  }
  const out = [];
  for (let i = 0; i < pts.length; i++) {
    if (keep[i]) out.push([Number(pts[i][0]), Number(pts[i][1])]);
  }
  return out;
}

function buildRiverBinary(outPath = DEFAULT_OUT, rivers = [], options = {}) {
  const allRivers = options.includeCanonical
    ? [...CANONICAL_WORLD_RIVERS, ...rivers]
    : rivers;
  const records = allRivers.map(packRiverRecord).filter(Boolean);
  let totalBytes = 8; // magic + riverCount
  for (const rec of records) {
    totalBytes += 32 + 4 + 4 + rec.vertices.length * 6;
  }

  const buf = new ArrayBuffer(totalBytes);
  const view = new DataView(buf);
  view.setUint32(0, MAGIC_NE1R, true);
  view.setUint32(4, records.length, true);

  let o = 8;
  for (const rec of records) {
    view.setFloat64(o, rec.west, true);
    view.setFloat64(o + 8, rec.south, true);
    view.setFloat64(o + 16, rec.east, true);
    view.setFloat64(o + 24, rec.north, true);
    o += 32;
    view.setFloat32(o, rec.baseHalfWidthRad, true);
    o += 4;
    const packedCountAndOrder =
      (((rec.strahlerOrder ?? 6) & 0x0f) << 28) |
      (rec.vertices.length & 0x0fffffff);
    view.setUint32(o, packedCountAndOrder >>> 0, true);
    o += 4;
    for (const [u, v, wQ] of rec.vertices) {
      view.setUint16(o, u, true);
      view.setUint16(o + 2, v, true);
      view.setUint16(o + 4, wQ, true);
      o += 6;
    }
  }

  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, Buffer.from(buf));
  return { outPath, riverCount: records.length, totalBytes };
}

import { fileURLToPath, pathToFileURL } from "node:url";

const BRANCH_RE = /\b(branch|distributary|arm|delta)\b/i;

function normalizeRiverName(raw) {
  return String(raw || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase();
}

function calibrateNaturalEarthHalfWidthMeters(props, sr) {
  const hasMinZoom =
    props.min_zoom !== undefined &&
    props.min_zoom !== null &&
    Number.isFinite(Number(props.min_zoom));
  const minZoom = hasMinZoom ? Number(props.min_zoom) : sr + 1;
  const zoomRank =
    minZoom <= 2.0
      ? 1
      : minZoom <= 2.2
        ? 2
        : minZoom <= 3.2
          ? 3
          : minZoom <= 4.2
            ? 4
            : minZoom <= 4.8
              ? 5
              : Math.min(9, Math.round(minZoom + 1));
  const effectiveRank =
    sr <= 0
      ? zoomRank
      : hasMinZoom
        ? Math.max(sr, zoomRank - 1)
        : Math.max(1, sr);

  const labelBlob = `${props.name || ""} ${props.name_en || ""} ${props.name_alt || ""} ${props.note || ""}`;
  const isDeltaOrBranch = BRANCH_RE.test(labelBlob);
  const primaryName = normalizeRiverName(props.name || props.name_en);

  let halfWidthMeters = Math.round(
    500 * Math.pow(0.72, Math.max(0, effectiveRank - 1)),
  );

  if (!isDeltaOrBranch) {
    if (
      effectiveRank <= 2 &&
      /\b(amazon|amazonas|solimoes)\b/.test(primaryName)
    ) {
      halfWidthMeters = 2600;
    } else if (effectiveRank <= 3 && /\b(congo|negro)\b/.test(primaryName)) {
      halfWidthMeters = 1800;
    } else if (effectiveRank <= 2 && /\bparana\b/.test(primaryName)) {
      halfWidthMeters = 1600;
    } else if (
      effectiveRank <= 2 &&
      /\b(yangtze|chang jiang)\b/.test(primaryName)
    ) {
      halfWidthMeters = 1500;
    } else if (
      effectiveRank <= 3 &&
      /\b(st\.?\s*lawrence|saint lawrence|brahmaputra|jamuna|orinoco|ganges|padma|meghna|lena|ob|yenisey|mekong)\b/.test(
        primaryName,
      )
    ) {
      halfWidthMeters = 1100;
    } else if (effectiveRank === 1 && /\bmississippi\b/.test(primaryName)) {
      halfWidthMeters = 750;
    }
  } else {
    halfWidthMeters = Math.max(
      25,
      Math.min(260, Math.round(halfWidthMeters * 0.44)),
    );
  }

  return {
    mouthHalfWidthMeters: Math.max(25, Math.min(3200, halfWidthMeters)),
    strahlerOrder: Math.max(2, Math.min(11, 11 - effectiveRank)),
  };
}

/**
 * Ensures a `[lonDeg, latDeg]` river polyline runs downhill (high elevation at
 * index 0 toward low elevation at the last vertex) when an elevation sampler is
 * provided. Returns the original array if already downhill or indeterminate.
 */
function orientPolylineDownhill(coordsDeg, sampleElevationMeters) {
  if (
    typeof sampleElevationMeters !== "function" ||
    !Array.isArray(coordsDeg) ||
    coordsDeg.length < 2
  ) {
    return coordsDeg;
  }
  const n = coordsDeg.length;
  const zStart = sampleElevationMeters(coordsDeg[0][0], coordsDeg[0][1]);
  const zEnd = sampleElevationMeters(coordsDeg[n - 1][0], coordsDeg[n - 1][1]);
  if (Number.isFinite(zStart) && Number.isFinite(zEnd) && zStart + 0.5 < zEnd) {
    return coordsDeg.slice().reverse();
  }
  return coordsDeg;
}

// Converts a parsed ne_10m_rivers_lake_centerlines GeoJSON into river records.
function naturalEarthRiversFromGeojson(data, opts = {}) {
  const extra = [];
  const sqTol = 0.002 * 0.002;
  const sampleElevation = opts.sampleElevationMeters;
  for (const f of data.features || []) {
    const p = f.properties || {};
    if (typeof p.featurecla === "string" && p.featurecla.includes("Lake")) {
      continue;
    }
    const sr = Number(p.scalerank ?? 10);
    if (sr > 9) continue;
    const g = f.geometry;
    if (!g) continue;
    const parts =
      g.type === "LineString"
        ? [g.coordinates]
        : g.type === "MultiLineString"
          ? g.coordinates
          : [];
    const { mouthHalfWidthMeters, strahlerOrder } =
      calibrateNaturalEarthHalfWidthMeters(p, sr);
    for (const part of parts) {
      const simp = dpSimplifyLine(part, sqTol);
      if (simp.length >= 2) {
        extra.push({
          mouthHalfWidthMeters,
          strahlerOrder,
          taper: false,
          coords: orientPolylineDownhill(simp, sampleElevation),
        });
      }
    }
  }
  return extra;
}

const RIVER_SOURCE = "ne_10m_rivers_lake_centerlines.geojson";

async function fetchNaturalEarthRivers() {
  const bytes = await fetchPinnedNaturalEarthSource(RIVER_SOURCE);
  return naturalEarthRiversFromGeojson(
    JSON.parse(Buffer.from(bytes).toString("utf8")),
  );
}

/**
 * Orients all polylines in an existing `NE1R` binary buffer strictly downhill
 * (headwater -> downstream mouth) in place using a topological coast-mouth BFS
 * over `globalOceanBasinTensor.bin` (`OBT1`) combined with the bundled
 * `approximateTerrainHeights.json` level-6 DEM, preserving `MAGIC_NE1R`,
 * `riverCount`, and exact byte length.
 */
function orientNe1rBufferDownhill(riverBuf, obtBuf, approxHeightsJson) {
  const out = Buffer.from(riverBuf);
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
  if (view.getUint32(0, true) !== MAGIC_NE1R) {
    throw new Error("orientNe1rBufferDownhill: invalid NE1R magic");
  }
  const obtView = new DataView(
    obtBuf.buffer,
    obtBuf.byteOffset,
    obtBuf.byteLength,
  );
  const obtW = obtView.getUint16(4, true);
  const obtH = obtView.getUint16(6, true);
  const obtBytes = new Uint8Array(
    obtBuf.buffer,
    obtBuf.byteOffset + 12,
    obtW * obtH * 4,
  );

  // 1. Multi-source BFS grid distance to connected ocean / endorheic sink.
  const gridDist = new Int32Array(obtW * obtH).fill(1e6);
  const q = new Int32Array(obtW * obtH);
  let qh = 0;
  let qt = 0;
  for (let y = 0; y < obtH; y++) {
    for (let x = 0; x < obtW; x++) {
      const idx = y * obtW + x;
      if (obtBytes[idx * 4] >= 128) {
        gridDist[idx] = 0;
        q[qt++] = idx;
      }
    }
  }
  while (qh < qt) {
    const cur = q[qh++];
    const cy = Math.floor(cur / obtW);
    const cx = cur - cy * obtW;
    const nd = gridDist[cur] + 1;
    const nb = [
      cy * obtW + ((cx - 1 + obtW) % obtW),
      cy * obtW + ((cx + 1) % obtW),
      cy > 0 ? (cy - 1) * obtW + cx : -1,
      cy + 1 < obtH ? (cy + 1) * obtW + cx : -1,
    ];
    for (let k = 0; k < 4; k++) {
      const ni = nb[k];
      if (ni >= 0 && nd < gridDist[ni]) {
        gridDist[ni] = nd;
        q[qt++] = ni;
      }
    }
  }

  const sampleCoastDist = (lonRad, latRad) => {
    let u = (lonRad + Math.PI) / (2 * Math.PI);
    u = u - Math.floor(u);
    const v = Math.max(
      0,
      Math.min(1 - 1e-12, (Math.PI * 0.5 - latRad) / Math.PI),
    );
    const x = Math.min(obtW - 1, Math.floor(u * obtW));
    const y = Math.min(obtH - 1, Math.floor(v * obtH));
    return gridDist[y * obtW + x];
  };

  const sampleApproxElev = (lonRad, latRad) => {
    let u = (lonRad + Math.PI) / (2 * Math.PI);
    u = u - Math.floor(u);
    const v = Math.max(
      0,
      Math.min(1 - 1e-12, (Math.PI * 0.5 - latRad) / Math.PI),
    );
    // Level 6 geographic tiling: 128 cols x 64 rows.
    const tx = Math.min(127, Math.floor(u * 128));
    const ty = Math.min(63, Math.floor(v * 64));
    const rec = approxHeightsJson[`6-${tx}-${ty}`];
    if (!Array.isArray(rec) || rec.length < 2) return 0;
    const lo = Math.max(0, rec[0]);
    const hi = Math.max(0, rec[1]);
    return lo * 0.45 + hi * 0.55;
  };

  // 2. Parse record offsets, vertices & elevation profiles.
  const riverCount = view.getUint32(4, true);
  let off = 8;
  const records = new Array(riverCount);
  for (let r = 0; r < riverCount; r++) {
    const west = view.getFloat64(off, true);
    const south = view.getFloat64(off + 8, true);
    const east = view.getFloat64(off + 16, true);
    const north = view.getFloat64(off + 24, true);
    const baseHalfWidthRad = view.getFloat32(off + 32, true);
    const rawVc = view.getUint32(off + 36, true);
    const vc = rawVc & 0x0fffffff;
    const vertOff = off + 40;
    const lonSpan = (east - west) / 65535.0;
    const latSpan = (north - south) / 65535.0;
    const pts = new Float64Array(vc * 2);
    let arcLen = 0;
    for (let i = 0; i < vc; i++) {
      const lon = west + view.getUint16(vertOff + i * 6, true) * lonSpan;
      const lat = south + view.getUint16(vertOff + i * 6 + 2, true) * latSpan;
      pts[i * 2] = lon;
      pts[i * 2 + 1] = lat;
      if (i > 0) {
        arcLen += Math.hypot(
          (lon - pts[(i - 1) * 2]) * Math.max(0.2, Math.cos(lat)),
          lat - pts[(i - 1) * 2 + 1],
        );
      }
    }
    const pStart = [pts[0], pts[1]];
    const pEnd = [pts[(vc - 1) * 2], pts[(vc - 1) * 2 + 1]];
    const kSpan = Math.max(1, Math.floor(vc * 0.2));
    let zStart = 0;
    let zEnd = 0;
    for (let i = 0; i < kSpan; i++) {
      zStart += sampleApproxElev(pts[i * 2], pts[i * 2 + 1]);
      const j = vc - 1 - i;
      zEnd += sampleApproxElev(pts[j * 2], pts[j * 2 + 1]);
    }
    zStart /= kSpan;
    zEnd /= kSpan;
    records[r] = {
      vertOff,
      vc,
      pts,
      arcLen: Math.max(0.002, arcLen),
      baseHalfWidthRad,
      pStart,
      pEnd,
      zStart,
      zEnd,
      dStart: sampleCoastDist(pStart[0], pStart[1]),
      dEnd: sampleCoastDist(pEnd[0], pEnd[1]),
    };
    off = vertOff + vc * 6;
  }

  // 3. Build true hydrological connectivity graph across endpoints AND interior
  //    T-junctions (where tributaries join a mainstem polyline at an interior vertex).
  //    Vertices are indexed in 0.25-deg spatial buckets and checked across a 3x3
  //    neighborhood so seam boundaries never break connectivity.
  const BUCKET_RAD = (0.25 * Math.PI) / 180.0;
  const SNAP_RAD = (0.18 * Math.PI) / 180.0;
  const SNAP_SQ = SNAP_RAD * SNAP_RAD;
  const vertBuckets = new Map();
  const addVert = (r, vi, lon, lat) => {
    const bx = Math.floor(lon / BUCKET_RAD);
    const by = Math.floor(lat / BUCKET_RAD);
    const key = `${bx},${by}`;
    let list = vertBuckets.get(key);
    if (!list) {
      list = [];
      vertBuckets.set(key, list);
    }
    list.push({ r, vi, lon, lat });
  };
  for (let r = 0; r < riverCount; r++) {
    const rec = records[r];
    const pts = rec.pts;
    for (let i = 0; i < rec.vc; i++) {
      addVert(r, i, pts[i * 2], pts[i * 2 + 1]);
    }
  }

  // Graph nodes: 2*r = start endpoint, 2*r + 1 = end endpoint.
  // Adjacency: edge to opposite endpoint of same river (weight = arcLen), plus
  // 0-cost snap edges to matching endpoints of adjacent rivers, plus T-junction
  // transfer edges from interior vertices of river B to its endpoints (partial arcLen).
  const adj = Array.from({ length: riverCount * 2 }, () => []);
  for (let r = 0; r < riverCount; r++) {
    const rec = records[r];
    adj[r * 2].push([r * 2 + 1, rec.arcLen]);
    adj[r * 2 + 1].push([r * 2, rec.arcLen]);
    // Precompute cumulative arc-length fractions for T-junction splits.
    const cumLen = new Float64Array(rec.vc);
    for (let i = 1; i < rec.vc; i++) {
      cumLen[i] =
        cumLen[i - 1] +
        Math.hypot(
          (rec.pts[i * 2] - rec.pts[(i - 1) * 2]) *
            Math.max(0.2, Math.cos(rec.pts[i * 2 + 1])),
          rec.pts[i * 2 + 1] - rec.pts[(i - 1) * 2 + 1],
        );
    }
    rec.cumLen = cumLen;
  }

  for (let r = 0; r < riverCount; r++) {
    const rec = records[r];
    for (let endSlot = 0; endSlot < 2; endSlot++) {
      const uNode = r * 2 + endSlot;
      const pt = endSlot === 0 ? rec.pStart : rec.pEnd;
      const bx = Math.floor(pt[0] / BUCKET_RAD);
      const by = Math.floor(pt[1] / BUCKET_RAD);
      const cosLat = Math.max(0.2, Math.cos(pt[1]));
      for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          const list = vertBuckets.get(`${bx + dx},${by + dy}`);
          if (!list) continue;
          for (let k = 0; k < list.length; k++) {
            const v = list[k];
            if (v.r === r) continue;
            const dLon = (v.lon - pt[0]) * cosLat;
            const dLat = v.lat - pt[1];
            const d2 = dLon * dLon + dLat * dLat;
            if (d2 > SNAP_SQ) continue;
            const other = records[v.r];
            // Prefer draining into wider mainstems over narrow watershed-divide bifurcations
            // (e.g. Casiquiare canal linking Rio Negro to Orinoco).
            const widthPenalty =
              other.baseHalfWidthRad < rec.baseHalfWidthRad * 0.55 ? 0.35 : 0.0;
            const snapCost = Math.sqrt(d2) * 0.25 + widthPenalty;
            if (v.vi === 0) {
              adj[v.r * 2].push([uNode, snapCost]);
            } else if (v.vi === other.vc - 1) {
              adj[v.r * 2 + 1].push([uNode, snapCost]);
            } else {
              // T-junction: tributary end connects into interior vertex of river `v.r`.
              // Allow distance to propagate FROM mainstem endpoints TO this tributary end!
              const dFromStart = other.cumLen[v.vi] + snapCost;
              const dFromEnd =
                Math.max(0, other.arcLen - other.cumLen[v.vi]) + snapCost;
              adj[v.r * 2].push([uNode, dFromStart]);
              adj[v.r * 2 + 1].push([uNode, dFromEnd]);
            }
          }
        }
      }
    }
  }

  // 4. Multi-source Dijkstra from low-elevation ocean mouths (dCoast <= 1 and z <= 220 m).
  const topoDist = new Float64Array(riverCount * 2).fill(Infinity);
  // Simple binary min-heap for exact shortest path along the river network.
  const heapNodes = [];
  const heapDists = [];
  const heapPush = (node, dist) => {
    let i = heapNodes.length;
    heapNodes.push(node);
    heapDists.push(dist);
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (heapDists[p] <= heapDists[i]) break;
      const tn = heapNodes[p];
      const td = heapDists[p];
      heapNodes[p] = heapNodes[i];
      heapDists[p] = heapDists[i];
      heapNodes[i] = tn;
      heapDists[i] = td;
      i = p;
    }
  };
  const heapPop = () => {
    const topNode = heapNodes[0];
    const topDist = heapDists[0];
    const lastNode = heapNodes.pop();
    const lastDist = heapDists.pop();
    if (heapNodes.length > 0) {
      heapNodes[0] = lastNode;
      heapDists[0] = lastDist;
      let i = 0;
      const n = heapNodes.length;
      while (true) {
        const l = i * 2 + 1;
        const r2 = l + 1;
        let s = i;
        if (l < n && heapDists[l] < heapDists[s]) s = l;
        if (r2 < n && heapDists[r2] < heapDists[s]) s = r2;
        if (s === i) break;
        const tn = heapNodes[i];
        const td = heapDists[i];
        heapNodes[i] = heapNodes[s];
        heapDists[i] = heapDists[s];
        heapNodes[s] = tn;
        heapDists[s] = td;
        i = s;
      }
    }
    return [topNode, topDist];
  };

  for (let r = 0; r < riverCount; r++) {
    const rec = records[r];
    if (rec.dStart <= 1 && rec.zStart <= 250.0) {
      const seedD = rec.dStart * 0.002 + Math.max(0, rec.zStart) * 1.0e-5;
      if (seedD < topoDist[r * 2]) {
        topoDist[r * 2] = seedD;
        heapPush(r * 2, seedD);
      }
    }
    if (rec.dEnd <= 1 && rec.zEnd <= 250.0) {
      const seedD = rec.dEnd * 0.002 + Math.max(0, rec.zEnd) * 1.0e-5;
      if (seedD < topoDist[r * 2 + 1]) {
        topoDist[r * 2 + 1] = seedD;
        heapPush(r * 2 + 1, seedD);
      }
    }
  }

  while (heapNodes.length > 0) {
    const [u, d] = heapPop();
    if (d > topoDist[u] + 1.0e-9) continue;
    const edges = adj[u];
    for (let i = 0; i < edges.length; i++) {
      const v = edges[i][0];
      const nd = d + edges[i][1];
      if (nd < topoDist[v]) {
        topoDist[v] = nd;
        heapPush(v, nd);
      }
    }
  }

  // 5. Reverse any polyline pointing upstream in place (zero byte-length change).
  let flipped = 0;
  for (let r = 0; r < riverCount; r++) {
    const rec = records[r];
    const t0 = topoDist[r * 2];
    const t1 = topoDist[r * 2 + 1];
    let shouldFlip = false;
    if (
      Number.isFinite(t0) &&
      Number.isFinite(t1) &&
      Math.abs(t0 - t1) > 1e-4
    ) {
      // Strictly flow from larger topological mouth-distance to smaller (toward ocean mouth).
      shouldFlip = t0 < t1;
    } else if (Math.abs(rec.zStart - rec.zEnd) > 20.0) {
      shouldFlip = rec.zStart < rec.zEnd;
    } else if (rec.dStart !== rec.dEnd) {
      shouldFlip = rec.dStart < rec.dEnd;
    }
    if (shouldFlip) {
      flipped++;
      for (let i = 0, j = rec.vc - 1; i < j; i++, j--) {
        const a = rec.vertOff + i * 6;
        const b = rec.vertOff + j * 6;
        for (let k = 0; k < 6; k++) {
          const tmp = out[a + k];
          out[a + k] = out[b + k];
          out[b + k] = tmp;
        }
      }
    }
  }
  return { buffer: out, riverCount, flipped };
}

function parseArgs(argv) {
  const args = {
    input: null,
    out: DEFAULT_OUT,
    fallbackCanonical: false,
    orientDownhill: false,
  };
  for (let i = 2; i < argv.length; i++) {
    if (argv[i] === "--input") args.input = argv[++i];
    else if (argv[i] === "--out") args.out = argv[++i];
    else if (argv[i] === "--fallback-canonical") args.fallbackCanonical = true;
    else if (argv[i] === "--orient-downhill") args.orientDownhill = true;
    else throw new Error(`Unknown argument: ${argv[i]}`);
  }
  return args;
}

async function main(argv) {
  const args = parseArgs(argv);
  if (args.orientDownhill) {
    const repoRoot = path.resolve(
      path.dirname(fileURLToPath(import.meta.url)),
      "..",
    );
    const obtPath = path.join(
      repoRoot,
      "packages/engine/Source/Assets/WaterMask/globalOceanBasinTensor.bin",
    );
    const heightsPath = path.join(
      repoRoot,
      "packages/engine/Source/Assets/approximateTerrainHeights.json",
    );
    const res = orientNe1rBufferDownhill(
      fs.readFileSync(args.out),
      fs.readFileSync(obtPath),
      JSON.parse(fs.readFileSync(heightsPath, "utf8")),
    );
    fs.writeFileSync(args.out, res.buffer);
    console.log(
      `Oriented ${args.out} downhill (${res.riverCount} rivers, ${res.flipped} flipped, ${res.buffer.byteLength} bytes preserved)`,
    );
    return;
  }
  let neRivers = [];
  if (args.fallbackCanonical) {
    console.warn(
      "WARNING: --fallback-canonical: writing the 22 authored canonical trunks ONLY. No Natural Earth data is included.",
    );
  } else if (args.input) {
    neRivers = naturalEarthRiversFromGeojson(
      JSON.parse(
        Buffer.from(readNaturalEarthSource(args.input, RIVER_SOURCE)).toString(
          "utf8",
        ),
      ),
    );
  } else {
    neRivers = await fetchNaturalEarthRivers();
  }
  const result = buildRiverBinary(args.out, neRivers, {
    includeCanonical: args.fallbackCanonical,
  });
  console.log(
    `Wrote ${result.outPath} (${result.riverCount} rivers, ${result.totalBytes} bytes; ${neRivers.length} from Natural Earth, ${result.riverCount - neRivers.length} authored/other)`,
  );
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
) {
  main(process.argv).catch((e) => {
    console.error(`build-global-river-binary failed: ${e?.message ?? e}`);
    process.exit(1);
  });
}

export {
  buildRiverBinary,
  calibrateNaturalEarthHalfWidthMeters,
  CANONICAL_WORLD_RIVERS,
  MAGIC_NE1R,
  naturalEarthRiversFromGeojson,
  orientPolylineDownhill,
};
