/// <reference types="@webgpu/types" />
import Cartesian3 from "../../Core/Cartesian3.js";
import defined from "../../Core/defined.js";
import EncodedCartesian3 from "../../Core/EncodedCartesian3.js";
import Matrix3 from "../../Core/Matrix3.js";
import Matrix4 from "../../Core/Matrix4.js";
import SceneMode from "../../Scene/SceneMode.js";
import ShadowMode from "../../Scene/ShadowMode.js";
import WebGPUBuffer from "./WebGPUBuffer.js";
import {
  createPackedMaterialUploadState,
  uploadPackedMaterialUniformsIfChanged,
} from "./WebGPUModelMaterialAndLightPack.js";
import {
  scratchCameraMC,
  scratchEncodedCamera,
  scratchInverseModel,
} from "./WebGPUModelCameraAndCapturePack.js";
import type {
  ModelCommandShadowFlags,
  ModelShadowCastUniformHost,
  SceneCaptureModelsLike,
} from "./WebGPUModelTypes.js";

const scratchShadowModelLinear = new Matrix4();

const disabledModelCommandShadowFlags: ModelCommandShadowFlags = Object.freeze({
  castShadows: false,
  receiveShadows: false,
});
const modelCommandShadowFlagsByMode: readonly ModelCommandShadowFlags[] =
  Object.freeze([
    disabledModelCommandShadowFlags,
    Object.freeze({ castShadows: true, receiveShadows: true }),
    Object.freeze({ castShadows: true, receiveShadows: false }),
    Object.freeze({ castShadows: false, receiveShadows: true }),
  ]);

export function getModelCommandShadowFlags(
  shadowMode: number | undefined,
  isClassifier: boolean,
  isColorCommand: boolean,
): ModelCommandShadowFlags {
  if (isClassifier || !isColorCommand) {
    return disabledModelCommandShadowFlags;
  }

  const resolvedMode = shadowMode ?? ShadowMode.ENABLED;
  return (
    modelCommandShadowFlagsByMode[resolvedMode] ??
    disabledModelCommandShadowFlags
  );
}

export function getStyledTranslucentModelShadowFlags(
  colorShadowFlags: ModelCommandShadowFlags,
): ModelCommandShadowFlags {
  return colorShadowFlags.receiveShadows
    ? modelCommandShadowFlagsByMode[ShadowMode.RECEIVE_ONLY]
    : disabledModelCommandShadowFlags;
}

export function getModelShadowCastLayout(
  primHasSkinning: boolean,
  instanceCount: number,
  hasJointBuffer: boolean,
  hasInstancingBuffer: boolean,
): string | undefined {
  if (primHasSkinning) {
    // A combined skinning + instancing shader does not exist yet. Selecting the
    // skinned-only layout would cast every instance at the same transform.
    return instanceCount === 1 && hasJointBuffer ? "modelSkinned" : undefined;
  }
  if (instanceCount === 1) {
    return "modelP12";
  }
  return instanceCount > 1 && hasInstancingBuffer
    ? "modelInstancedSB"
    : undefined;
}

export function isModelShadowPassActive(frameState: CesiumFrameState): boolean {
  return (
    frameState.shadowMaps.length > 0 &&
    frameState.passes.pick !== true &&
    frameState.passes.pickVoxel !== true &&
    frameState.mode === SceneMode.SCENE3D
  );
}

export function isModelShadowCastingActive(
  castShadows: boolean,
  frameState: CesiumFrameState,
): boolean {
  return castShadows && isModelShadowPassActive(frameState);
}

export function isModelShadowReceivingActive(
  receiveShadows: boolean,
  shadowPassActive: boolean,
  hasCurrentLightShadowMap: boolean,
): boolean {
  return receiveShadows && shadowPassActive && hasCurrentLightShadowMap;
}

export function getCurrentModelLightShadowMap(
  frameState: CesiumFrameState,
  shadowPassActive: boolean,
): CesiumShadowMap | undefined {
  if (!shadowPassActive) {
    return undefined;
  }

  const shadowMaps = frameState.shadowMaps;
  for (let i = 0; i < shadowMaps.length; i++) {
    const shadowMap = shadowMaps[i] as CesiumShadowMap & {
      fromLightSource?: boolean;
    };
    if (shadowMap.fromLightSource === true) {
      return shadowMap;
    }
  }
  return undefined;
}

/**
 * Packs and uploads one model-shadow transform only when its exact bytes changed.
 * The host owns both the buffer and the comparison state, so identity nodes can
 * share the model host while articulated nodes retain independent transforms.
 */
