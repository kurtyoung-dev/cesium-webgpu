import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import * as esbuild from "esbuild";
import { enableEngineTsResolution } from "../../../../../Tools/visual-regression/lib/engine-ts-resolver.mjs";
import {
  evaluate,
  extractFunction,
  isMat4,
  isVec,
  laneValues,
  mat4,
  parseExpression,
  stripComments,
  tokenize,
  vec,
  vec2,
  vec4,
} from "../../../../../Tools/visual-regression/lib/wgsl-mini-eval.mjs";

enableEngineTsResolution();

// Behaviour of the WebGPU point-cloud eye-dome lighting replay. Under eye-dome
// lighting the point cloud's own draw is turned off and the points are drawn
// again into the off-screen target, and that replay is what reaches the
// screen. These tests pin that the replay of an ordinary point cloud draws
// what its own draw draws: its per-point normal and style buffer is bound, and
// its shader is the point draw shader with the eye-dome target added.
// They also pin what the replay reads and writes: it reads the cloud's buffers
// with the layout the cloud's own draw reads them with, so each point gets its
// own normal, size and style colour, and its vertex stage hands the eye-dome
// target each point's eye depth, which the edge shading reads in metres.

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "../../../../../");
const engineSrc = path.join(root, "packages/engine/Source");

const tsResolvePlugin = {
  name: "cesium-ts-ext",
  setup(build) {
    build.onResolve({ filter: /^\.\.?\/.*\.js$/ }, (args) => {
      const candidateJs = path.resolve(args.resolveDir, args.path);
      if (!fs.existsSync(candidateJs)) {
        const candidateTs = `${candidateJs.slice(0, -3)}.ts`;
        if (fs.existsSync(candidateTs)) {
          return { path: candidateTs };
        }
      }
      return undefined;
    });
  },
};

// The GPU-LOD replay's generated shader module exists only after a build;
// these tests never draw a GPU-LOD cloud, so a stand-in keeps them build-free.
const lodShaderStubPlugin = {
  name: "edl-lod-shader-stub",
  setup(build) {
    build.onResolve({ filter: /PointCloudEDLDepth\.js$/ }, () => ({
      path: "PointCloudEDLDepth.js",
      namespace: "edl-lod-shader-stub",
    }));
    build.onLoad({ filter: /.*/, namespace: "edl-lod-shader-stub" }, () => ({
      contents: 'export default "// GPU-LOD replay shader stand-in";',
      loader: "js",
    }));
  },
};

async function importBundledTs(relPath) {
  const result = await esbuild.build({
    entryPoints: [path.join(engineSrc, relPath)],
    bundle: true,
    write: false,
    format: "esm",
    platform: "node",
    plugins: [lodShaderStubPlugin, tsResolvePlugin],
  });
  const encoded = Buffer.from(result.outputFiles[0].text).toString("base64");
  return import(`data:text/javascript;base64,${encoded}`);
}

const importEngine = (rel) =>
  import(pathToFileURL(path.join(engineSrc, rel)).href);

const { encodePointCloudEDLReplayDraw } = await importBundledTs(
  "Renderer/WebGPU/WebGPUPointCloudEDLReplay.ts",
);
const { buildPipelineDescriptor } = await importBundledTs(
  "Renderer/WebGPU/WebGPUPointCloudPipelinesAndBuffers.ts",
);
const { evaluatePointCloudAuxAttributes } = await importBundledTs(
  "Renderer/WebGPU/WebGPUPointCloudPickAndStyle.ts",
);
const { POINT_CLOUD_WGSL } = await importEngine(
  "Renderer/WebGPU/WebGPUPointCloudShaders.ts",
);
const { ShaderDefineExt2 } = await importEngine(
  "Renderer/WebGPU/WebGPUShaderDefines.ts",
);
const { preprocess } = await importEngine(
  "Renderer/WebGPU/WebGPUShaderPreprocessor.ts",
);

function fakeDevice() {
  return {
    features: new Set(),
    limits: {},
    createShaderModule: (descriptor) => ({ kind: "module", ...descriptor }),
    createBindGroupLayout: (descriptor) => ({ kind: "bgl", descriptor }),
    createPipelineLayout: (descriptor) => ({ kind: "layout", descriptor }),
    createRenderPipeline: (descriptor) => ({ kind: "pipeline", descriptor }),
    createBindGroup: (descriptor) => ({ kind: "bindGroup", descriptor }),
  };
}

