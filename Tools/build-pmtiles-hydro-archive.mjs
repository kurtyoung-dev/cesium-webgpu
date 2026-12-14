#!/usr/bin/env node
// build-pmtiles-hydro-archive.mjs — offline streaming HydroSHEDS / GEBCO -> PMTiles v3 hydrography archive compiler.
// @purpose Streams HydroSHEDS HydroRIVERS / HydroLAKES GeoJSONSeq or GeoJSON, coastline polygons, and GEBCO bathymetry grids into an untracked Hilbert-indexed PMTiles v3 HYDRO_PACKED archive with embedded CreditDisplay metadata.
// @status ACTIVE

import assert from "node:assert/strict";
import fs from "node:fs";
import { registerHooks } from "node:module";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import readline from "node:readline";
import { Readable } from "node:stream";
import { fileURLToPath, pathToFileURL } from "node:url";
import zlib from "node:zlib";

import * as PM from "../packages/engine/Source/Core/PMTilesHydroCodec.ts";
import {
  decodeFlowCurrentsTile,
  decodeTideHarmonicsBundle,
  encodeFlowCurrentsTile,
  encodeTideHarmonicsBundle,
} from "../packages/engine/Source/Core/HydroFlowTileCodec.ts";
import { rasterizeWaterMaskTile } from "../packages/engine/Source/Core/rasterizeWaterMaskTileKernel.ts";

const MODULE_DIR = import.meta.url.startsWith("file:")
  ? path.dirname(fileURLToPath(import.meta.url))
  : path.resolve("Tools");
const REPO_ROOT = path.resolve(MODULE_DIR, "..");
const [DEG_TO_RAD, RAD_TO_DEG] = [Math.PI / 180.0, 180.0 / Math.PI];
const [EARTH_RADIUS_M, MAX_DEPTH_M, RS] = [6378137.0, 11000.0, "\x1e"];
const STRAHLER_W = [8, 10, 16, 28, 48, 85, 160, 310, 620, 1250, 2400];

const mkSrc = (id, title, citation, license, url) =>
  Object.freeze({ id, title, citation, license, url });
export const HYDRO_PMTILES_SCHEMA = "cesium-hydro-pmtiles-v1";
export const FLOW_CURRENTS_PMTILES_SCHEMA = "cesium-flow-currents-pmtiles-v1";
export const TIDE_HARMONICS_PMTILES_SCHEMA = "cesium-tide-harmonics-pmtiles-v1";
export const DEFAULT_FLOW_CURRENTS_CREDIT_HTML =
  "NOAA RTOFS / NASA OSCAR Global Ocean Surface Currents (Public Domain)";
export const DEFAULT_TIDE_HARMONICS_CREDIT_HTML =
  "EOT20 Global Ocean Tide Model (Hart-Davis et al., 2021, DGFI-TUM, CC-BY 4.0)";
const H_TITLE = "HydroSHEDS (HydroLAKES / HydroRIVERS)";
const H_CIT =
  "Lehner & Grill (2013), Hydrological Processes 27(15), 2171-2186.";
const G_TITLE = "GEBCO Gridded Bathymetry Data";
const G_CIT = "GEBCO Compilation Group, 15-arc-second global bathymetric grid.";
export const CANONICAL_HYDRO_SOURCES = Object.freeze([
  mkSrc(
    "hydrosheds",
    H_TITLE,
    H_CIT,
    "CC-BY-4.0",
    "https://www.hydrosheds.org",
  ),
  mkSrc("gebco", G_TITLE, G_CIT, "CC0-1.0", "https://www.gebco.net"),
]);

const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);
const newBox = () => [Infinity, Infinity, -Infinity, -Infinity];
const growBox = (b, x, y) => {
  if (x < b[0]) b[0] = x;
  if (y < b[1]) b[1] = y;
  if (x > b[2]) b[2] = x;
  if (y > b[3]) b[3] = y;
};
const mergeBox = (d, s) => {
  growBox(d, s[0], s[1]);
  growBox(d, s[2], s[3]);
};
const hitsBox = (r, b) =>
  r.east >= b[0] && r.west <= b[2] && r.north >= b[1] && r.south <= b[3];

export function assertUntrackedOutputPath(outPath, opts = {}) {
  if (typeof outPath !== "string" || !outPath.trim()) {
    throw new Error("Output path (--out) required.");
  }
  const repoRoot = path.resolve(opts.repoRoot ?? REPO_ROOT);
  const allowTrackedOutput = opts.allowTrackedOutput === true;
  const resolved = path.resolve(repoRoot, outPath);
  const isWin = process.platform === "win32";
  const norm = (p) => (isWin ? path.resolve(p).toLowerCase() : path.resolve(p));
  const tNorm = norm(resolved);
  const isTrackedTreeTarget = ["packages", "Source", "Apps"].some((s) => {
    const p = norm(path.join(repoRoot, s));
    return tNorm === p || tNorm.startsWith(`${p}${path.sep}`);
  });
  if (!allowTrackedOutput && isTrackedTreeTarget) {
    throw new Error(`R-2026-10-22-5: refusing tracked output (${resolved}).`);
  }
  return resolved;
}

function* expandGeoJsonObj(obj) {
  if (!obj || typeof obj !== "object") return;
  if (obj.type === "FeatureCollection" && Array.isArray(obj.features)) {
    for (const f of obj.features) if (f) yield f;
  } else if (obj.type === "Feature") yield obj;
  else if (typeof obj.type === "string" && obj.coordinates) {
    yield { type: "Feature", properties: {}, geometry: obj };
  }
}

function* parseRecordLine(line) {
  if (!line) return;
  for (const seg of line.includes(RS) ? line.split(RS) : [line]) {
    const t = seg.trim();
    if (t) yield* expandGeoJsonObj(JSON.parse(t));
  }
}

