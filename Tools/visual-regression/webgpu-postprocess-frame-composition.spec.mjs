// webgpu-postprocess-frame-composition.spec.mjs — characterization of what a
// device sees when the WebGPU post-process pipeline runs a frame. Pure Node:
// no browser, no GPU, no build.
//
// @purpose Executes the real WebGPUPostProcessPipeline.execute under a recording device (the user-stage sync's arguments are pinned by webgpu-postprocess-user-stage-rebuild.spec.mjs, which runs the real configure pass) and pins, per scenario, which view each pass samples and which it writes: the auto-exposure dispatch's choice of texture, the display tail's depth, TAA's motion and normal views; and that a frame with no stage reaches the destination through the frame graph's identity plan.
// @status ACTIVE
//
// ── WHAT THIS PINS ──────────────────────────────────────────────────────────
//
// The frame's composition as an observer of the device sees it. Four
// scenarios each run one frame of `execute` with named sentinel views (source,
// destination, depth, motion, normal) and a named scene texture, and compare
// the recorded passes with a table:
//
//   - auto exposure alone: the reduction reads the scene texture, because the
//     chain's view is still the frame's own source view;
//   - bloom then auto exposure: the reduction runs directly on bloom's output
//     view before tonemapping;
//   - TAA: its pass binds the motion view and the normal view, each at its own
//     binding;
//   - the library depth view: the display tail hands it the depth view, which
//     it samples (without depth it passes through and draws nothing).
//
// A fifth test runs a frame with no stage, twice. The device must see one
// identity blit of the source view to the destination, and the frame graph
// must hold its identity plan: the full chain would end in the same blit, so
// only the plan tells the fast path for a frame with no effect from the
// full-frame path.
//
// The same tables hold for the code before and after the post-process files
// were split; the spec was written and run green against the unsplit files
// first.
//
// ── HOW IT REACHES THE CODE ─────────────────────────────────────────────────
//
// The real class, bundled from a synthetic entry with every module under
// `Renderer/WebGPU/` kept real (`realDir`), so the code runs wherever in that
// directory it is defined. No source text is read or matched. Shader string
// modules (outside the directory) are Proxy stubs; the device and the command
// encoder are recorders.

import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { bundle } from "./lib/engine-stub-bundler.mjs";

const directory = dirname(fileURLToPath(import.meta.url));
const engineWebGPU = resolve(
  directory,
  "../../packages/engine/Source/Renderer/WebGPU",
);

// Module-scope and initialize-time code reads these bitfield globals, which
// Node does not define. No assertion depends on their values.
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
globalThis.GPUMapMode ??= { READ: 1, WRITE: 2 };
globalThis.GPUColorWrite ??= { RED: 1, GREEN: 2, BLUE: 4, ALPHA: 8, ALL: 15 };

/** Every source file of the directory, scanned for stub bindings up front. */
function directorySources() {
  return readdirSync(engineWebGPU, { recursive: true })
    .map(String)
    .filter((name) => /\.(ts|js)$/.test(name) && !name.endsWith(".d.ts"))
    .map((name) => join(engineWebGPU, name));
}

const { WebGPUPostProcessPipeline } = await bundle({
  path: resolve(engineWebGPU, "__pp-frame-composition-entry.ts"),
  source:
    'export { WebGPUPostProcessPipeline } from "./WebGPUPostProcessPipeline.js";',
  real: [],
  realDir: engineWebGPU,
  preseed: directorySources(),
});

/** A named object the trace prints by name. */
function sentinel(name, extra = {}) {
  return { __name: name, label: name, ...extra };
}

/**
 * A recording device and encoder. Device objects are named by kind and
 * creation order; views of a texture are named after it. The trace holds one
 * entry per pass: what it writes and what its bind groups bind, by name.
 */
