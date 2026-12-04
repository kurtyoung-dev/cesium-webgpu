/**
 * Pure-Node behaviour spec: no requested multisample rate reaches a WebGPU
 * texture or pipeline as a sample count other than 1 or 4, the two counts
 * WebGPU accepts.
 *
 * The class: every place a WebGPU sample count is derived from a requested
 * rate (`scene.msaaSamples` or a WebGL request). Its cases:
 *
 *   - `webgpuSampleCount`, the one mapping: a request above 1 is given 4, the
 *     one multisampled count WebGPU takes, and anything else 1;
 *   - `sceneTargetSampleCount`, the scene target's count, which the scene
 *     renderer writes to `context._msaaSamples`, the value every scene-pass
 *     pipeline and target reads (driven end to end through the real
 *     `prepareFrame` by `Tools/visual-regression/globe-pipeline-prewarm.spec.mjs`
 *     E7);
 *   - the WebGL compatibility stub's `renderbufferStorageMultisample`, which a
 *     multisampled `Renderbuffer` reaches;
 *   - the invert-classification feature renderer, which is handed
 *     `scene.msaaSamples`;
 *   - the G-buffer producer's normals-from-depth dispatch, whose pipeline
 *     (single-sample or multisampled depth) must match the sample count of the
 *     scene depth texture it binds, whatever `scene.msaaSamples` holds, and
 *     whose bound view must be that texture's depth aspect alone, in a format
 *     a depth binding samples.
 *
 * The last four run the real modules, bundled with the mapping kept real and
 * every other import stubbed, against a fake device that records every texture
 * and pipeline it is asked for.
 *
 * Run: node --test packages/engine/Specs/Renderer/WebGPU/WebGPUSampleCountSpec.mjs
 */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import test from "node:test";

import { bundle } from "../../../../../Tools/visual-regression/lib/engine-stub-bundler.mjs";
import { ENGINE_SOURCE_ROOT } from "../../../../../Tools/visual-regression/lib/engine-shader-source.mjs";

/** Every kind of value a requested rate can hold, with the count WebGPU gets. */
const TABLE = [
  [1, 1],
  [2, 4],
  [3, 4],
  [4, 4],
  [5, 4],
  [6, 4],
  [7, 4],
  [8, 4],
  [undefined, 1],
  [0, 1],
  [-1, 1],
  [-4, 1],
  [0.5, 1],
  [1.5, 4],
  [2.5, 4],
  [Number.NaN, 1],
];

// The WebGPU usage flags the modules read; Node has no WebGPU globals.
globalThis.GPUTextureUsage ??= {
  COPY_SRC: 0x01,
  COPY_DST: 0x02,
  TEXTURE_BINDING: 0x04,
  STORAGE_BINDING: 0x08,
  RENDER_ATTACHMENT: 0x10,
};
globalThis.GPUBufferUsage ??= {
  MAP_READ: 0x0001,
  MAP_WRITE: 0x0002,
  COPY_SRC: 0x0004,
  COPY_DST: 0x0008,
  INDEX: 0x0010,
  VERTEX: 0x0020,
  UNIFORM: 0x0040,
  STORAGE: 0x0080,
  INDIRECT: 0x0100,
  QUERY_RESOLVE: 0x0200,
};

/**
 * Bundles one engine module with the sample-count mapping kept real.
 *
 * @param {string} relative Path below `packages/engine/Source`.
 * @param {string[]} real Further basenames kept real.
 * @returns {Promise<object>} The module namespace.
 */
async function load(relative, real = []) {
  const path = resolve(ENGINE_SOURCE_ROOT, relative);
  const source = (await readFile(path, "utf8")).split("\r\n").join("\n");
  return bundle({
    path,
    source,
    real: ["WebGPUSampleCount.ts", ...real],
  });
}

/**
 * A device that records the textures and render pipelines it creates.
 *
 * @returns {{device: object, textures: object[], pipelines: object[]}}
 */
