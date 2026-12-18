/// <reference types="@webgpu/types" />
/**
 * PointCloud per-point pick ID, Cesium3DTileStyle evaluation, and normal decoding
 * helpers for WebGPU `.pnts` / TimeDynamicPointCloud rendering.
 *
 * Keeps the primary 40-byte instance stream (`posHigh`, `posLow`, `colorAndAlpha`)
 * untouched so GPU LOD, atomic splatting, and Eye-Dome Lighting continue to share
 * one primary instance layout with zero duplication.
 *
 * @private
 * @module WebGPUPointCloudPickAndStyle
 */

import { Color, defined } from "@cesium/core";
import {
  deferResourceDestroy,
  type DeferredDestroyEntry,
} from "./WebGPUDeferredResourceDestroy.js";
import { resolveSceneDepthStencil } from "./WebGPUDepthConfig.js";
import WebGPUDrawCommand from "./WebGPUDrawCommand.js";
import { ShaderSourceId } from "./WebGPUShaderDefines.js";
import { gpuData } from "./webgpuTypeHelpers.js";
import {
  POINT_CLOUD_PICK_WGSL,
  getPointCloudShaderModuleCache,
} from "./WebGPUPointCloudShaders.js";
import type { WebGPURenderPipelineDescriptor } from "./WebGPURenderPipelineCache.js";
import type {
  PointCloudCache,
  PointCloudLike,
  PointCloudParsedContent,
} from "./WebGPUPointCloudPipelinesAndBuffers.js";

const PICK_SHADER_KEY_SALT = 0x5049434b; // "PICK"

interface PointCloudAuxResult {
  data: Float32Array;
  hasNormals: boolean;
  hasStyle: boolean;
  styleTranslucent: boolean;
}

interface ParsedContentWithAux extends PointCloudParsedContent {
  normals?: {
    typedArray?: ArrayLike<number>;
    octEncoded?: boolean;
  };
  batchIds?:
    | ArrayLike<number>
    | {
        typedArray?: ArrayLike<number>;
      };
  styleableProperties?: Record<
    string,
    { typedArray?: ArrayLike<number>; componentCount?: number }
  >;
}

interface StyleExpressionLike {
  evaluate?: (feature: unknown) => unknown;
  evaluateColor?: (feature: unknown, result: Color) => Color | undefined;
}

interface PointCloudStyleLike {
  show?: boolean | StyleExpressionLike;
  color?: StyleExpressionLike;
  pointSize?: number | StyleExpressionLike;
}

interface BatchTableLike {
  getProperty?: (batchId: number, name: string) => unknown;
  getPickId?: (batchId: number) => { color?: Color } | undefined;
  _pickIds?: Array<{ color?: Color } | undefined>;
}

function signNotZero(v: number): number {
  return v >= 0.0 ? 1.0 : -1.0;
}

/**
 * Decode per-point normals from parsed `.pnts` content into model-local unit XYZ triples.
 *
 * Two values per point are an oct-encoded normal. As in `czm_octDecode`, a pair
 * of zeros decodes to the zero vector. Draco's oct encoding of a `.pnts` normal
 * decodes in zxy order, so `dracoOrder` reorders the result the way WebGL reads
 * it.
 */
export function decodePointCloudNormals(
  parsedContent: ParsedContentWithAux | undefined,
  pointCount: number,
  octEncodedRange = 255.0,
  dracoOrder = false,
): Float32Array | null {
  const normalsDesc = parsedContent?.normals;
  const raw = normalsDesc?.typedArray;
  if (!raw || pointCount <= 0) {
    return null;
  }

  const out = new Float32Array(pointCount * 3);
  const isOct =
    normalsDesc.octEncoded === true || raw.length === pointCount * 2;
  const denom = octEncodedRange > 0 ? octEncodedRange : 255.0;

  if (isOct) {
    const count = Math.min(pointCount, Math.floor(raw.length / 2));
    for (let i = 0; i < count; i++) {
      const sx = raw[i * 2];
      const sy = raw[i * 2 + 1];
      if (sx === 0 && sy === 0) {
        // The output is already zero-filled.
        continue;
      }
      const ex = (sx / denom) * 2.0 - 1.0;
      const ey = (sy / denom) * 2.0 - 1.0;
      const z = 1.0 - Math.abs(ex) - Math.abs(ey);
      let x = ex;
      let y = ey;
      if (z < 0.0) {
        x = (1.0 - Math.abs(ey)) * signNotZero(ex);
        y = (1.0 - Math.abs(ex)) * signNotZero(ey);
      }
      const len = Math.hypot(x, y, z) || 1.0;
      if (dracoOrder) {
        out[i * 3] = z / len;
        out[i * 3 + 1] = x / len;
        out[i * 3 + 2] = y / len;
      } else {
        out[i * 3] = x / len;
        out[i * 3 + 1] = y / len;
        out[i * 3 + 2] = z / len;
      }
    }
    return out;
  }

  const count = Math.min(pointCount, Math.floor(raw.length / 3));
  for (let i = 0; i < count; i++) {
    const x = raw[i * 3];
    const y = raw[i * 3 + 1];
    const z = raw[i * 3 + 2];
    const len = Math.hypot(x, y, z) || 1.0;
    out[i * 3] = x / len;
    out[i * 3 + 1] = y / len;
    out[i * 3 + 2] = z / len;
  }
  return out;
}

