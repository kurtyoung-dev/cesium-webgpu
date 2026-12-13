#!/usr/bin/env node
// build-eot20-harmonic-archive.mjs — streaming 17-constituent EOT20 harmonic archive ("EOT2" + "TCG1") compiler.
// @purpose Streams 17 EOT20 NetCDF-3 constituent grids one constituent at a time into an untracked EOT2 harmonic archive wrapping a TCG1 payload with embedded CC BY 4.0 CreditDisplay metadata and amphidrome continuity verification.
// @status ACTIVE

import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

import HarmonicTideModel from "../packages/engine/Source/Core/HarmonicTideModel.js";
import JulianDate from "../packages/engine/Source/Core/JulianDate.js";
import TideConstituentGrid from "../packages/engine/Source/Core/TideConstituentGrid.js";
import {
  EOT20_17,
  encode,
  SANITY,
  sanityCheck,
} from "./build-eot20-constituent-grid.mjs";
import {
  readNetcdf3,
  readVariable,
  resolveGridOrder,
  transposeToLatMajor,
} from "./lib/eot20-netcdf3-reader.mjs";

const MODULE_DIR = import.meta.url.startsWith("file:")
  ? path.dirname(fileURLToPath(import.meta.url))
  : path.resolve("Tools");
const REPO_ROOT = path.resolve(MODULE_DIR, "..");

export const EOT2_MAGIC = 0x32544f45;
export const EOT2_VERSION = 1;
export const EOT2_FIXED_HEADER_BYTES = 24;
export const EOT2_SCHEMA = "cesium-eot20-harmonic-v2";
export const EOT20_DOI_URL = "https://doi.org/10.17882/79489";
export const DEFAULT_EOT20_CREDIT_HTML =
  "EOT20 Ocean Tide Model (DGFI-TUM, Hart-Davis et al. 2021, DOI 10.17882/79489, CC BY 4.0)";
export const EOT20_VERBATIM_ATTRIBUTION =
  "Ocean tide constituents derived from EOT20 (Hart-Davis, M. G., Piccioni, G., Dettmering, D., Schwatke, C., Passaro, M., and Seitz, F., 2021, SEANOE, https://doi.org/10.17882/79489), licensed CC BY 4.0. Resampled from the published 0.125-degree grid to a coarser grid and re-encoded; this is a modified derivative and is not the original dataset.";

const AMP_NAMES = ["amplitude", "amp", "Amplitude", "ha"];
const PHA_NAMES = ["phase", "pha", "Phase", "hp", "phase_lag"];
const RE_NAMES = ["real", "hRe", "re", "Re"];
const IM_NAMES = ["imag", "hIm", "im", "Im", "imaginary"];
const LON_NAMES = ["lon", "longitude", "x"];
const LAT_NAMES = ["lat", "latitude", "y"];
const align8 = (n) => Math.ceil(n / 8) * 8;

export function assertUntrackedOutputPath(outPath, opts = {}) {
  if (typeof outPath !== "string" || !outPath.trim()) {
    throw new Error("Output path (--out) must be a non-empty string.");
  }
  const repoRoot = path.resolve(opts.repoRoot ?? REPO_ROOT);
  const allowTrackedOutput = opts.allowTrackedOutput === true;
  const resolved = path.resolve(repoRoot, outPath);
  const norm = (p) =>
    process.platform === "win32"
      ? path.resolve(p).toLowerCase()
      : path.resolve(p);
  const tNorm = norm(resolved);
  const isTrackedTreeTarget = ["packages", "Source", "Apps"].some((s) => {
    const p = norm(path.join(repoRoot, s));
    return tNorm === p || tNorm.startsWith(`${p}${path.sep}`);
  });
  if (!allowTrackedOutput && isTrackedTreeTarget) {
    throw new Error(
      `R-2026-10-22-5: refusing tracked output path (${resolved}); pass --allow-tracked-output to override.`,
    );
  }
  return resolved;
}

