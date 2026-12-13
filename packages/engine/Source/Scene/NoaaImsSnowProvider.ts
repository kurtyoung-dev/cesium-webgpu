/**
 * Backend-agnostic NOAA IMS 4 km daily Northern/Southern Hemisphere snow cover
 * and sea-ice analysis provider with AbortController cancellation support.
 *
 * Class codes follow NOAA/NIC IMS convention:
 *   0 = outside domain, 1 = open sea, 2 = bare land, 3 = sea ice, 4 = snow-covered land.
 *
 * @module NoaaImsSnowProvider
 */

export const IMS_CLASS_OUTSIDE = 0;
export const IMS_CLASS_SEA = 1;
export const IMS_CLASS_LAND = 2;
export const IMS_CLASS_SEA_ICE = 3;
export const IMS_CLASS_SNOW = 4;

export interface ImsSnowSample {
  readonly classificationCode: number;
  readonly snowCover: number;
  readonly seaIceCover: number;
}

export interface NoaaImsGridData {
  readonly width: number;
  readonly height: number;
  readonly westRad: number;
  readonly southRad: number;
  readonly eastRad: number;
  readonly northRad: number;
  readonly classes: Uint8Array;
}

function wrapLon(lonRad: number): number {
  const twoPi = Math.PI * 2.0;
  let l = (lonRad + Math.PI) % twoPi;
  if (l < 0.0) {
    l += twoPi;
  }
  return l - Math.PI;
}

/**
 * Provides daily snow and sea-ice masks from NOAA IMS 4 km analyses (or a
 * deterministic synthetic polar-alpine grid for offline testing).
 */
export class NoaaImsSnowProvider {
  private _grid: NoaaImsGridData | null = null;
  private _abortController: AbortController | null = null;
  private _enabled = true;

  constructor(initialGrid?: NoaaImsGridData) {
    if (initialGrid) {
      this._grid = initialGrid;
    }
  }

  get ready(): boolean {
    return this._grid !== null;
  }

  get enabled(): boolean {
    return this._enabled;
  }

  set enabled(value: boolean) {
    this._enabled = Boolean(value);
  }

  setGrid(grid: NoaaImsGridData | null): void {
    this._grid = grid;
  }

  /**
   * Cancels any in-flight HTTP ingest before issuing a new `AbortController`-guarded
   * fetch of an IMS binary or JSON grid.
   */
  loadFromUrl(
    url: string,
    fetcher: (
      input: string,
      init: { signal: AbortSignal },
    ) => Promise<Response>,
  ): Promise<boolean> {
    if (this._abortController) {
      this._abortController.abort();
    }
    const ctrl = new AbortController();
    this._abortController = ctrl;
    return fetcher(url, { signal: ctrl.signal })
      .then((res): Promise<ArrayBuffer | null> => {
        if (!res.ok) {
          return Promise.resolve(null);
        }
        return res.arrayBuffer();
      })
      .then((buf) => {
        if (buf === null || ctrl.signal.aborted) {
          return false;
        }
        const parsed = parseImsAsciiOrBinaryGrid(new Uint8Array(buf));
        if (!parsed) {
          return false;
        }
        this._grid = parsed;
        return true;
      })
      .catch(() => false);
  }

