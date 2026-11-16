// ocean-displacement-layers.spec.mjs - Pure Node: no browser, no GPU.
//
// @purpose Exercises the array-aware wave-field readback of ocean-displacement-readback.mjs over a fake GPUDevice that ENFORCES the WebGPU view-dimension, bind-group, command-validity and workgroup rules and runs the readback's own WGSL: per-layer hashes and statistics on a 3-layer array texture and on a single-layer texture, the foam field, the chain-ran rule (the last dispatch at the wave time and with the selected kernel), the cascade-length resolution, the layer-aware comparison, each with an inertness mutant and the single-layer read forced onto an array texture as a negative control.
// @status ACTIVE
// @module Tools/visual-regression/ocean-displacement-layers.spec.mjs
//
// Runner home: test-visual-probe-contracts.
//
// THE FAKE IS NOT KIND. The fake device copies nothing by itself. It parses the
// WGSL it is given (a small, strict subset: unsupported syntax throws), derives
// the `layout: "auto"` bind-group layout from the declared texture types,
// validates texture views and bind groups, marks a command buffer with a
// failed bind group invalid (so the storage buffer is not written), and
// executes the dispatch invocation by invocation with the shader's own bounds
// check and index. Expected values come from the known texture contents with
// node:crypto, not from the module under test. What a fake cannot show (that
// the real WGSL compiles in a driver) belongs to the Edge job.

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { importMutated } from "./lib/import-mutated.mjs";
import {
  compareDisplacementReadbacks,
  kernelIdentityVerdict,
  pageReadOceanDisplacement,
  readOceanDisplacement,
} from "./lib/ocean-displacement-readback.mjs";

const MODULE = fileURLToPath(
  new URL("./lib/ocean-displacement-readback.mjs", import.meta.url),
);

// WebGPU spec, GPUBufferUsage / GPUTextureUsage / GPUMapMode constant values.
const BUFFER_USAGE = {
  MAP_READ: 1,
  MAP_WRITE: 2,
  COPY_SRC: 4,
  COPY_DST: 8,
  INDEX: 16,
  VERTEX: 32,
  UNIFORM: 64,
  STORAGE: 128,
};
const TEXTURE_USAGE = {
  COPY_SRC: 1,
  COPY_DST: 2,
  TEXTURE_BINDING: 4,
  STORAGE_BINDING: 8,
  RENDER_ATTACHMENT: 16,
};
const MAP_MODE = { READ: 1, WRITE: 2 };

// =============================================================================
// A strict subset of WGSL: tokens, expressions, statements.
// =============================================================================

const TOKEN =
  /\s*(?:(\d+\.?\d*[uif]?)|(vec[234])<\w+>|([A-Za-z_]\w*)|(\|\||&&|>=|<=|==|!=|[-+*<>!()[\].,]))/y;

function tokenize(text) {
  const tokens = [];
  let position = 0;
  while (position < text.length) {
    if (/^\s*$/.test(text.slice(position))) {
      break;
    }
    TOKEN.lastIndex = position;
    const match = TOKEN.exec(text);
    if (!match) {
      throw new Error(`fake WGSL: cannot tokenise "${text.slice(position)}"`);
    }
    position = TOKEN.lastIndex;
    if (match[1] !== undefined) {
      tokens.push({ kind: "number", value: parseFloat(match[1]) });
    } else if (match[2] !== undefined) {
      tokens.push({ kind: "name", value: match[2] });
    } else if (match[3] !== undefined) {
      tokens.push({ kind: "name", value: match[3] });
    } else {
      tokens.push({ kind: "op", value: match[4] });
    }
  }
  return tokens;
}

function lift(f, a, b) {
  if (Array.isArray(a) || Array.isArray(b)) {
    const length = Array.isArray(a) ? a.length : b.length;
    return Array.from({ length }, (_, k) =>
      f(Array.isArray(a) ? a[k] : a, Array.isArray(b) ? b[k] : b),
    );
  }
  return f(a, b);
}

const BINARY_LEVELS = [
  { ops: ["||"], f: (a, b) => a || b },
  { ops: ["&&"], f: (a, b) => a && b },
  {
    ops: ["==", "!=", "<=", ">=", "<", ">"],
    f: {
      "==": (a, b) => a === b,
      "!=": (a, b) => a !== b,
      "<=": (a, b) => a <= b,
      ">=": (a, b) => a >= b,
      "<": (a, b) => a < b,
      ">": (a, b) => a > b,
    },
  },
  {
    ops: ["+", "-"],
    f: { "+": (a, b) => a + b, "-": (a, b) => a - b },
  },
  { ops: ["*"], f: { "*": (a, b) => a * b } },
];

const SWIZZLE = { x: 0, y: 1, z: 2, w: 3, r: 0, g: 1, b: 2, a: 3 };

function callBuiltin(name, args) {
  const flatten = (list) => list.flatMap((v) => (Array.isArray(v) ? v : [v]));
  switch (name) {
    case "u32":
      return lift((v) => Math.trunc(v) >>> 0, args[0], 0);
    case "i32":
      return lift((v) => Math.trunc(v) | 0, args[0], 0);
    case "f32":
      return args[0];
    case "vec2":
    case "vec3":
    case "vec4": {
      const length = Number(name.slice(3));
      const flat = flatten(args);
      if (flat.length === 1) {
        return Array.from({ length }, () => flat[0]);
      }
      assert.equal(flat.length, length, `fake WGSL: ${name} arity`);
      return flat;
    }
    case "textureDimensions": {
      const { view, texture } = args[0];
      return [
        Math.max(1, texture.width >> view.baseMipLevel),
        Math.max(1, texture.height >> view.baseMipLevel),
      ];
    }
    case "textureNumLayers":
      return args[0].view.arrayLayerCount;
    case "textureLoad": {
      const [resource, coords, ...rest] = args;
      const { view, texture, declared } = resource;
      let layer = 0;
      let level;
      if (declared === "2d") {
        assert.equal(rest.length, 1, "fake WGSL: textureLoad(t, xy, level)");
        [level] = rest;
      } else {
        assert.equal(
          rest.length,
          2,
          "fake WGSL: textureLoad(t, xy, layer, level)",
        );
        [layer, level] = rest;
      }
      const zero = [0, 0, 0, 0];
      if (level >= view.mipLevelCount || layer >= view.arrayLayerCount) {
        return zero;
      }
      const mip = view.baseMipLevel + level;
      const mipWidth = Math.max(1, texture.width >> mip);
      const mipHeight = Math.max(1, texture.height >> mip);
      const [x, y] = coords;
      if (x < 0 || y < 0 || x >= mipWidth || y >= mipHeight) {
        return zero;
      }
      const data = texture.mipData[mip][view.baseArrayLayer + layer];
      const offset = (y * mipWidth + x) * 4;
      return Array.from(data.subarray(offset, offset + 4));
    }
    default:
      throw new Error(`fake WGSL: unsupported function ${name}`);
  }
}

function compileExpression(text) {
  const tokens = tokenize(text);
  let at = 0;
  const isOp = (value) =>
    tokens[at]?.kind === "op" && tokens[at].value === value;
  const expectOp = (value) => {
    if (!isOp(value)) {
      throw new Error(`fake WGSL: expected "${value}" in "${text}"`);
    }
    at++;
  };

  function parseLevel(level) {
    if (level === BINARY_LEVELS.length) {
      return parseUnary();
    }
    const { ops, f } = BINARY_LEVELS[level];
    let left = parseLevel(level + 1);
    while (tokens[at]?.kind === "op" && ops.includes(tokens[at].value)) {
      const op = tokens[at++].value;
      const right = parseLevel(level + 1);
      const l = left;
      if (op === "||") {
        left = (env) => l(env) || right(env);
      } else if (op === "&&") {
        left = (env) => l(env) && right(env);
      } else {
        left = (env) => lift(f[op], l(env), right(env));
      }
    }
    return left;
  }

  function parseUnary() {
    if (isOp("-")) {
      at++;
      const inner = parseUnary();
      return (env) => lift((v) => -v, inner(env), 0);
    }
    if (isOp("!")) {
      at++;
      const inner = parseUnary();
      return (env) => !inner(env);
    }
    return parsePostfix();
  }

  function parsePostfix() {
    let value = parsePrimary();
    while (isOp(".")) {
      at++;
      const member = tokens[at++];
      assert.equal(member?.kind, "name", "fake WGSL: swizzle name");
      const base = value;
      const picks = [...member.value].map((c) => {
        assert.ok(c in SWIZZLE, `fake WGSL: swizzle ${member.value}`);
        return SWIZZLE[c];
      });
      value = (env) => {
        const v = base(env);
        assert.ok(Array.isArray(v), "fake WGSL: swizzle of a scalar");
        return picks.length === 1 ? v[picks[0]] : picks.map((k) => v[k]);
      };
    }
    return value;
  }

  function parsePrimary() {
    const token = tokens[at++];
    if (!token) {
      throw new Error(`fake WGSL: unexpected end of "${text}"`);
    }
    if (token.kind === "number") {
      return () => token.value;
    }
    if (token.kind === "op" && token.value === "(") {
      const inner = parseLevel(0);
      expectOp(")");
      return inner;
    }
    if (token.kind === "name") {
      if (isOp("(")) {
        at++;
        const args = [];
        if (!isOp(")")) {
          args.push(parseLevel(0));
          while (isOp(",")) {
            at++;
            args.push(parseLevel(0));
          }
        }
        expectOp(")");
        return (env) =>
          callBuiltin(
            token.value,
            args.map((a) => a(env)),
          );
      }
      return (env) => {
        if (token.value in env.vars) {
          return env.vars[token.value];
        }
        if (token.value in env.resources) {
          return env.resources[token.value];
        }
        throw new Error(`fake WGSL: unknown name ${token.value}`);
      };
    }
    throw new Error(`fake WGSL: unexpected "${token.value}" in "${text}"`);
  }

  const compiled = parseLevel(0);
  if (at !== tokens.length) {
    throw new Error(`fake WGSL: unconsumed tokens in "${text}"`);
  }
  return compiled;
}

