// s5-split-companion-closure.spec.mjs
// @purpose Every source list of every S5 gate library is classified live or frozen: each live list that names a split host also names each of that host's companions (from the stub bundler's SPLIT_COMPANIONS table), each frozen list names none, and a list nobody classified fails by name; and the terrain-selection probe refuses a run whose companion build-source identity is not exact.
// @status ACTIVE
//
// A host split into companion modules keeps only part of its code; a gate
// whose live list names the host and not the companions proves the host's
// bytes against the build and misses an edit of the moved code. A frozen list
// stands for evidence published before the split, so it must keep its
// published members: the companions are subtracted from it. The libraries are
// read from disk, so a new S5 gate library is classified or this spec fails.
//
// Run: node --test Tools/visual-regression/s5-split-companion-closure.spec.mjs

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import { compareBuildSourceIdentity } from "./lib/build-source-identity.mjs";
import { SPLIT_COMPANIONS } from "./lib/engine-stub-bundler.mjs";
import {
  splitCompanionIdentityErrorReason,
  splitCompanionIdentityReasons,
} from "./lib/s5-split-companion-identity.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..", "..");
const LIB = path.join(HERE, "lib");

/**
 * Gate library -> its exported source lists that name a split host, by kind.
 * LIVE: the lists a probe proves against the build now. FROZEN: the identity
 * of evidence already published.
 */
const CLASSIFICATION = {
  "c12-29-s5-custom-ellipsoid-gate.mjs": {
    live: [
      "C12_29_S5_CUSTOM_SOURCE_FILES",
      "C12_29_S5_CUSTOM_BUILD_SOURCE_FILES",
      "C12_29_S5_CUSTOM_LOCAL_FILES",
    ],
    frozen: [
      "C12_29_S5_CUSTOM_V6_SOURCE_FILES",
      "C12_29_S5_CUSTOM_V6_BUILD_SOURCE_FILES",
      "C12_29_S5_CUSTOM_V4_SOURCE_FILES",
      "C12_29_S5_CUSTOM_V4_BUILD_SOURCE_FILES",
    ],
  },
  "c12-29-s5-dense-cost-gate.mjs": {
    live: [
      "C12_29_S5_DENSE_NASA_V5_SOURCE_FILES",
      "C12_29_S5_DENSE_SOURCE_FILES",
      "C12_29_S5_DENSE_BUILD_SOURCE_FILES",
      "C12_29_S5_DENSE_LOCAL_FILES",
    ],
    frozen: [
      "C12_29_S5_DENSE_SUPERSEDED_SOURCE_FILES",
      "C12_29_S5_DENSE_SUPERSEDED_BUILD_SOURCE_FILES",
      "C12_29_S5_DENSE_SUPERSEDED_LOCAL_FILES",
    ],
  },
  "c12-29-s5-multiview-gate.mjs": {
    live: [
      "C12_29_S5_MULTIVIEW_SOURCE_FILES",
      "C12_29_S5_MULTIVIEW_BUILD_SOURCE_FILES",
    ],
    frozen: [],
  },
  // Names the scene renderer, split on main with its companions listed.
  "c12-29-s5-replacement-device-gate.mjs": {
    live: [
      "C12_29_S5_REPLACEMENT_SOURCE_FILES",
      "C12_29_S5_REPLACEMENT_LOCAL_FILES",
    ],
    frozen: [],
  },
  "c12-29-s5-svs-footprint-gate.mjs": {
    live: ["C12_29_S5_SVS_SOURCE_FILES", "C12_29_S5_SVS_BUILD_SOURCE_FILES"],
    frozen: [
      "C12_29_S5_SVS_V4_SOURCE_FILES",
      "C12_29_S5_SVS_V4_BUILD_SOURCE_FILES",
    ],
  },
  "c12-29-s5-terrain-selection-gate.mjs": {
    live: ["C12_29_S5_LIVE_SOURCE_FILES"],
    frozen: ["C12_29_S5_SOURCE_FILES", "C12_29_S5_BUILD_SOURCE_FILES"],
  },
};

const GATE_LIBRARIES = fs
  .readdirSync(LIB)
  .filter((name) => /^c12-29-s5-.+-gate\.mjs$/u.test(name))
  .sort();

const modules = Object.fromEntries(
  await Promise.all(
    GATE_LIBRARIES.map(async (name) => [
      name,
      await import(pathToFileURL(path.join(LIB, name)).href),
    ]),
  ),
);

const stemOf = (file) =>
  path.posix.basename(String(file)).replace(/\.(ts|js)$/u, "");
const COMPANION_STEMS = new Set([...SPLIT_COMPANIONS.values()].flat());

/** The repository path of an engine module stem, beside its host, as it exists. */
function companionPath(hostPath, stem) {
  const dir = path.posix.dirname(hostPath);
  const found = [".ts", ".js"]
    .map((ext) => `${dir}/${stem}${ext}`)
    .filter((candidate) => fs.existsSync(path.join(ROOT, candidate)));
  assert.equal(found.length, 1, `${stem} beside ${hostPath}`);
  return found[0];
}

