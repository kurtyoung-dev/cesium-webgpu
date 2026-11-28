// C13-08 rendered-tail probe contract.
// @purpose Contract for the rendered-tail browser probe: cyclic CoverageJSON parse, fused capture, policy rejecting duplicated antimeridian band.
// @status ACTIVE
//
// This does not claim GPU pixels. It proves the browser fixture exercises the
// cyclic parser, the capture stays fused, and the evidence policy rejects both
// a duplicated antimeridian band and a WebGL billboard regression.

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { encodeRgbaPng } from "../lib/png-rgba.mjs";
import {
  assessAltitudes,
  assessRegionalFill,
} from "./lib/weather-forecast-views.mjs";
import { enableEngineTsResolution } from "./lib/engine-ts-resolver.mjs";
import { checkFusedCaptureUsage } from "./lib/same-task-capture.mjs";
import {
  analyzeWeatherCaptureConsumer,
  formatWeatherCaptureFailures,
} from "./lib/weather-capture-doctrine.mjs";
import {
  assessWebGLRegionalTail,
  assessWebGPURegionalTail,
  createAntimeridianCoverageJson,
} from "./lib/weather-regional-tail-evidence.mjs";

enableEngineTsResolution();
const { parseCoverageJson } =
  await import("../../packages/engine/Source/Scene/Weather/CoverageJsonParser.ts");
const { packWeatherFieldDetailed } =
  await import("../../packages/engine/Source/Scene/Weather/WeatherTexPacker.ts");
const { GLOBAL_WEATHER_BOUNDS } =
  await import("../../packages/engine/Source/Scene/Weather/WeatherTypes.ts");

const here = path.dirname(fileURLToPath(import.meta.url));
const probeSource = fs
  .readFileSync(path.join(here, "probe-weather-regional-tails.mjs"), "utf8")
  .replace(/\r\n/g, "\n");

const packStats = Object.freeze({
  global: false,
  observedTexels: 600,
  filledTexels: 32168,
  registration: "node",
  fillKind: "procedural",
});

const field = Object.freeze({
  westDegrees: 170,
  eastDegrees: 190,
  southDegrees: -10,
  northDegrees: 10,
  registration: "node",
  gridWidth: 5,
  gridHeight: 3,
});

function metric(brightFraction, side = brightFraction) {
  return {
    brightPixels: Math.round(brightFraction * 10000),
    brightFraction,
    leftBrightFraction: side,
    rightBrightFraction: side,
    meanLuminance: brightFraction * 255,
    centerColumnStepMax: 2,
    columnStepP95: 2,
    packStats,
  };
}

function validWebGPURecord() {
  return {
    renderer: "webgpu",
    routeRequests: 1,
    errors: [],
    field,
    provider: {
      hasData: true,
      version: 1,
      lastError: null,
      packStats,
    },
    control: {
      east: metric(0.03),
      west: metric(0.03),
      seam: metric(0.03),
      far: metric(0.05),
    },
    regional: {
      east: metric(0.2),
      west: metric(0.2),
      seam: metric(0.2),
      far: metric(0.05),
    },
    comparisons: {
      east: { significantMismatchFraction: 0.2, meanAbsoluteRgbDelta: 20 },
      west: { significantMismatchFraction: 0.2, meanAbsoluteRgbDelta: 20 },
      seam: { significantMismatchFraction: 0.2, meanAbsoluteRgbDelta: 20 },
      far: { significantMismatchFraction: 0, meanAbsoluteRgbDelta: 0 },
    },
  };
}

function validWebGLRecord() {
  return {
    renderer: "webgl",
    routeRequests: 1,
    errors: [],
    field,
    provider: {
      hasData: true,
      version: 1,
      lastError: null,
      packStats,
    },
    control: { brightPixels: 1000 },
    regional: { brightPixels: 1000, packStats },
    comparison: {
      significantMismatchFraction: 0,
      meanAbsoluteRgbDelta: 0,
    },
    volumetricRequestCount: 0,
  };
}

test("the browser fixture derives one wrapped 170..190-degree regional field", () => {
  const parsed = parseCoverageJson(createAntimeridianCoverageJson(), {
    parameterName: "TCDC",
    units: "percent",
    bounds: GLOBAL_WEATHER_BOUNDS,
  });
  const deg = (radians) => (radians * 180) / Math.PI;
  assert.deepEqual(
    {
      west: deg(parsed.bounds.west),
      east: deg(parsed.bounds.east),
      south: deg(parsed.bounds.south),
      north: deg(parsed.bounds.north),
      registration: parsed.registration,
    },
    {
      west: 170,
      east: 190,
      south: -10,
      north: 10,
      registration: "node",
    },
  );
  const packed = packWeatherFieldDetailed(parsed, 256, 128);
  assert.equal(packed.global, false);
  assert.ok(packed.observedTexels > 0);
  assert.ok(packed.filledTexels > 0);
});