function matchingClose(text, openAt) {
  const pairs = { "(": ")", "[": "]", "{": "}" };
  const open = text[openAt];
  let depth = 0;
  for (let i = openAt; i < text.length; i++) {
    if (text[i] === open) {
      depth++;
    } else if (text[i] === pairs[open]) {
      depth--;
      if (depth === 0) {
        return i;
      }
    }
  }
  throw new Error(`fake WGSL: unbalanced ${open}`);
}

function splitStatements(body) {
  const statements = [];
  let depth = 0;
  let braces = 0;
  let start = 0;
  for (let i = 0; i < body.length; i++) {
    const c = body[i];
    if (c === "(" || c === "[") {
      depth++;
    } else if (c === ")" || c === "]") {
      depth--;
    } else if (c === "{") {
      braces++;
    } else if (c === "}") {
      braces--;
      if (braces === 0 && depth === 0) {
        statements.push(body.slice(start, i + 1).trim());
        start = i + 1;
      }
    } else if (c === ";" && depth === 0 && braces === 0) {
      statements.push(body.slice(start, i).trim());
      start = i + 1;
    }
  }
  if (body.slice(start).trim() !== "") {
    throw new Error("fake WGSL: trailing text after the last statement");
  }
  return statements.filter((s) => s !== "");
}

// The two storage-buffer index forms the readback shaders may use (2D, then
// array). Anything else is refused so a wrong index cannot slip through.
const INDEX_FORMS = ["id.y*dims.x+id.x", "(id.z*dims.y+id.y)*dims.x+id.x"];

function compileStatement(text, bindings) {
  if (text.startsWith("if")) {
    const match = /^if\s*([\s\S]*?)\s*\{\s*return\s*;?\s*\}$/.exec(text);
    if (!match) {
      throw new Error(`fake WGSL: unsupported if: ${text}`);
    }
    let condition = match[1];
    if (
      condition[0] === "(" &&
      matchingClose(condition, 0) === condition.length - 1
    ) {
      condition = condition.slice(1, -1);
    }
    const test = compileExpression(condition);
    return (env) => {
      const value = test(env);
      assert.equal(typeof value, "boolean", "fake WGSL: if needs a bool");
      return value;
    };
  }
  const declaration =
    /^(?:let|var)\s+(\w+)\s*(?::\s*[^=]+)?=\s*([\s\S]+)$/.exec(text);
  if (declaration) {
    const value = compileExpression(declaration[2]);
    return (env) => {
      env.vars[declaration[1]] = value(env);
      return false;
    };
  }
  const store = /^(\w+)\s*\[([\s\S]+?)\]\s*=\s*([\s\S]+)$/.exec(text);
  if (store) {
    const binding = bindings.find((b) => b.name === store[1]);
    if (!binding || binding.kind !== "storage") {
      throw new Error(`fake WGSL: ${store[1]} is not a storage binding`);
    }
    const normalised = store[2].replace(/\s+/g, "");
    if (!INDEX_FORMS.includes(normalised)) {
      throw new Error(`fake WGSL: unsupported index form ${normalised}`);
    }
    const index = compileExpression(store[2]);
    const value = compileExpression(store[3]);
    return (env) => {
      const resource = env.resources[store[1]];
      const at = index(env);
      const written = value(env);
      const floats = Array.isArray(written) ? written : [written];
      assert.equal(floats.length, binding.elementFloats, "fake WGSL: store");
      const target = resource.buffer.floats;
      const base = at * binding.elementFloats;
      for (let k = 0; k < floats.length; k++) {
        // WebGPU spec, robust buffer access: an out-of-bounds write is dropped.
        if (base + k < target.length) {
          target[base + k] = floats[k];
        } else {
          resource.buffer.droppedWrites++;
        }
      }
      return false;
    };
  }
  throw new Error(`fake WGSL: unsupported statement: ${text}`);
}

function parseShader(code) {
  const source = code.replace(/\/\/[^\n]*/g, "");
  const bindings = [];
  const declaration =
    /@group\((\d+)\)\s*@binding\((\d+)\)\s*var(?:<([^>]*)>)?\s+(\w+)\s*:\s*([^;]+);/g;
  for (const match of source.matchAll(declaration)) {
    const [, group, binding, space, name, type] = match;
    const entry = { group: Number(group), binding: Number(binding), name };
    if (/^texture_2d_array<\w+>$/.test(type.trim())) {
      Object.assign(entry, { kind: "texture", viewDimension: "2d-array" });
    } else if (/^texture_2d<\w+>$/.test(type.trim())) {
      Object.assign(entry, { kind: "texture", viewDimension: "2d" });
    } else if (space?.startsWith("storage")) {
      const elements = /^array<(vec4<f32>|f32)>$/.exec(type.trim());
      if (!elements) {
        throw new Error(`fake WGSL: unsupported storage type ${type}`);
      }
      Object.assign(entry, {
        kind: "storage",
        elementFloats: elements[1] === "f32" ? 1 : 4,
      });
    } else {
      throw new Error(`fake WGSL: unsupported binding ${name}: ${type}`);
    }
    bindings.push(entry);
  }
  const entryPoint =
    /@compute\s*@workgroup_size\(([^)]*)\)\s*fn\s+(\w+)\s*\(/.exec(source);
  if (!entryPoint) {
    throw new Error("fake WGSL: no compute entry point");
  }
  const sizes = entryPoint[1].split(",").map((s) => Number(s.trim()));
  const workgroupSize = [sizes[0] ?? 1, sizes[1] ?? 1, sizes[2] ?? 1];
  const paramsOpen = entryPoint.index + entryPoint[0].length - 1;
  const paramsClose = matchingClose(source, paramsOpen);
  const idMatch = /@builtin\(global_invocation_id\)\s*(\w+)/.exec(
    source.slice(paramsOpen, paramsClose),
  );
  if (!idMatch) {
    throw new Error("fake WGSL: the entry point needs global_invocation_id");
  }
  const bodyOpen = source.indexOf("{", paramsClose);
  const bodyClose = matchingClose(source, bodyOpen);
  const body = source.slice(bodyOpen + 1, bodyClose);
  // `layout: "auto"` keeps only the bindings the entry point statically uses.
  const used = bindings.filter((b) => new RegExp(`\\b${b.name}\\b`).test(body));
  return {
    bindings: used,
    workgroupSize,
    idName: idMatch[1],
    statements: splitStatements(body).map((s) => compileStatement(s, used)),
  };
}

// =============================================================================
// The fake device.
// =============================================================================

const DAWN_DIMENSION = { "2d": "e2D", "2d-array": "e2DArray" };

function mipCount(width, height) {
  return Math.floor(Math.log2(Math.max(width, height))) + 1;
}

/**
 * Build a fake GPUDevice. `log` records what the readback did; the validation
 * errors go to the error-scope stack exactly as WebGPU routes them.
 *
 * @returns {{device: object, log: object, makeTexture: Function}} The device.
 */
