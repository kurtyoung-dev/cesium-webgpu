/// <reference types="@webgpu/types" />
import {
  BoundingSphere,
  Cartesian3,
  defined,
  EncodedCartesian3,
  Matrix4,
} from "@cesium/core";
import { updatePackedJointMatrices } from "../../Scene/Model/ModelSkinData.js";
import { isDeviceLost } from "./WebGPUDeviceInvalidationBus.js";
import type {
  ModelCameraBinding,
  ModelViewLightSlice,
} from "./WebGPUModelCameraArena.js";
import { createEffectsBindGroup } from "./WebGPUEffectsBindGroup.js";
import { packCameraLogDepthLanes } from "./WebGPULogDepth.js";
import { buildMergedMaterialBindGroup } from "./WebGPUModelIBLAndInstanceBindGroups.js";
import { packLightUniforms } from "./WebGPUModelMaterialAndLightPack.js";
import {
  CAMERA_UNIFORM_SIZE,
  LIGHT_UNIFORM_SIZE,
  type CapturePointEffectsConfig,
  type CaptureRecord,
  type ModelLightWorkCounters,
  type ModelLike,
  type ModelRenderContext,
  type ModelWebGPUCache,
  type NodeCache,
  type PipelineCacheLike,
  type PreviousMatrixHost,
  type RuntimeNodeLike,
} from "./WebGPUModelTypes.js";

// Scratch variables.

const scratchModelView = new Matrix4();
const scratchMVRTE = new Matrix4();
const scratchMVPRTE = new Matrix4();
const scratchNormal = new Matrix4();
const scratchInverseModel = new Matrix4();
export const scratchCameraMC = new Cartesian3();
export const scratchEncodedCamera = new EncodedCartesian3();
// Previous-frame twins of the four above, for the previous relative-to-eye
// matrix and the previous model-space encoded eye.
const scratchPrevModelRTE = new Matrix4();
const scratchPrevMVPRTE = new Matrix4();
const scratchPrevInverseModel = new Matrix4();
const scratchPrevCameraMC = new Cartesian3();
const scratchPrevEncodedCamera = new EncodedCartesian3();
// Scratch for the accurate-2D 3D normal matrix override (see
// overrideProject2DNormalMatrix).
const scratchModelView3D = new Matrix4();
const scratchNormal3D = new Matrix4();
// Per-runtime-node modelMatrix scratch for
// `modelMatrix * runtimeNode.computedTransform`. Reused per node per frame.
// `transformToRoot` is not the correct factor here: per `ModelRuntimeNode` it
// excludes the node's own transform. WebGL's
// `ModelMatrixUpdateStage.updateRuntimeNode` multiplies in
// `runtimeNode.transform` before consuming, which is equivalent to using
// `runtimeNode.computedTransform`.
export const scratchNodeModelMatrix = new Matrix4();

// Reused per-frame scratch for the accurate-2D (`projectTo2D:true`) path: the
// model's ECEF world origin, the per-node 3D world matrix used to reproject
// positions, and a corner-point accumulator for the morphed 2D bounding
// volume.
export const scratchProject2DWorldOrigin = new Cartesian3();
export const scratchProject2DNodeWorld = new Matrix4();

// Reused scratch for the SCENE2D IDL-crossing duplicate command (mirrors
// WebGL `ModelDrawCommand.updateModelMatrix2D` / `derive2DCommand`). Only
// touched when `idlDuplicateActive` is armed.
export const scratchIdl2DModelMatrix = new Matrix4();
// The previous frame's node matrix under the same y-shift, so the duplicate's
// previous-frame camera pair mirrors the pair packed from the current shift.
export const scratchPrevIdl2DModelMatrix = new Matrix4();

