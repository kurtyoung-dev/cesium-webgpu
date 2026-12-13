// probe-fleet-contract.spec.mjs — AUTHORING-TIME enforcement of the probe
// machine-safety contract. Pure Node: no browser, no network, no GPU.
// @purpose Authoring-time probe safety contract: every probe must carry watchdog + try/finally close; mutant-tested detectors, shrink-only allowlist.
// @status ACTIVE
//
// THE GAP THIS CLOSES. `DEFERRED_WORK.md`'s 2026-08-07 machine-safety sweep
// found 11 of 34 recently-added probes with NO watchdog, 5 of them also closing
// the browser outside any `try/finally`, and filed the real residual in its own
// words: "the sweep was manual, so the next batch of probes can reintroduce it.
// A source-anchor spec over `Tools/visual-regression/probe-*.mjs` requiring both
// constructs would close it permanently." This is that spec.
//
// HOW IT IS SUPPOSED TO FEEL. A NEW probe that ships without a watchdog fails
// this spec. An OLD probe that already shipped without one is in
// `lib/probe-fleet-contract-allowlist.mjs` with a one-line reason. Repairing an
// old probe requires deleting its allowlist row in the same change, because the
// spec also asserts every allowlisted probe STILL violates — the list can only
// shrink. That ratchet is the whole design: an allowlist that can silently
// accumulate is the mechanism it was meant to replace.
//
// WHY THE DETECTORS ARE MUTANT-TESTED FIRST. This repo has repeatedly paid for
// instruments that could not fail: a probe reading a field name that does not
// exist, a gate differencing a metric pinned at its bound, a reachability
// assertion naming a variable held at zero. A source-anchor spec is exactly that
// shape of instrument, so the analyzer is run against synthetic sources that
// SHOULD trip it before it is ever run against the fleet, and the fleet
// assertions are paired with a MUTATION control that strips the watchdog out of
// a copy of a compliant probe's source and requires the violation to reappear.
//
// CRLF: this repo checks out with `core.autocrlf=true`. `blankNonCode`
// normalizes line endings before any offset arithmetic; assertions here never
// anchor on a bare "\n".

import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  analyzeGateLibrarySource,
  analyzeProbeSource,
  blankNonCode,
  browserIdentifiers,
  codeWithTokenLiterals,
  finallyBodies,
  findExitSites,
  FLEET_EXEMPTIONS,
  fleetExemption,
  gateStructuralExitViolations,
  gateVerdictExitBindingViolations,
  hasStructuralTier,
  hasWatchdog,
  innermostGuard,
  launchesBrowserByBehaviour,
  launchesThroughRuntime,
  matchBrace,
  scanEndsInCode,
  selectFleetByBehaviour,
  stringLiteralSpans,
  structuralRoutedToTwo,
  verdictExitViolations,
} from "./lib/probe-fleet-contract.mjs";
import { PROBE_CONTRACT_ALLOWLIST } from "./lib/probe-fleet-contract-allowlist.mjs";
import {
  BEHAVIOUR_ALLOWLIST_BASELINE,
  BEHAVIOUR_FLEET_ALLOWLIST,
} from "./lib/probe-fleet-behaviour-allowlist.mjs";
import { PROHIBITED_READER_ALLOWLIST } from "./lib/prohibited-reader-allowlist.mjs";
import { analyzePageScopeClosures } from "./lib/page-scope-closure.mjs";
import { analyzeProhibitedReader } from "./lib/prohibited-reader-rule.mjs";
import {
  analyzeRuntimeGovernance,
  censusRuntimeGovernance,
  governanceRatchetFindings,
} from "./lib/probe-runtime-governance.mjs";
import {
  parseRuntimeTag,
  RUNTIME_MODULE,
} from "./lib/runtime-residency-contract.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));

// `.spec.mjs` files are browser-free guards, not probes — and this file is
// itself named `probe-fleet-contract.spec.mjs`, so a naive `probe-*.mjs` glob
// puts the spec in its own fleet and reports itself as a violator.
const probeFiles = readdirSync(HERE)
  .filter(
    (f) =>
      f.startsWith("probe-") && f.endsWith(".mjs") && !f.endsWith(".spec.mjs"),
  )
  .sort();

const readProbe = (name) => readFileSync(join(HERE, name), "utf8");

// F4 applies the pixel-acquisition rule to both direct probes and shared
// libraries. A helper can fan one invalid reader out to many otherwise-clean
// probes, so `lib/` is part of the rule's source population, not an exemption.
const prohibitedReaderLibraryFiles = readdirSync(join(HERE, "lib"))
  .filter((name) => name.endsWith(".mjs"))
  .map((name) => `lib/${name}`)
  .sort();
const prohibitedReaderFiles = [
  ...probeFiles,
  ...prohibitedReaderLibraryFiles,
].sort();
const readProhibitedReaderFile = (name) =>
  readFileSync(join(HERE, name), "utf8");

// The other half of the thin-probe/fat-lib architecture: `lib/*-gate.mjs` is
// where the S5 shards decide both the verdict and the exit code it leaves with.
const gateLibraryFiles = readdirSync(join(HERE, "lib"))
  .filter((f) => f.endsWith("-gate.mjs"))
  .sort();

const readGateLibrary = (name) => readFileSync(join(HERE, "lib", name), "utf8");

/** Analysis caches parse each source once, not once per assertion. */
const analyses = new Map();
for (const f of probeFiles) {
  analyses.set(f, analyzeProbeSource(readProbe(f)));
}

const PROHIBITED_READER_KIND = "prohibited-live-canvas-reader";
const prohibitedReaderAnalyses = new Map();
for (const f of prohibitedReaderFiles) {
  prohibitedReaderAnalyses.set(
    f,
    analyzeProhibitedReader(readProhibitedReaderFile(f)),
  );
}

/**
 * Compute the fleet and ratchet findings from injectable analysis results.
 * The real assertions and their mutation controls share this path.
 */
function prohibitedReaderFindings(names, analysisByName, allowlist) {
  const allowlisted = new Set(Object.keys(allowlist));
  const present = new Set(names);
  const violationsFor = (name) => analysisByName.get(name)?.violations ?? [];

  return {
    offenders: names.flatMap((name) => {
      const violations = violationsFor(name);
      if (allowlisted.has(name) || violations.length === 0) {
        return [];
      }
      return [
        `${name}: ${violations
          .map((violation) => `${violation.kind} at line ${violation.line}`)
          .join("; ")}`,
      ];
    }),
    gone: Object.keys(allowlist).filter((name) => !present.has(name)),
    repaired: Object.keys(allowlist).filter(
      (name) =>
        present.has(name) &&
        !violationsFor(name).some(
          (violation) => violation.kind === PROHIBITED_READER_KIND,
        ),
    ),
  };
}

/**
 * Whether a probe reaches a structural exit tier, following the ONE hop into
 * its own extracted verdict module.
 *
 * The fleet's two reference implementations both put the fold in `lib/`:
 * `probe-celestial-gates.mjs` exits through `EXIT_CODE.STRUCTURAL` and
 * `probe-c11-205-lifecycle-v2.mjs` through `combined.exitCode` computed in
 * `lib/c11-205-evidence.mjs`. A source anchor that reads only the probe file
 * would report the two probes that DEFINE the pattern as not having it.
 *
 * Watchdog and close-in-`finally` are deliberately NOT resolved this way — both
 * must live in the process that owns the browser.
 *
 * @param {string} name Probe file name.
 * @returns {boolean} True when the probe or its local lib declares exit 3.
 */