function makeDevice() {
  const log = {
    scopes: [],
    pops: 0,
    modules: [],
    pipelines: [],
    bindGroups: [],
    dispatches: [],
    buffers: [],
    uncaptured: [],
    submits: 0,
  };
  const stack = [];
  // WebGPU spec, error scopes: the error goes to the innermost scope whose
  // filter matches; with none, it is uncaptured.
  const raise = (message) => {
    const error = Object.assign(new Error(message), {
      name: "GPUValidationError",
    });
    const scope = [...stack].reverse().find((s) => s.filter === "validation");
    if (scope) {
      scope.errors.push(error);
    } else {
      log.uncaptured.push(error);
    }
  };

  // WebGPU spec, "resolving GPUTextureViewDescriptor defaults" and
  // "validating GPUTextureView creation".
  function createView(texture, descriptor = {}) {
    const dimension =
      descriptor.dimension ??
      (texture.depthOrArrayLayers === 1 ? "2d" : "2d-array");
    const baseMipLevel = descriptor.baseMipLevel ?? 0;
    const mipLevelCount =
      descriptor.mipLevelCount ?? texture.mipLevelCount - baseMipLevel;
    const baseArrayLayer = descriptor.baseArrayLayer ?? 0;
    const arrayLayerCount =
      descriptor.arrayLayerCount ??
      (dimension === "2d-array"
        ? texture.depthOrArrayLayers - baseArrayLayer
        : 1);
    const view = {
      isView: true,
      texture,
      dimension,
      format: descriptor.format ?? texture.format,
      baseMipLevel,
      mipLevelCount,
      baseArrayLayer,
      arrayLayerCount,
      valid: true,
    };
    const problems = [];
    if (!["2d", "2d-array"].includes(dimension)) {
      throw new Error(`fake GPU: view dimension ${dimension} is not modelled`);
    }
    if (view.format !== texture.format) {
      problems.push("view format differs from the texture format");
    }
    if (
      mipLevelCount < 1 ||
      baseMipLevel + mipLevelCount > texture.mipLevelCount
    ) {
      problems.push(
        `mip range ${baseMipLevel}+${mipLevelCount} exceeds ${texture.mipLevelCount}`,
      );
    }
    if (
      arrayLayerCount < 1 ||
      baseArrayLayer + arrayLayerCount > texture.depthOrArrayLayers
    ) {
      problems.push(
        `layer range ${baseArrayLayer}+${arrayLayerCount} exceeds ${texture.depthOrArrayLayers}`,
      );
    }
    if (dimension === "2d" && arrayLayerCount !== 1) {
      problems.push(`a "2d" view must have one layer, not ${arrayLayerCount}`);
    }
    if (problems.length > 0) {
      view.valid = false;
      raise(`Invalid texture view: ${problems.join("; ")}`);
    }
    return view;
  }

  function makeTexture(options) {
    const {
      width,
      height,
      layers = 1,
      mips = mipCount(width, height),
      format = "rgba16float",
      usage = 15,
      offset = 0,
    } = options;
    if (mips > mipCount(width, height)) {
      throw new Error("fake GPU: more mip levels than the size allows");
    }
    const mipData = [];
    for (let m = 0; m < mips; m++) {
      const mw = Math.max(1, width >> m);
      const mh = Math.max(1, height >> m);
      mipData.push(
        Array.from({ length: layers }, (_, layer) => {
          const data = new Float32Array(mw * mh * 4);
          for (let y = 0; y < mh; y++) {
            for (let x = 0; x < mw; x++) {
              for (let c = 0; c < 4; c++) {
                // Mip 0 carries the pattern; deeper mips carry values no
                // base-level read can produce, so a wrong mip shows.
                data[(y * mw + x) * 4 + c] =
                  m === 0
                    ? fieldValue(layer + offset, x, y, c)
                    : 100 + m * 8 + layer;
              }
            }
          }
          return data;
        }),
      );
    }
    const texture = {
      width,
      height,
      depthOrArrayLayers: layers,
      mipLevelCount: mips,
      format,
      sampleCount: 1,
      dimension: "2d",
      usage,
      mipData,
      createView: (descriptor) => createView(texture, descriptor),
      destroy() {},
    };
    return texture;
  }

  function createBuffer(descriptor) {
    const buffer = {
      isBuffer: true,
      size: descriptor.size,
      usage: descriptor.usage,
      label: descriptor.label,
      valid: true,
      destroyed: false,
      mapState: "unmapped",
      droppedWrites: 0,
      ranges: [],
      destroy() {
        this.destroyed = true;
      },
      async mapAsync(mode) {
        if (
          mode !== MAP_MODE.READ ||
          !(this.usage & BUFFER_USAGE.MAP_READ) ||
          this.destroyed ||
          !this.valid ||
          this.mapState !== "unmapped"
        ) {
          throw Object.assign(new Error("mapAsync is not allowed here"), {
            name: "OperationError",
          });
        }
        this.mapState = "mapped";
      },
      getMappedRange() {
        assert.equal(this.mapState, "mapped", "getMappedRange needs a map");
        const copy = this.floats.buffer.slice(0);
        this.ranges.push(copy);
        return copy;
      },
      unmap() {
        // WebGPU spec, unmap: every ArrayBuffer handed out is detached.
        for (const range of this.ranges) {
          structuredClone(range, { transfer: [range] });
        }
        this.ranges = [];
        this.mapState = "unmapped";
      },
    };
    const problems = [];
    if (descriptor.size % 4 !== 0) {
      problems.push("size is not a multiple of 4");
    }
    if (
      descriptor.usage & BUFFER_USAGE.MAP_READ &&
      descriptor.usage & ~(BUFFER_USAGE.MAP_READ | BUFFER_USAGE.COPY_DST)
    ) {
      problems.push("MAP_READ combines only with COPY_DST");
    }
    if (problems.length > 0) {
      buffer.valid = false;
      raise(`Invalid buffer: ${problems.join("; ")}`);
    }
    buffer.floats = new Float32Array(Math.ceil(descriptor.size / 4));
    log.buffers.push(buffer);
    return buffer;
  }

  function createBindGroup(descriptor) {
    const { layout, entries } = descriptor;
    const problems = [];
    const resources = new Map();
    for (const want of layout.entries) {
      const found = entries.filter((e) => e.binding === want.binding);
      if (found.length !== 1) {
        problems.push(
          `binding ${want.binding} is supplied ${found.length} times`,
        );
        continue;
      }
      const { resource } = found[0];
      resources.set(want.binding, resource);
      if (want.kind === "texture") {
        if (!resource?.isView) {
          problems.push(`binding ${want.binding} needs a texture view`);
        } else if (!resource.valid) {
          problems.push(`binding ${want.binding} is an invalid texture view`);
        } else if (resource.dimension !== want.viewDimension) {
          // Dawn's wording for the error the browser reports.
          problems.push(
            `Dimension (${DAWN_DIMENSION[resource.dimension]}) of [TextureView] ` +
              `doesn't match the expected dimension (${DAWN_DIMENSION[want.viewDimension]}).`,
          );
        } else if (!(resource.texture.usage & TEXTURE_USAGE.TEXTURE_BINDING)) {
          problems.push("the texture lacks TEXTURE_BINDING usage");
        }
      } else {
        const buffer = resource?.buffer;
        if (!buffer?.isBuffer || !buffer.valid || buffer.destroyed) {
          problems.push(`binding ${want.binding} needs a live buffer`);
        } else if (!(buffer.usage & BUFFER_USAGE.STORAGE)) {
          problems.push("the buffer lacks STORAGE usage");
        }
      }
    }
    for (const given of entries) {
      if (!layout.entries.some((e) => e.binding === given.binding)) {
        problems.push(`binding ${given.binding} is not in the layout`);
      }
    }
    const group = { isBindGroup: true, layout, resources, valid: true };
    if (problems.length > 0) {
      group.valid = false;
      raise(`Invalid BindGroup: ${problems.join("; ")}`);
    }
    log.bindGroups.push(group);
    return group;
  }

  function createCommandEncoder() {
    const commands = [];
    const problems = [];
    let passOpen = false;
    return {
      beginComputePass() {
        passOpen = true;
        const state = { pipeline: null, groups: [] };
        return {
          setPipeline(pipeline) {
            state.pipeline = pipeline;
          },
          setBindGroup(index, group) {
            state.groups[index] = group;
          },
          dispatchWorkgroups(x, y = 1, z = 1) {
            log.dispatches.push([x, y, z]);
            if (!state.pipeline) {
              problems.push("dispatch without a pipeline");
              return;
            }
            for (const [index, layout] of state.pipeline.layouts) {
              const group = state.groups[index];
              if (!group || !group.valid || group.layout !== layout) {
                problems.push(`bind group ${index} is missing or invalid`);
              }
            }
            if ([x, y, z].some((n) => !(n >= 0 && n <= 65535))) {
              problems.push("workgroup count out of range");
            }
            commands.push({
              kind: "dispatch",
              pipeline: state.pipeline,
              groups: [...state.groups],
              size: [x, y, z],
            });
          },
          end() {
            passOpen = false;
          },
        };
      },
      copyBufferToBuffer(source, sourceOffset, target, targetOffset, size) {
        if (!(source.usage & BUFFER_USAGE.COPY_SRC)) {
          problems.push("copy source lacks COPY_SRC");
        }
        if (!(target.usage & BUFFER_USAGE.COPY_DST)) {
          problems.push("copy target lacks COPY_DST");
        }
        if (
          size % 4 !== 0 ||
          sourceOffset + size > source.size ||
          targetOffset + size > target.size
        ) {
          problems.push("copy range is invalid");
        }
        commands.push({
          kind: "copy",
          source,
          sourceOffset,
          target,
          targetOffset,
          size,
        });
      },
      finish() {
        if (passOpen) {
          problems.push("a compute pass is still open");
        }
        for (const message of problems) {
          raise(`Invalid CommandEncoder: ${message}`);
        }
        return {
          isCommandBuffer: true,
          valid: problems.length === 0,
          commands,
        };
      },
    };
  }

  function execute(command) {
    if (command.kind === "copy") {
      const bytes = new Uint8Array(
        command.source.floats.buffer,
        command.sourceOffset,
        command.size,
      );
      new Uint8Array(command.target.floats.buffer).set(
        bytes,
        command.targetOffset,
      );
      return;
    }
    const { shader } = command.pipeline;
    const [sx, sy, sz] = shader.workgroupSize;
    const [wx, wy, wz] = command.size;
    const resources = {};
    for (const binding of shader.bindings) {
      const resource = command.groups[binding.group].resources.get(
        binding.binding,
      );
      resources[binding.name] =
        binding.kind === "texture"
          ? {
              view: resource,
              texture: resource.texture,
              declared: binding.viewDimension,
            }
          : { buffer: resource.buffer };
    }
    // Bounded: workgroup counts are at most 65535 each and the specs keep
    // them to a handful.
    for (let gz = 0; gz < wz; gz++) {
      for (let gy = 0; gy < wy; gy++) {
        for (let gx = 0; gx < wx; gx++) {
          for (let lz = 0; lz < sz; lz++) {
            for (let ly = 0; ly < sy; ly++) {
              for (let lx = 0; lx < sx; lx++) {
                const env = {
                  vars: {
                    [shader.idName]: [gx * sx + lx, gy * sy + ly, gz * sz + lz],
                  },
                  resources,
                };
                for (const statement of shader.statements) {
                  if (statement(env) === true) {
                    break;
                  }
                }
              }
            }
          }
        }
      }
    }
  }

  const device = {
    limits: { maxComputeWorkgroupsPerDimension: 65535 },
    pushErrorScope(filter) {
      log.scopes.push(filter);
      stack.push({ filter, errors: [] });
    },
    async popErrorScope() {
      log.pops++;
      const scope = stack.pop();
      if (!scope) {
        throw Object.assign(new Error("no error scope to pop"), {
          name: "OperationError",
        });
      }
      return scope.errors[0] ?? null;
    },
    createShaderModule(descriptor) {
      log.modules.push(descriptor);
      return { code: descriptor.code, shader: parseShader(descriptor.code) };
    },
    createComputePipeline(descriptor) {
      log.pipelines.push(descriptor);
      assert.equal(descriptor.layout, "auto", "fake GPU: only layout auto");
      const { shader } = descriptor.compute.module;
      const layouts = new Map();
      for (const binding of shader.bindings) {
        if (!layouts.has(binding.group)) {
          layouts.set(binding.group, { entries: [] });
        }
        layouts.get(binding.group).entries.push(binding);
      }
      return {
        shader,
        layouts,
        getBindGroupLayout(index) {
          assert.ok(layouts.has(index), `no bind group layout ${index}`);
          return layouts.get(index);
        },
      };
    },
    createBuffer,
    createBindGroup,
    createCommandEncoder,
    queue: {
      submit(commandBuffers) {
        log.submits++;
        for (const commandBuffer of commandBuffers) {
          if (!commandBuffer.valid) {
            raise("Invalid CommandBuffer: it is not submitted");
            continue;
          }
          const dead = commandBuffer.commands.some((c) =>
            [c.source, c.target, ...(c.groups ?? [])].some(
              (r) => r?.destroyed === true,
            ),
          );
          if (dead) {
            raise("Invalid CommandBuffer: it uses a destroyed buffer");
            continue;
          }
          commandBuffer.commands.forEach(execute);
        }
      },
    },
  };
  return { device, log, makeTexture };
}

