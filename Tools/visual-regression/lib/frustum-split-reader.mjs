// frustum-split-reader.mjs - the multi-frustum split of the last rendered frame, the screen rows where each split
// crosses a horizontal plane under the camera, and the projection the FFT ocean packed for each slice it drew in.
// @purpose Page reader for the landing probe's water proof cells (`frustumSplits: true` on a cell): after the capture it reads `frameState.frustumSplits`, the camera frustum and the per-frustum command buckets (`scene._view.frustumCommandsList`: GLOBE and OPAQUE counts, whether an `_isOceanSurface` command is binned there), finds for each interior split the first screen row (centre column, from the top) whose ray meets the sea plane (the ocean anchor height) and the ground plane (the globe height under the camera) nearer than that split, decodes the near and far each ocean slice's packed camera projection implies (`_webgpuCache.cameraUniformData` and `sliceSlots`), and reads the packed scene depth the last frame left at the rows the crossings name plus every 40th row; the pure parts (`decodeProjectionNearFar`, `firstRowNearer`, `decodePackedDepth`, `sampleRows`) are exported and spec'd, `pageReadFrustumSplits` is the page side (never throws), `readFrustumSplits` the Node-side caller.
// @status ACTIVE
// @module frustum-split-reader
//
// Signed: Eastbight (water-kit round 3). From the diagnostician's candidate reader (the water Edge job, second
// sitting, which ran it in a browser on its own tree); changed as the round's plan says: the pure parts are exported
// and spec'd, the sampled depth rows follow the crossings, and the depth decode uses each frustum's own near and far.
// It measures, it judges nothing, and no verdict reads the depth samples.
//
// FIELDS READ. `scene.frameState.frustumSplits` (Scene/View.js: `frustumSplits[j] = frustumCommandsList[j].near`,
// the last entry the last far), `scene._view.frustumCommandsList[j].{near, far, indices, commands}` (index 0 is the
// NEAREST frustum; the WebGPU loop executes them far to near with execution index i = numFrustums - 1 - j,
// Renderer/WebGPU/WebGPUSceneRendererFrustumLoop.ts), `scene.camera.frustum.{near, far, fovy}`,
// `scene.globe._water._ocean._primitive` (`_anchorHeightM`, `_webgpuCache`), `scene._picking.getPickDepth(scene, 0)`
// (`readDepthAsync`, Scene/PickDepth.js). A tree without one of them reads that part unavailable with the reason.
//
// THE ROWS. For a plane of height h (metres above the ellipsoid, normal the geodetic normal at the camera's
// subpoint) the reader casts `camera.getPickRay` through the centre column of every row, intersects the plane and
// takes the eye depth `dot(hit - camera.positionWC, camera.directionWC)`, the quantity the frustum split cuts. For
// each interior split it reports the first row from the top whose depth is below the split: every row below it on
// that plane lies in a nearer frustum. A plane that never reaches the split in the frame reads null.
//
// THE OCEAN SLICES. The ocean's camera block is 44 floats, the first 16 the column-major projection times the eye
// rotation (`packOceanCameraUniforms`, Renderer/WebGPU/WebGPUOceanDrawUniforms.ts: the view with its translation
// zeroed). Row 2 of that product is A * (view row 2) + (0, 0, 0, B) and row 3 is -(view row 2), so
// A = -dot(row2.xyz, row3.xyz) and B = m[14]. For a [0, 1] clip-z projection A = -f / (f - n), B = -f n / (f - n):
// n = B / A, f = B / (A + 1). For a [-1, 1] one A = -(f + n) / (f - n), B = -2 f n / (f - n): n = B / (A - 1),
// f = B / (A + 1). Both readings are given; the slice tail's own near and far (ocean floats 51 and 55) are given
// beside them.
//
// THE PACKED DEPTH. The scene depth the last frame left is read per row at three columns through PickDepth's own
// queued readback (bottom-left origin). A hyperbolic [0, 1] depth of a frustum [n, f] is z = f (d - n) / (d (f - n))
// for an eye depth d, so d = n f / (f - z (f - n)); each sample is decoded under the nearest frustum's own near and
// far, the second one's own near and far, and the camera's whole range, and the reader does not choose between them:
// which scale a row's value lies on is what a person reads off the three decodes. The rows are every row a crossing
// names and the row above it (the two sides of each split on each plane) and every 40th row of the frame.
//
// THE RECORD (`frustumSplits` on the page's record; the contract the water proof verdicts read):
//   { available, reason?, canvas, drawingBuffer, logarithmicDepthBuffer, useLogDepth, farToNearRatio,
//     cameraFrustum: {near, far, fovy}, splits: number[]|null, splitsReason?,
//     frusta: [{index, executionIndex, near, far, globe, opaque, oceanSurface}], frustaReason?,
//     cameraHeight, seaHeight, groundHeight,
//     seaPlane|groundPlane: {height, crossings: [{split, firstRowNearer, depthAboveRow, depthAtRow}],
//       depthAtTopRow, depthAtMiddleRow, depthAtBottomRow} | null,
//     oceanSlices: [{executionIndex, camera: {A, B, logDepthNearFar, zeroToOne, minusOneToOne}|null, tailNear,
//       tailFar, globeDepthActive, refractionParamsY}] | null, oceanSlicesReason?,
//     packedDepth: {available: true, texture, rows, samples: [{row, col, z, eyeDepthNearest, eyeDepthSecond,
//       eyeDepthCamera}]} | {available: false, reason} }
// `available` is true when the reader ran to its end with a scene; a part it could not read carries its own reason.

