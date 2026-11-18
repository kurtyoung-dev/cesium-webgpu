/**
 * The verdicts of the TAA cells: per run and set, whether every score was
 * measured; on the control, the flat quads against the rig's geometry and the
 * blend-weight dial's response; against a base report, each score's
 * `better`, `within`, `worse` or `mixed`, paired phase by phase, and the
 * TAA-off frames' identity.
 * @purpose Verdict piece for the TAA cells of lib/landing-taa-cells.mjs, called from lib/landing-verdicts.mjs: groups the page records by cell, renderer, run and set, refuses a set whose pages cannot be compared (a page NOT RUN or on the other renderer, a sequence short of its frames, a refused camera step, a frame drawn with pipelines pending or at the wrong motion step, a scene frame number not pinned to the page's start phase or with frames drawn between the kit's, a TAA-on page whose frames are the TAA-off page's), scores it with lib/metrics/taa-resolve-scores.mjs (M1 net mass, the displacement score and M4 over the motion's scored frames, and the set's frame differences; M2 over the still window, M3 and the still displacement on each of its frames as mean, minimum and maximum), and returns `taa-scores-measured` (the instrument only: NOT RUN when any score was measured over nothing), `taa-m1-translate` NOT RUN naming the open row for the translation, `known-quad` and `dial-response` on the control by its registered criteria, with `--base-report` one `vs-base` verdict per set, kind and score (paired by start phase: `better`, `within`, `worse`, `mixed`; worse fails) and `taa-m5-identity` per TAA-off page, and NOT RUN "no TAA on this renderer" for a WebGL group.
 * @status ACTIVE
 *
 * WHAT IS JUDGED WHERE. `taa-scores-measured` says the instrument read every
 * score of the set over a non-empty set of frames, spans, edges and pixels;
 * it says nothing about the resolve's quality. Quality is read only against a
 * base report: each score term of the cell's `terms`, the tip's value at each
 * start phase against the base's at the same phase (two builds at one start
 * frame number see one jitter, so the ramp's swing cancels from the
 * difference), judged on the term's floor, its minimum effect size. Without a
 * base report there is no quality verdict at all. Which terms must read
 * `better` is for the sheet of the lane that changes the resolve.
 *
 * THE CONTROLS. `known-quad` holds the quad page's M1 net growth to the
 * geometry's answer over the frames M1 measured, and its lead and
 * displacements to 0; it says in its own text what it proves and what it does
 * not. `dial-response` holds the frames at the default and the lower blend
 * weight apart from the history-off frames, and in order; it says what it
 * shows.
 *
 * NEVER THROWS ON A RECORD. A record or a frame it cannot read is a NOT RUN
 * verdict with the reason. Frames are decoded through `readImage` (readPng by
 * default) one pose at a time. The base report's frames are read from the
 * paths its pages' captures list (`sequencePaths`, through compareArms).
 *
 * THE NUMBERS. M1 and the displacements are px (M1: of full chroma), M3 px of
 * 10-90 % rise, M2 and M4 8-bit luma. Every measured set carries the floor's
 * numbers beside the pages', so a score is never read without the noise of two
 * TAA-off runs of the same poses next to it.
 *
 * @module Tools/visual-regression/lib/landing-taa-verdicts
 */

import { readPng } from "../../lib/png-decode.mjs";
import { frameNumberStop } from "./frame-number-pin.mjs";
import { BASE_FRAMES_MISSING } from "./report-frame-paths.mjs";
import { TAA_CELLS } from "./landing-taa-cells.mjs";
import {
  edgeDifference,
  edgeSpreadAgainst,
  horizontalShift,
  objectMask,
  skyResidual,
  stillDisplacement,
  temporalVariance,
  trailingEnergy,
} from "./metrics/taa-resolve-scores.mjs";

/** The reason a WebGL group reads. */
export const NO_TAA_REASON =
  "no TAA on this renderer: the TAA resolve exists on WebGPU only";

const messageOf = (error) => String(error?.message ?? error);

