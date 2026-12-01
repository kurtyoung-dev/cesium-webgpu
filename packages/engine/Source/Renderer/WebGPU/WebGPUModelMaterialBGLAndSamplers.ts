/// <reference types="@webgpu/types" />
// customShader UBO + custom-texture binding numbers, shared with the codegen
// (`CustomShaderWGSLPipelineStage`) + renderer so the BGL, shader, and
// bind-group entries all agree.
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
import { ShaderDefine } from "./WebGPUShaderDefines.js";

// A per-device shader-module cache, so every `WebGPUModelPipelineCache` — one
// per `Model` — on the same `GPUDevice` shares one compiled `GPUShaderModule`
// for `ModelPBRComplete.wgsl`. The pipelines themselves stay per-cache, since
// their format, alphaMode and doubleSided keys differ; only the WGSL
// compilation is shared.
/**
 * A single KHR-extension binding entry in {@link KHR_BINDING_MANIFEST}.
 * @private
 */
export interface KhrBinding {
  binding: number;
  type: "texture" | "sampler";
  gateDefine: number;
  viewDimension?: GPUTextureViewDimension;
}

/**
 * Sampler metadata carried by a glTF texture — either a CesiumJS `Sampler`
 * instance (min/magnificationFilter) or a raw glTF sampler object
 * (min/magFilter). All fields are GL enum integers.
 * @private
 */
export interface GltfSamplerLike {
  magnificationFilter?: number;
  magFilter?: number;
  minificationFilter?: number;
  minFilter?: number;
  wrapS?: number;
  wrapT?: number;
}

/**
 * glTF `textureInfo`-like reader passed to
 * {@link WebGPUModelPipelineCache#getSamplerForReader}.
 * @private
 */
export interface TextureReaderLike {
  texture?: { _sampler?: GltfSamplerLike; sampler?: GltfSamplerLike };
  sampler?: GltfSamplerLike;
}

/**
 * Declarative manifest of the KHR-extension bindings on group 1, slots 12 to
 * 25. Each entry pairs a group-1 binding number with the `ShaderDefine` bit
 * that gates whether the binding lands in the bind-group layout, the shader
 * source and the texture-entries array.
 *
 * Today every KHR binding shares a single coarse gate
 * (`ShaderDefine.MODEL_HAS_KHR_TEXTURES`), giving two variants:
 *   - basic (materialDefines = 0): bindings 12-25 stripped, 10 sampled
 *     textures total, fits the WebGPU spec floor
 *     `maxSampledTexturesPerShaderStage = 16`.
 *   - full (materialDefines includes MODEL_HAS_KHR_TEXTURES): all 23
 *     sampled textures, requires opting up
 *     `maxSampledTexturesPerShaderStage` past the spec floor.
 *
 * The manifest is the contract: a new KHR extension adds both its bindings and
 * a new gate define, and the layout builder, the texture-entries builder, the
 * pipeline cache key and the WGSL ifdef preprocessor all consume that same gate
 * bit. That is the scalable axis — a device may opt its sampled-texture limit
 * up well past the floor, and the renderer builds whichever subset of KHR
 * extensions a primitive actually uses, capped against
 * `device.limits.maxSampledTexturesPerShaderStage`.
 *
 * Splitting the WGSL ifdefs per extension would let the renderer compute
 * `materialDefines` as the OR of only the extension bits a primitive's material
 * flags activate, so the layout builder could produce a minimal layout that
 * fits a 16-texture device even for an asset using one KHR extension. The
 * basic-or-full binary is the coarser form of that.
 *
 * Entry shape:
 *   { binding, type: "texture" | "sampler", viewDimension?, gateDefine }
 *
 * @private
 */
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

/**
 * Bitmask of all ShaderDefine bits referenced by the KHR manifest. The
 * pipeline cache uses this to mask `materialDefines` down to just the
 * model-material-relevant bits — other ShaderDefine bits (e.g.
 * `SPLIT_ENABLED`, `GEODETIC_NORMAL`) live on different shader sources
 * and don't influence model BGL/pipeline construction.
 *
 * Computed at module load by OR-ing every `gateDefine` in the manifest;
 * future KHR additions automatically extend the mask without touching
 * any consumer.
 *
 * @private
 */
