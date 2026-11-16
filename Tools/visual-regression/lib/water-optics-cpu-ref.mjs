// water-optics-cpu-ref.mjs — pure CPU reference models for underwater and coastal water optics.
// @purpose Provides pure, side-effect-free CPU analytical optics reference models (Snell's Window refraction/TIR, seabed substrate & CCD grading, benthic micro-relief ENU normals, and shore wave refraction/swash) for Node verification specs.
// @status ACTIVE

/** Refractive index of seawater relative to air. */
export const SEAWATER_REFRACTIVE_INDEX = 1.333333;

/**
 * Critical angle of Snell's Window in radians (~0.848062 rad = 48.59 deg),
 * where sin(theta_crit) = 1.0 / 1.333333.
 */
export const SNELL_CRITICAL_ANGLE_RAD = Math.asin(
  1.0 / SEAWATER_REFRACTIVE_INDEX,
);

/**
 * Carbonate Compensation Depth (CCD) in metres (~4,500 m), below which calcium
 * carbonate dissolves and pale pelagic ooze transitions to dark abyssal clay.
 */
export const CARBONATE_COMPENSATION_DEPTH_M = 4500.0;

/** Nominal continental shelf edge depth in metres. */
const BATHYMETRY_SHELF_DEPTH_M = 200.0;

/**
 * Seabed substrate numeric codes mirroring `SeabedSubstrateType` in
 * `packages/engine/Source/Scene/BathymetryTensorMap.ts` without importing engine TS.
 */
export const SUBSTRATE_CODES = Object.freeze({
  SAND: 0,
  SILT_MUD: 1,
  CORAL_REEF: 2,
  ROCK_BASALT: 3,
  ABYSSAL_SEDIMENT: 4,
});

function clamp(val, min, max) {
  return val < min ? min : val > max ? max : val;
}

/**
 * Evaluates upward-looking Snell's Window refraction and Total Internal Reflection (TIR)
 * across the water-to-air interface for a submerged camera.
 *
 * Note on rim dispersion: this scalar-gate reference gates TIR on the mean seawater
 * index (`eta = 1.333333`, `cos_crit ≈ 0.661438`), whereas `GlobeTerrain.wgsl` gates
 * each RGB channel at its own dispersive index (`n_R^2 = 1.771561`, `n_G^2 = 1.779556`,
 * `n_B^2 = 1.790244`), producing a ~0.2 deg chromatic dispersion band across
 * `cosUpZenith` in `[0.6600, 0.6640]`.
 *
 * @param {number} cosUpZenith Cosine of angle between upward view vector and surface normal.
 */
export function evaluateSnellsWindowOptics(cosUpZenith) {
  const cosThetaI = clamp(cosUpZenith, -1.0, 1.0);
  if (cosThetaI <= 0.0) {
    return {
      isTotalInternalReflection: true,
      fresnelReflectance: 1.0,
      transmittanceToSky: 0.0,
      refractedAirZenithCos: 0.0,
      chromaticRimFactor: 0.0,
      refractedChannelCos: { r: 0.0, g: 0.0, b: 0.0 },
    };
  }
  const eta = SEAWATER_REFRACTIVE_INDEX;
  const sin2ThetaI = Math.max(0.0, 1.0 - cosThetaI * cosThetaI);
  const sin2ThetaT = eta * eta * sin2ThetaI;
  if (sin2ThetaT >= 1.0) {
    return {
      isTotalInternalReflection: true,
      fresnelReflectance: 1.0,
      transmittanceToSky: 0.0,
      refractedAirZenithCos: 0.0,
      chromaticRimFactor: 0.0,
      refractedChannelCos: { r: 0.0, g: 0.0, b: 0.0 },
    };
  }

  const cosThetaT = Math.sqrt(Math.max(0.0, 1.0 - sin2ThetaT));
  const cosThetaR = Math.sqrt(Math.max(0.0, 1.0 - 1.331 * 1.331 * sin2ThetaI));
  const cosThetaG = Math.sqrt(Math.max(0.0, 1.0 - 1.334 * 1.334 * sin2ThetaI));
  const cosThetaB = Math.sqrt(Math.max(0.0, 1.0 - 1.338 * 1.338 * sin2ThetaI));

  const rsNum = eta * cosThetaI - cosThetaT;
  const rsDen = Math.max(eta * cosThetaI + cosThetaT, 1e-6);
  const rpNum = cosThetaI - eta * cosThetaT;
  const rpDen = Math.max(cosThetaI + eta * cosThetaT, 1e-6);
  const rs = (rsNum / rsDen) * (rsNum / rsDen);
  const rp = (rpNum / rpDen) * (rpNum / rpDen);
  const fresnel = clamp(0.5 * (rs + rp), 0.0, 1.0);

  // Chromatic dispersion rim peaks just inside the critical angle (sin2ThetaT in [0.82, 0.999])
  const rimT = clamp((sin2ThetaT - 0.8) / 0.195, 0.0, 1.0);
  const chromaticRim = rimT * (1.0 - fresnel * 0.5);

  return {
    isTotalInternalReflection: false,
    fresnelReflectance: fresnel,
    transmittanceToSky: 1.0 - fresnel,
    refractedAirZenithCos: cosThetaT,
    chromaticRimFactor: chromaticRim,
    refractedChannelCos: { r: cosThetaR, g: cosThetaG, b: cosThetaB },
  };
}

