/// <reference types="@webgpu/types" />
import Cartesian3 from "../../Core/Cartesian3.js";
import defined from "../../Core/defined.js";
import Matrix3 from "../../Core/Matrix3.js";
import Matrix4 from "../../Core/Matrix4.js";
import SceneMode from "../../Scene/SceneMode.js";
import type {
  ModelLike,
  PunctualLightLike,
  SceneLightsLike,
} from "./WebGPUModelTypes.js";

// Packs the per-manager reflection proxy into the LightUniforms tail. Reads
// `model.environmentMapManager.reflectionProxy` (the opt-in box/sphere proxy).
// Center and half-extents are converted to camera-relative world space
// (proxy minus camera position) so the WGSL box
// intersection runs in the same frame as the fragment's camera-relative world
// position, preserving f32 precision at Earth scale. Also packs the eye→world
// rotation (`uniformState.inverseViewRotation`) the shader uses to lift the
// eye-space reflection into world space. Punctual lighting shares that rotation
// to keep its camera-relative world vectors coherent with eye-space N/V, so the
// matrix remains valid even when no proxy is configured (mode stays 0).
const scratchProxyCenterRel = new Cartesian3();
// Pre-allocated scratch matching `LightCollection.pack()`'s output (164 floats
// = 656 bytes; 4-float header + 8 lights × 20 floats). Reused per call to
// avoid GC pressure on every model draw.
const scratchLightPack = new Float32Array(164);
// Packs scene-level `LightCollection` lights together with glTF
// KHR_lights_punctual lights (model-space, transformed by model.modelMatrix
// here) into the per-model UBO's punctual region starting at `floatOffset`.
// Scene lights take priority when the combined count exceeds MAX_LIGHTS=8.
// Point and spot positions are packed camera-relative after f64 CPU
// subtraction; light directions remain in world space.
const MAX_PUNCTUAL_LIGHTS = 8;
const FLOATS_PER_PUNCTUAL_LIGHT = 20;
// Scratch Cartesians for the matrix-multiply in `packPunctualLights`
// (avoid per-frame allocation).
const scratchLightVec3a = new Cartesian3();
const scratchLightVec3b = new Cartesian3();

function packPunctualLightRecord(
  data: Float32Array,
  dst: number,
  light: PunctualLightLike,
  type: number,
  cameraPositionWC: Cartesian3,
) {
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

export function packPunctualLights(
  data: Float32Array,
  floatOffset: number,
  sceneLights: SceneLightsLike | null | undefined,
  model: ModelLike,
  cameraPositionWC: Cartesian3,
) {
  // Header (4 floats: lightCount + 3 pad) followed by 8 light slots.
  // Total region = 4 + 8 * 20 = 164 floats. Always zero the entire
  // region first so previous frame's data doesn't leak when light
  // counts shrink.
  const regionEnd =
    floatOffset + 4 + MAX_PUNCTUAL_LIGHTS * FLOATS_PER_PUNCTUAL_LIGHT;
  data.fill(0, floatOffset, regionEnd);

  let writeIndex = 0;

  // 1. Scene lights. Read the concrete light objects when available so point
  // and spot positions stay f64 until after subtracting the active camera.
  // Packing absolute ECEF into LightCollection's Float32Array first loses
  // sub-meter deltas before the renderer has a chance to make them relative.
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
      // Compatibility for collection-like integrations that expose only
      // pack(). Real LightCollection provides get(), so production positions
      // always take the f64-before-f32 path above.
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

  // 2. glTF KHR_lights_punctual lights -- model space, transformed with
  // model.modelMatrix to get world space. Each entry's
  // position/direction is already model-space (node hierarchy applied
  // at parse time), so multiplying by the model matrix is all that is
  // needed to lift it to world coords.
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
      // Resolve world position / direction. Directional: posOrDir
      // holds a world direction; point/spot: posOrDir holds an RTE world
      // position. Matrix4 and Cartesian3 operate on JS doubles, so subtraction
      // happens before assignment quantizes the small delta to f32.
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
      // Slots 0-2: posOrDir (directional uses direction; others use position).
      if (type === 0 /* DIR */) {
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
      // Const/linear/quadratic atten unused for spec-compliant range
      // attenuation; leave zero.
      data[dst + 12] = lt.innerConeAngle ?? 0;
      data[dst + 13] = lt.outerConeAngle ?? 0;
      // Spot direction at slots 16-18 (when applicable).
      if (type === 2 /* SPOT */ && wd) {
        data[dst + 16] = wd.x;
        data[dst + 17] = wd.y;
        data[dst + 18] = wd.z;
      }
      writeIndex++;
    }
  }

  // Header: total lightCount.
  data[floatOffset] = writeIndex;
}

// Writes the model's `_iblReferenceFrameMatrix` (column-major Matrix3) into a
// WGSL std140 mat3x3 slot (3 vec4-padded columns).
export function packIBLReferenceFrame(
  data: Float32Array,
  floatOffset: number,
  model: ModelLike,
) {
  const m = model?._iblReferenceFrameMatrix;
  if (!m) {
    // Identity fallback (no IBL frame available yet).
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
  // Cesium Matrix3 is column-major: m[0..2]=col0, m[3..5]=col1, m[6..8]=col2.
  // WGSL mat3x3 columns are vec4-padded (stride 4 floats).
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

export function packReflectionProxy(
  data: Float32Array,
  floatOffset: number,
  frameState: CesiumFrameState,
  model: ModelLike,
  cameraPositionWC: Cartesian3,
) {
  // Zero the whole 24-float block first (mode 0 + clean slate).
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

  // Punctual-light vectors are evaluated in camera-relative world space. The
  // model normal/view vectors arrive in eye space, so this rotation is required
  // whenever punctual lights or reflection-proxy parallax are active. Keeping
  // the no-light/no-proxy block zero avoids a camera-driven upload tax for the
  // overwhelmingly common sun-only model path.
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
  data[floatOffset + 0] = mode; // control.x = mode
  data[floatOffset + 1] = mode === 2.0 ? (proxy.radius ?? 0.0) : 0.0; // control.y = radius
  // control.z / control.w stay 0.

  // Camera-relative world center (centerWC - cameraWC).
  Cartesian3.subtract(proxy.center, cameraPositionWC, scratchProxyCenterRel);
  data[floatOffset + 4] = scratchProxyCenterRel.x; // proxyCenter.xyz @ 196-198
  data[floatOffset + 5] = scratchProxyCenterRel.y;
  data[floatOffset + 6] = scratchProxyCenterRel.z;
  // float 199 = pad

  if (mode === 1.0) {
    const he = proxy.halfExtents;
    data[floatOffset + 8] = he?.x ?? 0.0; // proxyHalfExtents.xyz @ 200-202
    data[floatOffset + 9] = he?.y ?? 0.0;
    data[floatOffset + 10] = he?.z ?? 0.0;
  }
  // float 203 = pad
}
