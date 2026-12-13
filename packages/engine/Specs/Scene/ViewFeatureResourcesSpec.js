import { BoundingRectangle } from "@cesium/core";
import { FeatureRendererKey } from "../../index.js";

import createCamera from "../../../../Specs/createCamera.js";
import createScene from "../../../../Specs/createScene.js";

// A View releases the per-View resources of the procedural-cloud, ocean and
// weather-particle feature renderers when it is destroyed. Those renderers
// exist only on the WebGPU backend, so on a WebGL2 context the release must
// find nothing to release: it must not call a renderer registered under
// another key, start a cold loader, throw, or change the
// context's answer for the key. The release lookup records an "unsupported"
// status for the key on a context that never registered it, and that record is
// the only state the destroy may leave behind.
describe("Scene/View feature resources on a WebGL context", function () {
  const cloudKey = FeatureRendererKey.PROCEDURAL_CLOUDS;
  const viewFeatureKeys = [
    cloudKey,
    FeatureRendererKey.FFT_OCEAN,
    FeatureRendererKey.WEATHER_PARTICLES,
  ];
  const bystanderKeys = [
    FeatureRendererKey.STAR_FIELD,
    FeatureRendererKey.VOLUMETRIC_FOG,
  ];

  let scene;
  let context;
  let view;

  beforeEach(function () {
    scene = createScene();
    context = scene.context;
    view = scene.createView(createCamera(), new BoundingRectangle(0, 0, 1, 1));
  });

  afterEach(function () {
    // The View is destroyed by each spec that needs it destroyed; destroying
    // it again here is part of what the specs assert is harmless.
    view.destroy();
    scene.destroyForSpecs();
  });

  function createBystander() {
    return {
      update: jasmine.createSpy("update"),
      destroy: jasmine.createSpy("destroy"),
      destroyContext: jasmine.createSpy("destroyContext"),
      releaseView: jasmine.createSpy("releaseView"),
    };
  }

  function expectNoRendererCalls(renderer) {
    expect(renderer.update).not.toHaveBeenCalled();
    expect(renderer.destroy).not.toHaveBeenCalled();
    expect(renderer.destroyContext).not.toHaveBeenCalled();
    expect(renderer.releaseView).not.toHaveBeenCalled();
  }

  it("runs on a WebGL context that registers no procedural-cloud renderer", function () {
    expect(context.rendererType).toBe("webgl");
    expect(context.getFeatureRendererStatus(cloudKey).kind).toBe("unsupported");
    expect(context.getFeatureRenderer(cloudKey)).toBeUndefined();
  });

  it("calls nothing on any renderer, leaves the key unsupported and does not throw when the View is destroyed", function () {
    const bystanders = bystanderKeys.map(function (key) {
      const renderer = createBystander();
      context.registerFeatureRenderer(key, renderer);
      return renderer;
    });

    expect(function () {
      view.destroy();
    }).not.toThrow();

    for (const renderer of bystanders) {
      expectNoRendererCalls(renderer);
    }
    expect(context.getFeatureRendererStatus(cloudKey).kind).toBe("unsupported");
    expect(context.getFeatureRenderer(cloudKey)).toBeUndefined();
    for (const key of bystanderKeys) {
      expect(context.getFeatureRendererStatus(key).kind).toBe("ready");
    }
  });

  it("does not start a dormant loader registered for the key", async function () {
    const loader = jasmine
      .createSpy("loader")
      .and.returnValue(new Promise(function () {}));
    context.registerFeatureRendererLoader(cloudKey, loader);

    view.destroy();
    await new Promise(function (resolve) {
      setTimeout(resolve, 0);
    });

    expect(loader).not.toHaveBeenCalled();
    expect(context.getFeatureRendererStatus(cloudKey).kind).toBe("unsupported");
    expect(context.isFeatureRendererLoading(cloudKey)).toBe(false);
  });

  it("is idempotent: a second destroy does not throw and changes nothing", function () {
    const bystander = createBystander();
    context.registerFeatureRenderer(bystanderKeys[0], bystander);

    view.destroy();
    const afterFirst = context.getFeatureRendererStatus(cloudKey);

    expect(function () {
      view.destroy();
    }).not.toThrow();

    expect(context.getFeatureRendererStatus(cloudKey)).toBe(afterFirst);
    expect(afterFirst.kind).toBe("unsupported");
    expectNoRendererCalls(bystander);
  });

  it("a ready renderer whose release throws is reported and the destroy still completes", function () {
    const cloudRenderer = createBystander();
    cloudRenderer.releaseView.and.throwError("release failed");
    context.registerFeatureRenderer(cloudKey, cloudRenderer);
    spyOn(context, "log");

    expect(function () {
      view.destroy();
    }).not.toThrow();

    expect(cloudRenderer.releaseView).toHaveBeenCalledTimes(1);
    expect(context.log).toHaveBeenCalledTimes(1);
    expect(view.pickFramebuffer).toBeUndefined();
  });

  it("negative control: a ready renderer for each per-View key is asked to release the View exactly once", function () {
    const renderers = viewFeatureKeys.map(function (key) {
      const renderer = createBystander();
      context.registerFeatureRenderer(key, renderer);
      return renderer;
    });

    view.destroy();
    view.destroy();

    for (const renderer of renderers) {
      expect(renderer.releaseView).toHaveBeenCalledTimes(1);
      expect(renderer.releaseView).toHaveBeenCalledWith(view);
      expect(renderer.update).not.toHaveBeenCalled();
      expect(renderer.destroy).not.toHaveBeenCalled();
      expect(renderer.destroyContext).not.toHaveBeenCalled();
    }
  });
});