/** Where the page imports Cesium from. */
export const FRUSTUM_SPLIT_MODULE_URL = "/Build/CesiumUnminified/index.js";

/** Every Nth row of the frame the packed depth is read at, beside the crossing rows. */
export const PACKED_DEPTH_ROW_STEP = 40;

/**
 * PAGE SIDE. Self-contained (no imports, no closure over this module); the Cesium namespace comes from `moduleUrl`.
 * Never throws: every failure is `available: false` with a `reason`.
 *
 * With `{pure: true}` it returns, without touching a page, the pure functions its body is made of
 * (`decodeProjection`, `firstRowNearer`, `decodePackedDepth`, `sampleRows`). This module exports those very
 * functions, so what a spec pins is the code the page runs, not a copy of it.
 *
 * @param {{moduleUrl?: string, pure?: boolean, rowStep?: number}} [args]
 * @returns {Promise<object>|object}
 */
export function pageReadFrustumSplits({
  moduleUrl = "/Build/CesiumUnminified/index.js",
  pure = false,
  rowStep = 40,
} = {}) {
  const isNumber = (value) =>
    typeof value === "number" && Number.isFinite(value);

  // The near and far a packed ocean camera block's projection implies (see THE OCEAN SLICES).
  const decodeProjection = (cd) => {
    if (!cd || cd.length < 16) {
      return null;
    }
    const A = -(cd[2] * cd[3] + cd[6] * cd[7] + cd[10] * cd[11]);
    const B = cd[14];
    if (!isNumber(A) || !isNumber(B)) {
      return null;
    }
    return {
      A,
      B,
      logDepthNearFar: cd.length >= 20 ? [cd[18], cd[19]] : null,
      zeroToOne: { near: B / A, far: B / (A + 1) },
      minusOneToOne: { near: B / (A - 1), far: B / (A + 1) },
    };
  };

  // The first index of `depths` (eye depth per screen row from the top, null where the ray misses the plane) whose
  // depth is in front of the camera and below `split`; null when none is.
  const firstRowNearer = (depths, split) => {
    for (let y = 0; y < depths.length; y += 1) {
      const d = depths[y];
      if (d !== null && d !== undefined && d > 0 && d < split) {
        return y;
      }
    }
    return null;
  };

  // The eye depth a hyperbolic [0, 1] depth value z has under a frustum [n, f]; null when z is not inside (0, 1)
  // (0 is "nothing written", 1 the far plane) or the frustum is not a range.
  const decodePackedDepth = (z, n, f) =>
    isNumber(z) && z > 0 && z < 1 && isNumber(n) && isNumber(f) && f > n
      ? (n * f) / Math.max(f - z * (f - n), 1e-12)
      : null;

  // The rows the packed depth is read at: each crossing row and the row above it, and every `step`th row, inside
  // [0, height), sorted and unique.
  const sampleRows = (crossingRows, height, step) => {
    const rows = new Set();
    if (!Number.isInteger(height) || height <= 0) {
      return [];
    }
    for (const row of crossingRows ?? []) {
      if (Number.isInteger(row)) {
        for (const r of [row - 1, row]) {
          if (r >= 0 && r < height) {
            rows.add(r);
          }
        }
      }
    }
    if (Number.isInteger(step) && step > 0) {
      for (let r = 0; r < height; r += step) {
        rows.add(r);
      }
    }
    return [...rows].sort((a, b) => a - b);
  };

  if (pure === true) {
    return { decodeProjection, firstRowNearer, decodePackedDepth, sampleRows };
  }

  return (async () => {
    const record = { available: false };
    try {
      const scene = /** @type {any} */ (globalThis).viewer?.scene;
      if (!scene) {
        return { ...record, reason: "the page has no viewer.scene" };
      }
      let C;
      try {
        C = await import(moduleUrl);
      } catch (error) {
        return {
          ...record,
          reason: `the Cesium module did not load: ${String(error?.message ?? error)}`,
        };
      }
      const fs = scene.frameState;
      const camera = scene.camera;
      if (!camera) {
        return { ...record, reason: "the scene has no camera" };
      }
      const width = scene.canvas?.clientWidth;
      const height = scene.canvas?.clientHeight;
      record.canvas = { width, height };
      record.drawingBuffer = {
        width: scene.drawingBufferWidth ?? null,
        height: scene.drawingBufferHeight ?? null,
      };
      record.logarithmicDepthBuffer = scene.logarithmicDepthBuffer ?? null;
      record.useLogDepth = fs?.useLogDepth ?? null;
      record.farToNearRatio = scene.farToNearRatio ?? null;
      record.cameraFrustum = {
        near: camera.frustum?.near ?? null,
        far: camera.frustum?.far ?? null,
        fovy: camera.frustum?.fovy ?? null,
      };
      record.splits = Array.isArray(fs?.frustumSplits)
        ? [...fs.frustumSplits]
        : null;
      if (record.splits === null) {
        record.splitsReason = "frameState.frustumSplits is not an array";
      }

      // Per-frustum buckets (index 0 = nearest).
      const Pass = C.Pass;
      const list =
        scene._view?.frustumCommandsList ??
        scene.view?.frustumCommandsList ??
        null;
      record.frusta = [];
      if (Array.isArray(list)) {
        for (let j = 0; j < list.length; j += 1) {
          const fc = list[j];
          const opaqueCount = Pass ? (fc.indices?.[Pass.OPAQUE] ?? 0) : null;
          let ocean = 0;
          if (Pass) {
            const cmds = fc.commands?.[Pass.OPAQUE] ?? [];
            for (let k = 0; k < opaqueCount; k += 1) {
              if (cmds[k]?._isOceanSurface === true) {
                ocean += 1;
              }
            }
          }
          record.frusta.push({
            index: j,
            executionIndex: list.length - 1 - j,
            near: fc.near,
            far: fc.far,
            globe: Pass ? (fc.indices?.[Pass.GLOBE] ?? 0) : null,
            opaque: opaqueCount,
            oceanSurface: Pass ? ocean : null,
          });
        }
      } else {
        record.frustaReason = "no frustumCommandsList on scene._view";
      }

      // Planes under the camera: the sea (ocean anchor height) and the ground (globe height at the subpoint).
      const ellipsoid =
        scene.ellipsoid ?? C.Ellipsoid.default ?? C.Ellipsoid.WGS84;
      const carto = ellipsoid.cartesianToCartographic(camera.positionWC);
      const prim = scene.globe?._water?._ocean?._primitive;
      const anchor = prim?._anchorHeightM;
      const seaHeight = isNumber(anchor) ? anchor : null;
      let groundHeight = null;
      try {
        const g = scene.globe?.getHeight?.(carto);
        groundHeight = isNumber(g) ? g : null;
      } catch {
        groundHeight = null;
      }
      record.cameraHeight = carto?.height ?? null;
      record.seaHeight = seaHeight;
      record.groundHeight = groundHeight;
      const dir = camera.directionWC;
      const pos = camera.positionWC;
      const depthAtRow = (plane, y) => {
        const ray = camera.getPickRay(
          new C.Cartesian2(width / 2, y + 0.5),
          new C.Ray(),
        );
        if (!ray) {
          return null;
        }
        const hit = C.IntersectionTests.rayPlane(
          ray,
          plane,
          new C.Cartesian3(),
        );
        if (!hit) {
          return null;
        }
        const d = C.Cartesian3.subtract(hit, pos, new C.Cartesian3());
        return C.Cartesian3.dot(d, dir);
      };
      const planeAt = (h) => {
        const p = C.Cartesian3.fromRadians(
          carto.longitude,
          carto.latitude,
          h,
          ellipsoid,
        );
        const n = ellipsoid.geodeticSurfaceNormal(p, new C.Cartesian3());
        return C.Plane.fromPointNormal(
          p,
          n,
          new C.Plane(C.Cartesian3.UNIT_X, 0),
        );
      };
      const rowsFor = (h) => {
        if (h === null || !isNumber(width) || !isNumber(height)) {
          return null;
        }
        const plane = planeAt(h);
        const depths = [];
        for (let y = 0; y < height; y += 1) {
          depths.push(depthAtRow(plane, y));
        }
        const interior = (record.splits ?? []).slice(1, -1);
        const crossings = interior.map((split) => {
          const row = firstRowNearer(depths, split);
          return {
            split,
            firstRowNearer: row,
            depthAboveRow: row !== null && row > 0 ? depths[row - 1] : null,
            depthAtRow: row !== null ? depths[row] : null,
          };
        });
        return {
          height: h,
          crossings,
          depthAtTopRow: depths[0],
          depthAtMiddleRow: depths[Math.floor(height / 2)],
          depthAtBottomRow: depths[height - 1],
        };
      };
      record.seaPlane = rowsFor(seaHeight);
      record.groundPlane = rowsFor(groundHeight);

      // The ocean's packed projection per slice.
      const cache = prim?._webgpuCache;
      if (cache) {
        const slices = [];
        slices.push({
          executionIndex: 0,
          camera: decodeProjection(cache.cameraUniformData),
          tailNear: cache.oceanUniformData?.[51] ?? null,
          tailFar: cache.oceanUniformData?.[55] ?? null,
          globeDepthActive: cache.oceanUniformData?.[60] ?? null,
          refractionParamsY: cache.oceanUniformData?.[61] ?? null,
        });
        if (
          cache.sliceSlots &&
          typeof cache.sliceSlots.forEach === "function"
        ) {
          cache.sliceSlots.forEach((slot, key) => {
            slices.push({
              executionIndex: key,
              camera: decodeProjection(slot.cameraData),
              tailNear: slot.oceanData?.[51] ?? null,
              tailFar: slot.oceanData?.[55] ?? null,
              globeDepthActive: slot.oceanData?.[60] ?? null,
              refractionParamsY: slot.oceanData?.[61] ?? null,
            });
          });
        }
        record.oceanSlices = slices;
      } else {
        record.oceanSlices = null;
        record.oceanSlicesReason =
          "no ocean primitive _webgpuCache on this page";
      }

      // The packed scene depth the last frame left (the nearest frustum's last repack): the raw [0, 1] value per
      // sampled row at three columns, read with PickDepth's own queued readback (bottom-left origin).
      try {
        const pickDepth = scene._picking?.getPickDepth?.(scene, 0);
        if (pickDepth && typeof pickDepth.readDepthAsync === "function") {
          if (!isNumber(width) || !isNumber(height)) {
            record.packedDepth = {
              available: false,
              reason: "the canvas has no client size",
            };
          } else {
            const ctx = scene.context;
            const scaleX = isNumber(scene.drawingBufferWidth)
              ? scene.drawingBufferWidth / width
              : 1;
            const scaleY = isNumber(scene.drawingBufferHeight)
              ? scene.drawingBufferHeight / height
              : 1;
            const f0 = Array.isArray(list) ? list[0] : undefined;
            const f1 = Array.isArray(list) ? list[1] : undefined;
            const crossingRows = [];
            for (const plane of [record.seaPlane, record.groundPlane]) {
              for (const crossing of plane?.crossings ?? []) {
                crossingRows.push(crossing.firstRowNearer);
              }
            }
            const rows = sampleRows(crossingRows, height, rowStep);
            const cols = [
              Math.floor(width * 0.25),
              Math.floor(width / 2),
              Math.floor(width * 0.75),
            ];
            const samples = [];
            for (const row of rows) {
              for (const col of cols) {
                const z = await pickDepth.readDepthAsync(
                  ctx,
                  Math.floor(col * scaleX),
                  Math.floor((height - 1 - row) * scaleY),
                );
                samples.push({
                  row,
                  col,
                  z: isNumber(z) ? z : null,
                  eyeDepthNearest: f0
                    ? decodePackedDepth(z, f0.near, f0.far)
                    : null,
                  eyeDepthSecond: f1
                    ? decodePackedDepth(z, f1.near, f1.far)
                    : null,
                  eyeDepthCamera: decodePackedDepth(
                    z,
                    camera.frustum?.near,
                    camera.frustum?.far,
                  ),
                });
              }
            }
            record.packedDepth = {
              available: true,
              texture: pickDepth._asyncDepthTexture?.format ?? null,
              rows,
              samples,
            };
          }
        } else {
          record.packedDepth = {
            available: false,
            reason: "no PickDepth.readDepthAsync on this tree",
          };
        }
      } catch (error) {
        record.packedDepth = {
          available: false,
          reason: `the depth read threw: ${String(error?.message ?? error)}`,
        };
      }

      record.available = true;
      return record;
    } catch (error) {
      return {
        ...record,
        available: false,
        reason: `the frustum read threw: ${String(error?.message ?? error)}`,
      };
    }
  })();
}