/**
 * Evaluate optional per-point normals and `Cesium3DTileStyle` (`show`, `color`, `pointSize`)
 * into a compact 32 B/pt auxiliary vertex buffer (`normal.xyz, sizeOrShowFlag, styleRGBA`).
 * Returns `null` (0 B VRAM) when neither a style nor normals exist.
 */
export function evaluatePointCloudAuxAttributes(
  pointCloud: PointCloudLike,
  parsedContent: ParsedContentWithAux | undefined,
  pointCount: number,
  pixelRatio = 1.0,
): PointCloudAuxResult | null {
  const style = (pointCloud as { style?: PointCloudStyleLike }).style;
  const hasStyle = defined(style);
  const normals = decodePointCloudNormals(
    parsedContent,
    pointCount,
    (pointCloud as { _octEncodedRange?: number })._octEncodedRange ?? 255.0,
    (pointCloud as { _isOctEncodedDraco?: boolean })._isOctEncodedDraco ===
      true,
  );
  const hasNormals = normals !== null;
  if ((!hasStyle && !hasNormals) || pointCount <= 0) {
    return null;
  }

  const data = new Float32Array(pointCount * 8);
  const batchTable = (pointCloud as { _batchTable?: BatchTableLike })
    ._batchTable;
  const batchAttr = parsedContent?.batchIds;
  const batchIds = (
    batchAttr && "typedArray" in batchAttr ? batchAttr.typedArray : batchAttr
  ) as ArrayLike<number> | undefined;
  const styleProps = parsedContent?.styleableProperties;

  let currentPointIndex = 0;
  let currentBatchId = 0;
  const featureProxy = {
    getPropertyInherited(name: string): unknown {
      return this.getProperty(name);
    },
    getProperty(name: string): unknown {
      if (batchTable?.getProperty && batchIds) {
        return batchTable.getProperty(currentBatchId, name);
      }
      const prop = styleProps?.[name];
      if (prop?.typedArray) {
        const cc = prop.componentCount ?? 1;
        if (cc === 1) {
          return prop.typedArray[currentPointIndex];
        }
        const off = currentPointIndex * cc;
        return Array.prototype.slice.call(prop.typedArray, off, off + cc);
      }
      return undefined;
    },
  };

  const scratchColor = new Color(1.0, 1.0, 1.0, 1.0);
  const showExpr =
    hasStyle && typeof style?.show === "object"
      ? (style.show as StyleExpressionLike)
      : undefined;
  const constShow =
    hasStyle && typeof style?.show === "boolean" ? style.show : true;
  const colorExpr = hasStyle ? style?.color : undefined;
  const sizeExpr =
    hasStyle && typeof style?.pointSize === "object"
      ? (style.pointSize as StyleExpressionLike)
      : undefined;
  const constSize =
    hasStyle &&
    typeof style?.pointSize === "number" &&
    Number.isFinite(style.pointSize)
      ? style.pointSize
      : 0.0;

  let styleTranslucent = false;

  for (let i = 0; i < pointCount; i++) {
    currentPointIndex = i;
    currentBatchId = batchIds ? (batchIds[i] ?? 0) : i;
    const off = i * 8;

    if (normals) {
      data[off] = normals[i * 3];
      data[off + 1] = normals[i * 3 + 1];
      data[off + 2] = normals[i * 3 + 2];
    }

    let show = constShow;
    if (showExpr?.evaluate) {
      try {
        show = Boolean(showExpr.evaluate(featureProxy));
      } catch {
        show = true;
      }
    }

    let sizeOverride = constSize > 0.0 ? constSize * pixelRatio : 0.0;
    if (!show) {
      sizeOverride = -1.0;
    } else if (sizeExpr?.evaluate) {
      try {
        const evaluatedSize = sizeExpr.evaluate(featureProxy);
        if (
          typeof evaluatedSize === "number" &&
          Number.isFinite(evaluatedSize) &&
          evaluatedSize > 0.0
        ) {
          sizeOverride = evaluatedSize * pixelRatio;
        }
      } catch {
        // Keep fallback size
      }
    }
    data[off + 3] = sizeOverride;

    let r = 1.0;
    let g = 1.0;
    let b = 1.0;
    let a = 1.0;
    if (colorExpr?.evaluateColor) {
      try {
        scratchColor.red = 1.0;
        scratchColor.green = 1.0;
        scratchColor.blue = 1.0;
        scratchColor.alpha = 1.0;
        const c = colorExpr.evaluateColor(featureProxy, scratchColor);
        if (c) {
          r = c.red;
          g = c.green;
          b = c.blue;
          a = c.alpha;
        }
      } catch {
        // Keep white opaque fallback when expression references unavailable semantic
      }
    }
    if (a < 1.0) {
      styleTranslucent = true;
    }
    data[off + 4] = r;
    data[off + 5] = g;
    data[off + 6] = b;
    data[off + 7] = a;
  }

  return { data, hasNormals, hasStyle, styleTranslucent };
}

