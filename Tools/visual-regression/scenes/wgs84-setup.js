/**
 * Swap both viewers to the WGS84 EllipsoidTerrainProvider (no real
 * terrain — pure ellipsoid) and pin both viewers' clocks to
 * `params.pinnedTimeIso`. Lets the capture-and-diff suite cover the
 * Batch 56 mesh-pattern regression case.
 *
 * THE SWAP goes through each viewer's base-layer picker. The split-screen
 * page builds its viewers without one, so there it changes nothing: those
 * viewers already render the default EllipsoidTerrainProvider.
 *
 * THE CLOCK. The page's clocks stand still at the instant the page was
 * built, so without a pin the sun, the night side and the star field are
 * those of the moment the run started. This file pins both clocks the way
 * scenes/clock-pin-setup.js does (a setup file runs through `new Function`
 * and cannot import it): it first loads the ICRF (IAU 2006 XYS) data around
 * the instant, so the first pinned frame already takes the ICRF sun and the
 * WebGPU sky tables are baked from it, and rejects when the ICRF matrix for
 * the instant is still missing (the engine's preload resolves even when the
 * data does not arrive); then it pins, and rejects when the clocks do not
 * hold the instant at the end of its settle window, so a scene that kept the
 * wall clock fails loudly instead of certifying another sky.
 *
 * Called as `new Function("params", src)(params)` from
 * `capture-and-diff.mjs`'s `applyScene`. Returns a promise that
 * resolves once both viewers have replaced their terrain provider, hold
 * the pinned instant, AND rendered at least one settled frame on it.
 */

/* global params */
const _Cesium = window.Cesium;
if (typeof params?.pinnedTimeIso !== "string") {
  throw new Error("wgs84-setup: setupParams.pinnedTimeIso is required");
}
const pinned = _Cesium.JulianDate.fromIso8601(params.pinnedTimeIso);
const pinnedViewers = [window.webglViewer, window.webgpuViewer].filter(Boolean);
// Days either side of the instant the ICRF preload covers: the XYS samples
// around an instant are interpolated over a window of several days.
const ICRF_PRELOAD_PAD_DAYS = 10;

function swap(viewer) {
  if (!viewer) return;
  const blp = viewer.baseLayerPicker;
  if (!blp) return;
  const vm = blp.viewModel;
  const wgs84 = vm.terrainProviderViewModels.find((t) =>
    String(t.name || "")
      .toLowerCase()
      .includes("wgs84"),
  );
  if (wgs84) {
    vm.selectedTerrain = wgs84;
  }
}

swap(window.webglViewer);
swap(window.webgpuViewer);

function requireIcrf() {
  if (!_Cesium.Transforms.computeIcrfToFixedMatrix(pinned)) {
    throw new Error(
      `wgs84-setup: the ICRF data for ${params.pinnedTimeIso} did not load; the sun would take the fallback frame`,
    );
  }
}

function pinClocks() {
  for (const viewer of pinnedViewers) {
    viewer.clock.shouldAnimate = false;
    viewer.clock.currentTime = _Cesium.JulianDate.clone(pinned);
  }
}

// Drive both viewers for a settle window — terrain provider swap
// invalidates the tile cache and the first 60-200 frames are spent
// re-loading. capture-and-diff's settleFrames gate doesn't account
// for this so we wait inline.
function settle() {
  return new Promise((resolve, reject) => {
    let n = 0;
    function tick() {
      n++;
      if (window.webglViewer) window.webglViewer.scene.requestRender();
      if (window.webgpuViewer) window.webgpuViewer.scene.requestRender();
      const wglReady =
        !window.webglViewer ||
        window.webglViewer.scene.globe.tilesLoaded ||
        n > 400;
      const wgpuReady =
        !window.webgpuViewer ||
        window.webgpuViewer.scene.globe.tilesLoaded ||
        n > 400;
      if (wglReady && wgpuReady && n > 60) {
        const held = pinnedViewers.every(
          (viewer) =>
            viewer.clock.shouldAnimate === false &&
            _Cesium.JulianDate.equals(viewer.clock.currentTime, pinned),
        );
        if (held) {
          resolve();
        } else {
          reject(
            new Error(
              `wgs84-setup: the viewers' clocks did not hold ${params.pinnedTimeIso}`,
            ),
          );
        }
      } else {
        requestAnimationFrame(tick);
      }
    }
    tick();
  });
}

return _Cesium.Transforms.preloadIcrfFixed(
  new _Cesium.TimeInterval({
    start: _Cesium.JulianDate.addDays(
      pinned,
      -ICRF_PRELOAD_PAD_DAYS,
      new _Cesium.JulianDate(),
    ),
    stop: _Cesium.JulianDate.addDays(
      pinned,
      ICRF_PRELOAD_PAD_DAYS,
      new _Cesium.JulianDate(),
    ),
  }),
)
  .then(requireIcrf)
  .then(pinClocks)
  .then(settle);
