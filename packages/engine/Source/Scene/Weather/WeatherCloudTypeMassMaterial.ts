import { setWeatherCloudMaterial } from "./WeatherCloudMaterial.js";

const rows = new Float32Array(11 * 9);
for (let type = 0; type < 11; type++) {
  setWeatherCloudMaterial(rows, type, type);
}

export async function createWeatherCloudTypeMassMaterial(
  coverage: Float32Array,
  typeMasses: Float32Array,
  current: () => boolean = () => true,
): Promise<Float32Array> {
  if (
    !(typeMasses instanceof Float32Array) ||
    typeMasses.length !== coverage.length * 12
  ) {
    throw new RangeError("Weather type masses must match the coverage grid.");
  }
  const result = new Float32Array(coverage.length * 9),
    sums = new Float64Array(9);
  let deadline = 0;
  for (let i = 0; i < coverage.length; i++) {
    if (i % 1024 === 0) {
      if (performance.now() >= deadline) {
        await new Promise<void>((resolve) => setTimeout(resolve, 0));
        deadline = performance.now() + 4;
      }
      if (!current()) {
        throw new Error("Weather material conversion is inactive.");
      }
    }
    const amount = coverage[i],
      base = i * 12;
    let total = 0;
    for (let code = 0; code < 12; code++) {
      const value = typeMasses[base + code];
      if (!Number.isFinite(value) || value < 0) {
        throw new RangeError(
          "Weather type masses must be finite nonnegative areas.",
        );
      }
      total += value;
    }
    if (
      !Number.isFinite(amount) ||
      amount < 0 ||
      amount > 1 ||
      Math.abs(total - amount) > 1e-5
    ) {
      throw new RangeError("Weather type masses must sum to coverage.");
    }
    if (amount <= 0) {
      continue;
    }
    sums.fill(0);
    const divisor = Math.max(amount, total);
    for (let type = 0; type < 11; type++) {
      const weight = typeMasses[base + type + 1] / divisor;
      if (weight <= 0) {
        continue;
      }
      for (let channel = 0; channel < 9; channel++) {
        sums[channel] += rows[type * 9 + channel] * weight;
      }
    }
    sums[0] = Math.min(1, sums[0]);
    result.set(sums, i * 9);
  }
  if (!current()) {
    throw new Error("Weather material conversion is inactive.");
  }
  return result;
}

const liquidPhase = rows[5] / rows[2];
const icePhase = (() => {
  const row = new Float32Array(9);
  setWeatherCloudMaterial(row, 0, 1);
  return row[5] / row[2];
})();

export function setWeatherCloudMaterialPhase(
  values: Float32Array,
  index: number,
  phase: "liquid" | "ice",
): void {
  const offset = index * 9;
  values[offset + 5] =
    values[offset + 2] * (phase === "liquid" ? liquidPhase : icePhase);
  if (phase === "liquid") {
    values[offset + 6] = values[offset + 7] = values[offset + 8] = 0;
  }
}

export async function applyWeatherCloudPopulationPhase(
  material: Float32Array,
  classes: readonly {
    readonly coverage: Float32Array;
    readonly type: number;
    readonly phase: "liquid" | "ice";
  }[],
  current: () => boolean = () => true,
  accepts: (type: number) => boolean = () => true,
): Promise<void> {
  const selected = classes.filter((cloud) => accepts(cloud.type));
  const sums = new Float64Array(4);
  let deadline = 0;
  for (let i = 0; i < material.length / 9; i++) {
    if (i % 1024 === 0) {
      if (performance.now() >= deadline) {
        await new Promise<void>((resolve) => setTimeout(resolve, 0));
        deadline = performance.now() + 4;
      }
      if (!current()) {
        throw new Error("Weather material conversion is inactive.");
      }
    }
    const offset = i * 9,
      support = material[offset];
    if (support <= 0) {
      continue;
    }
    sums.fill(0);
    let total = 0;
    for (const cloud of selected) {
      const amount = cloud.coverage[i],
        row = cloud.type * 9;
      if (!(amount > 0) || !Number.isFinite(amount)) {
        continue;
      }
      total += amount;
      sums[0] +=
        amount *
        rows[row + 2] *
        (cloud.phase === "liquid" ? liquidPhase : icePhase);
      if (cloud.phase === "ice") {
        for (let channel = 1; channel < 4; channel++) {
          sums[channel] += amount * rows[row + 5 + channel];
        }
      }
    }
    if (total > 0) {
      for (let channel = 0; channel < 4; channel++) {
        material[offset + 5 + channel] = (sums[channel] * support) / total;
      }
    }
  }
  if (!current()) {
    throw new Error("Weather material conversion is inactive.");
  }
}
