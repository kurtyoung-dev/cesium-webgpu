import {
  cloudSpatialProxyMaterialKey,
  cloudSpatialProxyWidth,
  cloudSpatialProxyHeightSamples,
} from "./WebGPUCloudSpatialProxyMaterial.js";
import type { CloudSpatialProxyRequest } from "./WebGPUCloudSpatialProxyTypes.js";

/** Tracks a logical source epoch independently of GPU resources and frame leases. @private */
export class CloudSpatialProxyRootEpoch {
  private active: {
    source: string;
    references: readonly unknown[];
    values: readonly number[];
    current(): boolean;
  } | null = null;

  capture(
    request: Omit<CloudSpatialProxyRequest, "inputs"> & {
      inputs: Omit<CloudSpatialProxyRequest["inputs"], "current">;
    },
  ): CloudSpatialProxyRequest | null {
    const inputs = request.inputs;
    const references = [
      inputs.device,
      inputs.shape,
      inputs.detail,
      inputs.noiseSampler,
      inputs.shapeKey,
      inputs.detailKey,
      inputs.weather,
      inputs.weatherSampler,
      inputs.publication,
      inputs.previousWeather,
      inputs.previousPublication,
      inputs.materialBuffer,
      request.options.cloudSpatialProxyFormedMoments === true
        ? request.options.cloudSpatialProxyFormedDomain
        : undefined,
    ];
    const values = [
      inputs.resourceGeneration,
      inputs.noiseGeneration,
      inputs.materialGeneration,
      inputs.definesHi,
      inputs.definesExt,
      inputs.sampledTextures,
      inputs.storageBuffers,
      Number(inputs.typedMaterials),
      Number(inputs.populations),
      Number(inputs.vertical),
      Number(inputs.geographic),
      Number(inputs.transition),
      Number(request.options.cloudSpatialHlod === true),
      Number(request.options.cloudSpatialImpostor === true),
      Number(request.options.cloudSpatialProxyJointDecks === true),
      Number(request.options.cloudSpatialProxyFormedMoments === true),
      ...(request.options.cloudSpatialProxyFormedMoments === true
        ? (request.options.cloudSpatialProxyFormedDomain ?? [])
        : []),
      cloudSpatialProxyWidth(request.options),
      cloudSpatialProxyHeightSamples(request.options),
      ...request.wind,
      ...cloudSpatialProxyMaterialKey(
        request.data,
        request.options.cloudSpatialProxyFormedMoments === true,
      ),
    ];
    if (!values.every(Number.isFinite)) {
      this.invalidate();
      return null;
    }
    let epoch = this.active;
    if (
      !epoch ||
      epoch.source !== inputs.source ||
      epoch.references.length !== references.length ||
      !references.every((value, index) => value === epoch!.references[index]) ||
      epoch.values.length !== values.length ||
      !values.every((value, index) => Object.is(value, epoch!.values[index]))
    ) {
      const created: NonNullable<CloudSpatialProxyRootEpoch["active"]> = {
        source: inputs.source,
        references: Object.freeze(references),
        values: Object.freeze(values),
        current: () => this.active === created,
      };
      epoch = created;
      this.active = created;
    }
    return Object.freeze({
      ...request,
      inputs: Object.freeze({ ...inputs, current: epoch.current }),
    });
  }

  invalidate(): void {
    this.active = null;
  }
}
