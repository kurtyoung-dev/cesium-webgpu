import type { PackedWeatherSnapshot } from "../../Scene/Weather/WeatherProvider.js";
import { validPackedWeatherCloudMaterial } from "../../Scene/Weather/WeatherCloudMaterialCodec.js";
import { CloudWeatherMaterialResources } from "./WebGPUCloudWeatherMaterial.js";

interface TypedWeatherContext {
  scheduleCloudResourceDestroy?: (
    resource: GPUBuffer | GPUTexture,
    acknowledged: (success: boolean) => void,
  ) => void;
}
const retiringOwners = new Set<CloudTypedWeather>();

// One owner keeps the neutral layout binding and both material epochs together.
export class CloudTypedWeather {
  readonly neutral: CloudWeatherMaterialResources;
  readonly materials: CloudWeatherMaterialResources;
  buffer: GPUBuffer | null = null;
  active = false;
  readonly device: GPUDevice;
  private readonly context: TypedWeatherContext;
  private pending = 0;
  private destroyed = false;
  constructor(device: GPUDevice, context: TypedWeatherContext) {
    this.device = device;
    this.context = context;
    const retire = (
      resource: GPUBuffer | GPUTexture,
      released: () => void,
      failed?: () => void,
    ): void => {
      this.pending++;
      retiringOwners.add(this);
      let settled = false;
      const acknowledge = (success: boolean): void => {
        if (settled) {
          return;
        }
        settled = true;
        this.pending--;
        try {
          if (success) {
            released();
          } else {
            failed?.();
          }
        } finally {
          this.releaseRetiredOwner();
        }
      };
      try {
        context.scheduleCloudResourceDestroy?.(resource, acknowledge);
      } catch (error) {
        acknowledge(false);
        throw error;
      }
    };
    // Binding 31 is always bound, so the neutral layout buffer is allocated
    // outside the refusable producer budget.
    this.neutral = new CloudWeatherMaterialResources(
      device,
      undefined,
      retire,
      true,
    );
    this.materials = new CloudWeatherMaterialResources(
      device,
      undefined,
      retire,
    );
    this.buffer = this.neutral.prepare(undefined, undefined, false, 0, true);
  }
  private releaseRetiredOwner(): void {
    if (
      this.destroyed &&
      this.pending === 0 &&
      this.neutral.allocatedBytes === 0 &&
      this.materials.allocatedBytes === 0
    ) {
      retiringOwners.delete(this);
    }
  }
  prepare(
    current: PackedWeatherSnapshot | undefined,
    previous: PackedWeatherSnapshot | undefined,
    populations: boolean,
    frame: number,
    requested: boolean,
    boundWeatherBytes?: Uint8Array | null,
  ): GPUBuffer | null {
    const coherent = (snapshot: PackedWeatherSnapshot | undefined): boolean =>
      snapshot !== undefined &&
      validPackedWeatherCloudMaterial(snapshot.material) &&
      (!populations ||
        snapshot.layers?.materials?.every(
          (value) =>
            value === undefined || validPackedWeatherCloudMaterial(value),
        ) === true);
    const enabled =
      requested &&
      typeof this.context.scheduleCloudResourceDestroy === "function" &&
      this.device.limits.maxStorageBuffersPerShaderStage >= 4 &&
      current?.bytes === boundWeatherBytes &&
      coherent(current) &&
      (!previous || coherent(previous));
    const material = this.materials.prepare(
      current,
      previous,
      populations,
      frame,
      enabled,
    );
    this.active = enabled && material !== null && this.materials.hasData;
    this.buffer = this.active ? material : this.neutral.buffer;
    return this.buffer;
  }
  destroy(): void {
    this.destroyed = true;
    this.neutral.markGpuMemoryRetired();
    this.materials.markGpuMemoryRetired();
    this.neutral.destroy();
    this.materials.destroy();
    this.buffer = null;
    this.active = false;
    this.releaseRetiredOwner();
  }
}