function pickVar(vars, names) {
  for (const n of names) if (vars.has(n)) return vars.get(n);
  const low = new Map([...vars.keys()].map((k) => [k.toLowerCase(), k]));
  for (const n of names) {
    const hit = low.get(n.toLowerCase());
    if (hit !== undefined) return vars.get(hit);
  }
  return undefined;
}

function findConstituentNetcdfFile(dir, id) {
  const entries = fs.readdirSync(dir).filter((f) => /\.nc$/i.test(f));
  const rx = new RegExp(`(^|[^a-z0-9])${id.toLowerCase()}([^a-z0-9]|$)`, "i");
  const hits = entries.filter((f) => rx.test(f));
  if (hits.length !== 1) {
    throw new Error(
      `Expected 1 NetCDF-3 file for ${id} in ${dir}, matched ${hits.length}.`,
    );
  }
  return path.join(dir, hits[0]);
}

function decodeConstituentNetcdfBuffer(buffer, label, imagSign) {
  const { variables } = readNetcdf3(buffer);
  const lonVar = pickVar(variables, LON_NAMES);
  const latVar = pickVar(variables, LAT_NAMES);
  if (!lonVar || !latVar)
    throw new Error(`${label}: missing lon/lat variables.`);
  const lon = readVariable(buffer, lonVar);
  const lat = readVariable(buffer, latVar);
  if (lon.length < 2 || lat.length < 2)
    throw new Error(`${label}: degenerate grid.`);
  const orient = (v, vals) =>
    resolveGridOrder(v, lonVar.name, latVar.name, lon.length, lat.length, label)
      .rowsAreLatitude
      ? vals
      : transposeToLatMajor(vals, lon.length, lat.length);

  const ampVar = pickVar(variables, AMP_NAMES);
  const phaVar = pickVar(variables, PHA_NAMES);
  if (ampVar && phaVar) {
    const amplitude = orient(ampVar, readVariable(buffer, ampVar));
    const phase = orient(phaVar, readVariable(buffer, phaVar));
    const units = String(ampVar.attrs.get("units") ?? "").toLowerCase();
    const toMetres = units.includes("m") && !units.includes("cm") ? 1.0 : 0.01;
    const re = new Float64Array(amplitude.length);
    const im = new Float64Array(amplitude.length);
    for (let i = 0; i < amplitude.length; i++) {
      const a = amplitude[i] * toMetres;
      const g = (phase[i] * Math.PI) / 180.0;
      re[i] = a * Math.cos(g);
      im[i] = a * Math.sin(g);
    }
    return { lon, lat, re, im };
  }
  const reVar = pickVar(variables, RE_NAMES);
  const imVar = pickVar(variables, IM_NAMES);
  if (reVar && imVar) {
    if (imagSign !== "positive" && imagSign !== "negative") {
      throw new Error(
        `${label}: (real, imag) requires --imag-sign positive|negative.`,
      );
    }
    const conj = imagSign === "negative" ? -1.0 : 1.0;
    const units = String(reVar.attrs.get("units") ?? "").toLowerCase();
    const toMetres = units.includes("m") && !units.includes("cm") ? 1.0 : 0.01;
    const rawRe = orient(reVar, readVariable(buffer, reVar));
    const rawIm = orient(imVar, readVariable(buffer, imVar));
    const re = Float64Array.from(rawRe, (v) => v * toMetres);
    const im = Float64Array.from(rawIm, (v) => conj * v * toMetres);
    return { lon, lat, re, im };
  }
  throw new Error(`${label}: missing (amplitude, phase) or (real, imag) pair.`);
}

