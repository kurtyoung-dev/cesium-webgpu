import type { PackedWeatherSnapshot } from "./WeatherProvider.js";
import type { PackedWeatherCloudMaterial } from "./WeatherCloudMaterialCodec.js";
import type { WeatherPackResult } from "./WeatherTexPacker.js";

// Compares four bytes per step when both views are word aligned; a per-element
// callback over a whole weather plane would stall the main thread.
function sameWeatherBytes(left: Uint8Array, right: Uint8Array): boolean {
  if (left === right) {
    return true;
  }
  if (left.length !== right.length) {
    return false;
  }
  let start = 0;
  if (left.byteOffset % 4 === 0 && right.byteOffset % 4 === 0) {
    const words = left.length >>> 2;
    const a = new Uint32Array(left.buffer, left.byteOffset, words);
    const b = new Uint32Array(right.buffer, right.byteOffset, words);
    for (let i = 0; i < words; i++) {
      if (a[i] !== b[i]) {
        return false;
      }
    }
    start = words * 4;
  }
  for (let i = start; i < left.length; i++) {
    if (left[i] !== right[i]) {
      return false;
    }
  }
  return true;
}

function sameWeatherMaterial(
  left: PackedWeatherCloudMaterial | undefined,
  right: PackedWeatherCloudMaterial | undefined,
): boolean {
  return (
    left === right ||
    Boolean(
      left &&
      right &&
      left.width === right.width &&
      left.height === right.height &&
      sameWeatherBytes(left.bytes, right.bytes),
    )
  );
}

export function sameWeatherPhysicalContent(
  previous: PackedWeatherSnapshot,
  next: WeatherPackResult,
): boolean {
  const a = previous.vertical,
    b = next.vertical,
    x = previous.layers,
    y = next.layers;
  return (
    sameWeatherBytes(previous.bytes, next.bytes) &&
    sameWeatherMaterial(previous.material, next.material) &&
    (a === b ||
      Boolean(
        a &&
        b &&
        a.minimumBase === b.minimumBase &&
        a.maximumTop === b.maximumTop &&
        sameWeatherBytes(a.bytes, b.bytes),
      )) &&
    (x === y ||
      Boolean(
        x &&
        y &&
        sameWeatherBytes(x.bytes, y.bytes) &&
        x.bounds.every((bounds, index) => {
          const other = y.bounds[index];
          return (
            bounds === other ||
            Boolean(
              bounds &&
              other &&
              bounds.minimumBase === other.minimumBase &&
              bounds.maximumTop === other.maximumTop,
            )
          );
        }) &&
        [0, 1, 2].every((index) =>
          sameWeatherMaterial(x.materials?.[index], y.materials?.[index]),
        ),
      ))
  );
}
