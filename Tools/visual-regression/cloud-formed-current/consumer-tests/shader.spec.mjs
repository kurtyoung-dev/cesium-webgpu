// @purpose Executes regional WGSL containment, coordinate remapping and load-bearing guards from the proposed shader.
// @status ACTIVE
import assert from "node:assert/strict";
import test from "node:test";
import { shaderRuntime, read, shader } from "./support.mjs";
const source = read(shader);
async function setup(text = source, domain = [0.92, 0.24, 0.12, 0.1]) {
  const runtime = await shaderRuntime(text);
  const { vec, vec2, vec4 } = runtime;
  const frame = {
    reserved: vec4(...domain.map(Math.fround)),
    parameters: vec4(0, 0, 8, 128),
  };
  const loads = [],
    momentCalls = [],
    rayCalls = [];
  const cloud = {
    cloudLayerTop: 12000,
    deckBoundsLow: vec2(1500, 12000),
    deckBoundsMid: vec2(1500, 12000),
    deckBoundsHigh: vec2(1500, 12000),
    planetRadius: 6378137,
    planetPolarRadius: 6356752,
    encodedCameraHigh: vec(0, 0, 0),
    encodedCameraLow: vec(0, 0, 0),
  };
  const funcs = runtime.env.__functions;
  Object.assign(runtime.env, { cloud });
  funcs.cloudSpatialProxyReadFrame = () => frame;
  funcs.cloudSpatialProxyDimensions = (level) =>
    vec2(Math.max(1, 128 >> level), Math.max(1, 64 >> level));
  funcs.ceil = Math.ceil;
  funcs.sin = Math.sin;
  funcs.cos = Math.cos;
  funcs.cloudSpatialProxyLoad = (p, deck, level) => {
    loads.push([p.x, p.y, deck, level]);
    return vec4(p.x, p.y, deck, level);
  };
  funcs.cloudSpatialProxyPixelGlobal = (p, size, deck, level) =>
    funcs.cloudSpatialProxyLoad(
      vec2(
        ((p.x % size.x) + size.x) % size.x,
        Math.max(0, Math.min(size.y - 1, p.y)),
      ),
      deck,
      level,
    );
  funcs.cloudSpatialProxyMomentsGlobal = (uv, deck, lod) => {
    momentCalls.push([uv.x, uv.y, deck, lod]);
    return vec4(uv.x, uv.y, deck, lod);
  };
  funcs.cloudSpatialProxyCellSize = (dims, axes, latitudeCosine) =>
    vec2(
      (2 * Math.PI * Math.max(axes.x, axes.y)) / dims.x,
      (Math.PI * Math.max(axes.x, axes.y)) / dims.y,
    );
  let globalResult = () => ({
    blend: 1,
    impostor: 1,
    uv: vec2(0.98, 0.29),
    lod: 0,
  });
  funcs.cloudSpatialProxyForRayGlobal = (...args) => {
    rayCalls.push(args);
    return globalResult();
  };
  const position = (u, v, r = 6400000) => {
    const longitude = (u - 0.5) * 2 * Math.PI,
      latitude = (0.5 - v) * Math.PI;
    return vec(
      r * Math.cos(latitude) * Math.cos(longitude),
      r * Math.cos(latitude) * Math.sin(longitude),
      r * Math.sin(latitude),
    );
  };
  return {
    ...runtime,
    frame,
    cloud,
    loads,
    momentCalls,
    rayCalls,
    position,
    setResult: (f) => (globalResult = f),
  };
}
test("canonical seam region remaps global UV and keeps its actual interpolation footprint inside", async () => {
  const s = await setup(),
    f = s.functions;
  const uv = f.cloudFormedNodeLocalUV(s.vec2(0.01, 0.29));
  assert.ok(Math.abs(uv.x - 0.75) < 2e-6);
  assert.ok(Math.abs(uv.y - 0.5) < 2e-6);
  assert.equal(f.cloudFormedNodeFilterInside(s.vec2(0.01, 0.29), 0), true);
  assert.equal(f.cloudFormedNodeFilterInside(s.vec2(0.5, 0.29), 0), false);
  assert.equal(f.cloudFormedNodeFilterInside(s.vec2(0.92001, 0.29), 0), false);
  assert.equal(
    f.cloudFormedNodeFilterInside(s.vec2(0.98, 0.29), 7),
    false,
    "unsupported top mip footprint falls back",
  );
  f.cloudSpatialProxyMoments(s.vec2(0.5, 0.29), 0, 0);
  assert.equal(s.momentCalls.length, 0, "outside source cannot be sampled");
  f.cloudSpatialProxyMoments(s.vec2(0.01, 0.29), 1, 0);
  assert.equal(s.momentCalls.length, 1);
  assert.ok(Math.abs(s.momentCalls[0][0] - 0.75) < 2e-6);
});
test("partial regions clamp X while full-longitude regions preserve periodic X", async () => {
  const p = await setup();
  const a = p.functions.cloudSpatialProxyPixel(
    p.vec2(-1, 70),
    p.vec2(128, 64),
    1,
    0,
  );
  assert.deepEqual(p.laneValues(a), [0, 63, 1, 0]);
  const full = await setup(source, [0.15, 0.24, 1, 0.1]);
  const b = full.functions.cloudSpatialProxyPixel(
    full.vec2(-1, 70),
    full.vec2(128, 64),
    1,
    0,
  );
  assert.deepEqual(full.laneValues(b), [127, 63, 1, 0]);
  assert.equal(
    full.functions.cloudFormedNodeFilterInside(full.vec2(0.99, 0.29), 0),
    true,
  );
});
test("sufficient capsule guard accepts a centered seam support and rejects boundaries/outside", async () => {
  const s = await setup(),
    f = s.functions;
  assert.equal(
    f.cloudFormedNodeCapsuleInside(s.position(0.98, 0.29), 20000),
    true,
  );
  assert.equal(
    f.cloudFormedNodeCapsuleInside(s.position(0.01, 0.29), 20000),
    true,
  );
  assert.equal(
    f.cloudFormedNodeCapsuleInside(s.position(0.92, 0.29), 0),
    false,
  );
  assert.equal(f.cloudFormedNodeCapsuleInside(s.position(0.5, 0.29), 0), false);
  assert.equal(f.cloudFormedNodeCapsuleInside(s.position(0.98, 0.1), 0), false);
  assert.equal(
    f.cloudFormedNodeCapsuleInside(s.position(0.98, 0.29), 6400000),
    false,
  );
  assert.equal(
    f.cloudFormedNodeCapsuleInside(s.position(0.98, 0.29), NaN),
    false,
  );
});
test("wide longitude union and full-longitude latitude band remain selectable inside support", async () => {
  const wide = await setup(source, [0.1, 0.24, 0.75, 0.1]),
    f = wide.functions;
  assert.equal(
    f.cloudFormedNodeCapsuleInside(wide.position(0.45, 0.29), 20000),
    true,
  );
  assert.equal(
    f.cloudFormedNodeCapsuleInside(wide.position(0.95, 0.29), 0),
    false,
  );
  const full = await setup(source, [0.15, 0.24, 1, 0.1]);
  assert.equal(
    full.functions.cloudFormedNodeCapsuleInside(
      full.position(0.95, 0.29),
      20000,
    ),
    true,
  );
});
test("actual regional ray wrapper preserves global-call arguments and rejects escaped ray support", async () => {
  const s = await setup(),
    f = s.functions,
    center = s.position(0.98, 0.29),
    ray = s.vec(1, 0, 0),
    start = 0,
    end = 1000;
  s.cloud.encodedCameraHigh = s.vec(center.x - 500, center.y, center.z);
  const result = f.cloudSpatialProxyForRay(ray, start, end, end, 1500, 12000);
  assert.equal(result.blend, 1);
  assert.equal(s.rayCalls.length, 1);
  assert.deepEqual(s.rayCalls[0], [ray, start, end, end, 1500, 12000]);
  const outside = f.cloudSpatialProxyForRay(
    ray,
    0,
    6000000,
    6000000,
    1500,
    12000,
  );
  assert.equal(outside.blend, 0);
  assert.equal(outside.impostor, 0);
});
test("executed domain/filter/clamp/ray inert controls restore wrong acceptance or remove positive support", async () => {
  const filter = await setup(
    source.replace(
      "if (!cloudFormedNodeFilterInside(uv, lod))",
      "if (false && !cloudFormedNodeFilterInside(uv, lod))",
    ),
  );
  filter.functions.cloudSpatialProxyMoments(filter.vec2(0.5, 0.29), 0, 0);
  assert.equal(filter.momentCalls.length, 1, "inert filter samples outside");
  const clamp = await setup(
    source.replace("clamp(p, vec2<i32>(0), size - vec2<i32>(1))", "p"),
  );
  const pixel = clamp.functions.cloudSpatialProxyPixel(
    clamp.vec2(-1, 5),
    clamp.vec2(128, 64),
    0,
    0,
  );
  assert.equal(pixel.x, -1, "inert clamp exposes outside coordinate");
  const domain = await setup(
    source.replace(
      "if (!cloudFormedNodeDomainValid(domain) || !(support >= 0.0)",
      "if (false && !cloudFormedNodeDomainValid(domain) || !(support >= 0.0)",
    ),
  );
  // Removing only the canonical guard admits a periodic origin the actual source refuses.
  domain.frame.reserved = domain.vec4(1.92, 0.24, 0.12, 0.1);
  assert.equal(
    domain.functions.cloudFormedNodeDomainValid(domain.frame.reserved),
    false,
  );
  assert.equal(
    domain.functions.cloudFormedNodeCapsuleInside(
      domain.position(0.98, 0.29),
      20000,
    ),
    true,
    "inert canonical guard admits a periodic origin",
  );
  const normal = await setup();
  assert.equal(
    normal.functions.cloudFormedNodeCapsuleInside(
      normal.position(0.98, 0.29),
      20000,
    ),
    true,
  );
  const inert = await setup(
    source.replace("!cloudFormedNodeCapsuleInside(world, support)", "false"),
  );
  const center = inert.position(0.98, 0.29);
  inert.cloud.encodedCameraHigh = inert.vec(center.x - 500, center.y, center.z);
  const wrong = inert.functions.cloudSpatialProxyForRay(
    inert.vec(1, 0, 0),
    0,
    6000000,
    6000000,
    1500,
    12000,
  );
  assert.equal(wrong.blend, 1, "inert capsule accepts escaped support");
  const unreachable = await setup(
    source.replace(
      "if (!cloudFormedNodeFilterInside(result.uv, result.lod) ||",
      "if (true || !cloudFormedNodeFilterInside(result.uv, result.lod) ||",
    ),
  );
  const c = unreachable.position(0.98, 0.29);
  unreachable.cloud.encodedCameraHigh = unreachable.vec(c.x - 500, c.y, c.z);
  assert.equal(
    unreachable.functions.cloudSpatialProxyForRay(
      unreachable.vec(1, 0, 0),
      0,
      1000,
      1000,
      1500,
      12000,
    ).blend,
    0,
    "unreachable supported selection fails positive oracle",
  );
});

test("selected independent sin/cos accuracy endpoints preserve sufficient guard decisions", async () => {
  const s = await setup(),
    f = s.functions,
    epsilon = 2 ** -11;
  for (let mask = 0; mask < 256; mask++) {
    let operation = 0;
    const perturb = (fn, value) => {
      assert.ok(Math.abs(value) <= Math.PI);
      const sign = (mask >> operation++) & 1 ? 1 : -1;
      return fn(value) + sign * epsilon;
    };
    f.sin = (value) => perturb(Math.sin, value);
    f.cos = (value) => perturb(Math.cos, value);
    assert.equal(
      f.cloudFormedNodeCapsuleInside(s.position(0.98, 0.29), 20000),
      true,
      mask + " centered",
    );
    operation = 0;
    assert.equal(
      f.cloudFormedNodeCapsuleInside(s.position(0.92, 0.29), 0),
      false,
      mask + " longitude boundary",
    );
    operation = 0;
    assert.equal(
      f.cloudFormedNodeCapsuleInside(s.position(0.98, 0.24), 0),
      false,
      mask + " latitude boundary",
    );
  }
});
