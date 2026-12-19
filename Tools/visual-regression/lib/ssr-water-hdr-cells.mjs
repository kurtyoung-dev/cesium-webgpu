// ssr-water-hdr-cells.mjs - the SSR water probe's HDR cell set (--cells hdr).
//
// @purpose Companion of probe-ssr-water.mjs for its HDR cell set (--cells hdr): the three cells (F: cell C with highDynamicRange, unifiedLinearHdr and aerialPerspective on and the clouds pinned off; G with SSR off; H with aerial perspective off), each holding the Viewer's render loop; the refusal of a stage that found a frame number other than 0 (frame-not-pinned); the summary (frame numbers at capture, F against G and F against H past main's channel-sum rule, and each cell compared exactly with its namesake in a base run); the reader of that base run's receipt (--base-report), refusing one in this run's output directory, one that cannot be read, one that is not an HDR receipt and, before any page, one whose frames cannot serve (base-frames-unusable); the reader of each base frame (beside the report first, then the recorded path; never one in this run's output folders; its bytes must hash to the sha256 the base run recorded, else the identity row is not measured, with the reason); and the verdicts (hdr-frames-pinned, hdr-ssr-liveness, hdr-ap-liveness, and hdr-identity, NOT RUN until both runs are live, on the same frame numbers, and every base frame is shown to be the base run's).
// @status ACTIVE
//
// The lake's wave phase is the scene's frame number (the Water material's
// `time` is `frameState.frameNumber * animationSpeed`), so two runs compare
// only when both drew the same number of frames from frame 0: the probe holds
// each HDR page's render loop from the moment the page assigns
// `window.viewer` (lib/landing-init-scripts.mjs), refuses a stage that found
// another frame number, and records the frame number each cell captured.

import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { decodePng, readPng } from "../../lib/png-decode.mjs";
import { ProbeRefusal } from "./probe-refusal.mjs";

/**
 * The HDR cells: cell C's scene with highDynamicRange, unifiedLinearHdr and
 * aerialPerspective on and the clouds pinned off (F), the same with SSR off
 * (G) and with aerial perspective off (H). G and H are F's liveness controls.
 * Each page holds the Viewer's render loop (`holdRenderLoop`), and the stage
 * must find frame 0.
 */
export const SSR_WATER_HDR_CELLS = Object.freeze([
  Object.freeze({
    label: "f-ap-unified-hdr",
    rig: "ssr-water-lake-wall-ap-unified-hdr",
    holdRenderLoop: true,
  }),
  Object.freeze({
    label: "g-ap-unified-hdr-ssr-off",
    rig: "ssr-water-lake-wall-ap-unified-hdr-ssr-off",
    holdRenderLoop: true,
  }),
  Object.freeze({
    label: "h-ap-unified-hdr-ap-off",
    rig: "ssr-water-lake-wall-ap-unified-hdr-ap-off",
    holdRenderLoop: true,
  }),
]);

/**
 * The HDR cells' bands. A liveness reading counts the pixels of F against a
 * control whose channel sum |dR| + |dG| + |dB| differs by more than
 * `livenessChannelSum`, main's mismatch rule (the probe's
 * `SSR_WATER_BANDS.mismatchChannelSum`), and must reach
 * `minLivenessChangedPx`. Two runs of one build on different frame numbers
 * differ on the lake by a channel sum of 5 at most (the banked repeats), far
 * under the rule; the wall's reflection and the haze move pixels by more.
 */
export const SSR_WATER_HDR_BANDS = Object.freeze({
  livenessChannelSum: 30,
  minLivenessChangedPx: 1,
});

/**
 * Two frames by main's per-pixel rule, d = |dR| + |dG| + |dB|: `changedPx`
 * counts the pixels with d above `channelSum` (what a liveness verdict
 * reads), `anyChangedPx` those with d above 0, and `maxChannelSum` is the
 * largest d.
 *
 * @param {{width: number, height: number, data: Uint8Array}} imageA A frame.
 * @param {{width: number, height: number, data: Uint8Array}} imageB A frame.
 * @param {number} channelSum The rule.
 * @returns {{channelSum: number, changedPx: number, anyChangedPx: number,
 *   maxChannelSum: number, totalPixels: number}}
 */