// Union the per-primitive accurate 2D bounding spheres (computed by
// SceneMode2DPipelineStage into `runtimePrimitive.boundingSphere2D`) into a
// single model-level 2D volume.
// This is the "morphed" flat bounding box the accurate-2D command culls
// against, in the same projected frame as the camera. Returns undefined when
// no 2D spheres are available yet (caller falls back to the ECEF sphere).
export function computeModel2DBoundingVolume(
  model: ModelLike,
  cache: ModelWebGPUCache,
) {
  const runtimeNodes = model._sceneGraph?._runtimeNodes;
  if (!defined(runtimeNodes)) {
    return undefined;
  }
  if (!defined(cache._project2DBoundingSphere)) {
    cache._project2DBoundingSphere = new BoundingSphere();
  }
  const out = cache._project2DBoundingSphere;
  let started = false;
  for (let i = 0; i < runtimeNodes.length; i++) {
    const node = runtimeNodes[i];
    const prims = node?.runtimePrimitives;
    if (!defined(prims)) {
      continue;
    }
    for (let j = 0; j < prims.length; j++) {
      const bs = prims[j]?.boundingSphere2D;
      if (!defined(bs)) {
        continue;
      }
      if (!started) {
        BoundingSphere.clone(bs, out);
        started = true;
      } else {
        BoundingSphere.union(out, bs, out);
      }
    }
  }
  return started ? out : undefined;
}

// Reused per-primitive-per-face capture camera UB staging buffer. The pack
// writes into this and the ring allocator copies the bytes to a per-frame
// slice, so a single module-scope scratch suffices for all 6 faces × N
// primitives.
const captureCameraData = new Float32Array(CAMERA_UNIFORM_SIZE / 4);
// Capture faces cannot bind the primitive's persistent on-screen light UB.
// Punctual positions and the eye-to-world rotation are view-owned, and capture
// is recorded before the main view in the same submission. Pack one immutable
// ring slice per model/face so neither view can overwrite bytes that an
// already-recorded draw will consume later.
const captureLightData = new Float32Array(LIGHT_UNIFORM_SIZE / 4);

// Cheap "is identity" check used to skip per-node camera resource allocation
// when the node has no parent-chain transform
// (the common case for single-node models). Inlined comparison avoids the
// O(16) `Matrix4.equalsEpsilon` and the closure cost of an exact-equals path
// when called per-node per-frame.
export function isIdentityMatrix4(m: ArrayLike<number>) {
  return (
    m[0] === 1 &&
    m[5] === 1 &&
    m[10] === 1 &&
    m[15] === 1 &&
    m[1] === 0 &&
    m[2] === 0 &&
    m[3] === 0 &&
    m[4] === 0 &&
    m[6] === 0 &&
    m[7] === 0 &&
    m[8] === 0 &&
    m[9] === 0 &&
    m[11] === 0 &&
    m[12] === 0 &&
    m[13] === 0 &&
    m[14] === 0
  );
}

// Camera uniform packing.

/**
 * Resolves the exact context that owns both the mutable model arena and its
 * uniform ring. A pooled GPUDevice can back multiple contexts, so neither
 * mutable owner may come from the device-shared pipeline cache.
 *
 * Returns null — the documented degradation, where callers skip the draw —
 * when the arena getter reports a dead device. That getter returns null on
 * exactly three states: destroyed, terminally lost, and a device whose loss
 * has been published while recovery runs. The third is the one that matters
 * most here, because it is transient and its frames keep arriving: a model
 * drawn during the recovery window must skip, not raise out of the render loop
 * that has to survive to draw the recovered frame.
 *
 * A null arena on a context whose device still claims to be healthy, or a
 * context that has no arena property at all, remains a loud structural error:
 * that is a wiring failure feeding an active model draw, not a device
 * lifecycle state.
 */
export function resolveModelCameraArenaOwner(
  frameState: CesiumFrameState,
): ModelRenderContext | null {
  const context = frameState?.context as unknown as
    ModelRenderContext | undefined;
  if (context?.modelCameraArena) {
    return context;
  }
  if (
    context !== undefined &&
    context.modelCameraArena === null &&
    (context._isDestroyed === true ||
      context._isTerminallyLost === true ||
      isDeviceLost(context.device))
  ) {
    return null;
  }
  throw new Error(
    "[CesiumJS:webgpu] Model camera arena is unavailable for an active model draw.",
  );
}