export function resampleConstituentComplex(src, nx, ny, west, north, step) {
  const { lon, lat, re, im } = src;
  const slon = lon.length;
  const slat = lat.length;
  const lon0 = lon[0];
  const dlon = lon[1] - lon[0];
  const lat0 = lat[0];
  const dlat = lat[1] - lat[0];
  const wraps = Math.abs(slon * dlon) >= 360 - Math.abs(dlon) * 0.5;
  const outRe = new Float64Array(nx * ny);
  const outIm = new Float64Array(nx * ny);

  for (let j = 0; j < ny; j++) {
    const fy = (north - j * step - lat0) / dlat;
    const j0 = Math.max(0, Math.min(slat - 2, Math.floor(fy)));
    const ty = Math.max(0, Math.min(1, fy - j0));
    for (let i = 0; i < nx; i++) {
      let lam = west + i * step;
      while (lam < lon0) lam += 360;
      while (lam >= lon0 + 360) lam -= 360;
      const fx = (lam - lon0) / dlon;
      const i0 = Math.max(0, Math.min(slon - 1, Math.floor(fx)));
      const i1 = wraps ? (i0 + 1) % slon : Math.min(slon - 1, i0 + 1);
      const tx = Math.max(0, Math.min(1, fx - i0));
      let sumRe = 0;
      let sumIm = 0;
      let weight = 0;
      for (const [ci, cj, w] of [
        [i0, j0, (1 - tx) * (1 - ty)],
        [i1, j0, tx * (1 - ty)],
        [i0, j0 + 1, (1 - tx) * ty],
        [i1, j0 + 1, tx * ty],
      ]) {
        const k = cj * slon + ci;
        if (w > 0 && Number.isFinite(re[k]) && Number.isFinite(im[k])) {
          sumRe += w * re[k];
          sumIm += w * im[k];
          weight += w;
        }
      }
      const idx = j * nx + i;
      if (weight > 0) {
        outRe[idx] = sumRe / weight;
        outIm[idx] = sumIm / weight;
      } else {
        outRe[idx] = NaN;
        outIm[idx] = NaN;
      }
    }
  }
  return { re: outRe, im: outIm };
}

function createSparseSanityView(re, im, totalLen) {
  const stride = Math.max(1, Math.floor(totalLen / 4096));
  const n = Math.ceil(totalLen / stride);
  const reSub = Float64Array.from({ length: n }, (_, s) => re[s * stride]);
  const imSub = Float64Array.from({ length: n }, (_, s) => im[s * stride]);
  const wrap = (arr) =>
    new Proxy(arr, {
      get: (t, p) =>
        typeof p === "string" && /^\d+$/.test(p)
          ? t[Math.floor(Number(p) / stride)]
          : Reflect.get(t, p),
    });
  return { re: wrap(reSub), im: wrap(imSub) };
}

export function buildEot2JsonMetadata(opts) {
  const creditHtml = opts.creditHtml ?? DEFAULT_EOT20_CREDIT_HTML;
  return {
    schema: EOT2_SCHEMA,
    creditHtml,
    attribution: EOT20_VERBATIM_ATTRIBUTION,
    license: "CC-BY-4.0",
    doi: EOT20_DOI_URL,
    constituents: [...opts.constituents],
    stepDeg: opts.stepDeg,
    nx: opts.nx,
    ny: opts.ny,
    tcg1Sha256: opts.tcg1Sha256,
  };
}

export function wrapEot2Archive(tcg1Buffer, metadata) {
  const jsonUtf8 = Buffer.from(JSON.stringify(metadata), "utf8");
  const jsonBytes = jsonUtf8.byteLength;
  const tcg1Offset = align8(EOT2_FIXED_HEADER_BYTES + jsonBytes);
  const tcg1Bytes = tcg1Buffer.byteLength;
  const out = Buffer.alloc(tcg1Offset + tcg1Bytes);
  out.writeUInt32LE(EOT2_MAGIC, 0);
  out.writeUInt32LE(EOT2_VERSION, 4);
  out.writeUInt32LE(jsonBytes, 8);
  out.writeUInt32LE(tcg1Offset, 12);
  out.writeUInt32LE(tcg1Bytes, 16);
  out.writeUInt32LE(0, 20);
  jsonUtf8.copy(out, EOT2_FIXED_HEADER_BYTES);
  Buffer.from(
    tcg1Buffer.buffer,
    tcg1Buffer.byteOffset,
    tcg1Buffer.byteLength,
  ).copy(out, tcg1Offset);
  return out;
}

