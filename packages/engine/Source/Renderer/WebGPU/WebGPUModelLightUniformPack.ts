/// <reference types="@webgpu/types" />
import { Cartesian3, defined, Matrix3, Matrix4 } from "@cesium/core";
import SceneMode from "../../Scene/SceneMode.js";
import type {
  ModelLike,
  PunctualLightLike,
  SceneLightsLike,
} from "./WebGPUModelTypes.js";

const scratchProxyCenterRel = new Cartesian3();
const scratchLightPack = new Float32Array(164);
const MAX_PUNCTUAL_LIGHTS = 8;
const FLOATS_PER_PUNCTUAL_LIGHT = 20;
const scratchLightVec3a = new Cartesian3();
const scratchLightVec3b = new Cartesian3();

function packPunctualLightRecord(
  data: Float32Array,
  dst: number,
  light: PunctualLightLike,
  type: number,
  cameraPositionWC: Cartesian3,
): void {
  if (type === 0) {
    data[dst + 0] = light.direction?.x ?? 0;
    data[dst + 1] = light.direction?.y ?? 0;
    data[dst + 2] = light.direction?.z ?? 0;
  } else {
    const position = light.position ?? Cartesian3.ZERO;
    data[dst + 0] = position.x - cameraPositionWC.x;
    data[dst + 1] = position.y - cameraPositionWC.y;
    data[dst + 2] = position.z - cameraPositionWC.z;
  }
  data[dst + 3] = type;
  data[dst + 4] = light.color?.red ?? 1;
  data[dst + 5] = light.color?.green ?? 1;
  data[dst + 6] = light.color?.blue ?? 1;
  data[dst + 7] = light.intensity ?? 1;
  data[dst + 8] = light.range ?? 0;
  data[dst + 9] = light.constantAttenuation ?? 0;
  data[dst + 10] = light.linearAttenuation ?? 0;
  data[dst + 11] = light.quadraticAttenuation ?? 0;
  data[dst + 12] = light.innerConeAngle ?? 0;
  data[dst + 13] = light.outerConeAngle ?? 0;
  if (type === 2) {
    data[dst + 16] = light.direction?.x ?? 0;
    data[dst + 17] = light.direction?.y ?? 0;
    data[dst + 18] = light.direction?.z ?? 0;
  }
}

// Packs scene-level `LightCollection` lights together with glTF
// KHR_lights_punctual lights (model-space, transformed by model.modelMatrix
// here) into the per-model UBO's punctual region starting at `floatOffset`.
// Scene lights take priority when the combined count exceeds MAX_LIGHTS=8.
// Point and spot positions are packed camera-relative after f64 CPU
// subtraction; light directions remain in world space.
export function packPunctualLights(
  data: Float32Array,
  floatOffset: number,
  sceneLights: SceneLightsLike | null | undefined,
  model: ModelLike,
  cameraPositionWC: Cartesian3,
): void {
  const regionEnd =
    floatOffset + 4 + MAX_PUNCTUAL_LIGHTS * FLOATS_PER_PUNCTUAL_LIGHT;
  data.fill(0, floatOffset, regionEnd);

  let writeIndex = 0;

  if (sceneLights && sceneLights.length > 0) {
    if (sceneLights.get) {
      for (
        let i = 0;
        i < sceneLights.length && writeIndex < MAX_PUNCTUAL_LIGHTS;
        i++
      ) {
        const lt = sceneLights.get(i);
        const type = lt?.lightType ?? lt?.type ?? 0;
        if (!lt || lt.enabled === false || type < 0 || type > 2) {
          continue;
        }
        const dst = floatOffset + 4 + writeIndex * FLOATS_PER_PUNCTUAL_LIGHT;
        packPunctualLightRecord(data, dst, lt, type, cameraPositionWC);
        writeIndex++;
      }
    } else {
      const packed = sceneLights.pack(scratchLightPack);
      const sceneCount = packed[0] | 0;
      const sceneSlots = Math.min(sceneCount, MAX_PUNCTUAL_LIGHTS);
      for (let i = 0; i < sceneSlots; i++) {
        const src = 4 + i * FLOATS_PER_PUNCTUAL_LIGHT;
        const dst = floatOffset + 4 + writeIndex * FLOATS_PER_PUNCTUAL_LIGHT;
        for (let f = 0; f < FLOATS_PER_PUNCTUAL_LIGHT; f++) {
          data[dst + f] = packed[src + f];
        }
        const type = packed[src + 3] | 0;
        if (type === 1 || type === 2) {
          data[dst + 0] = packed[src + 0] - cameraPositionWC.x;
          data[dst + 1] = packed[src + 1] - cameraPositionWC.y;
          data[dst + 2] = packed[src + 2] - cameraPositionWC.z;
        }
        writeIndex++;
      }
    }
  }

  const gltfLights = model?.lightsFromGltf;
  if (
    Array.isArray(gltfLights) &&
    gltfLights.length > 0 &&
    writeIndex < MAX_PUNCTUAL_LIGHTS
  ) {
    const mm = model.modelMatrix;
    const remaining = MAX_PUNCTUAL_LIGHTS - writeIndex;
    const gltfCount = Math.min(gltfLights.length, remaining);
    for (let i = 0; i < gltfCount; i++) {
      const lt = gltfLights[i];
      const dst = floatOffset + 4 + writeIndex * FLOATS_PER_PUNCTUAL_LIGHT;
      const type = lt.type ?? lt.lightType ?? 0;
      const wp = lt.position
        ? mm
          ? Matrix4.multiplyByPoint(mm, lt.position, scratchLightVec3a)
          : lt.position
        : null;
      const wd = lt.direction
        ? mm
          ? Matrix4.multiplyByPointAsVector(mm, lt.direction, scratchLightVec3b)
          : lt.direction
        : null;
      if (type === 0) {
        data[dst + 0] = wd?.x ?? 0;
        data[dst + 1] = wd?.y ?? 0;
        data[dst + 2] = wd?.z ?? 0;
      } else {
        data[dst + 0] = (wp?.x ?? 0) - cameraPositionWC.x;
        data[dst + 1] = (wp?.y ?? 0) - cameraPositionWC.y;
        data[dst + 2] = (wp?.z ?? 0) - cameraPositionWC.z;
      }
      data[dst + 3] = type;
      data[dst + 4] = lt.color?.red ?? 1;
      data[dst + 5] = lt.color?.green ?? 1;
      data[dst + 6] = lt.color?.blue ?? 1;
      data[dst + 7] = lt.intensity ?? 1;
      data[dst + 8] = lt.range ?? 0;
      data[dst + 12] = lt.innerConeAngle ?? 0;
      data[dst + 13] = lt.outerConeAngle ?? 0;
      if (type === 2 && wd) {
        data[dst + 16] = wd.x;
        data[dst + 17] = wd.y;
        data[dst + 18] = wd.z;
      }
      writeIndex++;
    }
  }

  data[floatOffset] = writeIndex;
}

