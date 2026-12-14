/**
 * Backend-neutral Nubis3-style Hero Storm & Vortex Stamp Registry.
 *
 * Manages localized 3D meteorological formations in WGS84 / true local ENU
 * coordinates (Supercell Cumulonimbus with sheared Incus Anvil & volumetric
 * lightning, Tropical Cyclones / Hurricanes, Tornado Vortex Funnels,
 * Orographic Lenticular Stacks, Pyrocumulus Plumes, and Jet Contrails).
 *
 * Exposes both a declarative manual API (`add`, `remove`, `clear`), a pluggable
 * live meteorological feed hook (`setLiveFeed`), and a CPU query
 * (`sampleStormWeatherAt`) so Ocean/HydroFlow waves and Weather Particles
 * couple physically to active storms without importing WebGPU modules.
 *
 * @module Scene/CloudStormRegistry
 */
import {
  Cartesian3,
  Cartographic,
  Ellipsoid,
  Math as CesiumMath,
} from "@cesium/core";

export const CloudStormType = Object.freeze({
  NONE: 0,
  SUPERCELL_CB: 1,
  HURRICANE: 2,
  TORNADO: 3,
  LENTICULAR: 4,
  PYROCUMULUS: 5,
  CONTRAIL: 6,
} as const);

export type CloudStormTypeValue =
  (typeof CloudStormType)[keyof typeof CloudStormType];

export interface CloudStormOptions {
  readonly id?: string;
  readonly type: CloudStormTypeValue;
  /** Longitude in degrees (used if `position` is omitted). */
  readonly longitude?: number;
  /** Latitude in degrees (used if `position` is omitted). */
  readonly latitude?: number;
  /** Surface ECEF anchor position (optional alternative to lon/lat). */
  readonly position?: Cartesian3;
  /** Outer horizontal radius in meters. */
  readonly radius?: number;
  /** Cloud base altitude in meters above WGS84 ellipsoid. */
  readonly baseAltitude?: number;
  /** Cloud top / overshooting top altitude in meters. */
  readonly topAltitude?: number;
  /** Anvil spread / canopy base altitude in meters. */
  readonly anvilAltitude?: number;
  /** Downwind anvil overhang radius in meters. */
  readonly anvilSpread?: number;
  /** Hurricane eye radius or tornado funnel core radius in meters. */
  readonly coreRadius?: number;
  /** Overall storm intensity [0..1]. */
  readonly intensity?: number;
  /** Upper-level wind shear vector east component (meters of anvil offset). */
  readonly shearEast?: number;
  /** Upper-level wind shear vector north component (meters of anvil offset). */
  readonly shearNorth?: number;
  /** Cyclonic / helical rotation angular speed (rad/s). */
  readonly spinSpeed?: number;
  /** Internal volumetric lightning frequency / strength [0..1]. */
  readonly lightningRate?: number;
  /** Precipitation / rain-shaft strength beneath base [0..1]. */
  readonly rainIntensity?: number;
  /** Mammatus underside lobe strength [0..1]. */
  readonly mammatusStrength?: number;
  /** Optional wall-cloud / tilt factor [0..1]. */
  readonly tiltFactor?: number;
  /** Density / opacity multiplier (default 1.0). */
  readonly opacity?: number;
  /** Deterministic variation seed. */
  readonly seed?: number;
  readonly show?: boolean;
}

export interface CloudStorm {
  readonly id: string;
  type: CloudStormTypeValue;
  longitude: number;
  latitude: number;
  position: Cartesian3;
  radius: number;
  baseAltitude: number;
  topAltitude: number;
  anvilAltitude: number;
  anvilSpread: number;
  coreRadius: number;
  intensity: number;
  shearEast: number;
  shearNorth: number;
  spinSpeed: number;
  lightningRate: number;
  rainIntensity: number;
  mammatusStrength: number;
  tiltFactor: number;
  opacity: number;
  seed: number;
  show: boolean;
}

export interface StormWeatherSample {
  /** Additional storm-driven east wind component (m/s). */
  readonly windEastMps: number;
  /** Additional storm-driven north wind component (m/s). */
  readonly windNorthMps: number;
  /** Peak storm wind speed magnitude at this point (m/s). */
  readonly windSpeedMps: number;
  /** Local precipitation intensity [0..1]. */
  readonly rainIntensity: number;
  /** Surface sea-level pressure drop (hPa, >= 0). */
  readonly pressureDropHpa: number;
  /** Local storm lightning flash glow [0..1]. */
  readonly lightningIntensity: number;
  /** Dominant storm type affecting this point. */
  readonly dominantType: CloudStormTypeValue;
}

