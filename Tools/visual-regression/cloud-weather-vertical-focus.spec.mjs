import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { readEngineShader } from "./lib/engine-shader-source.mjs";
import {
  compileFunction,
  laneValues,
  stripComments,
  vec,
} from "./lib/wgsl-mini-eval.mjs";
const root = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../..",
);
const cachePath = path.join(
  root,
  "packages/engine/Source/Renderer/WebGPU/WebGPUCloudDensityCache.ts",
);
let serial = 0;
// A mutation edits the shipped cache module as it loads and must reach its
// anchor exactly once.
async function loadApi(mutations = []) {
  const built = await build({
    stdin: {
      contents: [
        'export * from "./packages/engine/Source/Scene/Weather/WeatherVerticalField.ts";',
        'export * from "./packages/engine/Source/Renderer/WebGPU/WebGPUCloudDensityCache.ts";',
      ].join("\n"),
      resolveDir: root,
    },
    bundle: true,
    write: false,
    platform: "node",
    format: "esm",
    plugins: [
      {
        name: "current-density-cache-subject",
        setup(bundler) {
          bundler.onLoad({ filter: /WebGPUCloudDensityCache\.ts$/ }, (args) => {
            assert.equal(path.resolve(args.path), cachePath);
            let contents = fs
              .readFileSync(args.path, "utf8")
              .replaceAll("\r\n", "\n");
            for (const [before, after] of mutations) {
              assert.equal(
                contents.split(before).length - 1,
                1,
                "mutation anchor is unique in the shipped module",
              );
              contents = contents.replace(before, () => after);
            }
            return {
              contents,
              loader: "ts",
              resolveDir: path.dirname(args.path),
            };
          });
        },
      },
    ],
  });
  return import(
    "data:text/javascript;base64," +
      Buffer.from(`${built.outputFiles[0].text}\n// ${serial++}`).toString(
        "base64",
      )
  );
}
const api = await loadApi();
function plane(width, height) {
  return {
    bytes: new Uint8Array(width * height * 4),
    minimumBase: 0,
    maximumTop: 30000,
  };
}
function write(value, i, base, top) {
  const b = Math.round(base * 2),
    t = Math.round(top * 2);
  value.bytes.set([b & 255, b >>> 8, t & 255, t >>> 8], i * 4);
}
function data() {
  const value = new Float32Array(196);
  value[40] = 1500;
  value[41] = 4000;
  value[42] = 6378137;
  value[62] = 6356752;
  value[114] = 500;
  value[115] = 14000;
  value[64] = 1;
  value.set([-Math.PI, -Math.PI / 2, 2 * Math.PI, Math.PI], 68);
  return value;
}

test("packed height sampling decodes before interpolation and preserves missing support", () => {
  const value = plane(2, 2);
  write(value, 0, 127.5, 1000);
  write(value, 1, 128.5, 3000);
  write(value, 2, 127.5, 1000);
  write(value, 3, 128.5, 3000);
  assert.deepEqual(
    api.samplePackedWeatherVertical(value, 2, 2, 0.5, 0.5),
    [128, 2000, 1],
  );
  value.bytes.fill(0);
  write(value, 0, 1000, 2000);
  assert.deepEqual(
    api.samplePackedWeatherVertical(value, 2, 2, 0.5, 0.5),
    [1000, 2000, 0.25],
  );
  value.bytes.fill(0);
  assert.equal(
    api.samplePackedWeatherVertical(value, 2, 2, 0.5, 0.5),
    undefined,
  );
  assert.equal(
    api.samplePackedWeatherVertical(value, 2, 2, NaN, 0.5),
    undefined,
  );
  assert.equal(
    api.samplePackedWeatherVertical(value, 0, 2, 0.5, 0.5),
    undefined,
  );
});

