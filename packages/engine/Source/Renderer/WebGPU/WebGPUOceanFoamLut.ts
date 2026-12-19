/// <reference types="@webgpu/types" />
/**
 * Procedural per-device tileable cellular sea-foam LUT (`128x128`, 4 mips,
 * `rgba8unorm`, ~85 KiB) and shared clamp-to-edge linear sampler for
 * {@link WebGPUOceanRenderer}.
 *
 * Replaces per-pixel 4-octave procedural Voronoi ALU with one filtered lookup:
 *   - R: multi-scale cellular F2-F1 bubble web lace (crisp Decima-style filaments)
 *   - G: high-frequency aerated micro-froth / fizz
 *   - B: wind-aligned Langmuir foam streak modulation
 *   - A: breaking-crest & shoreline spume breakup mask
 *
 * @private
 */
import { alignBytesPerRow256 } from "./WebGPUAlignmentAndMathUtils.js";
import { gpuData } from "./webgpuTypeHelpers.js";

export const OCEAN_FOAM_LUT_SIZE = 256;
export const OCEAN_FOAM_LUT_MIPS = 5;

interface DeviceOceanFoamLutState {
  texture: GPUTexture;
  view: GPUTextureView;
  clampSampler: GPUSampler;
}

const deviceLutMap = new WeakMap<GPUDevice, DeviceOceanFoamLutState>();
let cachedMipLevels: Uint8Array[] | null = null;

function hash22Fast(ix: number, iy: number, seed: number): number {
  let h =
    (Math.imul(ix | 0, 374761393) +
      Math.imul(iy | 0, 668265263) +
      Math.imul(seed | 0, 1442695041)) |
    0;
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return h ^ (h >>> 16);
}

function periodicWorley(
  u: number,
  v: number,
  cells: number,
  seed: number,
): [number, number] {
  const px = u * cells;
  const py = v * cells;
  const cx = Math.floor(px);
  const cy = Math.floor(py);
  let f1Sq = 1e9;
  let f2Sq = 1e9;
  const inv65535 = 1.0 / 65535.0;
  for (let dy = -1; dy <= 1; dy++) {
    let ny = cy + dy;
    if (ny < 0) {
      ny += cells;
    } else if (ny >= cells) {
      ny -= cells;
    }
    for (let dx = -1; dx <= 1; dx++) {
      let nx = cx + dx;
      if (nx < 0) {
        nx += cells;
      } else if (nx >= cells) {
        nx -= cells;
      }
      const h = hash22Fast(nx, ny, seed);
      const jx = (h & 0xffff) * inv65535;
      const jy = ((h >>> 16) & 0xffff) * inv65535;
      const rx = cx + dx + 0.14 + 0.72 * jx - px;
      const ry = cy + dy + 0.14 + 0.72 * jy - py;
      const dSq = rx * rx + ry * ry;
      if (dSq < f1Sq) {
        f2Sq = f1Sq;
        f1Sq = dSq;
      } else if (dSq < f2Sq) {
        f2Sq = dSq;
      }
    }
  }
  return [Math.sqrt(f1Sq), Math.sqrt(f2Sq)];
}

function clamp01(x: number): number {
  return x <= 0.0 ? 0.0 : x >= 1.0 ? 1.0 : x;
}

function smoothstep(e0: number, e1: number, x: number): number {
  const t = clamp01((x - e0) / (e1 - e0));
  return t * t * (3.0 - 2.0 * t);
}