export type CloudStormLiveFeed = (
  timeSeconds: number,
  registry: CloudStormRegistry,
) => void;

const scratchCartographic = new Cartographic();
let nextAutoStormId = 1;

function defaultsForStormType(type: CloudStormTypeValue): {
  radius: number;
  baseAltitude: number;
  topAltitude: number;
  anvilAltitude: number;
  anvilSpread: number;
  coreRadius: number;
  shearEast: number;
  shearNorth: number;
  spinSpeed: number;
  lightningRate: number;
  rainIntensity: number;
  mammatusStrength: number;
  tiltFactor: number;
} {
  switch (type) {
    case CloudStormType.SUPERCELL_CB:
      return {
        radius: 26000,
        baseAltitude: 1100,
        topAltitude: 15200,
        anvilAltitude: 10800,
        anvilSpread: 44000,
        coreRadius: 8500,
        shearEast: 22000,
        shearNorth: 8000,
        spinSpeed: 0.12,
        lightningRate: 0.85,
        rainIntensity: 0.85,
        mammatusStrength: 0.72,
        tiltFactor: 0.45,
      };
    case CloudStormType.HURRICANE:
      return {
        radius: 360000,
        baseAltitude: 450,
        topAltitude: 14800,
        anvilAltitude: 10200,
        anvilSpread: 340000,
        coreRadius: 28000, // Calm eye radius
        shearEast: 0,
        shearNorth: 0,
        spinSpeed: 0.22,
        lightningRate: 0.45,
        rainIntensity: 0.95,
        mammatusStrength: 0.2,
        tiltFactor: 0.65,
      };
    case CloudStormType.TORNADO:
      return {
        radius: 4200, // Outer wall-cloud collar; tight funnel uses coreRadius
        baseAltitude: 0,
        topAltitude: 2200,
        anvilAltitude: 1350, // Wall-cloud base
        anvilSpread: 4000,
        coreRadius: 150, // Funnel radius at mid-height
        shearEast: 120,
        shearNorth: 60,
        spinSpeed: 2.6,
        lightningRate: 0.3,
        rainIntensity: 0.55,
        mammatusStrength: 0.35,
        tiltFactor: 0.55,
      };
    case CloudStormType.LENTICULAR:
      return {
        radius: 9000,
        baseAltitude: 4200,
        topAltitude: 7800,
        anvilAltitude: 6000,
        anvilSpread: 9000,
        coreRadius: 4500,
        shearEast: 0,
        shearNorth: 0,
        spinSpeed: 0.0,
        lightningRate: 0.0,
        rainIntensity: 0.0,
        mammatusStrength: 0.0,
        tiltFactor: 0.3,
      };
    case CloudStormType.PYROCUMULUS:
      return {
        radius: 14000,
        baseAltitude: 400,
        topAltitude: 12500,
        anvilAltitude: 9200,
        anvilSpread: 18000,
        coreRadius: 3200,
        shearEast: 8500,
        shearNorth: 3500,
        spinSpeed: 0.08,
        lightningRate: 0.25,
        rainIntensity: 0.0,
        mammatusStrength: 0.15,
        tiltFactor: 0.85, // Ember under-glow strength
      };
    case CloudStormType.CONTRAIL:
      return {
        radius: 32000,
        baseAltitude: 9800,
        topAltitude: 10600,
        anvilAltitude: 10200,
        anvilSpread: 32000,
        coreRadius: 180,
        shearEast: 26000,
        shearNorth: 8000,
        spinSpeed: 0.0,
        lightningRate: 0.0,
        rainIntensity: 0.0,
        mammatusStrength: 0.0,
        tiltFactor: 0.2,
      };
    default:
      return {
        radius: 15000,
        baseAltitude: 1500,
        topAltitude: 6000,
        anvilAltitude: 5000,
        anvilSpread: 15000,
        coreRadius: 5000,
        shearEast: 0,
        shearNorth: 0,
        spinSpeed: 0,
        lightningRate: 0,
        rainIntensity: 0,
        mammatusStrength: 0,
        tiltFactor: 0,
      };
  }
}

export class CloudStormRegistry {
  private readonly _storms: CloudStorm[] = [];
  private _liveFeed: CloudStormLiveFeed | null = null;
  private _version = 0;

