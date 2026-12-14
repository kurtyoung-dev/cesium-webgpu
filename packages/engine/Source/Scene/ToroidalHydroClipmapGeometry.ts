/**
 * Quality presets and strip geometry of the toroidal hydrography clipmap: the
 * ring-size and texel ladders of each preset, and the split of a world-space
 * strip into the wrapped sub-rectangles a ring texture is written in.
 * @module Scene/ToroidalHydroClipmapGeometry
 */
/** Ring size of the `"medium"` quality preset (10 MiB VRAM). */
export const HYDRO_CLIPMAP_MEDIUM_RING_TEXELS = 512;

/**
 * Per-ring texel sizes (metres) of the `"medium"` 512x512 (10 MiB VRAM)
 * preset. Tighter inner steps preserve mid-field coastal and island sharpness
 * while Ring 4 reaches +-410 km for orbital handoff. A clipmap built without a
 * preset or ladder keeps the geometric 15 m x 4^r ladder.
 */
export const HYDRO_CLIPMAP_DEFAULT_RING_TEXEL_METERS = Object.freeze([
  15.0, 40.0, 110.0, 360.0, 1600.0,
]);

export const HydroClipmapQualityPreset = Object.freeze({
  LOW: "low",
  MEDIUM: "medium",
  HIGH: "high",
  ULTRA: "ultra",
} as const);

export type HydroClipmapQualityPresetValue =
  (typeof HydroClipmapQualityPreset)[keyof typeof HydroClipmapQualityPreset];

export function resolveHydroClipmapPresetOptions(
  preset: HydroClipmapQualityPresetValue | string | undefined,
): {
  ringSizeTexels: number;
  ringTexelMeters?: readonly number[];
  baseTexelMeters?: number;
  ringScaleFactor?: number;
} {
  const key =
    typeof preset === "string" ? preset.trim().toLowerCase() : "medium";
  if (key === HydroClipmapQualityPreset.LOW) {
    return {
      ringSizeTexels: 256,
      ringTexelMeters: [20.0, 60.0, 180.0, 600.0, 2400.0],
    };
  }
  if (key === HydroClipmapQualityPreset.HIGH) {
    return {
      ringSizeTexels: 896,
      baseTexelMeters: 15.0,
      ringScaleFactor: 4.0,
    };
  }
  if (key === HydroClipmapQualityPreset.ULTRA) {
    return {
      ringSizeTexels: 1024,
      baseTexelMeters: 15.0,
      ringScaleFactor: 4.0,
    };
  }
  return {
    ringSizeTexels: HYDRO_CLIPMAP_MEDIUM_RING_TEXELS,
    ringTexelMeters: HYDRO_CLIPMAP_DEFAULT_RING_TEXEL_METERS,
  };
}

const TWO_PI = Math.PI * 2.0;

export type PendingWorldStrip = Record<
  "ringIndex" | "worldX" | "worldY" | "width" | "height",
  number
> & { isFullRing: boolean };
export type PhysicalSubRect = Record<
  "dstX" | "dstY" | "width" | "height" | "worldX" | "worldY",
  number
> & { isFullRing: boolean; completesFullRing: boolean };

export const positiveMod = (v: number, m: number): number => ((v % m) + m) % m;
export const wrapClipmapLongitudeDelta = (d: number): number =>
  d - Math.round(d / TWO_PI) * TWO_PI;

export function splitWorldStripIntoToroidalSubRects(
  wx: number,
  wy: number,
  w: number,
  h: number,
  sz: number,
  full: boolean,
): PhysicalSubRect[] {
  if (w <= 0 || h <= 0) {
    return [];
  }
  const sx = positiveMod(wx, sz);
  const sy = positiveMod(wy, sz);
  const xs =
    sx + w <= sz
      ? [{ dstX: sx, subW: w, wx }]
      : [
          { dstX: sx, subW: sz - sx, wx },
          { dstX: 0, subW: w - (sz - sx), wx: wx + sz - sx },
        ];
  const ys =
    sy + h <= sz
      ? [{ dstY: sy, subH: h, wy }]
      : [
          { dstY: sy, subH: sz - sy, wy },
          { dstY: 0, subH: h - (sz - sy), wy: wy + sz - sy },
        ];
  const out: PhysicalSubRect[] = [];
  for (const y of ys) {
    for (const x of xs) {
      out.push({
        dstX: x.dstX,
        dstY: y.dstY,
        width: x.subW,
        height: y.subH,
        worldX: x.wx,
        worldY: y.wy,
        isFullRing: full,
        completesFullRing: false,
      });
    }
  }
  if (full && out.length > 0) {
    out[out.length - 1].completesFullRing = true;
  }
  return out;
}

export function computeToroidalDirtyWorldStrips(
  ringIndex: number,
  prevWx: number,
  prevWy: number,
  nextWx: number,
  nextWy: number,
  sz: number,
  wasInit: boolean,
): PendingWorldStrip[] {
  const dx = nextWx - prevWx;
  const dy = nextWy - prevWy;
  if (!wasInit || Math.abs(dx) >= sz || Math.abs(dy) >= sz) {
    return [
      {
        ringIndex,
        worldX: nextWx,
        worldY: nextWy,
        width: sz,
        height: sz,
        isFullRing: true,
      },
    ];
  }
  if (dx === 0 && dy === 0) {
    return [];
  }
  const out: PendingWorldStrip[] = [];
  if (dx !== 0) {
    out.push({
      ringIndex,
      worldX: dx > 0 ? prevWx + sz : nextWx,
      worldY: nextWy,
      width: Math.abs(dx),
      height: sz,
      isFullRing: false,
    });
  }
  const remW = sz - Math.abs(dx);
  const remWx = dx < 0 ? nextWx - dx : nextWx;
  if (dy !== 0 && remW > 0) {
    out.push({
      ringIndex,
      worldX: remWx,
      worldY: dy > 0 ? prevWy + sz : nextWy,
      width: remW,
      height: Math.abs(dy),
      isFullRing: false,
    });
  }
  return out;
}
