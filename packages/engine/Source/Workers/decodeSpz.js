import { defined } from "@cesium/core";
import createTaskProcessorWorker from "./createTaskProcessorWorker.js";

let _loadSpzPromise = null;

function getWorkerLoadSpz() {
  if (!_loadSpzPromise) {
    _loadSpzPromise = import("@spz-loader/core").then((mod) => mod.loadSpz);
  }
  return _loadSpzPromise;
}

function pushTransferableBuffer(typedArray, seenBuffers, transferableObjects) {
  if (
    defined(typedArray) &&
    defined(typedArray.buffer) &&
    typedArray.buffer.byteLength > 0 &&
    !seenBuffers.has(typedArray.buffer)
  ) {
    seenBuffers.add(typedArray.buffer);
    transferableObjects.push(typedArray.buffer);
  }
}

async function decodeSpzPayload(parameters, transferableObjects) {
  const spzBuffer = parameters.spzBuffer;
  const bytes =
    spzBuffer instanceof Uint8Array
      ? spzBuffer
      : ArrayBuffer.isView(spzBuffer)
        ? new Uint8Array(
            spzBuffer.buffer,
            spzBuffer.byteOffset,
            spzBuffer.byteLength,
          )
        : new Uint8Array(spzBuffer);
  const coordinateSystem = parameters.coordinateSystem ?? "UNSPECIFIED";
  const loadSpz = await getWorkerLoadSpz();
  const decoded = await loadSpz(bytes, {
    unpackOptions: { coordinateSystem },
  });

  const seenBuffers = new Set();
  pushTransferableBuffer(decoded.positions, seenBuffers, transferableObjects);
  pushTransferableBuffer(decoded.scales, seenBuffers, transferableObjects);
  pushTransferableBuffer(decoded.rotations, seenBuffers, transferableObjects);
  pushTransferableBuffer(decoded.alphas, seenBuffers, transferableObjects);
  pushTransferableBuffer(decoded.colors, seenBuffers, transferableObjects);
  pushTransferableBuffer(decoded.sh, seenBuffers, transferableObjects);

  return {
    numPoints: decoded.numPoints,
    shDegree: decoded.shDegree,
    antialiased: decoded.antialiased,
    positions: decoded.positions,
    scales: decoded.scales,
    rotations: decoded.rotations,
    alphas: decoded.alphas,
    colors: decoded.colors,
    sh: decoded.sh,
  };
}

const workerAdapter =
  typeof self !== "undefined"
    ? createTaskProcessorWorker(decodeSpzPayload)
    : decodeSpzPayload;

export { decodeSpzPayload };
export default workerAdapter;
