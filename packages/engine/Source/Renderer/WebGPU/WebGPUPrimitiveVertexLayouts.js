import { defined } from "@cesium/core";
/**
 * Vertex buffer layout descriptors, uniform buffer sizing, and compressed
 * vertex-decode configuration for the WebGPU Primitive rendering pipeline.
 *
 * @private
 * @module WebGPUPrimitiveVertexLayouts
 */

/**
 * @typedef {object} PrimitiveVertexLayoutOptions
 * @property {boolean} [compressedVertices]
 * @private
 */

/**
 * @typedef {object} PrimitiveVertexLayoutResult
 * @property {number} floatsPerVertex
 * @property {number} stride
 * @property {boolean} [compressed]
 * @property {GPUVertexBufferLayout} layout
 * @private
 */

/**
 * @param {string} shaderType
 * @param {PrimitiveVertexLayoutOptions} [options]
 * @returns {PrimitiveVertexLayoutResult}
 * @private
 */
function getVertexLayoutForShader(shaderType, options) {
  const compressed = defined(options) && options.compressedVertices === true;

  if (compressed && shaderType === "phong") {
    return {
      floatsPerVertex: 11,
      stride: 44,
      compressed: true,
      layout: {
        arrayStride: 44,
        attributes: [
          { shaderLocation: 0, offset: 0, format: "float32x3" },
          { shaderLocation: 1, offset: 12, format: "float32x3" },
          { shaderLocation: 2, offset: 24, format: "float32" },
          { shaderLocation: 3, offset: 28, format: "float32x4" },
        ],
      },
    };
  }

  if (shaderType === "phongTextured") {
    return {
      floatsPerVertex: 15,
      stride: 60,
      layout: {
        arrayStride: 60,
        attributes: [
          { shaderLocation: 0, offset: 0, format: "float32x3" },
          { shaderLocation: 1, offset: 12, format: "float32x3" },
          { shaderLocation: 2, offset: 24, format: "float32x3" },
          { shaderLocation: 3, offset: 36, format: "float32x2" },
          { shaderLocation: 4, offset: 44, format: "float32x4" },
        ],
      },
    };
  }
  if (shaderType === "basicTextured") {
    return {
      floatsPerVertex: 12,
      stride: 48,
      layout: {
        arrayStride: 48,
        attributes: [
          { shaderLocation: 0, offset: 0, format: "float32x3" },
          { shaderLocation: 1, offset: 12, format: "float32x3" },
          { shaderLocation: 2, offset: 24, format: "float32x2" },
          { shaderLocation: 3, offset: 32, format: "float32x4" },
        ],
      },
    };
  }
  if (shaderType === "phong") {
    return {
      floatsPerVertex: 13,
      stride: 52,
      layout: {
        arrayStride: 52,
        attributes: [
          { shaderLocation: 0, offset: 0, format: "float32x3" },
          { shaderLocation: 1, offset: 12, format: "float32x3" },
          { shaderLocation: 2, offset: 24, format: "float32x3" },
          { shaderLocation: 3, offset: 36, format: "float32x4" },
        ],
      },
    };
  }
  return {
    floatsPerVertex: 10,
    stride: 40,
    layout: {
      arrayStride: 40,
      attributes: [
        { shaderLocation: 0, offset: 0, format: "float32x3" },
        { shaderLocation: 1, offset: 12, format: "float32x3" },
        { shaderLocation: 2, offset: 24, format: "float32x4" },
      ],
    },
  };
}

/**
 * @returns {{ floatsPerVertex: number, stride: number, layout: GPUVertexBufferLayout }}
 * @private
 */
function getPolylineAppearanceVertexLayout() {
  return {
    floatsPerVertex: 42,
    stride: 168,
    layout: {
      arrayStride: 168,
      attributes: [
        { shaderLocation: 0, offset: 0, format: "float32x3" },
        { shaderLocation: 1, offset: 12, format: "float32x3" },
        { shaderLocation: 2, offset: 24, format: "float32x3" },
        { shaderLocation: 3, offset: 36, format: "float32x3" },
        { shaderLocation: 4, offset: 48, format: "float32x3" },
        { shaderLocation: 5, offset: 60, format: "float32x3" },
        { shaderLocation: 6, offset: 72, format: "float32x2" },
        { shaderLocation: 7, offset: 80, format: "float32x4" },
        { shaderLocation: 8, offset: 96, format: "float32x3" },
        { shaderLocation: 9, offset: 108, format: "float32x3" },
        { shaderLocation: 10, offset: 120, format: "float32x3" },
        { shaderLocation: 11, offset: 132, format: "float32x3" },
        { shaderLocation: 12, offset: 144, format: "float32x3" },
        { shaderLocation: 13, offset: 156, format: "float32x3" },
      ],
    },
  };
}

