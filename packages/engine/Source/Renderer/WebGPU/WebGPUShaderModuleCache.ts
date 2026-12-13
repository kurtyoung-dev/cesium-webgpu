/**
 * Deduplicates `GPUShaderModule` compilation across pipelines that
 * share the same `(shader source, active defines)` tuple. Today the
 * globe terrain renderer produces 3+ pipelines from the same shader
 * source (production + wireframe + debug fragment variants); before
 * this cache each call to `device.createShaderModule` re-compiled the
 * same WGSL, for no benefit.
 *
 * # Two-tier caching model
 *
 * This is **Tier 1** — module-level caching. Tier 2 is the per-
 * renderer pipeline cache (`_pipelineCache` / `_wireframePipelineCache`
 * / `_debugFragmentPipelineCache` on each renderer) which caches
 * `GPURenderPipeline` under a key that now includes the defines
 * bitmask as a `|0xNN` suffix.
 *
 * # Cache key encoding
 *
 * Common-path keys are exact 40-bit JavaScript integers packed as
 * `((defines >>> 0) * 0x100) + sourceId`:
 *
 *   - Low 8 bits: `ShaderSourceId` (256 shader sources engine-wide).
 *   - High 32 bits: the complete active-defines lo-word Uint32 bitmask.
 *
 * A 40-bit integer is exactly representable by JavaScript's 53-bit safe
 * integer range. This keeps the fast, allocation-free numeric `Map` lookup
 * while ensuring define bits 24-31 cannot alias the no-define variant. A
 * non-zero generated-source `keySalt` still uses a string key because that
 * is a separate identity dimension, not an overflow escape hatch.
 *
 * # Hi-word widening
 *
 * The define space uses `(defines, definesHi, definesExt)` words; see
 * `ShaderDefineHi` in `WebGPUShaderDefines`. The hi word is a second
 * cache level, not a wider packed integer — packing 64 define bits plus 8
 * source-id bits into one number would exceed the 53-bit safe-integer
 * range and force string keys (allocation on the hot path, the design
 * point this cache exists to avoid). Instead:
 *
 *   - `definesHi === 0` (every legacy caller and the overwhelmingly
 *     common path): the lookup is the SAME single `Map.get` against the
 *     same `_modules` field with the same 40-bit key as before —
 *     structurally identical to the pre-widening hot path.
 *   - `definesHi !== 0`: a lazily-created outer `Map` keyed by the hi
 *     word selects an inner level with the identical 40-bit lo-key
 *     scheme. Two map hops, numeric keys throughout, still
 *     allocation-free.
 *
 * No `(defines, definesHi, sourceId, keySalt)` tuple can alias another:
 * the hi word selects the level and the lo key is collision-free within
 * a level (proven in `WebGPUShaderModuleCacheSpec`).
 *
 * # Prewarm
 *
 * Renderers call `prewarm(sourceId, source, defineSets, labelPrefix)`
 * at the end of their device-init to compile all "expected common"
 * variants ahead of the first frame. This moves 10–20 ms of shader
 * compile off the render path. The list is each renderer's own
 * responsibility — no central heuristic — so each owner knows exactly
 * which variants their first 30 frames will touch.
 *
 * # Lifecycle
 *
 * One cache per `GPUDevice`. Modules are GC'd when the device is
 * destroyed, so clearing the cache on device loss is sufficient.
 *
 * @private
 * @module WebGPUShaderModuleCache
 */

import { preprocess } from "./WebGPUShaderPreprocessor.js";
import type { ShaderDefineLoMask } from "./WebGPUShaderDefines.js";

