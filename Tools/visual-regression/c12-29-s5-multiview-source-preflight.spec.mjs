// @purpose Q-99 — regression coverage for the multiview probe's new
// pre-launch build-source-identity preflight: `evaluateC1229S5MultiviewSourcePreflight`
// in isolation, and the real `runC1229S5MultiviewProbe` proving no browser
// is launched and a structured ERROR artifact publishes (lock released) when
// the check fails before `browser = await launchBrowser(...)` runs.
// @status ACTIVE
//
// Run: node --test Tools/visual-regression/c12-29-s5-multiview-source-preflight.spec.mjs
//
// No browser is ever launched by this spec — `launchBrowser` is always
// replaced with a poisoned stub that throws if called, and every assertion
// about "no browser" is checked against whether that stub ran, not merely
// against the reported status.
//
// Nothing here writes under the tree's `Build/`: `node --test` runs the
// specs of `test-s5` side by side, and other specs read the real build
// source map. Every source map a probe run is meant to read is written to
// a lane temp directory and handed to the probe through
// `options.buildSourceMapPath`. The AMBIENT source map (the module-level
// default path the probe falls back to) is replaced, in this process only,
// by an in-memory map served to `fs.existsSync`/`statSync`/`accessSync`/
// `readFileSync` for that one path (`withAmbientSourceMap`), and each probe
// run sets it to the OPPOSITE verdict of the injected map: a probe that
// read the ambient path instead of the injected one would reach the other
// outcome, on a built tree and on an unbuilt one alike.

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { withLaneTmp } from "../lib/lane-tmp.mjs";
import { evaluateC1229S5MultiviewSourcePreflight } from "./probe-c12-29-s5-multiview.mjs";
import {
  C12_29_S5_MULTIVIEW_BUILD_SOURCE_FILES,
  C12_29_S5_MULTIVIEW_BUILD_SOURCE_MAP,
} from "./lib/c12-29-s5-multiview-gate.mjs";

const repositoryRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../..",
);

/** The probe's default source-map path: the real build's, never written here. */
const AMBIENT_SOURCE_MAP_PATH = path.join(
  repositoryRoot,
  C12_29_S5_MULTIVIEW_BUILD_SOURCE_MAP,
);

const samePath = (candidate, target) => {
  if (typeof candidate !== "string" && !(candidate instanceof URL)) {
    return false;
  }
  const resolved = path.resolve(
    candidate instanceof URL ? fileURLToPath(candidate) : candidate,
  );
  return process.platform === "win32"
    ? resolved.toLowerCase() === target.toLowerCase()
    : resolved === target;
};

/**
 * Runs `fn` while the probe's ambient source-map path reads as a file holding
 * `mapContent`, for this process only and without touching the disk: the
 * `node:fs` calls a reader of that path makes (`existsSync`, `statSync`,
 * `accessSync`, `readFileSync`) are answered from memory for that one path and
 * passed through for every other. The originals are put back on every way
 * out.
 *
 * @template T
 * @param {object} mapContent
 * @param {() => Promise<T>} fn
 * @returns {Promise<T>}
 */
async function withAmbientSourceMap(mapContent, fn) {
  const target = path.resolve(AMBIENT_SOURCE_MAP_PATH);
  const bytes = Buffer.from(JSON.stringify(mapContent));
  const original = {
    existsSync: fs.existsSync,
    statSync: fs.statSync,
    accessSync: fs.accessSync,
    readFileSync: fs.readFileSync,
  };
  const anchorStats = original.statSync(repositoryRoot);
  const virtualStats = Object.assign(Object.create(anchorStats), {
    size: bytes.byteLength,
    isFile: () => true,
    isDirectory: () => false,
    isSymbolicLink: () => false,
  });
  fs.existsSync = (file, ...rest) =>
    samePath(file, target) || original.existsSync(file, ...rest);
  fs.statSync = (file, ...rest) =>
    samePath(file, target) ? virtualStats : original.statSync(file, ...rest);
  fs.accessSync = (file, ...rest) =>
    samePath(file, target) ? undefined : original.accessSync(file, ...rest);
  fs.readFileSync = (file, options, ...rest) => {
    if (!samePath(file, target)) {
      return original.readFileSync(file, options, ...rest);
    }
    const encoding = typeof options === "string" ? options : options?.encoding;
    return encoding ? bytes.toString(encoding) : Buffer.from(bytes);
  };
  try {
    return await fn();
  } finally {
    Object.assign(fs, original);
  }
}

