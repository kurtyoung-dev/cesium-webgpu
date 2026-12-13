import { Ellipsoid, Rectangle, RuntimeError } from "@cesium/core";
import HeightmapEncoding from "../Core/HeightmapEncoding.js";
import HeightmapTessellator from "../Core/HeightmapTessellator.js";
import { ensureWasmHeightmapBridgeRegistered } from "../Scene/WasmHeightmapBridge.js";
import WasmLoader, {
  isCesiumWasmReady,
  loadCesiumWasm,
} from "../Scene/WasmLoader.js";

ensureWasmHeightmapBridgeRegistered();
import Lerc from "lerc";
import createTaskProcessorWorker from "./createTaskProcessorWorker.js";

function computeHeightmapResult(parameters, transferableObjects) {
  parameters.ellipsoid = Ellipsoid.clone(parameters.ellipsoid);
  parameters.rectangle = Rectangle.clone(parameters.rectangle);

  const statistics = HeightmapTessellator.computeVertices(parameters);
  const vertices = statistics.vertices;
  transferableObjects.push(vertices.buffer);

  return {
    vertices: vertices.buffer,
    numberOfAttributes: statistics.encoding.stride,
    minimumHeight: statistics.minimumHeight,
    maximumHeight: statistics.maximumHeight,
    gridWidth: parameters.width,
    gridHeight: parameters.height,
    boundingSphere3D: statistics.boundingSphere3D,
    orientedBoundingBox: statistics.orientedBoundingBox,
    occludeePointInScaledSpace: statistics.occludeePointInScaledSpace,
    encoding: statistics.encoding,
    westIndicesSouthToNorth: statistics.westIndicesSouthToNorth,
    southIndicesEastToWest: statistics.southIndicesEastToWest,
    eastIndicesNorthToSouth: statistics.eastIndicesNorthToSouth,
    northIndicesWestToEast: statistics.northIndicesWestToEast,
  };
}

function createVerticesFromHeightmap(parameters, transferableObjects) {
  WasmLoader.accelerationEnabled =
    parameters.wasmAcceleration ?? WasmLoader.accelerationEnabled;
  // LERC encoded buffers must be decoded, then we can process them like normal
  if (parameters.encoding === HeightmapEncoding.LERC) {
    let result;
    try {
      result = Lerc.decode(parameters.heightmap);
    } catch (error) {
      throw new RuntimeError(error);
    }

    const lercStatistics = result.statistics[0];
    if (lercStatistics.minValue === Number.MAX_VALUE) {
      throw new RuntimeError("Invalid tile data");
    }

    parameters.heightmap = result.pixels[0];
    parameters.width = result.width;
    parameters.height = result.height;
  }

  const gridCount = (parameters.width ?? 0) * (parameters.height ?? 0);
  if (
    WasmLoader.accelerationEnabled &&
    gridCount >= 1024 &&
    !isCesiumWasmReady()
  ) {
    return loadCesiumWasm("heightmap", parameters.wasmGlueUrl)
      .then(() => computeHeightmapResult(parameters, transferableObjects))
      .catch(() => computeHeightmapResult(parameters, transferableObjects));
  }

  return computeHeightmapResult(parameters, transferableObjects);
}
export { createVerticesFromHeightmap };
export default createTaskProcessorWorker(createVerticesFromHeightmap);
