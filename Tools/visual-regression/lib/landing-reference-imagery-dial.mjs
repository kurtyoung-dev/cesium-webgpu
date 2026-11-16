// landing-reference-imagery-dial.mjs — deterministic procedural checker/tile-coordinate imagery for landing cells.
// @purpose Companion stage helper (0 edits to landing-cell-stage.mjs) providing deterministic cross-renderer RGBA checker + tile-coordinate imagery (buildCheckerTilePixels, applyReferenceCheckerImageryInPage, stageReferenceCheckerImagery) so maskless/ellipsoid dive and parity cells carry reproducible spatial texture on both WebGL and WebGPU (DX-KIT-REFERENCE-IMAGERY-DIAL).
// @status ACTIVE

/**
 * Deterministically synthesize an RGBA checker + tile-coordinate pixel buffer
 * (`tileSize * tileSize * 4` bytes) for quadtree tile `(level, x, y)`.
 *
 * Pure function: self-contained so its `.toString()` can be evaluated inside a
 * browser realm without referencing Node module bindings.
 *
 * @param {{x?: number, y?: number, level?: number, tileSize?: number, cellsPerSide?: number}} [options]
 * @returns {Uint8ClampedArray}
 */
export function buildCheckerTilePixels({
  x = 0,
  y = 0,
  level = 0,
  tileSize = 64,
  cellsPerSide = 8,
} = {}) {
  const size = Math.max(2, Math.trunc(tileSize));
  const cells = Math.max(2, Math.trunc(cellsPerSide));
  const tx = Math.trunc(x);
  const ty = Math.trunc(y);
  const tl = Math.max(0, Math.trunc(level));
  const out = new Uint8ClampedArray(size * size * 4);

  // Deterministic integer mix of (level, x, y) so neighbouring tiles remain
  // visually distinct while repeating bit-for-bit across WebGL and WebGPU.
  const tileHash =
    (((tx * 73856093) ^ (ty * 19349663) ^ ((tl + 1) * 83492791)) >>> 0) & 0xff;
  const tileBiasR = (tileHash & 0x0f) * 3;
  const tileBiasG = ((tileHash >> 4) & 0x0f) * 3;

  for (let py = 0; py < size; py += 1) {
    const cellY = Math.floor((py * cells) / size);
    const vRamp = Math.round((py / (size - 1)) * 36);
    const borderY = py === 0 || py === size - 1;
    for (let px = 0; px < size; px += 1) {
      const cellX = Math.floor((px * cells) / size);
      const uRamp = Math.round((px / (size - 1)) * 36);
      const border = borderY || px === 0 || px === size - 1;
      const parity = (cellX + cellY + tx + ty) & 1;
      const idx = (py * size + px) * 4;
      if (border) {
        out[idx] = Math.min(255, 214 + (tl % 5) * 8);
        out[idx + 1] = Math.min(255, 168 + tileBiasG);
        out[idx + 2] = 68;
      } else if (parity === 0) {
        out[idx] = Math.min(255, 42 + tileBiasR + uRamp);
        out[idx + 1] = Math.min(255, 92 + tileBiasG + vRamp);
        out[idx + 2] = Math.min(255, 138 + ((tl * 11) % 48));
      } else {
        out[idx] = Math.min(255, 148 + tileBiasR + (uRamp >> 1));
        out[idx + 1] = Math.min(255, 176 + tileBiasG + (vRamp >> 1));
        out[idx + 2] = Math.min(255, 198 + ((tl * 7) % 36));
      }
      out[idx + 3] = 255;
    }
  }
  return out;
}

/**
 * PAGE SIDE. Install a deterministic procedural checker imagery layer on the
 * page's `viewer.scene.imageryLayers`. Receives `builderSource` via payload so
 * no Node closure crosses `page.evaluate`.
 *
 * @param {{tileSize?: number, cellsPerSide?: number, maximumLevel?: number, removeExisting?: boolean, alpha?: number, builderSource: string}} payload
 * @returns {{applied: boolean, layerCount: number, tileSize: number, cellsPerSide: number, maximumLevel: number, reason?: string}}
 */
