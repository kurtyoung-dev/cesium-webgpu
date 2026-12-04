/**
 * Vertex buffer layout descriptors, uniform buffer sizing, and compressed
 * vertex-decode configuration for the WebGPU Primitive rendering pipeline.
 *
 * @private
 * @module WebGPUPrimitiveVertexLayouts
 */
import defined from "../../Core/defined.js";

// =========================================================================
// Vertex Layout Configurations
// =========================================================================

/**
 * Returns the vertex buffer layout descriptor for a given shader type.
 *
 * @param {string} shaderType - Shader type identifier
 * @param {object} [options] - Optional layout modifiers (e.g. `compressedVertices`).
 * @returns {{ floatsPerVertex: number, stride: number, layout: GPUVertexBufferLayout }}
 * @private
 */
function getVertexLayoutForShader(shaderType, options) {
  const compressed = defined(options) && options.compressedVertices === true;

  // The compressed `phong` variant consumes one f32 at location 2 for the
  // octahedrally packed normal instead of
  // the plain `normal: vec3<f32>`. The compressed payload comes straight
  // from `compressedAttributes` (normal-only slot) without the CPU-side
  // octDecode expansion in `ensureUncompressedAttributes`. The material
  // shader must carry the matching `//>>ifdef COMPRESSED_VERTICES` block.
  if (compressed && shaderType === "phong") {
    // posHigh(3) + posLow(3) + compressedAttributes(1 f32) + color(4) = 11 floats = 44 bytes
    return {
      floatsPerVertex: 11,
      stride: 44,
      compressed: true,
      layout: {
        arrayStride: 44,
        attributes: [
          { shaderLocation: 0, offset: 0, format: "float32x3" }, // positionHigh
          { shaderLocation: 1, offset: 12, format: "float32x3" }, // positionLow
          { shaderLocation: 2, offset: 24, format: "float32" }, // compressedAttributes (packed normal)
          { shaderLocation: 3, offset: 28, format: "float32x4" }, // color
        ],
      },
    };
  }

  // RTE: All layouts include positionHigh(3) + positionLow(3) at locations 0-1
  if (shaderType === "phongTextured") {
    // posHigh(3) + posLow(3) + normal(3) + uv(2) + color(4) = 15 floats = 60 bytes
    return {
      floatsPerVertex: 15,
      stride: 60,
      layout: {
        arrayStride: 60,
        attributes: [
          { shaderLocation: 0, offset: 0, format: "float32x3" }, // positionHigh
          { shaderLocation: 1, offset: 12, format: "float32x3" }, // positionLow
          { shaderLocation: 2, offset: 24, format: "float32x3" }, // normal
          { shaderLocation: 3, offset: 36, format: "float32x2" }, // texCoord
          { shaderLocation: 4, offset: 44, format: "float32x4" }, // color
        ],
      },
    };
  }
  if (shaderType === "basicTextured") {
    // posHigh(3) + posLow(3) + uv(2) + color(4) = 12 floats = 48 bytes
    return {
      floatsPerVertex: 12,
      stride: 48,
      layout: {
        arrayStride: 48,
        attributes: [
          { shaderLocation: 0, offset: 0, format: "float32x3" }, // positionHigh
          { shaderLocation: 1, offset: 12, format: "float32x3" }, // positionLow
          { shaderLocation: 2, offset: 24, format: "float32x2" }, // texCoord
          { shaderLocation: 3, offset: 32, format: "float32x4" }, // color
        ],
      },
    };
  }
  if (shaderType === "phong") {
    // posHigh(3) + posLow(3) + normal(3) + color(4) = 13 floats = 52 bytes
    return {
      floatsPerVertex: 13,
      stride: 52,
      layout: {
        arrayStride: 52,
        attributes: [
          { shaderLocation: 0, offset: 0, format: "float32x3" }, // positionHigh
          { shaderLocation: 1, offset: 12, format: "float32x3" }, // positionLow
          { shaderLocation: 2, offset: 24, format: "float32x3" }, // normal
          { shaderLocation: 3, offset: 36, format: "float32x4" }, // color
        ],
      },
    };
  }
  // basic: posHigh(3) + posLow(3) + color(4) = 10 floats = 40 bytes
  return {
    floatsPerVertex: 10,
    stride: 40,
    layout: {
      arrayStride: 40,
      attributes: [
        { shaderLocation: 0, offset: 0, format: "float32x3" }, // positionHigh
        { shaderLocation: 1, offset: 12, format: "float32x3" }, // positionLow
        { shaderLocation: 2, offset: 24, format: "float32x4" }, // color
      ],
    },
  };
}