export const MATERIAL_DEFINE_MASK = (() => {
  let m = 0;
  for (let i = 0; i < KHR_BINDING_MANIFEST.length; i++) {
    m |= KHR_BINDING_MANIFEST[i].gateDefine;
  }
  // MODEL_HAS_TEXCOORD_1 also discriminates pipelines, because it changes the
  // vertex buffer layout from 8 slots to 9. It is not a KHR-binding flag, but
  // it participates in the cache key the same way.
  m |= ShaderDefine.MODEL_HAS_TEXCOORD_1;
  // The same treatment for MODEL_HAS_FEATURE_ID_0: slot 8 present or absent is
  // a distinct vertex buffer layout and needs its own pipeline variant.
  m |= ShaderDefine.MODEL_HAS_FEATURE_ID_0;
  // MODEL_HAS_METADATA adds vertex slot 9, the property-attribute value, and
  // forks the shader module with `struct Metadata`, its initializer and the
  // metadataValue varying behind the ifdef. A distinct vertex layout and a
  // distinct module means its own pipeline and shader-module variant, as
  // MODEL_HAS_FEATURE_ID_0 gets. A model without metadata never sets the bit,
  // so its key is unaffected.
  m |= ShaderDefine.MODEL_HAS_METADATA;
  // MODEL_HAS_PROPERTY_TEXTURES adds the property-texture binding block from
  // slot 39 to the material layout and pipeline layout, and the generated
  // chunk's binding and sampling code. That is a new material layout variant,
  // with more sampled textures, plus a distinct module, so it participates in
  // the key as MODEL_HAS_KHR_TEXTURES does. A model without property textures
  // never sets the bit.
  m |= ShaderDefine.MODEL_HAS_PROPERTY_TEXTURES;
  // MODEL_HAS_PROPERTY_TABLES adds the property-table binding block at slots 44
  // and 45 to the material layout and pipeline layout, and the generated
  // chunk's textureLoad code. Again a new material layout variant and a
  // distinct module, so it participates in the key like
  // MODEL_HAS_PROPERTY_TEXTURES, and a model without property tables never sets
  // the bit.
  m |= ShaderDefine.MODEL_HAS_PROPERTY_TABLES;
  // MODEL_HAS_WGSL_CUSTOM_SHADER (+ the optional vertex sibling) adds the
  // customShader UBO (binding 50) + custom texture (texture, sampler) pairs
  // (51+) to the material BGL + pipeline layout AND the generated chunk's
  // uniform/texture declarations + inlined user body. A new materialBGL
  // variant + a distinct module, so it participates in the key like
  // MODEL_HAS_PROPERTY_TEXTURES. For non-customShader (and GLSL-only) models the
  // bits are never set → key unchanged.
  m |= ShaderDefine.MODEL_HAS_WGSL_CUSTOM_SHADER;
  m |= ShaderDefine.MODEL_HAS_WGSL_CUSTOM_VERTEX;
  return m;
})();

// Boot assertion. `computeKey` packs the masked material defines as `md << 3`
// inside a Uint32-normalized key, so a masked bit at index 29 or above shifts
// past bit 32 and is truncated by JavaScript's 32-bit shift. That silently
// aliases the variant carrying the bit with the variant lacking it: the wrong
// pipeline is served and nothing reports an error. This fails at module load,
// before any pipeline can be keyed.
//
// If it fires, route the new axis through sticky per-primitive state, a key
// suffix such as `:m34`, or the hi-word registry, rather than through
// MATERIAL_DEFINE_MASK. It carries no debug pragma on purpose: silent pipeline
// aliasing is broken output, so the check must survive into production.
if ((MATERIAL_DEFINE_MASK & ~0x1fffffff) !== 0) {
  throw new Error(
    `WebGPUModelPipelineCache: MATERIAL_DEFINE_MASK 0x${(MATERIAL_DEFINE_MASK >>> 0).toString(16)} ` +
      `includes a define bit >= 29, which overflows computeKey's 'md << 3' ` +
      `packing and silently aliases pipeline variants. Key the new axis ` +
      `outside MATERIAL_DEFINE_MASK (sticky state / key suffix / hi word).`,
  );
}