function recordingDevice() {
  const textures = [];
  const pipelines = [];
  const handle = (descriptor) => ({
    descriptor,
    createView: () => ({ descriptor }),
    destroy() {},
    getBindGroupLayout: () => ({}),
  });
  const device = {
    createTexture(descriptor) {
      textures.push(descriptor);
      return {
        ...handle(descriptor),
        width: descriptor.size?.width ?? descriptor.size?.[0],
        height: descriptor.size?.height ?? descriptor.size?.[1],
        format: descriptor.format,
        sampleCount: descriptor.sampleCount ?? 1,
      };
    },
    createRenderPipeline(descriptor) {
      pipelines.push(descriptor);
      return handle(descriptor);
    },
    createBuffer: handle,
    createSampler: handle,
    createShaderModule: handle,
    createBindGroupLayout: handle,
    createBindGroup: handle,
    createPipelineLayout: handle,
    queue: { writeBuffer() {} },
  };
  return { device, textures, pipelines };
}

const isWebGPUCount = (count) => count === 1 || count === 4;

const { webgpuSampleCount } = await load(
  "Renderer/WebGPU/WebGPUSampleCount.ts",
);
const { sceneTargetSampleCount } = await load(
  "Renderer/WebGPU/WebGPUSceneFramebuffer.ts",
);
const { createFramebufferStubs } = await load(
  "Renderer/WebGPU/Stubs/WebGLStubFramebuffer.ts",
);
const { updateWebGPUInvertClassification } = await load(
  "Renderer/WebGPU/WebGPUInvertClassification.ts",
  ["WebGPUBindGroupLayoutHelpers.ts", "Pass.js"],
);

// The G-buffer producer, the scene framebuffer and the multiple-render-target
// switch the producer reads, bundled through one entry so the switch the spec
// turns off is the one the producer sees.
const GBUFFER_REAL = [
  "WebGPUSceneRendererGBufferAndVelocity.ts",
  "WebGPUGBufferRenderer.ts",
  "WebGPUSceneFBTargetHelpers.ts",
  "WebGPUBindGroupLayoutHelpers.ts",
  "WebGPUSceneFramebuffer.ts",
  "WebGPURenderTarget.ts",
];
const gbuffer = await bundle({
  path: resolve(
    ENGINE_SOURCE_ROOT,
    "Renderer/WebGPU/GBufferSampleCountEntry.ts",
  ),
  source: [
    'export { executeSceneGBufferProducer } from "./WebGPUSceneRendererGBufferAndVelocity.js";',
    'export { setSceneFBMrtMode } from "./WebGPUSceneFBTargetHelpers.js";',
    'export { WebGPUSceneFramebuffer } from "./WebGPUSceneFramebuffer.js";',
    "",
  ].join("\n"),
  real: ["WebGPUSampleCount.ts", ...GBUFFER_REAL],
  preseed: GBUFFER_REAL.map((name) =>
    resolve(ENGINE_SOURCE_ROOT, "Renderer/WebGPU", name),
  ),
});

/** The format a depth-only view of a combined depth-stencil format reads. */
const DEPTH_ASPECT_FORMAT = {
  "depth24plus-stencil8": "depth24plus",
  "depth32float-stencil8": "depth32float",
};

/** The view formats a `texture_depth_2d` or multisampled binding samples. */
const DEPTH_BINDING_FORMATS = new Set([
  "depth16unorm",
  "depth24plus",
  "depth32float",
]);

/**
 * A device whose texture views lead back to their texture and keep their
 * descriptor, and which records the compute passes an encoder opens, so a
 * dispatch's bound depth view and its pipeline's binding type can be read off.
 *
 * @returns {{device: object, encoder: object, passes: object[]}}
 */
