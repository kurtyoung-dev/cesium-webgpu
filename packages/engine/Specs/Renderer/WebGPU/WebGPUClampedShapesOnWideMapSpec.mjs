// @purpose Pin that shapes clamped to the ground keep the WebGPU renderer running on a map or in an orthographic view of any width, with an inverse projection that leads each pixel back to its place, and that a perspective view uploads the engine's own inverse.
// @status ACTIVE
import assert from "node:assert/strict";
import test from "node:test";
import {
  createFakeGpuDevice,
  ensureWave11HooksRegistered,
  importEngine,
} from "./wave11SpecHarness.mjs";
import { importCore, registerSlimCoreImports } from "./slimCoreImports.mjs";

ensureWave11HooksRegistered();
registerSlimCoreImports();

const {
  Cartesian3,
  ClipSpaceConvention,
  Color,
  GeographicProjection,
  JulianDate,
  Matrix4,
  OrthographicFrustum,
  OrthographicOffCenterFrustum,
  PerspectiveFrustum,
} = await importCore(
  "Cartesian3",
  "ClipSpaceConvention",
  "Color",
  "GeographicProjection",
  "JulianDate",
  "Matrix4",
  "OrthographicFrustum",
  "OrthographicOffCenterFrustum",
  "PerspectiveFrustum",
);
const UniformState = (await importEngine("Renderer/UniformState.js")).default;
const FrameState = (await importEngine("Scene/FrameState.js")).default;
const { SCENE2D, SCENE3D, MORPHING } = (
  await importEngine("Scene/SceneMode.js")
).default;
const areas = await importEngine(
  "Renderer/WebGPU/WebGPUGroundPrimitiveRenderer.js",
);
const lines = await importEngine(
  "Renderer/WebGPU/WebGPUGroundPolylineRenderer.js",
);
const tileLines = await importEngine(
  "Renderer/WebGPU/WebGPUVector3DTileClampedPolylinesRenderer.js",
);

const ASPECT = 16 / 9;
const WIDTHS = [3000, 4000, 40000].map((kilometres) => kilometres * 1000);

/**
 * The renderers of clamped shapes: the smallest shape that each one draws, the
 * index of the inverse projection among the floats of its uniforms, and the
 * modes in which it draws at all.
 */
const SHAPES = [
  {
    name: "a clamped area",
    draw: areas.createWebGPUGroundPrimitiveCommands,
    shape: () => ({}),
    buffer: "GroundPrimitive uniforms",
    inverseAt: 40,
    modes: [SCENE2D, SCENE3D, MORPHING],
  },
  {
    name: "a clamped line",
    draw: lines.createWebGPUGroundPolylineCommands,
    shape: () => ({}),
    buffer: "GroundPolyline uniforms",
    inverseAt: 32,
    modes: [SCENE2D, SCENE3D, MORPHING],
  },
  {
    name: "a clamped line of a vector tile",
    draw: tileLines.createWebGPUVector3DTileClampedPolylineCommands,
    shape: () => ({
      _startEllipsoidNormals: new Float32Array(9),
      _endEllipsoidNormals: new Float32Array(9),
      _startPositionAndHeights: new Float32Array(12),
      _endPositionAndHeights: new Float32Array(12),
      _startFaceNormalAndVertexCornerIds: new Float32Array(12),
      _endFaceNormalAndHalfWidths: new Float32Array(12),
      _vertexBatchIds: new Uint16Array(3),
      _indices: new Uint16Array([0, 1, 2]),
      _center: new Cartesian3(),
    }),
    buffer: "Vector3DTileClampedPolylines uniforms",
    inverseAt: 32,
    modes: [SCENE3D, MORPHING],
  },
];

const mapFrustum = (width) =>
  new OrthographicOffCenterFrustum({
    left: -width / 2,
    right: width / 2,
    top: width / ASPECT / 2,
    bottom: -width / ASPECT / 2,
  });

