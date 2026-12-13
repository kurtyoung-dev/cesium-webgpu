/**
 * Permissive-license GPU hydrography mask pyramid builder for replacing the
 * 14-tap RGB heuristic water-mask reconstruction in `GlobeTerrain.wgsl`.
 *
 * Aggregates Natural Earth (`Public Domain`), Overture Maps (`CDLA-Permissive-2.0`),
 * ESA WorldCover (`CC-BY-4.0`), and GEBCO bathymetry grids into mipmapped RGBA8
 * hydrography + encoded bathymetry tiles via the zero-dependency
 * `Core/rasterizeWaterMaskTileKernel` rasterizer. Strictly rejects `ODbL` sources.
 *
 * Strictly free of `Renderer/WebGPU` imports.
 *
 * @module Scene/HydrographyMaskPyramid
 */

import {
  rasterizeWaterMaskTile,
  type RasterizeWaterMaskTileParams,
} from "../Core/rasterizeWaterMaskTileKernel.js";

const HYDROGRAPHY_MAX_DEPTH_M = 11000.0;

export interface HydrographySourceSpec {
  readonly id: string;
  readonly name: string;
  readonly license: "Public-Domain" | "CDLA-Permissive-2.0" | "CC-BY-4.0";
  readonly allowsCommercialStaticEmbed: boolean;
}

/** Permissive-only hydrography & bathymetry sources (strictly zero ODbL). */
export const HYDROGRAPHY_PERMISSIVE_SOURCES: readonly HydrographySourceSpec[] =
  Object.freeze([
    {
      id: "natural-earth-10m",
      name: "Natural Earth 10m Physical Vectors",
      license: "Public-Domain",
      allowsCommercialStaticEmbed: true,
    },
    {
      id: "overture-maps-water",
      name: "Overture Maps Base Water & Bathymetry",
      license: "CDLA-Permissive-2.0",
      allowsCommercialStaticEmbed: true,
    },
    {
      id: "esa-worldcover-80",
      name: "ESA WorldCover 10m Water & Wetlands",
      license: "CC-BY-4.0",
      allowsCommercialStaticEmbed: true,
    },
    {
      id: "gebco-2024-bathymetry",
      name: "GEBCO Gridded Global Bathymetry",
      license: "Public-Domain",
      allowsCommercialStaticEmbed: true,
    },
  ]);

export interface WorldCoverHydroClassification {
  readonly worldCoverClass: number;
  readonly isWater: boolean;
  readonly label: "open-water" | "wetland" | "mangrove" | "land";
  readonly waterTypeCode: number;
  readonly opticalClass: number;
  readonly defaultDepthMeters: number;
}

export interface HydrographyPyramidLevel {
  readonly level: number;
  readonly width: number;
  readonly height: number;
  readonly hydroRgba: Uint8Array;
  readonly bathyRgba: Uint8Array;
}

export interface BuildHydrographyPyramidParams extends RasterizeWaterMaskTileParams {
  sourceId?: string;
  license?: string;
  mipLevels?: number;
  worldCoverClasses?: Uint8Array | readonly number[];
  worldCoverWidth?: number;
  worldCoverHeight?: number;
}

export interface HydrographyPyramidTile {
  readonly sourceId: string;
  readonly baseWidth: number;
  readonly baseHeight: number;
  readonly levels: readonly HydrographyPyramidLevel[];
  readonly waterCoverage: number;
  readonly meanDepthMeters: number;
  readonly hasAuthoritativeHydrography: boolean;
}

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

/**
 * Encodes water depth `[0, 11000] m` into an 8-bit quadratic byte matching
 * `rasterizeWaterMaskTileKernel` (`depth = (b / 255)^2 * 11000`).
 */
export function encodeBathymetryDepthByte(depthMeters: number): number {
  if (!Number.isFinite(depthMeters) || depthMeters <= 0.0) {
    return 0;
  }
  const normalized = Math.sqrt(
    clamp(depthMeters, 0.0, HYDROGRAPHY_MAX_DEPTH_M) / HYDROGRAPHY_MAX_DEPTH_M,
  );
  return Math.round(clamp(normalized, 0.0, 1.0) * 255.0);
}

