/**
 * Planet-stable cloud-density domains.
 *
 * The baked cloud textures are periodic. Sampling every texture from aligned,
 * axis-aligned multiples of raw ECEF exposes that periodicity as a planetary
 * lattice. The fixed rotations, offsets and non-harmonic scales below
 * decorrelate the shape, slow-warp and detail domains without adding a texture
 * tap.
 *
 * Provenance. The shape and detail transforms come from an xorshift32 stream
 * with Shoemake uniform-quaternion draws, seeded 0xc1337001 and 0xc1337003. The
 * warp transform comes from a separate splitmix32 stream — state is the
 * exported generation seed XOR 0x5eed7a3b, followed by 16 warm-up draws, one
 * Shoemake uniform-quaternion draw and one phase-offset draw — and must not be
 * re-drawn from a seed adjacent to the other two. Adjacent per-domain seeds
 * produce correlated draws: all three rotations then share m22 ≈ -0.427, since
 * Shoemake's m22 is `2*u1 - 1`, and the correlated warp orientation leaves a
 * warp-texel-lattice combination — the 32-texel granularity of the warp vector
 * field, about a 1.03 km world period at the default puff size — within 3
 * degrees of screen-horizontal at a grazing camera, which reads as coherent
 * horizontal tiling. The warp draw in use minimizes the pair-mass of visible
 * distance rows where any low-order warp-texel lattice combination lands an
 * in-range screen repeat within 8 px of a metric-aligned direction, at both
 * acceptance cameras at once.
 *
 * All matrices are stored row-major and rounded to f32, so the CPU origin
 * phases use the exact coefficients WGSL sees. They are data, not regenerated
 * at runtime.
 *
 * Reference: Ken Shoemake, "Uniform Random Rotations", Graphics Gems III
 * (1992) — the uniform-quaternion draw the rotations use.
 */

/** Nominally 0.0003 noise units per world-space metre, rounded to WGSL f32. */
export const CLOUD_DENSITY_WORLD_TO_NOISE = 0.0003000000142492354;

/** Slow-warp ratio: f32(1 / pi), non-harmonic where 0.32 would be. */
export const CLOUD_DENSITY_WARP_RATIO = 0.31830987334251404;

/** Detail ratio: f32(3.5 * sqrt(2)), non-integer where 5 would be. */
export const CLOUD_DENSITY_DETAIL_RATIO = 4.949747562408447;

export const CLOUD_DENSITY_SHAPE_ROTATION_SEED = 0xc1337001;
export const CLOUD_DENSITY_WARP_GENERATION_SEED = 45296;
export const CLOUD_DENSITY_DETAIL_ROTATION_SEED = 0xc1337003;

/** Row-major SO(3) rotation for the primary baked-shape domain. */
export const CLOUD_DENSITY_SHAPE_ROTATION = Object.freeze([
  0.6481302976608276, -0.7509533762931824, 0.1264757513999939,
  -0.25138190388679504, -0.36774903535842896, -0.8953031897544861,
  0.7188422679901123, 0.548479437828064, -0.42712539434432983,
]);

/** Row-major SO(3) rotation for the slow shape-warp domain. */
export const CLOUD_DENSITY_WARP_ROTATION = Object.freeze([
  0.9397907257080078, 0.019768714904785156, 0.341178297996521,
  0.33879518508911133, 0.07711493223905563, -0.9376945495605469,
  -0.04484695941209793, 0.9968262314796448, 0.0657743513584137,
]);

/** Row-major SO(3) rotation for the high-frequency erosion/detail domain. */
export const CLOUD_DENSITY_DETAIL_ROTATION = Object.freeze([
  0.37974730134010315, -0.32391443848609924, 0.8665283918380737,
  -0.21341197192668915, -0.9421044588088989, -0.25863969326019287,
  0.9001373648643494, -0.08670981228351593, -0.4268888533115387,
]);

