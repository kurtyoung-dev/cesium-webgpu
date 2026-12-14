/**
 * Oceanographic optical, cryospheric, buoyancy, and fetch-limited wave spectrum
 * evaluators consumed by `GlobeWater` and the planetary bathymetry subsystem.
 *
 * Models vertical pelagic Beer-Lambert attenuation, split-lens waterline meniscus,
 * high-latitude sea ice and glacial rock-flour turbidity, Gerstner-inverted vessel
 * buoyancy with Lord Kelvin 19.47 deg V-wakes, 3-component Case-2 bio-optical IOPs,
 * and JONSWAP fetch-limited wave octave spectra.
 *
 * @module Scene/BathymetryOceanographicOptics
 */

/** Maximum ocean depth in metres (Challenger Deep). */
const BATHYMETRY_MAX_DEPTH_M = 11000.0;

/** Default open-ocean Jerlov clarity index (`JerlovWaterType.TYPE_IB`). */
const DEFAULT_JERLOV_TYPE_IB = 2;

/** Refractive index of seawater relative to air. */
const SEAWATER_REFRACTIVE_INDEX = 1.333333;

function clamp(val: number, min: number, max: number): number {
  return val < min ? min : val > max ? max : val;
}

/**
 * Vertical oceanographic depth regimes from surface air down to hadal trenches.
 */
export const PelagicZone = /* @__PURE__ */ Object.freeze({
  SURFACE_AIR: "SURFACE_AIR",
  EPIPELAGIC_PHOTIC: "EPIPELAGIC_PHOTIC",
  MESOPELAGIC_TWILIGHT: "MESOPELAGIC_TWILIGHT",
  BATHYPELAGIC_MIDNIGHT: "BATHYPELAGIC_MIDNIGHT",
  ABYSSOPELAGIC: "ABYSSOPELAGIC",
  HADOPELAGIC_TRENCH: "HADOPELAGIC_TRENCH",
} as const);

export interface UnderwaterVerticalProfileOptions {
  jerlovType?: number;
  viewPitchRadians?: number;
  submersibleLightEnabled?: boolean;
  submersibleLightIntensity?: number;
  targetRangeMeters?: number;
  bathymetricReliefBoost?: number;
}

export interface UnderwaterVerticalProfile {
  pelagicZone: string;
  submergedDepthMeters: number;
  downwellingSolarIrradiance: { r: number; g: number; b: number };
  inscatterColor: { r: number; g: number; b: number };
  causticIntensity: number;
  skyDomeSuppression: number;
  fftComputeActive: boolean;
  marineSnowVisibility: number;
  submersibleSpotlightIrradiance: { r: number; g: number; b: number };
  bathymetricReliefScale: number;
}

/**
 * Evaluates the continuous physical vertical underwater optical profile from
 * the surface (`0 m`) through the Epipelagic Photic (`0-200 m`), Mesopelagic
 * Twilight (`200-1,000 m`), Bathypelagic (`1,000-4,000 m`), Abyssopelagic
 * (`4,000-6,000 m`), and Hadopelagic Trench (`6,000-11,000 m`) zones.
 *
 * Strictly physical by default: below `1,000 m`, solar downwelling irradiance
 * decays below `1e-4` and no artificial spotlight is active unless
 * `options.submersibleLightEnabled === true`.
 */
