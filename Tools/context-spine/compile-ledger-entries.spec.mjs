// compile-ledger-entries.spec.mjs — compileLedgerEntries returns what indexLedger writes.
// @purpose Pin Tools/context-spine/extract-ledger.mjs compileLedgerEntries: on a hermetic fixture it compiles a hand-derived set of entries and indexLedger writes exactly those to a fresh database; on the real tree the database rows equal the compiled entries; a missing docs directory compiles nothing and leaves an existing ledger untouched.
// @status ACTIVE
//
// Run: node --test Tools/context-spine/compile-ledger-entries.spec.mjs (npm home: test-context-spine)
//
// WHY A HAND-DERIVED FIXTURE AS WELL AS THE REAL-TREE AGREEMENT. indexLedger
// calls compileLedgerEntries, so a change inside compileLedgerEntries reaches
// both sides of a database-versus-compile comparison alike and that comparison
// cannot see it. The fixture entries below were derived by reading each parser
// against the fixture text, field by field, so a parser change that moves any
// written field turns case 1 red. The real-tree case pins the other half: that
// the database holds every compiled field as written (the write loop).

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { withLaneTmp } from "../lib/lane-tmp.mjs";
import {
  ACTIVE_LEDGER_STATUSES,
  compileLedgerEntries,
  indexLedger,
} from "./extract-ledger.mjs";
import { AUTHORITY_RANK, openContextDatabase } from "./schema.mjs";

const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../..",
);

/** The fixture's docs, one string per file, LF line endings. */
const FIXTURE_FILES = {
  "MAINTAINER_RULINGS_2099-01-01.md": [
    "# Maintainer rulings, 2099-01-01",
    "",
    "## R-2099-01-01-1 — First subject",
    "",
    "Authority: the maintainer.",
    "",
    "Ruled: keep `Tools/alpha.mjs` as it is (Batch 7).",
    "",
    "## R-2099-01-01-2 — Second subject",
    "",
    "This supersedes R-2099-01-01-1 in full.",
    "",
    "| Id | Subject | Decision |",
    "| --- | --- | --- |",
    "| R-2099-01-01-3 | Row subject | Row decision, Batch 9. |",
  ],
  "QUEUE_2099-01-01_FIXTURE.md": [
    "# Queue fixture",
    "",
    "| Row | Work | Status |",
    "| --- | --- | --- |",
    "| `C99-01` | Build the thing, Batch 12 | DONE |",
    "| `AR-D01` | Decide the thing | OPEN |",
  ],
  "CAMPAIGN_STATE.md": [
    "# Campaign state",
    "",
    "## Campaigns",
    "",
    "### C99 — Fixture campaign",
    "",
    "Status: HELD until Batch 20.",
    "",
    "## Other",
  ],
  "CONSOLIDATED_REMEDIATION_BLUEPRINT_2099-01-01.md": [
    "# Blueprint",
    "",
    "| File | Findings | Epics | Summary |",
    "| --- | --- | --- | --- |",
    "| `gamma.ts` | **4** | EPIC-01 | Four findings. |",
    "",
    "## EPIC-01: Fixture epic (owner: nobody)",
    "",
    "The epic names `Tools/beta.mjs` and Batch 30.",
  ],
  "CONSOLIDATED_REMEDIATION_BLUEPRINT_2099-01-02.md": [
    "| `gamma.ts` | **5** | EPIC-02 | Five findings. |",
  ],
  "DEFERRED_WORK.md": [
    "# Deferred work",
    "",
    "## HOW TO READ THIS FILE",
    "",
    "Read it.",
    "",
    "## NEW-FIXTURE-1 — open item",
    "",
    "**Status:** OPEN. Names `delta.wgsl`.",
    "",
    "### Closed item CLOSED",
    "",
    "Done in Batch 40.",
  ],
  "FEATURE_INVENTORY.md": [
    "# Feature inventory",
    "",
    "## Fixture feature",
    "",
    "Partial support (Batch 50).",
  ],
};

const DOC = (name) => `migration_doc/${name}`;