/**
 * Computes a cache key from pipeline configuration.
 *
 * Bit layout:
 *   bits 0-1   : alphaMode (0=OPAQUE, 1=MASK, 2=BLEND)
 *   bit  2     : doubleSided
 *   bits 3+    : materialDefines bitmask (shifted left 3). Currently
 *                only `ShaderDefine.MODEL_HAS_KHR_TEXTURES` (1<<9) is
 *                consumed, but the cache scales to any future
 *                model-material define bit added to the manifest, up to
 *                bit 28. Bit 29 or above would shift past the Uint32 and
 *                alias; the boot assertion above guards that.
 *
 * @param {number} alphaMode - 0=OPAQUE, 1=MASK, 2=BLEND
 * @param {boolean} doubleSided - true = no backface culling
 * @param {number} materialDefines - bitmask of model-material ShaderDefine bits
 * @returns {number}
 * @private
 */
export function computeKey(
  alphaMode: number,
  doubleSided: boolean,
  materialDefines: number,
): number {
  const md = (materialDefines >>> 0) & MATERIAL_DEFINE_MASK;
  return (alphaMode | (doubleSided ? 4 : 0) | (md << 3)) >>> 0;
}

/**
 * Folds the primitive topology axis into a pipeline cache key.
 *
 * Delegates to the single home in `WebGPUModelTopology`, so this file cannot
 * drift from the shadow path's copy of the same axis. It exists as a local
 * alias only because the short name reads better at its many call sites.
 *
 * Triangle-list returns the key unchanged, so a triangle pipeline keeps a
 * byte-identical cache key. Strips additionally carry their `stripIndexFormat`:
 * a uint16 and a uint32 `triangle-strip` are different pipelines and must not
 * share an entry.
 *
 * @param {number|string} key base cache key
 * @param {ModelTopologyRealization} topology realized topology axis
 * @returns {number|string}
 * @private
 */
export function topologyVariantKey(
  key: number | string,
  topology: ModelTopologyRealization,
): number | string {
  return buildModelTopologyVariantKey(key, topology);
}

/**
 * Builds the group-1 (material + textures + feature) BGL for a given
 * variant mask. Iterates the KHR_BINDING_MANIFEST and includes only
 * entries whose `gateDefine` is set in `materialDefines`. The fixed
 * non-KHR portion (UBOs at 0-1, PBR textures+samplers at 2-11,
 * featureId block at 26-32, IBL block at 33-36) is always included.
 *
 * Validates the assembled layout against the device's
 * `maxSampledTexturesPerShaderStage` limit and throws with a clear
 * diagnostic when a variant exceeds it. This is what makes the
 * BGL split scale "from spec floor (16) to the device's opted-up
 * ceiling": adding more KHR bindings (or letting more variants build)
 * is safe — the assertion fires loudly the moment a build would exceed
 * the device limit, instead of silently producing a validation error
 * at pipeline-creation time.
 *
 * @param {GPUDevice} device
 * @param {number} materialDefines - bitmask of ShaderDefine bits
 *   gating which KHR bindings to include. `0` produces the basic
 *   layout (10 sampled textures, fits the spec floor of 16).
 * @returns {GPUBindGroupLayout}
 * @private
 */