/** Fixed phase offsets; the warp offset comes from the warp stream above. */
export const CLOUD_DENSITY_SHAPE_OFFSET = Object.freeze([
  0.6620869040489197, 0.2922023832798004, 0.697387158870697,
]);
export const CLOUD_DENSITY_WARP_OFFSET = Object.freeze([
  0.45028430223464966, 0.19357918202877045, 0.45167380571365356,
]);
export const CLOUD_DENSITY_DETAIL_OFFSET = Object.freeze([
  0.7925757169723511, 0.662077784538269, 0.5091480016708374,
]);

/**
 * Uniform layout: three vec3 phases, each padded to a vec4 boundary.
 *
 *   0..3  shape.xyz, pad
 *   4..7  warp.xyz, pad
 *   8..11 detail.xyz, pad
 */
export const CLOUD_DENSITY_ORIGIN_PHASE_FLOATS = 12;
export const CLOUD_DENSITY_ORIGIN_PHASE_STRIDE = 4;
export const CLOUD_DENSITY_SHAPE_ORIGIN_PHASE_OFFSET = 0;
export const CLOUD_DENSITY_WARP_ORIGIN_PHASE_OFFSET = 4;
export const CLOUD_DENSITY_DETAIL_ORIGIN_PHASE_OFFSET = 8;

/**
 * The primary visible march additionally carries an unwrapped, unrotated
 * morphology origin as encoded high/low vec3 rows. Optional analytic cloud
 * species interpret x/z as the historical wind plane, so they must not consume
 * the wrapped and arbitrarily rotated texture domains.
 */
export const CLOUD_DENSITY_MORPHOLOGY_ORIGIN_FLOATS = 8;
export const CLOUD_DENSITY_MORPHOLOGY_ORIGIN_HIGH_OFFSET = 0;
export const CLOUD_DENSITY_MORPHOLOGY_ORIGIN_LOW_OFFSET = 4;
export const CLOUD_DENSITY_PRIMARY_ORIGIN_FLOATS =
  CLOUD_DENSITY_ORIGIN_PHASE_FLOATS + CLOUD_DENSITY_MORPHOLOGY_ORIGIN_FLOATS;

/**
 * Coverage anchor at and above which the cloud density gate is bit-identical to
 * a plain `1 - coverage` threshold. See `cloudEffectiveCoverage`.
 */
export const CLOUD_COVERAGE_ANCHOR = 0.55;

/**
 * Constant-elasticity exponent of the sub-anchor coverage response. Derived,
 * not tuned: it is the exponent that places the 0.15 threshold at the baked
 * base field's ~98th percentile given the anchor. See `cloudEffectiveCoverage`.
 */
export const CLOUD_COVERAGE_EXPONENT = 0.25;

/**
 * CPU twin of `cloudEffectiveCoverage` in CloudDensityDomain.wgsl (the chunk is
 * prepended to both ProceduralClouds.wgsl and ProceduralSkyCubemap.wgsl, so one
 * definition serves the visible march, the beer-shadow producer, and the IBL
 * cube).
 *
 * The cloud density gate is `smoothstep(1 - cEff, 1, base)`. Feeding it
 * `cEff = coverage` assumes the base noise is uniform over [0, 1]. The baked
 * shape channel is a 4-octave value-fBM measuring mean 0.4307, sigma 0.0896 and
 * max 0.7176, so a plain `1 - coverage` threshold leaves the field's support
 * entirely below coverage 0.283 and renders every fair-weather sky clear. The
 * response here instead makes the cloudy volume fraction a constant-elasticity
 * function of coverage below the anchor, and reproduces `1 - coverage` exactly
 * at and above it.
 *
 * f32-faithful: every intermediate is rounded the way WGSL evaluates it, so a
 * spec can compare this against the shader's arithmetic rather than against an
 * f64 idealisation. `Math.pow` is evaluated in f64 and then rounded, which can
 * differ from a driver's `exp2(y * log2(x))` decomposition by an ULP for a
 * general argument — but not at the anchor, where the ratio is exactly 1 and
 * both spellings return exactly 1.
 *
 * @param {number} coverage Requested cloud coverage in [0, 1].
 * @returns {number} The effective coverage the density gate should use.
 */
