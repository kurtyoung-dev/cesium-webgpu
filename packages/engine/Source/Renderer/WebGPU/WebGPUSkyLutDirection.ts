import { Cartesian3 } from "@cesium/core";

export const MAX_COLD_START_SKY_RETRIES = 16;

interface SkyDirectionCache {
  lastSunDirection?: Cartesian3;
  lastLutDispatchMs?: number;
  lutReady?: boolean;
}

/** A paced sky can still refresh immediately at the twilight horizon. */
export function isSolarBakePaced(
  cache: SkyDirectionCache,
  nowMs: number,
): boolean {
  return (
    cache.lutReady === true &&
    typeof cache.lastLutDispatchMs === "number" &&
    nowMs - cache.lastLutDispatchMs < 100.0
  );
}

/** Check the angular threshold without advancing the direction during a hold. */
export function solarDirectionChanged(
  cache: SkyDirectionCache,
  sun: Cartesian3,
  paced: boolean,
  pacingEnabled: boolean,
): boolean {
  const last = cache.lastSunDirection;
  if (last === undefined || last === null) {
    cache.lastSunDirection = Cartesian3.clone(sun, new Cartesian3());
    return true;
  }
  if (paced) {
    return false;
  }
  const dot = last.x * sun.x + last.y * sun.y + last.z * sun.z;
  if (dot < (pacingEnabled ? 0.9995 : 0.9999)) {
    Cartesian3.clone(sun, last);
    return true;
  }
  return false;
}

/** Consume the current view's solar request after checking its sky inputs. */
export function consumeSolarBakeRequest(
  manager: {
    invalidateAtmosphereLUT(): void;
    shouldRecomputeAtmosphereLUT(): boolean;
  },
  needsLegacyScattering: boolean,
  multipleScatterWritten: boolean | undefined,
  retryState?: { multipleScatterRetries?: number },
): boolean {
  // A legacy view can finish its sky view before the separate scattering
  // pipeline compiles. Retry only its missing first write while requested,
  // bounded so a permanently failing shader cannot storm at 60 Hz.
  // The integrated sky computes that light in its own pass.
  if (needsLegacyScattering && multipleScatterWritten === false) {
    const attempts = retryState?.multipleScatterRetries ?? 0;
    if (attempts < MAX_COLD_START_SKY_RETRIES) {
      if (retryState) {
        retryState.multipleScatterRetries = attempts + 1;
      }
      manager.invalidateAtmosphereLUT();
    }
  }
  return manager.shouldRecomputeAtmosphereLUT();
}
