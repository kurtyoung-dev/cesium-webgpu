type Triple = readonly [number, number, number];

function intersections(
  camera: Triple,
  direction: Triple,
  axes: readonly number[],
): [number, number] | undefined {
  const origin = camera.map((value, axis) => value / axes[axis === 2 ? 1 : 0]);
  const ray = direction.map((value, axis) => value / axes[axis === 2 ? 1 : 0]);
  const a = ray.reduce((sum, value) => sum + value * value, 0);
  const b = ray.reduce((sum, value, axis) => sum + value * origin[axis], 0);
  const c = origin.reduce((sum, value) => sum + value * value, -1);
  const discriminant = b * b - a * c;
  if (discriminant < 0) {
    return undefined;
  }
  // Use the product of the roots to retain near-surface distances in doubles.
  const q = -b - (b < 0 ? -1 : 1) * Math.sqrt(discriminant);
  if (q === 0) {
    return [-b / a, -b / a];
  }
  const first = q / a,
    second = c / q;
  return [Math.min(first, second), Math.max(first, second)];
}

export function cloudDensityCacheRayFocus(
  camera: Triple,
  direction: Triple,
  axes: readonly number[],
  bounds: readonly number[],
  span: number,
): [number, number, number] | undefined {
  if (
    camera.length !== 3 ||
    direction.length !== 3 ||
    axes.length !== 2 ||
    bounds.length !== 2
  ) {
    return undefined;
  }
  const length = Math.hypot(...direction);
  if (
    !camera.every(Number.isFinite) ||
    !Number.isFinite(length) ||
    length < 1e-12 ||
    !axes.every((value) => Number.isFinite(value) && value > 0) ||
    !bounds.every(Number.isFinite) ||
    bounds[1] <= bounds[0] ||
    bounds[0] < 0 ||
    !Number.isFinite(span) ||
    span <= 0
  ) {
    return undefined;
  }
  const ray = direction.map((value) => value / length) as [
    number,
    number,
    number,
  ];
  const outer = intersections(
    camera,
    ray,
    axes.map((value) => value + bounds[1]),
  );
  if (!outer || outer[1] <= 0) {
    return undefined;
  }
  let first = Math.max(0, outer[0]),
    last = outer[1];
  const planet = intersections(camera, ray, axes);
  if (planet && planet[1] > 0) {
    last = Math.min(last, Math.max(0, planet[0]));
  }
  const inner = intersections(
    camera,
    ray,
    axes.map((value) => value + bounds[0]),
  );
  if (inner && inner[1] > first && inner[0] < last) {
    if (inner[0] > first) {
      last = inner[0];
    } else {
      first = inner[1];
    }
  }
  if (last <= first) {
    return undefined;
  }
  // Keep nearby in-layer demand near the eye rather than at the far shell exit.
  const distance = first + Math.min(last - first, span) * 0.5;
  return camera.map((value, axis) => value + ray[axis] * distance) as [
    number,
    number,
    number,
  ];
}