export function evaluateUnderwaterVerticalProfile(
  submergedDepthMeters: number,
  options: UnderwaterVerticalProfileOptions = {},
): UnderwaterVerticalProfile {
  const jerlov = clamp(options.jerlovType ?? DEFAULT_JERLOV_TYPE_IB, 0, 9);
  const pitchRad = options.viewPitchRadians ?? 0.0;
  const spotlightOn = options.submersibleLightEnabled === true;
  const spotlightGain = Math.max(0.0, options.submersibleLightIntensity ?? 1.0);
  const targetRange = Math.max(1.0, options.targetRangeMeters ?? 12.0);
  const reliefBoost = clamp(options.bathymetricReliefBoost ?? 0.0, 0.0, 2.0);

  if (submergedDepthMeters < 0.0) {
    return {
      pelagicZone: PelagicZone.SURFACE_AIR,
      submergedDepthMeters,
      downwellingSolarIrradiance: { r: 1.0, g: 1.0, b: 1.0 },
      inscatterColor: { r: 0.05, g: 0.25, b: 0.35 },
      causticIntensity: 0.0,
      skyDomeSuppression: 0.0,
      fftComputeActive: true,
      marineSnowVisibility: 0.0,
      submersibleSpotlightIrradiance: { r: 0.0, g: 0.0, b: 0.0 },
      bathymetricReliefScale: 1.0 + reliefBoost,
    };
  }

  const z = clamp(submergedDepthMeters, 0.0, BATHYMETRY_MAX_DEPTH_M);
  let pelagicZone: string = PelagicZone.EPIPELAGIC_PHOTIC;
  if (z >= 6000.0) {
    pelagicZone = PelagicZone.HADOPELAGIC_TRENCH;
  } else if (z >= 4000.0) {
    pelagicZone = PelagicZone.ABYSSOPELAGIC;
  } else if (z >= 1000.0) {
    pelagicZone = PelagicZone.BATHYPELAGIC_MIDNIGHT;
  } else if (z >= 200.0) {
    pelagicZone = PelagicZone.MESOPELAGIC_TWILIGHT;
  }

  // Diffuse vertical attenuation Kd(lambda) scaled by Jerlov clarity class:
  // Red extinguishes in upper 15-30 m, Green by 120-200 m, Blue (475 nm) reaches ~1,000 m.
  const turbidityScale = 1.0 + (jerlov / 9.0) * 1.6;
  const kdR = 0.22 * turbidityScale;
  const kdG = 0.032 * turbidityScale;
  const kdB = 0.0095 * (1.0 + (jerlov / 9.0) * 0.85);

  const downR = Math.exp(-kdR * z);
  const downG = Math.exp(-kdG * z);
  const downB = Math.exp(-kdB * z);

  // Pitch-stratified Gordon in-scattering: looking upward (+pitch) catches brighter
  // cyan-blue downwelling light; looking downward (-pitch) shifts toward deep indigo-navy.
  const pitchFactor = clamp(Math.sin(pitchRad) * 0.5 + 0.5, 0.0, 1.0);
  const baseScatterR = 0.02 * downR + 0.008 * downG;
  const baseScatterG = 0.22 * downG + 0.04 * downB;
  const baseScatterB = 0.38 * downB;
  const pitchGain = 0.55 + 0.75 * pitchFactor;

  const inscatterColor = {
    r: baseScatterR * pitchGain,
    g: baseScatterG * pitchGain,
    b: baseScatterB * pitchGain,
  };

  // Caustics active in shallow photic zone (0 - 65 m)
  const causticIntensity =
    z < 80.0 ? Math.exp(-0.048 * z) * (1.0 - clamp(z / 80.0, 0.0, 1.0)) : 0.0;

  // Sky dome suppression ramps quickly once submerged and reaches 1.0 by 80 m depth
  const skyDomeSuppression = clamp(
    1.0 - Math.exp(-0.055 * (z + 2.0)),
    0.0,
    1.0,
  );

  // Auto-sleep surface FFT compute when submerged deeper than 80 m
  const fftComputeActive = z <= 80.0;

  // Opt-in ROV submersible spotlight with inverse-square + Beer-Lambert attenuation
  let spotR = 0.0;
  let spotG = 0.0;
  let spotB = 0.0;
  if (spotlightOn && spotlightGain > 0.0) {
    const geomAtten =
      (spotlightGain * 45.0) /
      Math.max(1.0 + 0.08 * targetRange * targetRange, 1.0);
    spotR = geomAtten * Math.exp(-0.045 * targetRange);
    spotG = geomAtten * Math.exp(-0.015 * targetRange);
    spotB = geomAtten * Math.exp(-0.008 * targetRange);
  }

  // Marine snow visibility: illuminated by twilight blue scatter or by active ROV spotlight
  const ambientLum = downG * 0.3 + downB * 0.7;
  const spotLum = (spotR + spotG + spotB) / 3.0;
  const depthSnowFactor = clamp((z - 15.0) / 185.0, 0.0, 1.0);
  const marineSnowVisibility =
    depthSnowFactor * clamp(ambientLum * 1.8 + spotLum * 0.85, 0.0, 1.0);

  return {
    pelagicZone,
    submergedDepthMeters: z,
    downwellingSolarIrradiance: { r: downR, g: downG, b: downB },
    inscatterColor,
    causticIntensity,
    skyDomeSuppression,
    fftComputeActive,
    marineSnowVisibility,
    submersibleSpotlightIrradiance: { r: spotR, g: spotG, b: spotB },
    bathymetricReliefScale: 1.0 + reliefBoost,
  };
}

export interface WaterlineMeniscusAndWetness {
  isSplitLensActive: boolean;
  meniscusScreenY: number;
  isPixelSubmerged: boolean;
  meniscusGlowIntensity: number;
  emergenceWetnessFactor: number;
}

