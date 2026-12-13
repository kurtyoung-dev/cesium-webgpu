import createTaskProcessorWorker from "./createTaskProcessorWorker.js";

let hydroModulePromise = null;

function dispatchRasterizeWaterMaskTile(parameters, transferableObjects) {
  if (hydroModulePromise === null) {
    hydroModulePromise = import("../Scene/WasmHydroBridge.js");
  }
  return hydroModulePromise.then((mod) =>
    mod.rasterizeWaterMaskTileWorkerEntry(parameters, transferableObjects),
  );
}

export default createTaskProcessorWorker(dispatchRasterizeWaterMaskTile);