/**
 * Acquires one group-0 binding pair for `data` + `lightSlice` from the device
 * arena. Ticks the arena on the current frame first, which is idempotent
 * within a frame and clears the bind-group cache when the context has rebuilt
 * its ring (device recovery on the same `GPUDevice`).
 *
 * `lightSlice` is the caller's single light block for this model and view (see
 * {@link acquireModelLightSlice}). It is not re-staged here: several camera
 * blocks (root, each transformed node, the IDL duplicate) address the same
 * light bytes, which is the entire point of hoisting the pack out of the
 * per-primitive loop.
 *
 * Returns null on the dead-device degradation (see
 * {@link resolveModelCameraArenaOwner}); the caller skips the draw.
 */
export function acquireModelCameraBinding(
  device: GPUDevice,
  frameState: CesiumFrameState,
  pipelineCache: PipelineCacheLike,
  data: Float32Array,
  label: string,
  lightSlice: ModelViewLightSlice,
): ModelCameraBinding | null {
  const context = resolveModelCameraArenaOwner(frameState);
  if (context === null) {
    return null;
  }
  const allocator = context.uniformAllocator ?? null;
  const arena = context.modelCameraArena!;
  arena.beginFrame(frameState?.frameNumber ?? 0, allocator);
  return arena.acquire(
    device,
    allocator,
    pipelineCache.cameraBGL,
    data,
    CAMERA_UNIFORM_SIZE,
    label,
    lightSlice,
    LIGHT_UNIFORM_SIZE,
  );
}

/**
 * Packs and stages the single light block this model and view share.
 *
 * The block depends only on `frameState` (scene light, eclipse factor, sky
 * irradiance, punctual lights, active RTE eye) and `model` (IBL factors,
 * asset lights, reflection proxy) — never on the primitive — so packing it
 * per primitive would produce `N` byte-identical copies for an `N`-primitive
 * model. A byte-comparison guard cannot recover that cost either, because
 * camera-relative punctual positions change on every moving-camera frame and
 * only suppress an upload while the camera stands perfectly still.
 *
 * Callers memoize the result in an update-scoped local, never on the model
 * cache: the slice belongs to one allocation epoch, so a later frame would
 * bind bytes the ring has already handed to someone else.
 */
export function acquireModelLightSlice(
  device: GPUDevice,
  frameState: CesiumFrameState,
  data: Float32Array,
  label: string,
): ModelViewLightSlice | null {
  const context = resolveModelCameraArenaOwner(frameState);
  if (context === null) {
    return null;
  }
  const allocator = context.uniformAllocator ?? null;
  const arena = context.modelCameraArena!;
  arena.beginFrame(frameState?.frameNumber ?? 0, allocator);
  return arena.acquireLightSlice(
    device,
    allocator,
    data,
    LIGHT_UNIFORM_SIZE,
    label,
  );
}

/**
 * Realizes this update's single light slice: allocates the model-level staging
 * array on first use, packs it, and stages it into the frame arena.
 *
 * Called at most once per model per update through the callers' update-scoped
 * memo. `lightPacks` therefore counts models, not primitives, and `lightWrites`
 * counts light blocks that reached the GPU — staged into the ring page the
 * context flushes once before submit — rather than individual `writeBuffer`
 * calls, which this path does not make.
 *
 * Returns null on the dead-device degradation (see
 * {@link resolveModelCameraArenaOwner}): nothing was staged, `lightWrites`
 * does not advance, and the caller skips the draw that wanted the slice.
 *
 * @private
 */
export function prepareModelViewLightSlice(
  device: GPUDevice,
  frameState: CesiumFrameState,
  cache: ModelWebGPUCache,
  model: ModelLike,
  preparationWork: ModelLightWorkCounters | undefined,
): ModelViewLightSlice | null {
  if (!defined(cache.lightData)) {
    cache.lightData = new Float32Array(LIGHT_UNIFORM_SIZE / 4);
  }
  if (defined(preparationWork)) {
    preparationWork.lightPacks++;
  }
  packLightUniforms(cache.lightData, frameState, model);
  const slice = acquireModelLightSlice(
    device,
    frameState,
    cache.lightData,
    "Model light",
  );
  if (slice === null) {
    return null;
  }
  if (defined(preparationWork)) {
    preparationWork.lightWrites++;
  }
  return slice;
}

/**
 * Resolve a previous-frame transform, resetting it to the current transform on
 * the first frame after an admission gap. This prevents an offscreen interval
 * from becoming one giant TAA motion vector when the model re-enters view.
 *
 * @private
 */
