// WebGPUModelColorTextureDecodeSpec.mjs
//
// What this pins. glTF stores five model textures sRGB-encoded: the base
// colour, the specular-glossiness diffuse (bound in the base colour slot), the
// emissive, the specular colour and the sheen colour. WebGL uploads their bytes
// to RGBA8 and decodes in the material stage after the texture is filtered
// (`czm_srgbToLinear`, pow 2.2 on the colour channels). On WebGPU the same must
// hold, so both renderers light the same data:
//
//   1. no creation path stores a model texture in, or declares, an `-srgb`
//      format: the compatibility stub (image, typed-array and every compressed
//      KTX2 transcode target), the path with no stub, and the placeholders;
//   2. every colour slot is bound through a plain view of an `rgba8unorm`
//      texture, on the first build of a primitive and on the deferred refresh;
//   3. in every model shader module the engine hands to `createShaderModule`
//      (its own preprocessor output, for each variant and pass built here),
//      every sample of a colour texture is decoded by `srgbTexelToLinear`, once,
//      and nothing else is: linear slots stay undecoded and the
//      specular-glossiness specular keeps its single decode;
//   4. that decode, executed from the module text, is WebGL's own curve,
//      executed from `czm_srgbToLinear`'s GLSL.
//
// Everything runs through the real engine modules (bundled with esbuild, every
// `Shaders/WebGPU` import served from its `.wgsl` source, never the generated
// `.js`) over a recording device from the visual-regression kit.
//
// Runner home: `npm run test-model-webgpu` (its `*Spec.mjs` glob).

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { build } from "esbuild";

import { readEngineShader } from "../../../../../Tools/visual-regression/lib/engine-shader-source.mjs";
import { recordingDevice } from "../../../../../Tools/visual-regression/lib/webgpu-recording-device.mjs";
import {
  compileFunction,
  evaluate,
  laneValues,
  parseExpression,
  stripComments,
  tokenize,
  vec,
} from "../../../../../Tools/visual-regression/lib/wgsl-mini-eval.mjs";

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
      `export { ensurePrimitiveCache } from "${webgpuDir}/WebGPUModelPrimitiveCacheBuilder.ts";`,
      `export { createGPUTextureFromReader } from "${webgpuDir}/WebGPUModelBuffersAndCustomShaders.ts";`,
      `export { refreshDeferredModelTextures } from "${webgpuDir}/WebGPUModelMaterialTextures.ts";`,
      `export { default as WebGPUModelPipelineCache } from "${webgpuDir}/WebGPUModelPipelineCache.ts";`,
      `export { ShaderDefine, ShaderDefineExt2 } from "${webgpuDir}/WebGPUShaderDefines.ts";`,
      `export { createTextureStubs, WebGLStubTextureRegistry } from "${webgpuDir}/Stubs/WebGLStubTexture.ts";`,
      `export { MaterialFlags } from "${webgpuDir}/../../Scene/Model/ModelMaterialInfo.js";`,
      `export { generateCustomShaderWGSL } from "${webgpuDir}/../../Scene/Model/CustomShaderWGSLPipelineStage.js";`,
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
const engine = await import(
  `data:text/javascript;base64,${Buffer.from(bundled.outputFiles[0].text).toString("base64")}`
);
const {
  MaterialFlags,
  ShaderDefine,
  ShaderDefineExt2,
  WebGLStubTextureRegistry,
  WebGPUModelPipelineCache,
  createGPUTextureFromReader,
  createTextureStubs,
  ensurePrimitiveCache,
  generateCustomShaderWGSL,
  refreshDeferredModelTextures,
} = engine;

// -- the class: the colour slots and their bindings ---------------------------

// The sRGB slots of the glTF material schema, with the group-1 binding the
// model bind group gives each. The specular-glossiness diffuse is bound in the
// base colour slot.
const COLOR_SLOTS = Object.freeze([
  { slot: "baseColor", binding: 2 },
  { slot: "emissive", binding: 8 },
  { slot: "specularColor", binding: 13 },
  { slot: "sheenColor", binding: 16 },
]);
const COLOR_BINDINGS = new Set(COLOR_SLOTS.map((s) => s.binding));
const DECODE = "srgbTexelToLinear";

// -- a recording device that keeps view descriptors ----------------------------

