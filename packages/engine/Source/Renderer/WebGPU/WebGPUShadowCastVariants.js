import { defined } from "@cesium/core";
/**
 * Shadow-cast vertex layout variant registry extracted from
 * `WebGPUShadowMapRenderer.js` to keep every WebGPU module under 1,000 lines.
 *
 * @private
 * @module WebGPUShadowCastVariants
 */

const _shadowLayoutWarned = new Set();

/**
 * Built-in and caller-registered shadow cast vertex layout variants.
 * Keys match `cmd._shadowCastLayout` or inferred stride defaults.
 */
const SHADOW_CAST_VARIANTS = {
  rte24: {
    vsCode: `
@vertex fn vs(@location(0) pH: vec3<f32>, @location(1) pL: vec3<f32>) -> @builtin(position) vec4<f32> {
  let rte = (pH - u.camH) + (pL - u.camL);
  var pos = u.lightVP * vec4f(rte, 1.0);
  pos.z += u.depthBias;
  return pos;
}`,
    buffers: [
      {
        arrayStride: 24,
        attributes: [
          { shaderLocation: 0, offset: 0, format: "float32x3" },
          { shaderLocation: 1, offset: 12, format: "float32x3" },
        ],
      },
    ],
  },
  primitiveRte24: {
    vsCode: `
struct PrimitiveShadowUniforms {
  modelLinear: mat4x4<f32>,
  cameraMCHigh: vec4<f32>,
  cameraMCLow: vec4<f32>,
};
@group(0) @binding(1) var<uniform> p: PrimitiveShadowUniforms;
@vertex fn vs(@location(0) pH: vec3<f32>, @location(1) pL: vec3<f32>) -> @builtin(position) vec4<f32> {
  let rteMC = (pH - p.cameraMCHigh.xyz) + (pL - p.cameraMCLow.xyz);
  let rteWC = (p.modelLinear * vec4f(rteMC, 0.0)).xyz;
  var pos = u.lightVP * vec4f(rteWC, 1.0);
  pos.z += u.depthBias;
  return pos;
}`,
    buffers: [
      {
        arrayStride: 24,
        attributes: [
          { shaderLocation: 0, offset: 0, format: "float32x3" },
          { shaderLocation: 1, offset: 12, format: "float32x3" },
        ],
      },
    ],
    extraBindings: [
      {
        binding: 1,
        visibility: 1 /* GPUShaderStage.VERTEX */,
        buffer: { type: "uniform" },
      },
    ],
    perCommandBindingFields: ["_shadowCastPrimitiveUB"],
  },
  p12: {
    vsCode: `
@vertex fn vs(@location(0) p: vec3<f32>) -> @builtin(position) vec4<f32> {
  let rte = (p - u.camH) - u.camL;
  var pos = u.lightVP * vec4f(rte, 1.0);
  pos.z += u.depthBias;
  return pos;
}`,
    buffers: [
      {
        arrayStride: 12,
        attributes: [{ shaderLocation: 0, offset: 0, format: "float32x3" }],
      },
    ],
  },
  modelP12: {
    vsCode: `
struct ModelShadowUniforms {
  modelLinear: mat4x4<f32>,
  cameraMCHigh: vec4<f32>,
  cameraMCLow: vec4<f32>,
};
@group(0) @binding(1) var<uniform> m: ModelShadowUniforms;
@vertex fn vs(@location(0) p: vec3<f32>) -> @builtin(position) vec4<f32> {
  let rteMC = (-m.cameraMCHigh.xyz) + (p - m.cameraMCLow.xyz);
  let rteWC = (m.modelLinear * vec4f(rteMC, 0.0)).xyz;
  var pos = u.lightVP * vec4f(rteWC, 1.0);
  pos.z += u.depthBias;
  return pos;
}`,
    buffers: [
      {
        arrayStride: 12,
        attributes: [{ shaderLocation: 0, offset: 0, format: "float32x3" }],
      },
    ],
    extraBindings: [
      {
        binding: 1,
        visibility: 1 /* GPUShaderStage.VERTEX */,
        buffer: { type: "uniform" },
      },
    ],
    perCommandBindingFields: ["_shadowCastModelUB"],
  },
  modelSkinned: {
    vsCode: `
struct ModelShadowUniforms {
  modelLinear: mat4x4<f32>,
  cameraMCHigh: vec4<f32>,
  cameraMCLow: vec4<f32>,
};
@group(0) @binding(1) var<uniform> m: ModelShadowUniforms;
@group(0) @binding(2) var<storage, read> jointMatrices: array<mat4x4<f32>>;

@vertex fn vs(
  @location(0) p: vec3<f32>,
  @location(1) joints0: vec4<u32>,
  @location(2) weights0: vec4<f32>,
) -> @builtin(position) vec4<f32> {
  let skinMatrix = weights0.x * jointMatrices[joints0.x]
                 + weights0.y * jointMatrices[joints0.y]
                 + weights0.z * jointMatrices[joints0.z]
                 + weights0.w * jointMatrices[joints0.w];
  let skinnedPos = (skinMatrix * vec4f(p, 1.0)).xyz;
  let rteMC = (-m.cameraMCHigh.xyz)
            + (skinnedPos - m.cameraMCLow.xyz);
  let rteWC = (m.modelLinear * vec4f(rteMC, 0.0)).xyz;
  var pos = u.lightVP * vec4f(rteWC, 1.0);
  pos.z += u.depthBias;
  return pos;
}`,
    buffers: [
      {
        arrayStride: 12,
        stepMode: "vertex",
        attributes: [{ shaderLocation: 0, offset: 0, format: "float32x3" }],
      },
      {
        arrayStride: 16,
        stepMode: "vertex",
        attributes: [{ shaderLocation: 1, offset: 0, format: "uint32x4" }],
      },
      {
        arrayStride: 16,
        stepMode: "vertex",
        attributes: [{ shaderLocation: 2, offset: 0, format: "float32x4" }],
      },
    ],
    vertexBufferSourceSlots: [0, 5, 6],
    extraBindings: [
      {
        binding: 1,
        visibility: 1 /* GPUShaderStage.VERTEX */,
        buffer: { type: "uniform" },
      },
      {
        binding: 2,
        visibility: 1 /* GPUShaderStage.VERTEX */,
        buffer: { type: "read-only-storage" },
      },
    ],
    perCommandBindingFields: [
      "_shadowCastModelUB",
      "_shadowCastJointMatricesSB",
    ],
  },
  modelInstancedSB: {
    vsCode: `
struct ModelShadowUniforms {
  modelLinear: mat4x4<f32>,
  cameraMCHigh: vec4<f32>,
  cameraMCLow: vec4<f32>,
};
struct InstanceTransform {
  linear: mat4x4<f32>,
  translationHigh: vec4<f32>,
  translationLow: vec4<f32>,
};
@group(0) @binding(1) var<uniform> m: ModelShadowUniforms;
@group(0) @binding(2) var<storage, read> instanceMatrices: array<InstanceTransform>;

@vertex fn vs(
  @location(0) p: vec3<f32>,
  @builtin(instance_index) iidx: u32,
) -> @builtin(position) vec4<f32> {
  let inst = instanceMatrices[iidx];
  let linear3 = mat3x3<f32>(inst.linear[0].xyz, inst.linear[1].xyz, inst.linear[2].xyz);
  let rteMC = (inst.translationHigh.xyz - m.cameraMCHigh.xyz)
            + (inst.translationLow.xyz - m.cameraMCLow.xyz)
            + linear3 * p;
  let rteWC = (m.modelLinear * vec4f(rteMC, 0.0)).xyz;
  var pos = u.lightVP * vec4f(rteWC, 1.0);
  pos.z += u.depthBias;
  return pos;
}`,
    buffers: [
      {
        arrayStride: 12,
        stepMode: "vertex",
        attributes: [{ shaderLocation: 0, offset: 0, format: "float32x3" }],
      },
    ],
    extraBindings: [
      {
        binding: 1,
        visibility: 1 /* GPUShaderStage.VERTEX */,
        buffer: { type: "uniform" },
      },
      {
        binding: 2,
        visibility: 1 /* GPUShaderStage.VERTEX */,
        buffer: { type: "read-only-storage" },
      },
    ],
    perCommandBindingFields: ["_shadowCastModelUB", "_shadowCastInstancingSB"],
  },
  modelInstanced: {
    vsCode: `
@vertex fn vs(
  @location(0) p: vec3<f32>,
  @location(1) col0: vec4<f32>,
  @location(2) col1: vec4<f32>,
  @location(3) col2: vec4<f32>,
  @location(4) col3: vec4<f32>,
) -> @builtin(position) vec4<f32> {
  let modelMatrix = mat4x4<f32>(col0, col1, col2, col3);
  let worldPos = (modelMatrix * vec4f(p, 1.0)).xyz;
  let rte = (worldPos - u.camH) - u.camL;
  var pos = u.lightVP * vec4f(rte, 1.0);
  pos.z += u.depthBias;
  return pos;
}`,
    buffers: [
      {
        arrayStride: 12,
        stepMode: "vertex",
        attributes: [{ shaderLocation: 0, offset: 0, format: "float32x3" }],
      },
      {
        arrayStride: 64,
        stepMode: "instance",
        attributes: [
          { shaderLocation: 1, offset: 0, format: "float32x4" },
          { shaderLocation: 2, offset: 16, format: "float32x4" },
          { shaderLocation: 3, offset: 32, format: "float32x4" },
          { shaderLocation: 4, offset: 48, format: "float32x4" },
        ],
      },
    ],
  },
  quantized12: {
    vsCode: `
struct TerrainShadowUniforms {
  scaleAndBias: mat4x4<f32>,
  centerHigh: vec3<f32>,
  _pad0: f32,
  centerLow: vec3<f32>,
  _pad1: f32,
};
@group(0) @binding(1) var<uniform> t: TerrainShadowUniforms;

struct TerrainShadowGlobals {
  exaggeration: vec2<f32>,
  sceneMode: f32,
  _pad: f32,
};
@group(0) @binding(2) var<uniform> g: TerrainShadowGlobals;

const EARTH_RADIUS: f32 = 6378137.0;

fn decompressTC(c: f32) -> vec2<f32> {
  let temp = c / 4096.0;
  let xFrac = floor(temp);
  let yFrac = c - 4096.0 * xFrac;
  return vec2<f32>(xFrac / 4095.0, yFrac / 4095.0);
}

@vertex fn vs(@location(0) compressed0: vec4<f32>) -> @builtin(position) vec4<f32> {
  let xy = decompressTC(compressed0.x);
  let zh = decompressTC(compressed0.y);
  let scaledPos = vec3f(xy.x, xy.y, zh.x);
  var tileRelPos = (t.scaleAndBias * vec4f(scaledPos, 1.0)).xyz;

  let exagg = g.exaggeration.x;
  if (exagg != 1.0 && g.sceneMode > 2.5) {
    let position3D = tileRelPos + t.centerHigh + t.centerLow;
    let ellipsoidNormal = normalize(position3D);
    let surfaceHeight = length(position3D) - EARTH_RADIUS;
    let relativeHeight = g.exaggeration.y;
    let newHeight = (surfaceHeight - relativeHeight) * exagg + relativeHeight;
    let clampedHeight = max(newHeight, -EARTH_RADIUS * 0.5);
    let offset = ellipsoidNormal * (clampedHeight - surfaceHeight);
    tileRelPos = tileRelPos + offset;
  }

  let rte = (t.centerHigh - u.camH) + (t.centerLow - u.camL) + tileRelPos;
  var pos = u.lightVP * vec4f(rte, 1.0);
  pos.z += u.depthBias;
  return pos;
}`,
    buffers: [
      {
        arrayStride: 16,
        attributes: [{ shaderLocation: 0, offset: 0, format: "float32x4" }],
      },
    ],
    extraBindings: [
      {
        binding: 1,
        visibility: 1 /* GPUShaderStage.VERTEX */,
        buffer: { type: "uniform" },
      },
      {
        binding: 2,
        visibility: 1 /* GPUShaderStage.VERTEX */,
        buffer: { type: "uniform" },
      },
    ],
    perCommandBindingFields: [
      "_shadowCastTerrainUB",
      "_shadowCastTerrainGlobalsUB",
    ],
  },
  terrainUncompressed: {
    vsCode: `
struct TerrainShadowUniforms {
  scaleAndBias: mat4x4<f32>,
  centerHigh: vec3<f32>,
  _pad0: f32,
  centerLow: vec3<f32>,
  _pad1: f32,
};
@group(0) @binding(1) var<uniform> t: TerrainShadowUniforms;

struct TerrainShadowGlobals {
  exaggeration: vec2<f32>,
  sceneMode: f32,
  _pad: f32,
};
@group(0) @binding(2) var<uniform> g: TerrainShadowGlobals;

const EARTH_RADIUS: f32 = 6378137.0;

@vertex fn vs(@location(0) position3DAndHeight: vec4<f32>) -> @builtin(position) vec4<f32> {
  var tileRelPos = position3DAndHeight.xyz;

  let exagg = g.exaggeration.x;
  if (exagg != 1.0 && g.sceneMode > 2.5) {
    let position3D = tileRelPos + t.centerHigh + t.centerLow;
    let ellipsoidNormal = normalize(position3D);
    let surfaceHeight = length(position3D) - EARTH_RADIUS;
    let relativeHeight = g.exaggeration.y;
    let newHeight = (surfaceHeight - relativeHeight) * exagg + relativeHeight;
    let clampedHeight = max(newHeight, -EARTH_RADIUS * 0.5);
    let offset = ellipsoidNormal * (clampedHeight - surfaceHeight);
    tileRelPos = tileRelPos + offset;
  }

  let rte = (t.centerHigh - u.camH) + (t.centerLow - u.camL) + tileRelPos;
  var pos = u.lightVP * vec4f(rte, 1.0);
  pos.z += u.depthBias;
  return pos;
}`,
    buffers: [
      {
        arrayStride: 24,
        attributes: [{ shaderLocation: 0, offset: 0, format: "float32x4" }],
      },
    ],
    extraBindings: [
      {
        binding: 1,
        visibility: 1 /* GPUShaderStage.VERTEX */,
        buffer: { type: "uniform" },
      },
      {
        binding: 2,
        visibility: 1 /* GPUShaderStage.VERTEX */,
        buffer: { type: "uniform" },
      },
    ],
    perCommandBindingFields: [
      "_shadowCastTerrainUB",
      "_shadowCastTerrainGlobalsUB",
    ],
  },
};

