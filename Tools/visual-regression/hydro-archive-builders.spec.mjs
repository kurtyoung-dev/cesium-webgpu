// hydro-archive-builders.spec.mjs — behavioral and mutation certification for offline PMTiles v3 hydrography and EOT20 harmonic archive CLI compilers.
// @purpose Certifies streaming HydroSHEDS (Atchafalaya HydroRIVERS + HydroLAKES) + GEBCO -> PMTiles v3 compilation, 17-constituent NetCDF-3 -> EOT2 harmonic compilation, CreditDisplay gating, amphidrome continuity, R-2026-10-22-5 untracked guards, and 7 inertness mutants.
// @status ACTIVE

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import test from "node:test";
import { fileURLToPath } from "node:url";

import HarmonicTideModel from "../../packages/engine/Source/Core/HarmonicTideModel.js";
import JulianDate from "../../packages/core/Source/JulianDate.js";
import {
  decodePMTilesDirectory,
  decompressPMTilesBytes,
  DEFAULT_HYDRO_PMTILES_CREDIT_HTML,
  parsePMTilesHeader,
} from "../../packages/engine/Source/Core/PMTilesHydroCodec.ts";
import TideConstituentGrid from "../../packages/engine/Source/Core/TideConstituentGrid.js";
import { EOT20_17 } from "../build-eot20-constituent-grid.mjs";
import * as eot20Builder from "../build-eot20-harmonic-archive.mjs";
import * as pmtilesBuilder from "../build-pmtiles-hydro-archive.mjs";
import { sweepLaneTmp, withLaneTmp } from "../lib/lane-tmp.mjs";
import { importMutated } from "./lib/import-mutated.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "../..");
const PMTILES_TOOL_PATH = path.join(
  ROOT,
  "Tools/build-pmtiles-hydro-archive.mjs",
);
const EOT20_TOOL_PATH = path.join(
  ROOT,
  "Tools/build-eot20-harmonic-archive.mjs",
);
const SPEC_TMP_LANE = "androg-hydro-builders-spec";
const DEG_TO_RAD = Math.PI / 180.0;

test.after(() => {
  sweepLaneTmp(SPEC_TMP_LANE);
});

function collectHostPiiTokens() {
  const tokens = new Set();
  const add = (val) => {
    if (typeof val === "string" && val.trim().length >= 3) {
      tokens.add(val.trim());
    }
  };
  add(os.hostname());
  try {
    add(os.userInfo().username);
  } catch {}
  add(os.homedir());
  add(ROOT);
  add(ROOT.replaceAll("\\", "/"));
  return [...tokens];
}

function assertZeroHostPii(bytesOrText, label) {
  const text =
    typeof bytesOrText === "string"
      ? bytesOrText
      : Buffer.from(bytesOrText).toString("latin1");
  for (const token of collectHostPiiTokens()) {
    assert.equal(
      text.includes(token),
      false,
      `${label} leaked host/user PII token: ${token}`,
    );
  }
  assert.doesNotMatch(
    text,
    /[A-Za-z]:\\\\|\/Users\/|\/home\//,
    `${label} must not embed local absolute filesystem paths`,
  );
}

function createAtchafalayaGeoJsonSeqText() {
  const rs = "\x1e";
  const f = (properties, type, coordinates) => ({
    type: "Feature",
    properties,
    geometry: { type, coordinates },
  });
  const mainstem = f(
    { HYRIV_ID: 70492101, NEXT_DOWN: 70492199, ORD_STRA: 8, DIS_AV_CMS: 6400 },
    "LineString",
    [
      [-91.74, 30.98],
      [-91.61, 30.62],
      [-91.45, 30.15],
      [-91.37, 29.85],
      [-91.24, 29.48],
    ],
  );
  const ditch = f(
    { HYRIV_ID: 70499999, NEXT_DOWN: 70492101, ORD_STRA: 2, DIS_AV_CMS: 0.8 },
    "LineString",
    [
      [-91.95, 30.12],
      [-91.91, 30.08],
    ],
  );
  const grandLake = f(
    { Hylak_id: 109421, Lake_type: 1, Depth_avg: 3.6, Vol_total: 420 },
    "Polygon",
    [
      [
        [-91.58, 29.74],
        [-91.46, 29.74],
        [-91.46, 29.86],
        [-91.58, 29.86],
        [-91.58, 29.74],
      ],
    ],
  );
  return [
    `${rs}${JSON.stringify(mainstem)}`,
    JSON.stringify(ditch),
    `${rs}${JSON.stringify(grandLake)}`,
  ].join("\n");
}

