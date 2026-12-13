// The original scalar gradient already annihilates this density before erosion.
let shiftedHeight = clamp(
  (heightFraction - wch.baseShiftFrac) /
    max(1.0 - wch.baseShiftFrac, 1e-3), 0.0, 1.0);
if (cloudChannelsGradient(shiftedHeight, wch) == 0.0 &&
    cloud.erosionStrength >= 0.0 && cloud.erosionStrength < 1.0) {
  var empty: CloudMacroSample;
  return empty;
}