function recorder() {
  let seq = 0;
  const token = (kind) => {
    const t = {
      __name: `${kind}#${++seq}`,
      createView: () => sentinel(`${t.__name}/view`),
      destroy() {},
      getBindGroupLayout: () => token("bgl"),
      getMappedRange: () => new ArrayBuffer(64),
      mapAsync: () => Promise.resolve(),
      unmap() {},
      size: 64,
    };
    return t;
  };
  const bindGroups = new Map();
  const name = (resource) => {
    if (!resource || typeof resource !== "object") return String(resource);
    if (resource.__name) return resource.__name;
    if (resource.buffer) return `buffer:${resource.buffer.__name}`;
    return "?";
  };
  const device = new Proxy(
    {
      queue: {
        writeBuffer() {},
        writeTexture() {},
        submit() {},
        onSubmittedWorkDone: () => Promise.resolve(),
      },
      features: new Set(),
      limits: {},
      lost: new Promise(() => {}),
      pushErrorScope() {},
      popErrorScope: () => Promise.resolve(null),
      addEventListener() {},
      createBindGroup(descriptor) {
        const group = token("bindGroup");
        bindGroups.set(
          group,
          (descriptor.entries ?? []).map(
            (e) => `${e.binding}=${name(e.resource)}`,
          ),
        );
        return group;
      },
    },
    {
      get(target, key) {
        if (key in target) return target[key];
        if (typeof key === "string" && key.startsWith("create")) {
          return () => token(key.slice(6));
        }
        return undefined;
      },
    },
  );
  const trace = [];
  const pass = (kind, writes, label) => {
    const entry = { kind, label: label ?? "", writes, binds: [] };
    trace.push(entry);
    return {
      setPipeline() {},
      setBindGroup(index, group) {
        entry.binds.push(
          ...(bindGroups.get(group) ?? []).map((b) => `g${index}:${b}`),
        );
      },
      setVertexBuffer() {},
      setIndexBuffer() {},
      setViewport() {},
      setScissorRect() {},
      setStencilReference() {},
      setBlendConstant() {},
      draw() {},
      drawIndexed() {},
      dispatchWorkgroups() {},
      dispatchWorkgroupsIndirect() {},
      writeTimestamp() {},
      end() {},
    };
  };
  const encoder = {
    beginRenderPass: (d) =>
      pass(
        "render",
        (d.colorAttachments ?? []).map((a) => name(a.view)),
        d.label,
      ),
    beginComputePass: (d) => pass("compute", [], d?.label),
    copyTextureToTexture: () => trace.push({ kind: "copy" }),
    copyBufferToBuffer: () => trace.push({ kind: "copyBuffer" }),
    copyTextureToBuffer: () => trace.push({ kind: "copyTextureToBuffer" }),
    clearBuffer() {},
    resolveQuerySet() {},
    writeTimestamp() {},
  };
  return { device, encoder, trace };
}

const VIEWS = {
  source: sentinel("source-view"),
  dest: sentinel("dest-view"),
  depth: sentinel("depth-view"),
  motion: sentinel("motion-view"),
  normal: sentinel("normal-view"),
};
const sceneTexture = sentinel("scene-texture", {
  createView: () => sentinel("scene-texture/view"),
});

const SENTINELS = new Set([
  ...Object.values(VIEWS).map((v) => v.__name),
  "scene-texture/view",
]);

/**
 * Runs `frames` frames of `execute` after `setup` and returns the last frame's
 * passes, one line each: the pass, the sentinel it writes (or `internal`), and
 * every sentinel its bind groups bind with its group and binding. Objects the
 * pipeline creates itself are left out, so the lines do not depend on the
 * order in which it allocates them.
 */
function frame(setup, frames = 1) {
  const { device, encoder, trace } = recorder();
  const pipeline = new WebGPUPostProcessPipeline();
  pipeline.initialize(device, 64, 32, "bgra8unorm", true);
  setup(pipeline, device);
  for (let i = 0; i < frames; i++) {
    trace.length = 0;
    pipeline.execute(
      encoder,
      VIEWS.source,
      VIEWS.dest,
      VIEWS.depth,
      sceneTexture,
      VIEWS.motion,
      VIEWS.normal,
    );
  }
  return trace.map((p) => {
    if (!p.writes) return p.kind;
    const writes = p.writes.map((w) => (SENTINELS.has(w) ? w : "internal"));
    const binds = p.binds.filter((b) => SENTINELS.has(b.split("=")[1]));
    return `${p.kind} ${p.label} -> ${writes.join(",") || "-"} | ${binds.join(" ")}`;
  });
}

