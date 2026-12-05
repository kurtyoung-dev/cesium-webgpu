#!/usr/bin/env node
// rulings-index.mjs — the generated index of the maintainer rulings record.
// @purpose Generate migration_doc/RULINGS_INDEX.md (one row per ruling id from the MAINTAINER_RULINGS_*.md files, plus the queue's AR-D* decision rows) with --write, fail when it is stale with --check, and fail when a tracked doc cites a ruling id the record does not hold with --check-refs.
// @status ACTIVE
//
// WHAT IT READS. The rulings are read by the context spine's own parser
// (`parseMaintainerRulings` in Tools/context-spine/extract-ledger.mjs) over the
// files the spine globs, so this index and the spine's ledger never disagree
// about which rulings exist, where each starts, or which ruling amends which.
// The queue's `AR-D*` decision rows are read from every queue file the spine
// globs: a table row whose first cell is exactly an `AR-D<n>` id, its columns
// located by the table's own header row.
//
// WHAT IT NEVER DOES. It never edits the record, and it never infers a field
// the record does not write: a decision row's status is the row's own leading
// status word, and a ruling's date is the date written in its id.
//
// USAGE
//   node Tools/docs/rulings-index.mjs --write              write migration_doc/RULINGS_INDEX.md
//   node Tools/docs/rulings-index.mjs --check              exit 1 when the file differs from what --write writes
//   node Tools/docs/rulings-index.mjs --check-refs [doc…]  exit 1 when a cited R-YYYY-MM-DD-N / -MN id names no ruling
//   Options: --root <dir> (the repository root; default: this file's repository), --json (--check-refs only).
//   --check-refs with no doc scans every tracked *.md and .clinerules (`git ls-files`); outside a git
//   work tree it scans every *.md under the root instead.
//
// EXIT CODES
//   0  the file is current / every cited id names a ruling / the file was written
//   1  the file is stale or missing / at least one cited id names no ruling
//   2  the tool could not run (bad argument, no rulings record, git failed)

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  listLedgerSources,
  parseMaintainerRulings,
  splitTableRow,
} from "../context-spine/extract-ledger.mjs";
import { toPosixRel } from "../context-spine/schema.mjs";

/** The generated file, relative to the repository root. */
export const INDEX_REL_PATH = "migration_doc/RULINGS_INDEX.md";

/** The command that regenerates the file, as the file's header states it. */
export const WRITE_COMMAND = "node Tools/docs/rulings-index.mjs --write";

/** A subject cell is cut to this many characters. */
export const SUBJECT_MAX_CHARS = 150;

/** A cited ruling id of the two shapes `--check-refs` checks: `R-YYYY-MM-DD-N` and `R-YYYY-MM-DD-MN`. */
export const CITED_RULING_ID_RE = /\bR-\d{4}-\d{2}-\d{2}-M?\d+(?![A-Za-z0-9])/g;

/** Any ruling id written in a decision row, for its "cites" column. */
const ANY_RULING_ID_RE = /\bR-\d{4}-\d{2}-\d{2}-[A-Za-z0-9]+/g;

/** A table cell that is exactly a decision-row id, bare or in backticks. */
const DECISION_ID_CELL_RE = /^`?(AR-D\d+)`?$/;

/** A markdown table separator row, `| --- | :---: |`. */
const TABLE_SEPARATOR_RE =
  /^\s*\|?\s*:?-{3,}:?\s*(?:\|\s*:?-{3,}:?\s*)*\|?\s*$/;

/** Git calls are bounded so a wedged git cannot wedge the tool. */
const GIT_TIMEOUT_MS = 60_000;
const GIT_MAX_BUFFER = 64 * 1024 * 1024;

const DEFAULT_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
);

/**
 * Fold markdown cell text into one table-safe line: links become their text,
 * bold markers go, whitespace collapses, the text is cut to `maxChars` at a word
 * boundary, an unclosed code span is closed, and pipes are escaped.
 *
 * @param {string} text
 * @param {number} [maxChars]
 * @returns {string}
 */