export function unwrapEot2Archive(bufOrU8, opts = {}) {
  const u8 = bufOrU8 instanceof Uint8Array ? bufOrU8 : new Uint8Array(bufOrU8);
  if (u8.byteLength < EOT2_FIXED_HEADER_BYTES)
    throw new Error("Truncated harmonic archive (< 24 B).");
  const view = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  const magic = view.getUint32(0, true);
  if (magic === EOT2_MAGIC) {
    const version = view.getUint32(4, true);
    if (version !== EOT2_VERSION)
      throw new Error(`Unsupported EOT2 version: ${version}`);
    const jsonBytes = view.getUint32(8, true);
    const tcg1Offset = view.getUint32(12, true);
    const tcg1Bytes = view.getUint32(16, true);
    if (
      tcg1Offset < EOT2_FIXED_HEADER_BYTES + jsonBytes ||
      tcg1Offset % 8 !== 0 ||
      tcg1Offset + tcg1Bytes > u8.byteLength
    ) {
      throw new Error("Malformed EOT2 envelope offsets or alignment.");
    }
    const jsonSlice = u8.subarray(
      EOT2_FIXED_HEADER_BYTES,
      EOT2_FIXED_HEADER_BYTES + jsonBytes,
    );
    const metadata = JSON.parse(new TextDecoder().decode(jsonSlice));
    if (metadata?.schema !== EOT2_SCHEMA || !metadata.creditHtml?.trim()) {
      throw new Error("EOT2 envelope is missing required creditHtml metadata.");
    }
    const tcg1ArrayBuffer = u8.buffer.slice(
      u8.byteOffset + tcg1Offset,
      u8.byteOffset + tcg1Offset + tcg1Bytes,
    );
    return {
      format: "EOT2",
      metadata,
      creditHtml: metadata.creditHtml,
      tcg1ArrayBuffer,
      createGrid: () => new TideConstituentGrid(tcg1ArrayBuffer),
    };
  }
  if (magic === TideConstituentGrid.MAGIC) {
    const tcg1ArrayBuffer = u8.buffer.slice(
      u8.byteOffset,
      u8.byteOffset + u8.byteLength,
    );
    const metadata = opts.sidecarMetadata ?? null;
    const creditHtml = metadata?.creditHtml ?? DEFAULT_EOT20_CREDIT_HTML;
    return {
      format: "TCG1",
      metadata,
      creditHtml,
      tcg1ArrayBuffer,
      createGrid: () => new TideConstituentGrid(tcg1ArrayBuffer),
    };
  }
  throw new Error(`Unknown harmonic archive magic: 0x${magic.toString(16)}`);
}

