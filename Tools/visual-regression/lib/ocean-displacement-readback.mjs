/**
 * Reads the opt-in FFT ocean's displacement field back from the GPU, so two
 * runs of the ocean can be compared by what the compute chain produced and not
 * only by the picture.
 * @purpose Page-side readback of the FFT ocean's rgba16float displacement texture through a compute-shader copy (the texture has no COPY_SRC), returning a JSON-safe record with a sha-256 of the field and its statistics, plus the pure comparison and the kernel-identity verdict a probe records, and the same read at a later pinned clock (clock restored) with its own evolved-epoch verdict.
 * @status ACTIVE
 *
 * WHY A COMPUTE-SHADER COPY AND NOT `copyTextureToBuffer`. The displacement
 * texture is created on MAIN by `createComputeTexture`
 * (`Renderer/WebGPU/WebGPUOceanComputeChain.ts:188-201`, used for the field at
 * `:246-250`) with usage STORAGE_BINDING | TEXTURE_BINDING | COPY_DST and no
 * COPY_SRC, so `copyTextureToBuffer` on it is a WebGPU validation error (the
 * base tree adds COPY_SRC, `WebGPUOceanComputeChain.ts:286-297`, but the one
 * compute copy serves both trees). It
 * can still be bound as `texture_2d<f32>` (TEXTURE_BINDING), so this piece
 * binds it to a one-off compute pipeline whose WGSL does `textureLoad` over the
 * whole texture into a storage buffer, copies that to a MAP_READ buffer and
 * maps it. The engine is not changed for it: there is no engine debug readback
 * of the displacement (nothing outside the two ocean WebGPU files names
 * `displacementTexture`).
 *
 * THE LIMIT OF THE IDENTITY. The field is rgba16float. The compute chain
 * computes in f32 and the merge pass stores into f16, so two kernels that
 * differ by f32 rounding produce the same bytes unless a value falls across an
 * f16 rounding boundary. "Identical" here is identity at f16 resolution of an
 * f32 computation: it shows the two kernels give the same displacement as the
 * renderer sees it, and it cannot show they are bit-identical in f32. The hash
 * is taken over the f32 values the shader loads (each an exact f16 value).
 *
 * THE PRIVATE ACCESSOR. The field lives on
 * `scene.globe.water.ocean.primitive._webgpuCache.displacementTexture`.
 * `_webgpuCache` is the per-primitive state the FFT ocean renderer
 * (`Renderer/WebGPU/WebGPUOceanRenderer.ts`, declared `_webgpuCache?: unknown`
 * at `:165` (main `:133`), created at `:514-520` (main `:446-450`)) stores as
 * an `OceanCache` (`WebGPUOceanComputeChain.ts:77`, main `:71`: `initialized`, `frameNumber`,
 * `simulationSeconds`, `computePipelinesReady`, `computePipelinesFailed`,
 * `displacementTexture`). It is not public API; a rename there makes this
 * piece read `available: false` with a reason, never a wrong number. The wave
 * time comes from the frame clock and the ocean's `simulationEpoch`, and the
 * noise is a seeded xorshift (`WebGPUOceanComputeChain.ts:200-228`, main
 * `:159-186`), so two pages at one frozen clock and epoch compute the same field.
 *
 * AN ALL-ZERO FIELD IS NOT A MEASUREMENT. A chain that never ran leaves the
 * texture zero, and two zero fields are identical for any kernel. The record
 * carries `nonZero` (the count of non-zero values) and the comparison is not
 * `measured` when either field is all zero.
 *
 * RAW VALUES STAY OUT OF THE RECORD. A 256 x 256 rgba field is 262144 numbers,
 * megabytes of JSON per readback. The record carries the hash and statistics;
 * `includeValues: true` adds `values` (a plain array) for a probe that wants
 * `maxAbsDelta`, which {@link compareDisplacementReadbacks} reports only when
 * both records carry `values`.
 *
 * THE EVOLVED READBACK. At the rig's pinned clock the wave time is 0 and the
 * dispersion phase factor `exp(i w t)` of the time-evolution pass
 * (`Shaders/WebGPU/Ocean/OceanTimeSpectrum.wgsl`: `phase = w * params.time`) is
 * 1, so a t = 0 identity checks the inverse transform of the initial spectrum
 * and not of a time-evolved one. {@link readOceanDisplacementEvolved} moves the
 * frozen clock a fixed number of seconds forward through the kit's clock dial
 * (`lib/clock-steps.mjs` `pageSetClock`), reads the field there, and puts the
 * clock back; {@link evolvedKernelIdentityVerdict} judges the two kernels at
 * that later time, and only when the sea demonstrably moved.
 *
 * THE TWO READ PATHS. The texture itself decides the path: `layers` is the
 * texture's `depthOrArrayLayers`.
 * - `layers === 1` (the single-layer 2D field; MAIN: `createComputeTexture`
 *   at `WebGPUOceanComputeChain.ts:188`, the field at `:246`): `texture_2d<f32>`,
 *   the default `createView()`, `@workgroup_size(8, 8)`, dispatch
 *   `(ceil(w/8), ceil(h/8))`. A `depthOrArrayLayers` that is not a finite
 *   number reads as 1 only when `texture.dimension` is "2d" or absent.
 * - `layers > 1` (TIP: 256 x 256 x 3 layers, 9 mips, rgba16float, with
 *   COPY_SRC, `WebGPUOceanComputeChain.ts:286-297`): the default view of such a
 *   texture is "2d-array" (WebGPU, resolving GPUTextureViewDescriptor
 *   defaults) and a bind group whose view dimension differs from the layout's
 *   `viewDimension` (derived from the WGSL type under `layout: "auto"`) is a
 *   validation error, so this path binds `texture_2d_array<f32>` to the view
 *   `{dimension: "2d-array", baseMipLevel: 0, mipLevelCount: 1,
 *   baseArrayLayer: 0, arrayLayerCount: layers}`, runs
 *   `@workgroup_size(8, 8, 1)` with `textureNumLayers`, dispatches
 *   `(ceil(w/8), ceil(h/8), layers)` and writes index `(z * h + y) * w + x`.
 *   Buffers are `w * h * layers * 16` bytes.
 * The record carries `layers`, `viewDimension`, `layerHashes` (sha-256 of each
 * layer's f32 values), `hash` (over all layers in layer order, so for one
 * layer `hash === layerHashes[0]`), `layerStats` (per layer: min, max, mean,
 * nonZero, nonFinite and, per channel, mean / population variance / min / max;
 * `y` is channel 1, the height: TIP `Shaders/WebGPU/Ocean/OceanMerge.wgsl:100-106`
 * stores `(-lambda dx, dy, -lambda dz, foam)`, MAIN `OceanMerge.wgsl:88-89`
 * stores `(lambda dx, dy, lambda dz, foam)`) and, for the displacement field,
 * `hs` (`4 * sqrt(y.variance)` per layer, and `4 * sqrt(sum of y.variance)`
 * combined; null for foam). The whole-field min / max / mean / nonZero /
 * nonFinite run over all layers.
 *
 * WHICH EAST. The field's layout is the ocean PATCH's own frame, not true east: a
 * texel's x and y are the cascade's texture coordinate u and v, which the
 * surface shader takes from the point's metres along the patch's `east` and
 * `north` axes from the anchor (`Shaders/WebGPU/Ocean/OceanSurface.wgsl:131-134`,
 * `:564`), and channels x and z of a texel are the horizontal displacement along
 * those same two axes (`:573-574`, `:582-587`). The axes are the primitive's
 * `_east` / `_north` (`Scene/OceanSurfacePrimitive.js:642-644`), which are the true
 * east and north at the first anchor and, after each carried rebase, the
 * outgoing east carried into the new tangent plane and turned from true east by
 * the meridian convergence (`:520-535`). No comparison here relates a texel
 * position, a layer's orientation or a channel to a geographic direction: every
 * verdict compares fields with fields, at the same patch frame and clock.
 *
 * THE FOAM FIELD. `field: "foam"` reads the latest foam layer set,
 * `cache.foamHistory[cache.activeFoamIndex === 1 ? 1 : 0]` (TIP
 * `WebGPUOceanComputeChain.ts:91, 103, 307-311, 830-840`). MAIN has no
 * `foamHistory`, so the read is `available: false` with a reason.
 *
 * DID THE CHAIN RUN. `frameNumber` advances on skipped frames too (TIP
 * `WebGPUOceanRenderer.ts:763`), so it does not prove a dispatch. `chainRan`
 * names its rule. `"dispatch"` where the cache object has a `hasValidBake`
 * key (TIP `WebGPUOceanComputeChain.ts:88-90`, initialised false / NaN at
 * `WebGPUOceanRenderer.ts:336-337`, set after a dispatch at `:758-760`, with
 * the skip decided at `:634-642`: a frame is skipped only when the bake is
 * valid, no parameter is dirty, the kernel is the one last dispatched, the
 * scene clock gave a time and it is within 1e-6 s of the last dispatch): pass
 * iff `hasValidBake === true` and
 * `|lastDispatchedTime - simulationSeconds * timeSpeed| <= 1e-6`
 * (`timeSpeed = primitive._timeSpeed ?? 1`, `:634-635`) and, where the cache
 * carries `lastDispatchedKernel` (`WebGPUOceanComputeChain.ts:90`, set at
 * `WebGPUOceanRenderer.ts:760`), that kernel is the one the primitive selects
 * (`pingpong` only when it says so exactly, else `stockham`,
 * `WebGPUOceanComputeChain.ts:58-60`): a field read before the selected kernel
 * ever dispatched is the other kernel's field, and two such reads would be
 * "identical" for the wrong reason. `"frame"` otherwise
 * (MAIN dispatches every frame, MAIN `WebGPUOceanRenderer.ts:640-666`): pass
 * iff `frameNumber > 0`. A failing `chainRan` makes the record
 * `available: false` and stays in the record.
 *
 * ENGINE FIELDS READ (TIP file:line; MAIN where it differs).
 * - `primitive.ifftKernel`, `primitive._webgpuCache` (`OceanCache`,
 *   TIP `WebGPUOceanComputeChain.ts:77`, MAIN `:71`).
 * - `cache.frameNumber`, `simulationSeconds`, `computePipelinesReady`,
 *   `computePipelinesFailed`, `displacementTexture`: both trees.
 * - `cache.hasValidBake`, `lastDispatchedTime`, `lastDispatchedKernel`,
 *   `activeFoamIndex`, `foamHistory`: TIP (`WebGPUOceanComputeChain.ts:88-91,
 *   103`); `hasValidBake` is absent on MAIN, which selects the "frame" rule.
 * - `primitive._timeSpeed` (`WebGPUOceanRenderer.ts:634-635`),
 *   `primitive._patchLength` and `primitive._cascadeLengths`
 *   (`WebGPUOceanRenderer.ts:604-621`; `_cascadeLengths` is absent on MAIN, so
 *   `cascadeLengths.resolved` is null there). `cascadeLengths` is
 *   `{raw, patchLength, resolved, rule}`: `resolved` copies the renderer's
 *   rule with `DEFAULT_CASCADE_LENGTHS = [250, 42, 7]`
 *   (`WebGPUOceanComputeChain.ts:45`).
 * - `primitive._fftComputeActive` (TIP `Scene/OceanSurfacePrimitive.js:686-691`,
 *   MAIN `:532-535`)
 *   is recorded as `fftComputeActive` when boolean, else null; it is never
 *   judged here.
 * - `texture.format`, `width`, `height`, `sampleCount`, `depthOrArrayLayers`,
 *   `dimension` (GPUTexture attributes).
 *
 * LIMITS. Only mip 0 is read (the view has `mipLevelCount: 1`); values are at
 * f16 resolution (see above); the foam field exists on TIP only.
 *
 * @module Tools/visual-regression/lib/ocean-displacement-readback
 */