const notRun = (id, reason, extra = {}) => ({
  id,
  pass: false,
  notRun: true,
  reason,
  ...extra,
});

/** Mean of the finite numbers of `values`, or null. */
function meanOf(values) {
  const finite = values.filter((v) => Number.isFinite(v));
  return finite.length === 0
    ? null
    : finite.reduce((a, b) => a + b, 0) / finite.length;
}

/** Median of the finite numbers of `values`, or null. */
export function medianOf(values) {
  const finite = values.filter((v) => Number.isFinite(v)).sort((a, b) => a - b);
  if (finite.length === 0) {
    return null;
  }
  const mid = finite.length >> 1;
  return finite.length % 2 === 1
    ? finite[mid]
    : (finite[mid - 1] + finite[mid]) / 2;
}

/** max - min of the finite numbers of `values`, or null. */
export function spreadOf(values) {
  const finite = values.filter((v) => Number.isFinite(v));
  return finite.length === 0 ? null : Math.max(...finite) - Math.min(...finite);
}

/** The motion step frame `index` must have drawn. */
function expectedStep(taa, index) {
  return Math.min(taa.motionFrames, Math.max(0, index - taa.stillFrames + 1));
}

/**
 * Why one page of a group cannot be compared, or null. Pure.
 *
 * @param {object|undefined} record
 * @param {object} taa The cell's `taa` block.
 * @param {number} target The scene frame number the page's first frame must
 *   draw under (its start phase).
 * @returns {string|null}
 */
export function taaPageStop(record, taa, target) {
  if (record === undefined || record === null) {
    return "the page did not run";
  }
  if (record.notRun !== null && record.notRun !== undefined) {
    return `the page is NOT RUN: ${record.notRun}`;
  }
  if (record.rendererCheck && record.rendererCheck.match === false) {
    return `the page ran on another renderer: ${record.rendererCheck.reason ?? "renderer-mismatch"}`;
  }
  const sequence = record.frameSequence;
  if (!sequence || !Array.isArray(sequence.frames)) {
    return "the page ran no frame sequence";
  }
  if (sequence.cameraMotion?.failure) {
    return `camera-motion-refused at frame ${sequence.cameraMotion.failure.frame}: ${sequence.cameraMotion.failure.reason}`;
  }
  const planned = taa.stillFrames + taa.motionFrames;
  if (sequence.frames.length !== planned) {
    return `the sequence drew ${sequence.frames.length} of ${planned} frames (stop: ${sequence.stop?.reason ?? "unknown"})`;
  }
  const pinned = frameNumberStop(sequence.frameNumber, {
    frames: planned,
    target,
  });
  if (pinned !== null) {
    return pinned;
  }
  for (const frame of sequence.frames) {
    if (!frame.capture || typeof frame.capture.path !== "string") {
      return `frame ${frame.index} was not captured`;
    }
    if (typeof frame.renderError === "string") {
      return `frame ${frame.index} threw: ${frame.renderError.slice(0, 200)}`;
    }
    if ((frame.pendingBefore ?? 0) > 0) {
      return `frame ${frame.index} drew with ${frame.pendingBefore} pipelines pending`;
    }
    if (frame.motionStep !== expectedStep(taa, frame.index)) {
      return `frame ${frame.index} drew motion step ${String(frame.motionStep)}, not ${expectedStep(taa, frame.index)}`;
    }
  }
  return null;
}

/** The set of a cell's `taa` block a page belongs to, with its role and phase. */
function roleOf(taa, pageName) {
  for (const set of taa.sets ?? []) {
    if (pageName === set.referencePage) {
      return { set, role: "reference", phase: set.referencePhase };
    }
    if (pageName === set.floorPage) {
      return { set, role: "floor", phase: set.referencePhase };
    }
    const scored = set.scoredPages.find((entry) => entry.page === pageName);
    if (scored !== undefined) {
      return { set, role: "scored", phase: scored.phase, kind: scored.kind };
    }
  }
  return null;
}

