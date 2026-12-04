/// <reference types="@webgpu/types" />
/**
 * Per-frame camera-uniform-buffer packing for
 * `WebGPUGlobeSurfaceRenderer`.
 *
 *   - `createCameraUniformBuffer(host, device, …)` — the per-tile UB packer.
 *     Lays out the `CameraUniforms` struct against the GlobeTerrain WGSL
 *     contract: mvpRTE, modifiedMV, modifiedMVP, encoded camera high/low,
 *     center3D high/low, sun + lighting, scaleAndBias, minMaxHeight +
 *     ellipsoid radius, 2D/Columbus tileRectangle + south/north + mercatorY,
 *     scene mode + morph time + WebMercator flag, and the tails documented
 *     against `CAMERA_UNIFORM_FLOATS` in `WebGPUGlobeSurfaceTypes`. Emits the
 *     resulting `Float32Array` through `writeUniformSlice` against the
 *     per-frame ring allocator.
 *   - `writeUniformSlice(device, frameState, data, bufferSize, label)`
 *     — pure helper that uploads a CPU-staged Float32Array slice to
 *     the per-frame ring allocator. Falls back to a one-shot buffer
 *     allocation when no allocator is available (very first frame on
 *     a fresh context). Returns `{ buffer, offset, size }` for the
 *     bind-group entry.
 *   - `computeModifiedModelView(uniformState, mesh)` — pure helper that
 *     produces the `modifiedModelView` matrix used in 2D / Columbus /
 *     Morphing scene modes. Returns a Float64Array of length 16
 *     (column-major). Identity-translates the view matrix by the tile center.
 *
 * The two host fields the camera packer reaches into are public on the
 * renderer: `_cameraUniformData` (the reusable Float32Array scratch) and
 * `_cameraMvpScratch` (the Float64Array projection × modifiedView scratch).
 *
 * @module WebGPUGlobeSurfaceCameraUB
 */

import Cartographic from "../../Core/Cartographic.js";
// The celestial-reflection control law, shared with the FFT ocean. Same
// direction of import as `isUndergroundVisible` above, and for the same
// reason: the law is backend-neutral and belongs where both oceans can reach
// it, not duplicated into the packer.
import { resolveCelestialWaterTail } from "../../Scene/CelestialWaterReflection.js";
import { m4Values } from "./webgpuTypeHelpers.js";
import { assertCameraRTERoundTrip } from "./WebGPURTEAssertions.js";
import { recordLogDepthEncoder } from "./WebGPULogDepth.js";
import {
  CAMERA_UNIFORM_BYTES,
  CAMERA_UNIFORM_FLOATS,
  multiplyMat4ColumnMajor,
  OCEAN_WAVE_SECONDS_OFFSET,
  WATER_CAMERA_TAIL_FLOATS,
} from "./WebGPUGlobeSurfaceTypes.js";
import {
  OCEAN_GROUP_REPEATS,
  resolveWaterCameraControls,
  resolveWaterCameraLanes,
  shouldRetainSubmergedOceanSkirts,
  writeWaterCameraTail,
  type WaterCameraControls,
  type WaterCameraControlSource,
  type WaterCameraLanes,
} from "./WebGPUGlobeSurfaceWaterUB.js";
// Explicit re-exports rather than `export { ... } from` so line-anchored import
// scanners in Node bundler harnesses resolve every binding cleanly.
export {
  OCEAN_GROUP_REPEATS,
  resolveWaterCameraControls,
  resolveWaterCameraLanes,
  shouldRetainSubmergedOceanSkirts,
  WATER_CAMERA_TAIL_FLOATS,
  writeWaterCameraTail,
};
export type { WaterCameraControls, WaterCameraControlSource, WaterCameraLanes };
// The shared cloud-shadow RTE frame owner.
import {
  type CloudShadowFrame,
  writeCloudShadowViewProjectionRelativeToEye,
} from "./WebGPUCloudShadowFrame.js";
import {
  computeModifiedModelView,
  logDebugTileCenter3D,
  packGlobePickColor,
  packGroundAtmosphereAndLighting,
  packMeshScaleAndBias,
  packTileRectangleAndPlanarMode,
  packUndergroundTranslucencyAndHdr,
  resolveGlobeEllipsoid,
  splitCenter3DFloat64,
  stashGlobeLogDepthEncode,
  writeUniformSlice,
} from "./WebGPUGlobeSurfaceCameraBlocksUB.js";
export { computeModifiedModelView, writeUniformSlice };

// Scratch state for the SCENE2D / COLUMBUS_VIEW / MORPHING projected
// tile-rectangle math. Mirrors the WebGL packer's scratch instances in
// `GlobeSurfaceTileProviderRendering.js:1139-1164`. The packer is single-
// threaded per-frame, so reusing module-level scratch is safe and avoids
// per-tile allocations.
const swCarto = new Cartographic();
const neCarto = new Cartographic();
const swProj = { x: 0, y: 0, z: 0 } as { x: number; y: number; z: number };
const neProj = { x: 0, y: 0, z: 0 } as { x: number; y: number; z: number };
const projectedTileRect = { x: 0, y: 0, z: 0, w: 0 } as {
  x: number;
  y: number;
  z: number;
  w: number;
};
const rtc2D = { x: 0, y: 0, z: 0 } as { x: number; y: number; z: number };

