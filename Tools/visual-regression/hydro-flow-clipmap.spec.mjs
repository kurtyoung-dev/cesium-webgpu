// hydro-flow-clipmap.spec.mjs — behavioral and shader certification for unified global streaming hydro-dynamics (HydroFlowClipmap, CFW1/TUV1 codecs, EOT2 runtime unwrap, tuned 10 MiB ToroidalHydroClipmap presets, downhill rivers, WebGPU/WebGL2 flow shaders, FFT/SWE coupling, and FlowFieldWindLayer ocean currents).
// @purpose Certifies HydroFlowTileCodec, HydroFlowClipmap (288 KiB f16x4 buffer, Ring 0/1 feather, ±180° wrap, harmonic + equilibrium tidal currents, PMTiles v3 streaming), EOT2 unwrap, ToroidalHydroClipmap 10 MiB preset, downhill river orientation, FlowFieldWindLayer ocean mode, and Naga/uniformity validation of GlobeTerrain, OceanSurface, OceanTimeSpectrum, and WaterShallowSwe WGSL.
// @status ACTIVE

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test, { before } from "node:test";
import { fileURLToPath } from "node:url";

import { JulianDate } from "@cesium/core";
import initNaga, {
  validate_wgsl as validateWgsl,
} from "../shader-pipeline/naga-wasm-tools/naga_wasm_tools.js";
import { enableEngineTsResolution } from "./lib/engine-ts-resolver.mjs";
enableEngineTsResolution();

const {
  decodeFlowCurrentsTile,
  decodeTideHarmonicsBundle,
  encodeFlowCurrentsTile,
  encodeTideHarmonicsBundle,
  sampleFlowCurrentsTile,
} = await import("../../packages/engine/Source/Core/HydroFlowTileCodec.ts");
const { PMTilesTileType } =
  await import("../../packages/engine/Source/Core/PMTilesHydroCodec.ts");
const { default: TideConstituentGrid } =
  await import("../../packages/engine/Source/Core/TideConstituentGrid.js");
const {
  float32ToFloat16,
  HYDRO_FLOW_HEADER_BYTES,
  HydroFlowClipmap,
  packHalf2x16,
} = await import("../../packages/engine/Source/Scene/HydroFlowClipmap.ts");
const { coerceOceanTideAtlas, unwrapEot2ArchiveBuffer } =
  await import("../../packages/engine/Source/Scene/OceanTideAtlasHelper.js");
const { PMTilesHydroArchive } =
  await import("../../packages/engine/Source/Scene/PMTilesHydroArchive.ts");
const {
  HYDRO_CLIPMAP_DEFAULT_RING_TEXEL_METERS,
  HYDRO_CLIPMAP_MEDIUM_RING_TEXELS,
  HYDRO_CLIPMAP_RING_TEXELS,
  HydroClipmapQualityPreset,
  ToroidalHydroClipmap,
} = await import("../../packages/engine/Source/Scene/ToroidalHydroClipmap.ts");
const { default: FlowFieldWindLayer } =
  await import("../../packages/engine/Source/Scene/FlowFieldWindLayer.js");
const pmtilesBuilder = await import("../build-pmtiles-hydro-archive.mjs");
const { orientPolylineDownhill } =
  await import("../build-global-river-binary.mjs");
import { analyze as analyzeDerivativeUniformity } from "./lib/wgsl-derivative-uniformity.mjs";
import {
  preprocess,
  readEngineShader,
  ShaderDefine,
  shaderDefines,
  ShaderDefineHi,
} from "./lib/wgsl-variant.mjs";
const { ShaderDefineExt } = shaderDefines;

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "../..");
const NAGA_WASM = path.join(
  ROOT,
  "Tools/shader-pipeline/naga-wasm-tools/naga_wasm_tools_bg.wasm",
);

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

before(async () => {
  await initNaga({ module_or_path: fs.readFileSync(NAGA_WASM) });
});

