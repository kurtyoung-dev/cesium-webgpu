/// <reference types="@webgpu/types" />
import { Cartesian3, defined, Matrix4, PrimitiveType } from "@cesium/core";
import Cesium3DTileRefine from "../../Scene/Cesium3DTileRefine.js";
import {
  extractPrimitiveGeometry,
  normalizeColorData,
} from "../../Scene/Model/ModelPrimitiveGeometry.js";
import type { PointCloudLike } from "./WebGPUPointCloudPipelinesAndBuffers.js";
import {
  destroyWebGPUPointCloudResources,
  isWebGPUPointCloudReady,
  updateWebGPUPointCloud,
} from "./WebGPUPointCloudRenderer.js";
import type {
  GltfPrimitiveLike,
  ModelFrameSetupState,
  ModelLike,
  ModelNodeIterationState,
  ModelWebGPUCache,
  RuntimePrimitiveLike,
} from "./WebGPUModelTypes.js";

interface ModelPointCloudStyleLike {
  show?: unknown;
  color?: unknown;
  pointSize?: number | { evaluate?: (feature: unknown) => unknown };
}

interface ModelPointCloudShadingLike {
  attenuation?: boolean;
  geometricErrorScale?: number;
  maximumAttenuation?: number;
  baseResolution?: number;
  normalShading?: boolean;
  eyeDomeLighting?: boolean;
  eyeDomeLightingStrength?: number;
  eyeDomeLightingRadius?: number;
}

interface ModelPointCloudExtendedLike extends ModelLike {
  style?: ModelPointCloudStyleLike;
  _style?: ModelPointCloudStyleLike;
  _styleDirty?: boolean;
  pointCloudShading?: ModelPointCloudShadingLike;
  _pickIds?: Array<{ color?: unknown }>;
  geometricError?: number;
  boundingSphere?: ModelLike["boundingSphere"];
  _content?: {
    tile?: {
      geometricError?: number;
      refine?: number;
    };
    tileset?: {
      memoryAdjustedScreenSpaceError?: number;
      timeSinceLoad?: number;
    };
  };
}

interface BridgeAdapterRecord {
  adapter: PointCloudLike;
  modelMatrix: Matrix4;
  colorDescriptor?: {
    typedArray: Float32Array;
    componentCount: number;
  };
  lastGeometry: unknown;
  lastHasStyleColor: boolean;
  lastStyle: unknown;
  ownedPickId?: { color?: unknown; destroy?: () => void } | null;
  geometricErrorEstimate?: number;
}

const WHITE_COLOR = Object.freeze({
  red: 1.0,
  green: 1.0,
  blue: 1.0,
  alpha: 1.0,
});
const _scratchDiff = new Cartesian3();
const _scratchScaled = new Cartesian3();

function getActiveModelStyle(
  model: ModelLike,
): ModelPointCloudStyleLike | undefined {
  const ext = model as ModelPointCloudExtendedLike;
  return ext.style ?? ext._style;
}

function hasBridgeStyledPointSize(
  style: ModelPointCloudStyleLike | undefined,
): boolean {
  if (!defined(style) || !defined(style.pointSize)) {
    return false;
  }
  const ps = style.pointSize;
  if (typeof ps === "number") {
    return Number.isFinite(ps) && ps > 1.0;
  }
  if (typeof ps === "object" && typeof ps.evaluate === "function") {
    try {
      const val = ps.evaluate(undefined);
      return typeof val !== "number" || !Number.isFinite(val) || val > 1.0;
    } catch {
      // Feature-dependent pointSize expression must run per-point on the quad path.
      return true;
    }
  }
  return false;
}

/**
 * Returns true when a Model POINTS primitive must expand into screen-space quads
 * (active pointCloudShading attenuation or Cesium3DTileStyle pointSize > 1 / expression).
 * Disabled-shading glTF/PNTS POINTS without pointSize > 1 remain on WebGPU `point-list`.
 */