export function resolvePreviousMatrixForFrame(
  host: PreviousMatrixHost,
  property: "prevModelMatrix" | "prevNodeModelMatrix",
  currentMatrix: Matrix4,
  resetToCurrent: boolean,
): Matrix4 {
  let previousMatrix = host[property];
  if (!defined(previousMatrix)) {
    previousMatrix = Matrix4.clone(currentMatrix);
    host[property] = previousMatrix;
  } else if (resetToCurrent) {
    Matrix4.clone(currentMatrix, previousMatrix);
  }
  return previousMatrix;
}

/**
 * Advance packed joint history without allowing an admission gap to span
 * multiple animation frames. The caller uploads both returned arrays only on
 * an admitted frame; rejected frames never enter this helper or touch the GPU.
 *
 * @private
 */
export function preparePackedJointHistoryForFrame(
  runtimeNode: RuntimeNodeLike,
  nodeCache: NodeCache,
  resetToCurrent: boolean,
): void {
  const current = nodeCache.packedJointMatrices;
  if (!defined(current)) {
    return;
  }
  if (
    !defined(nodeCache.prevPackedJointMatrices) ||
    nodeCache.prevPackedJointMatrices.length !== current.length
  ) {
    nodeCache.prevPackedJointMatrices = new Float32Array(current.length);
  }

  if (resetToCurrent) {
    updatePackedJointMatrices(runtimeNode, current);
    nodeCache.prevPackedJointMatrices.set(current);
  } else {
    nodeCache.prevPackedJointMatrices.set(current);
    updatePackedJointMatrices(runtimeNode, current);
  }
}

