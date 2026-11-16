import Cartesian3 from "../Core/Cartesian3.js";
import Cartographic from "../Core/Cartographic.js";
import Ellipsoid from "../Core/Ellipsoid.js";
import Matrix4 from "../Core/Matrix4.js";
import Transforms from "../Core/Transforms.js";

/** @internal */
export const MAX_OCEAN_VESSEL_EMITTERS = 16;

/**
 * Floats per emitter (`3 * vec4<f32>` = 48 B): `[posRTE.xyz, speedMps, heading.xyz, hullLengthM, intensity, beamMeters, phaseSeconds, 0]`.
 * @internal
 */
export const FLOATS_PER_OCEAN_VESSEL_EMITTER = 12;

/** @internal */
export const OCEAN_VESSEL_WAKE_BUFFER_FLOATS =
  MAX_OCEAN_VESSEL_EMITTERS * FLOATS_PER_OCEAN_VESSEL_EMITTER;

/** @internal */
export const OCEAN_VESSEL_WAKE_BUFFER_BYTES =
  OCEAN_VESSEL_WAKE_BUFFER_FLOATS * Float32Array.BYTES_PER_ELEMENT;

/** @internal */
export interface OceanVesselWakeEmitterInput {
  x?: number;
  y?: number;
  vx?: number;
  vy?: number;
  lengthMeters?: number;
  beamMeters?: number;
  intensity?: number;
  phaseSeconds?: number;
  longitudeRadians?: number;
  latitudeRadians?: number;
  positionWC?: { x: number; y: number; z: number };
}

/** @internal */
export interface OceanGlobeWaterWakeSource {
  vesselWakeEnabled?: boolean;
  vesselWakeIntensity?: number;
  vesselWakeEmitters?: ReadonlyArray<OceanVesselWakeEmitterInput>;
}

/** @internal */
export interface PackOceanVesselWakesOptions {
  globeWater?: OceanGlobeWaterWakeSource;
  anchor: Cartesian3;
  east: Cartesian3;
  north: Cartesian3;
  up: Cartesian3;
  seaLevelOffsetM?: number;
  cameraWC: Cartesian3;
  ellipsoid?: Ellipsoid;
  simulationSeconds?: number;
}

const scratchCartographic = new Cartographic();
const scratchWorldPosition = new Cartesian3();
const scratchEnuMatrix = new Matrix4();
const scratchLocalEast = new Cartesian3();
const scratchLocalNorth = new Cartesian3();

function computeWorldEnuBasis(
  worldPos: Cartesian3,
  ellipsoid: Ellipsoid,
): void {
  Transforms.eastNorthUpToFixedFrame(worldPos, ellipsoid, scratchEnuMatrix);
  Matrix4.multiplyByPointAsVector(
    scratchEnuMatrix,
    Cartesian3.UNIT_X,
    scratchLocalEast,
  );
  Matrix4.multiplyByPointAsVector(
    scratchEnuMatrix,
    Cartesian3.UNIT_Y,
    scratchLocalNorth,
  );
  Cartesian3.normalize(scratchLocalEast, scratchLocalEast);
  Cartesian3.normalize(scratchLocalNorth, scratchLocalNorth);
}

/** Allocates a zero-initialized `768`-byte (`192`-float) vessel wake buffer. @internal */
export function createOceanVesselWakeBuffer(): Float32Array {
  return new Float32Array(OCEAN_VESSEL_WAKE_BUFFER_FLOATS);
}

/**
 * Packs active vessel wake emitters from `GlobeWater` into camera-relative RTE
 * `Float32Array` slots after double-precision world-to-camera subtraction.
 *
 * @param {PackOceanVesselWakesOptions} options Frame and emitter inputs.
 * @param {Float32Array} [out] Destination `192`-float staging array.
 * @returns {number} Active emitter count written to `out` (`0..16`).
 * @internal
 */
