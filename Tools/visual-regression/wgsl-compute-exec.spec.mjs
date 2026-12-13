// wgsl-compute-exec.spec.mjs — pins the runtime of lib/wgsl-compute-exec.mjs:
// lockstep barriers across a workgroup, zeroed per-workgroup memory, uniform
// decoding and format checks, and its fail-closed behaviour (out-of-bounds
// texel and array accesses throw, a barrier some lanes skip throws), each
// guard with an inertness mutant.

import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { compileComputeModule } from "./lib/wgsl-compute-exec.mjs";
import { importMutated } from "./lib/import-mutated.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const EXEC = path.join(HERE, "lib/wgsl-compute-exec.mjs");
const REAL = { compileComputeModule };

const texture = (width, height = 1, format = "rg32float") => ({
  width,
  height,
  format,
  data: new Float32Array(width * height * 4),
});

// Each lane writes its id, waits, then reads the mirrored lane's slot. Only a
// runtime that finishes every lane's write before any lane's read gets the
// mirror; a lane-at-a-time runtime reads zeros for every slot not yet written.
const MIRROR = `
@group(0) @binding(0) var Out: texture_storage_2d<rg32float, write>;
var<workgroup> s: array<f32, 8>;
@compute @workgroup_size(8, 1, 1)
fn main(@builtin(local_invocation_id) lid: vec3<u32>, @builtin(workgroup_id) wid: vec3<u32>) {
  let before = s[lid.x];
  s[lid.x] = f32(lid.x + 1u);
  workgroupBarrier();
  let x = i32(wid.x * 8u + lid.x);
  textureStore(Out, vec2<i32>(x, 0), vec4<f32>(s[7u - lid.x], before, 0.0, 0.0));
}
`;

test("barriers run a workgroup in lockstep and each workgroup starts with zeroed memory", () => {
  const out = texture(16);
  compileComputeModule(MIRROR).dispatch("main", { 0: out }, [2]);
  for (let x = 0; x < 16; x++) {
    assert.equal(out.data[x * 4], 8 - (x % 8), `mirror at ${x}`);
    assert.equal(out.data[x * 4 + 1], 0, `fresh workgroup memory at ${x}`);
  }
});

test("uniform structs decode by member type, and bindings are checked", () => {
  const module = compileComputeModule(`
struct P { a: u32, b: i32, c: f32, };
@group(0) @binding(0) var<uniform> p: P;
@group(0) @binding(1) var Out: texture_storage_2d<rgba32float, write>;
@compute @workgroup_size(1) fn main(@builtin(local_invocation_id) l: vec3<u32>) {
  textureStore(Out, vec2<i32>(0, 0), vec4<f32>(f32(p.a), f32(p.b), p.c, 0.0));
}`);
  const bytes = new Uint8Array(12);
  const view = new DataView(bytes.buffer);
  view.setUint32(0, 7, true);
  view.setInt32(4, -3, true);
  view.setFloat32(8, 0.5, true);
  const out = texture(1, 1, "rgba32float");
  module.dispatch("main", { 0: { bytes }, 1: out }, [1]);
  assert.deepEqual(Array.from(out.data), [7, -3, 0.5, 0]);
  assert.throws(
    () => module.dispatch("main", { 0: { bytes } }, [1]),
    /binding 1 not bound/,
  );
  assert.throws(
    () => module.dispatch("main", { 0: { bytes }, 1: texture(1) }, [1]),
    /declared rgba32float, bound rg32float/,
  );
  assert.throws(() => module.dispatch("nope", {}, [1]), /no entry point nope/);
});

