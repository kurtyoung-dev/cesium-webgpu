/// <reference types="@webgpu/types" />
/**
 * Render pipeline descriptor construction for the WebGPU globe surface.
 *
 * `buildPipelineDescriptor(host, …)` builds the
 * `WebGPURenderPipelineDescriptor` for one globe variant: the vertex layout
 * and entry point for the tile's encoding (quantized or not, normals, Web
 * Mercator T, geodetic surface normals), the shader modules for its define
 * bits, the cull, blend and depth state of its face pass, and the color targets
 * of the scene framebuffer or of a capture face. It takes the renderer as a
 * {@link PipelineHost}. The selectors in `WebGPUGlobeSurfacePipelines`, which
 * re-exports it, choose the variant a tile draws with and cache the result.
 *
 * @module WebGPUGlobeSurfacePipelineDescriptor
 */

import type { PipelineHost } from "./WebGPUGlobeDerivedPassPipelines.js";
import {
  isDeviceReverseZ,
  resolveSceneDepthStencil,
} from "./WebGPUDeviceInvalidationBus.js";
import { makeSceneFBTargets } from "./WebGPUSceneFBTargetHelpers.js";
import { ShaderDefine } from "./WebGPUShaderDefines.js";
import {
  getProductionShaderModule as getProductionShaderModuleHelper,
  getDebugFragmentShaderModule as getDebugFragmentShaderModuleHelper,
  getClipDistancesShaderModule as getClipDistancesShaderModuleHelper,
} from "./WebGPUGlobeSurfaceShaders.js";
import { DebugFragmentMode } from "./WebGPUGlobeSurfaceTypes.js";
import type { WebGPURenderPipelineDescriptor } from "./WebGPURenderPipelineCache.js";