/**
 * Evaluates seabed benthic reflectance, micro-roughness, and Carbonate Compensation
 * Depth (CCD ~ 4,500 m) grading across shelf, slope, abyssal, and hadal substrates.
 *
 * @param {number} depthMeters Ocean floor depth in metres.
 * @param {number} [substrateType=0] Seabed substrate code (`SUBSTRATE_CODES`).
 * @param {number} [slopeRadians=0] Local seabed slope angle in radians.
 */
export function evaluateSeabedSubstrateOptics(
  depthMeters,
  substrateType = SUBSTRATE_CODES.SAND,
  slopeRadians = 0.0,
) {
  const d = Math.max(0.0, depthMeters);
  const steepWall = slopeRadians > 0.48; // > ~27.5 deg exposes bedrock/basalt

  // Carbonate Compensation Depth (CCD) transition around 4,500 m
  const ccdFactor = clamp(
    1.0 - (d - 3800.0) / (CARBONATE_COMPENSATION_DEPTH_M + 500.0 - 3800.0),
    0.0,
    1.0,
  );

  if (
    steepWall ||
    d >= 6000.0 ||
    substrateType === SUBSTRATE_CODES.ROCK_BASALT
  ) {
    return {
      albedo: { r: 0.14, g: 0.15, b: 0.17 },
      microRoughness: 0.78,
      carbonateOozeFraction: 0.0,
      substrateClassification: SUBSTRATE_CODES.ROCK_BASALT,
    };
  }

  if (d < BATHYMETRY_SHELF_DEPTH_M) {
    if (substrateType === SUBSTRATE_CODES.CORAL_REEF && d < 45.0) {
      return {
        albedo: { r: 0.36, g: 0.34, b: 0.28 },
        microRoughness: 0.62,
        carbonateOozeFraction: 0.85,
        substrateClassification: SUBSTRATE_CODES.CORAL_REEF,
      };
    }
    return {
      albedo: { r: 0.44, g: 0.41, b: 0.34 },
      microRoughness: 0.32,
      carbonateOozeFraction: 0.9,
      substrateClassification: SUBSTRATE_CODES.SAND,
    };
  }

  if (d < 2500.0 || substrateType === SUBSTRATE_CODES.SILT_MUD) {
    return {
      albedo: { r: 0.26, g: 0.27, b: 0.24 },
      microRoughness: 0.45,
      carbonateOozeFraction: 0.55 * ccdFactor,
      substrateClassification: SUBSTRATE_CODES.SILT_MUD,
    };
  }

  // Abyssal plain: transition from pale pelagic carbonate ooze above CCD to dark abyssal clay below CCD
  const oozeR = 0.34;
  const oozeG = 0.35;
  const oozeB = 0.36;
  const clayR = 0.18;
  const clayG = 0.16;
  const clayB = 0.15;

  return {
    albedo: {
      r: clayR + (oozeR - clayR) * ccdFactor,
      g: clayG + (oozeG - clayG) * ccdFactor,
      b: clayB + (oozeB - clayB) * ccdFactor,
    },
    microRoughness: 0.38,
    carbonateOozeFraction: ccdFactor,
    substrateClassification: SUBSTRATE_CODES.ABYSSAL_SEDIMENT,
  };
}

