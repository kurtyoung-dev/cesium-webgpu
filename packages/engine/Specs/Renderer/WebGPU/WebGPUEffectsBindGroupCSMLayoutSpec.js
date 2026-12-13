import { Matrix4 } from "@cesium/core";
import {
  EFFECTS_UNIFORM_SIZE,
  ATMOSPHERE_LUT_CONTROL_OFFSET,
  CSM_CONTROL_OFFSET,
  SCENE_WATER_OPTICS_OFFSET,
  SCENE_WATER_SURFACE_OFFSET,
  GLOBE_WATER_STYLE2_OFFSET,
  GLOBE_VESSEL_WAKE_HEADER_OFFSET,
  GLOBE_VESSEL_WAKE_EMITTERS_OFFSET,
  MAX_GLOBE_VESSEL_WAKE_EMITTERS,
  CSM_PARAMS_PLACEHOLDER_BYTES,
  refreshShadowReceiveUniformPrefix,
} from "../../../Source/Renderer/WebGPU/WebGPUEffectsBindGroup.js";

// Pure-constant specs for the CSM Slice 1 extension of the effects UBO
// + BGL. We keep CSM bindings (10/11) in lockstep with the WGSL struct
// in `GlobeTerrain.wgsl` and the cascade params buffer size in
// `WebGPUCSMRenderer`. When one side moves the other MUST move too —
// these tests catch drift at spec-run time instead of silently binding
// mismatched buffers at pipeline creation.