/**
 * Width of the celestial-water tail, in floats: three vec4 lanes.
 *
 * @private
 */
export const CELESTIAL_WATER_FLOATS = 12;

/**
 * Width of the eye-cartographic tail, in floats: `eyeCartographic` (vec3) and
 * its alignment lane, `eyeToEnu` (mat3x3, which WGSL lays out as three vec4
 * columns — twelve floats, not nine), then `eyeEllipsoidCurvature` (vec2) and
 * the two water lens/lamp scalars (`rovSpotlightGain`, `emergenceWetness`).
 *
 * @private
 */
export const EYE_CARTOGRAPHIC_FLOATS = 20;

/**
 * Packs `UniformState`'s eye cartographic frame into the camera UB tail:
 * the WGSL twins of `czm_eyeCartographic`, `czm_eyeToEnu` and
 * `czm_eyeEllipsoidCurvature`, the three inputs
 * `csm_eyeToCartographicDelta` reads.
 *
 * `UniformState` already derives every one of these in `setCamera`
 * (`UniformStateComputations.js:98-169`) — none of it is recomputed here, per
 * CLAUDE.md's RTE rule.
 *
 * Two shapes matter and neither is visible from the call site:
 *
 *   - **`mat3x3<f32>` is three vec4 columns.** Cesium's `Matrix3` is nine
 *     tight column-major floats (index = column × 3 + row), so each column is
 *     written as three values plus one zero. Packing the nine tightly would
 *     put column 1's first element in column 0's padding lane, and the shader
 *     would read a rotation that is not a rotation without a single
 *     validation error.
 *   - **`_eyeCartographic` is only refreshed when the camera HAS a
 *     cartographic position.** `setCamera`'s else-branch
 *     (`UniformStateComputations.js:86-96`) sets `_eyeHeight` to
 *     `-maximumRadius` and leaves `_eyeCartographic` holding the previous
 *     frame's value, and `_eyeToEnu` / `_eyeEllipsoidCurvature` are skipped
 *     entirely when `surfacePosition` is undefined or the ellipsoid is not
 *     one of revolution. Rather than ship a stale frame, the tail is zeroed
 *     whenever `eyeHeight` disagrees with `eyeCartographic.z`: a zero
 *     rotation has determinant 0, which any consumer can test, where a stale
 *     one looks live.
 *
 * @private
 */
export function writeEyeCartographicTail(
  data: Float32Array,
  offset: number,
  uniformState: CesiumUniformState,
): void {
  const carto = uniformState.eyeCartographic;
  const curvature = uniformState.eyeEllipsoidCurvature;
  const enu = uniformState.eyeToEnu;

  // `_eyeCartographic.z` IS `positionCartographic.height`, the same number
  // `_eyeHeight` is assigned one statement earlier, so this holds bit-exactly
  // on every camera that has a cartographic position and only there.
  const live =
    carto !== undefined &&
    curvature !== undefined &&
    enu !== undefined &&
    carto.z === uniformState.eyeHeight;

  if (!live) {
    for (let i = 0; i < EYE_CARTOGRAPHIC_FLOATS; i++) {
      data[offset + i] = 0.0;
    }
    return;
  }

  data[offset] = carto.x;
  data[offset + 1] = carto.y;
  data[offset + 2] = carto.z;
  data[offset + 3] = 0.0;

  const m = m4Values(enu);
  for (let column = 0; column < 3; column++) {
    const base = offset + 4 + column * 4;
    data[base] = m[column * 3];
    data[base + 1] = m[column * 3 + 1];
    data[base + 2] = m[column * 3 + 2];
    // The vec4 column's fourth lane. WGSL never reads it; leaving it
    // uninitialized would ship whatever the ring allocator's previous tenant
    // left there.
    data[base + 3] = 0.0;
  }

  data[offset + 16] = curvature.x;
  data[offset + 17] = curvature.y;
  data[offset + 18] = 0.0;
  data[offset + 19] = 0.0;
}

/**
 * The renderer surface the camera-UB packer reaches into.
 *
 *   - `_cameraUniformData`: the reusable Float32Array scratch buffer
 *     sized to `CAMERA_UNIFORM_FLOATS` (272 floats). Filled in by the
 *     packer and uploaded via `writeUniformSlice`.
 *   - `_cameraMvpScratch`: Float64Array of length 16 used to compute
 *     `projection × modifiedModelView` for the 2D/CV/Morphing path.
 *   - `_diagShouldLog()`: pragma-stripped throttle predicate gating the
 *     per-tile center3D diagnostic.
 */
export interface CameraUBHost {
  readonly _cameraUniformData: Float32Array;
  readonly _cameraMvpScratch: Float64Array;
  _diagShouldLog(): boolean;
  _getOceanTransitionDeficit?(): number;
}