// =============================================================================
// Test data.
// =============================================================================

// Quarter-step values (exact in f16 and f32); the layer factor makes each
// layer's height variance differ, and mip 0 values never collide with the
// 100+ values of the deeper mips.
function fieldValue(layer, x, y, channel) {
  return (
    ((((x * 3 + y * 5 + channel * 11 + layer * 7) % 19) - 9) * (layer + 1)) / 4
  );
}

function layerData(texture, layer) {
  return texture.mipData[0][layer];
}

function sha256Of(parts) {
  const hash = createHash("sha256");
  for (const part of parts) {
    hash.update(Buffer.from(part.buffer, part.byteOffset, part.byteLength));
  }
  return hash.digest("hex");
}

function populationStats(values) {
  const mean = values.reduce((sum, v) => sum + v, 0) / values.length;
  const variance =
    values.reduce((sum, v) => sum + (v - mean) * (v - mean), 0) / values.length;
  return { mean, variance };
}

// Everything the record must say about a texture, derived from its data here.
function expectedField(texture) {
  const layers = Array.from({ length: texture.depthOrArrayLayers }, (_, k) =>
    layerData(texture, k),
  );
  const stats = layers.map((data, layer) => {
    const heights = [];
    for (let i = 1; i < data.length; i += 4) {
      heights.push(data[i]);
    }
    const { mean, variance } = populationStats(heights);
    return {
      layer,
      min: Math.min(...data),
      max: Math.max(...data),
      mean: data.reduce((sum, v) => sum + v, 0) / data.length,
      nonZero: data.filter((v) => v !== 0).length,
      y: {
        mean,
        variance,
        min: Math.min(...heights),
        max: Math.max(...heights),
      },
    };
  });
  return {
    layerHashes: layers.map((data) => sha256Of([data])),
    hash: sha256Of(layers),
    stats,
    perLayer: stats.map((s) => 4 * Math.sqrt(s.y.variance)),
    combined: 4 * Math.sqrt(stats.reduce((sum, s) => sum + s.y.variance, 0)),
  };
}

function near(actual, expected, label) {
  assert.ok(
    Math.abs(actual - expected) <= 1e-9 * Math.max(1, Math.abs(expected)),
    `${label}: ${actual} is not ${expected}`,
  );
}

// -----------------------------------------------------------------------------
// The page world: a viewer whose ocean primitive carries a cache.
// -----------------------------------------------------------------------------

function makeWorld(options = {}) {
  const {
    width = 16,
    height = 16,
    layers = 3,
    mips,
    tip = true,
    kernel = "stockham",
    frameNumber = 5,
    simulationSeconds = 12.5,
    timeSpeed,
    hasValidBake = true,
    lastDispatchedTime,
    lastDispatchedKernel,
    cascadeLengths,
    patchLength,
    foam = false,
    activeFoamIndex = 0,
    texturesOverride,
  } = options;
  const gpu = makeDevice();
  const texture = gpu.makeTexture({ width, height, layers, mips });
  const cache = {
    initialized: true,
    frameNumber,
    simulationSeconds,
    computePipelinesReady: true,
    displacementTexture: texture,
  };
  if (tip) {
    cache.hasValidBake = hasValidBake;
    cache.lastDispatchedTime =
      lastDispatchedTime ?? simulationSeconds * (timeSpeed ?? 1);
    // WebGPUOceanComputeChain.ts:90, set at WebGPUOceanRenderer.ts:760: the
    // kernel the last dispatch ran, the one the primitive selects unless a
    // case says otherwise.
    cache.lastDispatchedKernel =
      lastDispatchedKernel ?? (kernel === "pingpong" ? "pingpong" : "stockham");
  }
  let foamTextures = null;
  if (foam) {
    foamTextures = [
      gpu.makeTexture({ width, height, layers, offset: 40 }),
      gpu.makeTexture({ width, height, layers, offset: 80 }),
    ];
    cache.foamHistory = foamTextures;
    cache.activeFoamIndex = activeFoamIndex;
  }
  texturesOverride?.(cache, gpu);
  const primitive = { ifftKernel: kernel, _webgpuCache: cache };
  if (timeSpeed !== undefined) {
    primitive._timeSpeed = timeSpeed;
  }
  if (cascadeLengths !== undefined) {
    primitive._cascadeLengths = cascadeLengths;
  }
  if (patchLength !== undefined) {
    primitive._patchLength = patchLength;
  }
  const renders = [];
  const viewer = {
    clock: { currentTime: { iso: "2026-06-21T00:00:00Z" } },
    scene: {
      context: { isWebGPU: true, device: gpu.device },
      globe: { water: { ocean: { enabled: true, primitive } } },
      render(time) {
        renders.push(time);
      },
    },
  };
  return {
    viewer,
    gpu,
    log: gpu.log,
    texture,
    cache,
    primitive,
    renders,
    foamTextures,
  };
}

function install(world) {
  globalThis.viewer = world.viewer;
  globalThis.GPUBufferUsage = BUFFER_USAGE;
  globalThis.GPUTextureUsage = TEXTURE_USAGE;
  globalThis.GPUMapMode = MAP_MODE;
  globalThis.requestAnimationFrame = (callback) => setImmediate(callback);
}

test.afterEach(() => {
  delete globalThis.viewer;
  delete globalThis.GPUBufferUsage;
  delete globalThis.GPUTextureUsage;
  delete globalThis.GPUMapMode;
  delete globalThis.requestAnimationFrame;
});

async function readWorld(
  options,
  args = { frames: 2 },
  read = pageReadOceanDisplacement,
) {
  const world = makeWorld(options);
  install(world);
  const record = await read(args);
  return { world, record };
}

// =============================================================================
// The fake's own self-checks: it must be strict, or nothing below means much.
// =============================================================================

// Hand-written readback-shaped shaders (the forms the fake supports).
const SHADER_2D = `
@group(0) @binding(0) var src: texture_2d<f32>;
@group(0) @binding(1) var<storage, read_write> dst: array<vec4<f32>>;
@compute @workgroup_size(8, 8, 1)
fn main(@builtin(global_invocation_id) id: vec3<u32>) {
  let dims = textureDimensions(src);
  if (id.x >= dims.x || id.y >= dims.y) { return; }
  dst[id.y * dims.x + id.x] = textureLoad(src, vec2<i32>(id.xy), 0);
}`;
const SHADER_ARRAY = `
@group(0) @binding(0) var src: texture_2d_array<f32>;
@group(0) @binding(1) var<storage, read_write> dst: array<vec4<f32>>;
@compute @workgroup_size(8, 8, 1)
fn main(@builtin(global_invocation_id) id: vec3<u32>) {
  let dims = textureDimensions(src);
  let layers = textureNumLayers(src);
  if (id.x >= dims.x || id.y >= dims.y || id.z >= layers) { return; }
  dst[(id.z * dims.y + id.y) * dims.x + id.x] = textureLoad(src, vec2<i32>(id.xy), i32(id.z), 0);
}`;