/**
 * Synthesizes close-range (`< 150 m`) procedural ENU micro-normals and benthic
 * detail driven by substrate classes: current-aligned 3D sand ripples on sandy
 * shelves, cellular Voronoi coral micro-relief in tropical shallows (`< 45 m`),
 * and pillow-basalt / hydrothermal rift shimmer in deep trenches (`> 2,200 m`).
 *
 * @param {number} depthMeters Ocean floor depth in metres.
 * @param {number} distanceMeters Camera-to-seabed distance in metres.
 * @param {number} [substrateType=0] Seabed substrate code (`SUBSTRATE_CODES`).
 * @param {number} [latitudeRadians=0] Geodetic latitude in radians.
 * @param {number} [u=0.5] Local horizontal texture coordinate U.
 * @param {number} [v=0.5] Local horizontal texture coordinate V.
 */
export function evaluateBenthicMicroRelief(
  depthMeters,
  distanceMeters,
  substrateType = SUBSTRATE_CODES.SAND,
  latitudeRadians = 0.0,
  u = 0.5,
  v = 0.5,
) {
  const d = Math.max(0.0, depthMeters);
  const dist = Math.max(0.0, distanceMeters);
  const tFade = clamp((dist - 80.0) / (150.0 - 80.0), 0.0, 1.0);
  const distanceFade = 1.0 - tFade * tFade * (3.0 - 2.0 * tFade);

  if (distanceFade <= 1e-5) {
    return {
      normalENU: { x: 0.0, y: 0.0, z: 1.0 },
      distanceFade: 0.0,
      coralVoronoiCellIntensity: 0.0,
      sandRipplePhase: 0.0,
      hydrothermalShimmerIntensity: 0.0,
    };
  }

  const absLat = Math.abs(latitudeRadians);
  const isTropicalCoral =
    (substrateType === SUBSTRATE_CODES.CORAL_REEF || absLat < 0.56) &&
    d > 0.2 &&
    d < 45.0;

  // Current-aligned asymmetric 3D sand ripples
  const rippleCoord = u * 36.0 + v * 12.0;
  const sandRipplePhase =
    Math.sin(rippleCoord + 0.35 * Math.sin(rippleCoord)) * distanceFade;

  let nx;
  let ny;
  let coralVoronoi = 0.0;
  let hydrothermalShimmer = 0.0;

  if (isTropicalCoral) {
    const cx = u * 24.0 - Math.floor(u * 24.0) - 0.5;
    const cy = v * 24.0 - Math.floor(v * 24.0) - 0.5;
    const rCell = Math.sqrt(cx * cx + cy * cy);
    coralVoronoi = clamp(1.0 - rCell * 1.4, 0.0, 1.0) * distanceFade;
    nx = -cx * 0.65 * distanceFade;
    ny = -cy * 0.65 * distanceFade;
  } else if (substrateType === SUBSTRATE_CODES.ROCK_BASALT || d >= 2200.0) {
    const bx = Math.sin(u * 48.0) * Math.cos(v * 48.0);
    const by = Math.cos(u * 48.0) * Math.sin(v * 48.0);
    nx = bx * 0.48 * distanceFade;
    ny = by * 0.48 * distanceFade;
    if (d >= 2200.0) {
      const trenchFactor = clamp((d - 2200.0) / 3800.0, 0.0, 1.0);
      hydrothermalShimmer =
        trenchFactor *
        (0.5 + 0.5 * Math.sin(u * 90.0 + v * 70.0)) *
        distanceFade;
    }
  } else {
    // Sandy / silty seafloor ripples
    const dRipple =
      Math.cos(rippleCoord + 0.35 * Math.sin(rippleCoord)) *
      (1.0 + 0.35 * Math.cos(rippleCoord));
    nx = dRipple * 0.32 * distanceFade;
    ny = dRipple * 0.11 * distanceFade;
  }

  const nz = Math.sqrt(Math.max(0.05, 1.0 - nx * nx - ny * ny));
  const invLen = 1.0 / Math.sqrt(nx * nx + ny * ny + nz * nz);

  return {
    normalENU: { x: nx * invLen, y: ny * invLen, z: nz * invLen },
    distanceFade,
    coralVoronoiCellIntensity: coralVoronoi,
    sandRipplePhase,
    hydrothermalShimmerIntensity: hydrothermalShimmer,
  };
}

