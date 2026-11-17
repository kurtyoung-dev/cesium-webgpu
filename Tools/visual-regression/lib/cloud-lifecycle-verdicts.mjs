/**
 * The verdicts of the cloud lifecycle cells, read from their page records.
 * @purpose Verdict piece for the landing cells of lib/landing-cloud-lifecycle-cells.mjs, spread into landingVerdicts: per page of a cell with a `cloudLifecycle` step, the teardown's verdicts (steps ran, no validation error, no console error, cloud resource rows back to their count before the clouds while the device is still held), the cold page's (recorder attached before the clouds, a first cloud frame with its count and milliseconds, no frame drawn without resident baked noise, settled frame equal to the peer cell's) and the spatial proxy's (clouds drawn, no validation error, the spatial path built with the dial on (its bridge, unit and consumer pipelines created, not a draw), and with it off no spatial pipeline, resource, proxy shader module or bridge and an equal frame); a page the stage did not apply reads every one of its verdicts NOT RUN; the peer frame comparison reads PNGs (Node), everything else is pure.
 * @status ACTIVE
 *
 * NOTHING VACUOUS PASSES. A teardown with no cloud resource ever live, a cold
 * page on which no frame drew clouds, a recorder that attached after the
 * clouds were on, or a peer page that is not in the run reads FAIL or NOT RUN,
 * naming why, never PASS.
 *
 * @module Tools/visual-regression/lib/cloud-lifecycle-verdicts
 */

import {
  CLOUD_LIFECYCLE_STEPS,
  SPATIAL_PROXY_DIALS,
} from "./landing-cloud-lifecycle-cells.mjs";
import { LANDING_CELLS } from "./landing-cell-table.mjs";
import { pixelDiff } from "./metrics/landing-pixel-band.mjs";
import {
  cloudResourceRows,
  spatialProxyRows,
} from "./cloud-lifecycle-steps.mjs";

/** The verdict names each step yields, in order (the spec's class table). */
export const CLOUD_LIFECYCLE_VERDICTS = Object.freeze({
  [CLOUD_LIFECYCLE_STEPS.TEARDOWN]: Object.freeze([
    "cloud-teardown-steps",
    "cloud-teardown-no-validation-error",
    "cloud-teardown-no-console-error",
    "cloud-teardown-counts-restored",
  ]),
  [CLOUD_LIFECYCLE_STEPS.COLD_START]: Object.freeze([
    "cloud-cold-recorder",
    "cloud-cold-first-frame",
    "cloud-cold-no-unbaked-frame",
    "cloud-cold-settled-equals-peer",
    "cloud-cold-no-validation-error",
  ]),
  spatialOn: Object.freeze([
    "spatial-clouds-drawn",
    "spatial-no-validation-error",
    "spatial-path-built",
  ]),
  spatialOff: Object.freeze([
    "spatial-clouds-drawn",
    "spatial-no-validation-error",
    "spatial-off-no-spatial-path",
    "spatial-off-equals-peer",
  ]),
});

const pageId = (record) =>
  `${record.cell}:${record.renderer}:${record.page}:run${record.run}`;

const notRun = (id, name, reason) => ({
  id: `${id}:${name}`,
  pass: false,
  notRun: true,
  reason,
});

const judged = (id, name, pass, detail = {}) => ({
  id: `${id}:${name}`,
  pass: pass === true,
  ...detail,
});

/** The validation-error verdict every step carries. */
function gateVerdict(id, name, record) {
  const count = record.gate?.errorCount;
  if (!Number.isInteger(count)) {
    return notRun(id, name, "the page record carries no error gate reading");
  }
  return judged(id, name, count === 0 && !record.gate.deviceLost, {
    errorCount: count,
    deviceLost: record.gate.deviceLost ?? null,
    ...(count > 0 ? { first: (record.gate.errors ?? []).slice(0, 3) } : {}),
  });
}