export async function* streamGeoJsonFeatures(src) {
  if (src == null) return;
  if (Array.isArray(src)) {
    for (const it of src) {
      yield* typeof it === "string"
        ? parseRecordLine(it)
        : expandGeoJsonObj(it);
    }
    return;
  }
  const isAsync = typeof src?.[Symbol.asyncIterator] === "function";
  if (typeof src === "object" && !(src instanceof Readable) && !isAsync) {
    return yield* expandGeoJsonObj(src);
  }
  let stream = src;
  if (typeof src === "string") {
    const t = src.trimStart();
    const ext = path.extname(src).toLowerCase();
    if (t.startsWith("{") || t.startsWith(RS)) stream = Readable.from([src]);
    else if (ext === ".geojson" || ext === ".json") {
      const raw = fs.readFileSync(src, "utf8");
      if (raw.trimStart().startsWith(RS)) stream = Readable.from([raw]);
      else return yield* expandGeoJsonObj(JSON.parse(raw));
    } else stream = fs.createReadStream(src, { encoding: "utf8" });
  }
  const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
  for await (const line of rl) yield* parseRecordLine(line);
}

function riverWidthM(p, ord) {
  const w = Number(p.widthMeters ?? p.WIDTH_M);
  if (Number.isFinite(w) && w > 0) return clamp(w, 4, 25000);
  const baseW = STRAHLER_W[clamp(Math.round(ord), 0, 10)];
  const q = Number(p.DIS_AV_CMS ?? p.dis_av_cms ?? p.dischargeCms ?? 0);
  const hydW = q > 0 ? Math.max(baseW, 7.2 * Math.sqrt(q)) : baseW;
  return Number.isFinite(q) && q > 0 ? clamp(hydW, 6, 18000) : baseW;
}

function classifyPoly(p) {
  const fc = String(p.featurecla ?? "").toLowerCase();
  if (p.invert === true || p.sourceRole === "coastline_land" || fc === "land") {
    return [0, 0, 0, true];
  }
  if (p.sourceRole === "ocean" || fc === "ocean") {
    return [1, 0.15, Number(p.Depth_avg ?? 60) || 60, false];
  }
  const lt = Number(p.Lake_type ?? p.lake_type ?? 1);
  const rawD = Number(p.Depth_avg ?? p.depth_avg ?? p.depthMeters ?? 8) || 8;
  const d = Math.max(0, rawD);
  const exp = Number(p.waterTypeCode);
  const sal = String(p.salinity ?? "").toLowerCase() === "saline";
  let code = 2;
  if (Number.isFinite(exp) && exp > 0) code = exp & 15;
  else if (lt === 1 && d >= 100) code = 3;
  else if (sal) code = 4;
  else if (lt === 4) code = 6;
  const opt = d >= 50 ? 0.18 : d >= 15 ? 0.28 : lt === 2 ? 0.42 : 0.35;
  return [code, opt, d, false];
}

function parseLineRad(pts) {
  if (!Array.isArray(pts) || pts.length < 2) return null;
  const [coords, box] = [new Float32Array(pts.length * 2), newBox()];
  let n = 0;
  for (const pt of pts) {
    if (!Array.isArray(pt) || pt.length < 2) continue;
    const [x, y] = [Number(pt[0]) * DEG_TO_RAD, Number(pt[1]) * DEG_TO_RAD];
    if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
    coords[n * 2] = x;
    coords[n * 2 + 1] = y;
    growBox(box, x, y);
    n++;
  }
  if (n < 2) return null;
  return { coords: n === pts.length ? coords : coords.subarray(0, n * 2), box };
}

function parsePolyRad(rings) {
  if (!Array.isArray(rings) || !rings.length) return null;
  const [flat, ringCounts, box] = [[], [], newBox()];
  for (const ring of rings) {
    if (!Array.isArray(ring) || ring.length < 3) continue;
    const e = ring[ring.length - 1];
    const closed =
      ring.length >= 4 && ring[0][0] === e[0] && ring[0][1] === e[1];
    const lim = closed ? ring.length - 1 : ring.length;
    let cnt = 0;
    for (let i = 0; i < lim; i++) {
      const [x, y] = [
        Number(ring[i][0]) * DEG_TO_RAD,
        Number(ring[i][1]) * DEG_TO_RAD,
      ];
      if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
      flat.push(x, y);
      growBox(box, x, y);
      cnt++;
    }
    if (cnt >= 3) ringCounts.push(cnt);
  }
  if (!ringCounts.length) return null;
  return {
    coords: Float32Array.from(flat),
    ringCounts: Uint32Array.from(ringCounts),
    box,
  };
}

export function computeRiverSpeedNibble(props = {}, strahlerOrder = 5) {
  const q = Number(props.DIS_AV_CMS ?? props.dis_av_cms ?? 0) || 0;
  const slope = Number(props.SLOPE ?? props.slope ?? 0) || 0;
  let speedMps =
    q > 0
      ? 0.35 + Math.log10(1.0 + q) * 0.42
      : 0.35 + clamp(strahlerOrder, 1, 10) * 0.16;
  if (slope > 0) {
    speedMps += clamp(Math.sqrt(slope) * 4.5, 0.0, 1.8);
  }
  return clamp(Math.round((clamp(speedMps, 0.2, 4.0) / 4.0) * 15.0), 1, 15);
}

export function orientRiverCoordsDownhill(coordsRad, elevGrid) {
  if (!elevGrid || !coordsRad || coordsRad.length < 4) {
    return coordsRad;
  }
  const n = coordsRad.length >> 1;
  const z0 = sampleGebco(
    elevGrid,
    coordsRad[0] * RAD_TO_DEG,
    coordsRad[1] * RAD_TO_DEG,
  );
  const z1 = sampleGebco(
    elevGrid,
    coordsRad[(n - 1) * 2] * RAD_TO_DEG,
    coordsRad[(n - 1) * 2 + 1] * RAD_TO_DEG,
  );
  if (Number.isFinite(z0) && Number.isFinite(z1) && z0 + 0.5 < z1) {
    const rev = new Float32Array(coordsRad.length);
    for (let i = 0; i < n; i++) {
      const s = (n - 1 - i) * 2;
      rev[i * 2] = coordsRad[s];
      rev[i * 2 + 1] = coordsRad[s + 1];
    }
    return rev;
  }
  return coordsRad;
}

