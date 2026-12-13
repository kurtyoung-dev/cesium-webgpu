import { isViewFeatureResourcesCurrent } from "../../Scene/ViewFeatureResources.js";
import macroGuard from "../../Shaders/WebGPU/Environment/CloudScalarZeroMacro.js";
import detailGuard from "../../Shaders/WebGPU/Environment/CloudScalarZeroDetail.js";
import {
  isDeviceLost,
  isDeviceSuspect,
} from "./WebGPUDeviceInvalidationBus.js";
import {
  cloudResourceGeneration,
  type CloudCache,
} from "./WebGPUCloudCacheTypes.js";
import { ShaderDefineHi, ShaderSourceId } from "./WebGPUShaderDefines.js";
import type { WebGPURenderPipelineDescriptor } from "./WebGPURenderPipelineCache.js";

export const scalarZeroMarchHi =
  ShaderDefineHi.CLOUD_NOISE_BAKED_ONLY |
  ShaderDefineHi.CLOUD_MORPHOLOGY_BASE_ONLY;

const ordinaryKey = `rgba16float:${scalarZeroMarchHi}`;
const sourceSalt = 0x535a0001;
const fixedOrbitFlags = 13615;
const fixedSourceSalt = 0x535a0002;

/** Substitutes exact packed quality reads in the fragment while retaining comments. */
export function fixedCloudQualitySource(source: string, flags: number): string {
  const replacement = `${String(flags)}u`;
  return source
    .split("\n")
    .map((line) => {
      const commentIndex = line.indexOf("//");
      if (commentIndex === -1) {
        return line.replaceAll("u32(cloud.qualityFlags)", replacement);
      }
      return (
        line
          .slice(0, commentIndex)
          .replaceAll("u32(cloud.qualityFlags)", replacement) +
        line.slice(commentIndex)
      );
    })
    .join("\n");
}
const usefulOrdinarySubmissions = 2;

interface ReadyView {
  readonly scene?: {
    readonly view?: object;
    readonly frameState?: CesiumFrameState;
    readonly globe?: {
      readonly show?: boolean;
      readonly tilesLoaded?: boolean;
      readonly _renderedSurfaceTiles?: readonly unknown[];
    };
  };
}

interface SteadyView {
  readonly base: GPURenderPipeline;
  readonly weather: object | undefined;
  readonly weatherBytes: Uint8Array | null;
  readonly settings: object;
  readonly qualityFlags: number;
  readonly generation: number;
  lastSubmittedFrame: number;
  count: number;
}

interface WarmCache {
  readonly views: WeakMap<object, SteadyView>;
  readonly device: GPUDevice;
  readonly ordinary: GPURenderPipeline;
  readonly source: string;
  readonly vertex: GPUShaderModule;
  readonly layout: GPUPipelineLayout;
  readonly generation: number;
  readonly scalar: WarmRecipe;
  fixed?: WarmRecipe;
}

interface WarmRecipe {
  descriptor?: WebGPURenderPipelineDescriptor;
  pending?: Promise<GPURenderPipeline>;
  failures: number;
  retryAfter: number;
  disabled: boolean;
}

// Native fixed-quality and scalar upgrades target the same single-output march.
// Hold one reservation, including across a settings change on a shared context.
const upgrades = new WeakMap<object, object>();
export function reserveCloudMarchUpgrade(
  owner: object,
): (() => void) | undefined {
  if (upgrades.has(owner)) {
    return undefined;
  }
  const token = {};
  upgrades.set(owner, token);
  return () => {
    if (upgrades.get(owner) === token) {
      upgrades.delete(owner);
    }
  };
}

const byCache = new WeakMap<CloudCache, WarmCache>();
let derivedFrom: string | undefined;
let derivedSource: string | undefined;
let derivedFactory: (() => string | undefined) | undefined;

// The ordinary core has one empty guard at each optional density site. The
// existing preprocessor erases both guards for every ordinary define word.
// Only this lazy recipe fills the guards, in the uniquely composed core.
export function cloudScalarZeroSource(
  source: string,
  core: string,
): string | undefined {
  const offset = source.indexOf(core);
  if (!core || offset < 0 || source.indexOf(core, offset + core.length) >= 0) {
    return undefined;
  }
  const newline = core.includes("\r\n") ? "\r\n" : "\n";
  const macro = `//>>ifdef CLOUD_MORPHOLOGY_BASE_ONLY${newline}`;
  const detail = `//>>ifdef CLOUD_NOISE_BAKED_ONLY${newline}`;
  const end = `//>>endif${newline}`;
  if (
    core.split(macro + end).length !== 2 ||
    core.split(detail + end).length !== 2
  ) {
    return undefined;
  }
  const enhanced = core
    .replace(macro + end, () => macro + macroGuard + newline + end)
    .replace(detail + end, () => detail + detailGuard + newline + end);
  return (
    source.slice(0, offset) + enhanced + source.slice(offset + core.length)
  );
}