export function shouldUseModelPointCloudBridge(
  model: ModelLike,
  primitive: GltfPrimitiveLike | null | undefined,
): boolean {
  if (!defined(primitive) || primitive.primitiveType !== PrimitiveType.POINTS) {
    return false;
  }
  if (defined(model.classificationType)) {
    return false;
  }
  const ext = model as ModelPointCloudExtendedLike;
  if (ext.pointCloudShading?.attenuation === true) {
    return true;
  }
  return hasBridgeStyledPointSize(getActiveModelStyle(model));
}

function resolveStylePointSize(style: ModelPointCloudStyleLike | undefined): {
  active: boolean;
  constantSize: number;
} {
  if (!defined(style) || !defined(style.pointSize)) {
    return { active: false, constantSize: 1.0 };
  }
  const ps = style.pointSize;
  if (typeof ps === "number" && Number.isFinite(ps)) {
    return { active: true, constantSize: ps };
  }
  if (typeof ps === "object" && typeof ps.evaluate === "function") {
    try {
      const val = ps.evaluate(undefined);
      if (typeof val === "number" && Number.isFinite(val)) {
        return { active: true, constantSize: val };
      }
    } catch {
      // Per-point expression evaluated inside evaluatePointCloudAuxAttributes.
    }
    return { active: true, constantSize: 1.0 };
  }
  return { active: false, constantSize: 1.0 };
}

function estimateGeometricError(
  positions: ArrayLike<number>,
  vertexCount: number,
  nodeModelMatrix: Matrix4,
): number {
  if (vertexCount <= 0) {
    return 0.0;
  }
  let minX = Infinity;
  let minY = Infinity;
  let minZ = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let maxZ = -Infinity;
  for (let i = 0; i < vertexCount; i++) {
    const x = positions[i * 3];
    const y = positions[i * 3 + 1];
    const z = positions[i * 3 + 2];
    if (x < minX) {
      minX = x;
    }
    if (y < minY) {
      minY = y;
    }
    if (z < minZ) {
      minZ = z;
    }
    if (x > maxX) {
      maxX = x;
    }
    if (y > maxY) {
      maxY = y;
    }
    if (z > maxZ) {
      maxZ = z;
    }
  }
  _scratchDiff.x = maxX - minX;
  _scratchDiff.y = maxY - minY;
  _scratchDiff.z = maxZ - minZ;
  Matrix4.multiplyByPointAsVector(
    nodeModelMatrix,
    _scratchDiff,
    _scratchScaled,
  );
  const volume = Math.abs(
    _scratchScaled.x * _scratchScaled.y * _scratchScaled.z,
  );
  return Math.cbrt(volume / vertexCount);
}

/**
 * Returns a feature ID attribute as the integers that select a feature. The
 * point-cloud path indexes the batch table with each value as it is, and a
 * quantized feature ID (Draco's, or a quantized accessor's) decodes to within
 * half a step of its integer, on either side. So when any value is not an
 * integer, every value is rounded to the nearest integer, half up, as WebGL's
 * `czm_round` rounds the same attribute; the model shader's WGSL `round`
 * breaks an exact half toward the even integer instead. An attribute that
 * already holds integers is returned as it is.
 *
 * @param featureIds The primitive's `_FEATURE_ID_0` values, or nothing.
 * @returns The integer feature IDs, or `undefined` when there are none.
 * @private
 */
export function featureIdsToIndices(
  featureIds: ArrayLike<number> | null | undefined,
): ArrayLike<number> | undefined {
  if (featureIds === null || featureIds === undefined) {
    return undefined;
  }
  for (let i = 0; i < featureIds.length; i++) {
    if (!Number.isInteger(featureIds[i])) {
      const indices = new Float32Array(featureIds.length);
      for (let j = 0; j < featureIds.length; j++) {
        indices[j] = Math.round(featureIds[j]);
      }
      return indices;
    }
  }
  return featureIds;
}

/**
 * Updates and submits a Model POINTS primitive through `WebGPUPointCloudRenderer`
 * so `pointCloudShading.attenuation` and `Cesium3DTileStyle` sizing match WebGL.
 */