export function normalizeHydroFeature(feature, opts = {}) {
  const geom = feature?.geometry;
  if (!geom || typeof geom.type !== "string") return [];
  const props = feature.properties ?? {};
  const minStrahlerOrder = Number(opts.minStrahlerOrder ?? 1);
  const out = [];
  if (geom.type === "LineString" || geom.type === "MultiLineString") {
    const strahlerOrder = Number(
      props.ORD_STRA ?? props.RIVER_ORD ?? props.strahler ?? 5,
    );
    if (strahlerOrder < minStrahlerOrder) {
      return out;
    }
    const widthMeters = riverWidthM(props, strahlerOrder);
    const hw = (widthMeters * 0.5) / EARTH_RADIUS_M;
    const q = Number(props.DIS_AV_CMS ?? props.dis_av_cms ?? 0) || 0;
    const opt = clamp(
      Number(props.opticalClass ?? (q > 1000 ? 0.62 : 0.52)),
      0.05,
      0.95,
    );
    const lines =
      geom.type === "LineString" ? [geom.coordinates] : geom.coordinates;
    for (const line of lines ?? []) {
      const p = parseLineRad(line);
      if (!p) continue;
      const cosM = Math.max(0.05, Math.cos(0.5 * (p.box[1] + p.box[3])));
      const [px, py] = [(hw * 2.5) / cosM, hw * 2.5];
      const box = [p.box[0] - px, p.box[1] - py, p.box[2] + px, p.box[3] + py];
      const rv = {
        kind: "river",
        coords: p.coords,
        widthMeters,
        strahlerOrder,
        speedNibble: computeRiverSpeedNibble(props, strahlerOrder),
      };
      out.push(Object.assign(rv, { waterTypeCode: 9, opticalClass: opt, box }));
    }
  } else if (geom.type === "Polygon" || geom.type === "MultiPolygon") {
    const [code, opt, depth, inv] = classifyPoly(props);
    const kind = inv ? "coastline" : "lake";
    const polys =
      geom.type === "Polygon" ? [geom.coordinates] : geom.coordinates;
    for (const rings of polys ?? []) {
      const p = parsePolyRad(rings);
      if (!p) continue;
      const pg = {
        kind,
        coords: p.coords,
        ringCounts: p.ringCounts,
        box: p.box,
      };
      out.push(
        Object.assign(pg, {
          waterTypeCode: code,
          opticalClass: opt,
          depthMeters: depth,
          invert: inv,
        }),
      );
    }
  }
  return out;
}

const mkGebco = ([westDeg, southDeg, eastDeg, northDeg], cols, rows, sn) =>
  Object.assign(
    { westDeg, southDeg, eastDeg, northDeg },
    { cols, rows, elevationsSouthNorth: sn },
  );

export async function loadGebcoBathymetry(src) {
  if (!src) return null;
  const isObj =
    typeof src === "object" && !(src instanceof Readable) && src.cols > 0;
  if (isObj && src.elevationsMeters) {
    const { cols, rows, elevationsMeters: el } = src;
    if (el.length < cols * rows) throw new Error("GEBCO grid truncated.");
    const sn = new Float32Array(cols * rows);
    if (src.rowOrder === "north-to-south") {
      for (let r = 0; r < rows; r++) {
        for (let c = 0; c < cols; c++)
          sn[(rows - 1 - r) * cols + c] = el[r * cols + c];
      }
    } else sn.set(el.subarray?.(0, cols * rows) ?? el);
    const b = [src.westDeg, src.southDeg, src.eastDeg, src.northDeg];
    return mkGebco(b, cols, rows, sn);
  }
  let stream = src;
  if (typeof src === "string") {
    if (/^\s*ncols\b/i.test(src)) stream = Readable.from([src]);
    else if (src.toLowerCase().endsWith(".json")) {
      const desc = JSON.parse(fs.readFileSync(src, "utf8"));
      if (typeof desc.binaryFile === "string") {
        const binPath = path.resolve(path.dirname(src), desc.binaryFile);
        const raw = fs.readFileSync(binPath);
        const end = raw.byteOffset + raw.byteLength;
        const buf = raw.buffer.slice(raw.byteOffset, end);
        const i16 = String(desc.dtype ?? "float32").toLowerCase() === "int16";
        desc.elevationsMeters = i16
          ? new Int16Array(buf)
          : new Float32Array(buf);
      }
      return loadGebcoBathymetry(desc);
    } else stream = fs.createReadStream(src, { encoding: "utf8" });
  }
  const hdr = {};
  let [sn, cols, rows, nodata, cur] = [null, 0, 0, -9999, 0];
  const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
  for await (const line of rl) {
    const t = line.trim();
    if (!t) continue;
    if (sn === null) {
      const m = /^([a-z_]+)\s+(-?\d+(?:\.\d+)?(?:e[+-]?\d+)?)$/i.exec(t);
      if (m) {
        hdr[m[1].toLowerCase()] = Number(m[2]);
        continue;
      }
      [cols, rows, nodata] = [
        hdr.ncols | 0,
        hdr.nrows | 0,
        hdr.nodata_value ?? -9999,
      ];
      if (cols <= 0 || rows <= 0 || !(hdr.cellsize > 0))
        throw new Error("Bad ASC header.");
      sn = new Float32Array(cols * rows);
    }
    for (const tok of t.split(/\s+/)) {
      if (cur >= cols * rows) break;
      const [v, sr] = [Number(tok), Math.floor(cur / cols)];
      sn[(rows - 1 - sr) * cols + (cur - sr * cols)] =
        !Number.isFinite(v) || v === nodata ? 0 : v;
      cur++;
    }
  }
  if (!sn || cur !== cols * rows) throw new Error("Truncated ESRI Grid.");
  const cs = hdr.cellsize;
  const w = hdr.xllcorner ?? (hdr.xllcenter ?? -180) - cs * 0.5;
  const s = hdr.yllcorner ?? (hdr.yllcenter ?? -90) - cs * 0.5;
  return mkGebco([w, s, w + cols * cs, s + rows * cs], cols, rows, sn);
}

function sampleGebco(g, lonD, latD) {
  const { westDeg: w, southDeg: s, eastDeg: e, northDeg: n, cols, rows } = g;
  if (lonD < w || lonD > e || latD < s || latD > n) return NaN;
  const fx =
    clamp((lonD - w) / Math.max(1e-12, e - w), 0, 1) * Math.max(0, cols - 1);
  const fy =
    clamp((latD - s) / Math.max(1e-12, n - s), 0, 1) * Math.max(0, rows - 1);
  const [x0, y0] = [Math.floor(fx), Math.floor(fy)];
  const [x1, y1] = [Math.min(cols - 1, x0 + 1), Math.min(rows - 1, y0 + 1)];
  const [tx, ty, z] = [fx - x0, fy - y0, g.elevationsSouthNorth];
  const r0 = z[y0 * cols + x0] * (1 - tx) + z[y0 * cols + x1] * tx;
  return (
    r0 * (1 - ty) + (z[y1 * cols + x0] * (1 - tx) + z[y1 * cols + x1] * tx) * ty
  );
}