function fakeCache(device) {
  return {
    device,
    colorFormat: "rgba16float",
    depthShaderModule: null,
    depthUniformBGL: null,
    depthEffectsBGL: null,
    depthPipeline: null,
    depthPipelineAux: null,
    lodDepthPipeline: null,
    lodDepthStorageBGL: null,
    depthUniformBindGroups: new WeakMap(),
  };
}

function recordingPass() {
  const calls = [];
  const record =
    (name) =>
    (...args) =>
      calls.push({ name, args });
  return {
    calls,
    encoder: {
      setPipeline: record("setPipeline"),
      setBindGroup: record("setBindGroup"),
      setVertexBuffer: record("setVertexBuffer"),
      draw: record("draw"),
      drawIndirect: record("drawIndirect"),
    },
  };
}

function source(withAux) {
  return {
    uniformBuffer: { id: "uniforms" },
    quadVertexBuffer: { id: "quad" },
    instanceBuffer: { id: "instances" },
    instanceCount: 7,
    effectsBindGroup: { id: "effects" },
    effectsBindGroupLayout: { id: "effects-layout" },
    auxInstanceBuffer: withAux ? { id: "aux" } : null,
  };
}

function replay(withAux) {
  const device = fakeDevice();
  const cache = fakeCache(device);
  const pass = recordingPass();
  encodePointCloudEDLReplayDraw(pass.encoder, cache, source(withAux));
  const pipelines = pass.calls.filter((c) => c.name === "setPipeline");
  assert.equal(pipelines.length, 1, "one pipeline per replayed cloud");
  return { calls: pass.calls, pipeline: pipelines[0].args[0].descriptor };
}

const vertexBuffersBound = (calls) =>
  calls
    .filter((c) => c.name === "setVertexBuffer")
    .map((c) => [c.args[0], c.args[1].id]);

test("eye-dome lighting replays a point cloud with normals or a style with its aux buffer in slot 2", () => {
  const { calls, pipeline } = replay(true);
  assert.deepEqual(vertexBuffersBound(calls), [
    [0, "quad"],
    [1, "instances"],
    [2, "aux"],
  ]);
  assert.equal(
    pipeline.vertex.buffers.length,
    3,
    "the pipeline declares the aux buffer",
  );
  assert.deepEqual(
    pipeline.vertex.buffers[2].attributes.map((a) => a.shaderLocation),
    [4, 5],
  );
  assert.match(pipeline.vertex.module.code, /normalAndSize/);
  const draws = calls.filter((c) => c.name === "draw");
  assert.deepEqual(draws[0].args, [6, 7, 0, 0]);
});

test("eye-dome lighting replays a point cloud without normals or a style with no aux buffer", () => {
  const { calls, pipeline } = replay(false);
  assert.deepEqual(vertexBuffersBound(calls), [
    [0, "quad"],
    [1, "instances"],
  ]);
  assert.equal(pipeline.vertex.buffers.length, 2);
  assert.doesNotMatch(pipeline.vertex.module.code, /normalAndSize/);
});

test("the replay shader is the point draw shader: normal shading, style, clipping and shadows, plus the eye-dome target", () => {
  const { pipeline } = replay(true);
  const code = pipeline.fragment.module.code;
  assert.equal(
    pipeline.vertex.module,
    pipeline.fragment.module,
    "one module for both stages",
  );
  for (const [what, pattern] of [
    ["normal shading", /u\.lightDirAndNormalShading\.w > 0\.5/],
    ["the style colour", /input\.colorAndAlpha \* input\.styleColor/],
    ["points the style hides", /input\.vHidden > 0\.5/],
    ["clipping planes", /pointCloudClipByPlanes\(input\.worldPos\)/],
    ["shadows", /samplePointCloudShadow\(input\.positionEC\)/],
    ["the eye-dome target", /@location\(1\) eyeDepthAndDeviceDepth: vec2<f32>/],
    [
      "the eye-dome target's value",
      /vec2<f32>\(max\(input\.eyeDepth, 1\.0e-4\), fragDepth\)/,
    ],
  ]) {
    assert.match(code, pattern, what);
  }
  // Normal shading is a function of the module: the replay's own fragment
  // stage must call it, not only carry its text.
  const fragmentStage = code
    .replace(/\/\/[^\n]*/g, "")
    .split(/\bfn\s+/)
    .find((f) => f.startsWith(`${pipeline.fragment.entryPoint}(`));
  assert.match(
    fragmentStage ?? "",
    /finalColor\.rgb \* pointCloudNormalShading\(input\.normalWS\)/,
    "normal shading, applied by the replay's fragment stage",
  );
  assert.deepEqual(
    pipeline.fragment.targets.map((t) => t.format),
    ["rgba16float", "rg32float"],
  );
});