// Run a copy shader the way the readback does and return the storage floats
// (all zeros when the command buffer was invalid) plus the captured error.
async function runShader(gpu, { code, view, dispatch, floatCount }) {
  const { device } = gpu;
  device.pushErrorScope("validation");
  const module = device.createShaderModule({ code });
  const pipeline = device.createComputePipeline({
    layout: "auto",
    compute: { module, entryPoint: "main" },
  });
  const storage = device.createBuffer({
    size: floatCount * 4,
    usage: BUFFER_USAGE.STORAGE | BUFFER_USAGE.COPY_SRC,
  });
  const mapped = device.createBuffer({
    size: floatCount * 4,
    usage: BUFFER_USAGE.MAP_READ | BUFFER_USAGE.COPY_DST,
  });
  const group = device.createBindGroup({
    layout: pipeline.getBindGroupLayout(0),
    entries: [
      { binding: 0, resource: view },
      { binding: 1, resource: { buffer: storage } },
    ],
  });
  const encoder = device.createCommandEncoder();
  const pass = encoder.beginComputePass();
  pass.setPipeline(pipeline);
  pass.setBindGroup(0, group);
  pass.dispatchWorkgroups(...dispatch);
  pass.end();
  encoder.copyBufferToBuffer(storage, 0, mapped, 0, floatCount * 4);
  device.queue.submit([encoder.finish()]);
  const error = await device.popErrorScope();
  await mapped.mapAsync(MAP_MODE.READ);
  const floats = new Float32Array(mapped.getMappedRange().slice(0));
  mapped.unmap();
  return { floats, error, storage };
}

test("fake: a default view follows the texture's layer count; a descriptor selects a validated sub-range", () => {
  const gpu = makeDevice();
  // WebGPU spec, "resolving GPUTextureViewDescriptor defaults".
  const one = gpu.makeTexture({ width: 16, height: 16, layers: 1 });
  const three = gpu.makeTexture({ width: 16, height: 16, layers: 3 });
  assert.equal(one.createView().dimension, "2d");
  assert.equal(three.createView().dimension, "2d-array");
  assert.equal(three.createView().arrayLayerCount, 3);
  assert.equal(three.createView().mipLevelCount, 5);
  const layer1 = three.createView({
    dimension: "2d",
    baseArrayLayer: 1,
    arrayLayerCount: 1,
    baseMipLevel: 2,
    mipLevelCount: 1,
  });
  assert.deepEqual(
    [layer1.dimension, layer1.baseArrayLayer, layer1.baseMipLevel],
    ["2d", 1, 2],
  );
  assert.equal(layer1.valid, true);
  assert.deepEqual(gpu.log.uncaptured, []);
  for (const bad of [
    { baseArrayLayer: 3, arrayLayerCount: 1 },
    { dimension: "2d", arrayLayerCount: 2 },
    { baseMipLevel: 4, mipLevelCount: 2 },
    { dimension: "2d-array", arrayLayerCount: 0 },
  ]) {
    assert.equal(three.createView(bad).valid, false, JSON.stringify(bad));
  }
  assert.equal(gpu.log.uncaptured.length, 4, "outside a scope: uncaptured");
});

test("fake: a 2D-typed binding given a 2d-array view is a validation error and the buffer stays unwritten (a 2D read of a layered texture)", async () => {
  const gpu = makeDevice();
  const texture = gpu.makeTexture({ width: 16, height: 16, layers: 3 });
  const { floats, error, storage } = await runShader(gpu, {
    code: SHADER_2D,
    view: texture.createView(),
    dispatch: [2, 2, 1],
    floatCount: 16 * 16 * 4,
  });
  assert.match(
    error?.message ?? "",
    /Dimension \(e2DArray\) of \[TextureView\] doesn't match the expected dimension \(e2D\)/,
  );
  assert.ok(
    floats.every((v) => v === 0),
    "invalid command buffer: nothing written",
  );
  assert.ok(storage.floats.every((v) => v === 0));
  assert.deepEqual(gpu.log.uncaptured, []);
});

test("fake: the matching array binding writes every layer; a z-less dispatch writes only layer 0", async () => {
  const gpu = makeDevice();
  const texture = gpu.makeTexture({ width: 20, height: 12, layers: 3 });
  const floatCount = 20 * 12 * 3 * 4;
  const full = await runShader(gpu, {
    code: SHADER_ARRAY,
    view: texture.createView(),
    dispatch: [3, 2, 3],
    floatCount,
  });
  assert.equal(full.error, null);
  assert.deepEqual(
    Array.from(full.floats),
    [0, 1, 2].flatMap((k) => Array.from(layerData(texture, k))),
  );
  const flat = await runShader(gpu, {
    code: SHADER_ARRAY,
    view: texture.createView(),
    dispatch: [3, 2],
    floatCount,
  });
  assert.deepEqual(
    Array.from(flat.floats.subarray(0, 20 * 12 * 4)),
    Array.from(layerData(texture, 0)),
  );
  assert.ok(flat.floats.subarray(20 * 12 * 4).every((v) => v === 0));
  // A dispatch short of the grid leaves the rest unwritten.
  const short = await runShader(gpu, {
    code: SHADER_ARRAY,
    view: texture.createView(),
    dispatch: [2, 2, 3],
    floatCount,
  });
  assert.notDeepEqual(Array.from(short.floats), Array.from(full.floats));
});

test("fake: the 2D shader reads the view's base mip and layer, and an unwritten tail stays zero", async () => {
  const gpu = makeDevice();
  const texture = gpu.makeTexture({ width: 16, height: 16, layers: 3 });
  const view = texture.createView({
    dimension: "2d",
    baseArrayLayer: 2,
    arrayLayerCount: 1,
    baseMipLevel: 1,
    mipLevelCount: 1,
  });
  const run = await runShader(gpu, {
    code: SHADER_2D,
    view,
    dispatch: [1, 1, 1],
    floatCount: 8 * 8 * 4,
  });
  assert.equal(run.error, null);
  assert.ok(
    run.floats.every((v) => v === 100 + 8 + 2),
    "mip 1, layer 2",
  );
});

test("fake: a shader outside the supported subset throws loudly instead of being guessed", () => {
  const gpu = makeDevice();
  assert.throws(
    () =>
      gpu.device.createShaderModule({
        code: SHADER_2D.replace("id.y * dims.x + id.x", "id.x * dims.y + id.y"),
      }),
    /unsupported index form/,
  );
});

test("fake: a mapped range is detached by unmap", async () => {
  const gpu = makeDevice();
  const buffer = gpu.device.createBuffer({
    size: 16,
    usage: BUFFER_USAGE.MAP_READ | BUFFER_USAGE.COPY_DST,
  });
  await buffer.mapAsync(MAP_MODE.READ);
  const range = buffer.getMappedRange();
  assert.equal(range.byteLength, 16);
  buffer.unmap();
  assert.equal(range.byteLength, 0);
});

// =============================================================================
// The readback over a TIP-shaped array field and a MAIN-shaped single layer.
// =============================================================================

// What a record of a texture must say, asserted field by field.
function assertFieldRecord(record, texture, world) {
  const want = expectedField(texture);
  const layers = texture.depthOrArrayLayers;
  assert.equal(record.available, true, record.reason);
  assert.equal(record.layers, layers);
  assert.equal(record.viewDimension, layers > 1 ? "2d-array" : "2d");
  assert.equal(record.format, "rgba16float");
  assert.equal(record.width, texture.width);
  assert.equal(record.height, texture.height);
  assert.equal(record.sampleCount, 1);
  assert.deepEqual(record.layerHashes, want.layerHashes);
  assert.equal(new Set(want.layerHashes).size, layers, "layers differ");
  assert.equal(record.hash, want.hash);
  assert.equal(record.layerStats.length, layers);
  want.stats.forEach((expected, k) => {
    const got = record.layerStats[k];
    assert.equal(got.layer, k);
    assert.equal(got.min, expected.min, `layer ${k} min`);
    assert.equal(got.max, expected.max, `layer ${k} max`);
    near(got.mean, expected.mean, `layer ${k} mean`);
    assert.equal(got.nonZero, expected.nonZero, `layer ${k} nonZero`);
    assert.equal(got.nonFinite, 0);
    near(got.y.mean, expected.y.mean, `layer ${k} y.mean`);
    near(got.y.variance, expected.y.variance, `layer ${k} y.variance`);
    assert.equal(got.y.min, expected.y.min);
    assert.equal(got.y.max, expected.y.max);
  });
  assert.equal(record.hs.perLayer.length, layers);
  want.perLayer.forEach((expected, k) =>
    near(record.hs.perLayer[k], expected, `hs.perLayer[${k}]`),
  );
  near(record.hs.combined, want.combined, "hs.combined");
  if (world) {
    // A clean run: one error scope, popped; nothing uncaptured; the buffers
    // the readback made are destroyed; the record serialises.
    assert.deepEqual(world.log.uncaptured, []);
    assert.equal(world.log.pops, world.log.scopes.length);
    assert.ok(world.log.scopes.length >= 1);
    assert.ok(world.log.buffers.length >= 2);
    assert.ok(world.log.buffers.every((b) => b.destroyed));
    assert.equal(record.values, undefined);
    assert.doesNotThrow(() => JSON.stringify(record));
  }
}

