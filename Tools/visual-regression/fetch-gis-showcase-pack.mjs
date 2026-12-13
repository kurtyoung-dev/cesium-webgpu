#!/usr/bin/env node
/**
 * Deterministic staging and license/size verification script for the
 * permissive-license real-GIS showcase suite.
 *
 * Tracks only tiny manifest metadata in Git (<= 2 MiB) and stages multi-MB
 * regional packs under gitignored `_lane-out/gis-showcase-cache/`.
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "../..");
const manifestPath = path.join(__dirname, "fixtures/gis-showcase-pack.json");

export function validateShowcaseManifest(manifest, manifestByteSize) {
  const errors = [];
  if (
    !manifest ||
    !Array.isArray(manifest.packs) ||
    manifest.packs.length < 4
  ) {
    errors.push("Manifest must declare at least 4 showcase packs.");
    return errors;
  }
  const maxBytes = manifest.maxTrackedFixtureBytes ?? 2 * 1024 * 1024;
  if (manifestByteSize > maxBytes) {
    errors.push(
      `Manifest size ${manifestByteSize} B exceeds ceiling ${maxBytes} B.`,
    );
  }
  const allowlist = new Set(manifest.permissiveLicenses ?? []);
  const forbidden = manifest.forbiddenLicenses ?? ["ODbL"];

  for (const pack of manifest.packs) {
    if (!pack.id || !pack.rigId || !Array.isArray(pack.sources)) {
      errors.push(`Pack ${pack?.id ?? "(missing)"} has invalid schema.`);
      continue;
    }
    for (const src of pack.sources) {
      const lic = String(src.license ?? "");
      for (const banned of forbidden) {
        if (lic.toLowerCase().includes(banned.toLowerCase())) {
          errors.push(
            `Forbidden license "${lic}" in ${pack.id}/${src.name} (matched ${banned}).`,
          );
        }
      }
      if (!allowlist.has(lic)) {
        errors.push(
          `License "${lic}" in ${pack.id}/${src.name} is outside permissive allowlist.`,
        );
      }
      if (!src.offlineSyntheticSpec) {
        errors.push(
          `Source ${pack.id}/${src.name} missing offlineSyntheticSpec fallback.`,
        );
      }
    }
  }
  return errors;
}

export function runFetchShowcaseCli(argv = process.argv.slice(2)) {
  const dryRun = argv.includes("--dry-run");
  const offlineVerify = argv.includes("--offline-verify");
  const packFlagIndex = argv.indexOf("--pack");
  const filterPackId =
    packFlagIndex >= 0 && argv[packFlagIndex + 1]
      ? argv[packFlagIndex + 1]
      : null;

  const raw = fs.readFileSync(manifestPath, "utf8");
  const byteSize = Buffer.byteLength(raw, "utf8");
  const manifest = JSON.parse(raw);
  const errors = validateShowcaseManifest(manifest, byteSize);
  if (errors.length > 0) {
    for (const e of errors) {
      console.error(`[gis-showcase-pack] ERROR: ${e}`);
    }
    return 1;
  }

  const selected = filterPackId
    ? manifest.packs.filter((p) => p.id === filterPackId)
    : manifest.packs;
  if (selected.length === 0) {
    console.error(`[gis-showcase-pack] Unknown pack id: ${filterPackId}`);
    return 2;
  }

  const cacheRoot = path.resolve(repoRoot, manifest.cacheDir);
  if (!dryRun && !offlineVerify) {
    fs.mkdirSync(cacheRoot, { recursive: true });
    for (const pack of selected) {
      const dir = path.join(cacheRoot, pack.cacheSubdir ?? pack.id);
      fs.mkdirSync(dir, { recursive: true });
      const receipt = {
        packId: pack.id,
        rigId: pack.rigId,
        bbox: pack.bbox,
        stagedAt: new Date().toISOString(),
        sources: pack.sources,
      };
      fs.writeFileSync(
        path.join(dir, "pack-metadata.json"),
        `${JSON.stringify(receipt, null, 2)}\n`,
      );
    }
  }

  console.log(
    `[gis-showcase-pack] OK (${selected.length} pack(s), manifest=${byteSize}B, mode=${
      offlineVerify ? "offline-verify" : dryRun ? "dry-run" : "stage"
    })`,
  );
  return 0;
}

if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))
) {
  process.exitCode = runFetchShowcaseCli();
}
