/// <reference types="@webgpu/types" />
import { defined } from "@cesium/core";
import type WebGPUBuffer from "./WebGPUBuffer.js";
import { preprocess } from "./WebGPUShaderPreprocessor.js";
import {
  ShaderDefineExt,
  type ShaderDefineLoMask,
} from "./WebGPUShaderDefines.js";
import {
  MERGED_MATERIAL_SLOT_SILHOUETTE,
  MERGED_MATERIAL_SLOT_TRANSLUCENT,
  type GPUBufferOrNull,
  type MergedMaterialBindGroupCache,
  type ModelLike,
  type ModelWebGPUCache,
  type PipelineCacheLike,
  type PrimitiveRenderData,
  type ResolvedModelIBL,
  type ResolvedModelIBLSource,
} from "./WebGPUModelTypes.js";

/**
 * Builds the merged group 1 bind group. Per-frame allocation; cheap because the
 * entry objects are small and the underlying GPU resources are reused.
 *
 * The layout is per-variant. The caller passes the primitive's
 * `materialDefines` mask, and this function fetches (or builds, on first use)
 * the matching `GPUBindGroupLayout` via
 * `pipelineCache.getOrCreateMaterialBGL(materialDefines)`. The `textureEntries`
 * array must already be filtered to match the layout;
 * `getModelTextureEntries` honors the same mask.
 *
 * @private
 */
export function buildMergedMaterialBindGroup(
  device: GPUDevice,
  pipelineCache: PipelineCacheLike,
  materialBuffer: WebGPUBuffer | null,
  textureEntries: GPUBindGroupEntry[] | null | undefined,
  featureIdEntries: GPUBindGroupEntry[] | null | undefined,
  iblEntries: GPUBindGroupEntry[] | null | undefined,
  materialDefines: number,
  frameState: CesiumFrameState,
  imageryEntries?: GPUBindGroupEntry[] | null,
) {
  return device.createBindGroup({
    // Label group 1 so the settled-frame bind-group probe, and the
    // API-instrumentation lane, can attribute merged-material creates by
    // label, exactly like the group-2 instance cache.
    label: "Model merged material bind group",
    layout: pipelineCache.getOrCreateMaterialBGL(materialDefines | 0),
    entries: [
      // Binding 1 (light) does not belong to this group: it is a per
      // (model, view) block bound from the group-0 arena. Every resource left
      // here is per-primitive, which is what keeps this bind group's identity
      // stable across frames and its cache at a 100% hit rate.
      { binding: 0, resource: { buffer: materialBuffer.buffer } },
      ...textureEntries,
      ...(featureIdEntries ?? pipelineCache.defaultFeatureIdEntries()),
      ...(iblEntries ?? defaultIBLEntries(pipelineCache, frameState)),
      ...(imageryEntries ?? []),
    ],
  });
}

/**
 * Placeholder IBL bind-group entries (33-36).
 * Used when a model has no `imageBasedLighting` configured or its
 * source environment cubemap hasn't generated yet. The defaults
 * produce mid-grey ambient sampling so the FS doesn't have to gate
 * the cubemap sample on an explicit "iblEnabled" flag.
 * @private
 */
export function defaultIBLEntries(
  pipelineCache: PipelineCacheLike,
  frameState: CesiumFrameState,
): GPUBindGroupEntry[] {
  return [
    { binding: 33, resource: pipelineCache.defaultIBLCubemapView },
    { binding: 34, resource: pipelineCache.defaultIBLCubemapView },
    { binding: 35, resource: pipelineCache.defaultIBLSampler },
    { binding: 36, resource: { buffer: pipelineCache.defaultSHBuffer } },
    ...brdfLutEntries(pipelineCache, frameState),
  ];
}

/**
 * Bindings 37/38 (split-sum
 * environment BRDF integration LUT + non-filtering sampler). The LUT is
 * device-global (generated once by `BrdfLutGenerator`); the WebGPU
 * generator stores its view + sampler on `_colorTexture` (see
 * WebGPUBrdfLutGenerator.update). Falls back to the pipeline cache's 1×1
 * (scale=1, bias=0) placeholder until the real table is generated, which
 * collapses the split-sum term to `radiance * F0`.
 * @private
 */