/**
 * Writes `mapContent` as `<directory>/Build/CesiumUnminified/index.js.map`
 * inside a lane temp directory and returns the path, for a probe run to read
 * through `options.buildSourceMapPath`.
 *
 * @param {string} directory A lane temp directory.
 * @param {object | ((mapPath: string) => object)} mapContent
 * @returns {string}
 */
function stageInjectedSourceMap(directory, mapContent) {
  const mapPath = path.join(
    directory,
    "Build",
    "CesiumUnminified",
    "index.js.map",
  );
  fs.mkdirSync(path.dirname(mapPath), { recursive: true });
  const content =
    typeof mapContent === "function" ? mapContent(mapPath) : mapContent;
  fs.writeFileSync(mapPath, JSON.stringify(content));
  return mapPath;
}

/** A source map that lists no source: every named file is absent from it. */
const EMPTY_SOURCE_MAP = Object.freeze({
  version: 3,
  sources: [],
  sourcesContent: [],
});

/**
 * Builds a source map whose `sources`/`sourcesContent` embed the CURRENT
 * real bytes of every file `C12_29_S5_MULTIVIEW_BUILD_SOURCE_FILES` names —
 * the matching-`sourcesContent` fixture recipe from
 * `build-source-identity.spec.mjs:43-59` (a source's built content equals
 * its live content), applied to the real file set this probe checks, so
 * `inspectBuildSourceIdentity` reports `ok:true` for real, not by
 * construction of a synthetic file list. Each `sources` entry is relative to
 * the directory of `mapPath`, where the map will be read from.
 *
 * @param {string} mapPath
 */
function buildMatchingSourceMap(mapPath) {
  const buildDirectory = path.dirname(mapPath);
  const sources = [];
  const sourcesContent = [];
  for (const relativeFile of C12_29_S5_MULTIVIEW_BUILD_SOURCE_FILES) {
    const absoluteFile = path.join(repositoryRoot, relativeFile);
    const text = fs.readFileSync(absoluteFile, "utf8");
    sources.push(
      path.relative(buildDirectory, absoluteFile).replaceAll("\\", "/"),
    );
    sourcesContent.push(text);
  }
  return { version: 3, sources, sourcesContent };
}

test("evaluateC1229S5MultiviewSourcePreflight: ok:true passes through with no reasons", () => {
  const result = evaluateC1229S5MultiviewSourcePreflight({
    ok: true,
    reasons: [],
    entries: [{ file: "x", exact: true }],
  });
  assert.deepEqual(result, { ok: true, reasons: [] });
});

test("evaluateC1229S5MultiviewSourcePreflight: ok:false carries the real reasons through", () => {
  const result = evaluateC1229S5MultiviewSourcePreflight({
    ok: false,
    reasons: [
      "packages/engine/Source/Renderer/WebGPU/WebGPUContext.ts: current source bytes differ from built sourcesContent",
    ],
  });
  assert.equal(result.ok, false);
  assert.deepEqual(result.reasons, [
    "packages/engine/Source/Renderer/WebGPU/WebGPUContext.ts: current source bytes differ from built sourcesContent",
  ]);
});

// Mutation check (CLAUDE.md Principle 10): an inert version of this helper
// might just check `Boolean(buildSourceIdentity)` (truthy object) rather
// than reading `.ok`, which would wrongly pass a well-formed-but-failed
// snapshot. Cover exactly that shape.
test("mutant check: a well-formed but ok:false object is still refused, not passed through on shape alone", () => {
  const result = evaluateC1229S5MultiviewSourcePreflight({
    ok: false,
    reasons: [
      "some/file.ts: current source bytes differ from built sourcesContent",
    ],
    entries: [],
    sourceMapPath: "/repo/Build/CesiumUnminified/index.js.map",
    sourceMapByteLength: 12345,
    sourceMapSha256: "a".repeat(64),
  });
  assert.equal(result.ok, false);
});

test("evaluateC1229S5MultiviewSourcePreflight: missing/malformed input refuses with a safe fallback reason instead of throwing", () => {
  for (const malformed of [
    null,
    undefined,
    {},
    { ok: false },
    { ok: false, reasons: "not-an-array" },
  ]) {
    const result = evaluateC1229S5MultiviewSourcePreflight(malformed);
    assert.equal(result.ok, false);
    assert.ok(Array.isArray(result.reasons) && result.reasons.length > 0);
  }
});