test("the probe captures through the canonical immutable capture of the pin harness and carries no capture of its own", () => {
  const relative = "Tools/visual-regression/probe-weather-regional-tails.mjs";
  const { failures } = analyzeWeatherCaptureConsumer(probeSource, { relative });
  assert.equal(formatWeatherCaptureFailures(failures), "");
  assert.deepEqual(checkFusedCaptureUsage(probeSource), []);
  assert.ok(!probeSource.includes("makeSameTaskCapture"));
  assert.ok(
    /^\s*await installWeatherPinHarnessOnPage\(page\);/mu.test(probeSource),
    "the probe installs the pin harness on every page",
  );
});

test("the probe owns both end-to-end tails rather than a manual bounds control", () => {
  for (const marker of [
    "new C.EdrWeatherSource",
    "page.route",
    "C.WeatherProvider(source)",
    'renderer === "webgpu"',
    'runBackend(browser, "webgl")',
    "fieldEvidence.value",
    "provider.getPackedTexture(256, 128)",
    "context.requestVolumetricClouds",
    "compareImages(control.far.image, regional.far.image)",
  ]) {
    assert.ok(
      probeSource.includes(marker),
      `missing probe contract: ${marker}`,
    );
  }
  assert.ok(
    probeSource.includes("await pin.capture(frameTime, true)"),
    "pixel captures must be awaited",
  );
});

test("the WebGPU evidence policy accepts a continuous, singly placed band", () => {
  const assessment = assessWebGPURegionalTail(validWebGPURecord());
  assert.equal(assessment.ok, true);
  assert.ok(Object.values(assessment.checks).every(Boolean));
});

test("MUTATION — duplicating the observed band into the far view is rejected", () => {
  const record = validWebGPURecord();
  record.comparisons.far = {
    significantMismatchFraction: 0.25,
    meanAbsoluteRgbDelta: 30,
  };
  const assessment = assessWebGPURegionalTail(record);
  assert.equal(assessment.ok, false);
  assert.equal(assessment.checks.farViewUsesProceduralFill, false);
});

test("MUTATION — losing either side of the seam is rejected", () => {
  const record = validWebGPURecord();
  record.regional.west = metric(0.03);
  record.regional.seam.rightBrightFraction = 0.03;
  const assessment = assessWebGPURegionalTail(record);
  assert.equal(assessment.ok, false);
  assert.equal(assessment.checks.westSideObserved, false);
  assert.equal(assessment.checks.seamRightObserved, false);
});

test("MUTATION — a sharp centre-meridian wall is rejected", () => {
  const record = validWebGPURecord();
  record.regional.seam.centerColumnStepMax = 80;
  record.regional.seam.columnStepP95 = 2;
  const assessment = assessWebGPURegionalTail(record);
  assert.equal(assessment.ok, false);
  assert.equal(assessment.checks.seamCenterHasNoWall, false);
});

test("the WebGL evidence policy accepts an inert regional provider", () => {
  const assessment = assessWebGLRegionalTail(validWebGLRecord());
  assert.equal(assessment.ok, true);
  assert.ok(Object.values(assessment.checks).every(Boolean));
});

test("MUTATION — weather state changing WebGL billboards is rejected", () => {
  const record = validWebGLRecord();
  record.comparison = {
    significantMismatchFraction: 0.15,
    meanAbsoluteRgbDelta: 12,
  };
  const assessment = assessWebGLRegionalTail(record);
  assert.equal(assessment.ok, false);
  assert.equal(assessment.checks.billboardPixelsPreserved, false);
});

test("MUTATION — WebGL volumetric publication is rejected", () => {
  const record = validWebGLRecord();
  record.volumetricRequestCount = 1;
  const assessment = assessWebGLRegionalTail(record);
  assert.equal(assessment.ok, false);
  assert.equal(assessment.checks.noVolumetricPublication, false);
});

const viewSweep = {
  times: ["2026-06-01T00:00:00Z", "2026-06-01T01:00:00Z"],
  sites: [{ id: "east" }, { id: "west" }],
  poses: [
    { id: "ground", height: 800 },
    { id: "flight", height: 10000 },
    { id: "orbit", height: 250000 },
  ],
  regionHalfWidthPixels: 2,
};
const farSweep = {
  times: viewSweep.times.slice(0, 1),
  sites: [{ id: "far" }],
  poses: viewSweep.poses.slice(2),
};

// Move the same four bright pixels between the projected column and the corner.
function tinyViewPng(origin) {
  const size = 12;
  const rgba = Buffer.alloc(size * size * 4);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const index = 4 * (y * size + x);
      rgba[index + 3] = 255;
      if (x >= origin && y >= origin && x < origin + 2 && y < origin + 2) {
        rgba.fill(255, index, index + 3);
      }
    }
  }
  return (
    "data:image/png;base64," +
    Buffer.from(encodeRgbaPng(rgba, size, size)).toString("base64")
  );
}
const clearView = tinyViewPng(Infinity);
const projectedCloud = tinyViewPng(5);
const displacedCloud = tinyViewPng(0);

