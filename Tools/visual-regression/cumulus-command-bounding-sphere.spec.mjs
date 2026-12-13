/**
 * @purpose Pins the WebGPU cumulus parity fix: the CloudCollection draw command carries a bounding sphere that bounds every cloud, so the scene bins it only into the frustums the clouds occupy and the clouds blend once, as on WebGL.
 * @status ACTIVE
 *
 * A command without a bounding volume is binned into every frustum. Under
 * logarithmic depth the WebGPU cumulus shader clamps clip z and writes
 * fragment depth without the near/far discard of WebGL's `czm_writeLogDepth`,
 * so a command binned into two frustums blended each cloud twice on WebGPU,
 * while WebGL discarded the second draw. With the sphere the command's depth
 * range is the clouds' own range, as `View` computes it from
 * `BoundingSphere.computePlaneDistances`.
 */
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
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
const engineSource = resolve(repoRoot, "packages/engine/Source");
const coreSource = resolve(repoRoot, "packages/core/Source");
const load = (path) => {
  const eng = resolve(engineSource, path);
  return import(
    pathToFileURL(
      !existsSync(eng) && path.startsWith("Core/")
        ? resolve(coreSource, path.slice("Core/".length))
        : eng,
    ).href
  );
};

const { default: Cartesian3 } = await load("Core/Cartesian3.js");
const { default: BoundingSphere } = await load("Core/BoundingSphere.js");
const { CloudOctreeIndex, CLOUD_OCTREE_MIN_COUNT } = await load(
  "Scene/CloudOctreeIndex.ts",
);
const { selectActiveCloudInstanceStream } = await load(
  "Renderer/WebGPU/WebGPUCloudResourcesAndVelocity.ts",
);

// The landing cell's geometry: four 1500 m by 900 m clouds at 1500 m, 5.5 km
// north of a camera at 1500 m over (-98, 39.95) looking north.
const camera = Cartesian3.fromDegrees(-98, 39.95, 1500);
const northOffsetDeg = 5500 / 111320;
const CLOUDS = [-1500, -500, 500, 1500].map((eastMetres) => ({
  show: true,
  position: Cartesian3.fromDegrees(
    -98 + eastMetres / (111320 * Math.cos((39.95 * Math.PI) / 180)),
    39.95 + northOffsetDeg,
    1500,
  ),
  scale: { x: 1500, y: 900 },
  maximumSize: new Cartesian3(1500, 900, 600),
}));

function stream(cull) {
  const octree = new CloudOctreeIndex();
  octree.sync(CLOUDS, true);
  const { device } = recordingDevice();
  const instanceBuffer = { label: "cloud instances" };
  const cache = { instanceBuffer, instanceCount: CLOUDS.length };
  const collection = { _octreeIndex: octree, _clouds: CLOUDS, cull };
  const frameState = { cullingVolume: {}, frameNumber: 1 };
  return {
    instanceBuffer,
    result: selectActiveCloudInstanceStream(
      device,
      collection,
      frameState,
      cache,
      false,
    ),
  };
}

test("a small cumulus collection draws every cloud with a sphere that bounds them all", () => {
  assert.ok(CLOUDS.length < CLOUD_OCTREE_MIN_COUNT);
  for (const cull of [undefined, true, false]) {
    const { instanceBuffer, result } = stream(cull);
    assert.equal(result.vertexBuffer, instanceBuffer, `cull ${cull}`);
    assert.equal(result.drawCount, CLOUDS.length, `cull ${cull}`);
    const sphere = result.boundingSphere;
    assert.ok(sphere instanceof BoundingSphere, `cull ${cull}: has a sphere`);
    for (const cloud of CLOUDS) {
      const reach =
        Cartesian3.distance(sphere.center, cloud.position) +
        0.5 *
          Math.max(
            Math.hypot(cloud.scale.x, cloud.scale.y),
            cloud.maximumSize.x,
            cloud.maximumSize.y,
            cloud.maximumSize.z,
          );
      assert.ok(reach <= sphere.radius + 1e-6, "the sphere bounds the cloud");
    }
  }
});

test("the command's depth range is the clouds' own range, not the camera frustum's", () => {
  const { result } = stream(undefined);
  const north = Cartesian3.normalize(
    Cartesian3.subtract(
      Cartesian3.fromDegrees(-98, 39.95 + 1, 1500),
      camera,
      new Cartesian3(),
    ),
    new Cartesian3(),
  );
  const distances = BoundingSphere.computePlaneDistances(
    result.boundingSphere,
    camera,
    north,
  );
  assert.ok(distances.start > 1000, `near ${distances.start}`);
  assert.ok(distances.stop < 10000, `far ${distances.stop}`);
});
