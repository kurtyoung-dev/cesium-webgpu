// @purpose Executes geographic weather registration against an analytic ellipsoid oracle.
// @status ACTIVE
import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import {
  compileFunction,
  stripComments,
  vec,
  laneValues,
} from "./lib/wgsl-mini-eval.mjs";
import {
  readEngineShader,
  composeRendererTemplate,
} from "./lib/engine-shader-source.mjs";
import { preprocess, ShaderDefineHi as H } from "./lib/wgsl-variant.mjs";

const base = new URL(
  "../../packages/engine/Source/Shaders/WebGPU/Environment/",
  import.meta.url,
);
const read = (name) =>
  readEngineShader(`Shaders/WebGPU/Environment/${name}.wgsl`);
const kernel = read("CloudRayEllipsoid");
const weather = read("ProceduralClouds");
const flow = read("CloudMaterialFlow");
const octree = fs.readFileSync(
  new URL("../../../Scene/Weather/CloudWeatherOctree.js", base),
  "utf8",
);
const axes = [6378137, 6378137, 6356752.314245];
const unit = (p) => {
  const n = Math.hypot(...p);
  return p.map((v) => v / n);
};
const angular = (p) => Math.atan2(p[2], Math.hypot(p[0], p[1]));
const compile = (source, name, globals = {}) =>
  compileFunction(stripComments(source), name, globals);

function functions(source = kernel) {
  const globals = { __functions: { atan2: Math.atan2 } };
  globals.__functions.cloudShellAxes = () => vec(...axes);
  for (const name of [
    "cloudWeatherNormalCoordinates",
    "cloudWeatherRadialCoordinates",
    "cloudWeatherLatitudeStretch",
  ]) {
    globals.__functions[name] = compile(source, name, globals);
  }
  globals.cloud = {
    weatherTexBounds: {
      x: -Math.PI,
      y: -Math.PI / 2,
      z: Math.PI * 2,
      w: Math.PI,
    },
  };
  return globals;
}

// Derive surface positions from the ellipsoid support function at the requested
// normal direction. This oracle does not reuse the shader's radial latitude law.
function surface(lon, lat) {
  const n = [
    Math.cos(lat) * Math.cos(lon),
    Math.cos(lat) * Math.sin(lon),
    Math.sin(lat),
  ];
  const support = Math.sqrt(
    n.reduce((sum, v, i) => sum + axes[i] ** 2 * v ** 2, 0),
  );
  return n.map((v, i) => (axes[i] ** 2 * v) / support);
}

function assertRegistration(globals) {
  const lookup = compile(weather, "worldToWeatherUV", globals);
  for (const lon of [-Math.PI, -2.1, 0, 1.2, Math.PI]) {
    for (const lat of [-Math.PI / 2, -1.3, -0.7, 0, 0.7, 1.3, Math.PI / 2]) {
      const p = surface(lon, lat);
      for (const height of [0, 1500, 12000, 100000]) {
        const radial = unit(p).map((v, i) => p[i] + v * height);
        const uv = laneValues(lookup(vec(...radial)));
        assert.ok(uv.every(Number.isFinite));
        assert.ok(
          Math.abs(uv[1] - (0.5 - lat / Math.PI)) < 1e-12,
          JSON.stringify({ lon, lat, height, uv }),
        );
        const normal = globals.__functions.cloudWeatherNormalCoordinates(
          vec(...radial),
          vec(...axes),
        );
        const recovered = globals.__functions.cloudWeatherRadialCoordinates(
          normal,
          vec(...axes),
        );
        assert.ok(
          unit(laneValues(recovered)).every(
            (v, i) => Math.abs(v - unit(radial)[i]) < 1e-12,
          ),
        );
      }
    }
  }
}

test("surface normal latitude, radial altitude approximation and inverse agree at dateline and poles", () => {
  assertRegistration(functions());
});

test("normal-map inertness mutant retains helpers but fails the geographic behavior", () => {
  const mutant = kernel.replace(
    "return radial * ratio * ratio;",
    "if (false) { return radial * ratio * ratio; } return radial;",
  );
  assert.notEqual(mutant, kernel);
  assert.throws(
    () => assertRegistration(functions(mutant)),
    assert.AssertionError,
  );
});

test("normal-to-radial inertness mutant fails inverse behavior", () => {
  const mutant = kernel.replace(
    "return normal * ratio * ratio;",
    "if (false) { return normal * ratio * ratio; } return normal;",
  );
  assert.notEqual(mutant, kernel);
  assert.throws(
    () => assertRegistration(functions(mutant)),
    assert.AssertionError,
  );
});

test("f32 forward latitude remains finite and stable near poles", () => {
  const globals = functions();
  globals.__round = Math.fround;
  const lookup = compile(weather, "worldToWeatherUV", globals);
  for (const lat of [
    -Math.PI / 2,
    -1.5707962,
    -0.7,
    0,
    0.7,
    1.5707962,
    Math.PI / 2,
  ]) {
    const uv = laneValues(lookup(vec(...surface(1.2, lat).map(Math.fround))));
    assert.ok(uv.every(Number.isFinite));
    assert.ok(Math.abs(uv[1] - (0.5 - lat / Math.PI)) < 2e-7);
  }
});

function sectorFunction(source) {
  const math = source.slice(
    source.indexOf("function sineRange("),
    source.indexOf("function occupiedRegion("),
  );
  // eslint-disable-next-line no-new-func -- test harness executes the shipped source text it asserts on
  return new Function(`${math}\nreturn sectorBounds;`)();
}

