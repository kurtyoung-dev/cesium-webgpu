/**
 * Backend-agnostic 9-biome photorealism visual presets for Oklab-calibrated
 * atmosphere, clouds, water/ocean, local tone shaping, and 32^3 Oklab color
 * grading — keeping core shaders neutral while giving every canonical Wave 12
 * biome plus `09-golden-hour-3dtiles-photogrammetry` production polish.
 *
 * Pure backend-agnostic preset values: all settings write through standard
 * standard Scene / PostProcessStage / AtmosphericConditions facades.
 *
 * @module BiomeVisualPresets
 */

export interface BiomeVisualPreset {
  readonly id: string;
  readonly label: string;
  readonly tonemapMode: number;
  readonly exposure: number;
  readonly gradeLut: {
    readonly enabled: boolean;
    readonly intensity: number;
    readonly contrast: number;
    readonly saturation: number;
    readonly warmth: number;
    readonly tint: number;
  };
  readonly localTone: {
    readonly enabled: boolean;
    readonly contrast: number;
    readonly detail: number;
    readonly shadowLift: number;
    readonly highlightProtect: number;
  };
  readonly atmosphere: {
    readonly airyRainbowStrength: number;
    readonly skyGlowIntensity: number;
    readonly fogDensity: number;
    readonly cloudCoverage: number;
  };
}

export const BIOME_VISUAL_PRESETS: readonly BiomeVisualPreset[] = Object.freeze(
  [
    Object.freeze({
      id: "open-ocean-beaufort7",
      label: "Open Ocean Beaufort 7",
      tonemapMode: 4,
      exposure: 1.04,
      gradeLut: Object.freeze({
        enabled: true,
        intensity: 0.35,
        contrast: 1.06,
        saturation: 1.08,
        warmth: -0.04,
        tint: -0.01,
      }),
      localTone: Object.freeze({
        enabled: true,
        contrast: 0.22,
        detail: 0.3,
        shadowLift: 0.08,
        highlightProtect: 0.28,
      }),
      atmosphere: Object.freeze({
        airyRainbowStrength: 0.0,
        skyGlowIntensity: 0.0,
        fogDensity: 0.00016,
        cloudCoverage: 0.42,
      }),
    }),
    Object.freeze({
      id: "coastal-harbor-edt-swell",
      label: "Coastal Harbor EDT Swell",
      tonemapMode: 4,
      exposure: 1.02,
      gradeLut: Object.freeze({
        enabled: true,
        intensity: 0.38,
        contrast: 1.05,
        saturation: 1.06,
        warmth: 0.06,
        tint: 0.0,
      }),
      localTone: Object.freeze({
        enabled: true,
        contrast: 0.24,
        detail: 0.34,
        shadowLift: 0.1,
        highlightProtect: 0.25,
      }),
      atmosphere: Object.freeze({
        airyRainbowStrength: 0.0,
        skyGlowIntensity: 0.0,
        fogDensity: 0.0002,
        cloudCoverage: 0.35,
      }),
    }),
    Object.freeze({
      id: "alpine-snow-valley-fog",
      label: "Alpine Snow Valley Fog",
      tonemapMode: 4,
      exposure: 0.98,
      gradeLut: Object.freeze({
        enabled: true,
        intensity: 0.32,
        contrast: 1.04,
        saturation: 1.02,
        warmth: -0.06,
        tint: 0.01,
      }),
      localTone: Object.freeze({
        enabled: true,
        contrast: 0.2,
        detail: 0.36,
        shadowLift: 0.12,
        highlightProtect: 0.42,
      }),
      atmosphere: Object.freeze({
        airyRainbowStrength: 0.0,
        skyGlowIntensity: 0.0,
        fogDensity: 0.00062,
        cloudCoverage: 0.58,
      }),
    }),
    Object.freeze({
      id: "arid-desert-dust-mirage",
      label: "Arid Desert Dust Mirage",
      tonemapMode: 4,
      exposure: 1.0,
      gradeLut: Object.freeze({
        enabled: true,
        intensity: 0.4,
        contrast: 1.08,
        saturation: 1.05,
        warmth: 0.11,
        tint: 0.02,
      }),
      localTone: Object.freeze({
        enabled: true,
        contrast: 0.26,
        detail: 0.32,
        shadowLift: 0.09,
        highlightProtect: 0.34,
      }),
      atmosphere: Object.freeze({
        airyRainbowStrength: 0.0,
        skyGlowIntensity: 0.0,
        fogDensity: 0.00042,
        cloudCoverage: 0.12,
      }),
    }),
    Object.freeze({
      id: "tropical-cumulonimbus-rainbow",
      label: "Tropical Cumulonimbus Rainbow",
      tonemapMode: 4,
      exposure: 1.03,
      gradeLut: Object.freeze({
        enabled: true,
        intensity: 0.36,
        contrast: 1.07,
        saturation: 1.12,
        warmth: 0.04,
        tint: -0.01,
      }),
      localTone: Object.freeze({
        enabled: true,
        contrast: 0.25,
        detail: 0.35,
        shadowLift: 0.11,
        highlightProtect: 0.3,
      }),
      atmosphere: Object.freeze({
        airyRainbowStrength: 0.88,
        skyGlowIntensity: 0.0,
        fogDensity: 0.0003,
        cloudCoverage: 0.72,
      }),
    }),
    Object.freeze({
      id: "urban-wet-asphalt-night",
      label: "Urban Wet Asphalt Night",
      tonemapMode: 4,
      exposure: 1.12,
      gradeLut: Object.freeze({
        enabled: true,
        intensity: 0.42,
        contrast: 1.1,
        saturation: 1.07,
        warmth: -0.08,
        tint: 0.02,
      }),
      localTone: Object.freeze({
        enabled: true,
        contrast: 0.32,
        detail: 0.42,
        shadowLift: 0.18,
        highlightProtect: 0.38,
      }),
      atmosphere: Object.freeze({
        airyRainbowStrength: 0.0,
        skyGlowIntensity: 0.85,
        fogDensity: 0.00026,
        cloudCoverage: 0.3,
      }),
    }),
    Object.freeze({
      id: "high-altitude-flight-deck",
      label: "High Altitude Flight Deck",
      tonemapMode: 4,
      exposure: 1.0,
      gradeLut: Object.freeze({
        enabled: true,
        intensity: 0.3,
        contrast: 1.05,
        saturation: 1.04,
        warmth: -0.05,
        tint: 0.0,
      }),
      localTone: Object.freeze({
        enabled: true,
        contrast: 0.18,
        detail: 0.28,
        shadowLift: 0.07,
        highlightProtect: 0.4,
      }),
      atmosphere: Object.freeze({
        airyRainbowStrength: 0.0,
        skyGlowIntensity: 0.0,
        fogDensity: 0.00005,
        cloudCoverage: 0.48,
      }),
    }),
    Object.freeze({
      id: "polar-twilight-ice-ocean",
      label: "Polar Twilight Ice Ocean",
      tonemapMode: 4,
      exposure: 1.06,
      gradeLut: Object.freeze({
        enabled: true,
        intensity: 0.34,
        contrast: 1.04,
        saturation: 1.03,
        warmth: -0.09,
        tint: 0.03,
      }),
      localTone: Object.freeze({
        enabled: true,
        contrast: 0.21,
        detail: 0.3,
        shadowLift: 0.14,
        highlightProtect: 0.35,
      }),
      atmosphere: Object.freeze({
        airyRainbowStrength: 0.0,
        skyGlowIntensity: 0.2,
        fogDensity: 0.00034,
        cloudCoverage: 0.52,
      }),
    }),
    Object.freeze({
      id: "09-golden-hour-3dtiles-photogrammetry",
      label: "Golden Hour 3D Tiles Photogrammetry",
      tonemapMode: 4,
      exposure: 1.05,
      gradeLut: Object.freeze({
        enabled: true,
        intensity: 0.44,
        contrast: 1.09,
        saturation: 1.09,
        warmth: 0.14,
        tint: 0.015,
      }),
      localTone: Object.freeze({
        enabled: true,
        contrast: 0.28,
        detail: 0.4,
        shadowLift: 0.15,
        highlightProtect: 0.36,
      }),
      atmosphere: Object.freeze({
        airyRainbowStrength: 0.0,
        skyGlowIntensity: 0.12,
        fogDensity: 0.00018,
        cloudCoverage: 0.28,
      }),
    }),
  ],
);

