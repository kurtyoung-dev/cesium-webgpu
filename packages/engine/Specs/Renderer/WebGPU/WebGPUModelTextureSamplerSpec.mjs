// WebGPUModelTextureSamplerSpec.mjs
//
// What this pins. A glTF texture carries its own sampler block (wrapS, wrapT,
// minification and magnification filters). WebGL samples each texture through
// that block whenever the texture is bound. On WebGPU a model slot's sampler is
// a separate bind-group entry, so it has to follow the slot's texture:
//
//   1. a slot whose texture arrives AFTER the primitive cache was built (the
//      glTF loader streams textures in after the model is ready) is bound,
//      from the frame the texture arrives, with the sampler the texture's own
//      block asks for, on every slot that has a sampler of its own (base
//      colour, normal, metallic-roughness, emissive, occlusion);
//   2. a slot whose texture was there when the cache was built keeps the
//      sampler it got then;
//   3. a slot that has no texture keeps the default sampler;
//   4. a frame in which no texture arrives rebuilds nothing.
//
// Everything runs through the real engine modules (`ensurePrimitiveCache`, the
// model pipeline cache, the compatibility stub, the path with no stub and the
// deferred-texture refresh, bundled with esbuild, every `Shaders/WebGPU`
// import served from its `.wgsl` source) over a recording device from the
// visual-regression kit. A frame is driven the way the per-frame primitive
// preparation drives it: the refresh, then a rebuild of the texture entries
// when the refresh reports an upgrade.
//
// Runner home: `npm run test-model-webgpu` (its `*Spec.mjs` glob).

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { build } from "esbuild";

import { recordingDevice } from "../../../../../Tools/visual-regression/lib/webgpu-recording-device.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const webgpuDir = path
  .resolve(here, "../../../Source/Renderer/WebGPU")
  .split(path.sep)
  .join("/");

globalThis.GPUTextureUsage ??= {
  COPY_SRC: 1,
  COPY_DST: 2,
  TEXTURE_BINDING: 4,
  STORAGE_BINDING: 8,
  RENDER_ATTACHMENT: 16,
};
globalThis.GPUBufferUsage ??= {
  MAP_READ: 1,
  MAP_WRITE: 2,
  COPY_SRC: 4,
  COPY_DST: 8,
  INDEX: 16,
  VERTEX: 32,
  UNIFORM: 64,
  STORAGE: 128,
  INDIRECT: 256,
  QUERY_RESOLVE: 512,
};
globalThis.GPUShaderStage ??= { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 };
globalThis.GPUColorWrite ??= { RED: 1, GREEN: 2, BLUE: 4, ALPHA: 8, ALL: 15 };
globalThis.GPUMapMode ??= { READ: 1, WRITE: 2 };
// The stub tells an external image from a byte array with `instanceof`.
class FakeImageBitmap {
  constructor(width, height) {
    this.width = width;
    this.height = height;
  }
}
globalThis.ImageBitmap ??= FakeImageBitmap;
const ImageSource = globalThis.ImageBitmap;

// Every `Shaders/**` import is served from its source text: the `.wgsl` (or
// `.glsl`) beside the generated `.js`, which may be stale or absent.
const shaderSourcePlugin = {
  name: "shader-source",
  setup(builder) {
    builder.onResolve({ filter: /Shaders\/.+\.js$/ }, (args) => {
      const js = path.resolve(args.resolveDir, args.path);
      for (const extension of [".wgsl", ".glsl"]) {
        const sibling = `${js.slice(0, -3)}${extension}`;
        if (fs.existsSync(sibling)) {
          return { path: sibling, namespace: "shader-source" };
        }
      }
      return fs.existsSync(js)
        ? undefined
        : { path: js, namespace: "shader-absent" };
    });
    builder.onLoad({ filter: /.*/, namespace: "shader-source" }, (args) => ({
      contents: `export default ${JSON.stringify(
        fs.readFileSync(args.path, "utf8").split("\r\n").join("\n"),
      )};`,
      loader: "js",
    }));
    builder.onLoad({ filter: /.*/, namespace: "shader-absent" }, () => ({
      contents: 'export default "";',
      loader: "js",
    }));
  },
};

