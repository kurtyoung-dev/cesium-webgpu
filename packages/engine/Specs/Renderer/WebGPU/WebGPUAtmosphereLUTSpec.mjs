/**
 * Browser-free coverage for the WebGPU atmosphere LUT bake: every row of every
 * table the base bake writes holds the value for that row's own altitude, and
 * no row is left unwritten.
 *
 * WHAT IS REAL HERE. `WebGPUAtmosphereLUT.ts` runs from source (bundled through
 * the engine stub bundler) against a recording fake device, so the texture
 * sizes, the packed parameter block and the dispatch grid are the ones the
 * engine produces. Each recorded dispatch is then executed on the shipped
 * `AtmosphereLUT.wgsl` text by the kit's Node WGSL executor, with the recorded
 * uniform bytes and textures of the recorded sizes bound. The text executed is
 * the one the engine compiles: `WebGPUShaderPreprocessor.preprocess` runs from
 * source with the engine's include registry real, so every `//>>include` is
 * expanded from the registry's chunk. Nothing about the kernels is
 * transcribed into this file.
 *
 * WHAT THE VALUES ARE COMPARED WITH. The consumers sample both tables with
 * `u = cos * 0.5 + 0.5` and `v = altitude / thickness` over the whole texture
 * (`sampleSingleScatter` and `sampleTransmittance` in the same shader, and the
 * globe, model, primitive, splat and point-cloud fog paths), so the texel at
 * row r of an H-row table must hold the quantity at altitude
 * ((r + 0.5) / H) * thickness. The reference below evaluates the published
 * Nishita single-scattering and Beer-Lambert integrals in double precision at
 * exactly that altitude. It uses the shader's quadrature (midpoint samples,
 * 32 view and 16 optical-depth steps) on purpose: with the quadrature fixed,
 * the altitude each row was baked for is the only thing a mismatch can come
 * from, and a row baked for another altitude differs by far more than f32
 * rounding.
 *
 * COLUMNS. A kernel's rows are the property under test; its columns do not
 * depend on the table height. Executing a full 256-column table costs tens of
 * seconds per dispatch in the executor, so each recorded dispatch runs its
 * first workgroup column (16 texels, looking steeply down, where every value
 * depends strongly on altitude) over every recorded workgroup row. A separate
 * assertion checks that the recorded grid covers the whole table on the GPU.
 *
 * Run: npm run test-model-webgpu
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { bundle } from "../../../../../Tools/visual-regression/lib/engine-stub-bundler.mjs";
import { compileComputeModule } from "../../../../../Tools/visual-regression/lib/wgsl-compute-exec.mjs";
import { parseComputeModule } from "../../../../../Tools/visual-regression/lib/wgsl-compute-parser.mjs";
import { entryPointSubset } from "../../../../../Tools/visual-regression/lib/wgsl-compute-codegen.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const ENGINE_SOURCE = resolve(HERE, "../../../Source");
const LUT_HOST_PATH = resolve(
  ENGINE_SOURCE,
  "Renderer/WebGPU/WebGPUAtmosphereLUT.ts",
);
const LUT_SHADER_PATH = resolve(
  ENGINE_SOURCE,
  "Shaders/WebGPU/Compute/AtmosphereLUT.wgsl",
);
const PREPROCESSOR_PATH = resolve(
  ENGINE_SOURCE,
  "Renderer/WebGPU/WebGPUShaderPreprocessor.ts",
);

globalThis.GPUTextureUsage = globalThis.GPUTextureUsage ?? {
  COPY_SRC: 0x01,
  COPY_DST: 0x02,
  TEXTURE_BINDING: 0x04,
  STORAGE_BINDING: 0x08,
  RENDER_ATTACHMENT: 0x10,
};
globalThis.GPUBufferUsage = globalThis.GPUBufferUsage ?? {
  COPY_DST: 0x08,
  UNIFORM: 0x40,
};

const readText = (file) => readFileSync(file, "utf8").replaceAll("\r\n", "\n");

// The group-0 entry points the base bake dispatches. They are the kernels
// the executor runs; the extension kernels sample through group 1 and are
// covered by the structural table further down.
const BASE_ENTRY_POINTS = ["computeTransmittance", "computeInscatter"];

// The default atmosphere the sky renderer bakes (`WebGPUSkyAtmosphereRenderer`
// defaults: WGS84 radius, a 1.025 shell, intensity 50), lit from a high sun
// and from a low moon, so the two targets bake different tables.
const INNER_RADIUS = 6378137.0;
const BASE_PARAMS = {
  innerRadius: INNER_RADIUS,
  outerRadius: INNER_RADIUS * 1.025,
  rayleighScaleHeight: 8500.0,
  mieScaleHeight: 1200.0,
  mieAnisotropy: 0.758,
  intensity: 50.0,
  rayleighCoefficient: [5.5e-6, 13.0e-6, 22.4e-6],
  mieCoefficient: [21e-6, 21e-6, 21e-6],
  ozoneCoefficient: [0.65e-6, 1.881e-6, 0.085e-6],
};
const normalize = ([x, y, z]) => {
  const l = Math.hypot(x, y, z);
  return [x / l, y / l, z / l];
};
const TARGETS = [
  {
    target: "sun",
    params: { ...BASE_PARAMS, sunDirection: normalize([0.3, 0.9, 0.2]) },
  },
  {
    target: "moon",
    params: { ...BASE_PARAMS, sunDirection: normalize([-0.8, 0.15, 0.4]) },
  },
];

// ─────────────────────────── the recording device ───────────────────────────

function createRecordingDevice() {
  const textures = [];
  const buffers = new Map();
  const device = {
    createTexture(descriptor) {
      const texture = {
        label: descriptor.label,
        width: descriptor.size.width,
        height: descriptor.size.height ?? 1,
        format: descriptor.format,
        createView: () => ({ texture }),
        destroy() {},
      };
      textures.push(texture);
      return texture;
    },
    createBuffer(descriptor) {
      const buffer = { label: descriptor.label, size: descriptor.size };
      buffer.destroy = () => {};
      buffers.set(buffer, null);
      return buffer;
    },
    createBindGroupLayout: (descriptor) => ({ descriptor }),
    createBindGroup: (descriptor) => ({
      label: descriptor.label,
      entries: descriptor.entries,
    }),
    createSampler: (descriptor) => ({ descriptor }),
    queue: {
      writeBuffer(buffer, offset, data, dataOffset = 0, size) {
        assert.equal(offset, 0, "the parameter block is written whole");
        const bytes = new Uint8Array(
          data,
          dataOffset,
          size ?? data.byteLength - dataOffset,
        );
        buffers.set(buffer, bytes.slice());
      },
    },
  };
  return { device, textures, buffers };
}

/**
 * Runs the real host's sun and moon bakes against the recording device.
 * Returns every dispatch with its bound uniform bytes and textures resolved.
 */
