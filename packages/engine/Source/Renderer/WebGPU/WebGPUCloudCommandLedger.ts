type CommandKind = "texture" | "buffer" | "clear";
type Totals = ReturnType<typeof totals>;
interface Frame extends Totals {
  frameNumber: number;
  generation: number;
}
interface Contribution {
  commands: number;
  bytes: number;
}
interface EncoderState {
  status: "pending" | "submitted" | "discarded" | "untracked";
  entries: Map<Frame, Contribution>;
}
interface CommandContext {
  resourceGeneration?: number;
  _cloudCache?: {
    observability?: { commandLedger?: CloudCommandLedger };
  } | null;
  enqueueAfterCommandEncoderSubmit?(
    encoder: GPUCommandEncoder,
    callback: (submitted: boolean) => void,
  ): boolean;
}
function totals() {
  return {
    encodedCommands: 0,
    encodedBytes: 0,
    textureCopies: 0,
    bufferCopies: 0,
    bufferClears: 0,
    unknownByteCommands: 0,
    submittedCommands: 0,
    submittedBytes: 0,
    discardedCommands: 0,
    discardedBytes: 0,
    pendingCommands: 0,
    pendingBytes: 0,
    untrackedCommands: 0,
    untrackedBytes: 0,
    profiledCommands: 0,
    profilingMarkerPasses: 0,
    incompleteProfilingMarkerPasses: 0,
    uploadCommands: 0,
    uploadBytes: 0,
    unknownUploadByteCommands: 0,
    failedUploads: 0,
  };
}
const ledgers = new WeakMap<object, CloudCommandLedger>();

export class CloudCommandLedger {
  private readonly total = totals();
  private readonly frames = new Map<string, Frame>();
  private readonly encoders = new WeakMap<GPUCommandEncoder, EncoderState>();
  private readonly pending = new Set<EncoderState>();
  private frameNumber = -1;
  private generation = 0;
  private metadataGaps = 0;
  private failedCommands = 0;
  private failedCommandMarkerPasses = 0;