export function packCameraUniforms(
  data: Float32Array,
  frameState: CesiumFrameState,
  modelMatrix: Matrix4,
  previousModelMatrix: Matrix4,
) {
  const uniformState = frameState.context.uniformState;

  // modelView = view * model
  Matrix4.multiply(uniformState.view, modelMatrix, scratchModelView);
  // modelViewRTE = modelView with translation zeroed
  Matrix4.clone(scratchModelView, scratchMVRTE);
  scratchMVRTE[12] = 0.0;
  scratchMVRTE[13] = 0.0;
  scratchMVRTE[14] = 0.0;
  // mvpRTE = projection * modelViewRTE
  Matrix4.multiply(uniformState.projection, scratchMVRTE, scratchMVPRTE);

  Matrix4.pack(scratchMVPRTE, data, 0); // [0-15]
  Matrix4.pack(scratchMVRTE, data, 16); // [16-31]

  // Normal matrix = transpose(inverse(modelView))
  Matrix4.inverse(scratchModelView, scratchNormal);
  Matrix4.transpose(scratchNormal, scratchNormal);
  Matrix4.pack(scratchNormal, data, 32); // [32-47]

  // Camera position in model coordinates, which is what the RTE encode needs:
  // inverse(model) * cameraPositionWC → camera in model space.
  //
  // The eye comes from `uniformState.cameraPosition` rather than
  // `frameState.camera.positionWC` so the model eye is fully
  // `uniformState`-driven, like the globe. The two are parity-neutral
  // on-screen: `UniformState.update` calls `updateCamera(frameState.camera)`
  // every frame, which clones `camera.positionWC` into `_cameraPosition`, so
  // they are bit-for-bit identical in every scene mode. The payoff is that the
  // env scene-capture pass's per-face `uniformState.updateCamera(faceCamera)`
  // and its finally-restore repoint the model eye for free, exactly as they
  // already do for the globe.
  // Keep the `inverse(model) * eyeWC` math; `encodedCameraPositionMC` is not a
  // substitute, because it is the ellipsoid-ENU encode and so the wrong frame.
  const eyeWC = uniformState.cameraPosition;
  Matrix4.inverse(modelMatrix, scratchInverseModel);
  Matrix4.multiplyByPoint(scratchInverseModel, eyeWC, scratchCameraMC);
  EncodedCartesian3.fromCartesian(scratchCameraMC, scratchEncodedCamera);

  data[48] = scratchEncodedCamera.high.x;
  data[49] = scratchEncodedCamera.high.y;
  data[50] = scratchEncodedCamera.high.z;
  data[51] = 0.0;
  data[52] = scratchEncodedCamera.low.x;
  data[53] = scratchEncodedCamera.low.y;
  data[54] = scratchEncodedCamera.low.z;
  data[55] = 0.0;

  // Camera position WC (for specular/IBL effects). Same `uniformState`-driven
  // eye as the model-coordinate encode above: parity-neutral on-screen, and
  // face-camera-aware during env scene capture.
  const camWC = eyeWC;
  data[56] = camWC.x;
  data[57] = camWC.y;
  data[58] = camWC.z;
  data[59] = 0.0;

  // Renderer-wide log depth — floats 51/55/59 carry (factor, near, far)
  // per the WebGPULogDepth.ts lane convention. These are otherwise-zero pad
  // lanes; only the LOG_DEPTH module variant reads them.
  packCameraLogDepthLanes(data, 0, uniformState);

  // previousMvpRelativeToEye at offset 60..75 (16 floats): the previous
  // frame's exact twin of `mvpRTE` above. `previousViewProjectionRelativeToEye`
  // is already `previousProjection × (previousView with its translation column
  // zeroed)`, so composing the model transform with its own translation zeroed
  // reproduces `projection × (view × model, translation zeroed)` for the
  // previous frame in one multiply.
  const prevVPRTE = uniformState.previousViewProjectionRelativeToEye;
  if (prevVPRTE) {
    Matrix4.clone(previousModelMatrix, scratchPrevModelRTE);
    scratchPrevModelRTE[12] = 0.0;
    scratchPrevModelRTE[13] = 0.0;
    scratchPrevModelRTE[14] = 0.0;
    Matrix4.multiply(prevVPRTE, scratchPrevModelRTE, scratchPrevMVPRTE);
    Matrix4.pack(scratchPrevMVPRTE, data, 60);
  } else {
    // Column-major identity fallback (frame 0).
    data[60] = 1;
    data[61] = 0;
    data[62] = 0;
    data[63] = 0;
    data[64] = 0;
    data[65] = 1;
    data[66] = 0;
    data[67] = 0;
    data[68] = 0;
    data[69] = 0;
    data[70] = 1;
    data[71] = 0;
    data[72] = 0;
    data[73] = 0;
    data[74] = 0;
    data[75] = 1;
  }

  // Previous model-space encoded eye at floats 76..78 and 80..82. It must be
  // the camera of the same frame as the matrix above, because the exactness of
  // the previous-frame expression rests on `t_V = -R_V · cameraPositionWC`
  // holding for that one frame; `UniformState` records the pair together.
  const prevEyeWC = uniformState.previousCameraPosition;
  if (prevEyeWC) {
    Matrix4.inverse(previousModelMatrix, scratchPrevInverseModel);
    Matrix4.multiplyByPoint(
      scratchPrevInverseModel,
      prevEyeWC,
      scratchPrevCameraMC,
    );
    EncodedCartesian3.fromCartesian(
      scratchPrevCameraMC,
      scratchPrevEncodedCamera,
    );
    data[76] = scratchPrevEncodedCamera.high.x;
    data[77] = scratchPrevEncodedCamera.high.y;
    data[78] = scratchPrevEncodedCamera.high.z;
    data[80] = scratchPrevEncodedCamera.low.x;
    data[81] = scratchPrevEncodedCamera.low.y;
    data[82] = scratchPrevEncodedCamera.low.z;
  } else {
    data[76] = 0.0;
    data[77] = 0.0;
    data[78] = 0.0;
    data[80] = 0.0;
    data[81] = 0.0;
    data[82] = 0.0;
  }
  data[79] = 0.0;
  data[83] = 0.0;

  // previousViewProjection at offset 84..99 (16 floats).
  // `UniformState.update()` clones the current viewProjection into
  // `_previousViewProjection` before overwriting it with the new camera
  // state, so on frame N this slot holds frame N-1's viewProjection. Every
  // camera uniform block carries it; the model velocity stage reprojects
  // through the relative-to-eye pair above instead.
  const prevVP = uniformState.previousViewProjection;
  if (prevVP) {
    Matrix4.pack(prevVP, data, 84);
  } else {
    // Column-major identity fallback (frame 0).
    data[84] = 1;
    data[85] = 0;
    data[86] = 0;
    data[87] = 0;
    data[88] = 0;
    data[89] = 1;
    data[90] = 0;
    data[91] = 0;
    data[92] = 0;
    data[93] = 0;
    data[94] = 1;
    data[95] = 0;
    data[96] = 0;
    data[97] = 0;
    data[98] = 0;
    data[99] = 1;
  }

  // HDR gate at float 100 (camera.hdrControl.x). Mirrors WebGL's `#ifdef HDR` in
  // LightingStageFS: when `scene.highDynamicRange` is on (`frameState.useHDR`)
  // the model shader's `tonemapAndGamma` skips the inline tonemap and gamma
  // encode so the post-process Tonemap stage does it once. Zero on the default
  // SDR path, which leaves that path byte-identical.
  data[100] = frameState.useHDR === true ? 1.0 : 0.0;
  data[101] = 0.0;
  data[102] = 0.0;
  data[103] = 0.0;

  // Eye cartographic frame (floats 104-123) + vertical exaggeration (124-127).
  // Kept inline and dependency-free on `uniformState` so CPU-extracted
  // packer harnesses execute verbatim.
  const eyeCarto = uniformState.eyeCartographic;
  const eyeCurvature = uniformState.eyeEllipsoidCurvature;
  const eyeToEnu = uniformState.eyeToEnu;
  const eyeEnuLive =
    eyeCarto !== undefined &&
    eyeCurvature !== undefined &&
    eyeToEnu !== undefined &&
    eyeCarto.z === uniformState.eyeHeight;
  data[104] = eyeEnuLive ? eyeCarto.x : 0.0;
  data[105] = eyeEnuLive ? eyeCarto.y : 0.0;
  data[106] = eyeEnuLive ? eyeCarto.z : 0.0;
  data[107] = 0.0;
  data[108] = eyeEnuLive ? eyeToEnu[0] : 1.0;
  data[109] = eyeEnuLive ? eyeToEnu[1] : 0.0;
  data[110] = eyeEnuLive ? eyeToEnu[2] : 0.0;
  data[111] = 0.0;
  data[112] = eyeEnuLive ? eyeToEnu[3] : 0.0;
  data[113] = eyeEnuLive ? eyeToEnu[4] : 1.0;
  data[114] = eyeEnuLive ? eyeToEnu[5] : 0.0;
  data[115] = 0.0;
  data[116] = eyeEnuLive ? eyeToEnu[6] : 0.0;
  data[117] = eyeEnuLive ? eyeToEnu[7] : 0.0;
  data[118] = eyeEnuLive ? eyeToEnu[8] : 1.0;
  data[119] = 0.0;
  data[120] = eyeEnuLive ? eyeCurvature.x : 0.0;
  data[121] = eyeEnuLive ? eyeCurvature.y : 0.0;
  data[122] = 0.0;
  data[123] = 0.0;
  data[124] = frameState.verticalExaggeration ?? 1.0;
  data[125] = frameState.verticalExaggerationRelativeHeight ?? 0.0;
  data[126] = 0.0;
  data[127] = 0.0;
}

