import {
  Cartesian3,
  Cartesian4,
  ComponentDatatype,
  defined,
  WebGLConstants,
} from "@cesium/core";
import BlendingState from "../Scene/BlendingState.js";
import { rasterizeHtmlBillboardSurface } from "../Scene/HtmlBillboardCollection.js";
import HtmlBillboardVS from "../Shaders/HtmlBillboardVS.js";
import HtmlBillboardFS from "../Shaders/HtmlBillboardFS.js";
import Buffer from "./Buffer.js";
import BufferUsage from "./BufferUsage.js";
import DrawCommand from "./DrawCommand.js";
import Pass from "./Pass.js";
import RenderState from "./RenderState.js";
import ShaderProgram from "./ShaderProgram.js";
import Texture from "./Texture.js";
import VertexArray from "./VertexArray.js";

const QUAD_VERTS = new Float32Array([-1, -1, 1, -1, 1, 1, -1, -1, 1, 1, -1, 1]);

const scratchRelEye = new Cartesian3();

function safeDestroy(resource) {
  if (defined(resource) && typeof resource.destroy === "function") {
    if (typeof resource.isDestroyed !== "function" || !resource.isDestroyed()) {
      resource.destroy();
    }
  }
}

function getCache(collection) {
  let cache = collection._webglCache;
  if (!defined(cache)) {
    cache = collection._webglCache = {
      vertexBuffer: undefined,
      vertexArray: undefined,
      shaderProgram: undefined,
      renderState: undefined,
      slots: new Map(),
      drawCalls: 0,
    };
  }
  return cache;
}

function updateWebGLHtmlBillboardCollection(collection, frameState) {
  const context = frameState?.context;
  if (!defined(context) || !collection.show || collection.length === 0) {
    return;
  }
  const cache = getCache(collection);
  if (!defined(cache.vertexBuffer)) {
    cache.vertexBuffer = Buffer.createVertexBuffer({
      context,
      typedArray: QUAD_VERTS,
      usage: BufferUsage.STATIC_DRAW,
    });
    cache.vertexArray = new VertexArray({
      context,
      attributes: [
        {
          index: 0,
          vertexBuffer: cache.vertexBuffer,
          componentsPerAttribute: 2,
          componentDatatype: ComponentDatatype.FLOAT,
        },
      ],
    });
  }
  if (!defined(cache.shaderProgram)) {
    cache.shaderProgram = ShaderProgram.fromCache({
      context,
      vertexShaderSource: HtmlBillboardVS,
      fragmentShaderSource: HtmlBillboardFS,
      attributeLocations: { a_corner: 0 },
    });
  }
  if (!defined(cache.renderState)) {
    cache.renderState = RenderState.fromCache({
      depthTest: { enabled: true },
      depthMask: false,
      blending: BlendingState.PRE_MULTIPLIED_ALPHA_BLEND,
    });
  }

  const camWC = frameState.camera.positionWC;
  const vpW = context.drawingBufferWidth ?? 1280;
  const vpH = context.drawingBufferHeight ?? 720;

  for (const entry of collection.billboards) {
    if (!entry.show) {
      continue;
    }
    let slot = cache.slots.get(entry.id);
    if (!slot || entry._dirty) {
      const surf = rasterizeHtmlBillboardSurface(entry);
      if (slot && slot.texture) {
        safeDestroy(slot.texture);
      }
      const texture = new Texture({
        context,
        width: surf.width,
        height: surf.height,
        flipY: true,
        source: {
          width: surf.width,
          height: surf.height,
          arrayBufferView: surf.data,
        },
      });
      entry._dirty = false;
      slot = {
        texture,
        uniforms: {
          centerRelEye: new Cartesian4(0, 0, 0, 1),
          sizeAndOffset: new Cartesian4(entry.width, entry.height, 0, 0),
          viewportSize: new Cartesian4(vpW, vpH, 1, 0.1),
          opacity: 1.0,
        },
      };
      cache.slots.set(entry.id, slot);
    }
    Cartesian3.subtract(entry.position, camWC, scratchRelEye);
    slot.uniforms.centerRelEye.x = scratchRelEye.x;
    slot.uniforms.centerRelEye.y = scratchRelEye.y;
    slot.uniforms.centerRelEye.z = scratchRelEye.z;
    slot.uniforms.centerRelEye.w = entry.scale;
    slot.uniforms.sizeAndOffset.x = entry.width;
    slot.uniforms.sizeAndOffset.y = entry.height;
    slot.uniforms.sizeAndOffset.z = entry.pixelOffset.x;
    slot.uniforms.sizeAndOffset.w = entry.pixelOffset.y;
    slot.uniforms.viewportSize.x = vpW;
    slot.uniforms.viewportSize.y = vpH;

    const uniformMap = {
      u_vpRte: () => context.uniformState.viewProjectionRelativeToEye,
      u_centerRelEye: () => slot.uniforms.centerRelEye,
      u_sizeAndOffset: () => slot.uniforms.sizeAndOffset,
      u_viewportSize: () => slot.uniforms.viewportSize,
      u_cardTexture: () => slot.texture,
      u_opacity: () => slot.uniforms.opacity,
    };

    const cmd = new DrawCommand({
      primitiveType: WebGLConstants.TRIANGLES,
      shaderProgram: cache.shaderProgram,
      renderState: cache.renderState,
      vertexArray: cache.vertexArray,
      uniformMap,
      pass: Pass.TRANSLUCENT,
      boundingVolume: collection._boundingSphere,
      owner: collection,
    });
    frameState.commandList.push(cmd);
    cache.drawCalls++;
  }
}

function destroyWebGLHtmlBillboardCollectionResources(collection) {
  const cache = collection._webglCache;
  if (!defined(cache)) {
    return;
  }
  for (const slot of cache.slots.values()) {
    safeDestroy(slot.texture);
  }
  cache.slots.clear();
  safeDestroy(cache.vertexArray);
  cache.shaderProgram = cache.shaderProgram && cache.shaderProgram.destroy();
  collection._webglCache = undefined;
}

function getWebGLHtmlBillboardCollectionStatistics(collection) {
  const cache = collection._webglCache;
  return {
    activeSlots: cache ? cache.slots.size : 0,
    drawCalls: cache ? cache.drawCalls : 0,
  };
}

export {
  updateWebGLHtmlBillboardCollection,
  destroyWebGLHtmlBillboardCollectionResources,
  getWebGLHtmlBillboardCollectionStatistics,
};

export default {
  updateWebGLHtmlBillboardCollection,
  destroyWebGLHtmlBillboardCollectionResources,
  getWebGLHtmlBillboardCollectionStatistics,
};