const PURE = /** @type {any} */ (pageReadFrustumSplits({ pure: true }));

/**
 * The near and far a packed ocean camera block's projection implies.
 *
 * @param {ArrayLike<number>|null|undefined} cameraBlock The first 16 floats
 *   are the column-major projection times the eye rotation.
 * @returns {{A: number, B: number, logDepthNearFar: number[]|null,
 *   zeroToOne: {near: number, far: number},
 *   minusOneToOne: {near: number, far: number}}|null} Null for a block under
 *   16 floats or a non-finite A or B.
 */
export const decodeProjectionNearFar = PURE.decodeProjection;

/**
 * The first screen row whose plane depth is in front of the camera and below a
 * split.
 *
 * @param {Array<number|null>} depths Eye depth per row from the top, null where
 *   the ray misses the plane.
 * @param {number} split The frustum split (an eye depth).
 * @returns {number|null} The row index, or null when the plane never reaches
 *   the split in the frame.
 */
export const firstRowNearer = PURE.firstRowNearer;

/**
 * The eye depth a hyperbolic [0, 1] depth value has under a frustum [n, f].
 *
 * @param {number} z The packed depth; 0 and 1 are not decodable.
 * @param {number} n The frustum's near.
 * @param {number} f The frustum's far.
 * @returns {number|null} `n f / (f - z (f - n))`, or null.
 */
export const decodePackedDepth = PURE.decodePackedDepth;

/**
 * The rows the packed depth is read at.
 *
 * @param {Array<number|null>} crossingRows Each crossing's first nearer row.
 * @param {number} height The canvas height in rows.
 * @param {number} step Every `step`th row is added.
 * @returns {number[]} Sorted, unique rows inside the frame.
 */
export const sampleRows = PURE.sampleRows;

/**
 * NODE SIDE. Run {@link pageReadFrustumSplits} in the page.
 *
 * @param {{evaluate: (fn: Function, arg?: unknown) => Promise<unknown>}} page
 * @param {{moduleUrl?: string, rowStep?: number}} [options]
 * @returns {Promise<object>} The page's record, or `{available: false,
 *   reason}` when the evaluate failed.
 */
export async function readFrustumSplits(page, options = {}) {
  try {
    return await page.evaluate(pageReadFrustumSplits, {
      moduleUrl: options.moduleUrl ?? FRUSTUM_SPLIT_MODULE_URL,
      rowStep: options.rowStep ?? PACKED_DEPTH_ROW_STEP,
    });
  } catch (error) {
    return {
      available: false,
      reason: `the frustum read failed: ${String(error?.message ?? error)}`,
    };
  }
}