export function applyReferenceCheckerImageryInPage(payload) {
  const tileSize = Math.max(2, Math.trunc(payload?.tileSize ?? 64));
  const cellsPerSide = Math.max(2, Math.trunc(payload?.cellsPerSide ?? 8));
  const maximumLevel = Math.max(0, Math.trunc(payload?.maximumLevel ?? 18));
  const removeExisting = payload?.removeExisting !== false;
  const alpha = Number(payload?.alpha ?? 1.0);
  // eslint-disable-next-line no-new-func
  const buildPixels = new Function(
    "opts",
    `return (${payload.builderSource})(opts);`,
  );

  const root = /** @type {any} */ (globalThis);
  const viewer = root.viewer;
  const C = root.Cesium;
  if (!viewer?.scene?.imageryLayers || !C?.GeographicTilingScheme) {
    return {
      applied: false,
      layerCount: viewer?.scene?.imageryLayers?.length ?? 0,
      tileSize,
      cellsPerSide,
      maximumLevel,
      reason:
        "viewer.scene.imageryLayers or Cesium.GeographicTilingScheme missing",
    };
  }

  const layers = viewer.scene.imageryLayers;
  if (removeExisting) {
    layers.removeAll(false);
  }

  const tilingScheme = new C.GeographicTilingScheme();
  const errorEvent = C.Event ? new C.Event() : { addEventListener() {} };
  const doc = root.document;

  const provider = {
    ready: true,
    tilingScheme,
    rectangle: tilingScheme.rectangle,
    tileWidth: tileSize,
    tileHeight: tileSize,
    minimumLevel: 0,
    maximumLevel,
    hasAlphaChannel: false,
    errorEvent,
    credit: undefined,
    tileDiscardPolicy: undefined,
    proxy: undefined,
    getTileCredits() {
      return [];
    },
    pickFeatures() {
      return undefined;
    },
    requestImage(x, y, level) {
      // The engine calls `.then` on the result and treats `undefined` as
      // "postpone and ask again", so this always returns a Promise: resolved
      // with the painted canvas, or rejected when no 2d canvas exists.
      const hasDocument = doc && typeof doc.createElement === "function";
      const scratch = hasDocument ? doc.createElement("canvas") : null;
      if (scratch) {
        scratch.width = tileSize;
        scratch.height = tileSize;
      }
      const ctx2d = scratch ? scratch.getContext("2d") : null;
      if (!ctx2d) {
        return Promise.reject(
          new Error("reference imagery dial: no 2d canvas"),
        );
      }
      const pixels = buildPixels({ x, y, level, tileSize, cellsPerSide });
      const img =
        typeof root.ImageData === "function"
          ? new root.ImageData(pixels, tileSize, tileSize)
          : ctx2d.createImageData(tileSize, tileSize);
      if (img.data !== pixels) {
        img.data.set(pixels);
      }
      ctx2d.putImageData(img, 0, 0);
      return Promise.resolve(scratch);
    },
  };

  const layer = layers.addImageryProvider(provider);
  if (layer && Number.isFinite(alpha)) {
    layer.alpha = alpha;
  }
  viewer.scene.requestRender?.();

  return {
    applied: layers.length >= 1,
    layerCount: layers.length,
    tileSize,
    cellsPerSide,
    maximumLevel,
  };
}

/**
 * NODE SIDE. Stage deterministic checker/tile-coordinate reference imagery on
 * `page` without modifying `landing-cell-stage.mjs`.
 *
 * @param {{page: {evaluate: Function}, tileSize?: number, cellsPerSide?: number, maximumLevel?: number, removeExisting?: boolean, alpha?: number}} args
 * @returns {Promise<{applied: boolean, layerCount: number, tileSize: number, cellsPerSide: number, maximumLevel: number, reason?: string}>}
 */
export async function stageReferenceCheckerImagery({
  page,
  tileSize = 64,
  cellsPerSide = 8,
  maximumLevel = 18,
  removeExisting = true,
  alpha = 1.0,
}) {
  return page.evaluate(applyReferenceCheckerImageryInPage, {
    tileSize,
    cellsPerSide,
    maximumLevel,
    removeExisting,
    alpha,
    builderSource: buildCheckerTilePixels.toString(),
  });
}