function createLouisianaShelfGebcoAsc() {
  const cols = 12,
    rows = 30,
    cellsize = 0.1,
    xllcorner = -92.2,
    yllcorner = 28.1;
  const lines = [
    `ncols ${cols}`,
    `nrows ${rows}`,
    `xllcorner ${xllcorner}`,
    `yllcorner ${yllcorner}`,
    `cellsize ${cellsize}`,
    "NODATA_value -9999",
  ];
  for (let r = 0; r < rows; r++) {
    const lat = yllcorner + (rows - 0.5 - r) * cellsize;
    const rowVals = Array.from({ length: cols }, () =>
      lat >= 29.42
        ? "6.0"
        : (-(
            8.0 +
            Math.max(0, Math.min(1, (29.4 - lat) / 1.2)) * 112.0
          )).toFixed(2),
    );
    lines.push(rowVals.join(" "));
  }
  return `${lines.join("\n")}\n`;
}

function sampleEntryAtLonLat(entry, lonDeg, latDeg, decodeFn) {
  const rect = entry.rectangle;
  const size = entry.size;
  const lonRad = lonDeg * DEG_TO_RAD;
  const latRad = latDeg * DEG_TO_RAD;
  const col = Math.max(
    0,
    Math.min(
      size - 1,
      Math.floor(((lonRad - rect.west) / (rect.east - rect.west)) * size),
    ),
  );
  const row = Math.max(
    0,
    Math.min(
      size - 1,
      Math.floor(((rect.north - latRad) / (rect.north - rect.south)) * size),
    ),
  );
  return decodeFn(entry.rgbaHydroData, row * size + col);
}

