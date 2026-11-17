import type { PackedWeatherSnapshot } from "../../Scene/Weather/WeatherProvider.js";
import {
  registerCloudMemoryOwner,
  type CloudGpuResourceVisitor,
} from "./WebGPUCloudMemoryUsage.js";
import {
  cloudWeatherMaterialFields as materialFields,
  cloudWeatherMaterialLayout,
  cloudWeatherMaterialLayoutBytes,
  CLOUD_WEATHER_MATERIAL_HEADER_BYTES as HEADER_BYTES,
} from "./WebGPUCloudWeatherMaterialLayout.js";
export interface CloudWeatherOpticalColumns {
  readonly current: PackedWeatherSnapshot | undefined;
  readonly previous: PackedWeatherSnapshot | undefined;
  readonly allocatedBytes: number;
  readonly needsFrame: boolean;
  beginFrame(frame: number): void;
  deactivate(frame: number): void;
  markGpuMemoryRetired(): void;
  prepare(
    source: GPUBuffer,
    current: PackedWeatherSnapshot | undefined,
    previous: PackedWeatherSnapshot | undefined,
    populations: boolean,
    shape: GPUTextureView,
    detail: GPUTextureView,
    sampler: GPUSampler,
    data: Float32Array,
    frame: number,
    enabled: boolean,
    availableBytes: number,
    joint: boolean,
  ): GPUBuffer | null;
  destroy(): void;
}

import { CloudInputMemory } from "./WebGPUCloudInputMemory.js";
import {
  reserveCloudMemory,
  requiredCloudReservation,
  cloudMemoryRequestSupported,
  type CloudResourceRetire,
} from "./WebGPUCloudWorkBudgets.js";

const MAX_BUFFER_BYTES = 128 * 1024 * 1024;
const MAX_RETAINED_BYTES = 256 * 1024 * 1024;

export function cloudWeatherMaterialKeys(
  current: PackedWeatherSnapshot | undefined,
  previous: PackedWeatherSnapshot | undefined,
  populations: boolean,
): readonly unknown[] {
  return materialFields(current, previous, populations).flatMap((field) => [
    field?.bytes,
    field?.width ?? 0,
    field?.height ?? 0,
  ]);
}
export function cloudWeatherMaterialBytes(
  current: PackedWeatherSnapshot | undefined,
  previous: PackedWeatherSnapshot | undefined,
  populations: boolean,
): number {
  return cloudWeatherMaterialLayoutBytes(
    materialFields(current, previous, populations),
  );
}

export class CloudWeatherMaterialResources {
  buffer: GPUBuffer | null = null;
  private sourceBuffer: GPUBuffer | null = null;
  opticalColumns: CloudWeatherOpticalColumns | null = null;
  current: PackedWeatherSnapshot | undefined;
  previous: PackedWeatherSnapshot | undefined;
  populations = false;
  bytes = 0;
  fieldCount = 0;
  maximumFibreAspect = 1;
  generation = 0;
  hasData = false;
  hasOpticalColumns = false;
  pending = false;
  private readonly memory: CloudInputMemory;
  private memoryRetired = false;

  constructor(
    private readonly device: GPUDevice,
    private readonly createOpticalColumns?: () => CloudWeatherOpticalColumns,
    retire?: CloudResourceRetire,
    // A required set backs a binding that is always bound, so its allocations
    // are never refused by the producer budget.
    private readonly required = false,
  ) {
    this.memory = new CloudInputMemory(retire);
    registerCloudMemoryOwner(device, this, "WeatherMaterial");
  }

  // Prepared consumers use renderer-private optical fields; observations stay immutable.
  get renderCurrent(): PackedWeatherSnapshot | undefined {
    return this.buffer !== this.sourceBuffer
      ? (this.opticalColumns?.current ?? this.current)
      : this.current;
  }
  get renderPrevious(): PackedWeatherSnapshot | undefined {
    return this.buffer !== this.sourceBuffer
      ? (this.opticalColumns?.previous ?? this.previous)
      : this.previous;
  }
  get allocatedBytes(): number {
    return this.memory.bytes;
  }
  markGpuMemoryRetired(): void {
    this.memoryRetired = true;
    this.opticalColumns?.markGpuMemoryRetired();
  }

  get needsFrame(): boolean {
    return this.pending || this.opticalColumns?.needsFrame === true;
  }