// Overrides the normal matrix (slots 32-47) with the 3D normal matrix for the
// accurate-2D path. `packCameraUniforms` derives the normal matrix from the
// translate(reference) 2D clip matrix, which carries no model orientation, so
// `normalEC` would lose the model's world rotation and diffuse lighting would
// be wrong. WebGL shades projectTo2D models entirely in the 3D eye frame
// (`czm_normal3D` in ModelVS.glsl) while only the clip position is remapped to
// 2D; the light direction the renderer packs
// (`uniformState.lightDirectionEC`) is always in the view3D frame
// (`viewRotation3D` in UniformState.js), so `normalEC` must match it. This
// recomputes `transpose(inverse(view3D × model3DWorld))` from the model-level
// 3D world matrix; per-node rotation for normals is a known residual. The clip
// position, RTE camera encode, and mvp remain the 2D values.
export function overrideProject2DNormalMatrix(
  data: Float32Array,
  frameState: CesiumFrameState,
  model3DWorldMatrix: Matrix4,
) {
  const uniformState = frameState.context.uniformState;
  Matrix4.multiply(uniformState.view3D, model3DWorldMatrix, scratchModelView3D);
  Matrix4.inverse(scratchModelView3D, scratchNormal3D);
  Matrix4.transpose(scratchNormal3D, scratchNormal3D);
  Matrix4.pack(scratchNormal3D, data, 32);
}

