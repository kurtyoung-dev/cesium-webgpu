import { Cartesian3, Cartographic, Ellipsoid } from "@cesium/core";
import SceneMode from "../../Scene/SceneMode.js";

const TICKS_PER_SECOND = 60;
const TICKS_PER_DAY = 86400 * TICKS_PER_SECOND;
const MAX_CATCHUP_TICKS = 30;
const TICK_PERIOD = 0x1000000;
const scratchCartesian = new Cartesian3();
const scratchCartographic = new Cartographic();

export interface WeatherFrameState {
  lastTick?: number;
  relativeSeconds: number;
  dated?: boolean;
  mode?: number;
  type?: string | number;
  intensity?: number;
  spawnRadius?: number;
  groundAltitude?: number;
  previousPosition?: { x: number; y: number; z: number };
}

/** Validates the Cartesian and supplied geographic position for simulation and drawing. */
export function weatherCameraPosition(
  frame: CesiumFrameState,
): CesiumCartesian3 | undefined {
  const camera = frame.camera;
  const p = camera?.positionWC;
  if (
    !p ||
    !Number.isFinite(p.x) ||
    !Number.isFinite(p.y) ||
    !Number.isFinite(p.z)
  ) {
    return undefined;
  }
  const geographic = camera.positionCartographic;
  const mode = frame.mode ?? SceneMode.SCENE3D;
  if (
    (mode === SceneMode.SCENE3D || mode === SceneMode.MORPHING) &&
    geographic &&
    (!Number.isFinite(geographic.longitude) ||
      !Number.isFinite(geographic.latitude) ||
      !Number.isFinite(geographic.height))
  ) {
    return undefined;
  }
  return p;
}

/**
 * Packs the camera-relative tangent frame and bounded fixed-step interval.
 * Returns true when the particle storage needs a compute update.
 * @private
 */
export function packWeatherFrame(
  state: WeatherFrameState,
  frame: CesiumFrameState,
  config: CesiumWeatherConfig,
  data: Float32Array,
): boolean {
  const camera = frame.camera;
  const position = weatherCameraPosition(frame);
  if (!position || !camera) {
    return false;
  }
  const { x, y, z } = position;
  let eastX = 0.0;
  let eastY = 1.0;
  let upX = 1.0;
  let upY = 0.0;
  let upZ = 0.0;
  let height = x;
  const mode = frame.mode ?? SceneMode.SCENE3D;
  if (mode === SceneMode.SCENE3D || mode === SceneMode.MORPHING) {
    const projection = frame.mapProjection as
      { ellipsoid?: Ellipsoid } | undefined;
    const cartographic =
      camera.positionCartographic ??
      (projection?.ellipsoid ?? Ellipsoid.default).cartesianToCartographic(
        Cartesian3.fromElements(x, y, z, scratchCartesian),
        scratchCartographic,
      );
    if (
      !cartographic ||
      !Number.isFinite(cartographic.height) ||
      !Number.isFinite(cartographic.longitude) ||
      !Number.isFinite(cartographic.latitude)
    ) {
      return false;
    }
    const slon = Math.sin(cartographic.longitude);
    const clon = Math.cos(cartographic.longitude);
    const clat = Math.cos(cartographic.latitude);
    eastX = -slon;
    eastY = clon;
    upX = clat * clon;
    upY = clat * slon;
    upZ = Math.sin(cartographic.latitude);
    height = cartographic.height;
  }

  // Tick boundaries belong to the scene clock. A tick can be drawn repeatedly,
  // and its random sequence stays the same when several ticks share a frame.
  const time = frame.time as
    { dayNumber?: number; secondsOfDay?: number } | undefined;
  const day = time?.dayNumber;
  const seconds = time?.secondsOfDay;
  const dated =
    typeof day === "number" &&
    Number.isSafeInteger(day) &&
    typeof seconds === "number" &&
    Number.isFinite(seconds);
  let tick: number;
  if (dated) {
    tick = day * TICKS_PER_DAY + Math.floor(seconds * TICKS_PER_SECOND + 1e-7);
  } else {
    if (state.dated !== false) {
      state.relativeSeconds = 0;
    } else if (Number.isFinite(frame.deltaTime)) {
      state.relativeSeconds += frame.deltaTime;
    }
    tick = Math.floor(state.relativeSeconds * TICKS_PER_SECOND + 1e-7);
  }
  const prev = state.previousPosition;
  const dx = prev ? x - prev.x : 0;
  const dy = prev ? y - prev.y : 0;
  const dz = prev ? z - prev.z : 0;
  const steps = tick - (state.lastTick ?? tick);
  const radius = config.spawnRadius ?? 500;
  const type = config.type ?? "rain";
  const intensity = Math.max(
    0,
    Math.min(1, (config.intensity ?? 0.5) * (config.densityScale ?? 1)),
  );
  const groundAltitude = Number.isFinite(config.groundAltitude)
    ? config.groundAltitude
    : 0;
  const emissionChanged = intensity > 0 !== (state.intensity ?? 0) > 0;
  const reset =
    state.type !== type ||
    state.spawnRadius !== radius ||
    emissionChanged ||
    (steps === 0 && state.intensity !== intensity) ||
    state.lastTick === undefined ||
    dated !== state.dated ||
    mode !== state.mode ||
    steps < 0 ||
    steps > MAX_CATCHUP_TICKS ||
    dx * dx + dy * dy + dz * dz > (4 * radius) ** 2;
  if (
    !reset &&
    steps === 0 &&
    dx === 0 &&
    dy === 0 &&
    dz === 0 &&
    state.groundAltitude === groundAltitude
  ) {
    return false;
  }
  state.lastTick = tick;
  state.dated = dated;
  state.mode = mode;
  state.type = type;
  state.intensity = intensity;
  state.spawnRadius = radius;
  state.groundAltitude = groundAltitude;
  const previous = (state.previousPosition ??= { x: 0, y: 0, z: 0 });
  previous.x = x;
  previous.y = y;
  previous.z = z;
  data[0] = reset ? 0 : dx;
  data[1] = reset ? 0 : dy;
  data[2] = reset ? 0 : dz;
  data[3] = steps > 0 && !reset ? 1 / TICKS_PER_SECOND : 0;
  const wind = config.windDirection;
  const east = wind && Number.isFinite(wind.x) ? wind.x : 1;
  const north = wind && Number.isFinite(wind.y) ? wind.y : 0;
  const vertical = wind && Number.isFinite(wind.z) ? wind.z : 0;
  const length = Math.hypot(east, north, vertical);
  const norm = Number.isFinite(length) && length > 0 ? 1 / length : 0;
  data[4] = (east * eastX - north * upZ * eastY + vertical * upX) * norm;
  data[5] = (east * eastY + north * upZ * eastX + vertical * upY) * norm;
  data[6] = (north * (upX * eastY - upY * eastX) + vertical * upZ) * norm;
  data[7] = config.windSpeed ?? 5.0;
  data[8] = -upX;
  data[9] = -upY;
  data[10] = -upZ;
  data[11] = 9.81;
  data[20] = groundAltitude - height;
  data[23] = ((tick % TICK_PERIOD) + TICK_PERIOD) % TICK_PERIOD;
  data[24] = eastX;
  data[25] = eastY;
  data[26] = 0;
  data[27] = reset ? -1 : steps;
  return true;
}