export function tileRectangleRadians(z, x, y, projection = "geographic") {
  if (projection === "mercator") {
    const d = 2 ** z;
    const mLat = (r) => Math.atan(Math.sinh(Math.PI * (1 - (2 * r) / d)));
    const w = -Math.PI + (x / d) * 2 * Math.PI;
    const e = -Math.PI + ((x + 1) / d) * 2 * Math.PI;
    return { west: w, south: mLat(y + 1), east: e, north: mLat(y) };
  }
  const span = Math.PI / 2 ** z;
  const [west, north] = [-Math.PI + x * span, Math.PI * 0.5 - y * span];
  return { west, south: north - span, east: west + span, north };
}

function tileRangeForBounds([w, s, e, n], z, projection) {
  if (projection === "mercator") {
    const d = 2 ** z;
    const latY = (deg) => {
      const r = clamp(deg, -85.05112878, 85.05112878) * DEG_TO_RAD;
      const yN = (1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) * 0.5;
      return clamp(Math.floor(yN * d), 0, d - 1);
    };
    const lonX = (deg) => clamp(Math.floor(((deg + 180) / 360) * d), 0, d - 1);
    return [lonX(w), lonX(e - 1e-9), latY(n), latY(s + 1e-9)];
  }
  const [nx, ny] = [2 * 2 ** z, 2 ** z];
  const xI = (d) => clamp(Math.floor(((d + 180) / 360) * nx), 0, nx - 1);
  const yI = (d) => clamp(Math.floor(((90 - d) / 180) * ny), 0, ny - 1);
  return [xI(w), xI(Math.max(w, e - 1e-9)), yI(n), yI(Math.min(n, s + 1e-9))];
}

export const encodeHydroDepthByte = (d) =>
  d > 0
    ? clamp(Math.round(Math.sqrt(Math.min(1, d / MAX_DEPTH_M)) * 255), 1, 255)
    : 0;

export function decodeHydroPackedTexel(rgba, idx) {
  const [mask, g, blueByte, alphaByte] = rgba.subarray(idx * 4, idx * 4 + 4);
  const waterTypeCode = mask > 0 ? g & 0x0f : 0;
  const opticalNibble = (g >>> 4) & 0x0f;
  const depthMeters =
    waterTypeCode !== 9 && blueByte > 0
      ? (blueByte / 255) ** 2 * MAX_DEPTH_M
      : 0;
  return Object.assign(
    { mask, waterTypeCode, opticalNibble },
    { blueByte, depthMeters, alphaByte },
  );
}

function packKernelToNorthUpRgba(hydroBuf, bathyBuf, size) {
  const [h, b] = [new Uint8Array(hydroBuf), new Uint8Array(bathyBuf)];
  const out = new Uint8Array(size * size * 4);
  for (let r = 0; r < size; r++) {
    const sy = size - 1 - r;
    for (let c = 0; c < size; c++) {
      const [s4, d4] = [(sy * size + c) * 4, (r * size + c) * 4];
      const cov = h[s4];
      const code = cov > 0 ? h[s4 + 1] & 0x0f || 1 : 0;
      const opt = cov > 0 ? clamp(Math.round(h[s4 + 3] / 17), 1, 15) : 0;
      const depth = ((b[s4] << 8) | b[s4 + 1]) / 5.0;
      out[d4] = cov;
      out[d4 + 1] = cov > 0 ? code | (opt << 4) : 0;
      out[d4 + 2] =
        code === 9
          ? h[s4 + 2]
          : cov > 0 && depth > 0
            ? encodeHydroDepthByte(depth)
            : 0;
      out[d4 + 3] = cov > 0 ? clamp(h[s4 + 3] || 125, 1, 249) : 125;
    }
  }
  return out;
}

export function buildHydroJsonMetadata(opts) {
  const creditHtml = opts.creditHtml ?? PM.DEFAULT_HYDRO_PMTILES_CREDIT_HTML;
  const boundsDeg = opts.boundsDeg.map((v) => Number(v.toFixed(6)));
  return {
    schema: HYDRO_PMTILES_SCHEMA,
    name: "cesium-planetary-hydrography",
    creditHtml,
    attribution: creditHtml,
    projection: opts.projection ?? "geographic",
    tileSize: opts.tileSize,
    minZoom: opts.minZoom,
    maxZoom: opts.maxZoom,
    boundsDeg,
    featureCounts: opts.featureCounts,
    sources: CANONICAL_HYDRO_SOURCES,
  };
}

export function readPMTilesJsonMetadata(archiveBytes) {
  const u8 =
    archiveBytes instanceof Uint8Array
      ? archiveBytes
      : new Uint8Array(archiveBytes);
  const hdr = PM.parsePMTilesHeader(u8);
  if (!(hdr.jsonMetadataBytes > 0)) return null;
  const end = hdr.jsonMetadataOffset + hdr.jsonMetadataBytes;
  const s = u8.subarray(hdr.jsonMetadataOffset, end);
  const isGz = hdr.internalCompression === PM.PMTilesCompression.GZIP;
  return JSON.parse(new TextDecoder().decode(isGz ? zlib.gunzipSync(s) : s));
}

