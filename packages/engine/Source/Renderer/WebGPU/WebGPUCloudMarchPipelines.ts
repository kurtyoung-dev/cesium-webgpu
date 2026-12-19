import {
  fixedCloudQualitySource,
  reserveCloudMarchUpgrade,
} from "./WebGPUCloudScalarZeroMarch.js";
import {
  ShaderDefineExt2,
  ShaderDefineHi,
  ShaderSourceId,
} from "./WebGPUShaderDefines.js";
import { WebGPUShaderModuleCache } from "./WebGPUShaderModuleCache.js";
import type { WebGPUPipelineRequestGuard } from "./WebGPUPipelineRequestGuard.js";
import {
  cloudMarchActiveFeatures,
  type CloudMarchFeatures,
} from "./WebGPUCloudMarchFeatures.js";
import {
  cloudMarchDefines,
  cloudMarchDefinesExt,
  cloudMarchDefinesExt2,
  type CloudMarchRecipe,
} from "./WebGPUCloudMarchRecipe.js";
import {
  CLOUD_MARCH_EMIT_DEFINES_HI,
  CLOUD_MARCH_EMITTED_FORMAT,
  type CloudCache,
} from "./WebGPUCloudCacheTypes.js";
import type { PackedCloudUniformState } from "./WebGPUCloudFrameUniformPacker.js";

// Only background requests need this bridge from the local pending memo to the central monitor.
const optionalMarchRequests = new WeakMap<object, Map<string, () => void>>();

/** Requests a march variant and publishes its mask module only when ready. @private */
export function requestCloudMarchVariant(
  source: string,
  context: CesiumGraphicsContext,
  cache: CloudCache,
  format: GPUTextureFormat,
  emit: boolean,
  features: CloudMarchFeatures = cloudMarchActiveFeatures(cache),
  definesExt2 = cloudMarchDefinesExt2(cache),
  residentOnly = false,
): GPURenderPipeline | null {
  const primaryReuse = features.primaryReuseDefinesHi !== undefined;
  const definesHi = cloudMarchDefines(
    cache.uniformData,
    features,
    cache.geographicWindRequested,
    emit ? CLOUD_MARCH_EMIT_DEFINES_HI : 0,
  );
  const definesExt = cloudMarchDefinesExt(
    cache.uniformData,
    features,
    cache.geographicWindRequested,
    emit ? CLOUD_MARCH_EMIT_DEFINES_HI : 0,
    cache.realizedPreviewSourceOff,
    cache.singleDeckSpecialization,
    definesExt2,
  );
  const prepared = prepareCloudMarchVariant(
    context,
    cache,
    source,
    { format, definesHi, definesExt, definesExt2 },
    CLOUD_MARCH_EMITTED_FORMAT,
    emit,
    primaryReuse,
    residentOnly,
  );
  if (!prepared) {
    return null;
  }
  let { pipeline: ready, module } = prepared;
  let readyExt = definesExt;
  if (
    !ready &&
    !emit &&
    !primaryReuse &&
    cache.selectedMarchPipeline &&
    cache.selectedMarchFormat === format &&
    cache.selectedMarchDefinesHi === definesHi &&
    (cache.selectedMarchDefinesExt2 ?? 0) === definesExt2 &&
    cache.selectedMarchDefinesExt !== definesExt
  ) {
    // Leaving the single-deck specialization: while this ordinary recipe
    // compiles, the specialized march already drawing stands in when this
    // recipe is its ordinary form, so leaving never blanks a frame. The
    // full-quality march folds four frame decisions to constants; while the
    // frame's decisions equal them the image is the same. Nothing compiles for
    // the stand-in.
    const family = (ext: number, specialization: boolean): number =>
      cloudMarchDefinesExt(
        cache.uniformData,
        { selectedDefinesHi: definesHi, selectedDefinesExt: ext },
        cache.geographicWindRequested,
        0,
        cache.realizedPreviewSourceOff,
        specialization,
        definesExt2,
      );
    const specialized = (ext: number): boolean =>
      family(ext, true) === ext && family(ext, false) !== ext;
    const drawnExt = cache.selectedMarchDefinesExt;
    if (
      family(drawnExt, false) === family(definesExt, false) &&
      specialized(drawnExt)
    ) {
      return cache.selectedMarchPipeline;
    }
  }
  if (!ready && !emit && !primaryReuse) {
    // While the specialization compiles, the frame's ordinary counterpart (the
    // same request resolved without it) draws in its place if it is already
    // compiled, whatever march drew before. Nothing compiles for it, so a cold
    // start still waits for the one march it requested.
    const ordinaryExt = cloudMarchDefinesExt(
      cache.uniformData,
      features,
      cache.geographicWindRequested,
      0,
      cache.realizedPreviewSourceOff,
      false,
      definesExt2,
    );
    if (ordinaryExt !== definesExt) {
      const counterpart = prepareCloudMarchVariant(
        context,
        cache,
        source,
        { format, definesHi, definesExt: ordinaryExt, definesExt2 },
        CLOUD_MARCH_EMITTED_FORMAT,
        false,
        false,
        true,
      );
      if (counterpart) {
        ready = counterpart.pipeline;
        module = counterpart.module;
        readyExt = ordinaryExt;
      }
    }
  }
  // Pending recipes must not invalidate the selected mask and shadow modules.
  if (ready && !emit && !primaryReuse) {
    cache.selectedMarchFormat = format;
    cache.selectedMarchDefinesHi = definesHi;
    cache.selectedMarchDefinesExt = readyExt;
    cache.selectedMarchDefinesExt2 = definesExt2;
  }
  if (ready && !emit && !primaryReuse && cache.maskShaderModule !== module) {
    cache.maskShaderModule = module;
    cache.maskPipeline = null;
    // The shadow keeps its last pipeline until the new module's resolves; that
    // commit resets the shadow schedule.
  }
  return ready;
}

