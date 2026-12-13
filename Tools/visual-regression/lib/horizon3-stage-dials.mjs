// horizon3-stage-dials.mjs — Horizon 3 Pillar 6 atmosphere, HDR post-process fusion, and Pillar 1 SWE/CDLOD dials.
//
// @purpose Extension dial piece for lib/landing-stage-extensions.mjs: Node-side domain checks (`HORIZON3_STAGE_DIALS`, `horizon3DialViolations`) and self-contained page applier (`pageApplyHorizon3Dials`) with deterministic read-back for Pillar 6 atmosphere, HDR fusion, and Pillar 1 water SWE/CDLOD dials.
// @status ACTIVE

export const TONEMAPPER_NAMES = Object.freeze([
  "REINHARD",
  "MODIFIED_REINHARD",
  "FILMIC",
  "ACES",
  "PBR_NEUTRAL",
  "AGX",
]);

export const HORIZON3_STAGE_DIALS = Object.freeze([
  "skyAtmosphereImprovedMiePhase",
  "skyAtmosphereLutExtendedScattering",
  "skyAtmosphereLutFollowsAtmosphereCoefficients",
  "skyAtmosphereRayleighDepolarization",
  "skyAtmosphereRayMarchJitterStrength",
  "skyAtmosphereAerosolNoiseStrength",
  "skyAtmosphereTwilightAirglowStrength",
  "skyAtmosphereGroundAlbedo",
  "skyAtmosphereAerialPerspectiveEnabled",
  "skyAtmosphereAerialPerspectiveFroxel",
  "skyAtmosphereAerialPerspectiveStrength",
  "sceneFxaaEnabled",
  "sceneToneMapping",
  "sceneColorGradingEnabled",
  "scenePostProcessFusionEnabled",
  "waterShallowWaterEnabled",
  "waterCdlodEnabled",
  "waterGpuIndirectCull",
]);

const BOOLEAN_DIALS = new Set([
  "skyAtmosphereImprovedMiePhase",
  "skyAtmosphereLutExtendedScattering",
  "skyAtmosphereLutFollowsAtmosphereCoefficients",
  "skyAtmosphereAerialPerspectiveEnabled",
  "skyAtmosphereAerialPerspectiveFroxel",
  "sceneFxaaEnabled",
  "sceneColorGradingEnabled",
  "scenePostProcessFusionEnabled",
  "waterShallowWaterEnabled",
  "waterCdlodEnabled",
  "waterGpuIndirectCull",
]);

const UNIT_INTERVAL_DIALS = new Set([
  "skyAtmosphereRayleighDepolarization",
  "skyAtmosphereGroundAlbedo",
]);

const NON_NEGATIVE_DIALS = new Set([
  "skyAtmosphereRayMarchJitterStrength",
  "skyAtmosphereAerosolNoiseStrength",
  "skyAtmosphereTwilightAirglowStrength",
  "skyAtmosphereAerialPerspectiveStrength",
]);

const isFiniteNumber = (v) => typeof v === "number" && Number.isFinite(v);

/**
 * Pure domain validator for {@link HORIZON3_STAGE_DIALS}. Refuses bad dial values in Node
 * before a browser is launched.
 *
 * @param {Record<string, unknown>|null|undefined} dials
 * @returns {string[]}
 */
export function horizon3DialViolations(dials) {
  if (dials === null || dials === undefined) {
    return [];
  }
  const violations = [];
  for (const [key, value] of Object.entries(dials)) {
    if (value === undefined) {
      continue;
    }
    if (BOOLEAN_DIALS.has(key)) {
      if (typeof value !== "boolean") {
        violations.push(`${key}=${JSON.stringify(value)} (expected boolean)`);
      }
    } else if (UNIT_INTERVAL_DIALS.has(key)) {
      if (!isFiniteNumber(value) || value < 0 || value > 1) {
        violations.push(
          `${key}=${JSON.stringify(value)} (expected finite number in [0, 1])`,
        );
      }
    } else if (NON_NEGATIVE_DIALS.has(key)) {
      if (!isFiniteNumber(value) || value < 0) {
        violations.push(
          `${key}=${JSON.stringify(value)} (expected finite number >= 0)`,
        );
      }
    } else if (key === "sceneToneMapping") {
      if (typeof value !== "string" || !TONEMAPPER_NAMES.includes(value)) {
        violations.push(
          `${key}=${JSON.stringify(value)} (expected one of ${TONEMAPPER_NAMES.join(", ")})`,
        );
      }
    }
  }
  return violations;
}