export function cloudEffectiveCoverage(coverage: number): number {
  const requested = Math.fround(coverage);
  if (!(requested > 0.0)) {
    return 0.0;
  }
  // The shader's constants are f32; round them here too so `c === anchor`
  // divides to exactly 1 and the anchor reproduces itself bit-for-bit.
  const anchor = Math.fround(CLOUD_COVERAGE_ANCHOR);
  const exponent = Math.fround(CLOUD_COVERAGE_EXPONENT);
  const c = Math.min(requested, 1.0);
  const ratio = Math.fround(c / anchor);
  const lifted = Math.fround(anchor * Math.fround(Math.pow(ratio, exponent)));
  return Math.max(c, lifted);
}

/**
 * Mean of the baked shape channel (`CloudNoiseBake.wgsl::valueFBM`, 4 periodic
 * octaves) measured over a 60^3 grid of its full period: 0.43067.
 *
 * This is the number that makes `cloudEffectiveCoverage`'s threshold mean
 * something: the response is derived against this field, so any other density
 * field using the same response has to be expressed in the same units first.
 * See {@link normalizeFogCheapCloudField}.
 */
export const CLOUD_SHAPE_FIELD_MEAN = 0.4307;

/**
 * Mean of `VolumetricFog.wgsl`'s cheap cloud-shadow field
 * (`fbm3d(p) * 0.5 + 0.5`). Exactly 0.5 by construction — a value fBM of
 * uniform hashes is symmetric about 0.5 — and the 96,800-sample f32
 * measurement at the real ECEF magnitudes agrees to 0.49976.
 */
export const FOG_CHEAP_FIELD_MEAN = 0.5;

/**
 * Standard deviation of the fog cheap field divided by that of the baked shape
 * channel: 0.12063 / 0.08963. Measured rather than derived — octave weights
 * alone predict only 1.065, and the bake's periodic `pmod` lattice at base
 * frequency 2 together with its different hash supply the rest.
 */
export const FOG_CHEAP_FIELD_SIGMA_RATIO = 1.3459;

/**
 * CPU twin of `normalizeFogCheapCloudField` in VolumetricFog.wgsl.
 *
 * The volumetric fog's cheap, non-hi-fi cloud shadow approximates the visible
 * cloud deck with its own local 3-octave value fBM, then gates it on cloud
 * coverage. A raw `1 - coverage` threshold is only transferable between two
 * density fields when the fields share a distribution, and these do not: the
 * fog field is 35% wider and centred 0.07 higher than the baked shape channel
 * the shared response is derived against. Left unnormalized it mistracks in
 * both directions — 0.1% of ground shadowed at coverage 0.15 against the
 * visible deck's 2.2%, and 65.0% at coverage 0.55 against 41.2%.
 *
 * Standardising the sample onto the baked field's first two moments, rather
 * than shifting the threshold, lets the shared response apply unmodified and
 * matches the smoothstep ramp as well as its support.
 *
 * f32-faithful: every intermediate is rounded the way WGSL evaluates it. It is
 * unclamped, exactly like the shader — `smoothstep` clamps its own
 * interpolant, and clamping here would fold the tails the match preserves.
 *
 * @param {number} value One sample of the fog cheap field, nominally in [0, 1].
 * @returns {number} The same sample expressed in baked-shape-field units.
 */
export function normalizeFogCheapCloudField(value: number): number {
  const centered = Math.fround(
    Math.fround(value) - Math.fround(FOG_CHEAP_FIELD_MEAN),
  );
  const scaled = Math.fround(
    centered / Math.fround(FOG_CHEAP_FIELD_SIGMA_RATIO),
  );
  return Math.fround(Math.fround(CLOUD_SHAPE_FIELD_MEAN) + scaled);
}

function fract(value: number): number {
  return value - Math.floor(value);
}

/**
 * Write one periodic domain phase without allocating temporary vectors.
 *
 * `worldX/Y/Z` stay as JavaScript f64 numbers through the dot products. Matrix,
 * scale, and offset constants are already rounded to the values WGSL consumes;
 * only the final periodic phases are down-cast for uniform storage.
 */