/** Groups the TAA cells' records by cell, renderer, run and set, in cell order. */
function groupRecords(records, cells) {
  const order = Object.keys(cells);
  const groups = new Map();
  for (const record of Array.isArray(records) ? records : []) {
    if (
      record === null ||
      typeof record !== "object" ||
      typeof record.page !== "string" ||
      !Object.hasOwn(cells, record.cell)
    ) {
      continue;
    }
    const cell = cells[record.cell];
    const role = roleOf(cell.taa, record.page);
    if (role === null) {
      continue;
    }
    const key = JSON.stringify([
      record.cell,
      record.renderer,
      record.run,
      role.set.name,
    ]);
    let group = groups.get(key);
    if (group === undefined) {
      group = {
        cellId: record.cell,
        cell,
        taa: cell.taa,
        set: role.set,
        renderer: String(record.renderer),
        run: record.run,
        byPage: new Map(),
      };
      groups.set(key, group);
    }
    if (!group.byPage.has(record.page)) {
      group.byPage.set(record.page, record);
    }
  }
  return [...groups.values()].sort(
    (a, b) =>
      order.indexOf(a.cellId) - order.indexOf(b.cellId) ||
      String(a.run).localeCompare(String(b.run)) ||
      a.set.name.localeCompare(b.set.name),
  );
}

/** Whether a page of a cell draws with TAA on (its variant's `taaEnabled`). */
function taaOn(cell, pageName) {
  return cell.variants?.[pageName]?.taaEnabled === true;
}

/** Why a whole group cannot be compared, or null. */
function groupStop(group) {
  const { taa, set, byPage, cell } = group;
  const pages = [
    [set.referencePage, set.referencePhase],
    [set.floorPage, set.referencePhase],
    ...set.scoredPages.map((entry) => [entry.page, entry.phase]),
  ];
  for (const [name, phase] of pages) {
    const stop = taaPageStop(byPage.get(name), taa, phase);
    if (stop !== null) {
      return `${name}: ${stop}`;
    }
  }
  // A TAA-on page whose still frames are the reference's drew without TAA.
  const reference = byPage.get(set.referencePage).frameSequence.frames;
  for (const { page: name } of set.scoredPages) {
    if (!taaOn(cell, name)) {
      continue;
    }
    const frames = byPage.get(name).frameSequence.frames;
    const same = frames
      .slice(0, taa.stillFrames)
      .every((f, i) => f.capture.sha256 === reference[i].capture.sha256);
    if (same) {
      return `taa-not-observed: ${name} drew the TAA-off page's still frames byte for byte`;
    }
  }
  return null;
}

/** Mean, minimum and maximum of the finite numbers of `values`, or nulls. */
function rangeOf(values) {
  const finite = values.filter((v) => Number.isFinite(v));
  return {
    mean: meanOf(finite),
    min: finite.length === 0 ? null : Math.min(...finite),
    max: finite.length === 0 ? null : Math.max(...finite),
  };
}

/** The per-page summary of the scores of one set. */
function summarise(still, rows) {
  const measured = rows.filter((row) => row.m1.measured);
  const lead = measured.map((row) => row.m1.displacement.lead);
  const trail = measured.map((row) => row.m1.displacement.trail);
  const left = still.displacement.map((d) => d.left);
  const right = still.displacement.map((d) => d.right);
  const leftRange = rangeOf(left);
  const rightRange = rangeOf(right);
  return {
    m1: {
      // The net, what a comparison judges; trail and lead are its rectified halves.
      growth: meanOf(measured.map((row) => row.m1.growth)),
      trail: meanOf(measured.map((row) => row.m1.trail)),
      lead: meanOf(measured.map((row) => row.m1.lead)),
      frames: measured.length,
      indices: measured.map((row) => row.index),
      growthPerFrame: measured.map((row) => row.m1.growth),
    },
    displacement: {
      lead: meanOf(lead),
      trail: meanOf(trail),
      leadSwing: spreadOf(lead),
      trailSwing: spreadOf(trail),
      swing:
        lead.length === 0 ? null : Math.max(spreadOf(lead), spreadOf(trail)),
      frames: measured.length,
      leadPerFrame: lead,
      trailPerFrame: trail,
      still: {
        left: leftRange.mean,
        right: rightRange.mean,
        leftMin: leftRange.min,
        leftMax: leftRange.max,
        rightMin: rightRange.min,
        rightMax: rightRange.max,
        swing:
          left.length === 0 ? null : Math.max(spreadOf(left), spreadOf(right)),
        frames: left.length,
        leftPerFrame: left,
        rightPerFrame: right,
      },
    },
    m2: still.m2,
    m3: still.m3,
    m4Still: still.m4Still,
    m4: {
      mean: meanOf(rows.map((row) => row.m4.mean)),
      max:
        rows.length === 0 ? null : Math.max(...rows.map((row) => row.m4.max)),
      px: rows.length === 0 ? 0 : Math.min(...rows.map((row) => row.m4.px)),
    },
  };
}