export function cloudMarchRecipeKey(recipe: CloudMarchRecipe): string {
  const definesExt = recipe.definesExt ?? 0;
  const definesExt2 = recipe.definesExt2 ?? 0;
  return `${recipe.format}:${recipe.definesHi}${definesExt ? `:ext=${definesExt}` : ""}${definesExt2 ? `:ext2=${definesExt2}` : ""}`;
}

export function requirePendingCloudMarch(cache: object, key: string): void {
  optionalMarchRequests.get(cache)?.get(key)?.();
}

/** Device-local pending and ready cloud march variants. @private */
interface CloudMarchPipelineState<Owner extends object> {
  bindGroupLayout: GPUBindGroupLayout | null;
  marchModules: WebGPUShaderModuleCache | null;
  marchPipelines: Map<string, GPURenderPipeline | null>;
  marchPipelineLayout: GPUPipelineLayout | null;
  marchPipelineLayoutClipmap?: GPUPipelineLayout | null;
  toroidalClipmap?: { readonly bindGroupLayout: GPUBindGroupLayout } | null;
  marchRequestGuard: WebGPUPipelineRequestGuard<Owner>;
  marchPipelineTimings?: Map<string, number>;
}

/**
 * Prepares a recipe without selecting it or requiring noise textures. A later
 * drawable frame selects only its own resolved recipe. With `residentOnly`, it
 * returns the recipe only when this cache already holds its compiled pipeline,
 * and otherwise creates no module, pipeline or request.
 * @private
 */
export function prepareCloudMarchVariant<
  Owner extends CloudMarchPipelineState<Owner>,