import { CLOCK_STEPS_MODULE_URL, pageSetClock } from "./clock-steps.mjs";

/** The accessor the record names; the engine's private ocean state. */
export const OCEAN_DISPLACEMENT_ACCESSOR =
  "primitive._webgpuCache.displacementTexture";

/** The fields the readback can read. */
export const OCEAN_READBACK_FIELDS = ["displacement", "foam"];

/** The default number of frames rendered before the readback. */
export const OCEAN_READBACK_DEFAULT_FRAMES = 8;

/**
 * PAGE SIDE. Render `frames` frames at the frozen clock, then read the FFT
 * ocean's displacement texture back. Never throws: every unavailable path is
 * `available: false` with a `reason`. Self-contained (it is passed to
 * `page.evaluate`): no imports, no closures over this module.
 *
 * `args.field` is `"displacement"` (the default) or `"foam"`.
 *
 * @param {{frames?: number, includeValues?: boolean, field?: string}} [args]
 * @returns {Promise<{available: boolean, reason?: string, accessor: string,
 *   field: string, format: string|null, width: number|null,
 *   height: number|null, sampleCount: number|null, layers: number|null,
 *   viewDimension: string|null, hash: string|null,
 *   layerHashes: string[]|null, min: number|null, max: number|null,
 *   mean: number|null, nonFinite: number|null, nonZero: number|null,
 *   layerStats: object[]|null, hs: object|null, kernel: string|null,
 *   frameNumber: number|null, simulationSeconds: number|null,
 *   computePipelinesReady: boolean|null, cascadeLengths: object|null,
 *   chainRan: object|null, fftComputeActive: boolean|null,
 *   values?: number[]}>}
 */