test("local height lookup wraps longitude, clamps latitude and reads only four texels", () => {
  const value = plane(4, 2);
  for (let i = 0; i < 8; i++)
    write(value, i, i < 4 ? 500 : 1500, i < 4 ? 2000 : 5000);
  assert.deepEqual(
    api.samplePackedWeatherVertical(value, 4, 2, 0, 0.5),
    api.samplePackedWeatherVertical(value, 4, 2, 1, 0.5),
  );
  assert.deepEqual(
    api.samplePackedWeatherVertical(value, 4, 2, -0.25, 0.5),
    api.samplePackedWeatherVertical(value, 4, 2, 0.75, 0.5),
  );
  assert.deepEqual(
    api.samplePackedWeatherVertical(value, 4, 2, 0.5, -1),
    [500, 2000, 1],
  );
  assert.deepEqual(
    api.samplePackedWeatherVertical(value, 4, 2, 0.5, 2),
    [1500, 5000, 1],
  );
  const large = plane(1024, 512);
  let reads = 0;
  const tracked = new Proxy(large.bytes, {
    get(target, key) {
      if (/^\d+$/.test(String(key))) {
        reads++;
        return target[key];
      }
      if (key === "length") return target.length;
      return Reflect.get(target, key, target);
    },
  });
  api.samplePackedWeatherVertical(
    { ...large, bytes: tracked },
    1024,
    512,
    0.6,
    0.4,
  );
  assert.equal(reads, 16);
});

test("local cache centers inside shallow regional clouds instead of the global vertical envelope", () => {
  const uniforms = data(),
    value = plane(2, 2),
    size = { width: 2, height: 2 };
  for (let i = 0; i < 4; i++) write(value, i, 1000, 2000);
  const camera = [6384137, 0, 0];
  const local = api.cloudDensityCacheFocus(camera, uniforms, true, value, size);
  assert.ok(Math.abs(local[0] - (6378137 + 1500)) < 1e-6);
  assert.ok(Math.abs(local[0] - (6378137 + (500 + 14000) / 2)) > 5000);
  assert.deepEqual(
    api.cloudDensityCacheFocus([15000000, 0, 0], uniforms, true, value, size),
    local,
  );
  const north = api.cloudDensityCacheFocus(
    [0, 0, 7000000],
    uniforms,
    true,
    value,
    size,
  );
  assert.ok(north.every(Number.isFinite));
  assert.ok(Math.abs(north[2] - (6356752 + 1500)) < 1e-6);
});

test("configured height fallback survives unknown, partial, disabled and malformed metadata", () => {
  const uniforms = data(),
    value = plane(2, 2),
    size = { width: 2, height: 2 },
    camera = [6384137, 0, 0];
  const fallback = 6378137 + 2750;
  assert.ok(
    Math.abs(
      api.cloudDensityCacheFocus(camera, uniforms, true, value, size)[0] -
        fallback,
    ) < 1e-6,
  );
  write(value, 0, 1000, 2000);
  assert.ok(
    Math.abs(
      api.cloudDensityCacheFocus(camera, uniforms, true, value, size)[0] -
        (6378137 + 2437.5),
    ) < 1e-6,
  );
  assert.ok(
    Math.abs(
      api.cloudDensityCacheFocus(camera, uniforms, false, value, size)[0] -
        fallback,
    ) < 1e-6,
  );
  uniforms[64] = 0;
  assert.ok(
    Math.abs(
      api.cloudDensityCacheFocus(camera, uniforms, true, value, size)[0] -
        fallback,
    ) < 1e-6,
  );
  uniforms[64] = 1;
  assert.ok(
    Math.abs(
      api.cloudDensityCacheFocus(
        camera,
        uniforms,
        true,
        { ...value, bytes: new Uint8Array(4) },
        size,
      )[0] - fallback,
    ) < 1e-6,
  );
});