// The eye-dome blocks in the point draw shader, removed by text: the
// `//>>ifdef POINT_CLOUD_EDL_DEPTH` branch dropped and its `//>>else` branch
// kept. The point draw's own module must preprocess to the same text.
function withoutEyeDomeBlocks(source) {
  return source.replace(
    /\/\/>>ifdef POINT_CLOUD_EDL_DEPTH\n[\s\S]*?(?:\/\/>>else\n([\s\S]*?))?\/\/>>endif\n/g,
    (...groups) => groups[1] ?? "",
  );
}

test("the point draw's own module is unchanged by the eye-dome blocks", () => {
  const blocks = POINT_CLOUD_WGSL.match(/\/\/>>ifdef POINT_CLOUD_EDL_DEPTH/g);
  assert.ok(blocks && blocks.length >= 3, "the eye-dome blocks are present");
  const stripped = withoutEyeDomeBlocks(POINT_CLOUD_WGSL);
  assert.doesNotMatch(stripped, /POINT_CLOUD_EDL_DEPTH|eyeDepth/);
  for (const ext2 of [0, ShaderDefineExt2.POINT_CLOUD_HAS_AUX_ATTRS]) {
    assert.equal(
      preprocess(POINT_CLOUD_WGSL, 0, 0, 0, ext2),
      preprocess(stripped, 0, 0, 0, ext2),
      `ext2 ${ext2}`,
    );
  }
});

// The vertex buffers the cloud's own draw declares: the layout the replay must
// read the same buffers with.
function pointDrawVertexBuffers(withAux) {
  const sharedLayouts = {
    uniformBindGroupLayout: { id: "uniform-layout" },
    defaultPipelineLayout: { id: "pipeline-layout" },
  };
  return buildPipelineDescriptor(
    fakeDevice(),
    "rgba16float",
    1,
    false,
    sharedLayouts,
    withAux,
  ).descriptor.vertex.buffers;
}

test("the replay reads a cloud's buffers with the layout its own draw reads them with", () => {
  for (const withAux of [true, false]) {
    const replayed = replay(withAux).pipeline.vertex.buffers;
    const drawn = pointDrawVertexBuffers(withAux);
    const variant = withAux ? "with normals or a style" : "plain";
    assert.equal(replayed.length, drawn.length, `${variant}: slot count`);
    drawn.forEach((layout, slot) => {
      assert.deepEqual(
        replayed[slot],
        layout,
        `${variant}: slot ${slot} stride, step mode and attributes`,
      );
    });
  }
});

// WGSL with its comments removed, for the struct and function readers below.
const wgslCode = (code) =>
  stripComments(code.replace(/\/\*[\s\S]*?\*\//g, " "));

// Split a struct body on the commas between fields, not those inside `<>`.
function splitFields(text) {
  const fields = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    if (text[i] === "<" || text[i] === "(") {
      depth++;
    } else if (text[i] === ">" || text[i] === ")") {
      depth--;
    } else if (text[i] === "," && depth === 0) {
      fields.push(text.slice(start, i));
      start = i + 1;
    }
  }
  fields.push(text.slice(start));
  return fields.map((f) => f.trim()).filter((f) => f.length > 0);
}

// The fields of a WGSL struct: name, type and `@location`, when it has one.
function structFields(code, name) {
  const body = new RegExp(`\\bstruct\\s+${name}\\s*\\{([^}]*)\\}`).exec(code);
  assert.ok(body, `the module declares struct ${name}`);
  return splitFields(body[1]).map((field) => {
    const parsed = /^((?:@\w+(?:\([^)]*\))?\s*)*)(\w+)\s*:\s*(.+)$/s.exec(
      field,
    );
    assert.ok(parsed, `struct ${name}: unreadable field ${field}`);
    const location = /@location\((\d+)\)/.exec(parsed[1]);
    return {
      name: parsed[2],
      type: parsed[3].replace(/\s+/g, ""),
      location: location ? Number(location[1]) : null,
    };
  });
}

// What the GPU's vertex fetch hands the vertex stage for one point: every
// attribute the pipeline declares for `slot`, read from `data` at the point's
// stride and the attribute's offset, under the name the module's `VertexInput`
// gives that location.
const FLOATS_PER_FORMAT = {
  float32: 1,
  float32x2: 2,
  float32x3: 3,
  float32x4: 4,
};