/** Whether a variant page of a spatial cell switches a spatial dial on. */
export function spatialPageOn(cell, page) {
  const experimental = cell?.variants?.[page]?.experimental ?? {};
  return SPATIAL_PROXY_DIALS.some((dial) => experimental[dial] === true);
}

/**
 * This page's frame against the same run's frame of the cell's
 * `settledPeer`, within the peer's own run-to-run band (0 changed pixels when
 * the run does not repeat).
 *
 * @param {object} record The page record.
 * @param {object[]} records Every page record of the run.
 * @param {string} peerCell
 * @param {Function} diff `pixelDiff`'s signature.
 * @returns {{measured: boolean, reason?: string, changedPx?: number,
 *   band?: object|null, within?: boolean}}
 */
export function peerFrameComparison(record, records, peerCell, diff) {
  const peers = records.filter(
    (page) =>
      page.cell === peerCell &&
      page.renderer === record.renderer &&
      page.page === "scene",
  );
  const peer = peers.find((page) => page.run === record.run);
  if (!peer) {
    return {
      measured: false,
      reason: `${peerCell} on ${record.renderer} run ${record.run} is not in this run (add it to --cells)`,
    };
  }
  if (peer.notRun || !peer.capture) {
    return {
      measured: false,
      reason: `${peerCell} has no capture (${peer.notRun ?? "no capture"})`,
    };
  }
  if (!record.capture) {
    return { measured: false, reason: "this page has no capture" };
  }
  const result = diff(peer.capture, record.capture);
  if (result?.measured !== true) {
    return {
      measured: false,
      reason: `the diff was not measured: ${result?.reason ?? "no answer"}`,
    };
  }
  const first = peers.find((page) => page.run === 0) ?? peers[0];
  let band = null;
  for (const other of peers) {
    if (other === first || other.notRun || !other.capture || !first?.capture) {
      continue;
    }
    const spread = diff(first.capture, other.capture);
    if (
      spread?.measured === true &&
      (band === null || spread.changedPx > band.changedPx)
    ) {
      band = { runs: [first.run, other.run], changedPx: spread.changedPx };
    }
  }
  const limit = band === null ? 0 : band.changedPx;
  return {
    measured: true,
    changedPx: result.changedPx,
    mismatchPct: result.mismatchPct,
    band,
    within: result.changedPx <= limit,
  };
}

function peerVerdict(id, name, record, records, cell, diff) {
  const comparison = peerFrameComparison(
    record,
    records,
    cell.settledPeer,
    diff,
  );
  if (!comparison.measured) {
    return notRun(id, name, comparison.reason);
  }
  return judged(id, name, comparison.within, {
    peer: cell.settledPeer,
    changedPx: comparison.changedPx,
    band: comparison.band,
  });
}

function teardownVerdicts(id, record) {
  const life = record.cloudLifecycle;
  const steps = life?.teardown;
  if (!steps) {
    return CLOUD_LIFECYCLE_VERDICTS[CLOUD_LIFECYCLE_STEPS.TEARDOWN].map(
      (name) => notRun(id, name, "the page record carries no teardown record"),
    );
  }
  const out = [];
  const stepFaults = [];
  if (steps.off?.switchedOff !== true || steps.off?.threw) {
    stepFaults.push(
      `the cloud collection did not switch off (${steps.off?.threw ?? `read back ${JSON.stringify(steps.off?.readBack)}`})`,
    );
  }
  if (steps.destroy?.destroyed !== true || steps.destroy?.threw) {
    stepFaults.push(
      `viewer.destroy ${steps.destroy?.threw ? `threw: ${steps.destroy.threw}` : "did not leave the viewer destroyed"}`,
    );
  }
  out.push(
    judged(id, "cloud-teardown-steps", stepFaults.length === 0, {
      ...(stepFaults.length ? { reason: stepFaults.join("; ") } : {}),
      gateByStep: steps.gate ?? null,
    }),
  );
  out.push(gateVerdict(id, "cloud-teardown-no-validation-error", record));
  const consoleErrors = record.console?.errors;
  const pageErrors = record.console?.pageErrors;
  out.push(
    Number.isInteger(consoleErrors) && Number.isInteger(pageErrors)
      ? judged(
          id,
          "cloud-teardown-no-console-error",
          consoleErrors === 0 && pageErrors === 0,
          {
            consoleErrors,
            pageErrors,
            ...(consoleErrors + pageErrors > 0
              ? { first: (record.console.first ?? []).slice(0, 3) }
              : {}),
          },
        )
      : notRun(
          id,
          "cloud-teardown-no-console-error",
          "the page record carries no console reading",
        ),
  );
  out.push(countsRestoredVerdict(id, life));
  return out;
}

