// fft-core-reader.mjs - the screen row below which every pixel of the sea lies
// inside the FFT ocean core, read from the last rendered frame.
// @purpose Boundary reader for the FFT ocean core: reads frameState.oceanFftCoreRadiusM and oceanFftActive after the last frame (`pageReadFftCore`, page side, never throws), projects the core's edge on the flat local sea with the engine's own SceneTransforms and returns the lowest on-screen row of that edge (`boundaryRow`), so a metric can count pixels only inside the core; `readFftCore` is the Node-side caller and CORE_ROW_MARGIN_PX the margin a cell keeps below the boundary.
// @status ACTIVE
// @module fft-core-reader
//
// THE GEOMETRY. The ocean lid discards a globe fragment when the horizontal
// distance from the camera, measured in the eye's own east-north-up plane, is
// under `camera.waterCameraControl.z` (Shaders/WebGPU/Globe/GlobeTerrain.wgsl:8833-8841),
// which the water uniform block fills from `frameState.oceanFftCoreRadiusM` while
// `oceanFftActive` is true (Renderer/WebGPU/WebGPUGlobeSurfaceWaterUB.ts:186-200),
// and the primitive publishes that radius every frame as
// `frameState.oceanFftCoreRadiusM = frameState.oceanFftActive ? patchExtent *
// 0.7 : 0` (Scene/OceanSurfacePrimitive.js:722-727, `oceanFftActive` true only when
// the feature renderer listed a command this frame). So the core is a disc of
// that radius around the camera on the sea. The reader builds the east-north-up
// frame at the camera's subpoint on the sea (the camera's longitude and
// latitude, the sea height as the height), takes `samples` bearings around the
// full circle, places the point at horizontal distance R on that plane for
// each, and projects it with `SceneTransforms.worldToWindowCoordinates(scene,
// point)`, which returns CSS pixels with y down from the top of the canvas and
// `undefined` for a point behind the camera (Scene/SceneTransforms.js:46-53,
// :290-296, :305). Only points in front of the camera whose x lies in
// `[0, scene.canvas.clientWidth]` count. `boundaryRow` is the LARGEST y among
// them: the edge of a disc seen from above the plane is lowest on screen where
// the canvas side cuts it, so every row below the largest y is below the edge
// everywhere across the width, that is inside the core. When no edge point
// projects in front of the camera inside the canvas (or the lowest one is
// above the top row), the whole visible sea is inside the core and the answer
// is `boundaryRow: -1, horizonLimited: true`.
//
// WHICH EAST. None: the core is a disc about the camera's ground point, its
// radius a horizontal distance in the eye's own east-north-up plane, so it does
// not depend on the ocean patch's frame or on which way is east. The east-north-up
// frame the reader builds at the camera's subpoint is only a basis to sweep
// bearings around the circle: any rotation of it gives the same set of edge
// points. The ocean patch's own frame (turned from true east at each carried
// rebase, Scene/OceanSurfacePrimitive.js:520-535) does not enter.
//
// FIELDS READ (file:line at this tree).
//   - `scene.frameState.oceanFftCoreRadiusM`: Scene/FrameState.js:318 (0.0 at
//     construction), reset at Scene/Globe.js:1575 and
//     Scene/OceanSurfacePrimitive.js:558, set at :725-727. Main's tip has no such
//     field (`git grep oceanFftCoreRadiusM HEAD -- packages/engine/Source` finds
//     nothing), so a non-number reads as unavailable with the "tip-only"
//     reason.
//   - `scene.frameState.oceanFftActive`: Scene/FrameState.js:308, reset at
//     Scene/Scene.js:3817, Scene/Globe.js:1574, Scene/OceanSurfacePrimitive.js:557,
//     set at :722-724 and Renderer/WebGPU/WebGPUOceanRenderer.ts:908. Absent on
//     main's tip.
//   - `scene.globe._water._ocean._primitive._anchorHeightM`: the sea height
//     the lid sits at, in metres above the ellipsoid; Scene/Globe.js:693 /
//     :736, Scene/GlobeWater.js:428 / :482, Scene/GlobeWaterOcean.js:43 / :121,
//     initialised at Scene/OceanSurfacePrimitive.js:217 and set at :443 (the
//     undulation, tide and surge composed with the scene's vertical
//     exaggeration), the value `GlobeWaterOcean.anchorHeightMeters` returns
//     (:629-632). The lid's own datum is `waterCameraControl.w`, the undulation at
//     the eye (GlobeTerrain.wgsl:8828): the two agree without tide or surge and
//     differ by their sum otherwise, a few rows at most under the margin below.
//     Private fields are read directly: the public `globe.water` accessor creates
//     the facade as a side effect (Scene/Globe.js:733-738).
//     A value that is not finite reads as 0, the ellipsoid.
//   - `scene.camera.positionWC`, `scene.canvas.clientWidth` and the projection
//     inputs `SceneTransforms.worldToWindowCoordinates` itself reads
//     (`scene.frameState`, `scene.canvas.clientHeight`, `scene.context.
//     clipSpaceConvention`, `camera.viewMatrix`, `camera.frustum`;
//     Scene/SceneTransforms.js:121-145). Both trees carry
//     `worldToWindowCoordinates` at Scene/SceneTransforms.js:46; the
//     older name `wgs84ToWindowCoordinates` is the fallback and the record's
//     `method` names the function that answered.
//
// THE LIMIT. The boundary is the projected edge of the core disc on the FLAT
// local sea at the anchor height. The tangent plane leaves the ellipsoid by
// d^2 / 2R (0.35 m at 2100 m), and waves move the visible water by at most
// their height, which at 35 m above the sea is a few rows; the lid itself is a
// horizontal-distance test, not a surface one. A cell keeps a margin of
// CORE_ROW_MARGIN_PX rows below the boundary before it counts a pixel as inside
// the core. The bearings are sampled, so the largest y is a lower bound of the
// true lowest edge row where the canvas side cuts the edge; the margin covers it.