async function verifyPmtilesEndToEnd(mod = pmtilesBuilder) {
  const seqStream = Readable.from([createAtchafalayaGeoJsonSeqText()]);
  const ascStream = Readable.from([createLouisianaShelfGebcoAsc()]);

  let compiled;
  try {
    compiled = await mod.compileHydroPMTilesArchive({
      inputs: [seqStream],
      gebco: ascStream,
      minZoom: 7,
      maxZoom: 8,
      tileSize: 64,
      minStrahlerOrder: 4,
      boundsDeg: [-92.15, 28.15, -91.05, 31.0],
    });
  } catch (err) {
    assert.fail(
      `compileHydroPMTilesArchive threw unexpectedly: ${err.message}`,
    );
  }

  assert.equal(
    compiled.featureCounts.rivers,
    1,
    "minStrahlerOrder=4 must keep ORD_STRA=8 Atchafalaya and drop ORD_STRA=2 ditch",
  );
  assert.equal(compiled.featureCounts.lakes, 1);
  assert.ok(compiled.tiles.length >= 4);
  for (let i = 1; i < compiled.tiles.length; i++) {
    assert.ok(
      compiled.tiles[i].tileId > compiled.tiles[i - 1].tileId,
      "compiled Hilbert tileId sequence must be strictly monotonic",
    );
  }

  const header = parsePMTilesHeader(compiled.archiveBytes);
  const rootDirRaw = await decompressPMTilesBytes(
    compiled.archiveBytes.subarray(
      header.rootDirOffset,
      header.rootDirOffset + header.rootDirBytes,
    ),
    header.internalCompression,
  );
  const directory = decodePMTilesDirectory(rootDirRaw);
  assert.equal(directory.length, compiled.tiles.length);
  for (let i = 1; i < directory.length; i++) {
    assert.ok(
      directory[i].tileId > directory[i - 1].tileId,
      "encoded PMTiles v3 directory must be strictly monotonic in Hilbert tileId",
    );
  }

  const metadata = mod.readPMTilesJsonMetadata(compiled.archiveBytes);
  assert.ok(metadata, "PMTiles JSON metadata must be present");
  assert.equal(metadata.schema, "cesium-hydro-pmtiles-v1");
  assert.equal(metadata.creditHtml, DEFAULT_HYDRO_PMTILES_CREDIT_HTML);
  assert.match(metadata.creditHtml, /CC-BY 4\.0/);
  assert.match(metadata.creditHtml, /CC0/);
  assertZeroHostPii(JSON.stringify(metadata), "PMTiles JSON metadata");
  assertZeroHostPii(compiled.archiveBytes, "PMTiles binary archive");

  const runtime = await pmtilesBuilder.loadEnginePmtilesRuntime();
  const rangeRequests = [];
  const archive = new runtime.PMTilesHydroArchive({
    url: "https://example.invalid/atchafalaya-shelf.pmtiles",
    creditHtml: metadata.creditHtml,
    rangeFetcher: (start, length) => {
      rangeRequests.push([start, length]);
      return Promise.resolve(
        compiled.archiveBytes.slice(start, start + length),
      );
    },
  });

  const emittedCredits = [];
  const frameState = {
    creditDisplay: {
      addCreditToNextFrame(credit) {
        emittedCredits.push(credit.html ?? String(credit));
      },
    },
  };
  assert.equal(archive.bytesFetched, 0);
  assert.equal(
    archive.addCreditsToFrame(frameState),
    false,
    "CreditDisplay must stay false before any PMTiles Range bytes resolve",
  );
  assert.equal(emittedCredits.length, 0);

  const provider = runtime.PMTilesWaterAndBathymetryProvider.fromArchive(
    archive,
    {
      tileSize: 64,
      minStreamingLevel: 7,
      maxStreamingLevel: 8,
    },
  );

  const atchCoord = runtime.wmtsCoordAtLonLat(
    -91.45 * DEG_TO_RAD,
    30.15 * DEG_TO_RAD,
    8,
  );
  const atchEntry = await provider.prefetchTile(atchCoord.x, atchCoord.y, 8);
  assert.ok(atchEntry, "Atchafalaya Z8 tile must resolve from PMTiles archive");
  assert.ok(rangeRequests.length >= 2 && archive.bytesFetched > 0);
  assert.equal(archive.addCreditsToFrame(frameState), true);
  assert.equal(emittedCredits.length, 1);
  assert.equal(emittedCredits[0], DEFAULT_HYDRO_PMTILES_CREDIT_HTML);

  const riverTexel = sampleEntryAtLonLat(
    atchEntry,
    -91.45,
    30.15,
    mod.decodeHydroPackedTexel,
  );
  const leveeTexel = sampleEntryAtLonLat(
    atchEntry,
    -91.68,
    30.15,
    mod.decodeHydroPackedTexel,
  );
  assert.ok(
    riverTexel.mask > 127 && riverTexel.waterTypeCode === 9,
    `Atchafalaya channel (-91.45, 30.15) must resolve as wet river (mask>127, type=9), got mask=${riverTexel.mask}, type=${riverTexel.waterTypeCode}`,
  );
  assert.ok(
    leveeTexel.mask < 127,
    `Nearby dry levee (-91.68, 30.15) must resolve as dry land (mask<127), got ${leveeTexel.mask}`,
  );

  const lakeCoord = runtime.wmtsCoordAtLonLat(
    -91.52 * DEG_TO_RAD,
    29.8 * DEG_TO_RAD,
    8,
  );
  const lakeEntry = await provider.prefetchTile(lakeCoord.x, lakeCoord.y, 8);
  assert.ok(lakeEntry, "Grand Lake Z8 tile must resolve");
  const lakeTexel = sampleEntryAtLonLat(
    lakeEntry,
    -91.52,
    29.8,
    mod.decodeHydroPackedTexel,
  );
  assert.ok(
    lakeTexel.mask > 127 && lakeTexel.waterTypeCode === 2,
    `HydroLAKES Grand Lake must resolve as lake water (type=2), got mask=${lakeTexel.mask}, type=${lakeTexel.waterTypeCode}`,
  );

  const shelfSamples = [];
  for (const latDeg of [29.32, 28.88, 28.25]) {
    const sc = runtime.wmtsCoordAtLonLat(
      -91.5 * DEG_TO_RAD,
      latDeg * DEG_TO_RAD,
      8,
    );
    const se = await provider.prefetchTile(sc.x, sc.y, 8);
    assert.ok(se, `GEBCO shelf tile at lat=${latDeg} must resolve`);
    shelfSamples.push(
      sampleEntryAtLonLat(se, -91.5, latDeg, mod.decodeHydroPackedTexel),
    );
  }
  const [nearshore, midShelf, outerShelf] = shelfSamples;
  assert.ok(nearshore.mask > 200 && outerShelf.mask > 200);
  assert.ok(
    nearshore.depthMeters > 4 && nearshore.depthMeters < 22,
    `nearshore depth should be ~8 m, got ${nearshore.depthMeters.toFixed(2)} m`,
  );
  assert.ok(
    midShelf.depthMeters > nearshore.depthMeters + 20 &&
      outerShelf.depthMeters > midShelf.depthMeters + 40,
    `GEBCO shelf depth must increase monotonically offshore: ${nearshore.depthMeters.toFixed(1)} -> ${midShelf.depthMeters.toFixed(1)} -> ${outerShelf.depthMeters.toFixed(1)} m`,
  );
  assert.ok(
    outerShelf.depthMeters > 95 && outerShelf.depthMeters < 140,
    `outer shelf depth should be ~120 m, got ${outerShelf.depthMeters.toFixed(2)} m`,
  );

  assert.throws(
    () =>
      mod.assertUntrackedOutputPath(
        "packages/engine/Source/Assets/WaterMask/hydro.pmtiles",
        { repoRoot: ROOT },
      ),
    /R-2026-10-22-5/,
  );

  archive.destroy();
}

/**
 * Encodes a spec-compliant NetCDF-3 classic (`CDF\x01`) binary file with
 * transposed `(lon, lat)` `NC_SHORT` variables (`amplitude` in `cm` with
 * `scale_factor = 0.1`, `phase` in `degrees` with `scale_factor = 0.01`,
 * `_FillValue = -32767`).
 */