/** Decodes an 8-bit quadratic bathymetry byte back into linear depth meters. */
export function decodeBathymetryDepthByte(byteVal: number): number {
  if (!Number.isFinite(byteVal) || byteVal <= 0.0) {
    return 0.0;
  }
  const s = clamp(byteVal, 0.0, 255.0) / 255.0;
  return s * s * HYDROGRAPHY_MAX_DEPTH_M;
}

/** Maps ESA WorldCover discrete landcover IDs into hydrography water optical tags. */
export function evaluateWorldCoverHydroClass(
  worldCoverClass: number,
): WorldCoverHydroClassification {
  const code = Math.round(worldCoverClass);
  if (code === 80) {
    return {
      worldCoverClass: 80,
      isWater: true,
      label: "open-water",
      waterTypeCode: 1,
      opticalClass: 2,
      defaultDepthMeters: 18.0,
    };
  }
  if (code === 90) {
    return {
      worldCoverClass: 90,
      isWater: true,
      label: "wetland",
      waterTypeCode: 8,
      opticalClass: 7,
      defaultDepthMeters: 1.5,
    };
  }
  if (code === 95) {
    return {
      worldCoverClass: 95,
      isWater: true,
      label: "mangrove",
      waterTypeCode: 9,
      opticalClass: 8,
      defaultDepthMeters: 2.2,
    };
  }
  return {
    worldCoverClass: code,
    isWater: false,
    label: "land",
    waterTypeCode: 0,
    opticalClass: 0,
    defaultDepthMeters: 0.0,
  };
}

function downsampleRgbaMaxWeightedMask(
  src: Uint8Array,
  srcW: number,
  srcH: number,
): { width: number; height: number; data: Uint8Array } {
  const dstW = Math.max(1, srcW >> 1);
  const dstH = Math.max(1, srcH >> 1);
  const dst = new Uint8Array(dstW * dstH * 4);
  for (let y = 0; y < dstH; y++) {
    const sy0 = Math.min(srcH - 1, y * 2);
    const sy1 = Math.min(srcH - 1, sy0 + 1);
    for (let x = 0; x < dstW; x++) {
      const sx0 = Math.min(srcW - 1, x * 2);
      const sx1 = Math.min(srcW - 1, sx0 + 1);
      const idx00 = (sy0 * srcW + sx0) * 4;
      const idx10 = (sy0 * srcW + sx1) * 4;
      const idx01 = (sy1 * srcW + sx0) * 4;
      const idx11 = (sy1 * srcW + sx1) * 4;

      const rSum = src[idx00] + src[idx10] + src[idx01] + src[idx11];
      // Preserve dominant discrete water/optical tags from the deepest/wettest texel.
      let dom = idx00;
      if (src[idx10] > src[dom]) {
        dom = idx10;
      }
      if (src[idx01] > src[dom]) {
        dom = idx01;
      }
      if (src[idx11] > src[dom]) {
        dom = idx11;
      }

      const outIdx = (y * dstW + x) * 4;
      dst[outIdx + 0] = Math.round(rSum * 0.25);
      dst[outIdx + 1] = src[dom + 1];
      dst[outIdx + 2] = Math.round(
        (src[idx00 + 2] + src[idx10 + 2] + src[idx01 + 2] + src[idx11 + 2]) *
          0.25,
      );
      dst[outIdx + 3] = Math.round(
        (src[idx00 + 3] + src[idx10 + 3] + src[idx01 + 3] + src[idx11 + 3]) *
          0.25,
      );
    }
  }
  return { width: dstW, height: dstH, data: dst };
}

/**
 * Builds a CPU/GPU-ready mipmapped hydrography mask + bathymetry tile pyramid
 * from permissive hydrography vectors, GEBCO grids, and ESA WorldCover masks.
 */
