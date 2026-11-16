// device-features-dial.spec.mjs - the device-features dial: a page's device requested without named features.
// @purpose Pin lib/device-features-dial.mjs: the dial's value checked in Node; the init source, run in a sandbox whose GPUAdapter records what reaches it, leaves the named features out of `requiredFeatures` and keeps the rest of the descriptor, recording what the page asked for (a page without the API is left alone); `featureDialStop` reads the device back and answers NOT RUN `feature-dial-not-applied` when it still has a named feature and `feature-dial-unread` when it cannot be read; lib/landing-init-scripts.mjs installs the dial only for a rig that carries it; and, through the real descriptor on the fake browser, `E-SEQ-F1`'s `*-nopi` pages get the dial and a page whose device still has the feature is NOT RUN.
// @status ACTIVE
//
// Runner home: test-visual-probe-contracts.

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test, { after, before } from "node:test";
import vm from "node:vm";

import { mkLaneTmp, removeLaneTmp } from "../lib/lane-tmp.mjs";
import { p14Log } from "./fixtures/probe-landing-cells-support.mjs";
import {
  DEVICE_FEATURES_DIAL,
  deviceFeaturesDialInitSource,
  deviceFeaturesDialViolations,
  featureDialStop,
  installFeatureDialScript,
} from "./lib/device-features-dial.mjs";
import { makeFakeBrowser } from "./lib/landing-fake-browser.mjs";
import { runProbe } from "./lib/probe-runtime.mjs";
import { descriptor } from "./probe-landing-cells.mjs";

let TEMP_ROOT = "";
before(() => {
  TEMP_ROOT = mkLaneTmp("device-features-dial-");
});
after(() => {
  removeLaneTmp(TEMP_ROOT);
});

test("the dial's value: a non-empty list of feature names", () => {
  assert.equal(DEVICE_FEATURES_DIAL, "deviceWithoutFeatures");
  assert.deepEqual(deviceFeaturesDialViolations(["primitive-index"]), []);
  assert.match(deviceFeaturesDialViolations([])[0], /non-empty list/);
  assert.match(
    deviceFeaturesDialViolations("primitive-index")[0],
    /non-empty list/,
  );
  assert.match(
    deviceFeaturesDialViolations(["Primitive Index"])[0],
    /\[0\] is not a feature name/,
  );
});

test("the init source leaves the named features out of requestDevice, keeps the rest and records what the page asked for", async () => {
  const reached = [];
  class GPUAdapter {
    requestDevice(descriptor) {
      reached.push(descriptor);
      return Promise.resolve({
        features: new Set(descriptor?.requiredFeatures ?? []),
      });
    }
  }
  const sandbox = { GPUAdapter };
  vm.runInNewContext(
    deviceFeaturesDialInitSource(["primitive-index"]),
    sandbox,
  );
  const asked = {
    requiredFeatures: ["timestamp-query", "primitive-index", "subgroups"],
    requiredLimits: { maxBindGroups: 4 },
    label: "engine",
  };
  const device = await new sandbox.GPUAdapter().requestDevice(asked);
  // The sandbox has its own Array: compared as plain data.
  assert.deepEqual(
    [...reached[0].requiredFeatures],
    ["timestamp-query", "subgroups"],
  );
  assert.deepEqual({ ...reached[0].requiredLimits }, { maxBindGroups: 4 });
  assert.equal(reached[0].label, "engine");
  assert.deepEqual(
    asked.requiredFeatures,
    ["timestamp-query", "primitive-index", "subgroups"],
    "the page's own descriptor is not modified",
  );
  assert.equal(device.features.has("primitive-index"), false);
  const dial = sandbox.__deviceFeaturesDial;
  assert.equal(dial.installed, true);
  assert.deepEqual(JSON.parse(JSON.stringify(dial.requests)), [
    {
      requiredFeatures: ["timestamp-query", "primitive-index", "subgroups"],
      passed: ["timestamp-query", "subgroups"],
    },
  ]);
  // A page without the API is left alone.
  const bare = {};
  vm.runInNewContext(deviceFeaturesDialInitSource(["primitive-index"]), bare);
  assert.equal(bare.__deviceFeaturesDial.installed, false);
});

