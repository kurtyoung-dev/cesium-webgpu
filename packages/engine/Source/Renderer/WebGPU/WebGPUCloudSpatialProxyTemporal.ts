export interface CloudSpatialMotionOptions {
  readonly cloudSpatialProxyWindTolerance?: number;
  readonly experimental?: { readonly projectedProfileRefresh?: boolean };
}

type Vector = readonly [number, number, number];
const cross = (a: Vector, b: Vector): Vector => [
  a[1] * b[2] - a[2] * b[1],
  a[2] * b[0] - a[0] * b[2],
  a[0] * b[1] - a[1] * b[0],
];
const dot = (a: Vector, b: Vector) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];

export function cloudSpatialProxyPixelAngle(data: Float32Array): number {
  if (
    data.length !== 196 ||
    !data.subarray(0, 16).every(Number.isFinite) ||
    !Number.isSafeInteger(data[60]) ||
    !Number.isSafeInteger(data[61]) ||
    !(data[60] > 0) ||
    !(data[61] > 0) ||
    data[3] !== 0 ||
    data[7] !== 0 ||
    data[11] === 0
  ) {
    return 0;
  }
  const a: Vector = [data[0], data[1], data[2]],
    b: Vector = [data[4], data[5], data[6]];
  const c: Vector = [
    data[8] + data[12],
    data[9] + data[13],
    data[10] + data[14],
  ];
  let maximum = 0;
  for (const x of [-1, 1]) {
    for (const y of [-1, 1]) {
      const ray: Vector = [
        c[0] + a[0] * x + b[0] * y,
        c[1] + a[1] * x + b[1] * y,
        c[2] + a[2] * x + b[2] * y,
      ];
      maximum = Math.max(maximum, dot(ray, ray));
    }
  }
  if (!(maximum > 0)) {
    return 0;
  }
  // The angular Jacobian's area is 4|c.(a x b)|/(W H |ray|^3).
  // Its largest singular value is at most the unprojected Frobenius norm
  // divided by |ray|. Their ratio bounds arbitrary screen-motion directions.
  const scale = Math.hypot(
    Math.hypot(...a) / data[60],
    Math.hypot(...b) / data[61],
  );
  return scale > 0
    ? (2 * Math.abs(dot(c, cross(a, b)))) /
        (data[60] * data[61] * scale * maximum)
    : 0;
}

export function cloudSpatialProxyMotionTolerance(
  data: Float32Array,
  options: CloudSpatialMotionOptions,
): number {
  if (data.length !== 196 || !data.every(Number.isFinite)) {
    return 0;
  }
  const projected = options.experimental?.projectedProfileRefresh === true;
  const cap = Math.max(
    0.01,
    Math.min(
      8192,
      Number.isFinite(options.cloudSpatialProxyWindTolerance)
        ? options.cloudSpatialProxyWindTolerance!
        : projected
          ? 8192
          : 256,
    ),
  );
  if (!projected) {
    return cap;
  }
  if (
    data.length !== 196 ||
    ![data[41], data[63], data[115], data[117], data[119]].every(
      Number.isFinite,
    )
  ) {
    return 0;
  }
  const top = Math.max(data[41], data[115], data[117], data[119], 0);
  // The consumer's distance gate applies to a midpoint, not every sample.
  // Axis-inflated shells lie inside this geodetic outer offset.
  const distance = Math.max(data[63] - top, 0);
  const angle = cloudSpatialProxyPixelAngle(data);
  // One eighth of a march pixel leaves a quarter display pixel after 2x
  // reconstruction. The chord conversion avoids a small-angle overestimate.
  return Math.min(cap, 2 * distance * Math.sin(angle / 16));
}