const bundled = await build({
  stdin: {
    contents: [
      `export { ensurePrimitiveCache, getModelTextureEntries } from "${webgpuDir}/WebGPUModelPrimitiveCacheBuilder.ts";`,
      `export { refreshDeferredModelTextures } from "${webgpuDir}/WebGPUModelMaterialTextures.ts";`,
      `export { default as WebGPUModelPipelineCache } from "${webgpuDir}/WebGPUModelPipelineCache.ts";`,
      `export { createTextureStubs, WebGLStubTextureRegistry } from "${webgpuDir}/Stubs/WebGLStubTexture.ts";`,
      `export { MaterialFlags } from "${webgpuDir}/../../Scene/Model/ModelMaterialInfo.js";`,
    ].join("\n"),
    resolveDir: webgpuDir,
    loader: "ts",
  },
  bundle: true,
  write: false,
  format: "esm",
  platform: "node",
  target: "es2022",
  logLevel: "silent",
  plugins: [shaderSourcePlugin],
});
const {
  MaterialFlags,
  WebGLStubTextureRegistry,
  WebGPUModelPipelineCache,
  createTextureStubs,
  ensurePrimitiveCache,
  getModelTextureEntries,
  refreshDeferredModelTextures,
} = await import(
  `data:text/javascript;base64,${Buffer.from(bundled.outputFiles[0].text).toString("base64")}`
);

// -- WebGL's sampler vocabulary and what each asks of a WebGPU sampler ----------

const GL = Object.freeze({
  TEXTURE_2D: 0x0de1,
  RGBA: 0x1908,
  RGBA8: 0x8058,
  UNSIGNED_BYTE: 0x1401,
  REPEAT: 10497,
  CLAMP_TO_EDGE: 33071,
  MIRRORED_REPEAT: 33648,
  NEAREST: 9728,
  LINEAR: 9729,
});
const ADDRESS = Object.freeze({
  [GL.REPEAT]: "repeat",
  [GL.CLAMP_TO_EDGE]: "clamp-to-edge",
  [GL.MIRRORED_REPEAT]: "mirror-repeat",
});
const FILTER = Object.freeze({
  [GL.NEAREST]: "nearest",
  [GL.LINEAR]: "linear",
});

// The slots with a sampler of their own, the binding of the sampler, the
// reader that feeds the slot, the path its texture arrives by, and a sampler
// block that differs from the default (linear, repeat) and from every other
// slot's, so a sampler bound to the wrong slot is seen too.
const OWN_SAMPLER_SLOTS = Object.freeze([
  {
    slot: "baseColor",
    binding: 3,
    reader: "baseColorTextureReader",
    path: "stub",
    block: [GL.CLAMP_TO_EDGE, GL.CLAMP_TO_EDGE, GL.LINEAR, GL.LINEAR],
  },
  {
    slot: "normal",
    binding: 5,
    reader: "normalTextureReader",
    path: "stub",
    block: [GL.MIRRORED_REPEAT, GL.CLAMP_TO_EDGE, GL.NEAREST, GL.NEAREST],
  },
  {
    slot: "metallicRoughness",
    binding: 7,
    reader: "metallicRoughnessTextureReader",
    path: "no stub",
    block: [GL.CLAMP_TO_EDGE, GL.MIRRORED_REPEAT, GL.NEAREST, GL.LINEAR],
  },
  {
    slot: "emissive",
    binding: 9,
    reader: "emissiveTextureReader",
    path: "no stub",
    block: [GL.MIRRORED_REPEAT, GL.MIRRORED_REPEAT, GL.LINEAR, GL.NEAREST],
  },
  {
    slot: "occlusion",
    binding: 11,
    reader: "occlusionTextureReader",
    path: "stub",
    block: [GL.CLAMP_TO_EDGE, GL.REPEAT, GL.NEAREST, GL.NEAREST],
  },
]);

const DEFAULT_SAMPLER = Object.freeze({
  addressModeU: "repeat",
  addressModeV: "repeat",
  minFilter: "linear",
  magFilter: "linear",
});

/** What a sampler block asks of the WebGPU sampler, written out from WebGL. */
function asked([wrapS, wrapT, minFilter, magFilter]) {
  return {
    addressModeU: ADDRESS[wrapS],
    addressModeV: ADDRESS[wrapT],
    minFilter: FILTER[minFilter],
    magFilter: FILTER[magFilter],
  };
}

/** The address modes and filters a bound sampler was created with. */
function samplerState(sampler) {
  const d = sampler?.descriptor ?? {};
  return {
    addressModeU: d.addressModeU,
    addressModeV: d.addressModeV,
    minFilter: d.minFilter,
    magFilter: d.magFilter,
  };
}

// -- the harness ------------------------------------------------------------------

function makeDevice() {
  const recorded = recordingDevice({
    limits: {
      maxStorageBufferBindingSize: 1 << 30,
      maxBufferSize: 1 << 30,
      maxSampledTexturesPerShaderStage: 48,
      maxSamplersPerShaderStage: 16,
      maxVertexBuffers: 8,
    },
  });
  recorded.device.queue.copyExternalImageToTexture = () => {};
  return recorded;
}