export function brdfLutEntries(
  pipelineCache: PipelineCacheLike,
  frameState: CesiumFrameState,
): GPUBindGroupEntry[] {
  const lutTex = (
    frameState?.brdfLutGenerator as
      | { _colorTexture?: { _webgpuTextureView?: GPUTextureView | null } }
      | undefined
  )?._colorTexture;
  const lutView = lutTex?._webgpuTextureView;
  return [
    {
      binding: 37,
      resource: defined(lutView) ? lutView : pipelineCache.defaultBrdfLutView,
    },
    { binding: 38, resource: pipelineCache.defaultBrdfLutSampler },
  ];
}

/**
 * Resolves which IBL sources a model uses, applying the same
 * explicit-over-environment precedence WebGL's
 * `ImageBasedLightingPipelineStage` applies to the same two sources.
 *
 * This is the one place spherical harmonics are decided. The buffer bound at
 * binding 36 and the `iblHasSH` float packed into the model light uniforms
 * both read this result, so they cannot come to describe different buffers.
 * Re-deriving either from a raw `imageBasedLighting` field reintroduces that
 * split, and because the shader gates on the buffer rather than the flag, the
 * split is silent.
 *
 * The early return forces `hasActiveSH` false for a source set the caller will
 * replace with placeholders: a placeholder SH buffer is inactive whatever the
 * sources chose. A caller that substitutes placeholders has to keep its own
 * test in step with that exit.
 *
 * Pure over `model` — `packLightUniforms` and {@link resolveModelIBL} run in no
 * fixed order relative to one another, so neither may cache on behalf of the
 * other.
 * @private
 */
export function resolveModelIBLSource(
  model: ModelLike,
): ResolvedModelIBLSource {
  const ibl = model?._imageBasedLighting;
  let specularView = ibl?._webgpuSpecularView;
  let diffuseView = ibl?._webgpuDiffuseView;
  let sampler = ibl?._webgpuSampler;
  let shBuffer = ibl?._webgpuSHBuffer;

  // Source precedence, mirroring WebGL's ImageBasedLightingPipelineStage:
  //   specular = explicit specularEnvironmentMaps if configured,
  //              else environmentMapManager.radianceCubeMap,
  //              else the (black) default.
  //   diffuse  = explicit SH if the user supplied coefficients,
  //              else environmentMapManager irradiance / SH,
  //              else the (low-gray) default.
  //
  // Presence of `_webgpuSpecularView` / `_webgpuDiffuseView` is not a usable
  // test for "an explicit source is configured".
  // `WebGPUImageBasedLighting.update` always resolves those to its 1x1 black
  // specular and 30/255 gray diffuse placeholders when no explicit
  // `specularEnvironmentMaps` is configured, so keying on definedness would
  // let the placeholder shadow the env-manager's real atmosphere-derived IBL,
  // leaving at-rest models with a flat gray ambient and no sky reflection.
  // The placeholder must therefore count as "no explicit source", so that the
  // env-manager wins exactly as it does on WebGL.
  const hasExplicitSpecular =
    defined(ibl?._specularEnvironmentCubeMap) &&
    (ibl._webgpuMaxMipLevel ?? 0) > 0;
  const hasExplicitDiffuse = ibl?._webgpuHasSH === true;
  let hasActiveSH = hasExplicitDiffuse && defined(shBuffer);

  const envManager = model?.environmentMapManager;
  if (defined(envManager)) {
    if (!hasExplicitDiffuse && defined(envManager._webgpuIBLDiffuseView)) {
      diffuseView = envManager._webgpuIBLDiffuseView;
      // Prefer the env-manager's atmosphere-derived SH-L2 coefficients,
      // matching WebGL's czm_sphericalHarmonics diffuse-IBL path. The SH
      // buffer's own `control.w` gate makes the shader evaluate SH instead
      // of sampling the irradiance cubemap, which over-brightens the diffuse
      // by roughly 20-30%, worst in blue. The irradiance cubemap above stays
      // bound as the fallback for frames before the SH projection has run.
      if (defined(envManager._webgpuSHBuffer)) {
        shBuffer = envManager._webgpuSHBuffer;
        hasActiveSH = true;
      } else {
        // No SH yet -- clear any default SH so the shader samples the
        // irradiance cubemap (control.w stays 0 with the default buffer).
        shBuffer = undefined;
        hasActiveSH = false;
      }
    }
    if (!hasExplicitSpecular && defined(envManager._webgpuIBLSpecularView)) {
      specularView = envManager._webgpuIBLSpecularView;
    }
    if (defined(envManager._webgpuIBLSampler)) {
      sampler = envManager._webgpuIBLSampler;
    }
  }

  if (!defined(specularView) || !defined(diffuseView) || !defined(sampler)) {
    return {
      diffuseView,
      specularView,
      sampler,
      shBuffer,
      hasActiveSH: false,
    };
  }

  return {
    diffuseView,
    specularView,
    sampler,
    shBuffer,
    hasActiveSH,
  };
}

