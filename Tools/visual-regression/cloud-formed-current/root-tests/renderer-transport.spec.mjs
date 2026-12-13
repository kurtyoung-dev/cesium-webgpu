// @purpose Proves actual Renderer-to-RootBridge formed mode/domain transport without the central capability patch.
// @status ACTIVE
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test, { after } from "node:test";
import {
  loadRenderer,
  once,
  dependencies,
} from "./renderer-transport-support.mjs";
Error.stackTraceLimit = 8;
const rows = [];
async function transport(mutate) {
  const { api, make, settle } = await loadRenderer(mutate);
  const domain = Object.freeze([0.92, 0.24, 0.12, 0.1]);
  const frames = [];
  const original = api.CloudSpatialProxyRootBridge.prototype.prepare;
  api.CloudSpatialProxyRootBridge.prototype.prepare = function (frame) {
    const result = original.call(this, frame);
    frames.push({ frame, result, bridge: this });
    return result;
  };
  const f = make({
    cloudSpatialHlod: true,
    cloudSpatialProxyFormedMoments: true,
    cloudSpatialProxyFormedDomain: domain,
    cloudVolumetricQuality: "high",
    cloudProgressiveStartup: false,
  });
  try {
    f.run();
    await f.settleNoise();
    f.run();
    await f.settleMarch();
    for (let i = 0; i < 5 && !frames.length; i++) {
      f.run();
      await settle();
    }
    assert(
      frames.length > 0,
      "actual renderer invokes actual RootBridge.prepare",
    );
    const row = frames[0];
    assert(row.bridge instanceof api.CloudSpatialProxyRootBridge);
    assert.equal(
      row.frame.config,
      f.config,
      "full config identity is transported by actual cast/pass-through",
    );
    assert.equal(row.frame.config.cloudSpatialProxyFormedMoments, true);
    assert.equal(row.frame.config.cloudSpatialProxyFormedDomain, domain);
    assert.deepEqual(
      [...row.frame.config.cloudSpatialProxyFormedDomain],
      [0.92, 0.24, 0.12, 0.1],
    );
    return {
      frames: frames.length,
      actualBridge: true,
      originalMethodInvoked: true,
      formed: row.frame.config.cloudSpatialProxyFormedMoments,
      domain: [...domain],
      result: row.result === null ? "fallback-null" : "family",
    };
  } finally {
    api.CloudSpatialProxyRootBridge.prototype.prepare = original;
    api.destroyProceduralCloudResources(f.context);
    f.context._drainAfterCommandEncoderSubmitCallbacks(false);
  }
}
test("actual staged Renderer passes full formed flag/domain into actual RootBridge.prepare", async (t) => {
  const result = await transport();
  rows.push({ name: "actual-renderer-original-bridge", ...result });
  t.diagnostic(JSON.stringify(result));
});
test("discarding formed options at the actual renderer call fails the same transport oracle", async (t) => {
  await assert.rejects(
    transport((s, name) =>
      name === "WebGPUCloudRegionalAndWeatherTextures.ts"
        ? once(
            s,
            "config: spatialOptions,",
            "config: { cloudSpatialHlod: spatialOptions.cloudSpatialHlod },",
          )
        : s,
    ),
    (error) =>
      error instanceof assert.AssertionError &&
      error.message.includes("full config identity is transported"),
  );
  rows.push({ name: "drop-config-mutant", rejectedBy: "full-config-identity" });
  t.diagnostic("config-drop mutant rejected by full-config-identity");
});
after(() => {
  const directory = process.env.CLOUD_R6_RENDERER_RESULTS;
  if (!directory) return;
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(
    path.join(directory, "transport.json"),
    JSON.stringify(
      {
        scope:
          "actual split Renderer to actual RootBridge.prepare transport only; no publication/native-submit claim",
        rows,
      },
      null,
      2,
    ) + "\n",
  );
  fs.writeFileSync(
    path.join(directory, "inputs.json"),
    JSON.stringify(
      [...dependencies.values()].sort((a, b) => a.path.localeCompare(b.path)),
      null,
      2,
    ) + "\n",
  );
});