/** One expected entry, in compile order, with the fields the database stores. */
const entry = (fields) => ({ amendsIds: [], citedPaths: [], ...fields });

/** The entries the parsers make of FIXTURE_FILES, derived by hand from each parser's rules. */
const EXPECTED_ENTRIES = [
  entry({
    id: "R-2099-01-01-1",
    sourceFile: DOC("MAINTAINER_RULINGS_2099-01-01.md"),
    startLine: 3,
    endLine: 8,
    authorityRank: AUTHORITY_RANK.MAINTAINER_RULING,
    docKind: "ruling",
    status: "AMENDED",
    batchNum: 7,
    title: "R-2099-01-01-1 — First subject",
    summary:
      "[Amended by R-2099-01-01-2] Ruled: keep `Tools/alpha.mjs` as it is (Batch 7).",
    citedPaths: ["Tools/alpha.mjs"],
  }),
  entry({
    id: "R-2099-01-01-2",
    sourceFile: DOC("MAINTAINER_RULINGS_2099-01-01.md"),
    startLine: 9,
    endLine: 14,
    authorityRank: AUTHORITY_RANK.MAINTAINER_RULING,
    docKind: "ruling",
    status: "ACTIVE",
    batchNum: null,
    title: "R-2099-01-01-2 — Second subject",
    summary: "This supersedes R-2099-01-01-1 in full.",
    amendsIds: ["R-2099-01-01-1"],
  }),
  entry({
    id: "R-2099-01-01-3",
    sourceFile: DOC("MAINTAINER_RULINGS_2099-01-01.md"),
    startLine: 15,
    endLine: 15,
    authorityRank: AUTHORITY_RANK.MAINTAINER_RULING,
    docKind: "ruling",
    status: "ACTIVE",
    batchNum: 9,
    title: "R-2099-01-01-3 — Row subject",
    summary: "Row decision, Batch 9.",
  }),
  entry({
    id: "queue:C99-01",
    sourceFile: DOC("QUEUE_2099-01-01_FIXTURE.md"),
    startLine: 5,
    endLine: 5,
    authorityRank: AUTHORITY_RANK.CAMPAIGN_QUEUE,
    docKind: "queue-row",
    status: "CLOSED",
    batchNum: 12,
    title: "C99-01 — Build the thing, Batch 12",
    summary: "DONE || Build the thing, Batch 12",
  }),
  entry({
    id: "queue:AR-D01",
    sourceFile: DOC("QUEUE_2099-01-01_FIXTURE.md"),
    startLine: 6,
    endLine: 6,
    authorityRank: AUTHORITY_RANK.CAMPAIGN_QUEUE,
    docKind: "queue-row",
    status: "OPEN",
    batchNum: null,
    title: "AR-D01 — Decide the thing",
    summary: "OPEN || Decide the thing",
  }),
  entry({
    id: "campaign:C99",
    sourceFile: DOC("CAMPAIGN_STATE.md"),
    startLine: 5,
    endLine: 8,
    authorityRank: AUTHORITY_RANK.CAMPAIGN_STATE,
    docKind: "campaign-state",
    status: "HELD",
    batchNum: 20,
    title: "C99 — Fixture campaign",
    summary: "Status: HELD until Batch 20.",
  }),
  entry({
    id: "hotspot:gamma.ts",
    sourceFile: DOC("CONSOLIDATED_REMEDIATION_BLUEPRINT_2099-01-01.md"),
    startLine: 5,
    endLine: 5,
    authorityRank: AUTHORITY_RANK.BLUEPRINT,
    docKind: "blueprint-hotspot",
    status: "ACTIVE",
    batchNum: null,
    title: "Hotspot gamma.ts (4 findings — EPIC-01)",
    summary: "gamma.ts: 4 audit findings across EPIC-01. Four findings.",
    citedPaths: ["gamma.ts"],
  }),
  entry({
    id: "blueprint:EPIC-01",
    sourceFile: DOC("CONSOLIDATED_REMEDIATION_BLUEPRINT_2099-01-01.md"),
    startLine: 7,
    endLine: 10,
    authorityRank: AUTHORITY_RANK.BLUEPRINT,
    docKind: "blueprint-epic",
    status: "ACTIVE",
    batchNum: 30,
    title: "EPIC-01 — Fixture epic",
    summary: "The epic names `Tools/beta.mjs` and Batch 30.",
    citedPaths: ["Tools/beta.mjs"],
  }),
  entry({
    id: "hotspot:gamma.ts",
    sourceFile: DOC("CONSOLIDATED_REMEDIATION_BLUEPRINT_2099-01-02.md"),
    startLine: 1,
    endLine: 1,
    authorityRank: AUTHORITY_RANK.BLUEPRINT,
    docKind: "blueprint-hotspot",
    status: "ACTIVE",
    batchNum: null,
    title: "Hotspot gamma.ts (5 findings — EPIC-02)",
    summary: "gamma.ts: 5 audit findings across EPIC-02. Five findings.",
    citedPaths: ["gamma.ts"],
  }),
  entry({
    id: "deferred-work:NEW-FIXTURE-1",
    sourceFile: DOC("DEFERRED_WORK.md"),
    startLine: 7,
    endLine: 10,
    authorityRank: AUTHORITY_RANK.LEDGER_INVENTORY,
    docKind: "deferred-work",
    status: "ACTIVE",
    batchNum: null,
    title: "NEW-FIXTURE-1 — open item",
    summary: "**Status:** OPEN. Names `delta.wgsl`.",
    citedPaths: ["delta.wgsl"],
  }),
  entry({
    id: "deferred-work:deferred-work-L11",
    sourceFile: DOC("DEFERRED_WORK.md"),
    startLine: 11,
    endLine: 14,
    authorityRank: AUTHORITY_RANK.LEDGER_INVENTORY,
    docKind: "deferred-work",
    status: "CLOSED",
    batchNum: 40,
    title: "Closed item CLOSED",
    summary: "Done in Batch 40.",
  }),
  entry({
    id: "feature-inventory:feature-inventory-L3",
    sourceFile: DOC("FEATURE_INVENTORY.md"),
    startLine: 3,
    endLine: 6,
    authorityRank: AUTHORITY_RANK.LEDGER_INVENTORY,
    docKind: "feature-inventory",
    status: "PARTIAL",
    batchNum: 50,
    title: "Fixture feature",
    summary: "Partial support (Batch 50).",
  }),
];

