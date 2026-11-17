// @purpose Validates complete actual regional consumer source and its unchanged binding ABI.
// @status ACTIVE
import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  root,
  engine,
  fixture,
  attachFormed,
  installGpuConstants,
} from "./support.mjs";
installGpuConstants();
const api = engine();
const naga = await import(
  pathToFileURL(
    path.join(root, "packages/engine/Source/ThirdParty/naga-wasm/naga_wasm.js"),
  )
);
naga.initSync({
  module: fs.readFileSync(
    path.join(
      root,
      "packages/engine/Source/ThirdParty/naga-wasm/naga_wasm_bg.wasm",
    ),
  ),
});
test("actual typed population and wind regional consumer modules validate with exact48B query binding", async () => {
  for (const variant of ["population", "wind"]) {
    const f = await fixture(api, variant),
      typed = attachFormed(api, f),
      p = api.cloudSpatialProxyConsumerProgram(f.r);
    assert.ok(p, variant);
    const reflected = JSON.parse(naga.validate_wgsl(p.source));
    assert.ok(reflected.entryPoints.length >= 3);
    assert.deepEqual(
      reflected.bindings.map((x) => x.group + ":" + x.binding).sort(),
      p.bindings.map((x) => x.group + ":" + x.binding).sort(),
    );
    assert.equal(
      reflected.bindings.find((x) => x.name === "cloudSpatialProxyFrame")
        .minBindingSize,
      48,
    );
    assert.equal(
      reflected.bindings.find((x) => x.name === "cloud").minBindingSize,
      784,
    );
    typed.owner.destroy();
    f.p.destroy();
    f.ack();
  }
});