>(
  context: CesiumGraphicsContext,
  cache: Owner,
  source: string,
  recipe: CloudMarchRecipe,
  emittedFormat: GPUTextureFormat,
  emit = false,
  primaryReuse = false,
  residentOnly = false,
  fixedFragment?: {
    vertex: GPUShaderModule;
    flags: typeof CLOUD_FIXED_LOW_QUALITY_FLAGS;
    settled?: () => void;
  },
  background = false,
): { pipeline: GPURenderPipeline | null; module: GPUShaderModule } | null {
  const device = context._device;
  const pipelines = context.webgpuPipelineCache;
  if (!device || !pipelines || !cache.bindGroupLayout) {
    return null;
  }
  const { format, definesHi } = recipe;
  const definesExt = recipe.definesExt ?? 0;
  const definesExt2 = recipe.definesExt2 ?? 0;
  const ordinaryKey = `${format}:${definesHi}${definesExt ? `:ext=${definesExt}` : ""}${definesExt2 ? `:ext2=${definesExt2}` : ""}`;
  const key = fixedFragment
    ? `${ordinaryKey}:qf=${fixedFragment.flags}`
    : ordinaryKey;
  if (residentOnly && !cache.marchPipelines.get(key)) {
    return null;
  }
  //>>includeStart('debug', pragmas.debug);
  const requestStartedAt = performance.now();
  //>>includeEnd('debug');
  cache.marchModules ??= new WebGPUShaderModuleCache(device);
  // The checkerboard target already has a distinct recipe key in definesExt2.
  // Reuse the march's depth output without enabling the reconstruction passes.
  const checkerboard =
    (definesExt2 & ShaderDefineExt2.CLOUD_CHECKERBOARD_MARCH) !== 0;
  const moduleDefinesHi = checkerboard
    ? definesHi | ShaderDefineHi.CLOUD_MARCH_EMIT_RECONSTRUCTION
    : definesHi;
  const module = cache.marchModules.getOrCreate(
    ShaderSourceId.PROCEDURAL_CLOUDS,
    fixedFragment
      ? typeof fixedCloudQualitySource === "function"
        ? fixedCloudQualitySource(source, fixedFragment.flags)
        : source.replace(
            /u32\(cloud\.qualityFlags\)/g,
            `${String(fixedFragment.flags)}u`,
          )
      : source,
    0,
    `ProceduralClouds shader (definesHi=${moduleDefinesHi})${
      definesExt ? ` (definesExt=${definesExt})` : ""
    }${definesExt2 ? ` (definesExt2=${definesExt2})` : ""}`,
    fixedFragment?.flags ?? 0,
    moduleDefinesHi,
    definesExt,
    definesExt2,
  );
  let ready = cache.marchPipelines.get(key) ?? null;
  if (!cache.marchPipelines.has(key)) {
    const usesClipmapGroup1 =
      Boolean(cache.toroidalClipmap?.bindGroupLayout) &&
      (definesExt2 & ShaderDefineExt2.CLOUD_TOROIDAL_CLIPMAP) !== 0;
    let pipelineLayout: GPUPipelineLayout;
    if (usesClipmapGroup1) {
      cache.marchPipelineLayoutClipmap ??= device.createPipelineLayout({
        label: "ProceduralClouds clipmap pipeline layout",
        bindGroupLayouts: [
          cache.bindGroupLayout,
          cache.toroidalClipmap!.bindGroupLayout,
        ],
      });
      pipelineLayout = cache.marchPipelineLayoutClipmap;
    } else {
      cache.marchPipelineLayout ??= device.createPipelineLayout({
        label: "ProceduralClouds pipeline layout",
        bindGroupLayouts: [cache.bindGroupLayout],
      });
      pipelineLayout = cache.marchPipelineLayout;
    }
    const descriptor = {
      name: `ProceduralClouds ${key}`,
      layout: pipelineLayout,
      vertex: {
        module: fixedFragment?.vertex ?? module,
        entryPoint: "vertexMain",
      },
      fragment: {
        module,
        entryPoint: "fragmentMain",
        targets:
          emit || checkerboard
            ? [{ format }, { format: emittedFormat }]
            : [{ format }],
      },
      primitive: { topology: "triangle-list" as const },
      definesHi,
      definesExt,
      definesExt2,
    };
    if (primaryReuse) {
      descriptor.fragment.entryPoint = "fragmentCloudPrimaryMain";
      descriptor.fragment.targets = [
        { format },
        { format: "r8unorm" },
        ...(emit ? [{ format: emittedFormat }] : []),
      ];
    }
    ready = pipelines.getPipelineSync(descriptor) ?? null;
    cache.marchPipelines.set(key, ready);
    if (!ready) {
      const token = cache.marchRequestGuard.beginRequest(cache);
      let optional =
        typeof optionalMarchRequests !== "undefined"
          ? optionalMarchRequests.get(cache)
          : undefined;
      if (background && typeof optionalMarchRequests !== "undefined") {
        if (!optional) {
          optionalMarchRequests.set(cache, (optional = new Map()));
        }
        optional.set(key, () => pipelines.requirePendingPipeline(descriptor));
      }
      void pipelines
        .getPipeline(
          descriptor,
          undefined,
          background ? "background" : "foreground",
        )
        .then(
          (pipeline) => {
            fixedFragment?.settled?.();
            optional?.delete(key);
            const currentOwner: unknown = context._cloudCache;
            if (currentOwner === cache && context._device === device) {
              cache.marchRequestGuard.publishIfCurrent(token, () => {
                cache.marchPipelines.set(key, pipeline);
                //>>includeStart('debug', pragmas.debug);
                cache.marchPipelineTimings ??= new Map();
                cache.marchPipelineTimings.set(
                  key,
                  performance.now() - requestStartedAt,
                );
                //>>includeEnd('debug');
              });
            }
          },
          (error: unknown) => {
            fixedFragment?.settled?.();
            optional?.delete(key);
            // A GPUPipelineError carries a reason ("validation" or "internal").
            const reason =
              typeof error === "object" &&
              error !== null &&
              "reason" in error &&
              typeof error.reason === "string"
                ? error.reason
                : undefined;
            context.log(
              "error",
              `Cloud march pipeline creation failed (${key}). ${
                reason === undefined ? "" : `Reason: ${reason}. `
              }${error instanceof Error ? error.message : String(error)}`,
            );
          },
        );
    }
  } else if (
    !ready &&
    !background &&
    typeof requirePendingCloudMarch === "function"
  ) {
    requirePendingCloudMarch(cache, key);
  }
  return { pipeline: ready, module };
}