function viewRecord(sweep, quality) {
  const rows = [],
    pngs = {},
    globeReadiness = {};
  for (const [epoch, iso] of sweep.times.entries()) {
    for (const { id: site } of sweep.sites) {
      for (const pose of sweep.poses) {
        const cloudy =
          site === "far" || site === (epoch === 0 ? "east" : "west");
        for (const enabled of [false, true]) {
          const label = [epoch, site, pose.id, enabled ? "on" : "off"].join(
            "-",
          );
          rows.push({
            label,
            epoch,
            iso,
            site,
            pose: pose.id,
            enabled,
            ready: enabled,
            samePublication: enabled,
            composite: enabled,
            contentVersion: epoch + 1,
            cameraHeight: pose.height,
            projection: { x: 6, y: 6 },
            width: 12,
            height: 12,
            packedCoverage: enabled ? (cloudy ? 255 : 0) : null,
            slots: { maxSteps: quality, qualityFlags: 0, weatherMapEnabled: 1 },
          });
          pngs[label] = enabled && cloudy ? projectedCloud : clearView;
          if (pose.id !== "ground") {
            globeReadiness[label] = {
              binnedGlobeCommands: 1,
              firstBinnedMs: 1,
            };
          }
        }
      }
    }
  }
  return {
    rows,
    pngs,
    globeReadiness,
    setup: true,
    routeRequests: 1,
    errors: [],
    pins: {
      imageryLayersAfter: 0,
      ellipsoidTerrain: true,
      useDefaultRenderLoop: false,
      requestRenderMode: false,
      shouldAnimate: false,
      clockMultiplier: 0,
    },
    dials: {
      cloudQuality: quality,
      cloudWindSpeed: 0,
      cloudCastShadows: false,
      cloudContributesIBL: false,
    },
  };
}

test("altitude forecasts require the swapped columns at all three heights in both epochs", async () => {
  const valid = viewRecord(viewSweep, 32);
  const result = await assessAltitudes(valid, viewSweep);
  assert.deepEqual(result.structural, []);
  assert.equal(result.ok, true);
  assert.equal(result.diagnostics.length, 12);

  for (const [name, mutate] of [
    [
      "stale content version",
      (r) => {
        for (const row of r.rows) row.contentVersion = 1;
      },
    ],
    [
      "unbound publication",
      (r) => {
        r.rows.find((row) => row.enabled).samePublication = false;
      },
    ],
    [
      "omitted altitude",
      (r) => {
        r.rows.pop();
      },
    ],
    [
      "wrong camera projection",
      (r) => {
        r.rows[0].projection.x = 2;
      },
    ],
    [
      "wrong uploaded column",
      (r) => {
        r.rows.find((row) => row.enabled).packedCoverage = 0;
      },
    ],
    [
      "all-clear images",
      (r) => {
        for (const row of r.rows) r.pngs[row.label] = clearView;
      },
    ],
    [
      "same cloud area outside projection",
      (r) => {
        for (const row of r.rows) {
          if (r.pngs[row.label] === projectedCloud)
            r.pngs[row.label] = displacedCloud;
        }
      },
    ],
    [
      "previous epoch's pixels",
      (r) => {
        for (const row of r.rows.filter((row) => row.epoch === 1)) {
          r.pngs[row.label] = r.pngs[row.label.replace(/^1-/, "0-")];
        }
      },
    ],
  ]) {
    const record = structuredClone(valid);
    mutate(record);
    assert.equal((await assessAltitudes(record, viewSweep)).ok, false, name);
  }
});

test("far fill requires whole-frame equality, a distinct missing pack, and both live draw receipts", async () => {
  const valid = {};
  for (const arm of ["observed", "missing"]) {
    const record = viewRecord(farSweep, 96);
    const observedTexels = arm === "observed" ? 1 : 0;
    record.rows.find((row) => row.enabled).pack = {
      width: 2,
      height: 2,
      global: false,
      observedTexels,
      filledTexels: 4 - observedTexels,
    };
    valid[arm] = record;
  }
  const assess = (records) => assessRegionalFill(records, farSweep, 96);
  const result = await assess(valid);
  assert.deepEqual(result.structural, []);
  assert.equal(result.ok, true);

  for (const arm of ["observed", "missing"]) {
    for (const row of valid[arm].rows) {
      const changed = structuredClone(valid);
      changed[arm].pngs[row.label] = displacedCloud;
      assert.equal((await assess(changed)).ok, false, arm + " " + row.label);

      const absent = structuredClone(valid);
      delete absent[arm].pngs[row.label];
      // The assessor can reject incomplete input before producing a verdict.
      await assess(absent).then(
        (outcome) => assert.equal(outcome.ok, false, row.label),
        (error) => assert.match(error.message, /png|image|split|missing/i),
      );
    }
    const badSlot = structuredClone(valid);
    badSlot[arm].rows.find((row) => row.enabled).slots.weatherMapEnabled = 0;
    assert.equal((await assess(badSlot)).ok, false, arm + " weather uniform");
  }
  const samePack = structuredClone(valid);
  samePack.missing.rows[1].pack = samePack.observed.rows[1].pack;
  assert.equal(
    (await assess(samePack)).ok,
    false,
    "missing arm has observed texels",
  );
});