async function recordBakes() {
  const host = await bundle({
    path: LUT_HOST_PATH,
    source: readText(LUT_HOST_PATH),
    real: ["WebGPUBindGroupLayoutHelpers", "WebGPUDeviceInvalidationBus"],
  });
  const { device, textures, buffers } = createRecordingDevice();
  const dispatches = [];
  const lutHost = {
    _atmosphereLutResources: null,
    _context: { supportsComputeShaders: true },
    // (encoder, taskType, bindGroups, x, y, z, entryPoint)
    dispatchCompute(...args) {
      const [, , bindGroups, x, y, z, entryPoint] = args;
      const group0 = bindGroups.find((g) => g.index === 0).bindGroup;
      const entries = new Map(
        group0.entries.map((entry) => [entry.binding, entry.resource]),
      );
      dispatches.push({
        entryPoint,
        grid: [x, y, z],
        uniform: buffers.get(entries.get(0).buffer),
        textures: [1, 2].map((binding) => entries.get(binding).texture),
      });
    },
  };
  for (const { target, params } of TARGETS) {
    const ok = host.dispatchAtmosphereLUT(lutHost, {}, device, params, target);
    assert.equal(ok, true, `the ${target} bake dispatches`);
  }
  return { dispatches, textures };
}

// ───────────────────────── the double-precision reference ─────────────────────────

const dot3 = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const add3 = (a, b) => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
const scale3 = (a, s) => [a[0] * s, a[1] * s, a[2] * s];

function raySphere(origin, dir, radius) {
  const b = dot3(origin, dir);
  const c = dot3(origin, origin) - radius * radius;
  const disc = b * b - c;
  if (disc < 0) {
    return [-1, -1];
  }
  const s = Math.sqrt(disc);
  return [-b - s, -b + s];
}

function depthAlong(origin, dir, length, density, p) {
  const step = length / 16;
  let sum = 0;
  for (let i = 0; i < 16; i++) {
    const point = add3(origin, scale3(dir, (i + 0.5) * step));
    const height = Math.max(0, Math.hypot(...point) - p.innerRadius);
    sum += density(height) * step;
  }
  return sum;
}

const exponential = (scaleHeight) => (h) => Math.exp(-h / scaleHeight);
const ozoneTent = (h) => Math.max(0, 1 - Math.abs(h - 25000) / 15000);