function declaresStructuralExitDeep(name) {
  if (analyses.get(name)?.declaresStructuralExit) {
    return true;
  }
  const source = readProbe(name).replaceAll("\r\n", "\n");
  const imports = [
    ...source.matchAll(/from\s*["'](\.\/lib\/[\w.-]+\.mjs)["']/g),
  ];
  for (const [, rel] of imports) {
    const abs = resolve(HERE, rel);
    let text;
    try {
      text = readFileSync(abs, "utf8");
    } catch {
      continue;
    }
    if (
      /\bexitCode\s*:\s*3\b/.test(text) ||
      analyzeProbeSource(text).declaresStructuralExit
    ) {
      return true;
    }
  }
  return false;
}

// ---------------------------------------------------------------------------
// Fixtures: the minimum shape of a compliant probe, and the ways it goes wrong.
// ---------------------------------------------------------------------------

const COMPLIANT = `
import { chromium } from "playwright";
const WATCHDOG_MS = 420_000;
const watchdog = setTimeout(() => {
  console.error("watchdog fired");
  process.exit(2);
}, WATCHDOG_MS);
watchdog.unref?.();
const browser = await chromium.launch({ channel: "msedge" });
let structural = [];
try {
  const page = await browser.newPage();
  await page.goto("http://localhost:8080/");
} finally {
  await browser.close();
}
clearTimeout(watchdog);
if (structural.length > 0) {
  process.exit(3);
}
process.exit(0);
`;

const NO_WATCHDOG = COMPLIANT.replace(
  /const watchdog = setTimeout\([\s\S]*?\}, WATCHDOG_MS\);\nwatchdog\.unref\?\.\(\);\n/,
  "",
).replace("clearTimeout(watchdog);\n", "");

const CLOSE_OUTSIDE_FINALLY = COMPLIANT.replace(
  "} finally {\n  await browser.close();\n}",
  "}\nawait browser.close();",
);

const NEVER_CLOSES = COMPLIANT.replace("  await browser.close();\n", "");

const STRUCTURAL_TO_TWO = COMPLIANT.replace(
  "if (structural.length > 0) {\n  process.exit(3);\n}",
  "if (structural.length > 0) {\n  process.exit(2);\n}\nprocess.exit(3);",
);

/**
 * A `setTimeout` that yields rather than exits is NOT a watchdog. Probes are
 * full of these (`await new Promise((r) => setTimeout(r, 0))`), and a detector
 * that counts them would certify the whole fleet as compliant.
 */
const YIELD_TIMEOUT_ONLY = NO_WATCHDOG.replace(
  'await page.goto("http://localhost:8080/");',
  'await page.goto("http://localhost:8080/");\n  await new Promise((r) => setTimeout(r, 0));\n  await new Promise((r) => { setTimeout(() => { r(); }, 16); });',
);

/**
 * The word "watchdog" in a comment or a printed string is not a watchdog. The
 * pinned weather probes print `STRUCTURAL: ...` from their exception handler,
 * which is what made a naive text scan report them as contract violators.
 */
const PROSE_ONLY = `
import { chromium } from "playwright";
// This probe has a watchdog and calls process.exit(2) on timeout.
const browser = await chromium.launch();
console.error("watchdog fired after 420000 ms; process.exit(2)");
/* setTimeout(() => { process.exit(2); }, 1000); */
await browser.close();
`;

// ---------------------------------------------------------------------------
// A. The analyzer's own primitives
// ---------------------------------------------------------------------------

test("A1: blankNonCode preserves length and offsets", () => {
  const src = 'const a = 1; // x\nconst b = "hello";\n/* c */\n';
  const out = blankNonCode(src);
  assert.equal(out.length, src.replaceAll("\r\n", "\n").length);
  assert.equal(
    out.split("\n").length,
    src.replaceAll("\r\n", "\n").split("\n").length,
  );
  assert.ok(out.includes("const a = 1;"));
  assert.ok(!out.includes("hello"));
});

test("A2: blankNonCode erases comment and string interiors", () => {
  const out = blankNonCode(PROSE_ONLY);
  assert.ok(
    !/process\.exit/.test(out),
    "commented/quoted exits must be erased",
  );
});

test("A3: blankNonCode keeps template-literal EXPRESSIONS as code", () => {
  // `${...}` holes are real code; a probe can (and does) call helpers there.
  const out = blankNonCode("const s = `a ${process.exit(2)} b`;");
  assert.ok(/process\.exit/.test(out));
});

test("A4: matchBrace pairs nested blocks", () => {
  const s = "{ a { b } c }";
  assert.equal(matchBrace(s, 0), s.length - 1);
  assert.equal(matchBrace(s, 4), 8);
  assert.equal(matchBrace("a", 0), -1);
});

test("A5: findExitSites reads both exit forms and their code expressions", () => {
  const sites = findExitSites(
    blankNonCode(
      "process.exit(2); process.exitCode = pass ? 0 : 1; process.exit(structural ? 3 : 0);",
    ),
  );
  assert.equal(sites.length, 3);
  assert.equal(sites[0].expression, "2");
  assert.equal(sites[1].expression, "pass ? 0 : 1");
  assert.equal(sites[2].expression, "structural ? 3 : 0");
});

test("A5b: hasWatchdog needs a TERMINATING timer, not any timer", () => {
  assert.equal(
    hasWatchdog(blankNonCode("setTimeout(() => { process.exit(2); }, 1000);")),
    true,
  );
  assert.equal(
    hasWatchdog(
      blankNonCode("setTimeout(function () { process.exitCode = 2; }, 1000);"),
    ),
    true,
  );
  assert.equal(hasWatchdog(blankNonCode("setTimeout(resolve, 0);")), false);
  assert.equal(
    hasWatchdog(blankNonCode("setTimeout(() => { render(); }, 16);")),
    false,
  );
});

test("A5c: structuralRoutedToTwo distinguishes blindness from a crash", () => {
  assert.equal(
    structuralRoutedToTwo(
      blankNonCode("if (structural.length) { process.exit(2); }"),
    ).length,
    1,
  );
  assert.equal(
    structuralRoutedToTwo(blankNonCode("if (fatal) { process.exit(2); }"))
      .length,
    0,
  );
  assert.equal(
    structuralRoutedToTwo(blankNonCode("process.exit(laneBlind ? 2 : 0);"))
      .length,
    1,
  );
});

test("A6: browserIdentifiers finds the launched handle, not every variable", () => {
  assert.deepEqual(
    browserIdentifiers(
      blankNonCode("const decoderBrowser = await chromium.launch();"),
    ),
    ["decoderBrowser"],
  );
  assert.deepEqual(browserIdentifiers(blankNonCode("const x = 1;")), [
    "browser",
  ]);
});

test("A7: finallyBodies extracts only real finally blocks", () => {
  const bodies = finallyBodies(
    blankNonCode("try { a(); } finally { b(); }\nconst finallyish = 1;"),
  );
  assert.equal(bodies.length, 1);
  assert.ok(bodies[0].includes("b()"));
});

test("A8: innermostGuard returns the tightest enclosing condition", () => {
  const code = blankNonCode("if (outer) { if (inner) { process.exit(2); } }");
  const site = findExitSites(code)[0];
  assert.equal(innermostGuard(code, site.index).trim(), "inner");
});

test("A9: innermostGuard returns null for an unguarded site", () => {
  const code = blankNonCode("process.exit(2);");
  assert.equal(innermostGuard(code, findExitSites(code)[0].index), null);
});

test("A10: stringLiteralSpans reads the verdict out of a template hole", () => {
  // This is where the fleet actually spells its per-leg verdicts, so a span
  // reader that stopped at the outer backtick would see no PASS and no FAIL.
  const spans = stringLiteralSpans(
    'console.log(`(A) renders: ${ok ? "PASS" : "FAIL"}`);',
  );
  const contents = spans.map((s) => s.content);
  assert.ok(contents.includes("PASS"), `no PASS span: ${contents}`);
  assert.ok(contents.includes("FAIL"), `no FAIL span: ${contents}`);
  // The outer literal contributes its own text with the hole blanked, so the
  // identifiers inside `${…}` cannot be mistaken for printed words.
  const outer = contents.find((c) => c.includes("(A) renders:"));
  assert.ok(outer !== undefined);
  assert.ok(!/\bok\b/.test(outer), `hole leaked into printed text: ${outer}`);
});

test("A11: a regex literal with an unpaired quote does not blind the scanner", () => {
  // A regex may legally carry a lone quote. Read as a string opener it puts the
  // scanner into string mode for the whole REST OF THE FILE, and every
  // construct below reads as absent — which is how one real probe's
  // `process.exit` and another's `browser.close` disappeared from the census.
  const src = [
    'const PATTERNS = [/Destroyed texture \\[Texture "GlobeDepth-DepthCopy/];',
    "const pass = PATTERNS.length === 1;",
    "process.exit(pass ? 0 : 1);",
    "",
  ].join("\n");
  assert.equal(scanEndsInCode(src), true);
  const sites = findExitSites(blankNonCode(src));
  assert.equal(sites.length, 1);
  assert.equal(sites[0].expression, "pass ? 0 : 1");
});

test("A11b: division is still division, and a quoted exit is still quoted", () => {
  // The control for A11: a scanner that treats every `/` as a regex opener
  // would swallow the code between two divisions, and one that treats regex
  // bodies as code would resurrect the exits A2 requires it to erase.
  const divided =
    "const half = total / 2;\nconst r = (a + b) / c;\nprocess.exit(1);\n";
  assert.equal(scanEndsInCode(divided), true);
  assert.equal(findExitSites(blankNonCode(divided)).length, 1);
  const quoted = 'const hint = "call process.exit(1) yourself";\n';
  assert.deepEqual(findExitSites(blankNonCode(quoted)), []);
  const inRegex = "const re = /process\\.exit\\(1\\)/;\n";
  assert.deepEqual(findExitSites(blankNonCode(inRegex)), []);
});

test("A12 mutant: an unterminated string is reported, not papered over", () => {
  // scanEndsInCode is the canary for A11's failure mode, so it has to be able
  // to say no.
  assert.equal(scanEndsInCode('const s = "never closed;\n'), false);
  assert.equal(scanEndsInCode("const s = 1;\n"), true);
});

// ---------------------------------------------------------------------------
// B. Mutants — every rule stated once, then run against the wrong implementation
// ---------------------------------------------------------------------------

test("B1: the compliant fixture has ZERO violations", () => {
  const a = analyzeProbeSource(COMPLIANT);
  assert.deepEqual(a.violations, []);
  assert.equal(a.launchesBrowser, true);
  assert.equal(a.hasWatchdog, true);
  assert.equal(a.closeInFinally, true);
  assert.equal(a.declaresStructuralExit, true);
});

test("B2 mutant: a removed watchdog is detected", () => {
  const a = analyzeProbeSource(NO_WATCHDOG);
  assert.equal(a.hasWatchdog, false);
  assert.ok(a.violations.includes("no watchdog"));
});

test("B3 mutant: close moved out of finally is detected", () => {
  const a = analyzeProbeSource(CLOSE_OUTSIDE_FINALLY);
  assert.equal(a.closesBrowser, true);
  assert.equal(a.closeInFinally, false);
  assert.ok(a.violations.includes("browser.close outside finally"));
});

test("B4 mutant: a browser that is never closed is detected", () => {
  const a = analyzeProbeSource(NEVER_CLOSES);
  assert.ok(a.violations.includes("never closes the browser"));
});

test("B5 mutant: yield-shaped setTimeout is NOT counted as a watchdog", () => {
  // The over-permissive detector this guards against would report the entire
  // fleet compliant, since almost every probe yields via setTimeout somewhere.
  const a = analyzeProbeSource(YIELD_TIMEOUT_ONLY);
  assert.equal(a.hasWatchdog, false, "a yielding timer is not a watchdog");
});

test("B6 mutant: watchdog/exit prose in comments and strings is NOT the construct", () => {
  const a = analyzeProbeSource(PROSE_ONLY);
  assert.equal(a.hasWatchdog, false);
  assert.deepEqual(a.exitCodes, []);
});

test("B7 mutant: structural routed to exit 2 is detected", () => {
  const a = analyzeProbeSource(STRUCTURAL_TO_TWO);
  assert.equal(a.structuralRoutedToTwo.length, 1);
  assert.ok(a.violations.includes("structural routed to exit 2"));
});

test("B8: an EXCEPTION routed to exit 2 is correct and must NOT be flagged", () => {
  // This is the shape every pinned weather probe uses. Flagging it would make
  // the rule unfollowable — 2 is exactly where a thrown error belongs.
  const src = `
import { chromium } from "playwright";
const watchdog = setTimeout(() => { process.exit(2); }, 1000);
const browser = await chromium.launch();
let fatal = null;
let structural = [];
try { await browser.newPage(); } catch (error) { fatal = error; } finally { await browser.close(); }
if (fatal) { console.error("STRUCTURAL: " + fatal); process.exit(2); }
if (structural.length > 0) { process.exit(3); }
process.exit(0);
`;
  const a = analyzeProbeSource(src);
  assert.deepEqual(a.structuralRoutedToTwo, []);
  assert.deepEqual(a.violations, []);
});

test("B9: a probe that launches nothing is out of scope entirely", () => {
  const a = analyzeProbeSource("const x = 1;\nprocess.exit(0);\n");
  assert.equal(a.launchesBrowser, false);
  assert.deepEqual(a.violations, []);
});

test("B9b: hasStructuralTier accepts all four spellings the fleet uses", () => {
  const forms = {
    "literal exit": "process.exit(3);",
    "folded exit expression": "process.exitCode = structural ? 3 : 0;",
    "named constant": "process.exit(EXIT_CODE.STRUCTURAL);",
    "guarded return": "if (structural.length > 0) { return 3; }",
    "blind ternary": "const exitCode = laneBlind ? 3 : 0;",
    "lib verdict object": "return { verdict: 'STRUCTURAL', exitCode: 3 };",
  };
  for (const [label, src] of Object.entries(forms)) {
    assert.equal(
      hasStructuralTier(blankNonCode(src)),
      true,
      `missed: ${label}`,
    );
  }
});

test("B9c mutant: an UNGUARDED literal 3 is not a structural tier", () => {
  // The over-permissive detector this guards against would keep reporting the
  // tier as present after somebody deleted it, which is what an anchor exists
  // to prevent.
  assert.equal(hasStructuralTier(blankNonCode("const three = 3;")), false);
  assert.equal(
    hasStructuralTier(blankNonCode("function f() { return 3; }")),
    false,
  );
  assert.equal(
    hasStructuralTier(blankNonCode("const n = retries ? 3 : 0;")),
    false,
  );
  assert.equal(
    hasStructuralTier(blankNonCode("if (fatal) { return 3; }")),
    false,
    "an exception guard is exit 2's business, not a structural tier",
  );
});

test("B10 mutant rejection: every mutant is caught by at least one rule", () => {
  for (const [name, src] of [
    ["NO_WATCHDOG", NO_WATCHDOG],
    ["CLOSE_OUTSIDE_FINALLY", CLOSE_OUTSIDE_FINALLY],
    ["NEVER_CLOSES", NEVER_CLOSES],
    ["STRUCTURAL_TO_TWO", STRUCTURAL_TO_TWO],
    ["YIELD_TIMEOUT_ONLY", YIELD_TIMEOUT_ONLY],
  ]) {
    assert.ok(
      analyzeProbeSource(src).violations.length > 0,
      `mutant ${name} escaped every rule`,
    );
  }
});

// ---------------------------------------------------------------------------
// B'. The verdict-exit rule — a printed FAIL must be able to leave non-zero
// ---------------------------------------------------------------------------

/** The canonical shape: legs printed, verdict printed, verdict exited. */
const VERDICT_BOUND = [
  "const pass = renders && noErrs;",
  'console.log(`(A) renders: ${renders ? "PASS" : "FAIL"}`);',
  'console.log(pass ? "GATE PASS" : "GATE FAIL");',
  "process.exit(pass ? 0 : 1);",
  "",
].join("\n");

/** The defect: the verdict is computed, printed, and then dropped. */
const VERDICT_DROPPED = VERDICT_BOUND.replace(
  "process.exit(pass ? 0 : 1);\n",
  "",
);

/** The subtler defect: the only non-zero exit sits ABOVE the verdict. */
const VERDICT_EXIT_ABOVE = [
  "if (fatal) {",
  "  process.exit(2);",
  "}",
  'console.log(pass ? "GATE PASS" : "GATE FAIL");',
  "",
].join("\n");

/** Correct: an exitCode ASSIGNMENT applies wherever in the file it sits. */
const VERDICT_EXITCODE_ABOVE = [
  "process.exitCode = pass ? 0 : 1;",
  'console.log(pass ? "GATE PASS" : "GATE FAIL");',
  "",
].join("\n");

/** A per-item status column on a diagnostic dump is not a verdict. */
const DIAGNOSTIC_LABELS = [
  "for (const r of results) {",
  '  const status = r.error ? "CONSTRUCT-FAIL" : r.slow ? "PRIM-FAIL" : "OK";',
  "  console.log(status);",
  "}",
  "",
].join("\n");

test("B11: a verdict bound to an exit is clean", () => {
  assert.deepEqual(verdictExitViolations(VERDICT_BOUND), []);
  assert.deepEqual(analyzeProbeSource(VERDICT_BOUND).verdictExitViolations, []);
});

test("B12 mutant: a printed verdict with no non-zero exit is detected", () => {
  assert.deepEqual(verdictExitViolations(VERDICT_DROPPED), [
    "prints a PASS/FAIL verdict but no exit path can be non-zero",
  ]);
});

test("B13 mutant: a non-zero exit ABOVE the verdict does not carry it", () => {
  // `exit(2)` on a fatal branch is correct and stays; it just says nothing
  // about the verdict printed after it, which still leaves with status 0.
  assert.deepEqual(verdictExitViolations(VERDICT_EXIT_ABOVE), [
    "the last FAIL verdict print is followed by no non-zero exit",
  ]);
});

test("B14: process.exitCode above the print DOES carry the verdict", () => {
  // Position-independent by construction: the process leaves with whatever the
  // assignment last set, so demanding it appear below the print would be a
  // false rule that forces authors to move correct code.
  assert.deepEqual(verdictExitViolations(VERDICT_EXITCODE_ABOVE), []);
});

test("B15: a diagnostic dump with FAIL labels is NOT a verdict", () => {
  // Adoption of the exit-code contract is a maintainer ruling, so this rule
  // must fire on probes that took a POSITION (they print both outcomes), never
  // on probes that merely tabulate per-item status.
  assert.deepEqual(verdictExitViolations(DIAGNOSTIC_LABELS), []);
});

test("B16 mutant: FAIL in a comment or a regex is not a printed verdict", () => {
  const prose = [
    "// prints PASS or FAIL depending on the run",
    "/* FAIL means the gate is red, PASS means green */",
    "const re = /PASS|FAIL/;",
    "",
  ].join("\n");
  assert.deepEqual(verdictExitViolations(prose), []);
});

test("B17 mutant: exit(0) after the verdict is not an exit code", () => {
  const zeroOnly = `${VERDICT_DROPPED}process.exit(0);\n`;
  assert.deepEqual(verdictExitViolations(zeroOnly), [
    "prints a PASS/FAIL verdict but no exit path can be non-zero",
  ]);
});

// ---------------------------------------------------------------------------
// C. The fleet
// ---------------------------------------------------------------------------

/**
 * The C1 census over injectable analyses, so the fleet assertion and its
 * mutation control share one path.
 *
 * A probe launches when it calls Playwright's `.launch(` itself OR hands the
 * launch to `runProbe` in `lib/probe-runtime.mjs`. Counting only the first form
 * made the census a measure of how much of the fleet the probe-kit harvest had
 * not reached yet: at d6143f3915 the 643 probes split 587 direct, 49 runtime,
 * 7 launching nothing (direct alone 0.913 of the fleet), and moving the voxel
 * family's eleven probes onto the runtime took direct alone to 576 (0.896), red
 * with the analyzer unchanged. Both forms together are 636 at either tree.
 *
 * The runtime half is pinned to a second, independent source: the probes that
 * launch through `runProbe`, read from code, must be exactly the probes that
 * declare `@runtime lib/probe-runtime.mjs` in their header.
 *
 * @param {string[]} names Probe file names.
 * @param {(name: string) => {launchesBrowser: boolean, launchesViaRuntime: boolean}} analysisOf Analysis lookup.
 * @returns {{direct: number, runtime: number, launching: number, findings: string[]}} Counts and every way the census misses its shape.
 */
function launchCensus(names, analysisOf) {
  const direct = names.filter((f) => analysisOf(f).launchesBrowser);
  const runtime = names.filter((f) => analysisOf(f).launchesViaRuntime);
  const launching = names.filter(
    (f) => analysisOf(f).launchesBrowser || analysisOf(f).launchesViaRuntime,
  );
  const runtimeSet = new Set(runtime);
  const declared = names.filter(
    (f) => parseRuntimeTag(readProbe(f)).value === RUNTIME_MODULE,
  );
  const declaredSet = new Set(declared);
  const findings = [];
  if (!(launching.length > names.length * 0.9)) {
    findings.push(
      `the analyzer stopped recognising Playwright launches: ${launching.length} of ${names.length} probes launch (${direct.length} directly, ${runtime.length} through ${RUNTIME_MODULE})`,
    );
  }
  const unseen = declared.filter((f) => !runtimeSet.has(f));
  if (unseen.length > 0) {
    findings.push(
      `declare @runtime ${RUNTIME_MODULE} but no runProbe launch was recognised: ${unseen.join(", ")}`,
    );
  }
  const undeclared = runtime.filter((f) => !declaredSet.has(f));
  if (undeclared.length > 0) {
    findings.push(
      `launch through runProbe without declaring @runtime ${RUNTIME_MODULE}: ${undeclared.join(", ")}`,
    );
  }
  return {
    direct: direct.length,
    runtime: runtime.length,
    launching: launching.length,
    findings,
  };
}

test("C1: the fleet is non-empty and the census matches the recorded shape", () => {
  assert.ok(probeFiles.length > 500, `only ${probeFiles.length} probes found`);
  const census = launchCensus(probeFiles, (f) => analyses.get(f));
  console.log(
    `[C1] fleet census: ${probeFiles.length} probes, ${census.direct} launch directly, ` +
      `${census.runtime} through ${RUNTIME_MODULE}, ` +
      `${probeFiles.length - census.launching} launch nothing`,
  );
  assert.deepEqual(census.findings, []);
});

test("C1a: a runProbe launch is recognised from code, not from text", () => {
  const launches = [
    [
      'import { ProbeRefusal, runProbe } from "./lib/probe-runtime.mjs";',
      "process.exitCode = await runProbe(descriptor);",
    ],
    [
      "import {",
      "  isEntryPoint,",
      "  runProbe,",
      '} from "./lib/probe-runtime.mjs";',
      "if (isEntryPoint(import.meta.url)) {",
      "  process.exitCode = await runProbe(descriptor);",
      "}",
    ],
    [
      'import { runProbe as run } from "../lib/probe-runtime.mjs";',
      "await run(descriptor);",
    ],
    [
      'import * as runtime from "./lib/probe-runtime.mjs";',
      "await runtime.runProbe(descriptor);",
    ],
  ];
  for (const lines of launches) {
    const source = lines.join("\r\n");
    assert.equal(launchesThroughRuntime(source), true, source);
    const a = analyzeProbeSource(source);
    assert.equal(a.launchesViaRuntime, true, source);
    // The browser is the runtime's, so the per-probe watchdog and
    // finally-close rules stay with it and are not owed here.
    assert.equal(a.launchesBrowser, false, source);
    assert.deepEqual(a.violations, [], source);
  }

  const notLaunches = [
    // Only the runtime's helpers.
    [
      'import { parseProbeArgs } from "./lib/probe-runtime.mjs";',
      "const args = parseProbeArgs(process.argv);",
    ],
    // Imported, never called.
    [
      'import { runProbe } from "./lib/probe-runtime.mjs";',
      "export const descriptor = { runProbe };",
    ],
    // The call is in a comment.
    [
      'import { runProbe } from "./lib/probe-runtime.mjs";',
      "// await runProbe(descriptor);",
    ],
    // The call is printed text.
    [
      'import { runProbe } from "./lib/probe-runtime.mjs";',
      'console.log("await runProbe(descriptor)");',
    ],
    // A different module that happens to export the same name.
    [
      'import { runProbe } from "./lib/probe-runtime-shim.mjs";',
      "await runProbe(descriptor);",
    ],
    // The specifier appears only in a comment.
    [
      '// import { runProbe } from "./lib/probe-runtime.mjs";',
      'import { runProbe } from "./lib/other.mjs";',
      "await runProbe(descriptor);",
    ],
    // A method of something else.
    [
      'import { runProbe } from "./lib/probe-runtime.mjs";',
      "await harness.runProbe(descriptor);",
    ],
  ];
  for (const lines of notLaunches) {
    const source = lines.join("\n");
    assert.equal(launchesThroughRuntime(source), false, source);
    assert.equal(analyzeProbeSource(source).launchesViaRuntime, false, source);
  }
});

test("C1b MUTATION control: an inert launch detector turns the census red", async () => {
  // Each detector is made UNREACHABLE in a copy of the analyzer, not deleted,
  // and the real fleet is censused through the copy. Both halves must be
  // load-bearing: the runtime half on its own (the declared set no longer
  // matches) and the direct half on its own (the ratio falls under its bar).
  const contractSource = readFileSync(
    join(HERE, "lib", "probe-fleet-contract.mjs"),
    "utf8",
  ).replaceAll("\r\n", "\n");
  const relativeImport = 'from "../../lib/purpose-header.mjs"';
  const loadMutant = async (anchor, replacement) => {
    assert.equal(
      contractSource.split(anchor).length - 1,
      1,
      `the mutation anchor is gone — re-point this control at the live code: ${anchor}`,
    );
    const mutated = contractSource.replace(anchor, replacement);
    assert.equal(mutated.split(relativeImport).length - 1, 1);
    const loadable = mutated.replace(
      relativeImport,
      `from ${JSON.stringify(pathToFileURL(join(HERE, "..", "lib", "purpose-header.mjs")).href)}`,
    );
    return import(
      `data:text/javascript;base64,${Buffer.from(loadable).toString("base64")}`
    );
  };
  const censusUnder = (mutant) => {
    const mutantAnalyses = new Map(
      probeFiles.map((f) => [f, mutant.analyzeProbeSource(readProbe(f))]),
    );
    return launchCensus(probeFiles, (f) => mutantAnalyses.get(f));
  };

  const real = launchCensus(probeFiles, (f) => analyses.get(f));
  assert.deepEqual(real.findings, []);
  assert.ok(real.runtime > 0, "the real fleet has no runtime launches");

  const runtimeAnchor = "  return callees.some((callee) =>";
  const inertRuntime = censusUnder(
    await loadMutant(
      runtimeAnchor,
      `  return false && callees.some((callee) =>`,
    ),
  );
  assert.equal(inertRuntime.runtime, 0);
  assert.ok(
    inertRuntime.findings.some((f) =>
      f.startsWith(`declare @runtime ${RUNTIME_MODULE} but no runProbe`),
    ),
    `the inert runtime detector left the census green: ${inertRuntime.findings}`,
  );

  const directAnchor = "  const launchesBrowser =\n";
  const inertDirect = censusUnder(
    await loadMutant(
      directAnchor,
      "  const launchesBrowser = false;\n  const launchesBrowserInert =\n",
    ),
  );
  assert.equal(inertDirect.direct, 0);
  assert.equal(inertDirect.runtime, real.runtime);
  assert.ok(
    inertDirect.findings.some((f) =>
      f.startsWith("the analyzer stopped recognising Playwright launches"),
    ),
    `the inert direct detector left the census green: ${inertDirect.findings}`,
  );
});

test("C2: every non-allowlisted probe satisfies the contract", () => {
  const offenders = [];
  for (const f of probeFiles) {
    if (Object.hasOwn(PROBE_CONTRACT_ALLOWLIST, f)) {
      continue;
    }
    const a = analyses.get(f);
    if (a.violations.length > 0) {
      offenders.push(`${f}: ${a.violations.join("; ")}`);
    }
  }
  assert.deepEqual(
    offenders,
    [],
    `New probes must carry a watchdog (setTimeout -> process.exit) and close the
browser inside a finally. Add the constructs; do NOT add the probe to
lib/probe-fleet-contract-allowlist.mjs — that list is closed and shrink-only.
Offenders:\n  ${offenders.join("\n  ")}`,
  );
});

test("C3: the allowlist is a RATCHET — no stale entries, no repaired entries", () => {
  const present = new Set(probeFiles);
  const gone = [];
  const repaired = [];
  for (const name of Object.keys(PROBE_CONTRACT_ALLOWLIST)) {
    if (!present.has(name)) {
      gone.push(name);
      continue;
    }
    if (analyses.get(name).violations.length === 0) {
      repaired.push(name);
    }
  }
  assert.deepEqual(
    gone,
    [],
    `allowlist names files that no longer exist: ${gone}`,
  );
  assert.deepEqual(
    repaired,
    [],
    `these probes now satisfy the contract and MUST be deleted from the allowlist
in the same change that repaired them: ${repaired.join(", ")}`,
  );
});

test("C4: every allowlist entry carries a one-line reason", () => {
  for (const [name, reason] of Object.entries(PROBE_CONTRACT_ALLOWLIST)) {
    assert.equal(typeof reason, "string", `${name} has no reason`);
    assert.ok(
      reason.trim().length >= 20,
      `${name}'s reason is not a reason: ${reason}`,
    );
    assert.ok(!reason.includes("\n"), `${name}'s reason spans lines`);
    assert.match(
      reason,
      /added \d{4}-\d{2}-\d{2}/,
      `${name}'s reason must record when the probe was added`,
    );
  }
});

test("C5: the allowlist names the exact violations each probe still has", () => {
  // A reason that says "no watchdog" for a probe whose only defect is the
  // `finally` is a stale record, and a reader triaging the list would fix the
  // wrong thing. Every named construct must actually be missing.
  const mismatched = [];
  for (const [name, reason] of Object.entries(PROBE_CONTRACT_ALLOWLIST)) {
    const actual = analyses.get(name)?.violations ?? [];
    for (const v of actual) {
      if (!reason.includes(v)) {
        mismatched.push(`${name}: has "${v}" which the reason omits`);
      }
    }
    for (const claim of [
      "no watchdog",
      "browser.close outside finally",
      "never closes the browser",
      "structural routed to exit 2",
    ]) {
      if (reason.includes(claim) && !actual.includes(claim)) {
        mismatched.push(
          `${name}: reason claims "${claim}" which is no longer true`,
        );
      }
    }
  }
  assert.deepEqual(mismatched, [], mismatched.join("\n"));
});

test("C6: no probe declaring the 0/1/2/3 contract routes structural to exit 2", () => {
  // Unlike C2 this rule is NOT allowlisted. Conflating "the lane could not see
  // its subject" with "the harness broke" is a verdict defect, not inherited
  // machine-safety debt, and the fleet is currently clean of it.
  const offenders = probeFiles.filter((f) => {
    const a = analyses.get(f);
    return a.declaresStructuralExit && a.structuralRoutedToTwo.length > 0;
  });
  assert.deepEqual(offenders, []);
});

test("C7: the probes that DO implement the exit-3 contract keep implementing it", () => {
  // Anchored, not enumerated as a requirement: `PROBE-FLEET-EXIT3-CONTRACT-
  // ADOPTION` is a maintainer ruling, so this spec must not push adoption. It
  // only forbids a silent REGRESSION in the probes that already adopted.
  const adopted = [
    "probe-celestial-gates.mjs",
    "probe-sun-shadow-gate.mjs",
    "probe-c11-205-lifecycle-v2.mjs",
    "probe-cloud-shadows-polar.mjs",
    "probe-scene-snap.mjs",
    "probe-csm-soft-shadow.mjs",
    "probe-cold-optics-hq.mjs",
    "probe-logdepth-payoff.mjs",
    "probe-env-skybox-stars.mjs",
    "probe-skybox-star-modulation.mjs",
  ];
  for (const name of adopted) {
    assert.ok(analyses.get(name), `${name} is missing from the fleet`);
    assert.equal(
      declaresStructuralExitDeep(name),
      true,
      `${name} lost its exit-3 structural tier`,
    );
  }
});

test("C8 MUTATION control: stripping a compliant probe's watchdog is detected", () => {
  // The fleet assertions above pass trivially if the analyzer cannot see a
  // violation. Take a probe that is compliant TODAY, delete its watchdog from a
  // copy of its source, and require the violation to come back.
  const donor = probeFiles.find((f) => {
    const a = analyses.get(f);
    return a.violations.length === 0 && a.hasWatchdog && a.closeInFinally;
  });
  assert.ok(donor, "no compliant probe left to mutate");
  const src = readProbe(donor).replaceAll("\r\n", "\n");
  // Replace EVERY `setTimeout`, for the reason C9 gives about `finally`: a
  // donor whose FIRST timer is a yield-shaped `setTimeout(resolve, 0)` — which
  // `hasWatchdog` correctly refuses to count (A5b) — has its harmless timer
  // mutated and its real watchdog left standing, and the control then passes
  // while asserting nothing. That is the shape this whole file exists to
  // prevent, and it went unnoticed until a donor with that ordering appeared.
  const mutated = src.replaceAll(/setTimeout\(/g, "queueMicrotask(");
  assert.notEqual(mutated, src, `${donor}: mutation did not apply`);
  const a = analyzeProbeSource(mutated);
  assert.equal(
    a.hasWatchdog,
    false,
    `${donor}: watchdog survived its own removal`,
  );
  assert.ok(a.violations.includes("no watchdog"));
});

test("C9 MUTATION control: moving a close out of finally is detected", () => {
  const donor = probeFiles.find((f) => {
    const a = analyses.get(f);
    return a.violations.length === 0 && a.closeInFinally;
  });
  assert.ok(donor, "no compliant probe left to mutate");
  const src = readProbe(donor).replaceAll("\r\n", "\n");
  // Replace EVERY `finally` — several probes have three, and mutating only the
  // first leaves the close still inside a surviving one, which would make this
  // control pass for the wrong reason.
  const mutated = src.replaceAll(/\bfinally\b/g, "catch (mutantError)");
  assert.notEqual(mutated, src, `${donor}: mutation did not apply`);
  const a = analyzeProbeSource(mutated);
  assert.equal(
    a.closeInFinally,
    false,
    `${donor}: finally survived its own removal`,
  );
});

test("C10: every probe that prints a verdict can leave with a non-zero code", () => {
  // NOT allowlisted, and deliberately so. A probe that prints GATE FAIL and
  // exits 0 does not merely fail to attribute a red — it reports one as GREEN
  // to every runner that scores by exit code, which is worse than printing
  // nothing at all. The fleet is clean of it, so the rule holds with no
  // exemptions and a new probe inherits the requirement automatically.
  const offenders = [];
  for (const f of probeFiles) {
    const v = analyses.get(f).verdictExitViolations;
    if (v.length > 0) {
      offenders.push(`${f}: ${v.join("; ")}`);
    }
  }
  assert.deepEqual(
    offenders,
    [],
    `A probe that prints PASS/FAIL must carry that verdict in its exit status:
0 pass, 1 gate fail, 2 the harness broke, 3 structural. Bind the verdict to
process.exit (or process.exitCode); do NOT delete the printed verdict to satisfy
this rule. Offenders:\n  ${offenders.join("\n  ")}`,
  );
});

test("C11 MUTATION control: deleting a probe's exits brings the violation back", () => {
  // C10 passes trivially if the rule cannot see a violation in real source.
  // Take a probe that prints a verdict and carries it TODAY, delete the exits
  // from a copy, and require the violation to reappear.
  const donor = probeFiles.find((f) => {
    const src = readProbe(f);
    return (
      /GATE (?:PASS|FAIL)/.test(src) &&
      analyses.get(f).verdictExitViolations.length === 0 &&
      analyses.get(f).exitCodes.length > 0
    );
  });
  assert.ok(donor, "no verdict-printing probe left to mutate");
  const src = readProbe(donor).replaceAll("\r\n", "\n");
  // `recordVerdict` is not a prefix or a superstring of the construct being
  // removed: the detector matches `process.exit` / `process.exitCode`, and
  // neither survives inside the replacement.
  const mutated = src.replaceAll("process.exit", "recordVerdict");
  assert.notEqual(mutated, src, `${donor}: mutation did not apply`);
  assert.ok(
    !/process\.exit/.test(mutated),
    `${donor}: an exit survived its own removal`,
  );
  assert.deepEqual(verdictExitViolations(mutated), [
    "prints a PASS/FAIL verdict but no exit path can be non-zero",
  ]);
});

test("C12 MUTATION control: the rule keys on the VERDICT, not on the exits", () => {
  // The converse direction. A probe with no exits and no verdict is silent —
  // adding ONLY the verdict print must make it speak, which proves C10 is not
  // secretly asserting "every probe must exit".
  const donor = probeFiles.find((f) => {
    const a = analyses.get(f);
    return (
      a.exitCodes.length === 0 &&
      a.verdictExitViolations.length === 0 &&
      !/\bFAIL\b/.test(readProbe(f))
    );
  });
  assert.ok(donor, "no exit-free diagnostic probe left to mutate");
  const src = readProbe(donor).replaceAll("\r\n", "\n");
  assert.deepEqual(verdictExitViolations(src), []);
  const mutated = `${src}\nconsole.log(ok ? "GATE PASS" : "GATE FAIL");\n`;
  assert.deepEqual(verdictExitViolations(mutated), [
    "prints a PASS/FAIL verdict but no exit path can be non-zero",
  ]);
});

// ---------------------------------------------------------------------------
// D. Gate libraries — the exit semantics the probe rules cannot see
// ---------------------------------------------------------------------------
//
// A probe whose only exit is `process.exitCode = artifact.exitCode` satisfies
// every rule in sections A-C while its gate library maps a verdict tier to
// whatever number it likes. That is not hypothetical: one library routed
// STRUCTURAL to 2, making a lane that could not see its subject
// indistinguishable from a crashed harness, and the contract stayed green
// because it never opened the file.

/** The mapping exactly as it shipped, and the reason the veto had to go. */
const GATE_STRUCTURAL_TO_TWO = [
  "export function exitCodeForShardStatus(status) {",
  '  if (status === "PASS") return 0;',
  '  if (status === "FAIL") return 1;',
  '  if (status === "STRUCTURAL" || status === "ERROR") return 2;',
  "  throw new RangeError(`unknown status ${String(status)}`);",
  "}",
  "",
].join("\n");

/** The repaired mapping: the two tiers separate again. */
const GATE_STRUCTURAL_TO_THREE = GATE_STRUCTURAL_TO_TWO.replace(
  '  if (status === "STRUCTURAL" || status === "ERROR") return 2;',
  [
    '  if (status === "ERROR") return 2;',
    '  if (status === "STRUCTURAL") return 3;',
  ].join("\n"),
);

test("D1: the analyzer restores tier NAMES without restoring prose", () => {
  // A gate spells its tiers as strings, which `blankNonCode` erases on purpose
  // so printed prose cannot be mistaken for code. The gate view has to see
  // `"STRUCTURAL"` and still not see a sentence that contains the word.
  const src = [
    'const tier = status === "STRUCTURAL" ? 3 : 0;',
    'const note = "the STRUCTURAL tier used to be 2 which was wrong";',
    "",
  ].join("\n");
  const view = codeWithTokenLiterals(src);
  assert.equal(view.length, src.length, "the view must preserve offsets");
  assert.ok(/=== "STRUCTURAL"/.test(view), "tier name was not restored");
  assert.ok(
    !/used to be/.test(view),
    `prose leaked into the gate view: ${view}`,
  );
});

test("D2: every spelling of a STRUCTURAL-to-2 mapping is detected", () => {
  const forms = {
    "guard, unbraced, as shipped": GATE_STRUCTURAL_TO_TWO,
    "guard, braced": 'if (status === "STRUCTURAL") {\n  return 2;\n}\n',
    "frozen table": "const t = Object.freeze({ ERROR: 2, STRUCTURAL: 2 });\n",
    "quoted table key": 'const t = { "STRUCTURAL": 2 };\n',
    conditional: 'const code = status === "STRUCTURAL" ? 2 : 0;\n',
  };
  for (const [label, src] of Object.entries(forms)) {
    assert.ok(
      gateStructuralExitViolations(src).length > 0,
      `missed a STRUCTURAL-to-2 mapping: ${label}`,
    );
  }
});

test("D3: correct mappings and exception guards are NOT flagged", () => {
  // The rule must be followable. Exit 2 is exactly where a thrown error
  // belongs, a lowercase `structural` local is a reason list rather than a tier
  // name, and a tier chain that puts STRUCTURAL at 3 is the shape being asked
  // for — flagging any of them would make the contract unusable.
  const clean = [
    GATE_STRUCTURAL_TO_THREE,
    "const t = Object.freeze({ PASS: 0, FAIL: 1, ERROR: 2, STRUCTURAL: 3 });\n",
    'const c = status === "STRUCTURAL" ? 3 : status === "ERROR" ? 2 : 0;\n',
    "if (fatal) {\n  return 2;\n}\n",
    "if (structural.length > 0) {\n  return 2;\n}\n",
    '// STRUCTURAL: 2 is what the defect looked like\nconst n = "STRUCTURAL: 2";\n',
  ];
  for (const src of clean) {
    assert.deepEqual(
      gateStructuralExitViolations(src),
      [],
      `false positive on:\n${src}`,
    );
  }
});

test("D4: a verdict whose exit code is a bare literal is detected", () => {
  assert.equal(
    gateVerdictExitBindingViolations(
      'const a = { status: "ERROR", exitCode: 2 };\n',
    ).length,
    1,
  );
  assert.deepEqual(
    gateVerdictExitBindingViolations(
      'const a = { status: "ERROR", exitCode: exitCodeForShardStatus("ERROR") };\n',
    ),
    [],
  );
  // A record that merely HAS an exit code is not a verdict: a subprocess result
  // carries one and must not be dragged into the status mapping.
  assert.deepEqual(
    gateVerdictExitBindingViolations(
      "const child = { exitCode: 0, signal: null, timedOut: false };\n",
    ),
    [],
  );
});

test("D5: every gate library satisfies the exit-semantics contract", () => {
  assert.ok(
    gateLibraryFiles.length > 10,
    `only ${gateLibraryFiles.length} gate libraries found`,
  );
  const offenders = [];
  for (const f of gateLibraryFiles) {
    const a = analyzeGateLibrarySource(readGateLibrary(f));
    if (a.violations.length > 0) {
      offenders.push(`lib/${f}: ${a.violations.join("; ")}`);
    }
  }
  assert.deepEqual(
    offenders,
    [],
    `A gate library owns the exit code its probe leaves with. STRUCTURAL is 3
("the lane could not see its subject"), never 2 ("the harness broke"), and a
verdict's exit code must be derived from the status mapping rather than typed
in. There is NO allowlist for this rule.\nOffenders:\n  ${offenders.join("\n  ")}`,
  );
});

test("D6 MUTATION control: re-introducing STRUCTURAL-to-2 turns D5 red", () => {
  // D5 passes trivially if the rule cannot see the defect in real source. Take
  // the gate that actually shipped the defect, put the mapping back in a copy,
  // and require the violation to reappear. `exitCodeForShardStatus` is neither
  // a prefix nor a superstring of anything the detector matches on, so the
  // control cannot pass by accidentally leaving the repaired form behind.
  const donor = "c12-29-s5-custom-ellipsoid-gate.mjs";
  const src = readGateLibrary(donor).replaceAll("\r\n", "\n");
  assert.deepEqual(
    analyzeGateLibrarySource(src).violations,
    [],
    `${donor} is not clean to begin with`,
  );
  const mutated = `${src}\n${GATE_STRUCTURAL_TO_TWO}`;
  assert.notEqual(mutated, src, `${donor}: mutation did not apply`);
  const a = analyzeGateLibrarySource(mutated);
  assert.ok(
    a.violations.includes("structural routed to exit 2"),
    `${donor}: the mapping survived its own re-introduction`,
  );
  assert.equal(a.structuralRoutedToTwo[0].form, "guard");
});

test("D7 MUTATION control: unbinding a verdict's exit code turns D5 red", () => {
  // The converse direction, over the gate that publishes an ERROR artifact:
  // replace its derived exit code with the number it happens to equal today and
  // require the rule to notice that the mapping is no longer consulted.
  const donor = "c12-29-s5-replacement-device-gate.mjs";
  const src = readGateLibrary(donor).replaceAll("\r\n", "\n");
  const bound = 'exitCode: exitCodeForC1229S5ReplacementStatus("ERROR"),';
  assert.ok(src.includes(bound), `${donor}: no bound verdict exit to unbind`);
  const mutated = src.replace(bound, "exitCode: 2,");
  const a = analyzeGateLibrarySource(mutated);
  assert.ok(
    a.violations.includes("verdict exit code is a bare literal"),
    `${donor}: the unbound literal was not detected`,
  );
});

test("D8: the gate libraries the S5 probes import all declare a mapping", () => {
  // Anchored, not enumerated as a requirement: the rule above is only load-
  // bearing for libraries that actually own an exit code, so if these stopped
  // declaring one the D5 sweep would go quietly vacuous.
  for (const name of [
    "c12-29-s5-custom-ellipsoid-gate.mjs",
    "c12-29-s5-dense-cost-gate.mjs",
    "c12-29-s5-multiview-gate.mjs",
    "c12-29-s5-replacement-device-gate.mjs",
    "c12-29-s5-svs-footprint-gate.mjs",
    "c12-29-s5-terrain-selection-gate.mjs",
  ]) {
    assert.ok(gateLibraryFiles.includes(name), `${name} is missing`);
    assert.equal(
      analyzeGateLibrarySource(readGateLibrary(name)).declaresStatusExitMapping,
      true,
      `${name} no longer declares a status/exit mapping`,
    );
  }
});

test("C13: the scanner reaches the end of every probe still reading code", () => {
  // The analyzer reports what it cannot see as ABSENT, so a scan that dies
  // mid-file manufactures violations below the wound and hides real ones. A
  // source file cannot legally end inside a string, which makes this cheap to
  // assert and impossible to satisfy by accident.
  const blind = probeFiles.filter((f) => !scanEndsInCode(readProbe(f)));
  assert.deepEqual(
    blind,
    [],
    `the source scanner went blind partway through: ${blind.join(", ")}`,
  );
});

test("F4: the prohibited-reader population includes probes and shared libraries", () => {
  assert.equal(
    prohibitedReaderFiles.length,
    probeFiles.length + prohibitedReaderLibraryFiles.length,
  );
  assert.ok(
    prohibitedReaderLibraryFiles.includes("lib/celestial-capture-harness.mjs"),
    "the shared celestial acquisition path fell out of reader-rule scope",
  );
  assert.ok(
    prohibitedReaderLibraryFiles.includes("lib/weather-probe-pinning.mjs"),
    "a known inherited library reader fell out of reader-rule scope",
  );
  assert.equal(prohibitedReaderAnalyses.size, prohibitedReaderFiles.length);
});

test("C14: every non-allowlisted source avoids the prohibited reader", () => {
  const { offenders } = prohibitedReaderFindings(
    prohibitedReaderFiles,
    prohibitedReaderAnalyses,
    PROHIBITED_READER_ALLOWLIST,
  );
  assert.deepEqual(
    offenders,
    [],
    `drawImage of a live scene canvas is prohibited because it can read an
invalidated swap-chain texture. Use an element screenshot or the sanctioned
same-task capture helper; do NOT add a new allowlist row.
Offenders:\n  ${offenders.join("\n  ")}`,
  );
});

test("C15: the prohibited-reader allowlist has no stale entries", () => {
  const { gone, repaired } = prohibitedReaderFindings(
    prohibitedReaderFiles,
    prohibitedReaderAnalyses,
    PROHIBITED_READER_ALLOWLIST,
  );
  assert.deepEqual(
    gone,
    [],
    `prohibited-reader allowlist names files that no longer exist: ${gone}`,
  );
  assert.deepEqual(
    repaired,
    [],
    `these files no longer use the prohibited reader and MUST be deleted from
the allowlist in the same change that repaired them: ${repaired.join(", ")}`,
  );
});

test("C16: every prohibited-reader allowlist entry carries a reason", () => {
  for (const [name, reason] of Object.entries(PROHIBITED_READER_ALLOWLIST)) {
    assert.equal(typeof reason, "string", `${name} has no reason`);
    assert.ok(
      reason.trim().length >= 20,
      `${name}'s reason is not a reason: ${reason}`,
    );
    assert.doesNotMatch(reason, /[\r\n]/u, `${name}'s reason spans lines`);
    assert.match(
      reason,
      /live scene canvas.*drawImage/u,
      `${name}'s reason does not name the prohibited reader`,
    );
    assert.match(
      reason,
      /added \d{4}-\d{2}-\d{2}/u,
      `${name}'s reason must record when the probe was added`,
    );
  }
});

test("C17: the allowlist names the exact violation each probe still has", () => {
  const mismatched = [];
  for (const name of Object.keys(PROHIBITED_READER_ALLOWLIST)) {
    const actual = prohibitedReaderAnalyses.get(name)?.violations ?? [];
    if (
      !actual.some((violation) => violation.kind === PROHIBITED_READER_KIND)
    ) {
      mismatched.push(`${name}: no ${PROHIBITED_READER_KIND} violation`);
    }
    for (const violation of actual) {
      if (violation.kind !== PROHIBITED_READER_KIND) {
        mismatched.push(`${name}: unexpected ${violation.kind} violation`);
      }
    }
  }
  assert.deepEqual(mismatched, [], mismatched.join("\n"));
});

test("C18 MUTATION control: a fabricated new violator turns C14 red", () => {
  const donor = prohibitedReaderFiles.find(
    (name) =>
      !Object.hasOwn(PROHIBITED_READER_ALLOWLIST, name) &&
      prohibitedReaderAnalyses.get(name).violations.length === 0,
  );
  assert.ok(donor, "no clean non-allowlisted source left to mutate");
  const source = readProhibitedReaderFile(donor).replaceAll("\r\n", "\n");
  const mutated = `${source}
const readerMutationCanvas = scene.canvas;
readerMutationContext.drawImage(readerMutationCanvas, 0, 0);
`;
  const mutatedAnalysis = analyzeProhibitedReader(mutated);
  assert.ok(
    mutatedAnalysis.violations.some(
      (violation) => violation.kind === PROHIBITED_READER_KIND,
    ),
    `${donor}: fabricated reader mutation did not bite`,
  );
  const mutatedAnalyses = new Map(prohibitedReaderAnalyses).set(
    donor,
    mutatedAnalysis,
  );
  const { offenders } = prohibitedReaderFindings(
    prohibitedReaderFiles,
    mutatedAnalyses,
    PROHIBITED_READER_ALLOWLIST,
  );
  assert.equal(offenders.length, 1, offenders.join("\n"));
  assert.match(
    offenders[0],
    new RegExp(`^${donor}: ${PROHIBITED_READER_KIND}`),
  );
});

test("C19 MUTATION control: a repaired allowlist row turns C15 red", () => {
  const donor = Object.keys(PROHIBITED_READER_ALLOWLIST)[0];
  assert.ok(donor, "the prohibited-reader allowlist has no mutation donor");
  const source = readProhibitedReaderFile(donor).replaceAll("\r\n", "\n");
  const mutated = source.replaceAll("drawImage", "drawFrozenImage");
  assert.notEqual(mutated, source, `${donor}: repair mutation did not apply`);
  const mutatedAnalysis = analyzeProhibitedReader(mutated);
  assert.ok(
    !mutatedAnalysis.violations.some(
      (violation) => violation.kind === PROHIBITED_READER_KIND,
    ),
    `${donor}: prohibited reader survived the repair mutation`,
  );
  const mutatedAnalyses = new Map(prohibitedReaderAnalyses).set(
    donor,
    mutatedAnalysis,
  );
  const { repaired } = prohibitedReaderFindings(
    prohibitedReaderFiles,
    mutatedAnalyses,
    PROHIBITED_READER_ALLOWLIST,
  );
  assert.deepEqual(repaired, [donor]);
});

// ---------------------------------------------------------------------------
// G. The page-scope closure rule
//
// `page.evaluate(fn)` ships `fn.toString()`, not `fn`. A callback that
// references a Node binding therefore raises `ReferenceError` on the first line
// that reaches it, and nothing before that line runs. The rule was doctrine in
// three places and was still violated on 2026-08-24 by
// `probe-eclipse-cloud-response.mjs`, whose own header comment stated it two
// thousand lines above the call that broke it. Doctrine did not hold; this does.
//
// SCOPE. Probes AND `lib/`, the same population the F4 prohibited-reader rule
// uses, and for the same stated reason: a shared harness can fan one leak out
// to every probe that imports it. Callbacks defined in a third module — the
// `errorGateInit` shape, shipped by roughly seventy probes — are followed
// through the import and analyzed in THEIR own scope, so widening the directory
// walk further would buy nothing.
//
// COST. Roughly 10-13 s for ~720 files / ~13.6 MB / ~2,400 call sites: pure CPU
// over source text, no browser, no network, no GPU, and deterministic. It is
// the most expensive tooth in this file and is worth it — the defect it catches
// costs a full commissioning run and produces no report at all.
// ---------------------------------------------------------------------------

const pageScopeFiles = [...probeFiles, ...prohibitedReaderLibraryFiles].sort();

/** Fixtures for the analyzer's own self-test, as text — no filesystem. */
const PAGE_SCOPE_HELPER = [
  "export const HELPER_CONST = 7;",
  "export function initFn() {",
  "  window.__x = HELPER_CONST;",
  "}",
  "export function cleanInit() {",
  "  window.__y = 1;",
  "}",
  "export const SETUP_TEXT = `window.__z = 1;`;",
  "",
].join("\n");

const PAGE_SCOPE_FIXTURES = {
  inline: {
    leaks: ["OUTER"],
    source: [
      "const OUTER = 3;",
      "const page = {};",
      "await page.evaluate(() => {",
      "  return OUTER + 1;",
      "});",
      "",
    ].join("\n"),
  },
  byIdentifier: {
    leaks: ["HELPER_CONST"],
    source: [
      'import { HELPER_CONST } from "./helper.mjs";',
      "const RUN = async () => {",
      "  const deep = () => HELPER_CONST;",
      "  return deep();",
      "};",
      "const page = {};",
      "await page.evaluate(RUN, {});",
      "",
    ].join("\n"),
  },
  acrossImport: {
    leaks: ["HELPER_CONST"],
    source: [
      'import { initFn } from "./helper.mjs";',
      "const page = {};",
      "await page.addInitScript(initFn);",
      "",
    ].join("\n"),
  },
  forwarded: {
    leaks: ["SCALE"],
    source: [
      "const SCALE = 2;",
      "const page = {};",
      "const apply = async (fn) => page.evaluate(fn);",
      "await apply(() => SCALE * 2);",
      "",
    ].join("\n"),
  },
  enclosingFunction: {
    leaks: ["local"],
    source: [
      "const page = {};",
      "async function run() {",
      "  const local = 5;",
      "  return page.evaluate(() => local + 1);",
      "}",
      "await run();",
      "",
    ].join("\n"),
  },
  // The negative controls. Each of these is a shape a careless detector reports,
  // and each is CORRECT code: a page alias that is not a page, a self-recursive
  // named function expression whose name is rebound when the page re-parses it,
  // an argument passed in rather than closed over, and the prescribed
  // ship-source-as-TEXT form.
  clean: {
    leaks: [],
    source: [
      'import { cleanInit, SETUP_TEXT } from "./helper.mjs";',
      "const page = {};",
      "const CFG = { a: 1 };",
      "await page.addInitScript(cleanInit);",
      "await page.evaluate(SETUP_TEXT);",
      "await page.evaluate((cfg) => cfg.a, CFG);",
      "await page.evaluate(function NAMED(n) {",
      "  return n > 0 ? NAMED(n - 1) : 0;",
      "}, 3);",
      "const tideModel = { evaluate: (t) => t };",
      "tideModel.evaluate(CFG);",
      "",
    ].join("\n"),
  },
};

const readPageScopeFixtureImport = (specifier) =>
  specifier === "./helper.mjs" ? PAGE_SCOPE_HELPER : null;

function analyzeFixture(name, analyze) {
  return analyze(PAGE_SCOPE_FIXTURES[name].source, {
    path: `${name}.mjs`,
    readImport: readPageScopeFixtureImport,
  });
}

test("G1: the closure analyzer detects every leak shape and no clean shape", () => {
  for (const [name, fixture] of Object.entries(PAGE_SCOPE_FIXTURES)) {
    const result = analyzeFixture(name, analyzePageScopeClosures);
    assert.ok(result.parsed, `${name}: fixture did not parse`);
    assert.deepEqual(
      result.findings.map((finding) => finding.name).sort(),
      [...fixture.leaks].sort(),
      `${name}: ${JSON.stringify(result.violations)}`,
    );
    assert.deepEqual(
      result.unresolvedCallbacks,
      [],
      `${name}: the analyzer stopped understanding a callback`,
    );
  }
});

test("G2: a leak is reported with the binding, its declaration and the call site", () => {
  const result = analyzeFixture("byIdentifier", analyzePageScopeClosures);
  assert.equal(result.findings.length, 1);
  const [finding] = result.findings;
  assert.equal(finding.name, "HELPER_CONST");
  assert.equal(finding.line, 3);
  assert.equal(finding.declaredLine, 1);
  assert.equal(finding.declaredIn, "module");
  assert.equal(finding.via, "evaluate->RUN");
  assert.equal(finding.site, 7);
  // The message names all three, because a bare "leak" sends the reader back to
  // the file to find out WHICH binding and WHICH callback.
  assert.match(result.violations[0], /HELPER_CONST/);
  assert.match(result.violations[0], /declared at :1/);
  assert.match(result.violations[0], /evaluate->RUN at :7/);
});

test("G3: the analyzer fails CLOSED on source it cannot parse", () => {
  const broken = "const page = {};\nawait page.evaluate(() => { ;";
  const result = analyzePageScopeClosures(broken, { path: "broken.mjs" });
  assert.equal(result.parsed, false);
  assert.equal(result.violations.length, 1);
  assert.match(result.violations[0], /could not be parsed/);
});

test("G4: no probe or shared library ships a Node binding into a page", () => {
  const offenders = [];
  const unresolved = [];
  let evalSites = 0;
  for (const name of pageScopeFiles) {
    const source = readProhibitedReaderFile(name);
    const owner = dirname(join(HERE, name));
    const result = analyzePageScopeClosures(source, {
      path: `Tools/visual-regression/${name}`,
      readImport: (specifier) => {
        const target = resolve(owner, specifier);
        try {
          return readFileSync(target, "utf8");
        } catch {
          return null;
        }
      },
    });
    evalSites += result.evalSites;
    offenders.push(...result.violations);
    unresolved.push(...result.unresolvedCallbacks);
  }

  // The canary. If a Playwright rename, a prefilter bug or an analyzer
  // regression ever made this tooth silent, the call-site count collapses
  // before the offender list does — a guard that inspects nothing passes
  // everything, which is the failure this whole rule exists to prevent.
  assert.ok(
    evalSites > 1000,
    `only ${evalSites} page-callback sites found across ${pageScopeFiles.length} files — the analyzer stopped recognising them`,
  );
  assert.deepEqual(
    unresolved,
    [],
    `The analyzer could not resolve a callback, so it cannot vouch for it. Make
the callback a literal function, or ship its source as TEXT.
Unresolved:\n  ${unresolved.join("\n  ")}`,
  );
  assert.deepEqual(
    offenders,
    [],
    `A callback handed to page.evaluate/addInitScript is serialized and its Node
closure is DROPPED, so each of these raises ReferenceError in the page the first
time that line runs. Define the helper INSIDE the callback, or ship its source
as embedded TEXT and pin it with a canonicality check — see
lib/same-task-capture.mjs for the fleet's form.
Offenders:\n  ${offenders.join("\n  ")}`,
  );
});

/**
 * Import a mutated copy of the analyzer.
 *
 * The module imports `acorn` by bare specifier, and a `data:` URL module has no
 * package scope to resolve one from, so the specifier is rewritten to the
 * absolute URL this spec resolves it to. That rewrite is not part of the
 * mutation — it is what makes the mutant loadable at all.
 *
 * @param {(source: string) => string} mutate The mutation to apply.
 * @returns {Promise<object>} The mutated module.
 */
async function importMutatedAnalyzer(mutate) {
  const source = readFileSync(
    join(HERE, "lib", "page-scope-closure.mjs"),
    "utf8",
  ).replaceAll("\r\n", "\n");
  const bare = 'from "acorn";';
  assert.equal(source.split(bare).length - 1, 1);
  const loadable = source.replace(
    bare,
    `from ${JSON.stringify(import.meta.resolve("acorn"))};`,
  );
  const mutated = mutate(loadable);
  assert.notEqual(mutated, loadable, "the mutation did not apply");
  return import(
    `data:text/javascript;base64,${Buffer.from(mutated).toString("base64")}`
  );
}

test("G5 MUTATION control: an inert leak report turns G1 and G4 blind", async () => {
  // Make the finding UNREACHABLE rather than deleting it: deletion is the easy
  // mutation and a text-shaped assertion would survive it.
  const guard = "      if (!owner || inside.has(owner)) {";
  const mutant = await importMutatedAnalyzer((source) => {
    assert.equal(source.split(guard).length - 1, 1);
    return source.replace(
      guard,
      "      if (true || !owner || inside.has(owner)) {",
    );
  });

  // Every positive fixture goes silent under the mutant, and the real module
  // still reports it. Both halves matter: the first proves the assertion is
  // load-bearing, the second proves the fixture is not simply broken.
  let silenced = 0;
  for (const [name, fixture] of Object.entries(PAGE_SCOPE_FIXTURES)) {
    if (fixture.leaks.length === 0) {
      continue;
    }
    silenced += 1;
    assert.deepEqual(
      analyzeFixture(name, mutant.analyzePageScopeClosures).findings,
      [],
      `${name}: the inert mutant still reported a leak`,
    );
    assert.equal(
      analyzeFixture(name, analyzePageScopeClosures).findings.length,
      fixture.leaks.length,
      `${name}: the real analyzer stopped reporting its leak`,
    );
  }
  assert.equal(silenced, 5, "the positive fixture set changed size");
});

test("G6 MUTATION control: a prefilter that skips everything collapses the canary", async () => {
  const prefilter =
    "  if (!EVAL_FAMILY_METHODS.some((method) => text.includes(method))) {";
  const mutant = await importMutatedAnalyzer((source) => {
    assert.equal(source.split(prefilter).length - 1, 1);
    return source.replace(prefilter, "  if (true) {");
  });
  // Nothing is parsed, so nothing is ever found — exactly the silent-guard
  // failure. G4's `evalSites` assertion is what notices.
  let evalSites = 0;
  for (const name of Object.keys(PAGE_SCOPE_FIXTURES)) {
    const result = analyzeFixture(name, mutant.analyzePageScopeClosures);
    evalSites += result.evalSites;
    assert.deepEqual(result.findings, []);
    assert.equal(result.skipped, true);
  }
  assert.equal(evalSites, 0);
  const real = Object.keys(PAGE_SCOPE_FIXTURES).reduce(
    (total, name) =>
      total + analyzeFixture(name, analyzePageScopeClosures).evalSites,
    0,
  );
  assert.ok(real > 0, "the real analyzer found no call sites in the fixtures");
});

// ---------------------------------------------------------------------------
// H. The runtime-governance census (C13-N01 stages 1 and 2)
//
// WHAT IS COUNTED, AND WHY IT IS A CENSUS AND NOT A VIOLATION CLASS.
// `lib/probe-runtime.mjs` owns the parts of a probe run that must be identical
// everywhere — the Edge slot, the served-build preflight, the origin guard, the
// refusal path. Its own header names the cost of each copy that escaped it, and
// the one this census reads is the origin guard: a probe that resolves its base
// URL as `process.env.PROBE_BASE || "http://localhost:8080"` does not refuse
// when the variable is unset, it measures whatever is already listening on that
// port. Since the stage-2 widening the bare `const BASE =
// "http://localhost:8080"` counts too — the same silent measurement with one
// fewer moving part, because there is not even a variable to set.
//
// STAGE 2 HAS STARTED, SO THESE NUMBERS MOVE. At stage 1 (Batch 1476) the
// family was sixty probes, sixty of them ungoverned and none importing a
// governance module. Family batch 1 (2026-09-13) routed eight of them onto
// `runProbe`, and `probe-cloud-orbital-ladder.mjs` had already landed governed
// after the stage-1 snapshot was taken — so the family is 61 probes, 52
// ungoverned, 9 governed, and the snapshot below moved with them. What the
// ratchet refuses is a REGRESSION from there; H8 demonstrates that the moved
// snapshot still refuses the census it was moved from, which is the property a
// snapshot that only ever follows the measurement quietly loses.
//
// Making that an ENFORCED violation was considered and rejected. The
// fleet-contract allowlist is flat, frozen and shrink-only, and 43 of those 60
// probes were pinned in it on watchdog-only reasons — a new violation class
// would either turn sixty files red in one batch or require rewriting 43 pinned
// reason strings, neither of which is the work. So this section counts, and
// pins the DIRECTION of the count. The routing that moves it is C13-N01 stage
// 2, one family batch at a time; batch 1 took eight of those 43 rows OUT of the
// allowlist, because a routed probe launches no browser of its own and the
// analyzer then reports no violation for it to be exempt from.
//
// THE RATCHET IS THEREFORE CHEAP AND STILL REAL. The family's hard-default
// count may only fall and its adoption count may only rise, against a dated
// snapshot taken at Batch 1476. Today both sit exactly on the snapshot, so the
// section is green with no allowlist entry anywhere; what it refuses is a NEW
// cloud probe that ships the ungoverned origin, which is the shape the stage-2
// routing would otherwise be chasing for the rest of the campaign.
//
// WHY THE DETECTOR IS NOT A GREP, WITH THE MEASUREMENT THAT SETTLED IT.
// `grep -l 'runProbe|probe-edge-slot|served-build-preflight'` over the fleet
// returns 26 files; the detector returns 23. The three it drops —
// `probe-gsplat-frame-variance.mjs`, `probe-moon-mip-motion-edge.mjs`,
// `probe-sky-aureole-anchor.mjs` — each DEFINE A LOCAL FUNCTION of their own
// called `runProbe` and import nothing. A name-shaped detector reads a
// homonym as adoption and reports a fleet three files healthier than it is,
// which is the instrument-that-cannot-fail failure this file exists to avoid.
// H2 pins that case as a fixture.
// ---------------------------------------------------------------------------

/** The cloud/god-ray family the C13-N01 bar is stated over. */
const governanceFamilyFiles = probeFiles.filter((name) =>
  /^probe-(cloud|godray)-/.test(name),
);

/**
 * The census as measured at `ea651de6d8` on 2026-09-13, after C13-N01 stage 2
 * family batch 1 routed eight probes onto the runtime.
 *
 * `familyHardDefaulting` may only fall and `familyAdopting` may only rise. The
 * stage-1 snapshot (2026-09-12, Batch 1476) read family 60 / 60 / 0; the family
 * is 61 because `probe-cloud-orbital-ladder.mjs` landed governed after that
 * measurement, and the other two numbers moved because this batch routed
 * `cloud-diagonal`, `cloud-dials`, `cloud-exotic-flags`, `cloud-extinction`,
 * `cloud-genus`, `cloud-mammatus`, `cloud-species` and `cloud-stbn-lod`.
 *
 * `fleetHardDefaultingFloor` is the canary, not a ratchet: it is far below the
 * measured 585 (413 by the fallback form, 172 by the bare constant the stage-2
 * widening added) and exists so that a detector which stops recognising EITHER
 * construct collapses loudly instead of reporting a repaired fleet. It stays at
 * 300 rather than rising with the widening: the two halves are 413 and 172, so
 * a detector that lost either one alone still crosses it.
 *
 * MOVED AGAIN BY THE PROBE-KIT HARVEST (cloud family, round 1). The tree that
 * round started from read 62 / 52 / 10 (`probe-cloud-march-mechanism.mjs`
 * landed governed after batch 1). The round archived ten INVESTIGATION probes
 * — moved into `archive/`, out of the flat directory this census reads, which
 * is the retirement exit `R-2026-09-17-11` rules and not a rename out of the
 * glob — and routed six more onto the runtime, so the family now reads
 * 52 / 36 / 16. `family` is the population canary and falls by exactly the
 * ten; H12 names them and proves each one took the archive exit, so the fall
 * is accounted for rather than silent.
 */
const GOVERNANCE_SNAPSHOT = Object.freeze({
  measured: "2026-11-24",
  family: 53,
  familyHardDefaulting: 36,
  familyAdopting: 17,
  fleetHardDefaultingFloor: 300,
});

const POST_HARVEST_GOVERNED_ADDITIONS = Object.freeze([
  "probe-cloud-regional-weather-parity.mjs",
]);

/**
 * The eight probes family batch 1 routed, by file name.
 *
 * Named rather than derived: a list derived from "whatever is governed today"
 * would agree with any tree, including one where a later batch silently
 * un-routed one of them.
 */
const BATCH_1_ROUTED = Object.freeze([
  "probe-cloud-diagonal.mjs",
  "probe-cloud-dials.mjs",
  "probe-cloud-exotic-flags.mjs",
  "probe-cloud-extinction.mjs",
  "probe-cloud-genus.mjs",
  "probe-cloud-mammatus.mjs",
  "probe-cloud-species.mjs",
  "probe-cloud-stbn-lod.mjs",
]);

/**
 * The family census as this batch FOUND it, at `ea651de6d8` before any file was
 * edited: 61 probes, 60 resolving an ungoverned origin, one governed
 * (`probe-cloud-orbital-ladder.mjs`).
 *
 * It is kept so H8 can run the live ratchet over it. A snapshot that only ever
 * follows the measurement is not a ratchet, and the only way to show this one is
 * not that is to feed it the state it was moved from.
 */
const PRE_BATCH_1_CENSUS = Object.freeze({
  analyzed: 61,
  hardDefaulting: 60,
  adopting: 1,
  hardDefaultingFiles: [],
});

/**
 * The probes the cloud family's probe-kit harvest (round 1) routed onto the
 * runtime, by file name, for the same reason `BATCH_1_ROUTED` is named.
 */
const HARVEST_ROUND_1_ROUTED = Object.freeze([
  "probe-cloud-aerial.mjs",
  "probe-cloud-ambient.mjs",
  "probe-cloud-features.mjs",
  "probe-cloud-phase.mjs",
  "probe-cloud-special.mjs",
  "probe-cloud-tod.mjs",
]);

/**
 * The INVESTIGATION probes the same round archived: moved into `archive/`,
 * flipped to `ARCHIVED-CANDIDATE`, their allowlist rows deleted, their
 * conclusions banked in `WEBGPU_DEBUGGING_LOG.md` first.
 */
const HARVEST_ROUND_1_ARCHIVED = Object.freeze([
  "probe-cloud-depth-occlusion.mjs",
  "probe-cloud-halfres-parity.mjs",
  "probe-cloud-lighting.mjs",
  "probe-cloud-lut-parity.mjs",
  "probe-cloud-noisebake.mjs",
  "probe-cloud-remap.mjs",
  "probe-cloud-shadows-parity.mjs",
  "probe-cloud-tier-resolver.mjs",
  "probe-cloud-u1-scaffold.mjs",
  "probe-cloud-u2-config.mjs",
]);

/**
 * The family census as the harvest round FOUND it, before any file was edited:
 * 62 probes, 52 resolving an ungoverned origin, 10 governed. H12 feeds it to
 * the moved snapshot, for the reason H8 feeds batch 1's.
 */
const PRE_HARVEST_ROUND_1_CENSUS = Object.freeze({
  analyzed: 62,
  hardDefaulting: 52,
  adopting: 10,
  hardDefaultingFiles: [],
});

/** Fixtures for the detectors' own self-test, as text — no filesystem. */
const GOVERNANCE_FIXTURES = {
  hardDefaultOr: {
    origins: ["http://localhost:8080"],
    governed: [],
    source: [
      'const BASE = process.env.PROBE_BASE || "http://localhost:8080";',
      "export default BASE;",
      "",
    ].join("\n"),
  },
  hardDefaultNullish: {
    origins: ["http://localhost:8080"],
    governed: [],
    source: [
      'const BASE = process.env.PROBE_BASE ?? "http://localhost:8080";',
      "export default BASE;",
      "",
    ].join("\n"),
  },
  // The construct is the FALLBACK, not the environment read. A probe that reads
  // the variable and lets an unset value reach the runtime's refusal is the
  // repaired shape, and must not be counted as a finding.
  envWithoutFallback: {
    origins: [],
    governed: [],
    source: [
      "const BASE = process.env.PROBE_BASE;",
      "export default BASE;",
      "",
    ].join("\n"),
  },
  // A non-origin fallback is a different construct with a different cost: a tag,
  // a directory name or a count that defaults is not a silent measurement of a
  // stranger's server.
  nonOriginFallback: {
    origins: [],
    governed: [],
    source: [
      'const TAG = process.env.TAG || "adaptive";',
      "export default TAG;",
      "",
    ].join("\n"),
  },
  // The stage-2 construct: an origin bound to a declared constant with no
  // environment read at all. `probe-ao-runtime-config.mjs:111` is the measured
  // instance the C13-N01 stage-1 row named as the gap.
  hardCodedBare: {
    origins: [],
    coded: ["http://localhost:8080"],
    governed: [],
    source: [
      'const BASE = "http://localhost:8080";',
      "export default BASE;",
      "",
    ].join("\n"),
  },
  // A path on the same host counts: the probe still lands on whatever is
  // listening there.
  hardCodedWithPath: {
    origins: [],
    coded: [
      "http://localhost:8080/Apps/CesiumViewer/index.html?renderer=webgpu",
    ],
    governed: [],
    source: [
      'const URL = "http://localhost:8080/Apps/CesiumViewer/index.html?renderer=webgpu";',
      "export default URL;",
      "",
    ].join("\n"),
  },
  // A REMOTE host in a constant is a data source, not an ungoverned measurement
  // target. Counting it would add 172 files' worth of asset URLs to a census
  // whose whole value is that every member is actionable.
  remoteConstant: {
    origins: [],
    coded: [],
    governed: [],
    source: [
      'const TILES = "https://assets.example.com/1/tileset.json";',
      "export default TILES;",
      "",
    ].join("\n"),
  },
  // A resolved origin is a template hole, not a literal: a probe that builds
  // `http://localhost:${options.port}` has been handed its port and is not the
  // construct.
  templatedPort: {
    origins: [],
    coded: [],
    governed: [],
    source: [
      "const origin = `http://localhost:${options.port}`;",
      "export default origin;",
      "",
    ].join("\n"),
  },
  governedStatic: {
    origins: [],
    governed: ["runtime"],
    source: [
      'import { runProbe } from "./lib/probe-runtime.mjs";',
      "process.exitCode = await runProbe({});",
      "",
    ].join("\n"),
  },
  governedDynamic: {
    origins: [],
    governed: ["served-build-preflight"],
    source: [
      'const mod = await import("./lib/served-build-preflight.mjs");',
      "export default mod;",
      "",
    ].join("\n"),
  },
  // The measured case from the fleet: a probe that DEFINES its own `runProbe`
  // and imports nothing. Three real files have this shape.
  localHomonym: {
    origins: [],
    governed: [],
    source: [
      "async function runProbe(options) {",
      "  return options;",
      "}",
      "await runProbe({});",
      "",
    ].join("\n"),
  },
  // `lib/` also holds `runtime-residency-contract.mjs`. A detector matching the
  // substring "runtime" reads this as adoption.
  nearMissModule: {
    origins: [],
    governed: [],
    source: [
      'import { residency } from "./lib/runtime-residency-contract.mjs";',
      "export default residency;",
      "",
    ].join("\n"),
  },
  // Every probe's usage comment spells the environment variable and the port,
  // and probes ship page scripts as embedded text. Neither is the construct.
  proseAndText: {
    origins: [],
    governed: [],
    source: [
      "// Usage: PROBE_BASE=http://localhost:8080 node probe-x.mjs",
      '// Migrate this probe onto runProbe from "./lib/probe-runtime.mjs".',
      '/* const BASE = process.env.PROBE_BASE || "http://localhost:8080"; */',
      'const SETUP = `const BASE = process.env.PROBE_BASE || "http://localhost:8080";`;',
      'const SPEC = "./lib/probe-runtime.mjs";',
      "export default [SETUP, SPEC];",
      "",
    ].join("\n"),
  },
};

test("H1: the detectors read every governance shape and no prose shape", () => {
  for (const [name, fixture] of Object.entries(GOVERNANCE_FIXTURES)) {
    const analysis = analyzeRuntimeGovernance(fixture.source);
    assert.deepEqual(
      analysis.hardDefaultedOrigins.map((site) => site.origin),
      fixture.origins,
      `${name}: hard-defaulted origins`,
    );
    assert.deepEqual(
      analysis.hardCodedOrigins.map((site) => site.origin),
      fixture.coded ?? [],
      `${name}: hard-CODED origins`,
    );
    // The union is what the census counts, so it is asserted rather than
    // inferred: a detector that finds the site and a fold that drops it are the
    // same wrong number.
    assert.equal(
      analysis.hardDefaultsOrigin,
      fixture.origins.length + (fixture.coded ?? []).length > 0,
      `${name}: ungoverned-origin fold`,
    );
    assert.deepEqual(
      analysis.governedBy,
      fixture.governed,
      `${name}: governance imports`,
    );
  }
});

test("H2: a locally defined runProbe is NOT adoption, in a fixture and in the fleet", () => {
  assert.equal(
    analyzeRuntimeGovernance(GOVERNANCE_FIXTURES.localHomonym.source)
      .adoptsGovernance,
    false,
  );
  // The fleet leg. These three files each define their own `runProbe`; a
  // name-shaped detector counts them and reports 26 adopters instead of 23.
  const homonyms = [
    "probe-gsplat-frame-variance.mjs",
    "probe-moon-mip-motion-edge.mjs",
    "probe-sky-aureole-anchor.mjs",
  ].filter((name) => probeFiles.includes(name));
  assert.equal(homonyms.length, 3, "the homonym fixture set left the fleet");
  for (const name of homonyms) {
    const source = readProbe(name);
    assert.match(
      blankNonCode(source),
      /function runProbe\b/,
      `${name}: no longer defines its own runProbe`,
    );
    assert.equal(
      analyzeRuntimeGovernance(source).adoptsGovernance,
      false,
      `${name}: a local homonym was counted as adoption`,
    );
  }
});

test("H3: a finding names the variable, the operator, the origin and the line", () => {
  const [site] = analyzeRuntimeGovernance(
    GOVERNANCE_FIXTURES.hardDefaultOr.source,
  ).hardDefaultedOrigins;
  assert.equal(site.env, "PROBE_BASE");
  assert.equal(site.operator, "||");
  assert.equal(site.origin, "http://localhost:8080");
  assert.equal(site.line, 1);
  const [entry] = analyzeRuntimeGovernance(
    GOVERNANCE_FIXTURES.governedStatic.source,
  ).governanceImports;
  assert.equal(entry.module, "runtime");
  assert.equal(entry.specifier, "./lib/probe-runtime.mjs");
  assert.equal(entry.line, 1);
});

test("H4: the cloud/god-ray family census sits on or inside its snapshot", () => {
  const census = censusRuntimeGovernance(
    governanceFamilyFiles.map((name) => ({
      name,
      analysis: analyzeRuntimeGovernance(readProbe(name)),
    })),
  );

  // The rule itself lives in `lib/probe-runtime-governance.mjs` so that H8 can
  // run the SAME rule over the pre-batch census. Two copies — one asserted
  // here, one demonstrated there — would drift the moment either was edited.
  const findings = governanceRatchetFindings(census, GOVERNANCE_SNAPSHOT);
  assert.deepEqual(
    findings.map((finding) => finding.id),
    [],
    findings.map((finding) => finding.message).join("\n\n"),
  );

  // The per-construct split has to cover the union it was folded from; a file
  // exhibiting both constructs is one ungoverned file with two sites, so the
  // split's sum is greater than or equal to the union, never less.
  assert.ok(
    census.byConstruct.envFallback + census.byConstruct.hardCoded >=
      census.hardDefaulting,
    "the per-construct split does not cover the union it was folded from",
  );
});

test("H8: the moved snapshot still refuses the census it was moved from", () => {
  // The ratchet's whole value is that it cannot be satisfied by re-measuring.
  // Family batch 1 moved `familyHardDefaulting` 60 -> 52, and a tree that had
  // not been routed would report 60 against the new snapshot — which is a
  // finding, not a pass.
  const findings = governanceRatchetFindings(
    PRE_BATCH_1_CENSUS,
    GOVERNANCE_SNAPSHOT,
  );
  assert.deepEqual(
    findings.map((finding) => finding.id),
    ["hard-defaulting-rose", "adoption-fell"],
    "the pre-batch census no longer trips the ratchet it was snapshotted past",
  );
  // And the same census is accepted by the snapshot it WAS taken under, so the
  // refusal above is the snapshot moving, not the rule being unsatisfiable.
  assert.deepEqual(
    governanceRatchetFindings(PRE_BATCH_1_CENSUS, {
      family: 60,
      familyHardDefaulting: 60,
      familyAdopting: 0,
    }),
    [],
  );
});

test("H9: every probe family batch 1 routed is governed and off the allowlist", () => {
  for (const name of BATCH_1_ROUTED) {
    assert.ok(probeFiles.includes(name), `${name} left the fleet`);
    const analysis = analyzeRuntimeGovernance(readProbe(name));
    assert.equal(
      analysis.hardDefaultsOrigin,
      false,
      `${name}: still resolves an origin nobody governs`,
    );
    assert.deepEqual(
      analysis.governedBy,
      ["runtime"],
      `${name}: does not import the probe runtime`,
    );
    // The allowlist is shrink-only and the spec asserts every row still
    // violates (C3), so a routed probe MUST have left it in the same change.
    // Asserting it here names the batch that is responsible.
    assert.equal(
      Object.hasOwn(PROBE_CONTRACT_ALLOWLIST, name),
      false,
      `${name}: routed but still pinned in the fleet-contract allowlist`,
    );
    // And it is genuinely compliant rather than merely unlisted.
    assert.deepEqual(analyses.get(name).violations, [], `${name}: violations`);
  }
});

test("H12: the harvest round's routed probes are governed and off the allowlist; its archived probes took the archive exit", () => {
  for (const name of HARVEST_ROUND_1_ROUTED) {
    assert.ok(probeFiles.includes(name), `${name} left the fleet`);
    const analysis = analyzeRuntimeGovernance(readProbe(name));
    assert.equal(analysis.hardDefaultsOrigin, false, `${name}: origin`);
    assert.deepEqual(analysis.governedBy, ["runtime"], `${name}: runtime`);
    assert.equal(
      Object.hasOwn(PROBE_CONTRACT_ALLOWLIST, name),
      false,
      `${name}: routed but still pinned in the fleet-contract allowlist`,
    );
    assert.deepEqual(analyses.get(name).violations, [], `${name}: violations`);
  }
  for (const name of HARVEST_ROUND_1_ARCHIVED) {
    assert.ok(
      !probeFiles.includes(name),
      `${name} is still in the live fleet directory`,
    );
    const source = readFileSync(join(HERE, "archive", name), "utf8");
    // The status is what retires it; the directory is where it went.
    assert.equal(
      fleetExemption(`Tools/visual-regression/archive/${name}`, source),
      FLEET_EXEMPTIONS.ARCHIVED,
      `${name}: moved but not flipped to ARCHIVED-CANDIDATE`,
    );
    assert.equal(Object.hasOwn(PROBE_CONTRACT_ALLOWLIST, name), false, name);
    assert.equal(Object.hasOwn(PROHIBITED_READER_ALLOWLIST, name), false, name);
  }
  for (const name of POST_HARVEST_GOVERNED_ADDITIONS) {
    assert.ok(probeFiles.includes(name), `${name} left the fleet`);
    const analysis = analyzeRuntimeGovernance(readProbe(name));
    assert.equal(analysis.hardDefaultsOrigin, false, `${name}: origin`);
    assert.deepEqual(analysis.governedBy, ["runtime"], `${name}: runtime`);
    assert.equal(Object.hasOwn(PROBE_CONTRACT_ALLOWLIST, name), false, name);
    assert.deepEqual(analyses.get(name).violations, [], `${name}: violations`);
  }
  // The family's fall is the archived ten plus governed post-harvest additions,
  // so the population canary moved only for named, verified reasons.
  assert.equal(
    governanceFamilyFiles.length + HARVEST_ROUND_1_ARCHIVED.length,
    PRE_HARVEST_ROUND_1_CENSUS.analyzed +
      POST_HARVEST_GOVERNED_ADDITIONS.length,
  );
});

test("H13: the snapshot the harvest moved still refuses the census it was moved from", () => {
  assert.deepEqual(
    governanceRatchetFindings(PRE_HARVEST_ROUND_1_CENSUS, GOVERNANCE_SNAPSHOT)
      .map((finding) => finding.id)
      .sort(),
    ["adoption-fell", "hard-defaulting-rose"],
    "the pre-harvest census no longer trips the ratchet it was snapshotted past",
  );
});

test("H10 MUTATION control: an inert hard-CODED finding turns H1 and the fleet split blind", async () => {
  // Unreachable, not deleted — and a DIFFERENT guard from H6's, so the two
  // mutants cannot pass for each other.
  const guard =
    "    if (content === undefined || !LOCAL_ORIGIN_LITERAL.test(content)) {";
  const mutant = await importMutatedGovernance((source) => {
    assert.equal(source.split(guard).length - 1, 1);
    return source.replace(
      guard,
      "    if (true || content === undefined || !LOCAL_ORIGIN_LITERAL.test(content)) {",
    );
  });

  let silenced = 0;
  for (const [name, fixture] of Object.entries(GOVERNANCE_FIXTURES)) {
    if ((fixture.coded ?? []).length === 0) {
      continue;
    }
    silenced += 1;
    assert.deepEqual(
      mutant.analyzeRuntimeGovernance(fixture.source).hardCodedOrigins,
      [],
      `${name}: the inert mutant still reported a hard-coded origin`,
    );
    assert.equal(
      analyzeRuntimeGovernance(fixture.source).hardCodedOrigins.length,
      fixture.coded.length,
      `${name}: the real detector stopped reporting its origin`,
    );
  }
  assert.equal(silenced, 2, "the positive hard-coded fixture set changed size");

  // The fleet leg: the widening's whole contribution disappears, and the census
  // reports a fleet 172 files healthier than it is.
  const entries = probeFiles.map((name) => ({ name, source: readProbe(name) }));
  const real = censusRuntimeGovernance(
    entries.map(({ name, source }) => ({
      name,
      analysis: analyzeRuntimeGovernance(source),
    })),
  );
  const mutated = mutant.censusRuntimeGovernance(
    entries.map(({ name, source }) => ({
      name,
      analysis: mutant.analyzeRuntimeGovernance(source),
    })),
  );
  assert.ok(
    real.byConstruct.hardCoded > 0,
    "the widening found nothing at all",
  );
  assert.equal(mutated.byConstruct.hardCoded, 0);
  assert.ok(mutated.hardDefaulting < real.hardDefaulting);
});

test("H11 MUTATION control: an inert ratchet comparison accepts the census it must refuse", async () => {
  const guard =
    "  if (!(census.hardDefaulting <= snapshot.familyHardDefaulting)) {";
  const mutant = await importMutatedGovernance((source) => {
    assert.equal(source.split(guard).length - 1, 1);
    return source.replace(
      guard,
      "  if (false && !(census.hardDefaulting <= snapshot.familyHardDefaulting)) {",
    );
  });

  assert.deepEqual(
    mutant
      .governanceRatchetFindings(PRE_BATCH_1_CENSUS, GOVERNANCE_SNAPSHOT)
      .map((finding) => finding.id),
    ["adoption-fell"],
    "the inert mutant still refused the pre-batch hard-default count",
  );
  assert.ok(
    governanceRatchetFindings(PRE_BATCH_1_CENSUS, GOVERNANCE_SNAPSHOT).some(
      (finding) => finding.id === "hard-defaulting-rose",
    ),
    "the real ratchet stopped refusing the pre-batch hard-default count",
  );
});

test("H5: the fleet-wide census is emitted and its detector is demonstrably alive", () => {
  const census = censusRuntimeGovernance(
    probeFiles.map((name) => ({
      name,
      analysis: analyzeRuntimeGovernance(readProbe(name)),
    })),
  );

  assert.equal(
    census.analyzed,
    probeFiles.length,
    "the census skipped part of the fleet",
  );

  // The canary, in G4's shape: a detector that stopped recognising the
  // construct reports a repaired fleet, and the count collapses before the file
  // list does.
  assert.ok(
    census.hardDefaulting > GOVERNANCE_SNAPSHOT.fleetHardDefaultingFloor,
    `only ${census.hardDefaulting} of ${census.analyzed} probes were read as hard-defaulting their origin — the detector stopped recognising the construct`,
  );

  // The census is the deliverable, so it is printed rather than only asserted.
  // A count nobody can read is a count nobody acts on.
  const family = censusRuntimeGovernance(
    governanceFamilyFiles.map((name) => ({
      name,
      analysis: analyzeRuntimeGovernance(readProbe(name)),
    })),
  );
  console.log(
    `[runtime-governance census] fleet ${census.hardDefaulting}/${census.analyzed} hard-defaulted origin, ${census.adopting}/${census.analyzed} governed ${JSON.stringify(census.byModule)}; cloud+godray ${family.hardDefaulting}/${family.analyzed} hard-defaulted origin, ${family.adopting}/${family.analyzed} governed`,
  );
});

/**
 * Import a mutated copy of the governance detectors.
 *
 * The module imports its scanner from `./probe-fleet-contract.mjs` by relative
 * specifier, and a `data:` URL module has no base to resolve one against, so
 * the specifier is rewritten to the absolute URL this spec resolves it to. That
 * rewrite is not part of the mutation — it is what makes the mutant loadable.
 *
 * @param {(source: string) => string} mutate The mutation to apply.
 * @returns {Promise<object>} The mutated module.
 */
async function importMutatedGovernance(mutate) {
  const source = readFileSync(
    join(HERE, "lib", "probe-runtime-governance.mjs"),
    "utf8",
  ).replaceAll("\r\n", "\n");
  const relative = 'from "./probe-fleet-contract.mjs";';
  assert.equal(source.split(relative).length - 1, 1);
  const loadable = source.replace(
    relative,
    `from ${JSON.stringify(
      new URL("./lib/probe-fleet-contract.mjs", import.meta.url).href,
    )};`,
  );
  const mutated = mutate(loadable);
  assert.notEqual(mutated, loadable, "the mutation did not apply");
  return import(
    `data:text/javascript;base64,${Buffer.from(mutated).toString("base64")}`
  );
}

test("H6 MUTATION control: an inert origin finding turns H1 and H4 blind", async () => {
  // Unreachable, not deleted: deletion is the easy mutation and a count-shaped
  // assertion survives it as readily as a text-shaped one.
  const guard =
    "    if (content === undefined || !ORIGIN_LITERAL.test(content)) {";
  const mutant = await importMutatedGovernance((source) => {
    assert.equal(source.split(guard).length - 1, 1);
    return source.replace(
      guard,
      "    if (true || content === undefined || !ORIGIN_LITERAL.test(content)) {",
    );
  });

  let silenced = 0;
  for (const [name, fixture] of Object.entries(GOVERNANCE_FIXTURES)) {
    if (fixture.origins.length === 0) {
      continue;
    }
    silenced += 1;
    assert.deepEqual(
      mutant.analyzeRuntimeGovernance(fixture.source).hardDefaultedOrigins,
      [],
      `${name}: the inert mutant still reported a hard-defaulted origin`,
    );
    assert.equal(
      analyzeRuntimeGovernance(fixture.source).hardDefaultedOrigins.length,
      fixture.origins.length,
      `${name}: the real detector stopped reporting its origin`,
    );
  }
  assert.equal(silenced, 2, "the positive origin fixture set changed size");

  // And the fleet leg goes to zero, which is what H4's ratchet and H5's canary
  // are there to notice.
  const mutantCensus = mutant.censusRuntimeGovernance(
    governanceFamilyFiles.map((name) => ({
      name,
      analysis: mutant.analyzeRuntimeGovernance(readProbe(name)),
    })),
  );
  assert.equal(mutantCensus.hardDefaulting, 0);
  assert.equal(mutantCensus.analyzed, governanceFamilyFiles.length);
});

test("H7 MUTATION control: an inert governance match reports an ungoverned fleet", async () => {
  const guard = "      if (module === undefined) {";
  const mutant = await importMutatedGovernance((source) => {
    assert.equal(source.split(guard).length - 1, 1);
    return source.replace(guard, "      if (true || module === undefined) {");
  });

  for (const [name, fixture] of Object.entries(GOVERNANCE_FIXTURES)) {
    if (fixture.governed.length === 0) {
      continue;
    }
    assert.deepEqual(
      mutant.analyzeRuntimeGovernance(fixture.source).governedBy,
      [],
      `${name}: the inert mutant still reported an import`,
    );
    assert.deepEqual(
      analyzeRuntimeGovernance(fixture.source).governedBy,
      fixture.governed,
      `${name}: the real detector stopped reporting its import`,
    );
  }

  // The fleet leg: 23 adopters become 0, so an adoption ratchet that only ever
  // read this mutant would certify a fleet that had never been migrated.
  const real = censusRuntimeGovernance(
    probeFiles.map((name) => ({
      name,
      analysis: analyzeRuntimeGovernance(readProbe(name)),
    })),
  );
  const mutated = mutant.censusRuntimeGovernance(
    probeFiles.map((name) => ({
      name,
      analysis: mutant.analyzeRuntimeGovernance(readProbe(name)),
    })),
  );
  assert.ok(real.adopting > 0, "the real fleet has no governance adopters");
  assert.equal(mutated.adopting, 0);
});

// ---------------------------------------------------------------------------
// B — the fleet selected by BEHAVIOUR
// ---------------------------------------------------------------------------
//
// Every C rule above reads a file set chosen by the `probe-*.mjs` glob. The B
// rules read the set chosen by what a file DOES: imports Playwright and calls
// `<ident>.launch(`. The two sets overlap but neither contains the other — 36
// files in the glob launch nothing, and 46 launching files sit outside it under
// `verify-*`, `diag-*`, `canvas-*` and two of the wave-end gate's own children.
// The C rules keep their population so their ratchet is untouched; the B rules
// bring the escapees under the same watchdog and `finally`-close rules.

const REPO_ROOT = resolve(HERE, "..", "..");
const TOOLS_ROOT = resolve(HERE, "..");
/** Build output and dependencies are not authored files; everything else counts. */
const BEHAVIOUR_SKIP_DIRS = new Set(["node_modules", "output"]);

/** Every authored `.mjs` under `Tools/`, repo-relative and slash-separated. */
function collectToolsModules(dir, found = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (!BEHAVIOUR_SKIP_DIRS.has(entry.name)) {
        collectToolsModules(join(dir, entry.name), found);
      }
    } else if (entry.isFile() && entry.name.endsWith(".mjs")) {
      found.push(
        resolve(dir, entry.name)
          .slice(REPO_ROOT.length + 1)
          .split("\\")
          .join("/"),
      );
    }
  }
  return found;
}