/** Write the fixture docs under `dir/migration_doc`. */
function writeFixture(dir) {
  const docs = path.join(dir, "migration_doc");
  fs.mkdirSync(docs, { recursive: true });
  for (const [name, lines] of Object.entries(FIXTURE_FILES)) {
    fs.writeFileSync(path.join(docs, name), `${lines.join("\n")}\n`);
  }
}

/** The fields of a compiled entry that the database stores, in compile shape. */
function stored(compiledEntry) {
  return {
    id: compiledEntry.id,
    sourceFile: compiledEntry.sourceFile,
    startLine: compiledEntry.startLine,
    endLine: compiledEntry.endLine,
    authorityRank: compiledEntry.authorityRank,
    docKind: compiledEntry.docKind,
    status: compiledEntry.status,
    batchNum: compiledEntry.batchNum ?? null,
    title: compiledEntry.title,
    summary: compiledEntry.summary,
    amendsIds: [...(compiledEntry.amendsIds ?? [])],
    citedPaths: [...(compiledEntry.citedPaths ?? [])],
  };
}

/** A `ledger_entries` row as the write loop should store a compiled entry. */
function asEntryRow(compiledEntry) {
  const amends = compiledEntry.amendsIds ?? [];
  const cited = compiledEntry.citedPaths ?? [];
  return {
    id: compiledEntry.id,
    source_file: compiledEntry.sourceFile,
    start_line: compiledEntry.startLine,
    end_line: compiledEntry.endLine,
    authority_rank: compiledEntry.authorityRank,
    doc_kind: compiledEntry.docKind,
    status: compiledEntry.status,
    batch_num: compiledEntry.batchNum ?? null,
    title: compiledEntry.title,
    summary: compiledEntry.summary,
    amends_ids: amends.length > 0 ? amends.join(",") : null,
    cited_paths: cited.length > 0 ? cited.join(" ") : null,
  };
}