  get count(): number {
    return this._storms.length;
  }

  get version(): number {
    return this._version;
  }

  get values(): readonly CloudStorm[] {
    return this._storms;
  }

  add(options: CloudStormOptions): CloudStorm {
    const type = options.type ?? CloudStormType.SUPERCELL_CB;
    const d = defaultsForStormType(type);
    const id = options.id ?? `storm-${nextAutoStormId++}`;

    let position: Cartesian3;
    let lonDeg: number;
    let latDeg: number;
    if (options.position) {
      position = Cartesian3.clone(options.position);
      const carto = Ellipsoid.WGS84.cartesianToCartographic(
        position,
        scratchCartographic,
      );
      lonDeg = carto ? CesiumMath.toDegrees(carto.longitude) : 0;
      latDeg = carto ? CesiumMath.toDegrees(carto.latitude) : 0;
      // Anchor to WGS84 ellipsoid surface so altitudes are consistent everywhere.
      position = Cartesian3.fromDegrees(lonDeg, latDeg, 0.0);
    } else {
      lonDeg = options.longitude ?? 0;
      latDeg = options.latitude ?? 0;
      position = Cartesian3.fromDegrees(lonDeg, latDeg, 0.0);
    }

    const storm: CloudStorm = {
      id,
      type,
      longitude: lonDeg,
      latitude: latDeg,
      position,
      radius: options.radius ?? d.radius,
      baseAltitude: options.baseAltitude ?? d.baseAltitude,
      topAltitude: options.topAltitude ?? d.topAltitude,
      anvilAltitude: options.anvilAltitude ?? d.anvilAltitude,
      anvilSpread: options.anvilSpread ?? d.anvilSpread,
      coreRadius: options.coreRadius ?? d.coreRadius,
      intensity: options.intensity ?? 1.0,
      shearEast: options.shearEast ?? d.shearEast,
      shearNorth: options.shearNorth ?? d.shearNorth,
      spinSpeed: options.spinSpeed ?? d.spinSpeed,
      lightningRate: options.lightningRate ?? d.lightningRate,
      rainIntensity: options.rainIntensity ?? d.rainIntensity,
      mammatusStrength: options.mammatusStrength ?? d.mammatusStrength,
      tiltFactor: options.tiltFactor ?? d.tiltFactor,
      opacity: options.opacity ?? 1.0,
      seed: options.seed ?? (nextAutoStormId * 1.6180339) % 100.0,
      show: options.show ?? true,
    };

    const existingIdx = this._storms.findIndex((s) => s.id === id);
    if (existingIdx >= 0) {
      this._storms[existingIdx] = storm;
    } else {
      this._storms.push(storm);
    }
    this._version++;
    return storm;
  }

  get(id: string): CloudStorm | undefined {
    return this._storms.find((s) => s.id === id);
  }

  remove(stormOrId: CloudStorm | string): boolean {
    const id = typeof stormOrId === "string" ? stormOrId : stormOrId?.id;
    const idx = this._storms.findIndex((s) => s.id === id);
    if (idx < 0) {
      return false;
    }
    this._storms.splice(idx, 1);
    this._version++;
    return true;
  }

  clear(): void {
    if (this._storms.length > 0) {
      this._storms.length = 0;
      this._version++;
    }
  }

  setLiveFeed(feed: CloudStormLiveFeed | null): void {
    this._liveFeed = feed;
  }

  tickLiveFeed(timeSeconds: number): void {
    if (this._liveFeed) {
      this._liveFeed(timeSeconds, this);
    }
  }

