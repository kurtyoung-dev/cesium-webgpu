/// <reference types="@webgpu/types" />
import { defined } from "@cesium/core";
import {
  CUSTOM_SHADER_SAMPLER_BINDING,
  CUSTOM_SHADER_TEXTURE_BINDING_BASE,
  CUSTOM_SHADER_UBO_BINDING,
  MAX_CUSTOM_TEXTURES,
} from "../../Scene/Model/CustomShaderWGSLPipelineStage.js";
import {
  makeBindGroupLayout,
  sampler,
  Stage,
  texture,
  uniformBuffer,
} from "./WebGPUBindGroupLayoutHelpers.js";
import {
  MAX_PROPERTY_TEXTURES,
  PROPERTY_TABLE_BINDING,
  PROPERTY_TABLE_SAMPLER_BINDING,
  PROPERTY_TEXTURE_BINDING_BASE,
  PROPERTY_TEXTURE_SAMPLER_BINDING,
} from "./WebGPUModelMetadata.js";
import {
  buildModelTopologyVariantKey,
  type ModelTopologyRealization,
} from "./WebGPUModelTopology.js";
import {
  MODEL_IMAGERY_ARRAY_BINDING,
  MODEL_IMAGERY_UBO_BINDING,
} from "./WebGPUModelImageryDraping.js";
import { ShaderDefine } from "./WebGPUShaderDefines.js";

export const BGL_FLAG_IMAGERY_DRAPING = 1 << 29;

export interface KhrBinding {
  binding: number;
  type: "texture" | "sampler";
  gateDefine: number;
  viewDimension?: GPUTextureViewDimension;
}

export interface GltfSamplerLike {
  magnificationFilter?: number;
  magFilter?: number;
  minificationFilter?: number;
  minFilter?: number;
  wrapS?: number;
  wrapT?: number;
}

export interface TextureReaderLike {
  texture?: { _sampler?: GltfSamplerLike; sampler?: GltfSamplerLike };
  sampler?: GltfSamplerLike;
}

export const KHR_BINDING_MANIFEST: readonly KhrBinding[] = Object.freeze([
  { binding: 12, type: "texture", gateDefine: 1 << 9 },
  { binding: 13, type: "texture", gateDefine: 1 << 9 },
  { binding: 14, type: "texture", gateDefine: 1 << 9 },
  { binding: 15, type: "texture", gateDefine: 1 << 9 },
  { binding: 16, type: "texture", gateDefine: 1 << 9 },
  { binding: 17, type: "texture", gateDefine: 1 << 9 },
  { binding: 18, type: "texture", gateDefine: 1 << 9 },
  { binding: 19, type: "texture", gateDefine: 1 << 9 },
  { binding: 20, type: "texture", gateDefine: 1 << 9 },
  { binding: 21, type: "texture", gateDefine: 1 << 9 },
  { binding: 22, type: "texture", gateDefine: 1 << 9 },
  { binding: 23, type: "sampler", gateDefine: 1 << 9 },
  { binding: 24, type: "texture", gateDefine: 1 << 9 },
  { binding: 25, type: "texture", gateDefine: 1 << 9 },
]);

export const MATERIAL_DEFINE_MASK = (() => {
  let m = 0;
  for (let i = 0; i < KHR_BINDING_MANIFEST.length; i++) {
    m |= KHR_BINDING_MANIFEST[i].gateDefine;
  }
  m |= ShaderDefine.MODEL_HAS_TEXCOORD_1;
  m |= ShaderDefine.MODEL_HAS_FEATURE_ID_0;
  m |= ShaderDefine.MODEL_HAS_METADATA;
  m |= ShaderDefine.MODEL_HAS_PROPERTY_TEXTURES;
  m |= ShaderDefine.MODEL_HAS_PROPERTY_TABLES;
  m |= ShaderDefine.MODEL_HAS_WGSL_CUSTOM_SHADER;
  m |= ShaderDefine.MODEL_HAS_WGSL_CUSTOM_VERTEX;
  return m;
})();