function makeDevice() {
  const recorded = recordingDevice({
    features: [
      "texture-compression-bc",
      "texture-compression-astc",
      "texture-compression-etc2",
    ],
    limits: {
      maxStorageBufferBindingSize: 1 << 30,
      maxBufferSize: 1 << 30,
      maxSampledTexturesPerShaderStage: 48,
      maxSamplersPerShaderStage: 16,
      maxVertexBuffers: 8,
    },
  });
  const { device } = recorded;
  const createTexture = device.createTexture;
  device.createTexture = (descriptor) => {
    const texture = createTexture(descriptor);
    const createView = texture.createView;
    texture.createView = (viewDescriptor) => ({
      ...createView(viewDescriptor),
      viewDescriptor,
    });
    return texture;
  };
  const uploads = [];
  device.queue.copyExternalImageToTexture = (source, destination) => {
    uploads.push({ source: source.source, texture: destination.texture });
  };
  return { ...recorded, device, uploads };
}

/** The WebGL stub's texture methods over a hand-built state on `device`. */
function makeStub(device) {
  const state = {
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
  };
  const usage = [];
  const stubs = createTextureStubs(state, (method, reason) =>
    usage.push(`${method}: ${reason}`),
  );
  return { stubs, usage };
}

const GL = Object.freeze({
  TEXTURE_2D: 0x0de1,
  RGBA: 0x1908,
  RGBA8: 0x8058,
  UNSIGNED_BYTE: 0x1401,
});

/** Uploads an image as `Texture.create` does for a glTF image. */
function uploadImage(stubs, size = 4) {
  const wrapper = stubs.createTexture();
  stubs.bindTexture(GL.TEXTURE_2D, wrapper);
  stubs.texImage2D(
    GL.TEXTURE_2D,
    0,
    GL.RGBA8,
    GL.RGBA,
    GL.UNSIGNED_BYTE,
    new ImageSource(size, size),
  );
  return wrapper;
}

// -- 1. creation paths ----------------------------------------------------------

// Every upload a model texture can arrive by through the stub: a decoded image
// (`GltfTextureLoader`), a byte array (uncompressed KTX2), and each compressed
// format `transcodeKTX2.js` targets that the stub can store.
const STUB_UPLOADS = Object.freeze([
  {
    name: "glTF image, RGBA8",
    format: "rgba8unorm",
    upload: (stubs) => uploadImage(stubs),
  },
  {
    name: "byte array, RGBA8 (uncompressed KTX2)",
    format: "rgba8unorm",
    upload: (stubs) =>
      stubs.texImage2D(
        GL.TEXTURE_2D,
        0,
        GL.RGBA8,
        4,
        4,
        0,
        GL.RGBA,
        GL.UNSIGNED_BYTE,
        new Uint8Array(64),
      ),
  },
  ...[
    ["COMPRESSED_RGB_S3TC_DXT1", 0x83f0, "bc1-rgba-unorm", 8],
    ["COMPRESSED_RGBA_S3TC_DXT5", 0x83f3, "bc3-rgba-unorm", 16],
    ["COMPRESSED_RGBA_BPTC_UNORM", 0x8e8c, "bc7-rgba-unorm", 16],
    ["COMPRESSED_RGBA_ASTC_4x4", 0x93b0, "astc-4x4-unorm", 16],
    ["COMPRESSED_RGB8_ETC2", 0x9274, "etc2-rgb8unorm", 8],
    ["COMPRESSED_RGBA8_ETC2_EAC", 0x9278, "etc2-rgba8unorm", 16],
  ].map(([name, internalFormat, format, blockBytes]) => ({
    name,
    format,
    upload: (stubs) =>
      stubs.compressedTexImage2D(
        GL.TEXTURE_2D,
        0,
        internalFormat,
        4,
        4,
        0,
        new Uint8Array(blockBytes),
      ),
  })),
]);

test("the compatibility stub stores every model texture upload in its unorm format and declares no view formats", () => {
  for (const entry of STUB_UPLOADS) {
    const { device, created } = makeDevice();
    const { stubs, usage } = makeStub(device);
    stubs.bindTexture(GL.TEXTURE_2D, stubs.createTexture());
    entry.upload(stubs);
    const textures = created.filter((o) => o.kind === "texture");
    assert.equal(textures.length, 1, `${entry.name}: ${usage.join("; ")}`);
    const descriptor = textures[0].descriptor;
    assert.equal(descriptor.format, entry.format, entry.name);
    assert.equal(
      descriptor.viewFormats,
      undefined,
      `${entry.name}: the stub declares no view format`,
    );
  }
});

