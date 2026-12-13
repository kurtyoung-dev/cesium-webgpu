// synthetic-terrain-engine-barrel.mjs - the engine classes the synthetic terrain provider's page functions import, re-exported from the source tree.
// @purpose Stand in for the built engine module in Node specs: re-export the real Core and Scene classes the synthetic terrain provider, its receipt and the dive-gate reader and decision (`sampleRenderedTileWaterAtCamera`, `evaluateDiveAtSurfaceHeight`, and the gate's namespace `GlobeWaterDiveGate` the page's input reader imports) use. Load it after `enableEngineTsResolution()`.
// @status ACTIVE
// @module synthetic-terrain-engine-barrel

export { Cartesian3 } from "@cesium/core";
export { Cartesian4 } from "@cesium/core";
export { Cartographic } from "@cesium/core";
export { Ellipsoid } from "@cesium/core";
export { default as EllipsoidTerrainProvider } from "../../../packages/engine/Source/Core/EllipsoidTerrainProvider.js";
export { Event } from "@cesium/core";
export { default as GeographicTilingScheme } from "../../../packages/engine/Source/Core/GeographicTilingScheme.js";
export { default as GeoidUndulationGrid } from "../../../packages/engine/Source/Core/GeoidUndulationGrid.js";
export { default as HeightmapTerrainData } from "../../../packages/engine/Source/Core/HeightmapTerrainData.js";
export { Math } from "@cesium/core";
export { Rectangle } from "@cesium/core";
export { default as TerrainProvider } from "../../../packages/engine/Source/Core/TerrainProvider.js";
export { default as VerticalDatum } from "../../../packages/engine/Source/Core/VerticalDatum.js";
export { default as GlobeWaterOcean } from "../../../packages/engine/Source/Scene/GlobeWaterOcean.js";
export {
  default as GlobeWaterDiveGate,
  evaluateDiveAtSurfaceHeight,
  sampleRenderedTileWaterAtCamera,
} from "../../../packages/engine/Source/Scene/GlobeWaterDiveGate.js";