  begin(frameNumber: number, generation: number): void {
    this.frameNumber = frameNumber;
    this.generation = generation;
  }
  private frame(): Frame | undefined {
    const key = `${this.generation}:${this.frameNumber}`;
    const current = this.frames.get(key);
    if (current) {
      return current;
    }
    if (this.frames.size >= 64) {
      for (const [oldKey, frame] of this.frames) {
        if (frame.pendingCommands === 0) {
          this.frames.delete(oldKey);
          break;
        }
      }
    }
    if (this.frames.size >= 64) {
      this.metadataGaps++;
      return undefined;
    }
    const frame = {
      ...totals(),
      frameNumber: this.frameNumber,
      generation: this.generation,
    };
    this.frames.set(key, frame);
    return frame;
  }
  record(
    encoder: GPUCommandEncoder,
    kind: CommandKind,
    bytes: number | undefined,
    context: CommandContext,
    direct: boolean,
    markers: number,
    completedMarkers = markers,
  ): void {
    const frame = this.frame(),
      known = Number.isSafeInteger(bytes) && bytes! >= 0;
    const payload = known ? bytes! : 0;
    let state = this.encoders.get(encoder);
    if (!state) {
      state = { status: "untracked", entries: new Map() };
      this.encoders.set(encoder, state);
      if (frame && this.pending.size < 64) {
        if (direct) {
          state.status = "pending";
          this.pending.add(state);
        } else if (
          typeof context.enqueueAfterCommandEncoderSubmit === "function"
        ) {
          const owner = state;
          let admitting = true,
            early: boolean | undefined;
          try {
            const accepted =
              context.enqueueAfterCommandEncoderSubmit(encoder, (submitted) => {
                if (admitting) {
                  early = submitted;
                  return;
                }
                this.settleState(owner, submitted);
              }) === true;
            admitting = false;
            if (accepted && early === undefined) {
              state.status = "pending";
              this.pending.add(state);
            }
          } catch {
            admitting = false;
            this.metadataGaps++;
          }
        }
      }
      if (state.status === "untracked") {
        this.metadataGaps++;
      }
    }
    const pending = !!frame && state.status === "pending";
    for (const value of frame ? [this.total, frame] : [this.total]) {
      value.encodedCommands++;
      value.encodedBytes += payload;
      if (kind === "texture") {
        value.textureCopies++;
      } else if (kind === "buffer") {
        value.bufferCopies++;
      } else {
        value.bufferClears++;
      }
      if (!known) {
        value.unknownByteCommands++;
      }
      if (completedMarkers === 2) {
        value.profiledCommands++;
      }
      value.profilingMarkerPasses += markers;
      value.incompleteProfilingMarkerPasses += markers - completedMarkers;
      if (pending) {
        value.pendingCommands++;
        value.pendingBytes += payload;
      } else {
        value.untrackedCommands++;
        value.untrackedBytes += payload;
      }
    }
    if (pending) {
      let contribution = state.entries.get(frame!);
      if (!contribution) {
        contribution = { commands: 0, bytes: 0 };
        state.entries.set(frame!, contribution);
      }
      contribution.commands++;
      contribution.bytes += payload;
    }
  }
  private settleState(state: EncoderState, submitted: boolean): void {
    if (state.status !== "pending") {
      return;
    }
    state.status = submitted ? "submitted" : "discarded";
    this.pending.delete(state);
    for (const [frame, amount] of state.entries) {
      for (const value of [this.total, frame]) {
        value.pendingCommands -= amount.commands;
        value.pendingBytes -= amount.bytes;
        if (submitted) {
          value.submittedCommands += amount.commands;
          value.submittedBytes += amount.bytes;
        } else {
          value.discardedCommands += amount.commands;
          value.discardedBytes += amount.bytes;
        }
      }
    }
    state.entries.clear();
  }
  settle(encoder: GPUCommandEncoder, submitted: boolean): void {
    const state = this.encoders.get(encoder);
    if (state) {
      this.settleState(state, submitted);
    }
  }
  upload(bytes: number | undefined, accepted: boolean): void {
    const frame = this.frame(),
      known = Number.isSafeInteger(bytes) && bytes! >= 0;
    for (const value of frame ? [this.total, frame] : [this.total]) {
      if (!accepted) {
        value.failedUploads++;
        continue;
      }
      value.uploadCommands++;
      value.uploadBytes += known ? bytes! : 0;
      if (!known) {
        value.unknownUploadByteCommands++;
      }
    }
  }
  fail(markers = 0): void {
    this.failedCommands++;
    this.failedCommandMarkerPasses += markers;
  }
  getStatistics() {
    const t = this.total;
    return {
      scope: "explicit-cloud-transfer-commands",
      bytesAreLogicalPayload: true,
      resourceMemoryComplete: false,
      totalCloudGpuComplete: false,
      ...t,
      balanced:
        t.encodedCommands ===
        t.submittedCommands +
          t.discardedCommands +
          t.pendingCommands +
          t.untrackedCommands,
      balancedBytes:
        t.encodedBytes ===
        t.submittedBytes + t.discardedBytes + t.pendingBytes + t.untrackedBytes,
      knownCommandBytesComplete:
        t.unknownByteCommands === 0 && Number.isSafeInteger(t.encodedBytes),
      knownUploadBytesComplete:
        t.unknownUploadByteCommands === 0 &&
        Number.isSafeInteger(t.uploadBytes),
      pendingEncoders: this.pending.size,
      metadataGaps: this.metadataGaps,
      failedCommands: this.failedCommands,
      failedCommandMarkerPasses: this.failedCommandMarkerPasses,
      frames: [...this.frames.values()].map((frame) => ({ ...frame })),
    };
  }
}
function owner(
  context: unknown,
  create = false,
): CloudCommandLedger | undefined {
  if (!context || typeof context !== "object") {
    return undefined;
  }
  let ledger = ledgers.get(context);
  if (!ledger && create) {
    ledger = new CloudCommandLedger();
    ledgers.set(context, ledger);
  }
  return ledger;
}
export function beginCloudCommandFrame(
  context: unknown,
  frameNumber: number,
): void {
  //>>includeStart('debug', pragmas.debug);
  const value = context as CommandContext;
  const ledger = owner(context, true);
  if (!ledger) {
    return;
  }
  ledger?.begin(frameNumber, value.resourceGeneration ?? 0);
  if (value._cloudCache?.observability) {
    value._cloudCache.observability.commandLedger = ledger;
  }
  //>>includeEnd('debug');
}
export function recordCloudCommand(
  context: unknown,
  encoder: GPUCommandEncoder,
  kind: CommandKind,
  bytes: number | undefined,
  direct: boolean,
  markers: number,
  completedMarkers = markers,
): void {
  //>>includeStart('debug', pragmas.debug);
  owner(context)?.record(
    encoder,
    kind,
    bytes,
    (context ?? {}) as CommandContext,
    direct,
    markers,
    completedMarkers,
  );
  //>>includeEnd('debug');
}
export function settleCloudCommands(
  context: unknown,
  encoder: GPUCommandEncoder,
  submitted: boolean,
): void {
  //>>includeStart('debug', pragmas.debug);
  owner(context)?.settle(encoder, submitted);
  //>>includeEnd('debug');
}
export function failCloudCommand(context: unknown, markers = 0): void {
  //>>includeStart('debug', pragmas.debug);
  owner(context)?.fail(markers);
  //>>includeEnd('debug');
}
export function recordCloudUpload(
  context: unknown,
  bytes: number | undefined,
  accepted: boolean,
): void {
  //>>includeStart('debug', pragmas.debug);
  owner(context)?.upload(bytes, accepted);
  //>>includeEnd('debug');
}
export function getCloudCommandStatistics(context: unknown) {
  //>>includeStart('debug', pragmas.debug);
  return owner(context)?.getStatistics() ?? null;
  //>>includeEnd('debug');
  return null;
}
