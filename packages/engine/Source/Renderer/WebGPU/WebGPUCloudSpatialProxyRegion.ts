// Regions use overlapping, world-fixed equirectangular windows. Identifiers fit
// exactly in f32 query uniforms and never become shader specialization keys.
import {
  CLOUD_SPATIAL_GLOBAL_REGION,
  cloudSpatialRegionDomain as regionDomain,
} from "../../Scene/Weather/CloudSpatialRegion.js";
import {
  cloudSpatialProxyDemand,
  type CloudSpatialProxyDemand,
} from "./WebGPUCloudSpatialProxyDemand.js";
export { CLOUD_SPATIAL_GLOBAL_REGION };
export function cloudSpatialRegionDomain(
  id: number,
): [number, number, number, number] {
  return regionDomain(id);
}
export function cloudSpatialRegionId(
  data: Float32Array,
  width: number,
  enabled: boolean,
  coverage: "view" | "global" = "view",
  demand?: CloudSpatialProxyDemand,
): number | null {
  if (!enabled) {
    return 0;
  }
  if (
    data.length !== 196 ||
    !data.every(Number.isFinite) ||
    !(data[5] > 0) ||
    !(data[61] > 0) ||
    !(data[42] > 0) ||
    !Number.isSafeInteger(width) ||
    !(width > 0)
  ) {
    return null;
  }
  // CPU addition retains double precision; no unsplit position is uploaded.
  const x = data[120] + data[124],
    y = data[121] + data[125],
    z = data[122] + data[126];
  const radius = Math.hypot(x, y, z);
  if (!(radius > 0)) {
    return null;
  }
  if (coverage === "global") {
    return CLOUD_SPATIAL_GLOBAL_REGION;
  }
  if (coverage !== "view") {
    return null;
  }
  const selected = cloudSpatialProxyDemand(data, demand);
  if (!selected) {
    return null;
  }
  const latitude = (0.5 - selected[1]) * Math.PI;
  if (Math.abs(latitude) > (80 * Math.PI) / 180) {
    return null;
  }
  const u = selected[0],
    v = selected[1];
  const top = Math.max(data[41], data[115], data[117], data[119], 0);
  const footprint = (2 * Math.max(data[63] - top, 1) * data[5]) / data[61];
  const globalCell = (2 * Math.PI * (data[42] + top)) / width;
  const level = Math.max(
    1,
    Math.min(
      11,
      Math.ceil(Math.log2((globalCell * 2 * Math.SQRT2) / footprint)),
    ),
  );
  const side = 2 ** (level + 1),
    span = 2 / side;
  const cx = Math.round(u * side) % side,
    cy = Math.round(v * side);
  if (cy <= 1 || cy >= side - 1 || v - span < 0 || v + span > 1) {
    return null;
  }
  const offset = (side * side - 16) / 3;
  // A separate sign keeps every finest-level index exactly representable in f32.
  return level === 11 ? -(cx * side + cy + 1) : offset + cx * side + cy + 1;
}