/**
 * Evaluates the split-lens waterline meniscus when a camera crosses the wave
 * surface (`|h_cam - eta_wave| <= 2.0 m`) and the 1.5 s lens water-sheeting
 * decay upon emerging into the air.
 *
 * @param cameraAltitudeMeters Camera altitude relative to mean sea level in metres.
 * @param waveElevationMeters Instantaneous wave elevation at the camera in metres.
 * @param timeSinceEmergenceSeconds Seconds elapsed since the camera emerged from underwater.
 * @param screenY Normalized vertical screen coordinate (`0 = bottom`, `1 = top`).
 * @param nearPlaneSpanMeters Vertical span of the camera near-plane in metres (default `2.0`).
 */
export function evaluateWaterlineMeniscusAndWetness(
  cameraAltitudeMeters: number,
  waveElevationMeters: number = 0.0,
  timeSinceEmergenceSeconds: number = 10.0,
  screenY: number = 0.5,
  nearPlaneSpanMeters: number = 2.0,
): WaterlineMeniscusAndWetness {
  const deltaH = cameraAltitudeMeters - waveElevationMeters;
  const halfSpan = Math.max(0.25, nearPlaneSpanMeters);
  const isSplitLensActive = Math.abs(deltaH) <= halfSpan;

  const meniscusScreenY = clamp(0.5 - deltaH / (2.0 * halfSpan), 0.0, 1.0);
  const isPixelSubmerged =
    deltaH < -halfSpan
      ? true
      : deltaH > halfSpan
        ? false
        : screenY < meniscusScreenY;

  const distToMeniscus = Math.abs(screenY - meniscusScreenY);
  const meniscusGlowIntensity = isSplitLensActive
    ? Math.exp(-(distToMeniscus * distToMeniscus) / (2.0 * 0.018 * 0.018))
    : 0.0;

  let emergenceWetnessFactor = 0.0;
  if (
    deltaH >= 0.0 &&
    timeSinceEmergenceSeconds >= 0.0 &&
    timeSinceEmergenceSeconds < 1.5
  ) {
    const linearFade = clamp(1.0 - timeSinceEmergenceSeconds / 1.5, 0.0, 1.0);
    emergenceWetnessFactor =
      Math.exp(-timeSinceEmergenceSeconds / 0.55) * linearFade;
  }

  return {
    isSplitLensActive,
    meniscusScreenY,
    isPixelSubmerged,
    meniscusGlowIntensity,
    emergenceWetnessFactor,
  };
}

export const PolarSeaIceRegime = /* @__PURE__ */ Object.freeze({
  OPEN_WATER: "OPEN_WATER",
  FRAZIL_GREASE_SLUSH: "FRAZIL_GREASE_SLUSH",
  PANCAKE_ICE_FLOES: "PANCAKE_ICE_FLOES",
  CONSOLIDATED_PACK_ICE: "CONSOLIDATED_PACK_ICE",
} as const);

export interface PolarSeaIceAndGlacialOptics {
  iceRegime: string;
  iceConcentration: number;
  capillaryWaveDamping: number;
  pancakeRimFactor: number;
  iceAlbedo: { r: number; g: number; b: number };
  glacialFlourTurbidity: number;
  glacialPlumeColor: { r: number; g: number; b: number };
}

/**
 * Evaluates high-latitude (`|lat| > 62 deg`) polar sea ice transitions
 * (frazil slush -> Voronoi pancake ice floes -> consolidated pack ice) and
 * coastal glacial fjord rock-flour (`Jerlov 7C`) milky-cyan meltwater plumes.
 */