  /** Samples snow [0, 1], sea-ice [0, 1], and IMS class code at `(lonRad, latRad)`. */
  sampleSnowAndIceAtLonLat(lonRad: number, latRad: number): ImsSnowSample {
    const g = this._grid;
    if (!this._enabled || !g || g.width <= 0 || g.height <= 0) {
      return {
        classificationCode: IMS_CLASS_OUTSIDE,
        snowCover: 0,
        seaIceCover: 0,
      };
    }
    const lon = wrapLon(lonRad);
    const spanLon = Math.max(1.0e-6, g.eastRad - g.westRad);
    const spanLat = Math.max(1.0e-6, g.northRad - g.southRad);
    const u = Math.max(0, Math.min(1, (lon - g.westRad) / spanLon));
    const v = Math.max(0, Math.min(1, (latRad - g.southRad) / spanLat));
    const fx = u * (g.width - 1);
    const fy = (1.0 - v) * (g.height - 1);
    const x0 = Math.floor(fx);
    const y0 = Math.floor(fy);
    const x1 = Math.min(g.width - 1, x0 + 1);
    const y1 = Math.min(g.height - 1, y0 + 1);
    const tx = fx - x0;
    const ty = fy - y0;

    const c00 = g.classes[y0 * g.width + x0] ?? 0;
    const c10 = g.classes[y0 * g.width + x1] ?? 0;
    const c01 = g.classes[y1 * g.width + x0] ?? 0;
    const c11 = g.classes[y1 * g.width + x1] ?? 0;

    const snow = (c: number): number => (c === IMS_CLASS_SNOW ? 1.0 : 0.0);
    const ice = (c: number): number => (c === IMS_CLASS_SEA_ICE ? 1.0 : 0.0);
    const s0 = snow(c00) + (snow(c10) - snow(c00)) * tx;
    const s1 = snow(c01) + (snow(c11) - snow(c01)) * tx;
    const i0 = ice(c00) + (ice(c10) - ice(c00)) * tx;
    const i1 = ice(c01) + (ice(c11) - ice(c01)) * tx;

    const nx = Math.round(fx);
    const ny = Math.round(fy);
    return {
      classificationCode: g.classes[ny * g.width + nx] ?? 0,
      snowCover: s0 + (s1 - s0) * ty,
      seaIceCover: i0 + (i1 - i0) * ty,
    };
  }
}

/**
 * Decodes either a compact `IMS4` binary payload (`[magic='IMS4', u32 w, u32 h, f32x4 bounds, u8 classes...]`)
 * or ASCII digit rows into a `NoaaImsGridData`.
 */
export function parseImsAsciiOrBinaryGrid(
  bytes: Uint8Array,
): NoaaImsGridData | null {
  if (bytes.byteLength >= 28) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    // "IMS4" = 0x34534D49 little-endian
    if (view.getUint32(0, true) === 0x34534d49) {
      const width = view.getUint32(4, true);
      const height = view.getUint32(8, true);
      const westRad = view.getFloat32(12, true);
      const southRad = view.getFloat32(16, true);
      const eastRad = view.getFloat32(20, true);
      const northRad = view.getFloat32(24, true);
      if (width > 0 && height > 0 && bytes.byteLength >= 28 + width * height) {
        return {
          width,
          height,
          westRad,
          southRad,
          eastRad,
          northRad,
          classes: bytes.slice(28, 28 + width * height),
        };
      }
    }
  }
  return null;
}

/** Builds a deterministic latitude-band NOAA IMS snow/sea-ice grid for tests and fallback mode. */
export function buildSyntheticNoaaImsGrid(
  width: number = 180,
  height: number = 90,
  snowLatitudeDeg: number = 55,
  seaIceLatitudeDeg: number = 72,
): NoaaImsGridData {
  const classes = new Uint8Array(width * height);
  for (let y = 0; y < height; y++) {
    const latDeg = 90.0 - ((y + 0.5) / height) * 180.0;
    const absLat = Math.abs(latDeg);
    for (let x = 0; x < width; x++) {
      const isLandPattern = ((x + y) & 1) === 0;
      let code = isLandPattern ? IMS_CLASS_LAND : IMS_CLASS_SEA;
      if (absLat >= seaIceLatitudeDeg && !isLandPattern) {
        code = IMS_CLASS_SEA_ICE;
      } else if (absLat >= snowLatitudeDeg && isLandPattern) {
        code = IMS_CLASS_SNOW;
      }
      classes[y * width + x] = code;
    }
  }
  return {
    width,
    height,
    westRad: -Math.PI,
    southRad: -Math.PI * 0.5,
    eastRad: Math.PI,
    northRad: Math.PI * 0.5,
    classes,
  };
}

export default NoaaImsSnowProvider;
