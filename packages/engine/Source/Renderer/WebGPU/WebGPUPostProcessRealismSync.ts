/// <reference types="@webgpu/types" />
/**
 * Reads opt-in realism post-process settings from Scene (plus coupled precipitation
 * state) into allocation-free snapshots without altering `WebGPUPostProcessCache`
 * defaults.
 *
 * @module WebGPUPostProcessRealismSync
 */

export interface RealismStageSnapshot {
  localToneEnabled: boolean;
  localToneContrast: number;
  localToneDetail: number;
  localToneShadowLift: number;
  localToneHighlightProtect: number;
  gradeLutEnabled: boolean;
  gradeLutIntensity: number;
  gradeLutContrast: number;
  gradeLutSaturation: number;
  gradeLutWarmth: number;
  gradeLutTint: number;
  airyRainbowEnabled: boolean;
  airyRainbowIntensity: number;
  airyRainbowDropletMm: number;
  lensRainEnabled: boolean;
  lensRainIntensity: number;
  lensRainDefocus: number;
  skyGlowEnabled: boolean;
  skyGlowIntensity: number;
  surfaceTracksEnabled: boolean;
  surfaceTrackStrength: number;
}

export function createDefaultRealismSnapshot(): RealismStageSnapshot {
  return {
    localToneEnabled: false,
    localToneContrast: 0.55,
    localToneDetail: 0.35,
    localToneShadowLift: 0.35,
    localToneHighlightProtect: 0.35,
    gradeLutEnabled: false,
    gradeLutIntensity: 0.0,
    gradeLutContrast: 1.08,
    gradeLutSaturation: 1.06,
    gradeLutWarmth: 0.0,
    gradeLutTint: 0.0,
    airyRainbowEnabled: false,
    airyRainbowIntensity: 0.0,
    airyRainbowDropletMm: 0.65,
    lensRainEnabled: false,
    lensRainIntensity: 0.0,
    lensRainDefocus: 1.0,
    skyGlowEnabled: false,
    skyGlowIntensity: 0.0,
    surfaceTracksEnabled: false,
    surfaceTrackStrength: 0.0,
  };
}

export function readRealismSnapshotFromScene(
  scene: unknown,
  out: RealismStageSnapshot,
): boolean {
  const s = scene as
    | {
        realismPostProcess?: Record<string, unknown>;
        atmosphericConditions?: {
          weather?: Record<string, unknown>;
          effects?: {
            optics?: Record<string, unknown>;
            precipitation?: Record<string, unknown>;
          };
        };
        _frameState?: {
          coupledWeatherState?: {
            active?: boolean;
            precipitationIntensity?: number;
            precipitationType?: number;
          };
          nightCityLights?: {
            enabled?: boolean;
            contributorCount?: number;
            surfaceEmission?: {
              streetBloomIntensity?: number;
            };
          };
        };
      }
    | null
    | undefined;
  const cfg = s?.realismPostProcess;
  const lt =
    (cfg?.localTone as Record<string, unknown> | undefined) ?? undefined;
  const gl =
    (cfg?.gradeLut as Record<string, unknown> | undefined) ?? undefined;
  const rb =
    (cfg?.airyRainbow as Record<string, unknown> | undefined) ?? undefined;
  const lr =
    (cfg?.lensRain as Record<string, unknown> | undefined) ?? undefined;
  const sg = (cfg?.skyGlow as Record<string, unknown> | undefined) ?? undefined;
  const st =
    (cfg?.surfaceTracks as Record<string, unknown> | undefined) ?? undefined;

  const coupled = s?._frameState?.coupledWeatherState;
  const rainRate =
    coupled?.active === true && (coupled.precipitationType ?? 0) === 0
      ? Number(coupled.precipitationIntensity ?? 0)
      : 0;
  const opticsRainbow = Number(
    s?.atmosphericConditions?.effects?.optics?.rainbow ?? 0,
  );

  out.localToneEnabled = Boolean(lt?.enabled === true);
  out.localToneContrast = typeof lt?.contrast === "number" ? lt.contrast : 0.55;
  out.localToneDetail = typeof lt?.detail === "number" ? lt.detail : 0.35;
  out.localToneShadowLift =
    typeof lt?.shadowLift === "number" ? lt.shadowLift : 0.35;
  out.localToneHighlightProtect =
    typeof lt?.highlightProtect === "number" ? lt.highlightProtect : 0.35;

  out.gradeLutEnabled = Boolean(gl?.enabled === true);
  out.gradeLutIntensity =
    typeof gl?.intensity === "number"
      ? gl.intensity
      : out.gradeLutEnabled
        ? 1.0
        : 0.0;
  out.gradeLutContrast = typeof gl?.contrast === "number" ? gl.contrast : 1.08;
  out.gradeLutSaturation =
    typeof gl?.saturation === "number" ? gl.saturation : 1.06;
  out.gradeLutWarmth = typeof gl?.warmth === "number" ? gl.warmth : 0.0;
  out.gradeLutTint = typeof gl?.tint === "number" ? gl.tint : 0.0;

  out.airyRainbowEnabled =
    Boolean(rb?.enabled === true) || opticsRainbow > 1.0e-3;
  out.airyRainbowIntensity =
    typeof rb?.intensity === "number"
      ? rb.intensity
      : Math.max(opticsRainbow, out.airyRainbowEnabled ? 0.65 : 0.0);
  out.airyRainbowDropletMm =
    typeof rb?.dropletRadiusMm === "number" ? rb.dropletRadiusMm : 0.65;

  const lensCfgEnabled = Boolean(lr?.enabled === true);
  const autoRainLens = Boolean(
    lr?.autoFromPrecipitation === true && rainRate > 0.1,
  );
  out.lensRainEnabled = lensCfgEnabled || autoRainLens;
  out.lensRainIntensity =
    typeof lr?.intensity === "number"
      ? lr.intensity
      : autoRainLens
        ? rainRate
        : out.lensRainEnabled
          ? 0.85
          : 0.0;
  out.lensRainDefocus = typeof lr?.defocus === "number" ? lr.defocus : 1.0;

  const viirs = s?._frameState?.nightCityLights;
  const viirsActive = Boolean(
    viirs?.enabled === true &&
    (viirs.contributorCount ?? 0) > 0 &&
    sg?.enabled !== false,
  );
  out.skyGlowEnabled = Boolean(sg?.enabled === true) || viirsActive;
  out.skyGlowIntensity =
    typeof sg?.intensity === "number"
      ? sg.intensity
      : viirsActive
        ? Math.max(
            0.85,
            Math.min(
              2.0,
              Number(viirs?.surfaceEmission?.streetBloomIntensity ?? 1.25),
            ),
          )
        : out.skyGlowEnabled
          ? 1.0
          : 0.0;

  const stampArr =
    (st?.stamps as unknown[] | undefined) ??
    (s as { surfaceTrackStamps?: unknown[] } | null)?.surfaceTrackStamps;
  out.surfaceTracksEnabled =
    Boolean(st?.enabled === true) ||
    Boolean(Array.isArray(stampArr) && stampArr.length > 0);
  out.surfaceTrackStrength =
    typeof st?.strength === "number"
      ? st.strength
      : out.surfaceTracksEnabled
        ? 1.0
        : 0.0;

  return (
    out.localToneEnabled ||
    out.gradeLutEnabled ||
    out.airyRainbowEnabled ||
    out.lensRainEnabled ||
    out.skyGlowEnabled ||
    out.surfaceTracksEnabled
  );
}
