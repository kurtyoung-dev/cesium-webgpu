#!/usr/bin/env node
// bench-scaffold.mjs — Unified performance + visual baseline recorder and BEFORE/AFTER comparator CLI.
//
// @purpose Orchestrates repeatable baseline recording (`record`: Node CPU/WASM microbenchmarks + Edge probe-landing-cells with --perf/--pass-frame-window/--readers engine-telemetry) and BEFORE/AFTER comparison (`compare`: scorecard.json, scorecard.md, optional contact sheet).
// @status ACTIVE

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  compareBaselines,
  renderScorecardMarkdown,
} from "./lib/bench-scorecard.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "../..");

const PROFILE_CELLS = Object.freeze({
  core: "E-D,E-D-HDR",
  horizon3:
    "E-D,E-D-HDR,E-H3-atmo-twilight,E-H3-atmo-night,E-H3-atmo-aerial,E-H3-water-swe,E-H3-perf-fusion",
  full: "E-D,E-D-HDR,E-H3-atmo-twilight,E-H3-atmo-night,E-H3-atmo-aerial,E-H3-water-swe,E-H3-perf-fusion,E-T-water,E-M-water",
});

function readGitHead(cwd) {
  try {
    return execFileSync("git", ["rev-parse", "HEAD"], {
      cwd,
      encoding: "utf8",
    }).trim();
  } catch {
    return "unknown";
  }
}

function parseArgs(argv) {
  const subcommand = argv[2];
  const args = {
    subcommand,
    tag: "baseline",
    port: "18080",
    profile: "horizon3",
    renderer: "webgpu",
    runs: "1",
    out: null,
    before: null,
    after: null,
    repositoryRoot: null,
    quickBench: false,
    skipMicrobench: false,
    skipBrowser: false,
    noWarmUp: false,
  };
  for (let i = 3; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--tag") args.tag = argv[++i];
    else if (a === "--port") args.port = argv[++i];
    else if (a === "--profile") args.profile = argv[++i];
    else if (a === "--renderer") args.renderer = argv[++i];
    else if (a === "--runs") args.runs = argv[++i];
    else if (a === "--out") args.out = argv[++i];
    else if (a === "--before") args.before = argv[++i];
    else if (a === "--after") args.after = argv[++i];
    else if (a === "--repository-root") args.repositoryRoot = argv[++i];
    else if (a === "--quick-bench") args.quickBench = true;
    else if (a === "--skip-microbench") args.skipMicrobench = true;
    else if (a === "--skip-browser") args.skipBrowser = true;
    else if (a === "--no-warm-up") args.noWarmUp = true;
    else {
      throw new Error(`Unknown flag: ${a}`);
    }
  }
  return args;
}

function mapRendererFlag(value) {
  if (value === "both") return "webgl,webgpu";
  if (value === "webgpu" || value === "webgl" || value === "webgl,webgpu") {
    return value;
  }
  throw new Error(`Unsupported --renderer ${value}`);
}

function runRecord(args) {
  const cells = PROFILE_CELLS[args.profile];
  if (!cells) {
    throw new Error(
      `Unknown --profile ${args.profile} (expected core|horizon3|full)`,
    );
  }
  const rendererFlag = mapRendererFlag(args.renderer);
  const outDir = path.resolve(
    REPO_ROOT,
    args.out ?? `_lane-out/baselines/${args.tag}`,
  );
  fs.mkdirSync(outDir, { recursive: true });

  let microbenchRel = null;
  if (!args.skipMicrobench) {
    const microOut = path.join(outDir, "microbench.json");
    const benchArgs = [
      path.join(REPO_ROOT, "Tools/bench/run-microbenchmarks.mjs"),
      ...(args.quickBench ? ["--quick"] : []),
      "--json",
      microOut,
    ];
    execFileSync(process.execPath, benchArgs, {
      cwd: REPO_ROOT,
      stdio: "inherit",
    });
    microbenchRel = "microbench.json";
  }

  let landingReportRel = null;
  const landingDir = path.join(outDir, "landing-cells");
  if (!args.skipBrowser) {
    fs.mkdirSync(landingDir, { recursive: true });
    const probeArgs = [
      path.join(__dirname, "probe-landing-cells.mjs"),
      "--cells",
      cells,
      "--port",
      String(args.port),
      "--runs",
      String(args.runs),
      "--renderer",
      rendererFlag,
      "--perf",
      "--pass-frame-window",
      "20",
      "--readers",
      "engine-telemetry",
      "--output",
      landingDir,
    ];
    if (args.repositoryRoot) {
      probeArgs.push("--repository-root", path.resolve(args.repositoryRoot));
    }
    if (args.noWarmUp) {
      probeArgs.push("--no-warm-up");
    }
    execFileSync(process.execPath, probeArgs, {
      cwd: REPO_ROOT,
      stdio: "inherit",
    });
    landingReportRel = "landing-cells/landing-cells-report.json";
  }

  const manifest = {
    schemaVersion: 1,
    tag: args.tag,
    gitHead: readGitHead(args.repositoryRoot ?? REPO_ROOT),
    recordedAt: new Date().toISOString(),
    profile: args.profile,
    cells: cells.split(","),
    renderer: rendererFlag,
    microbenchPath: microbenchRel,
    landingReportPath: landingReportRel,
  };
  fs.writeFileSync(
    path.join(outDir, "baseline-manifest.json"),
    `${JSON.stringify(manifest, null, 2)}\n`,
    "utf8",
  );
  console.log(`[bench-scaffold] recorded baseline '${args.tag}' at ${outDir}`);
}

function loadBundle(dir) {
  const absDir = path.resolve(REPO_ROOT, dir);
  const manifestPath = path.join(absDir, "baseline-manifest.json");
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  const microbench = manifest.microbenchPath
    ? JSON.parse(
        fs.readFileSync(path.join(absDir, manifest.microbenchPath), "utf8"),
      )
    : null;
  const landingReport = manifest.landingReportPath
    ? JSON.parse(
        fs.readFileSync(path.join(absDir, manifest.landingReportPath), "utf8"),
      )
    : null;
  return {
    tag: manifest.tag,
    baseDir: manifest.landingReportPath
      ? path.dirname(path.join(absDir, manifest.landingReportPath))
      : absDir,
    manifest,
    microbench,
    landingReport,
  };
}

function runCompare(args) {
  if (!args.before || !args.after) {
    throw new Error("compare requires --before <dirA> and --after <dirB>");
  }
  const before = loadBundle(args.before);
  const after = loadBundle(args.after);
  const outDir = path.resolve(
    REPO_ROOT,
    args.out ?? `_lane-out/baselines/${before.tag}-vs-${after.tag}`,
  );
  fs.mkdirSync(outDir, { recursive: true });

  const scorecard = compareBaselines({ before, after });
  const markdown = renderScorecardMarkdown(scorecard);
  fs.writeFileSync(
    path.join(outDir, "scorecard.json"),
    `${JSON.stringify(scorecard, null, 2)}\n`,
    "utf8",
  );
  fs.writeFileSync(path.join(outDir, "scorecard.md"), markdown, "utf8");
  console.log(`[bench-scaffold] wrote scorecard to ${outDir}`);
}

const isEntryPoint =
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isEntryPoint) {
  const args = parseArgs(process.argv);
  if (args.subcommand === "record") {
    runRecord(args);
  } else if (args.subcommand === "compare") {
    runCompare(args);
  } else {
    console.error(
      "Usage: node Tools/visual-regression/bench-scaffold.mjs <record|compare> [options]",
    );
    process.exit(2);
  }
}