function countsRestoredVerdict(id, life) {
  const name = "cloud-teardown-counts-restored";
  const recorder = life.recorder ?? {};
  if (recorder.attached !== true || !recorder.baseline) {
    return notRun(
      id,
      name,
      `no census snapshot before the clouds (${recorder.attachReason ?? "the recorder did not attach"})`,
    );
  }
  if (recorder.cloudsOffAtAttach !== true) {
    return notRun(
      id,
      name,
      "the recorder attached after the clouds were on: its snapshot is not the count before the clouds",
    );
  }
  const keep = life.teardown.keepDevice;
  if (keep?.available !== true) {
    return notRun(
      id,
      name,
      keep?.reason ?? "NOT AVAILABLE: the keep-device classification",
    );
  }
  const baseline = new Map(
    cloudResourceRows(recorder.baseline).map((row) => [
      `${row.kind}|${row.label}`,
      row.live,
    ]),
  );
  const before = (row) => baseline.get(`${row.kind}|${row.label}`) ?? 0;
  const scene = life.teardown.rows?.afterScene ?? [];
  const grown = scene.filter((row) => row.live > before(row));
  if (grown.length === 0) {
    return judged(id, name, false, {
      reason:
        "no cloud texture or buffer was live above its count before the clouds in the scene: the teardown proves nothing",
    });
  }
  const after = life.teardown.rows?.afterDestroy ?? [];
  const notBack = after
    .filter((row) => row.live !== before(row))
    .map((row) => ({
      kind: row.kind,
      label: row.label,
      before: before(row),
      live: row.live,
      destroyed: row.destroyed,
      freedByDevice: row.freedByDevice,
    }));
  return judged(id, name, notBack.length === 0, {
    rowsInScene: grown.length,
    notBack: notBack.slice(0, 20),
    notBackCount: notBack.length,
    releasedOnlyWithDevice: (keep.owners ?? []).filter(
      (row) => row.classification === "released only with the device",
    ).length,
  });
}