function writeDomainOriginPhase(
  target: Float32Array,
  targetOffset: number,
  worldX: number,
  worldY: number,
  worldZ: number,
  scale: number,
  rotation: readonly number[],
  phaseOffset: readonly number[],
): void {
  const noiseScale = CLOUD_DENSITY_WORLD_TO_NOISE * scale;
  const x = worldX * noiseScale;
  const y = worldY * noiseScale;
  const z = worldZ * noiseScale;

  target[targetOffset] = Math.fround(
    fract(rotation[0] * x + rotation[1] * y + rotation[2] * z + phaseOffset[0]),
  );
  target[targetOffset + 1] = Math.fround(
    fract(rotation[3] * x + rotation[4] * y + rotation[5] * z + phaseOffset[1]),
  );
  target[targetOffset + 2] = Math.fround(
    fract(rotation[6] * x + rotation[7] * y + rotation[8] * z + phaseOffset[2]),
  );
  target[targetOffset + 3] = 0.0;
}

/**
 * Write the three periodic noise-domain phases for a world-space f64 origin.
 *
 * This is intended for the existing per-frame cloud-uniform packer. The caller
 * supplies storage and a starting float offset; this hot helper creates no
 * arrays, objects, or typed-array views. `puffSize` is rounded once to the f32
 * value the shader receives, and the warp's composite scale is rounded like a
 * WGSL f32 multiply.
 */
export function writeCloudDensityOriginPhases(
  target: Float32Array,
  targetOffset: number,
  worldX: number,
  worldY: number,
  worldZ: number,
  puffSize: number,
): void {
  const puffSizeF32 = Math.fround(puffSize);
  const warpScale = Math.fround(puffSizeF32 * CLOUD_DENSITY_WARP_RATIO);

  writeDomainOriginPhase(
    target,
    targetOffset + CLOUD_DENSITY_SHAPE_ORIGIN_PHASE_OFFSET,
    worldX,
    worldY,
    worldZ,
    puffSizeF32,
    CLOUD_DENSITY_SHAPE_ROTATION,
    CLOUD_DENSITY_SHAPE_OFFSET,
  );
  writeDomainOriginPhase(
    target,
    targetOffset + CLOUD_DENSITY_WARP_ORIGIN_PHASE_OFFSET,
    worldX,
    worldY,
    worldZ,
    warpScale,
    CLOUD_DENSITY_WARP_ROTATION,
    CLOUD_DENSITY_WARP_OFFSET,
  );
  writeDomainOriginPhase(
    target,
    targetOffset + CLOUD_DENSITY_DETAIL_ORIGIN_PHASE_OFFSET,
    worldX,
    worldY,
    worldZ,
    CLOUD_DENSITY_DETAIL_RATIO,
    CLOUD_DENSITY_DETAIL_ROTATION,
    CLOUD_DENSITY_DETAIL_OFFSET,
  );
}

/**
 * Computes a tangent-plane horizontal wind displacement in ECEF metres at
 * `(worldX, worldY, worldZ)` using the local East-North-Up (ENU) basis.
 *
 * Replaces the legacy ECEF Y-up offset `(windX, 0, windY)` which blew clouds
 * vertically out of the atmosphere near the equator. Falls back to `(dE, 0, dN)`
 * only when the origin is near `(0, 0, 0)` (synthetic flat unit-test fixtures).
 */
export function computeCloudEnuWindDisplacement(
  worldX: number,
  worldY: number,
  worldZ: number,
  windEast: number,
  windNorth: number,
  advectionMeters: number,
): [number, number, number] {
  const dE = windEast * advectionMeters;
  const dN = windNorth * advectionMeters;
  const r = Math.hypot(worldX, worldY, worldZ);
  if (!(r > 1.0) || advectionMeters === 0) {
    return [dE, 0, dN];
  }
  const ux = worldX / r;
  const uy = worldY / r;
  const uz = worldZ / r;
  const hLen = Math.hypot(ux, uy);
  let ex: number;
  let ey: number;
  let ez: number;
  if (hLen > 1e-4) {
    ex = -uy / hLen;
    ey = ux / hLen;
    ez = 0;
  } else {
    ex = 1;
    ey = 0;
    ez = 0;
  }
  const nx = uy * ez - uz * ey;
  const ny = uz * ex - ux * ez;
  const nz = ux * ey - uy * ex;
  return [ex * dE + nx * dN, ey * dE + ny * dN, ez * dE + nz * dN];
}