export function updateModelShadowCastUniform(
  device: GPUDevice,
  host: ModelShadowCastUniformHost,
  nodeModelMatrix: Matrix4,
  label: string,
  cameraPositionWC: Cartesian3 = Cartesian3.ZERO,
  packedCameraData?: Float32Array,
): WebGPUBuffer {
  let bufferCreated = false;
  if (
    !defined(host.shadowCastUB) ||
    host.shadowCastUB.isDestroyed ||
    host.shadowCastDevice !== device
  ) {
    if (defined(host.shadowCastUB) && !host.shadowCastUB.isDestroyed) {
      host.shadowCastUB.destroy();
    }
    host.shadowCastUB = WebGPUBuffer.createUniformBuffer(
      device,
      96, // linear model matrix + encoded camera position in model coordinates
      undefined,
      label,
    );
    host.shadowCastDevice = device;
    bufferCreated = true;
  }
  if (!defined(host.shadowCastData)) {
    host.shadowCastData = new Float32Array(24);
  }
  // A replacement GPU buffer has no contents even when a stale host-side
  // comparison state says the packed matrix was already uploaded.
  if (bufferCreated || !defined(host.shadowCastUploadState)) {
    host.shadowCastUploadState = createPackedMaterialUploadState(
      host.shadowCastData,
    );
  }

  // Keep world-scale translation out of f32 entirely. The cast shaders work
  // in model-space relative-to-eye coordinates, then rotate/scale that small
  // vector into camera-relative world coordinates with this translation-free
  // matrix. This is the same precision architecture as the color path.
  Matrix4.clone(nodeModelMatrix, scratchShadowModelLinear);
  scratchShadowModelLinear[12] = 0.0;
  scratchShadowModelLinear[13] = 0.0;
  scratchShadowModelLinear[14] = 0.0;
  Matrix4.pack(scratchShadowModelLinear, host.shadowCastData, 0);

  // The color camera UBO is packed before commands are emitted and already
  // contains this exact model-space encoded eye at floats 48..54. Reuse it so
  // enabling shadow casting does not add a second Matrix4.inverse for every
  // model node on every moving-camera frame. Direct/spec callers retain the
  // standalone calculation path.
  if (defined(packedCameraData)) {
    host.shadowCastData[16] = packedCameraData[48];
    host.shadowCastData[17] = packedCameraData[49];
    host.shadowCastData[18] = packedCameraData[50];
    host.shadowCastData[20] = packedCameraData[52];
    host.shadowCastData[21] = packedCameraData[53];
    host.shadowCastData[22] = packedCameraData[54];
  } else {
    Matrix4.inverse(nodeModelMatrix, scratchInverseModel);
    Matrix4.multiplyByPoint(
      scratchInverseModel,
      cameraPositionWC,
      scratchCameraMC,
    );
    EncodedCartesian3.fromCartesian(scratchCameraMC, scratchEncodedCamera);
    host.shadowCastData[16] = scratchEncodedCamera.high.x;
    host.shadowCastData[17] = scratchEncodedCamera.high.y;
    host.shadowCastData[18] = scratchEncodedCamera.high.z;
    host.shadowCastData[20] = scratchEncodedCamera.low.x;
    host.shadowCastData[21] = scratchEncodedCamera.low.y;
    host.shadowCastData[22] = scratchEncodedCamera.low.z;
  }
  host.shadowCastData[19] = 0.0;
  host.shadowCastData[23] = 0.0;
  uploadPackedMaterialUniformsIfChanged(
    device,
    host.shadowCastUB.buffer,
    host.shadowCastData,
    host.shadowCastUploadState,
  );
  return host.shadowCastUB;
}

// Return shapes of the untyped-JS resource helpers (declared `@returns {object}`).
declare global {
  interface CesiumFrameState {
    useHDR?: boolean;
    atmosphereSkyIrradiance?: { x: number; y: number; z: number } | null;
    // The per-frame eclipse dimming multiplier published by `Scene.render`.
    // Exactly 1.0 outside a solar eclipse.
    eclipseSceneLightFactor?: number;
    // Earth's shadow at the Moon, published by `Scene.updateFrameState`. Only
    // the disc-averaged brightness is read here; the full shape is documented
    // on `FrameState#lunarEclipse`.
    lunarEclipse?: {
      inProgress?: boolean;
      discLuminanceFactor?: number;
    } | null;
    scene?: {
      _webgpuPickHoverEnabled?: boolean;
      [key: string]: unknown;
    } | null;
    pickedMetadataInfo?: { propertyName?: string } | null;
  }
  interface CesiumUniformState {
    view3D?: Matrix4;
    inverseViewRotation?: Matrix3;
    inverseViewRotation3D?: Matrix3;
  }
}

/**
 * Publish exactly one capture record per model per logical frame. Pick and
 * offscreen mini-frames can reuse the scene frame number after the main render;
 * replacing that model's prior record prevents the next environment capture
 * from replaying both stale and freshly-promoted bind entries.
 */
export function upsertModelCapturePublishEntry(
  models: SceneCaptureModelsLike["models"],
  entry: SceneCaptureModelsLike["models"][number],
): void {
  for (let i = 0; i < models.length; i++) {
    if (models[i].model === entry.model) {
      models[i] = entry;
      return;
    }
  }
  models.push(entry);
}