const OOB_TEXEL = `
@group(0) @binding(0) var Out: texture_storage_2d<rg32float, write>;
@compute @workgroup_size(1) fn main(@builtin(local_invocation_id) l: vec3<u32>) {
  textureStore(Out, vec2<i32>(4, 0), vec4<f32>(1.0, 1.0, 0.0, 0.0));
}`;
const OOB_ARRAY = `
@group(0) @binding(0) var Out: texture_storage_2d<rg32float, write>;
var<workgroup> s: array<f32, 4>;
@compute @workgroup_size(1) fn main(@builtin(local_invocation_id) l: vec3<u32>) {
  textureStore(Out, vec2<i32>(0, 0), vec4<f32>(s[l.x + 4u], 0.0, 0.0, 0.0));
}`;
const DIVERGENT = `
@group(0) @binding(0) var Out: texture_storage_2d<rg32float, write>;
@compute @workgroup_size(4) fn main(@builtin(local_invocation_id) l: vec3<u32>) {
  if (l.x < 2u) {
    workgroupBarrier();
  }
  textureStore(Out, vec2<i32>(i32(l.x), 0), vec4<f32>(1.0, 0.0, 0.0, 0.0));
}`;

const checkOobTexel = (exec) =>
  assert.throws(
    () =>
      exec
        .compileComputeModule(OOB_TEXEL)
        .dispatch("main", { 0: texture(4) }, [1]),
    /texel \(4, 0\) outside/,
  );
const checkOobArray = (exec) =>
  assert.throws(
    () =>
      exec
        .compileComputeModule(OOB_ARRAY)
        .dispatch("main", { 0: texture(1) }, [1]),
    /index 4 out of bounds \[0, 4\)/,
  );
const checkDivergent = (exec) =>
  assert.throws(
    () =>
      exec
        .compileComputeModule(DIVERGENT)
        .dispatch("main", { 0: texture(4) }, [1]),
    /reached by some invocations of a workgroup but not all/,
  );

test("fail closed: an out-of-bounds texel, an out-of-bounds array index and a divergent barrier throw", () => {
  checkOobTexel(REAL);
  checkOobArray(REAL);
  checkDivergent(REAL);
});

test("MUTANT: an unreachable texel bounds check goes red", async () => {
  const exec = await importMutated(EXEC, [
    [
      "if (!(x >= 0 && x < tex.width && y >= 0 && y < tex.height)) {",
      "if (false && !(x >= 0 && x < tex.width && y >= 0 && y < tex.height)) {",
    ],
  ]);
  assert.throws(() => checkOobTexel(exec), assert.AssertionError);
});

test("MUTANT: an unreachable array bounds check goes red", async () => {
  const exec = await importMutated(EXEC, [
    [
      "if (!(index >= 0 && index < length)) {",
      "if (false && !(index >= 0 && index < length)) {",
    ],
  ]);
  assert.throws(() => checkOobArray(exec), assert.AssertionError);
});

test("MUTANT: an unreachable divergent-barrier check goes red", async () => {
  const exec = await importMutated(EXEC, [
    ["if (done !== 0) {", "if (false && done !== 0) {"],
  ]);
  assert.throws(() => checkDivergent(exec), assert.AssertionError);
});

const ARRAY_EXEC = `
@group(0) @binding(0) var Src: texture_2d_array<f32>;
@group(0) @binding(1) var Dst: texture_storage_2d_array<rgba16float, write>;
@compute @workgroup_size(1, 1, 1)
fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let c = vec2<i32>(i32(gid.x), i32(gid.y));
  let layer = i32(gid.z);
  let s = textureLoad(Src, c, layer, 0);
  textureStore(Dst, c, layer, vec4<f32>(s.x * 2.0, s.y, s.z, s.w + f32(layer)));
}
`;

const OOB_LAYER = `
@group(0) @binding(0) var Dst: texture_storage_2d_array<rgba16float, write>;
@compute @workgroup_size(1) fn main(@builtin(local_invocation_id) l: vec3<u32>) {
  textureStore(Dst, vec2<i32>(0, 0), 3, vec4<f32>(1.0, 0.0, 0.0, 1.0));
}
`;

function checkArrayRuntime(exec) {
  const src = {
    width: 2,
    height: 2,
    depthOrArrayLayers: 3,
    format: "rgba16float",
    data: Float32Array.from({ length: 48 }, (_, i) => i + 1),
  };
  const dst = {
    width: 2,
    height: 2,
    depthOrArrayLayers: 3,
    format: "rgba16float",
    data: null,
  };
  exec
    .compileComputeModule(ARRAY_EXEC)
    .dispatch("main", { 0: src, 1: dst }, [2, 2, 3]);
  assert.equal(dst.data.length, 48);
  assert.deepEqual([...dst.data.slice(0, 4)], [2, 2, 3, 4]);
  assert.deepEqual([...dst.data.slice(16, 20)], [34, 18, 19, 21]);
  assert.deepEqual([...dst.data.slice(32, 36)], [66, 34, 35, 38]);
}

