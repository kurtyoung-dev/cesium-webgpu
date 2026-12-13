/**
 * Four-stage mesh level-of-detail chain and octahedral impostor parameterization
 * shared across both WebGPU compute/indirect draws and WebGL2 CPU fallbacks.
 *
 * @module Scene/Model/ModelLodChain
 */

export type ModelLodStageName =
  | "full-mesh"
  | "simplified-mesh"
  | "octahedral-impostor"
  | "terrain-detail-albedo";

export interface ModelLodDescriptor {
  readonly stageIndex: 0 | 1 | 2 | 3;
  readonly name: ModelLodStageName;
  readonly minScreenPixels: number;
  readonly maxDistanceMeters: number;
  readonly castsCsmShadow: boolean;
  readonly isImpostor: boolean;
}

export interface ModelLodSelectionResult {
  readonly stageIndex: 0 | 1 | 2 | 3;
  readonly stage: ModelLodDescriptor;
  readonly blendWeight: number;
  readonly castsCsmShadow: boolean;
}

/**
 * Default four-stage vegetation and props LOD hierarchy spanning close foliage
 * (`<= 350 m`), simplified mid-range geometry (`<= 1.5 km`), octahedral
 * billboard impostors (`1.5-15 km`), and far terrain detail albedo.
 */
export const DEFAULT_VEGETATION_LOD_CHAIN: readonly ModelLodDescriptor[] =
  Object.freeze([
    {
      stageIndex: 0,
      name: "full-mesh",
      minScreenPixels: 36.0,
      maxDistanceMeters: 350.0,
      castsCsmShadow: true,
      isImpostor: false,
    },
    {
      stageIndex: 1,
      name: "simplified-mesh",
      minScreenPixels: 14.0,
      maxDistanceMeters: 1500.0,
      castsCsmShadow: true,
      isImpostor: false,
    },
    {
      stageIndex: 2,
      name: "octahedral-impostor",
      minScreenPixels: 2.5,
      maxDistanceMeters: 15000.0,
      castsCsmShadow: false,
      isImpostor: true,
    },
    {
      stageIndex: 3,
      name: "terrain-detail-albedo",
      minScreenPixels: 0.0,
      maxDistanceMeters: 1e9,
      castsCsmShadow: false,
      isImpostor: true,
    },
  ]);

function clamp(value: number, lo: number, hi: number): number {
  return value < lo ? lo : value > hi ? hi : value;
}

/**
 * Selects the active LOD stage using screen-space pixel size and metric distance
 * with optional hysteresis so silhouettes never pop rapidly near boundaries.
 */
export function selectModelLodStage(
  screenSizePixels: number,
  distanceMeters: number,
  previousStageIndex?: number,
  hysteresisFraction = 0.12,
  chain: readonly ModelLodDescriptor[] = DEFAULT_VEGETATION_LOD_CHAIN,
): ModelLodSelectionResult {
  const px = Number.isFinite(screenSizePixels)
    ? Math.max(0.0, screenSizePixels)
    : 0.0;
  const dist = Number.isFinite(distanceMeters)
    ? Math.max(0.0, distanceMeters)
    : 1e9;
  const hyst = clamp(hysteresisFraction, 0.0, 0.45);

  let selected = chain[chain.length - 1];
  for (let i = 0; i < chain.length - 1; i++) {
    const desc = chain[i];
    const stayBonus = previousStageIndex === desc.stageIndex ? 1.0 - hyst : 1.0;
    const distScale = previousStageIndex === desc.stageIndex ? 1.0 + hyst : 1.0;
    if (
      px >= desc.minScreenPixels * stayBonus &&
      dist <= desc.maxDistanceMeters * distScale
    ) {
      selected = desc;
      break;
    }
  }

  const nextThreshold = Math.max(1.0, selected.minScreenPixels);
  const blendWeight = clamp(
    (px - nextThreshold * 0.5) / nextThreshold,
    0.0,
    1.0,
  );
  return {
    stageIndex: selected.stageIndex,
    stage: selected,
    blendWeight,
    castsCsmShadow: selected.castsCsmShadow,
  };
}

/**
 * Encodes a 3D view direction `(dirX, dirY, dirZ)` in local ENU coordinates into
 * `[0, 1]^2` octahedral impostor atlas coordinates (Cigolle et al. 2014).
 */
export function encodeOctahedralImpostorUv(
  dirX: number,
  dirY: number,
  dirZ: number,
): [number, number] {
  const len = Math.hypot(dirX, dirY, dirZ) || 1.0;
  const nx = dirX / len;
  const ny = dirY / len;
  const nz = dirZ / len;
  const invL1 = 1.0 / (Math.abs(nx) + Math.abs(ny) + Math.abs(nz) + 1e-12);
  let ox = nx * invL1;
  let oy = ny * invL1;
  if (nz < 0.0) {
    const signX = ox >= 0.0 ? 1.0 : -1.0;
    const signY = oy >= 0.0 ? 1.0 : -1.0;
    const wrappedX = (1.0 - Math.abs(oy)) * signX;
    const wrappedY = (1.0 - Math.abs(ox)) * signY;
    ox = wrappedX;
    oy = wrappedY;
  }
  return [clamp(ox * 0.5 + 0.5, 0.0, 1.0), clamp(oy * 0.5 + 0.5, 0.0, 1.0)];
}

/**
 * Decodes `[0, 1]^2` octahedral impostor atlas coordinates back into a normalized
 * local ENU unit vector.
 */
export function decodeOctahedralImpostorUv(
  u: number,
  v: number,
): [number, number, number] {
  const ox = clamp(u, 0.0, 1.0) * 2.0 - 1.0;
  const oy = clamp(v, 0.0, 1.0) * 2.0 - 1.0;
  const oz = 1.0 - Math.abs(ox) - Math.abs(oy);
  let rx = ox;
  let ry = oy;
  if (oz < 0.0) {
    const signX = rx >= 0.0 ? 1.0 : -1.0;
    const signY = ry >= 0.0 ? 1.0 : -1.0;
    rx = (1.0 - Math.abs(oy)) * signX;
    ry = (1.0 - Math.abs(ox)) * signY;
  }
  const len = Math.hypot(rx, ry, oz) || 1.0;
  return [rx / len, ry / len, oz / len];
}