function buildClassicNetcdf3Buffer({
  lon,
  lat,
  ampCmLonMajor,
  phaseDegLonMajor,
}) {
  const NC_CHAR = 2;
  const NC_SHORT = 3;
  const NC_DOUBLE = 6;
  const NC_DIMENSION = 10;
  const NC_VARIABLE = 11;
  const NC_ATTRIBUTE = 12;

  const chunks = [];
  const pushI32 = (v) => {
    const b = Buffer.alloc(4);
    b.writeInt32BE(v, 0);
    chunks.push(b);
  };
  const pushName = (s) => {
    const raw = Buffer.from(s, "latin1");
    pushI32(raw.length);
    const pad = (4 - (raw.length % 4)) % 4;
    chunks.push(raw);
    if (pad > 0) {
      chunks.push(Buffer.alloc(pad));
    }
  };
  const pushAttrChar = (name, text) => {
    pushName(name);
    pushI32(NC_CHAR);
    const raw = Buffer.from(text, "latin1");
    pushI32(raw.length);
    const pad = (4 - (raw.length % 4)) % 4;
    chunks.push(raw);
    if (pad > 0) {
      chunks.push(Buffer.alloc(pad));
    }
  };
  const pushAttrShort = (name, val) => {
    pushName(name);
    pushI32(NC_SHORT);
    pushI32(1);
    const b = Buffer.alloc(4);
    b.writeInt16BE(val, 0);
    chunks.push(b);
  };
  const pushAttrDouble = (name, val) => {
    pushName(name);
    pushI32(NC_DOUBLE);
    pushI32(1);
    const b = Buffer.alloc(8);
    b.writeDoubleBE(val, 0);
    chunks.push(b);
  };

  chunks.push(Buffer.from([0x43, 0x44, 0x46, 0x01])); // "CDF\x01"
  pushI32(0); // numrecs

  pushI32(NC_DIMENSION);
  pushI32(2);
  pushName("lon");
  pushI32(lon.length);
  pushName("lat");
  pushI32(lat.length);

  pushI32(0); // global attrs absent
  pushI32(0);

  const slon = lon.length;
  const slat = lat.length;
  const align4 = (n) => Math.ceil(n / 4) * 4;
  const lonBytes = align4(slon * 8);
  const latBytes = align4(slat * 8);
  const gridShortBytes = align4(slon * slat * 2);

  pushI32(NC_VARIABLE);
  pushI32(4);

  const beginPatchOffsets = [];
  const emitVarHeader = (name, dimIds, attrsFn, ncType, vsize) => {
    pushName(name);
    pushI32(dimIds.length);
    for (const d of dimIds) {
      pushI32(d);
    }
    attrsFn();
    pushI32(ncType);
    pushI32(vsize);
    const currentLen = chunks.reduce((s, c) => s + c.length, 0);
    beginPatchOffsets.push(currentLen);
    pushI32(0);
  };

  emitVarHeader(
    "lon",
    [0],
    () => {
      pushI32(NC_ATTRIBUTE);
      pushI32(1);
      pushAttrChar("units", "degrees_east");
    },
    NC_DOUBLE,
    lonBytes,
  );
  emitVarHeader(
    "lat",
    [1],
    () => {
      pushI32(NC_ATTRIBUTE);
      pushI32(1);
      pushAttrChar("units", "degrees_north");
    },
    NC_DOUBLE,
    latBytes,
  );
  emitVarHeader(
    "amplitude",
    [0, 1], // Transposed (lon, lat) axis order!
    () => {
      pushI32(NC_ATTRIBUTE);
      pushI32(4);
      pushAttrChar("units", "cm");
      pushAttrShort("_FillValue", -32767);
      pushAttrDouble("scale_factor", 0.1);
      pushAttrDouble("add_offset", 0.0);
    },
    NC_SHORT,
    gridShortBytes,
  );
  emitVarHeader(
    "phase",
    [0, 1], // Transposed (lon, lat) axis order!
    () => {
      pushI32(NC_ATTRIBUTE);
      pushI32(3);
      pushAttrChar("units", "degrees");
      pushAttrShort("_FillValue", -32767);
      pushAttrDouble("scale_factor", 0.02);
    },
    NC_SHORT,
    gridShortBytes,
  );

  const headerBuf = Buffer.concat(chunks);
  const lonStart = align4(headerBuf.length);
  const latStart = lonStart + lonBytes;
  const ampStart = latStart + latBytes;
  const phaStart = ampStart + gridShortBytes;
  const totalSize = phaStart + gridShortBytes;

  const out = Buffer.alloc(totalSize);
  headerBuf.copy(out, 0);
  out.writeInt32BE(lonStart, beginPatchOffsets[0]);
  out.writeInt32BE(latStart, beginPatchOffsets[1]);
  out.writeInt32BE(ampStart, beginPatchOffsets[2]);
  out.writeInt32BE(phaStart, beginPatchOffsets[3]);

  for (let i = 0; i < slon; i++) {
    out.writeDoubleBE(lon[i], lonStart + i * 8);
  }
  for (let j = 0; j < slat; j++) {
    out.writeDoubleBE(lat[j], latStart + j * 8);
  }
  for (let k = 0; k < slon * slat; k++) {
    out.writeInt16BE(ampCmLonMajor[k], ampStart + k * 2);
    out.writeInt16BE(phaseDegLonMajor[k], phaStart + k * 2);
  }
  return out;
}

