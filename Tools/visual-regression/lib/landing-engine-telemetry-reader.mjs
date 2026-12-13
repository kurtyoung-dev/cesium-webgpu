// landing-engine-telemetry-reader.mjs — Opt-in engine telemetry reader for --readers engine-telemetry.
//
// @purpose Opt-in page reader (engine-telemetry) for probe-landing-cells.mjs: reads CesiumDebug.pipelineWarmupStats(), CesiumDebug.vramBudgetReport(), CesiumDebug.cacheStats(), and CesiumDebug.postProcess()?.frameGraph from the live page without fabricating unavailable seams.
// @status ACTIVE

export const ENGINE_TELEMETRY_READER = "engine-telemetry";

function notAvailable(seam) {
  return { available: false, reason: `NOT AVAILABLE: ${seam}` };
}

function cloneJson(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

function readSection(raw, key, seam) {
  const entry = raw && typeof raw === "object" ? raw[key] : undefined;
  if (!entry || typeof entry !== "object") {
    return notAvailable(seam);
  }
  if (entry.error !== undefined) {
    return notAvailable(`${entry.seam ?? seam} (threw: ${entry.error})`);
  }
  if (entry.available === false) {
    return notAvailable(entry.seam ?? seam);
  }
  if (entry.data === undefined || entry.data === null) {
    return notAvailable(entry.seam ?? seam);
  }
  return { available: true, ...cloneJson(entry.data) };
}

/**
 * PAGE SIDE. Reads engine telemetry exposed on `globalThis.CesiumDebug`.
 * Self-contained for `page.evaluate`; never invents missing fields.
 */
export function pageReadEngineTelemetry() {
  const dbg = /** @type {any} */ (globalThis).CesiumDebug;
  if (!dbg || typeof dbg !== "object") {
    return { seam: "globalThis.CesiumDebug" };
  }
  const safeCall = (fnName, fn) => {
    if (typeof fn !== "function") {
      return { available: false, seam: `CesiumDebug.${fnName}` };
    }
    try {
      const result = fn.call(dbg);
      if (
        result === null ||
        result === undefined ||
        typeof result !== "object"
      ) {
        return { available: false, seam: `CesiumDebug.${fnName}()` };
      }
      return {
        available: true,
        data: JSON.parse(JSON.stringify(result)),
      };
    } catch (error) {
      return {
        available: false,
        seam: `CesiumDebug.${fnName}()`,
        error: String(error && error.message ? error.message : error),
      };
    }
  };

  let frameGraphResult;
  if (typeof dbg.postProcess !== "function") {
    frameGraphResult = {
      available: false,
      seam: "CesiumDebug.postProcess",
    };
  } else {
    try {
      const pp = dbg.postProcess();
      const fg = pp && typeof pp === "object" ? pp.frameGraph : undefined;
      if (fg && typeof fg === "object") {
        frameGraphResult = {
          available: true,
          data: JSON.parse(JSON.stringify(fg)),
        };
      } else {
        frameGraphResult = {
          available: false,
          seam: "CesiumDebug.postProcess().frameGraph",
        };
      }
    } catch (error) {
      frameGraphResult = {
        available: false,
        seam: "CesiumDebug.postProcess().frameGraph",
        error: String(error && error.message ? error.message : error),
      };
    }
  }

  return {
    block: {
      pipelineWarmupStats: safeCall(
        "pipelineWarmupStats",
        dbg.pipelineWarmupStats,
      ),
      vramBudgetReport: safeCall("vramBudgetReport", dbg.vramBudgetReport),
      cacheStats: safeCall("cacheStats", dbg.cacheStats),
      frameGraph: frameGraphResult,
    },
  };
}

/**
 * Node-side normalizer turning raw `pageReadEngineTelemetry` output into a
 * structured record where missing subsystems become `NOT AVAILABLE: <seam>`.
 *
 * @param {object|null|undefined} raw
 * @returns {object}
 */
export function buildEngineTelemetryRecord(raw) {
  if (!raw || typeof raw !== "object") {
    return notAvailable("pageReadEngineTelemetry returned nothing");
  }
  if (!raw.block || typeof raw.block !== "object") {
    const seam = raw.error
      ? `${raw.seam} (threw: ${raw.error})`
      : (raw.seam ?? "globalThis.CesiumDebug");
    return notAvailable(seam);
  }
  return {
    available: true,
    pipelineWarmupStats: readSection(
      raw.block,
      "pipelineWarmupStats",
      "CesiumDebug.pipelineWarmupStats()",
    ),
    vramBudgetReport: readSection(
      raw.block,
      "vramBudgetReport",
      "CesiumDebug.vramBudgetReport()",
    ),
    cacheStats: readSection(
      raw.block,
      "cacheStats",
      "CesiumDebug.cacheStats()",
    ),
    frameGraph: readSection(
      raw.block,
      "frameGraph",
      "CesiumDebug.postProcess().frameGraph",
    ),
  };
}
