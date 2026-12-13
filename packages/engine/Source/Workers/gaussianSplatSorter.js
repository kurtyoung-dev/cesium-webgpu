import { defined } from "@cesium/core";
import createTaskProcessorWorker from "./createTaskProcessorWorker.js";
import { initSync, radix_sort_gaussians_indexes } from "@cesium/wasm-splats";

//load built wasm modules for sorting. Ensure we can load webassembly and we support SIMD.
async function initWorker(parameters, transferableObjects) {
  // Require and compile WebAssembly module, or use fallback if not supported
  const wasmConfig = parameters.webAssemblyConfig;
  const wasmSource = wasmConfig?.wasmModule ?? wasmConfig?.wasmBinary;
  if (defined(wasmSource)) {
    initSync({ module: wasmSource });
    return true;
  }
}

function generateGaussianSortWorker(parameters, transferableObjects) {
  // Handle initialization
  const wasmConfig = parameters.webAssemblyConfig;
  if (defined(wasmConfig)) {
    return initWorker(parameters, transferableObjects);
  }

  const { primitive, sortType } = parameters;

  if (sortType === "Index") {
    const sorted = radix_sort_gaussians_indexes(
      primitive.positions,
      primitive.modelView,
      primitive.count,
    );
    if (
      ArrayBuffer.isView(sorted) &&
      sorted.buffer instanceof ArrayBuffer &&
      sorted.byteOffset === 0 &&
      sorted.byteLength === sorted.buffer.byteLength
    ) {
      transferableObjects.push(sorted.buffer);
    }
    return sorted;
  }
}

export default createTaskProcessorWorker(generateGaussianSortWorker);
