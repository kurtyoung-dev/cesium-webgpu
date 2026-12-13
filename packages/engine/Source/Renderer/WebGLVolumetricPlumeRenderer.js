import {
  Cartesian3,
  Cartesian4,
  ComponentDatatype,
  defined,
  Matrix4,
  WebGLConstants,
} from "@cesium/core";
import CullFace from "../Scene/CullFace.js";
import BlendingState from "../Scene/BlendingState.js";
import VolumetricPlumeVS from "../Shaders/VolumetricPlumeVS.js";
import VolumetricPlumeFS from "../Shaders/VolumetricPlumeFS.js";
import Buffer from "./Buffer.js";
import BufferUsage from "./BufferUsage.js";
import DrawCommand from "./DrawCommand.js";
import Pass from "./Pass.js";
import RenderState from "./RenderState.js";
import ShaderProgram from "./ShaderProgram.js";
import VertexArray from "./VertexArray.js";

const UNIT_CUBE_VERTS = new Float32Array([
  -1, -1, -1, 1, -1, -1, 1, 1, -1, -1, 1, -1, -1, -1, 1, 1, -1, 1, 1, 1, 1, -1,
  1, 1,
]);

const UNIT_CUBE_INDICES = new Uint16Array([
  0, 2, 1, 0, 3, 2, 4, 5, 6, 4, 6, 7, 0, 1, 5, 0, 5, 4, 1, 2, 6, 1, 6, 5, 2, 3,
  7, 2, 7, 6, 3, 0, 4, 3, 4, 7,
]);

const scratchRteMatrix = new Matrix4();
const scratchMvpRte = new Matrix4();
const scratchInvModel = new Matrix4();
const scratchCamLocal = new Cartesian3();
const scratchSunLocal = new Cartesian3();

function getCache(primitive) {
  let cache = primitive._webglCache;
  if (!defined(cache)) {
    cache = primitive._webglCache = {
      vertexBuffer: undefined,
      indexBuffer: undefined,
      vertexArray: undefined,
      shaderProgram: undefined,
      renderStateInside: undefined,
      renderStateOutside: undefined,
      uniforms: {
        mvpRte: new Matrix4(),
        boxScale: new Cartesian3(180, 180, 320),
        cameraLocal: new Cartesian4(0.5, 0.5, 0.5, 1.0),
        sunAndPhase: new Cartesian4(0.3, 0.4, 0.85, 0.45),
        baseColor: new Cartesian4(0.88, 0.9, 0.94, 0.85),
        heatAndTime: new Cartesian4(1.0, 0.0, 0.0, 0.0),
      },
      drawCalls: 0,
    };
  }
  return cache;
}

function ensureResources(context, cache) {
  if (!defined(cache.vertexBuffer)) {
    cache.vertexBuffer = Buffer.createVertexBuffer({
      context,
      typedArray: UNIT_CUBE_VERTS,
      usage: BufferUsage.STATIC_DRAW,
    });
    cache.indexBuffer = Buffer.createIndexBuffer({
      context,
      typedArray: UNIT_CUBE_INDICES,
      usage: BufferUsage.STATIC_DRAW,
      indexDatatype: WebGLConstants.UNSIGNED_SHORT,
    });
    cache.vertexArray = new VertexArray({
      context,
      attributes: [
        {
          index: 0,
          vertexBuffer: cache.vertexBuffer,
          componentsPerAttribute: 3,
          componentDatatype: ComponentDatatype.FLOAT,
        },
      ],
      indexBuffer: cache.indexBuffer,
    });
  }
  if (!defined(cache.shaderProgram)) {
    cache.shaderProgram = ShaderProgram.fromCache({
      context,
      vertexShaderSource: VolumetricPlumeVS,
      fragmentShaderSource: VolumetricPlumeFS,
      attributeLocations: { position: 0 },
    });
  }
  if (!defined(cache.renderStateInside)) {
    cache.renderStateInside = RenderState.fromCache({
      blending: BlendingState.PRE_MULTIPLIED_ALPHA_BLEND,
      depthTest: { enabled: false },
      depthMask: false,
      cull: { enabled: true, face: CullFace.FRONT },
    });
  }
  if (!defined(cache.renderStateOutside)) {
    cache.renderStateOutside = RenderState.fromCache({
      blending: BlendingState.PRE_MULTIPLIED_ALPHA_BLEND,
      depthTest: { enabled: true },
      depthMask: false,
      cull: { enabled: true, face: CullFace.BACK },
    });
  }
}

/**
 * Updates and pushes a WebGL2 RTE draw command for `VolumetricPlumePrimitive`.
 * @private
 */
