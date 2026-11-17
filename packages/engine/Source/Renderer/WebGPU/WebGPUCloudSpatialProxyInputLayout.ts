import {
  cloudWeatherMaterialFields,
  cloudWeatherMaterialLayout,
  type CloudWeatherMaterialLayout,
} from "./WebGPUCloudWeatherMaterialLayout.js";
import { packCloudMaterialFlow } from "./WebGPUCloudMaterialFlowLayout.js";
import type { PackedWeatherSnapshot } from "../../Scene/Weather/WeatherProvider.js";
import type { CloudSpatialProxyInputs } from "./WebGPUCloudSpatialProxyTypes.js";

export interface CloudSpatialInputImage {
  readonly width: number;
  readonly height: number;
  readonly depth: number;
  readonly planes: readonly Uint8Array[];
}

export interface CloudSpatialInputLayout {
  readonly images: readonly CloudSpatialInputImage[];
  readonly material?: CloudWeatherMaterialLayout;
  readonly flow?: ArrayBuffer;
  readonly bytes: number;
}

function image(
  snapshot: PackedWeatherSnapshot,
  inputs: Readonly<CloudSpatialProxyInputs>,
): CloudSpatialInputImage {
  const planes = [snapshot.bytes];
  if (inputs.vertical) {
    planes.push(snapshot.vertical!.bytes);
  }
  if (inputs.populations) {
    planes.push(snapshot.layers!.bytes);
  }
  return {
    width: snapshot.width,
    height: snapshot.height,
    depth: inputs.populations ? 11 : inputs.vertical ? 2 : 1,
    planes,
  };
}

export function cloudSpatialProxyInputLayout(
  inputs: Readonly<CloudSpatialProxyInputs>,
): CloudSpatialInputLayout {
  const images = [image(inputs.publication, inputs)];
  if (inputs.previousPublication) {
    images.push(image(inputs.previousPublication, inputs));
  }
  const material = inputs.typedMaterials
    ? cloudWeatherMaterialLayout(
        cloudWeatherMaterialFields(
          inputs.publication,
          inputs.previousPublication,
          inputs.populations,
        ),
      )
    : undefined;
  const flow = inputs.geographic
    ? packCloudMaterialFlow(inputs.publication.flow)
    : undefined;
  const bytes =
    images.reduce(
      (sum, value) => sum + value.width * value.height * value.depth * 4,
      0,
    ) +
    (material?.bytes ?? 0) +
    (flow?.byteLength ?? 0);
  return { images, material, flow, bytes };
}