if ((MATERIAL_DEFINE_MASK & ~0x1fffffff) !== 0) {
  throw new Error(
    `WebGPUModelPipelineCache: MATERIAL_DEFINE_MASK 0x${(MATERIAL_DEFINE_MASK >>> 0).toString(16)} ` +
      `includes a define bit >= 29, which overflows computeKey's 'md << 3' ` +
      `packing and silently aliases pipeline variants. Key the new axis ` +
      `outside MATERIAL_DEFINE_MASK (sticky state / key suffix / hi word).`,
  );
}

export function computeKey(
  alphaMode: number,
  doubleSided: boolean,
  materialDefines: number,
): number {
  const md = (materialDefines >>> 0) & MATERIAL_DEFINE_MASK;
  return (alphaMode | (doubleSided ? 4 : 0) | (md << 3)) >>> 0;
}

export function topologyVariantKey(
  key: number | string,
  topology: ModelTopologyRealization,
): number | string {
  return buildModelTopologyVariantKey(key, topology);
}

export function buildMaterialBGL(
  device: GPUDevice,
  materialDefines: number,
): GPUBindGroupLayout {
  const entries = [
    // 0: the material uniform buffer, always present. Binding 1 is deliberately
    // vacant: the light block is per (model, view) rather than per primitive,
    // so it lives at group 0 binding 1; keeping it here would force this
    // per-primitive bind group to reference a rotating ring page.
    uniformBuffer(0, Stage.VERTEX_FRAGMENT),
    texture(2, Stage.FRAGMENT),
    sampler(3, Stage.FRAGMENT),
    texture(4, Stage.FRAGMENT),
    sampler(5, Stage.FRAGMENT),
    texture(6, Stage.FRAGMENT),
    sampler(7, Stage.FRAGMENT),
    texture(8, Stage.FRAGMENT),
    sampler(9, Stage.FRAGMENT),
    texture(10, Stage.FRAGMENT),
    sampler(11, Stage.FRAGMENT),
  ];

  for (let i = 0; i < KHR_BINDING_MANIFEST.length; i++) {
    const m = KHR_BINDING_MANIFEST[i];
    if ((materialDefines & m.gateDefine) === 0) {
      continue;
    }
    if (m.type === "texture") {
      entries.push(
        texture(
          m.binding,
          Stage.FRAGMENT,
          m.viewDimension ? { viewDimension: m.viewDimension } : undefined,
        ),
      );
    } else if (m.type === "sampler") {
      entries.push(sampler(m.binding, Stage.FRAGMENT));
    }
  }

  entries.push(
    texture(26, Stage.FRAGMENT),
    sampler(27, Stage.FRAGMENT),
    texture(28, Stage.FRAGMENT),
    sampler(29, Stage.FRAGMENT),
    uniformBuffer(30, Stage.FRAGMENT),
    texture(31, Stage.FRAGMENT),
    sampler(32, Stage.FRAGMENT),
  );

  entries.push(
    texture(33, Stage.FRAGMENT, { viewDimension: "cube" }),
    texture(34, Stage.FRAGMENT, { viewDimension: "cube" }),
    sampler(35, Stage.FRAGMENT),
    uniformBuffer(36, Stage.FRAGMENT),
  );

  entries.push(
    texture(37, Stage.FRAGMENT, { sampleType: "unfilterable-float" }),
    sampler(38, Stage.FRAGMENT, "non-filtering"),
  );

  if ((materialDefines & ShaderDefine.MODEL_HAS_PROPERTY_TEXTURES) !== 0) {
    for (let k = 0; k < MAX_PROPERTY_TEXTURES; k++) {
      entries.push(texture(PROPERTY_TEXTURE_BINDING_BASE + k, Stage.FRAGMENT));
    }
    entries.push(sampler(PROPERTY_TEXTURE_SAMPLER_BINDING, Stage.FRAGMENT));
  }

  if ((materialDefines & ShaderDefine.MODEL_HAS_PROPERTY_TABLES) !== 0) {
    entries.push(texture(PROPERTY_TABLE_BINDING, Stage.FRAGMENT));
    entries.push(sampler(PROPERTY_TABLE_SAMPLER_BINDING, Stage.FRAGMENT));
  }

  if ((materialDefines & ShaderDefine.MODEL_HAS_WGSL_CUSTOM_SHADER) !== 0) {
    entries.push(
      uniformBuffer(CUSTOM_SHADER_UBO_BINDING, Stage.VERTEX_FRAGMENT),
    );
    for (let k = 0; k < MAX_CUSTOM_TEXTURES; k++) {
      entries.push(
        texture(CUSTOM_SHADER_TEXTURE_BINDING_BASE + k, Stage.FRAGMENT),
      );
    }
    entries.push(sampler(CUSTOM_SHADER_SAMPLER_BINDING, Stage.FRAGMENT));
  }

  if ((materialDefines & BGL_FLAG_IMAGERY_DRAPING) !== 0) {
    entries.push(uniformBuffer(MODEL_IMAGERY_UBO_BINDING, Stage.FRAGMENT));
    entries.push(
      texture(MODEL_IMAGERY_ARRAY_BINDING, Stage.FRAGMENT, {
        viewDimension: "2d-array",
        sampleType: "float",
      }),
    );
  }

  let sampledTextureCount = 0;
  for (let i = 0; i < entries.length; i++) {
    if (entries[i].texture) {
      sampledTextureCount++;
    }
  }
  const limit = device.limits?.maxSampledTexturesPerShaderStage ?? 16;
  if (sampledTextureCount > limit) {
    const variantHex = `0x${(materialDefines >>> 0).toString(16)}`;
    const msg =
      `[WebGPU:Model:BGL] materialBGL variant ${variantHex} requires ` +
      `${sampledTextureCount} sampled textures but the device only supports ` +
      `${limit}. Either drop a KHR extension from the primitive, opt the ` +
      `device up to a higher maxSampledTexturesPerShaderStage limit, or ` +
      `split the variant into a smaller subset.`;
    console.error(msg);
    throw new Error(msg);
  }

  let samplerCount = 0;
  for (let i = 0; i < entries.length; i++) {
    if (entries[i].sampler) {
      samplerCount++;
    }
  }
  const samplerLimit = device.limits?.maxSamplersPerShaderStage ?? 16;
  if (samplerCount > samplerLimit) {
    const variantHex = `0x${(materialDefines >>> 0).toString(16)}`;
    const msg =
      `[WebGPU:Model:BGL] materialBGL variant ${variantHex} requires ` +
      `${samplerCount} samplers but the device only supports ${samplerLimit}.`;
    console.error(msg);
    throw new Error(msg);
  }

  const variantHex = `0x${(materialDefines >>> 0).toString(16)}`;
  const label = `Model Material+Textures+Feature BGL [defines=${variantHex} sampled=${sampledTextureCount} samplers=${samplerCount}]`;
  return makeBindGroupLayout(device, label, entries);
}

