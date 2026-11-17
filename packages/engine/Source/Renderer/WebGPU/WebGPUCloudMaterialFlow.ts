import JulianDate from "../../Core/JulianDate.js";
export type { CloudMaterialFlowField } from "../../Scene/Weather/CloudMaterialFlow.js";
import type { CloudMaterialFlowField } from "../../Scene/Weather/CloudMaterialFlow.js";
import { packCloudMaterialFlow } from "./WebGPUCloudMaterialFlowLayout.js";

function isJulianDateParts(
  value: unknown,
): value is { dayNumber: number; secondsOfDay: number } {
  return (
    typeof value === "object" &&
    value !== null &&
    "dayNumber" in value &&
    "secondsOfDay" in value &&
    typeof value.dayNumber === "number" &&
    typeof value.secondsOfDay === "number"
  );
}

export class CloudMaterialFlowResources {
  buffer: GPUBuffer | null = null;
  source: CloudMaterialFlowField | undefined;
  bytes = 0;
  private retired: GPUBuffer[] = [];
  private frame = -1;
  private epoch: JulianDate | undefined;
  private epochSource: CloudMaterialFlowField | undefined;

  /**
   * The flow field's age at `time`, in seconds, bounded to +/-900. `time` is
   * the frame's Julian date, which the frame state types opaquely; anything
   * that is not one gives 0.
   */
  ageSeconds(field: CloudMaterialFlowField | undefined, time: unknown): number {
    if (this.epochSource !== field) {
      this.epochSource = field;
      this.epoch = field
        ? JulianDate.fromDate(new Date(field.timeMs))
        : undefined;
    }
    if (
      !this.epoch ||
      !isJulianDateParts(time) ||
      !Number.isFinite(time.dayNumber) ||
      !Number.isFinite(time.secondsOfDay)
    ) {
      return 0;
    }
    return Math.max(
      -900,
      Math.min(
        900,
        (time.dayNumber - this.epoch.dayNumber) * 86400 +
          time.secondsOfDay -
          this.epoch.secondsOfDay,
      ),
    );
  }

  prepare(
    device: GPUDevice,
    field: CloudMaterialFlowField | undefined,
    frame: number,
  ): GPUBuffer {
    if (frame !== this.frame) {
      for (const buffer of this.retired) {
        buffer.destroy();
      }
      this.retired.length = 0;
      this.frame = frame;
    }
    if (this.buffer && this.source === field) {
      return this.buffer;
    }
    const packed = packCloudMaterialFlow(field);
    const buffer = device.createBuffer({
      label: "Cloud geographic material flow",
      size: packed.byteLength,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
    });
    try {
      device.queue.writeBuffer(buffer, 0, packed);
    } catch (error) {
      buffer.destroy();
      throw error;
    }
    // Earlier prepared views may still reference this frame's previous snapshot.
    if (this.buffer) {
      this.retired.push(this.buffer);
    }
    this.buffer = buffer;
    this.source = field;
    this.bytes = packed.byteLength;
    return buffer;
  }

  destroy(): void {
    this.buffer?.destroy();
    for (const buffer of this.retired) {
      buffer.destroy();
    }
    this.buffer = null;
    this.source = undefined;
    this.bytes = 0;
    this.retired.length = 0;
    this.frame = -1;
    this.epoch = undefined;
    this.epochSource = undefined;
  }
}