/**
 * Resolves the per-model IBL identities from the model's `imageBasedLighting`
 * cache and environment-map manager, falling back to the pipeline cache's
 * neutral placeholders when the prefilter has not run yet.
 * `WebGPUImageBasedLighting.update` populates `_webgpuSpecularView`,
 * `_webgpuDiffuseView`, `_webgpuSampler`, `_webgpuSHBuffer` on the model's IBL
 * instance once the radiance and irradiance prefilter has generated mips.
 *
 * Returning the resolved identities rather than a freshly built entries array
 * is what lets the memoizing wrapper compare them and keep the entries-array
 * identity stable. The neutral-placeholder path returns the same bindings
 * `defaultIBLEntries` produces (bindings 33/34 both point at
 * `defaultIBLCubemapView`).
 * @private
 */
export function resolveModelIBL(
  model: ModelLike,
  pipelineCache: PipelineCacheLike,
  frameState: CesiumFrameState,
): ResolvedModelIBL {
  // Binding 37 is the split-sum environment BRDF LUT. It flips exactly once,
  // from the 1x1 placeholder to the generated table, so any memo keyed on the
  // IBL identities has to include it or that upgrade is never observed.
  const lutTex = (
    frameState?.brdfLutGenerator as
      | { _colorTexture?: { _webgpuTextureView?: GPUTextureView | null } }
      | undefined
  )?._colorTexture;
  const lutView = lutTex?._webgpuTextureView;
  const brdfLutView = defined(lutView)
    ? lutView
    : pipelineCache.defaultBrdfLutView;

  const source = resolveModelIBLSource(model);
  const { diffuseView, specularView, sampler, shBuffer } = source;

  if (!defined(specularView) || !defined(diffuseView) || !defined(sampler)) {
    // Neutral placeholder path — mid-grey ambient sampling so the FS doesn't
    // have to gate the cubemap sample on an explicit "iblEnabled" flag. Mirrors
    // `defaultIBLEntries`, where bindings 33 and 34 both point at
    // `defaultIBLCubemapView`.
    return {
      diffuseView: pipelineCache.defaultIBLCubemapView,
      specularView: pipelineCache.defaultIBLCubemapView,
      sampler: pipelineCache.defaultIBLSampler,
      shBuffer: pipelineCache.defaultSHBuffer,
      brdfLutView,
    };
  }
  // SH falls back to the cache's default (zeros plus an inactive flag) when
  // neither the explicit IBL nor the env manager publishes one. The shader
  // gates on `sh.control.w`, so the default simply makes the diffuse path use
  // the irradiance cubemap, which is the correct source when the env manager
  // is driving.
  const shResolved = defined(shBuffer)
    ? shBuffer
    : pipelineCache.defaultSHBuffer;
  return {
    diffuseView,
    specularView,
    sampler,
    shBuffer: shResolved,
    brdfLutView,
  };
}

/**
 * Builds the group-1 IBL bind-group entries (bindings 33-38) from resolved
 * identities. Binding order and resources match what `defaultIBLEntries` plus
 * `brdfLutEntries` produce.
 * @private
 */
export function buildIBLEntriesFromResolved(
  resolved: ResolvedModelIBL,
  pipelineCache: PipelineCacheLike,
): GPUBindGroupEntry[] {
  return [
    { binding: 33, resource: resolved.diffuseView },
    { binding: 34, resource: resolved.specularView },
    { binding: 35, resource: resolved.sampler },
    { binding: 36, resource: { buffer: resolved.shBuffer } },
    { binding: 37, resource: resolved.brdfLutView },
    { binding: 38, resource: pipelineCache.defaultBrdfLutSampler },
  ];
}