/** The WebGL stub's texture methods over a hand-built state on `device`. */
function makeStub(device) {
  return createTextureStubs(
    {
      device,
      resourceGeneration: 0,
      context: null,
      currentCommandEncoder: null,
      currentRenderPassEncoder: null,
      activeTextureUnit: 0,
      textureBindings: new Map(),
      textureRegistry: new WebGLStubTextureRegistry(),
      pixelStore: {
        unpackFlipY: false,
        unpackPremultiplyAlpha: false,
        unpackAlignment: 4,
      },
      mipmapGenerator: null,
      enqueueMipGeneration: () => true,
      encodeMipGenerationInCurrentEncoder: () => true,
      cancelMipGeneration() {},
    },
    () => {},
  );
}

/**
 * The CesiumJS `Texture` a glTF texture loader hands its reader: the uploaded
 * image (through the stub, or kept as the source on the path with no stub) and
 * the texture's own sampler block.
 */
function arrivedTexture(stubs, entry) {
  const [wrapS, wrapT, minificationFilter, magnificationFilter] = entry.block;
  const sampler = { wrapS, wrapT, minificationFilter, magnificationFilter };
  if (entry.path === "stub") {
    const wrapper = stubs.createTexture();
    stubs.bindTexture(GL.TEXTURE_2D, wrapper);
    stubs.texImage2D(
      GL.TEXTURE_2D,
      0,
      GL.RGBA8,
      GL.RGBA,
      GL.UNSIGNED_BYTE,
      new ImageSource(8, 8),
    );
    return { _texture: wrapper, _sampler: sampler };
  }
  return { _source: new ImageSource(8, 8), _sampler: sampler };
}

const FLAGS =
  MaterialFlags.HAS_BASE_COLOR_TEXTURE |
  MaterialFlags.HAS_NORMAL_TEXTURE |
  MaterialFlags.HAS_METALLIC_ROUGHNESS_TEXTURE |
  MaterialFlags.HAS_EMISSIVE_TEXTURE |
  MaterialFlags.HAS_OCCLUSION_TEXTURE;

/**
 * Builds one primitive through the real `ensurePrimitiveCache`. `present`
 * names the slots whose texture is there at build time, `absent` the slots the
 * material has no texture for; every other slot's reader exists and its texture
 * has not arrived yet (a glTF `TextureReader` whose `texture` is still
 * undefined).
 */
function buildPrimitive({ present = [], absent = [] } = {}) {
  const { device, created } = makeDevice();
  const stubs = makeStub(device);
  const pipelineCache = new WebGPUModelPipelineCache(
    device,
    "rgba16float",
    "depth24plus-stencil8",
    null,
    0,
  );
  const matInfo = { materialFlags: FLAGS, alphaMode: 0, isDoubleSided: false };
  for (const entry of OWN_SAMPLER_SLOTS) {
    if (absent.includes(entry.slot)) {
      continue;
    }
    matInfo[entry.reader] = {
      index: 0,
      texCoord: 0,
      texture: present.includes(entry.slot)
        ? arrivedTexture(stubs, entry)
        : undefined,
    };
  }
  const primCache = ensurePrimitiveCache(
    device,
    { primitives: {}, resourceGeneration: 0, device },
    pipelineCache,
    "primitive",
    {
      primitiveType: 4,
      vertexCount: 3,
      positionData: new Float32Array(9),
      hasNormals: false,
      hasTangents: false,
      hasTexCoord0: true,
      texCoord0Data: new Float32Array(6),
      hasTexCoord1: false,
      hasColor0: false,
      hasJoints: false,
      hasFeatureId0: false,
      hasMetadata: false,
      hasPropertyTextures: false,
      hasPropertyTables: false,
    },
    matInfo,
  );
  return { device, created, stubs, pipelineCache, primCache, matInfo };
}

/**
 * One frame of the per-frame primitive preparation: poll the deferred slots,
 * and rebuild the texture entries when a slot was upgraded.
 */
function frame({ device, primCache, matInfo }) {
  const upgraded = refreshDeferredModelTextures(device, 0, primCache, matInfo);
  if (upgraded) {
    primCache.textureEntries = getModelTextureEntries(
      primCache,
      null,
      primCache.materialDefines | 0,
      null,
    );
  }
  return upgraded;
}

/** The sampler bound at `binding` in the primitive's texture entries. */
function boundSampler(primCache, binding) {
  return primCache.textureEntries.find((e) => e.binding === binding)?.resource;
}

/** The textures arrive on the readers, as the glTF loader's callback sets them. */
function arrive(harness, slots) {
  for (const entry of OWN_SAMPLER_SLOTS.filter((e) => slots.includes(e.slot))) {
    harness.matInfo[entry.reader].texture = arrivedTexture(
      harness.stubs,
      entry,
    );
  }
}

