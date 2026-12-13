/** Submission ownership for the opt-in scalar cloud startup preview. @private */
import {
  cloudResourceGeneration,
  currentCloudEncoder,
  type CloudCache,
  type CloudFrameAttempt,
} from "./WebGPUCloudCacheTypes.js";

interface SubmittedPreview {
  readonly format: GPUTextureFormat;
  readonly key: string;
  readonly width: number;
  readonly height: number;
  readonly generation: number;
  readonly canvas: object;
  readonly displayFormat?: GPUTextureFormat;
  readonly snapshot?: GPUTextureView | null;
  readonly weather: object | null;
  readonly requirePending: () => void;
}

interface PreviewOwner {
  last?: SubmittedPreview;
  current?: object;
  recoveryRequested?: boolean;
}

interface PreviewCandidate {
  readonly owner: PreviewOwner;
  readonly target: SubmittedPreview;
  readonly attempt: CloudFrameAttempt;
  readonly cache: CloudCache;
  readonly device: GPUDevice;
  readonly frameState: CesiumFrameState;
  readonly requestUpgrade: () => void;
  readonly weatherCurrent: () => boolean;
  readonly continuing: boolean;
  selected?: boolean;
  encoder?: GPUCommandEncoder;
  attached?: boolean;
  reportedDeferred?: boolean;
}

const owners = new WeakMap<CloudCache, WeakMap<object, PreviewOwner>>();
const candidates = new WeakMap<object, PreviewCandidate>();
const surfaces = new WeakMap<
  object,
  { context: CesiumGraphicsContext; view: object; owner: PreviewOwner }
>();

function snapshotView(
  context: CesiumGraphicsContext,
): GPUTextureView | null | undefined {
  return (
    context as CesiumGraphicsContext & {
      _postProcessSnapshotView?: GPUTextureView | null;
    }
  )._postProcessSnapshotView;
}

/** A different logical view or a render without this deck replaces the prior canvas content. */
export function beginCloudPreviewFrame(
  context: CesiumGraphicsContext,
  plan: { view: object | null; active: boolean },
): void {
  const canvas = context._canvas;
  if (!canvas) {
    return;
  }
  const previous = surfaces.get(canvas);
  if (
    previous &&
    (previous.context !== context ||
      !plan.active ||
      previous.view !== plan.view ||
      (previous.owner.current && previous.owner.current !== plan))
  ) {
    previous.owner.current = undefined;
    previous.owner.last = undefined;
    surfaces.delete(canvas);
  }
}

export function releaseCloudPreviewView(
  context: CesiumGraphicsContext,
  view: object,
): void {
  const cache = context._cloudCache;
  const views = cache && owners.get(cache);
  const owner = views?.get(view);
  if (owner) {
    owner.current = undefined;
    owner.last = undefined;
    views?.delete(view);
    const canvas = context._canvas;
    if (canvas && surfaces.get(canvas)?.owner === owner) {
      surfaces.delete(canvas);
    }
  }
}

function requestRecovery(frame: PreviewCandidate): void {
  if (
    frame.attempt.shadowViewReleased ||
    frame.frameState.frameNumber !== frame.attempt.frameNumber
  ) {
    return;
  }
  if (!frame.reportedDeferred) {
    // The requested preview composite was encoded or selected but never reached the submitted canvas.
    frame.frameState.commandsDeferred++;
    frame.reportedDeferred = true;
  }
  if (!frame.owner.recoveryRequested) {
    frame.owner.recoveryRequested = true;
    frame.frameState.afterRender?.push(() => true);
  }
}

