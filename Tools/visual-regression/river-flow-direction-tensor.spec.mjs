// river-flow-direction-tensor.spec.mjs
// @purpose Verifies downhill orientation of ne10mRivers.bin (Amazon/Nile/Mississippi/Danube), HydroRiverFlowRasterizer Ring 1 injection, estuarine flood/ebb reversal, and 294,976 B layout preservation.
// @status ACTIVE

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { JulianDate } from "@cesium/core";
import { enableEngineTsResolution } from "./lib/engine-ts-resolver.mjs";
enableEngineTsResolution();

const { default: TideConstituentGrid } =
  await import("../../packages/engine/Source/Core/TideConstituentGrid.js");
const { default: HydroFlowClipmap, HYDRO_FLOW_HEADER_FLOATS } =
  await import("../../packages/engine/Source/Scene/HydroFlowClipmap.ts");
const { evaluateRiverSegmentHydrology } =
  await import("../../packages/engine/Source/Scene/HydroRiverFlowRasterizer.ts");
const { parseBundledOceanBasinTensor } =
  await import("../../packages/engine/Source/Scene/OceanBasinTensorMap.ts");
const { RiverWaterClassificationProvider } =
  await import("../../packages/engine/Source/Scene/RiverWaterClassificationProvider.ts");

const ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../..",
);
const RIVERS_PATH = path.join(
  ROOT,
  "packages/engine/Source/Assets/WaterMask/ne10mRivers.bin",
);
const OBT_PATH = path.join(
  ROOT,
  "packages/engine/Source/Assets/WaterMask/globalOceanBasinTensor.bin",
);
const RAD = Math.PI / 180.0;
const DEG = 180.0 / Math.PI;

function readArrayBuffer(filePath) {
  const buf = fs.readFileSync(filePath);
  return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
}

function buildMinimalTcg1(constituentId, reVal, imVal, unitsPerMetre = 1000) {
  const nx = 3;
  const ny = 3;
  const count = 1;
  const headerBytes = 32;
  const payloadOffset = headerBytes + count * 4;
  const buf = new ArrayBuffer(payloadOffset + nx * ny * 2 * count * 2);
  const dv = new DataView(buf);
  dv.setUint32(0, TideConstituentGrid.MAGIC, true);
  dv.setUint16(4, 1, true);
  dv.setUint16(6, unitsPerMetre, true);
  dv.setUint32(8, nx, true);
  dv.setUint32(12, ny, true);
  dv.setInt32(16, -180 * 1e6, true);
  dv.setInt32(20, 90 * 1e6, true);
  dv.setUint32(24, 90 * 1e6, true);
  dv.setUint16(28, count, true);
  dv.setUint16(30, 0, true);
  const idBytes = new Uint8Array(buf, 32, 4);
  for (let i = 0; i < constituentId.length && i < 4; i++) {
    idBytes[i] = constituentId.charCodeAt(i);
  }
  const vals = new Int16Array(buf, payloadOffset);
  const reQ = Math.round(reVal * unitsPerMetre);
  const imQ = Math.round(imVal * unitsPerMetre);
  for (let i = 0; i < nx * ny; i++) {
    vals[i * 2] = reQ;
    vals[i * 2 + 1] = imQ;
  }
  return buf;
}

