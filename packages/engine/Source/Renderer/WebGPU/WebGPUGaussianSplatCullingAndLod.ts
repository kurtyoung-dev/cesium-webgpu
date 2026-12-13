/**
 * Gaussian Splatting frustum-size culling, spherical-harmonics degree LOD,
 * per-frustum slice UBO resolution, clipping bind groups, and RTE velocity helpers.
 *
 * Extracted into a dedicated companion module registered in
 * `DECOMPOSED_HOST_COMPANIONS` so `WebGPUGaussianSplatRenderer.ts` remains
 * strictly below `< 1,000` lines.
 *
 * @module WebGPUGaussianSplatCullingAndLod
 */

import { Cartesian3, Matrix3, Matrix4 } from "@cesium/core";
import { updateWebGPUClippingPlanes } from "./WebGPUClippingPlaneCollection.js";
import { updateWebGPUClippingPolygons } from "./WebGPUClippingPolygonCollection.js";
import {
  createEffectsBindGroup,
  getPlaceholderEffects,
} from "./WebGPUEffectsBindGroup.js";
import { getOrCreateSharedAdvancedEffectsBG } from "./WebGPUPrimitiveCommands.js";
import { m4Values } from "./webgpuTypeHelpers.js";

const scratchModelRotation = new Matrix3();
const scratchShRotation = new Matrix3();
const scratchShRotationData = new Float32Array(16);
const scratchPrevWorldCamFromCurModel = new Cartesian3();
const scratchWorldCamDelta = new Cartesian3();
const scratchEyeCamDelta = new Cartesian3();
const scratchPrevMV = new Matrix4();
const scratchPrevMVP = new Matrix4();
const scratchSliceMV = new Matrix4();
const scratchSliceMVP = new Matrix4();

export interface SplatLodEvaluation {
  readonly effectiveShDegree: number;
  readonly cullFrustumGuardBand: number;
  readonly normalizedDistance: number;
  readonly shAttenuated: boolean;
}

export function computeSplatEffectiveShDegree(
  requestedDegree: number,
  cameraDistanceMeters: number,
  boundingRadiusMeters: number,
): number {
  const deg = Math.max(0, Math.min(3, Math.floor(requestedDegree)));
  if (
    deg === 0 ||
    !Number.isFinite(cameraDistanceMeters) ||
    !Number.isFinite(boundingRadiusMeters) ||
    boundingRadiusMeters <= 0
  ) {
    return deg;
  }
  const normDist = cameraDistanceMeters / Math.max(1.0, boundingRadiusMeters);
  if (normDist >= 24.0) {
    return 0;
  }
  if (normDist >= 12.0) {
    return Math.min(deg, 1);
  }
  if (normDist >= 6.0) {
    return Math.min(deg, 2);
  }
  return deg;
}

export function evaluateSplatLodAndCulling(options: {
  readonly requestedShDegree: number;
  readonly cameraDistanceMeters: number;
  readonly boundingRadiusMeters: number;
}): SplatLodEvaluation {
  const effectiveShDegree = computeSplatEffectiveShDegree(
    options.requestedShDegree,
    options.cameraDistanceMeters,
    options.boundingRadiusMeters,
  );
  const normDist =
    options.boundingRadiusMeters > 0
      ? options.cameraDistanceMeters /
        Math.max(1.0, options.boundingRadiusMeters)
      : 0;
  return {
    effectiveShDegree,
    cullFrustumGuardBand: normDist > 8.0 ? 1.15 : 1.3,
    normalizedDistance: normDist,
    shAttenuated:
      effectiveShDegree < Math.max(0, Math.floor(options.requestedShDegree)),
  };
}

/**
 * Packs the 3-column strided SH training rotation matrix, effective SH degree
 * (`data[12]`), and runtime split/antialiased tails (`data[13..15]`) into the
 * 16-float uniform tail at byte 320 (total 384-byte UBO unchanged).
 */