function fetchInstance(pipeline, slot, data, point) {
  const layout = pipeline.vertex.buffers[slot];
  assert.equal(layout.stepMode, "instance", `slot ${slot} steps per point`);
  const inputs = structFields(
    wgslCode(pipeline.vertex.module.code),
    "VertexInput",
  );
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const fetched = {};
  for (const attribute of layout.attributes) {
    const floats = FLOATS_PER_FORMAT[attribute.format];
    assert.ok(floats, `slot ${slot}: unexpected format ${attribute.format}`);
    const start = point * layout.arrayStride + attribute.offset;
    assert.ok(
      start + 4 * floats <= data.byteLength,
      `point ${point}, location ${attribute.shaderLocation}: the read stays inside the buffer`,
    );
    const input = inputs.find((f) => f.location === attribute.shaderLocation);
    assert.ok(input, `location ${attribute.shaderLocation} is a shader input`);
    fetched[input.name] = [...new Array(floats).keys()].map((k) =>
      view.getFloat32(start + 4 * k, true),
    );
  }
  return fetched;
}

test("the replay hands each point its own normal, size and style colour from the cloud's aux buffer", () => {
  const normals = [
    [1, 0, 0],
    [0, 1, 0],
    [0, 0, -1],
  ];
  const sizes = [2, 3, 5];
  const colours = [
    [0.25, 0.5, 0.75, 1],
    [1, 0.5, 0.25, 0.5],
    [0.125, 1, 0, 0.75],
  ];
  const pointCloud = {
    style: {
      color: {
        evaluateColor(feature, result) {
          const [red, green, blue, alpha] = colours[feature.getProperty("k")];
          return Object.assign(result, { red, green, blue, alpha });
        },
      },
      pointSize: { evaluate: (feature) => sizes[feature.getProperty("k")] },
    },
  };
  const parsedContent = {
    normals: { typedArray: new Float32Array(normals.flat()) },
    styleableProperties: { k: { typedArray: [0, 1, 2], componentCount: 1 } },
  };
  // The aux buffer the cloud's own draw binds, from the code that fills it.
  const aux = evaluatePointCloudAuxAttributes(pointCloud, parsedContent, 3, 1);
  assert.ok(
    aux?.hasNormals && aux.hasStyle,
    "the cloud has normals and a style",
  );

  const pass = recordingPass();
  const auxBuffer = { id: "aux", data: aux.data };
  encodePointCloudEDLReplayDraw(pass.encoder, fakeCache(fakeDevice()), {
    ...source(true),
    auxInstanceBuffer: auxBuffer,
  });
  const pipeline = pass.calls.find((c) => c.name === "setPipeline").args[0]
    .descriptor;
  const slots = pass.calls
    .filter((c) => c.name === "setVertexBuffer" && c.args[1] === auxBuffer)
    .map((c) => c.args[0]);
  assert.equal(slots.length, 1, "the aux buffer is bound once");
  for (let point = 0; point < normals.length; point++) {
    assert.deepEqual(
      fetchInstance(pipeline, slots[0], aux.data, point),
      {
        normalAndSize: [...normals[point], sizes[point]],
        styleColor: colours[point],
      },
      `point ${point}`,
    );
  }
});

// A reader for the statements a vertex stage is written in (bindings, plain
// and member assignment, `if` / `else`, `return`) over the probe kit's WGSL
// expression evaluator, so the eye depth below is the value the shipped stage
// computes, not a transcription of it. A `var` without a value starts at zero,
// as in WGSL. Anything outside this subset throws.
const isStruct = (v) =>
  typeof v === "object" && v !== null && !isVec(v) && !isMat4(v);
const VECTOR_OF_LANES = [null, null, vec2, vec, vec4];

function zeroValue(type, code) {
  if (type === "f32" || type === "i32" || type === "u32") {
    return 0;
  }
  if (type === "bool") {
    return false;
  }
  const vector = /^vec([234])<f32>$/.exec(type);
  if (vector) {
    const lanes = Number(vector[1]);
    return VECTOR_OF_LANES[lanes](...new Array(lanes).fill(0));
  }
  if (type === "mat4x4<f32>") {
    return mat4(new Array(16).fill(0));
  }
  if (/^\w+$/.test(type)) {
    return Object.fromEntries(
      structFields(code, type).map((f) => [f.name, zeroValue(f.type, code)]),
    );
  }
  throw new Error(`no zero value for ${type}`);
}