export function listBiomeVisualPresetIds(): string[] {
  return BIOME_VISUAL_PRESETS.map((p) => p.id);
}

export function getBiomeVisualPreset(id: string): BiomeVisualPreset | null {
  for (let i = 0; i < BIOME_VISUAL_PRESETS.length; i++) {
    if (BIOME_VISUAL_PRESETS[i].id === id) {
      return BIOME_VISUAL_PRESETS[i];
    }
  }
  return null;
}

export interface BiomeVisualPresetSceneTarget {
  postProcessStages?: {
    tonemapMode?: number;
    exposure?: number;
  };
  realismPostProcess?: {
    gradeLut?: Record<string, unknown>;
    localTone?: Record<string, unknown>;
    airyRainbow?: Record<string, unknown>;
    skyGlow?: Record<string, unknown>;
  };
  atmosphericConditions?: {
    volumetricFog?: { density?: number };
    clouds?: { coverage?: number };
  };
}

/**
 * Applies a Wave 15 photorealism preset onto a Cesium `Scene`-like object
 * through backend-agnostic `realismPostProcess`, `postProcessStages`, and
 * `atmosphericConditions` facades.
 */
export function applyBiomeVisualPreset(
  scene: BiomeVisualPresetSceneTarget | null | undefined,
  presetOrId: string | BiomeVisualPreset,
): BiomeVisualPreset | null {
  const preset =
    typeof presetOrId === "string"
      ? getBiomeVisualPreset(presetOrId)
      : presetOrId;
  if (!scene || !preset) {
    return null;
  }
  if (scene.postProcessStages) {
    scene.postProcessStages.tonemapMode = preset.tonemapMode;
    scene.postProcessStages.exposure = preset.exposure;
  }
  const rp = (scene.realismPostProcess = scene.realismPostProcess || {});
  rp.gradeLut = { ...(rp.gradeLut || {}), ...preset.gradeLut };
  rp.localTone = { ...(rp.localTone || {}), ...preset.localTone };
  rp.airyRainbow = {
    ...(rp.airyRainbow || {}),
    enabled: preset.atmosphere.airyRainbowStrength > 1e-5,
    intensity: preset.atmosphere.airyRainbowStrength,
  };
  rp.skyGlow = {
    ...(rp.skyGlow || {}),
    enabled: preset.atmosphere.skyGlowIntensity > 1e-5,
    intensity: preset.atmosphere.skyGlowIntensity,
  };
  const ac = scene.atmosphericConditions;
  if (ac) {
    if (ac.volumetricFog) {
      ac.volumetricFog.density = preset.atmosphere.fogDensity;
    }
    if (ac.clouds) {
      ac.clouds.coverage = preset.atmosphere.cloudCoverage;
    }
  }
  return preset;
}

export default {
  BIOME_VISUAL_PRESETS,
  listBiomeVisualPresetIds,
  getBiomeVisualPreset,
  applyBiomeVisualPreset,
};
