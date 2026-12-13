/**
 * The switch-pair cells' instrument verdict and their pair manifest: the
 * `off` page beside the `on` page of one cell, so the contact sheet draws OFF
 * beside ON with the difference.
 * @purpose Verdict and manifest piece for probe-landing-cells.mjs: `switchInstrumentVerdicts` (per switch cell, renderer and run, FAIL only when the instrument is broken: the `on` page's dial did not read back as set, the `off` page did not read back the switch's default, or the two pages name the same capture file; NOT RUN when the tree has no such switch or a page took no capture; otherwise PASS, the pixel difference itself being the `variantControl` comparison's), `switchPairPages` (each `on` page with the `off` page of the same cell, renderer and run), and `writeSwitchPairManifest`, the capture-seam manifest whose BEFORE slot is the `off` page and AFTER slot the `on` page, written as `switch-pair-manifest.json` with its images in `switch-pair-images/` beside the run's ordinary manifest, which it does not touch; a run with no switch cell writes nothing.
 * @status ACTIVE
 *
 * WHY THE CAPTURE SEAM'S BUILDER. The pair manifest is
 * `lib/landing-capture-manifest.mjs`'s manifest with the `off` pages standing
 * in the base report's place: the same validators, the same sheet, the same
 * digest checks. Only the file name and the image directory differ, so the
 * ordinary manifest of the same run stays byte for byte what it was.
 *
 * NEVER ACROSS CELLS. A pair is one cell's `off` and `on` of one renderer and
 * one run; an `on` page with no such `off` page has an UNMEASURED BEFORE.
 *
 * @module Tools/visual-regression/lib/landing-switch-pairs
 */

import path from "node:path";

import { LANDING_CELLS } from "./landing-cell-table.mjs";
import { switchDialOfCell } from "./landing-switch-cells.mjs";
import { writeLandingCaptureManifestOrViolations } from "./landing-capture-manifest.mjs";

/** The pair manifest's file name, beside the ordinary manifest. */
export const SWITCH_PAIR_MANIFEST_FILE = "switch-pair-manifest.json";

/** The directory beside it that holds its images. */
export const SWITCH_PAIR_IMAGE_DIR = "switch-pair-images";

/** The two pages of a switch cell. */
export const SWITCH_PAGES = Object.freeze({ OFF: "off", ON: "on" });

const switchOf = (record) => switchDialOfCell(LANDING_CELLS[record?.cell]);

/**
 * The page records of switch cells. Pure.
 *
 * @param {object[]} pages
 * @returns {object[]}
 */
export function switchPagesOf(pages) {
  return (pages ?? []).filter((record) => switchOf(record) !== null);
}

/**
 * The `off` page that pairs with an `on` page: the same cell, renderer and
 * run. Pure.
 *
 * @param {object[]} pages
 * @param {object} on An `on` page record.
 * @returns {object|undefined}
 */
function offPageFor(pages, on) {
  return pages.find(
    (record) =>
      record.page === SWITCH_PAGES.OFF &&
      record.cell === on.cell &&
      record.renderer === on.renderer &&
      record.run === on.run,
  );
}

/**
 * Each switch cell's `on` page with its `off` page. Pure.
 *
 * @param {object[]} pages Page records of a run.
 * @returns {Array<{cell: string, renderer: string, run: number, on: object,
 *   off: object|null}>}
 */
export function switchPairPages(pages) {
  const records = switchPagesOf(pages);
  return records
    .filter((record) => record.page === SWITCH_PAGES.ON)
    .map((on) => ({
      cell: on.cell,
      renderer: on.renderer,
      run: on.run,
      on,
      off: offPageFor(records, on) ?? null,
    }));
}

const shown = (value) =>
  value === undefined ? "undefined" : JSON.stringify(value);

/**
 * One pair's instrument verdict. Pure.
 *
 * @param {{cell: string, renderer: string, run: number, on: object,
 *   off: object|null}} pair
 * @returns {{id: string, pass: boolean, notRun?: boolean, reason?: string}}
 */
