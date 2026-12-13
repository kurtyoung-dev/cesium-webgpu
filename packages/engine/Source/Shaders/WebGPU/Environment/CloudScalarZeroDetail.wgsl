// RGBA8 erosion subtracts a nonnegative value, preserving an exact scalar zero.
if (sample.preErosion == 0.0 &&
    cloud.erosionStrength >= 0.0 && cloud.erosionStrength < 1.0) {
  return 0.0;
}