function coldVerdicts(id, record, records, cell, diff) {
  const recorder = record.cloudLifecycle?.recorder;
  const names = CLOUD_LIFECYCLE_VERDICTS[CLOUD_LIFECYCLE_STEPS.COLD_START];
  if (!recorder || recorder.installed !== true) {
    return names.map((name) =>
      notRun(id, name, "the cloud lifecycle recorder was not installed"),
    );
  }
  const out = [];
  let why = null;
  if (recorder.attached !== true) {
    why = `the recorder did not attach (${recorder.attachReason ?? "no reason"})`;
  } else if (recorder.cloudsOffAtAttach !== true) {
    why = "the recorder attached after the clouds were on: not a cold page";
  } else if (recorder.passNamesRead !== true) {
    why = `the march pass names were not read (${recorder.passNamesError ?? "no answer"}), so no frame's march can be told`;
  } else if ((recorder.framesBeforePassNames ?? 0) > 0) {
    why = `${recorder.framesBeforePassNames} frame(s) with the clouds on were rendered before the march pass names were read`;
  }
  const cold = why === null;
  out.push(
    cold
      ? judged(id, "cloud-cold-recorder", true, {
          framesBeforeClouds: recorder.framesBeforeClouds,
          framesWithCloudsOn: recorder.framesWithCloudsOn,
          marchPixelsWithoutPass: recorder.marchPixelsWithoutPass ?? null,
          listenerErrors: recorder.listenerErrors,
        })
      : notRun(id, "cloud-cold-recorder", why),
  );
  if (!cold) {
    for (const name of names.slice(1, 3)) {
      out.push(notRun(id, name, "not a cold reading"));
    }
  } else {
    const first = recorder.firstDrawn;
    const stagedAtMs = record.startup?.stagedAtMs;
    out.push(
      first
        ? judged(id, "cloud-cold-first-frame", true, {
            cloudFrame: first.cloudFrame,
            frameNumber: first.frameNumber,
            firstCloudsOnFrameNumber: recorder.firstCloudsOnFrameNumber,
            msFromCloudsOn: first.atMs - recorder.firstCloudsOnFrameStartMs,
            msFromStaged: Number.isFinite(stagedAtMs)
              ? first.atMs - stagedAtMs
              : null,
            atMs: first.atMs,
          })
        : judged(id, "cloud-cold-first-frame", false, {
            reason: `no frame drew clouds in ${recorder.framesWithCloudsOn} frames with the clouds on`,
          }),
    );
    out.push(
      recorder.drawnFrames > 0
        ? judged(
            id,
            "cloud-cold-no-unbaked-frame",
            recorder.unbakedDrawnFrames === 0 && recorder.listenerErrors === 0,
            {
              drawnFrames: recorder.drawnFrames,
              unbakedDrawnFrames: recorder.unbakedDrawnFrames,
              listenerErrors: recorder.listenerErrors,
              firstUnbakedDrawn: recorder.firstUnbakedDrawn,
            },
          )
        : notRun(
            id,
            "cloud-cold-no-unbaked-frame",
            "no frame drew clouds, so no drawn frame could be read",
          ),
    );
  }
  out.push(
    peerVerdict(
      id,
      "cloud-cold-settled-equals-peer",
      record,
      records,
      cell,
      diff,
    ),
  );
  out.push(gateVerdict(id, "cloud-cold-no-validation-error", record));
  return out;
}

