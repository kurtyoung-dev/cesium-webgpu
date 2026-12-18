/**
 * The csm-reach page reader of the landing probe (`--readers csm-reach`): how
 * far the WebGPU cascaded shadow maps reach, read from the page's own cascade
 * renderer, and whether a change of the sun shadow map's `maximumDistance`
 * moves that reach on the next frame.
 * @purpose Opt-in page reader (csm-reach) for probe-landing-cells.mjs: reads the WebGPU cascaded shadow maps' split distances from the page (`viewer.scene.context.csmRenderer.getStatistics().cascades[*].splitFar`, the last one being the far end of the cascades) at capture; then, for each distance of CSM_REACH_DISTANCES in turn (1200 m, then 20000 m), sets `viewer.scene.shadowMap.maximumDistance`, renders one frame (render requested, so a request-render page draws it too) and reads them again; then puts the page's own value back, renders one frame and reads a last time. Each read carries the casts the renderer counted since the read before it, so a read that no cast pass produced shows as such. A page without the cascade renderer (WebGL, or cascades never created), without a shadow map or without a scene to render reads NOT AVAILABLE naming the seam.
 * @status ACTIVE
 *
 * WHAT IT IS FOR. The WebGPU cast pass computes the cascade splits every
 * frame it casts (`WebGPUContext.executeShadowMapCastCommands` ->
 * `WebGPUCSMRenderer.computeSplits`), so the splits a page reads after a frame
 * are the ones that frame used. Whether the cascades follow
 * `scene.shadowMap.maximumDistance` is a property of that live call, which no
 * Node spec executes; this reader observes it on the page. It reports what it
 * reads and judges nothing: on a tree whose cascades ignore the setting the
 * three reads after the capture equal the capture's.
 *
 * WHAT IT CHANGES. After the capture only: the page's `maximumDistance` is
 * set, two frames are drawn, and the page's own value is restored and drawn
 * once more before the reader returns, whatever happens, so a later read of
 * the page sees the scene as it was captured. With the reader off nothing
 * here runs.
 *
 * @module Tools/visual-regression/lib/landing-csm-reach-reader
 */

/** The reader's name in `--readers`. */
export const CSM_REACH_READER = "csm-reach";

/**
 * The `maximumDistance` values the reader sets after the capture, in order,
 * in metres: one below and one above ShadowMap's 5000 m default.
 */
export const CSM_REACH_DISTANCES = Object.freeze([1200, 20000]);

/** The label of the read taken at capture, before anything is set. */
export const CAPTURE_READ_LABEL = "capture";

/** The label of the read taken after the page's own value is put back. */
export const RESTORED_READ_LABEL = "restored";

/**
 * PAGE SIDE. Reads the cascade splits, sets each distance and renders one
 * frame per distance, then restores the page's own `maximumDistance`.
 * Self-contained for `page.evaluate`.
 *
 * @param {{distances?: number[]}} [arg]
 */