export function channelSumReading(imageA, imageB, channelSum) {
  if (imageA.width !== imageB.width || imageA.height !== imageB.height) {
    throw new Error(
      `image size mismatch: ${imageA.width}x${imageA.height} vs ${imageB.width}x${imageB.height}`,
    );
  }
  let changedPx = 0;
  let anyChangedPx = 0;
  let maxChannelSum = 0;
  for (let i = 0; i < imageA.data.length; i += 4) {
    const d =
      Math.abs(imageA.data[i] - imageB.data[i]) +
      Math.abs(imageA.data[i + 1] - imageB.data[i + 1]) +
      Math.abs(imageA.data[i + 2] - imageB.data[i + 2]);
    if (d > channelSum) {
      changedPx += 1;
    }
    if (d > 0) {
      anyChangedPx += 1;
    }
    maxChannelSum = Math.max(maxChannelSum, d);
  }
  return {
    channelSum,
    changedPx,
    anyChangedPx,
    maxChannelSum,
    totalPixels: imageA.width * imageA.height,
  };
}

/**
 * Two frames compared exactly, every channel of every pixel (alpha included):
 * how many pixels differ at all. Frames of different sizes are not compared.
 */
export function compareExactly(imageA, imageB) {
  if (imageA.width !== imageB.width || imageA.height !== imageB.height) {
    return {
      measured: false,
      reason: `image size mismatch: ${imageA.width}x${imageA.height} vs ${imageB.width}x${imageB.height}`,
    };
  }
  let differingPx = 0;
  for (let i = 0; i < imageA.data.length; i += 4) {
    if (
      imageA.data[i] !== imageB.data[i] ||
      imageA.data[i + 1] !== imageB.data[i + 1] ||
      imageA.data[i + 2] !== imageB.data[i + 2] ||
      imageA.data[i + 3] !== imageB.data[i + 3]
    ) {
      differingPx += 1;
    }
  }
  return {
    measured: true,
    differingPx,
    totalPixels: imageA.width * imageA.height,
  };
}

/**
 * Load the HDR cells' captures and read the run: each cell's frame number at
 * capture; F against G (SSR's liveness on the HDR path) and F against H
 * (aerial perspective's); and, given the base run `--base-report` names, each
 * cell against its namesake there, compared exactly, with the base's frame
 * numbers and whether its own liveness verdicts passed. A cell that produced
 * no capture is a run that did not measure: a refusal naming it. Each base
 * frame is read through {@link readSsrHdrBaseFrame}, with this run's output
 * folders taken from this run's own capture paths; a base frame it cannot
 * show to be the base run's is an identity row that was not measured.
 *
 * @param {object[]} cells This run's cell records.
 * @param {(path: string) => object} [loadImage] Decodes a capture.
 * @param {{bands?: object, base?: object|null,
 *   loadBaseFrame?: ((capture: object) => object)|null}} [options] The bands;
 *   the base run ({@link readSsrHdrBase}) or null; and the base frame reader,
 *   `{image, file}` or `{measured: false, reason}` for a base capture record
 *   (injected; {@link readSsrHdrBaseFrame} when null).
 * @returns {object}
 */