/**
 * Per-device totals for the WGSL this cache has actually handed to
 * `device.createShaderModule`, plus the lookups it served without compiling.
 *
 * `wgslBytes` is summed over the PREPROCESSED source — the string the device
 * received, not the raw `.wgsl` module — because that is the text a compile
 * has to read. Lengths are `String#length`; the engine's WGSL is ASCII, so a
 * code unit is a byte, and the same convention is already used where shader
 * sizes are reported elsewhere in the engine.
 *
 * The census is keyed by `GPUDevice` rather than by cache instance because a
 * device is shared by many caches: renderers hold their own instance behind
 * their own per-device WeakMap, so a per-instance total would answer for one
 * renderer instead of for the device. It counts only compiles that go THROUGH
 * this cache; a renderer that calls `device.createShaderModule` directly is
 * outside it, which is why a reader comparing this against a device-level
 * count learns how much traffic bypasses the cache.
 */
export interface WebGPUShaderModuleCensus {
  /** Modules compiled through this cache on the device. */
  modulesCreated: number;
  /** Summed preprocessed WGSL length across those compiles. */
  wgslBytes: number;
  /** Largest single preprocessed WGSL length compiled. */
  largestWgslBytes: number;
  /** Lookups served from a cached module, i.e. compiles avoided. */
  cacheHits: number;
}

const censusByDevice = new WeakMap<GPUDevice, WebGPUShaderModuleCensus>();

/**
 * The device's census record, created on first use.
 *
 * Resolved once per cache instance in the constructor and then held as a
 * field, so the lookup path stays a single `Map.get` and the counters are
 * plain field increments.
 *
 * @param device The device whose totals are wanted.
 * @returns The shared, mutable record for that device.
 * @private
 */
function censusForDevice(device: GPUDevice): WebGPUShaderModuleCensus {
  let census = censusByDevice.get(device);
  if (census === undefined) {
    census = {
      modulesCreated: 0,
      wgslBytes: 0,
      largestWgslBytes: 0,
      cacheHits: 0,
    };
    censusByDevice.set(device, census);
  }
  return census;
}

/**
 * Read a device's shader-module census.
 *
 * A snapshot, so a caller cannot mutate the running totals, and `undefined`
 * when no cache has been constructed for the device yet — which a reader must
 * distinguish from a zeroed census, because the first means "not measured"
 * and the second means "measured, nothing compiled".
 *
 * @param device The device to read, or a nullish value for no device.
 * @returns A copy of the totals, or `undefined` when the device has none.
 */
export function getWebGPUShaderModuleCensus(
  device: GPUDevice | null | undefined,
): WebGPUShaderModuleCensus | undefined {
  const census = device ? censusByDevice.get(device) : undefined;
  return census === undefined ? undefined : { ...census };
}

/**
 * Pure lo-level key packing: `((defines >>> 0) * 0x100) + sourceId`, with
 * the string form `"<numericKey>#<salt>"` when a non-zero
 * `keySalt` is supplied. Exported so `WebGPUShaderModuleCacheSpec` can
 * pin the hi=0 key against the formula without reaching into cache
 * internals. Callers must validate ranges first — this helper only packs.
 *
 * @private
 */
export function computeShaderModuleCacheLoKey(
  sourceId: number,
  defines: number,
  keySalt = 0,
): number | string {
  // Multiplication, rather than a bitwise shift, is intentional: JavaScript
  // bitwise operators truncate to 32 bits and would discard define bits
  // 24-31 after reserving the low source-id byte.
  const numericKey = (defines >>> 0) * 0x100 + sourceId;
  return keySalt === 0 ? numericKey : `${numericKey}#${keySalt >>> 0}`;
}

export class WebGPUShaderModuleCache {
  private _device: GPUDevice;
  // Keys are exact numeric `(sourceId, full Uint32 defines)` identities for
  // the common, source-stable path. When a caller passes a non-zero
  // `keySalt` — a per-source content fingerprint, such as the metadata-class
  // hash for the generated `struct Metadata` chunk — the key becomes the
  // string `"<numericKey>#<salt>"`, so two callers sharing
  // `(sourceId, defines)` but supplying different source content do not alias
  // one compiled module. `keySalt === 0`, the default, keeps the
  // allocation-free numeric path.
  //
  // `_modules` is the `definesHi === 0` level of the two-level (hi, loKey)
  // scheme. Keeping it as its own field rather than an entry of
  // `_modulesByHi` keeps the hi=0 hot path down to one integer compare and a
  // single `Map.get`.
  private _modules = new Map<number | string, GPUShaderModule>();
  // Outer level for `definesHi !== 0` variants, keyed by the hi word. Lazily
  // created, so a caller that never passes a hi word never allocates it.
  private _modulesByHi: Map<
    number,
    Map<number | string, GPUShaderModule>
  > | null = null;
  private _modulesByExt: Map<
    number,
    Map<number, Map<number | string, GPUShaderModule>>
  > | null = null;
  private _modulesByExt2: Map<
    number,
    Map<number, Map<number, Map<number | string, GPUShaderModule>>>
  > | null = null;
  private _preprocessed = new Map<
    string,
    { readonly source: string; readonly processed: string }
  >();