export function createCameraUniformBuffer(
  host: CameraUBHost,
  device: GPUDevice,
  uniformState: CesiumUniformState,
  surfaceTile: CesiumGlobeSurfaceTile,
  tileProvider: CesiumGlobeTileProvider,
  mesh: CesiumTerrainMesh,
  frameState?: CesiumFrameState,
  tile?: { level: number; x: number; y: number; rectangle: CesiumRectangle },
): { buffer: GPUBuffer; offset: number; size: number } {
  const data = host._cameraUniformData;
  let offset = 0;
  const waterLanes = resolveWaterCameraLanes(
    host,
    tileProvider,
    uniformState,
    frameState,
  );
  const waterControls = waterLanes.controls;
  const { ellipsoid, ellipsoidInverseRadii } =
    resolveGlobeEllipsoid(tileProvider);

  // Projected-rectangle setup for SCENE2D / COLUMBUS_VIEW / MORPHING. Mirrors
  // upstream WebGL's `GlobeSurfaceTileProviderRendering.js:1139-1164`. Outside
  // SCENE3D the planar vertex path operates on projected meters, not raw
  // radians, so both the `tileRectangle` uniform and the `rtc` used by
  // `modifiedModelView` have to be in projected space. Otherwise the vertex
  // shader's
  //   `lon = mix(west, east, st.x); lat = mix(south, north, yFrac);`
  // produces radians in [-π, π] where the projection × modelView matrix
  // expects meters (millions of units), every planar vertex collapses to ~0 in
  // clip space, and the globe disappears.
  //
  // SceneMode constants: MORPHING=0, COLUMBUS_VIEW=1, SCENE2D=2, SCENE3D=3.
  const sceneMode = frameState?.mode ?? 3;
  const isPlanarMode = sceneMode !== 3; // true for MORPHING / CV / 2D
  const useRTCShift = sceneMode === 1 || sceneMode === 2; // CV or 2D
  const mapProjection = frameState?.mapProjection as
    | {
        project: (
          c: Cartographic,
          result?: { x: number; y: number; z: number },
        ) => { x: number; y: number; z: number };
      }
    | undefined;
  const tileRect = tile?.rectangle;
  let usePlanarMv = false; // whether modifiedView should use rtc2D instead of ECEF center
  if (isPlanarMode && mapProjection && tileRect) {
    swCarto.longitude = tileRect.west;
    swCarto.latitude = tileRect.south;
    swCarto.height = 0;
    neCarto.longitude = tileRect.east;
    neCarto.latitude = tileRect.north;
    neCarto.height = 0;
    mapProjection.project(swCarto, swProj);
    mapProjection.project(neCarto, neProj);

    projectedTileRect.x = swProj.x;
    projectedTileRect.y = swProj.y;
    projectedTileRect.z = neProj.x;
    projectedTileRect.w = neProj.y;

    if (useRTCShift) {
      // rtc.x = 0 (height axis is X in planar earth convention).
      // rtc.y/z = projected tile center, then shift rect to be relative.
      rtc2D.x = 0;
      rtc2D.y = (projectedTileRect.z + projectedTileRect.x) * 0.5;
      rtc2D.z = (projectedTileRect.w + projectedTileRect.y) * 0.5;
      projectedTileRect.x -= rtc2D.y;
      projectedTileRect.y -= rtc2D.z;
      projectedTileRect.z -= rtc2D.y;
      projectedTileRect.w -= rtc2D.z;
      usePlanarMv = true;
    }
  }

  // mvpRelativeToEye (mat4x4, 16 floats)
  const mvpRTE = m4Values(uniformState.modelViewProjectionRelativeToEye);
  for (let i = 0; i < 16; i++) data[offset++] = mvpRTE[i];

  // modifiedModelView (mat4x4, 16 floats).
  //
  // The centre source must be a mesh, never a `GlobeSurfaceTile`: WebGL's
  // `GlobeSurfaceTileProviderRendering.js:1120` reads `rtc = mesh.center` and
  // feeds that to `u_modifiedModelView`, and `GlobeSurfaceTile` has no
  // `center` property at all, so passing one makes
  // `computeModifiedModelView` fall back to the plain view matrix. With a
  // plain view, `view × position_tile_local` yields a huge camera-relative
  // position — the tile-local position is at most a few hundred meters while
  // the translation column of `view` is the negative camera position in world
  // coordinates (~6.4 Mm for Earth-surface views). The resulting
  // `v_positionEC` magnitude crosses 100 km on every fragment, `v_distance`
  // goes huge, and `computeFog(v_distance, density, mod)` saturates to 1.0 at
  // every pixel, wiping imagery to a uniform fog color below the horizon.
  //
  // SCENE2D / COLUMBUS_VIEW override: substitute the projected tile-center
  // rtc for `mesh.center`. The ECEF center is meaningless in planar modes —
  // it sits on the WGS84 ellipsoid in 3D space, ~6.4 Mm from the projected
  // origin — so feeding it to `setTranslation(view, view×rtc)` translates the
  // view to an impossible eye-space point and the planar geometry never
  // reaches clip space. Mirrors the `rtc` assignment at
  // `GlobeSurfaceTileProviderRendering.js:1156-1163`.
  //
  // MORPHING override (mode 0): use a plain view with no center baked, so the
  // morph branch's `modifiedModelView(Projection)` equals WebGL's plain
  // `czm_modelView` / `czm_projection`. The WGSL MORPHING branch feeds these
  // matrices a world-space position (`position3DWC = exaggeratedPosition +
  // center3D`, plus an absolute-projected planar position), so baking
  // `view × mesh.center` adds the tile center a second time — a ~6.4 Mm
  // per-tile eye-space offset that splays the globe apart through every
  // transition. WebGL's `getPositionMorphingMode` (GlobeVS.glsl:172-182) uses
  // `czm_modelView`, which is the plain view because the globe command has an
  // identity modelMatrix, and not the center-baked `u_modifiedModelView`,
  // which it uses only for the 3D/CV/2D planar `getPositionPlanarEarth` path
  // with tile-local positions. `computeModifiedModelView` returns the plain
  // view when handed a source with no `center`.
  const rtcSource = usePlanarMv
    ? { center: rtc2D }
    : sceneMode === 0 /* MORPHING */
      ? { center: undefined }
      : // SCENE3D RTC: modifiedModelViewProjection bakes view×center, and the
        // SCENE3D vertex branch multiplies it by the tile-local position with
        // encoding.center pre-subtracted. For out.position to land at the true
        // world position the baked center has to equal the vertex encoding
        // center — the same center the center3D split below uses.
        // `mesh.center` normally equals it but diverges for TerrainFillMesh,
        // upsampled, and cloned encodings, so the authoritative encode
        // reference `encoding.center` is used instead and divergent tiles do
        // not render offset.
        { center: mesh.encoding?.center ?? mesh.center };
  const modifiedView = computeModifiedModelView(uniformState, rtcSource);
  const mv = m4Values(modifiedView);
  for (let i = 0; i < 16; i++) data[offset++] = mv[i];

  // modifiedModelViewProjection (mat4x4, 16 floats) — used by 2D/CV/Morphing
  // paths in the WGSL vertex shader. Equals projection × modifiedModelView.
  // Matches WebGL u_modifiedModelViewProjection (see
  // GlobeSurfaceTileProviderRendering.js).
  const mvp = host._cameraMvpScratch;
  multiplyMat4ColumnMajor(uniformState.projection, modifiedView, mvp);
  for (let i = 0; i < 16; i++) data[offset++] = mvp[i];

  // encodedCameraHigh (vec3 + pad)
  const camHigh = uniformState.encodedCameraPositionMCHigh;
  data[offset++] = camHigh.x;
  data[offset++] = camHigh.y;
  data[offset++] = camHigh.z;
  // Reuse the three existing vec3 alignment lanes for the rendered globe
  // ellipsoid's inverse radii. The fragment horizon test consumes them, and
  // riding the existing lanes costs no CameraUniforms growth and no additional
  // upload bytes.
  data[offset++] = ellipsoidInverseRadii.x;

  // encodedCameraLow (vec3 + pad)
  const camLow = uniformState.encodedCameraPositionMCLow;
  data[offset++] = camLow.x;
  data[offset++] = camLow.y;
  data[offset++] = camLow.z;
  data[offset++] = ellipsoidInverseRadii.y;

  //>>includeStart('debug', pragmas.debug);
  // RTE round-trip: verify that high+low reconstructs the unencoded camera
  // position. Catches off-by-one packer bugs that swap the high/low slots
  // (visible symptom: ~6 m geometry jitter at orbital altitude).
  //
  // For terrain the model matrix is identity (`inverseModel` is identity),
  // so the MC-encoded high/low must reconstruct to `cameraPosition` (WC)
  // exactly. UniformState computes the encoded MC pair from
  // `inverseModel × cameraPosition` (UniformStateComputations.js:404-416).
  if (camHigh && camLow && uniformState.cameraPosition) {
    assertCameraRTERoundTrip(
      camHigh,
      camLow,
      uniformState.cameraPosition,
      "Globe terrain camera UB",
    );
  }
  //>>includeEnd('debug');

  // center3D (vec3 + pad) has to match the encoding center that vertex
  // positions are relative to. `TerrainEncoding.encode` stores each vertex as
  // `(position - encoding.center)`, so the vertex shader reconstructs the
  // world position via `exaggeratedPosition + camera.center3D`. Writing
  // `mesh.center` here when it differs from `encoding.center` leaves the
  // reconstructed world position wrong by exactly that delta, which shows up
  // as per-tile radius variance in wireframe.
  //
  // The two are normally equal, but subtle paths (TerrainFillMesh OBB versus
  // rectangle center, upsampled meshes, cloned encodings) make them diverge,
  // and `encoding.center` is the authoritative reference point the vertices
  // were encoded against.
  const encodingCenter = mesh.encoding?.center;
  const meshCenter = mesh.center;
  const center = encodingCenter || meshCenter || { x: 0, y: 0, z: 0 };
  //>>includeStart('debug', pragmas.debug);
  logDebugTileCenter3D(host, surfaceTile, mesh, center, tile);
  //>>includeEnd('debug');
  const { cxHigh, cyHigh, czHigh, cxLow, cyLow, czLow } =
    splitCenter3DFloat64(center);
  // center3DHigh (vec3 + pad)
  data[offset++] = cxHigh;
  data[offset++] = cyHigh;
  data[offset++] = czHigh;
  data[offset++] = ellipsoidInverseRadii.z;
  // center3DLow (vec3) + pixelRatio (f32).
  //
  // The trailing slot after a vec3 was padding; it now carries the device
  // pixel ratio, the WGSL counterpart of GLSL's `czm_pixelRatio` automatic
  // uniform, so a globe material can convert a CSS-pixel width into device
  // pixels the way its GLSL source does. Reusing the pad rather than
  // appending keeps `CAMERA_UNIFORM_FLOATS` and every tail offset unchanged.
  // The value is 1.0 on an ordinary display, which is what the field
  // previously held as padding, so the default globe is unaffected.
  data[offset++] = cxLow;
  data[offset++] = cyLow;
  data[offset++] = czLow;
  data[offset++] = uniformState.pixelRatio ?? 1.0;

  // sunDirectionEC (vec3) + enableLighting (f32).
  //
  // The value packed is `lightDirectionEC`, the scene light direction, not
  // `sunDirectionEC`. With a SunLight the two are identical (see
  // `UniformState.update` lines 836-844), but when the scene overrides
  // `scene.light` with a custom `DirectionalLight` — Bathymetry's per-frame
  // hillshade direction, for instance — only `lightDirectionEC` reflects the
  // user-set value. Upstream `GlobeFS.glsl` references
  // `czm_lightDirectionEC` everywhere; packing `sunDirectionEC` here makes
  // the Lambert term and day/night fade read the wrong direction and renders
  // custom-light demos dark. The WGSL field keeps the name `sunDirectionEC`
  // for compatibility with existing shader code; the name is a misnomer that
  // a rename would have to fix on both sides at once.
  const lightDir = uniformState.lightDirectionEC;
  data[offset++] = lightDir.x;
  data[offset++] = lightDir.y;
  data[offset++] = lightDir.z;
  data[offset++] = tileProvider.enableLighting ? 1.0 : 0.0;

  // scaleAndBias (mat4x4, 16 floats) — for quantized mesh decompression
  const encoding = mesh.encoding;
  offset = packMeshScaleAndBias(data, offset, encoding);

  // minMaxHeight (vec2) + ellipsoidRadius (f32) + vesselWakeGate (f32)
  // ellipsoidRadius carries the tile provider's ellipsoid maximum radius
  // so the shader's altitude calculations work for non-WGS84 ellipsoids
  // (Mars, Moon, custom). Falls through to 0 when unavailable; the shader
  // detects a zero and substitutes the WGS84 fallback constant.
  data[offset++] = encoding?.minimumHeight ?? 0.0;
  data[offset++] = encoding?.maximumHeight ?? 0.0;
  data[offset++] = ellipsoid?.maximumRadius ?? 0.0;
  data[offset++] = waterControls.vesselWakeGate; // CameraUniforms.vesselWakeGate

  offset = packTileRectangleAndPlanarMode(
    data,
    offset,
    tile,
    isPlanarMode,
    mapProjection,
    projectedTileRect,
    frameState,
  );
  data[offset++] = host._getOceanTransitionDeficit
    ? host._getOceanTransitionDeficit()
    : 0; // oceanTransitionDeficit (the former alignment pad)

  // previousViewProjection (mat4x4, 16 floats, offsets 100-115).
  // `UniformState.update()` clones the current viewProjection into
  // `_previousViewProjection` before overwriting it with the new camera
  // state, so on frame N this field is the viewProjection from frame N-1.
  // TAA and motion-vector shaders consume it via
  // `camera.previousViewProjection`. Identity on the very first frame is
  // harmless: motion-vector consumers detect the first frame through a
  // separate "valid history" flag on their own pass.
  const prevVP = uniformState.previousViewProjection;
  if (prevVP) {
    const prev = m4Values(prevVP);
    for (let i = 0; i < 16; i++) data[offset++] = prev[i];
  } else {
    // Identity fallback keeps the shader contract stable.
    data[offset++] = 1;
    data[offset++] = 0;
    data[offset++] = 0;
    data[offset++] = 0;
    data[offset++] = 0;
    data[offset++] = 1;
    data[offset++] = 0;
    data[offset++] = 0;
    data[offset++] = 0;
    data[offset++] = 0;
    data[offset++] = 1;
    data[offset++] = 0;
    data[offset++] = 0;
    data[offset++] = 0;
    data[offset++] = 0;
    data[offset++] = 1;
  }

  offset = packGroundAtmosphereAndLighting(
    data,
    offset,
    tileProvider,
    uniformState,
    frameState,
    sceneMode,
  );

  // Log-depth tail (vec4: near, far, factor, reserved), read by
  // GlobeTerrain.wgsl's `//>>ifdef LOG_DEPTH` blocks as `camera.logDepth`. It
  // carries the live frustum scalars regardless of the flag and is inert on
  // any frame where the LOG_DEPTH pipeline define is not set — that is,
  // whenever `isWebGPULogDepthActive(context, frameState)` is false because
  // the master switch is off or `frameState.useLogDepth` was cleared by 2D,
  // Columbus View, or an orthographic frustum. The globe UB carries these at
  // its tail rather than in the shared CameraUniforms .w lanes (see
  // WebGPULogDepth.ts).
  const usLog = uniformState as unknown as {
    currentFrustum?: { x: number; y: number };
    oneOverLog2FarDepthFromNearPlusOne?: number;
  };
  const ldNear = usLog.currentFrustum?.x ?? 0.0;
  const ldFar = usLog.currentFrustum?.y ?? 0.0;
  let ldFactor = usLog.oneOverLog2FarDepthFromNearPlusOne ?? 0.0;
  if (!(ldFactor > 0.0) && ldFar > ldNear) {
    const log2Far = Math.log2(ldFar - ldNear + 1.0);
    ldFactor = log2Far > 0.0 ? 1.0 / log2Far : 0.0;
  }
  data[offset++] = ldNear;
  data[offset++] = ldFar;
  data[offset++] = ldFactor;
  data[offset++] = 0.0; // reserved
  //>>includeStart('debug', pragmas.debug);
  // Publish the pair this tile's camera UB actually baked. The globe is the
  // reference every other producer's frag_depth is compared against, so its
  // baked pair is half of every depth verdict in the scene. Per-tile but
  // pragma-stripped from release builds, and the last tile wins: they all pack
  // from the same `uniformState` read within one update phase, and a
  // divergence between them is itself the finding.
  recordLogDepthEncoder(uniformState, "globe", ldNear, ldFar, ldFactor);
  //>>includeEnd('debug');

  offset = packGlobePickColor(data, offset, tileProvider);

  // Sun-view beer shadow map tail:
  // cloudShadowVP (mat4, offsets 148-163) + cloudShadowControl (vec4, 164-167).
  // The procedural cloud renderer stashes the world-to-sun-clip matrix and an
  // "active" flag on `context._cloudCache` after rendering the map, which
  // happens after the globe terrain pass, so terrain reads the previous
  // frame's matrix — acceptable for a slow, soft cloud shadow. When inactive,
  // which covers the default and the very first frame before the cloud
  // renderer runs, the packer writes identity plus control.x = 0 so the FS
  // gate stays closed and the render is byte-identical.
  const cloudCache = (
    frameState?.context as unknown as {
      _cloudCache?: {
        shadowActive?: boolean;
        shadowSunViewVP?: Float32Array;
        shadowAbsorption?: number;
        // Eclipse-aware cast-shadow strength, published by the cloud renderer
        // through this same seam. The `?? 1.0` fallback covers any frame that
        // has not published one.
        shadowStrength?: number;
        shadowCascadeActive?: boolean;
        shadowCascadeVP?: Float32Array;
        shadowFrame?: CloudShadowFrame;
        shadowCascadeFrames?: CloudShadowFrame[];
      };
    }
  )?._cloudCache;
  const shadowActive = cloudCache?.shadowActive === true;
  const shadowVP = cloudCache?.shadowSunViewVP;
  // Project through the eye-relative sun-view matrix.
  // `cloudShadowVP * vec4(v_positionMC, 1.0)` is the planet-scale
  // `mvp * vec4(position, 1.0)` the fork's RTE law forbids: both the matrix
  // translation column and the position are ~6.4e6 m in f32. In SCENE3D the
  // fragment already carries `v_positionRTE`, the exact high/low
  // camera-relative vector CSM samples with, so the shared cloud-shadow frame
  // owner emits the matrix relative to this packer's camera and the product
  // stays small.
  //
  // The planar modes have no ECEF camera-relative fragment position, so they
  // keep the absolute matrix and `v_positionMC`.
  const cloudShadowFrame = cloudCache?.shadowFrame;
  const cloudShadowCascadeFrames = cloudCache?.shadowCascadeFrames;
  const cloudShadowEyeX = camHigh.x + camLow.x;
  const cloudShadowEyeY = camHigh.y + camLow.y;
  const cloudShadowEyeZ = camHigh.z + camLow.z;
  // The opt-in cascade tier renders a 3-cascade atlas and stashes three
  // forward VPs (48 floats). Cascade 0 goes in the cloudShadowVP field above;
  // cloudShadowControl.w carries the cascade count (3.0) so the FS takes the
  // cascade branch. Cascades 1 and 2 are appended at the struct tail below.
  const cascadeActive = cloudCache?.shadowCascadeActive === true;
  const cascadeVP = cloudCache?.shadowCascadeVP;
  const cascadeReady = cascadeActive && !!cascadeVP && cascadeVP.length >= 48;
  // The flag the FS reads applies to every matrix in the struct at once: a mix
  // of eye-relative and absolute VPs would silently project the wrong operand
  // through one cascade. Every frame this branch will emit must therefore be
  // valid.
  const cloudShadowRelativeToEye =
    sceneMode === 3 &&
    cloudShadowFrame?.valid === true &&
    (!cascadeReady ||
      (cloudShadowCascadeFrames?.length === 3 &&
        cloudShadowCascadeFrames.every((frame) => frame.valid)));
  if (cascadeReady) {
    if (cloudShadowRelativeToEye && cloudShadowCascadeFrames?.[0]) {
      writeCloudShadowViewProjectionRelativeToEye(
        data,
        offset,
        cloudShadowCascadeFrames[0],
        cloudShadowEyeX,
        cloudShadowEyeY,
        cloudShadowEyeZ,
      );
      offset += 16;
    } else {
      for (let i = 0; i < 16; i++) data[offset++] = cascadeVP![i]; // cascade 0 VP
    }
    data[offset++] = 1.0; // x = enabled
    data[offset++] = cloudCache?.shadowAbsorption ?? 0.04; // y = absorption
    data[offset++] = cloudCache?.shadowStrength ?? 1.0; // z = strength
    data[offset++] = 3.0; // w = cascade count (cascaded atlas branch)
  } else if (shadowActive && shadowVP && shadowVP.length >= 16) {
    if (cloudShadowRelativeToEye) {
      writeCloudShadowViewProjectionRelativeToEye(
        data,
        offset,
        cloudShadowFrame!,
        cloudShadowEyeX,
        cloudShadowEyeY,
        cloudShadowEyeZ,
      );
      offset += 16;
    } else {
      for (let i = 0; i < 16; i++) data[offset++] = shadowVP[i];
    }
    data[offset++] = 1.0; // x = enabled
    data[offset++] = cloudCache?.shadowAbsorption ?? 0.04; // y = absorption
    data[offset++] = cloudCache?.shadowStrength ?? 1.0; // z = strength
    data[offset++] = 0.0; // w = cascade count 0 (single-map branch)
  } else {
    // Identity matrix + disabled control (byte-identical default).
    data[offset++] = 1.0;
    data[offset++] = 0.0;
    data[offset++] = 0.0;
    data[offset++] = 0.0;
    data[offset++] = 0.0;
    data[offset++] = 1.0;
    data[offset++] = 0.0;
    data[offset++] = 0.0;
    data[offset++] = 0.0;
    data[offset++] = 0.0;
    data[offset++] = 1.0;
    data[offset++] = 0.0;
    data[offset++] = 0.0;
    data[offset++] = 0.0;
    data[offset++] = 0.0;
    data[offset++] = 1.0;
    data[offset++] = 0.0; // x = disabled
    data[offset++] = 0.0;
    data[offset++] = 0.0;
    data[offset++] = 0.0;
  }

  offset = packUndergroundTranslucencyAndHdr(
    data,
    offset,
    tileProvider,
    uniformState,
    frameState,
    sceneMode,
    waterControls,
  );

  // Cloud-shadow cascade tail (196-231): cloudShadowVP1 (mat4) +
  // cloudShadowVP2 (mat4) are the mid and far cascade forward VPs, cascade 0
  // being packed above into cloudShadowVP. cloudShadowCascadeParams (vec4)
  // carries x = atlas tile count (3.0), y = eye-relative flag, and z/w = 0.0
  // (reserved; water transparency and dive depth live in `waterCameraControl`
  // at floats 264-267). The matrices and the atlas count are all-zero unless
  // the opt-in cascade tier rendered the atlas this frame, so the FS single-map
  // branch stays byte-identical.
  if (cascadeReady) {
    for (let ci = 1; ci < 3; ci++) {
      const cascadeFrame = cloudShadowCascadeFrames?.[ci];
      if (cloudShadowRelativeToEye && cascadeFrame) {
        writeCloudShadowViewProjectionRelativeToEye(
          data,
          offset,
          cascadeFrame,
          cloudShadowEyeX,
          cloudShadowEyeY,
          cloudShadowEyeZ,
        );
        offset += 16;
      } else {
        const base = ci * 16;
        for (let i = base; i < base + 16; i++) data[offset++] = cascadeVP![i];
      }
    }
    data[offset++] = 3.0; // x = tile count
    // y > 0.5 tells the FS the sun-view matrices above are eye-relative and
    // that it must project `v_positionRTE` rather than the full-ECEF
    // `v_positionMC`.
    data[offset++] = cloudShadowRelativeToEye ? 1.0 : 0.0;
    data[offset++] = 0.0; // z = reserved
    data[offset++] = 0.0; // w = reserved
  } else {
    for (let i = 0; i < 32; i++) data[offset++] = 0.0;
    data[offset++] = 0.0; // x = tile count (single-map branch)
    data[offset++] = cloudShadowRelativeToEye ? 1.0 : 0.0; // y = eye-relative VP
    data[offset++] = 0.0; // z = reserved
    data[offset++] = 0.0; // w = reserved
  }

  // Celestial water reflection (232-243). Off is exact: every one of the
  // twelve floats is positive zero unless `Globe.oceanCelestialReflection` is
  // set, so the shader gate stays shut and the ocean branches read nothing
  // they did not read before this tail existed.
  //
  // The resolver is shared with the FFT ocean rather than re-derived here:
  // both oceans clamp the same way, floor the same intensities and zero the
  // same stale-Moon bearing, and two copies of that would drift.
  writeCelestialWaterTail(data, offset, tileProvider, uniformState, frameState);
  offset += CELESTIAL_WATER_FLOATS;

  // Eye cartographic frame (244-263) — czm_eyeCartographic / czm_eyeToEnu /
  // czm_eyeEllipsoidCurvature, the three inputs of
  // `csm_eyeToCartographicDelta`. Appended, so no offset above moved.
  writeEyeCartographicTail(data, offset, uniformState);
  offset += EYE_CARTOGRAPHIC_FLOATS;
  // The eye-cartographic vec3's alignment lane carries the unwrapped scene wave
  // seconds, the clock GlobeFS.glsl's classic waves run on
  // (`u_oceanWaveSeconds`). Only the opt-in WATER_PROVIDER_PARITY variant reads
  // it; the shipped march keeps the wrapped tile clock, which is commensurate
  // with its own rates and not with czm_getWaterNoise's (water round 6).
  data[OCEAN_WAVE_SECONDS_OFFSET] = tileProvider.oceanWaveSeconds ?? 0.0;

  // Dedicated water camera tail (264-271) plus `rovSpotlightGain` (262) and
  // `emergenceWetness` (263); see `WebGPUGlobeSurfaceWaterUB`.
  writeWaterCameraTail(
    data,
    offset,
    waterLanes,
    tile,
    tileProvider.enableEnhancedOcean === true,
  );
  offset += WATER_CAMERA_TAIL_FLOATS;

  // The packer walks one cursor through a struct declared in a different file
  // and a different language. A lane added to the WGSL struct without a
  // matching write here leaves the tail reading whatever the previous frame's
  // allocation left behind, which is a live-looking value rather than a zero,
  // and nothing else in the pipeline would say so.
  //>>includeStart('debug', pragmas.debug);
  if (offset !== CAMERA_UNIFORM_FLOATS) {
    console.error(
      `[CesiumJS:webgpu] Terrain camera UB wrote ${offset} floats, but CameraUniforms declares ${CAMERA_UNIFORM_FLOATS}`,
    );
  }
  //>>includeEnd('debug');

  stashGlobeLogDepthEncode(uniformState, ldNear, ldFar, ldFactor);

  const bufferSize = Math.max(CAMERA_UNIFORM_BYTES, 256);
  return writeUniformSlice(
    device,
    frameState,
    data,
    bufferSize,
    "Terrain camera UB",
  );
}