test("readback: a 3-layer array field reads every layer, hashed and measured per layer", async () => {
  const { world, record } = await readWorld({});
  assert.equal(world.texture.depthOrArrayLayers, 3);
  assert.equal(world.texture.mipLevelCount, 5);
  assertFieldRecord(record, world.texture, world);
  assert.equal(record.kernel, "stockham");
  assert.equal(record.frameNumber, 5);
  assert.equal(record.simulationSeconds, 12.5);
  assert.equal(record.computePipelinesReady, true);
  assert.equal(world.renders.length, 2);
  // The three layers are three different fields: the hash is not layer 0's.
  assert.notEqual(record.hash, record.layerHashes[0]);
  assert.notEqual(record.hs.perLayer[0], record.hs.perLayer[2]);
  near(
    record.hs.combined,
    4 * Math.sqrt(record.layerStats.reduce((s, l) => s + l.y.variance, 0)),
    "combined from the record's own variances",
  );
});

test("readback: a field that is not a multiple of the workgroup and a 2-layer field read whole", async () => {
  for (const options of [
    { width: 20, height: 12, layers: 3 },
    { width: 16, height: 16, layers: 2 },
    { width: 9, height: 17, layers: 4, mips: 1 },
  ]) {
    const { world, record } = await readWorld(options);
    assertFieldRecord(record, world.texture, world);
    assert.equal(record.layers, options.layers);
  }
});

test("readback: a single-layer field is a 2d read whose hash is the plain sha-256 of the field", async () => {
  const { world, record } = await readWorld({ tip: false, layers: 1 });
  assert.equal(world.texture.depthOrArrayLayers, 1);
  assertFieldRecord(record, world.texture, world);
  const data = layerData(world.texture, 0);
  assert.equal(record.viewDimension, "2d");
  assert.equal(record.layers, 1);
  assert.equal(record.hash, sha256Of([data]));
  assert.equal(record.hash, record.layerHashes[0]);
  assert.equal(record.hs.perLayer.length, 1);
  near(record.hs.combined, record.hs.perLayer[0], "one layer: combined");
  // The fields the single-layer record always carried.
  assert.equal(record.min, Math.min(...data));
  assert.equal(record.max, Math.max(...data));
  near(record.mean, data.reduce((s, v) => s + v, 0) / data.length, "mean");
  assert.equal(record.nonFinite, 0);
  assert.equal(record.nonZero, data.filter((v) => v !== 0).length);
});

test("readback: includeValues returns the raw field, every layer in order", async () => {
  const { world, record } = await readWorld(
    {},
    { frames: 0, includeValues: true },
  );
  assert.equal(record.available, true, record.reason);
  assert.equal(world.renders.length, 0);
  assert.deepEqual(
    record.values,
    [0, 1, 2].flatMap((k) => Array.from(layerData(world.texture, k))),
  );
});

test("readback: a non-finite value is counted in its own layer and left out of that layer's statistics", async () => {
  const world = makeWorld({});
  // Channel 0 of pixel 1 in layer 1, so the height statistics stay defined.
  world.texture.mipData[0][1][4] = NaN;
  install(world);
  const record = await pageReadOceanDisplacement({ frames: 1 });
  assert.equal(record.available, true, record.reason);
  assert.deepEqual(
    record.layerStats.map((l) => l.nonFinite),
    [0, 1, 0],
  );
  assert.ok(Number.isFinite(record.layerStats[1].mean));
  assert.equal(record.layerHashes[1], sha256Of([layerData(world.texture, 1)]));
  assert.equal(record.hash, expectedField(world.texture).hash);
});

// =============================================================================
// chainRan
// =============================================================================

// Rule copied: TIP WebGPUOceanRenderer.ts:634-642 (`pausedSceneTime` compares
// `cache.simulationSeconds * timeSpeed` with `cache.lastDispatchedTime` to
// 1e-6, needs `cache.hasValidBake === true`, no dirty parameter, an unchanged
// kernel and a scene clock); the cache starts with hasValidBake false /
// lastDispatchedTime NaN (:336-337), a dispatch sets them and the kernel it
// ran (:758-760), and frameNumber advances on skipped frames too (:763). The
// kernel the renderer resolves from the primitive is "pingpong" only when the
// primitive says so exactly (WebGPUOceanComputeChain.ts:58-60).
const CHAIN_CASES = [
  { name: "a fresh bake at the wave time", options: {}, pass: true },
  { name: "time speed 2, matched", options: { timeSpeed: 2 }, pass: true },
  {
    name: "time speed 2, dispatched at the unscaled time",
    options: { timeSpeed: 2, lastDispatchedTime: 12.5 },
    pass: false,
  },
  {
    name: "no valid bake, frameNumber 50, NaN dispatch time",
    options: { hasValidBake: false, frameNumber: 50, lastDispatchedTime: NaN },
    pass: false,
  },
  {
    name: "no valid bake, frameNumber 50, a matching dispatch time",
    options: { hasValidBake: false, frameNumber: 50 },
    pass: false,
  },
  {
    name: "a valid bake with a stale dispatch time, frameNumber 50",
    options: { frameNumber: 50, lastDispatchedTime: 7 },
    pass: false,
  },
  {
    name: "within 1e-6 of the wave time",
    options: { lastDispatchedTime: 12.5 + 5e-7 },
    pass: true,
  },
  {
    name: "just outside 1e-6 of the wave time",
    options: { lastDispatchedTime: 12.5 + 2e-6, frameNumber: 50 },
    pass: false,
  },
  {
    name: "NaN dispatch time on a valid bake",
    options: { lastDispatchedTime: NaN, frameNumber: 50 },
    pass: false,
  },
  {
    name: "pingpong selected and dispatched",
    options: { kernel: "pingpong" },
    pass: true,
  },
  {
    name: "pingpong selected, the last dispatch ran stockham",
    options: {
      kernel: "pingpong",
      lastDispatchedKernel: "stockham",
      frameNumber: 50,
    },
    pass: false,
  },
  {
    name: "stockham selected, the last dispatch ran pingpong",
    options: { lastDispatchedKernel: "pingpong", frameNumber: 50 },
    pass: false,
  },
];

async function runChainCase(read, entry) {
  const { world, record } = await readWorld(entry.options, { frames: 1 }, read);
  assert.equal(record.available, entry.pass, `${entry.name}: ${record.reason}`);
  assert.equal(record.chainRan.rule, "dispatch", entry.name);
  assert.equal(record.chainRan.pass, entry.pass, entry.name);
  assert.equal(
    record.chainRan.hasValidBake,
    entry.options.hasValidBake ?? true,
    entry.name,
  );
  const speed = entry.options.timeSpeed ?? 1;
  near(record.chainRan.waveTime, 12.5 * speed, `${entry.name} waveTime`);
  if (entry.pass) {
    assert.equal(record.layers, 3);
  } else {
    assert.equal(typeof record.reason, "string");
    assert.ok(record.reason.length > 0, entry.name);
    assert.equal(record.hash, null, entry.name);
  }
  return world;
}

for (const entry of CHAIN_CASES) {
  test(`chainRan: dispatch rule - ${entry.name} reads ${entry.pass ? "available" : "unavailable"}`, async () => {
    await runChainCase(pageReadOceanDisplacement, entry);
  });
}

test("chainRan: a MAIN cache (no hasValidBake key) follows the frame rule", async () => {
  const ran = await readWorld({ tip: false, layers: 1, frameNumber: 5 });
  assert.equal(ran.record.available, true, ran.record.reason);
  assert.equal(ran.record.chainRan.rule, "frame");
  assert.equal(ran.record.chainRan.pass, true);
  assert.equal("hasValidBake" in ran.world.cache, false);
  const idle = await readWorld({ tip: false, layers: 1, frameNumber: 0 });
  assert.equal(idle.record.available, false);
  assert.equal(idle.record.chainRan.rule, "frame");
  assert.equal(idle.record.chainRan.pass, false);
});

// =============================================================================
// cascadeLengths
// =============================================================================

// Rule copied: TIP WebGPUOceanRenderer.ts:604-621. patchLength defaults to
// 250 (DEFAULT_CASCADE_LENGTHS[0]); cascade 0 is raw[0] when it is positive,
// except that a patch length other than 250 replaces a raw[0] of exactly 250;
// a missing or non-positive raw[0] gives the patch length; cascades 1 and 2
// are raw[1] / raw[2] when positive, else 42 / 7.
const CASCADE_CASES = [
  { raw: [250, 42, 7], patch: undefined, resolved: [250, 42, 7] },
  { raw: [300, 50, 9], patch: undefined, resolved: [300, 50, 9] },
  { raw: [250, 42, 7], patch: 400, resolved: [400, 42, 7] },
  { raw: [300, 50, 9], patch: 400, resolved: [300, 50, 9] },
  { raw: [0, 0, 0], patch: 400, resolved: [400, 42, 7] },
  { raw: [300], patch: undefined, resolved: [300, 42, 7] },
  { raw: [], patch: 400, resolved: [400, 42, 7] },
  { raw: [250, 42, 7], patch: 250, resolved: [250, 42, 7] },
];