export function updateWebGPUModelPointCloudPrimitive(
  frame: ModelFrameSetupState,
  node: ModelNodeIterationState,
  primIdx: number,
  runtimePrimitive: RuntimePrimitiveLike,
): boolean {
  const gltfPrim = runtimePrimitive.primitive ?? runtimePrimitive._primitive;
  if (!defined(gltfPrim)) {
    return false;
  }

  const geometry = extractPrimitiveGeometry(runtimePrimitive);
  const posData = geometry?.positionData;
  const vertexCount = geometry?.vertexCount ?? 0;
  if (!defined(posData) || vertexCount <= 0) {
    return false;
  }

  const { model, frameState, context, cache, pipelineWarmupOnly } = frame;
  const extModel = model as ModelPointCloudExtendedLike;
  const style = getActiveModelStyle(model);
  const shading = extModel.pointCloudShading;
  const hasStyleColor = defined(style?.color);

  const adapters = (cache._pointCloudBridgeAdapters ??= {}) as Record<
    string,
    BridgeAdapterRecord
  >;
  const key = `${node.nodeIdx}_${primIdx}`;
  let record = adapters[key];

  if (!record) {
    const adapterModelMatrix = Matrix4.clone(node.nodeModelMatrix);
    record = {
      modelMatrix: adapterModelMatrix,
      lastGeometry: undefined,
      lastHasStyleColor: hasStyleColor,
      lastStyle: undefined,
      adapter: {
        _pointsLength: vertexCount,
        modelMatrix: adapterModelMatrix,
        _parsedContent: {
          positions: { typedArray: posData },
        },
        _constantColor: { ...WHITE_COLOR },
        _highlightColor: { ...WHITE_COLOR },
        _webgpuStyleRevision: 1,
        _cull: model._cull !== false,
      },
    };
    adapters[key] = record;
  }

  const adapter = record.adapter;
  if (
    record.lastGeometry !== geometry ||
    record.lastHasStyleColor !== hasStyleColor
  ) {
    record.lastGeometry = geometry;
    record.lastHasStyleColor = hasStyleColor;
    record.geometricErrorEstimate = undefined;

    if (defined(geometry.color0Data) && !hasStyleColor) {
      const normalizedColors = normalizeColorData(
        geometry.color0Data,
        geometry.color0ComponentType ?? "FLOAT",
        geometry.color0Normalized !== false,
      );
      record.colorDescriptor = {
        typedArray: normalizedColors,
        componentCount: geometry.color0ComponentCount ?? 4,
      };
    } else {
      record.colorDescriptor = undefined;
    }

    adapter._pointsLength = vertexCount;
    adapter._parsedContent = {
      positions: { typedArray: posData },
      colors: hasStyleColor ? undefined : record.colorDescriptor,
    };
    (adapter._parsedContent as Record<string, unknown>).normals =
      geometry.normalData
        ? { typedArray: geometry.normalData, octEncoded: false }
        : undefined;
    (adapter._parsedContent as Record<string, unknown>).batchIds =
      featureIdsToIndices(geometry.featureId0Data);

    if (adapter._webgpuCache) {
      (adapter._webgpuCache as { lastRevision?: number }).lastRevision = -1;
    }
  }

  Matrix4.clone(node.nodeModelMatrix, record.modelMatrix);
  adapter.modelMatrix = record.modelMatrix;
  adapter._cull = model._cull !== false;
  adapter.shadows = model.shadows;
  adapter.clippingPlanes = (model.clippingPlanes ??
    model._clippingPlanes ??
    undefined) as PointCloudLike["clippingPlanes"];
  adapter._boundingSphere =
    model._boundingSphere ?? model.boundingSphere ?? undefined;
  adapter.boundingSphere = model.boundingSphere ?? undefined;
  adapter._webgpuNormalShading = shading?.normalShading !== false;

  const hl = model.color;
  adapter._highlightColor = hl
    ? {
        red: hl.red ?? 1.0,
        green: hl.green ?? 1.0,
        blue: hl.blue ?? 1.0,
        alpha: hl.alpha ?? 1.0,
      }
    : { ...WHITE_COLOR };

  if (record.lastStyle !== style || extModel._styleDirty === true) {
    record.lastStyle = style;
    adapter._webgpuStyleRevision =
      ((adapter._webgpuStyleRevision as number | undefined) ?? 0) + 1;
  }
  adapter.style = style;

  const ft =
    defined(model.featureTableId) && defined(model.featureTables)
      ? model.featureTables[model.featureTableId]
      : undefined;
  if (ft) {
    adapter._batchTable = ft;
  }

  adapter._pickIdLoaded = () => {
    const modelPick = extModel._pickIds?.[0];
    if (modelPick) {
      return modelPick;
    }
    if (!record.ownedPickId) {
      const ctxWithPick = context as unknown as {
        createPickId?: (obj: unknown) => {
          color?: unknown;
          destroy?: () => void;
        };
      };
      const pickTarget = defined(extModel._content)
        ? {
            primitive: model,
            content: extModel._content,
            tileset: extModel._content.tileset,
          }
        : { primitive: model };
      record.ownedPickId = ctxWithPick.createPickId?.(pickTarget) ?? null;
    }
    return record.ownedPickId;
  };

  const pixelRatio = frameState.pixelRatio ?? 1.0;
  const { active: styleSizeActive, constantSize } =
    resolveStylePointSize(style);
  adapter._webgpuStylePointSizeActive = styleSizeActive;

  const tile = extModel._content?.tile;
  const tileset = extModel._content?.tileset;
  const is3DTiles = defined(extModel._content);
  let defaultPointSize = 1.0;
  if (is3DTiles) {
    defaultPointSize =
      tile?.refine === Cesium3DTileRefine.ADD
        ? 5.0
        : (tileset?.memoryAdjustedScreenSpaceError ?? 16.0);
  }

  const maxAttenuation = shading?.maximumAttenuation ?? defaultPointSize;
  adapter._webgpuPointSize =
    (styleSizeActive ? constantSize : maxAttenuation) * pixelRatio;
  adapter.attenuation = !styleSizeActive && shading?.attenuation === true;
  adapter.geometricErrorScale = shading?.geometricErrorScale ?? 1.0;

  const tileGeometricError = tile?.geometricError;
  if (typeof tileGeometricError === "number" && tileGeometricError > 0) {
    adapter.geometricError = tileGeometricError;
  } else if (typeof shading?.baseResolution === "number") {
    adapter.geometricError = shading.baseResolution;
  } else {
    record.geometricErrorEstimate ??= estimateGeometricError(
      posData,
      vertexCount,
      node.nodeModelMatrix,
    );
    adapter.geometricError = record.geometricErrorEstimate;
  }

  const savedCmdCount = frame.commandList.length;
  updateWebGPUPointCloud(adapter, frameState);
  if (pipelineWarmupOnly) {
    frame.commandList.length = savedCmdCount;
  }
  return true;
}