export async function pageReadOceanDisplacement(args) {
  const frames = Math.max(0, Math.floor(Number(args && args.frames) || 0));
  const includeValues = !!(args && args.includeValues);
  const requestedField =
    args && args.field !== undefined ? args.field : "displacement";
  const field = requestedField === "foam" ? "foam" : "displacement";
  const record = {
    available: false,
    accessor:
      field === "foam"
        ? "primitive._webgpuCache.foamHistory[activeFoamIndex]"
        : "primitive._webgpuCache.displacementTexture",
    field,
    format: null,
    width: null,
    height: null,
    sampleCount: null,
    layers: null,
    viewDimension: null,
    hash: null,
    layerHashes: null,
    min: null,
    max: null,
    mean: null,
    nonFinite: null,
    nonZero: null,
    layerStats: null,
    hs: null,
    kernel: null,
    frameNumber: null,
    simulationSeconds: null,
    computePipelinesReady: null,
    cascadeLengths: null,
    chainRan: null,
    fftComputeActive: null,
  };
  const unavailable = (reason) => ({ ...record, available: false, reason });
  const messageOf = (error) =>
    String(error && error.message ? error.message : error);
  const root = /** @type {any} */ (globalThis);

  if (requestedField !== "displacement" && requestedField !== "foam") {
    return unavailable(
      `the field must be "displacement" or "foam", got ${String(requestedField)}`,
    );
  }
  const viewer = root.viewer;
  const scene = viewer && viewer.scene;
  const context = scene && scene.context;
  if (!scene || !context) {
    return unavailable("the page has no viewer.scene.context");
  }
  if (!context.isWebGPU) {
    return unavailable("the FFT ocean's displacement texture is WebGPU-only");
  }
  const globe = scene.globe;
  const water = globe && globe.water;
  const ocean = water && water.ocean;
  if (!ocean) {
    return unavailable("the globe exposes no water.ocean facade");
  }
  const primitive = ocean.primitive;
  if (primitive === undefined || primitive === null) {
    return unavailable(
      "no ocean primitive exists (water.ocean.enabled is not on)",
    );
  }
  record.kernel =
    typeof primitive.ifftKernel === "string" ? primitive.ifftKernel : null;

  try {
    for (let i = 0; i < frames; i++) {
      scene.render(viewer.clock.currentTime);
      await new Promise((resolve) => requestAnimationFrame(resolve));
    }
  } catch (error) {
    return unavailable(`rendering ${frames} frames threw: ${messageOf(error)}`);
  }

  // The cascade domain lengths the renderer resolves from the primitive.
  const DEFAULT_CASCADE_LENGTHS = [250, 42, 7];
  const rawCascades = primitive._cascadeLengths;
  const rawList =
    rawCascades !== undefined &&
    rawCascades !== null &&
    typeof rawCascades === "object" &&
    Number.isFinite(rawCascades.length)
      ? Array.from(rawCascades)
      : null;
  let resolvedCascades = null;
  if (rawList !== null) {
    const patch = primitive._patchLength ?? DEFAULT_CASCADE_LENGTHS[0];
    resolvedCascades = [
      rawList.length >= 1 && rawList[0] > 0
        ? patch !== DEFAULT_CASCADE_LENGTHS[0] &&
          rawList[0] === DEFAULT_CASCADE_LENGTHS[0]
          ? patch
          : rawList[0]
        : patch,
      rawList.length >= 2 && rawList[1] > 0
        ? rawList[1]
        : DEFAULT_CASCADE_LENGTHS[1],
      rawList.length >= 3 && rawList[2] > 0
        ? rawList[2]
        : DEFAULT_CASCADE_LENGTHS[2],
    ];
  }
  record.cascadeLengths = {
    raw: rawList,
    patchLength: Number.isFinite(primitive._patchLength)
      ? primitive._patchLength
      : null,
    resolved: resolvedCascades,
    rule: "WebGPUOceanRenderer.ts:604-621 with DEFAULT_CASCADE_LENGTHS [250, 42, 7] (WebGPUOceanComputeChain.ts:45)",
  };
  record.fftComputeActive =
    typeof primitive._fftComputeActive === "boolean"
      ? primitive._fftComputeActive
      : null;

  const cache = primitive._webgpuCache;
  if (!cache || typeof cache !== "object") {
    return unavailable(
      `the ocean primitive has no _webgpuCache after ${frames} frames`,
    );
  }
  record.frameNumber = Number.isFinite(cache.frameNumber)
    ? cache.frameNumber
    : null;
  record.simulationSeconds = Number.isFinite(cache.simulationSeconds)
    ? cache.simulationSeconds
    : null;
  record.computePipelinesReady =
    typeof cache.computePipelinesReady === "boolean"
      ? cache.computePipelinesReady
      : null;
  if (cache.computePipelinesFailed === true) {
    return unavailable("the ocean compute pipelines failed to build");
  }
  if (cache.computePipelinesReady !== true) {
    return unavailable(
      `the ocean compute pipelines were not ready after ${frames} frames`,
    );
  }
  // Did the compute chain run for the wave time the cache holds? A cache with
  // a `hasValidBake` key skips its dispatch while scene time is unchanged
  // (`frameNumber` still advances), so the dispatch rule compares the last
  // dispatched time with the current wave time; a cache without the key
  // dispatches every frame, so a frame count proves the run.
  const timeSpeed = primitive._timeSpeed ?? 1;
  const waveTime = Number.isFinite(cache.simulationSeconds)
    ? cache.simulationSeconds * timeSpeed
    : Number.NaN;
  const dispatchRule = "hasValidBake" in cache;
  // The kernel the renderer resolves from the primitive: "pingpong" only when
  // it says so exactly (WebGPUOceanComputeChain.ts:58-60).
  const selectedKernel =
    primitive.ifftKernel === "pingpong" ? "pingpong" : "stockham";
  const chainRan = {
    rule: dispatchRule ? "dispatch" : "frame",
    pass: false,
    hasValidBake:
      typeof cache.hasValidBake === "boolean" ? cache.hasValidBake : null,
    lastDispatchedTime: Number.isFinite(cache.lastDispatchedTime)
      ? cache.lastDispatchedTime
      : null,
    waveTime: Number.isFinite(waveTime) ? waveTime : null,
    lastDispatchedKernel:
      typeof cache.lastDispatchedKernel === "string"
        ? cache.lastDispatchedKernel
        : null,
    selectedKernel,
  };
  record.chainRan = chainRan;
  if (dispatchRule) {
    if (cache.hasValidBake !== true) {
      chainRan.reason =
        "the ocean cache holds no valid bake (no compute dispatch has completed)";
    } else if (!Number.isFinite(waveTime)) {
      chainRan.reason = `the wave time is not finite (simulationSeconds ${String(cache.simulationSeconds)}, timeSpeed ${String(timeSpeed)})`;
    } else if (!Number.isFinite(cache.lastDispatchedTime)) {
      chainRan.reason = "the ocean cache records no dispatched time";
    } else if (Math.abs(cache.lastDispatchedTime - waveTime) > 1e-6) {
      chainRan.reason = `the last compute dispatch was at wave time ${cache.lastDispatchedTime}, not the current ${waveTime}`;
    } else if (
      typeof cache.lastDispatchedKernel === "string" &&
      cache.lastDispatchedKernel !== selectedKernel
    ) {
      chainRan.reason = `the last compute dispatch ran the ${cache.lastDispatchedKernel} kernel, not the selected ${selectedKernel}`;
    } else {
      chainRan.pass = true;
    }
  } else if (!(cache.frameNumber > 0)) {
    chainRan.reason = "the ocean compute chain has not run a frame";
  } else {
    chainRan.pass = true;
  }
  if (!chainRan.pass) {
    return unavailable(chainRan.reason);
  }
  let texture;
  if (field === "foam") {
    const history = cache.foamHistory;
    if (!history || typeof history !== "object") {
      return unavailable(
        "the ocean cache has no foamHistory (the foam field is not present on this tree)",
      );
    }
    texture = history[cache.activeFoamIndex === 1 ? 1 : 0];
  } else {
    texture = cache.displacementTexture;
  }
  if (!texture) {
    return unavailable(
      field === "foam"
        ? "the ocean cache has no foam texture to read"
        : "the ocean cache has no displacementTexture",
    );
  }
  record.format = typeof texture.format === "string" ? texture.format : null;
  record.width = Number.isFinite(texture.width) ? texture.width : null;
  record.height = Number.isFinite(texture.height) ? texture.height : null;
  record.sampleCount = Number.isFinite(texture.sampleCount)
    ? texture.sampleCount
    : null;
  if (record.format !== "rgba16float") {
    return unavailable(
      `the ${field} texture is ${record.format}, not rgba16float`,
    );
  }
  if (!(record.width > 0) || !(record.height > 0)) {
    return unavailable(`the ${field} texture has no size`);
  }
  // The texture decides the read path: a texture with more than one array
  // layer is bound as a 2d-array, a single-layer one as a plain 2d. A layer
  // count that is not a number reads as one only for a 2d texture.
  const textureDimension =
    typeof texture.dimension === "string" ? texture.dimension : null;
  let layers = texture.depthOrArrayLayers;
  if (!Number.isFinite(layers)) {
    if (textureDimension !== null && textureDimension !== "2d") {
      return unavailable(
        `the ${field} texture is ${textureDimension} with no layer count`,
      );
    }
    layers = 1;
  }
  if (textureDimension !== null && textureDimension !== "2d") {
    return unavailable(`the ${field} texture is ${textureDimension}, not 2d`);
  }
  if (!Number.isInteger(layers) || layers < 1) {
    return unavailable(
      `the ${field} texture has ${String(layers)} array layers`,
    );
  }
  record.layers = layers;
  record.viewDimension = layers > 1 ? "2d-array" : "2d";
  const device = context.device;
  if (!device || typeof device.createShaderModule !== "function") {
    return unavailable("the WebGPU context exposes no device");
  }

  const width = record.width;
  const height = record.height;
  const layerFloats = width * height * 4;
  const byteLength = width * height * layers * 16;
  const usage = root.GPUBufferUsage;
  const mapMode = root.GPUMapMode;
  if (!usage || !mapMode) {
    return unavailable("the page has no GPUBufferUsage / GPUMapMode");
  }
  // The single-layer shader and the 2d-array shader bind different texture
  // types: a view whose dimension differs from the type the shader declares
  // is a validation error.
  const code2d = `
@group(0) @binding(0) var src : texture_2d<f32>;
@group(0) @binding(1) var<storage, read_write> dst : array<vec4<f32>>;
@compute @workgroup_size(8, 8)
fn main(@builtin(global_invocation_id) id : vec3<u32>) {
  let dims = textureDimensions(src);
  if (id.x >= dims.x || id.y >= dims.y) { return; }
  dst[id.y * dims.x + id.x] = textureLoad(src, vec2<i32>(i32(id.x), i32(id.y)), 0);
}
`;
  const codeArray = `
@group(0) @binding(0) var src : texture_2d_array<f32>;
@group(0) @binding(1) var<storage, read_write> dst : array<vec4<f32>>;
@compute @workgroup_size(8, 8, 1)
fn main(@builtin(global_invocation_id) id : vec3<u32>) {
  let dims = textureDimensions(src);
  let count = textureNumLayers(src);
  if (id.x >= dims.x || id.y >= dims.y || id.z >= count) { return; }
  dst[(id.z * dims.y + id.y) * dims.x + id.x] = textureLoad(src, vec2<i32>(i32(id.x), i32(id.y)), i32(id.z), 0);
}
`;
  const code = layers > 1 ? codeArray : code2d;
  let storage = null;
  let readback = null;
  let scopePushed = false;
  try {
    device.pushErrorScope("validation");
    scopePushed = true;
    const module = device.createShaderModule({
      label: "OceanDisplacementReadback",
      code,
    });
    const pipeline = device.createComputePipeline({
      label: "OceanDisplacementReadback",
      layout: "auto",
      compute: { module, entryPoint: "main" },
    });
    storage = device.createBuffer({
      label: "OceanDisplacementReadback storage",
      size: byteLength,
      usage: usage.STORAGE | usage.COPY_SRC,
    });
    readback = device.createBuffer({
      label: "OceanDisplacementReadback map",
      size: byteLength,
      usage: usage.MAP_READ | usage.COPY_DST,
    });
    const bindGroup = device.createBindGroup({
      label: "OceanDisplacementReadback",
      layout: pipeline.getBindGroupLayout(0),
      entries: [
        {
          binding: 0,
          resource:
            layers > 1
              ? texture.createView({
                  dimension: "2d-array",
                  baseMipLevel: 0,
                  mipLevelCount: 1,
                  baseArrayLayer: 0,
                  arrayLayerCount: layers,
                })
              : texture.createView(),
        },
        { binding: 1, resource: { buffer: storage } },
      ],
    });
    const encoder = device.createCommandEncoder({
      label: "OceanDisplacementReadback",
    });
    const pass = encoder.beginComputePass();
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, bindGroup);
    if (layers > 1) {
      pass.dispatchWorkgroups(
        Math.ceil(width / 8),
        Math.ceil(height / 8),
        layers,
      );
    } else {
      pass.dispatchWorkgroups(Math.ceil(width / 8), Math.ceil(height / 8));
    }
    pass.end();
    encoder.copyBufferToBuffer(storage, 0, readback, 0, byteLength);
    device.queue.submit([encoder.finish()]);
    const validation = await device.popErrorScope();
    scopePushed = false;
    if (validation) {
      return unavailable(
        `GPU validation error during the readback: ${messageOf(validation)}`,
      );
    }
    await readback.mapAsync(mapMode.READ);
    const floats = new Float32Array(readback.getMappedRange().slice(0));
    readback.unmap();

    if (floats.length !== layerFloats * layers) {
      return unavailable(
        `the readback holds ${floats.length} values, expected ${layerFloats * layers}`,
      );
    }
    const hex = (digest) =>
      Array.from(new Uint8Array(digest))
        .map((b) => b.toString(16).padStart(2, "0"))
        .join("");
    // Statistics of one layer: over all four channels, and per channel
    // (population variance, two passes over the finite values).
    const statsOf = (layer) => {
      const start = layer * layerFloats;
      const end = start + layerFloats;
      let min = Infinity;
      let max = -Infinity;
      let sum = 0;
      let finite = 0;
      let nonFinite = 0;
      let nonZero = 0;
      const channels = [0, 1, 2, 3].map(() => ({
        count: 0,
        sum: 0,
        min: Infinity,
        max: -Infinity,
      }));
      for (let i = start; i < end; i++) {
        const v = floats[i];
        if (!Number.isFinite(v)) {
          nonFinite++;
          continue;
        }
        if (v !== 0) {
          nonZero++;
        }
        if (v < min) min = v;
        if (v > max) max = v;
        sum += v;
        finite++;
        const channel = channels[(i - start) & 3];
        channel.count++;
        channel.sum += v;
        if (v < channel.min) channel.min = v;
        if (v > channel.max) channel.max = v;
      }
      const squares = [0, 0, 0, 0];
      for (let i = start; i < end; i++) {
        const v = floats[i];
        if (Number.isFinite(v)) {
          const c = (i - start) & 3;
          const d = v - channels[c].sum / channels[c].count;
          squares[c] += d * d;
        }
      }
      const channelStats = channels.map((channel, c) => ({
        mean: channel.count > 0 ? channel.sum / channel.count : null,
        variance: channel.count > 0 ? squares[c] / channel.count : null,
        min: channel.count > 0 ? channel.min : null,
        max: channel.count > 0 ? channel.max : null,
      }));
      return {
        layer,
        min: finite > 0 ? min : null,
        max: finite > 0 ? max : null,
        mean: finite > 0 ? sum / finite : null,
        nonZero,
        nonFinite,
        channels: channelStats,
        y: channelStats[1],
        sum,
        finite,
      };
    };
    const perLayer = [];
    for (let layer = 0; layer < layers; layer++) {
      perLayer.push(statsOf(layer));
    }
    let min = Infinity;
    let max = -Infinity;
    let sum = 0;
    let finite = 0;
    let nonFinite = 0;
    let nonZero = 0;
    for (const stats of perLayer) {
      if (stats.finite > 0) {
        min = Math.min(min, stats.min);
        max = Math.max(max, stats.max);
      }
      sum += stats.sum;
      finite += stats.finite;
      nonFinite += stats.nonFinite;
      nonZero += stats.nonZero;
    }
    const layerStats = perLayer.map((stats) => ({
      layer: stats.layer,
      min: stats.min,
      max: stats.max,
      mean: stats.mean,
      nonZero: stats.nonZero,
      nonFinite: stats.nonFinite,
      channels: stats.channels,
      y: stats.y,
    }));
    const layerHashes = [];
    for (let layer = 0; layer < layers; layer++) {
      layerHashes.push(
        hex(
          await root.crypto.subtle.digest(
            "SHA-256",
            floats.subarray(layer * layerFloats, (layer + 1) * layerFloats),
          ),
        ),
      );
    }
    const hash = hex(await root.crypto.subtle.digest("SHA-256", floats.buffer));
    // Significant wave height of the displacement field: four standard
    // deviations of the height channel, per layer and for the layers summed
    // as independent cascades. Not defined for the foam field.
    const hs =
      field === "displacement" &&
      layerStats.every((stats) => stats.y.variance !== null)
        ? {
            perLayer: layerStats.map(
              (stats) => 4 * Math.sqrt(stats.y.variance),
            ),
            combined:
              4 *
              Math.sqrt(
                layerStats.reduce(
                  (total, stats) => total + stats.y.variance,
                  0,
                ),
              ),
          }
        : null;
    const result = {
      ...record,
      available: true,
      hash,
      layerHashes,
      min: finite > 0 ? min : null,
      max: finite > 0 ? max : null,
      mean: finite > 0 ? sum / finite : null,
      nonFinite,
      nonZero,
      layerStats,
      hs,
    };
    if (includeValues) {
      result.values = Array.from(floats);
    }
    return result;
  } catch (error) {
    return unavailable(`the displacement readback threw: ${messageOf(error)}`);
  } finally {
    if (scopePushed) {
      try {
        await device.popErrorScope();
      } catch (error) {
        // The scope is only popped to keep the device's stack balanced.
      }
    }
    for (const buffer of [storage, readback]) {
      try {
        if (buffer) {
          buffer.destroy();
        }
      } catch (error) {
        // A buffer already lost with its device has nothing left to free.
      }
    }
  }
}

