// wgsl-struct-layout.spec.mjs — unit & inertness-mutant pins for lib/wgsl-struct-layout.mjs (W5-F6).
// @purpose Pins parseWgslStructLayout and unpackWgslStruct against real GlobeTerrain.wgsl CameraUniforms (272 floats) and TileUniforms (500 floats), WebGPUGlobeSurfaceTypes.ts offsets, std140 vec3/mat3x3/tail alignment, and an importMutated inertness mutant on vec3 4-float alignment.
// @status ACTIVE

import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { bundle } from "./lib/engine-stub-bundler.mjs";
import { readEngineShader } from "./lib/engine-shader-source.mjs";
import { importMutated } from "./lib/import-mutated.mjs";
import * as structLayout from "./lib/wgsl-struct-layout.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..", "..");
const WEBGPU_DIR = path.join(
  ROOT,
  "packages",
  "engine",
  "Source",
  "Renderer",
  "WebGPU",
);
const MODULE_FILE = path.join(HERE, "lib", "wgsl-struct-layout.mjs");

const GLOBE_WGSL = readEngineShader("Shaders/WebGPU/Globe/GlobeTerrain.wgsl");

const TYPES = await bundle({
  path: path.join(WEBGPU_DIR, "__wgsl-struct-layout-spec.ts"),
  source: 'export * from "./WebGPUGlobeSurfaceTypes.js";',
  real: ["WebGPUGlobeSurfaceTypes.ts"],
});

function assertWgslStructLayoutContract(mod) {
  const cam = mod.parseWgslStructLayout(GLOBE_WGSL, "CameraUniforms");
  assert.equal(cam.totalFloats, TYPES.CAMERA_UNIFORM_FLOATS);
  assert.equal(cam.totalFloats, 272);
  assert.equal(cam.totalBytes, 1088);
  assert.equal(cam.fieldOffsets.mvpRelativeToEye, 0);
  assert.equal(cam.fieldOffsets.encodedCameraHigh, 48);
  assert.equal(cam.fieldOffsets.ellipsoidInverseRadiiX, 51);
  assert.equal(cam.fieldOffsets.eyeCartographic, 244);
  assert.equal(
    cam.fieldOffsets.oceanWaveSeconds,
    TYPES.OCEAN_WAVE_SECONDS_OFFSET,
  );
  assert.equal(cam.fieldOffsets.eyeToEnu, 248);
  assert.equal(cam.fieldOffsets.eyeEllipsoidCurvature, 260);
  assert.equal(
    cam.fieldOffsets.rovSpotlightGain,
    TYPES.ROV_SPOTLIGHT_GAIN_OFFSET,
  );
  assert.equal(
    cam.fieldOffsets.emergenceWetness,
    TYPES.EMERGENCE_WETNESS_OFFSET,
  );
  assert.equal(
    cam.fieldOffsets.waterCameraControl,
    TYPES.WATER_CAMERA_CONTROL_OFFSET,
  );
  assert.equal(
    cam.fieldOffsets.waterWaveGroupControl,
    TYPES.WATER_WAVE_GROUP_CONTROL_OFFSET,
  );

  const tile = mod.parseWgslStructLayout(GLOBE_WGSL, "TileUniforms");
  assert.equal(tile.totalFloats, TYPES.TILE_UNIFORM_FLOATS);
  assert.equal(tile.totalFloats, 500);
  assert.equal(tile.totalBytes, 2000);
  assert.equal(tile.fieldOffsets.layers, 0);
  assert.equal(tile.fieldOffsets.dayNightAlpha, 384);
  assert.equal(
    tile.fieldOffsets.oceanWavePhaseA,
    TYPES.OCEAN_WAVE_PHASE_A_OFFSET,
  );
  assert.equal(
    tile.fieldOffsets.oceanWavePhaseB,
    TYPES.OCEAN_WAVE_PHASE_B_OFFSET,
  );
  assert.equal(
    tile.fieldOffsets.vectorMetersPerUv,
    TYPES.VECTOR_METERS_PER_UV_OFFSET,
  );
  assert.equal(
    tile.fieldOffsets.hasRawWaterMask,
    TYPES.HAS_RAW_WATER_MASK_OFFSET,
  );

  // Synthetic std140 probe: vec3 aligns to 4 floats (16B) and occupies 3 floats (12B),
  // so a scalar after vec3 packs into lane 3 while a vec4 after vec3 jumps to the next 4-float slot.
  const synthetic = `
    struct SyntheticUniforms {
      lead: f32,
      posA: vec3<f32>,
      packedAfterVec3: f32,
      posB: vec3<f32>,
      alignedVec4: vec4<f32>,
      basis: mat3x3<f32>,
      proj: mat4x4<f32>,
      weights: array<vec4<f32>, 2>,
      layers: array<ImageryLayer, 2>,
      codeU: u32,
      codeI: i32,
    };
  `;
  const syn = mod.parseWgslStructLayout(synthetic, "SyntheticUniforms");
  assert.equal(syn.fieldOffsets.lead, 0);
  assert.equal(
    syn.fieldOffsets.posA,
    4,
    "vec3 must align to a 4-float boundary",
  );
  assert.equal(
    syn.fieldOffsets.packedAfterVec3,
    7,
    "scalar after vec3 packs into the 4th float lane",
  );
  assert.equal(syn.fieldOffsets.posB, 8);
  assert.equal(
    syn.fieldOffsets.alignedVec4,
    12,
    "vec4 after vec3 aligns to next 4-float boundary",
  );
  assert.equal(syn.fieldOffsets.basis, 16);
  assert.equal(syn.fieldOffsets.proj, 28);
  assert.equal(syn.fieldOffsets.weights, 44);
  assert.equal(syn.fieldOffsets.layers, 52);
  assert.equal(syn.fieldOffsets.codeU, 100);
  assert.equal(syn.fieldOffsets.codeI, 101);
  assert.equal(syn.totalFloats, 104, "16-byte struct tail round-up");

  const buf = new Float32Array(syn.totalFloats);
  buf[0] = 1.5;
  buf.set([10, 20, 30], 4);
  buf[7] = 99.0;
  buf.set([1, 2, 3, 4], 12);
  buf.set([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0], 16);
  buf.set([5, 6, 7, 8], 44);
  const dv = new DataView(buf.buffer);
  dv.setUint32(100 * 4, 0xf00d_cafe, true);
  dv.setInt32(101 * 4, -42, true);

  const unpacked = mod.unpackWgslStruct(syn, buf);
  assert.equal(unpacked.lead, 1.5);
  assert.deepEqual(
    [unpacked.posA.x, unpacked.posA.y, unpacked.posA.z],
    [10, 20, 30],
  );
  assert.equal(unpacked.packedAfterVec3, 99.0);
  assert.deepEqual(
    [unpacked.alignedVec4.zw.x, unpacked.alignedVec4.zw.y],
    [3, 4],
  );
  assert.equal(unpacked.basis.col1.y, 1);
  assert.equal(unpacked.weights[0].w, 8);
  assert.equal(unpacked.codeU, 0xf00d_cafe);
  assert.equal(unpacked.codeI, -42);
}