export function summarizeSsrHdrCells(
  cells,
  loadImage = readPng,
  { bands = SSR_WATER_HDR_BANDS, base = null, loadBaseFrame = null } = {},
) {
  const labels = SSR_WATER_HDR_CELLS.map(({ label }) => label);
  const byLabel = new Map(cells.map((cell) => [cell.label, cell]));
  const missing = labels.filter((label) => !byLabel.get(label)?.capture?.path);
  if (missing.length > 0) {
    throw new ProbeRefusal(
      "ssr-water-captures-missing",
      `the SSR water HDR cells did not produce ${missing.join(", ")}`,
      { missing },
    );
  }
  const frameOf = (cell) =>
    Number.isInteger(cell?.frameNumberAtCapture)
      ? cell.frameNumberAtCapture
      : null;
  const images = new Map(
    labels.map((label) => [label, loadImage(byLabel.get(label).capture.path)]),
  );
  const [imgF, imgG, imgH] = labels.map((label) => images.get(label));
  const rule = bands.livenessChannelSum;
  const summary = {
    cellSet: "hdr",
    frames: Object.fromEntries(
      labels.map((label) => [label, frameOf(byLabel.get(label))]),
    ),
    liveness: {
      ssr: channelSumReading(imgF, imgG, rule),
      aerialPerspective: channelSumReading(imgF, imgH, rule),
    },
    base: null,
  };
  if (base !== null) {
    const baseByLabel = new Map(base.cells.map((cell) => [cell.label, cell]));
    // This run writes its frames under the names the base run used, so a base
    // frame in one of these folders may be this run's own.
    const runDirectories = [
      ...new Set(
        labels.map((label) =>
          path.dirname(path.resolve(byLabel.get(label).capture.path)),
        ),
      ),
    ];
    const baseFrame =
      loadBaseFrame ??
      ((capture) =>
        readSsrHdrBaseFrame(capture, { report: base.path, runDirectories }));
    const passed = (id) =>
      base.verdicts.some(
        (verdict) => verdict?.id === id && verdict.pass === true,
      );
    summary.base = {
      report: base.path,
      frames: Object.fromEntries(
        labels.map((label) => [label, frameOf(baseByLabel.get(label))]),
      ),
      ssrLive: passed("hdr-ssr-liveness"),
      aerialPerspectiveLive: passed("hdr-ap-liveness"),
      identity: Object.fromEntries(
        labels.map((label) => {
          const capture = baseByLabel.get(label)?.capture;
          if (!capture?.path) {
            return [
              label,
              { measured: false, reason: "the base run has no capture of it" },
            ];
          }
          const frame = baseFrame(capture);
          if (frame.measured === false) {
            return [label, frame];
          }
          return [
            label,
            {
              ...compareExactly(images.get(label), frame.image),
              baseFrame: frame.file ?? capture.path,
            },
          ];
        }),
      ),
    };
  }
  return summary;
}

const MISSING_FILE_CODES = new Set(["ENOENT", "ENOTDIR"]);

function isInsideDirectory(directory, file) {
  const relative = path.relative(path.resolve(directory), path.resolve(file));
  return (
    relative === "" ||
    (relative !== ".." &&
      !relative.startsWith(`..${path.sep}`) &&
      !path.isAbsolute(relative))
  );
}

/**
 * One base frame for the identity comparison, read once and shown to be the
 * frame the base run wrote. The file of the recorded name beside the base
 * report is tried first (a banked copy of a report carries its frames beside
 * it), then the recorded path. A candidate in one of this run's output
 * folders is never read: this run writes its frames there under the same
 * names. The first other candidate on disk is read, and its bytes must hash
 * to the sha256 the base run recorded, so a frame rewritten after the report
 * is caught by its content wherever it lies; its modification time is not
 * read, because copying a run into a bank rewrites it. The image compared is
 * decoded from the bytes that were hashed. A record without a sha256, a
 * candidate whose bytes differ, and no candidate on disk each give a reason,
 * never an image.
 *
 * @param {{path?: string, sha256?: string}} capture The base cell's record.
 * @param {{report: string, runDirectories: string[],
 *   readFile?: (file: string) => Uint8Array}} context The base report's path,
 *   this run's output folders, and the file read (injected).
 * @returns {{image: object, file: string}|{measured: false, reason: string}}
 */
export function readSsrHdrBaseFrame(
  capture,
  { report, runDirectories, readFile = (file) => fs.readFileSync(file) },
) {
  const recorded = capture?.path;
  if (typeof recorded !== "string" || recorded.length === 0) {
    return { measured: false, reason: "the base run has no capture of it" };
  }
  const recordedSha =
    typeof capture.sha256 === "string" ? capture.sha256.toLowerCase() : "";
  if (recordedSha.length === 0) {
    return {
      measured: false,
      reason: `the base record of ${recorded} carries no sha256, so its frame cannot be shown to be the one the base run wrote`,
    };
  }
  const reportDirectory = path.dirname(path.resolve(report));
  // Either separator: a report written on Windows is read anywhere.
  const name = recorded.split(/[\\/]/u).pop();
  const candidates = [
    ...new Set([
      path.join(reportDirectory, name),
      path.resolve(reportDirectory, recorded),
    ]),
  ];
  const skipped = [];
  for (const file of candidates) {
    if (
      runDirectories.some((directory) => isInsideDirectory(directory, file))
    ) {
      skipped.push(`${file} lies in this run's output folder`);
      continue;
    }
    let bytes;
    try {
      bytes = readFile(file);
    } catch (error) {
      if (MISSING_FILE_CODES.has(error?.code)) {
        skipped.push(`${file} is missing`);
        continue;
      }
      return {
        measured: false,
        reason: `${file} could not be read: ${String(error?.message ?? error)}`,
      };
    }
    const digest = createHash("sha256").update(bytes).digest("hex");
    if (digest !== recordedSha) {
      return {
        measured: false,
        reason: `${file} is not the frame the base run wrote (sha256 ${digest}, recorded ${recordedSha})`,
      };
    }
    return { image: decodePng(Buffer.from(bytes)), file };
  }
  return {
    measured: false,
    reason: `no frame the base run wrote is on disk: ${skipped.join("; ")}`,
  };
}