const _BUILTIN_SHADOW_CAST_VARIANT_KEYS = Object.freeze(
  Object.keys(SHADOW_CAST_VARIANTS).slice(),
);

function _inferShadowLayoutKey(cmd, vbStride) {
  if (defined(cmd._shadowCastLayout)) {
    return cmd._shadowCastLayout;
  }
  if (vbStride === 24 || !defined(vbStride)) {
    return "rte24";
  }
  if (vbStride === 12) {
    return "p12";
  }
  if (vbStride === 16) {
    return "quantized12";
  }
  if (!_shadowLayoutWarned.has(vbStride)) {
    _shadowLayoutWarned.add(vbStride);
    //>>includeStart('debug', pragmas.debug);
    console.warn(
      `[WebGPUShadowMap] No shadow cast pipeline registered for vertex stride ${vbStride}. ` +
        `Commands with this layout will be skipped. See SHADOW-LAYOUT in the migration backlog.`,
    );
    //>>includeEnd('debug');
  }
  return null;
}

function _resetShadowLayoutWarningsForSpec() {
  _shadowLayoutWarned.clear();
}

function _resetShadowCastVariantRegistryForSpec() {
  const builtin = new Set(_BUILTIN_SHADOW_CAST_VARIANT_KEYS);
  for (const key of Object.keys(SHADOW_CAST_VARIANTS)) {
    if (!builtin.has(key)) {
      delete SHADOW_CAST_VARIANTS[key];
    }
  }
}

function registerShadowCastVariant(key, variant) {
  SHADOW_CAST_VARIANTS[key] = variant;
}

function getRegisteredShadowCastVariantKeys() {
  return Object.keys(SHADOW_CAST_VARIANTS);
}

function getShadowCastVariant(key) {
  return SHADOW_CAST_VARIANTS[key];
}

export {
  SHADOW_CAST_VARIANTS,
  _inferShadowLayoutKey,
  _resetShadowLayoutWarningsForSpec,
  _resetShadowCastVariantRegistryForSpec,
  registerShadowCastVariant,
  getRegisteredShadowCastVariantKeys,
  getShadowCastVariant,
};

const WebGPUShadowCastVariants = Object.freeze({
  SHADOW_CAST_VARIANTS,
  _inferShadowLayoutKey,
  _resetShadowLayoutWarningsForSpec,
  _resetShadowCastVariantRegistryForSpec,
  registerShadowCastVariant,
  getRegisteredShadowCastVariantKeys,
  getShadowCastVariant,
});

export default WebGPUShadowCastVariants;
