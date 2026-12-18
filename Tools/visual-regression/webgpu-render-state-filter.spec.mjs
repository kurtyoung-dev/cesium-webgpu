// webgpu-render-state-filter.spec.mjs - the WebGPU command loop's redundant-state filter, driven through the REAL
// engine modules under a model render pass encoder. Pure Node: no browser, no build, no GPU.
//
//   node --test Tools/visual-regression/webgpu-render-state-filter.spec.mjs
//
// @purpose Pins that the WebGPU command loop binds a pipeline, bind group (with its dynamic offsets), vertex buffer or index buffer only when it differs from what the same loop already bound on the same encoder, and that every draw still sees exactly its own command's state after a new pass, a bundle replay, a command that writes past the filter, a WebGL-shaped command or a throw.
// @status ACTIVE
//
// -- HOW THIS IS TESTED -------------------------------------------------------
//
// Nothing here greps source. Real modules run:
//   * `WebGPUSceneRendererCommandBatch.ts` (`executeBatch`, `executeWebGPUCommand`), bundled from disk with esbuild,
//     its two sorting imports stubbed and `WebGPURenderStateFilter` real;
//   * `WebGPUDrawCommand.ts`, bundled with explicit stubs for its four imports (none of them is under test);
//   * `Scene/GlobeSurfaceTileCommandExecute.js` and `WebGPURenderStateFilter.ts`, imported directly.
// Any other import fails the bundle. The packages need no build (the shared engine stub bundler reads the generated
// `packages/core/index.js`, which an unbuilt tree lacks).
//
// The model encoder keeps the binding state a WebGPU render pass encoder keeps (pipeline, bind groups with a copy
// of their offsets, vertex buffers, index buffer), clears it on `executeBundles` as the WebGPU specification says,
// and snapshots it at every draw. Every case asserts two things: each draw saw its own command's state (correct
// pixels), and how many state calls reached the encoder (the saving).
//
// Negative controls: a loop without a filter still binds everything per command and passes two arguments to
// `execute`; the pick-style two-argument call of the globe execute stays unfiltered; a pipeline change does not
// re-bind groups (bind groups persist across setPipeline in WebGPU).
//
// Runner home: `test-engine-node` (package.json).

import assert from "node:assert/strict";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import { build } from "esbuild";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "../..");
const webgpuDir = path.join(root, "packages/engine/Source/Renderer/WebGPU");
const filterPath = path.join(webgpuDir, "WebGPURenderStateFilter.ts");
const drawCommandPath = path.join(webgpuDir, "WebGPUDrawCommand.ts");
const batchPath = path.join(webgpuDir, "WebGPUSceneRendererCommandBatch.ts");
const globeExecutePath = path.join(
  root,
  "packages/engine/Source/Scene/GlobeSurfaceTileCommandExecute.js",
);

/**
 * Bundles one engine module from disk with esbuild. Each import named in
 * `stubs` gets that ESM source; an import whose file stem is in `real` stays
 * real; any other import fails the bundle, so the module under test never
 * pulls in code this spec did not choose. Needs no build of the packages.
 */
async function bundleWithStubs(entry, stubs, real = []) {
  const result = await build({
    entryPoints: [entry],
    bundle: true,
    write: false,
    format: "esm",
    platform: "neutral",
    target: "es2022",
    logLevel: "silent",
    plugins: [
      {
        name: "explicit-stubs",
        setup(builder) {
          builder.onResolve({ filter: /.*/ }, (args) => {
            if (args.kind === "entry-point") {
              return undefined;
            }
            if (Object.hasOwn(stubs, args.path)) {
              return { path: args.path, namespace: "stub" };
            }
            const stem = path.basename(args.path).replace(/\.(js|ts)$/, "");
            if (real.includes(stem)) {
              return undefined;
            }
            return { errors: [{ text: `unexpected import ${args.path}` }] };
          });
          builder.onLoad({ filter: /.*/, namespace: "stub" }, (args) => ({
            contents: stubs[args.path],
            loader: "js",
          }));
        },
      },
    ],
  });
  const text = result.outputFiles[0].text;
  return import(
    `data:text/javascript;base64,${Buffer.from(text).toString("base64")}`
  );
}