function checkOobLayer(exec) {
  const dst = {
    width: 2,
    height: 2,
    depthOrArrayLayers: 3,
    format: "rgba16float",
    data: null,
  };
  assert.throws(
    () =>
      exec.compileComputeModule(OOB_LAYER).dispatch("main", { 0: dst }, [1]),
    /layer 3 outside/,
  );
}

test("texture_2d_array and rgba16float address independent layers and reject out-of-bounds layers", () => {
  checkArrayRuntime(REAL);
  checkOobLayer(REAL);
});

test("MUTANT: collapsing array texture layer stride to 0 goes red", async () => {
  const exec = await importMutated(EXEC, [
    [
      "return ((layer * tex.height + y) * tex.width + x) * 4;",
      "return ((0 * tex.height + y) * tex.width + x) * 4;",
    ],
  ]);
  assert.throws(() => checkArrayRuntime(exec), assert.AssertionError);
});

test("MUTANT: an unreachable array-layer bounds check goes red", async () => {
  const exec = await importMutated(EXEC, [
    [
      "if (!(layer >= 0 && layer < layers)) {",
      "if (false && !(layer >= 0 && layer < layers)) {",
    ],
  ]);
  assert.throws(() => checkOobLayer(exec), assert.AssertionError);
});

// `main` uses every construct the subset gained for the atmosphere LUT
// kernels; `other` and what it reaches (a group-1 sampler, a matrix) stay
// outside the subset, so the module compiles only when limited to `main`.
// The uniform puts `b` in the fourth lane of the vec3 and `w` on the next
// 8-byte boundary, which only WGSL's uniform alignment finds.
const EXTENDED = `
struct P { a: f32, v: vec3<f32>, b: u32, w: vec2<f32>, };
@group(0) @binding(0) var<uniform> p: P;
@group(0) @binding(1) var Out: texture_storage_2d<rgba32float, write>;
@group(1) @binding(0) var s: sampler;
fn basis() -> mat3x3<f32> { return mat3x3<f32>(vec3<f32>(1.0), vec3<f32>(1.0), vec3<f32>(1.0)); }
@compute @workgroup_size(2, 1, 1)
fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let dims = textureDimensions(Out);
  if (gid.x >= dims.x) {
    return;
  }
  var acc = 0u;
  for (var i = 0u; i < 4u; i++) {
    acc += i;
  }
  acc -= 1u;
  acc *= 2u;
  acc /= 5u;
  acc++;
  acc++;
  acc--;
  let g = dot(p.v, vec3<f32>(1.0, 2.0, 3.0)) + length(vec2<f32>(3.0, 4.0));
  let b = f32(p.b) + p.w.y + max(p.a, 0.0) + min(1.0, 2.0);
  let a = exp(vec2<f32>(0.0, 1.0)).y * pow(2.0, 3.0);
  textureStore(Out, vec2<i32>(gid.xy), vec4<f32>(f32(acc + gid.x), g, b, a));
}
@compute @workgroup_size(1)
fn other(@builtin(global_invocation_id) gid: vec3<u32>) {
  let m = basis();
}
`;

function extendedUniform() {
  const bytes = new Uint8Array(48);
  const view = new DataView(bytes.buffer);
  view.setFloat32(0, -3, true);
  [1, 2, 3].forEach((x, i) => view.setFloat32(16 + i * 4, x, true));
  view.setUint32(28, 7, true);
  view.setFloat32(32, 0.5, true);
  view.setFloat32(36, 0.25, true);
  return bytes;
}

function checkExtended(exec) {
  const module = exec.compileComputeModule(EXTENDED, { entryPoints: ["main"] });
  assert.deepEqual([...module.entryPoints.keys()], ["main"]);
  const out = texture(2, 1, "rgba32float");
  // Four workgroups of two: only the two texels inside the output store.
  module.dispatch("main", { 0: { bytes: extendedUniform() }, 1: out }, [4]);
  const f = Math.fround;
  const a = f(f(Math.exp(1)) * 8);
  assert.deepEqual(Array.from(out.data), [3, 19, 8.25, a, 4, 19, 8.25, a]);
}

