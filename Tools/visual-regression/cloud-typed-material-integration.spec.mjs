import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import { build } from "esbuild";

const clone = process.cwd();
async function load(relative, mutate = (value) => value) {
  const result = await build({
    entryPoints: [path.join(clone, "packages/engine/Source", relative)],
    bundle: true,
    platform: "node",
    format: "esm",
    write: false,
    plugins: [
      {
        name: "material-inertness-mutant",
        setup(api) {
          api.onLoad({ filter: /WeatherCloudMaterial\.ts$/ }, async (args) => ({
            contents: mutate(await readFile(args.path, "utf8")),
            loader: "ts",
          }));
        },
      },
    ],
  });
  return import(
    "data:text/javascript;base64," +
      Buffer.from(result.outputFiles[0].text).toString("base64")
  );
}
const codec = await load("Scene/Weather/WeatherCloudMaterialCodec.ts");
const material = await load("Scene/Weather/WeatherCloudMaterial.ts");
const layout = await load(
  "Renderer/WebGPU/WebGPUCloudWeatherMaterialLayout.ts",
);

test("physical mixture survives material encoding within declared quantization", () => {
  const moments = new Float32Array(9);
  material.setWeatherCloudMaterial(moments, 0, 0);
  material.mixWeatherCloudMaterial(moments, 0, 1, 0.5);
  const packed = codec.encodeWeatherCloudMaterial(moments, 1, 1);
  const decoded = codec.unpackWeatherCloudMaterial(packed);
  assert.equal(decoded[0], 1);
  for (let i = 1; i < 9; i++)
    assert.ok(Math.abs(decoded[i] - moments[i]) <= 0.005, String(i));
  assert.ok(decoded[2] <= decoded[1]);
  assert.ok(decoded[3] + decoded[4] <= decoded[2] + 1e-6);
});
test("absent support remains unknown and optional physical optics roundtrip", () => {
  const empty = codec.encodeWeatherCloudMaterial(new Float32Array(9), 1, 1);
  assert.deepEqual(
    Array.from(codec.unpackWeatherCloudMaterial(empty)),
    Array(9).fill(0),
  );
  const optics = new Float32Array([0.5, 0.0005]);
  const packed = codec.encodeWeatherCloudMaterial(
    new Float32Array(9),
    1,
    1,
    optics,
  );
  const decoded = codec.unpackWeatherCloudOptics(packed);
  assert.ok(Math.abs(decoded[0] - 0.5) < 1 / 65535);
  assert.ok(Math.abs(decoded[1] - 0.0005) < 0.000001);
});
test("empty storage retains required runtime array footprint and isolated epochs", () => {
  const empty = layout.cloudWeatherMaterialLayout([]);
  assert.equal(empty.bytes, 160);
  assert.equal(empty.header.byteLength, 144);
  const values = new Float32Array(9);
  material.setWeatherCloudMaterial(values, 0, 1);
  const field = codec.encodeWeatherCloudMaterial(values, 1, 1);
  const fields = layout.cloudWeatherMaterialFields(
    { material: field },
    { material: field },
    false,
  );
  assert.equal(fields[0], field);
  assert.equal(fields[4], field);
  const populated = layout.cloudWeatherMaterialLayout(fields);
  const descriptors = new Uint32Array(populated.header, 16, 32);
  assert.ok(descriptors[4 * 4 + 2] > descriptors[2]);
  assert.equal(populated.bytes, layout.cloudWeatherMaterialLayoutBytes(fields));
});
test("packed payload bounds reject invalid sizes and planes", () => {
  assert.equal(
    codec.validPackedWeatherCloudMaterial({
      width: 0,
      height: 1,
      bytes: new Uint8Array(),
    }),
    false,
  );
  assert.equal(
    codec.validPackedWeatherCloudMaterial({
      width: 1,
      height: 1,
      bytes: new Uint8Array(8),
    }),
    false,
  );
  assert.throws(
    () =>
      codec.unpackWeatherCloudMaterial({
        width: 1,
        height: 1,
        bytes: new Uint8Array(8),
      }),
    RangeError,
  );
});
test("mixture test detects inert material publication", async () => {
  const inert = await load("Scene/Weather/WeatherCloudMaterial.ts", (source) =>
    source.replace(
      "values.set(row, offset);",
      "if (false) { values.set(row, offset); }",
    ),
  );
  const values = new Float32Array(9);
  inert.setWeatherCloudMaterial(values, 0, 0);
  assert.notEqual(values[0], 1);
});

