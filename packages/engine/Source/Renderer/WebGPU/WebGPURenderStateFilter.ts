/**
 * Redundant-state filter for one command loop on one render pass encoder.
 *
 * A command loop binds the same pipeline, bind groups and buffers for many
 * consecutive draws (every globe tile in a frame shares its effects group, and
 * neighbouring tiles usually share a pipeline). Every encoder call is validated
 * and serialized to the GPU process, so the filter forwards a
 * `setPipeline` / `setBindGroup` / `setVertexBuffer` / `setIndexBuffer` call
 * only when it would change the encoder's state.
 *
 * Skipping such a call leaves the encoder exactly as issuing it would: WebGPU
 * keeps bind groups across `setPipeline` and checks their layouts only when a
 * draw is encoded, so a pipeline change never forces a re-bind.
 *
 * The filter only knows what was written through it, so its lifetime is one
 * loop over commands, and within the loop:
 *
 * - `beginCommand()` before each command and `endCommand()` after it. A command
 *   that did not call `bind()` may have written state the filter did not see,
 *   so `endCommand()` then forgets everything.
 * - A command that opts in calls `bind(passEncoder)` once and sends all four
 *   tracked calls through the returned object; draws and dynamic state
 *   (viewport, scissor, stencil reference, blend constant) go to the encoder
 *   directly. It must not send any tracked call to the encoder directly after
 *   binding, nor forward the filter to code that does.
 * - Binding to a different encoder (a new pass) forgets everything, and so does
 *   `executeBundles`, which clears the pass's binding state; a command that
 *   replays a bundle does not bind.
 *
 * @private
 */

/** The encoder calls the filter tracks; a render pass encoder satisfies it. */
export interface WebGPURenderStateSink {
  setPipeline(pipeline: GPURenderPipeline): void;
  setBindGroup(
    index: number,
    bindGroup: GPUBindGroup | null | undefined,
    dynamicOffsets?: ReadonlyArray<number> | Uint32Array,
  ): void;
  setVertexBuffer(
    slot: number,
    buffer: GPUBuffer | null | undefined,
    offset?: number,
    size?: number,
  ): void;
  setIndexBuffer(
    buffer: GPUBuffer,
    indexFormat: GPUIndexFormat,
    offset?: number,
    size?: number,
  ): void;
}

/** Stored size for a binding that runs to the end of its buffer. */
const WHOLE_BUFFER = -1;

const pool: WebGPURenderStateFilter[] = [];
let poolDepth = 0;

class WebGPURenderStateFilter implements WebGPURenderStateSink {
  private _encoder: GPURenderPassEncoder | null = null;
  private _claimed = false;
  private _pipeline: GPURenderPipeline | null = null;
  // A slot is known only while its bind group or buffer entry is defined;
  // the offset arrays are reused per slot and never alias a caller's array.
  private readonly _bindGroups: Array<GPUBindGroup | undefined> = [];
  private readonly _offsets: number[][] = [];
  private readonly _vertexBuffers: Array<GPUBuffer | undefined> = [];
  private readonly _vertexOffsets: number[] = [];
  private readonly _vertexSizes: number[] = [];
  private _indexBuffer: GPUBuffer | null = null;
  private _indexFormat: GPUIndexFormat | null = null;
  private _indexOffset = 0;
  private _indexSize = WHOLE_BUFFER;

  /**
   * Takes a filter that knows nothing. Each active loop holds its own, so a
   * loop nested inside a command's execute cannot disturb the outer one.
   */
  static acquire(): WebGPURenderStateFilter {
    let filter = pool[poolDepth];
    if (filter === undefined) {
      filter = new WebGPURenderStateFilter();
      pool[poolDepth] = filter;
    }
    poolDepth++;
    filter.forget();
    return filter;
  }

  /**
   * Returns a filter taken with {@link WebGPURenderStateFilter.acquire}. A
   * loop that ends in a throw before its release leaves one pooled filter
   * unused; it is never trusted, because acquire always starts from nothing.
   */
  static release(filter: WebGPURenderStateFilter): void {
    filter.forget();
    if (poolDepth > 0) {
      poolDepth--;
    }
  }

  /** Marks the start of one command. */
  beginCommand(): void {
    this._claimed = false;
  }

  /** Forgets everything unless the command encoded through {@link bind}. */
  endCommand(): void {
    if (!this._claimed) {
      this.forget();
    }
  }