/**
 * Memoized per-model IBL entries. Resolves the five IBL identities every frame
 * (cheap object reads) but returns the same entries array while they are
 * unchanged, so the merged-material bind-group cache can treat the array
 * reference as a single revision token. Without the memo that cache would miss
 * on a fresh array every settled frame and appear to work while still creating
 * just as many bind groups. The memo also carries the brdf-LUT and env-manager
 * view flips, so a placeholder-to-real upgrade rebuilds exactly once.
 * @private
 */
export function getOrCreateModelIBLEntries(
  cache: ModelWebGPUCache,
  model: ModelLike,
  pipelineCache: PipelineCacheLike,
  frameState: CesiumFrameState,
): GPUBindGroupEntry[] {
  const resolved = resolveModelIBL(model, pipelineCache, frameState);
  const memo = cache._iblEntriesMemo;
  if (
    defined(memo) &&
    memo.diffuseView === resolved.diffuseView &&
    memo.specularView === resolved.specularView &&
    memo.sampler === resolved.sampler &&
    memo.shBuffer === resolved.shBuffer &&
    memo.brdfLutView === resolved.brdfLutView
  ) {
    return memo.entries;
  }
  const entries = buildIBLEntriesFromResolved(resolved, pipelineCache);
  cache._iblEntriesMemo = {
    diffuseView: resolved.diffuseView,
    specularView: resolved.specularView,
    sampler: resolved.sampler,
    shBuffer: resolved.shBuffer,
    brdfLutView: resolved.brdfLutView,
    entries,
  };
  return entries;
}

/**
 * Builds the merged group 2 bind group (7 entries: current joint/morph/instance
 * data plus their previous-frame counterparts). Falls through to default
 * placeholder buffers when a primitive has no skinning, no morph targets or no
 * instancing — the shader gates on FLAG_HAS_SKINNING / FLAG_HAS_MORPH_TARGETS /
 * FLAG_HAS_INSTANCING, so placeholder contents are never sampled.
 *
 * @private
 */