test("1. Bundled ne10mRivers.bin preserves exact 1,170,470 bytes / 1,971 rivers and flows downhill on major world trunks", () => {
  const ab = readArrayBuffer(RIVERS_PATH);
  assert.equal(
    ab.byteLength,
    1_170_470,
    "ne10mRivers.bin size must remain bit-exact",
  );
  const provider = new RiverWaterClassificationProvider(ab);
  assert.equal(provider.ready, true);
  assert.equal(provider.rivers.length, 1971);

  const trunkDirection = (westDeg, eastDeg, southDeg, northDeg) => {
    const hits = provider
      .queryRivers({
        west: westDeg * RAD,
        south: southDeg * RAD,
        east: eastDeg * RAD,
        north: northDeg * RAD,
      })
      .map((r) => {
        const vc = r.vertices.length / 3;
        const x0 = r.vertices[0] * DEG;
        const y0 = r.vertices[1] * DEG;
        const x1 = r.vertices[(vc - 1) * 3] * DEG;
        const y1 = r.vertices[(vc - 1) * 3 + 1] * DEG;
        return {
          dx: x1 - x0,
          dy: y1 - y0,
          len: Math.hypot(x1 - x0, y1 - y0),
          hw: r.baseHalfWidthRad,
        };
      })
      .filter((s) => s.len > 3.0)
      .sort((a, b) => b.hw * b.len - a.hw * a.len);
    assert.ok(hits.length > 0, "expected major trunk hit in query box");
    return hits[0];
  };

  // Amazon mainstem flows EAST (dx > +10 deg toward Atlantic)
  const amazon = trunkDirection(-72, -52, -5, 0);
  assert.ok(amazon.dx > 10.0, `Amazon must flow East, got dx=${amazon.dx}`);

  // Lower Nile flows NORTH (dy > +3 deg toward Mediterranean)
  const nile = trunkDirection(30, 34, 23, 31.5);
  assert.ok(nile.dy > 3.0, `Nile must flow North, got dy=${nile.dy}`);

  // Lower Mississippi flows SOUTH (dy < -3 deg toward Gulf of Mexico)
  const mississippi = trunkDirection(-92, -88.5, 29, 39);
  assert.ok(
    mississippi.dy < -3.0,
    `Mississippi must flow South, got dy=${mississippi.dy}`,
  );

  // Danube flows EAST-SOUTHEAST (dx > +4 deg toward Black Sea)
  const danube = trunkDirection(12, 29, 43.5, 49);
  assert.ok(danube.dx > 4.0, `Danube must flow East, got dx=${danube.dx}`);
});

test("2. HydroRiverFlowRasterizer injects downstream Amazon flow into Ring 1 while preserving 294,976 B default layout", () => {
  const provider = new RiverWaterClassificationProvider(
    readArrayBuffer(RIVERS_PATH),
  );
  const obt = parseBundledOceanBasinTensor(readArrayBuffer(OBT_PATH));

  const clipmap = new HydroFlowClipmap({
    oceanBasinTensor: obt,
    riverProvider: provider,
    enableRiverFlowRaster: true,
    ring1HalfSpanMeters: 30_000,
    refreshIntervalSeconds: 60.0,
  });
  assert.equal(clipmap.getHeaderFloats().length, HYDRO_FLOW_HEADER_FLOATS);
  assert.equal(
    clipmap.gpuByteLength,
    294_976,
    "default 2-ring GPU layout must remain 294,976 B",
  );

  clipmap.enabled = true;
  // Pick a real vertex along the Amazon mainstem inside (-64..-58, -4..-2)
  const amazonHits = provider.queryRivers({
    west: -64 * RAD,
    south: -4 * RAD,
    east: -58 * RAD,
    north: -2 * RAD,
  });
  const mainstem = amazonHits.sort(
    (a, b) => b.baseHalfWidthRad - a.baseHalfWidthRad,
  )[0];
  assert.ok(mainstem);
  const midIdx = Math.floor(mainstem.vertices.length / 6);
  const ptLon = mainstem.vertices[midIdx * 3];
  const ptLat = mainstem.vertices[midIdx * 3 + 1];

  const t0 = JulianDate.fromIso8601("2026-06-21T12:00:00Z");
  clipmap.updateForFrame(ptLon, ptLat, { time: t0 }, true, 1.0);
  const flow = clipmap.sampleAt(ptLon, ptLat);
  const speed = Math.hypot(flow.uMps, flow.vMps);
  assert.ok(
    speed >= 0.25 && speed <= 4.5,
    `Amazon flow speed must be physical (0.25..4.5 m/s), got ${speed}`,
  );
  assert.ok(
    flow.uMps > 0.25,
    `Amazon must flow eastward (uMps > 0.25), got ${flow.uMps}`,
  );
  assert.equal(
    flow.surfaceShiftM,
    0.0,
    `Inland Amazon reach must have 0.0 m tidal shift, got ${flow.surfaceShiftM}`,
  );
});

