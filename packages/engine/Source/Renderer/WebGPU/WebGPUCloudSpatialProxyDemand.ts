import { cloudDensityCacheRayFocus } from "./WebGPUCloudDensityCacheRay.js";

type Triple = readonly [number, number, number];
export interface CloudSpatialProxyDemand {
  viewDirection?: Triple;
  weatherBytes?: Uint8Array | null;
  weatherSize?: { width: number; height: number };
}

function weatherCandidates(
  bytes: Uint8Array,
  width: number,
  height: number,
): Float64Array {
  // One strongest texel per geographic bin bounds view work and retained CPU
  // storage. Coverage proposes demand; it never certifies empty cloud volumes.
  const values = new Float64Array(16 * 8 * 3);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const offset =
        (Math.floor((y * 8) / height) * 16 + Math.floor((x * 16) / width)) * 3;
      const coverage = bytes[(y * width + x) * 4];
      if (coverage > values[offset + 2]) {
        values.set([(x + 0.5) / width, (y + 0.5) / height, coverage], offset);
      }
    }
  }
  return values;
}
interface Projection {
  x: Triple;
  y: Triple;
  w: Triple;
  determinant: number;
  center: Triple;
}
function viewProjection(data: Float32Array): Projection | undefined {
  const a = Array.from(data.slice(0, 3)) as unknown as Triple,
    b = Array.from(data.slice(4, 7)) as unknown as Triple;
  const center: Triple = [
    data[8] + data[12],
    data[9] + data[13],
    data[10] + data[14],
  ];
  const cross = (u: Triple, v: Triple): Triple => [
    u[1] * v[2] - u[2] * v[1],
    u[2] * v[0] - u[0] * v[2],
    u[0] * v[1] - u[1] * v[0],
  ];
  const x = cross(b, center),
    y = cross(center, a),
    w = cross(a, b);
  const determinant = a.reduce((sum, value, axis) => sum + value * x[axis], 0);
  // Invert the same homogeneous ray map used by getWorldRay, including skew
  // and off-centre offsets. Singular maps retain the historical fallback.
  return Number.isFinite(determinant) && Math.abs(determinant) > 1e-12
    ? { x, y, w, determinant, center }
    : undefined;
}
function visibleScore(
  camera: Triple,
  point: Triple,
  direction: Triple,
  data: Float32Array,
  projection: Projection,
): number {
  const ray = point.map((value, axis) => value - camera[axis]);
  const depth = ray.reduce(
    (sum, value, axis) => sum + value * direction[axis],
    0,
  );
  if (!(depth > 0)) {
    return 0;
  }
  const view = [
    ray.reduce((sum, value, axis) => sum + value * data[16 + axis], 0),
    ray.reduce((sum, value, axis) => sum + value * data[20 + axis], 0),
    -depth,
  ];
  const dot = (row: Triple) =>
    row.reduce((sum, value, axis) => sum + value * view[axis], 0);
  const scale = dot(projection.w);
  if (!(scale / projection.determinant > 0)) {
    return 0;
  }
  const x = dot(projection.x) / scale,
    y = dot(projection.y) / scale;
  if (Math.abs(x) > 0.95 || Math.abs(y) > 0.95) {
    return 0;
  }
  const origin = camera.map(
    (value, axis) => value / data[axis === 2 ? 62 : 42],
  );
  const delta = ray.map((value, axis) => value / data[axis === 2 ? 62 : 42]);
  const square = delta.reduce((sum, value) => sum + value * value, 0);
  const closest = Math.max(
    0,
    Math.min(
      1,
      -origin.reduce((sum, value, axis) => sum + value * delta[axis], 0) /
        square,
    ),
  );
  if (
    origin.reduce(
      (sum, value, axis) => sum + (value + delta[axis] * closest) ** 2,
      0,
    ) <
    1 - 1e-10
  ) {
    return 0;
  }
  return 1 / (1 + x * x + y * y);
}
export function cloudSpatialProxyDemand(
  data: Float32Array,
  demand?: CloudSpatialProxyDemand,
): [number, number] | undefined {
  if (data.length !== 196 || !data.every(Number.isFinite) || !(data[42] > 0)) {
    return undefined;
  }
  const supplied = demand?.viewDirection;
  if (
    !supplied ||
    !supplied.every(Number.isFinite) ||
    !(Math.hypot(...supplied) > 1e-6) ||
    !(data[0] > 0) ||
    !(data[5] > 0) ||
    !(data[62] > 0) ||
    !(Math.hypot(data[16], data[17], data[18]) > 0.5) ||
    !(Math.hypot(data[20], data[21], data[22]) > 0.5)
  ) {
    return undefined;
  }
  const projection = viewProjection(data);
  if (!projection || !(Math.hypot(data[24], data[25], data[26]) > 0.5)) {
    return undefined;
  }
  const length = Math.hypot(...supplied),
    direction = supplied.map((value) => value / length) as unknown as Triple;
  const camera: Triple = [
    data[120] + data[124],
    data[121] + data[125],
    data[122] + data[126],
  ];
  const bounds = [
    data[40],
    Math.max(data[41], data[115], data[117], data[119]),
  ];
  const center = [0, 1, 2].map((axis) =>
    [0, 1, 2].reduce(
      (sum, column) =>
        sum + data[16 + column * 4 + axis] * projection.center[column],
      0,
    ),
  ) as [number, number, number];
  let point = cloudDensityCacheRayFocus(
    camera,
    center,
    [data[42], data[62]],
    bounds,
    bounds[1] - bounds[0],
  );
  const bytes = demand?.weatherBytes,
    size = demand?.weatherSize;
  if (
    data[64] > 0.5 &&
    bytes &&
    size &&
    Number.isSafeInteger(size.width) &&
    Number.isSafeInteger(size.height) &&
    size.width > 0 &&
    size.height > 0 &&
    bytes.length === size.width * size.height * 4 &&
    data[70] > 0 &&
    data[71] > 0
  ) {
    const candidates = weatherCandidates(bytes, size.width, size.height),
      height = (bounds[0] + bounds[1]) * 0.5;
    let best = 0;
    for (let i = 0; i < candidates.length; i += 3) {
      if (!(candidates[i + 2] > 0)) {
        continue;
      }
      const lon = data[68] + candidates[i] * data[70],
        lat = data[69] + (1 - candidates[i + 1]) * data[71];
      if (Math.abs(lat) > (80 * Math.PI) / 180) {
        continue;
      }
      const unit = [
        Math.cos(lat) * Math.cos(lon),
        Math.cos(lat) * Math.sin(lon),
        Math.sin(lat),
      ];
      const radius =
        1 /
        Math.hypot(
          unit[0] / (data[42] + height),
          unit[1] / (data[42] + height),
          unit[2] / (data[62] + height),
        );
      const candidate = unit.map((value) => value * radius) as [
        number,
        number,
        number,
      ];
      const score =
        candidates[i + 2] *
        visibleScore(camera, candidate, direction, data, projection);
      if (score > best) {
        best = score;
        point = candidate;
      }
    }
  }
  if (!point) {
    return undefined;
  }
  return [
    (Math.atan2(point[1], point[0]) / (2 * Math.PI) + 1.5) % 1,
    0.5 -
      Math.asin(Math.max(-1, Math.min(1, point[2] / Math.hypot(...point)))) /
        Math.PI,
  ];
}