const _GL_NEAREST = 9728;
const _GL_LINEAR = 9729;
const _GL_NEAREST_MIPMAP_NEAREST = 9984;
const _GL_LINEAR_MIPMAP_NEAREST = 9985;
const _GL_NEAREST_MIPMAP_LINEAR = 9986;
const _GL_LINEAR_MIPMAP_LINEAR = 9987;
const _GL_REPEAT = 10497;
const _GL_CLAMP_TO_EDGE = 33071;
const _GL_MIRRORED_REPEAT = 33648;

function mapGLFilter(
  glEnum: number | undefined,
  fallback: GPUFilterMode,
): GPUFilterMode {
  if (glEnum === _GL_NEAREST) {
    return "nearest";
  }
  if (glEnum === _GL_LINEAR) {
    return "linear";
  }
  return fallback;
}

function mapGLMinFilter(glEnum: number | undefined): {
  min: GPUFilterMode;
  mip: GPUMipmapFilterMode;
} {
  switch (glEnum) {
    case _GL_NEAREST:
      return { min: "nearest", mip: "nearest" };
    case _GL_LINEAR:
      return { min: "linear", mip: "nearest" };
    case _GL_NEAREST_MIPMAP_NEAREST:
      return { min: "nearest", mip: "nearest" };
    case _GL_LINEAR_MIPMAP_NEAREST:
      return { min: "linear", mip: "nearest" };
    case _GL_NEAREST_MIPMAP_LINEAR:
      return { min: "nearest", mip: "linear" };
    case _GL_LINEAR_MIPMAP_LINEAR:
    default:
      return { min: "linear", mip: "linear" };
  }
}

