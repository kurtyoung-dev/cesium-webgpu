import assert from "node:assert/strict";
import test from "node:test";
import {
  loadCentral,
  fixture,
} from "./cloud-view-resource-lifecycle-caller.support.mjs";
Error.stackTraceLimit = 0;
const engine = await loadCentral();
function owner(context) {
  return {
    _featureResourcesReleased: false,
    _destroying: false,
    _changingGraphicsContext: false,
    _releasingFeatureResources: false,
    get effectiveContext() {
      return this.override ?? context;
    },
  };
}
function begin(f, view) {
  const plan = Object.freeze({ frameNumber: f.frameState.frameNumber, view });
  return engine.beginCloudFrameAttempt(f.context, f.frameState, plan);
}
function draw(f, attempt) {
  return engine.prepareCloudFrameAndEncodeMask(
    f.context,
    f.frameState,
    attempt,
    f.color,
    f.depth,
    f.config,
    true,
  );
}
function finish(f, outcome, type = engine) {
  type.cancelPreparedCloudFrame(outcome);
  f.context.destroy();
}
function assertCapturedView(type = engine) {
  const f = fixture(type),
    view = owner(f.context),
    other = owner(f.context),
    scene = { _view: view };
  const plan = Object.freeze({ frameNumber: f.frameState.frameNumber, view }),
    attempt = type.beginCloudFrameAttempt(f.context, f.frameState, plan);
  scene._view = other;
  const previous = type.bridgeState.frames.length,
    outcome = type.prepareCloudFrameAndEncodeMask(
      f.context,
      f.frameState,
      attempt,
      f.color,
      f.depth,
      f.config,
      true,
    );
  try {
    assert.equal(outcome.kind, "prepared");
    assert.equal(type.bridgeState.frames.length, previous + 1);
    assert.equal(type.bridgeState.frames.at(-1).viewKey, view);
    assert.notEqual(view, f.frameState.camera);
  } finally {
    finish(f, outcome, type);
  }
}
test("actual central caller uses captured View rather than shared camera or later scene View", () =>
  assertCapturedView());
test("actual central caller refuses stale plan owners after context swap or destroy and keeps standalone detailed", () => {
  for (const change of ["swap", "destroy", "missing", "getter"]) {
    const f = fixture(engine),
      view = owner(f.context),
      attempt = begin(f, change === "missing" ? null : view),
      previous = engine.bridgeState.frames.length;
    let reads = 0;
    if (change === "swap") view.override = {};
    if (change === "destroy") {
      view._featureResourcesReleased = true;
      Object.defineProperty(view, "effectiveContext", {
        get() {
          reads++;
          throw Error("terminal getter must not run");
        },
      });
    }
    if (change === "getter")
      Object.defineProperty(view, "effectiveContext", {
        get() {
          throw Error("context unavailable");
        },
      });
    const outcome = draw(f, attempt);
    try {
      assert.equal(outcome.kind, "prepared");
      assert.equal(
        engine.bridgeState.frames.length,
        previous,
        change + " cannot create an orphan reader",
      );
      assert.equal(reads, 0);
    } finally {
      finish(f, outcome);
    }
  }
});

test("captured View predicate rejects restoring camera-based reader identity", async () => {
  const mutant = await loadCentral((text, name) => {
    if (name !== "WebGPUCloudRegionalAndWeatherTextures.ts") return text;
    const anchor = "viewKey: attempt.view!,";
    assert.equal(text.split(anchor).length, 2);
    return text.replace(anchor, "viewKey: frameState.camera ?? frameState,");
  });
  assert.throws(() => assertCapturedView(mutant), { code: "ERR_ASSERTION" });
});

for (const mode of ["destroy", "swap"])
  test(
    "actual central admission refuses successful getter " + mode,
    async () => {
      const { loadInputs } =
        await import("./cloud-view-resource-lifecycle.support.mjs");
      const { api } = await loadInputs([], true);
      const f = fixture(engine),
        value = Object.create(api.View.prototype),
        other = new api.GraphicsContext();
      other.isDestroyed = () => false;
      other.log = () => {};
      Object.assign(value, {
        _scene: {},
        _graphicsContext: undefined,
        _featureResourcesReleased: false,
        _destroying: false,
        _changingGraphicsContext: false,
        _releasingFeatureResources: false,
        pickDepths: [],
      });
      let once = true;
      Object.defineProperty(value._scene, "context", {
        get() {
          if (once) {
            once = false;
            if (mode === "destroy") value.destroy();
            else value.graphicsContext = other;
          }
          return f.context;
        },
      });
      const attempt = begin(f, value),
        before = engine.bridgeState.frames.length,
        outcome = draw(f, attempt);
      try {
        assert.equal(outcome.kind, "prepared");
        assert.equal(
          engine.bridgeState.frames.length,
          before,
          mode + " must not call optional prepare",
        );
      } finally {
        finish(f, outcome);
        value.destroy();
      }
    },
  );