/**
 * Lazily allocate or update the optional auxiliary instance buffer on `cache`.
 */
export function syncPointCloudAuxBuffer(
  device: GPUDevice,
  context: CesiumGraphicsContext,
  cache: PointCloudCache,
  pointCloud: PointCloudLike,
  pixelRatio: number,
): void {
  const styleRevision =
    (pointCloud as { _webgpuStyleRevision?: number })._webgpuStyleRevision ?? 0;
  const parsedContent = (pointCloud._parsedContent ??
    pointCloud._pointCloud?._parsedContent) as ParsedContentWithAux | undefined;
  const revKey = `${cache.instanceDataRevision}|${styleRevision}|${pixelRatio}`;
  if (cache.auxRevisionKey === revKey) {
    return;
  }
  cache.auxRevisionKey = revKey;

  const evalResult = evaluatePointCloudAuxAttributes(
    pointCloud,
    parsedContent,
    cache.instanceCount,
    pixelRatio,
  );

  deferResourceDestroy(
    device,
    cache.auxInstanceBuffer ?? null,
    (context as unknown as { _pendingTextureDestroys?: DeferredDestroyEntry[] })
      ._pendingTextureDestroys,
  );
  cache.auxInstanceBuffer = null;

  if (!evalResult) {
    cache.hasAuxAttrs = false;
    cache.hasNormals = false;
    cache.styleTranslucent = false;
    cache.command = null;
    return;
  }

  const buffer = device.createBuffer({
    label: "PointCloud aux instance buffer (normals/style)",
    size: Math.max(32, evalResult.data.byteLength),
    usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
  });
  device.queue.writeBuffer(buffer, 0, gpuData(evalResult.data));
  cache.auxInstanceBuffer = buffer;
  cache.hasAuxAttrs = true;
  cache.hasNormals = evalResult.hasNormals;
  cache.styleTranslucent = evalResult.styleTranslucent;
  cache.command = null;
}

/**
 * Pack per-point RGBA pick colors from batch table pick IDs or the owner pick ID.
 */