test("cascadeLengths: a TIP primitive resolves by the renderer's rule", async () => {
  for (const entry of CASCADE_CASES) {
    const { record } = await readWorld(
      { cascadeLengths: entry.raw, patchLength: entry.patch },
      { frames: 1 },
    );
    const label = JSON.stringify(entry);
    assert.equal(record.available, true, record.reason);
    assert.deepEqual(record.cascadeLengths.resolved, entry.resolved, label);
    assert.deepEqual(record.cascadeLengths.raw, entry.raw, label);
    if (entry.patch !== undefined) {
      assert.equal(record.cascadeLengths.patchLength, entry.patch, label);
    }
    assert.equal(typeof record.cascadeLengths.rule, "string");
  }
});

test("cascadeLengths: a MAIN primitive (no _cascadeLengths) resolves to null and still reports its patch length", async () => {
  const { record } = await readWorld(
    { tip: false, layers: 1, patchLength: 300 },
    { frames: 1 },
  );
  assert.equal(record.available, true, record.reason);
  assert.equal(record.cascadeLengths.resolved, null);
  assert.equal(record.cascadeLengths.patchLength, 300);
  assert.equal(record.cascadeLengths.raw, null);
});

// =============================================================================
// field: "foam"
// =============================================================================

test("foam: the active foam texture is read, per layer, with no wave-height figure", async () => {
  for (const activeFoamIndex of [0, 1]) {
    const { world, record } = await readWorld(
      { foam: true, activeFoamIndex },
      { frames: 1, field: "foam" },
    );
    const texture = world.foamTextures[activeFoamIndex];
    const other = world.foamTextures[1 - activeFoamIndex];
    assert.equal(record.available, true, record.reason);
    assert.equal(record.layers, 3);
    assert.equal(record.viewDimension, "2d-array");
    assert.deepEqual(record.layerHashes, expectedField(texture).layerHashes);
    assert.equal(record.hash, expectedField(texture).hash);
    assert.notEqual(record.hash, expectedField(other).hash);
    assert.notEqual(record.hash, expectedField(world.texture).hash);
    assert.equal(record.hs, null);
    assert.equal(record.field, "foam");
  }
});

test("foam: a cache without foamHistory is unavailable (a MAIN tree), and the default field is still displacement", async () => {
  const main = await readWorld(
    { tip: false, layers: 1 },
    { frames: 1, field: "foam" },
  );
  assert.equal(main.record.available, false);
  assert.equal(typeof main.record.reason, "string");
  assert.ok(main.record.reason.length > 0);
  const plain = await readWorld(
    { foam: true, activeFoamIndex: 1 },
    { frames: 1 },
  );
  assert.equal(plain.record.hash, expectedField(plain.world.texture).hash);
  assert.notEqual(plain.record.field, "foam");
});

test("readOceanDisplacement: the field reaches the page only for foam; a bad field is a TypeError", async () => {
  const calls = [];
  const page = {
    evaluate: async (fn, arg) => {
      calls.push({ fn, arg });
      return { available: false };
    },
  };
  await readOceanDisplacement(page);
  await readOceanDisplacement(page, { field: "displacement", frames: 3 });
  await readOceanDisplacement(page, { field: "foam", frames: 2 });
  assert.ok(calls.every((c) => c.fn === pageReadOceanDisplacement));
  assert.deepEqual(calls[0].arg, { frames: 8, includeValues: false });
  assert.deepEqual(calls[1].arg, { frames: 3, includeValues: false });
  assert.deepEqual(calls[2].arg, {
    frames: 2,
    includeValues: false,
    field: "foam",
  });
  for (const field of ["bogus", "", "Foam", 3, null]) {
    let failure = null;
    try {
      await readOceanDisplacement(page, { field });
    } catch (error) {
      failure = error;
    }
    assert.ok(failure instanceof TypeError, `field ${String(field)}`);
  }
  assert.equal(calls.length, 3, "a bad field never reaches the page");
});

// =============================================================================
// Comparison and verdict across layer counts.
// =============================================================================

function leg(overrides = {}) {
  return {
    available: true,
    format: "rgba16float",
    width: 16,
    height: 16,
    layers: 3,
    layerHashes: ["a", "b", "c"],
    hash: "h",
    nonZero: 40,
    kernel: "stockham",
    simulationSeconds: 3,
    ...overrides,
  };
}

test("compare: records of different layer counts are not measured, and the reason names both", () => {
  for (const [a, b] of [
    [3, 7],
    [1, 3],
  ]) {
    const result = compareDisplacementReadbacks(
      leg({ layers: a }),
      leg({ layers: b, kernel: "pingpong" }),
    );
    assert.equal(result.measured, false, `${a} vs ${b}`);
    assert.equal(result.identical, false);
    assert.match(result.reason, new RegExp(`\\b${a}\\b`));
    assert.match(result.reason, new RegExp(`\\b${b}\\b`));
  }
});

test("compare: equal layer counts carry layersIdentical per layer", () => {
  const same = compareDisplacementReadbacks(leg(), leg({ kernel: "pingpong" }));
  assert.equal(same.measured, true, same.reason);
  assert.equal(same.identical, true);
  assert.deepEqual(same.layersIdentical, [true, true, true]);
  const middle = compareDisplacementReadbacks(
    leg(),
    leg({
      kernel: "pingpong",
      hash: "other",
      layerHashes: ["a", "x", "c"],
    }),
  );
  assert.equal(middle.measured, true);
  assert.equal(middle.identical, false);
  assert.deepEqual(middle.layersIdentical, [true, false, true]);
  const single = compareDisplacementReadbacks(
    leg({ layers: 1, layerHashes: ["h"] }),
    leg({ layers: 1, layerHashes: ["h"], kernel: "pingpong" }),
  );
  assert.deepEqual(single.layersIdentical, [true]);
});

test("verdict: a pair that is not measured carries a top-level reason and is notRun", () => {
  const layered = kernelIdentityVerdict(
    "cell-x",
    leg({ layers: 3 }),
    leg({ layers: 1, kernel: "pingpong" }),
  );
  assert.equal(layered.pass, false);
  assert.equal(layered.notRun, true);
  assert.equal(typeof layered.reason, "string");
  assert.ok(layered.reason.length > 0);
  assert.equal(layered.reason, layered.comparison.reason);
  const unavailable = kernelIdentityVerdict("cell-x", leg(), {
    available: false,
    reason: "no ocean primitive exists",
    kernel: "pingpong",
  });
  assert.equal(unavailable.notRun, true);
  assert.match(unavailable.reason, /no ocean primitive exists/);
  const oneKernel = kernelIdentityVerdict("cell-x", leg(), leg());
  assert.equal(oneKernel.notRun, true);
  assert.equal(typeof oneKernel.reason, "string");
  const pass = kernelIdentityVerdict(
    "cell-x",
    leg(),
    leg({ kernel: "pingpong" }),
  );
  assert.equal(pass.pass, true);
  assert.equal("notRun" in pass, false);
  const fail = kernelIdentityVerdict(
    "cell-x",
    leg(),
    leg({ kernel: "pingpong", hash: "z", layerHashes: ["a", "b", "z"] }),
  );
  assert.equal(fail.pass, false);
  assert.equal("notRun" in fail, false);
  assert.deepEqual(fail.comparison.layersIdentical, [true, true, false]);
});

// =============================================================================
// Inertness mutants.
// =============================================================================

// The three clauses that choose the array path; together they are the
// single-layer read applied to every texture.
const ARRAY_CODE = "const code = layers > 1 ? codeArray : code2d;";
const ARRAY_VIEW =
  "            layers > 1\n              ? texture.createView({";
const ARRAY_DISPATCH = "    if (layers > 1) {\n      pass.dispatchWorkgroups(";
const FORCE_SINGLE_LAYER = [
  [ARRAY_CODE, "const code = code2d;"],
  [ARRAY_VIEW, "            false\n              ? texture.createView({"],
  [ARRAY_DISPATCH, "    if (false) {\n      pass.dispatchWorkgroups("],
];

test("negative control: the single-layer read forced onto the array texture reads unavailable with the view-dimension error, and still reads a real single layer", async () => {
  const mutated = await importMutated(MODULE, FORCE_SINGLE_LAYER);
  const tip = await readWorld(
    {},
    { frames: 1 },
    mutated.pageReadOceanDisplacement,
  );
  assert.equal(tip.record.available, false);
  assert.match(
    tip.record.reason,
    /GPU validation error during the readback: .*Dimension \(e2DArray\) of \[TextureView\] doesn't match the expected dimension \(e2D\)/,
  );
  assert.equal(tip.record.hash, null);
  assert.deepEqual(tip.world.log.uncaptured, []);
  assert.ok(
    tip.world.log.buffers.every((b) => b.floats.every((v) => v === 0)),
    "the invalid command buffer wrote nothing",
  );
  // The same mutant on a one-layer texture is the previous behaviour: the
  // fake rejects only the mismatch, not every read.
  const main = await readWorld(
    { tip: false, layers: 1 },
    { frames: 1 },
    mutated.pageReadOceanDisplacement,
  );
  assertFieldRecord(main.record, main.world.texture, main.world);
  // And the real module reads the array texture.
  const real = await readWorld({}, { frames: 1 });
  assertFieldRecord(real.record, real.world.texture, real.world);
});