export function verifyAmphidromeContinuity(grid, lon, lat, rDeg = 5, cIdx = 0) {
  const st = grid.createStation();
  grid.sampleInto(lon, lat, st);
  if (!st.valid) throw new Error(`Amphidrome (${lon}, ${lat}) is no-data.`);
  const centerAmplitudeM = st.amplitudeM[cIdx];
  const n = 72;
  const cosLat = Math.max(0.1, Math.cos((lat * Math.PI) / 180.0));
  const ring = [];
  let ampSum = 0;
  let cosSum = 0;
  let sinSum = 0;
  const quads = new Set();
  for (let k = 0; k < n; k++) {
    const th = (2 * Math.PI * k) / n;
    const sLon = lon + (rDeg * Math.cos(th)) / cosLat;
    const sLat = lat + rDeg * Math.sin(th);
    grid.sampleInto(sLon, sLat, st);
    const amp = st.amplitudeM[cIdx];
    const phase = st.phaseLagRadians[cIdx];
    ring.push({ lon: sLon, lat: sLat, amp, phase });
    ampSum += amp;
    cosSum += Math.cos(phase);
    sinSum += Math.sin(phase);
    quads.add(Math.floor((phase / (2 * Math.PI)) * 4) % 4);
  }
  const ringMeanAmplitudeM = ampSum / n;
  const circularResultant = Math.hypot(cosSum, sinSum) / n;
  if (centerAmplitudeM > Math.max(0.02, ringMeanAmplitudeM * 0.25)) {
    throw new Error(
      `Amphidrome center ${centerAmplitudeM.toFixed(4)} m did not collapse.`,
    );
  }
  if (quads.size < 4 || circularResultant > 0.6) {
    throw new Error(
      `Amphidrome ring failed 360-deg phase sweep (q=${quads.size}).`,
    );
  }
  const seam = ring.find((a, k) => {
    const b = ring[(k + 1) % n];
    return (a.phase > 5.4 && b.phase < 0.9) || (b.phase > 5.4 && a.phase < 0.9);
  });
  if (!seam) throw new Error("Ring did not cross 0/360-deg phase branch cut.");
  const next = ring[(ring.indexOf(seam) + 1) % n];
  grid.sampleInto((seam.lon + next.lon) * 0.5, (seam.lat + next.lat) * 0.5, st);
  const seamMidAmp = st.amplitudeM[cIdx];
  const rawMid = st.phaseLagRadians[cIdx];
  const seamMidPhaseRadians = Math.atan2(Math.sin(rawMid), Math.cos(rawMid));
  if (Math.abs(seamMidPhaseRadians) > 0.35 || seamMidAmp <= 0) {
    throw new Error(
      `Branch-cut midpoint spiked: ${seamMidPhaseRadians.toFixed(3)} rad.`,
    );
  }
  return {
    centerAmplitudeM,
    ringMeanAmplitudeM,
    circularResultant,
    seamMidAmplitudeM: seamMidAmp,
    seamMidPhaseRadians,
    naiveScalarMidPhaseRadians: 0.5 * (seam.phase + next.phase),
  };
}

function loadConstituentSource(id, c, opts) {
  if (typeof opts.constituentLoader === "function") {
    const src = opts.constituentLoader(id, c);
    if (Buffer.isBuffer(src) || src instanceof Uint8Array) {
      const buf = Buffer.from(src.buffer, src.byteOffset, src.byteLength);
      return decodeConstituentNetcdfBuffer(
        buf,
        `memory:${id}.nc`,
        opts.imagSign,
      );
    }
    return src;
  }
  const ncFile = findConstituentNetcdfFile(opts.inputDir, id);
  return decodeConstituentNetcdfBuffer(
    fs.readFileSync(ncFile),
    ncFile,
    opts.imagSign,
  );
}