export function evaluatePolarSeaIceAndGlacialOptics(
  latitudeRadians: number,
  solarDeclinationRadians: number = 0.0,
  shoreSdf: number = 0.8,
  cellU: number = 0.35,
  cellV: number = 0.35,
): PolarSeaIceAndGlacialOptics {
  const absLat = Math.abs(latitudeRadians);
  // Seasonal winter hemisphere shift (+/- 4 deg)
  const sameHemisphere =
    latitudeRadians * solarDeclinationRadians > 0.0 ? 1.0 : -1.0;
  const seasonalShift =
    sameHemisphere * Math.abs(solarDeclinationRadians) * 0.3;
  const iceEdgeLat = 1.082104 + seasonalShift; // 62 deg baseline

  const rawIce = clamp((absLat - iceEdgeLat) / 0.24, 0.0, 1.0);
  const iceConcentration = rawIce * rawIce * (3.0 - 2.0 * rawIce);

  // Voronoi pancake floe cell distance
  const fx = cellU - Math.floor(cellU) - 0.5;
  const fy = cellV - Math.floor(cellV) - 0.5;
  const cellRadius = Math.sqrt(fx * fx + fy * fy) * 1.4142;
  const pancakeRimFactor =
    iceConcentration > 0.15 && iceConcentration < 0.82
      ? clamp((cellRadius - 0.62) / 0.22, 0.0, 1.0) *
        (1.0 - clamp((cellRadius - 0.88) / 0.1, 0.0, 1.0))
      : 0.0;

  let iceRegime: string = PolarSeaIceRegime.OPEN_WATER;
  if (iceConcentration >= 0.78) {
    iceRegime = PolarSeaIceRegime.CONSOLIDATED_PACK_ICE;
  } else if (iceConcentration >= 0.32) {
    iceRegime = PolarSeaIceRegime.PANCAKE_ICE_FLOES;
  } else if (iceConcentration >= 0.05) {
    iceRegime = PolarSeaIceRegime.FRAZIL_GREASE_SLUSH;
  }

  // Glacial rock-flour (Jerlov 7C) meltwater plumes in subpolar/polar coastal fjords (|lat| > 54 deg)
  const fjordLatGate = clamp((absLat - 0.942478) / 0.18, 0.0, 1.0);
  const coastalGate = 1.0 - clamp((shoreSdf - 0.48) / 0.26, 0.0, 1.0);
  const glacialFlourTurbidity = clamp(
    fjordLatGate * coastalGate * (1.0 - iceConcentration * 0.6),
    0.0,
    1.0,
  );

  return {
    iceRegime,
    iceConcentration,
    capillaryWaveDamping: clamp(iceConcentration * 1.35, 0.0, 1.0),
    pancakeRimFactor,
    iceAlbedo: {
      r: 0.12 + 0.72 * iceConcentration,
      g: 0.22 + 0.69 * iceConcentration,
      b: 0.32 + 0.64 * iceConcentration,
    },
    glacialFlourTurbidity,
    glacialPlumeColor: { r: 0.28, g: 0.68, b: 0.74 },
  };
}

export interface BuoyancyAndKelvinWakeSlot {
  elevationMeters: number;
  normal: { x: number; y: number; z: number };
  velocity: { x: number; y: number; z: number };
  kelvinWakeDisplacementMeters: number;
  kelvinWakeFoam: number;
}

/**
 * Evaluates up to 64 batched buoyancy query slots using 2 fixed-point horizontal
 * Gerstner displacement inversions plus the analytical Lord Kelvin 19.47 deg
 * (`arcsin(1/3)`) V-wake pattern behind a moving vessel or seaplane.
 */