// Model capture command builder.

/**
 * Turns one published model entry's per-primitive draw records into
 * single-target capture draw descriptors for the current cube face. Invoked by
 * `WebGPUDynamicEnvironmentMapCapture.runSceneCapture` (via the published
 * `buildCaptureCommands` slot) after it has repointed `uniformState` to the
 * face camera, so the per-primitive camera UB packed here bakes the face-camera
 * RTE eye.
 *
 * Per record:
 *   - acquire a fresh per-frame arena slice for the face-camera UB. The slice
 *     must be its own: `captureCameraData` is a shared staging array the next
 *     record overwrites, and the main pass renders later in this same frame
 *     from its own slices.
 *   - reuse the arena's shared group-0 bind group and address this record's
 *     camera block and the face light block by dynamic offset
 *     (`bindGroup0DynamicOffsets`, ordered `[camera, light]`).
 *   - pack one face-view light UB into another ring slice before the first
 *     record and pair it with every camera slice of this model replay. The
 *     on-screen light block must never be reused, because its camera-relative
 *     positions and rotation belong to another view.
 *   - rebuild the material bind group with a neutral IBL (`iblEntries = null` →
 *     `defaultIBLEntries`) to avoid a one-frame recursive self-reflection,
 *     where the model samples the env cube it is being captured into.
 *   - fetch the single-target `CAPTURE_MODE` pipeline (`getCapturePipeline`).
 *   - reuse the record's already-built merged instance bind group and
 *     vertex/index buffers. Ordinary effects reuse the on-screen group;
 *     point-shadow effects acquire a stable per-face group because their
 *     light position is camera-relative.
 *
 * Returns single-target `ModelCaptureCommand`s matching the consumer contract
 * in `WebGPUDynamicEnvironmentMapCapture.ts`. Guarded on `model.isDestroyed()`
 * (the publish carries last-frame refs; the model may have been torn down).
 *
 * @param {object} entry published model entry `{ model, pipelineCache, records }`
 * @param {GPUDevice} device
 * @param {object} frameState
 * @param {GPUTextureFormat} faceFormat env-cube face color attachment format
 * @returns {object[]} single-target capture draw descriptors
 * @private
 */