test("1. HydroFlowTileCodec CFW1 seasonal round-trip and TUV1 multi-component TCG1 bundle", () => {
  const w = 4;
  const h = 4;
  const slices = 2;
  const u = new Float32Array(w * h * slices);
  const v = new Float32Array(w * h * slices);
  const turb = new Float32Array(w * h * slices);
  const tw = new Float32Array(w * h * slices);
  u.fill(1.25, 0, w * h);
  v.fill(-0.45, 0, w * h);
  turb.fill(0.5, 0, w * h);
  tw.fill(0.8, 0, w * h);
  u.fill(-0.75, w * h, w * h * 2);
  v.fill(0.95, w * h, w * h * 2);
  turb.fill(0.2, w * h, w * h * 2);
  tw.fill(0.4, w * h, w * h * 2);

  const encoded = encodeFlowCurrentsTile({
    width: w,
    height: h,
    sliceCount: slices,
    uMps: u,
    vMps: v,
    turbulence: turb,
    tidalWeight: tw,
  });
  const decoded = decodeFlowCurrentsTile(encoded);
  assert.equal(decoded.width, w);
  assert.equal(decoded.height, h);
  assert.equal(decoded.sliceCount, slices);

  const out = { uMps: 0, vMps: 0, turbulence: 0, tidalWeight: 0, valid: false };
  sampleFlowCurrentsTile(decoded, 0.5, 0.5, 0.0, out);
  assert.ok(Math.abs(out.uMps - 1.25) < 0.002);
  assert.ok(Math.abs(out.vMps + 0.45) < 0.002);

  // Midpoint between slice 0 and slice 1 (seasonPhase = 0.25 with 2 slices => halfway)
  sampleFlowCurrentsTile(decoded, 0.5, 0.5, 0.25, out);
  assert.ok(Math.abs(out.uMps - 0.25) < 0.002);
  assert.ok(Math.abs(out.vMps - 0.25) < 0.002);

  const etaTcg = buildMinimalTcg1("M2", 1.1, 0.2);
  const uTcg = buildMinimalTcg1("M2", 0.65, -0.15);
  const vTcg = buildMinimalTcg1("M2", -0.35, 0.45);
  const bundle = encodeTideHarmonicsBundle({
    elevationTcg1: etaTcg,
    currentUTcg1: uTcg,
    currentVTcg1: vTcg,
  });
  const unpacked = decodeTideHarmonicsBundle(bundle);
  assert.ok(
    unpacked.elevationTcg1 && unpacked.currentUTcg1 && unpacked.currentVTcg1,
  );
  assert.equal(
    new TideConstituentGrid(unpacked.elevationTcg1).constituentCount,
    1,
  );
  assert.equal(
    new TideConstituentGrid(unpacked.currentUTcg1).constituentCount,
    1,
  );
  assert.equal(
    new TideConstituentGrid(unpacked.currentVTcg1).constituentCount,
    1,
  );
});