  // The device's shared census record, resolved once here so the lookup path
  // never pays a WeakMap read.
  private _census: WebGPUShaderModuleCensus;

  constructor(device: GPUDevice) {
    this._device = device;
    this._census = censusForDevice(device);
  }

  /**
   * Fetch or create the shader module for `(sourceId, defines, definesHi)`.
   * Preprocesses the source string against the defines bitmasks on
   * miss, then caches the compiled `GPUShaderModule` keyed by a
   * compact safe integer. Subsequent calls for the same key are a single
   * `Map.get` (two for hi-word variants).
   *
   * @param sourceId `ShaderSourceId` integer identifying which source
   *   file this is. Must fit in the low 8 bits of the cache key.
   * @param source Raw WGSL source as imported from the `.wgsl` module.
   *   Build-time debug pragma stripping is already applied.
   * @param defines Active lo-word defines bitmask (`ShaderDefine` bits
   *   OR'd together). The complete Uint32 is retained. Pass `0` for no
   *   conditional blocks. Typed as `ShaderDefineLoMask` so a branded
   *   `ShaderDefineHi` bit passed here is a compile error.
   * @param label Devtools label for `createShaderModule`. Callers
   *   should include the define set in the label (see `prewarm`) for
   *   easier browser-side diagnostic output.
   * @param keySalt Optional per-source content fingerprint. When
   *   non-zero, it is folded into the cache key so two callers that share
   *   `(sourceId, defines)` but pass different `source` strings — two
   *   metadata classes whose generated `Metadata` chunk differs, say — get
   *   distinct compiled modules. Defaults to `0`, which leaves the numeric
   *   key unchanged.
   * @param definesHi Active hi-word defines bitmask,
   *   `ShaderDefineHi` bits OR'd together. Defaults to `0`, which keeps
   *   the lookup on the hi=0 hot path. Unlike `defines`, the hi
   *   word is a fresh namespace with no signed legacy, so only
   *   `0..0x7fffffff` is accepted (hi bit 31 is reserved — see
   *   `ShaderDefineHi`).
   * @param definesExt Optional third define word. Nonzero values select a
   *   separate lazy cache level; zero retains the historical lookup paths.
   */
  getOrCreate(
    sourceId: number,
    source: string,
    defines: ShaderDefineLoMask,
    label: string,
    keySalt = 0,
    definesHi: number = 0,
    definesExt: number = 0,
    definesExt2: number = 0,
  ): GPUShaderModule {
    if (!Number.isInteger(sourceId) || sourceId < 0 || sourceId > 0xff) {
      throw new RangeError("sourceId must be an integer in the range 0..255");
    }
    if (
      !Number.isInteger(defines) ||
      defines < -0x80000000 ||
      defines > 0xffffffff
    ) {
      throw new RangeError("defines must be a signed or unsigned Uint32 mask");
    }
    if (
      !Number.isInteger(definesHi) ||
      definesHi < 0 ||
      definesHi > 0x7fffffff
    ) {
      throw new RangeError(
        "definesHi must be an integer mask using hi-word bits 0..30 (bit 31 is reserved)",
      );
    }

    if (
      !Number.isInteger(definesExt) ||
      definesExt < 0 ||
      definesExt > 0x7fffffff
    ) {
      throw new RangeError(
        "definesExt must use integer bits 0..30; bit 31 is reserved",
      );
    }
    if (
      !Number.isInteger(definesExt2) ||
      definesExt2 < 0 ||
      definesExt2 > 0x7fffffff
    ) {
      throw new RangeError(
        "definesExt2 must use integer bits 0..30; bit 31 is reserved",
      );
    }
    const level = this._resolveLevel(definesHi, definesExt, definesExt2);

    const key = computeShaderModuleCacheLoKey(sourceId, defines, keySalt);
    let module = level.get(key);
    if (module !== undefined) {
      this._census.cacheHits++;
      return module;
    }

    const processed = this.getOrPreprocessWgsl(
      sourceId,
      source,
      defines,
      keySalt,
      definesHi,
      definesExt,
      definesExt2,
    );
    module = this._device.createShaderModule({ code: processed, label });
    // Counted at the one site that hands WGSL to the device, so the totals
    // cannot drift from what was actually compiled.
    const census = this._census;
    census.modulesCreated++;
    census.wgslBytes += processed.length;
    if (processed.length > census.largestWgslBytes) {
      census.largestWgslBytes = processed.length;
    }
    level.set(key, module);
    return module;
  }

