import assert from "node:assert/strict";
import test from "node:test";
import { resetPerFrameState } from "../../../Source/Renderer/WebGPU/WebGPUSceneRendererFrameReset.ts";

test("resetPerFrameState clears stale depth view and packed globe-depth texture handles", () => {
  let prepareCalled = false;
  const host = {
    _capturedFrustumRanges: [{ near: 1, far: 100 }],
    _invertClassStencilReady: true,
    _edgeTexturesPopulated: true,
    _translucentTileClassification: {
      prepareForFrame() {
        prepareCalled = true;
      },
    },
  };
  const context = {
    _globeDepthView: { label: "stale-view" },
    _globeDepthTexture: { label: "GlobeDepth-DepthCopy_color_rgba8unorm" },
    _pickClassificationDepthView: { label: "stale-pick-view" },
    _packedTranslucentDepthView: { label: "stale-translucent-view" },
  };

  resetPerFrameState(host, context);

  assert.equal(host._capturedFrustumRanges.length, 0);
  assert.equal(host._invertClassStencilReady, false);
  assert.equal(host._edgeTexturesPopulated, false);
  assert.equal(prepareCalled, true);
  assert.equal(context._globeDepthView, null);
  assert.equal(context._globeDepthTexture, null);
  assert.equal(context._pickClassificationDepthView, null);
  assert.equal(context._packedTranslucentDepthView, null);
});