function computeRecordingDevice() {
  const passes = [];
  const handle = (descriptor) => ({ descriptor, destroy() {} });
  const device = {
    features: new Set(),
    createTexture(descriptor) {
      const texture = {
        descriptor,
        format: descriptor.format,
        sampleCount: descriptor.sampleCount ?? 1,
        createView: (view = {}) => ({ texture, descriptor: view }),
        destroy() {},
      };
      return texture;
    },
    createBuffer: handle,
    createSampler: handle,
    createShaderModule: handle,
    createBindGroupLayout: handle,
    createBindGroup: handle,
    createPipelineLayout: handle,
    createRenderPipeline: handle,
    createComputePipeline: handle,
    queue: { writeBuffer() {} },
  };
  const encoder = {
    beginComputePass(descriptor) {
      const pass = {
        label: descriptor?.label,
        pipeline: null,
        bindGroup: null,
        setPipeline(pipeline) {
          pass.pipeline = pipeline;
        },
        setBindGroup(index, bindGroup) {
          pass.bindGroupIndex = index;
          pass.bindGroup = bindGroup;
        },
        dispatchWorkgroups() {},
        end() {},
      };
      passes.push(pass);
      return pass;
    },
  };
  return { device, encoder, passes };
}

test("every requested rate maps to 1 or 4: above 1 gives 4, anything else 1", () => {
  for (const [requested, count] of TABLE) {
    assert.equal(webgpuSampleCount(requested), count, `requested ${requested}`);
  }
});

test("the scene target takes the mapped count, and 1 under temporal anti-aliasing", () => {
  for (const [requested, count] of TABLE) {
    assert.equal(
      sceneTargetSampleCount(false, requested),
      count,
      `requested ${requested}`,
    );
    assert.equal(
      sceneTargetSampleCount(true, requested),
      1,
      `requested ${requested} under temporal anti-aliasing`,
    );
  }
});

test("a multisampled renderbuffer through the WebGL stub is created with 1 or 4 samples", () => {
  const GL_RENDERBUFFER = 0x8d41;
  const GL_RGBA8 = 0x8058;
  const GL_DEPTH24_STENCIL8 = 0x88f0;
  for (const [requested, count] of TABLE) {
    for (const internalformat of [GL_RGBA8, GL_DEPTH24_STENCIL8]) {
      const { device, textures } = recordingDevice();
      const state = { device, boundRenderbuffer: {} };
      const stubs = createFramebufferStubs(state, () => {});
      stubs.renderbufferStorageMultisample(
        GL_RENDERBUFFER,
        requested,
        internalformat,
        16,
        16,
      );
      assert.equal(textures.length, 1, `requested ${requested}`);
      assert.equal(
        textures[0].sampleCount,
        count,
        `requested ${requested}, format ${internalformat}`,
      );
    }
  }
});

test("the invert-classification targets and pipelines are created with 1 or 4 samples", () => {
  for (const [requested, count] of TABLE) {
    const { device, textures, pipelines } = recordingDevice();
    const context = {
      device,
      drawingBufferWidth: 16,
      drawingBufferHeight: 16,
      _sceneColorFormat: "rgba8unorm",
    };
    updateWebGPUInvertClassification({}, context, requested, undefined);
    const label = `requested ${requested}`;
    const color = textures.find((t) =>
      String(t.label).startsWith("InvertClassification_color"),
    );
    assert.ok(color, `${label}: the classified colour target is created`);
    assert.equal(color.sampleCount ?? 1, count, `${label}: colour target`);
    for (const t of textures) {
      assert.ok(
        isWebGPUCount(t.sampleCount ?? 1),
        `${label}: ${t.label} has ${t.sampleCount} samples`,
      );
    }
    assert.ok(pipelines.length > 0, `${label}: pipelines are created`);
    for (const p of pipelines) {
      const samples = p.multisample?.count ?? 1;
      assert.ok(
        samples === 1 || samples === count,
        `${label}: pipeline ${p.label} has ${samples} samples`,
      );
    }
  }
});

