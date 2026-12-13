// @purpose Shared compute-replay and GlobeWater esbuild loaders for ocean-three-cascade-stockham-foam.spec.mjs.
// @status ACTIVE

import { Ellipsoid } from "@cesium/core";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { build } from "esbuild";

import {
  createRecordingDevice,
  loadOceanRenderer,
  makeOceanPrimitive,
  runOceanFrames,
} from "../lib/ocean-fft-device-harness.mjs";
import { compileComputeModule } from "../lib/wgsl-compute-exec.mjs";

export const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../..",
);
const SCENE_DIR = path.join(REPO_ROOT, "packages/engine/Source/Scene");
export const [N, CASCADES, EQUATOR_RADIUS] = [256, 3, 6378137.0];
export const TOTAL_TEXELS = CASCADES * N * N;
const COMPUTE_MATH_PRELUDE = [
  "fn max(a: f32, b: f32) -> f32 { return select(b, a, a > b); }",
  "fn min(a: f32, b: f32) -> f32 { return select(b, a, a < b); }",
  "fn clamp(x: f32, lo: f32, hi: f32) -> f32 { return min(max(x, lo), hi); }",
  "fn dot(a: vec2<f32>, b: vec2<f32>) -> f32 { return a.x * b.x + a.y * b.y; }",
  "fn length(v: vec2<f32>) -> f32 { return sqrt(dot(v, v)); }",
  "fn exp(x: f32) -> f32 { let h = clamp(x, -80.0, 80.0) * 0.0009765625; var s = 1.0 + h * (1.0 + h * (0.5 + h * (1.0 / 6.0))); for (var it: u32 = 0u; it < 10u; it = it + 1u) { s = s * s; } return s; }",
  "fn log(x: f32) -> f32 { var y = max(x, 1.0e-18); for (var it: u32 = 0u; it < 10u; it = it + 1u) { y = sqrt(y); } let u = (y - 1.0) / (y + 1.0); let u2 = u * u; return 2048.0 * u * (1.0 + u2 * ((1.0 / 3.0) + u2 * 0.2)); }",
  "fn pow(a: f32, b: f32) -> f32 { return exp(b * log(max(a, 1.0e-18))); }",
  "fn tanh(x: f32) -> f32 { let e2 = exp(2.0 * clamp(x, -10.0, 10.0)); return (e2 - 1.0) / (e2 + 1.0); }",
].join("\n");
const ESBUILD_BASE = {
  bundle: true,
  write: false,
  format: "esm",
  platform: "node",
  target: "es2022",
  logLevel: "silent",
};
const compiledCache = new Map();
export function getComputeKernel(source, { withPrelude = false } = {}) {
  const full = withPrelude ? `${COMPUTE_MATH_PRELUDE}\n${source}` : source;
  let mod = compiledCache.get(full);
  if (!mod) {
    mod = compileComputeModule(full);
    compiledCache.set(full, mod);
  }
  return mod;
}
let cachedUnmutatedApi = null;
export function getOceanRendererApi(transform) {
  return transform
    ? loadOceanRenderer({ transform })
    : (cachedUnmutatedApi ??= loadOceanRenderer());
}
const toDataUrl = (js) =>
  `data:text/javascript;base64,${Buffer.from(js).toString("base64")}`;
let bundleSeq = 0;
export async function loadPackerModule(packerSourceText) {
  const res = await build({
    ...ESBUILD_BASE,
    stdin: {
      contents: packerSourceText,
      resolveDir: SCENE_DIR,
      sourcefile: "OceanVesselWakePacker.ts",
      loader: "ts",
    },
  });
  return import(toDataUrl(`${res.outputFiles[0].text}\n// ${++bundleSeq}`));
}