function writeSyntheticEot20NetcdfDir(dir) {
  const srcStep = 5.0;
  const slon = 72; // -180 .. 175
  const slat = 37; // -90 .. 90
  const lon = new Float64Array(slon);
  const lat = new Float64Array(slat);
  for (let i = 0; i < slon; i++) {
    lon[i] = -180 + i * srcStep;
  }
  for (let j = 0; j < slat; j++) {
    lat[j] = -90 + j * srcStep;
  }

  for (let c = 0; c < EOT20_17.length; c++) {
    const id = EOT20_17[c];
    const ampShort = new Int16Array(slon * slat);
    const phaShort = new Int16Array(slon * slat);
    const scale = c === 0 ? 1.0 : Math.max(0.04, 0.5 / (c + 1));

    for (let i = 0; i < slon; i++) {
      const lam = lon[i];
      for (let j = 0; j < slat; j++) {
        const phi = lat[j];
        // Transposed (lon, lat) storage index: i * slat + j
        const k = i * slat + j;
        if (Math.abs(phi) > 80) {
          ampShort[k] = -32767;
          phaShort[k] = -32767;
          continue;
        }

        let ampM;
        let phaseDeg;
        // Explicit 359 deg -> 1 deg Greenwich phase seam across lon = 0 -> 5 at |lat| <= 5.
        if (Math.abs(phi) <= 5 && (lam === 0 || lam === 5)) {
          ampM = 0.6 * scale;
          phaseDeg = lam === 0 ? 359.0 : 1.0;
        } else {
          let dLon = lam - -30.0;
          while (dLon > 180) {
            dLon -= 360;
          }
          while (dLon < -180) {
            dLon += 360;
          }
          const dx = dLon * Math.cos((50.0 * Math.PI) / 180.0);
          const dy = phi - 50.0;
          const dist = Math.hypot(dx, dy);
          if (dist < 1e-6) {
            ampM = 0.0;
            phaseDeg = 0.0;
          } else {
            const vortex = Math.min(0.7, 0.05 * dist);
            const farWave =
              dist < 20
                ? (dist / 20) * 0.25
                : 0.28 + 0.14 * Math.cos(((lam + 17 * c) * Math.PI) / 180.0);
            ampM = scale * (0.65 * vortex + 0.35 * farWave);
            const rawDeg =
              (Math.atan2(dy, dx) * 180.0) / Math.PI +
              (dist > 25 ? lam * 0.8 : 0);
            phaseDeg = ((rawDeg % 360) + 360) % 360;
          }
        }
        // Stored in tenths of a cm (scale_factor = 0.1 -> cm, then * 0.01 -> m) and 0.02 deg.
        ampShort[k] = Math.round((ampM * 100.0) / 0.1);
        phaShort[k] = Math.round(phaseDeg / 0.02);
      }
    }

    const ncBuf = buildClassicNetcdf3Buffer({
      lon,
      lat,
      ampCmLonMajor: ampShort,
      phaseDegLonMajor: phaShort,
    });
    fs.writeFileSync(path.join(dir, `${id}_ocean_eot20.nc`), ncBuf);
  }
}