  private _resolveLevel(
    definesHi: number,
    definesExt: number,
    definesExt2: number,
  ): Map<number | string, GPUShaderModule> {
    if (definesExt2 !== 0) {
      this._modulesByExt2 ??= new Map();
      let extWords = this._modulesByExt2.get(definesExt2);
      if (!extWords) {
        extWords = new Map();
        this._modulesByExt2.set(definesExt2, extWords);
      }
      let hiWords = extWords.get(definesExt);
      if (!hiWords) {
        hiWords = new Map();
        extWords.set(definesExt, hiWords);
      }
      let ext2Level = hiWords.get(definesHi);
      if (!ext2Level) {
        ext2Level = new Map();
        hiWords.set(definesHi, ext2Level);
      }
      return ext2Level;
    }
    if (definesExt !== 0) {
      this._modulesByExt ??= new Map();
      let words = this._modulesByExt.get(definesExt);
      if (!words) {
        words = new Map();
        this._modulesByExt.set(definesExt, words);
      }
      let extLevel = words.get(definesHi);
      if (!extLevel) {
        extLevel = new Map();
        words.set(definesHi, extLevel);
      }
      return extLevel;
    }
    if (definesHi === 0) {
      return this._modules;
    }
    let byHi = this._modulesByHi;
    if (byHi === null) {
      byHi = new Map();
      this._modulesByHi = byHi;
    }
    let hiLevel = byHi.get(definesHi);
    if (hiLevel === undefined) {
      hiLevel = new Map();
      byHi.set(definesHi, hiLevel);
    }
    return hiLevel;
  }

  /**
   * Cache and compile an already-preprocessed WGSL variant (for example, OIT
   * instrumented sources) against the module cache so every device shader
   * creation carries a `ShaderSourceId` and participates in the census.
   */
  createPreprocessedModule(
    sourceId: number,
    processedCode: string,
    defines: ShaderDefineLoMask,
    label: string,
    keySalt = 0,
    definesHi: number = 0,
    definesExt: number = 0,
    definesExt2: number = 0,
  ): GPUShaderModule {
    const level = this._resolveLevel(definesHi, definesExt, definesExt2);

    const key = computeShaderModuleCacheLoKey(sourceId, defines, keySalt);
    let module = level.get(key);
    if (module !== undefined) {
      this._census.cacheHits++;
      return module;
    }

    module = this._device.createShaderModule({ code: processedCode, label });
    const census = this._census;
    census.modulesCreated++;
    census.wgslBytes += processedCode.length;
    if (processedCode.length > census.largestWgslBytes) {
      census.largestWgslBytes = processedCode.length;
    }
    level.set(key, module);
    return module;
  }