let cachedGlobeWaterMod = null;
export async function makeMockSceneAndGlobe() {
  if (!cachedGlobeWaterMod) {
    const oceanUrl = pathToFileURL(
      path.join(SCENE_DIR, "GlobeWaterOcean.js"),
    ).href;
    const res = await build({
      ...ESBUILD_BASE,
      entryPoints: [path.join(SCENE_DIR, "GlobeWater.js")],
      plugins: [
        {
          name: "ext-ocean",
          setup: (b) =>
            b.onResolve({ filter: /^\.\/GlobeWaterOcean\.js$/ }, () => ({
              path: oceanUrl,
              external: true,
            })),
        },
      ],
    });
    cachedGlobeWaterMod = await import(toDataUrl(res.outputFiles[0].text));
  }
  const { default: GlobeWater, WaterQualityPreset } = cachedGlobeWaterMod;
  const primitives = [];
  const scene = {
    context: { isWebGPU: true },
    primitives: {
      add(p) {
        primitives.push(p);
        return p;
      },
      remove(p) {
        const i = primitives.indexOf(p);
        if (i >= 0) {
          primitives.splice(i, 1);
          p.destroy?.();
        }
        return i >= 0;
      },
      contains: (p) => primitives.includes(p),
    },
    requestRender() {},
  };
  const globe = {
    ellipsoid: Ellipsoid.WGS84,
    showWaterEffect: true,
    oceanFoamIntensity: 0.65,
    oceanCelestialReflection: true,
  };
  // As on a real Globe: `_water` is the field the engine reads to ask whether a
  // facade exists, and `water` is the accessor an application reads.
  globe._water = new GlobeWater(scene, globe);
  Object.defineProperty(globe, "water", {
    get() {
      return this._water;
    },
  });
  scene.globe = globe;
  return { scene, globe, primitives, WaterQualityPreset };
}

