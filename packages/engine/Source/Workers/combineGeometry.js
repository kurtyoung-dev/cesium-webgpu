import PrimitivePipeline from "../Scene/PrimitivePipeline.js";
import WasmLoader from "../Scene/WasmLoader.js";
import createTaskProcessorWorker from "./createTaskProcessorWorker.js";

function combineGeometry(packedParameters, transferableObjects) {
  WasmLoader.accelerationEnabled =
    packedParameters.wasmAcceleration ?? WasmLoader.accelerationEnabled;
  const parameters =
    PrimitivePipeline.unpackCombineGeometryParameters(packedParameters);
  const results = PrimitivePipeline.combineGeometry(parameters);
  return PrimitivePipeline.packCombineGeometryResults(
    results,
    transferableObjects,
  );
}
export default createTaskProcessorWorker(combineGeometry);