/**
 * Use the column-only light path on a resolved, unstamped planet deck.
 * Check the actual draw after the storm upload and orbital LOD update.
 * A late compilation must never select a recipe or replace the shared
 * mask and shadow module. Every miss falls through to this frame's stock draw.
 * @private
 */
export function resolvedCloudColumnPipeline(
  context: CesiumGraphicsContext,
  cache: CloudCache,
  source: string,
  encoder: GPUCommandEncoder,
): GPURenderPipeline | null {
  const grid = cache.toroidalClipmap;
  const stock = cache.halfPipeline;
  if (
    !stock ||
    stock !== cache.selectedMarchPipeline ||
    cache.toroidalClipmapRequested !== true ||
    !grid?.isReady ||
    !(cache.uniformData[43] > 0) ||
    grid.uniformData?.[33] !== 0 ||
    grid.stormData?.[0] !== 0 ||
    grid.stormData?.[1] !== 0 ||
    !(grid.uniformData[57] >= 0 && grid.uniformData[57] <= 0.35)
  ) {
    return null;
  }
  // Match one exact stock family. Its parent field fills any part of the
  // column missing from the atlas, including the complete outer feather.
  const ordinary = {
    format: "rgba16float" as const,
    definesHi:
      ShaderDefineHi.CLOUD_NOISE_BAKED_ONLY |
      ShaderDefineHi.CLOUD_MORPHOLOGY_BASE_ONLY,
    definesExt2:
      ShaderDefineExt2.CLOUD_TOROIDAL_CLIPMAP |
      ShaderDefineExt2.CLOUD_CHECKERBOARD_MARCH |
      ShaderDefineExt2.CLOUD_SINGLE_PLANET,
  };
  const parent = cloudMarchRecipeKey(ordinary);
  if (cache.marchPipelines.get(parent) !== stock) {
    return null;
  }
  const recipe = {
    ...ordinary,
    definesExt2: ordinary.definesExt2 | ShaderDefineExt2.CLOUD_RESOLVED_COLUMN,
  };
  const key = cloudMarchRecipeKey(recipe);
  const resident = cache.marchPipelines.get(key);
  if (resident !== undefined) {
    return resident;
  }
  const device = context._device;
  context.enqueueAfterCommandEncoderSubmit?.(encoder, (submitted) => {
    const owner: unknown = context._cloudCache;
    if (
      !submitted ||
      owner !== cache ||
      context._device !== device ||
      cache.marchPipelines.has(key) ||
      cache.marchPipelines.get(parent) !== stock
    ) {
      return;
    }
    try {
      prepareCloudMarchVariant(
        context,
        cache,
        source,
        recipe,
        CLOUD_MARCH_EMITTED_FORMAT,
        false,
        false,
        false,
        undefined,
        true,
      );
    } catch (error: unknown) {
      cache.marchPipelines.set(key, null);
      context.log(
        "error",
        `Cloud column pipeline preparation failed: ${String(error)}`,
      );
    }
  });
  return null;
}

// The complete measured bitfield includes two scatter octaves, the two LUTs,
// cone lighting, both decks, baked planet noise, RTE, half resolution, jitter
// and temporal sampling. Unknown or additional bits keep the ordinary shader.
export const CLOUD_FIXED_LOW_QUALITY_FLAGS = 16175;
const fixedLowDefines =
  ShaderDefineHi.CLOUD_NOISE_BAKED_ONLY |
  ShaderDefineHi.CLOUD_MORPHOLOGY_BASE_ONLY;
const ordinaryLowKey = `rgba16float:${fixedLowDefines}`;
const fixedLowKey = `${ordinaryLowKey}:qf=${CLOUD_FIXED_LOW_QUALITY_FLAGS}`;