function verifyEot20EndToEnd(ncDir, outDir, mod = eot20Builder) {
  const eot2Out = path.join(outDir, "eot20-17.eot2");
  const processed = [];
  let compiled;
  try {
    compiled = mod.compileEot20HarmonicArchive({
      inputDir: ncDir,
      constituents: EOT20_17,
      stepDeg: 2.5,
      format: "eot2",
      outPath: eot2Out,
      repoRoot: ROOT,
      onConstituentProcessed: (info) => processed.push(info.id),
    });
  } catch (err) {
    assert.fail(
      `compileEot20HarmonicArchive threw unexpectedly: ${err.message}`,
    );
  }

  assert.deepEqual(
    processed,
    [...EOT20_17],
    "all 17 EOT20 constituents must be streamed sequentially one at a time",
  );
  assert.ok(fs.existsSync(eot2Out));

  const diskBytes = fs.readFileSync(eot2Out);
  assertZeroHostPii(diskBytes, "EOT2 binary archive");

  const unwrapped = mod.unwrapEot2Archive(diskBytes);
  assert.equal(unwrapped.format, "EOT2");
  assert.match(unwrapped.creditHtml, /CC BY 4\.0/);
  assert.match(unwrapped.creditHtml, /10\.17882\/79489/);
  assertZeroHostPii(JSON.stringify(unwrapped.metadata), "EOT2 JSON metadata");

  const grid = new TideConstituentGrid(unwrapped.tcg1ArrayBuffer);
  assert.deepEqual(grid.constituentIds, [...EOT20_17]);

  // Verify 359 deg -> 1 deg Greenwich phase wrap at midpoint (lon = 2.5 deg, lat = 0 deg):
  // complex (re, im) resampling + sampling stays near 0 rad, whereas naive scalar phase
  // averaging of (359 deg, 1 deg) flips to 180 deg (pi rad).
  const station = grid.createStation();
  grid.sampleInto(0.0, 0.0, station);
  const pWest = station.phaseLagRadians[0];
  grid.sampleInto(5.0, 0.0, station);
  const pEast = station.phaseLagRadians[0];
  const naiveScalarAvg = 0.5 * (pWest + pEast);
  assert.ok(
    Math.abs(naiveScalarAvg - Math.PI) < 0.05,
    `naive scalar phase average of (359 deg, 1 deg) must be ~pi, got ${naiveScalarAvg}`,
  );

  grid.sampleInto(2.5, 0.0, station);
  const midPhaseSigned = Math.atan2(
    Math.sin(station.phaseLagRadians[0]),
    Math.cos(station.phaseLagRadians[0]),
  );
  assert.ok(
    Math.abs(midPhaseSigned) < 0.05,
    `complex (re, im) interpolation across 359->1 deg seam must stay near 0 rad (<0.05), got ${midPhaseSigned.toFixed(4)} rad`,
  );
  assert.ok(
    station.amplitudeM[0] > 0.55,
    `seam midpoint amplitude must stay unattenuated (~0.60 m), got ${station.amplitudeM[0].toFixed(4)} m`,
  );

  // Also check sub-cell runtime sampleInto at lon = 1.25 deg between 359 deg and 0 deg.
  grid.sampleInto(1.25, 0.0, station);
  const subCellSigned = Math.atan2(
    Math.sin(station.phaseLagRadians[0]),
    Math.cos(station.phaseLagRadians[0]),
  );
  assert.ok(Math.abs(subCellSigned) < 0.05);

  // Amphidrome center (-30 deg, 50 deg) collapse (< 0.02 m) & full-circle continuity.
  grid.sampleInto(-30.0, 50.0, station);
  assert.ok(
    station.amplitudeM[0] < 0.02,
    `amphidrome center (-30, 50) amplitude must collapse < 0.02 m, got ${station.amplitudeM[0]}`,
  );
  const amph = mod.verifyAmphidromeContinuity(grid, -30.0, 50.0, 10.0, 0);
  assert.ok(amph.centerAmplitudeM < 0.02);

  // HarmonicTideModel.predict across spring (syzygy) and neap (quadrature) epochs.
  grid.sampleInto(2.5, 0.0, station);
  const springEpoch = JulianDate.fromIso8601("2024-04-08T18:00:00Z");
  const neapEpoch = JulianDate.fromIso8601("2024-04-15T18:00:00Z");
  let springMin = Infinity;
  let springMax = -Infinity;
  let neapMin = Infinity;
  let neapMax = -Infinity;
  for (let h = 0; h <= 24; h++) {
    const sPred = HarmonicTideModel.predict(
      JulianDate.addHours(springEpoch, h, new JulianDate()),
      station,
    );
    const nPred = HarmonicTideModel.predict(
      JulianDate.addHours(neapEpoch, h, new JulianDate()),
      station,
    );
    assert.equal(sPred.valid, true);
    assert.equal(nPred.valid, true);
    assert.ok(Number.isFinite(sPred.heightM) && Number.isFinite(nPred.heightM));
    springMin = Math.min(springMin, sPred.heightM);
    springMax = Math.max(springMax, sPred.heightM);
    neapMin = Math.min(neapMin, nPred.heightM);
    neapMax = Math.max(neapMax, nPred.heightM);
  }
  assert.ok(
    springMax - springMin > neapMax - neapMin,
    "17-constituent spring range must exceed neap range",
  );

  // Verify raw TCG1 + sidecar mode and unwrapEot2Archive accepting raw TCG1.
  const tcg1Out = path.join(outDir, "eot20-17.tcg");
  mod.compileEot20HarmonicArchive({
    inputDir: ncDir,
    constituents: EOT20_17,
    stepDeg: 5.0,
    format: "tcg1",
    outPath: tcg1Out,
    repoRoot: ROOT,
  });
  const sidecar = JSON.parse(fs.readFileSync(`${tcg1Out}.credit.json`, "utf8"));
  const unwrappedRaw = mod.unwrapEot2Archive(fs.readFileSync(tcg1Out), {
    sidecarMetadata: sidecar,
  });
  assert.equal(unwrappedRaw.format, "TCG1");
  assert.equal(unwrappedRaw.createGrid().constituentCount, 17);

  assert.throws(
    () =>
      mod.assertUntrackedOutputPath(
        "packages/engine/Source/Assets/Tides/eot20-0p5deg.tcg",
        { repoRoot: ROOT },
      ),
    /R-2026-10-22-5/,
  );

  return compiled;
}

