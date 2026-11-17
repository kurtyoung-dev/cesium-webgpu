import CloudTypeProfile from "../../Scene/CloudTypeProfile.js";
import CloudType from "../../Scene/CloudType.js";
import {
  validPackedWeatherCloudMaterial,
  type PackedWeatherCloudMaterial,
} from "../../Scene/Weather/WeatherCloudMaterialCodec.js";
import type { PackedWeatherSnapshot } from "../../Scene/Weather/WeatherProvider.js";
import {
  buildCloudMaterialFootprint,
  cloudMaterialFootprintLength,
} from "./WebGPUCloudMaterialFootprint.js";

export const CLOUD_WEATHER_MATERIAL_HEADER_BYTES = 144;
// The first runtime-array element occupies a tail rounded to the struct alignment.
const MIN_BUFFER_BYTES = CLOUD_WEATHER_MATERIAL_HEADER_BYTES + 16;
export type CloudWeatherMaterialPart = {
  field: PackedWeatherCloudMaterial;
  footprint: Uint32Array;
  index: number;
  offset: number;
  columnOffset?: number;
};
export type CloudWeatherMaterialLayout = {
  header: ArrayBuffer;
  parts: CloudWeatherMaterialPart[];
  bytes: number;
  count: number;
  maximumStretch: number;
};
const footprints = new WeakMap<PackedWeatherCloudMaterial, Uint32Array>();

export function cloudWeatherMaterialFields(
  current: PackedWeatherSnapshot | undefined,
  previous: PackedWeatherSnapshot | undefined,
  populations: boolean,
): (PackedWeatherCloudMaterial | undefined)[] {
  return [
    current?.material,
    populations ? current?.layers?.materials?.[0] : undefined,
    populations ? current?.layers?.materials?.[1] : undefined,
    populations ? current?.layers?.materials?.[2] : undefined,
    previous?.material,
    populations ? previous?.layers?.materials?.[0] : undefined,
    populations ? previous?.layers?.materials?.[1] : undefined,
    populations ? previous?.layers?.materials?.[2] : undefined,
  ].map((value) =>
    validPackedWeatherCloudMaterial(value) ? value : undefined,
  );
}

export function cloudWeatherMaterialLayout(
  fields: readonly (PackedWeatherCloudMaterial | undefined)[],
  columns = false,
): CloudWeatherMaterialLayout {
  const header = new ArrayBuffer(CLOUD_WEATHER_MATERIAL_HEADER_BYTES),
    descriptors = new Uint32Array(header, 16, 32);
  const parts: CloudWeatherMaterialPart[] = [];
  let words = 0,
    maximumStretch = 0;
  for (let index = 0; index < fields.length; index++) {
    const field = fields[index];
    if (!field) {
      continue;
    }
    let footprint = footprints.get(field);
    if (!footprint) {
      footprint = buildCloudMaterialFootprint(field);
      footprints.set(field, footprint);
    }
    const cells = field.width * field.height,
      optical = field.bytes.length === cells * 16;
    const columnOffset =
      columns && optical ? words + field.bytes.length / 4 : undefined;
    const bounds =
      words + field.bytes.length / 4 + (columnOffset === undefined ? 0 : cells);
    descriptors.set([field.width, field.height, words, bounds + 1], index * 4);
    parts.push({ field, footprint, index, offset: words, columnOffset });
    words = bounds + footprint.length;
    maximumStretch = Math.max(maximumStretch, footprint[footprint.length - 1]);
  }
  const reference = CloudTypeProfile.get(CloudType.CUMULUS);
  new Float32Array(header, 0, 4).set([
    reference.baseDensity * reference.extinction,
    reference.phaseG,
    maximumStretch,
    2,
  ]);
  return {
    header,
    parts,
    bytes: Math.max(
      MIN_BUFFER_BYTES,
      CLOUD_WEATHER_MATERIAL_HEADER_BYTES + words * 4,
    ),
    count: parts.length,
    maximumStretch,
  };
}

export function cloudWeatherMaterialLayoutBytes(
  fields: readonly (PackedWeatherCloudMaterial | undefined)[],
): number {
  return Math.max(
    MIN_BUFFER_BYTES,
    CLOUD_WEATHER_MATERIAL_HEADER_BYTES +
      fields.reduce(
        (sum, field) =>
          sum +
          (field
            ? field.bytes.byteLength +
              cloudMaterialFootprintLength(field.width, field.height) * 4
            : 0),
        0,
      ),
  );
}
