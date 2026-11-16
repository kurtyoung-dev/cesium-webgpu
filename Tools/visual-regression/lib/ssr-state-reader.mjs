/**
 * Reads, in the page, whether the WebGPU screen-space-reflection stage ran on the current context and what it was given. Signed Coldfells.
 * @purpose Page-reader piece for probe-ssr-water.mjs: after a capture, reports whether `executeSSR` built its pipeline on this context (`context._ssrCache`), which normal source each of its bind groups carries (the view's G-buffer normal-roughness target, or the placeholder it substitutes when none is passed), whether the view has a G-buffer, the attachment-demand record the frame used, the presentation format, whether the post-process snapshot the compositor needs exists, and the SSR tunables, so a frame pair that does not differ can be told apart: a stage that never ran, a stage that ran on a placeholder normal, or a stage that ran on the real G-buffer and found nothing to reflect.
 * @status ACTIVE
 *
 * The probe's frames alone cannot say why SSR on and SSR off are equal: when
 * the march finds no hit the effect writes its input colour back unchanged.
 * This reader is the state the frames cannot show. It never throws: a field the
 * build does not carry reads `null`, and a reader that fails reads
 * `{available: false, reason}`. The reads are of private fields of the engine
 * (`_ssrCache`, `_view`, `_attachmentDemand`, `_postProcessSnapshotView`), so a
 * build that renames one reads that field `null`, which is an answer, not a pass.
 *
 * @module Tools/visual-regression/lib/ssr-state-reader
 */

/**
 * Runs in the page (`page.evaluate(pageReadSsrState)`). Self-contained: it
 * references no binding of this module.
 *
 * @returns {object} The SSR stage state of `window.viewer.scene`'s context.
 */
export function pageReadSsrState() {
  try {
    const viewer = /** @type {any} */ (globalThis).viewer;
    const scene = viewer && viewer.scene;
    const context = scene && scene.context;
    if (!scene || !context) {
      return { available: false, reason: "no viewer scene or context" };
    }
    const flag = (value) => (typeof value === "boolean" ? value : null);
    const number = (value) => (Number.isFinite(value) ? value : null);
    const cache = context._ssrCache || null;
    const view = scene._view || null;
    const gBuffer = (view && view.gBufferFramebuffer) || null;
    const gBufferNormalView =
      (gBuffer && gBuffer.normalRoughnessTexture) || null;
    const snapshotView = context._postProcessSnapshotView || null;
    const bindGroups = Array.isArray(cache && cache.bindGroups)
      ? cache.bindGroups
          .filter((entry) => !!entry)
          .map((entry) => ({
            normalIsViewGBuffer:
              gBufferNormalView !== null &&
              entry.normalView === gBufferNormalView,
            normalIsPlaceholder:
              !!cache.normalView && entry.normalView === cache.normalView,
            colorIsPostProcessSnapshot:
              snapshotView !== null && entry.colorView === snapshotView,
          }))
      : null;
    const demand = context._attachmentDemand || null;
    return {
      available: true,
      enableSSR: flag(scene.enableSSR),
      deferredLighting: flag(scene.deferredLighting),
      ssrCacheExists: cache !== null,
      ssrPipelineBuilt: cache ? !!cache.pipeline : null,
      ssrPipelineFormat: (cache && cache.pipelineFormat) || null,
      ssrUsesShaderF16: cache ? flag(cache.useShaderF16) : null,
      warnedNoNormalGBuffer: cache ? flag(cache.warnedNoNormalGBuffer) : null,
      placeholderNormalAllocated: cache ? !!cache.normalTexture : null,
      bindGroups,
      viewHasGBuffer: view ? gBuffer !== null : null,
      viewGBufferNormalView: view ? gBufferNormalView !== null : null,
      attachmentDemand: demand
        ? {
            gbufferDemanded: flag(demand.gbufferDemanded),
            gbufferReadersMask: number(demand.gbufferReadersMask),
          }
        : null,
      presentationFormat: context.presentationFormat || null,
      // true when the compositor's snapshot texture exists, else null (the
      // build lacks the field or has not created the texture yet).
      postProcessSnapshot: context._postProcessSnapshotTexture ? true : null,
      tunables: {
        ssrMaxDistance: number(scene.ssrMaxDistance),
        ssrThickness: number(scene.ssrThickness),
        ssrMaxSteps: number(scene.ssrMaxSteps),
        ssrStride: number(scene.ssrStride),
        ssrReflectionStrength: number(scene.ssrReflectionStrength),
      },
      debugShowGBufferNormals: flag(scene.debugShowGBufferNormals),
      msaaSamples: number(scene.msaaSamples),
      contextMsaaSamples: number(context._msaaSamples),
      logarithmicDepthBuffer: flag(scene.logarithmicDepthBuffer),
    };
  } catch (error) {
    return {
      available: false,
      reason: String(error && error.message ? error.message : error),
    };
  }
}