test("1. Streaming HydroRIVERS Atchafalaya distributary + HydroLAKES + GEBCO -> PMTiles v3 archive + CreditDisplay gating", async () => {
  await verifyPmtilesEndToEnd(pmtilesBuilder);
});

test("2. 17-constituent EOT20 NetCDF-3 -> EOT2 harmonic archive + amphidrome & 359->1 deg branch-cut continuity", () =>
  withLaneTmp(
    "eot20-e2e-",
    (tmpDir) => {
      const ncDir = path.join(tmpDir, "nc");
      const outDir = path.join(tmpDir, "out");
      fs.mkdirSync(ncDir, { recursive: true });
      fs.mkdirSync(outDir, { recursive: true });
      writeSyntheticEot20NetcdfDir(ncDir);
      verifyEot20EndToEnd(ncDir, outDir, eot20Builder);
    },
    { laneName: SPEC_TMP_LANE },
  ));

test("3. R-2026-10-22-5 untracked output path enforcement and CLI --self-test child execution", () => {
  for (const forbidden of [
    "packages/engine/Source/Assets/WaterMask/hydro.pmtiles",
    "Source/Assets/WaterMask/hydro.pmtiles",
    "Apps/CesiumViewer/hydro.pmtiles",
  ]) {
    assert.throws(
      () =>
        pmtilesBuilder.assertUntrackedOutputPath(forbidden, { repoRoot: ROOT }),
      /R-2026-10-22-5/,
    );
    assert.throws(
      () =>
        eot20Builder.assertUntrackedOutputPath(forbidden, { repoRoot: ROOT }),
      /R-2026-10-22-5/,
    );
    assert.ok(
      pmtilesBuilder.assertUntrackedOutputPath(forbidden, {
        repoRoot: ROOT,
        allowTrackedOutput: true,
      }),
    );
    assert.ok(
      eot20Builder.assertUntrackedOutputPath(forbidden, {
        repoRoot: ROOT,
        allowTrackedOutput: true,
      }),
    );
  }

  const pmOut = execFileSync(
    process.execPath,
    [PMTILES_TOOL_PATH, "--self-test"],
    {
      cwd: ROOT,
      encoding: "utf8",
    },
  );
  assert.match(pmOut, /build-pmtiles-hydro-archive self-test:/);
  assert.match(pmOut, /Atchafalaya mask=/);

  const eotOut = execFileSync(
    process.execPath,
    [EOT20_TOOL_PATH, "--self-test"],
    {
      cwd: ROOT,
      encoding: "utf8",
    },
  );
  assert.match(eotOut, /build-eot20-harmonic-archive self-test:/);
  assert.match(eotOut, /17 constituents/);
});