test("observed cloud mass weights material while clear taps retain support", () => {
  const values = new Float32Array(9),
    cumulus = new Float32Array(9),
    cirrus = new Float32Array(9);
  material.setWeatherCloudMaterial(cumulus, 0, 0);
  material.setWeatherCloudMaterial(cirrus, 0, 1);
  material.sampleWeatherCloudMaterial(
    { coverage: new Float32Array([1, 0.25]), type: new Float32Array([0, 1]) },
    {
      i00: 0,
      i10: 1,
      i01: 0,
      i11: 1,
      tx: 0.5,
      ty: 0,
      v00: true,
      v10: true,
      v01: false,
      v11: false,
      weightSum: 1,
    },
    values,
    0,
  );
  assert.equal(values[0], 1);
  for (let channel = 1; channel < 9; channel++)
    assert.ok(
      Math.abs(
        values[channel] - (cumulus[channel] * 0.8 + cirrus[channel] * 0.2),
      ) < 1e-6,
    );
});
test("population material slots remain aligned across current and previous epochs", () => {
  const values = new Float32Array(9);
  material.setWeatherCloudMaterial(values, 0, 1);
  const field = codec.encodeWeatherCloudMaterial(
    values,
    1,
    1,
    new Float32Array([1, 0.001]),
  );
  const fields = layout.cloudWeatherMaterialFields(
    { material: field, layers: { materials: [undefined, field, undefined] } },
    { layers: { materials: [field, undefined, field] } },
    true,
  );
  assert.deepEqual(fields.map(Boolean), [
    true,
    false,
    true,
    false,
    false,
    true,
    false,
    true,
  ]);
  const packed = layout.cloudWeatherMaterialLayout(fields, true);
  assert.equal(packed.count, 4);
  const descriptors = new Uint32Array(packed.header, 16, 32);
  for (const part of packed.parts) {
    assert.equal(part.columnOffset, part.offset + 4);
    assert.equal(descriptors[part.index * 4 + 3], part.offset + 6);
  }
});
test("type mass conversion preserves unknown genus share and rejects stale work", async () => {
  const masses = await load("Scene/Weather/WeatherCloudTypeMassMaterial.ts");
  const types = new Float32Array(12);
  types[0] = 0.25;
  types[1] = 0.75;
  const decoded = await masses.createWeatherCloudTypeMassMaterial(
    new Float32Array([1]),
    types,
  );
  assert.equal(decoded[0], 0.75);
  await assert.rejects(
    masses.createWeatherCloudTypeMassMaterial(
      new Float32Array([1]),
      types,
      () => false,
    ),
    /inactive/,
  );
});

test("material resource retains immutable epoch identity and acknowledged retirement charge", async () => {
  const { CloudWeatherMaterialResources } = await load(
    "Renderer/WebGPU/WebGPUCloudWeatherMaterial.ts",
  );
  globalThis.GPUBufferUsage = { STORAGE: 128, COPY_DST: 8 };
  const writes = [],
    retired = [],
    acknowledgements = [],
    created = [];
  const device = {
    limits: {
      maxStorageBufferBindingSize: 134217728,
      maxBufferSize: 134217728,
    },
    queue: {
      writeBuffer(...args) {
        writes.push(args);
      },
    },
    createBuffer(options) {
      const buffer = {
        ...options,
        destroy() {
          this.destroyed = true;
        },
      };
      created.push(buffer);
      return buffer;
    },
  };
  const resources = new CloudWeatherMaterialResources(
    device,
    undefined,
    (resource, ack) => {
      retired.push(resource);
      acknowledgements.push(ack);
    },
  );
  const values = new Float32Array(9);
  material.setWeatherCloudMaterial(values, 0, 1);
  const packed = codec.encodeWeatherCloudMaterial(values, 1, 1);
  const bytes = new Uint8Array(4);
  const current = Object.freeze({
    material: packed,
    bytes,
    width: 1,
    height: 1,
    contentVersion: 1,
  });
  assert.equal(resources.prepare(current, undefined, false, 0, false), null);
  assert.equal(created.length, 0);
  const first = resources.prepare(current, undefined, false, 1, true);
  assert.equal(resources.current, current);
  assert.equal(resources.hasData, true);
  assert.equal(resources.prepare(current, undefined, false, 2, true), first);
  assert.equal(created.length, 1);
  const next = Object.freeze({
    ...current,
    material: codec.encodeWeatherCloudMaterial(values, 1, 1),
    contentVersion: 2,
  });
  const second = resources.prepare(next, current, false, 3, true);
  assert.notEqual(second, first);
  assert.equal(resources.previous, current);
  assert.equal(retired[0], first);
  const charged = resources.allocatedBytes;
  assert.ok(charged > resources.bytes);
  first.destroy();
  acknowledgements.shift()();
  assert.equal(resources.allocatedBytes, resources.bytes);
  resources.prepare(undefined, undefined, false, 4, false);
  assert.equal(resources.buffer, null);
  assert.ok(resources.allocatedBytes > 0);
  for (let index = 1; index < retired.length; index++) {
    retired[index].destroy();
    acknowledgements.shift()();
  }
  assert.equal(resources.allocatedBytes, 0);
  assert.ok(writes.length >= 6);
});