const { default: WebGPURenderStateFilter } = await import(
  pathToFileURL(filterPath).href
);
const { default: executeWebGPUGlobeTileCommand } = await import(
  pathToFileURL(globeExecutePath).href
);
const { default: WebGPUDrawCommand } = await bundleWithStubs(drawCommandPath, {
  "@cesium/core": [
    "export const defined = (value) => value !== undefined && value !== null;",
    "export class DeveloperError extends Error {}",
  ].join("\n"),
  "../CommandOrdering.js": [
    "export const DEFAULT_COMMAND_MATERIAL_SORT_ID = 0;",
    "export const DEFAULT_COMMAND_SORT_LAYER = 50;",
    "export const DEFAULT_COMMAND_SORT_PRIORITY = 0;",
    "export const normalizeCommandMaterialSortId = (value) => value;",
    "export const normalizeCommandSortByte = (value, fallback) => value ?? fallback;",
  ].join("\n"),
  "./WebGPUBuffer.js": "export default class WebGPUBuffer {}",
  "./RenderStateToPipelineVariant.js":
    "export const applyPerEncoderState = () => {};",
});
const { executeBatch, executeWebGPUCommand } = await bundleWithStubs(
  batchPath,
  {
    "../../Renderer/CommandOrdering.js":
      "export const normalizeCommandOrderingList = (list) => list;",
    "../../Scene/CommandSorter.js": [
      "export const backToFront = () => 0;",
      "export const backToFrontSplats = () => 0;",
      "export const frontToBack = () => 0;",
    ].join("\n"),
  },
  ["WebGPURenderStateFilter"],
);

// -- the model encoder ----------------------------------------------------------

const TRACKED = [
  "setPipeline",
  "setBindGroup",
  "setVertexBuffer",
  "setIndexBuffer",
];

function modelEncoder(name) {
  const state = { pipeline: null, groups: [], vertex: [], index: null };
  const encoder = {
    name,
    calls: [],
    draws: [],
    setPipeline(pipeline) {
      this.calls.push(["setPipeline", pipeline]);
      state.pipeline = pipeline;
    },
    setBindGroup(index, group, offsets) {
      this.calls.push(["setBindGroup", index, group, offsets]);
      state.groups[index] = { group, offsets: offsets ? [...offsets] : [] };
    },
    setVertexBuffer(slot, buffer, offset, size) {
      this.calls.push(["setVertexBuffer", slot, buffer, offset, size]);
      state.vertex[slot] = buffer;
    },
    setIndexBuffer(buffer, format, offset, size) {
      this.calls.push(["setIndexBuffer", buffer, format, offset, size]);
      state.index = { buffer, format };
    },
    executeBundles(bundles) {
      this.calls.push(["executeBundles", bundles]);
      // WebGPU: "Reset the render pass binding state".
      state.pipeline = null;
      state.groups = [];
      state.vertex = [];
      state.index = null;
    },
    drawIndexed(count) {
      this.calls.push(["drawIndexed", count]);
      this.draws.push(snapshot(state));
    },
    draw(count) {
      this.calls.push(["draw", count]);
    },
    setViewport() {},
    setScissorRect() {},
    setStencilReference() {},
    setBlendConstant() {},
  };
  return encoder;
}

function snapshot(state) {
  return {
    pipeline: state.pipeline,
    groups: state.groups.map((g) =>
      g ? { group: g.group, offsets: [...g.offsets] } : g,
    ),
    vertex: [...state.vertex],
    index: state.index ? { ...state.index } : null,
  };
}

function counts(encoder) {
  const out = {
    setPipeline: 0,
    setBindGroup: 0,
    setVertexBuffer: 0,
    setIndexBuffer: 0,
  };
  for (const [method] of encoder.calls) {
    if (TRACKED.includes(method)) out[method]++;
  }
  return out;
}

function groupBinds(encoder, index) {
  return encoder.calls.filter((c) => c[0] === "setBindGroup" && c[1] === index)
    .length;
}

// -- GPU objects and commands ---------------------------------------------------

const gpu = (label) => ({ label });
const P1 = gpu("pipeline-1");
const P2 = gpu("pipeline-2");
const OTHER = gpu("pipeline-other");
const G0 = gpu("group-0");
const G1 = gpu("group-1");
const G1B = gpu("group-1b");
const VB = gpu("vertex");
const VB2 = gpu("vertex-2");
const IB = gpu("index");
const IB2 = gpu("index-2");

