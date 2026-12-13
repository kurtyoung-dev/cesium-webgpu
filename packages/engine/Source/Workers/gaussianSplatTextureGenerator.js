import { defined } from "@cesium/core";
import createTaskProcessorWorker from "./createTaskProcessorWorker.js";
import { initSync, generate_splat_texture } from "@cesium/wasm-splats";

//load built wasm modules for sorting. Ensure we can load webassembly and we support SIMD.
async function initWorker(parameters, transferableObjects) {
  // Require and compile WebAssembly module, or use fallback if not supported
  const wasmConfig = parameters.webAssemblyConfig;
  const wasmSource = wasmConfig?.wasmModule ?? wasmConfig?.wasmBinary;
  if (defined(wasmSource)) {
    initSync({ module: wasmSource });
    return true;
  }
  return false;
}

async function generateSplatTextureWorker(parameters, transferableObjects) {
  const wasmConfig = parameters.webAssemblyConfig;
  if (defined(wasmConfig)) {
    return initWorker(parameters, transferableObjects);
  }

  const { attributes, count } = parameters;
  const result = generate_splat_texture(
    attributes.positions,
    attributes.scales,
    attributes.rotations,
    attributes.colors,
    count,
  );

  try {
    const data = result.data;
    const width = result.width;
    const height = result.height;
    if (
      ArrayBuffer.isView(data) &&
      data.buffer instanceof ArrayBuffer &&
      data.byteOffset === 0 &&
      data.byteLength === data.buffer.byteLength
    ) {
      transferableObjects.push(data.buffer);
    }
    return {
      data: data,
      width: width,
      height: height,
    };
  } finally {
    if (typeof result?.free === "function") {
      result.free();
    }
  }
}

export default createTaskProcessorWorker(generateSplatTextureWorker);