export function buildHydrographyPyramidTile(
  params: BuildHydrographyPyramidParams,
): HydrographyPyramidTile {
  const sourceId = params.sourceId ?? "overture-maps-water";
  const license = (params.license ?? "").toLowerCase();
  if (license.includes("odbl")) {
    throw new Error(
      `Hydrography source '${sourceId}' uses disallowed ODbL license`,
    );
  }

  const width = Math.max(2, Math.round(params.width));
  const height = Math.max(2, Math.round(params.height));
  let baseRgbaHydro = params.baseRgbaHydro
    ? new Uint8Array(params.baseRgbaHydro)
    : undefined;

  if (
    params.worldCoverClasses &&
    (params.worldCoverWidth ?? 0) > 0 &&
    (params.worldCoverHeight ?? 0) > 0
  ) {
    const wcW = Math.round(params.worldCoverWidth!);
    const wcH = Math.round(params.worldCoverHeight!);
    if (!baseRgbaHydro || baseRgbaHydro.length < width * height * 4) {
      baseRgbaHydro = new Uint8Array(width * height * 4);
    }
    for (let y = 0; y < height; y++) {
      const sy = Math.min(wcH - 1, Math.floor(((y + 0.5) / height) * wcH));
      for (let x = 0; x < width; x++) {
        const sx = Math.min(wcW - 1, Math.floor(((x + 0.5) / width) * wcW));
        const wcInfo = evaluateWorldCoverHydroClass(
          params.worldCoverClasses[sy * wcW + sx] ?? 0,
        );
        if (wcInfo.isWater) {
          const out = (y * width + x) * 4;
          baseRgbaHydro[out + 0] = Math.max(baseRgbaHydro[out + 0], 255);
          baseRgbaHydro[out + 1] =
            (wcInfo.waterTypeCode & 15) | ((wcInfo.opticalClass & 15) << 4);
          if (baseRgbaHydro[out + 2] === 0) {
            baseRgbaHydro[out + 2] = encodeBathymetryDepthByte(
              wcInfo.defaultDepthMeters,
            );
          }
        }
      }
    }
  }

  const raster = rasterizeWaterMaskTile({
    ...params,
    width,
    height,
    baseRgbaHydro,
  });

  const baseHydro = new Uint8Array(raster.hydroBuffer);
  const baseBathy = new Uint8Array(raster.bathyBuffer);

  let waterCount = 0;
  let depthSum = 0.0;
  const pixelCount = width * height;
  for (let i = 0; i < pixelCount; i++) {
    const maskByte = baseHydro[i * 4];
    if (maskByte >= 128) {
      waterCount += 1;
    }
    const q16 = (baseBathy[i * 4] << 8) | baseBathy[i * 4 + 1];
    depthSum += q16 * 0.2;
  }

  const maxLevels = clamp(Math.round(params.mipLevels ?? 4), 1, 8);
  const levels: HydrographyPyramidLevel[] = [
    {
      level: 0,
      width,
      height,
      hydroRgba: baseHydro,
      bathyRgba: baseBathy,
    },
  ];

  let curW = width;
  let curH = height;
  let curHydro: Uint8Array = baseHydro;
  let curBathy: Uint8Array = baseBathy;
  for (let lvl = 1; lvl < maxLevels && (curW > 1 || curH > 1); lvl++) {
    const nextHydro = downsampleRgbaMaxWeightedMask(curHydro, curW, curH);
    const nextBathy = downsampleRgbaMaxWeightedMask(curBathy, curW, curH);
    curW = nextHydro.width;
    curH = nextHydro.height;
    curHydro = nextHydro.data;
    curBathy = nextBathy.data;
    levels.push({
      level: lvl,
      width: curW,
      height: curH,
      hydroRgba: curHydro,
      bathyRgba: curBathy,
    });
  }

  const knownSource = HYDROGRAPHY_PERMISSIVE_SOURCES.some(
    (s) => s.id === sourceId,
  );
  return {
    sourceId,
    baseWidth: width,
    baseHeight: height,
    levels,
    waterCoverage: pixelCount > 0 ? waterCount / pixelCount : 0.0,
    meanDepthMeters: pixelCount > 0 ? depthSum / pixelCount : 0.0,
    hasAuthoritativeHydrography: knownSource && levels.length > 0,
  };
}

/**
 * Returns `true` when the terrain/water shader can bypass the legacy 14-tap
 * RGB heuristic water-mask reconstruction and consume the GPU pyramid directly.
 */
export function shouldBypassHeuristicWaterMask(
  tile:
    | Pick<HydrographyPyramidTile, "hasAuthoritativeHydrography" | "levels">
    | null
    | undefined,
): boolean {
  return (
    tile !== null &&
    tile !== undefined &&
    tile.hasAuthoritativeHydrography === true &&
    tile.levels.length > 0 &&
    tile.levels[0].hydroRgba.byteLength >= 4
  );
}