test("featureDialStop: a page without the dial is not read; a device still holding a named feature or unread is NOT RUN", async () => {
  const pageAnswering = (answer) => ({
    calls: 0,
    async evaluate(fn, arg) {
      this.calls++;
      assert.equal(fn.name, "pageReadDeviceFeatures");
      assert.deepEqual(arg, { names: ["primitive-index"] });
      if (answer instanceof Error) {
        throw answer;
      }
      return answer;
    },
  });
  const rig = { dials: { deviceWithoutFeatures: ["primitive-index"] } };
  const none = pageAnswering({});
  const record = {};
  assert.equal(
    await featureDialStop({ page: none, rig: { dials: {} }, record }),
    null,
  );
  assert.equal(none.calls, 0);
  assert.equal(record.deviceFeatures, undefined);
  const without = {};
  assert.equal(
    await featureDialStop({
      page: pageAnswering({
        available: true,
        has: { "primitive-index": false },
      }),
      rig,
      record: without,
    }),
    null,
  );
  assert.deepEqual(without.deviceFeatures.without, ["primitive-index"]);
  assert.match(
    await featureDialStop({
      page: pageAnswering({
        available: true,
        has: { "primitive-index": true },
      }),
      rig,
      record: {},
    }),
    /^feature-dial-not-applied: the device still has primitive-index$/,
  );
  assert.match(
    await featureDialStop({
      page: pageAnswering({ available: false, reason: "no device" }),
      rig,
      record: {},
    }),
    /^feature-dial-unread: .*no device/,
  );
  assert.match(
    await featureDialStop({
      page: pageAnswering(new Error("context gone")),
      rig,
      record: {},
    }),
    /^feature-dial-unread: .*context gone/,
  );
});

test("the dial's script is installed for a rig that carries it, and only then", async () => {
  const scriptsOf = async (rig) => {
    const scripts = [];
    await installFeatureDialScript(
      { addInitScript: async (script) => scripts.push(script) },
      rig,
    );
    return scripts.filter(
      (s) =>
        typeof s?.content === "string" &&
        s.content.includes("__deviceFeaturesDial"),
    );
  };
  const withDial = await scriptsOf({
    dials: { deviceWithoutFeatures: ["primitive-index"] },
  });
  assert.equal(withDial.length, 1);
  assert.ok(withDial[0].content.includes('["primitive-index"]'));
  assert.equal((await scriptsOf({ dials: {} })).length, 0);
  assert.equal((await scriptsOf(undefined)).length, 0);
});

async function probeRun(name, waterProof) {
  const dir = path.join(TEMP_ROOT, name);
  fs.mkdirSync(dir, { recursive: true });
  const out = path.join(dir, "out");
  const log = { ...p14Log(), evaluated: [] };
  const code = await runProbe(descriptor, {
    argv: [
      "--repository-root",
      dir,
      "--output",
      out,
      "--runs",
      "1",
      "--no-serve-built",
      "--cells",
      "E-SEQ-F1",
    ],
    launch: async () => makeFakeBrowser(log, { waterProof }),
    preflight: async () => ({ ok: true, records: [] }),
  });
  const report = JSON.parse(
    fs.readFileSync(path.join(out, "landing-cells-report.json"), "utf8"),
  );
  return { code, report, log };
}

test("the probe: E-SEQ-F1's *-nopi pages carry the dial; one whose device still has the feature is NOT RUN, the others are not", async () => {
  const held = await probeRun("held", {
    deviceFeatures: {
      available: true,
      has: { "primitive-index": true },
      dial: null,
    },
  });
  const pages = held.report.pages.filter((p) => p.cell === "E-SEQ-F1");
  const nopi = pages.filter((p) => p.page.endsWith("-nopi"));
  assert.equal(nopi.length, 12, "three land controls and nine column pages");
  for (const record of nopi) {
    assert.match(
      record.notRun ?? "",
      /^feature-dial-not-applied: the device still has primitive-index$/,
      record.page,
    );
  }
  for (const record of pages.filter((p) => !p.page.endsWith("-nopi"))) {
    assert.ok(!/feature-dial/.test(record.notRun ?? ""), record.page);
    assert.equal(record.deviceFeatures, undefined, record.page);
  }
  const dialScripts = held.log.scripts.filter(
    (s) =>
      typeof s?.content === "string" &&
      s.content.includes("__deviceFeaturesDial"),
  );
  assert.equal(
    dialScripts.length,
    12,
    "the dial installed on the nopi pages only",
  );
  const applied = await probeRun("applied", {});
  for (const record of applied.report.pages.filter((p) =>
    p.page.endsWith("-nopi"),
  )) {
    assert.ok(!/feature-dial/.test(record.notRun ?? ""), record.page);
    assert.equal(
      record.deviceFeatures?.has?.["primitive-index"],
      false,
      record.page,
    );
  }
});