export function compileEot20HarmonicArchive(opts = {}) {
  const stepDeg = opts.stepDeg ?? 0.5;
  const westDeg = opts.westDeg ?? -180;
  const northDeg = opts.northDeg ?? 90;
  const repoRoot = opts.repoRoot ?? REPO_ROOT;
  const allowTrackedOutput = opts.allowTrackedOutput === true;
  if (opts.outPath != null)
    assertUntrackedOutputPath(opts.outPath, { repoRoot, allowTrackedOutput });
  if (
    !(stepDeg > 0) ||
    360 / stepDeg !== Math.round(360 / stepDeg) ||
    180 / stepDeg !== Math.round(180 / stepDeg)
  ) {
    throw new Error("--step must divide 180 and 360 exactly.");
  }
  if (!opts.inputDir && typeof opts.constituentLoader !== "function") {
    throw new Error("Provide inputDir or constituentLoader(id, index).");
  }

  const ids = [...(opts.constituents ?? EOT20_17)];
  const count = ids.length;
  const nx = Math.round(360 / stepDeg) + 1;
  const ny = Math.round(180 / stepDeg) + 1;
  const gridArgs = [nx, ny, westDeg, northDeg, stepDeg];
  const hdrBytes = TideConstituentGrid.HEADER_BYTES;
  const payloadOff = hdrBytes + count * 4;
  const planeBytes = nx * ny * 4;
  const tcg1Buffer = Buffer.alloc(payloadOff + planeBytes * count);

  let clamped = 0;
  let noData = 0;
  const sparseGrids = new Array(count);
  for (let c = 0; c < count; c++) {
    const id = ids[c];
    const resampled = resampleConstituentComplex(
      loadConstituentSource(id, c, opts),
      ...gridArgs,
    );
    const single = encode([id], [resampled], ...gridArgs);
    if (c === 0) {
      single.buffer.copy(tcg1Buffer, 0, 0, hdrBytes);
      tcg1Buffer.writeUInt16LE(count, 28);
      ids.forEach((cid, idx) =>
        tcg1Buffer.write(cid, hdrBytes + idx * 4, 4, "latin1"),
      );
    }
    single.buffer.copy(
      tcg1Buffer,
      payloadOff + c * planeBytes,
      hdrBytes + 4,
      hdrBytes + 4 + planeBytes,
    );
    clamped += single.clamped;
    noData += single.noData;
    sparseGrids[c] = createSparseSanityView(
      resampled.re,
      resampled.im,
      nx * ny,
    );
    opts.onConstituentProcessed?.({ id, index: c, count });
  }

  const sanity = sanityCheck(tcg1Buffer, ids, sparseGrids, ...gridArgs);
  const tcg1Sha256 = crypto
    .createHash("sha256")
    .update(tcg1Buffer)
    .digest("hex");
  const metadata = buildEot2JsonMetadata({
    creditHtml: opts.creditHtml,
    constituents: ids,
    stepDeg,
    nx,
    ny,
    tcg1Sha256,
  });
  const fmt = String(opts.format ?? "eot2").toLowerCase();
  const archiveBuffer =
    fmt === "tcg1" ? tcg1Buffer : wrapEot2Archive(tcg1Buffer, metadata);

  if (opts.outPath != null) {
    const outFile = assertUntrackedOutputPath(opts.outPath, {
      repoRoot,
      allowTrackedOutput,
    });
    fs.mkdirSync(path.dirname(outFile), { recursive: true });
    fs.writeFileSync(outFile, archiveBuffer);
    if (fmt === "tcg1")
      fs.writeFileSync(
        `${outFile}.credit.json`,
        `${JSON.stringify(metadata, null, 2)}\n`,
        "utf8",
      );
  }
  return { archiveBuffer, tcg1Buffer, metadata, sanity, clamped, noData };
}

export function synthesizeAmphidromicField(id, index, stepDeg = 5.0) {
  const slon = Math.round(360 / stepDeg);
  const slat = Math.round(180 / stepDeg) + 1;
  const lon = Float64Array.from({ length: slon }, (_, i) => -180 + i * stepDeg);
  const lat = Float64Array.from({ length: slat }, (_, j) => -90 + j * stepDeg);
  const re = new Float64Array(slon * slat);
  const im = new Float64Array(slon * slat);
  const scale = index === 0 ? 1.0 : Math.max(0.03, 0.45 / (index + 1));
  const cos50 = Math.cos((50.0 * Math.PI) / 180.0);

  for (let j = 0; j < slat; j++) {
    const phi = lat[j];
    for (let i = 0; i < slon; i++) {
      const lam = lon[i];
      const k = j * slon + i;
      if (Math.abs(phi) > 80) {
        re[k] = NaN;
        im[k] = NaN;
        continue;
      }
      let dLon = lam + 30.0;
      while (dLon > 180) dLon -= 360;
      while (dLon < -180) dLon += 360;
      const dx = dLon * cos50;
      const dy = phi - 50.0;
      const dist = Math.hypot(dx, dy);
      const bg =
        dist < 18
          ? (dist / 18) * 0.22
          : 0.22 + 0.16 * Math.cos(((lam + 20 * index) * Math.PI) / 180.0);
      const amp =
        scale *
        (0.6 * Math.min(0.65, 0.045 * dist) + 0.4 * bg * (dist / (dist + 4)));
      const phase =
        dist < 1e-6
          ? 0
          : Math.atan2(dy, dx) + (dist > 25 ? (lam * Math.PI) / 180.0 : 0);
      re[k] = amp * Math.cos(phase);
      im[k] = amp * Math.sin(phase);
    }
  }
  return { lon, lat, re, im };
}