/**
 * Write the celestial-water reflection tail into the globe's camera uniform
 * buffer.
 *
 * The twelve floats are exactly positive zero while the feature is off, so the
 * shader's `celestialControl.x > 0.0` gate stays shut and both ocean branches
 * evaluate exactly the arithmetic they evaluated before this tail existed.
 *
 * The Moon is supplied in EYE coordinates because that is the frame
 * `computeEnhancedOcean` shades in: it receives `normalEC`, builds its ENU
 * frame from it, and evaluates every glint against an eye-space view
 * direction. The FFT surface asks the same resolver for a world-space Moon
 * because its shader works in world space. Neither frame is resolved here; the
 * caller states which one it wants and the shared law does the rest.
 *
 * @param data The camera-UB scratch array.
 * @param offset First float index of the tail.
 * @param tileProvider The globe tile provider carrying the mirrored controls.
 * @param uniformState The frame's uniform state, read for the eye-space Moon.
 * @param frameState The frame state, read for the illuminated fraction.
 * @private
 */
export function writeCelestialWaterTail(
  data: Float32Array,
  offset: number,
  tileProvider: CesiumGlobeTileProvider | undefined,
  uniformState: CesiumUniformState | undefined,
  frameState: CesiumFrameState | undefined,
): void {
  const tail = resolveCelestialWaterTail(
    {
      enabled: tileProvider?.oceanCelestialReflection === true,
      roughness: tileProvider?.oceanCelestialRoughness,
      sunIntensity: tileProvider?.oceanCelestialSunIntensity,
      moonIntensity: tileProvider?.oceanCelestialMoonIntensity,
    },
    uniformState?.moonDirectionEC,
    frameState?.moonPhaseFraction,
  );

  data[offset + 0] = tail.enable;
  data[offset + 1] = tail.roughness;
  data[offset + 2] = tail.sunIntensity;
  data[offset + 3] = tail.sinAngularRadius;
  data[offset + 4] = tail.moonDirection.x;
  data[offset + 5] = tail.moonDirection.y;
  data[offset + 6] = tail.moonDirection.z;
  data[offset + 7] = tail.moonPhase;
  data[offset + 8] = tail.moonIntensity;
  data[offset + 9] = tail.moonSinAngularRadius;
  data[offset + 10] = 0.0;
  data[offset + 11] = 0.0;
}