export function updateWebGLVolumetricPlume(primitive, frameState) {
  const context = frameState.context;
  const cache = getCache(primitive);
  ensureResources(context, cache);

  const modelMatrix = primitive.modelMatrix;
  const camPos = frameState.camera.positionWC;
  Matrix4.clone(modelMatrix, scratchRteMatrix);
  scratchRteMatrix[12] -= camPos.x;
  scratchRteMatrix[13] -= camPos.y;
  scratchRteMatrix[14] -= camPos.z;
  Matrix4.multiply(
    context.uniformState.viewProjection,
    scratchRteMatrix,
    scratchMvpRte,
  );

  Matrix4.inverseTransformation(modelMatrix, scratchInvModel);
  Matrix4.multiplyByPoint(scratchInvModel, camPos, scratchCamLocal);
  const half = primitive.halfExtents;
  const invX = 1.0 / Math.max(1.0, half.x * 2.0);
  const invY = 1.0 / Math.max(1.0, half.y * 2.0);
  const invZ = 1.0 / Math.max(1.0, half.z * 2.0);

  const u = cache.uniforms;
  Matrix4.clone(scratchMvpRte, u.mvpRte);
  Cartesian3.clone(half, u.boxScale);
  Cartesian4.fromElements(
    scratchCamLocal.x * invX + 0.5,
    scratchCamLocal.y * invY + 0.5,
    scratchCamLocal.z * invZ + 0.5,
    primitive.opticalDensity,
    u.cameraLocal,
  );
  const cameraInsideBox =
    Math.abs(u.cameraLocal.x - 0.5) <= 0.52 &&
    Math.abs(u.cameraLocal.y - 0.5) <= 0.52 &&
    Math.abs(u.cameraLocal.z - 0.5) <= 0.52;
  const sunDir = frameState.context.uniformState?.sunDirectionWC;
  if (sunDir) {
    Matrix4.multiplyByPointAsVector(scratchInvModel, sunDir, scratchSunLocal);
    if (Cartesian3.magnitudeSquared(scratchSunLocal) > 1e-12) {
      Cartesian3.normalize(scratchSunLocal, scratchSunLocal);
    } else {
      Cartesian3.fromElements(0.35, 0.35, 0.87, scratchSunLocal);
    }
  } else {
    Cartesian3.fromElements(0.35, 0.35, 0.87, scratchSunLocal);
  }
  Cartesian4.fromElements(
    scratchSunLocal.x,
    scratchSunLocal.y,
    scratchSunLocal.z,
    primitive.asymmetryG,
    u.sunAndPhase,
  );
  Cartesian4.fromElements(
    primitive.albedoColor.red,
    primitive.albedoColor.green,
    primitive.albedoColor.blue,
    primitive.opacity,
    u.baseColor,
  );
  Cartesian4.fromElements(
    primitive.heatEmissionScale,
    primitive._elapsedSeconds,
    0.0,
    0.0,
    u.heatAndTime,
  );

  const command = new DrawCommand({
    boundingVolume: primitive.boundingSphere,
    modelMatrix,
    vertexArray: cache.vertexArray,
    shaderProgram: cache.shaderProgram,
    renderState: cameraInsideBox
      ? cache.renderStateInside
      : cache.renderStateOutside,
    pass: Pass.TRANSLUCENT,
    owner: primitive,
    uniformMap: {
      u_mvpRte: () => u.mvpRte,
      u_boxScale: () => u.boxScale,
      u_cameraLocal: () => u.cameraLocal,
      u_sunAndPhase: () => u.sunAndPhase,
      u_baseColor: () => u.baseColor,
      u_heatAndTime: () => u.heatAndTime,
    },
  });
  frameState.commandList.push(command);
  cache.drawCalls++;
}

function safeDestroy(resource) {
  if (
    defined(resource) &&
    (typeof resource.isDestroyed !== "function" || !resource.isDestroyed())
  ) {
    resource.destroy();
  }
}

/**
 * Frees WebGL2 resources held by `VolumetricPlumePrimitive`.
 * @private
 */
export function destroyWebGLVolumetricPlumeResources(primitive) {
  const cache = primitive._webglCache;
  if (!defined(cache)) {
    return;
  }
  safeDestroy(cache.vertexArray);
  safeDestroy(cache.vertexBuffer);
  safeDestroy(cache.indexBuffer);
  safeDestroy(cache.shaderProgram);
  cache.vertexArray = undefined;
  cache.vertexBuffer = undefined;
  cache.indexBuffer = undefined;
  cache.shaderProgram = undefined;
  primitive._webglCache = undefined;
}

/**
 * Returns WebGL2 renderer diagnostics for `VolumetricPlumePrimitive`.
 * @private
 */
export function getWebGLVolumetricPlumeStatistics(primitive) {
  const cache = primitive._webglCache;
  return {
    backend: "webgl2",
    drawCalls: cache ? cache.drawCalls : 0,
    gridDimensions: primitive.gridDimensions,
  };
}

export default {
  updateWebGLVolumetricPlume,
  destroyWebGLVolumetricPlumeResources,
  getWebGLVolumetricPlumeStatistics,
};