  prepare(
    current: PackedWeatherSnapshot | undefined,
    previous: PackedWeatherSnapshot | undefined,
    populations: boolean,
    frame: number,
    enabled: boolean,
  ): GPUBuffer | null {
    this.opticalColumns?.beginFrame(frame);
    this.pending = false;
    if (!enabled) {
      this.memory.retire(this.sourceBuffer);
      this.opticalColumns?.deactivate(frame);
      this.buffer = null;
      this.sourceBuffer = null;
      this.current = undefined;
      this.previous = undefined;
      this.bytes = 0;
      this.fieldCount = 0;
      this.maximumFibreAspect = 1;
      this.hasData = false;
      this.hasOpticalColumns = false;
      this.populations = false;
      return null;
    }
    if (
      this.sourceBuffer &&
      this.current === current &&
      this.previous === previous &&
      this.populations === populations
    ) {
      return this.buffer;
    }
    if (this.sourceBuffer && this.populations === populations) {
      const sameCloud = (
        a: PackedWeatherSnapshot | undefined,
        b: PackedWeatherSnapshot | undefined,
      ) =>
        a === b ||
        (a !== undefined &&
          b !== undefined &&
          a.contentVersion === b.contentVersion &&
          a.width === b.width &&
          a.height === b.height &&
          a.bytes === b.bytes &&
          a.vertical === b.vertical &&
          a.layers === b.layers);
      const keys = cloudWeatherMaterialKeys(current, previous, populations);
      const retained = cloudWeatherMaterialKeys(
        this.current,
        this.previous,
        populations,
      );
      if (
        sameCloud(this.current, current) &&
        sameCloud(this.previous, previous) &&
        keys.every((value, index) => value === retained[index])
      ) {
        // Wind metadata can advance without changing the packed material payload.
        // Optical preparation still receives the new snapshots and validates its inputs.
        this.current = current;
        this.previous = previous;
        return this.buffer;
      }
    }
    const fields = materialFields(current, previous, populations);
    const size = cloudWeatherMaterialBytes(current, previous, populations);
    const limit = Math.min(
      MAX_BUFFER_BYTES,
      this.device.limits.maxStorageBufferBindingSize,
      this.device.limits.maxBufferSize,
    );
    if (size > limit) {
      this.opticalColumns?.deactivate(frame);
      return null;
    }
    const retained = this.memory.bytes;
    if (
      retained + size + (this.opticalColumns?.allocatedBytes ?? 0) >
      MAX_RETAINED_BYTES
    ) {
      this.opticalColumns?.deactivate(frame);
      this.pending = true;
      this.memory.retire(this.sourceBuffer);
      this.sourceBuffer = null;
      this.buffer = null;
      return null;
    }
    const reservation = this.required
      ? requiredCloudReservation(size)
      : reserveCloudMemory(this.device, size);
    if (!reservation) {
      this.pending = cloudMemoryRequestSupported(this.device, size);
      this.memory.retire(this.sourceBuffer);
      this.sourceBuffer = null;
      this.buffer = null;
      this.opticalColumns?.deactivate(frame);
      return null;
    }
    let buffer: GPUBuffer | undefined, count: number, maximumStretch: number;
    try {
      const layout = cloudWeatherMaterialLayout(fields);
      const header = layout.header;
      count = layout.count;
      maximumStretch = layout.maximumStretch;
      buffer = this.device.createBuffer({
        label: "Cloud regional physical materials",
        size,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
      });
      this.memory.add(buffer, reservation);
      this.device.queue.writeBuffer(buffer, 0, header);
      for (const part of layout.parts) {
        const offset = HEADER_BYTES + part.offset * 4;
        this.device.queue.writeBuffer(buffer, offset, part.field.bytes);
        this.device.queue.writeBuffer(
          buffer,
          offset + part.field.bytes.byteLength,
          part.footprint,
        );
      }
    } catch (error) {
      if (buffer) {
        this.memory.retire(buffer);
      } else {
        reservation.release();
      }
      throw error;
    }
    this.memory.retire(this.sourceBuffer);
    this.sourceBuffer = buffer;
    this.buffer = buffer;
    this.current = current;
    this.previous = previous;
    this.populations = populations;
    this.bytes = size;
    this.fieldCount = count;
    this.maximumFibreAspect = 1 + (maximumStretch * 15) / 255;
    this.hasData = count > 0;
    this.hasOpticalColumns = fields.some(
      (field) =>
        field && field.bytes.length === field.width * field.height * 16,
    );
    this.generation++;
    return buffer;
  }

  selectOpticalColumns(
    shape: GPUTextureView,
    detail: GPUTextureView,
    sampler: GPUSampler,
    data: Float32Array,
    frame: number,
    enabled: boolean,
    joint = false,
  ): GPUBuffer | null {
    if (enabled && this.sourceBuffer) {
      this.opticalColumns ??= this.createOpticalColumns?.() ?? null;
    }
    const corrected =
      this.opticalColumns?.prepare(
        this.sourceBuffer,
        this.current,
        this.previous,
        this.populations,
        shape,
        detail,
        sampler,
        data,
        frame,
        enabled,
        MAX_RETAINED_BYTES - this.allocatedBytes,
        joint,
      ) ?? null;
    const selected = corrected ?? this.sourceBuffer;
    if (this.buffer !== selected) {
      this.buffer = selected;
      this.generation++;
    }
    return this.buffer;
  }

  visitGpuResources(visit: CloudGpuResourceVisitor): void {
    //>>includeStart('debug', pragmas.debug);
    this.memory.visit(visit, this.memoryRetired);
    //>>includeEnd('debug');
  }

  destroy(): void {
    this.memory.destroy();
    this.opticalColumns?.destroy();
    this.opticalColumns = null;
    this.buffer = null;
    this.sourceBuffer = null;
    this.current = undefined;
    this.previous = undefined;
    this.bytes = 0;
    this.fieldCount = 0;
    this.maximumFibreAspect = 1;
    this.hasData = false;
    this.hasOpticalColumns = false;
    this.pending = false;
    this.populations = false;
  }
}