// The shader's own registration law, executed from the shipped WGSL text.
const weatherShader = stripComments(
  readEngineShader("Shaders/WebGPU/Environment/ProceduralClouds.wgsl"),
);
const kernelShader = stripComments(
  readEngineShader("Shaders/WebGPU/Environment/CloudRayEllipsoid.wgsl"),
);
function shaderWeatherUV(uniforms) {
  const axes = [uniforms[42], uniforms[42], uniforms[62]];
  const globals = {
    __functions: { atan2: Math.atan2, cloudShellAxes: () => vec(...axes) },
    cloud: {
      weatherTexBounds: {
        x: uniforms[68],
        y: uniforms[69],
        z: uniforms[70],
        w: uniforms[71],
      },
    },
  };
  globals.__functions.cloudWeatherNormalCoordinates = compileFunction(
    kernelShader,
    "cloudWeatherNormalCoordinates",
    globals,
  );
  const lookup = compileFunction(weatherShader, "worldToWeatherUV", globals);
  return (position) => laneValues(lookup(vec(...position)));
}
// A plane whose height rises by `step` metres per row, so the sampled height
// reveals which row (the latitude) the focus read.
function ramp(width, height, step) {
  const value = plane(width, height);
  for (let row = 0; row < height; row++)
    for (let column = 0; column < width; column++)
      write(value, row * width + column, 100 + row * step, 600 + row * step);
  return value;
}
function expectedFocus(uniforms, camera, metadata, size) {
  const [u, v] = shaderWeatherUV(uniforms)(camera);
  const sample = api.samplePackedWeatherVertical(
    metadata,
    size.width,
    size.height,
    u,
    v,
  );
  const base = (uniforms[40] + uniforms[41]) * 0.5;
  const height = base + ((sample[0] + sample[1]) * 0.5 - base) * sample[2];
  const length = Math.hypot(...camera);
  const unit = camera.map((value) => value / length);
  const radius =
    1 /
    Math.hypot(
      unit[0] / (uniforms[42] + height),
      unit[1] / (uniforms[42] + height),
      unit[2] / (uniforms[62] + height),
    );
  return unit.map((value) => value * radius);
}
// Surface point with the given longitude and ellipsoid-normal latitude, lifted
// along the radial by `altitude`.
function cameraAt(uniforms, lon, lat, altitude) {
  const n = [
    Math.cos(lat) * Math.cos(lon),
    Math.cos(lat) * Math.sin(lon),
    Math.sin(lat),
  ];
  const axes = [uniforms[42], uniforms[42], uniforms[62]];
  const support = Math.sqrt(
    n.reduce((sum, v, i) => sum + axes[i] ** 2 * v ** 2, 0),
  );
  const surface = n.map((v, i) => (axes[i] ** 2 * v) / support);
  const length = Math.hypot(...surface);
  return surface.map((v) => v + (v / length) * altitude);
}
const FOCUS_CASES = [
  [0.3, 0.78],
  [-2.2, 0.6],
  [1.9, -0.9],
  [-0.4, -0.4],
  [3.0, 1.2],
];
function assertFocusMatchesShader(subject) {
  const uniforms = data(),
    size = { width: 2, height: 721 },
    metadata = ramp(size.width, size.height, 30);
  let separated = 0;
  for (const [lon, lat] of FOCUS_CASES) {
    for (const altitude of [0, 2500, 9000]) {
      const camera = cameraAt(uniforms, lon, lat, altitude + 1000);
      const expected = expectedFocus(uniforms, camera, metadata, size);
      const actual = subject.cloudDensityCacheFocus(
        camera,
        uniforms,
        true,
        metadata,
        size,
      );
      for (let axis = 0; axis < 3; axis++) {
        assert.ok(
          Math.abs(actual[axis] - expected[axis]) < 1e-3,
          "focus samples the weather row the shader's worldToWeatherUV reads: " +
            JSON.stringify({ lon, lat, altitude, axis, actual, expected }),
        );
      }
      const geocentric = Math.asin(camera[2] / Math.hypot(...camera));
      separated += Math.abs(geocentric - lat) > 1e-3 ? 1 : 0;
    }
  }
  return separated;
}

test("the density cache focus reads the weather row the shader's ellipsoid-normal latitude selects", () => {
  const separated = assertFocusMatchesShader(api);
  assert.ok(
    separated >= 9,
    "the cases sit where geocentric and ellipsoid-normal latitude differ",
  );
});

test("vertical focus mutants go red for the registration they reintroduce", async () => {
  const REPAIRED =
    "    const polarRatio = data[42] / Math.max(data[62], 1e-6);";
  const UNREACHABLE =
    "    const polarRatio = false ? data[42] / Math.max(data[62], 1e-6) : 1;";
  const GEOCENTRIC_LATITUDE = [
    "    const latitude = Math.atan2(\n      camera[2] * polarRatio * polarRatio,\n      Math.hypot(camera[0], camera[1]),\n    );",
    "    const latitude = Math.asin(Math.max(-1, Math.min(1, unit[2])));",
  ];
  for (const mutations of [[[REPAIRED, UNREACHABLE]], [GEOCENTRIC_LATITUDE]]) {
    const mutant = await loadApi(mutations);
    assert.throws(
      () => assertFocusMatchesShader(mutant),
      (error) =>
        error instanceof assert.AssertionError &&
        /focus samples the weather row the shader's worldToWeatherUV reads/.test(
          error.message,
        ),
    );
  }
});