export function oneLine(text, maxChars = SUBJECT_MAX_CHARS) {
  let s = text
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\*\*/g, "")
    .replace(/\s+/g, " ")
    .trim();
  let cut = false;
  if (s.length > maxChars) {
    let head = s.slice(0, maxChars - 1);
    const space = head.lastIndexOf(" ");
    if (space > maxChars * 0.6) head = head.slice(0, space);
    s = head.trimEnd();
    cut = true;
  }
  if ((s.match(/`/g) ?? []).length % 2 === 1) s = `${s}\``;
  if (cut) s = `${s}…`;
  return s.replace(/\|/g, "\\|");
}

/**
 * The rulings of the record, one per id, with the fields the index prints.
 *
 * @param {string} repoRoot
 * @returns {{ rulings: object[], rawRulings: object[], rulingFileCount: number, queueFiles: string[] }}
 */
export function collectRulings(repoRoot) {
  const { docsRoot, rulingFiles, queueFiles } = listLedgerSources(repoRoot);
  if (docsRoot === null || rulingFiles.length === 0) {
    throw new Error(
      `no MAINTAINER_RULINGS_*.md under ${path.join(repoRoot, "migration_doc")}`,
    );
  }
  const rawRulings = parseMaintainerRulings(repoRoot, rulingFiles);

  const amendedBy = new Map();
  for (const entry of rawRulings) {
    for (const target of entry.amendsIds) {
      if (target === entry.id) continue;
      if (!amendedBy.has(target)) amendedBy.set(target, []);
      amendedBy.get(target).push(entry.id);
    }
  }

  const rulings = rawRulings.map((entry) => {
    const prefix = `${entry.id} — `;
    const titleSuffix = entry.title.startsWith(prefix)
      ? entry.title.slice(prefix.length)
      : "";
    const subjectSource =
      titleSuffix ||
      entry.summary.replace(/^\[(?:Amended|Vacated) by [^\]]*\]\s*/, "");
    return {
      id: entry.id,
      date: entry.id.slice(2, 12),
      status: entry.status,
      subject: oneLine(subjectSource),
      sourceFile: entry.sourceFile,
      line: entry.startLine,
      amends: [...entry.amendsIds],
      amendedBy: amendedBy.get(entry.id) ?? [],
    };
  });

  rulings.sort(
    (a, b) =>
      b.date.localeCompare(a.date) ||
      b.sourceFile.localeCompare(a.sourceFile) ||
      b.line - a.line,
  );
  return {
    rulings,
    rawRulings,
    rulingFileCount: rulingFiles.length,
    queueFiles,
  };
}

/**
 * The cell of `cells` under the first header cell matching `re`, or null when
 * the header names no such column.
 *
 * @param {string[]} header
 * @param {string[]} cells
 * @param {RegExp} re
 * @returns {string | null}
 */
function cellUnder(header, cells, re) {
  const index = header.findIndex((name) => re.test(name));
  return index >= 0 ? (cells[index] ?? "") : null;
}

/**
 * The queue's `AR-D*` decision rows: every table row whose first cell is
 * exactly an `AR-D<n>` id, read through the columns its table's header names.
 *
 * @param {string} repoRoot
 * @param {string[]} queueFiles absolute paths
 * @param {object[]} rawRulings entries from `parseMaintainerRulings`
 * @returns {object[]}
 */
export function collectDecisionRows(repoRoot, queueFiles, rawRulings) {
  const rulingTexts = rawRulings.map((entry) => ({
    id: entry.id,
    text: `${entry.title}\n${entry.rawLower ?? ""}`.toLowerCase(),
  }));
  const rows = [];

  for (const absPath of queueFiles) {
    const relPath = toPosixRel(repoRoot, absPath);
    const lines = fs.readFileSync(absPath, "utf8").split(/\r?\n/);
    let header = [];

    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i];
      if (!line.trimStart().startsWith("|")) continue;
      if (TABLE_SEPARATOR_RE.test(line)) continue;
      const cells = splitTableRow(line);
      if (i + 1 < lines.length && TABLE_SEPARATOR_RE.test(lines[i + 1])) {
        header = cells;
        continue;
      }
      const idMatch = (cells[0] ?? "").match(DECISION_ID_CELL_RE);
      if (!idMatch) continue;
      const id = idMatch[1];

      const priorityCell = cellUnder(header, cells, /^Priority/i) ?? "";
      const questionCell = cellUnder(
        header,
        cells,
        /^(?:Question|Acceptance)/i,
      );

      const bold = priorityCell.match(/^\*\*([^*]+?)\*\*/);
      const statusWord = bold
        ? bold[1].split(":")[0].trim()
        : priorityCell.split(/\s[—–]\s/)[0].trim();
      const subjectSource =
        questionCell !== null
          ? questionCell.replace(/^\*\*Question[^*]*\*\*\s*/i, "")
          : priorityCell
              .split(/\s[—–]\s/)
              .slice(1)
              .join(" — ");

      const idRe = new RegExp(
        `(?<![a-z0-9-])${id.toLowerCase()}(?![0-9])`,
        "u",
      );
      rows.push({
        id,
        statusWord: oneLine(statusWord, 60),
        subject: oneLine(subjectSource),
        sourceFile: relPath,
        line: i + 1,
        cites: [...new Set(line.match(ANY_RULING_ID_RE) ?? [])],
        namedBy: rulingTexts
          .filter((ruling) => idRe.test(ruling.text))
          .map((ruling) => ruling.id),
      });
    }
  }

  rows.sort(
    (a, b) =>
      Number(a.id.slice(4)) - Number(b.id.slice(4)) ||
      a.sourceFile.localeCompare(b.sourceFile) ||
      a.line - b.line,
  );
  return rows;
}