// Ray from (0, R + altitude, 0) with the given cosine to the zenith, clipped at
// the ground; null when it never enters the shell.
function viewRay(altitude, cosZenith, p) {
  const origin = [0, p.innerRadius + altitude, 0];
  const dir = [Math.sqrt(Math.max(0, 1 - cosZenith * cosZenith)), cosZenith, 0];
  const hit = raySphere(origin, dir, p.outerRadius);
  if (hit[1] < 0) {
    return null;
  }
  const ground = raySphere(origin, dir, p.innerRadius);
  return { origin, dir, length: ground[0] > 0 ? ground[0] : hit[1] };
}

function referenceTransmittance(altitude, cosZenith, p) {
  const ray = viewRay(altitude, cosZenith, p);
  if (ray === null) {
    return [1, 1, 1, 1];
  }
  const along = (density) =>
    depthAlong(ray.origin, ray.dir, ray.length, density, p);
  const r = along(exponential(p.rayleighScaleHeight));
  const m = along(exponential(p.mieScaleHeight));
  const o = along(ozoneTent);
  return [0, 1, 2]
    .map((c) =>
      Math.exp(
        -(
          p.rayleighCoefficient[c] * r +
          p.mieCoefficient[c] * m +
          p.ozoneCoefficient[c] * o
        ),
      ),
    )
    .concat(1);
}

function referenceInscatter(altitude, cosViewZenith, p) {
  const ray = viewRay(altitude, cosViewZenith, p);
  if (ray === null) {
    return [0, 0, 0, 0];
  }
  const sun = p.sunDirection;
  const step = ray.length / 32;
  const rayleigh = [0, 0, 0];
  const mie = [0, 0, 0];
  let odR = 0;
  let odM = 0;
  let odO = 0;
  for (let i = 0; i < 32; i++) {
    const point = add3(ray.origin, scale3(ray.dir, (i + 0.5) * step));
    const height = Math.max(0, Math.hypot(...point) - p.innerRadius);
    const dR = Math.exp(-height / p.rayleighScaleHeight) * step;
    const dM = Math.exp(-height / p.mieScaleHeight) * step;
    odR += dR;
    odM += dM;
    odO += ozoneTent(height) * step;
    const sunHit = raySphere(point, sun, p.outerRadius);
    if (sunHit[1] > 0) {
      const along = (density) => depthAlong(point, sun, sunHit[1], density, p);
      const sR = along(exponential(p.rayleighScaleHeight));
      const sM = along(exponential(p.mieScaleHeight));
      const sO = along(ozoneTent);
      for (let c = 0; c < 3; c++) {
        const attenuation = Math.exp(
          -(
            p.rayleighCoefficient[c] * (odR + sR) +
            p.mieCoefficient[c] * (odM + sM) +
            p.ozoneCoefficient[c] * (odO + sO)
          ),
        );
        rayleigh[c] += dR * attenuation;
        mie[c] += dM * attenuation;
      }
    }
  }
  const cosAngle = dot3(ray.dir, sun);
  const phaseR = (3 / (16 * Math.PI)) * (1 + cosAngle * cosAngle);
  const g = p.mieAnisotropy;
  const phaseM =
    (1 - g * g) / (4 * Math.PI * Math.pow(1 + g * g - 2 * g * cosAngle, 1.5));
  const mieColor = [0, 1, 2].map(
    (c) => p.intensity * mie[c] * p.mieCoefficient[c] * phaseM,
  );
  const combined = [0, 1, 2].map(
    (c) =>
      p.intensity * rayleigh[c] * p.rayleighCoefficient[c] * phaseR +
      mieColor[c],
  );
  return combined.concat(
    0.2126 * mieColor[0] + 0.7152 * mieColor[1] + 0.0722 * mieColor[2],
  );
}

const REFERENCE = {
  computeTransmittance: referenceTransmittance,
  computeInscatter: referenceInscatter,
};

// The executor's f32 arithmetic stays within 0.08 % of the double-precision
// integral (ray-sphere intersections at Earth radius lose about a metre of
// path); a row baked for twice its altitude is off by up to 90 %. The floor
// covers the alpha channel, whose Mie luminance is of order 1e-3.
const RELATIVE_TOLERANCE = 0.005;
const ABSOLUTE_FLOOR = 1e-5;

// ───────────────────────────── executing a bake ─────────────────────────────

function executorTexture(texture) {
  return {
    label: texture.label,
    width: texture.width,
    height: texture.height,
    format: texture.format,
    // NaN marks every texel the kernel never stores.
    data: new Float32Array(texture.width * texture.height * 4).fill(Number.NaN),
  };
}