function bakeSingleTile(rect, sz, rivers, polygons, gebco, gebcoBox) {
  const texLatM = ((rect.north - rect.south) * EARTH_RADIUS_M) / sz;
  const tRiv = [];
  for (const rv of rivers) {
    if (!hitsBox(rect, rv.box)) continue;
    const minW = rv.strahlerOrder >= 6 ? texLatM * 0.75 : rv.widthMeters;
    const orientedCoords = gebco
      ? orientRiverCoordsDownhill(rv.coords, gebco)
      : rv.coords;
    tRiv.push({
      ...rv,
      coords: orientedCoords,
      widthMeters: Math.max(rv.widthMeters, minW),
    });
  }
  const tPoly = polygons.filter((pg) => hitsBox(rect, pg.box));
  const maxD = tPoly.reduce(
    (m, pg) => (!pg.invert && pg.depthMeters > m ? pg.depthMeters : m),
    0,
  );

  let [bathy, baseMask, subsea] = [undefined, undefined, false];
  if (gebco && gebcoBox && hitsBox(rect, gebcoBox)) {
    const [depthsMeters, maskSN] = [
      new Float32Array(sz * sz),
      new Uint8Array(sz * sz),
    ];
    const [dLon, dLat] = [rect.east - rect.west, rect.north - rect.south];
    for (let sy = 0; sy < sz; sy++) {
      const latD = (rect.south + ((sy + 0.5) / sz) * dLat) * RAD_TO_DEG;
      for (let sx = 0; sx < sz; sx++) {
        const lonD = (rect.west + ((sx + 0.5) / sz) * dLon) * RAD_TO_DEG;
        const [el, k] = [sampleGebco(gebco, lonD, latD), sy * sz + sx];
        if (Number.isFinite(el) && el < 0) {
          depthsMeters[k] = -el;
          maskSN[k] = 255;
          subsea = true;
        } else if (maxD > 0) depthsMeters[k] = maxD;
      }
    }
    if (subsea || maxD > 0) bathy = { width: sz, height: sz, depthsMeters };
    if (subsea) baseMask = maskSN;
  }
  if (!tRiv.length && !tPoly.length && !subsea) return null;

  const dDef = maxD > 0 ? maxD : 25;
  const kOpts = { width: sz, height: sz, ...rect, defaultDepthMeters: dDef };
  Object.assign(kOpts, { baseMask, polygons: tPoly, rivers: tRiv });
  kOpts.bathymetry = bathy;
  const kern = rasterizeWaterMaskTile(kOpts);
  const rgba = packKernelToNorthUpRgba(kern.hydroBuffer, kern.bathyBuffer, sz);
  for (let i = 0; i < rgba.length; i += 4) if (rgba[i] > 0) return rgba;
  return null;
}

export async function compileHydroPMTilesArchive(opts = {}) {
  const { minZoom = 8, maxZoom = 8, tileSize = 64 } = opts;
  const { projection = "geographic", minStrahlerOrder = 1 } = opts;
  const [repoRoot, allowTrackedOutput] = [
    opts.repoRoot ?? REPO_ROOT,
    opts.allowTrackedOutput === true,
  ];
  if (opts.outPath != null)
    assertUntrackedOutputPath(opts.outPath, { repoRoot, allowTrackedOutput });
  if (minZoom < 0 || maxZoom < minZoom || maxZoom > 20)
    throw new RangeError("Invalid zoom range.");

  const [rivers, polygons, db] = [[], [], newBox()];
  let [lakes, coastlines] = [0, 0];
  const inputs = opts.inputs ?? [];
  for (const src of Array.isArray(inputs) ? inputs : [inputs]) {
    for await (const f of streamGeoJsonFeatures(src)) {
      for (const it of normalizeHydroFeature(f, { minStrahlerOrder })) {
        mergeBox(db, it.box);
        if (it.kind === "river") rivers.push(it);
        else {
          if (it.kind === "coastline") coastlines++;
          else lakes++;
          polygons.push(it);
        }
      }
    }
  }

  const g = await loadGebcoBathymetry(opts.gebco ?? null);
  const gBox = g
    ? [g.westDeg, g.southDeg, g.eastDeg, g.northDeg].map((v) => v * DEG_TO_RAD)
    : null;
  if (gBox) mergeBox(db, gBox);
  const toD = (r, l) => clamp(r * RAD_TO_DEG, -l, l);
  const autoB = [
    toD(db[0], 180),
    toD(db[1], 90),
    toD(db[2], 180),
    toD(db[3], 90),
  ];
  const boundsDeg =
    opts.boundsDeg ?? (Number.isFinite(db[0]) ? autoB : [-180, -90, 180, 90]);

  const [seen, rawTiles] = [new Set(), []];
  for (let z = minZoom; z <= maxZoom; z++) {
    const [x0, x1, y0, y1] = tileRangeForBounds(boundsDeg, z, projection);
    const sq = 2 ** z;
    for (let y = y0; y <= y1; y++) {
      for (let x = x0; x <= x1; x++) {
        const pmZ = projection === "geographic" && x >= sq ? z + 1 : z;
        const tileId = PM.zxyToTileId(pmZ, x, y);
        if (seen.has(tileId)) continue;
        const r = tileRectangleRadians(z, x, y, projection);
        const data = bakeSingleTile(r, tileSize, rivers, polygons, g, gBox);
        if (data) {
          seen.add(tileId);
          rawTiles.push({ z: pmZ, x, y, tileId, data });
        }
      }
    }
  }

  rawTiles.sort((a, b) => a.tileId - b.tileId);
  const rLen = tileSize * tileSize * 4;
  PM.encodePMTilesDirectory(
    rawTiles.map((t, i) => ({
      tileId: t.tileId,
      offset: i * rLen,
      length: rLen,
      runLength: 1,
    })),
  );

  const comp =
    opts.compression === "none"
      ? PM.PMTilesCompression.NONE
      : PM.PMTilesCompression.GZIP;
  const featureCounts = { rivers: rivers.length, lakes, coastlines };
  featureCounts.bathymetryCells = g ? g.cols * g.rows : 0;
  featureCounts.populatedTiles = rawTiles.length;
  const maxZ = rawTiles.reduce((m, t) => Math.max(m, t.z), maxZoom);
  const mIn = { creditHtml: opts.creditHtml, projection, tileSize };
  const jsonMetadata = buildHydroJsonMetadata(
    Object.assign(mIn, { minZoom, maxZoom: maxZ, boundsDeg, featureCounts }),
  );
  const centerDeg = [
    minZoom,
    (boundsDeg[0] + boundsDeg[2]) * 0.5,
    (boundsDeg[1] + boundsDeg[3]) * 0.5,
  ];
  const pmIn = { tiles: rawTiles, minZoom, maxZoom: maxZ };
  pmIn.tileType = PM.PMTilesTileType.HYDRO_PACKED;
  pmIn.internalCompression = comp;
  pmIn.tileCompression = comp;
  pmIn.leafSize = opts.leafSize ?? 0;
  pmIn.maxRootEntries = opts.maxRootEntries ?? 0;
  Object.assign(pmIn, { boundsDeg, centerDeg, jsonMetadata });
  const archiveBytes = PM.buildPMTilesArchive(pmIn);

  if (opts.outPath != null) {
    const outFile = assertUntrackedOutputPath(opts.outPath, {
      repoRoot,
      allowTrackedOutput,
    });
    fs.mkdirSync(path.dirname(outFile), { recursive: true });
    fs.writeFileSync(outFile, archiveBytes);
  }
  const tiles = rawTiles.map(({ z, x, y, tileId }) => ({ z, x, y, tileId }));
  return { archiveBytes, jsonMetadata, featureCounts, tiles };
}