function withMember(target, members, value) {
  const [member, ...rest] = members;
  if (isVec(target)) {
    const lanes = laneValues(target);
    const lane = "xyzw".indexOf(member);
    if (rest.length > 0 || lane < 0 || lane >= lanes.length) {
      throw new Error(`cannot assign .${members.join(".")} of a vector`);
    }
    lanes[lane] = value;
    return VECTOR_OF_LANES[lanes.length](...lanes);
  }
  if (!isStruct(target) || !Object.hasOwn(target, member)) {
    throw new Error(`no member ${member}`);
  }
  return {
    ...target,
    [member]: rest.length > 0 ? withMember(target[member], rest, value) : value,
  };
}

function closingBrace(tokens, open) {
  let depth = 0;
  for (let k = open; k < tokens.length; k++) {
    if (tokens[k].text === "{") {
      depth++;
    } else if (tokens[k].text === "}" && --depth === 0) {
      return k;
    }
  }
  throw new Error("unbalanced braces");
}

function expectToken(tokens, at, text) {
  if (tokens[at]?.text !== text) {
    throw new Error(`expected ${text}, found ${tokens[at]?.text}`);
  }
}

function runStatements(tokens, from, to, scope, code) {
  const owner = (name) => {
    // A function assigns its own parameters and bindings, never a uniform.
    for (let o = scope; !Object.hasOwn(o, "__functions");) {
      if (Object.hasOwn(o, name)) {
        return o;
      }
      o = Object.getPrototypeOf(o);
    }
    throw new Error(`assignment to undeclared ${name}`);
  };
  let pos = from;
  while (pos < to) {
    const tok = tokens[pos];
    if (tok.text === "let" || tok.text === "var") {
      const name = tokens[pos + 1].text;
      let at = pos + 2;
      let type = "";
      if (tokens[at].text === ":") {
        for (at++; tokens[at].text !== "=" && tokens[at].text !== ";"; at++) {
          type += tokens[at].text;
        }
      }
      if (tokens[at].text === ";") {
        scope[name] = zeroValue(type, code);
        pos = at + 1;
        continue;
      }
      expectToken(tokens, at, "=");
      const parsed = parseExpression(tokens, at + 1);
      const value = evaluate(parsed.node, scope);
      scope[name] = isStruct(value) ? { ...value } : value;
      expectToken(tokens, parsed.next, ";");
      pos = parsed.next + 1;
      continue;
    }
    if (tok.text === "return") {
      const parsed = parseExpression(tokens, pos + 1);
      return { returned: true, value: evaluate(parsed.node, scope) };
    }
    if (tok.text === "if") {
      let at = pos;
      let taken = false;
      for (;;) {
        expectToken(tokens, at + 1, "(");
        const condition = parseExpression(tokens, at + 2);
        expectToken(tokens, condition.next, ")");
        expectToken(tokens, condition.next + 1, "{");
        const close = closingBrace(tokens, condition.next + 1);
        if (!taken && evaluate(condition.node, scope) === true) {
          taken = true;
          const result = runStatements(
            tokens,
            condition.next + 2,
            close,
            Object.create(scope),
            code,
          );
          if (result.returned) {
            return result;
          }
        }
        at = close + 1;
        if (tokens[at]?.text !== "else") {
          break;
        }
        if (tokens[at + 1]?.text === "if") {
          at++;
          continue;
        }
        expectToken(tokens, at + 1, "{");
        const elseClose = closingBrace(tokens, at + 1);
        if (!taken) {
          const result = runStatements(
            tokens,
            at + 2,
            elseClose,
            Object.create(scope),
            code,
          );
          if (result.returned) {
            return result;
          }
        }
        at = elseClose + 1;
        break;
      }
      pos = at;
      continue;
    }
    if (tok.kind === "id") {
      // `name(.member)* = expr;` and the compound `+=`, `-=`, `*=`, `/=`.
      const members = [];
      let at = pos + 1;
      while (tokens[at]?.text === "." && tokens[at + 1]?.kind === "id") {
        members.push(tokens[at + 1].text);
        at += 2;
      }
      const compound =
        ["+", "-", "*", "/"].includes(tokens[at]?.text) &&
        tokens[at + 1]?.text === "=";
      if (compound || tokens[at]?.text === "=") {
        const parsed = parseExpression(tokens, at + (compound ? 2 : 1));
        const node = compound
          ? {
              type: "bin",
              op: tokens[at].text,
              left: members.reduce(
                (object, name) => ({ type: "member", object, name }),
                { type: "ref", name: tok.text },
              ),
              right: parsed.node,
            }
          : parsed.node;
        const value = evaluate(node, scope);
        const home = owner(tok.text);
        home[tok.text] =
          members.length > 0
            ? withMember(home[tok.text], members, value)
            : value;
        expectToken(tokens, parsed.next, ";");
        pos = parsed.next + 1;
        continue;
      }
    }
    throw new Error(`unsupported statement at ${tok.text}`);
  }
  return { returned: false };
}

