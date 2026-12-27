import { Cartesian3, ComponentDatatype, IndexDatatype } from "@cesium/core";
import Buffer from "../Renderer/Buffer.js";
import BufferUsage from "../Renderer/BufferUsage.js";
import DrawCommand from "../Renderer/DrawCommand.js";
import Pass from "../Renderer/Pass.js";
import RenderState from "../Renderer/RenderState.js";
import ShaderProgram from "../Renderer/ShaderProgram.js";
import ShaderSource from "../Renderer/ShaderSource.js";
import VertexArray from "../Renderer/VertexArray.js";
import BlendingState from "./BlendingState.js";
import CullFace from "./CullFace.js";

const FOLIAGE_VERTICES = new Float32Array([
  // Crossed quad A (XY width, Z up)
  -0.5, 0.0, 0.0, 0.0, 1.0, 0.25, 0.0, 0.0, 0.5, 0.0, 0.0, 0.0, 1.0, 0.25, 1.0,
  0.0, 0.5, 0.0, 1.6, 0.0, 1.0, 0.25, 1.0, 1.0, -0.5, 0.0, 1.6, 0.0, 1.0, 0.25,
  0.0, 1.0,
  // Crossed quad B (rotated 90 deg around Z)
  0.0, -0.5, 0.0, 1.0, 0.0, 0.25, 0.0, 0.0, 0.0, 0.5, 0.0, 1.0, 0.0, 0.25, 1.0,
  0.0, 0.0, 0.5, 1.6, 1.0, 0.0, 0.25, 1.0, 1.0, 0.0, -0.5, 1.6, 1.0, 0.0, 0.25,
  0.0, 1.0,
]);

const FOLIAGE_INDICES = new Uint16Array([0, 1, 2, 0, 2, 3, 4, 5, 6, 4, 6, 7]);

const VEG_GL_VS = `
in vec3 position;
in vec3 normal;
in vec2 st;
in vec3 instOffset;
in float instScale;
uniform vec3 u_enuEast;
uniform vec3 u_enuNorth;
uniform vec3 u_enuUp;
uniform vec3 u_regionOriginRTE;
out vec3 v_normal;
out vec2 v_st;
void main() {
  vec3 posRTE = u_regionOriginRTE + instOffset +
    (u_enuEast * position.x + u_enuNorth * position.y + u_enuUp * position.z) * instScale;
  v_normal = normalize(u_enuEast * normal.x + u_enuNorth * normal.y + u_enuUp * normal.z);
  v_st = st;
  mat4 viewRot = mat4(
    vec4(czm_view[0].xyz, 0.0),
    vec4(czm_view[1].xyz, 0.0),
    vec4(czm_view[2].xyz, 0.0),
    vec4(0.0, 0.0, 0.0, 1.0)
  );
  gl_Position = czm_projection * (viewRot * vec4(posRTE, 1.0));
#ifdef LOG_DEPTH
  czm_vertexLogDepth();
#endif
}
`;

const VEG_GL_FS = `
in vec3 v_normal;
in vec2 v_st;
void main() {
  float nDotL = max(dot(normalize(v_normal), normalize(czm_sunDirectionEC)), 0.0);
  float ao = clamp(0.45 + 0.55 * v_st.y, 0.2, 1.0);
  out_FragColor = vec4(vec3(0.14, 0.34, 0.10) * (0.3 + 0.8 * nDotL) * ao, 1.0);
#ifdef LOG_DEPTH
  czm_writeLogDepth();
#endif
}
`;

function buildVegetationShaderProgram(context, useLogDepth) {
  const defines = useLogDepth ? ["LOG_DEPTH"] : [];
  return ShaderProgram.fromCache({
    context,
    vertexShaderSource: new ShaderSource({
      defines,
      sources: [VEG_GL_VS],
    }),
    fragmentShaderSource: new ShaderSource({
      defines,
      sources: [VEG_GL_FS],
    }),
    attributeLocations: {
      position: 0,
      normal: 1,
      st: 2,
      instOffset: 3,
      instScale: 4,
    },
  });
}

const _glResources = new WeakMap();

/**
 * Renders `VegetationScatterCollection` in WebGL via instanced DrawCommand parity.
 * Strictly free of `Renderer/WebGPU` imports.
 *
 * @param {object} collection VegetationScatterCollection instance.
 * @param {object} frameState Active Scene FrameState.
 * @returns {boolean} True when a WebGL DrawCommand was queued.
 */
