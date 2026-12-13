import { oneTimeWarning } from "@cesium/core";
/**
 * Unified cross-subsystem quality preset table (`"low" | "medium" | "high" | "ultra" | "custom"`).
 *
 * Defaults strictly to `"custom"`, leaving every existing scene and benchmark
 * completely unchanged unless an application opts in via `Viewer` or
 * `scene.qualityPreset`. Zero `Renderer/WebGPU` imports.
 *
 * @module Scene/QualityPreset
 */

export type QualityPreset = "low" | "medium" | "high" | "ultra" | "custom";

export const QUALITY_PRESETS: readonly QualityPreset[] = Object.freeze([
  "low",
  "medium",
  "high",
  "ultra",
  "custom",
] as const);

export interface QualityPresetProfile {
  readonly preset: Exclude<QualityPreset, "custom">;
  readonly maximumScreenSpaceError: number;
  readonly fxaa: boolean;
  readonly msaaSamples: number;
  readonly taaEnabled: boolean;
  readonly useReverseZ: boolean;
  readonly volumetricFogQuality: "low" | "medium" | "high" | "ultra";
  readonly cloudVolumetricQuality: "low" | "medium" | "high";
}

export const QUALITY_PRESET_TABLE: Record<
  Exclude<QualityPreset, "custom">,
  QualityPresetProfile
> = Object.freeze({
  low: Object.freeze({
    preset: "low",
    maximumScreenSpaceError: 3.0,
    fxaa: false,
    msaaSamples: 1,
    taaEnabled: false,
    useReverseZ: false,
    volumetricFogQuality: "low",
    cloudVolumetricQuality: "low",
  }),
  medium: Object.freeze({
    preset: "medium",
    maximumScreenSpaceError: 2.0,
    fxaa: true,
    msaaSamples: 1,
    taaEnabled: false,
    useReverseZ: false,
    volumetricFogQuality: "medium",
    cloudVolumetricQuality: "medium",
  }),
  high: Object.freeze({
    preset: "high",
    maximumScreenSpaceError: 1.5,
    fxaa: true,
    msaaSamples: 4,
    taaEnabled: true,
    useReverseZ: true,
    volumetricFogQuality: "high",
    cloudVolumetricQuality: "high",
  }),
  ultra: Object.freeze({
    preset: "ultra",
    maximumScreenSpaceError: 1.0,
    fxaa: true,
    msaaSamples: 4,
    taaEnabled: true,
    useReverseZ: true,
    volumetricFogQuality: "ultra",
    cloudVolumetricQuality: "high",
  }),
});

/**
 * Returns `true` if `value` is a recognized {@link QualityPreset}.
 */
export function isValidQualityPreset(value: unknown): value is QualityPreset {
  return (
    value === "low" ||
    value === "medium" ||
    value === "high" ||
    value === "ultra" ||
    value === "custom"
  );
}

/**
 * Resolves construction-time `contextOptions.useReverseZ` from a preset when not
 * explicitly overridden by the caller. Returns `undefined` for `"custom"` or unset.
 */
export function resolveViewerReverseZForPreset(
  preset: unknown,
  explicitUseReverseZ?: boolean,
): boolean | undefined {
  if (typeof explicitUseReverseZ === "boolean") {
    return explicitUseReverseZ;
  }
  if (!isValidQualityPreset(preset) || preset === "custom") {
    return undefined;
  }
  return QUALITY_PRESET_TABLE[preset].useReverseZ;
}

export interface QualityPresetSceneLike {
  context?: { reverseZ?: boolean };
  msaaSamples?: number;
  postProcessStages?: {
    fxaa?: { enabled?: boolean };
  };
  globe?: {
    maximumScreenSpaceError?: number;
    defaultCloudCollection?: {
      volumetric?: { cloudVolumetricQuality?: string };
    };
  };
  atmosphericConditions?: {
    volumetricFog?: { quality?: string };
  };
  _taaEnabled?: boolean;
}

/**
 * Applies a unified quality preset onto `scene`. Selecting `"custom"` is a strict
 * no-op so existing explicit settings remain intact. Escalating to `"high"` or
 * `"ultra"` at runtime on a Forward-Z device emits a one-time warning.
 */
export function applySceneQualityPreset(
  scene: QualityPresetSceneLike,
  preset: QualityPreset | string | undefined,
): QualityPresetProfile | null {
  if (!scene || !preset || preset === "custom") {
    return null;
  }
  if (!isValidQualityPreset(preset)) {
    throw new RangeError(`Unsupported QualityPreset "${String(preset)}"`);
  }
  const resolvedPreset = preset as Exclude<QualityPreset, "custom">;
  const profile = QUALITY_PRESET_TABLE[resolvedPreset];
  if (
    profile.useReverseZ &&
    scene.context &&
    scene.context.reverseZ === false
  ) {
    oneTimeWarning(
      "scene-quality-preset-forward-z",
      `Scene.qualityPreset escalated to "${preset}" on a Forward-Z context; pass qualityPreset or contextOptions.useReverseZ: true at Viewer construction for Reverse-Z depth precision.`,
    );
  }
  if (scene.globe) {
    scene.globe.maximumScreenSpaceError = profile.maximumScreenSpaceError;
    if (scene.globe.defaultCloudCollection?.volumetric) {
      scene.globe.defaultCloudCollection.volumetric.cloudVolumetricQuality =
        profile.cloudVolumetricQuality;
    }
  }
  if (scene.postProcessStages?.fxaa) {
    scene.postProcessStages.fxaa.enabled = profile.fxaa;
  }
  if (typeof scene.msaaSamples === "number" || "msaaSamples" in scene) {
    scene.msaaSamples = profile.msaaSamples;
  }
  if (scene.atmosphericConditions?.volumetricFog) {
    scene.atmosphericConditions.volumetricFog.quality =
      profile.volumetricFogQuality;
  }
  scene._taaEnabled = profile.taaEnabled;
  return profile;
}