  /**
   * Evaluates combined storm wind, rain, pressure drop, and lightning at an
   * arbitrary ECEF world position for physical Ocean/HydroFlow and Weather
   * Particle coupling.
   */
  sampleStormWeatherAt(
    worldPos: Cartesian3,
    timeSeconds = 0,
  ): StormWeatherSample {
    let windEast = 0;
    let windNorth = 0;
    let rain = 0;
    let pressureDrop = 0;
    let lightning = 0;
    let dominantType: CloudStormTypeValue = CloudStormType.NONE;
    let maxWeight = 0;

    for (let i = 0; i < this._storms.length; i++) {
      const s = this._storms[i];
      if (!s.show || s.intensity <= 0.001) {
        continue;
      }
      const dx = worldPos.x - s.position.x;
      const dy = worldPos.y - s.position.y;
      const dz = worldPos.z - s.position.z;
      const maxReach = Math.max(s.radius, s.anvilSpread) * 1.25;
      const distSq = dx * dx + dy * dy + dz * dz;
      if (distSq > maxReach * maxReach) {
        continue;
      }

      // Compute pole-safe ENU basis at storm anchor.
      const rLen = Math.hypot(s.position.x, s.position.y, s.position.z);
      if (!(rLen > 1.0)) {
        continue;
      }
      const ux = s.position.x / rLen;
      const uy = s.position.y / rLen;
      const uz = s.position.z / rLen;
      const hLen = Math.hypot(ux, uy);
      const ex = hLen > 1e-6 ? -uy / hLen : 1.0;
      const ey = hLen > 1e-6 ? ux / hLen : 0.0;
      const nx = -uz * ey;
      const ny = uz * ex;
      const nz = ux * ey - uy * ex;

      const eastM = dx * ex + dy * ey;
      const northM = dx * nx + dy * ny + dz * nz;
      const r = Math.hypot(eastM, northM);
      const invR = r > 1.0 ? 1.0 / r : 0.0;
      const rx = eastM * invR;
      const ry = northM * invR;
      const hemiSign = s.latitude >= 0 ? 1.0 : -1.0; // CCW northern, CW southern

      let weight = 0;
      if (s.type === CloudStormType.HURRICANE) {
        // Holland radial wind profile peaking at eyewall r = coreRadius.
        const rm = Math.max(s.coreRadius, 5000);
        const ratio = r / rm;
        const holland =
          ratio < 1.0
            ? Math.pow(ratio, 1.5)
            : Math.exp(-Math.pow(ratio - 1.0, 0.72) * 0.42);
        const peakSpeed = 62.0 * s.intensity; // Cat 4/5 peak winds
        const tang = peakSpeed * holland;
        const inflow = tang * 0.22;
        windEast += -ry * hemiSign * tang - rx * inflow;
        windNorth += rx * hemiSign * tang - ry * inflow;
        weight = holland * s.intensity;
        const eyewallRain =
          Math.exp(-Math.pow((r - rm * 1.25) / (rm * 0.85), 2)) +
          0.45 * Math.exp(-r / Math.max(s.radius * 0.55, 1.0));
        rain = Math.max(
          rain,
          Math.min(1.0, eyewallRain * s.rainIntensity * s.intensity),
        );
        pressureDrop += 75.0 * s.intensity * Math.exp(-r / (rm * 2.4));
      } else if (s.type === CloudStormType.SUPERCELL_CB) {
        const radial = Math.max(0, 1.0 - r / Math.max(s.radius, 1.0));
        const downdraft = radial * radial * s.intensity;
        // Radial outflow gust front + mesocyclone rotation.
        windEast += (rx * 18.0 - ry * hemiSign * 14.0) * downdraft;
        windNorth += (ry * 18.0 + rx * hemiSign * 14.0) * downdraft;
        weight = downdraft;
        const shaft = Math.exp(
          -Math.pow(r / Math.max(s.coreRadius * 1.15, 1000), 2),
        );
        rain = Math.max(
          rain,
          Math.min(1.0, shaft * s.rainIntensity * s.intensity),
        );
        pressureDrop += 14.0 * downdraft;
      } else if (s.type === CloudStormType.TORNADO) {
        const rm = Math.max(s.coreRadius, 30);
        const ratio = r / rm;
        const rankine = ratio < 1.0 ? ratio : 1.0 / Math.max(ratio, 1.0);
        const tang = 75.0 * s.intensity * rankine;
        windEast += -ry * hemiSign * tang - rx * tang * 0.18;
        windNorth += rx * hemiSign * tang - ry * tang * 0.18;
        weight = rankine * s.intensity;
        pressureDrop += 55.0 * s.intensity * Math.exp(-ratio * 0.6);
      }

      if (s.lightningRate > 0.01 && weight > 0.05) {
        const pulse = evaluateLightningPulse(
          timeSeconds,
          s.seed,
          s.lightningRate,
        );
        lightning = Math.max(lightning, pulse * weight);
      }
      if (weight > maxWeight) {
        maxWeight = weight;
        dominantType = s.type;
      }
    }

    return {
      windEastMps: windEast,
      windNorthMps: windNorth,
      windSpeedMps: Math.hypot(windEast, windNorth),
      rainIntensity: Math.min(1.0, Math.max(0.0, rain)),
      pressureDropHpa: pressureDrop,
      lightningIntensity: Math.min(1.0, Math.max(0.0, lightning)),
      dominantType,
    };
  }

