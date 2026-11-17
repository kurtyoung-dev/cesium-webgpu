import FeatureRendererKey from "../Renderer/FeatureRendererKey.js";

/**
 * @typedef {object} ViewFeatureResourceState
 * @property {boolean} [_releasingFeatureResources]
 * @property {boolean} [_featureResourcesReleased]
 * @property {boolean} [_destroying]
 * @property {boolean} [_changingGraphicsContext]
 * @property {object} [_graphicsContext]
 * @property {object} [effectiveContext]
 */

/**
 * Releases resources for one View without starting a cold feature loader.
 * @param {ViewFeatureResourceState} view
 * @param {import("../Renderer/GraphicsContext.js").GraphicsContext} [context]
 */
export function releaseViewFeatureResources(view, context) {
  if (view._releasingFeatureResources) {
    return;
  }
  view._releasingFeatureResources = true;
  try {
    context ??=
      /** @type {import("../Renderer/GraphicsContext.js").GraphicsContext|undefined} */ (
        view.effectiveContext
      );
    const status = context?.getFeatureRendererStatus?.(
      FeatureRendererKey.PROCEDURAL_CLOUDS,
    );
    if (status?.kind === "ready") {
      status.renderer.releaseView?.(view);
    }
  } catch (error) {
    reportViewFeatureResourceError(context, error);
  } finally {
    view._releasingFeatureResources = false;
  }
}

/**
 * Checks a captured View without consulting the scene's later active View.
 * @param {unknown} view
 * @param {object} context
 * @returns {boolean}
 */
export function isViewFeatureResourcesCurrent(view, context) {
  try {
    if (!view || typeof view !== "object") {
      return false;
    }
    const state = /** @type {ViewFeatureResourceState} */ (view);
    if (
      state._featureResourcesReleased === true ||
      state._destroying === true ||
      state._changingGraphicsContext === true ||
      state._releasingFeatureResources === true
    ) {
      return false;
    }
    // Resolving the context can synchronously release or rebind this View.
    const override = state._graphicsContext;
    const effectiveContext = state.effectiveContext;
    return (
      effectiveContext === context &&
      state._graphicsContext === override &&
      state._featureResourcesReleased !== true &&
      state._destroying !== true &&
      state._changingGraphicsContext !== true &&
      state._releasingFeatureResources !== true
    );
  } catch {
    return false;
  }
}

/**
 * Fallback for an unavailable context logger, using the context type and short ID.
 * @param {import("../Renderer/GraphicsContext.js").GraphicsContext|undefined} context
 * @returns {string}
 */
function viewFeatureLogPrefix(context) {
  try {
    const id = context?.id?.substring(0, 8) ?? "unknown";
    return `[CesiumJS:${context?.rendererType ?? "unknown"}:${id.startsWith("ctx-") ? id : `ctx-${id}`}]`;
  } catch {
    return "[CesiumJS:unknown:ctx-unknown]";
  }
}

/**
 * Captures a prior context without blocking a required context replacement.
 * @param {ViewFeatureResourceState} view
 * @returns {import("../Renderer/GraphicsContext.js").GraphicsContext|undefined}
 */
export function captureViewFeatureContext(view) {
  try {
    return /** @type {import("../Renderer/GraphicsContext.js").GraphicsContext|undefined} */ (
      view.effectiveContext
    );
  } catch (error) {
    reportViewFeatureResourceError(undefined, error);
    return undefined;
  }
}

/**
 * Keeps lifecycle errors visible while allowing ordinary View cleanup to finish.
 * @param {import("../Renderer/GraphicsContext.js").GraphicsContext|undefined} context
 * @param {unknown} error
 */
function reportViewFeatureResourceError(context, error) {
  try {
    if (typeof context?.log === "function") {
      context.log(
        "error",
        `View feature resource release failed: ${String(error)}`,
      );
    } else {
      console.error(
        `${viewFeatureLogPrefix(context)} View feature resource release failed.`,
        error,
      );
    }
  } catch {
    try {
      console.error(
        `${viewFeatureLogPrefix(context)} View feature resource release failed.`,
        error,
      );
    } catch {
      // A foreign diagnostic must not prevent the remaining View cleanup.
    }
  }
}
