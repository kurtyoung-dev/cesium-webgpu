// cloud-regional-weather-verdict.spec.mjs — fixture contract and runtime inertness mutant for probe-cloud-regional-weather-parity's step judgement.
// @purpose Pins `judgeRegionalWeatherStep` against clean and failing WebGPU/WebGL2 fixture records at `REGIONAL_WEATHER_PROBE_LIMITS`, with an in-memory `if (false && ...)` inertness mutant verifying that zero-reupload [t0, t1] clock-scrub enforcement cannot go silently inert.
// @status ACTIVE

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { judgeRegionalWeatherStep } from "./lib/cloud-regional-weather-steps.mjs";
import { REGIONAL_WEATHER_PROBE_LIMITS } from "./probe-cloud-regional-weather-parity.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function cleanWebGPURecord(overrides = {}) {
  return {
    renderer: "webgpu",
    regionalEnabled: true,
    expectZeroReupload: true,
    expectedAlpha: 0.75,
    regionalTelemetry: {
      arrayUploads: 1,
      condensateUploads: 1,
      uniformUploads: 28,
      arrayUploadsDelta: 0,
      condensateUploadsDelta: 0,
      uniformUploadsDelta: 24,
      destroyedTextureCount: 0,
      temporalAlpha: 0.75,
      uboFinite: true,
    },
    coupledWeather: {
      active: true,
      precipitationKind: "rain",
      precipitationIntensity: 0.62,
      surfaceWetness: 0.85,
      windSpeed10: 18.9,
      cloudBaseMeters: 2600,
    },
    gate: { armed: 1, total: 0, errors: [], deviceLost: null },
    consoleErrors: [],
    frame: {
      nonBlackFraction: 0.54,
      skyCloudFraction: 0.98,
      skyMeanLuma: 137.6,
      previousSkyMeanLuma: 105.5,
    },
    ...overrides,
  };
}

test("judgeRegionalWeatherStep passes clean WebGPU and WebGL2 regional storm records", () => {
  assert.deepEqual(
    judgeRegionalWeatherStep(
      cleanWebGPURecord(),
      REGIONAL_WEATHER_PROBE_LIMITS,
    ),
    { pass: true, reasons: [] },
  );
  assert.deepEqual(
    judgeRegionalWeatherStep(
      cleanWebGPURecord({
        renderer: "webgl",
        regionalTelemetry: null,
        gate: null,
      }),
      REGIONAL_WEATHER_PROBE_LIMITS,
    ),
    { pass: true, reasons: [] },
  );
});

test("judgeRegionalWeatherStep rejects texture re-uploads on clock scrub, WebGPU errors, and inactive coupling", () => {
  const reupload = judgeRegionalWeatherStep(
    cleanWebGPURecord({
      regionalTelemetry: {
        ...cleanWebGPURecord().regionalTelemetry,
        arrayUploads: 2,
        arrayUploadsDelta: 1,
      },
    }),
    REGIONAL_WEATHER_PROBE_LIMITS,
  );
  assert.equal(reupload.pass, false);
  assert.match(reupload.reasons[0], /triggered texture re-upload/);

  const badGpu = judgeRegionalWeatherStep(
    cleanWebGPURecord({
      gate: {
        armed: 1,
        total: 1,
        errors: [{ message: "validation error" }],
        deviceLost: null,
      },
    }),
    REGIONAL_WEATHER_PROBE_LIMITS,
  );
  assert.equal(badGpu.pass, false);
  assert.match(badGpu.reasons[0], /uncaptured WebGPU error/);

  const deadCoupling = judgeRegionalWeatherStep(
    cleanWebGPURecord({
      renderer: "webgl",
      regionalTelemetry: null,
      gate: null,
      coupledWeather: { active: false },
    }),
    REGIONAL_WEATHER_PROBE_LIMITS,
  );
  assert.equal(deadCoupling.pass, false);
  assert.match(deadCoupling.reasons[0], /coupledWeather inactive/);

  const cloudlessSky = judgeRegionalWeatherStep(
    cleanWebGPURecord({
      frame: { nonBlackFraction: 0.54, skyCloudFraction: 0.0 },
    }),
    REGIONAL_WEATHER_PROBE_LIMITS,
  );
  assert.equal(cloudlessSky.pass, false);
  assert.match(cloudlessSky.reasons[0], /rendered sky cloud fraction/);

  const nanUbo = judgeRegionalWeatherStep(
    cleanWebGPURecord({
      regionalTelemetry: {
        ...cleanWebGPURecord().regionalTelemetry,
        uboFinite: false,
      },
    }),
    REGIONAL_WEATHER_PROBE_LIMITS,
  );
  assert.equal(nanUbo.pass, false);
  assert.match(nanUbo.reasons[0], /contains NaN\/Inf/);

  const stagnantScrubLuma = judgeRegionalWeatherStep(
    cleanWebGPURecord({
      frame: {
        nonBlackFraction: 0.54,
        skyCloudFraction: 0.98,
        skyMeanLuma: 106.2,
        previousSkyMeanLuma: 105.5,
      },
    }),
    REGIONAL_WEATHER_PROBE_LIMITS,
  );
  assert.equal(stagnantScrubLuma.pass, false);
  assert.match(stagnantScrubLuma.reasons[0], /sky mean luma delta/);
});

test("inertness mutant (`if (false && !(record.frame.skyCloudFraction >= ...))`) turns optical cloud gate RED", async () => {
  const stepsPath = path.join(
    __dirname,
    "lib/cloud-regional-weather-steps.mjs",
  );
  const src = readFileSync(stepsPath, "utf8");
  const mutated = src.replace(
    "!(record.frame.skyCloudFraction >= limits.minSkyCloudFraction)",
    "false && !(record.frame.skyCloudFraction >= limits.minSkyCloudFraction)",
  );
  assert.notEqual(mutated, src);
  const dataUrl = `data:text/javascript;base64,${Buffer.from(mutated, "utf8").toString("base64")}`;
  const mod = await import(dataUrl);
  const res = mod.judgeRegionalWeatherStep(
    cleanWebGPURecord({
      frame: { nonBlackFraction: 0.54, skyCloudFraction: 0.0 },
    }),
    REGIONAL_WEATHER_PROBE_LIMITS,
  );
  assert.equal(
    res.pass,
    true,
    "Inertness mutant must falsely pass a cloudless regional storm frame",
  );
});

test("inertness mutant (`if (false && record.expectZeroReupload ...)`) turns zero-reupload check RED", async () => {
  const stepsPath = path.join(
    __dirname,
    "lib/cloud-regional-weather-steps.mjs",
  );
  const src = readFileSync(stepsPath, "utf8");
  const mutated = src.replace(
    "record.expectZeroReupload &&",
    "false && record.expectZeroReupload &&",
  );
  assert.notEqual(mutated, src);
  const dataUrl = `data:text/javascript;base64,${Buffer.from(mutated, "utf8").toString("base64")}`;
  const mod = await import(dataUrl);
  const res = mod.judgeRegionalWeatherStep(
    cleanWebGPURecord({
      regionalTelemetry: {
        ...cleanWebGPURecord().regionalTelemetry,
        arrayUploads: 2,
        arrayUploadsDelta: 1,
      },
    }),
    REGIONAL_WEATHER_PROBE_LIMITS,
  );
  assert.equal(
    res.pass,
    true,
    "Inertness mutant must falsely pass a step that re-uploaded regional textures during clock scrub",
  );
});
