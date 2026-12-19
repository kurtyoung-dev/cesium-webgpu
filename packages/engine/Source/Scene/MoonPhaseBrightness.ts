/**
 * Brightness of the Moon against its phase, as a fraction of the full Moon.
 *
 * The light the Moon returns to the Earth falls much faster than its lit
 * area: a half-lit disc gives about a tenth of a full one, and a thin
 * crescent a few thousandths. The integrated visual magnitude rises with the
 * phase angle <code>a</code>, in degrees, by
 * <code>0.026 |a| + 4e-9 a^4</code>: the lunar phase law of C. W. Allen,
 * "Astrophysical Quantities", and the term K. Krisciunas and B. E. Schaefer
 * use in "A model of the brightness of moonlight", Publications of the
 * Astronomical Society of the Pacific 103, 1033 (1991). The relation is less
 * exact below about 7 degrees of phase angle.
 *
 * The module imports nothing, so scene code and either renderer can share it.
 *
 * @private
 * @module MoonPhaseBrightness
 */

const DEGREES_PER_RADIAN = 180.0 / Math.PI;

/** Magnitudes per degree of phase angle. */
const PHASE_MAGNITUDE_LINEAR = 0.026;

/** Magnitudes per degree of phase angle to the fourth power. */
const PHASE_MAGNITUDE_QUARTIC = 4.0e-9;

/**
 * The published curve, as flux relative to a phase angle of zero.
 *
 * @param phaseAngleDegrees Sun-Moon-Earth angle in degrees, in [0, 180].
 * @returns Relative flux in (0, 1].
 */
function publishedRelativeFlux(phaseAngleDegrees: number): number {
  const squared = phaseAngleDegrees * phaseAngleDegrees;
  return Math.pow(
    10.0,
    -0.4 *
      (PHASE_MAGNITUDE_LINEAR * phaseAngleDegrees +
        PHASE_MAGNITUDE_QUARTIC * squared * squared),
  );
}

/**
 * What the published curve leaves at 180 degrees, about 2.8e-4 of the full
 * Moon. A new Moon shows the Earth no sunlit surface, so this pedestal is
 * removed and the result reaches exactly zero there.
 */
const NEW_MOON_PEDESTAL = publishedRelativeFlux(180.0);

/**
 * Brightness of the Moon as a fraction of the full Moon's, from the lit
 * fraction of its disc.
 *
 * The lit fraction <code>k</code> and the phase angle <code>a</code> are tied
 * by <code>k = (1 + cos a) / 2</code>, so the angle is recovered exactly and
 * no direction is needed; waxing and waning give the same value. The result
 * is exactly 1 at a lit fraction of 1, exactly 0 at 0, continuous and
 * strictly falling in between. It is steep near full: a disc 99 % lit is 11.5
 * degrees from full and gives 76 % of the full Moon's light.
 *
 * @param litFraction Illuminated fraction of the lunar disc, in [0, 1].
 * @returns The brightness relative to full, in [0, 1]. A fraction at or below
 *   zero, or one that is not a number, gives 0; a fraction above 1 gives 1.
 */
export function computeMoonPhaseBrightness(litFraction: number): number {
  if (!(litFraction > 0.0)) {
    return 0.0;
  }
  if (litFraction >= 1.0) {
    return 1.0;
  }
  const phaseAngleDegrees =
    Math.acos(2.0 * litFraction - 1.0) * DEGREES_PER_RADIAN;
  return Math.max(
    0.0,
    (publishedRelativeFlux(phaseAngleDegrees) - NEW_MOON_PEDESTAL) /
      (1.0 - NEW_MOON_PEDESTAL),
  );
}