test("2. HydroFlowClipmap 288 KiB budget, antimeridian continuity, Gulf Stream gyre, and time-of-day tidal reversal", async () => {
  const clipmap = new HydroFlowClipmap({ refreshIntervalSeconds: 60.0 });
  assert.equal(
    clipmap.gpuByteLength,
    HYDRO_FLOW_HEADER_BYTES + (256 * 128 + 64 * 64) * 8,
  );
  assert.equal(
    clipmap.gpuByteLength,
    294976,
    "default GPU buffer must be 288.06 KiB",
  );
  assert.equal(
    clipmap.webglByteLength,
    256 * (128 + 64) * 4,
    "default WebGL2 atlas must be 192 KiB",
  );

  // Half-float packing accuracy check
  assert.equal(float32ToFloat16(0.0), 0);
  const packed = packHalf2x16(1.5, -0.5);
  assert.equal(packed & 0xffff, 0x3e00);
  assert.equal((packed >>> 16) & 0xffff, 0xb800);

  clipmap.enabled = true;
  const t0 = JulianDate.fromIso8601("2026-07-03T12:00:00Z");
  const gsLon = (-70.0 * Math.PI) / 180.0;
  const gsLat = (35.5 * Math.PI) / 180.0;
  const changed = clipmap.updateForFrame(gsLon, gsLat, { time: t0 }, true, 1.0);
  assert.equal(changed, true);

  // Gulf Stream procedural prior flows strongly northeast (> 0.8 m/s)
  const gsSample = clipmap.sampleAt(gsLon, gsLat);
  assert.ok(
    gsSample.uMps > 0.7,
    `expected Gulf Stream u > 0.7 m/s, got ${gsSample.uMps}`,
  );
  assert.ok(
    gsSample.vMps > 0.7,
    `expected Gulf Stream v > 0.7 m/s, got ${gsSample.vMps}`,
  );
  assert.ok(gsSample.turbulence > 0.35);

  // Antimeridian continuity (+179.9 deg vs -179.9 deg)
  const eastSide = clipmap.sampleAt((179.9 * Math.PI) / 180.0, 0.0);
  const westSide = clipmap.sampleAt((-179.9 * Math.PI) / 180.0, 0.0);
  assert.ok(Math.abs(eastSide.uMps - westSide.uMps) < 0.05);
  assert.ok(Math.abs(eastSide.vMps - westSide.vMps) < 0.05);

  // Harmonic tidal currents reverse cleanly 6.21 hours (~half M2 period) later
  const uAtlas = new TideConstituentGrid(buildMinimalTcg1("M2", 1.0, 0.0));
  const vAtlas = new TideConstituentGrid(buildMinimalTcg1("M2", 0.0, 0.8));
  const eAtlas = new TideConstituentGrid(buildMinimalTcg1("M2", 1.2, 0.0));
  clipmap.tideElevationAtlas = eAtlas;
  clipmap.tideCurrentUAtlas = uAtlas;
  clipmap.tideCurrentVAtlas = vAtlas;

  const midOceanLon = (-140.0 * Math.PI) / 180.0;
  const midOceanLat = (0.0 * Math.PI) / 180.0;
  clipmap.updateForFrame(midOceanLon, midOceanLat, { time: t0 }, true, 1.0);
  const sFlood = clipmap.sampleAt(midOceanLon, midOceanLat);

  const tEbb = JulianDate.addSeconds(t0, 6.2103 * 3600.0, new JulianDate());
  clipmap.updateForFrame(midOceanLon, midOceanLat, { time: tEbb }, true, 1.0);
  const sEbb = clipmap.sampleAt(midOceanLon, midOceanLat);

  // Elevation must invert sign across half an M2 cycle, and current must swing by ~2x amplitude
  assert.ok(
    sFlood.surfaceShiftM * sEbb.surfaceShiftM < 0.0,
    `expected M2 tide height sign flip across 6.21h: ${sFlood.surfaceShiftM} vs ${sEbb.surfaceShiftM}`,
  );
  assert.ok(
    Math.hypot(sFlood.uMps - sEbb.uMps, sFlood.vMps - sEbb.vMps) > 1.2,
    `expected M2 tidal current reversal across 6.21h`,
  );

  // FlowFieldWindLayer ocean-current streamline mode reads Ring 0 directly with zero URL/image
  const flowLayer = new FlowFieldWindLayer({ hydroFlowClipmap: clipmap });
  assert.equal(flowLayer._velocityReady, true);
  assert.equal(flowLayer._velocityWidth, 256);
  assert.equal(flowLayer._velocityHeight, 128);
  assert.equal(flowLayer._velocityRgbaBytes.byteLength, 256 * 128 * 4);

  // Backend-agnostic check (Principle 2)
  const clipmapSrc = fs.readFileSync(
    path.join(ROOT, "packages/engine/Source/Scene/HydroFlowClipmap.ts"),
    "utf8",
  );
  assert.equal(clipmapSrc.includes("isWebGPU"), false);
  assert.equal(clipmapSrc.includes("Renderer/WebGPU"), false);
  clipmap.destroy();
});