/**
 * @returns {{ floatsPerVertex: number, stride: number, layout: GPUVertexBufferLayout }}
 * @private
 */
function getPolylineMaterialVertexLayout() {
  return {
    floatsPerVertex: 40,
    stride: 160,
    layout: {
      arrayStride: 160,
      attributes: [
        { shaderLocation: 0, offset: 0, format: "float32x3" },
        { shaderLocation: 1, offset: 12, format: "float32x3" },
        { shaderLocation: 2, offset: 24, format: "float32x3" },
        { shaderLocation: 3, offset: 36, format: "float32x3" },
        { shaderLocation: 4, offset: 48, format: "float32x3" },
        { shaderLocation: 5, offset: 60, format: "float32x3" },
        { shaderLocation: 6, offset: 72, format: "float32x2" },
        { shaderLocation: 7, offset: 80, format: "float32x2" },
        { shaderLocation: 8, offset: 88, format: "float32x3" },
        { shaderLocation: 9, offset: 100, format: "float32x3" },
        { shaderLocation: 10, offset: 112, format: "float32x3" },
        { shaderLocation: 11, offset: 124, format: "float32x3" },
        { shaderLocation: 12, offset: 136, format: "float32x3" },
        { shaderLocation: 13, offset: 148, format: "float32x3" },
      ],
    },
  };
}

/**
 * @param {boolean} useLitOrPBRLayout
 * @returns {{ floatsPerVertex: number, stride: number, layout: GPUVertexBufferLayout }}
 * @private
 */
function buildMaterialVertexLayout(useLitOrPBRLayout) {
  if (useLitOrPBRLayout) {
    return {
      floatsPerVertex: 11,
      stride: 44,
      layout: {
        arrayStride: 44,
        attributes: [
          { shaderLocation: 0, offset: 0, format: "float32x3" },
          { shaderLocation: 1, offset: 12, format: "float32x3" },
          { shaderLocation: 2, offset: 24, format: "float32x3" },
          { shaderLocation: 3, offset: 36, format: "float32x2" },
        ],
      },
    };
  }
  return {
    floatsPerVertex: 8,
    stride: 32,
    layout: {
      arrayStride: 32,
      attributes: [
        { shaderLocation: 0, offset: 0, format: "float32x3" },
        { shaderLocation: 1, offset: 12, format: "float32x3" },
        { shaderLocation: 2, offset: 24, format: "float32x2" },
      ],
    },
  };
}

function getUniformSizeForShader(_shaderType) {
  return 256;
}

function getMaterialUniformSize(_shaderType) {
  return 256;
}

function getPickUniformSize() {
  return 256;
}

function isPhongShader(shaderType) {
  return shaderType === "phong" || shaderType === "phongTextured";
}

function isTexturedShader(shaderType) {
  return shaderType === "basicTextured" || shaderType === "phongTextured";
}

function isPBRShader(shaderType) {
  return shaderType === "pbrSimple" || shaderType === "pbrTextured";
}

function isPBRTexturedShader(shaderType) {
  return shaderType === "pbrTextured";
}

const _SHADERS_WITH_GPU_DECODE = new Set(["phong"]);
let _compressedVertexDecodeEnabled = false;

function shaderSupportsCompressedVertices(shaderType) {
  return _SHADERS_WITH_GPU_DECODE.has(shaderType);
}

function setCompressedVertexDecodeEnabled(enabled) {
  _compressedVertexDecodeEnabled = enabled === true;
}

function isCompressedVertexDecodeEnabled() {
  return _compressedVertexDecodeEnabled;
}

const WebGPUPrimitiveVertexLayouts = {
  getVertexLayoutForShader,
  getPolylineAppearanceVertexLayout,
  getPolylineMaterialVertexLayout,
  buildMaterialVertexLayout,
  getUniformSizeForShader,
  getMaterialUniformSize,
  getPickUniformSize,
  isPhongShader,
  isTexturedShader,
  isPBRShader,
  isPBRTexturedShader,
  shaderSupportsCompressedVertices,
  setCompressedVertexDecodeEnabled,
  isCompressedVertexDecodeEnabled,
};

export default WebGPUPrimitiveVertexLayouts;
export {
  getVertexLayoutForShader,
  getPolylineAppearanceVertexLayout,
  getPolylineMaterialVertexLayout,
  buildMaterialVertexLayout,
  getUniformSizeForShader,
  getMaterialUniformSize,
  getPickUniformSize,
  isPhongShader,
  isTexturedShader,
  isPBRShader,
  isPBRTexturedShader,
  shaderSupportsCompressedVertices,
  setCompressedVertexDecodeEnabled,
  isCompressedVertexDecodeEnabled,
};