export function buildPointCloudPickColorData(
  context: CesiumGraphicsContext,
  pointCloud: PointCloudLike,
  parsedContent: ParsedContentWithAux | undefined,
  pointCount: number,
  cache?: PointCloudCache,
): Float32Array {
  const out = new Float32Array(Math.max(1, pointCount) * 4);
  if (pointCount <= 0) {
    return out;
  }

  const batchTable = (pointCloud as { _batchTable?: BatchTableLike })
    ._batchTable;
  const batchAttr = parsedContent?.batchIds;
  const batchIds = (
    batchAttr && "typedArray" in batchAttr ? batchAttr.typedArray : batchAttr
  ) as ArrayLike<number> | undefined;

  let defaultColor:
    { red: number; green: number; blue: number; alpha: number } | undefined;
  const loadedPick = (
    pointCloud as { _pickIdLoaded?: () => unknown }
  )._pickIdLoaded?.();
  if (
    loadedPick &&
    typeof loadedPick === "object" &&
    "color" in loadedPick &&
    loadedPick.color
  ) {
    defaultColor = loadedPick.color as Color;
  } else if (typeof loadedPick === "string") {
    const uMap = (
      pointCloud as { _uniformMapLoaded?: () => Record<string, () => unknown> }
    )._uniformMapLoaded?.();
    const candidate = uMap?.[loadedPick]?.();
    if (candidate && typeof candidate === "object" && "color" in candidate) {
      defaultColor = (candidate as { color: Color }).color;
    }
  }
  if (!defaultColor && cache) {
    if (!cache.ownedPickId) {
      const ctxWithPick = context as unknown as {
        createPickId?: (obj: unknown) => { color: Color; destroy?: () => void };
      };
      cache.ownedPickId =
        ctxWithPick.createPickId?.({
          primitive: pointCloud,
        }) ?? null;
    }
    defaultColor = cache.ownedPickId?.color;
  }
  const dr = defaultColor?.red ?? 0.0;
  const dg = defaultColor?.green ?? 0.0;
  const db = defaultColor?.blue ?? 0.0;
  const da = defaultColor?.alpha ?? 0.0;

  if (batchIds && batchTable) {
    for (let i = 0; i < pointCount; i++) {
      const bid = batchIds[i] ?? 0;
      const pid = batchTable.getPickId?.(bid) ?? batchTable._pickIds?.[bid];
      const c = pid?.color;
      const off = i * 4;
      out[off] = c ? c.red : dr;
      out[off + 1] = c ? c.green : dg;
      out[off + 2] = c ? c.blue : db;
      out[off + 3] = c ? c.alpha : da;
    }
  } else {
    for (let i = 0; i < pointCount; i++) {
      const off = i * 4;
      out[off] = dr;
      out[off + 1] = dg;
      out[off + 2] = db;
      out[off + 3] = da;
    }
  }

  return out;
}

/**
 * Ensure `cache.pickCommand` is built and wired onto `cache.command.derivedCommands.picking.pickCommand`.
 */