let spectraCache = null;
function getSeededSpectra() {
  if (spectraCache) {
    return spectraCache;
  }
  let seed = 24681357;
  const rnd = () =>
    (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff - 0.5;
  spectraCache = [
    new Float32Array(TOTAL_TEXELS * 4),
    new Float32Array(TOTAL_TEXELS * 4),
  ];
  for (const field of spectraCache) {
    for (let l = 0; l < CASCADES; l++) {
      const g = 1.0 / (1.0 + l * 0.4);
      for (let y = 0; y < N; y++) {
        for (let x = 0; x < N; x++) {
          const k = Math.hypot(x - 128, y - 128) + 1.0;
          const idx = ((l * N + y) * N + x) * 4;
          field[idx] = Math.fround(((rnd() * 0.06) / k) * g);
          field[idx + 1] = Math.fround(((rnd() * 0.06) / k) * g);
        }
      }
    }
  }
  return spectraCache;
}

function resolveMipBindings(dispatch, mipMap) {
  const out = {};
  for (const e of dispatch.entries) {
    const mip = e.view?.baseMipLevel ?? 0;
    if (!e.texture || mip === 0) {
      if (e.texture || e.buffer) {
        out[e.binding] =
          e.texture ??
          (e.snapshotBytes ? { bytes: e.snapshotBytes } : e.buffer);
      }
      continue;
    }
    let mips = mipMap.get(e.texture);
    if (!mips) {
      mips = new Map();
      mipMap.set(e.texture, mips);
    }
    if (!mips.has(mip)) {
      const w = Math.max(1, e.texture.width >> mip),
        h = Math.max(1, e.texture.height >> mip),
        layers = e.texture.depthOrArrayLayers ?? 1;
      mips.set(mip, {
        width: w,
        height: h,
        depthOrArrayLayers: layers,
        format: e.texture.format,
        data: new Float32Array(w * h * layers * 4),
      });
    }
    out[e.binding] = mips.get(mip);
  }
  return out;
}

const TRIG = Float64Array.from({ length: N * 2 }, (_, i) => {
  const a = (2 * Math.PI * (i >> 1)) / N;
  return i & 1 ? Math.sin(a) : Math.cos(a);
});

function computeSparseIdftError(fields, spectra, layers) {
  let maxErr = 0;
  let maxRef = 0;
  for (let f = 0; f < 2; f++) {
    const spec = spectra[f];
    const fld = fields[f];
    for (let l = 0; l < layers; l++) {
      const base = l * N * N * 4;
      for (let yy = 32; yy < N; yy += 96) {
        for (let xx = 32; xx < N; xx += 96) {
          let re = 0;
          let im = 0;
          for (let y = 0; y < N; y++) {
            const yTerm = (y * yy) & 255;
            const row = base + y * N * 4;
            for (let x = 0; x < N; x++) {
              const t = ((x * xx + yTerm) & 255) * 2;
              const i = row + x * 4;
              re += spec[i] * TRIG[t] - spec[i + 1] * TRIG[t + 1];
              im += spec[i] * TRIG[t + 1] + spec[i + 1] * TRIG[t];
            }
          }
          const o = base + (yy * N + xx) * 4;
          maxRef = Math.max(maxRef, Math.abs(re), Math.abs(im));
          maxErr = Math.max(
            maxErr,
            Math.abs(fld[o] - re),
            Math.abs(fld[o + 1] - im),
          );
        }
      }
    }
  }
  return { maxErr, maxRef };
}

let cachedStockham = null;
export async function replayThreeCascadeStockham(opts = {}) {
  const { transform, runMips = false, layers = CASCADES } = opts;
  if (!transform && cachedStockham && (!runMips || cachedStockham.hasMips)) {
    const s = getSeededSpectra();
    return layers === CASCADES
      ? cachedStockham
      : {
          ...cachedStockham,
          idft: computeSparseIdftError(cachedStockham.ifftOut, s, layers),
        };
  }
  const api = await getOceanRendererApi(transform);
  const { device, log } = createRecordingDevice();
  const prim = makeOceanPrimitive();
  const frames = await runOceanFrames(api, device, log, prim, 3);
  const bake = frames.find((f) => f.length > 0);
  assert.ok(bake, "Stockham bake frame must record dispatches");
  const spectra = getSeededSpectra();
  const mipMap = new Map();
  let [ifftOut, dispTexture, slopeTexture] = [null, null, null];
  const executedStages = [];
  for (const d of bake) {
    const bindings = resolveMipBindings(d, mipMap);
    if (d.entryPoint === "evolve") {
      bindings[1].data = Float32Array.from(spectra[0]);
      bindings[2].data = Float32Array.from(spectra[1]);
      continue;
    }
    if (d.entryPoint === "initialSpectrum" || d.entryPoint === "advectFoam") {
      continue;
    }
    if (d.entryPoint === "merge" && !ifftOut) {
      ifftOut = [0, 1].map((i) => Float32Array.from(bindings[i].data));
      dispTexture = d.entries.find((e) => e.binding === 2).texture;
      slopeTexture = d.entries.find((e) => e.binding === 4).texture;
      if (!runMips) {
        break;
      }
    }
    const wg = d.entryPoint.endsWith("Stockham")
      ? [d.workgroups[0], layers, d.workgroups[2]]
      : d.workgroups;
    const withPrelude =
      d.entryPoint === "merge" || d.entryPoint === "spdDownsample4Mips";
    getComputeKernel(d.code.replace(/\r\n/g, "\n"), { withPrelude }).dispatch(
      d.entryPoint,
      bindings,
      wg,
    );
    executedStages.push({ entryPoint: d.entryPoint, workgroups: d.workgroups });
  }
  assert.ok(ifftOut);
  const idft = computeSparseIdftError(ifftOut, spectra, layers);
  const out = {
    ifftOut,
    idft,
    dispTexture,
    slopeTexture,
    mipMap,
    executedStages,
    hasMips: runMips,
  };
  if (!transform && layers === CASCADES) {
    cachedStockham = out;
  }
  return out;
}