async function checkTip(read) {
  const { world, record } = await readWorld({}, { frames: 2 }, read);
  assertFieldRecord(record, world.texture, world);
}

const chainCheck = (name) => (read) =>
  runChainCase(
    read,
    CHAIN_CASES.find((c) => c.name === name),
  );

async function checkFrameRule(read) {
  const idle = await readWorld(
    { tip: false, layers: 1, frameNumber: 0 },
    { frames: 1 },
    read,
  );
  assert.equal(idle.record.available, false);
  assert.equal(idle.record.chainRan.pass, false);
}

const cascadeCheck = (index) => async (read) => {
  const entry = CASCADE_CASES[index];
  const { record } = await readWorld(
    { cascadeLengths: entry.raw, patchLength: entry.patch },
    { frames: 1 },
    read,
  );
  assert.deepEqual(record.cascadeLengths.resolved, entry.resolved);
};

async function checkFoamIndex(read) {
  const { world, record } = await readWorld(
    { foam: true, activeFoamIndex: 1 },
    { frames: 1, field: "foam" },
    read,
  );
  assert.equal(record.hash, expectedField(world.foamTextures[1]).hash);
  assert.equal(record.hs, null);
}

async function checkFoamMissing(read) {
  let record;
  try {
    ({ record } = await readWorld(
      { tip: false, layers: 1 },
      { frames: 1, field: "foam" },
      read,
    ));
  } catch (error) {
    // The page function must answer, never throw.
    assert.fail(`the page function threw: ${error.message}`);
  }
  assert.equal(record.available, false);
}

function checkCompare(compare) {
  const mismatch = compare(leg({ layers: 3 }), leg({ layers: 7 }));
  assert.equal(mismatch.measured, false);
  const same = compare(leg(), leg({ kernel: "pingpong" }));
  assert.deepEqual(same.layersIdentical, [true, true, true]);
}

function checkVerdictReason(verdict) {
  const result = verdict(
    "cell-x",
    leg({ layers: 3 }),
    leg({ layers: 1, kernel: "pingpong" }),
  );
  assert.equal(result.notRun, true);
  assert.equal(typeof result.reason, "string");
}

const DISPATCH_RULE = 'const dispatchRule = "hasValidBake" in cache;';
const DISPATCH_RULE_OFF =
  'const dispatchRule = false && "hasValidBake" in cache;';
const STALE = "a valid bake with a stale dispatch time, frameNumber 50";
const NO_BAKE = "no valid bake, frameNumber 50, a matching dispatch time";
const TIME_COMPARE = "Math.abs(cache.lastDispatchedTime - waveTime) > 1e-6";

const MUTANTS = [
  ["array shader never chosen", ARRAY_CODE, "const code = code2d;", checkTip],
  // Not listed: making the explicit array view a default createView(). A
  // default view of a layered texture is the same "2d-array" view over every
  // layer, so that mutant is equivalent and reads identically.
  [
    "the array view limited to one layer",
    "arrayLayerCount: layers,",
    "arrayLayerCount: 1,",
    checkTip,
  ],
  [
    "the array view on mip 1",
    'dimension: "2d-array",\n                  baseMipLevel: 0,',
    'dimension: "2d-array",\n                  baseMipLevel: 1,',
    checkTip,
  ],
  [
    "array dispatch never taken (2D dispatch on the array shader)",
    ARRAY_DISPATCH,
    "    if (false) {\n      pass.dispatchWorkgroups(",
    checkTip,
  ],
  [
    "dispatch without z on the array path",
    "        Math.ceil(height / 8),\n        layers,\n",
    "        Math.ceil(height / 8),\n        1,\n",
    checkTip,
  ],
  [
    "every layer hashed from layer 0",
    "floats.subarray(layer * layerFloats, (layer + 1) * layerFloats),",
    "floats.subarray(0, layerFloats),",
    checkTip,
  ],
  [
    "the dispatch rule never chosen (stale bake)",
    DISPATCH_RULE,
    DISPATCH_RULE_OFF,
    chainCheck(STALE),
  ],
  [
    "the dispatch rule never chosen (no valid bake)",
    DISPATCH_RULE,
    DISPATCH_RULE_OFF,
    chainCheck(NO_BAKE),
  ],
  [
    "hasValidBake never required",
    "if (cache.hasValidBake !== true) {",
    "if (false && cache.hasValidBake !== true) {",
    chainCheck(NO_BAKE),
  ],
  [
    "the dispatch-time comparison unreachable",
    `} else if (${TIME_COMPARE}) {`,
    `} else if (false && ${TIME_COMPARE}) {`,
    chainCheck(STALE),
  ],
  [
    "the dispatch-time tolerance widened",
    TIME_COMPARE,
    TIME_COMPARE.replace("1e-6", "1e-3"),
    chainCheck("just outside 1e-6 of the wave time"),
  ],
  [
    "a missing dispatch time never refused",
    "} else if (!Number.isFinite(cache.lastDispatchedTime)) {",
    "} else if (false && !Number.isFinite(cache.lastDispatchedTime)) {",
    chainCheck("NaN dispatch time on a valid bake"),
  ],
  [
    "the dispatched-kernel comparison unreachable",
    '} else if (\n      typeof cache.lastDispatchedKernel === "string" &&',
    '} else if (\n      false &&\n      typeof cache.lastDispatchedKernel === "string" &&',
    chainCheck("pingpong selected, the last dispatch ran stockham"),
  ],
  [
    "the selected kernel taken as stockham always",
    'primitive.ifftKernel === "pingpong" ? "pingpong" : "stockham";',
    '"stockham";',
    chainCheck("pingpong selected and dispatched"),
  ],
  [
    "the time speed ignored",
    "const timeSpeed = primitive._timeSpeed ?? 1;",
    "const timeSpeed = 1;",
    chainCheck("time speed 2, matched"),
  ],
  [
    "the frame rule never refuses",
    "} else if (!(cache.frameNumber > 0)) {",
    "} else if (false && !(cache.frameNumber > 0)) {",
    checkFrameRule,
  ],
  [
    "the patch-length override unreachable",
    "patch !== DEFAULT_CASCADE_LENGTHS[0] &&",
    "false && patch !== DEFAULT_CASCADE_LENGTHS[0] &&",
    cascadeCheck(2),
  ],
  [
    "the second cascade always default",
    "rawList.length >= 2 && rawList[1] > 0",
    "false && rawList.length >= 2 && rawList[1] > 0",
    cascadeCheck(1),
  ],
  [
    "the third cascade always default",
    "rawList.length >= 3 && rawList[2] > 0",
    "false && rawList.length >= 3 && rawList[2] > 0",
    cascadeCheck(1),
  ],
  [
    "the first cascade ignores a non-positive raw length",
    "rawList.length >= 1 && rawList[0] > 0",
    "rawList.length >= 1",
    cascadeCheck(4),
  ],
  [
    "the foam index never 1",
    "texture = history[cache.activeFoamIndex === 1 ? 1 : 0];",
    "texture = history[0];",
    checkFoamIndex,
  ],
  [
    "foam given a wave height",
    'field === "displacement" &&',
    "true &&",
    checkFoamIndex,
  ],
  [
    "a missing foamHistory never refused",
    'if (!history || typeof history !== "object") {',
    'if (false && (!history || typeof history !== "object")) {',
    checkFoamMissing,
  ],
];

for (const [label, anchor, replacement, check] of MUTANTS) {
  test(`mutant: ${label} goes red`, async () => {
    await check(pageReadOceanDisplacement);
    const mutated = await importMutated(MODULE, [[anchor, replacement]]);
    await assert.rejects(
      check(mutated.pageReadOceanDisplacement),
      (error) => error instanceof assert.AssertionError,
      `mutant "${label}" must fail the same check by assertion`,
    );
  });
}

test("mutant: the comparison's layer guard, the per-layer verdicts and the verdict reason go red", async () => {
  const real = { compareDisplacementReadbacks, kernelIdentityVerdict };
  for (const [anchor, replacement, check, exportName] of [
    [
      "if (a.layers !== b.layers) {",
      "if (false && a.layers !== b.layers) {",
      checkCompare,
      "compareDisplacementReadbacks",
    ],
    [
      "Array.isArray(a.layerHashes) &&",
      "false && Array.isArray(a.layerHashes) &&",
      checkCompare,
      "compareDisplacementReadbacks",
    ],
    [
      "      reason: comparison.reason,\n      comparison,\n",
      "      reason: undefined,\n      comparison,\n",
      checkVerdictReason,
      "kernelIdentityVerdict",
    ],
  ]) {
    check(real[exportName]);
    const mutated = await importMutated(MODULE, [[anchor, replacement]]);
    assert.throws(
      () => check(mutated[exportName]),
      (error) => error instanceof assert.AssertionError,
      `mutant ${replacement} must fail by assertion`,
    );
  }
});
