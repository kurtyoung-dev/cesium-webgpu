import * as Cesium from "cesium";

const viewer = new Cesium.Viewer("cesiumContainer");

// For automated gallery checks: true once the globe tiles for the current view
// and every entity are loaded. It does not change what the demo does.
globalThis.__sandcastleSmokeReady = () =>
  viewer.scene.globe.tilesLoaded && viewer.dataSourceDisplay.ready;