export function getOrCreateMergedInstanceBindGroup(
  primCache: Pick<PrimitiveRenderData, "_mergedInstanceBindGroupCache">,
  device: GPUDevice,
  pipelineCache: PipelineCacheLike,
  jointBuffer: GPUBufferOrNull,
  morphDeltaBuffer: GPUBufferOrNull,
  morphWeightBuffer: GPUBufferOrNull,
  instanceBuffer: GPUBufferOrNull,
  prevJointBuffer: GPUBufferOrNull,
  prevMorphWeightBuffer: GPUBufferOrNull,
  prevInstanceBuffer: GPUBufferOrNull,
  clippingBuffer: GPUBufferOrNull = null,
  vectorBuffer: GPUBufferOrNull = null,
  outlineBuffer: GPUBufferOrNull = null,
) {
  const layout = pipelineCache.instanceBGL;
  const resolvedJointBuffer = jointBuffer ?? pipelineCache.defaultJointBuffer;
  const resolvedMorphDeltaBuffer =
    morphDeltaBuffer ?? pipelineCache.defaultMorphDeltaBuffer;
  const resolvedMorphWeightBuffer =
    morphWeightBuffer ?? pipelineCache.defaultMorphWeightBuffer;
  const resolvedInstanceBuffer =
    instanceBuffer ?? pipelineCache.defaultInstancingBuffer;
  const resolvedPrevJointBuffer =
    prevJointBuffer ?? jointBuffer ?? pipelineCache.defaultJointBuffer;
  const resolvedPrevMorphWeightBuffer =
    prevMorphWeightBuffer ??
    morphWeightBuffer ??
    pipelineCache.defaultMorphWeightBuffer;
  const resolvedPrevInstanceBuffer =
    prevInstanceBuffer ??
    instanceBuffer ??
    pipelineCache.defaultInstancingBuffer;
  const defaultVecBuf =
    pipelineCache.defaultVectorDataBuffer ??
    pipelineCache.defaultInstancingBuffer;
  const defaultOutBuf =
    pipelineCache.defaultOutlineBuffer ?? pipelineCache.defaultJointBuffer;
  const resolvedClippingBuffer = clippingBuffer ?? defaultVecBuf;
  const resolvedVectorBuffer = vectorBuffer ?? defaultVecBuf;
  const resolvedOutlineBuffer = outlineBuffer ?? defaultOutBuf;

  // The pipeline cache already owns the all-placeholder tuple. Most static,
  // unskinned, non-morphed models can use it directly, avoiding even the first
  // primitive-local bind-group creation.
  if (
    resolvedJointBuffer === pipelineCache.defaultJointBuffer &&
    resolvedMorphDeltaBuffer === pipelineCache.defaultMorphDeltaBuffer &&
    resolvedMorphWeightBuffer === pipelineCache.defaultMorphWeightBuffer &&
    resolvedInstanceBuffer === pipelineCache.defaultInstancingBuffer &&
    resolvedPrevJointBuffer === pipelineCache.defaultJointBuffer &&
    resolvedPrevMorphWeightBuffer === pipelineCache.defaultMorphWeightBuffer &&
    resolvedPrevInstanceBuffer === pipelineCache.defaultInstancingBuffer &&
    resolvedClippingBuffer === defaultVecBuf &&
    resolvedVectorBuffer === defaultVecBuf &&
    resolvedOutlineBuffer === defaultOutBuf
  ) {
    // Drop references to a formerly-custom tuple if skin/morph/instancing was
    // removed. GPUBindGroup has no destroy method; releasing this owner record
    // lets it and its old resource references be collected.
    primCache._mergedInstanceBindGroupCache = undefined;
    return pipelineCache.defaultInstanceBindGroup;
  }

  const cached = primCache._mergedInstanceBindGroupCache;
  if (
    defined(cached) &&
    cached.device === device &&
    cached.layout === layout &&
    cached.jointBuffer === resolvedJointBuffer &&
    cached.morphDeltaBuffer === resolvedMorphDeltaBuffer &&
    cached.morphWeightBuffer === resolvedMorphWeightBuffer &&
    cached.instanceBuffer === resolvedInstanceBuffer &&
    cached.prevJointBuffer === resolvedPrevJointBuffer &&
    cached.prevMorphWeightBuffer === resolvedPrevMorphWeightBuffer &&
    cached.prevInstanceBuffer === resolvedPrevInstanceBuffer &&
    cached.clippingBuffer === resolvedClippingBuffer &&
    cached.vectorBuffer === resolvedVectorBuffer &&
    cached.outlineBuffer === resolvedOutlineBuffer
  ) {
    return cached.bindGroup;
  }

  // Bind groups are immutable, but the buffers they reference are not. Model
  // animation, morphing, and instancing update the contents of stable buffers,
  // so rebuilding this group every frame provides no freshness benefit. Exact
  // resource identity catches every real replacement/growth/device-recovery
  // event while keeping the settled-frame path allocation-free.
  const bindGroup = device.createBindGroup({
    label: "Model merged instance bind group",
    layout,
    entries: [
      {
        binding: 0,
        resource: { buffer: resolvedJointBuffer },
      },
      {
        binding: 1,
        resource: { buffer: resolvedMorphDeltaBuffer },
      },
      {
        binding: 2,
        resource: { buffer: resolvedMorphWeightBuffer },
      },
      {
        binding: 3,
        resource: { buffer: resolvedInstanceBuffer },
      },
      {
        // Previous-frame joint matrices for TAA velocity. Falls back to
        // the identity buffer (the same default as binding 0) so
        // non-skinned primitives produce no skinning velocity
        // contribution. Skinned primitives that have not yet captured a
        // previous frame fall back to the current joint buffer, so
        // velocity is zero on the first frame of an animation rather
        // than wildly wrong from the identity.
        binding: 4,
        resource: { buffer: resolvedPrevJointBuffer },
      },
      {
        // Previous-frame morph weights uniform. Falls back to the
        // current weights when no prev mirror exists yet (the first
        // morphed frame), and to the zero-weights default when there is
        // no morph at all.
        binding: 5,
        resource: { buffer: resolvedPrevMorphWeightBuffer },
      },
      {
        // Previous-frame instance transforms. Static GPU instancing, the
        // only case currently produced, aliases the current buffer for a
        // zero velocity contribution. Animated EXT_mesh_gpu_instancing
        // assets would override it.
        binding: 6,
        resource: { buffer: resolvedPrevInstanceBuffer },
      },
      {
        binding: 7,
        resource: { buffer: resolvedClippingBuffer },
      },
      {
        binding: 8,
        resource: { buffer: resolvedVectorBuffer },
      },
      {
        binding: 9,
        resource: { buffer: resolvedOutlineBuffer },
      },
    ],
  });
  primCache._mergedInstanceBindGroupCache = {
    device,
    layout,
    jointBuffer: resolvedJointBuffer,
    morphDeltaBuffer: resolvedMorphDeltaBuffer,
    morphWeightBuffer: resolvedMorphWeightBuffer,
    instanceBuffer: resolvedInstanceBuffer,
    prevJointBuffer: resolvedPrevJointBuffer,
    prevMorphWeightBuffer: resolvedPrevMorphWeightBuffer,
    prevInstanceBuffer: resolvedPrevInstanceBuffer,
    clippingBuffer: resolvedClippingBuffer,
    vectorBuffer: resolvedVectorBuffer,
    outlineBuffer: resolvedOutlineBuffer,
    bindGroup,
  };
  return bindGroup;
}