// Writes the model's `_iblReferenceFrameMatrix` (column-major Matrix3) into a
// WGSL std140 mat3x3 slot (3 vec4-padded columns).
export function packIBLReferenceFrame(
  data: Float32Array,
  floatOffset: number,
  model: ModelLike,
): void {
  const m = model?._iblReferenceFrameMatrix;
  if (!m) {
    data[floatOffset + 0] = 1.0;
    data[floatOffset + 1] = 0.0;
    data[floatOffset + 2] = 0.0;
    data[floatOffset + 4] = 0.0;
    data[floatOffset + 5] = 1.0;
    data[floatOffset + 6] = 0.0;
    data[floatOffset + 8] = 0.0;
    data[floatOffset + 9] = 0.0;
    data[floatOffset + 10] = 1.0;
    return;
  }
  data[floatOffset + 0] = m[0];
  data[floatOffset + 1] = m[1];
  data[floatOffset + 2] = m[2];
  data[floatOffset + 4] = m[3];
  data[floatOffset + 5] = m[4];
  data[floatOffset + 6] = m[5];
  data[floatOffset + 8] = m[6];
  data[floatOffset + 9] = m[7];
  data[floatOffset + 10] = m[8];
}

// Packs the per-manager reflection proxy into the LightUniforms tail in
// camera-relative world space, plus the eye-to-world rotation consumed by
// reflection parallax and punctual-light vectors.
export function packReflectionProxy(
  data: Float32Array,
  floatOffset: number,
  frameState: CesiumFrameState,
  model: ModelLike,
  cameraPositionWC: Cartesian3,
): void {
  for (let i = 0; i < 24; i++) {
    data[floatOffset + i] = 0.0;
  }

  const uniformState = frameState.context.uniformState;
  const proxy = model?.environmentMapManager?.reflectionProxy;
  const hasProxy = defined(proxy) && defined(proxy.center);
  const hasPunctualLights = data[16] > 0.0;
  if (!hasProxy && !hasPunctualLights) {
    return;
  }

  const useProjected3DFrame =
    frameState.mode !== SceneMode.SCENE3D && model._projectTo2D === true;
  const m =
    (useProjected3DFrame
      ? uniformState.inverseViewRotation3D
      : uniformState.inverseViewRotation) ??
    uniformState.inverseViewRotation ??
    Matrix3.IDENTITY;
  data[floatOffset + 12] = m[0];
  data[floatOffset + 13] = m[1];
  data[floatOffset + 14] = m[2];
  data[floatOffset + 16] = m[3];
  data[floatOffset + 17] = m[4];
  data[floatOffset + 18] = m[5];
  data[floatOffset + 20] = m[6];
  data[floatOffset + 21] = m[7];
  data[floatOffset + 22] = m[8];

  if (!hasProxy) {
    return;
  }

  const mode = proxy.type === "sphere" ? 2.0 : 1.0;
  data[floatOffset + 0] = mode;
  data[floatOffset + 1] = mode === 2.0 ? (proxy.radius ?? 0.0) : 0.0;

  Cartesian3.subtract(proxy.center, cameraPositionWC, scratchProxyCenterRel);
  data[floatOffset + 4] = scratchProxyCenterRel.x;
  data[floatOffset + 5] = scratchProxyCenterRel.y;
  data[floatOffset + 6] = scratchProxyCenterRel.z;

  if (mode === 1.0) {
    const he = proxy.halfExtents;
    data[floatOffset + 8] = he?.x ?? 0.0;
    data[floatOffset + 9] = he?.y ?? 0.0;
    data[floatOffset + 10] = he?.z ?? 0.0;
  }
}