/**
 * The base run `--base-report` names: an `--cells hdr` receipt of this probe,
 * read before any page is staged; null without the flag. Refuses a report in
 * this run's output directory (both runs name their captures alike, so this
 * run would overwrite the frames it compares against), one that cannot be
 * read, one that is not an HDR receipt of this probe and, given this run's
 * output directory, one whose frames cannot serve
 * (`base-frames-unusable`).
 *
 * @param {{baseReport?: string}} [options] The parsed options.
 * @param {string|null} [outputDirectory] This run's output directory; null
 *   (the read at the receipt) skips the directory and frame refusals.
 * @param {(file: string) => string} [readFile] Reads the report (injected).
 * @returns {{path: string, cells: object[], verdicts: object[]}|null}
 * @throws {ProbeRefusal} See above (exit 3).
 */
export function readSsrHdrBase(
  options = {},
  outputDirectory = null,
  readFile = (file) => fs.readFileSync(file, "utf8"),
) {
  const file = options?.baseReport;
  if (!file) {
    return null;
  }
  // `path.relative` compares as the file system does (without letter case on
  // Windows).
  if (
    outputDirectory !== null &&
    path.relative(
      path.resolve(outputDirectory),
      path.resolve(path.dirname(file)),
    ) === ""
  ) {
    throw new ProbeRefusal(
      "base-report-same-output",
      `${file} sits in this run's output directory; give this run its own --output`,
      { baseReport: file, outputDirectory },
    );
  }
  let report;
  try {
    report = JSON.parse(readFile(file));
  } catch (error) {
    throw new ProbeRefusal(
      "base-report-unreadable",
      `${file}: ${String(error?.message ?? error)}`,
      { baseReport: file },
    );
  }
  if (
    report?.probe !== "ssr-water" ||
    report.cellSet !== "hdr" ||
    !Array.isArray(report.cells) ||
    !Array.isArray(report.verdicts)
  ) {
    throw new ProbeRefusal(
      "base-report-invalid",
      `${file} is not an ssr-water --cells hdr receipt`,
      { baseReport: file },
    );
  }
  if (outputDirectory !== null) {
    refuseBaseThatCannotServe(file, report.cells, outputDirectory);
  }
  return { path: file, cells: report.cells, verdicts: report.verdicts };
}

/**
 * Refuses, before any page, a base whose frames this run could not compare
 * with: every HDR capture the base records must be read by
 * {@link readSsrHdrBaseFrame} with this run's output directory excluded. A
 * base whose only frames lie where this run writes is refused before this run
 * overwrites them; one whose frames are gone or are other bytes is refused
 * before a run is spent on it.
 *
 * @param {string} file The base report's path.
 * @param {object[]} cells The base report's cell records.
 * @param {string} outputDirectory This run's output directory.
 * @throws {ProbeRefusal} `base-frames-unusable` (exit 3), naming each frame.
 */
function refuseBaseThatCannotServe(file, cells, outputDirectory) {
  const labels = new Set(SSR_WATER_HDR_CELLS.map(({ label }) => label));
  const unusable = {};
  for (const cell of cells) {
    if (labels.has(cell?.label) && cell.capture?.path) {
      const frame = readSsrHdrBaseFrame(cell.capture, {
        report: file,
        runDirectories: [outputDirectory],
      });
      if (frame.measured === false) {
        unusable[cell.label] = frame.reason;
      }
    }
  }
  const reasons = Object.entries(unusable).map(
    ([label, reason]) => `${label}: ${reason}`,
  );
  if (reasons.length > 0) {
    throw new ProbeRefusal(
      "base-frames-unusable",
      `${file} cannot serve as this run's base (${reasons.join("; ")}); bank the report with its frames beside it, or give this run its own --output`,
      { baseReport: file, outputDirectory, frames: unusable },
    );
  }
}