export function buildPipelineDescriptor(
  host: PipelineHost,
  isQuantized: boolean,
  hasNormals: boolean,
  hasWebMercatorT: boolean,
  isBlend: boolean,
  strideBytes: number,
  debugFragmentMode: DebugFragmentMode = DebugFragmentMode.NONE,
  useClipDistances: boolean = false,
  hasGeodeticSurfaceNormals: boolean = false,
  disableCulling: boolean = false,
  depthOnlyBackFace: boolean = false,
  translucentBackFace: boolean = false,
  captureFaceFormat?: GPUTextureFormat,
  depthOnlyFrontFace: boolean = false,
  logDepthOverride?: boolean,
  opaqueBackFace: boolean = false,
): WebGPURenderPipelineDescriptor {
  let vertexBuffers: GPUVertexBufferLayout[];
  let entryPoint: string;

  if (isQuantized) {
    let format: GPUVertexFormat;
    const hasCompressed1 = hasWebMercatorT && hasNormals;
    if (hasCompressed1) {
      format = "float32x4";
      entryPoint = "vertexMainQuantizedWebMercNormals";
    } else if (hasWebMercatorT) {
      format = "float32x4";
      entryPoint = "vertexMainQuantizedWebMerc";
    } else if (hasNormals) {
      format = "float32x4";
      entryPoint = "vertexMainQuantized";
    } else {
      format = "float32x3";
      entryPoint = "vertexMainQuantized";
    }
    const baseStride = hasWebMercatorT || hasNormals ? 16 : 12;
    const minStride =
      baseStride +
      (hasCompressed1 ? 4 : 0) +
      (hasGeodeticSurfaceNormals ? 12 : 0);
    const actualStride = Math.max(strideBytes, minStride);
    const attributes: GPUVertexAttribute[] = [
      { shaderLocation: 0, offset: 0, format },
    ];
    if (hasCompressed1) {
      attributes.push({
        shaderLocation: 1,
        offset: 16,
        format: "float32",
      });
    }
    if (hasGeodeticSurfaceNormals) {
      attributes.push({
        shaderLocation: 2,
        offset: actualStride - 12,
        format: "float32x3",
      });
    }
    vertexBuffers = [
      {
        arrayStride: actualStride,
        stepMode: "vertex",
        attributes,
      },
    ];
  } else {
    let texCoordFormat: GPUVertexFormat;
    if (hasWebMercatorT && hasNormals) {
      texCoordFormat = "float32x4";
      entryPoint = "vertexMainWebMercNormals";
    } else if (hasWebMercatorT) {
      texCoordFormat = "float32x3";
      entryPoint = "vertexMainWebMerc";
    } else if (hasNormals) {
      texCoordFormat = "float32x3";
      entryPoint = "vertexMain";
    } else {
      texCoordFormat = "float32x2";
      entryPoint = "vertexMain";
    }
    const minUncompressedStride = 24 + (hasGeodeticSurfaceNormals ? 12 : 0);
    const actualStride = Math.max(strideBytes, minUncompressedStride);
    const attributes: GPUVertexAttribute[] = [
      { shaderLocation: 0, offset: 0, format: "float32x4" },
      { shaderLocation: 1, offset: 16, format: texCoordFormat },
    ];
    if (hasGeodeticSurfaceNormals) {
      attributes.push({
        shaderLocation: 2,
        offset: actualStride - 12,
        format: "float32x3",
      });
    }
    vertexBuffers = [
      {
        arrayStride: actualStride,
        stepMode: "vertex",
        attributes,
      },
    ];
  }

  const quantLabel = isQuantized ? "quantized" : "uncompressed";
  const normLabel = hasNormals ? "normals" : "noNormals";
  const blendLabel = isBlend ? "blend" : "opaque";

  const blendState: GPUBlendState | undefined = isBlend
    ? {
        color: {
          srcFactor: "src-alpha",
          dstFactor: "one-minus-src-alpha",
          operation: "add",
        },
        alpha: {
          srcFactor: "one",
          dstFactor: "one-minus-src-alpha",
          operation: "add",
        },
      }
    : undefined;

  const isCapture = captureFaceFormat !== undefined;
  const logDepthOn = logDepthOverride ?? host._logDepthEnabled;
  const defines =
    (hasGeodeticSurfaceNormals ? ShaderDefine.GEODETIC_NORMAL : 0) |
    (logDepthOn ? ShaderDefine.LOG_DEPTH : 0) |
    (host._imageryReduced ? ShaderDefine.GLOBE_IMAGERY_REDUCED : 0) |
    (isCapture ? ShaderDefine.CAPTURE_MODE : 0);
  const productionModule = getProductionShaderModuleHelper(host, defines);
  let vertexModule: GPUShaderModule = productionModule;
  let fragmentModule: GPUShaderModule = productionModule;
  let cdLabel: string = "";
  if (useClipDistances) {
    const cdModule = getClipDistancesShaderModuleHelper(host, defines);
    if (cdModule) {
      vertexModule = cdModule;
      fragmentModule = cdModule;
      cdLabel = ", clipDist";
    }
  }
  let fragmentEntry: string = "fragmentMain";
  let debugLabel: string = "";
  const debugFragModule =
    debugFragmentMode !== DebugFragmentMode.NONE
      ? getDebugFragmentShaderModuleHelper(
          host,
          defines,
          debugFragmentMode === DebugFragmentMode.TRIANGULATION,
        )
      : null;
  if (debugFragmentMode !== DebugFragmentMode.NONE && debugFragModule) {
    fragmentModule = debugFragModule;
    switch (debugFragmentMode) {
      case DebugFragmentMode.TRIANGULATION:
        fragmentEntry = "fragmentDebugTri";
        debugLabel = ", debugTri";
        break;
      case DebugFragmentMode.LOD:
        fragmentEntry = "fragmentDebugLod";
        debugLabel = ", debugLod";
        break;
      case DebugFragmentMode.NORMAL:
        fragmentEntry = "fragmentDebugNormal";
        debugLabel = ", debugNormal";
        break;
    }
  }

  const dobLabel = depthOnlyBackFace ? ", depthOnlyBackFace" : "";
  const dofLabel = depthOnlyFrontFace ? ", depthOnlyFrontFace" : "";
  const tbfLabel = translucentBackFace
    ? ", translucentBackFace"
    : opaqueBackFace
      ? ", opaqueBackFace"
      : "";
  const imgLabel = host._imageryReduced ? ", imagery4" : "";
  const cullMode: GPUCullMode =
    depthOnlyBackFace || translucentBackFace || opaqueBackFace
      ? "front"
      : depthOnlyFrontFace
        ? "back"
        : disableCulling
          ? "none"
          : "back";
  const ncLabel = cullMode === "none" ? ", noCull" : "";
  const depthWriteEnabled =
    depthOnlyBackFace || depthOnlyFrontFace || opaqueBackFace
      ? true
      : translucentBackFace
        ? false
        : !isBlend;
  const effectiveBlend =
    depthOnlyBackFace || depthOnlyFrontFace || opaqueBackFace
      ? undefined
      : translucentBackFace
        ? {
            color: {
              srcFactor: "src-alpha" as GPUBlendFactor,
              dstFactor: "one-minus-src-alpha" as GPUBlendFactor,
              operation: "add" as GPUBlendOperation,
            },
            alpha: {
              srcFactor: "one" as GPUBlendFactor,
              dstFactor: "one-minus-src-alpha" as GPUBlendFactor,
              operation: "add" as GPUBlendOperation,
            },
          }
        : blendState;
  const colorWriteMask: GPUColorWriteFlags =
    depthOnlyBackFace || depthOnlyFrontFace ? 0 : 0xf;

  const capLabel = isCapture ? `, capture ${captureFaceFormat}` : "";
  const baseOceanLabel = host._enhancedOceanEnabled
    ? host._underwaterOpticsEnabled
      ? ", enhOceanUw"
      : ", enhOcean"
    : host._waterProviderParityEnabled
      ? ", wpp"
      : "";
  const oceanLabel = host._toroidalClipmapEnabled
    ? `${baseOceanLabel}, toroidal`
    : baseOceanLabel;
  const ldLabel = logDepthOn ? ", ld=1" : "";
  const strideLabel = `, stride=${vertexBuffers[0].arrayStride}`;
  const mercatorLabel = hasWebMercatorT ? ", webMercatorT" : "";
  const geodeticLabel = hasGeodeticSurfaceNormals ? ", geodeticNormals" : "";
  const sampleLabel = `, samples=${isCapture ? 1 : (host._sampleCount ?? 1)}`;
  const pipelineLayout =
    host._toroidalClipmapEnabled && host._toroidalPipelineLayout
      ? host._toroidalPipelineLayout
      : host._pipelineLayout!;
  const baseSceneDepthStencil: GPUDepthStencilState = {
    format: "depth24plus-stencil8",
    depthWriteEnabled,
    depthCompare: "less-equal",
  };
  const resolvedSceneDepthStencil = !isCapture
    ? resolveSceneDepthStencil(host._device, baseSceneDepthStencil)
    : undefined;
  return {
    name: `Globe terrain (${quantLabel}, ${normLabel}, ${blendLabel}${debugLabel}${cdLabel}${dobLabel}${dofLabel}${tbfLabel}${ncLabel}${imgLabel}${capLabel}${oceanLabel}${ldLabel}${strideLabel}${mercatorLabel}${geodeticLabel}${sampleLabel})`,
    defines,
    layout: pipelineLayout,
    vertex: {
      module: vertexModule,
      entryPoint,
      buffers: vertexBuffers,
      constants: {
        OVR_REVERSE_Z:
          !isCapture && isDeviceReverseZ(host._device) === true ? 1 : 0,
      },
    },
    fragment: {
      module: fragmentModule,
      entryPoint: fragmentEntry,
      ...(fragmentEntry === "fragmentMain" ||
      fragmentEntry === "fragmentPickMain"
        ? {
            constants: {
              OVR_GLOBE_ALLOW_DISCARD:
                (host._allowGlobeDiscard ?? true) ? 1 : 0,
            },
          }
        : {}),
      targets: isCapture
        ? [
            {
              format: captureFaceFormat!,
              writeMask: 0xf,
            },
          ]
        : // Every non-capture variant of `fragmentMain` and the debug entry
          // points emits `@location(1) normalRoughness`, so slot 1 is written
          // in full. The depth-only variants mask slot 0 only: the faces they
          // draw are real geometry whose normals populate the G-buffer for
          // consumers such as ambient occlusion.
          makeSceneFBTargets(host._canvasFormat, {
            blend: effectiveBlend,
            writeMask: colorWriteMask,
            emitsGBuffer: true,
          }),
    },
    primitive: {
      topology: "triangle-list",
      cullMode,
      frontFace: "ccw",
    },
    depthStencil: isCapture
      ? {
          format: "depth24plus" as GPUTextureFormat,
          depthWriteEnabled,
          depthCompare: "less-equal",
        }
      : resolvedSceneDepthStencil &&
          typeof resolvedSceneDepthStencil.format === "string"
        ? resolvedSceneDepthStencil
        : baseSceneDepthStencil,
    // Match the scene framebuffer sample count. The capture pass is always
    // single-sample, so it forces `undefined`.
    multisample:
      !isCapture && (host._sampleCount ?? 1) > 1
        ? { count: host._sampleCount! }
        : undefined,
  };
}
