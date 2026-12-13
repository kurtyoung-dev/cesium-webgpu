import { defined } from "@cesium/core";

const WEBGL_FRAME_UBO_BLOCK_NAME = "czm_FrameUniformBlock";
const WEBGL_FRAME_UBO_BINDING_INDEX = 0;
const WEBGL_FRAME_UBO_FLOATS = 88; // 352 bytes (std140 16-byte aligned)
const WEBGL_FRAME_UBO_BYTES = WEBGL_FRAME_UBO_FLOATS * 4;

/**
 * Canonical GLSL ES 3.00 `std140` block declaration for shaders that opt into
 * shared per-frame camera/frustum uniform-buffer reads on WebGL2.
 *
 * Byte offsets (`std140`):
 * - `0..64`:    `czm_ubo_view` (`mat4`)
 * - `64..128`:  `czm_ubo_projection` (`mat4`)
 * - `128..192`: `czm_ubo_viewProjection` (`mat4`)
 * - `192..256`: `czm_ubo_inverseView` (`mat4`)
 * - `256..272`: `czm_ubo_viewport` (`vec4`)
 * - `272..288`: `czm_ubo_cameraHighAndFrame` (`vec4`: `.xyz` = high, `.w` = frameNumber)
 * - `288..304`: `czm_ubo_cameraLowAndPixelRatio` (`vec4`: `.xyz` = low, `.w` = pixelRatio)
 * - `304..320`: `czm_ubo_sunDirWCAndNear` (`vec4`: `.xyz` = sunDirectionWC, `.w` = near)
 * - `320..336`: `czm_ubo_sunDirECAndFar` (`vec4`: `.xyz` = sunDirectionEC, `.w` = far)
 * - `336..352`: `czm_ubo_viewProjectionRTE_col0` / reserved tail (`vec4`)
 *
 * @type {string}
 * @private
 */
const WEBGL_FRAME_UBO_GLSL_DECLARATION = `layout(std140) uniform ${WEBGL_FRAME_UBO_BLOCK_NAME} {
  mat4 czm_ubo_view;
  mat4 czm_ubo_projection;
  mat4 czm_ubo_viewProjection;
  mat4 czm_ubo_inverseView;
  vec4 czm_ubo_viewport;
  vec4 czm_ubo_cameraHighAndFrame;
  vec4 czm_ubo_cameraLowAndPixelRatio;
  vec4 czm_ubo_sunDirWCAndNear;
  vec4 czm_ubo_sunDirECAndFar;
  vec4 czm_ubo_reservedTail;
};`;

const _contextUboState = new WeakMap();

function writeMat4(dst, offset, mat) {
  if (!defined(mat)) {
    dst[offset] = 1.0;
    dst[offset + 5] = 1.0;
    dst[offset + 10] = 1.0;
    dst[offset + 15] = 1.0;
    return;
  }
  for (let i = 0; i < 16; i++) {
    dst[offset + i] = mat[i] ?? 0.0;
  }
}

