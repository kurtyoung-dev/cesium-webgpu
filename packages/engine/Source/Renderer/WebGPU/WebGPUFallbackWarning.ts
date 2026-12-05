// One-time, context-tagged warnings for a WebGPU path that cannot honour a
// requested feature and renders a reduced fallback instead (a material drawn as
// its colour, a custom shader ignored). These stay in release builds: the
// application asked for something it did not get, and the console is the only
// place it can learn that.

export interface FallbackLogContext {
  log?(level: "info" | "warn" | "error", message: string): void;
}

/** Keys already warned, per context and category. */
const warnedByContext = new WeakMap<object, Map<string, Set<string>>>();
/** Keys already warned by callers that have no context in hand. */
const warnedWithoutContext = new Map<string, Set<string>>();

/**
 * Logs `message()` once per context, category and name. Later calls with the
 * same three return without building the message, so the check is cheap enough
 * for a per-frame or per-tile call site.
 *
 * The message goes through `context.log`, which prefixes the renderer type and
 * context id; without a context it is prefixed `[CesiumJS:webgpu]`.
 *
 * @param {object|undefined} context The graphics context the fallback happened on.
 * @param {string} category The fallback site, such as `"primitive-material"`.
 * @param {string} name What was requested, such as the material type.
 * @param {function(): string} message Builds the warning text.
 * @returns {boolean} True when this call logged the warning.
 * @private
 */
function warnWebGPUFallbackOnce(
  context: FallbackLogContext | undefined,
  category: string,
  name: string,
  message: () => string,
): boolean {
  let byCategory: Map<string, Set<string>> | undefined;
  if (typeof context === "object" && context !== null) {
    byCategory = warnedByContext.get(context);
    if (byCategory === undefined) {
      byCategory = new Map();
      warnedByContext.set(context, byCategory);
    }
  } else {
    byCategory = warnedWithoutContext;
  }
  let names = byCategory.get(category);
  if (names === undefined) {
    names = new Set();
    byCategory.set(category, names);
  }
  if (names.has(name)) {
    return false;
  }
  names.add(name);

  const text = message();
  if (typeof context?.log === "function") {
    context.log("warn", text);
  } else {
    // lint-debug-pragmas-allow: a one-time release warning that a requested feature did not render
    console.warn(`[CesiumJS:webgpu] ${text}`);
  }
  return true;
}

export { warnWebGPUFallbackOnce };