export function evaluateKelvinWakeAndBuoyancyQuery(
  queries: ReadonlyArray<{ x: number; y: number }>,
  vesselState: {
    x?: number;
    y?: number;
    vx?: number;
    vy?: number;
    lengthMeters?: number;
  } = {},
  waveParams: {
    amplitudeMeters?: number;
    wavelengthMeters?: number;
    directionRad?: number;
    timeSeconds?: number;
    coastalShelterFactor?: number;
    cascadeLengths?: readonly number[];
  } = {},
): BuoyancyAndKelvinWakeSlot[] {
  const maxSlots = Math.min(queries.length, 64);
  const shelter = Math.max(
    0.04,
    Math.min(1.0, waveParams.coastalShelterFactor ?? 1.0),
  );
  const amp = (waveParams.amplitudeMeters ?? 1.2) * shelter;
  const hasMultiBand =
    Array.isArray(waveParams.cascadeLengths) &&
    waveParams.cascadeLengths.length >= 2;
  const wavelength = Math.max(
    4.0,
    waveParams.wavelengthMeters ??
      (hasMultiBand ? Number(waveParams.cascadeLengths![1]) || 67.0 : 48.0),
  );
  const k = (2.0 * Math.PI) / wavelength;
  const omega = Math.sqrt(9.80665 * k);
  const l0 = hasMultiBand
    ? Math.max(20.0, Number(waveParams.cascadeLengths![0]) || 379.0)
    : 379.0;
  const l2 = hasMultiBand
    ? Math.max(3.0, Number(waveParams.cascadeLengths![2]) || 11.0)
    : 11.0;
  const k0 = (2.0 * Math.PI) / l0;
  const omega0 = Math.sqrt(9.80665 * k0);
  const k2 = (2.0 * Math.PI) / l2;
  const omega2 = Math.sqrt(9.80665 * k2);
  const dirRad = waveParams.directionRad ?? 0.0;
  const dx = Math.cos(dirRad);
  const dy = Math.sin(dirRad);
  const t = waveParams.timeSeconds ?? 0.0;
  const steepness = 0.45;

  const vx = vesselState.vx ?? 0.0;
  const vy = vesselState.vy ?? 0.0;
  const speed = Math.sqrt(vx * vx + vy * vy);
  const vesselX = vesselState.x ?? 0.0;
  const vesselY = vesselState.y ?? 0.0;
  const hullLen = Math.max(4.0, vesselState.lengthMeters ?? 24.0);

  // Lord Kelvin half-angle: arcsin(1/3) ≈ 0.3398369 rad (19.47122 deg)
  const kelvinTan = 1.0 / Math.sqrt(8.0); // tan(arcsin(1/3)) = 1 / (2*sqrt(2)) ≈ 0.3535534

  const results: BuoyancyAndKelvinWakeSlot[] = new Array(maxSlots);
  for (let i = 0; i < maxSlots; i++) {
    const q = queries[i];
    // 2 fixed-point Eulerian-to-Lagrangian horizontal Gerstner inversions:
    // x^(m+1) = x_q - Delta_horiz(x^(m), t)
    let sx = q.x;
    let sy = q.y;
    for (let iter = 0; iter < 2; iter++) {
      const phaseIter = k * (dx * sx + dy * sy) - omega * t;
      const horizDisp = steepness * amp * Math.cos(phaseIter);
      sx = q.x - dx * horizDisp;
      sy = q.y - dy * horizDisp;
    }

    const phase = k * (dx * sx + dy * sy) - omega * t;
    const sinP = Math.sin(phase);
    const cosP = Math.cos(phase);
    let elev = amp * sinP;
    let nx = -dx * k * amp * cosP;
    let ny = -dy * k * amp * cosP;
    let vz = -amp * omega * cosP;
    const vHoriz = steepness * amp * omega * sinP;
    if (hasMultiBand) {
      // Secondary co-prime long swell & short chop harmonics (zero GPU stall).
      const d0x = dx * 0.9659 - dy * 0.2588;
      const d0y = dx * 0.2588 + dy * 0.9659;
      const p0 = k0 * (d0x * sx + d0y * sy) - omega0 * t;
      const a0 = amp * 0.34;
      elev += a0 * Math.sin(p0);
      nx += -d0x * k0 * a0 * Math.cos(p0);
      ny += -d0y * k0 * a0 * Math.cos(p0);
      vz += -a0 * omega0 * Math.cos(p0);
      const d2x = dx * 0.9239 + dy * 0.3827;
      const d2y = -dx * 0.3827 + dy * 0.9239;
      const p2 = k2 * (d2x * sx + d2y * sy) - omega2 * t;
      const a2 = amp * 0.14;
      elev += a2 * Math.sin(p2);
      nx += -d2x * k2 * a2 * Math.cos(p2);
      ny += -d2y * k2 * a2 * Math.cos(p2);
      vz += -a2 * omega2 * Math.cos(p2);
    }

    let kelvinDisp = 0.0;
    let kelvinFoam = 0.0;
    if (speed > 0.5) {
      const fvx = vx / speed;
      const fvy = vy / speed;
      const rvx = -fvy;
      const rvy = fvx;
      const relX = q.x - vesselX;
      const relY = q.y - vesselY;
      // Stern-ward distance along wake axis (positive behind vessel)
      const behind = -(relX * fvx + relY * fvy);
      const lateral = Math.abs(relX * rvx + relY * rvy);

      if (behind > 0.0 && behind < hullLen * 30.0) {
        const wakeHalfWidth = behind * kelvinTan;
        const normLat = lateral / Math.max(wakeHalfWidth, 0.5);
        if (normLat <= 1.35) {
          const cuspEnvelope = Math.exp(
            -((normLat - 1.0) * (normLat - 1.0)) / (2.0 * 0.16 * 0.16),
          );
          const innerEnvelope = normLat < 1.0 ? 0.45 * (1.0 - normLat) : 0.0;
          const distAtten = Math.exp(-behind / (hullLen * 10.0));
          const kWake = (9.80665 / (speed * speed)) * 1.5;
          const transverseWave = Math.cos(kWake * behind);
          const divergentWave = Math.cos(
            kWake * (behind * 0.7 + lateral * 1.8),
          );
          const froudeGain = clamp(speed / 12.0, 0.0, 1.5);
          kelvinDisp =
            (cuspEnvelope * divergentWave * 0.65 +
              innerEnvelope * transverseWave * 0.35) *
            distAtten *
            froudeGain *
            0.55;
          kelvinFoam = clamp(
            (cuspEnvelope * 0.85 + innerEnvelope * 0.3) *
              distAtten *
              froudeGain,
            0.0,
            1.0,
          );
          elev += kelvinDisp;
        }
      }
    }

    const invN = 1.0 / Math.sqrt(nx * nx + ny * ny + 1.0);
    results[i] = {
      elevationMeters: elev,
      normal: { x: nx * invN, y: ny * invN, z: invN },
      velocity: { x: dx * vHoriz, y: dy * vHoriz, z: vz },
      kelvinWakeDisplacementMeters: kelvinDisp,
      kelvinWakeFoam: kelvinFoam,
    };
  }

  return results;
}