function computeSignature(data) {
  const words = new Uint32Array(
    data.buffer,
    data.byteOffset,
    WEBGL_FRAME_UBO_FLOATS,
  );
  let hash = 2166136261;
  for (let i = 0; i < WEBGL_FRAME_UBO_FLOATS; i++) {
    hash ^= words[i];
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

function packFrameUniformData(dst, uniformState) {
  dst.fill(0.0);
  if (!defined(uniformState)) {
    return;
  }
  writeMat4(dst, 0, uniformState.view ?? uniformState.view3D);
  writeMat4(dst, 16, uniformState.projection);
  writeMat4(dst, 32, uniformState.viewProjection);
  writeMat4(dst, 48, uniformState.inverseView);

  const vp = uniformState.viewportCartesian4;
  if (defined(vp)) {
    dst[64] = vp.x ?? 0.0;
    dst[65] = vp.y ?? 0.0;
    dst[66] = vp.z ?? 0.0;
    dst[67] = vp.w ?? 0.0;
  }

  const camHigh = uniformState.encodedCameraPositionMCHigh;
  if (defined(camHigh)) {
    dst[68] = camHigh.x ?? 0.0;
    dst[69] = camHigh.y ?? 0.0;
    dst[70] = camHigh.z ?? 0.0;
  }
  dst[71] = uniformState.frameState?.frameNumber ?? 0.0;

  const camLow = uniformState.encodedCameraPositionMCLow;
  if (defined(camLow)) {
    dst[72] = camLow.x ?? 0.0;
    dst[73] = camLow.y ?? 0.0;
    dst[74] = camLow.z ?? 0.0;
  }
  dst[75] = uniformState.pixelRatio ?? 1.0;

  const sunWC = uniformState.sunDirectionWC;
  if (defined(sunWC)) {
    dst[76] = sunWC.x ?? 0.0;
    dst[77] = sunWC.y ?? 0.0;
    dst[78] = sunWC.z ?? 1.0;
  }
  const frustum = uniformState.currentFrustum;
  dst[79] = frustum?.x ?? 0.1;

  const sunEC = uniformState.sunDirectionEC;
  if (defined(sunEC)) {
    dst[80] = sunEC.x ?? 0.0;
    dst[81] = sunEC.y ?? 0.0;
    dst[82] = sunEC.z ?? 1.0;
  }
  dst[83] = frustum?.y ?? 10000000.0;
}

/**
 * Bind `czm_FrameUniformBlock` on a newly linked WebGL2 `WebGLProgram` to
 * uniform-buffer binding point `0` when the block is present in the program.
 * Returns `true` when the program declares the block.
 *
 * @param {WebGL2RenderingContext} gl
 * @param {WebGLProgram} program
 * @returns {boolean}
 * @private
 */
function bindWebGLFrameUniformBlock(gl, program) {
  if (
    !defined(gl) ||
    !defined(program) ||
    typeof gl.getUniformBlockIndex !== "function" ||
    typeof gl.uniformBlockBinding !== "function"
  ) {
    return false;
  }
  const invalidIndex = gl.INVALID_INDEX ?? 0xffffffff;
  const blockIndex = gl.getUniformBlockIndex(
    program,
    WEBGL_FRAME_UBO_BLOCK_NAME,
  );
  if (
    blockIndex === undefined ||
    blockIndex === null ||
    blockIndex < 0 ||
    blockIndex >>> 0 === invalidIndex >>> 0
  ) {
    return false;
  }
  gl.uniformBlockBinding(program, blockIndex, WEBGL_FRAME_UBO_BINDING_INDEX);
  return true;
}

/**
 * Synchronize and bind the per-context `std140` frame uniform buffer to binding
 * index `0`. Redundant `bufferSubData` uploads within the same camera/frustum
 * state are skipped while `bindBufferBase` ensures binding slot `0` stays live.
 *
 * @param {WebGL2RenderingContext} gl
 * @param {object} uniformState
 * @returns {{ uploadCount: number, bindCount: number, buffer: WebGLBuffer|null }}
 * @private
 */
function syncWebGLFrameUniformBuffer(gl, uniformState) {
  if (
    !defined(gl) ||
    typeof gl.createBuffer !== "function" ||
    typeof gl.bindBufferBase !== "function"
  ) {
    return { uploadCount: 0, bindCount: 0, buffer: null };
  }

  let state = _contextUboState.get(gl);
  if (!defined(state)) {
    const buffer = gl.createBuffer();
    const target = gl.UNIFORM_BUFFER ?? 0x8a11;
    const dynamicDraw = gl.DYNAMIC_DRAW ?? 0x88e8;
    const data = new Float32Array(WEBGL_FRAME_UBO_FLOATS);
    gl.bindBuffer(target, buffer);
    gl.bufferData(target, WEBGL_FRAME_UBO_BYTES, dynamicDraw);
    gl.bindBuffer(target, null);
    state = {
      buffer,
      data,
      lastFrameNumber: -1,
      lastSignature: 0,
      hasUploaded: false,
      uploadCount: 0,
      bindCount: 0,
    };
    _contextUboState.set(gl, state);
  }

  packFrameUniformData(state.data, uniformState);
  const frameNumber = uniformState?.frameState?.frameNumber ?? -1;
  const sig = computeSignature(state.data);
  const target = gl.UNIFORM_BUFFER ?? 0x8a11;

  if (
    !state.hasUploaded ||
    frameNumber !== state.lastFrameNumber ||
    sig !== state.lastSignature
  ) {
    gl.bindBuffer(target, state.buffer);
    gl.bufferSubData(target, 0, state.data);
    gl.bindBuffer(target, null);
    state.lastFrameNumber = frameNumber;
    state.lastSignature = sig;
    state.hasUploaded = true;
    state.uploadCount++;
  }

  gl.bindBufferBase(target, WEBGL_FRAME_UBO_BINDING_INDEX, state.buffer);
  state.bindCount++;
  return state;
}

/**
 * Destroy the cached WebGL2 frame uniform buffer associated with `gl`, if any.
 *
 * @param {WebGL2RenderingContext} gl
 * @private
 */
function destroyWebGLFrameUniformBuffer(gl) {
  if (!defined(gl)) {
    return;
  }
  const state = _contextUboState.get(gl);
  if (defined(state)) {
    if (defined(state.buffer) && typeof gl.deleteBuffer === "function") {
      gl.deleteBuffer(state.buffer);
    }
    _contextUboState.delete(gl);
  }
}

export {
  WEBGL_FRAME_UBO_BLOCK_NAME,
  WEBGL_FRAME_UBO_BINDING_INDEX,
  WEBGL_FRAME_UBO_BYTES,
  WEBGL_FRAME_UBO_FLOATS,
  WEBGL_FRAME_UBO_GLSL_DECLARATION,
  bindWebGLFrameUniformBlock,
  packFrameUniformData,
  syncWebGLFrameUniformBuffer,
  destroyWebGLFrameUniformBuffer,
};
export default syncWebGLFrameUniformBuffer;