/**
 * Per-primitive merged group-1 (material + textures + featureId + IBL)
 * bind-group cache, mirroring the group-2 instance cache. Bind groups are
 * immutable but the buffers and textures they reference are updated in place
 * every frame (material UBO writeBuffer and similar), so rebuilding this group
 * every frame provides no freshness benefit. Exact resource identity catches
 * every real replacement:
 *   - `layout`          — per-`materialDefines` variant BGL
 *   - `materialBuffer`  — primary / silhouette / translucent UB (slot-keyed)
 *   - `textureEntries`  — rebuilt only on a deferred-placeholder upgrade or a
 *                         refraction-view change, so its array identity is the
 *                         invalidation token; it must never be cloned
 *   - `featureIdEntries`— stable `primCache._featureIdEntries` array or null;
 *                         null (default entries spliced by the builder) is its
 *                         own cache state
 *   - `iblEntries`      — the memoized array from {@link getOrCreateModelIBLEntries},
 *                         one reference summarising the five IBL identities
 * A cache hit performs zero `createBindGroup` calls; any identity change costs
 * exactly one rebuild.
 *
 * The light UB is deliberately absent from this key, because it is bound from
 * the group-0 arena. Were it a ring slice in this group instead, the cache
 * would have to key on the ring page, which rotates every frame, multiplying
 * every loaded primitive's resident group-1 bind groups by the ring's page
 * count.
 * @private
 */
export function getOrCreateMergedMaterialBindGroup(
  primCache: PrimitiveRenderData,
  slot: number,
  device: GPUDevice,
  pipelineCache: PipelineCacheLike,
  materialBuffer: WebGPUBuffer | null,
  textureEntries: GPUBindGroupEntry[] | null | undefined,
  featureIdEntries: GPUBindGroupEntry[] | null | undefined,
  iblEntries: GPUBindGroupEntry[] | null | undefined,
  materialDefines: number,
  frameState: CesiumFrameState,
): GPUBindGroup {
  const layout = pipelineCache.getOrCreateMaterialBGL(materialDefines | 0);
  const imageryEntries = primCache._imageryEntries ?? null;
  let cached: MergedMaterialBindGroupCache | undefined;
  if (slot === MERGED_MATERIAL_SLOT_SILHOUETTE) {
    cached = primCache._mergedMaterialBindGroupCacheSilhouette;
  } else if (slot === MERGED_MATERIAL_SLOT_TRANSLUCENT) {
    cached = primCache._mergedMaterialBindGroupCacheTranslucent;
  } else {
    cached = primCache._mergedMaterialBindGroupCache;
  }

  if (
    defined(cached) &&
    cached.device === device &&
    cached.layout === layout &&
    cached.materialBuffer === materialBuffer &&
    cached.textureEntries === textureEntries &&
    cached.featureIdEntries === featureIdEntries &&
    cached.iblEntries === iblEntries &&
    cached.imageryEntries === imageryEntries
  ) {
    return cached.bindGroup;
  }

  const bindGroup = buildMergedMaterialBindGroup(
    device,
    pipelineCache,
    materialBuffer,
    textureEntries,
    featureIdEntries,
    iblEntries,
    materialDefines,
    frameState,
    imageryEntries,
  );
  const record: MergedMaterialBindGroupCache = {
    device,
    layout,
    materialBuffer,
    textureEntries,
    featureIdEntries,
    iblEntries,
    imageryEntries,
    bindGroup,
  };
  if (slot === MERGED_MATERIAL_SLOT_SILHOUETTE) {
    primCache._mergedMaterialBindGroupCacheSilhouette = record;
  } else if (slot === MERGED_MATERIAL_SLOT_TRANSLUCENT) {
    primCache._mergedMaterialBindGroupCacheTranslucent = record;
  } else {
    primCache._mergedMaterialBindGroupCache = record;
  }
  return bindGroup;
}

