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

// The celestial-reflection control law, shared with the FFT ocean. The law is
// backend-neutral and belongs where both oceans can reach it, not duplicated
// into the packer.
import { resolveCelestialWaterTail } from "../../Scene/CelestialWaterReflection.js";
import { resolveGlobeSurfaceWeathering } from "../../Scene/GlobeSurfaceWeathering.js";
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
import {
  computeModifiedModelView,
  logDebugTileCenter3D,
  packGlobePickColor,
  packGroundAtmosphereAndLighting,
  packMeshScaleAndBias,
  packTileRectangleAndPlanarMode,
  packUndergroundTranslucencyAndHdr,
  preparePlanarAndModifiedView,
  resolveGlobeEllipsoid,
  splitCenter3DFloat64,
  stashGlobeLogDepthEncode,
  writeUniformSlice,
} from "./WebGPUGlobeSurfaceCameraBlocksUB.js";
// Explicit re-exports rather than `export { ... } from` so line-anchored import
// scanners in Node bundler harnesses resolve every binding cleanly.
export {
  computeModifiedModelView,
  OCEAN_GROUP_REPEATS,
  resolveWaterCameraControls,
  resolveWaterCameraLanes,
  shouldRetainSubmergedOceanSkirts,
  WATER_CAMERA_TAIL_FLOATS,
  writeUniformSlice,
  writeWaterCameraTail,
};
export type { WaterCameraControls, WaterCameraControlSource, WaterCameraLanes };
// The shared cloud-shadow RTE frame owner.
import {
  type CloudShadowFrame,
  writeCloudShadowViewProjectionRelativeToEye,
} from "./WebGPUCloudShadowFrame.js";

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
  readonly _tileUniformSlotPool?: {
    readonly generation?: number;
    writeCameraSlot?(
      slotKey: string,
      data: Float32Array,
      byteSize: number,
    ): { buffer: GPUBuffer; offset: number; size: number };
    writeTileSlot?(
      slotKey: string,
      data: Float32Array,
      byteSize: number,
    ): { buffer: GPUBuffer; offset: number; size: number };
    flush?(): void;
  } | null;
  readonly _tileUniformSlotPoolActive?: boolean;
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
  slotKey?: string,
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
  const sceneMode = frameState?.mode ?? 3;
  const planarState = preparePlanarAndModifiedView(
    uniformState,
    mesh,
    frameState,
    tile,
  );
  const modifiedView = planarState.modifiedView;

  // mvpRelativeToEye (mat4x4, 16 floats)
  const mvpRTE = m4Values(uniformState.modelViewProjectionRelativeToEye);
  for (let i = 0; i < 16; i++) data[offset++] = mvpRTE[i];

  // modifiedModelView (mat4x4, 16 floats)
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
  logDebugTileCenter3D(host._diagShouldLog(), surfaceTile, mesh, center, tile);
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
  data[offset++] = encoding?.minimumHeight ?? 0.0;
  data[offset++] = encoding?.maximumHeight ?? 0.0;
  data[offset++] = ellipsoid?.maximumRadius ?? 0.0;
  data[offset++] = waterControls.vesselWakeGate; // CameraUniforms.vesselWakeGate

  offset = packTileRectangleAndPlanarMode(
    data,
    offset,
    tile?.rectangle,
    planarState.useProjectedRect,
    planarState.projectedRect,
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

  // Ground-atmosphere parameters and Lambert lighting (24 floats, offsets 116-139).
  const tp = tileProvider as unknown as {
    dynamicAtmosphereLighting?: boolean;
    showGroundAtmosphere?: boolean;
    enableLighting?: boolean;
  };
  const fs = frameState as
    | (CesiumFrameState & {
        fog?: { enabled?: boolean };
      })
    | undefined;
  const aerialPerspectiveActive =
    (frameState as { aerialPerspective?: boolean })?.aerialPerspective === true;
  const fogEnabled = !aerialPerspectiveActive && fs?.fog?.enabled !== false;
  const groundAtmoEnabled =
    sceneMode === 3 /* SCENE3D */ &&
    !aerialPerspectiveActive &&
    tp.showGroundAtmosphere !== false;
  const atmoEnabled = fogEnabled || groundAtmoEnabled;
  const dynamicLightingActive =
    !!tp.dynamicAtmosphereLighting && !!tp.enableLighting;
  offset = packGroundAtmosphereAndLighting(
    data,
    offset,
    tileProvider,
    uniformState,
    atmoEnabled,
    dynamicLightingActive,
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
  // `logDepth.w` (float 143) carries `terrainPbrWetShoreWidth`.
  const wetShoreWidth = (
    tileProvider as unknown as { terrainPbrWetShoreWidth?: number }
  ).terrainPbrWetShoreWidth;
  data[offset++] = typeof wetShoreWidth === "number" ? wetShoreWidth : 0.18;
  //>>includeStart('debug', pragmas.debug);
  // Publish the pair this tile's camera UB actually baked. The globe is the
  // reference every other producer's frag_depth is compared against, so its
  // baked pair is half of every depth verdict in the scene. Per-tile but
  // pragma-stripped from release builds, and the last tile wins: they all pack
  // from the same `uniformState` read within one update phase, and a
  // divergence between them is itself the finding.
  recordLogDepthEncoder(uniformState, "globe", ldNear, ldFar, ldFactor);
  //>>includeEnd('debug');

  // Globe pick color tail (vec4, offsets 144-147)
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
        shadowBottomMeters?: number;
        shadowTopMeters?: number;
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

  // Underground tint (168-179), translucent-globe alpha (180-191), and hdrControl (192-195).
  offset = packUndergroundTranslucencyAndHdr(
    data,
    offset,
    tileProvider,
    uniformState,
    frameState,
    sceneMode,
    waterControls.detailBias,
  );
  // undergroundControl.z (float 178): the ocean shore detail switch, read by
  // the coastal wet-sand albedo in the terrain fragment shader.
  data[178] =
    (tileProvider as { enableOceanShoreDetail?: boolean })
      .enableOceanShoreDetail === true
      ? 1.0
      : 0.0;

  // Both translucency paths clear y and z. Keep the shore-detail flag
  // in undergroundControl.z and the lightning contribution in .w of
  // translucencyControl independent of the published shadow interval.
  if (data[164] > 0.5) {
    data[189] = cloudCache?.shadowBottomMeters ?? 0;
    data[190] = cloudCache?.shadowTopMeters ?? 0;
  }

  // Cloud-shadow cascade tail (196-231): cloudShadowVP1 (mat4) +
  // cloudShadowVP2 (mat4) are the mid and far cascade forward VPs, cascade 0
  // being packed above into cloudShadowVP. cloudShadowCascadeParams (vec4)
  // carries x = atlas tile count (3.0), y = eye-relative flag, and z/w = 0.0
  // (reserved; water transparency and dive depth live in `waterCameraControl`
  // at floats 264-267). The matrices and the atlas count are all-zero unless
  // the opt-in cascade tier rendered the atlas this frame, so the FS single-map
  // branch stays byte-identical.
  const resolvedSurfaceWeather = resolveGlobeSurfaceWeathering(
    tileProvider as Parameters<typeof resolveGlobeSurfaceWeathering>[0],
    frameState as Parameters<typeof resolveGlobeSurfaceWeathering>[1],
  );
  const surfaceWetness =
    typeof resolvedSurfaceWeather?.wetness === "number"
      ? resolvedSurfaceWeather.wetness
      : 0.0;
  const rainbowStrength =
    typeof resolvedSurfaceWeather?.rainbowStrength === "number"
      ? resolvedSurfaceWeather.rainbowStrength
      : 0.0;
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
    data[offset++] = surfaceWetness; // z = surface wetness (0.0 at default)
    data[offset++] = rainbowStrength; // w = rainbow strength (0.0 at default)
  } else {
    for (let i = 0; i < 32; i++) data[offset++] = 0.0;
    data[offset++] = 0.0; // x = tile count (single-map branch)
    data[offset++] = cloudShadowRelativeToEye ? 1.0 : 0.0; // y = eye-relative VP
    data[offset++] = surfaceWetness; // z = surface wetness (0.0 at default)
    data[offset++] = rainbowStrength; // w = rainbow strength (0.0 at default)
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
  const slotWriter = host._tileUniformSlotPool?.writeCameraSlot;
  if (
    slotKey &&
    host._tileUniformSlotPoolActive === true &&
    typeof slotWriter === "function"
  ) {
    const slice = host._tileUniformSlotPool!.writeCameraSlot!(
      slotKey,
      data,
      bufferSize,
    );
    if (slice && slice.buffer) {
      return slice;
    }
  }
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