/**
 * NODE SIDE. Read the displacement field on `page` (see
 * {@link pageReadOceanDisplacement}).
 *
 * @param {{evaluate: Function}} page
 * @param {{frames?: number, includeValues?: boolean, field?: string}} [options]
 *   `field` is `"displacement"` (default) or `"foam"`.
 * @returns {Promise<object>} The page record.
 * @throws {TypeError} For `frames` that is not a non-negative integer, or a
 *   `field` that is neither of the two names.
 */
export function readOceanDisplacement(
  page,
  {
    frames = OCEAN_READBACK_DEFAULT_FRAMES,
    includeValues = false,
    field = "displacement",
  } = {},
) {
  if (!Number.isInteger(frames) || frames < 0) {
    throw new TypeError(
      `readOceanDisplacement: frames must be a non-negative integer, got ${String(frames)}`,
    );
  }
  if (!OCEAN_READBACK_FIELDS.includes(field)) {
    throw new TypeError(
      `readOceanDisplacement: field must be one of ${OCEAN_READBACK_FIELDS.join(", ")}, got ${String(field)}`,
    );
  }
  // The page defaults to the displacement field, so only a named field is sent.
  return page.evaluate(
    pageReadOceanDisplacement,
    field === "displacement"
      ? { frames, includeValues }
      : { frames, includeValues, field },
  );
}