test("3. Estuarine tidal reversal mixes downstream river discharge with flood/ebb barotropic currents", () => {
  const obt = parseBundledOceanBasinTensor(readArrayBuffer(OBT_PATH));
  // Synthetic east-flowing estuary channel terminating right in connected Atlantic ocean cell (-1.56, 43.48 Biarritz)
  const lon0 = -1.7 * RAD;
  const lat0 = 43.48 * RAD;
  const lon1 = -1.45 * RAD;
  const lat1 = 43.48 * RAD;
  const syntheticEstuary = {
    ready: true,
    queryRivers: () => [
      {
        west: lon0 - 0.01,
        south: lat0 - 0.01,
        east: lon1 + 0.01,
        north: lat1 + 0.01,
        baseHalfWidthRad: 0.004,
        strahlerOrder: 7,
        vertices: new Float64Array([lon0, lat0, 0.004, lon1, lat1, 0.004]),
      },
    ],
  };

  // Sanity-check pure hydraulic evaluator bounds
  const seg = evaluateRiverSegmentHydrology(
    lon0,
    lat0,
    lon1,
    lat1,
    0.004,
    7,
    0.4,
  );
  assert.ok(seg.speedMps >= 0.25 && seg.speedMps <= 4.0);
  assert.ok(seg.dirEast > 0.99);

  // Strong M2 barotropic east/west tidal current (2.2 m/s) reverses estuary between flood & ebb
  const uAtlas = new TideConstituentGrid(buildMinimalTcg1("M2", 2.2, 0.0));
  const vAtlas = new TideConstituentGrid(buildMinimalTcg1("M2", 0.0, 0.0));
  const eAtlas = new TideConstituentGrid(buildMinimalTcg1("M2", 1.5, 0.0));
  const clipmap = new HydroFlowClipmap({
    oceanBasinTensor: obt,
    riverProvider: syntheticEstuary,
    enableRiverFlowRaster: true,
    tideElevationAtlas: eAtlas,
    tideCurrentUAtlas: uAtlas,
    tideCurrentVAtlas: vAtlas,
    ring1HalfSpanMeters: 20_000,
    refreshIntervalSeconds: 60.0,
  });
  clipmap.enabled = true;
  assert.equal(clipmap.tideProvenance, "harmonic-atlas");

  const tBase = JulianDate.fromIso8601("2026-07-03T12:00:00Z");
  const t0 = JulianDate.addSeconds(tBase, 3.105 * 3600, new JulianDate());
  const tHalfM2 = JulianDate.addSeconds(t0, 6.2103 * 3600, new JulianDate());
  const sampleLon = -1.56 * RAD;
  const sampleLat = 43.48 * RAD;

  clipmap.updateForFrame(sampleLon, sampleLat, { time: t0 }, true, 1.0);
  const s1 = clipmap.sampleAt(sampleLon, sampleLat);
  clipmap.updateForFrame(sampleLon, sampleLat, { time: tHalfM2 }, true, 1.0);
  const s2 = clipmap.sampleAt(sampleLon, sampleLat);

  // Flood vs ebb half an M2 cycle apart MUST have opposite east-west flow direction!
  assert.ok(
    s1.uMps * s2.uMps < 0.0,
    `Estuary must reverse between flood & ebb half an M2 period apart (got u1=${s1.uMps}, u2=${s2.uMps})`,
  );
  assert.ok(
    Math.abs(s1.surfaceShiftM - s2.surfaceShiftM) > 1.0,
    `Estuary must exhibit tidal elevation shift between flood & ebb (${s1.surfaceShiftM} vs ${s2.surfaceShiftM})`,
  );
});