/**
 * Executes one recorded dispatch on the shipped shader, over the first
 * workgroup column and every recorded workgroup row.
 */
function execute(module, dispatch, uniformBytes = dispatch.uniform) {
  const [transmittance, inscatter] = dispatch.textures.map(executorTexture);
  module.dispatch(
    dispatch.entryPoint,
    { 0: { bytes: uniformBytes }, 1: transmittance, 2: inscatter },
    [1, dispatch.grid[1], dispatch.grid[2]],
  );
  return dispatch.entryPoint === "computeTransmittance"
    ? transmittance
    : inscatter;
}

/**
 * Every texel of the executed block is written and equals the reference for
 * its row's altitude; returns the list of failures (empty when it holds).
 */
function rowAltitudeFailures(output, entryPoint, params, columns) {
  const thickness = params.outerRadius - params.innerRadius;
  const failures = [];
  for (let row = 0; row < output.height; row++) {
    const altitude = ((row + 0.5) / output.height) * thickness;
    for (let column = 0; column < columns; column++) {
      const cosine = ((column + 0.5) / output.width) * 2 - 1;
      const expected = REFERENCE[entryPoint](altitude, cosine, params);
      const at = (row * output.width + column) * 4;
      for (let c = 0; c < 4; c++) {
        const actual = output.data[at + c];
        const limit = Math.max(
          ABSOLUTE_FLOOR,
          RELATIVE_TOLERANCE * Math.abs(expected[c]),
        );
        if (!(Math.abs(actual - expected[c]) <= limit)) {
          failures.push(
            `${output.label} row ${row} column ${column} channel ${c}: ${actual} (expected ${expected[c].toPrecision(6)} for altitude ${altitude.toFixed(0)} m)`,
          );
        }
      }
    }
  }
  return failures;
}

// ───────────────────────── the text the engine compiles ─────────────────────────

// The engine builds the module from `preprocess(AtmosphereLUTSource, 0)`
// (`WebGPUPerformanceManager.getComputeShaderSource`). The preprocessor and the
// include registry run from source here, so an include expands to the text
// the engine registers under its name, and an unknown name throws the
// preprocessor's own error, which names it.
const preprocessor = await bundle({
  path: PREPROCESSOR_PATH,
  source: readText(PREPROCESSOR_PATH),
  real: ["WebGPUWgslIncludeChunks", "WebGPUShaderDefines"],
});
const RAW_SHADER = readText(LUT_SHADER_PATH);
const INCLUDE_LINE = /^\s*\/\/>>\s*include\s+["']([^"']+)["']\s*$/gm;
const engineShaderText = () => preprocessor.preprocess(RAW_SHADER, 0);

const shaderModule = () =>
  compileComputeModule(engineShaderText(), {
    entryPoints: BASE_ENTRY_POINTS,
  });

const recorded = await recordBakes();

test("every include of the shader expands from the engine's include registry", () => {
  const names = [...RAW_SHADER.matchAll(INCLUDE_LINE)].map((m) => m[1]);
  const text = engineShaderText();
  for (const name of names) {
    const chunk = preprocessor.resolveWgslIncludeChunk(name);
    assert.notEqual(
      chunk,
      undefined,
      `the engine's include registry has no entry "${name}"`,
    );
    assert.ok(
      text.includes(chunk),
      `the compiled text carries the registry's "${name}"`,
    );
  }
  assert.deepEqual(
    [...text.matchAll(INCLUDE_LINE)].map((m) => m[1]),
    [],
    "no include line is left in the compiled text",
  );
});

// ─────────────────────────────────── specs ───────────────────────────────────

test("the host bakes a 64-row transmittance table and a 128-row inscatter table per light, over the whole of each", () => {
  const module = shaderModule();
  const sizes = recorded.textures.map(
    (t) => `${t.label} ${t.width}x${t.height}`,
  );
  for (const expected of [
    "AtmosphereLUT_Sun_Transmittance 256x64",
    "AtmosphereLUT_Sun_Inscatter 256x128",
    "AtmosphereLUT_Moon_Transmittance 256x64",
    "AtmosphereLUT_Moon_Inscatter 256x128",
  ]) {
    assert.ok(sizes.includes(expected), `${expected} among ${sizes}`);
  }
  assert.deepEqual(
    recorded.dispatches.map((d) => d.entryPoint),
    [...BASE_ENTRY_POINTS, ...BASE_ENTRY_POINTS],
    "transmittance then inscatter, for the sun and then the moon",
  );
  for (const dispatch of recorded.dispatches) {
    const output =
      dispatch.textures[dispatch.entryPoint === "computeTransmittance" ? 0 : 1];
    const [sx, sy] = module.entryPoints.get(dispatch.entryPoint).workgroupSize;
    assert.ok(
      dispatch.grid[0] * sx >= output.width &&
        dispatch.grid[1] * sy >= output.height,
      `${dispatch.entryPoint} grid ${dispatch.grid} covers ${output.label}`,
    );
  }
});