// -- 1. the deliverable: a late texture brings its own sampler ------------------

test("a texture that arrives after the primitive cache was built is bound with its own sampler, on every slot that has one", () => {
  const harness = buildPrimitive();
  const { primCache } = harness;
  for (const entry of OWN_SAMPLER_SLOTS) {
    assert.ok(
      primCache.placeholderSlots.has(entry.slot),
      `${entry.slot} waits`,
    );
    assert.deepEqual(
      samplerState(boundSampler(primCache, entry.binding)),
      DEFAULT_SAMPLER,
      `${entry.slot}: before its texture arrives the slot has the default sampler`,
    );
  }

  arrive(
    harness,
    OWN_SAMPLER_SLOTS.map((e) => e.slot),
  );
  assert.equal(frame(harness), true, "the frame the textures arrive upgrades");

  let followed = 0;
  for (const entry of OWN_SAMPLER_SLOTS) {
    assert.equal(primCache.placeholderSlots.has(entry.slot), false);
    const state = samplerState(boundSampler(primCache, entry.binding));
    if (
      JSON.stringify(state) === JSON.stringify(asked(entry.block)) &&
      boundSampler(primCache, entry.binding) !== primCache.textureSamplers.def
    ) {
      followed++;
    }
  }
  assert.equal(
    followed,
    OWN_SAMPLER_SLOTS.length,
    `slots bound with their texture's own sampler: ${OWN_SAMPLER_SLOTS.map(
      (e) =>
        `${e.slot}=${JSON.stringify(samplerState(boundSampler(primCache, e.binding)))}`,
    ).join(" ")}`,
  );
});

test("the measured case: a base colour that asks for CLAMP_TO_EDGE and arrives late is not drawn with REPEAT", () => {
  const harness = buildPrimitive({
    present: ["normal", "metallicRoughness", "emissive", "occlusion"],
  });
  arrive(harness, ["baseColor"]);
  assert.equal(frame(harness), true);
  const base = samplerState(boundSampler(harness.primCache, 3));
  assert.equal(base.addressModeU, "clamp-to-edge");
  assert.equal(base.addressModeV, "clamp-to-edge");
  assert.equal(base.magFilter, "linear");
  assert.equal(base.minFilter, "linear");
});

// -- 2. the keeps -------------------------------------------------------------------

test("a texture that was there when the cache was built keeps its sampler when another slot's texture arrives", () => {
  const harness = buildPrimitive({
    present: ["baseColor", "normal", "occlusion"],
  });
  const { primCache } = harness;
  const before = new Map(
    [3, 5, 11].map((binding) => [binding, boundSampler(primCache, binding)]),
  );
  for (const [binding, sampler] of before) {
    const entry = OWN_SAMPLER_SLOTS.find((e) => e.binding === binding);
    assert.deepEqual(samplerState(sampler), asked(entry.block), entry.slot);
  }
  arrive(harness, ["metallicRoughness", "emissive"]);
  assert.equal(frame(harness), true);
  for (const [binding, sampler] of before) {
    assert.equal(
      boundSampler(primCache, binding),
      sampler,
      `binding ${binding} keeps the very sampler it was built with`,
    );
  }
});

test("a slot with no texture keeps the default sampler, whether it has no reader or its texture never arrives", () => {
  const harness = buildPrimitive({ absent: ["occlusion"] });
  const { primCache } = harness;
  arrive(harness, ["baseColor", "normal"]);
  assert.equal(frame(harness), true);
  for (const slot of ["metallicRoughness", "emissive", "occlusion"]) {
    const entry = OWN_SAMPLER_SLOTS.find((e) => e.slot === slot);
    assert.equal(
      boundSampler(primCache, entry.binding),
      primCache.textureSamplers.def,
      `${slot} keeps the default sampler`,
    );
  }
  assert.equal(primCache.placeholderSlots.has("metallicRoughness"), true);
  assert.equal(primCache.placeholderSlots.has("occlusion"), false);
});

test("a frame in which no texture arrives rebuilds nothing", () => {
  const harness = buildPrimitive({ present: ["baseColor"] });
  const { primCache, created } = harness;
  const entries = primCache.textureEntries;
  const samplers = { ...primCache.textureSamplers };
  const objects = created.length;
  for (let i = 0; i < 3; i++) {
    assert.equal(frame(harness), false, `idle frame ${i}`);
  }
  assert.equal(primCache.textureEntries, entries, "the entries are the same");
  assert.deepEqual(primCache.textureSamplers, samplers);
  assert.equal(created.length, objects, "no device object was created");
});