/** For one list: [host path, missing companion paths] for every split host it names. */
function splitHostsIn(list) {
  const rows = [];
  for (const file of list) {
    const stem = stemOf(file);
    if (!SPLIT_COMPANIONS.has(stem)) {
      continue;
    }
    const missing = SPLIT_COMPANIONS.get(stem)
      .map((companion) => companionPath(file, companion))
      .filter((companion) => !list.includes(companion));
    rows.push([file, missing]);
  }
  return rows;
}

/** Exported string lists of a library that name a split host. */
function listsNamingASplitHost(module) {
  return Object.entries(module)
    .filter(
      ([, value]) =>
        Array.isArray(value) &&
        value.every((entry) => typeof entry === "string") &&
        value.some((entry) => SPLIT_COMPANIONS.has(stemOf(entry))),
    )
    .map(([name]) => name)
    .sort();
}

function classifiedLists(kind) {
  return GATE_LIBRARIES.flatMap((library) =>
    (CLASSIFICATION[library]?.[kind] ?? []).map((name) => [
      `${library.replace(/\.mjs$/u, "")}.${name}`,
      modules[library][name],
    ]),
  );
}

test("every S5 gate library on disk classifies each list that names a split host", () => {
  assert.ok(GATE_LIBRARIES.length >= 6, "the S5 gate libraries are read");
  for (const library of GATE_LIBRARIES) {
    const row = CLASSIFICATION[library];
    assert.ok(row, `${library} is not classified`);
    const classified = [...row.live, ...row.frozen].sort();
    assert.deepEqual(
      listsNamingASplitHost(modules[library]),
      classified,
      `${library}: lists naming a split host`,
    );
  }
});

test("every live S5 source list names each companion of every split host it names", () => {
  const gaps = [];
  for (const [list, files] of classifiedLists("live")) {
    const rows = splitHostsIn(files);
    assert.ok(rows.length > 0, `${list}: names no split host`);
    for (const [host, missing] of rows) {
      for (const companion of missing) {
        gaps.push(`${list}: ${host} -> ${companion}`);
      }
    }
  }
  assert.deepEqual(gaps, []);
});

test("every frozen S5 source list keeps its published members: no split companion", () => {
  const leaks = [];
  for (const [list, files] of classifiedLists("frozen")) {
    for (const file of files) {
      if (COMPANION_STEMS.has(stemOf(file))) {
        leaks.push(`${list}: ${file}`);
      }
    }
  }
  assert.deepEqual(leaks, []);
});

test("each live list names each of its files once", () => {
  for (const [list, files] of classifiedLists("live")) {
    assert.equal(new Set(files).size, files.length, list);
  }
});

// The terrain-selection probe proves its split companions against the build
// source map and puts the verdict's reasons into its provenance snapshot, whose
// reasons must be empty for the gate to fold anything but STRUCTURAL.
const COMPANION =
  "packages/engine/Source/Renderer/WebGPU/WebGPUGlobeSurfaceTileBlocksUB.ts";

function companionIdentity(embedded) {
  return compareBuildSourceIdentity({
    sourceMap: { sources: [`../../${COMPANION}`], sourcesContent: [embedded] },
    sourceMapPath: path.join(ROOT, "Build/CesiumUnminified/index.js.map"),
    sources: [
      { file: COMPANION, bytes: fs.readFileSync(path.join(ROOT, COMPANION)) },
    ],
    repoRoot: ROOT,
  });
}

test("terrain-selection: an inexact companion identity gives the snapshot a reason; an exact one gives none", () => {
  const bytes = fs.readFileSync(path.join(ROOT, COMPANION), "utf8");
  const exact = companionIdentity(bytes);
  assert.equal(exact.ok, true, JSON.stringify(exact.reasons));
  assert.deepEqual(splitCompanionIdentityReasons(exact), []);

  const drifted = companionIdentity(`${bytes}// an edit of the moved code\n`);
  assert.notEqual(drifted.ok, true);
  const reasons = splitCompanionIdentityReasons(drifted);
  assert.ok(reasons.length > 0, "a drifted companion refuses the run");
  assert.ok(reasons.every((reason) => reason.startsWith("split companion")));

  assert.deepEqual(splitCompanionIdentityReasons({ ok: false, reasons: [] }), [
    "split companion build source identity is not exact",
  ]);
  assert.deepEqual(splitCompanionIdentityReasons(undefined), [
    "split companion build source identity is not exact",
  ]);
  assert.match(
    splitCompanionIdentityErrorReason(new Error("no source map")),
    /^split companion build source identity: no source map$/u,
  );
});

test("terrain-selection: the probe puts the companion reasons into its snapshot reasons", () => {
  const probe = fs.readFileSync(
    path.join(HERE, "probe-c12-29-s5-terrain-selection.mjs"),
    "utf8",
  );
  assert.match(
    probe,
    /reasons\.push\(\s*\.\.\.splitCompanionIdentityReasons\(\s*inspectBuildSourceIdentity\(\{[\s\S]*?C12_29_S5_SPLIT_COMPANION_SOURCE_FILES/u,
  );
  assert.match(
    probe,
    /reasons\.push\(splitCompanionIdentityErrorReason\(error\)\)/u,
  );
  assert.match(probe, /ok: reasons\.length === 0,/u);
});
