import {
  validCloudMaterialFlow,
  type CloudMaterialFlowField,
} from "../../Scene/Weather/CloudMaterialFlow.js";

export function packCloudMaterialFlow(
  field: CloudMaterialFlowField | undefined,
): ArrayBuffer {
  if (field && !validCloudMaterialFlow(field)) {
    throw new Error("Invalid cloud material flow snapshot.");
  }
  const count = field ? field.width * field.height : 0;
  const levels = field?.altitudes?.length ?? 1;
  const packed = new ArrayBuffer(16 + (field ? (count + 2) * levels : 1) * 32);
  new Uint32Array(packed, 0, 4).set([
    field?.width ?? 0,
    field?.height ?? 0,
    count,
    field?.altitudes?.length ?? 0,
  ]);
  const values = new Float32Array(packed, 16);
  if (field) {
    for (let level = 0; level < levels; level++) {
      const source = level * count * 4,
        target = level * (count + 2) * 8;
      for (let i = 0; i < count; i++) {
        values.set(
          field.displacement.subarray(source + i * 4, source + i * 4 + 4),
          target + i * 8,
        );
        values.set(
          field.velocity.subarray(source + i * 4, source + i * 4 + 4),
          target + i * 8 + 4,
        );
      }
      values[target + count * 8 + 3] = field.altitudes?.[level] ?? 0;
      for (let pole = 0; pole < 2; pole++) {
        for (let axis = 0; axis < 3; axis++) {
          let displacement = 0,
            velocity = 0;
          const row = pole === 0 ? 0 : field.height - 1;
          for (let x = 0; x < field.width; x++) {
            displacement +=
              field.displacement[source + (row * field.width + x) * 4 + axis];
            velocity +=
              field.velocity[source + (row * field.width + x) * 4 + axis];
          }
          values[target + (count + pole) * 8 + axis] =
            displacement / field.width;
          values[target + (count + pole) * 8 + 4 + axis] =
            velocity / field.width;
        }
      }
    }
  }
  return packed;
}