function instrumentVerdict(pair) {
  const dial = switchOf(pair.on);
  const id = `${pair.cell}:${pair.renderer}:run${pair.run}:switch-instrument`;
  const row = pair.on.stage?.dials?.[dial.name];
  if (!row || row.present === false) {
    return {
      id,
      pass: false,
      notRun: true,
      reason: `NOT RUN: the tree has no ${dial.name} (${row?.reason ?? pair.on.notRun ?? "no read-back"})`,
    };
  }
  if (!Object.is(row.observed, dial.on)) {
    return {
      id,
      pass: false,
      reason: `the on page's ${dial.name} reads ${shown(row.observed)} after the dial asked for ${shown(dial.on)}`,
    };
  }
  if (!pair.off) {
    return {
      id,
      pass: false,
      notRun: true,
      reason: "NOT RUN: no off page of this cell, renderer and run",
    };
  }
  const read = pair.off.switchRead?.[dial.name];
  if (!read || read.present !== true || !Object.is(read.observed, dial.off)) {
    return {
      id,
      pass: false,
      reason: `the off page's ${dial.name} reads ${shown(read?.observed)}, not the default ${shown(dial.off)}`,
    };
  }
  const onShot = pair.on.capture?.path;
  const offShot = pair.off.capture?.path;
  if (typeof onShot === "string" && onShot === offShot) {
    return {
      id,
      pass: false,
      reason: `the on and off pages name the same capture file ${onShot}`,
    };
  }
  if (pair.on.notRun || pair.off.notRun || !onShot || !offShot) {
    return {
      id,
      pass: false,
      notRun: true,
      reason: `NOT RUN: ${pair.on.notRun ?? pair.off.notRun ?? "a page took no capture"}`,
    };
  }
  return {
    id,
    pass: true,
    dial: dial.name,
    on: row.observed,
    off: read.observed,
  };
}

/**
 * The instrument verdict of every switch pair of a run; none for a run with
 * no switch cell. Pure.
 *
 * @param {object[]} pages
 * @returns {Array<{id: string, pass: boolean, notRun?: boolean,
 *   reason?: string}>}
 */
export function switchInstrumentVerdicts(pages) {
  return switchPairPages(pages).map(instrumentVerdict);
}

/**
 * The `off` pages renamed to `on`, so the capture seam's builder, which pairs
 * a base page with the page of the same cell, renderer and name, takes the
 * `off` page as BEFORE. Pure.
 *
 * @param {Array<{off: object|null}>} pairs {@link switchPairPages}' answer.
 * @returns {object[]}
 */
function offPagesAsBase(pairs) {
  return pairs
    .filter((pair) => pair.off !== null)
    .map((pair) => ({ ...pair.off, page: SWITCH_PAGES.ON }));
}

/**
 * Write the pair manifest of a run with switch cells. Nothing is written, and
 * null comes back, for a run without one.
 *
 * @param {object} inputs As `writeLandingCaptureManifestOrViolations`'s, with
 *   `pages` the run's page records (every cell) and `origin` the run's own.
 * @returns {{path: string|null, written: boolean, violations: string[],
 *   files: string[]}|null}
 */
export function writeSwitchPairManifest({ pages, origin, ...inputs }) {
  const pairs = switchPairPages(pages);
  if (pairs.length === 0) {
    return null;
  }
  return writeLandingCaptureManifestOrViolations({
    ...inputs,
    pages: pairs.map((pair) => pair.on),
    baseReport: {
      pages: offPagesAsBase(pairs),
      origin,
      generatedAt: inputs.generatedAt,
    },
    origins: { AFTER: origin, BEFORE: origin },
    entryLabel: "Switch pair (BEFORE: off, AFTER: on) of",
    imageDir: SWITCH_PAIR_IMAGE_DIR,
    manifestFile: SWITCH_PAIR_MANIFEST_FILE,
  });
}

/**
 * The receipt field of the switch pairs: `{switchPairs: {manifest}}` for a
 * run with a switch cell, `{}` otherwise, so no other report changes shape.
 *
 * @param {object} inputs {@link writeSwitchPairManifest}'s inputs.
 * @returns {{switchPairs?: object}}
 */
export function switchPairReceiptField(inputs) {
  if (!inputs.outputDirectory) {
    return {};
  }
  const manifest = writeSwitchPairManifest(inputs);
  if (manifest === null) {
    return {};
  }
  return {
    switchPairs: {
      manifest,
      sheet: manifest.written
        ? `node Tools/visual-regression/contact-sheet.mjs --manifest ${path.join(inputs.outputDirectory, SWITCH_PAIR_MANIFEST_FILE)}`
        : null,
    },
  };
}