const behaviourCandidates = collectToolsModules(TOOLS_ROOT)
  .sort()
  .map((f) => ({ path: f, source: readFileSync(join(REPO_ROOT, f), "utf8") }));

const behaviourFleet = selectFleetByBehaviour(behaviourCandidates);
const behaviourSource = new Map(
  behaviourCandidates.map((e) => [e.path, e.source]),
);
const behaviourAnalyses = new Map(
  behaviourFleet.selected.map((p) => [
    p,
    analyzeProbeSource(behaviourSource.get(p)),
  ]),
);
const inFilenameGlob = (p) =>
  /^Tools\/visual-regression\/probe-[^/]+\.mjs$/.test(p);
const behaviourEscapees = behaviourFleet.selected.filter(
  (p) => !inFilenameGlob(p),
);

/** A file is exempt from B2 when EITHER allowlist already carries it. */
function behaviourAllowlisted(p) {
  return (
    Object.hasOwn(BEHAVIOUR_FLEET_ALLOWLIST, p) ||
    Object.hasOwn(PROBE_CONTRACT_ALLOWLIST, p.split("/").pop())
  );
}

test("B1: behaviour selection sees the launches the filename glob cannot", () => {
  // The two named files resolve a browser type into a local binding and call
  // `browserType.launch(`. An acceptance keyed on the literal `chromium.launch(`
  // is unsatisfiable for them, which is the whole point of selecting by
  // behaviour — and both are children of the wave-end gate.
  for (const p of [
    "Tools/visual-regression/capture-and-diff.mjs",
    "Tools/variant-smoke-test.mjs",
  ]) {
    const source = behaviourSource.get(p);
    assert.ok(source !== undefined, `${p} is not in the candidate set`);
    assert.ok(
      !/\bchromium\s*\.\s*launch\s*\(/.test(blankNonCode(source)),
      `${p} now calls chromium.launch( literally — this assertion's premise is gone`,
    );
    assert.ok(
      launchesBrowserByBehaviour(source),
      `${p} launches a browser but behaviour selection missed it`,
    );
    assert.ok(
      behaviourFleet.selected.includes(p),
      `${p} is not in the behaviour-selected fleet`,
    );
  }
  assert.ok(
    behaviourEscapees.length >= 40,
    `behaviour selection found only ${behaviourEscapees.length} files outside the filename glob`,
  );
});

test("B2: every non-allowlisted browser-launching file satisfies the contract", () => {
  const offenders = [];
  for (const p of behaviourFleet.selected) {
    if (behaviourAllowlisted(p)) {
      continue;
    }
    const violations = behaviourAnalyses.get(p).violations;
    if (violations.length > 0) {
      offenders.push(`${p}: ${violations.join("; ")}`);
    }
  }
  assert.deepEqual(
    offenders,
    [],
    `A file that launches a browser must carry a watchdog (setTimeout ->
process.exit) and close the browser inside a finally, whatever it is named.
Add the constructs; do NOT add the file to
lib/probe-fleet-behaviour-allowlist.mjs — that list is closed and shrink-only.
Offenders:\n  ${offenders.join("\n  ")}`,
  );
});

test("B3: the behaviour allowlist is a shrink-only ratchet with dated reasons", () => {
  const names = Object.keys(BEHAVIOUR_FLEET_ALLOWLIST);
  assert.ok(
    names.length <= BEHAVIOUR_ALLOWLIST_BASELINE,
    `the behaviour allowlist grew: ${names.length} rows against a ceiling of ${BEHAVIOUR_ALLOWLIST_BASELINE}`,
  );

  const gone = names.filter((p) => !behaviourSource.has(p));
  assert.deepEqual(
    gone,
    [],
    `allowlist names files that no longer exist: ${gone.join(", ")}`,
  );

  const repaired = names.filter(
    (p) => (behaviourAnalyses.get(p)?.violations ?? []).length === 0,
  );
  assert.deepEqual(
    repaired,
    [],
    `these files now satisfy the contract and MUST be deleted from the allowlist
in the same change that repaired them: ${repaired.join(", ")}`,
  );

  const mismatched = [];
  for (const [p, reason] of Object.entries(BEHAVIOUR_FLEET_ALLOWLIST)) {
    assert.match(
      reason,
      /added \d{4}-\d{2}-\d{2}; expires \d{4}-\d{2}-\d{2}$/,
      `${p}'s reason must end in an add date and an expiry`,
    );
    assert.ok(!reason.includes("\n"), `${p}'s reason spans lines`);
    for (const v of behaviourAnalyses.get(p)?.violations ?? []) {
      if (!reason.includes(v)) {
        mismatched.push(`${p}: has "${v}" which the reason omits`);
      }
    }
  }
  assert.deepEqual(mismatched, [], mismatched.join("\n"));
});

test("B4: ARCHIVED-CANDIDATE is a reachable exit from the live fleet", () => {
  // The status word has zero users in the tree, and the retirement rule depends
  // on it being takeable. A retired file stops owing the live-probe contract the
  // moment its status is flipped, wherever the file happens to sit.
  const body = [
    "import { chromium } from 'playwright';",
    "const browser = await chromium.launch();",
    "await browser.close();",
  ].join("\n");
  const live = `/**\n * @purpose Synthetic fixture.\n * @status ACTIVE\n */\n${body}`;
  const retired = `/**\n * @purpose Synthetic fixture.\n * @status ARCHIVED-CANDIDATE\n */\n${body}`;
  const path = "Tools/visual-regression/verify-synthetic-fixture.mjs";

  assert.equal(fleetExemption(path, live), null);
  assert.equal(fleetExemption(path, retired), FLEET_EXEMPTIONS.ARCHIVED);

  const { selected, exempt } = selectFleetByBehaviour([
    { path, source: live },
    { path: `${path}.retired.mjs`, source: retired },
  ]);
  assert.deepEqual(selected, [path]);
  assert.deepEqual(exempt, [
    { path: `${path}.retired.mjs`, reason: FLEET_EXEMPTIONS.ARCHIVED },
  ]);
  // And the live one is genuinely a violator, so the exemption is doing work.
  assert.deepEqual(analyzeProbeSource(live).violations, [
    "no watchdog",
    "browser.close outside finally",
  ]);
});

test("B5: a file launching through an indirect binding, outside probe-*.mjs, fails", () => {
  // The row's acceptance sentence, as an assertion: the indirect call form under
  // a non-probe name is exactly the shape both wave-end gate children use.
  const source = [
    "/**",
    " * @purpose Synthetic fixture.",
    " * @status ACTIVE",
    " */",
    "import * as playwright from 'playwright';",
    "const browserType = playwright.chromium;",
    "const browser = await browserType.launch();",
    "await browser.close();",
  ].join("\n");
  const path = "Tools/visual-regression/verify-indirect-fixture.mjs";

  assert.ok(!/\bchromium\s*\.\s*launch\s*\(/.test(blankNonCode(source)));
  assert.ok(launchesBrowserByBehaviour(source));
  assert.deepEqual(selectFleetByBehaviour([{ path, source }]).selected, [path]);
  assert.deepEqual(analyzeProbeSource(source).violations, [
    "no watchdog",
    "browser.close outside finally",
  ]);
});

test("B6: the exemptions are named, and none of them is a silent drop", () => {
  const byReason = new Map();
  for (const { path, reason } of behaviourFleet.exempt) {
    assert.ok(
      Object.values(FLEET_EXEMPTIONS).includes(reason),
      `${path} was dropped for an unnamed reason: ${reason}`,
    );
    byReason.set(reason, (byReason.get(reason) ?? 0) + 1);
  }
  // The census the row asks to be REPORTED rather than gated.
  console.log(
    `[B] behaviour fleet: ${behaviourFleet.selected.length} selected ` +
      `(${behaviourFleet.selected.length - behaviourEscapees.length} inside the filename glob, ` +
      `${behaviourEscapees.length} escapees), ` +
      `${behaviourFleet.exempt.length} exempt ` +
      `${JSON.stringify(Object.fromEntries(byReason))}, ` +
      `${Object.keys(BEHAVIOUR_FLEET_ALLOWLIST).length} allowlisted`,
  );
  assert.ok(byReason.get(FLEET_EXEMPTIONS.SPEC) >= 1);
  assert.ok(byReason.get(FLEET_EXEMPTIONS.LAUNCHER_LIBRARY) >= 1);
  assert.ok(byReason.get(FLEET_EXEMPTIONS.ARCHIVE_DIRECTORY) >= 1);
});

test("B7 MUTATION control: an inert behaviour predicate loses the escapees", async () => {
  // Make the behaviour branch UNREACHABLE by guarding it with a test that can
  // never pass, so `launchesBrowserByBehaviour` returns false for every file.
  // Deletion would be the easy mutation; this one changes the OUTPUT the B rules
  // read. (The narrower "literal `chromium.launch(` only" mutant is the
  // reviewer's M1, run against the real tree at review: it reds B1/B3/B5/B6/B7.)
  const contractSource = readFileSync(
    join(HERE, "lib", "probe-fleet-contract.mjs"),
    "utf8",
  ).replaceAll("\r\n", "\n");
  const anchor =
    "  if (!/(?:from|import\\s*\\()\\s*[\"'`]playwright/.test(text)) {";
  assert.equal(
    contractSource.split(anchor).length - 1,
    1,
    "the mutation anchor is gone — re-point this control at the live code",
  );
  const mutated = contractSource.replace(
    anchor,
    "  if (!/^Tools\\/visual-regression\\/probe-/.test(text)) {\n    return false;\n  }\n" +
      anchor,
  );
  const relativeImport = 'from "../../lib/purpose-header.mjs"';
  assert.equal(mutated.split(relativeImport).length - 1, 1);
  const loadable = mutated.replace(
    relativeImport,
    `from ${JSON.stringify(pathToFileURL(join(HERE, "..", "lib", "purpose-header.mjs")).href)}`,
  );
  const mutant = await import(
    `data:text/javascript;base64,${Buffer.from(loadable).toString("base64")}`
  );

  // Under the mutant every escapee disappears and the real selector still has
  // them. Both halves matter: the first proves B1/B2 are load-bearing, the
  // second proves the fixture set is not simply broken.
  const mutantSelected = new Set(
    mutant.selectFleetByBehaviour(behaviourCandidates).selected,
  );
  for (const p of [
    "Tools/visual-regression/capture-and-diff.mjs",
    "Tools/variant-smoke-test.mjs",
  ]) {
    assert.ok(
      !mutantSelected.has(p),
      `the filename-selecting mutant still found ${p}`,
    );
    assert.ok(
      behaviourFleet.selected.includes(p),
      `the real selector stopped finding ${p}`,
    );
  }
  assert.equal(
    behaviourEscapees.filter((p) => mutantSelected.has(p)).length,
    0,
    "the filename-selecting mutant kept some escapees",
  );
});

// ---------------------------------------------------------------------------
// I. Runtime-resident probes acquire pixels through the guarded capture seam
// ---------------------------------------------------------------------------
//
// `captureElement` asks the page whether its WebGPU device is still alive,
// compares a declared control against its treatment, and only then writes the
// bytes. A probe that photographs the canvas itself — `.screenshot(` on a page
// or locator, or `.toDataURL(` on the canvas inside a page function — gets
// none of that: when the device is lost the canvas keeps answering with the
// last frame it drew, and every later label banks that frame. The population
// is the probes that declare `@runtime lib/probe-runtime.mjs`, for which the
// seam is one import away. The residents that still acquire frames another way
// are listed with a reason; the list is a ratchet and only shrinks.

const OUT_OF_SEAM_CAPTURE = /\.(?:screenshot|toDataURL)\s*\(/g;

/** Pixel acquisitions in CODE that do not go through `captureElement`. */
function outOfSeamCaptureSites(source) {
  const code = blankNonCode(source);
  return [...code.matchAll(OUT_OF_SEAM_CAPTURE)].map((match) =>
    match[0].replace(/[\s(]+$/u, ""),
  );
}

const CAPTURE_SEAM_OWED = Object.freeze({
  "probe-classification-frustum-slices.mjs":
    "reads its frames with canvas .toDataURL( inside the page, so no capture asks whether the device is alive",
  "probe-cloud-orbital-ladder.mjs":
    "banks each rung with its own locator .screenshot( and reads photometry with canvas .toDataURL(, both outside the seam",
  "probe-eye-cartographic-frame.mjs":
    "reads its frame with canvas .toDataURL( inside the page, so no capture asks whether the device is alive",
  "probe-oit-collection-reachable.mjs":
    "banks its frame with its own locator .screenshot(, outside the seam's liveness check",
  "probe-oit-model-reachable.mjs":
    "banks its frame with its own locator .screenshot(, outside the seam's liveness check",
  "probe-oit-primitive-reachable.mjs":
    "banks its frame with its own locator .screenshot(, outside the seam's liveness check",
  "probe-pick-visibility-matrix.mjs":
    "banks its frames with its own locator .screenshot(, outside the seam's liveness check",
  "probe-postprocess-resize-survival.mjs":
    "banks its before/after PNGs from canvas .toDataURL( data URLs, outside the seam's liveness check",
});

/**
 * Split the resident fleet by how it acquires pixels, from injectable sources
 * so the real assertion and its mutation control share one path.
 */
function captureSeamFindings(sourceByName, owed) {
  const residents = [...sourceByName.keys()]
    .filter(
      (name) =>
        parseRuntimeTag(sourceByName.get(name)).value ===
        "lib/probe-runtime.mjs",
    )
    .sort();
  const seamUsers = [];
  const offenders = [];
  const repaired = [];
  for (const name of residents) {
    const source = sourceByName.get(name);
    const sites = outOfSeamCaptureSites(source);
    if (/\bcaptureElement\s*\(/u.test(blankNonCode(source))) {
      seamUsers.push(name);
    }
    if (sites.length > 0 && !Object.hasOwn(owed, name)) {
      offenders.push(`${name}: ${sites.join(", ")}`);
    }
    if (sites.length === 0 && Object.hasOwn(owed, name)) {
      repaired.push(name);
    }
  }
  const gone = Object.keys(owed).filter((name) => !residents.includes(name));
  return { residents, seamUsers, offenders, repaired, gone };
}

const residentSources = new Map(
  probeFiles.map((name) => [name, readProbe(name)]),
);

test("I1: the out-of-seam detector reads calls in code, not prose", () => {
  const cases = [
    ['await page.locator("canvas").first().screenshot();', [".screenshot"]],
    ["await page.screenshot({ path: file });", [".screenshot"]],
    ['return canvas.toDataURL("image/png");', [".toDataURL"]],
    ["await captureElement({ page, name, outputDirectory });", []],
    ["// a hand-rolled .screenshot( belongs in the seam", []],
    ['const note = "canvas.toDataURL( is outside the seam";', []],
  ];
  for (const [source, expected] of cases) {
    assert.deepEqual(outOfSeamCaptureSites(source), expected, source);
  }
});

test("I2: every runtime-resident probe captures through the seam or is owed", () => {
  const { residents, seamUsers, offenders } = captureSeamFindings(
    residentSources,
    CAPTURE_SEAM_OWED,
  );
  assert.ok(residents.length > 0, "the resident population is empty");
  assert.ok(
    seamUsers.includes("probe-cloud-march-mechanism.mjs"),
    "the mechanism probe no longer routes its frames through captureElement",
  );
  assert.deepEqual(
    offenders,
    [],
    `a probe on the shared runtime acquires pixels outside captureElement, so a
lost WebGPU device banks the last drawn frame under its labels. Route the
capture through captureElement; do NOT add a new owed row.
Offenders:\n  ${offenders.join("\n  ")}`,
  );
});

test("I3: the owed list is a ratchet — no stale rows, every row a reason", () => {
  const { repaired, gone } = captureSeamFindings(
    residentSources,
    CAPTURE_SEAM_OWED,
  );
  assert.deepEqual(gone, [], `owed rows name no resident probe: ${gone}`);
  assert.deepEqual(
    repaired,
    [],
    `these probes now capture only through the seam and MUST leave the owed
list in the same change: ${repaired.join(", ")}`,
  );
  for (const [name, reason] of Object.entries(CAPTURE_SEAM_OWED)) {
    assert.ok(reason.length >= 20, `${name}'s reason is not a reason`);
    assert.doesNotMatch(reason, /[\r\n]/u, `${name}'s reason spans lines`);
    assert.match(
      reason,
      /\.(?:screenshot|toDataURL)\(/u,
      `${name}'s reason does not name the call it owes`,
    );
  }
});

test("I4 MUTATION control: re-rolling the mechanism probe's capture turns I2 red", () => {
  const donor = "probe-cloud-march-mechanism.mjs";
  const source = residentSources.get(donor);
  const anchor = "captureElement({";
  assert.equal(
    source.split(anchor).length - 1,
    1,
    "the mutation anchor is gone — re-point this control at the live code",
  );
  const mutated = source.replace(
    anchor,
    'page.locator("canvas").first().screenshot({',
  );
  const { offenders, seamUsers } = captureSeamFindings(
    new Map(residentSources).set(donor, mutated),
    CAPTURE_SEAM_OWED,
  );
  assert.deepEqual(offenders, [`${donor}: .screenshot`]);
  assert.ok(!seamUsers.includes(donor));
});

test("I5 MUTATION control: repairing an owed probe turns I3 red", () => {
  const donor = "probe-oit-model-reachable.mjs";
  const mutated = residentSources
    .get(donor)
    .replace(/\.screenshot\s*\(/gu, ".capturedElsewhere(");
  const { repaired } = captureSeamFindings(
    new Map(residentSources).set(donor, mutated),
    CAPTURE_SEAM_OWED,
  );
  assert.deepEqual(repaired, [donor]);
});
