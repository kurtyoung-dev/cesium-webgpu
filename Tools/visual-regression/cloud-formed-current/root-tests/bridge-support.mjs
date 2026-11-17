// @purpose Reuses the existing bridge GPU fixture while loading exact current engine Source through the common portable override map.
// @status ACTIVE
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { api as rootApi, settle, root, gpu } from "./support.mjs";
import { read, census } from "../consumer-tests/support.mjs";
export { settle, root, gpu, read, census };
const require = createRequire(path.join(root, "package.json")),
  ts = require("typescript");
const kit = await import(
  pathToFileURL(
    path.join(
      root,
      "Tools/visual-regression/cloud-spatial-proxy-root-bridge-support.mjs",
    ),
  )
);
export const deferred = kit.deferred;
export function api(mutations = {}) {
  const a = rootApi(mutations);
  for (const name of [
    "WebGPURenderPipelineCache",
    "WebGPUCloudMarchPipelines",
    "WebGPUCloudMarchRecipe",
    "WebGPUPipelineRequestGuard",
    "WebGPUCloudTypedWeather",
    "WebGPUCloudSpatialProxyPipelines",
    "WebGPUCloudMainLayout",
  ])
    Object.assign(a, a.load(gpu + name + ".ts"));
  return a;
}
export function uniqueMutation(before, after) {
  return (s) => {
    assert.equal(
      s.split(before).length - 1,
      1,
      "unique actual Source mutation anchor",
    );
    return s.replace(before, after);
  };
}
export async function fixture({
  mutations = {},
  formed = true,
  retire = "queued",
  loader,
} = {}) {
  const a = api(mutations),
    source = read(
      "Tools/visual-regression/cloud-spatial-proxy-root-bridge.spec.mjs",
    );
  const start = source.indexOf("async function fixture("),
    end = source.indexOf("\nasync function ready(", start);
  assert.ok(start >= 0 && end > start, "existing real bridge fixture boundary");
  const engine = path.join(root, "packages/engine/Source");
  const actualFs = {
    ...fs,
    readFileSync(file, ...args) {
      const rel = path.relative(engine, file).replaceAll("\\", "/");
      if (!rel.startsWith("../") && !path.isAbsolute(rel))
        return read("packages/engine/Source/" + rel, { mutations });
      return fs.readFileSync(file, ...args);
    },
  };
  // eslint-disable-next-line no-new-func -- test harness executes the shipped source text it asserts on
  const build = new Function(
    "assert",
    "fs",
    "path",
    "ts",
    "pathToFileURL",
    "loadInputs",
    "gpuFixture",
    "bakedNoise",
    "requestFixture",
    "settle",
    "deferred",
    "root",
    "engine",
    "immediate",
    source.slice(start, end) + "\nreturn fixture;",
  );
  const original = build(
    assert,
    actualFs,
    path,
    ts,
    pathToFileURL,
    async () => ({ api: a }),
    kit.gpuFixture,
    kit.bakedNoise,
    kit.requestFixture,
    settle,
    kit.deferred,
    root,
    engine,
    (resource, done) => {
      resource.destroy();
      done();
    },
  );
  const f = await original({
    width: 16,
    height: 8,
    typed: true,
    vertical: true,
    populations: true,
  });
  f.bridge.destroy();
  f.frame.data[43] = 0.5;
  f.frame.data[46] = 1;
  f.frame.data[64] = 1;
  f.frame.data[65] = 1;
  f.frame.data[72] = 100000;
  f.frame.data[101] = 1;
  f.frame.data[102] = 1;
  f.frame.data[103] = 1;
  f.frame.data.set([1000, 4000, 1000, 4000, 1000, 4000], 114);
  Object.assign(f.frame.config, {
    cloudSpatialProxyHeightSamples: 16,
    cloudSpatialProxyRowsPerFrame: 64,
  });
  if (formed)
    Object.assign(f.frame.config, {
      cloudSpatialProxyFormedMoments: true,
      cloudSpatialProxyFormedDomain: Object.freeze([0.92, 0.24, 0.12, 0.1]),
    });
  const attempts = [];
  const retirement = (resource, done, failed) => {
    const row = { resource, done, failed, settled: false };
    attempts.push(row);
    if (retire === "immediate") {
      row.settled = true;
      resource.destroy();
      done();
    }
  };
  f.bridge = new a.CloudSpatialProxyRootBridge(
    f.context,
    retirement,
    loader ?? (() => Promise.resolve(f.modules)),
  );
  const ack = () => {
    for (const row of attempts) {
      if (row.settled) continue;
      row.settled = true;
      row.resource.destroy();
      row.done();
    }
  };
  const drain = () => {
    for (let n = 0; n < 6; n++) {
      a.CloudSpatialProxyRootBridge.retryRetired(f.context);
      ack();
    }
  };
  const release = () => {
    for (const c of f.callbacks.splice(0)) c.callback(false);
    f.open.clear();
  };
  const close = async () => {
    f.bridge.destroy();
    release();
    f.typed.destroy();
    f.baked.owner.destroy();
    for (let n = 0; n < 6; n++) {
      await settle();
      drain();
    }
  };
  return { ...f, api: a, attempts, ack, drain, release, close };
}
export async function ready(f) {
  for (let i = 0; i < 600; i++) {
    f.frame.frameNumber++;
    const family = f.bridge.prepare(f.frame);
    if (family) return family;
    await settle();
  }
  assert.fail(
    "actual bridge did not select: " +
      JSON.stringify({
        bridge: String(f.bridge.error),
        unit: !!f.bridge.unit,
        load: !!f.bridge.loading,
        adapter: String(f.bridge.unit?.adapter.error),
        input: String(f.bridge.unit?.adapter.inputs.error),
        producer: String(f.bridge.unit?.adapter.producer.error),
        last: !!f.bridge.unit?.adapter.last,
        formedBytes: f.bridge.unit?.adapter.moments.formedBytes,
      }),
  );
}
export function bind(f, family) {
  const encoder = f.gpu.device.createCommandEncoder();
  f.open.add(encoder);
  const draw = family.forEncoder(encoder, {});
  assert.ok(draw, "actual bridge family binding");
  return { encoder, draw };
}

export async function logical(f) {
  for (let n = 0; n < 12; n++) {
    f.frame.frameNumber++;
    f.bridge.prepare(f.frame);
    await settle();
    if (f.bridge.unit?.adapter.last) return f.bridge.unit.adapter.last;
  }
  assert.fail(
    "actual Bridge did not capture typed Adapter request: " +
      String(f.bridge.error),
  );
}