/**
 * Checks async pipeline readiness for any bridge-owned point cloud adapters.
 */
export function areModelPointCloudBridgePipelinesReady(
  cache: ModelWebGPUCache | undefined,
): boolean {
  const adapters = cache?._pointCloudBridgeAdapters as
    Record<string, BridgeAdapterRecord> | undefined;
  if (!adapters) {
    return true;
  }
  for (const key of Object.keys(adapters)) {
    if (!isWebGPUPointCloudReady(adapters[key].adapter)) {
      return false;
    }
  }
  return true;
}

/**
 * Destroys GPU resources and fallback pick IDs owned by bridge adapters.
 */
export function destroyWebGPUModelPointCloudResources(
  cache: ModelWebGPUCache | undefined,
): void {
  const adapters = cache?._pointCloudBridgeAdapters as
    Record<string, BridgeAdapterRecord> | undefined;
  if (!adapters) {
    return;
  }
  cache!._pointCloudBridgeAdapters = undefined;
  for (const key of Object.keys(adapters)) {
    const rec = adapters[key];
    try {
      destroyWebGPUPointCloudResources(rec.adapter);
    } finally {
      if (rec.ownedPickId?.destroy) {
        rec.ownedPickId.destroy();
      }
      rec.ownedPickId = null;
    }
  }
}
