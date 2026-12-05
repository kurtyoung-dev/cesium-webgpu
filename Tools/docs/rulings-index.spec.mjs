// rulings-index.spec.mjs — fixture contract for Tools/docs/rulings-index.mjs.
// @purpose Pin the rulings index generator on a fixture record: the generated rows match the fixture, --check reds when a ruling is added without regenerating (and holds on a CRLF checkout), and --check-refs reds on a cited ruling id the record does not hold.
// @status ACTIVE
//
// Run: node --test Tools/docs/rulings-index.spec.mjs (npm home: test-context-spine)
//
// The fixture record is written under the lane temp root, which is not a git
// work tree, so --check-refs scans every *.md under it; case 5 pins that.

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";

import { withLaneTmp } from "../lib/lane-tmp.mjs";
import {
  INDEX_REL_PATH,
  WRITE_COMMAND,
  buildRulingsIndex,
  listDocsToScan,
  oneLine,
  runCli,
} from "./rulings-index.mjs";

const FIXTURE_FILES = {
  "migration_doc/MAINTAINER_RULINGS_2099-01-01.md": [
    "# Maintainer rulings, 2099-01-01",
    "",
    "## R-2099-01-01-1 — First | subject",
    "",
    "Ruled: the first rule.",
    "",
    "## R-2099-01-01-2 — Second subject",
    "",
    "This supersedes R-2099-01-01-1 in full, and names AR-D02.",
    "",
    "| Id | Subject | Decision |",
    "| --- | --- | --- |",
    "| R-2099-01-02-M1 | Row subject | Row decision. |",
  ],
  "migration_doc/MAINTAINER_RULINGS_2099-01-03.md": [
    "# Maintainer rulings, 2099-01-03",
    "",
    "## R-2099-01-03-1 — Newest subject",
    "",
    "Ruled: the newest rule.",
  ],
  "migration_doc/QUEUE_2099-01-01_DECISIONS.md": [
    "# Decisions",
    "",
    "| Row | Finding ids | Priority — reason | Kind | Question, and the evidence each way |",
    "| --- | --- | --- | --- | --- |",
    "| `AR-D02` | F-2 | **P1** — decides the second thing | DECISION | **Question:** keep the second thing? Cites R-2099-01-01-1. |",
    "| `AR-D01` | F-1 | **DECIDED 2099-01-02 (ruling R-2099-01-02-M1): KEEP IT.** | DECISION | **Question:** keep the first thing? |",
    "| `AR-001` | F-3 | **P2** — not a decision row | WORK | n/a |",
  ],
  "notes/CITES.md": [
    "# Notes",
    "",
    "See R-2099-01-01-1 and R-2099-01-02-M1; R-2099-01-01-2 amends the first.",
  ],
};

/** The table rows the fixture must generate, newest ruling first, derived by hand. */
const EXPECTED_RULING_ROWS = [
  "| `R-2099-01-03-1` | 2099-01-03 | ACTIVE | Newest subject | [MAINTAINER_RULINGS_2099-01-03.md:3](MAINTAINER_RULINGS_2099-01-03.md#L3) | — | — |",
  "| `R-2099-01-02-M1` | 2099-01-02 | ACTIVE | Row subject | [MAINTAINER_RULINGS_2099-01-01.md:13](MAINTAINER_RULINGS_2099-01-01.md#L13) | — | — |",
  "| `R-2099-01-01-2` | 2099-01-01 | ACTIVE | Second subject | [MAINTAINER_RULINGS_2099-01-01.md:7](MAINTAINER_RULINGS_2099-01-01.md#L7) | `R-2099-01-01-1` | — |",
  "| `R-2099-01-01-1` | 2099-01-01 | AMENDED | First \\| subject | [MAINTAINER_RULINGS_2099-01-01.md:3](MAINTAINER_RULINGS_2099-01-01.md#L3) | — | `R-2099-01-01-2` |",
];

const EXPECTED_DECISION_ROWS = [
  "| `AR-D01` | DECIDED 2099-01-02 (ruling R-2099-01-02-M1) | keep the first thing? | [QUEUE_2099-01-01_DECISIONS.md:6](QUEUE_2099-01-01_DECISIONS.md#L6) | `R-2099-01-02-M1` | — |",
  "| `AR-D02` | P1 | keep the second thing? Cites R-2099-01-01-1. | [QUEUE_2099-01-01_DECISIONS.md:5](QUEUE_2099-01-01_DECISIONS.md#L5) | `R-2099-01-01-1` | `R-2099-01-01-2` |",
];

/** Write the fixture record under `dir`. */
function writeFixture(dir) {
  for (const [rel, lines] of Object.entries(FIXTURE_FILES)) {
    const abs = path.join(dir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, `${lines.join("\n")}\n`);
  }
}

/** Run the CLI in process and capture its exit code and output. */
function cli(argv) {
  let out = "";
  let err = "";
  const status = runCli(argv, {
    stdout: { write: (text) => (out += text) },
    stderr: { write: (text) => (err += text) },
  });
  return { status, out, err };
}