interface ComposedColorSourceShape {
  fullSource: string;
  effectiveDefines: number;
  effectiveDefinesExt: number;
  effectiveDefinesExt2: number;
  moduleKey: number | string;
  keySalt: number;
  variantHex: string;
  metadataClassHash: number;
  customShaderClassHash: number;
}

interface SceneIBLAwarePipelineCache {
  _sceneIBLActive?: boolean;
  _sceneIBLComposeWrapped?: boolean;
  _composeColorSource?: (
    materialDefines: number,
    pickLogOverride?: boolean,
    definesExt2?: number,
  ) => ComposedColorSourceShape;
  _getOrCreateShaderModule?: (
    materialDefines: number,
    pickLogOverride?: boolean,
    definesExt2?: number,
  ) => GPUShaderModule;
  _lifecycleEpoch?: number;
  _pipelines?: Map<unknown, unknown>;
  _pendingColorPipelines?: Map<unknown, unknown>;
  _depthWritePipelines?: Map<unknown, unknown>;
  _velocityPipelines?: Map<unknown, unknown>;
  _classificationPipelines?: Map<unknown, unknown>;
  _silhouetteModelPipelines?: Map<unknown, unknown>;
  _silhouetteColorPipelines?: Map<unknown, unknown>;
  _capturePipelines?: Map<unknown, unknown>;
  _shaderModule_basic?: GPUShaderModule | null;
  _shaderModule?: GPUShaderModule | null;
}

export function isModelSceneSHActive(model: ModelLike): boolean {
  return resolveModelIBLSource(model).hasActiveSH;
}

export function preprocessModelSceneIBLSource(
  wgslSource: string,
  activeSceneSH: boolean,
  definesLo: number = 0,
): string {
  const extMask = activeSceneSH
    ? (ShaderDefineExt.MODEL_SCENE_IBL as unknown as number)
    : 0;
  return preprocess(wgslSource, definesLo as ShaderDefineLoMask, 0, extMask);
}

export function syncModelSceneIBLSpecialization(
  pipelineCache: PipelineCacheLike,
  activeSceneSH: boolean,
): boolean {
  const host = pipelineCache as unknown as SceneIBLAwarePipelineCache;
  if (
    !host._sceneIBLComposeWrapped &&
    typeof host._composeColorSource === "function"
  ) {
    const baseCompose = host._composeColorSource.bind(host);
    host._composeColorSource = (
      materialDefines: number,
      pickLogOverride?: boolean,
      definesExt2?: number,
    ): ComposedColorSourceShape => {
      const composed = baseCompose(
        materialDefines,
        pickLogOverride,
        definesExt2,
      );
      if (host._sceneIBLActive === true && pickLogOverride === undefined) {
        const bit = ShaderDefineExt.MODEL_SCENE_IBL as unknown as number;
        const nextExt = (composed.effectiveDefinesExt | bit) >>> 0;
        const ext2 = composed.effectiveDefinesExt2 >>> 0;
        return {
          ...composed,
          effectiveDefinesExt: nextExt,
          moduleKey:
            ext2 === 0
              ? `${composed.effectiveDefines}#${composed.metadataClassHash}#${composed.customShaderClassHash}#${nextExt}`
              : `${composed.effectiveDefines}#${composed.metadataClassHash}#${composed.customShaderClassHash}#${nextExt}#${ext2}`,
        };
      }
      return composed;
    };
    host._sceneIBLComposeWrapped = true;
  }

  const nextActive = activeSceneSH === true;
  if (Boolean(host._sceneIBLActive) === nextActive) {
    return false;
  }
  host._sceneIBLActive = nextActive;
  if (typeof host._lifecycleEpoch === "number") {
    host._lifecycleEpoch++;
  }
  host._pipelines?.clear();
  host._pendingColorPipelines?.clear();
  host._depthWritePipelines?.clear();
  host._velocityPipelines?.clear();
  host._classificationPipelines?.clear();
  host._silhouetteModelPipelines?.clear();
  host._silhouetteColorPipelines?.clear();
  host._capturePipelines?.clear();
  if (typeof host._getOrCreateShaderModule === "function") {
    host._shaderModule_basic = null;
    host._shaderModule = null;
  }
  return true;
}
