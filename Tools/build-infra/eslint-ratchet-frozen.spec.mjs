// eslint-ratchet-frozen.spec.mjs — what a hosted lint run says about a stale row of the ratchet file.
// @purpose Pins that a frozen lint run names each rule whose last error is gone while eslint.seatbelt.tsv still allows some, and goes on, instead of ending with an internal error of the ratchet plugin at the first one.
// @status ACTIVE
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";

import { ESLint } from "eslint";
import seatbelt from "eslint-seatbelt";

// The repository's configuration repairs the plugin while it loads.
import "../../eslint.config.js";
import { withLaneTmp } from "../lib/lane-tmp.mjs";

/** Lints texts by file name with a ratchet file that allows what `rows` say. */
function lintWithRatchet(rows, texts, frozen) {
  return withLaneTmp("eslint-ratchet-", async (folder) => {
    const ratchet = path.join(folder, "ratchet.tsv");
    const table = rows
      .map(([file, rule, max]) => `"${file}"\t"${rule}"\t${max}\n`)
      .join("");
    writeFileSync(ratchet, table);
    const eslint = new ESLint({
      cwd: folder,
      overrideConfigFile: true,
      overrideConfig: {
        files: ["**/*.js"],
        plugins: { "eslint-seatbelt": seatbelt },
        processor: "eslint-seatbelt/seatbelt",
        settings: {
          seatbelt: { seatbeltFile: ratchet, frozen, threadsafe: true },
        },
        rules: {
          "eslint-seatbelt/configure": "error",
          "no-var": "error",
          eqeqeq: "error",
        },
      },
    });
    const errors = {};
    for (const [file, text] of Object.entries(texts)) {
      const [{ messages }] = await eslint.lintText(text, {
        filePath: path.join(folder, file),
      });
      errors[file] = messages
        .filter(({ severity }) => severity === 2)
        .map(({ ruleId, message }) => ({ ruleId, message }));
    }
    return { errors, unchanged: readFileSync(ratchet, "utf8") === table };
  });
}

const ROWS = [
  ["clean.js", "eqeqeq", 1],
  ["clean.js", "no-var", 3],
  ["exact.js", "no-var", 1],
];
const TEXTS = {
  "clean.js": "const a = 1;\n",
  "exact.js": "var a = 1;\n",
  "worse.js": "var a = 1;\n",
};

test("a frozen run reports every stale row by name and goes on to the next file", async () => {
  let run;
  await assert.doesNotReject(async () => {
    run = await lintWithRatchet(ROWS, TEXTS, true);
  }, "the run ends with a report");
  const { errors, unchanged } = run;
  assert.deepEqual(errors["clean.js"].map(({ ruleId }) => ruleId).sort(), [
    "eqeqeq",
    "no-var",
  ]);
  const { message } = errors["clean.js"].find(
    ({ ruleId }) => ruleId === "no-var",
  );
  assert.match(message, /\b3\b/, "the number that the file still allows");
  assert.deepEqual(errors["exact.js"], []);
  assert.deepEqual(
    errors["worse.js"].map(({ ruleId }) => ruleId),
    ["no-var"],
    "an error that no row allows stays an error",
  );
  assert.ok(unchanged, "a frozen run writes nothing");
});

test("a run that is not frozen lowers the rows itself", async () => {
  const { errors, unchanged } = await lintWithRatchet(ROWS, TEXTS, false);
  assert.deepEqual(errors["clean.js"], []);
  assert.equal(errors["worse.js"].length, 1);
  assert.ok(!unchanged);
});