function sampleGridField(grid, arr, sliceIndex, lonDeg, latDeg) {
  const { westDeg: w, southDeg: s, eastDeg: e, northDeg: n, cols, rows } = grid;
  if (lonDeg < w || lonDeg > e || latDeg < s || latDeg > n) return 0;
  const fx =
    clamp((lonDeg - w) / Math.max(1e-12, e - w), 0, 1) * Math.max(0, cols - 1);
  const fy =
    clamp((n - latDeg) / Math.max(1e-12, n - s), 0, 1) * Math.max(0, rows - 1);
  const x0 = Math.floor(fx);
  const y0 = Math.floor(fy);
  const x1 = Math.min(cols - 1, x0 + 1);
  const y1 = Math.min(rows - 1, y0 + 1);
  const tx = fx - x0;
  const ty = fy - y0;
  const base = sliceIndex * cols * rows;
  const v00 = arr[base + y0 * cols + x0] ?? 0;
  const v10 = arr[base + y0 * cols + x1] ?? 0;
  const v01 = arr[base + y1 * cols + x0] ?? 0;
  const v11 = arr[base + y1 * cols + x1] ?? 0;
  return (
    (v00 * (1 - tx) + v10 * tx) * (1 - ty) + (v01 * (1 - tx) + v11 * tx) * ty
  );
}

/**
 * Compiles global or regional ocean surface current fields (RTOFS/OSCAR) into
 * an untracked Hilbert-indexed PMTiles v3 archive (`PMTilesTileType.FLOW_CURRENTS`).
 */
export async function compileFlowCurrentsPMTilesArchive(opts = {}) {
  const {
    currentsGrid,
    minZoom = 0,
    maxZoom = 2,
    tileSize = 32,
    compression = "gzip",
    boundsDeg: explicitBounds,
    creditHtml = DEFAULT_FLOW_CURRENTS_CREDIT_HTML,
    outPath = null,
    repoRoot = REPO_ROOT,
    allowTrackedOutput = false,
  } = opts;
  if (outPath != null) {
    assertUntrackedOutputPath(outPath, { repoRoot, allowTrackedOutput });
  }
  if (!currentsGrid || !(currentsGrid.cols > 0) || !(currentsGrid.rows > 0)) {
    throw new Error("currentsGrid with positive cols and rows is required.");
  }
  const sliceCount = Math.max(1, (currentsGrid.sliceCount ?? 1) | 0);
  const boundsDeg = explicitBounds ?? [
    currentsGrid.westDeg,
    currentsGrid.southDeg,
    currentsGrid.eastDeg,
    currentsGrid.northDeg,
  ];
  const rawTiles = [];
  const seen = new Set();

  for (let z = minZoom; z <= maxZoom; z++) {
    const dim = 2 ** z;
    const x0 = clamp(
      Math.floor(((boundsDeg[0] + 180) / 360) * dim),
      0,
      dim - 1,
    );
    const x1 = clamp(
      Math.floor(
        ((Math.max(boundsDeg[0], boundsDeg[2] - 1e-9) + 180) / 360) * dim,
      ),
      0,
      dim - 1,
    );
    const y0 = clamp(Math.floor(((90 - boundsDeg[3]) / 180) * dim), 0, dim - 1);
    const y1 = clamp(
      Math.floor(
        ((90 - Math.min(boundsDeg[3], boundsDeg[1] + 1e-9)) / 180) * dim,
      ),
      0,
      dim - 1,
    );
    for (let y = y0; y <= y1; y++) {
      for (let x = x0; x <= x1; x++) {
        const tileId = PM.zxyToTileId(z, x, y);
        if (seen.has(tileId)) continue;
        const westD = -180 + (x / dim) * 360;
        const eastD = -180 + ((x + 1) / dim) * 360;
        const northD = 90 - (y / dim) * 180;
        const southD = 90 - ((y + 1) / dim) * 180;
        const plane = tileSize * tileSize;
        const uMps = new Float32Array(plane * sliceCount);
        const vMps = new Float32Array(plane * sliceCount);
        const turbulence = new Float32Array(plane * sliceCount);
        const tidalWeight = new Float32Array(plane * sliceCount);

        for (let s = 0; s < sliceCount; s++) {
          const base = s * plane;
          for (let r = 0; r < tileSize; r++) {
            const latD = northD - ((r + 0.5) / tileSize) * (northD - southD);
            for (let c = 0; c < tileSize; c++) {
              const lonD = westD + ((c + 0.5) / tileSize) * (eastD - westD);
              const k = base + r * tileSize + c;
              uMps[k] = sampleGridField(
                currentsGrid,
                currentsGrid.uMps,
                s,
                lonD,
                latD,
              );
              vMps[k] = sampleGridField(
                currentsGrid,
                currentsGrid.vMps,
                s,
                lonD,
                latD,
              );
              turbulence[k] = currentsGrid.turbulence
                ? sampleGridField(
                    currentsGrid,
                    currentsGrid.turbulence,
                    s,
                    lonD,
                    latD,
                  )
                : Math.min(1, Math.hypot(uMps[k], vMps[k]) * 0.45);
              tidalWeight[k] = currentsGrid.tidalWeight
                ? sampleGridField(
                    currentsGrid,
                    currentsGrid.tidalWeight,
                    s,
                    lonD,
                    latD,
                  )
                : 1.0;
            }
          }
        }
        const data = encodeFlowCurrentsTile({
          width: tileSize,
          height: tileSize,
          sliceCount,
          uMps,
          vMps,
          turbulence,
          tidalWeight,
        });
        seen.add(tileId);
        rawTiles.push({ z, x, y, tileId, data });
      }
    }
  }

  rawTiles.sort((a, b) => a.tileId - b.tileId);
  const comp =
    compression === "none"
      ? PM.PMTilesCompression.NONE
      : PM.PMTilesCompression.GZIP;
  const jsonMetadata = {
    schema: FLOW_CURRENTS_PMTILES_SCHEMA,
    name: "cesium-ocean-currents",
    creditHtml,
    attribution: creditHtml,
    tileSize,
    sliceCount,
    minZoom,
    maxZoom,
    boundsDeg,
    populatedTiles: rawTiles.length,
  };
  const archiveBytes = PM.buildPMTilesArchive({
    tiles: rawTiles,
    minZoom,
    maxZoom,
    tileType: PM.PMTilesTileType.FLOW_CURRENTS,
    internalCompression: comp,
    tileCompression: comp,
    boundsDeg,
    centerDeg: [
      minZoom,
      (boundsDeg[0] + boundsDeg[2]) * 0.5,
      (boundsDeg[1] + boundsDeg[3]) * 0.5,
    ],
    jsonMetadata,
  });

  if (outPath != null) {
    const outFile = assertUntrackedOutputPath(outPath, {
      repoRoot,
      allowTrackedOutput,
    });
    fs.mkdirSync(path.dirname(outFile), { recursive: true });
    fs.writeFileSync(outFile, archiveBytes);
  }
  return {
    archiveBytes,
    jsonMetadata,
    tiles: rawTiles.map(({ z, x, y, tileId }) => ({ z, x, y, tileId })),
  };
}