/**
 * PURE. The record with its raw `values` kept for the comparison but left out
 * of any JSON it is written into (made non-enumerable), so a probe can read
 * the field with values, diagnose a mismatch, and not write ~1 MB of floats
 * into its report. Returns the same record.
 *
 * @param {object} record A readback record.
 * @returns {object}
 */
export function keepValuesOutOfReport(record) {
  if (record && Array.isArray(record.values)) {
    Object.defineProperty(record, "values", {
      value: record.values,
      enumerable: false,
      writable: true,
      configurable: true,
    });
  }
  return record;
}

/**
 * PURE. Compare two readback records.
 *
 * `measured` is true only when both are `available`, carry a hash, have equal
 * width, height and format, were read at the SAME finite `simulationSeconds`
 * (a wave-time mismatch is not a kernel disagreement), and neither field is
 * all zero (see the header). `identical` is hash equality and is false
 * whenever `measured` is false. `maxAbsDelta` and `differingValues` (how
 * many of the values differ) are present only when both records carry
 * `values` of equal length.
 *
 * @param {object} a
 * @param {object} b
 * @returns {{measured: boolean, identical: boolean, reason?: string,
 *   hashA: string|null, hashB: string|null, kernelA: string|null,
 *   kernelB: string|null, maxAbsDelta?: number, layersIdentical?: boolean[]}}
 *   Records of different `layers` are not measured; `layersIdentical` (one
 *   flag per layer) is present when both carry `layerHashes` of equal length.
 */