test("runC1229S5MultiviewProbe: refuses before launching a browser when the build is absent, publishes a structured ERROR artifact, and releases the lock", async () => {
  // Post-review fix: the "build absent" scenario must be INJECTED, not read
  // from the ambient tree. The original version relied on THIS clone never
  // having been built (no real Build/CesiumUnminified/index.js.map) — a
  // harness-supplied-context defect (repo feedback memory: it certifies the
  // clone, not the artifact). On a tree that HAS been built (main, freshly
  // rebuilt before landing), the same assertion failed for the wrong reason
  // — `launchCalled` came back `true` because the real ambient build existed
  // and matched. Fixed by pointing `runC1229S5MultiviewProbe` at an
  // explicitly absent `buildSourceMapPath` — the narrow injection seam added
  // to `probe-c12-29-s5-multiview.mjs` for this fix (defaults to the real
  // path for every caller that does not override it) — so this test is now
  // RED-capable and GREEN on any tree, built or not.
  //
  // To prove the injection, not a lucky absence, controls the outcome: a
  // DECOY build — a fully matching, would-preflight-PASS source map — is
  // what the AMBIENT path reads as while the probe runs
  // (`withAmbientSourceMap`, in memory: the real `Build/` is never written,
  // because the other specs of `test-s5` read it while this one runs). The
  // control test below shows that the probe's default route does read that
  // decoy and passes on it. The probe is told to read a DIFFERENT,
  // never-created path instead, and must still take the absent-build branch
  // — proving it is not reading the decoy.
  const { runC1229S5MultiviewProbe } =
    await import("./probe-c12-29-s5-multiview.mjs");
  await withLaneTmp("multiview-preflight-absent-", (root) =>
    withAmbientSourceMap(
      buildMatchingSourceMap(AMBIENT_SOURCE_MAP_PATH),
      async () => {
        // Deliberately never created — a path inside the lane temp
        // directory, distinct from both `root` itself and the ambient path
        // the decoy answers for.
        const injectedAbsentSourceMapPath = path.join(
          root,
          "no-build-here",
          "index.js.map",
        );
        let launchCalled = false;
        assert.equal(
          fs.existsSync(injectedAbsentSourceMapPath),
          false,
          "the injected path must genuinely be absent for this test to mean anything",
        );
        assert.equal(
          fs.existsSync(AMBIENT_SOURCE_MAP_PATH),
          true,
          "the decoy must be present at the ambient path while the probe runs",
        );

        const result = await runC1229S5MultiviewProbe({
          runId: randomUUID(),
          outputDirectory: root,
          buildSourceMapPath: injectedAbsentSourceMapPath,
          launchBrowser: async () => {
            launchCalled = true;
            throw new Error("launchBrowser must not be called");
          },
        });

        assert.equal(launchCalled, false);
        assert.equal(result.artifact.status, "ERROR");
        assert.equal(result.artifact.exitCode, 2);
        // Names the INJECTED path specifically — proves the injection drove
        // the outcome, not a coincidental read of the ambient (decoy) one.
        assert.match(
          result.artifact.diagnostics.errorMessage,
          /no-build-here[\\/]index\.js\.map/,
        );
        assert.equal(fs.existsSync(path.join(root, "active.lock.json")), false);
      },
    ),
  );
});

test("control: the probe's default route reads the in-memory ambient source map, so each decoy above is one the probe would act on", async () => {
  // Without this control a decoy that the probe never sees would make every
  // "the injected path decides" assertion vacuous. With no
  // `buildSourceMapPath`, the probe reads the ambient path: a matching
  // ambient map must let it reach `launchBrowser`, and an empty one must stop
  // it at the preflight — on a built tree and on an unbuilt one alike,
  // because the real file is never consulted while the decoy is in place.
  const { runC1229S5MultiviewProbe } =
    await import("./probe-c12-29-s5-multiview.mjs");
  for (const [label, ambient, expectLaunch, expectStage] of [
    ["matching", buildMatchingSourceMap(AMBIENT_SOURCE_MAP_PATH), true, "node"],
    ["empty", EMPTY_SOURCE_MAP, false, "preflight"],
  ]) {
    await withLaneTmp("multiview-preflight-control-", (root) =>
      withAmbientSourceMap(ambient, async () => {
        let launchCalled = false;
        const result = await runC1229S5MultiviewProbe({
          runId: randomUUID(),
          outputDirectory: root,
          launchBrowser: async () => {
            launchCalled = true;
            throw new Error("stub: launchBrowser reached");
          },
        });
        assert.equal(launchCalled, expectLaunch, `${label} ambient map`);
        assert.equal(result.artifact.status, "ERROR", `${label} ambient map`);
        assert.equal(
          result.artifact.diagnostics.stage,
          expectStage,
          `${label} ambient map`,
        );
      }),
    );
  }
});

