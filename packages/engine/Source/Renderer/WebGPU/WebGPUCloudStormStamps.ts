/// <reference types="@webgpu/types" />
/**
 * CPU -> GPU packer for Nubis3 ENU Hero Storm & Vortex Stamps.
 *
 * Packs up to 32 active storms from {@link CloudStormRegistry} into the
 * 4,112-byte `@group(1) @binding(4)` storage buffer owned by
 * {@link WebGPUCloudToroidalClipmap}, computing camera-relative RTE anchors
 * and pole-safe ENU tangent frames in CPU f64 so even narrow 60 m tornadoes
 * render without floating-point jitter anywhere on WGS84.
 *
 * @private
 */
import {
  CloudStormType,
  evaluateLightningPulse,
  type CloudStorm,
  type CloudStormRegistry,
} from "../../Scene/CloudStormRegistry.js";
import {
  CLOUD_MAX_STORM_STAMPS,
  CLOUD_STORM_STAMP_BUFFER_BYTES,
  CLOUD_STORM_STAMP_FLOATS,
  type WebGPUCloudToroidalClipmap,
} from "./WebGPUCloudToroidalClipmap.js";

const packedBytes = new ArrayBuffer(CLOUD_STORM_STAMP_BUFFER_BYTES);
const packedU32 = new Uint32Array(packedBytes);
const packedF32 = new Float32Array(packedBytes);

export interface PackedStormStampsSummary {
  readonly activeCount: number;
  readonly hasTornado: boolean;
  readonly maxStormTopM: number;
  readonly minStormBaseM: number;
}

const EMPTY_SUMMARY: PackedStormStampsSummary = Object.freeze({
  activeCount: 0,
  hasTornado: false,
  maxStormTopM: 0,
  minStormBaseM: 1e9,
});

function computeStormEnu(
  x: number,
  y: number,
  z: number,
): {
  ex: number;
  ey: number;
  ez: number;
  nx: number;
  ny: number;
  nz: number;
  ux: number;
  uy: number;
  uz: number;
} {
  const len = Math.hypot(x, y, z);
  if (!(len > 1.0)) {
    return { ex: 1, ey: 0, ez: 0, nx: 0, ny: 0, nz: 1, ux: 0, uy: 1, uz: 0 };
  }
  const ux = x / len;
  const uy = y / len;
  const uz = z / len;
  const hLen = Math.hypot(ux, uy);
  const ex = hLen > 1e-6 ? -uy / hLen : 1.0;
  const ey = hLen > 1e-6 ? ux / hLen : 0.0;
  const ez = 0.0;
  const nx = -uz * ey;
  const ny = uz * ex;
  const nz = ux * ey - uy * ex;
  return { ex, ey, ez, nx, ny, nz, ux, uy, uz };
}

/**
 * Packs active storms into `clipmap.stormBuffer` via `stageFrameBufferWrite`
 * (coalesced into the frame staging ring) and returns shell expansion bounds.
 */