function buildFoamLutMips(): Uint8Array[] {
  if (cachedMipLevels) {
    return cachedMipLevels;
  }
  const size = OCEAN_FOAM_LUT_SIZE;
  const level0 = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y++) {
    const v = (y + 0.5) / size;
    for (let x = 0; x < size; x++) {
      const u = (x + 0.5) / size;
      // Periodic turbulent domain warp bends straight Voronoi bisectors into
      // organic feathery sea-foam cobweb filaments with zero tile-boundary seams.
      const tau = Math.PI * 2.0;
      const wu =
        u +
        0.052 * Math.sin(tau * (v * 2.0 + u)) +
        0.024 * Math.cos(tau * (u * 4.0 - v * 3.0)) +
        0.011 * Math.sin(tau * (v * 7.0 + u * 5.0));
      const wv =
        v +
        0.052 * Math.cos(tau * (u * 2.0 - v)) +
        0.024 * Math.sin(tau * (v * 4.0 + u * 3.0)) +
        0.011 * Math.cos(tau * (u * 7.0 - v * 5.0));
      const uu = wu - Math.floor(wu);
      const vv = wv - Math.floor(wv);
      // Multi-scale cellular cobweb lace (F2 - F1 warped ridges = fine wispy
      // foam veins; cell interiors drop cleanly to 0.0 open dark-water holes).
      const [f1a, f2a] = periodicWorley(uu, vv, 12, 1.0);
      const [f1b, f2b] = periodicWorley(
        (uu + 0.31) % 1.0,
        (vv + 0.19) % 1.0,
        24,
        7.0,
      );
      const [f1c, f2c] = periodicWorley(
        (uu + 0.13) % 1.0,
        (vv + 0.47) % 1.0,
        44,
        19.0,
      );
      const veinA = 1.0 - smoothstep(0.008, 0.095, f2a - f1a);
      const veinB = 1.0 - smoothstep(0.01, 0.118, f2b - f1b);
      const veinC = 1.0 - smoothstep(0.018, 0.17, f2c - f1c);
      const holeVoid = smoothstep(0.14, 0.44, f1a);
      const lace = clamp01(
        Math.max(veinA * 0.96, veinB * 0.72 * holeVoid) +
          veinC * 0.28 * (0.28 + 0.72 * veinA),
      );
      const microFroth = clamp01(
        veinC * 0.74 + 0.26 * (1.0 - smoothstep(0.05, 0.3, f1c)),
      );
      // Wind-aligned Langmuir foam streak lanes with crisp open dark troughs
      const warp =
        Math.sin(u * Math.PI * 4.0 + Math.cos(v * Math.PI * 6.0) * 1.45) * 0.9 +
        Math.sin(u * Math.PI * 10.0 - v * Math.PI * 4.0) * 0.35;
      const laneWave =
        0.5 +
        0.4 * Math.sin(v * Math.PI * 12.0 + warp * 1.25) +
        0.16 * Math.cos(v * Math.PI * 24.0 - u * Math.PI * 6.0);
      const streak = smoothstep(0.36, 0.86, laneWave);
      // Organic breaking-crest & swash spume breakup
      const spume = clamp01(lace * 0.74 + microFroth * 0.26);

      const idx = (y * size + x) * 4;
      level0[idx] = Math.round(lace * 255);
      level0[idx + 1] = Math.round(microFroth * 255);
      level0[idx + 2] = Math.round(streak * 255);
      level0[idx + 3] = Math.round(spume * 255);
    }
  }

  const mips: Uint8Array[] = [level0];
  let prev = level0;
  let prevDim = size;
  for (let m = 1; m < OCEAN_FOAM_LUT_MIPS; m++) {
    const dim = prevDim >> 1;
    const dst = new Uint8Array(dim * dim * 4);
    for (let y = 0; y < dim; y++) {
      const sy = y * 2;
      for (let x = 0; x < dim; x++) {
        const sx = x * 2;
        const i00 = (sy * prevDim + sx) * 4;
        const i10 = (sy * prevDim + sx + 1) * 4;
        const i01 = ((sy + 1) * prevDim + sx) * 4;
        const i11 = ((sy + 1) * prevDim + sx + 1) * 4;
        const o = (y * dim + x) * 4;
        for (let c = 0; c < 4; c++) {
          dst[o + c] =
            (prev[i00 + c] +
              prev[i10 + c] +
              prev[i01 + c] +
              prev[i11 + c] +
              2) >>
            2;
        }
      }
    }
    mips.push(dst);
    prev = dst;
    prevDim = dim;
  }
  cachedMipLevels = mips;
  return mips;
}

function writeMipPadded(
  device: GPUDevice,
  texture: GPUTexture,
  mipLevel: number,
  dim: number,
  bytes: Uint8Array,
): void {
  const tightRow = dim * 4;
  const alignedRow = alignBytesPerRow256(tightRow);
  let upload = bytes;
  if (alignedRow !== tightRow) {
    upload = new Uint8Array(alignedRow * dim);
    for (let y = 0; y < dim; y++) {
      upload.set(
        bytes.subarray(y * tightRow, (y + 1) * tightRow),
        y * alignedRow,
      );
    }
  }
  device.queue.writeTexture(
    { texture, mipLevel, origin: { x: 0, y: 0, z: 0 } },
    gpuData(upload),
    { offset: 0, bytesPerRow: alignedRow, rowsPerImage: dim },
    { width: dim, height: dim, depthOrArrayLayers: 1 },
  );
}

/**
 * Returns the shared per-device tileable cellular foam-lace LUT view and
 * clamp-to-edge linear sampler (for octahedral probes).
 */
export function resolveOceanFoamLutResources(device: GPUDevice): {
  foamLutView: GPUTextureView;
  clampSampler: GPUSampler;
} {
  let state = deviceLutMap.get(device);
  if (!state) {
    const texture = device.createTexture({
      label: "Ocean cellular foam-lace LUT (256x256)",
      size: {
        width: OCEAN_FOAM_LUT_SIZE,
        height: OCEAN_FOAM_LUT_SIZE,
        depthOrArrayLayers: 1,
      },
      mipLevelCount: OCEAN_FOAM_LUT_MIPS,
      format: "rgba8unorm",
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
    });
    const mips = buildFoamLutMips();
    let dim = OCEAN_FOAM_LUT_SIZE;
    for (let m = 0; m < OCEAN_FOAM_LUT_MIPS; m++) {
      writeMipPadded(device, texture, m, dim, mips[m]);
      dim >>= 1;
    }
    const view = texture.createView({
      label: "Ocean cellular foam-lace LUT view",
      dimension: "2d",
    });
    const clampSampler = device.createSampler({
      label: "Ocean clamp linear sampler",
      magFilter: "linear",
      minFilter: "linear",
      mipmapFilter: "linear",
      addressModeU: "clamp-to-edge",
      addressModeV: "clamp-to-edge",
    });
    state = { texture, view, clampSampler };
    deviceLutMap.set(device, state);
  }
  return { foamLutView: state.view, clampSampler: state.clampSampler };
}

/** Releases the per-device cellular foam-lace LUT on device teardown. */
export function releaseOceanFoamLutResources(device: GPUDevice | null): void {
  if (!device) {
    return;
  }
  const state = deviceLutMap.get(device);
  if (!state) {
    return;
  }
  try {
    state.texture.destroy();
  } catch {
    // Lost-device handle may throw on destroy.
  }
  deviceLutMap.delete(device);
}
