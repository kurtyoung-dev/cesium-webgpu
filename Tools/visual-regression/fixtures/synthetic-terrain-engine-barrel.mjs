// synthetic-terrain-engine-barrel.mjs - the engine classes the synthetic terrain provider's page functions import, re-exported from the source tree.
// @purpose Stand in for the built engine module in Node specs: re-export the real Core and Scene classes the synthetic terrain provider, its receipt and the dive-gate reader and decision (`sampleRenderedTileWaterAtCamera`, `evaluateDiveAtSurfaceHeight`, and the gate's namespace `GlobeWaterDiveGate` the page's input reader imports) use. Load it after `enableEngineTsResolution()`.
// @status ACTIVE
// @module synthetic-terrain-engine-barrel

export { default as Cartesian3 } from "../../../packages/engine/Source/Core/Cartesian3.js";
export { default as Cartesian4 } from "../../../packages/engine/Source/Core/Cartesian4.js";
export { default as Cartographic } from "../../../packages/engine/Source/Core/Cartographic.js";
export { default as Ellipsoid } from "../../../packages/engine/Source/Core/Ellipsoid.js";
export { default as EllipsoidTerrainProvider } from "../../../packages/engine/Source/Core/EllipsoidTerrainProvider.js";
export { default as Event } from "../../../packages/engine/Source/Core/Event.js";
export { default as GeographicTilingScheme } from "../../../packages/engine/Source/Core/GeographicTilingScheme.js";
export { default as GeoidUndulationGrid } from "../../../packages/engine/Source/Core/GeoidUndulationGrid.js";
export { default as HeightmapTerrainData } from "../../../packages/engine/Source/Core/HeightmapTerrainData.js";
export { default as Math } from "../../../packages/engine/Source/Core/Math.js";
export { default as Rectangle } from "../../../packages/engine/Source/Core/Rectangle.js";
export { default as TerrainProvider } from "../../../packages/engine/Source/Core/TerrainProvider.js";
export { default as VerticalDatum } from "../../../packages/engine/Source/Core/VerticalDatum.js";
export { default as GlobeWaterOcean } from "../../../packages/engine/Source/Scene/GlobeWaterOcean.js";
export {
  default as GlobeWaterDiveGate,
  evaluateDiveAtSurfaceHeight,
  sampleRenderedTileWaterAtCamera,
} from "../../../packages/engine/Source/Scene/GlobeWaterDiveGate.js";