/**
 * The scores of one set. Reads the frames through `load`, one pose at a time.
 *
 * @param {{taa: object, set: object, byPage: Map<string, object>}} group
 * @param {(path: string) => object} load
 * @returns {object}
 */
export function scoreTaaSet(group, load) {
  const { taa, set, byPage } = group;
  const S = taa.stillFrames;
  const total = S + taa.motionFrames;
  const reference = byPage.get(set.referencePage);
  const frameOf = (record, index) =>
    load(record.frameSequence.frames[index].capture.path);
  const pages = [set.floorPage, ...set.scoredPages.map((entry) => entry.page)];

  // The still window (two periods of the jitter ramp or more): M2 over all its
  // frames; M3 and the still displacement on each frame, as their mean,
  // minimum and maximum; the still sky on the last.
  const referenceStill = [];
  for (let i = 0; i < S; i++) {
    referenceStill.push(frameOf(reference, i));
  }
  const referenceLast = referenceStill[S - 1];
  const referenceMask = objectMask(referenceLast);
  const spreadReaders = referenceStill.map((off) => edgeSpreadAgainst(off));
  const still = {};
  for (const name of pages) {
    const frames = [];
    for (let i = 0; i < S; i++) {
      frames.push(frameOf(byPage.get(name), i));
    }
    const m2 = temporalVariance(frames, { mask: referenceMask });
    const m3 = frames.map((on, i) => spreadReaders[i](on));
    const delta = rangeOf(m3.map((row) => row.delta));
    still[name] = {
      m2: { meanStd: m2.meanStd, edgeStd: m2.edgeStd, edgePx: m2.edgePx },
      m3: {
        edges: Math.min(...m3.map((row) => row.edges)),
        widthOn: meanOf(m3.map((row) => row.widthOn)),
        widthOff: meanOf(m3.map((row) => row.widthOff)),
        delta: delta.mean,
        deltaMin: delta.min,
        deltaMax: delta.max,
        frames: m3.length,
      },
      m4Still: skyResidual(frames[S - 1], referenceLast),
      displacement: frames
        .map((on, i) => stillDisplacement({ on, off: referenceStill[i] }))
        .filter((d) => d.measured),
    };
  }
  referenceStill.length = 0;

  // The motion: M1, the displacement score and M4 on every scored frame, and
  // the set's frame differences (one page against another of its phase).
  const first = S + taa.scoredFromStep - 1;
  const rows = Object.fromEntries(pages.map((name) => [name, []]));
  const pairs = (set.differences ?? []).map((pair) => ({
    ...pair,
    values: [],
  }));
  const shifts = [];
  let previous = frameOf(reference, first - 1);
  for (let i = first; i < total; i++) {
    const off = frameOf(reference, i);
    const { dx } = horizontalShift(
      objectMask(previous),
      objectMask(off),
      off.width,
      off.height,
    );
    shifts.push(dx);
    const drawn = new Map();
    for (const name of pages) {
      const on = frameOf(byPage.get(name), i);
      drawn.set(name, on);
      rows[name].push({
        index: i,
        m1: trailingEnergy({ on, off, offPrevious: previous }, { dx }),
        m4: skyResidual(on, off),
      });
    }
    for (const pair of pairs) {
      pair.values.push(
        edgeDifference(drawn.get(pair.page), drawn.get(pair.against), off).mean,
      );
    }
    previous = off;
  }
  return {
    set: set.name,
    motion: set.motion,
    frameNumbers: Object.fromEntries(
      [set.referencePage, ...pages].map((name) => [
        name,
        byPage.get(name)?.frameSequence?.frameNumber?.start ?? null,
      ]),
    ),
    frames: total,
    stillFrames: S,
    scoredFrames: total - first,
    shiftPx: medianOf(shifts),
    differences: pairs.map(({ values, ...pair }) => ({
      ...pair,
      mean: meanOf(values),
      frames: values.filter((v) => Number.isFinite(v)).length,
    })),
    floor: summarise(still[set.floorPage], rows[set.floorPage]),
    pages: Object.fromEntries(
      set.scoredPages.map(({ page: name, kind, phase }) => [
        name,
        { kind, phase, ...summarise(still[name], rows[name]) },
      ]),
    ),
  };
}