/** Draws one shape and returns the inverse projection that reached the GPU. */
function uploadedInverse(
  { draw, shape, buffer, inverseAt },
  mode,
  frustum,
  label,
) {
  const { device } = createFakeGpuDevice();
  let data;
  device.queue.writeBuffer = (target, ...[, source]) => {
    if (target.label === buffer) {
      data = new Float32Array(source.slice(0));
    }
  };
  const camera = {
    positionWC: new Cartesian3(2.0e7, 0.0, 0.0),
    directionWC: new Cartesian3(-1.0, 0.0, 0.0),
    upWC: new Cartesian3(0.0, 0.0, 1.0),
    rightWC: new Cartesian3(0.0, 1.0, 0.0),
    positionCartographic: { longitude: 0.0, latitude: 0.0, height: 1.4e7 },
    frustum,
  };
  camera.viewMatrix = Matrix4.computeView(
    camera.positionWC,
    camera.directionWC,
    camera.upWC,
    camera.rightWC,
    new Matrix4(),
  );
  camera.inverseViewMatrix = Matrix4.inverseTransformation(
    camera.viewMatrix,
    new Matrix4(),
  );
  const uniformState = new UniformState();
  uniformState.setClipSpaceConvention(ClipSpaceConvention.WEBGPU);
  const context = {
    id: "spec",
    device,
    uniformState,
    drawingBufferWidth: 1920,
    drawingBufferHeight: 1080,
    createPickId: () => ({ color: new Color() }),
  };
  const frameState = Object.assign(new FrameState(context), {
    mode,
    morphTime: mode === SCENE3D ? 1.0 : 0.0,
    mapProjection: new GeographicProjection(),
    pixelRatio: 1.0,
    camera,
    time: JulianDate.fromIso8601("2026-06-21T12:00:00Z"),
  });
  frameState.passes.render = true;
  uniformState.update(frameState);
  assert.doesNotThrow(() => draw(shape(), frameState), label);
  assert.ok(data, `nothing was written to "${buffer}"`);
  return {
    inverse: data.slice(inverseAt, inverseAt + 16),
    projection: Float64Array.from(uniformState.projection),
  };
}

const multiply = (m, [x, y, z, w]) =>
  [0, 1, 2, 3].map(
    (row) => m[row] * x + m[4 + row] * y + m[8 + row] * z + m[12 + row] * w,
  );

/** Leads the corners of a window back to the eye, and from there to the window. */
function assertLeadsBack({ inverse, projection }, width, label) {
  for (const x of [-1.0, 0.0, 1.0]) {
    for (const y of [-1.0, 0.5, 1.0]) {
      for (const depth of [0.0, 0.04, 1.0]) {
        const eye = multiply(inverse, [x, y, depth, 1.0]);
        const where = `${label}, window ${x} ${y}, depth ${depth}: eye ${eye}`;
        assert.ok(
          Math.abs(eye[0] / eye[3] - (x * width) / 2) <= width * 1e-6,
          where,
        );
        const clip = multiply(projection, eye);
        [x, y, depth].forEach((expected, i) =>
          assert.ok(Math.abs(clip[i] / clip[3] - expected) <= 1e-6, where),
        );
      }
    }
  }
}

for (const shape of SHAPES) {
  test(`${shape.name} finds its ground on a map and in an orthographic view of any width`, () => {
    for (const width of WIDTHS) {
      const orthographic = new OrthographicFrustum({
        width,
        aspectRatio: ASPECT,
        near: 1.0,
        far: 5.0e8,
      });
      for (const [mode, frustum, view] of [
        [SCENE2D, mapFrustum(width), "2D map"],
        [SCENE3D, orthographic, "orthographic globe"],
        [MORPHING, mapFrustum(width), "end of a morph to 2D"],
      ]) {
        if (shape.modes.includes(mode)) {
          const label = `${view}, ${width / 1000} km`;
          assertLeadsBack(
            uploadedInverse(shape, mode, frustum, label),
            width,
            label,
          );
        }
      }
    }
  });

  test(`${shape.name} gets the plain inverse in a perspective view, to the bit`, () => {
    for (const [near, far] of [
      [0.1, 1.0e10],
      [1.0, 5.0e8],
      [1000.0, 2.0e7],
    ]) {
      const { inverse, projection } = uploadedInverse(
        shape,
        SCENE3D,
        new PerspectiveFrustum({
          fov: Math.PI / 3,
          aspectRatio: ASPECT,
          near,
          far,
        }),
      );
      assert.deepEqual(
        inverse,
        Float32Array.from(
          Matrix4.inverse(Matrix4.fromArray(projection), new Matrix4()),
        ),
      );
    }
  });
}