function spatialVerdicts(id, record, records, cell, diff) {
  const on = spatialPageOn(cell, record.page);
  const names = on
    ? CLOUD_LIFECYCLE_VERDICTS.spatialOn
    : CLOUD_LIFECYCLE_VERDICTS.spatialOff;
  const life = record.cloudLifecycle;
  if (!life?.spatial || !life?.recorder) {
    return names.map((name) =>
      notRun(id, name, "the page record carries no spatial reading"),
    );
  }
  const recorder = life.recorder;
  const out = [
    recorder.passNamesRead === true
      ? judged(
          id,
          "spatial-clouds-drawn",
          recorder.drawnFrames > 0 && recorder.lastFrameDrawn === true,
          {
            drawnFrames: recorder.drawnFrames ?? null,
            lastFrameDrawn: recorder.lastFrameDrawn ?? null,
          },
        )
      : notRun(
          id,
          "spatial-clouds-drawn",
          `the march pass names were not read (${recorder.passNamesError ?? "no answer"})`,
        ),
    gateVerdict(id, "spatial-no-validation-error", record),
  ];
  const bridge = life.spatial.bridge ?? { constructed: false };
  const rows = spatialProxyRows(record.census);
  const pipelines = rows.filter(
    (row) => row.kind === "renderPipeline" || row.kind === "computePipeline",
  );
  const consumers = pipelines.filter((row) =>
    /^Cloud spatial consumer/.test(row.label),
  );
  if (on) {
    const created = consumers.reduce((sum, row) => sum + row.created, 0);
    const rejected = pipelines.reduce(
      (sum, row) => sum + (row.rejected ?? 0),
      0,
    );
    let missing = null;
    if (!bridge.constructed) {
      missing = "the cloud cache built no spatial root bridge";
    } else if (bridge.error || bridge.cleanupError || bridge.failedLoad) {
      missing = `the bridge reports ${bridge.error ?? bridge.cleanupError ?? "a failed module load"}`;
    } else if (!bridge.modulesLoaded) {
      missing = "the bridge never loaded its modules (no coherent frame)";
    } else if (!bridge.unitBuilt) {
      missing = "the bridge built no unit";
    } else if (created === 0) {
      missing = "no spatial consumer pipeline was created";
    } else if (rejected > 0) {
      missing = `${rejected} spatial pipeline request(s) were rejected`;
    }
    out.push(
      judged(id, "spatial-path-built", missing === null, {
        ...(missing ? { reason: missing } : {}),
        bridge,
        consumerPipelines: created,
        spatialRows: rows.length,
        statistics: life.spatial.statistics ?? null,
      }),
    );
  } else {
    const ran = rows.filter((row) => row.created > 0);
    const modules = recorder.proxyShaderModules;
    const compiled = modules
      ? Object.entries(modules).filter(([, count]) => count > 0)
      : null;
    out.push(
      compiled === null
        ? notRun(
            id,
            "spatial-off-no-spatial-path",
            "the recorder could not count the proxy's shader modules (no GPUDevice.createShaderModule on the page)",
          )
        : judged(
            id,
            "spatial-off-no-spatial-path",
            ran.length === 0 &&
              compiled.length === 0 &&
              bridge.constructed !== true,
            {
              bridgeConstructed: bridge.constructed === true,
              spatialRows: ran
                .map((row) => `${row.kind}:${row.label}`)
                .slice(0, 10),
              proxyShaderModules: compiled.map(
                ([label, count]) => `${label} x${count}`,
              ),
            },
          ),
    );
    out.push(
      peerVerdict(id, "spatial-off-equals-peer", record, records, cell, diff),
    );
  }
  return out;
}

/**
 * Every verdict of the cloud lifecycle cells over a run's page records. A
 * page of any other cell yields nothing; a WebGL page of the spatial cell
 * yields nothing (the proxy is WebGPU's).
 *
 * @param {object[]} records Page records.
 * @param {{diff?: Function, cells?: object}} [options] `diff` defaults to the
 *   kit's `pixelDiff`, `cells` to the landing cell table.
 * @returns {object[]}
 */
export function cloudLifecycleVerdicts(
  records,
  { diff = pixelDiff, cells = LANDING_CELLS } = {},
) {
  const pages = records ?? [];
  const out = [];
  for (const record of pages) {
    const cell = cells[record.cell];
    const step = cell?.cloudLifecycle;
    if (!Object.values(CLOUD_LIFECYCLE_STEPS).includes(step)) {
      continue;
    }
    if (
      step === CLOUD_LIFECYCLE_STEPS.SPATIAL &&
      record.renderer !== "webgpu"
    ) {
      continue;
    }
    const id = pageId(record);
    if (record.notRun) {
      const names =
        step === CLOUD_LIFECYCLE_STEPS.SPATIAL
          ? spatialPageOn(cell, record.page)
            ? CLOUD_LIFECYCLE_VERDICTS.spatialOn
            : CLOUD_LIFECYCLE_VERDICTS.spatialOff
          : CLOUD_LIFECYCLE_VERDICTS[step];
      for (const name of names) {
        out.push(notRun(id, name, `the page was not run: ${record.notRun}`));
      }
      continue;
    }
    if (step === CLOUD_LIFECYCLE_STEPS.TEARDOWN) {
      out.push(...teardownVerdicts(id, record));
    } else if (step === CLOUD_LIFECYCLE_STEPS.COLD_START) {
      out.push(...coldVerdicts(id, record, pages, cell, diff));
    } else {
      out.push(...spatialVerdicts(id, record, pages, cell, diff));
    }
  }
  return out;
}