/**
 * PAGE SIDE. Applies requested {@link HORIZON3_STAGE_DIALS} onto `globalThis.viewer.scene`
 * and reads every dial back as `{ requested, observed, applied, reason? }`. Self-contained.
 *
 * @param {{dials: Record<string, unknown>, moduleUrl?: string}} payload
 * @returns {Promise<{dials: Record<string, {requested: unknown, observed: unknown, applied: boolean, reason?: string}>, notApplied: string[]}>}
 */
export async function pageApplyHorizon3Dials(payload) {
  const requested = (payload && payload.dials) || {};
  const viewer = globalThis.viewer;
  const scene = viewer ? viewer.scene : undefined;
  const out = {};
  const messageOf = (error) =>
    String(error && error.message ? error.message : error);
  const note = (key, want, observed, applied, reason) => {
    out[key] = { requested: want, observed, applied };
    if (reason !== undefined) {
      out[key].reason = reason;
    }
  };
  const has = (target, property) =>
    target !== null &&
    target !== undefined &&
    typeof target === "object" &&
    property in target;
  const numClose = (a, b) =>
    typeof a === "number" && typeof b === "number" && Math.abs(a - b) <= 1e-6;
  const assignProp = (key, target, property, value, allowExpando = false) => {
    if (!target || typeof target !== "object") {
      note(key, value, undefined, false, `${property} owner is missing`);
      return;
    }
    if (!allowExpando && !(property in target)) {
      note(key, value, undefined, false, `${property} is not a property here`);
      return;
    }
    try {
      target[property] = value;
    } catch (error) {
      note(
        key,
        value,
        undefined,
        false,
        `assignment threw: ${messageOf(error)}`,
      );
      return;
    }
    const observed = target[property];
    const ok =
      typeof value === "number"
        ? numClose(observed, value)
        : Object.is(observed, value);
    note(
      key,
      value,
      observed,
      ok,
      ok ? undefined : `${property} reads back ${String(observed)}`,
    );
  };

  const skyAtmo = has(scene, "skyAtmosphere") ? scene.skyAtmosphere : undefined;
  const ocean =
    has(scene, "globe") &&
    has(scene.globe, "water") &&
    has(scene.globe.water, "ocean")
      ? scene.globe.water.ocean
      : undefined;

  if (requested.skyAtmosphereImprovedMiePhase !== undefined) {
    assignProp(
      "skyAtmosphereImprovedMiePhase",
      skyAtmo,
      "improvedMiePhase",
      requested.skyAtmosphereImprovedMiePhase,
    );
  }
  if (requested.skyAtmosphereLutExtendedScattering !== undefined) {
    assignProp(
      "skyAtmosphereLutExtendedScattering",
      skyAtmo,
      "lutExtendedScattering",
      requested.skyAtmosphereLutExtendedScattering,
    );
  }
  if (requested.skyAtmosphereLutFollowsAtmosphereCoefficients !== undefined) {
    assignProp(
      "skyAtmosphereLutFollowsAtmosphereCoefficients",
      skyAtmo,
      "lutFollowsAtmosphereCoefficients",
      requested.skyAtmosphereLutFollowsAtmosphereCoefficients,
    );
  }
  if (requested.skyAtmosphereRayleighDepolarization !== undefined) {
    assignProp(
      "skyAtmosphereRayleighDepolarization",
      skyAtmo,
      "rayleighDepolarization",
      requested.skyAtmosphereRayleighDepolarization,
    );
  }
  if (requested.skyAtmosphereRayMarchJitterStrength !== undefined) {
    assignProp(
      "skyAtmosphereRayMarchJitterStrength",
      skyAtmo,
      "rayMarchJitterStrength",
      requested.skyAtmosphereRayMarchJitterStrength,
    );
  }
  if (requested.skyAtmosphereAerosolNoiseStrength !== undefined) {
    assignProp(
      "skyAtmosphereAerosolNoiseStrength",
      skyAtmo,
      "aerosolNoiseStrength",
      requested.skyAtmosphereAerosolNoiseStrength,
    );
  }
  if (requested.skyAtmosphereTwilightAirglowStrength !== undefined) {
    assignProp(
      "skyAtmosphereTwilightAirglowStrength",
      skyAtmo,
      "airglowIntensity",
      requested.skyAtmosphereTwilightAirglowStrength,
    );
  }
  if (requested.skyAtmosphereGroundAlbedo !== undefined) {
    assignProp(
      "skyAtmosphereGroundAlbedo",
      skyAtmo,
      "groundAlbedo",
      requested.skyAtmosphereGroundAlbedo,
    );
  }
  if (requested.skyAtmosphereAerialPerspectiveEnabled !== undefined) {
    assignProp(
      "skyAtmosphereAerialPerspectiveEnabled",
      scene,
      "aerialPerspective",
      requested.skyAtmosphereAerialPerspectiveEnabled,
    );
  }
  if (requested.skyAtmosphereAerialPerspectiveFroxel !== undefined) {
    assignProp(
      "skyAtmosphereAerialPerspectiveFroxel",
      scene,
      "aerialPerspectiveFroxel",
      requested.skyAtmosphereAerialPerspectiveFroxel,
    );
  }
  if (requested.skyAtmosphereAerialPerspectiveStrength !== undefined) {
    const val = requested.skyAtmosphereAerialPerspectiveStrength;
    if (!scene || typeof scene !== "object") {
      note(
        "skyAtmosphereAerialPerspectiveStrength",
        val,
        undefined,
        false,
        "scene is missing",
      );
    } else {
      const prev =
        scene.aerialPerspectiveConfig &&
        typeof scene.aerialPerspectiveConfig === "object"
          ? scene.aerialPerspectiveConfig
          : {};
      scene.aerialPerspectiveConfig = { ...prev, intensity: val };
      const observed = scene.aerialPerspectiveConfig.intensity;
      const ok = numClose(observed, val);
      note(
        "skyAtmosphereAerialPerspectiveStrength",
        val,
        observed,
        ok,
        ok
          ? undefined
          : `aerialPerspectiveConfig.intensity reads back ${String(observed)}`,
      );
    }
  }
  if (requested.sceneFxaaEnabled !== undefined) {
    const fxaa =
      has(scene, "postProcessStages") && has(scene.postProcessStages, "fxaa")
        ? scene.postProcessStages.fxaa
        : undefined;
    assignProp("sceneFxaaEnabled", fxaa, "enabled", requested.sceneFxaaEnabled);
  }
  if (requested.sceneToneMapping !== undefined) {
    const stages = has(scene, "postProcessStages")
      ? scene.postProcessStages
      : undefined;
    let cesiumMod = globalThis.Cesium;
    if (!cesiumMod && payload?.moduleUrl) {
      try {
        cesiumMod = await import(payload.moduleUrl);
      } catch {
        cesiumMod = undefined;
      }
    }
    const val = requested.sceneToneMapping;
    const mapped =
      cesiumMod?.Tonemapper && val in cesiumMod.Tonemapper
        ? cesiumMod.Tonemapper[val]
        : val;
    assignProp("sceneToneMapping", stages, "tonemapper", mapped);
  }
  if (requested.sceneColorGradingEnabled !== undefined) {
    assignProp(
      "sceneColorGradingEnabled",
      scene,
      "colorGradingEnabled",
      requested.sceneColorGradingEnabled,
      true,
    );
  }
  if (requested.scenePostProcessFusionEnabled !== undefined) {
    assignProp(
      "scenePostProcessFusionEnabled",
      scene,
      "useHDRCanvasOutput",
      requested.scenePostProcessFusionEnabled,
    );
  }
  if (requested.waterShallowWaterEnabled !== undefined) {
    assignProp(
      "waterShallowWaterEnabled",
      ocean,
      "coastalSweEnabled",
      requested.waterShallowWaterEnabled,
    );
  }
  if (requested.waterCdlodEnabled !== undefined) {
    assignProp(
      "waterCdlodEnabled",
      ocean,
      "wholeEarthCdlod",
      requested.waterCdlodEnabled,
    );
  }
  if (requested.waterGpuIndirectCull !== undefined) {
    assignProp(
      "waterGpuIndirectCull",
      ocean,
      "gpuIndirectCull",
      requested.waterGpuIndirectCull,
    );
  }

  const notApplied = Object.entries(out)
    .filter(([, entry]) => entry.applied !== true)
    .map(([key]) => key);
  return { dials: out, notApplied };
}