export function compareDisplacementReadbacks(a, b) {
  const base = {
    hashA: a && typeof a.hash === "string" ? a.hash : null,
    hashB: b && typeof b.hash === "string" ? b.hash : null,
    kernelA: a && typeof a.kernel === "string" ? a.kernel : null,
    kernelB: b && typeof b.kernel === "string" ? b.kernel : null,
  };
  const notMeasured = (reason) => ({
    measured: false,
    identical: false,
    reason,
    ...base,
  });
  for (const [name, record] of [
    ["A", a],
    ["B", b],
  ]) {
    if (!record || record.available !== true) {
      return notMeasured(
        `readback ${name} is unavailable${record && record.reason ? `: ${record.reason}` : ""}`,
      );
    }
    if (typeof record.hash !== "string" || record.hash === "") {
      return notMeasured(`readback ${name} carries no hash`);
    }
  }
  for (const key of ["width", "height", "format"]) {
    if (a[key] !== b[key]) {
      return notMeasured(
        `the readbacks differ in ${key}: ${String(a[key])} vs ${String(b[key])}`,
      );
    }
  }
  if (a.layers !== b.layers) {
    return notMeasured(
      `the readbacks differ in layers: ${String(a.layers)} vs ${String(b.layers)}`,
    );
  }
  if (
    !Number.isFinite(a.simulationSeconds) ||
    !Number.isFinite(b.simulationSeconds)
  ) {
    return notMeasured(
      `a readback carries no wave time (simulationSeconds ${String(a.simulationSeconds)} vs ${String(b.simulationSeconds)})`,
    );
  }
  if (a.simulationSeconds !== b.simulationSeconds) {
    return notMeasured(
      `the readbacks were taken at different wave times: simulationSeconds ${a.simulationSeconds} vs ${b.simulationSeconds}`,
    );
  }
  for (const [name, record] of [
    ["A", a],
    ["B", b],
  ]) {
    if (!(record.nonZero > 0)) {
      return notMeasured(
        `readback ${name} is an all-zero field (the compute chain produced nothing to compare)`,
      );
    }
  }
  const result = {
    measured: true,
    identical: a.hash === b.hash,
    ...base,
  };
  if (
    Array.isArray(a.layerHashes) &&
    Array.isArray(b.layerHashes) &&
    a.layerHashes.length === b.layerHashes.length
  ) {
    result.layersIdentical = a.layerHashes.map(
      (hash, layer) => hash === b.layerHashes[layer],
    );
  }
  if (
    Array.isArray(a.values) &&
    Array.isArray(b.values) &&
    a.values.length === b.values.length
  ) {
    let maxAbsDelta = 0;
    let differingValues = 0;
    for (let i = 0; i < a.values.length; i++) {
      if (!Object.is(a.values[i], b.values[i])) {
        differingValues++;
      }
      const delta = Math.abs(a.values[i] - b.values[i]);
      if (delta > maxAbsDelta || Number.isNaN(delta)) {
        maxAbsDelta = delta;
      }
    }
    result.maxAbsDelta = maxAbsDelta;
    result.differingValues = differingValues;
  }
  return result;
}