export function packAndUploadCloudStormStamps(
  context: CesiumGraphicsContext,
  clipmap: WebGPUCloudToroidalClipmap,
  registry: CloudStormRegistry | undefined,
  cameraX: number,
  cameraY: number,
  cameraZ: number,
  timeSeconds: number,
): PackedStormStampsSummary {
  if (!registry) {
    clipmap.setActiveStormCount(0);
    return EMPTY_SUMMARY;
  }

  registry.tickLiveFeed(timeSeconds);
  const storms = registry.values;
  if (storms.length === 0) {
    if (packedU32[0] !== 0) {
      packedU32[0] = 0;
      packedU32[1] = 0;
      uploadStormBytes(context, clipmap, 16);
    }
    clipmap.setActiveStormCount(0);
    return EMPTY_SUMMARY;
  }

  // Filter visible storms and sort closest-first when exceeding 32 slots.
  const candidates: Array<{ storm: CloudStorm; distSq: number }> = [];
  for (let i = 0; i < storms.length; i++) {
    const s = storms[i];
    if (!s.show || s.type === CloudStormType.NONE || s.intensity <= 0.001) {
      continue;
    }
    const dx = s.position.x - cameraX;
    const dy = s.position.y - cameraY;
    const dz = s.position.z - cameraZ;
    const distSq = dx * dx + dy * dy + dz * dz;
    candidates.push({ storm: s, distSq });
  }
  if (candidates.length > CLOUD_MAX_STORM_STAMPS) {
    candidates.sort((a, b) => a.distSq - b.distSq);
    candidates.length = CLOUD_MAX_STORM_STAMPS;
  }

  const count = candidates.length;
  let hasTornado = false;
  let maxStormTopM = 0;
  let minStormBaseM = 1e9;

  for (let i = 0; i < count; i++) {
    const s = candidates[i].storm;
    const baseF = 4 + i * CLOUD_STORM_STAMP_FLOATS; // 16-byte header = 4 floats
    const relX = s.position.x - cameraX;
    const relY = s.position.y - cameraY;
    const relZ = s.position.z - cameraZ;
    const enu = computeStormEnu(s.position.x, s.position.y, s.position.z);
    const outerRadius = Math.max(s.radius, s.anvilSpread, s.coreRadius * 2.0);
    const flash = evaluateLightningPulse(timeSeconds, s.seed, s.lightningRate);
    // Shift flash anchor across different storm cells per lightning strike cycle.
    const strikeCycle = Math.floor(
      (timeSeconds + s.seed * 7.13) /
        Math.max(1.2, 5.5 - s.lightningRate * 3.8),
    );
    const strikeAngle = (strikeCycle * 2.39996 + s.seed) % (Math.PI * 2);
    const strikeR =
      s.coreRadius * (0.25 + 0.55 * ((Math.sin(strikeCycle * 17.3) + 1) * 0.5));
    const flashEast = Math.cos(strikeAngle) * strikeR + s.shearEast * 0.28;
    const flashNorth = Math.sin(strikeAngle) * strikeR + s.shearNorth * 0.28;
    const hemiSign = s.latitude >= 0 ? 1.0 : -1.0;

    // vec4 0: centerRelAndRadius
    packedF32[baseF + 0] = relX;
    packedF32[baseF + 1] = relY;
    packedF32[baseF + 2] = relZ;
    packedF32[baseF + 3] = outerRadius;
    // vec4 1: eastAndType
    packedF32[baseF + 4] = enu.ex;
    packedF32[baseF + 5] = enu.ey;
    packedF32[baseF + 6] = enu.ez;
    packedF32[baseF + 7] = s.type;
    // vec4 2: northAndIntensity
    packedF32[baseF + 8] = enu.nx;
    packedF32[baseF + 9] = enu.ny;
    packedF32[baseF + 10] = enu.nz;
    packedF32[baseF + 11] = s.intensity;
    // vec4 3: upAndTime
    packedF32[baseF + 12] = enu.ux;
    packedF32[baseF + 13] = enu.uy;
    packedF32[baseF + 14] = enu.uz;
    packedF32[baseF + 15] = timeSeconds;
    // vec4 4: altitudes
    packedF32[baseF + 16] = s.baseAltitude;
    packedF32[baseF + 17] = s.topAltitude;
    packedF32[baseF + 18] = s.anvilAltitude;
    packedF32[baseF + 19] = s.coreRadius;
    // vec4 5: shearAndWind
    packedF32[baseF + 20] = s.shearEast;
    packedF32[baseF + 21] = s.shearNorth;
    packedF32[baseF + 22] = s.spinSpeed * hemiSign;
    packedF32[baseF + 23] = s.anvilSpread;
    // vec4 6: lightningAndFeatures
    packedF32[baseF + 24] = flash;
    packedF32[baseF + 25] = flashEast;
    packedF32[baseF + 26] = flashNorth;
    packedF32[baseF + 27] = s.rainIntensity;
    // vec4 7: extra
    packedF32[baseF + 28] = s.tiltFactor;
    packedF32[baseF + 29] = s.seed;
    packedF32[baseF + 30] = s.mammatusStrength;
    packedF32[baseF + 31] = s.opacity;

    if (s.type === CloudStormType.TORNADO) {
      hasTornado = true;
    } else {
      if (s.topAltitude > maxStormTopM) {
        maxStormTopM = s.topAltitude;
      }
      if (s.baseAltitude < minStormBaseM) {
        minStormBaseM = s.baseAltitude;
      }
    }
  }

  packedU32[0] = count;
  packedU32[1] = hasTornado ? 1 : 0;
  packedU32[2] = 0;
  packedU32[3] = 0;

  const byteLen = 16 + count * CLOUD_STORM_STAMP_FLOATS * 4;
  uploadStormBytes(context, clipmap, byteLen);
  clipmap.setActiveStormCount(count);

  return {
    activeCount: count,
    hasTornado,
    maxStormTopM,
    minStormBaseM: minStormBaseM < 1e8 ? minStormBaseM : 0,
  };
}

function uploadStormBytes(
  context: CesiumGraphicsContext,
  clipmap: WebGPUCloudToroidalClipmap,
  byteLen: number,
): void {
  const stageCtx = context as CesiumGraphicsContext & {
    stageFrameBufferWrite?: (
      dst: GPUBuffer,
      dstOffset: number,
      data: ArrayBufferLike | ArrayBufferView,
      dataOffset?: number,
      size?: number,
    ) => boolean;
  };
  if (
    typeof stageCtx.stageFrameBufferWrite !== "function" ||
    !stageCtx.stageFrameBufferWrite(
      clipmap.stormBuffer,
      0,
      packedBytes,
      0,
      byteLen,
    )
  ) {
    clipmap.device.queue.writeBuffer(
      clipmap.stormBuffer,
      0,
      packedBytes,
      0,
      byteLen,
    );
  }
}