test("4. Targeted inertness mutants (>= 6 exact-once anchor mutations) all fail with AssertionError", () =>
  withLaneTmp(
    "hydro-mutants-",
    async (tmpDir) => {
      const ncDir = path.join(tmpDir, "nc");
      const outDir = path.join(tmpDir, "out");
      fs.mkdirSync(ncDir, { recursive: true });
      fs.mkdirSync(outDir, { recursive: true });
      writeSyntheticEot20NetcdfDir(ncDir);

      // Mutant 1: Reversing Hilbert tileId sort breaks PMTiles directory monotonicity.
      const m1Hilbert = await importMutated(PMTILES_TOOL_PATH, [
        [
          "  rawTiles.sort((a, b) => a.tileId - b.tileId);\n  const rLen = tileSize * tileSize * 4;",
          "  rawTiles.sort((a, b) => b.tileId - a.tileId);\n  const rLen = tileSize * tileSize * 4;",
        ],
      ]);
      await assert.rejects(
        () => verifyPmtilesEndToEnd(m1Hilbert),
        assert.AssertionError,
        "Mutant 1 (reversed Hilbert sort) must fail with AssertionError",
      );

      // Mutant 2: Bypassing R-2026-10-22-5 tracked-path guard in PMTiles builder.
      const m2PmGuard = await importMutated(PMTILES_TOOL_PATH, [
        [
          "  if (!allowTrackedOutput && isTrackedTreeTarget) {",
          "  if (false && !allowTrackedOutput && isTrackedTreeTarget) {",
        ],
      ]);
      await assert.rejects(
        () => verifyPmtilesEndToEnd(m2PmGuard),
        assert.AssertionError,
        "Mutant 2 (bypassed PMTiles R-2026-10-22-5 guard) must fail with AssertionError",
      );

      // Mutant 3: Dropping embedded creditHtml metadata in PMTiles builder.
      const m3PmCredit = await importMutated(PMTILES_TOOL_PATH, [
        [
          '    name: "cesium-planetary-hydrography",\n    creditHtml,\n    attribution: creditHtml,',
          '    name: "cesium-planetary-hydrography",\n    creditHtml: "",\n    attribution: "",',
        ],
      ]);
      await assert.rejects(
        () => verifyPmtilesEndToEnd(m3PmCredit),
        assert.AssertionError,
        "Mutant 3 (dropped PMTiles creditHtml) must fail with AssertionError",
      );

      // Mutant 4: Dropping high-order ORD_STRA distributaries (omitting Atchafalaya).
      const m4OrdStra = await importMutated(PMTILES_TOOL_PATH, [
        [
          "    if (strahlerOrder < minStrahlerOrder) {",
          "    if (strahlerOrder >= 6 || strahlerOrder < minStrahlerOrder) {",
        ],
      ]);
      await assert.rejects(
        () => verifyPmtilesEndToEnd(m4OrdStra),
        assert.AssertionError,
        "Mutant 4 (dropped ORD_STRA>=6 Atchafalaya distributary) must fail with AssertionError",
      );

      // Mutant 5: Replacing complex (re, im) bilinear resample with naive scalar (amp, phase) average.
      const m5ScalarPhase = await importMutated(EOT20_TOOL_PATH, [
        [
          "        if (w > 0 && Number.isFinite(re[k]) && Number.isFinite(im[k])) {\n          sumRe += w * re[k];\n          sumIm += w * im[k];\n          weight += w;\n        }",
          "        if (w > 0 && Number.isFinite(re[k]) && Number.isFinite(im[k])) {\n          const a = Math.hypot(re[k], im[k]);\n          const p = (Math.atan2(im[k], re[k]) + 2 * Math.PI) % (2 * Math.PI);\n          sumRe += w * a;\n          sumIm += w * p;\n          weight += w;\n        }",
        ],
        [
          "      if (weight > 0) {\n        outRe[idx] = sumRe / weight;\n        outIm[idx] = sumIm / weight;\n      }",
          "      if (weight > 0) {\n        const aAvg = sumRe / weight;\n        const pAvg = sumIm / weight;\n        outRe[idx] = aAvg * Math.cos(pAvg);\n        outIm[idx] = aAvg * Math.sin(pAvg);\n      }",
        ],
      ]);
      assert.throws(
        () => verifyEot20EndToEnd(ncDir, outDir, m5ScalarPhase),
        assert.AssertionError,
        "Mutant 5 (naive scalar phase average across 359->1 deg seam) must fail with AssertionError",
      );

      // Mutant 6: Skipping CF cm -> metres scaling (1.0 instead of 0.01).
      const m6CmScale = await importMutated(EOT20_TOOL_PATH, [
        [
          '    const phase = orient(phaVar, readVariable(buffer, phaVar));\n    const units = String(ampVar.attrs.get("units") ?? "").toLowerCase();\n    const toMetres = units.includes("m") && !units.includes("cm") ? 1.0 : 0.01;',
          '    const phase = orient(phaVar, readVariable(buffer, phaVar));\n    const units = String(ampVar.attrs.get("units") ?? "").toLowerCase();\n    const toMetres = units ? 1.0 : 1.0;',
        ],
      ]);
      assert.throws(
        () => verifyEot20EndToEnd(ncDir, outDir, m6CmScale),
        assert.AssertionError,
        "Mutant 6 (skipped cm->m scaling) must fail with AssertionError",
      );

      // Mutant 7: Bypassing R-2026-10-22-5 tracked-path guard in EOT20 builder.
      const m7EotGuard = await importMutated(EOT20_TOOL_PATH, [
        [
          "  if (!allowTrackedOutput && isTrackedTreeTarget) {",
          "  if (false && !allowTrackedOutput && isTrackedTreeTarget) {",
        ],
      ]);
      assert.throws(
        () => verifyEot20EndToEnd(ncDir, outDir, m7EotGuard),
        assert.AssertionError,
        "Mutant 7 (bypassed EOT20 R-2026-10-22-5 guard) must fail with AssertionError",
      );
    },
    { laneName: SPEC_TMP_LANE },
  ));
