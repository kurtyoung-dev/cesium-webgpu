import {
  recordCloudPass,
  type CloudFrameCounters,
} from "./WebGPUCloudObservability.js";
import { gpuData } from "./webgpuTypeHelpers.js";
import {
  failCloudCommand,
  recordCloudCommand,
  recordCloudUpload,
  settleCloudCommands,
} from "./WebGPUCloudCommandLedger.js";
import type { WebGPUPassTimestampProvider } from "./WebGPUPerformanceManager.js";

type TimingContext = Partial<WebGPUPassTimestampProvider> & {
  _cloudCache?: { observability?: CloudFrameCounters } | null;
};
interface CommandTiming {
  writes?: GPUComputePassTimestampWrites;
  markers: number;
  completedMarkers: number;
}
function beginCommandTiming(
  encoder: GPUCommandEncoder,
  context: unknown,
  label: string,
  timing: CommandTiming,
): void {
  //>>includeStart('debug', pragmas.debug);
  const value = context as TimingContext | undefined;
  const writes = value?.withComputePassTimestamps?.({ label }).timestampWrites;
  timing.writes = writes;
  if (writes?.beginningOfPassWriteIndex !== undefined) {
    const pass = encoder.beginComputePass({
      label,
      timestampWrites: {
        querySet: writes.querySet,
        beginningOfPassWriteIndex: writes.beginningOfPassWriteIndex,
      },
    });
    timing.markers++;
    recordCloudPass(value?._cloudCache?.observability, label);
    pass.end();
    timing.completedMarkers++;
  }
  //>>includeEnd('debug');
}
function endCommandTiming(
  encoder: GPUCommandEncoder,
  context: unknown,
  label: string,
  timing: CommandTiming,
): void {
  //>>includeStart('debug', pragmas.debug);
  const writes = timing.writes;
  if (writes?.endOfPassWriteIndex !== undefined) {
    const pass = encoder.beginComputePass({
      label,
      timestampWrites: {
        querySet: writes.querySet,
        endOfPassWriteIndex: writes.endOfPassWriteIndex,
      },
    });
    timing.markers++;
    recordCloudPass(
      (context as TimingContext)?._cloudCache?.observability,
      label,
    );
    pass.end();
    timing.completedMarkers++;
  }
  //>>includeEnd('debug');
}
export function cloudTextureCopyBytes(
  source: GPUImageCopyTexture,
  size: GPUExtent3D,
): number | undefined {
  const bytes: Partial<Record<GPUTextureFormat, number>> = {
    r8unorm: 1,
    r8uint: 1,
    r16float: 2,
    rg8unorm: 2,
    r32float: 4,
    r32uint: 4,
    rg16float: 4,
    rgba8unorm: 4,
    "rgba8unorm-srgb": 4,
    bgra8unorm: 4,
    "bgra8unorm-srgb": 4,
    rgba16float: 8,
    rg32float: 8,
    rgba32float: 16,
  };
  const b = bytes[source.texture.format];
  const extent = size as GPUExtent3DDict;
  // Reading a one-shot iterable here could consume the extent before the native copy.
  const values: unknown[] | undefined = Array.isArray(size)
    ? size
    : ArrayBuffer.isView(size) && !(size instanceof DataView)
      ? Array.from(size as unknown as Iterable<unknown>)
      : size && typeof size === "object" && "width" in size
        ? [extent.width, extent.height ?? 1, extent.depthOrArrayLayers ?? 1]
        : undefined;
  if (
    !values ||
    values.length < 1 ||
    values.length > 3 ||
    values.some(
      (value) =>
        typeof value !== "number" || !Number.isSafeInteger(value) || value < 0,
    )
  ) {
    return undefined;
  }
  const count =
    Number(values[0]) *
    Number(values[1] ?? 1) *
    Number(values[2] ?? 1) *
    (b ?? NaN);
  return Number.isSafeInteger(count) && count >= 0 ? count : undefined;
}
function completeCommand(
  encoder: GPUCommandEncoder,
  context: unknown,
  _label: string,
  timing: CommandTiming,
  kind: "texture" | "buffer" | "clear",
  bytes: number | undefined,
  direct: boolean,
): void {
  //>>includeStart('debug', pragmas.debug);
  recordCloudCommand(
    context,
    encoder,
    kind,
    bytes,
    direct,
    timing.markers,
    timing.completedMarkers,
  );
  //>>includeEnd('debug');
}
export function copyCloudTexture(
  encoder: GPUCommandEncoder,
  source: GPUImageCopyTexture,
  destination: GPUImageCopyTexture,
  size: GPUExtent3D,
  context?: unknown,
  direct = false,
): void {
  //>>includeStart('debug', pragmas.debug);
  const timing: CommandTiming = { markers: 0, completedMarkers: 0 };
  let encoded = false;
  //>>includeEnd('debug');
  try {
    //>>includeStart('debug', pragmas.debug);
    beginCommandTiming(encoder, context, "Cloud texture copy", timing);
    //>>includeEnd('debug');
    encoder.copyTextureToTexture(source, destination, size);
    //>>includeStart('debug', pragmas.debug);
    encoded = true;
    endCommandTiming(encoder, context, "Cloud texture copy", timing);
    //>>includeEnd('debug');
  } catch (error) {
    //>>includeStart('debug', pragmas.debug);
    if (encoded) {
      completeCommand(
        encoder,
        context,
        "Cloud texture copy",
        timing,
        "texture",
        cloudTextureCopyBytes(source, size),
        direct,
      );
    }
    failCloudCommand(context, encoded ? 0 : timing.markers);
    //>>includeEnd('debug');
    throw error;
  }
  //>>includeStart('debug', pragmas.debug);
  completeCommand(
    encoder,
    context,
    "Cloud texture copy",
    timing,
    "texture",
    cloudTextureCopyBytes(source, size),
    direct,
  );
  //>>includeEnd('debug');
}
export function copyCloudBuffer(
  encoder: GPUCommandEncoder,
  source: GPUBuffer,
  sourceOffset: number,
  destination: GPUBuffer,
  destinationOffset: number,
  size: number,
  context?: unknown,
  direct = false,
): void {
  //>>includeStart('debug', pragmas.debug);
  const timing: CommandTiming = { markers: 0, completedMarkers: 0 };
  let encoded = false;
  //>>includeEnd('debug');
  try {
    //>>includeStart('debug', pragmas.debug);
    beginCommandTiming(encoder, context, "Cloud buffer copy", timing);
    //>>includeEnd('debug');
    encoder.copyBufferToBuffer(
      source,
      sourceOffset,
      destination,
      destinationOffset,
      size,
    );
    //>>includeStart('debug', pragmas.debug);
    encoded = true;
    endCommandTiming(encoder, context, "Cloud buffer copy", timing);
    //>>includeEnd('debug');
  } catch (error) {
    //>>includeStart('debug', pragmas.debug);
    if (encoded) {
      completeCommand(
        encoder,
        context,
        "Cloud buffer copy",
        timing,
        "buffer",
        size,
        direct,
      );
    }
    failCloudCommand(context, encoded ? 0 : timing.markers);
    //>>includeEnd('debug');
    throw error;
  }
  //>>includeStart('debug', pragmas.debug);
  completeCommand(
    encoder,
    context,
    "Cloud buffer copy",
    timing,
    "buffer",
    size,
    direct,
  );
  //>>includeEnd('debug');
}
export function clearCloudBuffer(
  encoder: GPUCommandEncoder,
  buffer: GPUBuffer,
  offset = 0,
  size?: number,
  context?: unknown,
): void {
  //>>includeStart('debug', pragmas.debug);
  const timing: CommandTiming = { markers: 0, completedMarkers: 0 };
  let encoded = false;
  //>>includeEnd('debug');
  try {
    //>>includeStart('debug', pragmas.debug);
    beginCommandTiming(encoder, context, "Cloud buffer clear", timing);
    //>>includeEnd('debug');
    encoder.clearBuffer(buffer, offset, size);
    //>>includeStart('debug', pragmas.debug);
    encoded = true;
    endCommandTiming(encoder, context, "Cloud buffer clear", timing);
    //>>includeEnd('debug');
  } catch (error) {
    //>>includeStart('debug', pragmas.debug);
    if (encoded) {
      completeCommand(
        encoder,
        context,
        "Cloud buffer clear",
        timing,
        "clear",
        size ?? buffer.size - offset,
        false,
      );
    }
    failCloudCommand(context, encoded ? 0 : timing.markers);
    //>>includeEnd('debug');
    throw error;
  }
  //>>includeStart('debug', pragmas.debug);
  completeCommand(
    encoder,
    context,
    "Cloud buffer clear",
    timing,
    "clear",
    size ?? buffer.size - offset,
    false,
  );
  //>>includeEnd('debug');
}
export function submitCloudCommands(
  device: GPUDevice,
  encoder: GPUCommandEncoder,
  context?: unknown,
): void {
  try {
    device.queue.submit([encoder.finish()]);
    settleCloudCommands(context, encoder, true);
  } catch (error) {
    failCloudCommand(context);
    settleCloudCommands(context, encoder, false);
    throw error;
  }
}
export function writeCloudBuffer(
  device: GPUDevice,
  buffer: GPUBuffer,
  offset: number,
  data: ArrayBufferView | ArrayBuffer,
  context?: unknown,
): void {
  try {
    device.queue.writeBuffer(buffer, offset, gpuData(data));
  } catch (error) {
    recordCloudUpload(context, data.byteLength, false);
    throw error;
  }
  //>>includeStart('debug', pragmas.debug);
  recordCloudUpload(context, data.byteLength, true);
  //>>includeEnd('debug');
}
export { settleCloudCommands };