interface ClipVectorRectangle {
  west: number;
  south: number;
  width: number;
  height: number;
}

interface ClippingOrVectorBakeLike {
  show?: boolean;
  rectangle?: ClipVectorRectangle;
  metersPerUv?: { x?: number; y?: number };
  polygonGridCellIndices?: ArrayLike<number>;
  polylineGridCellIndices?: ArrayLike<number>;
}

/**
 * Packs the 64-byte Wave 5A model tail at floats `floatOffset..floatOffset+15`
 * (216..231 of `LightUniforms`): clipping rectangle UV transform, vector-draping
 * rectangle UV transform, meters-per-UV + coverage radius + clip mode, and
 * `CESIUM_primitive_outline` color/enable.
 */
export function packModelClipVectorOutlineTail(
  data: Float32Array,
  floatOffset: number,
  frameState: CesiumFrameState,
  model: ModelLike,
): void {
  const mAny = model as ModelLike & {
    isClippingPolygonsEnabled?: () => boolean;
    _clippingPolygons?: {
      enabled?: boolean;
      inverse?: boolean;
      length?: number;
    };
    _clippingPolygonData?: ClippingOrVectorBakeLike | null;
    _vectorData?: ClippingOrVectorBakeLike | null;
    _scene?: { vectorProvider?: { antialias?: boolean } } | null;
    _enableShowOutline?: boolean;
    showOutline?: boolean;
    outlineColor?: {
      red?: number;
      green?: number;
      blue?: number;
      alpha?: number;
    };
  };

  for (let i = 0; i < 16; i++) {
    data[floatOffset + i] = 0.0;
  }

  const clipEnabled =
    typeof mAny.isClippingPolygonsEnabled === "function"
      ? mAny.isClippingPolygonsEnabled()
      : Boolean(
          mAny._clippingPolygons?.enabled !== false &&
          (mAny._clippingPolygons?.length ?? 0) > 0,
        );
  const clipData = clipEnabled ? mAny._clippingPolygonData : null;
  const clipRect = clipData?.rectangle;
  const clipHasGrid = (clipData?.polygonGridCellIndices?.length ?? 0) >= 2;
  if (clipEnabled && clipRect && clipHasGrid) {
    const invW = clipRect.width !== 0 ? 1.0 / clipRect.width : 0.0;
    const invH = clipRect.height !== 0 ? 1.0 / clipRect.height : 0.0;
    data[floatOffset + 0] = clipRect.west;
    data[floatOffset + 1] = clipRect.south;
    data[floatOffset + 2] = invW;
    data[floatOffset + 3] = invH;
    data[floatOffset + 11] =
      mAny._clippingPolygons?.inverse === true ? -1.0 : 1.0;
  }

  const vecData = mAny._vectorData?.show === true ? mAny._vectorData : null;
  const vecRect = vecData?.rectangle;
  const vecHasGrid =
    (vecData?.polylineGridCellIndices?.length ?? 0) >= 2 ||
    (vecData?.polygonGridCellIndices?.length ?? 0) >= 2;
  if (vecRect && vecHasGrid) {
    const invW = vecRect.width !== 0 ? 1.0 / vecRect.width : 0.0;
    const invH = vecRect.height !== 0 ? 1.0 / vecRect.height : 0.0;
    data[floatOffset + 4] = vecRect.west;
    data[floatOffset + 5] = vecRect.south;
    data[floatOffset + 6] = invW;
    data[floatOffset + 7] = invH;
    data[floatOffset + 8] = vecData.metersPerUv?.x ?? 0.0;
    data[floatOffset + 9] = vecData.metersPerUv?.y ?? 0.0;
    const contextScene = (
      frameState?.context as
        { scene?: { vectorProvider?: { antialias?: boolean } } } | undefined
    )?.scene;
    const antialias =
      contextScene?.vectorProvider?.antialias ??
      mAny._scene?.vectorProvider?.antialias ??
      true;
    data[floatOffset + 10] = antialias ? 0.5 : 0.0;
  }

  const outlinesDrawn =
    (frameState?.context as { modelPrimitiveOutlines?: boolean } | undefined)
      ?.modelPrimitiveOutlines === true;
  if (
    outlinesDrawn &&
    mAny._enableShowOutline &&
    mAny.showOutline !== false &&
    mAny.outlineColor
  ) {
    data[floatOffset + 12] = mAny.outlineColor.red ?? 0.0;
    data[floatOffset + 13] = mAny.outlineColor.green ?? 0.0;
    data[floatOffset + 14] = mAny.outlineColor.blue ?? 0.0;
    data[floatOffset + 15] = mAny.outlineColor.alpha ?? 1.0;
  }
}