/**
 * Today's passes, per scenario. One line per pass; a line names the pass,
 * what it writes, and the sentinel views it binds.
 */
const SCENARIOS = Object.freeze([
  {
    name: "auto exposure alone reduces the scene texture, then tonemaps the source view",
    frames: 1,
    setup: (p, d) => {
      p.addTonemapping(d, "bgra8unorm");
      p.addAutoExposure(d);
      p.autoExposureEnabled = true;
    },
    passes: [
      "compute AutoExposure pass1 -> - | g0:0=scene-texture/view",
      "compute AutoExposure pass2 -> - | g0:0=scene-texture/view",
      "copyBuffer",
      "render PostProcess-Tonemap-Pass -> internal | g0:0=source-view",
      "render PostProcess-IdentityBlit -> dest-view | ",
    ],
  },
  {
    name: "after bloom the auto-exposure reduction reduces bloom's internal output view before tonemapping",
    frames: 1,
    setup: (p, d) => {
      p.addTonemapping(d, "bgra8unorm");
      p.addBloom(d, "bgra8unorm");
      p.addAutoExposure(d);
      p.autoExposureEnabled = true;
    },
    passes: [
      "render Bloom-BrightPass -> internal | g0:0=source-view",
      "render Bloom-BlurH -> internal | ",
      "render Bloom-BlurV -> internal | ",
      "render Bloom-Composite -> internal | g0:0=source-view",
      "compute AutoExposure pass1 -> - | ",
      "compute AutoExposure pass2 -> - | ",
      "copyBuffer",
      "render PostProcess-Tonemap-Pass -> internal | ",
      "render PostProcess-IdentityBlit -> dest-view | ",
    ],
  },
  {
    name: "TAA binds the source, the depth, the motion view and the normal view, each at its own binding",
    // The first frame after the effect is added only seeds its history.
    frames: 2,
    setup: (p, d) => {
      p.addTAA(d, "bgra8unorm");
      p.setStageEnabled("TAA", true);
    },
    passes: [
      "render TAA_Pass -> internal | g0:0=source-view g0:2=depth-view g0:5=motion-view g0:6=normal-view",
      "render PostProcess-IdentityBlit -> dest-view | ",
    ],
  },
  {
    name: "the display tail hands the library depth view the frame's depth view",
    frames: 1,
    setup: (p, d) => {
      p.addLibraryStage(d, "czm_depth_view");
      p.syncLibraryStage(
        "czm_depth_view",
        true,
        {},
        { frameNumber: 1, pixelRatio: 1 },
      );
    },
    passes: [
      "render LibraryPP-DepthView -> internal | g0:0=depth-view",
      "render PostProcess-IdentityBlit -> dest-view | ",
    ],
  },
]);

for (const scenario of SCENARIOS) {
  test(scenario.name, () => {
    const passes = frame(scenario.setup, scenario.frames);
    // One line at a time, so a failure names the pass that differs.
    for (let i = 0; i < Math.max(passes.length, scenario.passes.length); i++) {
      assert.equal(passes[i], scenario.passes[i], `pass ${i}`);
    }
  });
}

// A frame with no stage, no auto exposure and no auxiliary node. The linear
// chain and the display tail would end in the same single blit, so the pass
// list alone cannot tell the fast path from the full-frame path; the frame
// graph's plan can.
test("a frame with no stage takes the identity plan: one blit of the source view to the destination", () => {
  let pipeline;
  const passes = frame((p) => {
    pipeline = p;
  }, 2);
  assert.deepEqual(passes, [
    "render PostProcess-IdentityBlit -> dest-view | g0:0=source-view",
  ]);
  const stats = pipeline.getFrameGraphStats();
  assert.match(stats.lastSignature, /^identity\|64x32\|/);
  assert.equal(stats.lastLivePasses, 1);
});