test("the path with no stub stores every slot, sRGB or linear, as rgba8unorm with its mips", () => {
  for (const colorSpace of ["srgb", "linear"]) {
    const { device, created } = makeDevice();
    const mips = [];
    const reader = {
      texture: {
        _source: new ImageSource(8, 8),
        _sampler: { minificationFilter: 9987 },
      },
    };
    const texture = createGPUTextureFromReader(
      device,
      0,
      reader,
      colorSpace,
      (gpuTexture, format, levels) => {
        mips.push({ gpuTexture, format, levels });
        return true;
      },
    );
    const textures = created.filter((o) => o.kind === "texture");
    assert.equal(textures.length, 1);
    assert.equal(texture, textures[0]);
    assert.equal(texture.descriptor.format, "rgba8unorm", colorSpace);
    assert.equal(texture.descriptor.viewFormats, undefined, colorSpace);
    assert.deepEqual(
      mips.map((m) => [m.format, m.levels]),
      [["rgba8unorm", 4]],
      `${colorSpace}: the mip chain averages the stored bytes`,
    );
  }
});

// -- 2. what each colour slot is bound with --------------------------------------

/**
 * Builds one primitive through the real `ensurePrimitiveCache` and model
 * pipeline cache, with every colour slot and two linear slots textured. The
 * base colour, specular colour and normal come through the stub; the emissive,
 * sheen colour and metallic-roughness through the path with no stub. With
 * `readers: "pending"` every reader's image is still loading.
 */
function buildPrimitive({
  materialFlags,
  customShader = null,
  definesExt2 = 0,
  readers = "ready",
} = {}) {
  const deviceRecord = makeDevice();
  const { device } = deviceRecord;
  const { stubs } = makeStub(device);
  const pending = readers === "pending";
  const viaStub = () => ({
    texture: pending ? {} : { _texture: uploadImage(stubs) },
  });
  const withoutStub = () => ({
    texture: pending ? {} : { _source: new ImageSource(4, 4) },
  });
  const pipelineCache = new WebGPUModelPipelineCache(
    device,
    "rgba16float",
    "depth24plus-stencil8",
    null,
    0,
  );
  pipelineCache.setModelDefinesExt2(definesExt2);
  const cache = {
    primitives: {},
    resourceGeneration: 0,
    device,
    _customShader: customShader,
  };
  const geometry = {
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
  };
  const matInfo = {
    materialFlags,
    alphaMode: 0,
    isDoubleSided: false,
  };
  Object.assign(matInfo, {
    baseColorTextureReader: viaStub(),
    emissiveTextureReader: withoutStub(),
    specularExtColorTextureReader: viaStub(),
    sheenColorTextureReader: withoutStub(),
    normalTextureReader: viaStub(),
    metallicRoughnessTextureReader: withoutStub(),
  });
  const primCache = ensurePrimitiveCache(
    device,
    cache,
    pipelineCache,
    "primitive",
    geometry,
    matInfo,
  );
  return { ...deviceRecord, stubs, pipelineCache, primCache, matInfo };
}

const PBR_FLAGS =
  MaterialFlags.HAS_BASE_COLOR_TEXTURE |
  MaterialFlags.HAS_EMISSIVE_TEXTURE |
  MaterialFlags.HAS_NORMAL_TEXTURE |
  MaterialFlags.HAS_METALLIC_ROUGHNESS_TEXTURE |
  MaterialFlags.HAS_SPECULAR |
  MaterialFlags.HAS_SHEEN;
const SPEC_GLOSS_FLAGS =
  MaterialFlags.USE_SPECULAR_GLOSSINESS |
  MaterialFlags.HAS_DIFFUSE_TEXTURE |
  MaterialFlags.HAS_SPECGLOSS_TEXTURE |
  MaterialFlags.HAS_EMISSIVE_TEXTURE;

function assertPlainRgba8View(view, label) {
  assert.equal(view.texture.descriptor.format, "rgba8unorm", label);
  assert.equal(view.texture.descriptor.viewFormats, undefined, label);
  assert.equal(view.viewDescriptor?.format, undefined, `${label}: view format`);
  assert.equal(view.format, "rgba8unorm", label);
}