/** Stage only a scalar progressive upgrade whose visible predecessor can be identified. */
export function stageCloudPreview(
  attempt: CloudFrameAttempt,
  cache: CloudCache,
  frameState: CesiumFrameState,
  format: GPUTextureFormat,
  key: string,
  requirePending: () => void,
  requestUpgrade: () => void,
  weather: object | null = null,
  weatherCurrent: () => boolean = () => true,
): boolean {
  const { context, view } = attempt;
  const canvas = context._canvas;
  const device = context._device;
  if (
    !view ||
    !canvas ||
    !device ||
    !context.enqueueAfterCommandEncoderSubmit
  ) {
    return false;
  }
  let views = owners.get(cache);
  if (!views) {
    owners.set(cache, (views = new WeakMap()));
  }
  let owner = views.get(view);
  if (!owner) {
    views.set(view, (owner = {}));
  }
  const target = {
    format,
    key,
    width: canvas.width,
    height: canvas.height,
    canvas,
    weather,
    displayFormat: context.presentationFormat ?? context._canvasFormat,
    snapshot: snapshotView(context),
    generation: cloudResourceGeneration(context),
    requirePending,
  };
  const last = owner.last;
  const continuing =
    !!last &&
    last.key === key &&
    last.format === format &&
    last.canvas === canvas &&
    last.width === target.width &&
    last.height === target.height &&
    last.generation === target.generation &&
    last.displayFormat === target.displayFormat &&
    last.snapshot === target.snapshot &&
    last.weather === target.weather;
  if (!continuing && last) {
    last.requirePending();
    owner.last = undefined;
  }
  owner.current = attempt.plan;
  surfaces.set(canvas, { context, view, owner });
  candidates.set(attempt.plan, {
    owner,
    target,
    attempt,
    cache,
    device,
    frameState,
    requestUpgrade,
    weatherCurrent,
    continuing,
  });
  return continuing;
}

/** A prior failed presentation hands the next render back to the ordinary foreground request. */
export function requiresOrdinaryCloudMarch(
  attempt: CloudFrameAttempt,
): boolean {
  return candidates.get(attempt.plan)?.owner.recoveryRequested === true;
}

/** The ready preview was selected for this view, before any late composition can fail. */
export function selectCloudPreviewDraw(plan: object): void {
  const candidate = candidates.get(plan);
  if (candidate) {
    candidate.selected = true;
  }
}

/** The march wrote the environmental compositor's current input on this encoder. */
export function recordCloudPreviewDraw(
  plan: object,
  encoder: GPUCommandEncoder,
): void {
  const candidate = candidates.get(plan);
  if (candidate && candidate.owner.current === plan) {
    candidate.encoder = encoder;
  }
}

/** The compositor blitted the graph containing the preview onto this canvas. */
export function attachCloudPreviewPresentation(
  context: CesiumGraphicsContext,
  plan: object,
  drawable: GPUTextureView,
): void {
  const frame = candidates.get(plan);
  if (
    !frame ||
    frame.attached ||
    frame.owner.current !== plan ||
    !frame.encoder ||
    currentCloudEncoder(context) !== frame.encoder ||
    (context as CesiumGraphicsContext & { currentTextureView?: GPUTextureView })
      .currentTextureView !== drawable
  ) {
    return;
  }
  const { owner, target, cache, device, attempt } = frame;
  const registered = context.enqueueAfterCommandEncoderSubmit?.(
    frame.encoder,
    (submitted) => {
      if (owner.current !== plan) {
        return;
      }
      owner.current = undefined;
      if (
        !submitted ||
        context._cloudCache !== cache ||
        context._device !== device ||
        context._canvas !== target.canvas ||
        context._canvas?.width !== target.width ||
        context._canvas?.height !== target.height ||
        (context.presentationFormat ?? context._canvasFormat) !==
          target.displayFormat ||
        snapshotView(context) !== target.snapshot ||
        cloudResourceGeneration(context) !== target.generation ||
        !frame.weatherCurrent() ||
        attempt.shadowViewReleased
      ) {
        owner.last?.requirePending();
        owner.last = undefined;
        if (context._cloudCache === cache && context._device === device) {
          requestRecovery(frame);
        }
        return;
      }
      owner.recoveryRequested = false;
      owner.last = target;
      if (frame.continuing) {
        frame.requestUpgrade();
      } else {
        frame.frameState.afterRender?.push(() => true);
      }
    },
  );
  frame.attached = registered === true;
}

/** Aborted preparation or presentation cannot keep a needed native job optional. */
export function finishCloudPreviewFrame(
  context: CesiumGraphicsContext,
  plan: { view: object | null; active: boolean },
): void {
  const frame = candidates.get(plan);
  candidates.delete(plan);
  if (frame?.attached || !plan.view || !plan.active || !context._cloudCache) {
    return;
  }
  const owner = owners.get(context._cloudCache)?.get(plan.view);
  if (owner && (!owner.current || owner.current === plan)) {
    if (frame && (frame.selected || frame.encoder || frame.continuing)) {
      requestRecovery(frame);
    }
    owner.last?.requirePending();
    owner.current = undefined;
    owner.last = undefined;
  }
}
