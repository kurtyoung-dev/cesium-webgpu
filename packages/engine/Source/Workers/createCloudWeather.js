import createTaskProcessorWorker from "./createTaskProcessorWorker.js";
import { generateSynopticWeatherField } from "../Scene/Weather/SynopticWeatherField.js";
import { packWeatherFieldDetailed } from "../Scene/Weather/WeatherTexPacker.js";
import { tensorCloudMaterialFlow } from "../Scene/Weather/TensorCloudMaterialFlow.js";

async function createCloudWeather(parameters, transferableObjects) {
  let result;
  const buffers = [];
  if (parameters.kind === "synoptic") {
    result = await generateSynopticWeatherField(
      parameters.seed,
      parameters.width,
      parameters.height,
      parameters.timeMs,
      () => false,
      false,
      parameters.independentCloudLayers === true,
    );
    for (const name of [
      "coverage",
      "type",
      "baseMeters",
      "topMeters",
      "densityBias",
      "material",
      "opticalDepth",
    ]) {
      if (result[name]) {
        buffers.push(result[name].buffer);
      }
    }
    for (const layer of result.layers ?? []) {
      for (const name of [
        "coverage",
        "type",
        "baseMeters",
        "topMeters",
        "densityBias",
        "material",
        "opticalDepth",
      ]) {
        if (layer[name]) {
          buffers.push(layer[name].buffer);
        }
      }
    }
    buffers.push(
      result.environmentalTensors.atmosphericBytes.buffer,
      result.environmentalTensors.marineBytes.buffer,
    );
  } else if (parameters.kind === "pack") {
    result = packWeatherFieldDetailed(
      parameters.field,
      parameters.width,
      parameters.height,
      parameters.options,
    );
    buffers.push(result.bytes.buffer);
    if (result.material) {
      buffers.push(result.material.bytes.buffer);
    }
    if (result.vertical) {
      buffers.push(result.vertical.bytes.buffer);
    }
    if (result.layers) {
      buffers.push(result.layers.bytes.buffer);
      for (const material of result.layers.materials ?? []) {
        if (material) {
          buffers.push(material.bytes.buffer);
        }
      }
    }
  } else if (parameters.kind === "flow") {
    result = await tensorCloudMaterialFlow(
      parameters.field,
      parameters.timeMs,
      () => false,
      false,
    );
    buffers.push(result.displacement.buffer, result.velocity.buffer);
  } else if (parameters.kind === "fused") {
    const field = await generateSynopticWeatherField(
      parameters.seed,
      parameters.width,
      parameters.height,
      parameters.timeMs,
      () => false,
      false,
      parameters.independentCloudLayers === true,
    );
    const packed = packWeatherFieldDetailed(
      field,
      parameters.packWidth ?? parameters.width,
      parameters.packHeight ?? parameters.height,
      parameters.options,
    );
    const flow = await tensorCloudMaterialFlow(
      field.environmentalTensors,
      parameters.timeMs,
      () => false,
      false,
    );
    for (const name of [
      "coverage",
      "type",
      "baseMeters",
      "topMeters",
      "densityBias",
      "material",
      "opticalDepth",
    ]) {
      if (field[name]) {
        buffers.push(field[name].buffer);
      }
    }
    buffers.push(
      field.environmentalTensors.atmosphericBytes.buffer,
      field.environmentalTensors.marineBytes.buffer,
      packed.bytes.buffer,
      flow.displacement.buffer,
      flow.velocity.buffer,
    );
    if (packed.material) {
      buffers.push(packed.material.bytes.buffer);
    }
    if (packed.vertical) {
      buffers.push(packed.vertical.bytes.buffer);
    }
    if (packed.layers) {
      buffers.push(packed.layers.bytes.buffer);
      for (const material of packed.layers.materials ?? []) {
        if (material) {
          buffers.push(material.bytes.buffer);
        }
      }
    }
    result = { field, packed, flow };
  } else {
    throw new Error("Unknown cloud weather task.");
  }
  transferableObjects.push(...new Set(buffers));
  return result;
}

export default createTaskProcessorWorker(createCloudWeather);