  /**
   * Evaluates extended-reach optical lightning ground/ocean bounce glow [0..1]
   * at `worldPos`. Unlike `sampleStormWeatherAt` (which keeps rain/wind local),
   * visible lightning illumination reaches `outerRadius * 2.5` so terrain and
   * ocean flash in sync from distant storm-viewing cameras (e.g. 42 km away).
   */
  sampleStormLightningBounce(worldPos: Cartesian3, timeSeconds = 0): number {
    let bounce = 0;
    for (let i = 0; i < this._storms.length; i++) {
      const s = this._storms[i];
      if (!s.show || s.intensity <= 0.001 || s.lightningRate <= 0.01) {
        continue;
      }
      const dx = worldPos.x - s.position.x;
      const dy = worldPos.y - s.position.y;
      const dz = worldPos.z - s.position.z;
      const outer = Math.max(s.radius, s.anvilSpread, 30000);
      const maxReach = outer * 2.5;
      const distSq = dx * dx + dy * dy + dz * dz;
      if (distSq > maxReach * maxReach) {
        continue;
      }
      const pulse = evaluateLightningPulse(
        timeSeconds,
        s.seed,
        s.lightningRate,
      );
      if (pulse <= 0.005) {
        continue;
      }
      const dist = Math.sqrt(distSq);
      const falloff = Math.exp(-dist / (outer * 1.15));
      bounce = Math.max(bounce, Math.min(1.0, pulse * falloff * s.intensity));
    }
    return bounce;
  }
  /**
   * Upserts storms from a GeoJSON FeatureCollection (e.g. NHC tropical cyclone
   * advisories, SPC storm reports, or Nexrad cell centroids) whose Point
   * features carry meteorological `properties` (`type`, `radius`, `coreRadius`,
   * `intensity`, `topAltitude`, `shearEast`, `shearNorth`, `lightningRate`).
   */
  fromGeoJsonFeed(
    geoJson: {
      readonly features?: ReadonlyArray<{
        readonly id?: string | number;
        readonly geometry?: {
          readonly type?: string;
          readonly coordinates?: ReadonlyArray<number>;
        };
        readonly properties?: Record<string, unknown>;
      }>;
    },
    clearExisting = false,
  ): CloudStorm[] {
    if (clearExisting) {
      this.clear();
    }
    const features = geoJson?.features;
    if (!Array.isArray(features)) {
      return [];
    }
    const added: CloudStorm[] = [];
    for (let i = 0; i < features.length; i++) {
      const f = features[i];
      if (
        f?.geometry?.type !== "Point" ||
        !Array.isArray(f.geometry.coordinates)
      ) {
        continue;
      }
      const [lon, lat] = f.geometry.coordinates;
      if (!Number.isFinite(lon) || !Number.isFinite(lat)) {
        continue;
      }
      const p = f.properties ?? {};
      const rawType =
        typeof p.type === "string" ? p.type.toUpperCase() : p.type;
      let stormType: CloudStormTypeValue = CloudStormType.SUPERCELL_CB;
      if (rawType === "HURRICANE" || rawType === CloudStormType.HURRICANE) {
        stormType = CloudStormType.HURRICANE;
      } else if (rawType === "TORNADO" || rawType === CloudStormType.TORNADO) {
        stormType = CloudStormType.TORNADO;
      } else if (
        rawType === "LENTICULAR" ||
        rawType === CloudStormType.LENTICULAR
      ) {
        stormType = CloudStormType.LENTICULAR;
      } else if (
        rawType === "PYROCUMULUS" ||
        rawType === CloudStormType.PYROCUMULUS
      ) {
        stormType = CloudStormType.PYROCUMULUS;
      } else if (
        rawType === "CONTRAIL" ||
        rawType === CloudStormType.CONTRAIL
      ) {
        stormType = CloudStormType.CONTRAIL;
      }
      added.push(
        this.add({
          id:
            typeof p.id === "string"
              ? p.id
              : f.id !== undefined
                ? String(f.id)
                : `geojson-storm-${i + 1}`,
          type: stormType,
          longitude: lon,
          latitude: lat,
          radius: typeof p.radius === "number" ? p.radius : undefined,
          coreRadius:
            typeof p.coreRadius === "number" ? p.coreRadius : undefined,
          baseAltitude:
            typeof p.baseAltitude === "number" ? p.baseAltitude : undefined,
          topAltitude:
            typeof p.topAltitude === "number" ? p.topAltitude : undefined,
          anvilAltitude:
            typeof p.anvilAltitude === "number" ? p.anvilAltitude : undefined,
          anvilSpread:
            typeof p.anvilSpread === "number" ? p.anvilSpread : undefined,
          intensity: typeof p.intensity === "number" ? p.intensity : undefined,
          shearEast: typeof p.shearEast === "number" ? p.shearEast : undefined,
          shearNorth:
            typeof p.shearNorth === "number" ? p.shearNorth : undefined,
          lightningRate:
            typeof p.lightningRate === "number" ? p.lightningRate : undefined,
          rainIntensity:
            typeof p.rainIntensity === "number" ? p.rainIntensity : undefined,
        }),
      );
    }
    return added;
  }