test("3. EOT2 runtime unwrap, ToroidalHydroClipmap 10 MiB default presets, downhill rivers, and PMTiles flow/tide builders", async () => {
  // EOT2 envelope runtime unwrap with CreditDisplay attribution
  const tcgBuf = buildMinimalTcg1("M2", 0.9, 0.3);
  const creditHtml =
    "EOT20 Ocean Tide Model (DGFI-TUM, Hart-Davis et al. 2021, DOI 10.17882/79489, CC BY 4.0)";
  const jsonUtf8 = Buffer.from(
    JSON.stringify({
      schema: "cesium-eot20-harmonic-v2",
      creditHtml,
      license: "CC-BY-4.0",
      constituents: ["M2"],
    }),
    "utf8",
  );
  const tcg1Offset = Math.ceil((24 + jsonUtf8.byteLength) / 8) * 8;
  const eot2Bytes = Buffer.alloc(tcg1Offset + tcgBuf.byteLength);
  eot2Bytes.writeUInt32LE(0x32544f45, 0);
  eot2Bytes.writeUInt32LE(1, 4);
  eot2Bytes.writeUInt32LE(jsonUtf8.byteLength, 8);
  eot2Bytes.writeUInt32LE(tcg1Offset, 12);
  eot2Bytes.writeUInt32LE(tcgBuf.byteLength, 16);
  eot2Bytes.writeUInt32LE(0, 20);
  jsonUtf8.copy(eot2Bytes, 24);
  Buffer.from(tcgBuf).copy(eot2Bytes, tcg1Offset);

  const unwrapped = unwrapEot2ArchiveBuffer(eot2Bytes);
  assert.ok(unwrapped.creditHtml.includes("EOT20"));
  const coerced = coerceOceanTideAtlas(eot2Bytes);
  assert.ok(coerced instanceof TideConstituentGrid);
  assert.equal(coerced._creditHtml, unwrapped.creditHtml);

  // A clipmap built with no preset keeps the 1024-texel rings on the
  // geometric 15 m x 4^r ladder; the "medium" preset is the 10 MiB 512-texel
  // ring on the tuned ladder, and a page that wants it names it.
  assert.equal(HYDRO_CLIPMAP_RING_TEXELS, 1024);
  assert.equal(HYDRO_CLIPMAP_MEDIUM_RING_TEXELS, 512);
  const defaultCm = new ToroidalHydroClipmap();
  assert.equal(defaultCm.ringSizeTexels, 1024);
  const defaultR1 = defaultCm.getRingState(1);
  assert.ok(
    Math.abs(defaultR1.texelSizeRadLat * 6378137.0 - 60.0) < 0.01,
    "an unconfigured clipmap's Ring 1 must stay on the geometric 15 m x 4 ladder",
  );
  const mediumCm = new ToroidalHydroClipmap({
    qualityPreset: HydroClipmapQualityPreset.MEDIUM,
  });
  assert.equal(mediumCm.ringSizeTexels, 512);
  const r1State = mediumCm.getRingState(1);
  assert.ok(
    Math.abs(
      r1State.texelSizeRadLat * 6378137.0 -
        HYDRO_CLIPMAP_DEFAULT_RING_TEXEL_METERS[1],
    ) < 0.01,
    "medium 512^2 Ring 1 must use tuned 40 m/px ladder",
  );
  const lowCm = new ToroidalHydroClipmap({
    qualityPreset: HydroClipmapQualityPreset.LOW,
  });
  const highCm = new ToroidalHydroClipmap({
    qualityPreset: HydroClipmapQualityPreset.HIGH,
  });
  const ultraCm = new ToroidalHydroClipmap({
    qualityPreset: HydroClipmapQualityPreset.ULTRA,
  });
  assert.equal(lowCm.ringSizeTexels, 256);
  assert.equal(highCm.ringSizeTexels, 896);
  assert.equal(ultraCm.ringSizeTexels, 1024);
  defaultCm.destroy();
  mediumCm.destroy();
  lowCm.destroy();
  highCm.destroy();
  ultraCm.destroy();

  // Downhill polyline orientation reverses uphill lines and preserves downhill lines
  const uphillDeg = [
    [-120.0, 38.0],
    [-120.5, 38.5],
  ];
  const dem = (lon, _lat) => (lon < -120.2 ? 500.0 : 50.0);
  const oriented = orientPolylineDownhill(uphillDeg, dem);
  assert.deepEqual(oriented[0], [-120.5, 38.5]);
  assert.deepEqual(oriented[1], [-120.0, 38.0]);

  // PMTiles FLOW_CURRENTS & TIDE_HARMONICS_TCG1 archive round-trip + R-2026-10-22-5 guard
  const flowBuilt = await pmtilesBuilder.compileFlowCurrentsPMTilesArchive({
    currentsGrid: {
      westDeg: -180,
      southDeg: -90,
      eastDeg: 180,
      northDeg: 90,
      cols: 4,
      rows: 4,
      sliceCount: 1,
      uMps: new Float32Array(16).fill(0.85),
      vMps: new Float32Array(16).fill(-0.35),
    },
    minZoom: 0,
    maxZoom: 0,
    tileSize: 8,
    compression: "none",
  });
  const flowArchive = new PMTilesHydroArchive({
    rangeFetcher: (s, l) =>
      Promise.resolve(flowBuilt.archiveBytes.slice(s, s + l)),
  });
  const hdr = await flowArchive.getHeader();
  assert.equal(hdr.tileType, PMTilesTileType.FLOW_CURRENTS);
  const tileRaw = await flowArchive.getTileZxy(0, 0, 0);
  const decTile = decodeFlowCurrentsTile(tileRaw);
  assert.ok(Math.abs(decTile.uMps[0] - 0.85) < 0.002);
  assert.ok(Math.abs(decTile.vMps[0] + 0.35) < 0.002);
  flowArchive.destroy();

  // PMTiles TIDE_HARMONICS_TCG1 round-trip
  const tideBuilt = await pmtilesBuilder.compileTideHarmonicsPMTilesArchive({
    tiles: [
      {
        z: 0,
        x: 0,
        y: 0,
        elevationTcg1: buildMinimalTcg1("M2", 1.15, -0.25),
        currentUTcg1: buildMinimalTcg1("M2", 0.55, 0.1),
        currentVTcg1: buildMinimalTcg1("M2", -0.2, 0.4),
      },
    ],
    compression: "none",
  });
  const tideArchive = new PMTilesHydroArchive({
    rangeFetcher: (s, l) =>
      Promise.resolve(tideBuilt.archiveBytes.slice(s, s + l)),
  });
  const tideHdr = await tideArchive.getHeader();
  assert.equal(tideHdr.tileType, PMTilesTileType.TIDE_HARMONICS_TCG1);
  const tideRaw = await tideArchive.getTileZxy(0, 0, 0);
  const tideBundle = decodeTideHarmonicsBundle(tideRaw);
  assert.ok(
    tideBundle.elevationTcg1 &&
      tideBundle.currentUTcg1 &&
      tideBundle.currentVTcg1,
  );
  tideArchive.destroy();

  await assert.rejects(
    () =>
      pmtilesBuilder.compileFlowCurrentsPMTilesArchive({
        currentsGrid: {
          westDeg: -10,
          southDeg: -10,
          eastDeg: 10,
          northDeg: 10,
          cols: 2,
          rows: 2,
          uMps: new Float32Array(4),
          vMps: new Float32Array(4),
        },
        outPath: "packages/engine/Source/Assets/forbidden.pmtiles",
      }),
    /R-2026-10-22-5/,
  );
});