// The texture each colour slot binds once its reader is ready: the stub's own
// texture for the slots `buildPrimitive` feeds through the stub, a texture of
// the path with no stub for the others.
const SLOT_SOURCE = Object.freeze({
  baseColor: /^GLStub_Texture$/,
  emissive: /^Model glTF texture /,
  specularColor: /^GLStub_Texture$/,
  sheenColor: /^Model glTF texture /,
});

test("every texture slot of a model, colour or linear, is bound through a plain view of an rgba8unorm texture", () => {
  const { primCache } = buildPrimitive({ materialFlags: PBR_FLAGS });
  assert.ok(
    (primCache.materialDefines & ShaderDefine.MODEL_HAS_KHR_TEXTURES) !== 0,
    "the specular and sheen slots are bound",
  );
  const byBinding = new Map(
    primCache.textureEntries.map((e) => [e.binding, e.resource]),
  );
  for (const { slot, binding } of COLOR_SLOTS) {
    const view = byBinding.get(binding);
    assert.ok(view, `${slot} is bound at ${binding}`);
    assertPlainRgba8View(view, slot);
    assert.match(view.texture.label, SLOT_SOURCE[slot], slot);
  }
  // Linear slots: the same plain views (the negative control).
  let linear = 0;
  for (const [binding, view] of byBinding) {
    if (!COLOR_BINDINGS.has(binding) && view?.kind === "textureView") {
      assertPlainRgba8View(view, `binding ${binding}`);
      linear++;
    }
  }
  assert.ok(linear >= 10, `linear slots checked: ${linear}`);
});

test("a colour slot whose image is still loading binds a placeholder, then refreshes to its texture, on plain rgba8unorm views", () => {
  const { device, primCache, matInfo, stubs } = buildPrimitive({
    materialFlags: PBR_FLAGS,
    readers: "pending",
  });
  const byBinding = new Map(
    primCache.textureEntries.map((e) => [e.binding, e.resource]),
  );
  for (const { slot, binding } of COLOR_SLOTS) {
    assert.ok(primCache.placeholderSlots.has(slot), `${slot} waits`);
    const view = byBinding.get(binding);
    assertPlainRgba8View(view, `${slot} placeholder`);
    assert.match(view.texture.label, /^default-/, `${slot} placeholder`);
  }
  // The images arrive: two through the stub, two with no stub.
  matInfo.baseColorTextureReader.texture._texture = uploadImage(stubs);
  matInfo.emissiveTextureReader.texture._source = new ImageSource(4, 4);
  matInfo.specularExtColorTextureReader.texture._texture = uploadImage(stubs);
  matInfo.sheenColorTextureReader.texture._source = new ImageSource(4, 4);
  assert.equal(
    refreshDeferredModelTextures(device, 0, primCache, matInfo),
    true,
  );
  for (const { slot } of COLOR_SLOTS) {
    const view = primCache.textureViews[slot];
    assertPlainRgba8View(view, `${slot} refreshed`);
    assert.match(view.texture.label, SLOT_SOURCE[slot], `${slot} refreshed`);
  }
});

// -- 3. the decode in every shader module the engine builds ----------------------

/** The text of the call that opens at `open` (the index of its `(`). */
function closingParen(code, open) {
  let depth = 0;
  for (let i = open; i < code.length; i++) {
    if (code[i] === "(") {
      depth++;
    } else if (code[i] === ")") {
      depth--;
      if (depth === 0) {
        return i;
      }
    }
  }
  throw new Error(`unbalanced call at ${open}`);
}

/** Each `@group(1)` texture variable bound at `binding`, by name. */
function textureNameAt(code, binding) {
  const match = code.match(
    new RegExp(
      `@group\\(1\\)\\s*@binding\\(${binding}\\)\\s*var\\s+(\\w+)\\s*:\\s*texture_2d<f32>`,
    ),
  );
  return match?.[1];
}

/**
 * Every use of texture variable `name` in `code`, classified: its declaration,
 * a sample that is the sole argument of the decode, or anything else.
 */