/** A `ledger_fts` row as the write loop should store a compiled entry. */
function asFtsRow(compiledEntry) {
  return {
    id: compiledEntry.id,
    title: compiledEntry.title,
    summary: compiledEntry.summary,
    cited_paths: (compiledEntry.citedPaths ?? []).join(" "),
    doc_kind: compiledEntry.docKind,
    status: compiledEntry.status,
  };
}

/** Rows keyed by id with the later entry of a repeated id kept, as `INSERT OR REPLACE` keeps it. */
function lastPerId(rows) {
  const byId = new Map();
  for (const row of rows) byId.set(row.id, row);
  return [...byId.values()];
}

const byIdThenJson = (a, b) =>
  a.id.localeCompare(b.id) ||
  JSON.stringify(a).localeCompare(JSON.stringify(b));

/** Every row of a table as plain objects, sorted. */
function readTable(db, sql) {
  return db
    .prepare(sql)
    .all()
    .map((row) => ({ ...row }))
    .sort(byIdThenJson);
}

/** Assert that `db` holds exactly what the write loop should make of `compiled`. */
function assertDatabaseHolds(db, compiled, stats) {
  assert.deepEqual(
    readTable(db, "SELECT * FROM ledger_entries"),
    lastPerId(compiled).map(asEntryRow).sort(byIdThenJson),
  );
  assert.deepEqual(
    readTable(
      db,
      "SELECT id, title, summary, cited_paths, doc_kind, status FROM ledger_fts",
    ),
    compiled.map(asFtsRow).sort(byIdThenJson),
  );
  assert.deepEqual(stats, {
    entryCount: compiled.length,
    activeCount: compiled.filter((e) => ACTIVE_LEDGER_STATUSES.has(e.status))
      .length,
    rulingCount: compiled.filter((e) => e.docKind === "ruling").length,
  });
}

describe("compileLedgerEntries: the ledger's entries without a database", () => {
  it("1 compiles the hermetic fixture into the hand-derived entries, and indexLedger writes exactly those", () =>
    withLaneTmp("compile-ledger-fixture-", (dir) => {
      writeFixture(dir);
      const compiled = compileLedgerEntries(dir);
      assert.deepEqual(compiled.map(stored), EXPECTED_ENTRIES);

      const db = openContextDatabase(":memory:");
      try {
        const stats = indexLedger(db, dir);
        assert.deepEqual(stats, {
          entryCount: 12,
          activeCount: 9,
          rulingCount: 3,
        });
        assertDatabaseHolds(db, EXPECTED_ENTRIES, stats);
      } finally {
        db.close();
      }
    }));

  it("2 on the real tree, the rows indexLedger writes to a fresh database equal compileLedgerEntries' output", () => {
    const compiled = compileLedgerEntries(REPO_ROOT);
    assert.ok(
      compiled.filter((e) => e.docKind === "ruling").length >= 300,
      `the real record should hold at least 300 rulings, compiled ${compiled.length} entries`,
    );
    const db = openContextDatabase(":memory:");
    try {
      const stats = indexLedger(db, REPO_ROOT);
      assertDatabaseHolds(db, compiled, stats);
    } finally {
      db.close();
    }
  });

  it("3 a missing docs directory compiles to no entries, and indexLedger leaves an existing ledger untouched", () =>
    withLaneTmp("compile-ledger-missing-", (dir) => {
      writeFixture(dir);
      const db = openContextDatabase(":memory:");
      try {
        indexLedger(db, dir);
        const before = readTable(db, "SELECT * FROM ledger_entries");
        assert.equal(before.length, 11);

        const empty = path.join(dir, "no-docs-here");
        fs.mkdirSync(empty);
        assert.deepEqual(compileLedgerEntries(empty), []);
        assert.deepEqual(indexLedger(db, empty), {
          entryCount: 0,
          activeCount: 0,
          rulingCount: 0,
        });
        assert.deepEqual(readTable(db, "SELECT * FROM ledger_entries"), before);
      } finally {
        db.close();
      }
    }));
});
