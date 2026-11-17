import type { PackedWeatherCloudMaterial } from "../../Scene/Weather/WeatherCloudMaterialCodec.js";

export function cloudMaterialFootprintLength(
  width: number,
  height: number,
): number {
  let columns = Math.ceil(width / 16),
    rows = Math.ceil(height / 16),
    count = 0;
  for (;;) {
    count += columns * rows;
    if (columns === 1 && rows === 1) {
      return count;
    }
    columns = Math.ceil(columns / 2);
    rows = Math.ceil(rows / 2);
  }
}

// Every level is a maximum, including optical support before interpolation.
// Sixteen-texel base blocks keep the metadata small relative to material data.
export function buildCloudMaterialFootprint(
  field: PackedWeatherCloudMaterial,
): Uint32Array {
  const { width, height, bytes } = field;
  const output = new Uint32Array(cloudMaterialFootprintLength(width, height));
  let columns = Math.ceil(width / 16),
    rows = Math.ceil(height / 16);
  const plane = width * height * 4;
  for (let y = 0; y < height; y++) {
    const row = Math.floor(y / 16) * columns;
    for (let x = 0; x < width; x++) {
      const a = (y * width + x) * 4,
        b = plane + a,
        c = plane * 2 + a;
      if (
        bytes[a] === 0 ||
        (bytes[a + 1] | bytes[a + 2]) === 0 ||
        (bytes[a + 3] | bytes[b]) === 0 ||
        bytes[c + 1] === 0
      ) {
        continue;
      }
      const target = row + Math.floor(x / 16);
      output[target] = Math.max(output[target], bytes[c + 2]);
    }
  }
  let offset = 0;
  while (columns > 1 || rows > 1) {
    const nextColumns = Math.ceil(columns / 2),
      nextRows = Math.ceil(rows / 2);
    const nextOffset = offset + columns * rows;
    for (let y = 0; y < rows; y++) {
      for (let x = 0; x < columns; x++) {
        const target =
          nextOffset + Math.floor(y / 2) * nextColumns + Math.floor(x / 2);
        output[target] = Math.max(
          output[target],
          output[offset + y * columns + x],
        );
      }
    }
    offset = nextOffset;
    columns = nextColumns;
    rows = nextRows;
  }
  return output;
}
