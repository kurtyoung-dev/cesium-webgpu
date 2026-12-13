/**
 * A GPU resource label reduced to a class, so two runs of one build compare.
 * @purpose Pure reduction of the GPU device census's labels for the landing probe's default-identity-census verdict: a label's run-to-run parts (a GUID, a hex id or literal, a run of digits such as a tile key, a mip or slot index, a byte size or an `NxM` size) become placeholders and its words stay, a texture format, a sample count and a 2D/3D word keeping their numbers, the reduction of a census row key (`<kind>:<label>`) keeping the kind, and the per-kind count of the rows labelled `(unlabelled)`; the labels the engine can build are listed in fixtures/gpu-label-shapes.json by the search that produced it.
 * @status ACTIVE
 *
 * WHY. The engine labels a tile's buffers with the tile's key, a pooled
 * buffer with its size and a context with a GUID. One more tile loaded, or one
 * other staging size, would make a label set differ between two runs of one
 * build. Words of a label are structural (the same page builds the same
 * words) and are kept, so a resource of a new kind still reads as a new label.
 *
 * THE RULE. A number folds wherever it stands, except inside a texture
 * format (`rgba16float`, `depth24plus`, `bc7-rgba-unorm`), a sample count
 * (`_4x`, `ms=4`, `MSAA_x4`) or a dimension word (`2D`, `3D`, `2d-array`),
 * which stay as written, so a label that differs only in one of those is
 * another class. The engine builds its formats, sample counts and dimensions
 * from the page's configuration (see fixtures/gpu-label-shapes.json, kinds
 * `format` and `sample-count`), never from a tile or a pool.
 *
 * @module Tools/visual-regression/lib/landing-gpu-label-class
 */

const GUID =
  /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;
const HEX_LITERAL = /\b0x[0-9a-f]+/gi;
// A hash-like id: eight or more hex digits holding a letter and a digit.
const HEX_ID = /\b(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{8,}\b/gi;
// A number, or a hex literal already folded (its `0` is not a number).
const NUMBER = /0x\{hex\}|\d+(?:\.\d+)?/g;
const SIZE = /\{n\}(?:[x×]\{n\})+/g;

// Parts a number inside which is NOT run-to-run: a texture format, a sample
// count and a dimension word.
const FORMAT = new RegExp(
  "(?<![a-z0-9])(?:" +
    [
      "(?:r|rg|rgba|bgra)(?:8|16|32)(?:unorm|snorm|uint|sint|float)(?:-srgb)?",
      "rgb10a2(?:unorm|uint)",
      "rg11b10ufloat",
      "rgb9e5ufloat",
      "depth(?:16unorm|24plus(?:-stencil8)?|32float(?:-stencil8)?)",
      "stencil8",
      "bc[1-7]-[a-z0-9-]+",
      "etc2-[a-z0-9-]+",
      "eac-[a-z0-9-]+",
      "astc-\\d+x\\d+-[a-z-]+",
      "(?:r|rg|rgb|rgba)(?:8|16|32)(?:f|i|ui)?",
      "depth(?:16|24|32)f?(?:_stencil8)?",
    ].join("|") +
    ")(?![a-z0-9])",
  "gi",
);
const SAMPLE_COUNT =
  /(?<![\d.x])\d+x(?![0-9a-z])|(?<![a-z])(?:msaa|ms|samples?)[=_ :-]*x?\d+/gi;
const DIMENSION = /(?<!\d)[123][dD](?:-array)?(?![A-Za-z0-9])/g;
const KEPT = [FORMAT, SAMPLE_COUNT, DIMENSION];

/** The [start, end) spans of `text` whose numbers are kept as written. */
function keptSpans(text) {
  return KEPT.flatMap((pattern) =>
    [...text.matchAll(pattern)].map((m) => [m.index, m.index + m[0].length]),
  );
}

/**
 * A label with its run-to-run parts replaced: `{guid}`, `0x{hex}`, `{hex}`,
 * `{n}` for a number, `{n}x{n}` for a size; a texture format, a sample count
 * and a dimension word keep their numbers. Pure.
 *
 * @param {string} label
 * @returns {string}
 */
export function labelClass(label) {
  const folded = String(label)
    .replace(GUID, "{guid}")
    .replace(HEX_LITERAL, "0x{hex}")
    .replace(HEX_ID, "{hex}");
  const kept = keptSpans(folded);
  return folded
    .replace(NUMBER, (match, offset) =>
      match.startsWith("0x") ||
      kept.some(([from, to]) => offset >= from && offset < to)
        ? match
        : "{n}",
    )
    .replace(SIZE, "{n}x{n}");
}

/**
 * A census row key (`<kind>:<label>`) with its label reduced; the kind
 * (`texture`, `buffer`, `renderPipeline`, `computePipeline`) never holds a
 * colon, so the first colon splits them. Pure.
 *
 * @param {string} key
 * @returns {string}
 */
export function labelKeyClass(key) {
  const text = String(key);
  const colon = text.indexOf(":");
  return colon < 0
    ? labelClass(text)
    : `${text.slice(0, colon)}:${labelClass(text.slice(colon + 1))}`;
}

/** The label the census gives a resource that has none. */
export const UNLABELLED = "(unlabelled)";

/**
 * The label classes a census holds, sorted, without the `(unlabelled)` rows
 * (those are reported by kind, never compared as labels). Pure.
 *
 * @param {{byLabel?: Record<string, object>}|null|undefined} census
 * @returns {string[]}
 */
export function censusLabelClasses(census) {
  const classes = Object.keys(census?.byLabel ?? {})
    .filter((key) => !key.endsWith(`:${UNLABELLED}`))
    .map(labelKeyClass);
  return [...new Set(classes)].sort();
}

/**
 * How many resources of each kind the census created without a label. Pure.
 *
 * @param {{byLabel?: Record<string, {created?: number}>}|null|undefined} census
 * @returns {Record<string, number>} By kind, only the kinds that have some.
 */
export function unlabelledCounts(census) {
  const out = {};
  for (const [key, row] of Object.entries(census?.byLabel ?? {})) {
    const colon = key.indexOf(":");
    if (colon > 0 && key.slice(colon + 1) === UNLABELLED) {
      out[key.slice(0, colon)] = Number.isFinite(row?.created)
        ? row.created
        : 0;
    }
  }
  return out;
}