/**
 * Returns the vertex layout for the polyline color-appearance shader. Its
 * original attributes occupy 96 bytes (24 floats):
 *   loc0 positionHigh   @0   (f32x3)
 *   loc1 positionLow    @12  (f32x3)
 *   loc2 prevPositionHigh @24 (f32x3)
 *   loc3 prevPositionLow  @36 (f32x3)
 *   loc4 nextPositionHigh @48 (f32x3)
 *   loc5 nextPositionLow  @60 (f32x3)
 *   loc6 expandAndWidth  @72  (f32x2)
 *   loc7 color           @80  (f32x4)
 * Byte-locked to the packer in WebGPUPrimitiveCommands.js and the
 * VertexInput in PolylineColorAppearance.wgsl.
 * @returns {{ floatsPerVertex: number, stride: number, layout: GPUVertexBufferLayout }}
 * @private
 */
function getPolylineAppearanceVertexLayout() {
  // Locations 8-13 carry projected positions for 2D, Columbus View, and morphing
  // (position2DHigh/Low + prev/next 2D) so the VS can blend 3D↔2D by morphTime.
  // Stride 96→168 (24→42 floats). In scene3DOnly mode these attrs are absent in
  // the geometry; the packer zero-fills them and morphTime stays 1.0 (3D path).
  return {
    floatsPerVertex: 42,
    stride: 168,
    layout: {
      arrayStride: 168,
      attributes: [
        { shaderLocation: 0, offset: 0, format: "float32x3" }, // positionHigh
        { shaderLocation: 1, offset: 12, format: "float32x3" }, // positionLow
        { shaderLocation: 2, offset: 24, format: "float32x3" }, // prevPositionHigh
        { shaderLocation: 3, offset: 36, format: "float32x3" }, // prevPositionLow
        { shaderLocation: 4, offset: 48, format: "float32x3" }, // nextPositionHigh
        { shaderLocation: 5, offset: 60, format: "float32x3" }, // nextPositionLow
        { shaderLocation: 6, offset: 72, format: "float32x2" }, // expandAndWidth
        { shaderLocation: 7, offset: 80, format: "float32x4" }, // color
        { shaderLocation: 8, offset: 96, format: "float32x3" }, // position2DHigh
        { shaderLocation: 9, offset: 108, format: "float32x3" }, // position2DLow
        { shaderLocation: 10, offset: 120, format: "float32x3" }, // prevPosition2DHigh
        { shaderLocation: 11, offset: 132, format: "float32x3" }, // prevPosition2DLow
        { shaderLocation: 12, offset: 144, format: "float32x3" }, // nextPosition2DHigh
        { shaderLocation: 13, offset: 156, format: "float32x3" }, // nextPosition2DLow
      ],
    },
  };
}

/**
 * Returns the vertex layout for the polyline-material shaders. It uses the
 * color-appearance attributes without `color`, plus
 * `st` (PolylineMaterialAppearance.VERTEX_FORMAT = POSITION_AND_ST). arrayStride
 * 88 = 22 floats:
 *   loc0 positionHigh     @0   (f32x3)
 *   loc1 positionLow      @12  (f32x3)
 *   loc2 prevPositionHigh @24  (f32x3)
 *   loc3 prevPositionLow  @36  (f32x3)
 *   loc4 nextPositionHigh @48  (f32x3)
 *   loc5 nextPositionLow  @60  (f32x3)
 *   loc6 expandAndWidth   @72  (f32x2)
 *   loc7 st               @80  (f32x2)
 * Byte-locked to the packer in WebGPUPrimitiveCommands.js and the VertexInput
 * in every PolylineMat*.wgsl.
 * @returns {{ floatsPerVertex: number, stride: number, layout: GPUVertexBufferLayout }}
 * @private
 */
function getPolylineMaterialVertexLayout() {
  // Locations 8-13 carry projected 2D positions; see the appearance layout.
  // Stride 88→160 (22→40 floats).
  return {
    floatsPerVertex: 40,
    stride: 160,
    layout: {
      arrayStride: 160,
      attributes: [
        { shaderLocation: 0, offset: 0, format: "float32x3" }, // positionHigh
        { shaderLocation: 1, offset: 12, format: "float32x3" }, // positionLow
        { shaderLocation: 2, offset: 24, format: "float32x3" }, // prevPositionHigh
        { shaderLocation: 3, offset: 36, format: "float32x3" }, // prevPositionLow
        { shaderLocation: 4, offset: 48, format: "float32x3" }, // nextPositionHigh
        { shaderLocation: 5, offset: 60, format: "float32x3" }, // nextPositionLow
        { shaderLocation: 6, offset: 72, format: "float32x2" }, // expandAndWidth
        { shaderLocation: 7, offset: 80, format: "float32x2" }, // st
        { shaderLocation: 8, offset: 88, format: "float32x3" }, // position2DHigh
        { shaderLocation: 9, offset: 100, format: "float32x3" }, // position2DLow
        { shaderLocation: 10, offset: 112, format: "float32x3" }, // prevPosition2DHigh
        { shaderLocation: 11, offset: 124, format: "float32x3" }, // prevPosition2DLow
        { shaderLocation: 12, offset: 136, format: "float32x3" }, // nextPosition2DHigh
        { shaderLocation: 13, offset: 148, format: "float32x3" }, // nextPosition2DLow
      ],
    },
  };
}

