// Regions use overlapping, world-fixed equirectangular windows. Identifiers fit
// exactly in f32 query uniforms and never become shader specialization keys.
export const CLOUD_SPATIAL_GLOBAL_REGION = 16777216;

export function validCloudSpatialRegionId(id: number): boolean {
  if (!Number.isSafeInteger(id)) {
    return false;
  }
  if (id === 0 || id === CLOUD_SPATIAL_GLOBAL_REGION) {
    return true;
  }
  if (id < 0) {
    const index = -id - 1;
    return index < 4096 * 4096 && index % 4096 >= 1 && index % 4096 <= 4095;
  }
  let side = 4,
    offset = 0;
  while (side < 2048 && id - 1 >= offset + side * side) {
    offset += side * side;
    side *= 2;
  }
  const index = id - 1 - offset;
  return (
    index >= 0 &&
    index < side * side &&
    index % side >= 1 &&
    index % side <= side - 1
  );
}

export function cloudSpatialRegionDomain(
  id: number,
): [number, number, number, number] {
  // An invalid identity cannot justify a smaller support domain.
  if (!validCloudSpatialRegionId(id)) {
    return [0, 0, 1, 1];
  }
  if (id === 0 || id === CLOUD_SPATIAL_GLOBAL_REGION) {
    return [0, 0, 1, 1];
  }
  if (id < 0) {
    const index = -id - 1;
    return [
      ((Math.floor(index / 4096) - 1) / 4096 + 1) % 1,
      ((index % 4096) - 1) / 4096,
      1 / 2048,
      1 / 2048,
    ];
  }
  let level = 1,
    side = 4,
    offset = 0;
  while (level < 10 && id - 1 >= offset + side * side) {
    offset += side * side;
    side *= 2;
    level++;
  }
  const index = id - 1 - offset,
    x = Math.floor(index / side),
    y = index % side,
    span = 2 / side;
  return [((x - 1) / side + 1) % 1, (y - 1) / side, span, span];
}

export default cloudSpatialRegionDomain;
