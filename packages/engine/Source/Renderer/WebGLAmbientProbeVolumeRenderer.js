import {
  Cartesian3,
  Cartesian4,
  ComponentDatatype,
  defined,
  Matrix4,
  WebGLConstants,
} from "@cesium/core";
import BlendingState from "../Scene/BlendingState.js";
import AmbientProbeVolumeVS from "../Shaders/AmbientProbeVolumeVS.js";
import AmbientProbeVolumeFS from "../Shaders/AmbientProbeVolumeFS.js";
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

function getCache(volume) {
  let cache = volume._webglCache;
  if (!defined(cache)) {
    cache = volume._webglCache = {
      vertexBuffer: undefined,
      indexBuffer: undefined,
      vertexArray: undefined,
      shaderProgram: undefined,
      renderState: undefined,
      uniforms: {
        mvpRte: new Matrix4(),
        boxScale: new Cartesian3(450, 450, 220),
        skyZenithAndWeight: new Cartesian4(0.32, 0.56, 0.92, 1.0),
        skyHorizonAndIntensity: new Cartesian4(0.66, 0.78, 0.94, 0.9),
        groundAlbedoAndOcc: new Cartesian4(0.24, 0.22, 0.19, 0.55),
        sunColorAndElev: new Cartesian4(1.0, 0.94, 0.84, 0.5),
        cameraLocal: new Cartesian4(0.5, 0.5, 0.5, 0.0),
        sunDirLocal: new Cartesian4(0.35, 0.35, 0.87, 0.5),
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
      vertexShaderSource: AmbientProbeVolumeVS,
      fragmentShaderSource: AmbientProbeVolumeFS,
      attributeLocations: { position: 0 },
    });
  }
  if (!defined(cache.renderState)) {
    cache.renderState = RenderState.fromCache({
      blending: BlendingState.PRE_MULTIPLIED_ALPHA_BLEND,
      depthTest: { enabled: true },
      depthMask: false,
      cull: { enabled: false },
    });
  }
}

/**
 * Updates and pushes a WebGL2 RTE draw command for `AmbientProbeVolume`.
 * @private
 */
export function updateWebGLAmbientProbeVolume(volume, frameState) {
  const context = frameState.context;
  const cache = getCache(volume);
  ensureResources(context, cache);

  const modelMatrix = volume.modelMatrix;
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

  const u = cache.uniforms;
  Matrix4.clone(scratchMvpRte, u.mvpRte);
  Cartesian3.clone(volume.halfExtents, u.boxScale);
  Cartesian4.fromElements(
    volume.skyZenithColor.red,
    volume.skyZenithColor.green,
    volume.skyZenithColor.blue,
    volume.skyWeight,
    u.skyZenithAndWeight,
  );
  Cartesian4.fromElements(
    volume.skyHorizonColor.red,
    volume.skyHorizonColor.green,
    volume.skyHorizonColor.blue,
    volume.intensity,
    u.skyHorizonAndIntensity,
  );
  Cartesian4.fromElements(
    volume.groundAlbedo.red,
    volume.groundAlbedo.green,
    volume.groundAlbedo.blue,
    volume.occlusionScale,
    u.groundAlbedoAndOcc,
  );
  Matrix4.inverseTransformation(modelMatrix, scratchInvModel);
  Matrix4.multiplyByPoint(scratchInvModel, camPos, scratchCamLocal);
  const half = volume.halfExtents;
  const invX = 1.0 / Math.max(1.0, half.x * 2.0);
  const invY = 1.0 / Math.max(1.0, half.y * 2.0);
  const invZ = 1.0 / Math.max(1.0, half.z * 2.0);
  const sunWC = context.uniformState?.sunDirectionWC;
  if (sunWC) {
    Matrix4.multiplyByPointAsVector(scratchInvModel, sunWC, scratchSunLocal);
    if (Cartesian3.magnitudeSquared(scratchSunLocal) > 1e-12) {
      Cartesian3.normalize(scratchSunLocal, scratchSunLocal);
    } else {
      Cartesian3.fromElements(0.35, 0.35, 0.87, scratchSunLocal);
    }
  } else {
    Cartesian3.fromElements(0.35, 0.35, 0.87, scratchSunLocal);
  }
  const sunElev = volume.computeSunElevationSin(frameState);
  Cartesian4.fromElements(1.0, 0.93, 0.82, sunElev, u.sunColorAndElev);
  Cartesian4.fromElements(
    scratchCamLocal.x * invX + 0.5,
    scratchCamLocal.y * invY + 0.5,
    scratchCamLocal.z * invZ + 0.5,
    0.0,
    u.cameraLocal,
  );
  Cartesian4.fromElements(
    scratchSunLocal.x,
    scratchSunLocal.y,
    scratchSunLocal.z,
    sunElev,
    u.sunDirLocal,
  );

  const command = new DrawCommand({
    boundingVolume: volume.boundingSphere,
    modelMatrix,
    vertexArray: cache.vertexArray,
    shaderProgram: cache.shaderProgram,
    renderState: cache.renderState,
    pass: Pass.TRANSLUCENT,
    owner: volume,
    uniformMap: {
      u_mvpRte: () => u.mvpRte,
      u_boxScale: () => u.boxScale,
      u_skyZenithAndWeight: () => u.skyZenithAndWeight,
      u_skyHorizonAndIntensity: () => u.skyHorizonAndIntensity,
      u_groundAlbedoAndOcc: () => u.groundAlbedoAndOcc,
      u_sunColorAndElev: () => u.sunColorAndElev,
      u_cameraLocal: () => u.cameraLocal,
      u_sunDirLocal: () => u.sunDirLocal,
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
 * Frees WebGL2 resources held by `AmbientProbeVolume`.
 * @private
 */
export function destroyWebGLAmbientProbeVolumeResources(volume) {
  const cache = volume._webglCache;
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
  volume._webglCache = undefined;
}

/**
 * Returns WebGL2 diagnostics for `AmbientProbeVolume`.
 * @private
 */
export function getWebGLAmbientProbeVolumeStatistics(volume) {
  const cache = volume._webglCache;
  return {
    backend: "webgl2",
    drawCalls: cache ? cache.drawCalls : 0,
    gridSize: volume.gridSize,
  };
}

export default {
  updateWebGLAmbientProbeVolume,
  destroyWebGLAmbientProbeVolumeResources,
  getWebGLAmbientProbeVolumeStatistics,
};