export function buildMaterialBGL(
  device: GPUDevice,
  materialDefines: number,
): GPUBindGroupLayout {
  const entries = [
    // 0: the material uniform buffer, always present. Binding 1 is deliberately
    // vacant: the light block is per (model, view) rather than per primitive,
    // so it lives at group 0 binding 1; keeping it here would force this
    // per-primitive bind group to reference a rotating ring page. The slot is
    // left vacant rather than renumbered, because the KHR, featureId and IBL
    // binding numbers are load-bearing across the layout, the WGSL and the
    // entries arrays.
    uniformBuffer(0, Stage.VERTEX_FRAGMENT),
    // 2-11: Five PBR texture + sampler pairs (always)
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

  // 12-25: KHR bindings — manifest-driven. Entries whose `gateDefine`
  // is set in `materialDefines` are included; the rest are stripped
  // and the matching shader source ifdefs strip the WGSL declarations
  // + sampling sites at preprocess time so the binding numbers stay
  // consistent across the layout, the shader, and the bind-group
  // entries[] array.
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

  // 26-32: feature ID + batch + per-feature pick (always)
  entries.push(
    texture(26, Stage.FRAGMENT), // featureId
    sampler(27, Stage.FRAGMENT),
    texture(28, Stage.FRAGMENT), // batch
    sampler(29, Stage.FRAGMENT),
    uniformBuffer(30, Stage.FRAGMENT), // featureId UBO
    texture(31, Stage.FRAGMENT), // featurePick
    sampler(32, Stage.FRAGMENT),
  );

  // 33-36: IBL cubemaps + SH UBO (always). The
  // WebGPUImageBasedLighting pipeline produces irradiance + radiance
  // cubemaps from the source environment map; SH at binding 36
  // optionally short-circuits the irradiance sample in favor of cheap
  // analytic evaluation.
  entries.push(
    texture(33, Stage.FRAGMENT, { viewDimension: "cube" }),
    texture(34, Stage.FRAGMENT, { viewDimension: "cube" }),
    sampler(35, Stage.FRAGMENT),
    uniformBuffer(36, Stage.FRAGMENT),
  );

  // 37-38: the split-sum environment BRDF integration LUT that
  // `WebGPUBrdfLutGenerator` produces, rg32float at 256x256. R is the scale and
  // G the bias for F0, indexed by (NdotV, roughness), and the fragment shader
  // applies `radiance * (F0 * scale + bias)` to match `computeSpecularIBL` in
  // ImageBasedLightingStageFS.glsl.
  //
  // rg32float is non-filterable without the optional `float32-filterable`
  // feature, so the LUT binds as `unfilterable-float` with a non-filtering
  // sampler; nearest sampling of a smooth 256x256 table is visually
  // indistinguishable.
  entries.push(
    texture(37, Stage.FRAGMENT, { sampleType: "unfilterable-float" }),
    sampler(38, Stage.FRAGMENT, "non-filtering"),
  );

  // 39 onward: the property-texture block, gated on
  // MODEL_HAS_PROPERTY_TEXTURES. When set it appends `MAX_PROPERTY_TEXTURES`
  // texture bindings at 39 + k plus one shared sampler binding at
  // PROPERTY_TEXTURE_SAMPLER_BINDING.
  //
  // The generated metadata chunk declares only the texture bindings it actually
  // samples, at most the cap, and the renderer binds the remaining layout
  // entries to a 1x1 placeholder: a pipeline may use a subset of its layout's
  // bindings, but the bind group must satisfy every layout entry.
  //
  // Fragment stage only, since property textures are sampled at the
  // interpolated fragment texCoord. The sampler is shared rather than one per
  // texture, which keeps the per-stage sampler count under the spec floor
  // of 16.
  if ((materialDefines & ShaderDefine.MODEL_HAS_PROPERTY_TEXTURES) !== 0) {
    for (let k = 0; k < MAX_PROPERTY_TEXTURES; k++) {
      entries.push(texture(PROPERTY_TEXTURE_BINDING_BASE + k, Stage.FRAGMENT));
    }
    entries.push(sampler(PROPERTY_TEXTURE_SAMPLER_BINDING, Stage.FRAGMENT));
  }

  // 44-45: the property-table block, gated on MODEL_HAS_PROPERTY_TABLES. One
  // sampled `texture_2d<f32>` holding the tightly-packed RGBA8 table, rows for
  // properties and columns for features, plus one placeholder sampler: the
  // shader reads through `textureLoad`, which ignores filtering, but the layout
  // binds a sampler to keep the declaration shape uniform with the
  // property-texture block.
  //
  // Fragment stage only, since the metadata debug and styling consumers read
  // the table at the per-fragment feature ID. It is independent of the
  // property-texture block: a model can carry tables without textures.
  if ((materialDefines & ShaderDefine.MODEL_HAS_PROPERTY_TABLES) !== 0) {
    entries.push(texture(PROPERTY_TABLE_BINDING, Stage.FRAGMENT));
    entries.push(sampler(PROPERTY_TABLE_SAMPLER_BINDING, Stage.FRAGMENT));
  }

  // 50+: the customShader block. Gated on MODEL_HAS_WGSL_CUSTOM_SHADER
  // (fragment) — the vertex sibling shares the same BGL (only the module
  // differs). One uniform buffer (visible to VERTEX+FRAGMENT so a vertex
  // customShader can read the same uniforms) at binding 50, then
  // `MAX_CUSTOM_TEXTURES` (texture, sampler) pairs at 51+ (fragment-stage). The
  // generated chunk declares only the textures it actually uses (≤ the cap); the
  // extra BGL entries are bound to a 1×1 placeholder by the renderer so the bind
  // group satisfies every BGL entry (a pipeline may use a subset of its layout).
  if ((materialDefines & ShaderDefine.MODEL_HAS_WGSL_CUSTOM_SHADER) !== 0) {
    entries.push(
      uniformBuffer(CUSTOM_SHADER_UBO_BINDING, Stage.VERTEX_FRAGMENT),
    );
    for (let k = 0; k < MAX_CUSTOM_TEXTURES; k++) {
      entries.push(
        texture(CUSTOM_SHADER_TEXTURE_BINDING_BASE + k, Stage.FRAGMENT),
      );
    }
    // ONE shared sampler for every custom texture (keeps the per-stage sampler
    // count under the spec floor of 16).
    entries.push(sampler(CUSTOM_SHADER_SAMPLER_BINDING, Stage.FRAGMENT));
  }

  // Capability check.
  // Count sampled textures in the assembled layout and compare against
  // the device's reported limit. Fires LOUDLY (a permanent error log
  // + thrown Error) if a build would exceed — that's how a future
  // KHR extension addition that pushes the variant past the device
  // ceiling becomes visible immediately instead of as an opaque
  // pipeline validation error.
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

  // Bound the sampler count too. The property-texture block uses one shared
  // sampler, but the `maxSamplersPerShaderStage` limit of 16 counts samplers
  // across all bind groups — group 1 here plus the effects group 3. This local
  // check fires when this layout's samplers alone exceed the floor; the
  // device's pipeline-creation validation is the cross-group backstop.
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

/**
 * Builds the four bind group layouts shared by all Model pipelines.
 *
 * Eight logical groups are consolidated into four physical ones, so the model
 * PBR pipeline fits the WebGPU spec-mandated `maxBindGroups: 4` limit.
 *
 * The material layout is built per variant on demand; `materialBGL` here is the
 * default full-KHR variant, cached for callers that do not care about the
 * variant axis. Per-primitive variants live in `_materialBGLCache`, keyed by
 * `materialDefines`.
 *
 * Layout:
 *   Group 0 — camera and light: two dynamic-offset bindings, 0 the camera in
 *             vertex and fragment, 1 the model/view light in fragment.
 *   Group 1 — material, textures and feature IDs, per variant, 22-36 bindings
 *     0     : material uniform buffer (binding 1 is vacant)
 *     2-11  : 5 PBR texture+sampler pairs
 *     12-25 : KHR textures and sampler, gated per variant by the manifest
 *     26-32 : featureId, batch and featurePick
 *     33-36 : IBL cubemaps and the SH uniform buffer
 *   Group 2 — instance data, 7 bindings, all vertex stage
 *     0 : joint matrices storage
 *     1 : morph deltas storage
 *     2 : morph weights uniform buffer
 *     3 : instance transforms
 *     4 : previous joint matrices, for TAA velocity
 *     5 : previous morph weights, for TAA velocity
 *     6 : previous instance transforms, for TAA velocity
 *   Group 3 — effects, shared with globe and primitive
 *     Layout owned by `WebGPUEffectsBindGroup.getEffectsBindGroupLayout`.
 *
 * @param {GPUDevice} device
 * @returns {{ cameraBGL, instanceBGL }}
 */
// WebGL GL_* sampler-enum constants → GPU strings. Module-scope helpers
// so `getSamplerForReader` (method on the pipeline cache class) can use
// them without a per-call closure.
const _GL_NEAREST = 9728;
const _GL_LINEAR = 9729;
const _GL_NEAREST_MIPMAP_NEAREST = 9984;
const _GL_LINEAR_MIPMAP_NEAREST = 9985;
const _GL_NEAREST_MIPMAP_LINEAR = 9986;
const _GL_LINEAR_MIPMAP_LINEAR = 9987;
const _GL_REPEAT = 10497;
const _GL_CLAMP_TO_EDGE = 33071;
const _GL_MIRRORED_REPEAT = 33648;

export function _mapGLFilter(
  glEnum: number,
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

export function _mapGLMinFilter(glEnum: number): {
  min: GPUFilterMode;
  mip: GPUMipmapFilterMode;
} {
  // Return { min, mip } because WebGPU splits filter + mipmap filter.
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
      // glTF spec default is LINEAR_MIPMAP_LINEAR — honor it explicitly.
      return { min: "linear", mip: "linear" };
  }
}

export function _mapGLWrap(glEnum: number): GPUAddressMode {
  if (glEnum === _GL_CLAMP_TO_EDGE) {
    return "clamp-to-edge";
  }
  if (glEnum === _GL_MIRRORED_REPEAT) {
    return "mirror-repeat";
  }
  if (glEnum === _GL_REPEAT) {
    return "repeat";
  }
  return "repeat"; // glTF spec default when no match
}