/**
 * Compiles tiled `"TUV1"` tidal harmonic bundles (elevation + optional east/north
 * barotropic tidal current `TCG1` payloads) into an untracked PMTiles v3 archive
 * (`PMTilesTileType.TIDE_HARMONICS_TCG1`).
 */
export async function compileTideHarmonicsPMTilesArchive(opts = {}) {
  const {
    tiles: tileInputs = [],
    minZoom = 0,
    maxZoom = 0,
    compression = "gzip",
    boundsDeg = [-180, -90, 180, 90],
    creditHtml = DEFAULT_TIDE_HARMONICS_CREDIT_HTML,
    outPath = null,
    repoRoot = REPO_ROOT,
    allowTrackedOutput = false,
  } = opts;
  if (outPath != null) {
    assertUntrackedOutputPath(outPath, { repoRoot, allowTrackedOutput });
  }
  const rawTiles = tileInputs.map((t) => {
    const data = encodeTideHarmonicsBundle({
      elevationTcg1: t.elevationTcg1 ?? null,
      currentUTcg1: t.currentUTcg1 ?? null,
      currentVTcg1: t.currentVTcg1 ?? null,
    });
    return {
      z: t.z,
      x: t.x,
      y: t.y,
      tileId: PM.zxyToTileId(t.z, t.x, t.y),
      data,
    };
  });
  rawTiles.sort((a, b) => a.tileId - b.tileId);
  const comp =
    compression === "none"
      ? PM.PMTilesCompression.NONE
      : PM.PMTilesCompression.GZIP;
  const jsonMetadata = {
    schema: TIDE_HARMONICS_PMTILES_SCHEMA,
    name: "cesium-tide-harmonics",
    creditHtml,
    attribution: creditHtml,
    minZoom,
    maxZoom,
    boundsDeg,
    populatedTiles: rawTiles.length,
  };
  const archiveBytes = PM.buildPMTilesArchive({
    tiles: rawTiles,
    minZoom,
    maxZoom,
    tileType: PM.PMTilesTileType.TIDE_HARMONICS_TCG1,
    internalCompression: comp,
    tileCompression: comp,
    boundsDeg,
    centerDeg: [
      minZoom,
      (boundsDeg[0] + boundsDeg[2]) * 0.5,
      (boundsDeg[1] + boundsDeg[3]) * 0.5,
    ],
    jsonMetadata,
  });

  if (outPath != null) {
    const outFile = assertUntrackedOutputPath(outPath, {
      repoRoot,
      allowTrackedOutput,
    });
    fs.mkdirSync(path.dirname(outFile), { recursive: true });
    fs.writeFileSync(outFile, archiveBytes);
  }
  return {
    archiveBytes,
    jsonMetadata,
    tiles: rawTiles.map(({ z, x, y, tileId }) => ({ z, x, y, tileId })),
  };
}

export { decodeFlowCurrentsTile, decodeTideHarmonicsBundle };

let tsHookInstalled = false;
export async function loadEnginePmtilesRuntime() {
  if (!tsHookInstalled) {
    tsHookInstalled = true;
    const srcRoot = path.join(REPO_ROOT, "packages/engine/Source");
    const rootUrl = pathToFileURL(`${srcRoot}${path.sep}`).href;
    registerHooks({
      resolve(spec, ctx, next) {
        try {
          return next(spec, ctx);
        } catch (err) {
          const isTs =
            err?.code === "ERR_MODULE_NOT_FOUND" &&
            spec.endsWith(".js") &&
            ctx.parentURL?.startsWith(rootUrl);
          if (isTs) {
            const tsUrl = new URL(`${spec.slice(0, -3)}.ts`, ctx.parentURL);
            if (fs.existsSync(fileURLToPath(tsUrl)))
              return next(tsUrl.href, ctx);
          }
          throw err;
        }
      },
    });
  }
  const sceneDir = path.join(REPO_ROOT, "packages/engine/Source/Scene");
  const u = (rel) => pathToFileURL(path.join(sceneDir, rel)).href;
  const [a, p, b] = await Promise.all([
    import(u("PMTilesHydroArchive.ts")),
    import(u("WaterClassificationProvider.ts")),
    import(u("BathymetryTensorMap.ts")),
  ]);
  const rt = {
    PMTilesHydroArchive: a.PMTilesHydroArchive,
    wmtsCoordAtLonLat: b.wmtsCoordAtLonLat,
  };
  rt.PMTilesWaterAndBathymetryProvider = p.PMTilesWaterAndBathymetryProvider;
  rt.wmtsTileRectangle = b.wmtsTileRectangle;
  return rt;
}

