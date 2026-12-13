import { Cartesian3, defined } from "@cesium/core";

// Direct frame updates may carry fresh wrappers for the same context ID.
function oceanAnchorHistory(primitive, view) {
  return typeof view === "string"
    ? (primitive._contextAnchors ??= new Map())
    : (primitive._viewAnchors ??= new WeakMap());
}

// A shared primitive transports a separate tangent basis and spectral phase along
// each view's path. Keeping only its anchor state active lets a released view
// and its scene be collected while another scene still owns the primitive.
export function selectOceanAnchorView(primitive, view) {
  const views = oceanAnchorHistory(primitive, view);
  let next = views.get(view);
  if (!defined(next)) {
    next = {};
    views.set(view, next);
  }
  const previous = primitive._activeAnchorState;
  if (previous === next) {
    return;
  }
  if (defined(previous)) {
    previous.anchor = primitive._a0;
    previous.east = primitive._a0East;
    previous.north = primitive._a0North;
    previous.up = primitive._a0Up;
    previous.phases = primitive._cascadePhaseOffsets;
    previous.phaseX = primitive._phaseOffsetX;
    previous.phaseY = primitive._phaseOffsetY;
    primitive._a0 = next.anchor;
    primitive._a0East = next.east ?? new Cartesian3();
    primitive._a0North = next.north ?? new Cartesian3();
    primitive._a0Up = next.up ?? new Cartesian3();
    primitive._cascadePhaseOffsets = next.phases ?? new Float64Array(4);
    primitive._phaseOffsetX = next.phaseX ?? 0.0;
    primitive._phaseOffsetY = next.phaseY ?? 0.0;
  }
  primitive._activeAnchorState = next;
}
