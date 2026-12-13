import createTaskProcessorWorker from "./createTaskProcessorWorker.js";
import { delightPhotogrammetryRgba8 } from "../Scene/Model/TilesetPhotogrammetryDelighter.js";

function delightPhotogrammetryTexture(parameters, transferableObjects) {
  const { width, height, buffer, options } = parameters;
  const rgba = new Uint8Array(buffer);
  const meanShadow = delightPhotogrammetryRgba8(rgba, width, height, options);
  transferableObjects.push(rgba.buffer);
  return {
    width,
    height,
    buffer: rgba.buffer,
    meanShadow,
  };
}

export default createTaskProcessorWorker(delightPhotogrammetryTexture);