function drawCommand(overrides = {}) {
  return new WebGPUDrawCommand({
    pipeline: P1,
    bindGroups: [G0, G1],
    // A fresh array per command, equal by value: the filter must compare values.
    bindGroupDynamicOffsets: [[256], undefined],
    vertexBuffers: [VB],
    indexBuffer: IB,
    indexFormat: "uint16",
    indexCount: 6,
    ...overrides,
  });
}

const T = [gpu("tile-g0"), gpu("tile-g1"), gpu("tile-g2"), gpu("tile-g3")];
function globeTile(overrides = {}) {
  return {
    isWebGPUDrawCommand: true,
    _pipeline: P1,
    _bindGroups: [...T],
    _bindGroup0DynamicOffsets: [0, 256, 512],
    _vertexBuffer: VB,
    _indexBuffer: IB,
    _indexFormat: "uint16",
    _indexCount: 6,
    execute: executeWebGPUGlobeTileCommand,
    ...overrides,
  };
}

// A WebGPU-native command whose own execute writes past the filter.
const rawWriter = () => ({
  isWebGPUDrawCommand: true,
  execute(renderPass) {
    renderPass.setPipeline(OTHER);
    renderPass.setBindGroup(0, OTHER);
    renderPass.draw(3);
  },
});

function sceneAndContext(encoder) {
  const context = { currentRenderPassEncoder: encoder, log() {} };
  const scene = { frameState: { passes: {} } };
  return { scene, context };
}

function run(commands, encoder) {
  const { scene, context } = sceneAndContext(encoder);
  executeBatch(commands, commands.length, scene, context, {});
  return context;
}

/** The state each of a draw command's draws must see. */
function expectedDrawState(cmd) {
  return {
    pipeline: cmd.pipeline,
    groups: cmd.bindGroups.map((group, i) => ({
      group,
      offsets: [...(cmd.bindGroupDynamicOffsets?.[i] ?? [])],
    })),
    vertex: [...cmd.vertexBuffers],
    index: { buffer: cmd.indexBuffer, format: cmd.indexFormat },
  };
}
function expectedTileState(tile) {
  return {
    pipeline: tile._pipeline,
    groups: tile._bindGroups.map((group, i) => ({
      group,
      offsets: i === 0 ? [...tile._bindGroup0DynamicOffsets] : [],
    })),
    vertex: [tile._vertexBuffer],
    index: { buffer: tile._indexBuffer, format: tile._indexFormat },
  };
}

// -- the cases ------------------------------------------------------------------