export async function pageReadCsmReach(arg) {
  const distances =
    arg && Array.isArray(arg.distances) ? arg.distances.slice() : [];
  const viewer = /** @type {any} */ (globalThis).viewer;
  const scene = viewer && viewer.scene;
  if (!scene || !scene.context) {
    return { seam: "viewer.scene.context" };
  }
  const csm = scene.context.csmRenderer;
  if (!csm || typeof csm.getStatistics !== "function") {
    return {
      seam: "viewer.scene.context.csmRenderer (no WebGPU cascaded shadow map renderer on this page)",
    };
  }
  const shadowMap = scene.shadowMap;
  if (!shadowMap || typeof shadowMap.maximumDistance !== "number") {
    return { seam: "viewer.scene.shadowMap.maximumDistance" };
  }
  if (
    typeof scene.render !== "function" ||
    typeof scene.initializeFrame !== "function"
  ) {
    return { seam: "viewer.scene.render" };
  }
  const message = (error) =>
    String(error && error.message ? error.message : error);
  let stats;
  try {
    stats = csm.getStatistics();
  } catch (error) {
    return {
      seam: "viewer.scene.context.csmRenderer.getStatistics()",
      error: message(error),
    };
  }
  const read = (label, maximumDistance) => {
    const now = csm.getStatistics();
    const cascades = now && Array.isArray(now.cascades) ? now.cascades : [];
    return {
      label,
      maximumDistance,
      splitFar: cascades.map((cascade) => cascade.splitFar),
      castDispatches:
        now && typeof now.castDispatches === "number"
          ? now.castDispatches
          : null,
    };
  };
  const drawOneFrame = async () => {
    if (typeof scene.requestRender === "function") {
      scene.requestRender();
    }
    scene.initializeFrame();
    scene.render(viewer.clock ? viewer.clock.currentTime : undefined);
    await new Promise((resolve) => requestAnimationFrame(resolve));
  };
  const own = shadowMap.maximumDistance;
  const reads = [read("capture", own)];
  let failure = null;
  try {
    for (const distance of distances) {
      shadowMap.maximumDistance = distance;
      await drawOneFrame();
      reads.push(read(`maximumDistance ${distance}`, distance));
    }
  } catch (error) {
    failure = message(error);
  } finally {
    shadowMap.maximumDistance = own;
    try {
      await drawOneFrame();
      reads.push(read("restored", own));
    } catch (error) {
      failure = failure === null ? message(error) : failure;
    }
  }
  return {
    cascadeCount:
      stats && typeof stats.cascadeCount === "number"
        ? stats.cascadeCount
        : null,
    rendererMaxShadowDistance:
      stats && typeof stats.maxShadowDistance === "number"
        ? stats.maxShadowDistance
        : null,
    requestRenderMode: scene.requestRenderMode === true,
    reads,
    failure,
  };
}

/**
 * The page's answer as a record. Each read keeps its split distances, its far
 * split (the last cascade's `splitFar`, null when the renderer reported no
 * cascade) and the casts the renderer counted since the read before it (null
 * for the capture read, or when the renderer does not count them). Pure.
 *
 * @param {object|null|undefined} raw `pageReadCsmReach`'s answer.
 * @returns {object}
 */
export function buildCsmReachRecord(raw) {
  const notAvailable = (seam) => ({
    available: false,
    reason: `NOT AVAILABLE: ${seam}`,
  });
  if (!raw || typeof raw !== "object") {
    return notAvailable("pageReadCsmReach returned nothing");
  }
  if (typeof raw.seam === "string") {
    return notAvailable(
      raw.error === undefined ? raw.seam : `${raw.seam} (threw: ${raw.error})`,
    );
  }
  const rawReads = Array.isArray(raw.reads) ? raw.reads : [];
  const reads = rawReads.map((entry, index) => {
    const splitFar = Array.isArray(entry?.splitFar) ? [...entry.splitFar] : [];
    const castDispatches =
      typeof entry?.castDispatches === "number" ? entry.castDispatches : null;
    const before = index > 0 ? rawReads[index - 1]?.castDispatches : undefined;
    return {
      label: entry?.label ?? null,
      maximumDistance: entry?.maximumDistance ?? null,
      splitFar,
      farSplit: splitFar.length > 0 ? splitFar[splitFar.length - 1] : null,
      castsSinceLastRead:
        castDispatches !== null && typeof before === "number"
          ? castDispatches - before
          : null,
    };
  });
  const record = {
    available: raw.failure === null || raw.failure === undefined,
    cascadeCount: raw.cascadeCount ?? null,
    farCascadeIndex:
      typeof raw.cascadeCount === "number" && raw.cascadeCount > 0
        ? raw.cascadeCount - 1
        : null,
    rendererMaxShadowDistance: raw.rendererMaxShadowDistance ?? null,
    requestRenderMode: raw.requestRenderMode === true,
    farSplitByRead: Object.fromEntries(
      reads.map((entry) => [entry.label, entry.farSplit]),
    ),
    reads,
  };
  if (!record.available) {
    record.reason = `the frames did not render: ${raw.failure}`;
  }
  return record;
}