export interface Case2BioOpticalParams {
  /** Colored Dissolved Organic Matter / humic tannin concentration [0.0, 5.0]. */
  cdomConcentration?: number;
  /** Chlorophyll-a / phytoplankton & macrophyte concentration [0.0, 5.0]. */
  chlorophyllConcentration?: number;
  /** Suspended Particulate Mineral Matter (SPM) concentration [0.0, 5.0]. */
  mineralSpmConcentration?: number;
  /** Fraction of mineral SPM consisting of fine glacial rock flour (1.0) vs ochre alluvial silt (0.0). */
  glacialRockFlourFraction?: number;
  /** Dissolved salinity in parts per thousand (PSU); ~35 for ocean, 280-340 for hypersaline lakes. */
  salinityPermil?: number;
  /** Stagnant margin factor [0.0, 1.0] driving floating duckweed/azolla mats and biogenic thin films. */
  stagnantMarginFactor?: number;
}

export interface Case2BioOpticalIOP {
  sigmaA: { r: number; g: number; b: number };
  sigmaBb: { r: number; g: number; b: number };
  gordonSubsurfaceAlbedo: { r: number; g: number; b: number };
  refractiveIndex: number;
  fresnelF0: number;
  duckweedMatCoverage: number;
  biogenicIridescenceStrength: number;
  haliteSaltCrustFactor: number;
}

/**
 * Evaluates the 3-component Case-2 bio-optical Inherent Optical Properties (IOP):
 * 1. Colored Dissolved Organic Matter (CDOM / humic tannins): exponential short-wave
 *    absorption a_CDOM(lambda) = a_440 * exp(-S * (lambda - 440)) with negligible
 *    backscattering (b_b ~ 0), producing obsidian/espresso mirror water in swamps,
 *    bayous, peat bogs, and blackwater rivers.
 * 2. Chlorophyll-a & phytoplankton / floating macrophyte biofilm: red (675 nm) and
 *    blue (440 nm) absorption peaks with olive-emerald (550 nm) reflectance.
 * 3. Suspended Particulate Mineral Matter (SPM): isotropic Mie backscattering from
 *    glacial rock flour (milky-turquoise Tyndall opalescence) or alluvial silt (ochre).
 * Also resolves hypersaline brine refractive index elevation (n up to 1.355).
 */