test("runC1229S5MultiviewProbe: refuses before launching a browser when the build source map disagrees with current source, publishes a structured ERROR artifact tagged 'preflight', and releases the lock", async () => {
  // Empty sources/sourcesContent: EVERY file `C12_29_S5_MULTIVIEW_BUILD_SOURCE_FILES`
  // lists reports "source is absent from build source map" — deterministic
  // ok:false without needing to match every real file's live content. The
  // ambient path reads as a MATCHING map meanwhile, so a probe that read it
  // instead of the injected one would pass the preflight.
  const { runC1229S5MultiviewProbe } =
    await import("./probe-c12-29-s5-multiview.mjs");
  await withLaneTmp("multiview-preflight-drift-", (root) =>
    withAmbientSourceMap(
      buildMatchingSourceMap(AMBIENT_SOURCE_MAP_PATH),
      async () => {
        const injectedSourceMapPath = stageInjectedSourceMap(
          path.join(root, "staged"),
          EMPTY_SOURCE_MAP,
        );
        let launchCalled = false;
        const result = await runC1229S5MultiviewProbe({
          runId: randomUUID(),
          outputDirectory: root,
          buildSourceMapPath: injectedSourceMapPath,
          launchBrowser: async () => {
            launchCalled = true;
            throw new Error("launchBrowser must not be called");
          },
        });

        assert.equal(launchCalled, false);
        assert.equal(result.artifact.status, "ERROR");
        assert.equal(result.artifact.exitCode, 2);
        assert.equal(result.artifact.diagnostics.stage, "preflight");
        assert.match(
          result.artifact.diagnostics.errorMessage,
          /\[structural\] build source preflight failed/,
        );
        // The refusal carries the injected map's own fault.
        assert.match(
          result.artifact.diagnostics.errorMessage,
          /source map has no sources/,
        );
        assert.equal(fs.existsSync(path.join(root, "active.lock.json")), false);
      },
    ),
  );
});

test("FU-2: runC1229S5MultiviewProbe: a MATCHING build source map lets the probe reach launchBrowser (positive path)", async () => {
  // Q-99's original spec asserted only `launchCalled === false` in both
  // e2e cases — an always-refuse mutant (`if (true) throw ...` in place of
  // `if (!sourcePreflight.ok) throw ...`) would satisfy every assertion in
  // this file and permanently brick multiview with a green suite. This test
  // closes that gap: a source map whose `sourcesContent` matches every real
  // file `C12_29_S5_MULTIVIEW_BUILD_SOURCE_FILES` names must let the probe
  // PAST the preflight and reach `launchBrowser`. The ambient path reads as
  // an EMPTY map meanwhile, so a probe that read it instead of the injected
  // one would be refused at the preflight.
  const { runC1229S5MultiviewProbe } =
    await import("./probe-c12-29-s5-multiview.mjs");
  await withLaneTmp("multiview-preflight-match-", (root) =>
    withAmbientSourceMap(EMPTY_SOURCE_MAP, async () => {
      const injectedSourceMapPath = stageInjectedSourceMap(
        path.join(root, "staged"),
        buildMatchingSourceMap,
      );
      let launchCalled = false;
      // No real browser is launched: this stub records the call, then throws
      // immediately to abort before any Playwright/Edge automation — proving
      // reachability, not driving a session (HARD RULE: no browsers). Verified
      // empirically (not assumed): `runC1229S5MultiviewProbe` resolves
      // normally here rather than rejecting — `browser` is still `undefined`
      // when `launchBrowser` throws, so the same catch-all that handles the
      // "build absent"/"drift" cases above takes over and publishes an ERROR
      // artifact (`stage: "node"`, since this throw carries no
      // `c1229MultiviewDiagnostic`) instead of propagating the stub's error.
      const result = await runC1229S5MultiviewProbe({
        runId: randomUUID(),
        outputDirectory: root,
        buildSourceMapPath: injectedSourceMapPath,
        launchBrowser: async () => {
          launchCalled = true;
          throw new Error(
            "stub: launchBrowser reached, aborting before any real browser work",
          );
        },
      });

      assert.equal(
        launchCalled,
        true,
        "a matching build source map must let the probe reach launchBrowser",
      );
      assert.equal(result.artifact.status, "ERROR");
      assert.equal(result.artifact.diagnostics.stage, "node");
      assert.match(
        result.artifact.diagnostics.errorMessage,
        /stub: launchBrowser reached/,
      );
    }),
  );
});