export function renderWebGLVegetationScatter(collection, frameState) {
  if (!collection?.show || !frameState?.context || !frameState?.commandList) {
    return false;
  }
  const camPos = frameState.camera?.positionWC;
  const batch = collection.buildWebGL2Fallback(
    camPos ? Math.max(50.0, Cartesian3.magnitude(camPos) - 6371000.0) : 500.0,
    24.0,
  );
  if (!batch || batch.instanceCount <= 0) {
    return false;
  }

  const context = frameState.context;
  if (!context._gl) {
    return false;
  }

  let res = _glResources.get(collection);
  if (!res || res.context !== context) {
    const vertexBuffer = Buffer.createVertexBuffer({
      context,
      typedArray: FOLIAGE_VERTICES,
      usage: BufferUsage.STATIC_DRAW,
    });
    const indexBuffer = Buffer.createIndexBuffer({
      context,
      typedArray: FOLIAGE_INDICES,
      usage: BufferUsage.STATIC_DRAW,
      indexDatatype: IndexDatatype.UNSIGNED_SHORT,
    });
    // Each deal of the trees builds a new vertex array on these two buffers.
    vertexBuffer.vertexArrayDestroyable = false;
    indexBuffer.vertexArrayDestroyable = false;
    const shaderProgramStandard = buildVegetationShaderProgram(context, false);
    const shaderProgramLogDepth = buildVegetationShaderProgram(context, true);
    const renderState = RenderState.fromCache({
      depthTest: { enabled: true },
      cull: { enabled: false, face: CullFace.BACK },
      blending: BlendingState.DISABLED,
    });
    res = {
      context,
      vertexBuffer,
      indexBuffer,
      shaderProgramStandard,
      shaderProgramLogDepth,
      renderState,
      instanceBuffer: null,
      vertexArray: null,
      lastData: null,
      enuEast: new Cartesian3(1, 0, 0),
      enuNorth: new Cartesian3(0, 1, 0),
      enuUp: new Cartesian3(0, 0, 1),
      regionOrigin: new Cartesian3(),
      regionOriginRTE: new Cartesian3(),
    };
    _glResources.set(collection, res);
  }

  if (res.lastData !== batch.instanceData) {
    const instStride = 4; // offsetXYZ + scale
    const f32 = new Float32Array(batch.instanceCount * instStride);
    const srcF32 = batch.instanceData.floatView;
    const rx =
      batch.instanceData.regionOriginHigh[0] +
      batch.instanceData.regionOriginLow[0];
    const ry =
      batch.instanceData.regionOriginHigh[1] +
      batch.instanceData.regionOriginLow[1];
    const rz =
      batch.instanceData.regionOriginHigh[2] +
      batch.instanceData.regionOriginLow[2];
    Cartesian3.fromElements(rx, ry, rz, res.regionOrigin);
    for (let i = 0; i < batch.instanceCount; i++) {
      const sOff = i * 12;
      const wx = srcF32[sOff + 0] - rx + srcF32[sOff + 3];
      const wy = srcF32[sOff + 1] - ry + srcF32[sOff + 4];
      const wz = srcF32[sOff + 2] - rz + srcF32[sOff + 5];
      f32[i * 4 + 0] = wx;
      f32[i * 4 + 1] = wy;
      f32[i * 4 + 2] = wz;
      f32[i * 4 + 3] = srcF32[sOff + 7];
    }

    res.instanceBuffer?.destroy?.();
    res.instanceBuffer = Buffer.createVertexBuffer({
      context,
      typedArray: f32,
      usage: BufferUsage.DYNAMIC_DRAW,
    });
    res.vertexArray?.destroy?.();
    res.vertexArray = new VertexArray({
      context,
      indexBuffer: res.indexBuffer,
      attributes: [
        {
          index: 0,
          vertexBuffer: res.vertexBuffer,
          componentsPerAttribute: 3,
          componentDatatype: ComponentDatatype.FLOAT,
          offsetInBytes: 0,
          strideInBytes: 32,
        },
        {
          index: 1,
          vertexBuffer: res.vertexBuffer,
          componentsPerAttribute: 3,
          componentDatatype: ComponentDatatype.FLOAT,
          offsetInBytes: 12,
          strideInBytes: 32,
        },
        {
          index: 2,
          vertexBuffer: res.vertexBuffer,
          componentsPerAttribute: 2,
          componentDatatype: ComponentDatatype.FLOAT,
          offsetInBytes: 24,
          strideInBytes: 32,
        },
        {
          index: 3,
          vertexBuffer: res.instanceBuffer,
          componentsPerAttribute: 3,
          componentDatatype: ComponentDatatype.FLOAT,
          offsetInBytes: 0,
          strideInBytes: 16,
          instanceDivisor: 1,
        },
        {
          index: 4,
          vertexBuffer: res.instanceBuffer,
          componentsPerAttribute: 1,
          componentDatatype: ComponentDatatype.FLOAT,
          offsetInBytes: 12,
          strideInBytes: 16,
          instanceDivisor: 1,
        },
      ],
    });
    res.lastData = batch.instanceData;
  }

  const enu = batch.instanceData.enuFrame;
  Cartesian3.fromElements(enu.east[0], enu.east[1], enu.east[2], res.enuEast);
  Cartesian3.fromElements(
    enu.north[0],
    enu.north[1],
    enu.north[2],
    res.enuNorth,
  );
  Cartesian3.fromElements(enu.up[0], enu.up[1], enu.up[2], res.enuUp);
  const activeProgram =
    frameState.useLogDepth === true
      ? res.shaderProgramLogDepth
      : res.shaderProgramStandard;
  const cmd = new DrawCommand({
    vertexArray: res.vertexArray,
    shaderProgram: activeProgram,
    renderState: res.renderState,
    pass: Pass.OPAQUE,
    instanceCount: batch.instanceCount,
    uniformMap: {
      u_regionOriginRTE: () => {
        const cPos = frameState.camera?.positionWC;
        if (cPos) {
          Cartesian3.subtract(res.regionOrigin, cPos, res.regionOriginRTE);
        } else {
          Cartesian3.clone(res.regionOrigin, res.regionOriginRTE);
        }
        return res.regionOriginRTE;
      },
      u_enuEast: () => res.enuEast,
      u_enuNorth: () => res.enuNorth,
      u_enuUp: () => res.enuUp,
    },
    owner: collection,
  });
  frameState.commandList.push(cmd);
  return true;
}

const WebGLVegetationScatterRenderer = {
  render: renderWebGLVegetationScatter,
};

export default WebGLVegetationScatterRenderer;