describe("WebGPU command loop: redundant-state filter", () => {
  it("two identical consecutive draw commands bind each state once", () => {
    const encoder = modelEncoder("pass");
    const a = drawCommand();
    const b = drawCommand();
    run([a, b], encoder);
    assert.deepEqual(encoder.draws, [
      expectedDrawState(a),
      expectedDrawState(b),
    ]);
    assert.deepEqual(counts(encoder), {
      setPipeline: 1,
      setBindGroup: 2,
      setVertexBuffer: 1,
      setIndexBuffer: 1,
    });
  });

  it("globe tiles bind the shared pipeline and groups once and re-bind group 0 when the tile offset changes", () => {
    const encoder = modelEncoder("pass");
    const first = globeTile();
    const second = globeTile({ _bindGroup0DynamicOffsets: [0, 512, 512] });
    const third = globeTile({ _bindGroup0DynamicOffsets: [0, 512, 512] });
    run([first, second, third], encoder);
    assert.deepEqual(
      encoder.draws,
      [first, second, third].map(expectedTileState),
    );
    assert.equal(counts(encoder).setPipeline, 1);
    assert.equal(groupBinds(encoder, 0), 2, "group 0: offsets changed once");
    assert.equal(groupBinds(encoder, 1), 1);
    assert.equal(groupBinds(encoder, 2), 1);
    assert.equal(groupBinds(encoder, 3), 1);
    assert.equal(counts(encoder).setVertexBuffer, 1);
    assert.equal(counts(encoder).setIndexBuffer, 1);
  });

  const changes = [
    ["the pipeline", { pipeline: P2 }, "setPipeline"],
    ["a bind group object", { bindGroups: [G0, G1B] }, "setBindGroup"],
    [
      "a dynamic offset value",
      { bindGroupDynamicOffsets: [[512], undefined] },
      "setBindGroup",
    ],
    ["a vertex buffer", { vertexBuffers: [VB2] }, "setVertexBuffer"],
    ["the index buffer", { indexBuffer: IB2 }, "setIndexBuffer"],
    ["the index format", { indexFormat: "uint32" }, "setIndexBuffer"],
  ];
  for (const [what, overrides, method] of changes) {
    it(`a change of ${what} re-sets that state and nothing else`, () => {
      const encoder = modelEncoder("pass");
      const a = drawCommand();
      const b = drawCommand(overrides);
      run([a, b], encoder);
      assert.deepEqual(encoder.draws, [
        expectedDrawState(a),
        expectedDrawState(b),
      ]);
      const expected = {
        setPipeline: 1,
        setBindGroup: 2,
        setVertexBuffer: 1,
        setIndexBuffer: 1,
      };
      expected[method]++;
      assert.deepEqual(counts(encoder), expected);
    });
  }

  it("a pipeline change does not re-bind unchanged bind groups", () => {
    const encoder = modelEncoder("pass");
    const a = drawCommand();
    const b = drawCommand({ pipeline: P2 });
    run([a, b], encoder);
    assert.equal(counts(encoder).setBindGroup, 2);
    assert.deepEqual(encoder.draws[1], expectedDrawState(b));
  });

  it("a new pass resets the filter: the new encoder gets every state", () => {
    const first = modelEncoder("pass-1");
    const second = modelEncoder("pass-2");
    const a = drawCommand();
    const switcher = {
      isWebGPUDrawCommand: true,
      context: null,
      execute(renderPass, context) {
        // Ends the pass and opens another, as a mid-loop pass switch does.
        context.currentRenderPassEncoder = second;
      },
    };
    const b = drawCommand();
    run([a, switcher, b], first);
    assert.deepEqual(second.draws, [expectedDrawState(b)]);
    assert.deepEqual(counts(second), {
      setPipeline: 1,
      setBindGroup: 2,
      setVertexBuffer: 1,
      setIndexBuffer: 1,
    });
  });

  it("a new pass resets the filter even when the previous command bound through it", () => {
    const first = modelEncoder("pass-1");
    const second = modelEncoder("pass-2");
    const filter = WebGPURenderStateFilter.acquire();
    try {
      const a = drawCommand();
      const b = drawCommand();
      const one = sceneAndContext(first);
      const two = sceneAndContext(second);
      executeWebGPUCommand(a, one.scene, one.context, {}, filter);
      executeWebGPUCommand(b, two.scene, two.context, {}, filter);
      assert.deepEqual(second.draws, [expectedDrawState(b)]);
      assert.deepEqual(counts(second), {
        setPipeline: 1,
        setBindGroup: 2,
        setVertexBuffer: 1,
        setIndexBuffer: 1,
      });
    } finally {
      WebGPURenderStateFilter.release(filter);
    }
  });

  it("a filter lives for one loop: a write between two loops on the same encoder is never trusted", () => {
    const encoder = modelEncoder("pass");
    const a = drawCommand();
    run([a], encoder);
    // A writer between loops, as the depth plane draws between the globe and opaque loops.
    encoder.setPipeline(OTHER);
    encoder.setBindGroup(0, OTHER);
    const b = drawCommand();
    run([b], encoder);
    assert.deepEqual(encoder.draws, [
      expectedDrawState(a),
      expectedDrawState(b),
    ]);
  });

  it("a command that encodes past the filter makes the next command bind everything again", () => {
    const encoder = modelEncoder("pass");
    const a = drawCommand();
    const b = drawCommand();
    run([a, rawWriter(), b], encoder);
    assert.deepEqual(encoder.draws, [
      expectedDrawState(a),
      expectedDrawState(b),
    ]);
    assert.equal(counts(encoder).setPipeline, 3);
  });

  it("a bundle replay clears the pass state and the next command binds everything", () => {
    const encoder = modelEncoder("pass");
    const a = drawCommand();
    const replay = drawCommand();
    replay.bundle = gpu("bundle");
    const b = drawCommand();
    run([a, replay, b], encoder);
    assert.deepEqual(encoder.draws, [
      expectedDrawState(a),
      expectedDrawState(b),
    ]);
    assert.equal(counts(encoder).setPipeline, 2);
  });

  it("a WebGL-shaped command drawing through the context makes the next command bind everything again", () => {
    const encoder = modelEncoder("pass");
    const a = drawCommand();
    const webglShaped = {
      shaderProgram: {},
      execute(context) {
        context.currentRenderPassEncoder.setPipeline(OTHER);
        context.currentRenderPassEncoder.setBindGroup(0, OTHER);
      },
    };
    const b = drawCommand();
    run([a, webglShaped, b], encoder);
    assert.deepEqual(encoder.draws, [
      expectedDrawState(a),
      expectedDrawState(b),
    ]);
  });

  it("a command that throws after writing past the filter makes the next command bind everything again", () => {
    const encoder = modelEncoder("pass");
    const a = drawCommand();
    const thrower = {
      isWebGPUDrawCommand: true,
      execute(renderPass) {
        renderPass.setPipeline(OTHER);
        renderPass.setBindGroup(0, OTHER);
        throw new Error("command failed");
      },
    };
    const b = drawCommand();
    run([a, thrower, b], encoder);
    assert.deepEqual(encoder.draws, [
      expectedDrawState(a),
      expectedDrawState(b),
    ]);
  });
});