/** A `[file:line](file#Lline)` link from the index's directory to a record line. */
function sourceLink(sourceFile, line) {
  const target = path.posix.relative(
    path.posix.dirname(INDEX_REL_PATH),
    sourceFile,
  );
  return `[${path.posix.basename(sourceFile)}:${line}](${target}#L${line})`;
}

/** Ruling ids as one cell, each in backticks; an em dash when there are none. */
function idsCell(ids) {
  return ids.length > 0 ? ids.map((id) => `\`${id}\``).join(", ") : "—";
}

/**
 * Render the index file's whole text (LF line endings, one trailing newline).
 *
 * @param {{ rulings: object[], decisions: object[], rulingFileCount: number }} input
 * @returns {string}
 */
export function renderRulingsIndex({ rulings, decisions, rulingFileCount }) {
  const statusCounts = new Map();
  for (const ruling of rulings) {
    statusCounts.set(ruling.status, (statusCounts.get(ruling.status) ?? 0) + 1);
  }
  const countsText = [...statusCounts.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([status, count]) => `${status} ${count}`)
    .join(", ");

  const out = [
    "# Rulings index",
    "",
    `<!-- GENERATED FILE: never hand-edit. Regenerate with \`${WRITE_COMMAND}\`. -->`,
    "",
    `**Generated; never hand-edit.** \`${WRITE_COMMAND}\` writes this file from the rulings record: every`,
    "`MAINTAINER_RULINGS_*.md` file and the queue's `AR-D*` decision rows. `npm run verify-rulings-index` fails when it is",
    "stale, and `node Tools/docs/rulings-index.mjs --check-refs` lists ruling ids that tracked docs cite and the record does",
    "not hold. This is a map, not an authority: a ruling's own file and line govern, so cite those.",
    "",
    "## How each field is read",
    "",
    "- **Ruling**: the id of a level 2-4 heading, or of a table row whose first cell is a ruling id, in a",
    "  `MAINTAINER_RULINGS_*.md` file, read by the context spine's parser (`parseMaintainerRulings` in",
    "  `Tools/context-spine/extract-ledger.mjs`). When two files declare one id, the later file's copy is listed.",
    "- **Date**: the date written in the id. A ruling can sit in a file named for an earlier day.",
    "- **Status**: `AMENDED` or `VACATED` when another ruling's text amends, supersedes, replaces, overrides or vacates it",
    "  by its full id; `VACATED` also when its own title says VACATED or WITHDRAWN; otherwise `ACTIVE`.",
    `- **Subject**: the heading's text after the id, or a row's subject cell, cut to ${SUBJECT_MAX_CHARS} characters.`,
    "- **Amends** and **Amended by**: the full ruling ids the parser reads after those verbs. A short form such as",
    "  `R-12` is not read.",
    "- **Order**: newest first, by the date in the id, then by file and line, later first.",
    "",
    `## Rulings (${rulings.length} from ${rulingFileCount} files: ${countsText})`,
    "",
    "| Ruling | Date | Status | Subject | Source | Amends | Amended by |",
    "| --- | --- | --- | --- | --- | --- | --- |",
  ];
  for (const ruling of rulings) {
    out.push(
      `| \`${ruling.id}\` | ${ruling.date} | ${ruling.status} | ${ruling.subject || "—"} | ${sourceLink(ruling.sourceFile, ruling.line)} | ${idsCell(ruling.amends)} | ${idsCell(ruling.amendedBy)} |`,
    );
  }
  out.push(
    "",
    `## Queue decision rows (${decisions.length})`,
    "",
    "- **Row status**: the row's own leading status word, from its Priority cell. A row a ruling answered can still read",
    "  as open, so read **Named by** with it.",
    "- **Subject**: the row's question (its Question or Acceptance cell), cut like a ruling's subject.",
    "- **Cites**: the ruling ids written in the row. **Named by**: the rulings whose text names the row's id.",
    "",
    "| Row | Row status | Subject | Source | Cites | Named by |",
    "| --- | --- | --- | --- | --- | --- |",
  );
  for (const row of decisions) {
    out.push(
      `| \`${row.id}\` | ${row.statusWord || "—"} | ${row.subject || "—"} | ${sourceLink(row.sourceFile, row.line)} | ${idsCell(row.cites)} | ${idsCell(row.namedBy)} |`,
    );
  }
  out.push("");
  return out.join("\n");
}