export async function runSelfTest() {
  const pts = (s) => s.split(";").map((p) => p.split(",").map(Number));
  const rC = pts(
    "-91.72,30.98;-91.58,30.55;-91.45,30.15;-91.32,29.72;-91.22,29.46",
  );
  const lC = [
    pts("-91.42,29.78;-91.28,29.78;-91.28,29.92;-91.42,29.92;-91.42,29.78"),
  ];
  const f = (properties, type, coordinates) => ({
    type: "Feature",
    properties,
    geometry: { type, coordinates },
  });
  const seq = `${RS}${JSON.stringify(f({ ORD_STRA: 8, DIS_AV_CMS: 6400 }, "LineString", rC))}\n${JSON.stringify(f({ Lake_type: 1, Depth_avg: 3.8 }, "Polygon", lC))}`;
  const el = new Float32Array(256);
  for (let r = 0; r < 16; r++) {
    const lat = 28.6 + (r / 15) * 2.4;
    const z = lat >= 29.45 ? 5.0 : -8.0 - ((29.45 - lat) / 0.85) * 112.0;
    el.fill(z, r * 16, r * 16 + 16);
  }
  const gebco = mkGebco([-92.15, 28.6, -91.05, 31.0], 16, 16, el);
  gebco.elevationsMeters = el;
  const boundsDeg = [-92.1, 28.65, -91.1, 30.98];
  const inputs = [Readable.from([seq])];
  const compiled = await compileHydroPMTilesArchive({
    inputs,
    gebco,
    boundsDeg,
  });

  const bytes = compiled.archiveBytes;
  const meta = readPMTilesJsonMetadata(bytes);
  const defCredit = PM.DEFAULT_HYDRO_PMTILES_CREDIT_HTML;
  assert.ok(
    meta.schema === HYDRO_PMTILES_SCHEMA && meta.creditHtml === defCredit,
  );
  const hdr = PM.parsePMTilesHeader(bytes);
  const rawDir = bytes.subarray(
    hdr.rootDirOffset,
    hdr.rootDirOffset + hdr.rootDirBytes,
  );
  const dir = PM.decodePMTilesDirectory(zlib.gunzipSync(rawDir));
  for (let i = 1; i < dir.length; i++)
    assert.ok(dir[i].tileId > dir[i - 1].tileId);

  const rt = await loadEnginePmtilesRuntime();
  const rangeFetcher = (s, l) => Promise.resolve(bytes.slice(s, s + l));
  const url = "https://example.invalid/a.pmtiles";
  const archive = new rt.PMTilesHydroArchive({
    url,
    creditHtml: defCredit,
    rangeFetcher,
  });
  const credits = [];
  const addCreditToNextFrame = (c) => credits.push(c.html ?? String(c));
  const fsStub = { creditDisplay: { addCreditToNextFrame } };
  assert.equal(archive.addCreditsToFrame(fsStub), false);
  const pOpts = { tileSize: 64, minStreamingLevel: 8, maxStreamingLevel: 8 };
  const prov = rt.PMTilesWaterAndBathymetryProvider.fromArchive(archive, pOpts);
  const c = rt.wmtsCoordAtLonLat(-91.45 * DEG_TO_RAD, 30.15 * DEG_TO_RAD, 8);
  const entry = await prov.prefetchTile(c.x, c.y, 8);
  assert.ok(
    entry && archive.addCreditsToFrame(fsStub) && credits[0] === defCredit,
  );
  const r = entry.rectangle;
  const idxAt = (lon, lat) => {
    const col = clamp(
      Math.floor(((lon * DEG_TO_RAD - r.west) / (r.east - r.west)) * 64),
      0,
      63,
    );
    const row = clamp(
      Math.floor(((r.north - lat * DEG_TO_RAD) / (r.north - r.south)) * 64),
      0,
      63,
    );
    return row * 64 + col;
  };
  const ch = decodeHydroPackedTexel(entry.rgbaHydroData, idxAt(-91.45, 30.15));
  const lv = decodeHydroPackedTexel(entry.rgbaHydroData, idxAt(-91.68, 30.15));
  assert.ok(ch.mask > 127 && ch.waterTypeCode === 9 && lv.mask < 127);
  archive.destroy();
  console.log(
    `build-pmtiles-hydro-archive self-test: ${bytes.byteLength} B, Atchafalaya mask=${ch.mask}`,
  );
  return { archiveBytes: bytes, metadata: meta };
}

export function parseCliArgs(argv) {
  const out = path.join(
    os.tmpdir(),
    "cesium-lane/hydro-bake/planetary-hydro.pmtiles",
  );
  const args = {
    inputs: [],
    gebco: null,
    out,
    minZoom: 8,
    maxZoom: 10,
    tileSize: 64,
  };
  Object.assign(args, {
    projection: "geographic",
    compression: "gzip",
    minStrahlerOrder: 1,
  });
  Object.assign(args, {
    boundsDeg: null,
    creditHtml: PM.DEFAULT_HYDRO_PMTILES_CREDIT_HTML,
  });
  Object.assign(args, { allowTrackedOutput: false, selfTest: false });
  const set = {
    "--gebco": (v) => (args.gebco = v),
    "--out": (v) => (args.out = v),
    "--min-zoom": (v) => (args.minZoom = +v),
    "--max-zoom": (v) => (args.maxZoom = +v),
    "--tile-size": (v) => (args.tileSize = +v),
    "--projection": (v) => (args.projection = v),
    "--compression": (v) => (args.compression = v),
    "--min-strahler": (v) => (args.minStrahlerOrder = +v),
    "--bounds": (v) => (args.boundsDeg = v.split(",").map(Number)),
    "--credit-html": (v) => (args.creditHtml = v),
  };
  for (let i = 2; i < argv.length; i++) {
    const f = argv[i];
    if (/^--(input|rivers|lakes|coastlines)$/.test(f))
      args.inputs.push(argv[++i]);
    else if (set[f]) set[f](argv[++i]);
    else if (f === "--allow-tracked-output") args.allowTrackedOutput = true;
    else if (f === "--self-test") args.selfTest = true;
    else throw new Error(`Unknown CLI option: ${f}`);
  }
  return args;
}

async function main() {
  const args = parseCliArgs(process.argv);
  if (args.selfTest) return runSelfTest();
  if (!args.inputs.length && !args.gebco)
    throw new Error("Provide --input/--gebco or --self-test.");
  const res = await compileHydroPMTilesArchive({ ...args, outPath: args.out });
  console.log(
    `wrote ${args.out} (${res.archiveBytes.byteLength} B, ${res.tiles.length} tiles)`,
  );
}

const isCli =
  import.meta.url.startsWith("file:") &&
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isCli) {
  main().catch((err) => {
    console.error(`build-pmtiles-hydro-archive: ${err.message}`);
    process.exitCode = 1;
  });
}