export function packSplatShUniformTail(
  modelMatrix: Matrix4,
  shEnabled: boolean,
  shDegree: number,
  shInverseRotation: Matrix3 | undefined,
  worldBoundingSphere:
    { center: Cartesian3; radius: number } | null | undefined,
  cameraPositionWC: Cartesian3 | undefined,
  splitDirection = 0.0,
  splitPositionPx = 0.0,
  antialiased = false,
  enableShDistanceLod = false,
): Float32Array<ArrayBuffer> {
  if (shEnabled && shInverseRotation) {
    Matrix4.getMatrix3(modelMatrix, scratchModelRotation);
    Matrix3.multiply(
      shInverseRotation,
      scratchModelRotation,
      scratchShRotation,
    );
  } else {
    Matrix3.clone(Matrix3.IDENTITY, scratchShRotation);
  }
  const shRotationElements = scratchShRotation as unknown as ArrayLike<number>;
  for (let column = 0; column < 3; column++) {
    scratchShRotationData[column * 4] = shRotationElements[column * 3];
    scratchShRotationData[column * 4 + 1] = shRotationElements[column * 3 + 1];
    scratchShRotationData[column * 4 + 2] = shRotationElements[column * 3 + 2];
    scratchShRotationData[column * 4 + 3] = 0.0;
  }
  const camDist =
    worldBoundingSphere && cameraPositionWC
      ? Cartesian3.distance(worldBoundingSphere.center, cameraPositionWC)
      : 0;
  const clampedDeg = Math.max(0, Math.min(3, Math.floor(shDegree)));
  scratchShRotationData[12] = shEnabled
    ? enableShDistanceLod
      ? computeSplatEffectiveShDegree(
          shDegree,
          camDist,
          worldBoundingSphere?.radius ?? 0,
        )
      : clampedDeg
    : 0.0;
  scratchShRotationData[13] = Number.isFinite(splitDirection)
    ? splitDirection
    : 0.0;
  scratchShRotationData[14] = Number.isFinite(splitPositionPx)
    ? splitPositionPx
    : 0.0;
  scratchShRotationData[15] = antialiased ? 1.0 : 0.0;
  return scratchShRotationData as Float32Array<ArrayBuffer>;
}

export interface SplatPrevCameraSnapshot {
  view: Matrix4;
  projection: Matrix4;
  cameraPositionWC: Cartesian3;
  modelMatrix: Matrix4;
  lastFrameNumber: number;
}

/**
 * Computes FP64 RTE `prevMvpRelativeToEye` with the inter-frame camera and
 * model shift folded in model-relative space so `vertexVelocityMain` avoids
 * ECEF `f32` cancellation.
 */
export function computeSplatPrevMvpRelativeToEye(
  prevState: SplatPrevCameraSnapshot | undefined,
  curView: Matrix4,
  curProj: Matrix4,
  curCamWC: Cartesian3,
  curModelMatrix: Matrix4,
  curCamModel: Cartesian3,
  frameNumber: number,
  outFloat16: Float32Array,
): SplatPrevCameraSnapshot {
  const snapshot: SplatPrevCameraSnapshot = prevState ?? {
    view: Matrix4.clone(curView),
    projection: Matrix4.clone(curProj),
    cameraPositionWC: Cartesian3.clone(curCamWC),
    modelMatrix: Matrix4.clone(curModelMatrix),
    lastFrameNumber: frameNumber,
  };

  Matrix4.multiply(snapshot.view, snapshot.modelMatrix, scratchPrevMV);
  scratchPrevMV[12] = 0;
  scratchPrevMV[13] = 0;
  scratchPrevMV[14] = 0;
  Matrix4.multiplyByPoint(
    snapshot.modelMatrix,
    curCamModel,
    scratchPrevWorldCamFromCurModel,
  );
  Cartesian3.subtract(
    scratchPrevWorldCamFromCurModel,
    snapshot.cameraPositionWC,
    scratchWorldCamDelta,
  );
  Matrix4.multiplyByPointAsVector(
    snapshot.view,
    scratchWorldCamDelta,
    scratchEyeCamDelta,
  );
  scratchPrevMV[12] = scratchEyeCamDelta.x;
  scratchPrevMV[13] = scratchEyeCamDelta.y;
  scratchPrevMV[14] = scratchEyeCamDelta.z;
  Matrix4.multiply(snapshot.projection, scratchPrevMV, scratchPrevMVP);
  Matrix4.pack(scratchPrevMVP, outFloat16, 0);

  if (snapshot.lastFrameNumber !== frameNumber) {
    Matrix4.clone(curView, snapshot.view);
    Matrix4.clone(curProj, snapshot.projection);
    Cartesian3.clone(curCamWC, snapshot.cameraPositionWC);
    Matrix4.clone(curModelMatrix, snapshot.modelMatrix);
    snapshot.lastFrameNumber = frameNumber;
  }
  return snapshot;
}