test("the subset runs compound assignment, ++ / --, exp, pow, dot, length, min, max, textureDimensions, vector conversion and vector uniform members", () => {
  checkExtended(REAL);
});

test("without an entry-point subset, a module with a sampler and a matrix outside it fails closed", () => {
  assert.throws(
    () => compileComputeModule(EXTENDED),
    /unsupported module var s: sampler/,
  );
  assert.throws(
    () => compileComputeModule(EXTENDED, { entryPoints: ["nope"] }),
    /no entry point nope/,
  );
});

test("MUTANT: uniform members decoded without WGSL alignment go red", async () => {
  const exec = await importMutated(EXEC, [
    [
      "offset = Math.ceil(offset / align) * align;",
      "offset = false ? Math.ceil(offset / align) * align : offset;",
    ],
  ]);
  assert.throws(() => checkExtended(exec), assert.AssertionError);
});

test("MUTANT: an entry-point subset that is never applied goes red", async () => {
  const exec = await importMutated(EXEC, [
    [
      "generateComputeModule(parseComputeModule(source), options);",
      "generateComputeModule(parseComputeModule(source), false && options);",
    ],
  ]);
  assert.throws(() => checkExtended(exec), /unsupported module var/);
});

const STORAGE_ATOMIC_WGSL = `
struct Counter {
  count: atomic<u32>,
};
struct Item {
  value: f32,
  tag: u32,
  _pad0: u32,
  _pad1: u32,
};
struct ItemList {
  items: array<Item>,
};
@group(0) @binding(0) var<storage, read> src: ItemList;
@group(0) @binding(1) var<storage, read_write> counter: Counter;
@group(0) @binding(2) var<storage, read_write> dst: ItemList;
@group(0) @binding(3) var outTex: texture_storage_2d<rgba8unorm, write>;

@compute @workgroup_size(4)
fn compact(@builtin(global_invocation_id) gid: vec3<u32>) {
  let item = src.items[gid.x];
  if (item.value > 0.0) {
    let slot = atomicAdd(&counter.count, 1u);
    dst.items[slot] = item;
  }
  if (gid.x == 0u) {
    textureStore(outTex, vec2<i32>(0, 0), vec4<f32>(0.25, 0.5, 1.0, 2.0));
  }
}
`;

test("storage buffers, atomicAdd compaction, rgba8unorm clamping, and fail-closed non-atomic address-of", () => {
  const srcBytes = new ArrayBuffer(4 * 16);
  const srcDv = new DataView(srcBytes);
  for (let i = 0; i < 4; i++) {
    srcDv.setFloat32(i * 16, i % 2 === 0 ? i + 1.5 : -1.0, true);
    srcDv.setUint32(i * 16 + 4, 100 + i, true);
  }
  const cntBytes = new Uint8Array(4);
  const dstBytes = new Uint8Array(4 * 16);
  const outTex = { width: 1, height: 1, format: "rgba8unorm", data: null };
  REAL.compileComputeModule(STORAGE_ATOMIC_WGSL).dispatch(
    "compact",
    {
      0: { bytes: new Uint8Array(srcBytes) },
      1: { bytes: cntBytes },
      2: { bytes: dstBytes },
      3: outTex,
    },
    [1, 1, 1],
  );
  assert.equal(new Uint32Array(cntBytes.buffer)[0], 2);
  const dstDv = new DataView(dstBytes.buffer);
  assert.equal(dstDv.getUint32(4, true), 100);
  assert.equal(dstDv.getUint32(20, true), 102);
  assert.deepEqual(
    [...outTex.data.map((v) => Math.round(v * 255))],
    [64, 128, 255, 255],
  );

  assert.throws(
    () =>
      REAL.compileComputeModule(`
        @compute @workgroup_size(1)
        fn bad(@builtin(global_invocation_id) gid: vec3<u32>) {
          var x: u32 = gid.x;
          let p = &x;
        }
      `),
    /pointers are unsupported/,
  );
});