export function evaluateCase2BioOpticalIOP(
  params: Case2BioOpticalParams = {},
): Case2BioOpticalIOP {
  const cdom = clamp(params.cdomConcentration ?? 0.0, 0.0, 5.0);
  const chl = clamp(params.chlorophyllConcentration ?? 0.0, 0.0, 5.0);
  const spm = clamp(params.mineralSpmConcentration ?? 0.0, 0.0, 5.0);
  const flourFrac = clamp(params.glacialRockFlourFraction ?? 0.0, 0.0, 1.0);
  const salinity = clamp(params.salinityPermil ?? 35.0, 0.0, 360.0);
  const stagnant = clamp(params.stagnantMarginFactor ?? 0.0, 0.0, 1.0);

  // Pure water baseline absorption (m^-1) at R (650 nm), G (550 nm), B (450 nm)
  const aWaterR = 0.34;
  const aWaterG = 0.056;
  const aWaterB = 0.0092;

  // Pure water molecular Rayleigh backscattering (m^-1)
  const bbWaterR = 0.0004;
  const bbWaterG = 0.0009;
  const bbWaterB = 0.0022;

  // CDOM exponential blue-violet absorption with near-zero backscattering
  const aCdomR = cdom * 0.045;
  const aCdomG = cdom * 0.34;
  const aCdomB = cdom * 1.38;
  const bbCdom = cdom * 0.0004;

  // Chlorophyll-a absorption (peaks in blue 440 nm and red 675 nm) & green backscatter
  const aChlR = chl * 0.11;
  const aChlG = chl * 0.035;
  const aChlB = chl * 0.16;
  const bbChlR = chl * 0.006;
  const bbChlG = chl * 0.028;
  const bbChlB = chl * 0.008;

  // Mineral SPM: blend between ochre alluvial silt (flourFrac = 0) and glacial rock flour (flourFrac = 1)
  const aSpmR = spm * (0.042 * (1.0 - flourFrac) + 0.008 * flourFrac);
  const aSpmG = spm * (0.085 * (1.0 - flourFrac) + 0.012 * flourFrac);
  const aSpmB = spm * (0.18 * (1.0 - flourFrac) + 0.022 * flourFrac);

  const bbSpmR = spm * (0.095 * (1.0 - flourFrac) + 0.018 * flourFrac);
  const bbSpmG = spm * (0.072 * (1.0 - flourFrac) + 0.115 * flourFrac);
  const bbSpmB = spm * (0.028 * (1.0 - flourFrac) + 0.128 * flourFrac);

  const sigmaA = {
    r: aWaterR + aCdomR + aChlR + aSpmR,
    g: aWaterG + aCdomG + aChlG + aSpmG,
    b: aWaterB + aCdomB + aChlB + aSpmB,
  };
  const sigmaBb = {
    r: bbWaterR + bbCdom + bbChlR + bbSpmR,
    g: bbWaterG + bbCdom + bbChlG + bbSpmG,
    b: bbWaterB + bbCdom + bbChlB + bbSpmB,
  };

  // Gordon's multiple-scattering subsurface irradiance reflectance R = 0.33 * bb / (a + bb)
  const gordonSubsurfaceAlbedo = {
    r: clamp(
      (0.33 * sigmaBb.r) / Math.max(sigmaA.r + sigmaBb.r, 1e-5),
      0.0,
      0.48,
    ),
    g: clamp(
      (0.33 * sigmaBb.g) / Math.max(sigmaA.g + sigmaBb.g, 1e-5),
      0.0,
      0.48,
    ),
    b: clamp(
      (0.33 * sigmaBb.b) / Math.max(sigmaA.b + sigmaBb.b, 1e-5),
      0.0,
      0.48,
    ),
  };

  // Brine refractive index elevation: freshwater ~1.333, ocean ~1.334, hypersaline Dead Sea ~1.355
  const refractiveIndex =
    SEAWATER_REFRACTIVE_INDEX +
    clamp((salinity - 35.0) * 0.000072, -0.0006, 0.022);
  const f0Num = refractiveIndex - 1.0;
  const f0Den = refractiveIndex + 1.0;
  const fresnelF0 = (f0Num * f0Num) / (f0Den * f0Den);

  const duckweedMatCoverage = clamp(
    stagnant * clamp((chl - 0.35) * 0.55 + (cdom - 0.5) * 0.25, 0.0, 1.0),
    0.0,
    0.92,
  );
  const biogenicIridescenceStrength = clamp(
    stagnant * clamp(cdom * 0.35 + chl * 0.15, 0.0, 1.0),
    0.0,
    1.0,
  );
  const haliteSaltCrustFactor = clamp((salinity - 120.0) / 180.0, 0.0, 1.0);

  return {
    sigmaA,
    sigmaBb,
    gordonSubsurfaceAlbedo,
    refractiveIndex,
    fresnelF0,
    duckweedMatCoverage,
    biogenicIridescenceStrength,
    haliteSaltCrustFactor,
  };
}

export interface FetchLimitedWaveParams {
  /** Effective windward open-water fetch distance in metres. */
  fetchMeters?: number;
  /** 10m wind speed U_10 in m/s. */
  windSpeedMetersPerSecond?: number;
  /** Local water depth in metres. */
  waterDepthMeters?: number;
  /** Swamp/wetland emergent vegetation & canopy wind-sheltering factor [0.0, 1.0]. */
  vegetationCanopyDamping?: number;
  /** Salinity in PSU (viscous hypersaline brine damps high-frequency capillary ripples). */
  salinityPermil?: number;
  /** River channel flow speed in m/s for 2-phase anisotropic flow advection. */
  flowSpeedMetersPerSecond?: number;
  /** River bed slope (dimensionless rise/run) driving shallow riffle chevrons. */
  riverBedSlope?: number;
  /** Simulation time in seconds. */
  timeSeconds?: number;
}

export interface FetchLimitedWaveSpectrum {
  dimensionlessFetch: number;
  significantWaveHeightMeters: number;
  peakWavelengthMeters: number;
  octaveWeights: {
    swell150m: number;
    chop50m: number;
    windWave15m: number;
    capillary3m: number;
  };
  glassMirrorCalmFactor: number;
  anisotropicFlowAdvection: {
    uPhase0: number;
    uPhase1: number;
    phaseBlendWeight0: number;
    phaseBlendWeight1: number;
    riffleChevronIntensity: number;
  };
}

/**
 * Evaluates the JONSWAP fetch-limited wave spectrum (Hasselmann et al. 1973,
 * H_s ~ U_10 * sqrt(F / g)) and 2-phase anisotropic river flow advection.
 *
 * Suppresses long-period ocean swells (150m and 50m octaves) in short-fetch
 * inland lakes, rivers, and vegetated swamps while preserving capillary chop
 * or glass-mirror calm.
 */