/**
 * The index text `--write` writes for the repository at `repoRoot`.
 *
 * @param {string} repoRoot
 * @returns {string}
 */
export function buildRulingsIndex(repoRoot) {
  const { rulings, rawRulings, rulingFileCount, queueFiles } =
    collectRulings(repoRoot);
  const decisions = collectDecisionRows(repoRoot, queueFiles, rawRulings);
  return renderRulingsIndex({ rulings, decisions, rulingFileCount });
}

/**
 * Compare the file on disk with what `--write` would write, line endings
 * aside (a Windows checkout carries CRLF).
 *
 * @param {string} repoRoot
 * @returns {{ current: boolean, missing: boolean, firstDiffLine: number | null, expected: string }}
 */
export function checkRulingsIndex(repoRoot) {
  const expected = buildRulingsIndex(repoRoot);
  const filePath = path.join(repoRoot, INDEX_REL_PATH);
  if (!fs.existsSync(filePath)) {
    return { current: false, missing: true, firstDiffLine: null, expected };
  }
  const actual = fs.readFileSync(filePath, "utf8").replace(/\r\n/g, "\n");
  if (actual === expected) {
    return { current: true, missing: false, firstDiffLine: null, expected };
  }
  const a = actual.split("\n");
  const e = expected.split("\n");
  let line = 0;
  while (line < a.length && line < e.length && a[line] === e[line]) line += 1;
  return { current: false, missing: false, firstDiffLine: line + 1, expected };
}

/** Whether `root` is the top level of a git work tree. */
function isGitTopLevel(root) {
  try {
    const top = execFileSync("git", ["rev-parse", "--show-toplevel"], {
      cwd: root,
      encoding: "utf8",
      timeout: GIT_TIMEOUT_MS,
      stdio: ["ignore", "pipe", "ignore"],
      env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" },
    }).trim();
    const norm = (p) => {
      const resolved = path.resolve(fs.realpathSync(p));
      return process.platform === "win32" ? resolved.toLowerCase() : resolved;
    };
    return norm(top) === norm(root);
  } catch {
    return false;
  }
}

/** Every `*.md` under `root` (and `.clinerules`), skipping `.git` and `node_modules`. */
function walkDocs(root) {
  const found = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === ".git" || entry.name === "node_modules") continue;
      const abs = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(abs);
      else if (entry.name.endsWith(".md") || entry.name === ".clinerules") {
        found.push(toPosixRel(root, abs));
      }
    }
  };
  walk(root);
  return found.sort();
}

/**
 * The docs `--check-refs` scans when no doc is named: the tracked `*.md` files
 * and `.clinerules` of the git work tree at `root`, or every `*.md` under
 * `root` when it is not a work tree's top level.
 *
 * @param {string} root
 * @returns {string[]} root-relative, forward-slashed paths
 */
export function listDocsToScan(root) {
  if (!isGitTopLevel(root)) return walkDocs(root);
  const output = execFileSync(
    "git",
    ["ls-files", "-z", "--", "*.md", ".clinerules"],
    {
      cwd: root,
      encoding: "utf8",
      timeout: GIT_TIMEOUT_MS,
      maxBuffer: GIT_MAX_BUFFER,
      env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" },
    },
  );
  return output
    .split("\0")
    .filter((entry) => entry !== "")
    .map((entry) => entry.replace(/\\/g, "/"))
    .sort();
}

/**
 * Every citation of an `R-YYYY-MM-DD-N` or `-MN` id in `docs` that names no
 * ruling in `knownIds`.
 *
 * @param {string} root
 * @param {string[]} docs root-relative paths
 * @param {Set<string>} knownIds
 * @returns {{ file: string, line: number, id: string }[]}
 */
export function findDanglingRefs(root, docs, knownIds) {
  const dangling = [];
  for (const doc of docs) {
    const abs = path.join(root, doc);
    if (!fs.existsSync(abs)) continue;
    const lines = fs.readFileSync(abs, "utf8").split(/\r?\n/);
    lines.forEach((text, index) => {
      for (const match of text.matchAll(CITED_RULING_ID_RE)) {
        if (!knownIds.has(match[0])) {
          dangling.push({ file: doc, line: index + 1, id: match[0] });
        }
      }
    });
  }
  return dangling;
}