function mapGLWrap(glEnum: number | undefined): GPUAddressMode {
  if (glEnum === _GL_CLAMP_TO_EDGE) {
    return "clamp-to-edge";
  }
  if (glEnum === _GL_MIRRORED_REPEAT) {
    return "mirror-repeat";
  }
  if (glEnum === _GL_REPEAT) {
    return "repeat";
  }
  return "repeat";
}

export function resolveModelSamplerForReader(
  device: GPUDevice,
  defaultSampler: GPUSampler,
  samplerCache: Map<string, GPUSampler>,
  textureReader: TextureReaderLike,
): GPUSampler {
  if (!textureReader || !textureReader.texture) {
    return defaultSampler;
  }
  const glSampler =
    textureReader.texture._sampler ||
    textureReader.texture.sampler ||
    textureReader.sampler;
  if (!glSampler) {
    return defaultSampler;
  }

  const magEnum = glSampler.magnificationFilter ?? glSampler.magFilter;
  const minEnum = glSampler.minificationFilter ?? glSampler.minFilter;
  const wrapSEnum = glSampler.wrapS;
  const wrapTEnum = glSampler.wrapT;

  const magFilter = mapGLFilter(magEnum, "linear");
  const minFilterAndMip = mapGLMinFilter(minEnum);
  const addrU = mapGLWrap(wrapSEnum);
  const addrV = mapGLWrap(wrapTEnum);

  const key = `${magFilter}|${minFilterAndMip.min}|${minFilterAndMip.mip}|${addrU}|${addrV}`;
  let cached = samplerCache.get(key);
  if (cached) {
    return cached;
  }

  cached = device.createSampler({
    label: `glTF sampler ${key}`,
    magFilter,
    minFilter: minFilterAndMip.min,
    mipmapFilter: minFilterAndMip.mip,
    addressModeU: addrU,
    addressModeV: addrV,
  });
  samplerCache.set(key, cached);
  return cached;
}

export function buildModelPropertyTextureEntries(
  defaultPropertyTextureView: GPUTextureView,
  propertyTextureSampler: GPUSampler,
  realEntries?: GPUBindGroupEntry[],
): GPUBindGroupEntry[] {
  const byBinding = new Map<number, GPUBindGroupEntry>();
  if (defined(realEntries)) {
    for (let i = 0; i < realEntries.length; i++) {
      byBinding.set(realEntries[i].binding, realEntries[i]);
    }
  }
  const entries: GPUBindGroupEntry[] = [];
  for (let k = 0; k < MAX_PROPERTY_TEXTURES; k++) {
    const textureBinding = PROPERTY_TEXTURE_BINDING_BASE + k;
    entries.push(
      byBinding.get(textureBinding) ?? {
        binding: textureBinding,
        resource: defaultPropertyTextureView,
      },
    );
  }
  entries.push(
    byBinding.get(PROPERTY_TEXTURE_SAMPLER_BINDING) ?? {
      binding: PROPERTY_TEXTURE_SAMPLER_BINDING,
      resource: propertyTextureSampler,
    },
  );
  return entries;
}

export function buildModelPropertyTableEntries(
  defaultPropertyTextureView: GPUTextureView,
  propertyTextureSampler: GPUSampler,
  realEntries?: GPUBindGroupEntry[],
): GPUBindGroupEntry[] {
  const byBinding = new Map<number, GPUBindGroupEntry>();
  if (defined(realEntries)) {
    for (let i = 0; i < realEntries.length; i++) {
      byBinding.set(realEntries[i].binding, realEntries[i]);
    }
  }
  return [
    byBinding.get(PROPERTY_TABLE_BINDING) ?? {
      binding: PROPERTY_TABLE_BINDING,
      resource: defaultPropertyTextureView,
    },
    byBinding.get(PROPERTY_TABLE_SAMPLER_BINDING) ?? {
      binding: PROPERTY_TABLE_SAMPLER_BINDING,
      resource: propertyTextureSampler,
    },
  ];
}