/**
 * What a page's scores were measured over nothing in, as reasons; empty when
 * every score of it read a non-empty set.
 *
 * @param {string} name
 * @param {object} summary A page's (or the floor's) summary.
 * @returns {string[]}
 */
export function emptyScores(name, summary) {
  const out = [];
  if (!(summary.m1.frames > 0)) {
    out.push(`${name}: M1 and the displacement over 0 frames`);
  }
  if (!(summary.displacement.still.frames > 0)) {
    out.push(`${name}: the still displacement over 0 frames`);
  }
  if (!(summary.m2.edgePx > 0)) {
    out.push(`${name}: M2 over 0 edge pixels`);
  }
  if (!(summary.m3.edges > 0)) {
    out.push(`${name}: M3 over 0 edges`);
  }
  if (!(summary.m4.px > 0) || !(summary.m4Still.px > 0)) {
    out.push(`${name}: M4 over 0 sky pixels`);
  }
  return out;
}

/** What the flat-quad control proves, and what it does not, in its own words. */
export const QUAD_CONTROL_SAYS =
  "proves M1's and the displacement score's bookkeeping on real frames against the rig's geometry (whole pixels of the bars' chroma, a known count per row); does not prove that M1 reads a ghost the resolve makes (partial, blurred: the synthetic cases carry that)";

/** The flat-quad control's verdict on one run of a control set. Pure. */
export function knownQuadVerdict(id, control, scores) {
  const { quad } = control.criteria;
  const entry = Object.values(scores.pages).find(
    (page) => page.kind === control.quadKind,
  );
  if (entry === undefined) {
    return notRun(id, `no ${control.quadKind} page in the set`);
  }
  // The geometry's answer over the frames M1 measured (step = index - still + 1).
  const byStep = new Map(
    control.expected.perStep.map((row) => [row.step, row.growth]),
  );
  const expected = meanOf(
    entry.m1.indices.map((index) => byStep.get(index - scores.stillFrames + 1)),
  );
  if (expected === null) {
    return notRun(id, "M1 measured no frame the geometry has an answer for");
  }
  const checks = {
    growth: Math.abs(entry.m1.growth - expected) <= quad.tolerance,
    lead: entry.m1.lead <= quad.zeroTolerance,
    displacement:
      Math.abs(entry.displacement.lead) <= quad.zeroTolerance &&
      Math.abs(entry.displacement.trail) <= quad.zeroTolerance,
  };
  const failed = Object.entries(checks)
    .filter(([, ok]) => !ok)
    .map(([name]) => name);
  return {
    id,
    pass: failed.length === 0,
    says: QUAD_CONTROL_SAYS,
    ...(failed.length === 0
      ? {}
      : {
          reason: `the flat quads miss ${failed.join(", ")}: M1 growth ${entry.m1.growth} (the geometry's ${expected} within ${quad.tolerance}), lead ${entry.m1.lead}, displacement ${entry.displacement.lead} / ${entry.displacement.trail} (each within ${quad.zeroTolerance} of 0)`,
        }),
    checks,
    criteria: quad,
    expected,
    measured: {
      growth: entry.m1.growth,
      lead: entry.m1.lead,
      displacementLead: entry.displacement.lead,
      displacementTrail: entry.displacement.trail,
      frames: entry.m1.frames,
    },
  };
}