/** Where the page imports Cesium from. */
export const FFT_CORE_MODULE_URL = "/Build/CesiumUnminified/index.js";

/** Bearings sampled around the core's edge when the caller names none. */
export const FFT_CORE_DEFAULT_SAMPLES = 64;

/**
 * Rows a cell keeps below the reported boundary before it counts a pixel as
 * inside the core.
 */
export const CORE_ROW_MARGIN_PX = 8;

/**
 * PAGE SIDE. Read the FFT core radius the last frame published and the screen
 * row of the core's edge on the sea. Self-contained (no imports, no closure
 * over this module); the Cesium namespace comes from `moduleUrl`. It never
 * throws: every failure is `available: false` with a `reason`.
 *
 * @param {{moduleUrl?: string, samples?: number}} [args] `samples` is the
 *   number of bearings around the full circle (at least 8).
 * @returns {Promise<{available: boolean, coreRadiusM: number|null,
 *   oceanFftActive: boolean|null, seaHeightM: number|null,
 *   boundaryRow: number|null, horizonLimited: boolean|null, projected: number,
 *   method: string|null, reason?: string}>} `boundaryRow` is in CSS pixels
 *   (window y, down from the top of the canvas); `projected` counts the edge
 *   points that projected in front of the camera.
 */
export async function pageReadFftCore({
  moduleUrl = "/Build/CesiumUnminified/index.js",
  samples = 64,
} = {}) {
  const record = {
    available: false,
    coreRadiusM: null,
    oceanFftActive: null,
    seaHeightM: null,
    boundaryRow: null,
    horizonLimited: null,
    projected: 0,
    method: null,
  };
  try {
    const scene = /** @type {any} */ (globalThis).viewer?.scene;
    if (!scene) {
      return { ...record, reason: "the page has no viewer.scene" };
    }
    const frameState = scene.frameState;
    const radius = frameState?.oceanFftCoreRadiusM;
    if (typeof radius !== "number") {
      return {
        ...record,
        reason: "tip-only: frameState.oceanFftCoreRadiusM absent on this tree",
      };
    }
    const active = frameState.oceanFftActive === true;
    if (!active || !Number.isFinite(radius) || radius <= 0) {
      return {
        ...record,
        coreRadiusM: radius,
        oceanFftActive: active,
        reason: "the FFT ocean was not active on the last frame",
      };
    }
    record.coreRadiusM = radius;
    record.oceanFftActive = true;

    const anchor = scene.globe?._water?._ocean?._primitive?._anchorHeightM;
    const seaHeightM = Number.isFinite(anchor) ? anchor : 0;
    record.seaHeightM = seaHeightM;

    let C;
    try {
      C = await import(moduleUrl);
    } catch (error) {
      return {
        ...record,
        reason: `the Cesium module did not load: ${String(error && error.message ? error.message : error)}`,
      };
    }
    for (const name of [
      "Cartesian3",
      "Matrix4",
      "Transforms",
      "Ellipsoid",
      "SceneTransforms",
    ]) {
      if (!C[name]) {
        return { ...record, reason: `the Cesium module has no ${name}` };
      }
    }
    let method = null;
    for (const name of [
      "worldToWindowCoordinates",
      "wgs84ToWindowCoordinates",
    ]) {
      if (typeof C.SceneTransforms[name] === "function") {
        method = name;
        break;
      }
    }
    if (method === null) {
      return {
        ...record,
        reason:
          "SceneTransforms has neither worldToWindowCoordinates nor wgs84ToWindowCoordinates",
      };
    }
    record.method = `SceneTransforms.${method}`;

    const camera = scene.camera;
    const cameraPosition = camera?.positionWC;
    if (!cameraPosition) {
      return { ...record, reason: "the scene has no camera position" };
    }
    const width = scene.canvas?.clientWidth;
    const height = scene.canvas?.clientHeight;
    if (
      !Number.isFinite(width) ||
      width <= 0 ||
      !Number.isFinite(height) ||
      height <= 0
    ) {
      return { ...record, reason: "the canvas has no client size" };
    }
    const ellipsoid =
      scene.ellipsoid ??
      scene.mapProjection?.ellipsoid ??
      C.Ellipsoid.default ??
      C.Ellipsoid.WGS84;
    const cartographic = ellipsoid.cartesianToCartographic(cameraPosition);
    if (!cartographic) {
      return {
        ...record,
        reason: "the camera is at the centre of the ellipsoid",
      };
    }
    const origin = C.Cartesian3.fromRadians(
      cartographic.longitude,
      cartographic.latitude,
      seaHeightM,
      ellipsoid,
    );
    const enuToFixed = C.Transforms.eastNorthUpToFixedFrame(
      origin,
      ellipsoid,
      new C.Matrix4(),
    );

    const count = Number.isFinite(samples)
      ? Math.max(8, Math.floor(samples))
      : 64;
    // The window position of the core's edge point at a bearing (radians
    // clockwise from north), or null when it is behind the camera.
    const project = (bearing) => {
      const local = new C.Cartesian3(
        radius * Math.sin(bearing),
        radius * Math.cos(bearing),
        0,
      );
      const world = C.Matrix4.multiplyByPoint(
        enuToFixed,
        local,
        new C.Cartesian3(),
      );
      const pt = C.SceneTransforms[method](scene, world);
      return pt && Number.isFinite(pt.x) && Number.isFinite(pt.y) ? pt : null;
    };
    const visible = (pt) =>
      pt !== null && pt.x >= 0 && pt.x <= width && pt.y >= 0 && pt.y <= height;
    let boundaryRow = -Infinity;
    let projected = 0;
    let visibleCount = 0;
    let aboveFrame = 0;
    let belowFrame = 0;
    const consider = (pt) => {
      if (visible(pt)) {
        visibleCount += 1;
        if (pt.y > boundaryRow) {
          boundaryRow = pt.y;
        }
      }
    };
    const bearings = [];
    const points = [];
    for (let i = 0; i < count; i += 1) {
      bearings.push((2 * Math.PI * i) / count);
      points.push(project(bearings[i]));
    }
    for (let i = 0; i < count; i += 1) {
      const pt = points[i];
      if (pt === null) {
        continue;
      }
      projected += 1;
      if (pt.x >= 0 && pt.x <= width) {
        if (pt.y < 0) {
          aboveFrame += 1;
        } else if (pt.y > height) {
          belowFrame += 1;
        }
      }
      consider(pt);
    }
    // Where the edge enters or leaves the canvas between two samples, bisect
    // the bearing to the canvas side so the lowest visible row does not
    // depend on where the samples happen to fall.
    for (let i = 0; i < count; i += 1) {
      const from = points[i];
      const to = points[(i + 1) % count];
      if (visible(from) === visible(to)) {
        continue;
      }
      let inside = visible(from)
        ? bearings[i]
        : bearings[i] + (2 * Math.PI) / count;
      let outside = visible(from)
        ? bearings[i] + (2 * Math.PI) / count
        : bearings[i];
      for (let step = 0; step < 30; step += 1) {
        const middle = (inside + outside) / 2;
        if (visible(project(middle))) {
          inside = middle;
        } else {
          outside = middle;
        }
      }
      consider(project(inside));
    }
    // Nothing of the edge is on the canvas: the frame is wholly inside the
    // core, unless only the near branch of the edge lies below the frame, in
    // which case the frame is wholly beyond it.
    const frameBeyondCore =
      visibleCount === 0 && belowFrame > 0 && aboveFrame === 0;
    const horizonLimited = visibleCount === 0 && !frameBeyondCore;
    return {
      ...record,
      available: true,
      boundaryRow: horizonLimited ? -1 : frameBeyondCore ? height : boundaryRow,
      horizonLimited,
      projected,
    };
  } catch (error) {
    return {
      ...record,
      available: false,
      reason: `the FFT core read threw: ${String(error && error.message ? error.message : error)}`,
    };
  }
}

/**
 * NODE SIDE. Run {@link pageReadFftCore} in the page.
 *
 * @param {{evaluate: (fn: Function, arg?: unknown) => Promise<unknown>}} page
 * @param {{moduleUrl?: string, samples?: number}} [options]
 * @returns {Promise<object>} The page record, or `{available: false, reason}`
 *   when the page call itself failed.
 */
export async function readFftCore(page, options = {}) {
  try {
    return await page.evaluate(pageReadFftCore, {
      moduleUrl: options.moduleUrl ?? FFT_CORE_MODULE_URL,
      samples: options.samples ?? FFT_CORE_DEFAULT_SAMPLES,
    });
  } catch (error) {
    return {
      available: false,
      coreRadiusM: null,
      oceanFftActive: null,
      seaHeightM: null,
      boundaryRow: null,
      horizonLimited: null,
      projected: 0,
      method: null,
      reason: `the FFT core read failed: ${String(error && error.message ? error.message : error)}`,
    };
  }
}