describe("rulings-index: generated from the rulings record", () => {
  it("1 the generated rows match the fixture, with the generated-file header", () =>
    withLaneTmp("rulings-index-rows-", (dir) => {
      writeFixture(dir);
      const text = buildRulingsIndex(dir);
      const lines = text.split("\n");

      assert.equal(lines[0], "# Rulings index");
      assert.ok(
        lines.some(
          (line) =>
            line.includes("GENERATED FILE: never hand-edit") &&
            line.includes(WRITE_COMMAND),
        ),
        "the header says the file is generated and names the command",
      );
      assert.ok(
        lines.includes("## Rulings (4 from 2 files: ACTIVE 3, AMENDED 1)"),
      );
      assert.ok(lines.includes("## Queue decision rows (2)"));
      assert.deepEqual(
        lines.filter((line) => line.startsWith("| `R-")),
        EXPECTED_RULING_ROWS,
      );
      assert.deepEqual(
        lines.filter((line) => line.startsWith("| `AR-")),
        EXPECTED_DECISION_ROWS,
      );
      assert.ok(
        text.endsWith("|\n"),
        "one trailing newline after the last row",
      );
    }));

  it("2 --check is green on a fresh --write and red once a ruling is added without regenerating", () =>
    withLaneTmp("rulings-index-check-", (dir) => {
      writeFixture(dir);
      assert.equal(cli(["--check", "--root", dir]).status, 1, "missing file");
      assert.equal(cli(["--write", "--root", dir]).status, 0);
      assert.equal(cli(["--check", "--root", dir]).status, 0);

      fs.appendFileSync(
        path.join(dir, "migration_doc/MAINTAINER_RULINGS_2099-01-03.md"),
        "\n## R-2099-01-03-2 — Added later\n\nRuled: added.\n",
      );
      const stale = cli(["--check", "--root", dir]);
      assert.equal(stale.status, 1);
      assert.match(stale.out, /RULINGS_INDEX\.md is stale from line \d+/);

      assert.equal(cli(["--write", "--root", dir]).status, 0);
      assert.equal(cli(["--check", "--root", dir]).status, 0);
      assert.match(
        fs.readFileSync(path.join(dir, INDEX_REL_PATH), "utf8"),
        /\| `R-2099-01-03-2` \| 2099-01-03 \| ACTIVE \| Added later \|/,
      );
    }));

  it("3 --check holds on a CRLF checkout of a current file", () =>
    withLaneTmp("rulings-index-crlf-", (dir) => {
      writeFixture(dir);
      assert.equal(cli(["--write", "--root", dir]).status, 0);
      const file = path.join(dir, INDEX_REL_PATH);
      fs.writeFileSync(
        file,
        fs.readFileSync(file, "utf8").replace(/\n/g, "\r\n"),
      );
      assert.equal(cli(["--check", "--root", dir]).status, 0);
    }));

  it("4 --check-refs is green when every cited id names a ruling and red on a dangling id, which it names", () =>
    withLaneTmp("rulings-index-refs-", (dir) => {
      writeFixture(dir);
      assert.equal(cli(["--write", "--root", dir]).status, 0);
      const clean = cli(["--check-refs", "--root", dir]);
      assert.equal(clean.status, 0, clean.out + clean.err);
      assert.match(clean.out, /dangling citations: 0 of 0 ids/);

      fs.appendFileSync(
        path.join(dir, "notes/CITES.md"),
        "Also R-2099-09-09-7, R-2099-09-09-M7 and the unchecked shape R-2099-09-09-S7.\n",
      );
      const red = cli(["--check-refs", "--root", dir]);
      assert.equal(red.status, 1);
      assert.match(red.out, /dangling citations: 2 of 2 ids/);
      assert.match(red.out, /R-2099-09-09-7 \(1\): notes\/CITES\.md:4/);
      assert.match(red.out, /R-2099-09-09-M7 \(1\): notes\/CITES\.md:4/);

      const named = cli([
        "--check-refs",
        "--root",
        dir,
        "--json",
        "notes/CITES.md",
      ]);
      assert.equal(named.status, 1);
      assert.deepEqual(JSON.parse(named.out).dangling, [
        { file: "notes/CITES.md", line: 4, id: "R-2099-09-09-7" },
        { file: "notes/CITES.md", line: 4, id: "R-2099-09-09-M7" },
      ]);
    }));

  it("5 outside a git work tree, --check-refs scans every *.md under the root", () =>
    withLaneTmp("rulings-index-walk-", (dir) => {
      writeFixture(dir);
      assert.deepEqual(listDocsToScan(dir), [
        "migration_doc/MAINTAINER_RULINGS_2099-01-01.md",
        "migration_doc/MAINTAINER_RULINGS_2099-01-03.md",
        "migration_doc/QUEUE_2099-01-01_DECISIONS.md",
        "notes/CITES.md",
      ]);
    }));

  it("6 a subject is one table-safe line: cut at a word, a code span closed, pipes escaped", () => {
    assert.equal(oneLine("a [link](x.md) and **bold**"), "a link and bold");
    assert.equal(oneLine("pipe | here"), "pipe \\| here");
    assert.equal(
      oneLine("alpha beta gamma `delta epsilon` zeta", 25),
      "alpha beta gamma `delta`…",
    );
  });

  it("7 the CLI refuses a run with no mode, two modes, or a doc path outside --check-refs", () => {
    assert.equal(cli([]).status, 2);
    assert.equal(cli(["--write", "--check"]).status, 2);
    assert.equal(cli(["--check", "some.md"]).status, 2);
    assert.equal(cli(["--check", "--bogus"]).status, 2);
  });
});