describe("WebGPU command loop: callers without a filter are unchanged", () => {
  it("executeWebGPUCommand without a filter binds everything per command and passes two arguments", () => {
    const encoder = modelEncoder("pass");
    const { scene, context } = sceneAndContext(encoder);
    const seen = [];
    const probe = {
      isWebGPUDrawCommand: true,
      execute(...args) {
        seen.push(args.length);
      },
    };
    executeWebGPUCommand(drawCommand(), scene, context, {});
    executeWebGPUCommand(drawCommand(), scene, context, {});
    executeWebGPUCommand(probe, scene, context, {});
    assert.deepEqual(counts(encoder), {
      setPipeline: 2,
      setBindGroup: 4,
      setVertexBuffer: 2,
      setIndexBuffer: 2,
    });
    assert.deepEqual(seen, [2]);
  });

  it("the pick-style two-argument call keeps the globe execute unfiltered", () => {
    const encoder = modelEncoder("pick");
    const tile = globeTile();
    tile.execute(encoder, {});
    tile.execute(encoder, {});
    assert.deepEqual(counts(encoder), {
      setPipeline: 2,
      setBindGroup: 8,
      setVertexBuffer: 2,
      setIndexBuffer: 2,
    });
  });
});

describe("WebGPURenderStateFilter", () => {
  it("compares offsets by value and keeps its own copy of them", () => {
    const encoder = modelEncoder("pass");
    const filter = WebGPURenderStateFilter.acquire();
    try {
      const offsets = [0, 256];
      filter.bind(encoder).setBindGroup(0, G0, offsets);
      filter.setBindGroup(0, G0, [0, 256]);
      offsets[1] = 512;
      filter.setBindGroup(0, G0, offsets);
      assert.equal(groupBinds(encoder, 0), 2);
      assert.deepEqual(encoder.calls[1][3], [0, 512]);
    } finally {
      WebGPURenderStateFilter.release(filter);
    }
  });

  it("keeps each call's arity", () => {
    const encoder = modelEncoder("pass");
    const recorded = [];
    for (const method of TRACKED) {
      const original = encoder[method];
      encoder[method] = function (...args) {
        recorded.push([method, args.length]);
        return original.apply(this, args);
      };
    }
    const filter = WebGPURenderStateFilter.acquire();
    try {
      const sink = filter.bind(encoder);
      sink.setBindGroup(1, G1);
      sink.setVertexBuffer(0, VB);
      sink.setIndexBuffer(IB, "uint16");
      sink.setBindGroup(0, G0, [256]);
      assert.deepEqual(recorded, [
        ["setBindGroup", 2],
        ["setVertexBuffer", 2],
        ["setIndexBuffer", 2],
        ["setBindGroup", 3],
      ]);
    } finally {
      WebGPURenderStateFilter.release(filter);
    }
  });

  it("forwards a missing pipeline or index buffer instead of skipping it", () => {
    const encoder = modelEncoder("pass");
    const filter = WebGPURenderStateFilter.acquire();
    try {
      const sink = filter.bind(encoder);
      sink.setPipeline(undefined);
      sink.setPipeline(undefined);
      sink.setIndexBuffer(undefined, "uint16");
      sink.setIndexBuffer(undefined, "uint16");
      assert.equal(counts(encoder).setPipeline, 2);
      assert.equal(counts(encoder).setIndexBuffer, 2);
    } finally {
      WebGPURenderStateFilter.release(filter);
    }
  });
});