describe("Renderer/WebGPU/WebGPUEffectsBindGroup CSM layout", function () {
  it("exports EFFECTS_UNIFORM_SIZE = 800 after the water-volume and vessel-wake tail", function () {
    // Grown 272 → 480 → 800: CSM control (272), edge-inline (304),
    // point-light-receive (336), model-clipping-polygon control + extents
    // (480), and scene water-volume optics + Kelvin vessel-wake emitters (800).
    expect(EFFECTS_UNIFORM_SIZE).toBe(800);
  });

  it("places scene water-volume and vessel-wake blocks at float offsets 120..199 (bytes 480..800)", function () {
    expect(SCENE_WATER_OPTICS_OFFSET).toBe(120);
    expect(SCENE_WATER_SURFACE_OFFSET).toBe(124);
    expect(GLOBE_WATER_STYLE2_OFFSET).toBe(128);
    expect(GLOBE_VESSEL_WAKE_HEADER_OFFSET).toBe(132);
    expect(GLOBE_VESSEL_WAKE_EMITTERS_OFFSET).toBe(136);
    expect(MAX_GLOBE_VESSEL_WAKE_EMITTERS).toBe(8);
    expect(
      (GLOBE_VESSEL_WAKE_EMITTERS_OFFSET + MAX_GLOBE_VESSEL_WAKE_EMITTERS * 8) *
        4,
    ).toBe(EFFECTS_UNIFORM_SIZE);
  });

  it("places atmosphereLutControl at float offset 60 (byte 240)", function () {
    expect(ATMOSPHERE_LUT_CONTROL_OFFSET).toBe(60);
  });

  it("places csmControl at float offset 64 (byte 256), immediately after atmosphereLutControl", function () {
    expect(CSM_CONTROL_OFFSET).toBe(64);
    // atmosphereLut starts at 60, consumes 4 floats → csmControl at 64.
    expect(CSM_CONTROL_OFFSET - ATMOSPHERE_LUT_CONTROL_OFFSET).toBe(4);
  });

  it("csmControl vec4 fits within EFFECTS_UNIFORM_SIZE", function () {
    const endByte = (CSM_CONTROL_OFFSET + 4) * 4;
    expect(endByte).toBeLessThanOrEqual(EFFECTS_UNIFORM_SIZE);
  });

  it("CSM params placeholder matches the WebGPUCSMRenderer allocation (1088 bytes)", function () {
    expect(CSM_PARAMS_PLACEHOLDER_BYTES).toBe(1088);
    // WGSL CSMParams natural std140-style layout (float offsets):
    //   offset  0:  4 × mat4x4<f32>  cascade VP_RTE matrices  (64 floats)
    //   offset 64:  vec4<f32>        cascadeSplits             ( 4 floats)
    //   offset 68:  vec4<f32>        blendBands                ( 4 floats)
    //   offset 72:  vec4<f32>        cascadeMinBias            ( 4 floats)
    //   offset 76:  vec4<f32>        cascadeMaxSlopeBias       ( 4 floats)
    // Shader-visible struct: 80 floats = 320 bytes.
    // The placeholder is over-allocated to 1088 bytes (272 floats) to
    // match `WebGPUCSMRenderer._cascadeParamsData = new Float32Array(272)`
    // (WebGPUCSMRenderer.ts:311), keeping the placeholder and the renderer's
    // CPU staging array the same length. 1088 is NOT 256-aligned — a UBO's
    // buffer *size* has no alignment requirement (only dynamic binding
    // *offsets* must be 256-aligned). The renderer separately rounds the
    // real GPU buffer up to 1280 via `Math.ceil(byteLength/256)*256`
    // (WebGPUCSMRenderer.ts:372-373). Bytes beyond 320 are unwritten zeros —
    // the shader never reads them.
    expect(CSM_PARAMS_PLACEHOLDER_BYTES).toBe(272 * 4);
    // Must be at least the shader-visible struct size (the real
    // minBindingSize invariant for binding 10).
    expect(CSM_PARAMS_PLACEHOLDER_BYTES).toBeGreaterThanOrEqual(320);
  });

  it("refreshes the fitted single-map prefix without touching the UBO tail", function () {
    const writes = [];
    const device = {
      queue: {
        writeBuffer(buffer, offset, source, sourceOffset, size) {
          writes.push({
            buffer,
            offset,
            data: new Float32Array(
              new Uint8Array(source, sourceOffset, size).slice().buffer,
            ),
          });
        },
      },
    };
    const uniformBuffer = {};
    const matrix = Matrix4.fromTranslation(
      { x: 4.0, y: 5.0, z: 6.0 },
      new Matrix4(),
    );
    const shadowMap = {
      _shadowMapMatrix: matrix,
      darkness: 0.25,
      softShadows: true,
      _webgpuCache: {
        depthTexture: {},
        depthTextureView: {},
        comparisonSampler: {},
        size: 2048,
      },
    };

    expect(
      refreshShadowReceiveUniformPrefix(device, uniformBuffer, shadowMap),
    ).toBe(true);

    expect(writes.length).toBe(1);
    expect(writes[0].buffer).toBe(uniformBuffer);
    expect(writes[0].offset).toBe(0);
    expect(writes[0].data.length).toBe(20);
    // The prefix carries `_shadowMapMatrix` in WebGPU texture orientation:
    // a WebGPU render target puts NDC +y at row 0, so the homogeneous y row
    // becomes w - y (v = 1 - y after the divide) and the other three rows are
    // unchanged. The expectation is built from the input by that row
    // arithmetic, not through the engine's conversion helper;
    // Tools/visual-regression/webgpu-shadow-receive-contract.spec.mjs proves
    // this orientation reproduces the texel the cast pass wrote.
    const expected = Matrix4.pack(matrix, new Array(16));
    for (let column = 0; column < 4; column++) {
      expected[column * 4 + 1] =
        expected[column * 4 + 3] - expected[column * 4 + 1];
    }
    expect(expected[5]).toBe(-1);
    expect(expected[13]).toBe(1 - 5);
    expect(Array.from(writes[0].data.slice(0, 16))).toEqual(expected);
    expect(Array.from(writes[0].data.slice(16))).toEqual([2048, 2048, 0.25, 1]);

    // A settled shadow prefix must not enqueue an identical 80-byte upload on
    // every frame.
    expect(
      refreshShadowReceiveUniformPrefix(device, uniformBuffer, shadowMap),
    ).toBe(false);
    expect(writes.length).toBe(1);

    shadowMap.darkness = 0.5;
    expect(
      refreshShadowReceiveUniformPrefix(device, uniformBuffer, shadowMap),
    ).toBe(true);
    expect(writes.length).toBe(2);
    expect(writes[1].data[18]).toBe(0.5);
  });
});