/**
 * PURE. The verdict row for the kernel-identity check: the two legs ran
 * different kernels over the same wave time and produced the same displacement
 * field (at f16 resolution, see the header).
 *
 * `pass` only when the comparison is measured, identical, and the two records
 * name two different kernels: a comparison of one kernel with itself shows
 * determinism, not that the kernels agree, so it is `notRun`. A comparison
 * that is not measured is `notRun: true` and never a pass.
 *
 * @param {string} idPrefix
 * @param {object} a The first leg's readback.
 * @param {object} b The second leg's readback.
 * @returns {{id: string, pass: boolean, notRun?: true, reason?: string,
 *   comparison: object}} Every `notRun` row carries the comparison's `reason`
 *   at the top level too.
 */
export function kernelIdentityVerdict(idPrefix, a, b) {
  const comparison = compareDisplacementReadbacks(a, b);
  const id = `${idPrefix}:ifft-kernel-identity`;
  if (!comparison.measured) {
    return {
      id,
      pass: false,
      notRun: true,
      reason: comparison.reason,
      comparison,
    };
  }
  if (
    comparison.kernelA === null ||
    comparison.kernelB === null ||
    comparison.kernelA === comparison.kernelB
  ) {
    const reason = `the legs do not run two different kernels (${String(comparison.kernelA)} vs ${String(comparison.kernelB)})`;
    return {
      id,
      pass: false,
      notRun: true,
      reason,
      comparison: { ...comparison, reason },
    };
  }
  return { id, pass: comparison.identical, comparison };
}

/**
 * The default advance, in seconds, of the evolved readback's clock. Thirty
 * seconds: long enough that every wave the field carries has turned through
 * many radians of dispersion phase (the fundamental of a patch of length L has
 * angular frequency sqrt(2 pi g / L), about 0.25 rad/s at L = 1000 m and
 * about 0.8 rad/s at L = 100 m, so 7 to 24 rad, and the shorter waves far
 * more), so the field cannot sit near its t = 0 value, and short enough that
 * the f32 phase `w * t` the compute pass forms stays well inside f32's exact
 * range. A whole number so the wave time it produces (a difference of
 * JulianDate seconds) is exact.
 */
export const OCEAN_EVOLVED_ADVANCE_SECONDS = 30;

/** Two wave times closer than this are the same instant (JulianDate rounding). */
const WAVE_TIME_TOLERANCE_SECONDS = 1e-6;

const ISO_INSTANT =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;

/**
 * PURE. The ISO instant `advanceSeconds` after `clockIso`, in UTC.
 *
 * @param {string} clockIso An ISO-8601 instant with a zone designator (the
 *   rig's pinned clock).
 * @param {number} advanceSeconds A positive, finite number of seconds.
 * @returns {string} The later instant, `YYYY-MM-DDTHH:MM:SS.sssZ`.
 * @throws {TypeError} For a clock that is not an ISO-8601 instant, or an
 *   advance that is not a positive finite number.
 */
export function evolvedClockIso(clockIso, advanceSeconds) {
  if (
    typeof clockIso !== "string" ||
    !ISO_INSTANT.test(clockIso) ||
    !Number.isFinite(Date.parse(clockIso))
  ) {
    throw new TypeError(
      `evolvedClockIso: clockIso must be an ISO-8601 instant with a zone, got ${String(clockIso)}`,
    );
  }
  if (
    typeof advanceSeconds !== "number" ||
    !Number.isFinite(advanceSeconds) ||
    !(advanceSeconds > 0)
  ) {
    throw new TypeError(
      `evolvedClockIso: advanceSeconds must be a positive finite number, got ${String(advanceSeconds)}`,
    );
  }
  return new Date(Date.parse(clockIso) + advanceSeconds * 1000).toISOString();
}

/**
 * NODE SIDE. Read the displacement field at a later pinned clock. The frozen
 * clock is set to `clockIso + advanceSeconds` through the kit's clock dial,
 * the field is read as {@link readOceanDisplacement} reads it, and the clock
 * is put back to `clockIso` whatever the read did (the cell's performance
 * window runs after this and must run at the rig's clock).
 *
 * Never throws past the page: a clock that cannot be set, or a read that
 * throws, is `available: false` with a `reason`. A clock that cannot be put
 * back leaves the record as read and adds `restoreReason` (and
 * `restoredClock: null`). Invalid arguments are a TypeError, raised before the
 * clock moves.
 *
 * @param {{evaluate: Function}} page
 * @param {{clockIso: string, advanceSeconds?: number, frames?: number,
 *   includeValues?: boolean, field?: string, moduleUrl?: string}} options `clockIso` is the
 *   instant the rig pinned the clock to; `moduleUrl` is where the page imports
 *   Cesium from (default the clock dial's own).
 * @returns {Promise<object>} The readback record plus `advanceSeconds`,
 *   `evolvedClock` (the instant the page's clock read after the set) and
 *   `restoredClock` (the instant it read after the restore).
 * @throws {TypeError} For a bad `clockIso`, `advanceSeconds` or `frames`.
 */
