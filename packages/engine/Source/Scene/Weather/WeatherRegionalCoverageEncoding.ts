/** Regional page source encoding. Both mass channels are premultiplied by area. */
export type RegionalCoverageEncoding =
  "observed-rg8" | "observed-inferred-rgba8" | "total-and-populations-rgba8";

export function regionalCoverageStride(
  encoding: RegionalCoverageEncoding | undefined,
): 0 | 2 | 4 {
  if (encoding === undefined || encoding === "observed-rg8") {
    return 2;
  }
  return encoding === "observed-inferred-rgba8" ||
    encoding === "total-and-populations-rgba8"
    ? 4
    : 0;
}

/** One shared geographic footprint, ordered total, low, middle and high. */
export function regionalCoveragePlanes(
  encoding: RegionalCoverageEncoding | undefined,
): 1 | 4 {
  return encoding === "total-and-populations-rgba8" ? 4 : 1;
}

/** Caller has already checked dimensions and the complete byte length. */
export function validRegionalCoverageMass(
  bytes: Uint8Array,
  stride: 2 | 4,
): boolean {
  for (let i = 0; i < bytes.length; i += stride) {
    if (bytes[i] > bytes[i + 1]) {
      return false;
    }
    if (
      stride === 4 &&
      (bytes[i + 2] > bytes[i + 3] || bytes[i + 1] + bytes[i + 3] > 255)
    ) {
      return false;
    }
  }
  return true;
}