export function evaluateFetchLimitedWaveSpectrum(
  params: FetchLimitedWaveParams = {},
): FetchLimitedWaveSpectrum {
  const g = 9.80665;
  const fetchM = Math.max(1.0, params.fetchMeters ?? 250000.0);
  const u10 = Math.max(0.1, params.windSpeedMetersPerSecond ?? 8.0);
  const depthM = Math.max(0.1, params.waterDepthMeters ?? 100.0);
  const canopyDamp = clamp(params.vegetationCanopyDamping ?? 0.0, 0.0, 1.0);
  const salinity = clamp(params.salinityPermil ?? 35.0, 0.0, 360.0);
  const flowSpeed = Math.max(0.0, params.flowSpeedMetersPerSecond ?? 0.0);
  const bedSlope = Math.max(0.0, params.riverBedSlope ?? 0.0);
  const timeS = params.timeSeconds ?? 0.0;

  // Dimensionless fetch X = g * F / U_10^2 (fully developed sea at X >= 2.2e4)
  const dimensionlessFetch = (g * fetchM) / (u10 * u10);
  const fetchGrowth =
    dimensionlessFetch >= 22000.0
      ? 1.0
      : clamp(Math.sqrt(dimensionlessFetch / 22000.0), 0.02, 1.0);
  const depthArg = 0.12 * depthM;
  const depthGrowth =
    depthArg >= 5.5 ? 1.0 : clamp(Math.tanh(depthArg), 0.08, 1.0);
  const canopyRetention = 1.0 - canopyDamp * 0.92;
  const brineViscosityDamp =
    salinity <= 80.0
      ? 1.0
      : 1.0 - clamp((salinity - 80.0) / 260.0, 0.0, 1.0) * 0.45;

  const fullyDevelopedHs = (0.21 * (u10 * u10)) / g;
  const significantWaveHeightMeters =
    fullyDevelopedHs * fetchGrowth * depthGrowth * canopyRetention;
  const fetchPow = fetchGrowth >= 1.0 ? 1.0 : Math.pow(fetchGrowth, 0.66);
  const peakWavelengthMeters =
    Math.max(0.6, ((2.0 * Math.PI * u10 * u10) / g) * fetchPow) *
    canopyRetention;

  // Per-octave fetch gating:
  // - 150m open-ocean swell requires > 40 km fetch
  // - 50m intermediate swell requires > 6 km fetch
  // - 15m short wind wave requires > 400 m fetch
  // - 3m capillary ripple is damped by swamp canopy or hypersaline viscosity
  const swell150m =
    clamp((fetchM - 15000.0) / 95000.0, 0.0, 1.0) *
    clamp((depthM - 8.0) / 35.0, 0.0, 1.0) *
    canopyRetention;
  const chop50m =
    clamp((fetchM - 1500.0) / 22000.0, 0.0, 1.0) *
    clamp((depthM - 2.5) / 14.0, 0.0, 1.0) *
    canopyRetention;
  const windWave15m =
    clamp((fetchM - 80.0) / 2400.0, 0.0, 1.0) *
    canopyRetention *
    brineViscosityDamp;
  const capillary3m =
    clamp(fetchM / 250.0, 0.08, 1.0) * canopyRetention * brineViscosityDamp;

  const glassMirrorCalmFactor = clamp(
    1.0 -
      (swell150m * 0.35 +
        chop50m * 0.3 +
        windWave15m * 0.25 +
        capillary3m * 0.1),
    0.0,
    1.0,
  );

  // 2-phase flow-map advection cycle (period T = 3.0 s, offset by 0.5 cycle)
  const flowCycle = 3.0;
  const phase0 = (((timeS / flowCycle) % 1.0) + 1.0) % 1.0;
  const phase1 = (((timeS / flowCycle + 0.5) % 1.0) + 1.0) % 1.0;
  const phaseBlendWeight0 = 1.0 - Math.abs(2.0 * phase0 - 1.0);
  const phaseBlendWeight1 = 1.0 - phaseBlendWeight0;
  const froudeProxy = flowSpeed / Math.sqrt(g * Math.max(depthM, 0.25));
  const riffleChevronIntensity = clamp(
    (froudeProxy * 0.65 + bedSlope * 18.0) *
      (1.0 - clamp(depthM / 4.5, 0.0, 1.0)),
    0.0,
    1.0,
  );

  return {
    dimensionlessFetch,
    significantWaveHeightMeters,
    peakWavelengthMeters,
    octaveWeights: {
      swell150m,
      chop50m,
      windWave15m,
      capillary3m,
    },
    glassMirrorCalmFactor,
    anisotropicFlowAdvection: {
      uPhase0: phase0 * flowSpeed,
      uPhase1: phase1 * flowSpeed,
      phaseBlendWeight0,
      phaseBlendWeight1,
      riffleChevronIntensity,
    },
  };
}