/**
 * Returns the uniform buffer size for a given shader type (256-byte aligned).
 * @param {string} shaderType
 * @returns {number}
 * @private
 */
function getUniformSizeForShader(shaderType) {
  // All shader types use 256-byte uniform buffers
  return 256;
}

/**
 * Returns the uniform buffer size for material shaders (256-byte aligned).
 * @param {string} shaderType
 * @returns {number}
 * @private
 */
function getMaterialUniformSize(shaderType) {
  return 256;
}

/**
 * Returns the uniform buffer size for pick shaders (256-byte aligned).
 * @returns {number}
 * @private
 */
function getPickUniformSize() {
  return 256;
}

/**
 * Returns true if the shader type uses Phong lighting (needs normal matrix uniforms).
 * @param {string} shaderType
 * @returns {boolean}
 * @private
 */
function isPhongShader(shaderType) {
  return shaderType === "phong" || shaderType === "phongTextured";
}

/**
 * Returns true if the shader type needs a texture bind group (group 1).
 * @param {string} shaderType
 * @returns {boolean}
 * @private
 */
function isTexturedShader(shaderType) {
  return shaderType === "basicTextured" || shaderType === "phongTextured";
}

// =========================================================================
// PBR Shader Selection
// =========================================================================

/**
 * Returns true if a shader type is a PBR shader.
 * @param {string} shaderType
 * @returns {boolean}
 * @private
 */
function isPBRShader(shaderType) {
  return shaderType === "pbrSimple" || shaderType === "pbrTextured";
}

/**
 * Returns true if a PBR shader needs a texture bind group (group 1).
 * @param {string} shaderType
 * @returns {boolean}
 * @private
 */
function isPBRTexturedShader(shaderType) {
  return shaderType === "pbrTextured";
}

// This set identifies shader types with GPU-side compressed-vertex decode.
// Consult it at pipeline build time: if the geometry carries
// `compressedAttributes` AND the shader is in this set, route through the
// compressed vertex layout + set the `COMPRESSED_VERTICES` define on the
// shader module key. If the shader isn't in the set, fall back to the CPU
// decompression path in `ensureUncompressedAttributes`.
//
// Add-as-you-extend. Each addition requires:
//   1. A `//>>ifdef COMPRESSED_VERTICES` / `//>>else` block in the
//      shader's `struct VertexInput`.
//   2. Inline decode helpers (mirror of `csm_decodeCompressedVertex.wgsl`)
//      inside the same ifdef.
//   3. A compressed branch in `getVertexLayoutForShader` that emits the
//      narrower per-vertex stride.
const _SHADERS_WITH_GPU_DECODE = new Set(["phong"]);
// GPU-side compressed-vertex decode is an intentionally disabled pilot whose
// shader coverage is currently limited to `phong`. Keep this flag, its setter,
// and the supported-shader set: the flag controls whether decode is attempted,
// while the set controls which shaders can use it. Until the pilot is enabled,
// `ensureUncompressedAttributes` remains the authoritative CPU path.
let _compressedVertexDecodeEnabled = false;

/**
 * @param {string} shaderType
 * @returns {boolean} true when the shader declares `//>>ifdef COMPRESSED_VERTICES`
 *   blocks and a matching compressed layout in `getVertexLayoutForShader`.
 * @private
 */
function shaderSupportsCompressedVertices(shaderType) {
  return _SHADERS_WITH_GPU_DECODE.has(shaderType);
}

/**
 * @param {boolean} enabled
 * @private
 */
function setCompressedVertexDecodeEnabled(enabled) {
  _compressedVertexDecodeEnabled = enabled === true;
}

/**
 * @returns {boolean}
 * @private
 */
function isCompressedVertexDecodeEnabled() {
  return _compressedVertexDecodeEnabled;
}

const WebGPUPrimitiveVertexLayouts = {
  getVertexLayoutForShader,
  getPolylineAppearanceVertexLayout,
  getPolylineMaterialVertexLayout,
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