test("4. Naga WGSL validation, derivative uniformity, toroidal river atan2 fix, and OceanSurface datum-isolation guard", () => {
  const globeWgsl = readEngineShader("Shaders/WebGPU/Globe/GlobeTerrain.wgsl");
  for (const [label, lo, hi, ext] of [
    [
      "ENHANCED_OCEAN",
      ShaderDefine.HAS_WATER_MASK,
      ShaderDefineHi.ENHANCED_OCEAN,
      0,
    ],
    [
      "ENHANCED_OCEAN+WATER_TOROIDAL_CLIPMAP",
      ShaderDefine.HAS_WATER_MASK,
      ShaderDefineHi.ENHANCED_OCEAN,
      ShaderDefineExt.WATER_TOROIDAL_CLIPMAP,
    ],
  ]) {
    const code = preprocess(globeWgsl, lo, hi, ext);
    assert.ok(
      code.includes(
        "@group(2) @binding(14) var<storage, read> hydroFlowBuffer",
      ),
    );
    assert.doesNotThrow(() => validateWgsl(code), `Naga ${label}`);
    const u = analyzeDerivativeUniformity(code);
    assert.deepEqual(u.violations ?? [], [], `uniformity ${label}`);
  }

  // Verify toroidal river atan2 decoding fix is active under WATER_TOROIDAL_CLIPMAP
  const toroidalEnhanced = preprocess(
    globeWgsl,
    ShaderDefine.HAS_WATER_MASK,
    ShaderDefineHi.ENHANCED_OCEAN,
    ShaderDefineExt.WATER_TOROIDAL_CLIPMAP,
  );
  assert.ok(
    toroidalEnhanced.includes(
      "cos(toroidalRiverAngle), sin(toroidalRiverAngle)",
    ),
    "toroidal river direction must decode atan2 angle into (cos, sin), not (b*2-1, 0.5)",
  );

  // OceanSurface.wgsl (planar & CDLOD) validates cleanly AND never leaks forbidden datum/tide tokens
  const oceanWgsl = readEngineShader("Shaders/WebGPU/Ocean/OceanSurface.wgsl");
  for (const token of ["tide", "geoid", "undulation", "datum"]) {
    assert.equal(
      new RegExp(token, "i").test(oceanWgsl),
      false,
      `OceanSurface.wgsl must not mention "${token}"`,
    );
  }
  for (const [label, lo, hi, ext] of [
    ["OceanSurface planar", 0, 0, 0],
    ["OceanSurface CDLOD", 0, 0, ShaderDefineExt.OCEAN_ELLIPSOIDAL_CDLOD],
  ]) {
    const code = preprocess(oceanWgsl, lo, hi, ext);
    assert.ok(
      code.includes(
        "@group(0) @binding(16) var<storage, read> surfaceFlowBuffer",
      ),
    );
    assert.doesNotThrow(() => validateWgsl(code), `Naga ${label}`);
  }

  const timeSpecWgsl = readEngineShader(
    "Shaders/WebGPU/Ocean/OceanTimeSpectrum.wgsl",
  );
  assert.doesNotThrow(
    () => validateWgsl(timeSpecWgsl),
    "Naga OceanTimeSpectrum",
  );
  assert.ok(
    timeSpecWgsl.includes("params._pad3") &&
      timeSpecWgsl.includes("params._pad4"),
    "OceanTimeSpectrum.wgsl must include Doppler current shift from _pad3/_pad4",
  );

  const sweWgsl = readEngineShader("Shaders/WebGPU/Ocean/WaterShallowSwe.wgsl");
  assert.doesNotThrow(() => validateWgsl(sweWgsl), "Naga WaterShallowSwe");
  assert.ok(
    sweWgsl.includes("inflowU") && sweWgsl.includes("inflowV"),
    "WaterShallowSwe.wgsl must include outer sponge inflowU/inflowV coupling",
  );

  // WebGPUOceanRenderer must keep datum/tide fields out of renderer (anchor-only rule)
  const oceanRendererSrc = fs.readFileSync(
    path.join(
      ROOT,
      "packages/engine/Source/Renderer/WebGPU/WebGPUOceanRenderer.ts",
    ),
    "utf8",
  );
  for (const forbidden of [
    "_tideHeightM",
    "_geoidUndulationM",
    "_anchorHeightM",
  ]) {
    assert.equal(
      oceanRendererSrc.includes(forbidden),
      false,
      `WebGPUOceanRenderer.ts must not mention "${forbidden}"`,
    );
  }

  // WebGL2 GlobeFS.glsl must carry flow advection gated behind u_hydroFlowControl.x
  // and guard v_height under APPLY_MATERIAL / APPLY_TERRAIN_PBR_SYNTHESIS
  const globeGlsl = readEngineShader("Shaders/GlobeFS.glsl");
  assert.ok(globeGlsl.includes("u_hydroFlowClipmap"));
  assert.ok(globeGlsl.includes("u_hydroFlowControl.x > 0.5"));
  assert.ok(
    globeGlsl.includes(
      "float tidalHeightGate = 1.0 - smoothstep(1.5, 3.0, v_height);",
    ),
    "GlobeFS.glsl tidalHeightGate must guard v_height under APPLY_MATERIAL || APPLY_TERRAIN_PBR_SYNTHESIS",
  );

  // WebGPUHydroFlowBuffer placeholder must be >= 80 B (16-byte struct alignment of header + 1 vec2<u32>)
  const flowBufSrc = fs.readFileSync(
    path.join(
      ROOT,
      "packages/engine/Source/Renderer/WebGPU/WebGPUHydroFlowBuffer.ts",
    ),
    "utf8",
  );
  const pbMatch = flowBufSrc.match(/const PLACEHOLDER_BYTES\s*=\s*(\d+)/);
  assert.ok(
    pbMatch,
    "PLACEHOLDER_BYTES must be defined in WebGPUHydroFlowBuffer.ts",
  );
  const placeholderBytes = Number(pbMatch[1]);
  assert.ok(placeholderBytes >= 80 && placeholderBytes % 16 === 0);

  // WebGPUFlowFieldRenderer must accept raw _velocityRgbaBytes in updateWebGPUFlowField
  const flowFieldSrc = fs.readFileSync(
    path.join(
      ROOT,
      "packages/engine/Source/Renderer/WebGPU/WebGPUFlowFieldRenderer.ts",
    ),
    "utf8",
  );
  assert.ok(
    flowFieldSrc.includes("!layer._velocityImage && !layer._velocityRgbaBytes"),
    "updateWebGPUFlowField must not early-return when _velocityRgbaBytes is populated",
  );
});
