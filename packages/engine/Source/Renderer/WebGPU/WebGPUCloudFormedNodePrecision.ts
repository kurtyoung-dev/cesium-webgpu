const quotientFloat = new Float32Array(1);
const quotientBits = new Uint32Array(quotientFloat.buffer);

export function cloudFormedGridSizeIsRepresentable(value: number): boolean {
  return (
    Number.isSafeInteger(value) && value > 0 && Math.fround(value) === value
  );
}

export function cloudFormedNodeCenterIsRepresentable(
  first: number,
  tap: number,
  size: number,
  latitude: boolean,
): boolean {
  const raw = first + tap;
  if (
    !cloudFormedGridSizeIsRepresentable(size) ||
    !Number.isSafeInteger(first) ||
    Math.fround(first) !== first ||
    !Number.isSafeInteger(raw) ||
    Math.fround(raw) !== raw
  ) {
    return false;
  }
  const node = latitude ? Math.max(0, Math.min(size - 1, raw)) : raw;
  if (!Number.isSafeInteger(2 * node + 1)) {
    return false;
  }
  const center = node + 0.5;
  if (Math.fround(center) !== center) {
    return false;
  }
  const quotient = Math.abs(center / size);
  quotientFloat[0] = quotient;
  if (quotientFloat[0] < quotient) {
    quotientBits[0]++;
  }
  const exponent = (quotientBits[0] >>> 23) & 255;
  const quotientUlp = 2 ** Math.max(-149, exponent - 150);
  // Division permits 2.5 ULP; fract may add one ULP below one. Twice
  // the larger bound encloses their sum without a rounded bound addition.
  return Math.max(5 * quotientUlp, 2 ** -22) * size < 0.5;
}

export function cloudFormedMidpointCosineLowerBound(
  height: number,
  midpoint: number,
  domain: readonly number[],
): number {
  const fraction = domain[1] + (midpoint / height) * domain[3];
  // Sixteen directed-rounding units cover the original expression and its
  // three-term expansion, counting the 2.5-ULP division as three units.
  const unit = 2 ** -23,
    gamma = (16 * unit) / (1 - 16 * unit);
  const piUpper = 3.1415927410125732;
  const angleError =
    2 * piUpper * gamma * (0.5 + Math.abs(domain[1]) + Math.abs(domain[3]));
  // sin(pi*t) >= 2*min(t,1-t) on [0,1]; cosine is 1-Lipschitz.
  return 2 * Math.min(fraction, 1 - fraction) - angleError - 2 ** -11;
}

export function cloudFormedMipDomainIsRepresentable(
  height: number,
  domain: readonly number[],
): boolean {
  if (
    ![64, 128, 256, 512].includes(height) ||
    domain.length !== 4 ||
    !domain.every(
      (value) => Number.isFinite(value) && Math.fround(value) === value,
    ) ||
    domain[1] < 0 ||
    domain[3] <= 0 ||
    domain[1] + domain[3] > 1
  ) {
    return false;
  }
  for (let rows = height; rows > 1; rows /= 2) {
    for (let row = 0; row < rows; row += 2) {
      const north = cloudFormedMidpointCosineLowerBound(
        rows,
        row + 0.5,
        domain,
      );
      const south = cloudFormedMidpointCosineLowerBound(
        rows,
        row + 1.5,
        domain,
      );
      // 2^-39 exceeds either f32 rounding of the shader's existing 1e-12 floor.
      const denominator = 2 * (north + south) * (1 - 2 ** -23) ** 2;
      if (!(north > 0 && south > 0 && denominator > 2 ** -39)) {
        return false;
      }
    }
  }
  return true;
}