/**
 * Parse CLI arguments.
 *
 * @param {string[]} argv
 * @returns {{ mode: string, root: string, json: boolean, docs: string[] }}
 */
export function parseArgs(argv) {
  const options = { mode: "", root: DEFAULT_ROOT, json: false, docs: [] };
  const modes = new Set(["--write", "--check", "--check-refs"]);
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (modes.has(arg)) {
      if (options.mode !== "") {
        throw new Error(
          `rulings-index: two modes given (${options.mode}, ${arg})`,
        );
      }
      options.mode = arg;
    } else if (arg === "--root") {
      i += 1;
      if (i >= argv.length)
        throw new Error("rulings-index: --root needs a value");
      options.root = path.resolve(argv[i]);
    } else if (arg.startsWith("--root=")) {
      options.root = path.resolve(arg.slice("--root=".length));
    } else if (arg === "--json") {
      options.json = true;
    } else if (arg.startsWith("--")) {
      throw new Error(`rulings-index: unrecognized argument: ${arg}`);
    } else {
      options.docs.push(arg.replace(/\\/g, "/"));
    }
  }
  if (options.mode === "") {
    throw new Error(
      "rulings-index: give one of --write, --check, --check-refs",
    );
  }
  if (options.docs.length > 0 && options.mode !== "--check-refs") {
    throw new Error("rulings-index: doc paths are read only by --check-refs");
  }
  return options;
}

/**
 * CLI entry point.
 *
 * @param {string[]} argv
 * @param {{ stdout?: { write: Function }, stderr?: { write: Function } }} [runtime]
 * @returns {number} exit code (see the header)
 */
export function runCli(argv, runtime = {}) {
  const stdout = runtime.stdout ?? process.stdout;
  const stderr = runtime.stderr ?? process.stderr;
  let options;
  try {
    options = parseArgs(argv);
  } catch (error) {
    stderr.write(`${error.message}\n`);
    return 2;
  }

  try {
    if (options.mode === "--write") {
      const text = buildRulingsIndex(options.root);
      fs.writeFileSync(path.join(options.root, INDEX_REL_PATH), text, "utf8");
      stdout.write(`rulings-index: wrote ${INDEX_REL_PATH}\n`);
      return 0;
    }

    if (options.mode === "--check") {
      const result = checkRulingsIndex(options.root);
      if (result.current) {
        stdout.write(`rulings-index: ${INDEX_REL_PATH} is current\n`);
        return 0;
      }
      stdout.write(
        result.missing
          ? `rulings-index: ${INDEX_REL_PATH} is missing; run \`${WRITE_COMMAND}\`\n`
          : `rulings-index: ${INDEX_REL_PATH} is stale from line ${result.firstDiffLine}; run \`${WRITE_COMMAND}\`\n`,
      );
      return 1;
    }

    const { rawRulings } = collectRulings(options.root);
    const knownIds = new Set(rawRulings.map((entry) => entry.id));
    const docs =
      options.docs.length > 0 ? options.docs : listDocsToScan(options.root);
    const dangling = findDanglingRefs(options.root, docs, knownIds);
    const byId = new Map();
    for (const ref of dangling) {
      if (!byId.has(ref.id)) byId.set(ref.id, []);
      byId.get(ref.id).push(`${ref.file}:${ref.line}`);
    }
    if (options.json) {
      stdout.write(
        `${JSON.stringify({ docsScanned: docs.length, rulings: knownIds.size, dangling }, null, 2)}\n`,
      );
    } else {
      const lines = [
        `rulings-index --check-refs: ${docs.length} docs scanned, ${knownIds.size} rulings in the record`,
        `  dangling citations: ${dangling.length} of ${byId.size} ids`,
      ];
      for (const [id, sites] of [...byId.entries()].sort(([a], [b]) =>
        a.localeCompare(b),
      )) {
        lines.push(`  ${id} (${sites.length}): ${sites.join(", ")}`);
      }
      stdout.write(`${lines.join("\n")}\n`);
    }
    return dangling.length > 0 ? 1 : 0;
  } catch (error) {
    stderr.write(`rulings-index: ${error.message}\n`);
    return 2;
  }
}

const executablePath = process.argv[1];
const modulePath = fileURLToPath(import.meta.url);
const normalizeExecutablePath = (value) => {
  const resolved = path.resolve(value);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
};
if (
  executablePath !== undefined &&
  normalizeExecutablePath(executablePath) ===
    normalizeExecutablePath(modulePath)
) {
  process.exitCode = runCli(process.argv.slice(2));
}
