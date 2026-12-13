// @purpose Adapts the frozen line-oriented WGSL preprocessor fixture to the fourth define word so differential specs can compare the template-cached preprocessor against it over the whole corpus.
// @status ACTIVE
//
// The fixture (`fixtures/shader-preprocessor/line-oriented.ts.txt`) is frozen
// and predates `ShaderDefineExt2`; the corpus branches on names in that word,
// and the fixture's lo-word resolver throws on them. The oracle gains the word
// exactly as it carries the third: one more resolver import, one more mask
// argument, and one more probe ahead of the existing ones. Each anchor must
// occur once, so a changed fixture fails here instead of compiling into a
// different oracle.

import assert from "node:assert/strict";

const EXT2_REWRITES = Object.freeze([
  [
    "  resolveDefineBitExt,\n",
    "  resolveDefineBitExt,\n  resolveDefineBitExt2,\n",
  ],
  [
    "  definesExt: number = 0,\n): string {",
    "  definesExt: number = 0,\n  definesExt2: number = 0,\n): string {",
  ],
  [
    "        if (extBit !== undefined) {",
    "        const ext2Bit = resolveDefineBitExt2(flag);\n" +
      "        if (ext2Bit !== undefined) {\n" +
      "          conditionWasTrue = (definesExt2 & ext2Bit) !== 0;\n" +
      "        } else if (extBit !== undefined) {",
  ],
]);

/**
 * The line-oriented fixture with the fourth define word.
 *
 * @param {string} fixture The fixture source, LF or CRLF.
 * @returns {string} The LF oracle source with the fourth word.
 */
export function withExt2Word(fixture) {
  let source = fixture.replaceAll("\r\n", "\n");
  for (const [anchor, replacement] of EXT2_REWRITES) {
    assert.equal(
      source.split(anchor).length - 1,
      1,
      `line-oriented oracle anchor: ${anchor}`,
    );
    source = source.replace(anchor, replacement);
  }
  return source;
}