/**
 * The HDR run's verdicts, after the error gate's: the three cells captured one
 * frame number (`hdr-frames-pinned`); F against G and F against H each moved
 * at least one pixel past the liveness rule (`hdr-ssr-liveness`,
 * `hdr-ap-liveness`), the leg's precondition, a FAIL when either reads 0;
 * and, with a base run, `hdr-identity`: every cell equal to its namesake
 * there, pixel for pixel. Identity is NOT RUN (never a pass) unless both runs
 * are live and this run's frame numbers are pinned and equal the base's.
 *
 * @param {object} summary {@link summarizeSsrHdrCells}'s answer.
 * @param {object} [bands] {@link SSR_WATER_HDR_BANDS}.
 * @returns {object[]}
 */
export function ssrHdrVerdicts(summary, bands = SSR_WATER_HDR_BANDS) {
  const frames = Object.values(summary.frames);
  const pinned =
    frames.every((frame) => Number.isInteger(frame)) &&
    new Set(frames).size === 1;
  const live = (id, reading, controls) => {
    const pass = reading.changedPx >= bands.minLivenessChangedPx;
    return {
      id,
      pass,
      measured: reading.changedPx,
      bound: bands.minLivenessChangedPx,
      detail:
        `${controls}: ${reading.changedPx} px past a channel sum of ${reading.channelSum} (${reading.anyChangedPx} px differ at all; largest channel sum ${reading.maxChannelSum})` +
        (pass ? "" : "; the leg's precondition fails"),
    };
  };
  const ssr = live(
    "hdr-ssr-liveness",
    summary.liveness.ssr,
    "F vs G (SSR off)",
  );
  const ap = live(
    "hdr-ap-liveness",
    summary.liveness.aerialPerspective,
    "F vs H (aerial perspective off)",
  );
  const verdicts = [
    {
      id: "hdr-frames-pinned",
      pass: pinned,
      measured: summary.frames,
      detail: `frame numbers at capture: ${JSON.stringify(summary.frames)}`,
    },
    ssr,
    ap,
  ];
  const base = summary.base;
  if (base === null) {
    return verdicts;
  }
  const reasons = [];
  if (!ssr.pass) {
    reasons.push("this run's SSR liveness reads 0");
  }
  if (!ap.pass) {
    reasons.push("this run's aerial-perspective liveness reads 0");
  }
  if (!pinned) {
    reasons.push("this run's frame numbers are not pinned");
  }
  if (!base.ssrLive || !base.aerialPerspectiveLive) {
    reasons.push("the base run's liveness verdicts did not both pass");
  }
  if (JSON.stringify(base.frames) !== JSON.stringify(summary.frames)) {
    reasons.push(`the base run captured frames ${JSON.stringify(base.frames)}`);
  }
  for (const [label, row] of Object.entries(base.identity)) {
    if (!row.measured) {
      reasons.push(`${label}: ${row.reason}`);
    }
  }
  if (reasons.length > 0) {
    verdicts.push({
      id: "hdr-identity",
      pass: false,
      notRun: true,
      reason: reasons.join("; "),
      detail: `against ${base.report}`,
    });
    return verdicts;
  }
  const measured = Object.fromEntries(
    Object.entries(base.identity).map(([label, row]) => [
      label,
      row.differingPx,
    ]),
  );
  verdicts.push({
    id: "hdr-identity",
    pass: Object.values(measured).every((count) => count === 0),
    measured,
    bound: 0,
    detail: `pixels differing from ${base.report}: ${JSON.stringify(measured)}`,
  });
  return verdicts;
}

/**
 * Refuse a cell that pins its frame (`holdRenderLoop`) when the stage found a
 * frame number other than 0: the page drew before the stage, so the lake's
 * wave phase (the frame number) is not the one another run of the cell
 * captures, and comparing the frames would compare the waves.
 *
 * @param {string} label The cell's label.
 * @param {object} staged The stage's answer.
 * @throws {ProbeRefusal} `frame-not-pinned` (exit 3).
 */
export function refuseUnpinnedFrame(label, staged) {
  const frameNumber = staged?.frameNumberAtStage ?? null;
  if (frameNumber !== 0) {
    throw new ProbeRefusal(
      "frame-not-pinned",
      `${label}: the stage found frame ${frameNumber}, not 0: the page drew before the stage, so the lake's wave phase is not pinned`,
      {
        label,
        frameNumberAtStage: frameNumber,
        renderLoopHold: staged?.renderLoopHold ?? null,
      },
    );
  }
}