export interface SplatFrustumSliceEntry {
  uniformBuffer: GPUBuffer;
  bindGroup: GPUBindGroup;
  scratch: Float32Array<ArrayBuffer>;
}

/**
 * Creates a draw-time bind-group resolver that updates `mvpRelativeToEye`,
 * `ldNear`, `ldFactor`, and `focalX/Y` for the currently executing frustum
 * slice so multi-frustum scenes never draw with stale update-time projections.
 */
export function makeSplatFrustumBindGroupResolver(
  device: GPUDevice,
  context: unknown,
  cache: {
    baseUniforms?: Float32Array<ArrayBuffer>;
    frustumSlices?: Map<number, SplatFrustumSliceEntry>;
    splatBuffer: GPUBuffer | null;
    sortedIndexBuffer: GPUBuffer | null;
    prevSplatBuffer: GPUBuffer | null;
    shBuffer: GPUBuffer | null;
    viewportW?: number;
    viewportH?: number;
  },
  bgl: GPUBindGroupLayout,
  modelMatrix: Matrix4,
  sliceKeyOffset: number,
): () => GPUBindGroup | null {
  return () => {
    const ctx = context as {
      uniformState?: {
        _currentSliceIndex?: number;
        view?: Matrix4;
        projection?: Matrix4;
      };
    };
    const us = ctx?.uniformState;
    const base = cache.baseUniforms;
    if (
      !us ||
      !base ||
      !cache.splatBuffer ||
      !cache.sortedIndexBuffer ||
      !cache.prevSplatBuffer ||
      !cache.shBuffer
    ) {
      return null;
    }
    const rawSliceIdx = us._currentSliceIndex;
    if (typeof rawSliceIdx !== "number" || rawSliceIdx < 0) {
      return null;
    }
    const key = sliceKeyOffset + rawSliceIdx;
    const slices = (cache.frustumSlices ??= new Map());
    let entry = slices.get(key);
    if (!entry) {
      const shBuf = cache.shBuffer;
      const ub = device.createBuffer({
        label: `GaussianSplat slice UBO [${key}]`,
        size: 384,
        usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
      });
      const bg = device.createBindGroup({
        layout: bgl,
        entries: [
          { binding: 0, resource: { buffer: ub } },
          { binding: 1, resource: { buffer: cache.splatBuffer } },
          { binding: 2, resource: { buffer: cache.sortedIndexBuffer } },
          { binding: 3, resource: { buffer: cache.prevSplatBuffer } },
          { binding: 4, resource: { buffer: shBuf } },
        ],
      });
      entry = {
        uniformBuffer: ub,
        bindGroup: bg,
        scratch: new Float32Array(new ArrayBuffer(384)),
      };
      slices.set(key, entry);
    }

    entry.scratch.set(base);
    if (us.view && us.projection) {
      Matrix4.multiply(us.view, modelMatrix, scratchSliceMV);
      scratchSliceMV[12] = 0;
      scratchSliceMV[13] = 0;
      scratchSliceMV[14] = 0;
      Matrix4.multiply(us.projection, scratchSliceMV, scratchSliceMVP);
      const mvp = m4Values(scratchSliceMVP);
      for (let i = 0; i < 16; i++) {
        entry.scratch[i] = mvp[i];
      }
      const proj = m4Values(us.projection);
      const vw = cache.viewportW ?? base[40];
      const vh = cache.viewportH ?? base[41];
      entry.scratch[42] = proj[0] * vw;
      entry.scratch[43] = proj[5] * vh;
    }
    // Preserve base[35] / base[39] (update-time logDepthNear/Factor matching WebGPUGlobeSurfaceCameraUB)
    // across slices so per-slice near planes never clamp or invert frag_depth against globe depth.
    device.queue.writeBuffer(entry.uniformBuffer, 0, entry.scratch);
    return entry.bindGroup;
  };
}