function usesOf(code, name) {
  const uses = [];
  const re = new RegExp(`\\b${name}\\b`, "g");
  let match;
  while ((match = re.exec(code)) !== null) {
    const at = match.index;
    const before = code.slice(Math.max(0, at - 120), at);
    if (/var\s+$/.test(before)) {
      uses.push({ kind: "declaration", at });
      continue;
    }
    const call = before.match(
      /(textureSample\w*|textureLoad|textureGather\w*)\(\s*$/,
    );
    if (!call) {
      uses.push({ kind: "other", at });
      continue;
    }
    const sampleOpen = at - (before.length - before.lastIndexOf("("));
    const sampleStart = sampleOpen - call[1].length;
    const sampleEnd = closingParen(code, sampleOpen);
    const wrapper = code.slice(0, sampleStart).match(/(\w+)\(\s*$/);
    const afterSample = code.slice(sampleEnd + 1).match(/^\s*(\S)/);
    const decoded = wrapper?.[1] === DECODE && afterSample?.[1] === ")";
    uses.push({
      kind: decoded ? "decoded-sample" : "sample",
      at,
      statement: code
        .slice(code.lastIndexOf("\n", sampleStart) + 1, sampleEnd + 2)
        .trim(),
      sampleStart,
    });
  }
  return uses;
}

/** The body of `fn name(` in `code`, or undefined. */
function functionBody(code, name) {
  const at = code.search(new RegExp(`\\bfn\\s+${name}\\s*\\(`));
  if (at < 0) {
    return undefined;
  }
  const open = code.indexOf("{", closingParen(code, code.indexOf("(", at)));
  let depth = 0;
  for (let i = open; i < code.length; i++) {
    if (code[i] === "{") {
      depth++;
    } else if (code[i] === "}") {
      depth--;
      if (depth === 0) {
        return code.slice(open, i + 1);
      }
    }
  }
  throw new Error(`unbalanced body of ${name}`);
}

/**
 * The model shader modules the device was handed, with their WGSL (line
 * comments removed, so a comment naming a texture is not read as a use).
 */
function modelModules(created) {
  return created
    .filter(
      (o) =>
        o.kind === "shaderModule" &&
        /^Model PBR ShaderModule/.test(o.descriptor?.label ?? ""),
    )
    .map((o) => ({
      label: o.descriptor.label,
      code: stripComments(o.descriptor.code),
    }));
}

/**
 * Builds the variants a model page can meet and every derived pass of each, and
 * returns the shader modules the engine composed for them.
 */
function buildEveryVariant() {
  const modules = [];
  const custom = generateCustomShaderWGSL({
    wgslFragmentShaderText:
      "fn czm_customFragmentMain(fsInput: czm_customFragmentInput, material: ptr<function, czm_customModelMaterial>) {}",
    uniforms: {},
  });
  const variants = [
    { name: "metallic-roughness with KHR", materialFlags: PBR_FLAGS },
    { name: "specular-glossiness", materialFlags: SPEC_GLOSS_FLAGS },
    {
      name: "basic",
      materialFlags:
        MaterialFlags.HAS_BASE_COLOR_TEXTURE |
        MaterialFlags.HAS_EMISSIVE_TEXTURE,
    },
    {
      name: "native WGSL custom shader",
      materialFlags: PBR_FLAGS,
      customShader: {
        defines: ShaderDefine.MODEL_HAS_WGSL_CUSTOM_SHADER,
        chunk: custom.wgsl,
        classHash: custom.classHash,
      },
    },
    {
      name: "imagery draping",
      materialFlags: PBR_FLAGS,
      definesExt2: ShaderDefineExt2.MODEL_HAS_IMAGERY_DRAPING,
    },
  ];
  for (const variant of variants) {
    const { created, pipelineCache, primCache } = buildPrimitive(variant);
    const md = primCache.materialDefines;
    pipelineCache.getPickPipeline(0, false, md);
    pipelineCache.getPickHoverPipeline(0, false, md);
    pipelineCache.getSnapPipeline(0, false, md);
    pipelineCache.getPickMetadataPipeline(0, false, md);
    pipelineCache.getVelocityPipeline(0, false, md);
    pipelineCache.getDepthWritePipeline(2, false, md);
    for (const module of modelModules(created)) {
      modules.push({ variant: variant.name, ...module });
    }
  }
  return modules;
}

const MODULES = buildEveryVariant();

// Each entry point's decoded colour samples, per slot: a closed table, met
// exactly by every module that carries the entry point and the slot's binding
// (a module built with the native WGSL custom shader decodes one more emissive
// sample in fragmentMain, the custom shader's seed). Every row must be met by
// at least one module.
const ENTRY_SAMPLES = Object.freeze({
  fragmentMain: { baseColor: 2, emissive: 1, specularColor: 1, sheenColor: 1 },
  fragmentPickHoverMain: { baseColor: 2 },
  fragmentPickMain: { baseColor: 2 },
  fragmentSnapMain: { baseColor: 2 },
  fragmentPickMetadataMain: { baseColor: 2 },
  fragmentVelocityMain: { baseColor: 2 },
});

test("every colour-slot sample in every model shader module the engine builds goes through the decode, at the sample", () => {
  assert.ok(MODULES.length >= 10, `modules built: ${MODULES.length}`);
  for (const { variant, label, code } of MODULES) {
    for (const { slot, binding } of COLOR_SLOTS) {
      const name = textureNameAt(code, binding);
      if (name === undefined) {
        continue; // the basic layout strips the KHR bindings
      }
      const uses = usesOf(code, name);
      for (const use of uses) {
        assert.ok(
          use.kind === "declaration" || use.kind === "decoded-sample",
          `${variant} / ${label}: ${slot} (${name}) is used undecoded: ${use.statement ?? code.slice(use.at - 60, use.at + 60)}`,
        );
      }
    }
  }
});

test("every entry point decodes exactly its colour samples in every module, the custom-shader emissive seed included", () => {
  const met = new Set();
  let customModules = 0;
  for (const { variant, label, code } of MODULES) {
    const custom = / cs=0x/.test(label);
    customModules += custom ? 1 : 0;
    for (const [entry, expected] of Object.entries(ENTRY_SAMPLES)) {
      const body = functionBody(code, entry);
      if (body === undefined) {
        continue;
      }
      for (const [slot, count] of Object.entries(expected)) {
        const binding = COLOR_SLOTS.find((s) => s.slot === slot).binding;
        const name = textureNameAt(code, binding);
        if (name === undefined) {
          continue;
        }
        const seed = custom && entry === "fragmentMain" && slot === "emissive";
        const decoded = usesOf(body, name).filter(
          (u) => u.kind === "decoded-sample",
        ).length;
        assert.equal(
          decoded,
          count + (seed ? 1 : 0),
          `${variant} / ${label}: ${entry} decodes its ${slot} samples`,
        );
        met.add(`${entry}.${slot}`);
      }
    }
  }
  assert.ok(customModules > 0, "a module carries the native custom shader");
  for (const [entry, expected] of Object.entries(ENTRY_SAMPLES)) {
    for (const slot of Object.keys(expected)) {
      assert.ok(met.has(`${entry}.${slot}`), `${entry}.${slot} was built`);
    }
  }
});

/** The argument text of every call to `fn` in `code`. */
function callArguments(code, fn) {
  const found = [];
  const re = new RegExp(`(?<!fn\\s+)\\b${fn}\\(`, "g");
  let match;
  while ((match = re.exec(code)) !== null) {
    const open = match.index + match[0].length - 1;
    found.push(code.slice(open + 1, closingParen(code, open)).trim());
  }
  return found;
}

test("nothing is decoded twice: the decode takes only a sample, and the vec3 curve only the decode's texel and the specular-glossiness specular", () => {
  for (const { variant, label, code } of MODULES) {
    for (const argument of callArguments(code, DECODE)) {
      assert.match(
        argument,
        /^textureSample\w*\(/,
        `${variant} / ${label}: ${DECODE} takes a sample, not ${argument}`,
      );
    }
    for (const argument of callArguments(code, "srgbToLinear")) {
      assert.ok(
        argument === "texel.rgb" || argument === "sg.rgb",
        `${variant} / ${label}: srgbToLinear(${argument}) decodes a value a second time`,
      );
    }
  }
});

test("linear slots stay undecoded, and the specular-glossiness specular and the draped imagery decode once, as before", () => {
  for (const { variant, label, code } of MODULES) {
    const bindings = [
      ...code.matchAll(
        /@group\(1\)\s*@binding\((\d+)\)\s*var\s+(\w+)\s*:\s*texture_2d<f32>/g,
      ),
    ].map(([, binding, name]) => ({ binding: Number(binding), name }));
    for (const { binding, name } of bindings) {
      if (COLOR_BINDINGS.has(binding)) {
        continue;
      }
      for (const use of usesOf(code, name)) {
        assert.notEqual(
          use.kind,
          "decoded-sample",
          `${variant} / ${label}: linear ${name} is decoded`,
        );
      }
    }
    const main = functionBody(code, "fragmentMain");
    if (main !== undefined) {
      assert.equal(
        main.match(/srgbToLinear\(\s*sg\.rgb\s*\)/g)?.length,
        1,
        `${variant}: the specular-glossiness specular decodes once`,
      );
      assert.equal(
        (main.match(/\bsg\.rgb\b/g) ?? []).length,
        1,
        `${variant}: sg.rgb is read only through its decode`,
      );
    }
  }
  const draping = MODULES.filter((m) => m.variant === "imagery draping");
  // The pipeline cache's constructor builds its two default modules before the
  // draping define is set, and the velocity pass builds its module with its
  // own define set; every module whose label carries the draping bit carries
  // the drape.
  const draped = draping.filter((m) => {
    const ext2 = m.label.match(/ ext2=0x([0-9a-f]+)/);
    return (
      ext2 !== null &&
      (parseInt(ext2[1], 16) & ShaderDefineExt2.MODEL_HAS_IMAGERY_DRAPING) !== 0
    );
  });
  assert.ok(draped.length > 0, "modules were built with the draping define");
  for (const { label, code } of draped) {
    const drape = functionBody(code, "applyModelImageryDraping");
    assert.ok(drape, `${label} carries the drape`);
    assert.equal(drape.includes(DECODE), false);
    assert.equal(
      (drape.match(/pow\(/g) ?? []).length,
      1,
      "the draped imagery keeps its one decode",
    );
  }
});

// -- 4. the decode is WebGL's curve -----------------------------------------------

test("the decode in the built module is czm_srgbToLinear's curve on the colour channels, alpha passing through", () => {
  const { code } = MODULES.find((m) => functionBody(m.code, "fragmentMain"));
  const functions = {};
  functions.srgbToLinear = compileFunction(code, "srgbToLinear", {
    __functions: functions,
  });
  functions.vec4 = (rgb, a) => ({ rgb, a });
  const decode = compileFunction(code, DECODE, { __functions: functions });

  const glsl = readEngineShader("Shaders/Builtin/Functions/srgbToLinear.glsl");
  const body = glsl.match(
    /vec3\s+czm_srgbToLinear\s*\(\s*vec3\s+srgbIn\s*\)\s*\{\s*return\s+([^;]+);/,
  );
  assert.ok(body, "WebGL's vec3 czm_srgbToLinear");
  const webgl = (s) =>
    laneValues(
      evaluate(parseExpression(tokenize(body[1]), 0).node, {
        srgbIn: vec(s, s, s),
      }),
    );
  const vec4Overload = glsl.match(
    /vec4\s+czm_srgbToLinear\s*\(\s*vec4\s+srgbIn\s*\)\s*\{([^}]*)\}/,
  );
  assert.ok(
    /pow\(\s*srgbIn\.rgb\s*,/.test(vec4Overload[1]) &&
      /vec4\(\s*linearOut\s*,\s*srgbIn\.a\s*\)/.test(vec4Overload[1]),
    "WebGL's vec4 overload decodes rgb and keeps alpha",
  );

  for (const stored of [0, 10, 64, 128, 200, 255]) {
    const s = stored / 255;
    const result = decode({ rgb: vec(s, s, s), a: 0.25 });
    const expected = webgl(s);
    laneValues(result.rgb).forEach((lane, i) =>
      assert.ok(
        Math.abs(lane - expected[i]) < 1e-12,
        `stored ${stored}: ${lane} against WebGL ${expected[i]}`,
      ),
    );
    assert.equal(result.a, 0.25, `stored ${stored}: alpha passes through`);
  }
  // A texel stored at 128 reaches the lighting near 0.22, not 0.50.
  const mid = laneValues(decode({ rgb: vec(128 / 255, 0, 1), a: 1 }).rgb);
  assert.ok(Math.abs(mid[0] - 0.2195) < 1e-4, `128 decodes to ${mid[0]}`);
});
