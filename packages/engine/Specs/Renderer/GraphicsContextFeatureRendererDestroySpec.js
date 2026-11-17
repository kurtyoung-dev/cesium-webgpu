import { FeatureRendererKey } from "../../index.js";
import GraphicsContext from "../../Source/Renderer/GraphicsContext.js";

import createContext from "../../../../Specs/createContext.js";

// Once a context has begun destroying its feature renderers, a late
// registration must be refused: it would install a renderer that no cleanup
// pass will ever release. These specs run on the WebGL2 `Context`, where the
// window is the destruction pass itself (a renderer's `destroyContext` runs
// after the registry is marked destroyed and before the context is neutered),
// and on a bare `GraphicsContext` whose destroy leaves its methods callable,
// where the refusal is observable after destruction completes.
describe("Renderer/GraphicsContext feature renderer registration after destroy", function () {
  const cloudKey = FeatureRendererKey.PROCEDURAL_CLOUDS;
  const hostKey = FeatureRendererKey.WEATHER_PARTICLES;
  const loaderKey = FeatureRendererKey.VOLUMETRIC_FOG;

  class BareGraphicsContext extends GraphicsContext {
    constructor() {
      super();
      this._destroyed = false;
    }

    get id() {
      return "feature-renderer-destroy-test";
    }

    get rendererType() {
      return "webgl";
    }

    isDestroyed() {
      return this._destroyed;
    }

    destroy() {
      this._destroyed = true;
      this._destroyFeatureRenderers();
    }
  }

  function createRenderer() {
    return { update: jasmine.createSpy("update") };
  }

  // A loader runs in a microtask after the readiness lookup that requests it.
  function flushMicrotasks() {
    return new Promise(function (resolve) {
      setTimeout(resolve, 0);
    });
  }

  function createLoader() {
    // Never settles, so an invoked loader cannot install anything later.
    return jasmine
      .createSpy("loader")
      .and.returnValue(new Promise(function () {}));
  }

  describe("on a WebGL context", function () {
    it("registers a renderer and a loader before the context is destroyed", async function () {
      const context = createContext();
      const renderer = createRenderer();
      const loader = createLoader();

      context.registerFeatureRenderer(cloudKey, renderer);
      context.registerFeatureRendererLoader(loaderKey, loader);

      expect(context.getFeatureRendererStatus(cloudKey).kind).toBe("ready");
      expect(context.getFeatureRenderer(cloudKey)).toBe(renderer);
      // A dormant loader reads as unsupported until a lookup requests it.
      expect(context.getFeatureRendererStatus(loaderKey).kind).toBe(
        "unsupported",
      );
      expect(loader).not.toHaveBeenCalled();
      expect(context.getFeatureRendererReadiness(loaderKey).kind).toBe(
        "loading",
      );
      await flushMicrotasks();
      expect(loader).toHaveBeenCalledTimes(1);

      context.destroyForSpecs();
    });

    it("refuses a renderer and a loader registered while the context destroys its renderers", async function () {
      const context = createContext();
      const lateRenderer = createRenderer();
      const lateLoader = createLoader();
      let observed;
      let failure;

      context.registerFeatureRenderer(hostKey, {
        destroyContext: function () {
          try {
            context.registerFeatureRenderer(cloudKey, lateRenderer);
            context.registerFeatureRendererLoader(loaderKey, lateLoader);
            observed = {
              cloudStatus: context.getFeatureRendererStatus(cloudKey).kind,
              cloudRenderer: context.getFeatureRenderer(cloudKey),
              loaderReadiness:
                context.getFeatureRendererReadiness(loaderKey).kind,
            };
          } catch (error) {
            failure = error;
          }
        },
      });

      expect(function () {
        context.destroyForSpecs();
      }).not.toThrow();

      expect(failure).toBeUndefined();
      expect(observed).toEqual({
        cloudStatus: "unsupported",
        cloudRenderer: undefined,
        loaderReadiness: "unsupported",
      });
      await flushMicrotasks();
      expect(lateLoader).not.toHaveBeenCalled();
    });
  });

  describe("on a context whose destroy leaves its methods callable", function () {
    it("registers a renderer and a loader before destroy", async function () {
      const context = new BareGraphicsContext();
      const renderer = createRenderer();
      const loader = createLoader();

      context.registerFeatureRenderer(cloudKey, renderer);
      context.registerFeatureRendererLoader(loaderKey, loader);

      expect(context.getFeatureRendererStatus(cloudKey).kind).toBe("ready");
      expect(context.getFeatureRenderer(cloudKey)).toBe(renderer);
      expect(context.getFeatureRendererReadiness(loaderKey).kind).toBe(
        "loading",
      );
      await flushMicrotasks();
      expect(loader).toHaveBeenCalledTimes(1);
      context.destroy();
    });

    it("leaves the status unsupported and does not throw when a renderer is registered after destroy", function () {
      const context = new BareGraphicsContext();
      const renderer = createRenderer();
      context.destroy();

      expect(function () {
        context.registerFeatureRenderer(cloudKey, renderer);
      }).not.toThrow();

      expect(context.getFeatureRendererStatus(cloudKey).kind).toBe(
        "unsupported",
      );
      expect(context.getFeatureRenderer(cloudKey)).toBeUndefined();
    });

    it("leaves the status unsupported and never runs a loader registered after destroy", async function () {
      const context = new BareGraphicsContext();
      const loader = createLoader();
      context.destroy();

      expect(function () {
        context.registerFeatureRendererLoader(loaderKey, loader);
      }).not.toThrow();

      expect(context.getFeatureRendererStatus(loaderKey).kind).toBe(
        "unsupported",
      );
      expect(context.getFeatureRendererReadiness(loaderKey).kind).toBe(
        "unsupported",
      );
      expect(await context.getFeatureRendererAsync(loaderKey)).toBeUndefined();
      await flushMicrotasks();
      expect(loader).not.toHaveBeenCalled();
    });

    it("does not release a refused renderer, and destroying twice releases a registered one once", function () {
      const context = new BareGraphicsContext();
      const registered = { destroyContext: jasmine.createSpy("registered") };
      const refused = { destroyContext: jasmine.createSpy("refused") };
      context.registerFeatureRenderer(hostKey, registered);

      context.destroy();
      context.registerFeatureRenderer(cloudKey, refused);
      context.destroy();

      expect(registered.destroyContext).toHaveBeenCalledTimes(1);
      expect(refused.destroyContext).not.toHaveBeenCalled();
    });
  });
});