export function getOrCreateModelCaptureCommands(
  entry: {
    model?: ModelLike;
    pipelineCache?: PipelineCacheLike;
    records?: CaptureRecord[];
    capturePointEffects?: CapturePointEffectsConfig;
    [key: string]: unknown;
  },
  device: GPUDevice,
  frameState: CesiumFrameState,
  faceFormat: GPUTextureFormat,
) {
  const model = entry.model;
  if (!model || model.isDestroyed?.() === true) {
    return [];
  }
  const pipelineCache = entry.pipelineCache;
  const records = entry.records;
  if (!pipelineCache || !records || records.length === 0) {
    return [];
  }
  // The normal record reuses its on-screen Effects bind group because those
  // resources are camera-independent for ordinary effects. Point shadows are
  // the exception: their light position is packed relative to the active RTE
  // camera. Rebuild after capture has repointed UniformState while retaining
  // the model's normal stable Effects owner. All six cube faces share one eye,
  // so they reuse one exact-byte slot; a distinct main/capture eye resolves to
  // another slot in the same bounded resource group without overwriting
  // in-flight contents.
  let captureEffectsBG: GPUBindGroup | null = null;
  const capturePointEffects = entry.capturePointEffects;
  if (capturePointEffects) {
    const activeCameraPosition = (
      frameState.context as unknown as ModelRenderContext
    ).uniformState?.cameraPosition;
    captureEffectsBG = createEffectsBindGroup(device, frameState, {
      ...capturePointEffects.options,
      cameraInPlaneSpace: activeCameraPosition,
    }).bindGroup;
  }
  const commands = [];
  // One face-view light block per model replay, shared by every record of this
  // face. It is never the on-screen light: those camera-relative positions and
  // the eye→world rotation belong to another view.
  let captureLightSlice: ModelViewLightSlice | null = null;
  for (let r = 0; r < records.length; r++) {
    const rec = records[r];
    if (!rec.indexBuffer || rec.indexCount === 0) {
      continue;
    }
    // Pack the face-camera UB against the record's snapshot model matrix. The
    // eye-swap (uniformState.cameraPosition) means the repointed face camera
    // reaches the model eye automatically.
    //
    // One fresh arena slice per record per face. The slice must be distinct
    // because `captureCameraData` is a single shared staging array that the
    // next record immediately overwrites, and because the main pass renders
    // later in this same frame from its own slices. The bind group, by
    // contrast, is shared: it addresses the whole ring page, and the dynamic
    // offset selects this record's block. That keeps the bind-group count at
    // roughly one per ring page for the entire refresh instead of one per
    // primitive per cube face.
    if (!captureLightSlice) {
      packLightUniforms(captureLightData, frameState, model);
      captureLightSlice = acquireModelLightSlice(
        device,
        frameState,
        captureLightData,
        "Model capture light",
      );
      if (captureLightSlice === null) {
        // Dead-device degradation (resolveModelCameraArenaOwner): the face
        // replay is skipped; capture on a dead device draws nothing anyway.
        return commands;
      }
    }
    // A capture record snapshots exactly one matrix, so the previous-frame
    // argument is that same matrix: the record carries no earlier transform to
    // reach. The previous-frame camera the pack reads belongs to the on-screen
    // view rather than to this cube face — the same mismatch the
    // `previousViewProjection` lane has always carried here — and the capture
    // pass has no velocity attachment to read any of it.
    packCameraUniforms(
      captureCameraData,
      frameState,
      rec.nodeModelMatrix,
      rec.nodeModelMatrix,
    );
    const cameraBinding = acquireModelCameraBinding(
      device,
      frameState,
      pipelineCache,
      captureCameraData,
      "Model capture camera",
      captureLightSlice,
    );
    if (cameraBinding === null) {
      return commands;
    }
    const materialBG = buildMergedMaterialBindGroup(
      device,
      pipelineCache,
      rec.materialBuffer,
      rec.textureEntries,
      rec.featureIdEntries,
      null, // neutral IBL — no recursive self-reflection
      rec.materialDefines,
      frameState,
    );
    // Feed the published metadata chunk before building the capture pipeline
    // so a MODEL_HAS_METADATA capture variant compiles with its generated
    // `struct Metadata`. Clears for non-metadata records.
    if (defined(rec.metadataWGSL)) {
      pipelineCache.setMetadataWGSL(
        rec.metadataWGSL,
        rec.metadataClassHash | 0,
        rec.metadataMatTransport === true,
      );
    } else {
      pipelineCache.clearMetadataWGSL();
    }
    // Sticky-topology contract: set per record before the capture pipeline
    // build, since records from older publishes default to triangle. Both
    // halves of the axis travel on the record.
    pipelineCache.setPrimitiveTopology(
      rec.topology ?? "triangle-list",
      rec.stripIndexFormat,
    );
    const pipeline = pipelineCache.getCapturePipeline(
      rec.alphaMode,
      rec.doubleSided,
      rec.materialDefines,
      faceFormat,
    );
    commands.push({
      pipeline,
      bindGroups: [
        cameraBinding.bindGroup,
        materialBG,
        rec.mergedInstanceBG,
        captureEffectsBG ?? rec.effectsBG,
      ],
      // `cameraBGL` is a dynamic-offset layout, so the capture replay loop in
      // `WebGPUDynamicEnvironmentMapCapture` must forward this.
      bindGroup0DynamicOffsets: cameraBinding.dynamicOffsets,
      vertexBuffers: rec.vertexBuffers,
      indexBuffer: rec.indexBuffer,
      indexCount: rec.indexCount,
      indexFormat: rec.indexFormat,
      instanceCount: rec.instanceCount || 1,
    });
  }
  return commands;
}