test("wgsl-struct-layout parses real GlobeTerrain CameraUniforms (272) & TileUniforms (500) and unpacks std140 fields", () => {
  assertWgslStructLayoutContract(structLayout);
});

test("INERTNESS MUTANT — breaking vec3 4-float alignment in wgsl-struct-layout fails with AssertionError", async () => {
  const unalignedVec3 = await importMutated(MODULE_FILE, [
    [
      "    } else if (/^vec3(?:<\\s*(f32|u32|i32)\\s*>|([fui]))$/.test(type)) {\n      align = 4;\n      size = 3;",
      "    } else if (/^vec3(?:<\\s*(f32|u32|i32)\\s*>|([fui]))$/.test(type)) {\n      align = 1;\n      size = 3;",
    ],
  ]);
  assert.throws(
    () => assertWgslStructLayoutContract(unalignedVec3),
    (err) => err instanceof assert.AssertionError,
    "relaxing vec3 4-float alignment must fail with AssertionError",
  );

  const overSizedVec3 = await importMutated(MODULE_FILE, [
    [
      "    } else if (/^vec3(?:<\\s*(f32|u32|i32)\\s*>|([fui]))$/.test(type)) {\n      align = 4;\n      size = 3;",
      "    } else if (/^vec3(?:<\\s*(f32|u32|i32)\\s*>|([fui]))$/.test(type)) {\n      align = 4;\n      size = 4;",
    ],
  ]);
  assert.throws(
    () => assertWgslStructLayoutContract(overSizedVec3),
    (err) => err instanceof assert.AssertionError,
    "inflating vec3 size to 4 floats must fail CameraUniforms layout with AssertionError",
  );
});
