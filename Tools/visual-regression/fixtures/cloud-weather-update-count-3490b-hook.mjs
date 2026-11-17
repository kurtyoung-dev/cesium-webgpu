import FeatureRendererKey from "../../../packages/engine/Source/Renderer/FeatureRendererKey.js";
import SceneMode from "../../../packages/engine/Source/Scene/SceneMode.js";

// prettier-ignore
export default function updateCloudWeatherFallback(scene, frameState) {
  if (!frameState.passes.render) {
    return;
  }
  const context = frameState.context;
  const collection = scene.globe?.defaultCloudCollection;
  const managed = scene.globe?.show !== false ? collection : undefined;
  const eligible =
    managed?.show !== false &&
    managed?.renderMode === 1 &&
    managed.volumetric?.enabled === true;
  const managedFallback = eligible && managed.volumetric.cloudWeatherFallback === true;
  // Managed globe clouds do not pass through primitive collection updates.
  if (managedFallback) { collection?._updateWeather?.(frameState); }
  if (
    frameState.mode !== SceneMode.SCENE3D ||
    (!context.hasVolumetricCloudRequest && !managedFallback)
  ) {
    const status = context.getFeatureRendererStatus(
      FeatureRendererKey.PROCEDURAL_CLOUDS,
    );
    status.renderer?.updateFallback?.(frameState, undefined);
    return;
  }
  const readiness = context.getFeatureRendererReadiness(
    FeatureRendererKey.PROCEDURAL_CLOUDS,
  );
  if (readiness.kind !== "ready") {
    if (readiness.kind === "loading") {
      frameState.afterRender.push(() => true);
    }
    return;
  }
  const renderer = context.getFeatureRenderer(
    FeatureRendererKey.PROCEDURAL_CLOUDS,
  );
  // The volumetric backend consumes its request later, with scene color/depth.
  if (!renderer?.updateFallback) {
    return;
  }
  const request = context.consumeVolumetricCloudRequest();
  const config =
    request?.enabled === true
      ? request
      : managedFallback
        ? managed._resolveVolumetricConfig()
        : undefined;
  renderer.updateFallback(frameState, config);
}