/** What the dial response shows, in its own words. */
export const DIAL_RESPONSE_SAYS =
  "shows that the blend-weight dial reaches the resolve (its frames move from the history-off frames, and further as the history's weight grows); says nothing of the resolve's quality";

/**
 * The blend-weight dial's response on one run of a control set, per phase:
 * the edge-region difference of the frames at the default and at the lower
 * weight against the frames at weight 1. Pure.
 */
export function dialResponseVerdict(id, control, scores) {
  const { dial } = control.criteria;
  const at = (kind) =>
    new Map(
      (scores.differences ?? [])
        .filter(
          (row) => row.kind === kind && row.againstKind === control.floorKind,
        )
        .map((row) => [row.phase, row.mean]),
    );
  const atDefault = at(control.defaultKind);
  const atLower = at(control.lowerKind);
  const phases = [...atDefault.keys()].filter((phase) => atLower.has(phase));
  if (phases.length === 0) {
    return notRun(id, "no phase carries the three blend weights");
  }
  const perPhase = phases.map((phase) => ({
    phase,
    default: atDefault.get(phase),
    lower: atLower.get(phase),
    differsDefault: atDefault.get(phase) >= dial.differsMin,
    differsLower: atLower.get(phase) >= dial.differsMin,
    ordered: atLower.get(phase) >= atDefault.get(phase),
  }));
  const checks = {
    differsDefault: perPhase.every((row) => row.differsDefault),
    differsLower: perPhase.every((row) => row.differsLower),
    ordered: perPhase.every((row) => row.ordered),
  };
  const failed = Object.entries(checks)
    .filter(([, ok]) => !ok)
    .map(([name]) => name);
  return {
    id,
    pass: failed.length === 0,
    says: DIAL_RESPONSE_SAYS,
    ...(failed.length === 0
      ? {}
      : {
          reason: `the dial response misses ${failed.join(", ")}: the edge difference against ${control.floorKind} at ${control.defaultKind} and at ${control.lowerKind} must each be at least ${dial.differsMin} luma levels, and ${control.lowerKind}'s at least ${control.defaultKind}'s, at every phase (${perPhase.map((row) => `${row.phase}: ${row.default} / ${row.lower}`).join("; ")})`,
        }),
    checks,
    criteria: dial,
    perPhase,
  };
}

/** The value of a score term (a dotted path) in a page summary, or null. */
function termValue(summary, term) {
  let value = summary;
  for (const key of term.split(".")) {
    value = value?.[key];
  }
  return Number.isFinite(value) ? value : null;
}

/**
 * One kind of one set against the base report's, paired phase by phase: per
 * score term the differences tip minus base at each start phase (of the
 * magnitudes for a `nearZero` term), `better` or `worse` when they have one
 * sign at every phase and their mean magnitude is at least the term's floor,
 * `within` when it is under the floor, `mixed` when it is over the floor and
 * the signs disagree. `worse` fails, and so does a `mixed` whose changes
 * average at least the floor in the worse direction; so does anything but
 * `better` for a term registered `required: "better"`. Pure.
 *
 * @param {string} id The verdict id's stem.
 * @param {Record<string, {floor: number, better: string, required?: string}>} terms
 * @param {object[]} tipPages The kind's page summaries in this run, each with its `phase`.
 * @param {object[]} basePages The same pages' summaries in the base report.
 * @returns {object[]} One verdict per term.
 */