export function ensurePointCloudPickCommand(
  device: GPUDevice,
  context: CesiumGraphicsContext,
  cache: PointCloudCache,
  pointCloud: PointCloudLike,
  boundingVolume: CesiumBoundingSphere | undefined,
  cull: boolean,
  effectsBG: GPUBindGroup,
): void {
  if (
    !cache.command ||
    cache.instanceCount <= 0 ||
    !cache.quadVertexBuffer ||
    !cache.instanceBuffer ||
    !cache.bindGroup
  ) {
    return;
  }

  const pickRevision = `${cache.instanceDataRevision}`;
  if (!cache.pickColorBuffer || cache.pickColorRevision !== pickRevision) {
    deferResourceDestroy(
      device,
      cache.pickColorBuffer ?? null,
      (
        context as unknown as {
          _pendingTextureDestroys?: DeferredDestroyEntry[];
        }
      )._pendingTextureDestroys,
    );
    const parsedContent = (pointCloud._parsedContent ??
      pointCloud._pointCloud?._parsedContent) as
      ParsedContentWithAux | undefined;
    const pickColors = buildPointCloudPickColorData(
      context,
      pointCloud,
      parsedContent,
      cache.instanceCount,
      cache,
    );
    const buf = device.createBuffer({
      label: "PointCloud pickColor instance buffer",
      size: Math.max(16, pickColors.byteLength),
      usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
    });
    device.queue.writeBuffer(buf, 0, gpuData(pickColors));
    cache.pickColorBuffer = buf;
    cache.pickColorRevision = pickRevision;
    cache.pickCommand = null;
  }

  if (!cache.pickPipeline) {
    const pickFormat =
      (context as unknown as { pickPipelineFormat?: GPUTextureFormat })
        .pickPipelineFormat ?? "rgba8unorm";
    const moduleCache = getPointCloudShaderModuleCache(device);
    const shaderModule = moduleCache.getOrCreate(
      ShaderSourceId.POINT_CLOUD,
      POINT_CLOUD_PICK_WGSL,
      0 as never,
      "PointCloud pick shader",
      PICK_SHADER_KEY_SALT,
    );
    const desc: WebGPURenderPipelineDescriptor = {
      name: `PointCloud pick pipeline [${pickFormat}]`,
      layout: cache.sharedLayouts.defaultPipelineLayout,
      vertex: {
        module: shaderModule,
        entryPoint: "vertexPickMain",
        buffers: [
          {
            arrayStride: 8,
            stepMode: "vertex",
            attributes: [{ shaderLocation: 0, offset: 0, format: "float32x2" }],
          },
          {
            arrayStride: 40,
            stepMode: "instance",
            attributes: [
              { shaderLocation: 1, offset: 0, format: "float32x3" },
              { shaderLocation: 2, offset: 12, format: "float32x3" },
              { shaderLocation: 3, offset: 24, format: "float32x4" },
            ],
          },
          {
            arrayStride: 16,
            stepMode: "instance",
            attributes: [{ shaderLocation: 4, offset: 0, format: "float32x4" }],
          },
        ],
      },
      fragment: {
        module: shaderModule,
        entryPoint: "fragmentPickMain",
        targets: [{ format: pickFormat }],
      },
      primitive: { topology: "triangle-list", cullMode: "none" },
      depthStencil: resolveSceneDepthStencil(device, {
        format: "depth24plus-stencil8",
        depthWriteEnabled: true,
        depthCompare: "less-equal",
      }),
    };
    const pipelineCache = (
      context as unknown as {
        webgpuPipelineCache?: {
          getPipelineSync?: (
            d: WebGPURenderPipelineDescriptor,
          ) => GPURenderPipeline | null;
          getPipeline?: (
            d: WebGPURenderPipelineDescriptor,
          ) => Promise<GPURenderPipeline>;
        } | null;
      }
    ).webgpuPipelineCache;
    cache.pickPipeline = pipelineCache?.getPipelineSync?.(desc) ?? null;
    if (
      !cache.pickPipeline &&
      pipelineCache?.getPipeline &&
      !cache.pickPipelinePending
    ) {
      cache.pickPipelinePending = true;
      pipelineCache
        .getPipeline(desc)
        .then((p) => {
          cache.pickPipeline = p;
          cache.pickPipelinePending = false;
        })
        .catch(() => {
          cache.pickPipelinePending = false;
        });
    } else if (
      !pipelineCache &&
      typeof device.createRenderPipeline === "function"
    ) {
      cache.pickPipeline = device.createRenderPipeline({
        label: desc.name,
        layout: desc.layout ?? "auto",
        vertex: desc.vertex as GPUVertexState,
        fragment: desc.fragment as GPUFragmentState,
        primitive: desc.primitive,
        depthStencil: desc.depthStencil,
      });
    }
  }

  if (!cache.pickPipeline || !cache.pickColorBuffer) {
    return;
  }

  if (!cache.pickCommand) {
    const pickCmd = new WebGPUDrawCommand({
      pipeline: cache.pickPipeline,
      bindGroups: [cache.bindGroup, effectsBG],
      vertexBuffers: [
        cache.quadVertexBuffer,
        cache.instanceBuffer,
        cache.pickColorBuffer,
      ],
      vertexCount: 6,
      instanceCount: cache.instanceCount,
      pass: cache.command.pass,
      boundingVolume,
      cull,
    });
    (pickCmd as { isWebGPUDrawCommand?: boolean }).isWebGPUDrawCommand = true;
    cache.pickCommand = pickCmd;
  } else {
    const bg = (cache.pickCommand as { bindGroups?: GPUBindGroup[] })
      .bindGroups;
    if (bg) {
      bg[0] = cache.bindGroup;
      bg[1] = effectsBG;
    }
    cache.pickCommand.pipeline = cache.pickPipeline;
    cache.pickCommand.boundingVolume = boundingVolume;
    cache.pickCommand.cull = cull;
  }

  const cmdWithDerived = cache.command as {
    derivedCommands?: {
      picking?: { pickCommand?: CesiumAnyDrawCommand | null };
    };
  };
  cmdWithDerived.derivedCommands ??= {};
  cmdWithDerived.derivedCommands.picking ??= {};
  cmdWithDerived.derivedCommands.picking.pickCommand = cache.pickCommand;
}

export function destroyPointCloudPickAndStyleResources(
  cache: PointCloudCache,
): void {
  cache.auxInstanceBuffer?.destroy();
  cache.auxInstanceBuffer = null;
  cache.pickColorBuffer?.destroy();
  cache.pickColorBuffer = null;
  cache.ownedPickId?.destroy?.();
  cache.ownedPickId = null;
  cache.pickCommand = null;
  cache.pickPipeline = null;
}
