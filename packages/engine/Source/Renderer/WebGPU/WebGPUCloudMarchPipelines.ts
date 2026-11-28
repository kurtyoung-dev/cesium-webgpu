import { ShaderSourceId } from "./WebGPUShaderDefines.js";
import { WebGPUShaderModuleCache } from "./WebGPUShaderModuleCache.js";
import type { WebGPUPipelineRequestGuard } from "./WebGPUPipelineRequestGuard.js";
import type { CloudMarchRecipe } from "./WebGPUCloudMarchRecipe.js";

/** Device-local pending and ready cloud march variants. @private */
interface CloudMarchPipelineState<Owner extends object> {
  bindGroupLayout: GPUBindGroupLayout | null;
  marchModules: WebGPUShaderModuleCache | null;
  marchPipelines: Map<string, GPURenderPipeline | null>;
  marchPipelineLayout: GPUPipelineLayout | null;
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
): { pipeline: GPURenderPipeline | null; module: GPUShaderModule } | null {
  const device = context._device;
  const pipelines = context.webgpuPipelineCache;
  if (!device || !pipelines || !cache.bindGroupLayout) {
    return null;
  }
  const { format, definesHi } = recipe;
  const definesExt = recipe.definesExt ?? 0;
  const key = `${format}:${definesHi}${definesExt ? `:ext=${definesExt}` : ""}`;
  if (residentOnly && !cache.marchPipelines.get(key)) {
    return null;
  }
  //>>includeStart('debug', pragmas.debug);
  const requestStartedAt = performance.now();
  //>>includeEnd('debug');
  cache.marchModules ??= new WebGPUShaderModuleCache(device);
  const module = cache.marchModules.getOrCreate(
    ShaderSourceId.PROCEDURAL_CLOUDS,
    source,
    0,
    `ProceduralClouds shader (definesHi=${definesHi})${
      definesExt ? ` (definesExt=${definesExt})` : ""
    }`,
    0,
    definesHi,
    definesExt,
  );
  let ready = cache.marchPipelines.get(key) ?? null;
  if (!cache.marchPipelines.has(key)) {
    cache.marchPipelineLayout ??= device.createPipelineLayout({
      label: "ProceduralClouds pipeline layout",
      bindGroupLayouts: [cache.bindGroupLayout],
    });
    const descriptor = {
      name: `ProceduralClouds ${key}`,
      layout: cache.marchPipelineLayout,
      vertex: { module, entryPoint: "vertexMain" },
      fragment: {
        module,
        entryPoint: "fragmentMain",
        targets: emit ? [{ format }, { format: emittedFormat }] : [{ format }],
      },
      primitive: { topology: "triangle-list" as const },
      definesHi,
      definesExt,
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
      void pipelines.getPipeline(descriptor).then(
        (pipeline) => {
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
  }
  return { pipeline: ready, module };
}