// The class: a kernel of the base bake takes its extent from the shared
// parameter block, which describes the transmittance table only. One row per
// recorded dispatch (each light's transmittance and inscatter table).
const BAKE_CASES = recorded.dispatches.map((dispatch, index) => ({
  name: `${TARGETS[Math.floor(index / 2)].target} ${dispatch.entryPoint}`,
  dispatch,
  params: TARGETS[Math.floor(index / 2)].params,
}));

test("every row of each baked table holds the value for its own altitude, and no row is left unwritten", () => {
  const module = shaderModule();
  for (const { name, dispatch, params } of BAKE_CASES) {
    const output = execute(module, dispatch);
    const failures = rowAltitudeFailures(
      output,
      dispatch.entryPoint,
      params,
      module.entryPoints.get(dispatch.entryPoint).workgroupSize[0],
    );
    assert.deepEqual(
      failures.slice(0, 6),
      [],
      `${name}: ${failures.length} texels off their row's altitude`,
    );
  }
});

test("a kernel's extent comes from the table it writes, whatever the parameter block's lutWidth and lutHeight say", () => {
  const module = shaderModule();
  for (const { name, dispatch, params } of BAKE_CASES) {
    const bytes = dispatch.uniform.slice();
    const words = new Uint32Array(bytes.buffer, bytes.byteOffset, 8);
    words[6] = 1;
    words[7] = 1;
    const output = execute(module, dispatch, bytes);
    const failures = rowAltitudeFailures(
      output,
      dispatch.entryPoint,
      params,
      module.entryPoints.get(dispatch.entryPoint).workgroupSize[0],
    );
    assert.deepEqual(
      failures.slice(0, 6),
      [],
      `${name} with lutWidth = lutHeight = 1: ${failures.length} texels wrong`,
    );
  }
});

// Every entry point of the module, with the storage target it writes. The
// extension kernels sample through group 1 and build a matrix basis, which
// the executor does not run, so for them this is the guard: none reaches the
// shared block's lutWidth or lutHeight, and each takes `textureDimensions` of
// its own target.
const ENTRY_POINT_OUTPUTS = [
  ["computeTransmittance", "transmittanceOutput"],
  ["computeInscatter", "inscatterOutput"],
  ["computeMultipleScattering", "multipleScatterOutput"],
  ["computeIrradiance", "irradianceOutput"],
  ["computeSkyView", "skyViewOutput"],
];

function collect(node, visit) {
  if (node === null || typeof node !== "object") {
    return;
  }
  if (Array.isArray(node)) {
    node.forEach((n) => collect(n, visit));
    return;
  }
  visit(node);
  for (const value of Object.values(node)) {
    collect(value, visit);
  }
}

test("no entry point of the atmosphere LUT module sizes itself from the shared parameter block", () => {
  const decls = parseComputeModule(engineShaderText());
  const entries = decls
    .filter((d) => d.kind === "fn" && d.attrs.compute !== undefined)
    .map((d) => d.name);
  assert.deepEqual(
    [...entries].sort(),
    ENTRY_POINT_OUTPUTS.map(([entry]) => entry).sort(),
    "the table lists every entry point",
  );
  for (const [entry, output] of ENTRY_POINT_OUTPUTS) {
    const reached = entryPointSubset(decls, [entry]).filter(
      (d) => d.kind === "fn",
    );
    const sharedExtent = [];
    const stores = new Set();
    const ownDimensions = [];
    for (const fn of reached) {
      collect(fn.body, (node) => {
        if (
          node.kind === "member" &&
          (node.name === "lutWidth" || node.name === "lutHeight")
        ) {
          sharedExtent.push(`${fn.name}: .${node.name}`);
        }
        if (node.kind === "call" && node.callee === "textureStore") {
          stores.add(node.args[0].name);
        }
        if (
          node.kind === "call" &&
          node.callee === "textureDimensions" &&
          node.args[0].name === output
        ) {
          ownDimensions.push(fn.name);
        }
      });
    }
    assert.deepEqual([...stores], [output], `${entry} writes ${output} only`);
    assert.deepEqual(sharedExtent, [], `${entry} reads no shared extent`);
    assert.ok(
      ownDimensions.includes(entry),
      `${entry} takes textureDimensions(${output})`,
    );
  }
});