export function compareKind(id, terms, tipPages, basePages) {
  const out = [];
  const baseByPhase = new Map(basePages.map((page) => [page?.phase, page]));
  for (const [term, { floor, better, required }] of Object.entries(terms)) {
    const pairs = tipPages.map((page) => ({
      phase: page?.phase,
      tip: termValue(page ?? {}, term),
      base: baseByPhase.has(page?.phase)
        ? termValue(baseByPhase.get(page?.phase) ?? {}, term)
        : null,
    }));
    if (
      pairs.length === 0 ||
      basePages.length !== tipPages.length ||
      !pairs.every(
        (pair) => Number.isFinite(pair.tip) && Number.isFinite(pair.base),
      )
    ) {
      out.push(
        notRun(
          `${id}:${term}:vs-base`,
          "a phase measured nothing or has no base phase to pair with",
        ),
      );
      continue;
    }
    const size = better === "nearZero" ? (v) => Math.abs(v) : (v) => v;
    const changes = pairs.map((pair) => size(pair.tip) - size(pair.base));
    const meanChange = meanOf(changes.map((change) => Math.abs(change)));
    let word = "mixed";
    if (meanChange < floor) {
      word = "within";
    } else if (changes.every((change) => change < 0)) {
      word = "better";
    } else if (changes.every((change) => change > 0)) {
      word = "worse";
    }
    // A `mixed` term whose paired changes average at least the floor in the
    // worse direction fails like `worse`: a phase unchanged or barely better
    // must not hide a regression at the others.
    const netWorse = word === "mixed" && meanOf(changes) >= floor;
    const pass =
      required === "better" ? word === "better" : word !== "worse" && !netWorse;
    out.push({
      id: `${id}:${term}:vs-base`,
      pass,
      word,
      ...(pass
        ? {}
        : {
            reason: `${term} reads ${word} against the base, paired by phase: ${pairs.map((pair, i) => `${pair.phase}: ${pair.tip} against ${pair.base} (${changes[i]})`).join("; ")}; floor ${floor}`,
          }),
      perPhase: pairs.map((pair, i) => ({ ...pair, change: changes[i] })),
      meanChange,
      floor,
      better,
    });
  }
  return out;
}

/** The base report's records of a set, rebuilt from the comparison's frame paths, or why not. */
function baseRecordsOf(group, comparison, planned) {
  const byPage = new Map();
  const names = [
    group.set.referencePage,
    group.set.floorPage,
    ...group.set.scoredPages.map((entry) => entry.page),
  ];
  for (const name of names) {
    const arm = comparison?.[`${group.cellId}|${group.renderer}|${name}`];
    const paths = arm?.sequenceFrames?.base;
    if (!Array.isArray(paths) || paths.length !== planned) {
      return {
        reason: `the base report has no ${planned} frames of ${name}`,
      };
    }
    byPage.set(name, {
      page: name,
      frameSequence: {
        frames: paths.map((path, index) => ({ index, capture: { path } })),
      },
    });
  }
  return { byPage };
}

/**
 * NODE. The TAA cells' verdicts over a run's page records and the base-vs-tip
 * comparison. Never throws on a record.
 *
 * @param {object[]} records The probe's page records.
 * @param {Record<string, object>|null} comparison lib/landing-verdicts.mjs's
 *   `compareArms` answer, or null without a base report.
 * @param {{readImage?: (path: string) => object,
 *   cells?: Record<string, object>}} [options]
 * @returns {object[]}
 */