function enhancedSource(
  source: string,
  factory: () => string | undefined,
): string | undefined {
  // A different composed program or producer cannot reuse this recipe's salt.
  if (derivedFrom === undefined) {
    derivedFrom = source;
    derivedFactory = factory;
    derivedSource = factory();
  }
  return derivedFrom === source && derivedFactory === factory
    ? derivedSource
    : undefined;
}

export function releaseScalarZeroView(
  cache: CloudCache | undefined,
  view: object,
): void {
  if (cache) {
    byCache.get(cache)?.views.delete(view);
  }
}

function usefulView(
  context: CesiumGraphicsContext,
  view: ReadyView,
  frame: CesiumFrameState,
): boolean {
  const scene = view.scene;
  const globe = scene?.globe;
  return (
    isViewFeatureResourcesCurrent(view, context) &&
    scene?.view === view &&
    scene.frameState === frame &&
    frame.passes.render &&
    !frame.passes.offscreen &&
    !frame.passes.pick &&
    !frame.passes.pickVoxel &&
    frame.commandsDeferred === 0 &&
    (
      context as CesiumGraphicsContext & {
        readonly pendingResourceCount?: number;
      }
    ).pendingResourceCount === 0 &&
    (!frame.globeVisible ||
      (globe?.show === true &&
        globe.tilesLoaded === true &&
        (globe._renderedSurfaceTiles?.length ?? 0) > 0))
  );
}

/** Late single-target march only. Each View first submits its own useful ordinary
 * images, even when another View has already compiled the optimized fragment. */