export function packOceanVesselWakes(
  options: PackOceanVesselWakesOptions,
  out: Float32Array = createOceanVesselWakeBuffer(),
): number {
  out.fill(0.0);
  const globeWater = options.globeWater;
  if (
    !globeWater ||
    globeWater.vesselWakeEnabled !== true ||
    typeof globeWater.vesselWakeIntensity !== "number" ||
    !(globeWater.vesselWakeIntensity > 0.0) ||
    !Array.isArray(globeWater.vesselWakeEmitters) ||
    globeWater.vesselWakeEmitters.length === 0
  ) {
    return 0;
  }

  const globalIntensity = Math.min(2.0, globeWater.vesselWakeIntensity);
  const ellipsoid = options.ellipsoid ?? Ellipsoid.WGS84;
  const seaLevelOffsetM = Number.isFinite(options.seaLevelOffsetM)
    ? (options.seaLevelOffsetM as number)
    : 0.0;
  const phaseSeconds = Number.isFinite(options.simulationSeconds)
    ? (options.simulationSeconds as number)
    : 0.0;
  const { anchor, east, north, cameraWC } = options;

  let count = 0;
  const emitters = globeWater.vesselWakeEmitters;
  for (
    let i = 0;
    i < emitters.length && count < MAX_OCEAN_VESSEL_EMITTERS;
    i++
  ) {
    const em = emitters[i];
    if (!em) {
      continue;
    }

    let worldX: number;
    let worldY: number;
    let worldZ: number;
    let basisEast = east;
    let basisNorth = north;

    if (
      em.positionWC &&
      Number.isFinite(em.positionWC.x) &&
      Number.isFinite(em.positionWC.y) &&
      Number.isFinite(em.positionWC.z)
    ) {
      worldX = em.positionWC.x;
      worldY = em.positionWC.y;
      worldZ = em.positionWC.z;
      scratchWorldPosition.x = worldX;
      scratchWorldPosition.y = worldY;
      scratchWorldPosition.z = worldZ;
      computeWorldEnuBasis(scratchWorldPosition, ellipsoid);
      basisEast = scratchLocalEast;
      basisNorth = scratchLocalNorth;
    } else if (
      typeof em.longitudeRadians === "number" &&
      Number.isFinite(em.longitudeRadians) &&
      typeof em.latitudeRadians === "number" &&
      Number.isFinite(em.latitudeRadians)
    ) {
      scratchCartographic.longitude = em.longitudeRadians;
      scratchCartographic.latitude = em.latitudeRadians;
      scratchCartographic.height = seaLevelOffsetM;
      ellipsoid.cartographicToCartesian(
        scratchCartographic,
        scratchWorldPosition,
      );
      worldX = scratchWorldPosition.x;
      worldY = scratchWorldPosition.y;
      worldZ = scratchWorldPosition.z;
      computeWorldEnuBasis(scratchWorldPosition, ellipsoid);
      basisEast = scratchLocalEast;
      basisNorth = scratchLocalNorth;
    } else {
      const localEastM =
        typeof em.x === "number" && Number.isFinite(em.x) ? em.x : 0.0;
      const localNorthM =
        typeof em.y === "number" && Number.isFinite(em.y) ? em.y : 0.0;
      worldX = anchor.x + localEastM * east.x + localNorthM * north.x;
      worldY = anchor.y + localEastM * east.y + localNorthM * north.y;
      worldZ = anchor.z + localEastM * east.z + localNorthM * north.z;
    }

    const vx =
      typeof em.vx === "number" && Number.isFinite(em.vx) ? em.vx : 0.0;
    const vy =
      typeof em.vy === "number" && Number.isFinite(em.vy) ? em.vy : 0.0;
    const speedMps = Math.hypot(vx, vy);
    const invSpeed = speedMps > 1.0e-5 ? 1.0 / speedMps : 0.0;
    const dirE = speedMps > 1.0e-5 ? vx * invSpeed : 1.0;
    const dirN = speedMps > 1.0e-5 ? vy * invSpeed : 0.0;

    let headingX = dirE * basisEast.x + dirN * basisNorth.x;
    let headingY = dirE * basisEast.y + dirN * basisNorth.y;
    let headingZ = dirE * basisEast.z + dirN * basisNorth.z;
    const headingLen = Math.hypot(headingX, headingY, headingZ);
    if (headingLen > 1.0e-6) {
      headingX /= headingLen;
      headingY /= headingLen;
      headingZ /= headingLen;
    }

    const hullLengthM = Math.max(
      2.0,
      typeof em.lengthMeters === "number" && Number.isFinite(em.lengthMeters)
        ? em.lengthMeters
        : 28.0,
    );
    const beamMeters = Math.max(
      1.0,
      typeof em.beamMeters === "number" && Number.isFinite(em.beamMeters)
        ? em.beamMeters
        : hullLengthM * 0.22,
    );
    const emitterIntensity =
      typeof em.intensity === "number" && Number.isFinite(em.intensity)
        ? Math.max(0.0, em.intensity)
        : 1.0;
    const effectiveIntensity = globalIntensity * emitterIntensity;
    if (!(effectiveIntensity > 0.0)) {
      continue;
    }

    // Subtract cameraWC in IEEE-754 binary64 before Float32Array narrowed write.
    const rteX = worldX - cameraWC.x;
    const rteY = worldY - cameraWC.y;
    const rteZ = worldZ - cameraWC.z;

    const base = count * FLOATS_PER_OCEAN_VESSEL_EMITTER;
    out[base + 0] = rteX;
    out[base + 1] = rteY;
    out[base + 2] = rteZ;
    out[base + 3] = speedMps;
    out[base + 4] = headingX;
    out[base + 5] = headingY;
    out[base + 6] = headingZ;
    out[base + 7] = hullLengthM;
    out[base + 8] = effectiveIntensity;
    out[base + 9] = beamMeters;
    out[base + 10] =
      typeof em.phaseSeconds === "number" && Number.isFinite(em.phaseSeconds)
        ? em.phaseSeconds
        : phaseSeconds;
    out[base + 11] = 0.0;
    count++;
  }

  return count;
}