// Every function of a WGSL module, callable: `globals` holds the module-scope
// bindings (the uniform blocks) the caller sets.
function wgslModule(code) {
  const functions = {};
  const globals = Object.assign(Object.create(null), {
    __functions: functions,
  });
  const compile = (name) => {
    const { params, body } = extractFunction(code, name);
    const tokens = tokenize(body);
    return (...args) => {
      const scope = Object.create(globals);
      params.forEach((param, i) => {
        scope[param] = isStruct(args[i]) ? { ...args[i] } : args[i];
      });
      const result = runStatements(tokens, 0, tokens.length, scope, code);
      if (!result.returned) {
        throw new Error(`${name} returned nothing`);
      }
      return result.value;
    };
  };
  for (const [, name] of code.matchAll(/\bfn\s+(\w+)\s*\(/g)) {
    functions[name] = (...args) => compile(name)(...args);
  }
  return { globals, functions };
}

// A perspective camera at the eye-space origin looking down -z, so a point at
// eye-space z = -d is d metres in front of it.
function perspective(near, far) {
  const f = 1 / Math.tan(Math.PI / 6);
  const aspect = 1.25;
  const columns = [
    [f / aspect, 0, 0, 0],
    [0, f, 0, 0],
    [0, 0, (far + near) / (near - far), -1],
    [0, 0, (2 * far * near) / (near - far), 0],
  ];
  return mat4(columns.flat());
}

const IDENTITY = mat4([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);

// The eye-dome composite reads the first channel of the eye-dome target as
// the point's eye depth in metres and shades edges by its log2 differences. A
// vertex stage that leaves the eye depth unwritten hands every point 0, the
// fragment clamps it to 1e-4 everywhere, and the edges vanish.
test("the replay's vertex stage hands the eye-dome target each point's eye depth", () => {
  const near = 0.5;
  const far = 1.0e7;
  for (const withAux of [false, true]) {
    const { pipeline } = replay(withAux);
    const code = wgslCode(pipeline.vertex.module.code);
    const shader = wgslModule(code);
    const vertexStage = shader.functions[pipeline.vertex.entryPoint];
    assert.ok(vertexStage, `the module has ${pipeline.vertex.entryPoint}`);
    for (const depth of [250, 4000]) {
      for (const attenuation of [0, 2000]) {
        for (const logDepth of [0, 1]) {
          shader.globals.u = {
            ...zeroValue("Uniforms", code),
            mvpRelativeToEye: perspective(near, far),
            mvRelativeToEye: IDENTITY,
            modelMatrix: IDENTITY,
            viewportSize: vec2(1000, 800),
            pointSizeMultiplier: 4,
            attenuation,
            logDepth: vec4(near, far, 1 / Math.log2(far - near + 1), logDepth),
            highlightColor: vec4(1, 1, 1, 1),
          };
          for (const [x, y] of [
            [-1, -1],
            [1, -1],
            [-1, 1],
            [1, 1],
          ]) {
            const input = {
              ...zeroValue("VertexInput", code),
              quadVertex: vec2(x, y),
              positionHigh: vec(3, -2, -(depth - 2)),
              positionLow: vec(0.25, 0.5, -2),
              colorAndAlpha: vec4(1, 1, 1, 1),
            };
            if (withAux) {
              input.normalAndSize = vec4(0, 0, 1, 3);
              input.styleColor = vec4(1, 1, 1, 1);
            }
            const output = vertexStage(input);
            assert.ok(
              Math.abs(output.eyeDepth - depth) <= depth * 1e-9,
              `${withAux ? "aux" : "plain"} replay, a point ${depth} m away, corner (${x}, ${y}), attenuation ${attenuation}, log depth ${logDepth ? "on" : "off"}: eye depth ${output.eyeDepth}`,
            );
          }
        }
      }
    }
  }
});
