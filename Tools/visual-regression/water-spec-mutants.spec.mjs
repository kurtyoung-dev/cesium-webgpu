// water-spec-mutants.spec.mjs — unit and inertness-mutant pins for water-spec-mutants.mjs (W5-F6).
// @purpose Pins withMutatedTreeFiles sandbox isolation/cleanup and assertBehavioralMutantTurnsRed strict AssertionError enforcement so TypeError, SyntaxError, and ERR_MODULE_NOT_FOUND never count as behavioral mutant kills, with an importMutated inertness mutant relaxing the AssertionError predicate.
// @status ACTIVE

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { withLaneTmp } from "../lib/lane-tmp.mjs";
import { importMutated } from "./lib/import-mutated.mjs";
import * as mutantsHelper from "./water-spec-mutants.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const HELPER_FILE = path.join(HERE, "water-spec-mutants.mjs");

async function runBehavioralMutantHelperContract(mod) {
  await withLaneTmp("water-spec-mutants-fixture-", async (fixtureRoot) => {
    const depAbs = path.join(fixtureRoot, "pkg", "dep.mjs");
    const modAbs = path.join(fixtureRoot, "pkg", "subject.mjs");
    fs.mkdirSync(path.dirname(modAbs), { recursive: true });
    fs.writeFileSync(depAbs, "export const SCALE = 2;\n", "utf8");
    fs.writeFileSync(
      modAbs,
      [
        'import { SCALE } from "./dep.mjs";',
        "export function computeGain(x) {",
        "  return x * SCALE + 1;",
        "}",
        "",
      ].join("\n"),
      "utf8",
    );

    // 1. withMutatedTreeFiles isolates mutations to a removed lane-tmp dir and leaves fixture untouched.
    let capturedSandboxDir = "";
    const out = await mod.withMutatedTreeFiles(
      [
        {
          file: "pkg/subject.mjs",
          replacements: [["return x * SCALE + 1;", "return x * SCALE - 1;"]],
          rewriteRelativeImports: true,
        },
      ],
      async ({ tmpDir, readSource, importModule }) => {
        capturedSandboxDir = tmpDir;
        assert.equal(fs.existsSync(tmpDir), true);
        assert.match(readSource("pkg/subject.mjs"), /SCALE - 1/);
        assert.match(readSource("pkg/dep.mjs"), /SCALE = 2/);
        const mutatedNs = await importModule("pkg/subject.mjs");
        return mutatedNs.computeGain(5);
      },
      { rootDir: fixtureRoot },
    );
    assert.equal(out, 9);
    assert.equal(
      fs.existsSync(capturedSandboxDir),
      false,
      "withMutatedTreeFiles must remove its temporary directory in finally",
    );
    assert.match(
      fs.readFileSync(modAbs, "utf8"),
      /return x \* SCALE \+ 1;/,
      "unmutated file on disk must stay untouched",
    );

    // 2. Real behavioral kill (AssertionError) resolves cleanly.
    await mod.assertBehavioralMutantTurnsRed(
      "real-assertion-kill",
      [
        {
          file: "pkg/subject.mjs",
          replacements: [["return x * SCALE + 1;", "return x * SCALE;"]],
          rewriteRelativeImports: true,
        },
      ],
      async ({ importModule }) => {
        const ns = await importModule("pkg/subject.mjs");
        assert.equal(ns.computeGain(4), 9);
      },
      { rootDir: fixtureRoot },
    );

    // 3. Surviving mutant (gate still passes on mutant) rejects with AssertionError.
    await assert.rejects(
      () =>
        mod.assertBehavioralMutantTurnsRed(
          "surviving-mutant",
          [
            {
              file: "pkg/subject.mjs",
              replacements: [
                ["return x * SCALE + 1;", "return 1 + x * SCALE;"],
              ],
              rewriteRelativeImports: true,
            },
          ],
          async ({ importModule }) => {
            const ns = await importModule("pkg/subject.mjs");
            assert.equal(ns.computeGain(4), 9);
          },
          { rootDir: fixtureRoot },
        ),
      (err) => err instanceof assert.AssertionError,
    );

    // 4. Non-AssertionError throws (TypeError, SyntaxError, ERR_MODULE_NOT_FOUND) MUST NOT count as kills!
    await assert.rejects(
      () =>
        mod.assertBehavioralMutantTurnsRed(
          "typeerror-not-a-kill",
          [
            {
              file: "pkg/subject.mjs",
              replacements: [["return x * SCALE + 1;", "return x * SCALE;"]],
              rewriteRelativeImports: true,
            },
          ],
          async ({ mutated, importModule }) => {
            const ns = await importModule("pkg/subject.mjs");
            if (mutated) {
              throw new TypeError("boom");
            }
            assert.equal(ns.computeGain(4), 9);
          },
          { rootDir: fixtureRoot },
        ),
      /typeerror-not-a-kill: behavioral gate must turn RED with AssertionError/,
      "TypeError('boom') thrown on mutant must cause assertBehavioralMutantTurnsRed to reject instead of counting as a kill",
    );

    await assert.rejects(
      () =>
        mod.assertBehavioralMutantTurnsRed(
          "syntaxerror-not-a-kill",
          [
            {
              file: "pkg/subject.mjs",
              replacements: [["return x * SCALE + 1;", "return (((;"]],
              rewriteRelativeImports: true,
            },
          ],
          async ({ importModule }) => {
            const ns = await importModule("pkg/subject.mjs");
            assert.equal(ns.computeGain(4), 9);
          },
          { rootDir: fixtureRoot },
        ),
      /syntaxerror-not-a-kill: behavioral gate must turn RED with AssertionError/,
      "SyntaxError during mutated module import must cause assertBehavioralMutantTurnsRed to reject",
    );

    const missingModErr = Object.assign(new Error("missing module"), {
      code: "ERR_MODULE_NOT_FOUND",
    });
    await assert.rejects(
      () =>
        mod.assertBehavioralMutantTurnsRed(
          "module-not-found-not-a-kill",
          [
            {
              file: "pkg/subject.mjs",
              replacements: [["return x * SCALE + 1;", "return 0;"]],
            },
          ],
          ({ mutated }) => {
            if (mutated) {
              throw missingModErr;
            }
          },
          { rootDir: fixtureRoot },
        ),
      /module-not-found-not-a-kill: behavioral gate must turn RED with AssertionError/,
      "ERR_MODULE_NOT_FOUND must cause assertBehavioralMutantTurnsRed to reject",
    );
  });
}

test("W5-F6: withMutatedTreeFiles & assertBehavioralMutantTurnsRed enforce strict AssertionError kills", async () => {
  await runBehavioralMutantHelperContract(mutantsHelper);
});

test("W5-F6 inertness mutant: relaxing the AssertionError predicate in assertBehavioralMutantTurnsRed fails with AssertionError", async () => {
  const laxMutant = await importMutated(HELPER_FILE, [
    [
      'err instanceof assert.AssertionError || err?.code === "ERR_ASSERTION"',
      "Boolean(err)",
    ],
  ]);
  await assert.rejects(
    () => runBehavioralMutantHelperContract(laxMutant),
    (err) => err instanceof assert.AssertionError,
    "accepting non-AssertionError throws as mutant kills must turn the helper spec RED with AssertionError",
  );
});