/**
 * Evaluates shore-aligned wave refraction along the shoreline SDF gradient
 * (`-grad(d_SDF)`), subsurface aerated jade-emerald bubble plumes (`4.5 s` decay),
 * and receding wet-sand mirror thin-film optics (`roughness = 0.04`, `45%` darkening).
 *
 * @param {number} shoreSdf Normalized shoreline signed distance (`0.5` = shoreline, `> 0.5` = water).
 * @param {number} sdfGradientAzimuthRad Shore-normal azimuth angle in radians.
 * @param {number} offshoreWaveAzimuthRad Deep-water incident wave azimuth in radians.
 * @param {number} [timeSeconds=0] Simulation time in seconds.
 */
export function evaluateShoreRefractionAndSwashOptics(
  shoreSdf,
  sdfGradientAzimuthRad,
  offshoreWaveAzimuthRad,
  timeSeconds = 0.0,
) {
  const sdf = clamp(shoreSdf, 0.0, 1.0);
  // As shoreSdf approaches the 0.50 coastline from offshore (0.85 -> 0.50),
  // shallow-water phase speed c = sqrt(g*h) bends wave crests parallel to shore.
  const shoalingT = 1.0 - clamp((sdf - 0.5) / 0.35, 0.0, 1.0);
  const refractionAlignmentFactor =
    shoalingT * shoalingT * (3.0 - 2.0 * shoalingT);

  // Shortest-arc angular interpolation toward shore-normal azimuth
  let deltaAngle = sdfGradientAzimuthRad - offshoreWaveAzimuthRad;
  while (deltaAngle > Math.PI) {
    deltaAngle -= 2.0 * Math.PI;
  }
  while (deltaAngle < -Math.PI) {
    deltaAngle += 2.0 * Math.PI;
  }
  const refractedWaveAzimuthRad =
    offshoreWaveAzimuthRad + deltaAngle * refractionAlignmentFactor;

  // Subsurface aerated jade-emerald bubble plumes (4.5 s exponential decay)
  const waveCycle = ((timeSeconds % 4.5) + 4.5) % 4.5;
  const surfBand =
    clamp((sdf - 0.42) / 0.12, 0.0, 1.0) *
    (1.0 - clamp((sdf - 0.72) / 0.2, 0.0, 1.0));
  const plumeDecay = Math.exp(-waveCycle / 2.25);
  const subsurfaceBubblePlumeIntensity = clamp(surfBand * plumeDecay, 0.0, 1.0);

  // Intertidal wet-sand mirror swash band (shoreSdf in [0.36, 0.56])
  const swashBand =
    clamp((sdf - 0.36) / 0.08, 0.0, 1.0) *
    (1.0 - clamp((sdf - 0.5) / 0.08, 0.0, 1.0));
  const swashDrain = Math.exp(-waveCycle / 3.8);
  const wetSandFilmFactor = clamp(swashBand * swashDrain, 0.0, 1.0);
  const wetSandRoughness = 0.42 + (0.04 - 0.42) * wetSandFilmFactor;
  const wetSandAlbedoScale = 1.0 - 0.45 * wetSandFilmFactor;

  return {
    refractedWaveAzimuthRad,
    refractionAlignmentFactor,
    subsurfaceBubblePlumeIntensity,
    subsurfaceBubbleColor: { r: 0.06, g: 0.58, b: 0.46 },
    wetSandFilmFactor,
    wetSandRoughness,
    wetSandAlbedoScale,
  };
}