test("the G-buffer normals-from-depth dispatch binds the scene depth at its pipeline's sample count", () => {
  const {
    executeSceneGBufferProducer,
    setSceneFBMrtMode,
    WebGPUSceneFramebuffer,
  } = gbuffer;
  // The producer runs only when the scene target has no normals attachment.
  setSceneFBMrtMode(false);
  try {
    for (const taa of [false, true]) {
      for (const [requested] of TABLE) {
        const label = `requested ${requested}${taa ? " under temporal anti-aliasing" : ""}`;
        const count = sceneTargetSampleCount(taa, requested);
        const { device, encoder, passes } = computeRecordingDevice();
        // The scene target as `prepareFrame` sizes it for this request.
        const framebuffer = new WebGPUSceneFramebuffer();
        framebuffer.update(device, 16, 16, false, count, "rgba8unorm");
        const performanceManager = {
          _gbufferComputeResources: null,
          _context: { supportsComputeShaders: true },
          dispatchCompute() {},
        };
        executeSceneGBufferProducer(
          { _sceneFramebuffer: framebuffer },
          {
            scene: {
              frameState: { useDeferredLighting: true },
              msaaSamples: requested,
              _view: {
                gBufferFramebuffer: { normalRoughnessTexture: { label } },
              },
            },
            context: {
              _currentCommandEncoder: encoder,
              device,
              drawingBufferWidth: 16,
              drawingBufferHeight: 16,
              uniformState: { inverseProjection: new Float32Array(16) },
              performanceManager,
              endCurrentRenderPass() {},
              resumeDefaultRenderPass() {},
            },
          },
        );
        assert.equal(
          passes.length,
          1,
          `${label}: one normals-from-depth dispatch`,
        );
        const [pass] = passes;
        const depthEntry = pass.bindGroup.descriptor.entries.find(
          (entry) => entry.binding === 1,
        );
        const depthTexture = depthEntry.resource.texture;
        assert.ok(
          depthTexture.format.startsWith("depth"),
          `${label}: the bound scene depth is a depth texture, not ${depthTexture.format}`,
        );
        assert.equal(
          depthTexture.sampleCount,
          count,
          `${label}: the bound depth is the scene target's`,
        );
        // What a depth binding takes of the view it is given: the depth aspect
        // alone (a depth-and-stencil view of a combined format is rejected at
        // bind-group creation), a format that aspect reads as depth, a texture
        // that allows binding, and the texture's own sample count.
        const view = depthEntry.resource;
        const aspect = view.descriptor.aspect ?? "all";
        assert.equal(aspect, "depth-only", `${label}: the bound view's aspect`);
        const viewFormat =
          view.descriptor.format ??
          (aspect === "depth-only"
            ? (DEPTH_ASPECT_FORMAT[depthTexture.format] ?? depthTexture.format)
            : depthTexture.format);
        assert.ok(
          DEPTH_BINDING_FORMATS.has(viewFormat),
          `${label}: the bound view reads ${viewFormat}, which no depth binding samples`,
        );
        assert.ok(
          (depthTexture.descriptor.usage &
            globalThis.GPUTextureUsage.TEXTURE_BINDING) !==
            0,
          `${label}: the scene depth allows texture binding`,
        );
        assert.equal(
          view.texture.sampleCount,
          count,
          `${label}: the bound view's sample count`,
        );
        // The pipeline's depth binding: `texture_depth_2d` (one sample) or
        // `texture_depth_multisampled_2d`. Its bind group, set at group 0,
        // uses the same layout.
        assert.equal(pass.bindGroupIndex, 0, `${label}: bound at group 0`);
        const pipelineLayout =
          pass.pipeline.descriptor.layout.descriptor.bindGroupLayouts[0];
        assert.equal(
          pass.bindGroup.descriptor.layout,
          pipelineLayout,
          `${label}: the bind group uses the pipeline's layout`,
        );
        const depthBinding = pipelineLayout.descriptor.entries.find(
          (entry) => entry.binding === 1,
        ).texture;
        const pipelineSamples = depthBinding.multisampled === true ? "many" : 1;
        const textureSamples = depthTexture.sampleCount > 1 ? "many" : 1;
        assert.equal(
          pipelineSamples,
          textureSamples,
          `${label}: pipeline ${pass.pipeline.descriptor.label} binds ` +
            `${depthBinding.multisampled ? "multisampled" : "single-sample"} ` +
            `depth; the depth texture has ${depthTexture.sampleCount} sample(s)`,
        );
        assert.equal(
          depthBinding.sampleType,
          "depth",
          `${label}: depth binding`,
        );
      }
    }
  } finally {
    setSceneFBMrtMode(true);
  }
});
