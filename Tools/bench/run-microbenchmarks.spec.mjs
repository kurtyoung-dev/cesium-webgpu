// run-microbenchmarks.spec.mjs — Node spec for unified CPU + WASM SIMD microbenchmark runner.
//
// @purpose Executes Tools/bench/run-microbenchmarks.mjs --quick --json and asserts schemaVersion, finite timings, parityOk, and wasmUsed tripwire.
// @status ACTIVE

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const RUNNER = path.join(__dirname, "run-microbenchmarks.mjs");

test("run-microbenchmarks --quick executes JS and WASM SIMD kernels with parity", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cesium-microbench-"));
  const outJson = path.join(tmpDir, "microbench.json");
  try {
    execFileSync(process.execPath, [RUNNER, "--quick", "--json", outJson], {
      stdio: "inherit",
    });
    const report = JSON.parse(fs.readFileSync(outJson, "utf8"));
    assert.equal(report.schemaVersion, 1);
    assert.equal(report.quick, true);
    assert.ok(Array.isArray(report.benchmarks));
    assert.equal(report.benchmarks.length, 6);

    const wasmRows = report.benchmarks.filter((b) => b.suite === "wasm");
    assert.equal(wasmRows.length, 3);
    for (const row of report.benchmarks) {
      assert.equal(row.parityOk, true, `${row.id} parityOk`);
      assert.ok(Number.isFinite(row.medianMs) && row.medianMs > 0);
      assert.ok(Number.isFinite(row.p95Ms) && row.p95Ms >= row.medianMs);
      assert.ok(Number.isFinite(row.opsPerSec) && row.opsPerSec > 0);
    }
    for (const row of wasmRows) {
      assert.equal(row.wasmUsed, true, `${row.id} wasmUsed`);
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