export function taaCellVerdicts(
  records,
  comparison,
  { readImage = readPng, cells = TAA_CELLS } = {},
) {
  const verdicts = [];
  for (const group of groupRecords(records, cells)) {
    const id = `${group.cellId}:${group.renderer}:run${group.run}:${group.set.name}`;
    const { taa } = group;
    if (group.renderer !== "webgpu") {
      verdicts.push(notRun(`${id}:taa`, NO_TAA_REASON));
      continue;
    }
    const verdictId =
      taa.notJudged !== undefined
        ? `${id}:taa-m1-${group.set.motion}`
        : `${id}:taa-scores-measured`;
    let stop;
    try {
      stop = groupStop(group);
    } catch (error) {
      stop = `the group could not be read: ${messageOf(error)}`;
    }
    if (stop !== null) {
      verdicts.push(notRun(verdictId, stop));
      continue;
    }
    let scores;
    try {
      scores = scoreTaaSet(group, readImage);
    } catch (error) {
      verdicts.push(
        notRun(verdictId, `the TAA verdict code threw: ${messageOf(error)}`),
      );
      continue;
    }
    const empty = [
      ...emptyScores(group.set.floorPage, scores.floor),
      ...Object.entries(scores.pages).flatMap(([name, summary]) =>
        emptyScores(name, summary),
      ),
    ];
    if (taa.notJudged !== undefined) {
      verdicts.push(
        notRun(
          verdictId,
          `measured, not judged: ${taa.notJudged.row} is open (${taa.notJudged.why})`,
          { row: taa.notJudged.row, measured: empty.length === 0, scores },
        ),
      );
      continue;
    }
    if (empty.length > 0) {
      verdicts.push(
        notRun(
          verdictId,
          `a score was measured over nothing: ${empty.join("; ")}`,
          {
            scores,
          },
        ),
      );
      continue;
    }
    verdicts.push({ id: verdictId, pass: true, measured: true, scores });
    if (taa.control !== undefined) {
      verdicts.push(knownQuadVerdict(`${id}:known-quad`, taa.control, scores));
      verdicts.push(
        dialResponseVerdict(`${id}:dial-response`, taa.control, scores),
      );
    }
    // Quality, against a base report and only then (run 0 against the base's run 0).
    if (comparison && String(group.run) === "0") {
      const planned = taa.stillFrames + taa.motionFrames;
      const base = baseRecordsOf(group, comparison, planned);
      const stem = `${group.cellId}:${group.renderer}:${group.set.name}`;
      if (base.reason !== undefined) {
        verdicts.push(notRun(`${stem}:vs-base`, base.reason));
        continue;
      }
      let baseScores;
      try {
        baseScores = scoreTaaSet({ ...group, byPage: base.byPage }, readImage);
      } catch (error) {
        // A banked base report whose frames are not on disk compares nothing.
        const missing = error?.code === "ENOENT" || error?.code === "ENOTDIR";
        verdicts.push(
          notRun(
            `${stem}:vs-base`,
            missing
              ? `${BASE_FRAMES_MISSING}: the base report's frame ${error.path ?? ""} is not on disk`
              : `the base frames could not be scored: ${messageOf(error)}`,
          ),
        );
        continue;
      }
      const kinds = [
        ...new Set(group.set.scoredPages.map((entry) => entry.kind)),
      ];
      for (const kind of kinds) {
        const names = group.set.scoredPages
          .filter((entry) => entry.kind === kind)
          .map((entry) => entry.page);
        verdicts.push(
          ...compareKind(
            `${stem}:${kind}`,
            taa.terms,
            names.map((name) => scores.pages[name]),
            names.map((name) => baseScores.pages[name]),
          ),
        );
      }
    }
  }
  // M5: every TAA-off reference and floor page whose base arm is in the comparison.
  for (const [key, arm] of Object.entries(comparison ?? {})) {
    const [cellId, renderer, pageName] = key.split("|");
    const taa = cells[cellId]?.taa;
    const role = taa === undefined ? null : roleOf(taa, pageName);
    if (role === null || role.role === "scored" || arm?.base === "absent") {
      continue;
    }
    const id = `${cellId}:${renderer}:${pageName}:taa-m5-identity`;
    if (arm?.sequence === undefined || arm.sequence === null) {
      verdicts.push(
        notRun(id, "the base or the tip page carries no frame digest"),
      );
      continue;
    }
    verdicts.push({
      id,
      pass: arm.sequence.identical === true,
      ...arm.sequence,
      ...(arm.sequence.identical === true
        ? {}
        : {
            reason: `${arm.sequence.differentFrames} of ${Math.max(arm.sequence.baseFrames, arm.sequence.tipFrames)} TAA-off frames differ from the base report's (the first at frame ${arm.sequence.firstDifferent})`,
          }),
    });
  }
  return verdicts;
}