  /**
   * Creates a deterministic live-feed callback that interpolates storm track
   * waypoints (`timeSeconds`, `longitude`, `latitude`, optional `intensity`,
   * `radius`, `coreRadius`) as the Cesium clock advances.
   */
  static createLiveTrackFeed(
    tracks: ReadonlyArray<{
      readonly id: string;
      readonly type: CloudStormTypeValue;
      readonly baseOptions?: Partial<CloudStormOptions>;
      readonly waypoints: ReadonlyArray<{
        readonly timeSeconds: number;
        readonly longitude: number;
        readonly latitude: number;
        readonly intensity?: number;
        readonly radius?: number;
        readonly coreRadius?: number;
      }>;
    }>,
  ): CloudStormLiveFeed {
    return (timeSeconds: number, registry: CloudStormRegistry): void => {
      for (let ti = 0; ti < tracks.length; ti++) {
        const track = tracks[ti];
        const pts = track.waypoints;
        if (!pts || pts.length === 0) {
          continue;
        }
        let a = pts[0];
        let b = pts[pts.length - 1];
        let f = 0;
        if (timeSeconds <= a.timeSeconds) {
          b = a;
        } else if (timeSeconds >= b.timeSeconds) {
          a = b;
        } else {
          for (let j = 0; j < pts.length - 1; j++) {
            if (
              timeSeconds >= pts[j].timeSeconds &&
              timeSeconds <= pts[j + 1].timeSeconds
            ) {
              a = pts[j];
              b = pts[j + 1];
              const span = Math.max(b.timeSeconds - a.timeSeconds, 1e-6);
              f = (timeSeconds - a.timeSeconds) / span;
              break;
            }
          }
        }
        const lon = a.longitude + (b.longitude - a.longitude) * f;
        const lat = a.latitude + (b.latitude - a.latitude) * f;
        const lerpOpt = (va?: number, vb?: number): number | undefined => {
          if (va === undefined && vb === undefined) {
            return undefined;
          }
          const x = va ?? vb!;
          const y = vb ?? va!;
          return x + (y - x) * f;
        };
        registry.add({
          ...(track.baseOptions ?? {}),
          id: track.id,
          type: track.type,
          longitude: lon,
          latitude: lat,
          intensity:
            lerpOpt(a.intensity, b.intensity) ?? track.baseOptions?.intensity,
          radius: lerpOpt(a.radius, b.radius) ?? track.baseOptions?.radius,
          coreRadius:
            lerpOpt(a.coreRadius, b.coreRadius) ??
            track.baseOptions?.coreRadius,
        });
      }
    };
  }
}

/** Deterministic organic multi-stroke lightning pulse in [0..1]. */
export function evaluateLightningPulse(
  timeSeconds: number,
  seed: number,
  rate: number,
): number {
  if (rate <= 0.01) {
    return 0.0;
  }
  const period = Math.max(1.2, 5.5 - rate * 3.8);
  const t = timeSeconds + seed * 7.13;
  const cycle = Math.floor(t / period);
  const phase = (t - cycle * period) / period;
  const hash =
    Math.abs(Math.sin(cycle * 127.1 + seed * 311.7) * 43758.5453) % 1;
  if (hash > rate) {
    return 0.0;
  }
  // Double-return stroke flash envelope (sharp main bolt + brief restrike).
  const bolt1 = Math.exp(-Math.pow((phase - 0.06) / 0.022, 2));
  const bolt2 = 0.65 * Math.exp(-Math.pow((phase - 0.13) / 0.018, 2));
  return Math.min(1.0, Math.max(bolt1, bolt2));
}

export default CloudStormRegistry;