export function scalarZeroDraw(
  context: CesiumGraphicsContext,
  cache: CloudCache,
  source: string,
  frame: CesiumFrameState,
  view: object | null,
  encoder: GPUCommandEncoder,
  ordinary: GPURenderPipeline,
  provider: object | undefined,
  settings: object,
  qualityFlags: number,
  sourceFactory: () => string | undefined,
  eligible: boolean,
): { pipeline: GPURenderPipeline; onDraw?: () => void } | undefined {
  const previous = byCache.get(cache);
  if (!view) {
    return undefined;
  }
  const vertex = cache.maskShaderModule;
  const device = context._device;
  const layout = cache.marchPipelineLayout;
  const generation = cloudResourceGeneration(context);
  if (
    !eligible ||
    cache.uniformData[74] !== qualityFlags ||
    !device ||
    !vertex ||
    !layout ||
    !context.enqueueAfterCommandEncoderSubmit ||
    cache.device !== device ||
    isDeviceLost(device) ||
    isDeviceSuspect(device) ||
    context._cloudCache !== cache ||
    cache.marchPipelines.get(ordinaryKey) !== ordinary ||
    !usefulView(context, view, frame)
  ) {
    previous?.views.delete(view);
    return undefined;
  }
  let owner = previous;
  if (
    !owner ||
    owner.device !== device ||
    owner.vertex !== vertex ||
    owner.layout !== layout ||
    owner.ordinary !== ordinary ||
    owner.source !== source ||
    owner.generation !== generation
  ) {
    owner = {
      views: new WeakMap(),
      device,
      ordinary,
      source,
      vertex,
      layout,
      generation,
      scalar: { failures: 0, retryAfter: 0, disabled: false },
    };
    byCache.set(cache, owner);
  }
  let state = owner.views.get(view);
  if (
    !state ||
    state.weather !== provider ||
    state.settings !== settings ||
    state.qualityFlags !== qualityFlags ||
    state.weatherBytes !== cache.weatherProviderBytes ||
    state.base !== ordinary ||
    state.generation !== generation ||
    frame.frameNumber < state.lastSubmittedFrame
  ) {
    state = {
      base: ordinary,
      weather: provider,
      settings,
      qualityFlags,
      weatherBytes: cache.weatherProviderBytes,
      generation,
      lastSubmittedFrame: -1,
      count: 0,
    };
    owner.views.set(view, state);
  }
  const pipelines = context.webgpuPipelineCache;
  if (!pipelines) {
    return undefined;
  }
  // Both recipes share the per-View qualification and the shared cloud-cache reservation.
  // Each program keeps its own pipeline identity and retry history.
  const fixed = qualityFlags === fixedOrbitFlags && !owner.fixed?.disabled;
  const recipe = fixed
    ? (owner.fixed ??= { failures: 0, retryAfter: 0, disabled: false })
    : owner.scalar;
  if (recipe.disabled) {
    return undefined;
  }
  const retainedOwner = owner;
  const retainedState = state;
  const frameNumber = frame.frameNumber;
  let fallback = ordinary;
  if (state.count >= usefulOrdinarySubmissions) {
    const ready =
      recipe.descriptor && pipelines.getPipelineSync(recipe.descriptor);
    if (ready) {
      return { pipeline: ready };
    }
    // The generic scalar program accepts this uploaded word as the fixed
    // program compiles or backs off. Keep the pending request on one owner.
    if (fixed && owner.scalar.descriptor) {
      fallback = pipelines.getPipelineSync(owner.scalar.descriptor) ?? ordinary;
    }
  }
  return {
    pipeline: fallback,
    onDraw: () => {
      context.enqueueAfterCommandEncoderSubmit!(encoder, (submitted) => {
        if (
          !submitted ||
          byCache.get(cache) !== retainedOwner ||
          retainedOwner.views.get(view) !== retainedState ||
          frame.frameNumber !== frameNumber ||
          frameNumber <= retainedState.lastSubmittedFrame ||
          context._device !== device ||
          context._cloudCache !== cache ||
          cache.device !== device ||
          isDeviceLost(device) ||
          isDeviceSuspect(device) ||
          cache.weatherProviderBytes !== retainedState.weatherBytes ||
          cache.uniformData[74] !== qualityFlags ||
          cloudResourceGeneration(context) !== generation ||
          cache.maskShaderModule !== vertex ||
          cache.marchPipelines.get(ordinaryKey) !== ordinary ||
          cache.marchPipelineLayout !== layout ||
          context.webgpuPipelineCache !== pipelines ||
          !usefulView(context, view, frame)
        ) {
          return;
        }
        retainedState.lastSubmittedFrame = frameNumber;
        if (++retainedState.count < usefulOrdinarySubmissions) {
          return;
        }
        if (
          recipe.pending ||
          recipe.disabled ||
          performance.now() < recipe.retryAfter
        ) {
          return;
        }
        const release = reserveCloudMarchUpgrade(cache);
        if (!release) {
          return;
        }
        let admitted = false;
        try {
          if (!recipe.descriptor) {
            const fragmentSource = enhancedSource(source, sourceFactory);
            if (!fragmentSource || !cache.marchModules) {
              return;
            }
            const fragment = cache.marchModules.getOrCreate(
              ShaderSourceId.PROCEDURAL_CLOUDS,
              fixed
                ? fixedCloudQualitySource(fragmentSource, fixedOrbitFlags)
                : fragmentSource,
              0,
              fixed
                ? "ProceduralClouds scalar-zero fragment qf=13615"
                : "ProceduralClouds scalar-zero fragment",
              fixed ? fixedSourceSalt : sourceSalt,
              scalarZeroMarchHi,
              0,
            );
            recipe.descriptor = {
              name: `ProceduralClouds ${ordinaryKey} scalar-zero${fixed ? " qf=13615" : ""}`,
              layout,
              vertex: { module: vertex, entryPoint: "vertexMain" },
              fragment: {
                module: fragment,
                entryPoint: "fragmentMain",
                targets: [{ format: "rgba16float" }],
              },
              primitive: { topology: "triangle-list" },
              definesHi: scalarZeroMarchHi,
              definesExt: 0,
            };
          }
          // warm deduplicates in-flight work, drops suspect devices, permits retry
          // after failure and leaves the scene's foreground wake count untouched.
          const request = pipelines.warm(recipe.descriptor);
          if (!request) {
            return;
          }
          recipe.pending = request;
          admitted = true;
          void request.then(
            () => {
              release();
              recipe.pending = undefined;
              recipe.failures = 0;
            },
            (error: unknown) => {
              release();
              recipe.pending = undefined;
              const invalid =
                typeof error === "object" &&
                error !== null &&
                "reason" in error &&
                error.reason === "validation";
              // A new device, source or pipeline identity receives a new owner.
              // Retrying the same invalid descriptor every frame cannot recover.
              recipe.disabled = invalid || ++recipe.failures >= 3;
              recipe.retryAfter = performance.now() + 1000 * recipe.failures;
            },
          );
        } finally {
          if (!admitted) {
            release();
          }
        }
      });
    },
  };
}