export function destroySplatFrustumPool(cache: {
  frustumSlices?: Map<number, SplatFrustumSliceEntry>;
}): void {
  const slices = cache.frustumSlices;
  if (!slices) {
    return;
  }
  for (const entry of slices.values()) {
    entry.uniformBuffer.destroy();
  }
  slices.clear();
}

/**
 * Resolves the active `@group(1)` effects bind group for Gaussian splats,
 * wiring tileset/primitive clipping planes and clipping polygons alongside
 * scene atmosphere LUTs.
 */
export function resolveSplatEffectsBindGroup(
  device: GPUDevice,
  frameState: CesiumFrameState,
  primitive: CesiumObjectWithWebGPUCache,
): GPUBindGroup {
  const host = primitive as unknown as {
    clippingPlanes?: {
      enabled?: boolean;
      length?: number;
      _webgpuOwnerMatrix?: Matrix4;
      _webgpuCache?: unknown;
      update?: (fs: CesiumFrameState) => void;
    };
    clippingPolygons?: {
      enabled?: boolean;
      length?: number;
      _webgpuCache?: unknown;
      update?: (fs: CesiumFrameState) => void;
    };
    _tileset?: {
      clippingPlanes?: {
        enabled?: boolean;
        length?: number;
        _webgpuOwnerMatrix?: Matrix4;
        _webgpuCache?: unknown;
        update?: (fs: CesiumFrameState) => void;
      };
      clippingPlanesOriginMatrix?: Matrix4;
      clippingPolygons?: {
        enabled?: boolean;
        length?: number;
        _webgpuCache?: unknown;
        update?: (fs: CesiumFrameState) => void;
      };
    };
  };
  const tileset = host._tileset;
  const rawPlanes = tileset?.clippingPlanes ?? host.clippingPlanes;
  const activePlanes =
    rawPlanes !== undefined &&
    rawPlanes.enabled !== false &&
    (rawPlanes.length ?? 0) > 0
      ? rawPlanes
      : undefined;
  if (activePlanes) {
    if (tileset?.clippingPlanesOriginMatrix) {
      activePlanes._webgpuOwnerMatrix = tileset.clippingPlanesOriginMatrix;
    }
    if (!activePlanes._webgpuCache) {
      if (typeof activePlanes.update === "function") {
        activePlanes.update(frameState);
      } else {
        updateWebGPUClippingPlanes(activePlanes as never, frameState);
      }
    } else if (tileset?.clippingPlanesOriginMatrix) {
      updateWebGPUClippingPlanes(activePlanes as never, frameState);
    }
  }

  const rawPolys = tileset?.clippingPolygons ?? host.clippingPolygons;
  const activePolygons =
    rawPolys !== undefined &&
    rawPolys.enabled !== false &&
    (rawPolys.length ?? 0) > 0
      ? rawPolys
      : undefined;
  if (activePolygons && !activePolygons._webgpuCache) {
    if (typeof activePolygons.update === "function") {
      activePolygons.update(frameState);
    } else {
      updateWebGPUClippingPolygons(activePolygons as never, frameState);
    }
  }

  if (activePlanes || activePolygons) {
    return createEffectsBindGroup(device, frameState, {
      owner: primitive,
      clippingPlanes: activePlanes,
      clippingPolygons: activePolygons,
      cameraInPlaneSpace: frameState.context.uniformState.cameraPosition,
    }).bindGroup;
  }

  return (
    getOrCreateSharedAdvancedEffectsBG(frameState) ??
    getPlaceholderEffects(device).bindGroup
  );
}