  /**
   * Fetch or compute the preprocessed WGSL text for `(sourceId, defines,
   * definesHi, definesExt)` so augmented module variants (such as globe debug
   * fragments and hardware clip distances) can reuse the preprocessed base
   * shader without repeating line-by-line directive evaluation.
   */
  getOrPreprocessWgsl(
    sourceId: number,
    source: string,
    defines: ShaderDefineLoMask,
    keySalt = 0,
    definesHi: number = 0,
    definesExt: number = 0,
    definesExt2: number = 0,
  ): string {
    const loKey = computeShaderModuleCacheLoKey(sourceId, defines, keySalt);
    const cacheKey =
      definesHi === 0 && definesExt === 0 && definesExt2 === 0
        ? String(loKey)
        : definesExt2 === 0
          ? `${loKey}|${definesHi >>> 0}|${definesExt >>> 0}`
          : `${loKey}|${definesHi >>> 0}|${definesExt >>> 0}|${definesExt2 >>> 0}`;
    const existing = this._preprocessed.get(cacheKey);
    if (existing !== undefined && existing.source === source) {
      return existing.processed;
    }
    const processed = preprocess(
      source,
      defines,
      definesHi,
      definesExt,
      definesExt2,
    );
    this._preprocessed.set(cacheKey, { source, processed });
    return processed;
  }

  /**
   * Precompile a list of shader-module variants so the first-frame
   * render path doesn't pay for `createShaderModule` cost. Call at the
   * end of renderer `_initDevice` with the define sets that your first
   * 30 frames are known to exercise.
   *
   * Each entry is either a lo-word mask, which implies hi = 0, or a
   * `[definesLo, definesHi]` pair for a hi-word variant, whose label carries
   * both hex masks.
   *
   * Idempotent — already-cached entries are a no-op.
   */
  prewarm(
    sourceId: number,
    source: string,
    defineSets: readonly (number | readonly [number, number, number?])[],
    labelPrefix: string,
  ): void {
    for (let i = 0; i < defineSets.length; i++) {
      const entry = defineSets[i];
      const defines = typeof entry === "number" ? entry : entry[0];
      const definesHi = typeof entry === "number" ? 0 : entry[1];
      const definesExt = typeof entry === "number" ? 0 : (entry[2] ?? 0);
      const loHex = (defines >>> 0).toString(16).padStart(8, "0");
      let label =
        definesHi === 0
          ? `${labelPrefix} (defines=0x${loHex})`
          : `${labelPrefix} (defines=0x${loHex},hi=0x${(definesHi >>> 0)
              .toString(16)
              .padStart(8, "0")})`;
      if (definesExt !== 0) {
        label += ` ext=0x${definesExt.toString(16)}`;
      }
      this.getOrCreate(
        sourceId,
        source,
        defines,
        label,
        0,
        definesHi,
        definesExt,
      );
    }
  }

  /**
   * Diagnostic: number of compiled modules currently cached, across the
   * base level and every hi-word and extra-word level.
   */
  size(): number {
    let n = this._modules.size;
    if (this._modulesByHi !== null) {
      for (const level of this._modulesByHi.values()) {
        n += level.size;
      }
    }
    for (const words of this._modulesByExt?.values() ?? []) {
      for (const level of words.values()) {
        n += level.size;
      }
    }
    for (const extWords of this._modulesByExt2?.values() ?? []) {
      for (const hiWords of extWords.values()) {
        for (const level of hiWords.values()) {
          n += level.size;
        }
      }
    }
    return n;
  }

  /**
   * Drop all cached module references. Call on device loss; modules
   * tied to a destroyed device are unusable and keeping them rooted
   * blocks GC.
   *
   * The census is deliberately NOT reset: it records what was handed to the
   * device over its lifetime, and zeroing it here would erase the compile
   * history a reader is asking about at exactly the moment it matters.
   */
  destroy(): void {
    this._preprocessed.clear();
    this._modulesByExt2?.clear();
    this._modulesByExt2 = null;
    this._modulesByExt?.clear();
    this._modulesByExt = null;
    this._modules.clear();
    if (this._modulesByHi !== null) {
      this._modulesByHi.clear();
      this._modulesByHi = null;
    }
  }
}