/**
 * Write texture-domain phases after applying cloud advection in CPU f64.
 *
 * Keeping `windSpeed * timeSeconds` out of WGSL prevents long timeline scrubs
 * from quantizing a planet-scale displacement to f32 before the periodic phase
 * is taken. Uses true local ENU tangent displacement so horizontal wind never
 * blows vertically into space at low latitudes.
 */
export function writeCloudDensityAdvectedOriginPhases(
  target: Float32Array,
  targetOffset: number,
  worldX: number,
  worldY: number,
  worldZ: number,
  puffSize: number,
  windDirectionX: number,
  windDirectionY: number,
  windSpeed: number,
  timeSeconds: number,
): void {
  const advectionMeters = windSpeed * timeSeconds;
  const [dx, dy, dz] = computeCloudEnuWindDisplacement(
    worldX,
    worldY,
    worldZ,
    windDirectionX,
    windDirectionY,
    advectionMeters,
  );
  writeCloudDensityOriginPhases(
    target,
    targetOffset,
    worldX + dx,
    worldY + dy,
    worldZ + dz,
    puffSize,
  );
}

/**
 * Encode the advected, unrotated morphology origin in canonical noise units.
 *
 * The shader evaluates `high + (low + cameraRelativeNoise)`. Uses the same
 * local ENU tangent displacement as `writeCloudDensityAdvectedOriginPhases`.
 */
export function writeCloudMorphologyOriginHighLow(
  target: Float32Array,
  targetOffset: number,
  worldX: number,
  worldY: number,
  worldZ: number,
  windDirectionX: number,
  windDirectionY: number,
  windSpeed: number,
  timeSeconds: number,
): void {
  const advectionMeters = windSpeed * timeSeconds;
  const [dx, dy, dz] = computeCloudEnuWindDisplacement(
    worldX,
    worldY,
    worldZ,
    windDirectionX,
    windDirectionY,
    advectionMeters,
  );
  const noiseX = (worldX + dx) * CLOUD_DENSITY_WORLD_TO_NOISE;
  const noiseY = (worldY + dy) * CLOUD_DENSITY_WORLD_TO_NOISE;
  const noiseZ = (worldZ + dz) * CLOUD_DENSITY_WORLD_TO_NOISE;
  const highX = Math.fround(noiseX);
  const highY = Math.fround(noiseY);
  const highZ = Math.fround(noiseZ);

  target[targetOffset + CLOUD_DENSITY_MORPHOLOGY_ORIGIN_HIGH_OFFSET] = highX;
  target[targetOffset + CLOUD_DENSITY_MORPHOLOGY_ORIGIN_HIGH_OFFSET + 1] =
    highY;
  target[targetOffset + CLOUD_DENSITY_MORPHOLOGY_ORIGIN_HIGH_OFFSET + 2] =
    highZ;
  target[targetOffset + CLOUD_DENSITY_MORPHOLOGY_ORIGIN_HIGH_OFFSET + 3] = 0.0;
  target[targetOffset + CLOUD_DENSITY_MORPHOLOGY_ORIGIN_LOW_OFFSET] =
    Math.fround(noiseX - highX);
  target[targetOffset + CLOUD_DENSITY_MORPHOLOGY_ORIGIN_LOW_OFFSET + 1] =
    Math.fround(noiseY - highY);
  target[targetOffset + CLOUD_DENSITY_MORPHOLOGY_ORIGIN_LOW_OFFSET + 2] =
    Math.fround(noiseZ - highZ);
  target[targetOffset + CLOUD_DENSITY_MORPHOLOGY_ORIGIN_LOW_OFFSET + 3] = 0.0;
}