/** Requests the measured fragment only after its ordinary pipeline is ready. @private */
export function getFixedLowCloudMarchPipeline<
  Owner extends CloudMarchPipelineState<Owner> & { uniformData: Float32Array },
>(
  context: CesiumGraphicsContext,
  cache: Owner,
  source: string,
  stock: GPURenderPipeline,
  vertex: GPUShaderModule,
  packedFlags: number,
  qualityFlagsSlot: number,
  encoder: GPUCommandEncoder,
): GPURenderPipeline | null {
  if (
    packedFlags !== CLOUD_FIXED_LOW_QUALITY_FLAGS ||
    cache.marchPipelines.get(ordinaryLowKey) !== stock
  ) {
    return null;
  }
  const cached = cache.marchPipelines.get(fixedLowKey);
  if (cached !== undefined) {
    return cached;
  }
  // Salt the device-local module cache for the generated fragment and give the
  // march pipeline its own key. The backend then keys both stage identities.
  const device = context._device;
  // Charge compilation only after the first ordinary draw has been submitted.
  context.enqueueAfterCommandEncoderSubmit?.(encoder, (submitted) => {
    const currentOwner: unknown = context._cloudCache;
    if (
      !submitted ||
      currentOwner !== cache ||
      context._device !== device ||
      cache.uniformData[qualityFlagsSlot] !== packedFlags ||
      cache.marchPipelines.has(fixedLowKey) ||
      cache.marchPipelines.get(ordinaryLowKey) !== stock
    ) {
      return;
    }
    const release = reserveCloudMarchUpgrade(cache);
    if (!release) {
      return;
    }
    let requested = false;
    try {
      requested =
        prepareCloudMarchVariant(
          context,
          cache,
          source,
          { format: "rgba16float", definesHi: fixedLowDefines },
          "rgba16float",
          false,
          false,
          false,
          { vertex, flags: CLOUD_FIXED_LOW_QUALITY_FLAGS, settled: release },
        ) !== null;
    } catch (error: unknown) {
      cache.marchPipelines.set(fixedLowKey, null);
      context.log(
        "error",
        `Fixed-quality cloud march preparation failed: ${String(error)}`,
      );
    } finally {
      if (!requested) {
        release();
      }
    }
  });
  return null;
}

/** Evaluates fixed-low eligibility and requests its specialized march when eligible. @private */
export function selectFixedLowCloudMarchPipeline(
  context: CesiumGraphicsContext,
  cache: CloudCache,
  config: CloudVolumetricsConfig,
  packed: PackedCloudUniformState | undefined,
  cloudTier: number,
  data: Float32Array,
  spatialRequested: boolean,
  emitReconstruction: boolean,
  spatialDraw: unknown,
  proceduralCloudsSource: string,
  marchPipeline: GPURenderPipeline | undefined,
  uploadedQualityFlags: number,
  qualityFlagsSlot: number,
  encoder: GPUCommandEncoder,
): { fixedEligible: boolean; fixedPipeline: GPURenderPipeline | null } {
  const fixedEligible =
    !cache.linearHdrActive &&
    Boolean(proceduralCloudsSource) &&
    config.cloudFixedQualityMarch === true &&
    config.cloudWeatherMap === true &&
    Boolean(packed) &&
    config.currentManagedWeatherPublication === packed?.publication &&
    Boolean(packed?.providerBytes) &&
    packed?.publication?.current.bytes === packed?.providerBytes &&
    packed?.providerBytes === cache.weatherProviderBytes &&
    packed?.weatherView === cache.weatherView &&
    cloudTier === 1 &&
    data[44] === 24 &&
    data[45] === 3 &&
    !cache.usingStartupPreview &&
    !cache.reconstructionEnabled &&
    !spatialRequested &&
    !emitReconstruction &&
    !spatialDraw &&
    config.cloudReusePrimaryIntegral !== true &&
    uploadedQualityFlags === data[qualityFlagsSlot] &&
    cache.halfPipeline === marchPipeline &&
    uploadedQualityFlags === CLOUD_FIXED_LOW_QUALITY_FLAGS &&
    Boolean(cache.maskShaderModule);
  const fixedPipeline =
    fixedEligible && cache.maskShaderModule && cache.halfPipeline
      ? getFixedLowCloudMarchPipeline(
          context,
          cache,
          proceduralCloudsSource,
          cache.halfPipeline,
          cache.maskShaderModule,
          uploadedQualityFlags,
          qualityFlagsSlot,
          encoder,
        )
      : null;
  return { fixedEligible, fixedPipeline };
}