export async function readOceanDisplacementEvolved(
  page,
  {
    clockIso,
    advanceSeconds = OCEAN_EVOLVED_ADVANCE_SECONDS,
    frames = OCEAN_READBACK_DEFAULT_FRAMES,
    includeValues = false,
    field = "displacement",
    moduleUrl = CLOCK_STEPS_MODULE_URL,
  } = {},
) {
  const evolvedIso = evolvedClockIso(clockIso, advanceSeconds);
  if (!Number.isInteger(frames) || frames < 0) {
    throw new TypeError(
      `readOceanDisplacementEvolved: frames must be a non-negative integer, got ${String(frames)}`,
    );
  }
  if (!OCEAN_READBACK_FIELDS.includes(field)) {
    throw new TypeError(
      `readOceanDisplacementEvolved: field must be one of ${OCEAN_READBACK_FIELDS.join(", ")}, got ${String(field)}`,
    );
  }
  const messageOf = (error) =>
    String(error && error.message ? error.message : error);
  const unavailable = (reason) => ({
    available: false,
    reason,
    accessor: OCEAN_DISPLACEMENT_ACCESSOR,
    field,
    kernel: null,
    hash: null,
    simulationSeconds: null,
    advanceSeconds,
    evolvedClock: null,
    restoredClock: null,
  });

  let set;
  try {
    set = await page.evaluate(pageSetClock, { iso: evolvedIso, moduleUrl });
  } catch (error) {
    return unavailable(
      `moving the clock to ${evolvedIso} threw: ${messageOf(error)}`,
    );
  }
  if (!set || set.ok !== true) {
    return unavailable(
      `the clock could not be moved to ${evolvedIso}: ${set && set.reason ? set.reason : "no result"}`,
    );
  }

  let record;
  try {
    record = await readOceanDisplacement(page, {
      frames,
      includeValues,
      field,
    });
  } catch (error) {
    record = unavailable(
      `reading the evolved field threw: ${messageOf(error)}`,
    );
  }

  let restoredClock = null;
  let restoreReason;
  try {
    const restore = await page.evaluate(pageSetClock, {
      iso: clockIso,
      moduleUrl,
    });
    if (restore && restore.ok === true) {
      restoredClock = restore.observed ?? null;
    } else {
      restoreReason = `the clock could not be restored to ${clockIso}: ${restore && restore.reason ? restore.reason : "no result"}`;
    }
  } catch (error) {
    restoreReason = `restoring the clock to ${clockIso} threw: ${messageOf(error)}`;
  }
  return {
    ...record,
    advanceSeconds,
    evolvedClock: set.observed ?? null,
    restoredClock,
    ...(restoreReason === undefined ? {} : { restoreReason }),
  };
}

/**
 * PURE. The verdict row for the kernel-identity check at a later wave time:
 * the two kernels' displacement fields, each read `advanceSeconds` after its
 * own t = 0 read, are identical (at f16 resolution, see the header).
 *
 * It is `notRun` (never a pass, never a fail) when it would not test what its
 * id claims: the advance is not a positive finite number; the evolved pair is
 * not measured ({@link compareDisplacementReadbacks}, so unequal or missing
 * wave times stay unmeasured); either evolved read is not exactly
 * `advanceSeconds` later than its own t = 0 read (the clock did not move the
 * sea); either evolved field hashes the same as its own t = 0 field (the sea
 * did not evolve, so this would repeat the t = 0 check); or the legs are not
 * two different kernels.
 *
 * @param {string} idPrefix
 * @param {{a0: object, b0: object, a1: object, b1: object,
 *   advanceSeconds: number}} legs `a0`/`b0` the two kernels' t = 0 records,
 *   `a1`/`b1` their evolved ones.
 * @returns {{id: string, pass: boolean, notRun?: true, reason?: string,
 *   advanceSeconds: number, comparison: object}}
 */
export function evolvedKernelIdentityVerdict(
  idPrefix,
  { a0, b0, a1, b1, advanceSeconds } = {},
) {
  const id = `${idPrefix}:ifft-kernel-identity-evolved`;
  const comparison = compareDisplacementReadbacks(a1, b1);
  const notRun = (reason) => ({
    id,
    pass: false,
    notRun: true,
    reason,
    advanceSeconds,
    comparison: { ...comparison, reason },
  });
  if (
    typeof advanceSeconds !== "number" ||
    !Number.isFinite(advanceSeconds) ||
    !(advanceSeconds > 0)
  ) {
    return notRun(
      `the evolved legs name no positive finite advance (advanceSeconds ${String(advanceSeconds)})`,
    );
  }
  if (comparison.measured !== true) {
    return notRun(comparison.reason);
  }
  for (const [name, start, evolved] of [
    ["A", a0, a1],
    ["B", b0, b1],
  ]) {
    const t0 = start ? start.simulationSeconds : null;
    const t1 = evolved.simulationSeconds;
    if (
      !Number.isFinite(t0) ||
      !(Math.abs(t1 - t0 - advanceSeconds) <= WAVE_TIME_TOLERANCE_SECONDS)
    ) {
      return notRun(
        `readback ${name} was not taken ${advanceSeconds} s after its t = 0 read (simulationSeconds ${String(t0)} then ${String(t1)}): the clock did not move the sea`,
      );
    }
  }
  for (const [name, start, evolved] of [
    ["A", a0, a1],
    ["B", b0, b1],
  ]) {
    if (start.hash === evolved.hash) {
      return notRun(
        `readback ${name} field at +${advanceSeconds} s hashes the same as at t = 0: the sea did not evolve, so this repeats the t = 0 check`,
      );
    }
  }
  if (
    comparison.kernelA === null ||
    comparison.kernelB === null ||
    comparison.kernelB === comparison.kernelA
  ) {
    return notRun(
      `the legs do not run two different kernels (${String(comparison.kernelA)} vs ${String(comparison.kernelB)})`,
    );
  }
  return { id, pass: comparison.identical, advanceSeconds, comparison };
}