export function runSelfTest() {
  const compiled = compileEot20HarmonicArchive({
    constituents: EOT20_17,
    stepDeg: 5.0,
    constituentLoader: (id, idx) => synthesizeAmphidromicField(id, idx, 2.5),
  });
  const unwrapped = unwrapEot2Archive(compiled.archiveBuffer);
  assert.equal(unwrapped.format, "EOT2");
  assert.equal(unwrapped.metadata.schema, EOT2_SCHEMA);
  assert.equal(unwrapped.creditHtml, DEFAULT_EOT20_CREDIT_HTML);
  const grid = unwrapped.createGrid();
  assert.deepEqual(grid.constituentIds, [...EOT20_17]);
  const amph = verifyAmphidromeContinuity(grid, -30, 50, 10, 0);
  const st = grid.createStation();
  grid.sampleInto(-20, 45, st);
  const pred = HarmonicTideModel.predict(
    JulianDate.fromIso8601("2026-06-29T06:00:00Z"),
    st,
  );
  assert.ok(pred.valid && Number.isFinite(pred.heightM));
  console.log(
    `build-eot20-harmonic-archive self-test: ${compiled.archiveBuffer.byteLength} B EOT2, ${grid.constituentCount} constituents, coverage=${(100 * compiled.sanity.coverage).toFixed(1)}% (min=${100 * SANITY.MIN_COVERAGE}%), amphidrome center=${(amph.centerAmplitudeM * 1000).toFixed(2)} mm, seamMidPhase=${amph.seamMidPhaseRadians.toFixed(4)} rad, height=${pred.heightM.toFixed(3)} m`,
  );
  return { compiled, amph, heightM: pred.heightM };
}

export function parseCliArgs(argv) {
  const args = {
    input: null,
    out: path.join(
      os.tmpdir(),
      "cesium-lane",
      "hydro-bake",
      "eot20-global.eot2",
    ),
    stepDeg: 0.5,
    constituents: [...EOT20_17],
    format: "eot2",
    imagSign: null,
    creditHtml: DEFAULT_EOT20_CREDIT_HTML,
    allowTrackedOutput: false,
    selfTest: false,
  };
  const setters = {
    "--input": (v) => (args.input = v),
    "--out": (v) => (args.out = v),
    "--step": (v) => (args.stepDeg = Number(v)),
    "--format": (v) => (args.format = v),
    "--constituents": (v) =>
      (args.constituents = v
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean)),
    "--imag-sign": (v) => (args.imagSign = v),
    "--credit-html": (v) => (args.creditHtml = v),
  };
  for (let i = 2; i < argv.length; i++) {
    const f = argv[i];
    if (setters[f]) setters[f](argv[++i]);
    else if (f === "--allow-tracked-output") args.allowTrackedOutput = true;
    else if (f === "--self-test") args.selfTest = true;
    else throw new Error(`Unknown CLI option: ${f}`);
  }
  return args;
}

function main() {
  const args = parseCliArgs(process.argv);
  if (args.selfTest) return runSelfTest();
  if (!args.input)
    throw new Error("Provide --input <eot20-netcdf3-dir> or run --self-test.");
  const res = compileEot20HarmonicArchive({
    ...args,
    inputDir: args.input,
    outPath: args.out,
  });
  console.log(
    `wrote ${args.out} (${res.archiveBuffer.byteLength} B, sha256=${res.metadata.tcg1Sha256})`,
  );
}

if (
  import.meta.url.startsWith("file:") &&
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  try {
    main();
  } catch (err) {
    console.error(`build-eot20-harmonic-archive: ${err.message}`);
    process.exitCode = 1;
  }
}
