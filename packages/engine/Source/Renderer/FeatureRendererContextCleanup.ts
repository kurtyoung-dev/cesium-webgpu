import type { FeatureRenderer } from "./GraphicsContext.js";

export function destroyContextFeatureRenderers(
  renderers: readonly (FeatureRenderer | undefined)[],
  reportError: (error: unknown) => void,
): void {
  const visited = new Set<FeatureRenderer>();
  for (const renderer of renderers) {
    if (!renderer || visited.has(renderer)) {
      continue;
    }
    visited.add(renderer);
    try {
      renderer.destroyContext?.();
    } catch (error) {
      try {
        reportError(error);
      } catch {
        // A diagnostic must not abandon the remaining context owners.
      }
    }
  }
}
