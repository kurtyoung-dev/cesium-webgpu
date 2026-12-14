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
import type { CloudMarchRecipe } from "./WebGPUCloudMarchRecipe.js";
import type { CloudCache } from "./WebGPUCloudCacheTypes.js";
import type { PackedCloudUniformState } from "./WebGPUCloudFrameUniformPacker.js";

// Only background requests need this bridge from the local pending memo to the central monitor.
const optionalMarchRequests = new WeakMap<object, Map<string, () => void>>();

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
    `ProceduralClouds shader (definesHi=${definesHi})${
      definesExt ? ` (definesExt=${definesExt})` : ""
    }${definesExt2 ? ` (definesExt2=${definesExt2})` : ""}`,
    fixedFragment?.flags ?? 0,
    definesHi,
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
        targets: emit ? [{ format }, { format: emittedFormat }] : [{ format }],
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
