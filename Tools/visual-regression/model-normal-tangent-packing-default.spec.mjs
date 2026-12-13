/**
 * @purpose Pins that a WebGPU page that sets nothing new gives models the main line's normal and tangent vertex formats and default tangent on every device, and that the context option packModelNormalsTangents restores the packed formats and the zero default tangent; also that an sRGB colour slot samples a compatibility texture through the same plain view as a linear slot.
 * @status ACTIVE
 *
 * Packing model normals and tangents to `snorm10-10-10-2` is decided in one
 * place, `shouldPackModelNormalsTangents`, which every vertex layout,
 * upload, deform buffer and default buffer reads. It is true only when the
 * owning context asked for it (`packModelNormalsTangents`) and the device
 * grants the format. A primitive without tangents binds the main line's
 * `(1, 0, 0, 1)` default tangent unless the context asked for packing.
 *
 * The main line's formats and default tangent are literals below: a
 * `float32x3` normal stream of stride 12 at location 1, a `float32x4`
 * tangent stream of stride 16 at location 2, and the tangent `(1, 0, 0, 1)`.
 */
import assert from "node:assert/strict";
import { dirname, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  installWebGPUModuleHooks,
  recordingDevice,
} from "./lib/webgpu-recording-device.mjs";

installWebGPUModuleHooks();

const directory = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(directory, "../..");
const engineWebGPU = resolve(
  repoRoot,
  "packages/engine/Source/Renderer/WebGPU",
);
const load = (name) => import(pathToFileURL(resolve(engineWebGPU, name)).href);

const packing = await load("WebGPUModelVertexPacking.ts");
const capabilities = await load("WebGPUDeviceRuntimeCapabilities.ts");
const builders = await load("WebGPUModelVertexAndColorBuilders.ts");
const deviceResources = await load("WebGPUModelDeviceResources.ts");

/** The packing decision as every call site makes it. */
const decide = (device) =>
  packing.shouldPackModelNormalsTangents(
    device,
    capabilities.getDeviceRuntimeCapabilities(device).snorm1010102,
  );

// The main line's normal (location 1) and tangent (location 2) streams.
const MAIN_STREAMS = Object.freeze({
  normal: { arrayStride: 12, format: "float32x3" },
  tangent: { arrayStride: 16, format: "float32x4" },
});

// The main line's default tangent for a primitive without tangents.
const MAIN_DEFAULT_TANGENT = Object.freeze([1, 0, 0, 1]);

/** A device whose runtime probe granted (or not) the packed format. */
function deviceWith({ granted, requested }) {
  const { device } = recordingDevice();
  const writes = [];
  device.queue.writeBuffer = (buffer, offset, data) => {
    writes.push({ label: buffer.label, data });
  };
  capabilities.setDeviceRuntimeCapabilitiesForTest(device, {
    snorm1010102: granted,
  });
  if (requested !== undefined) {
    packing.setModelNormalTangentPackingRequested(device, requested);
  }
  return { device, writes };
}

function streams(device) {
  const layout = builders.createVertexBufferLayout(true, true, 0, device);
  const at = (location) => {
    const buffer = layout.find((b) =>
      b.attributes.some((a) => a.shaderLocation === location),
    );
    return {
      arrayStride: buffer.arrayStride,
      format: buffer.attributes.find((a) => a.shaderLocation === location)
        .format,
    };
  };
  return { normal: at(1), tangent: at(2) };
}

function defaultTangent(device, writes) {
  deviceResources.acquireWebGPUModelDeviceResources(device);
  const write = writes.find((w) => w.label === "default-tangent-vb");
  assert.ok(write, "the default tangent buffer is written");
  return Array.from(write.data);
}

// Every device a page can meet: the probe never ran (the default), it ran and
// refused the format, or it ran and granted it (a page that set
// `probeRuntimeCapabilities`, or any page after a device-loss recovery, which
// probes unconditionally).
const DEVICES = Object.freeze([
  { label: "probe not run", granted: false },
  { label: "probe refused the format", granted: false },
  { label: "probe granted the format", granted: true },
]);

test("a page that sets nothing new gets the main line's normal and tangent streams on every device", () => {
  for (const d of DEVICES) {
    const { device } = deviceWith({ granted: d.granted });
    assert.equal(decide(device), false, `${d.label}: packing decision`);
    assert.deepEqual(streams(device), MAIN_STREAMS, `${d.label}: streams`);
  }
});

test("a page that sets nothing new binds the main line's default tangent on every device", () => {
  for (const d of DEVICES) {
    const { device, writes } = deviceWith({ granted: d.granted });
    assert.deepEqual(
      defaultTangent(device, writes),
      MAIN_DEFAULT_TANGENT,
      `${d.label}: default tangent`,
    );
  }
});

test("packModelNormalsTangents packs where the device grants the format and zeroes the default tangent", () => {
  const granted = deviceWith({ granted: true, requested: true });
  assert.equal(decide(granted.device), true);
  const packed = streams(granted.device);
  assert.equal(packed.normal.format, packing.SNORM_10_10_10_2_VERTEX_FORMAT);
  assert.equal(packed.tangent.format, packing.SNORM_10_10_10_2_VERTEX_FORMAT);
  assert.deepEqual(
    defaultTangent(granted.device, granted.writes),
    Array.from(packing.DEFAULT_PACKED_TANGENT_SNORM10_10_10_2),
  );

  const refused = deviceWith({ granted: false, requested: true });
  assert.equal(decide(refused.device), false);
  assert.deepEqual(streams(refused.device), MAIN_STREAMS);
  assert.deepEqual(
    defaultTangent(refused.device, refused.writes),
    [0, 0, 0, 0],
  );
});

// WebGL decodes a base-colour texel in the shader (`czm_srgbToLinear`, pow 2.2,
// `Shaders/Model/MaterialStageFS.glsl`), after filtering the stored bytes. The
// WebGPU model shader decodes the same way, so an sRGB colour slot backed by a
// compatibility texture (`rgba8unorm`) is sampled through the plain view, the
// same view a linear slot gets; an `-srgb` view would decode it twice. Driven
// through the deferred-texture refresh, which builds a slot's view from the
// texture the compatibility stub owns.
test("an sRGB model colour slot samples a compatibility texture through the same plain view as a linear slot", async () => {
  const materialTextures = await load("WebGPUModelMaterialTextures.ts");
  const { device } = recordingDevice();
  const stubTexture = device.createTexture({
    label: "GLStub_Texture",
    format: "rgba8unorm",
  });
  const compatibilityTexture = {
    _getWebGPUTextureForDevice: (owner, generation) =>
      owner === device && generation === 0 ? { texture: stubTexture } : null,
  };
  const reader = { texture: { _texture: compatibilityTexture } };
  const primCache = {
    placeholderSlots: new Set(["baseColor", "normal"]),
    gpuTextures: [],
    textureViews: {},
  };
  const changed = materialTextures.refreshDeferredModelTextures(
    device,
    0,
    primCache,
    { baseColorTextureReader: reader, normalTextureReader: reader },
  );
  assert.equal(changed, true);
  assert.equal(primCache.textureViews.baseColor.texture, stubTexture);
  assert.equal(primCache.textureViews.baseColor.format, "rgba8unorm");
  assert.equal(primCache.textureViews.normal.format, "rgba8unorm");
  assert.deepEqual(primCache.gpuTextures, [], "the stub owns the texture");
});