function assertSectorContains(source) {
  const sector = sectorFunction(source);
  const width = 4096,
    height = 4096;
  const options = {
    equatorialRadius: axes[0],
    polarRadius: axes[2],
    bottom: 1500,
    top: 12000,
  };
  for (const y of [0, 511, 1024, 1536, 2559, 3071, 3584, 4095]) {
    for (const x of [0, 1024, 2048, 4095]) {
      const bounds = sector(x, y, x + 1, y + 1, width, height, options);
      for (const offset of [-0.49, 0.5, 1.49]) {
        const lon = (((x + offset) / width) * 2 - 1) * Math.PI;
        const lat = Math.max(
          -Math.PI / 2,
          Math.min(Math.PI / 2, (0.5 - (y + offset) / height) * Math.PI),
        );
        const direction = unit(surface(lon, lat));
        for (const altitude of [1500, 6750, 12000]) {
          const radius =
            1 /
            Math.hypot(...direction.map((v, i) => v / (axes[i] + altitude)));
          const p = direction.map((v) => v * radius);
          assert.ok(
            p.every((v, i) => v >= bounds.min[i] && v <= bounds.max[i]),
            JSON.stringify({ x, y, altitude, p, bounds }),
          );
        }
      }
    }
  }
}

test("conservative geographic sectors contain fine-grid bilinear support at seam, poles and altitude", () => {
  assertSectorContains(octree);
});

function inactiveLatitudeCorrection(source, name, fallback) {
  const declarations = [
    ...source.matchAll(
      new RegExp(`\\bconst\\s+${name}\\s*=\\s*Math\\.atan2\\s*\\(`, "g"),
    ),
  ];
  assert.equal(
    declarations.length,
    1,
    `${name}: unique correction declaration`,
  );
  const declaration = declarations[0];
  const start = declaration.index + declaration[0].indexOf("Math.atan2");
  const open = source.indexOf("(", start);
  let end = open + 1,
    depth = 1;
  for (; depth && end < source.length; end++) {
    if (source[end] === "(") depth++;
    else if (source[end] === ")") depth--;
  }
  assert.equal(depth, 0, `${name}: complete correction call`);
  const correction = source.slice(start, end);
  assert.match(correction, new RegExp(`\\b${fallback}\\b`));
  const mutant =
    source.slice(0, start) +
    `(false ? ${correction} : ${fallback})` +
    source.slice(end);
  assert(
    mutant.includes(correction),
    `${name}: actual correction text is retained`,
  );
  return mutant;
}

test("latitude-bound inertness mutant retains correction text but loses fine-grid support", () => {
  const mutant = inactiveLatitudeCorrection(
    inactiveLatitudeCorrection(octree, "lat0", "normalLat0"),
    "lat1",
    "normalLat1",
  );
  assert.notEqual(mutant, octree);
  assert.doesNotThrow(
    () => sectorFunction(mutant),
    "the actual executed mutant must parse before its behavior is tested",
  );
  assert.throws(() => assertSectorContains(mutant), assert.AssertionError);
});

test("flow RTE boundary maps geographic direction and leaves radial height and ECEF velocity untouched", () => {
  const globals = functions();
  const direction = compile(flow, "cloudMaterialDirection", globals);
  for (const lat of [-1.3, -0.7, 0.7, 1.3]) {
    const p = surface(1.1, lat);
    const high = p.map((v) => Math.trunc(v / 65536) * 65536);
    const low = p.map((v, i) => v - high[i]);
    const value = laneValues(
      direction(vec(0, 0, 0), vec(...high), vec(...low)),
    );
    assert.ok(Math.abs(angular(value) - lat) < 1e-12);
  }
  const altitude = compile(flow, "cloudMaterialAltitude", globals);
  const p = surface(0.3, 0.7);
  const radius = Math.hypot(...p);
  const radial = p.map((v) => ((v / radius) * (radius + 12000)) / 6371008.8);
  assert.ok(Math.abs(altitude(vec(...radial)) - 12000) < 1e-6);
  const velocity = compile(flow, "cloudMaterialBacktraceFromVelocity", {
    __functions: { cloudMaterialSine: compile(flow, "cloudMaterialSine") },
  });
  const result = laneValues(velocity(vec(1, 0, 0), vec(0, 20, 0), 1));
  assert.ok(Math.abs(result[1] + 20) < 1e-8);
  assert.ok(Math.abs(result[2]) < 1e-12);
});

test("assembled wind and transition recipes validate with shared geographic kernel", async () => {
  const directory = new URL(
    "../shader-pipeline/naga-wasm-tools/",
    import.meta.url,
  );
  const naga = await import(new URL("naga_wasm_tools.js", directory));
  await naga.default({
    module_or_path: fs.readFileSync(
      new URL("naga_wasm_tools_bg.wasm", directory),
    ),
  });
  const source = composeRendererTemplate(
    "Renderer/WebGPU/WebGPUProceduralCloudRenderer.ts",
    "PROCEDURAL_CLOUDS_SOURCE",
  );
  const baseFlags =
    H.CLOUD_NOISE_BAKED_ONLY |
    H.CLOUD_MORPHOLOGY_BASE_ONLY |
    H.CLOUD_GEOGRAPHIC_WIND;
  for (const extra of [
    0,
    H.CLOUD_WEATHER_TRANSITION,
    H.CLOUD_WEATHER_TRANSITION |
      H.CLOUD_WEATHER_POPULATIONS |
      H.CLOUD_WEATHER_VERTICAL,
  ]) {
    assert.doesNotThrow(() =>
      naga.validate_wgsl(preprocess(source, 0, baseFlags | extra)),
    );
  }
});