  /**
   * Routes the tracked calls of the current command to `encoder`. Forgets
   * everything first when `encoder` is not the one bound before.
   */
  bind(encoder: GPURenderPassEncoder): this {
    if (encoder !== this._encoder) {
      this.forget();
      this._encoder = encoder;
    }
    this._claimed = true;
    return this;
  }

  /** Forgets all recorded state and the encoder. */
  forget(): void {
    this._encoder = null;
    this._pipeline = null;
    this._bindGroups.length = 0;
    this._vertexBuffers.length = 0;
    this._indexBuffer = null;
    this._indexFormat = null;
  }

  setPipeline(pipeline: GPURenderPipeline): void {
    // A missing pipeline is forwarded, so the encoder rejects it as before.
    if (pipeline && pipeline === this._pipeline) {
      return;
    }
    (this._encoder as GPURenderPassEncoder).setPipeline(pipeline);
    this._pipeline = pipeline;
  }

  setBindGroup(
    index: number,
    bindGroup: GPUBindGroup | null | undefined,
    dynamicOffsets?: ReadonlyArray<number> | Uint32Array,
  ): void {
    const encoder = this._encoder as GPURenderPassEncoder;
    if (!bindGroup) {
      encoder.setBindGroup(index, bindGroup);
      this._bindGroups[index] = undefined;
      return;
    }
    const count = dynamicOffsets === undefined ? 0 : dynamicOffsets.length;
    let stored = this._offsets[index];
    if (bindGroup === this._bindGroups[index] && stored.length === count) {
      let same = true;
      for (let k = 0; k < count; k++) {
        if (stored[k] !== (dynamicOffsets as ArrayLike<number>)[k]) {
          same = false;
          break;
        }
      }
      if (same) {
        return;
      }
    }
    if (dynamicOffsets === undefined) {
      encoder.setBindGroup(index, bindGroup);
    } else {
      encoder.setBindGroup(index, bindGroup, dynamicOffsets);
    }
    if (stored === undefined) {
      stored = [];
      this._offsets[index] = stored;
    }
    stored.length = count;
    for (let k = 0; k < count; k++) {
      stored[k] = (dynamicOffsets as ArrayLike<number>)[k];
    }
    this._bindGroups[index] = bindGroup;
  }

  setVertexBuffer(
    slot: number,
    buffer: GPUBuffer | null | undefined,
    offset?: number,
    size?: number,
  ): void {
    const encoder = this._encoder as GPURenderPassEncoder;
    const byteOffset = offset ?? 0;
    const byteSize = size ?? WHOLE_BUFFER;
    if (
      buffer &&
      buffer === this._vertexBuffers[slot] &&
      byteOffset === this._vertexOffsets[slot] &&
      byteSize === this._vertexSizes[slot]
    ) {
      return;
    }
    if (size !== undefined) {
      encoder.setVertexBuffer(slot, buffer, byteOffset, size);
    } else if (offset !== undefined) {
      encoder.setVertexBuffer(slot, buffer, offset);
    } else {
      encoder.setVertexBuffer(slot, buffer);
    }
    this._vertexBuffers[slot] = buffer ?? undefined;
    this._vertexOffsets[slot] = byteOffset;
    this._vertexSizes[slot] = byteSize;
  }

  setIndexBuffer(
    buffer: GPUBuffer,
    indexFormat: GPUIndexFormat,
    offset?: number,
    size?: number,
  ): void {
    const encoder = this._encoder as GPURenderPassEncoder;
    const byteOffset = offset ?? 0;
    const byteSize = size ?? WHOLE_BUFFER;
    if (
      buffer &&
      buffer === this._indexBuffer &&
      indexFormat === this._indexFormat &&
      byteOffset === this._indexOffset &&
      byteSize === this._indexSize
    ) {
      return;
    }
    if (size !== undefined) {
      encoder.setIndexBuffer(buffer, indexFormat, byteOffset, size);
    } else if (offset !== undefined) {
      encoder.setIndexBuffer(buffer, indexFormat, offset);
    } else {
      encoder.setIndexBuffer(buffer, indexFormat);
    }
    this._indexBuffer = buffer;
    this._indexFormat = indexFormat;
    this._indexOffset = byteOffset;
    this._indexSize = byteSize;
  }
}

export default WebGPURenderStateFilter;
