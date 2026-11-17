#!/usr/bin/env node
// Runner: probe-landing-cells.mjs under a hard time limit per page, with stack samples of a page that hangs.
// @purpose Runs the landing probe's own descriptor on the shared runtime unchanged, through its two seams (descriptor.pageRunner and the runtime's launch), with lib/landing-page-limit.mjs around every page: a hard limit per page kept in Node (--page-limit-ms, default 90000), main-thread stack samples and the browser's per-process CPU when a page hangs, the browser it started stopped, the hung page and every later page recorded NOT RUN in the probe's own report, and a page-limit.json beside the report; plus --only-pages cell:page,... to run chosen pages of the plan and the diagnostic overrides --experimental-override <json> and --viewport <w>x<h>, recorded on each page they changed; a hung page also records the page function in flight, the last console lines it printed and, with --profile on, its sampling profile from before its navigation if the page answers the stop.
// @status ACTIVE
// @runtime lib/probe-runtime.mjs
//
// Every other flag is the landing probe's (`probe-landing-cells.mjs --help`).

import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { spawnSync } from "node:child_process";

import { descriptor, runLandingPage } from "./probe-landing-cells.mjs";
import {
  PAGE_LIMIT_DEFAULTS,
  parseOnlyPages,
  realExpiry,
  trackPages,
  withPageLimit,
} from "./lib/landing-page-limit.mjs";
import { launchEdge } from "./lib/probe-runtime-browser.mjs";
import { isEntryPoint, runProbe } from "./lib/probe-runtime.mjs";

const OWN_FLAGS = [
  "--page-limit-ms",
  "--only-pages",
  "--experimental-override",
  "--viewport",
  "--profile",
];

/**
 * Split this runner's flags from the landing probe's. Pure.
 *
 * @param {string[]} argv
 * @returns {{own: Record<string, string>, rest: string[]}}
 */
export function splitRunnerArgs(argv) {
  const own = {};
  const rest = [];
  for (let i = 0; i < argv.length; i++) {
    if (OWN_FLAGS.includes(argv[i])) {
      if (i + 1 >= argv.length) {
        throw new TypeError(`${argv[i]} requires a value`);
      }
      own[argv[i]] = argv[++i];
    } else {
      rest.push(argv[i]);
    }
  }
  return { own, rest };
}

/**
 * The runner's options from its flags. Pure.
 *
 * @param {Record<string, string>} own
 * @returns {{limitMs: number, onlyPages: Set<string>|null, override: object|null, profile: boolean}}
 */
export function runnerOptions(own) {
  const limitMs =
    own["--page-limit-ms"] === undefined
      ? PAGE_LIMIT_DEFAULTS.limitMs
      : Number(own["--page-limit-ms"]);
  if (!Number.isInteger(limitMs) || limitMs < 1000) {
    throw new TypeError("--page-limit-ms must be an integer of at least 1000");
  }
  let override = null;
  if (own["--experimental-override"] !== undefined) {
    override = { experimental: JSON.parse(own["--experimental-override"]) };
  }
  if (own["--viewport"] !== undefined) {
    const match = /^(\d+)x(\d+)$/.exec(own["--viewport"]);
    if (!match) {
      throw new TypeError("--viewport must be <width>x<height>");
    }
    override = {
      ...(override ?? {}),
      viewport: { width: Number(match[1]), height: Number(match[2]) },
    };
  }
  const profile =
    own["--profile"] === undefined ? false : own["--profile"] === "on";
  if (
    own["--profile"] !== undefined &&
    !["on", "off"].includes(own["--profile"])
  ) {
    throw new TypeError("--profile must be on or off");
  }
  return {
    limitMs,
    onlyPages: parseOnlyPages(own["--only-pages"]),
    override,
    profile,
  };
}

function killTree(pid) {
  spawnSync("taskkill", ["/pid", String(pid), "/T", "/F"], {
    encoding: "utf8",
  });
}

if (isEntryPoint(import.meta.url)) {
  const { own, rest } = splitRunnerArgs(process.argv.slice(2));
  const options = runnerOptions(own);
  let tracker = null;
  let browser = null;
  const limited = withPageLimit({
    runPage: runLandingPage,
    limitMs: options.limitMs,
    onlyPages: options.onlyPages,
    override: options.override,
    onExpire: () =>
      realExpiry({
        browser,
        currentPage: () => tracker?.current() ?? null,
        tracker,
        kill: killTree,
      })(),
  });
  descriptor.pageRunner = limited.runPage;
  process.exitCode = await runProbe(descriptor, {
    argv: rest,
    launch: async (launchOptions) => {
      browser = await launchEdge(launchOptions);
      tracker = trackPages(browser, { profile: options.profile });
      return browser;
    },
  });
  const outIndex = rest.indexOf("--output");
  if (outIndex >= 0 && rest[outIndex + 1]) {
    fs.mkdirSync(rest[outIndex + 1], { recursive: true });
    fs.writeFileSync(
      path.join(rest[outIndex + 1], "page-limit.json"),
      `${JSON.stringify({ limitMs: options.limitMs, onlyPages: options.onlyPages ? [...options.onlyPages] : null, override: options.override, hung: limited.state.hung, pages: limited.state.pages }, null, 1)}\n`,
    );
  }
}
