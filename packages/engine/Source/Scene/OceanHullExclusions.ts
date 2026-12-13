import {
  BoundingSphere,
  Cartesian3,
  Ellipsoid,
  EncodedCartesian3,
  Matrix4,
} from "@cesium/core";
import Transforms from "../Core/Transforms.js";
import OctreeNode from "./OctreeNode.js";

export const MAX_OCEAN_HULL_EXCLUSIONS = 8;
export const HULL_EXCLUSION_STRIDE_FLOATS = 16;

export interface OceanLeafSpatialNodeLike {
  readonly level: number;
  readonly west: number;
  readonly south: number;
  readonly east: number;
  readonly north: number;
  readonly anchorWC: Cartesian3;
  readonly cornerTides: { sw: number; se: number; nw: number; ne: number };
}

interface OceanOctreeLeafItem<T extends OceanLeafSpatialNodeLike> {
  boundingVolume: BoundingSphere;
  leaf: T;
}

const OCTREE_OCEAN_ROOT_HALF_EXTENT = 7200000.0;
const scratchQueryPt = new Cartesian3();
const scratchLeafCorner = new Cartesian3();

function computeLeafBoundingSphere(
  leaf: OceanLeafSpatialNodeLike,
  ellipsoid: Ellipsoid,
): BoundingSphere {
  const spanLon = Math.abs(leaf.east - leaf.west);
  const spanLat = Math.abs(leaf.north - leaf.south);
  const tides = leaf.cornerTides;
  const maxTideAbs = Math.max(
    Math.abs(tides.sw),
    Math.abs(tides.se),
    Math.abs(tides.nw),
    Math.abs(tides.ne),
    25.0,
  );
  if (spanLon >= Math.PI * 0.95 || spanLat >= Math.PI * 0.95) {
    return new BoundingSphere(
      Cartesian3.ZERO,
      ellipsoid.maximumRadius + maxTideAbs + 250.0,
    );
  }
  const midLat = 0.5 * (leaf.south + leaf.north);
  const cosLat = Math.max(Math.cos(midLat), 0.05);
  const halfDiagM =
    0.5 * ellipsoid.maximumRadius * Math.hypot(spanLon * cosLat, spanLat);
  const sagittaM = (halfDiagM * halfDiagM) / (2.0 * ellipsoid.minimumRadius);
  const radius = halfDiagM + sagittaM + maxTideAbs + 64.0;
  Cartesian3.clone(leaf.anchorWC, scratchLeafCorner);
  return new BoundingSphere(Cartesian3.clone(scratchLeafCorner), radius);
}

/**
 * Builds an ECEF `OctreeNode` spatial acceleration tree over active whole-Earth
 * CDLOD ocean leaves, accounting for ellipsoidal curvature, corner tides, and
 * wave displacement envelopes.
 */
export function buildOceanLeafOctree<T extends OceanLeafSpatialNodeLike>(
  leaves: readonly T[],
  ellipsoid: Ellipsoid = Ellipsoid.WGS84,
): OctreeNode {
  const root = new OctreeNode(
    Cartesian3.ZERO,
    OCTREE_OCEAN_ROOT_HALF_EXTENT,
    0,
    8,
    8,
  );
  for (let i = 0; i < leaves.length; i++) {
    const leaf = leaves[i]!;
    root.insert({
      boundingVolume: computeLeafBoundingSphere(leaf, ellipsoid),
      leaf,
    } as OceanOctreeLeafItem<T>);
  }
  return root;
}

/**
 * Queries the finest active whole-Earth ocean leaf containing `(lonRad, latRad)`
 * via the ECEF `OctreeNode` hierarchy across poles and the ±180° antimeridian.
 */
export function queryOceanLeafAtCartographic<
  T extends OceanLeafSpatialNodeLike,
>(
  root: OctreeNode,
  lonRad: number,
  latRad: number,
  heightMeters = 0.0,
  ellipsoid: Ellipsoid = Ellipsoid.WGS84,
): T | undefined {
  const twoPi = Math.PI * 2.0;
  const wrappedLon =
    lonRad >= -Math.PI && lonRad <= Math.PI
      ? lonRad
      : ((((lonRad + Math.PI) % twoPi) + twoPi) % twoPi) - Math.PI;
  const clampedLat = Math.max(-Math.PI * 0.5, Math.min(Math.PI * 0.5, latRad));
  Cartesian3.fromRadians(
    wrappedLon,
    clampedLat,
    heightMeters,
    ellipsoid,
    scratchQueryPt,
  );

  let bestLeaf: T | undefined;
  let bestLevel = -1;
  let node: OctreeNode | null = root;
  while (node !== null) {
    const half = node.halfExtent;
    const c = node.center;
    if (
      Math.abs(scratchQueryPt.x - c.x) > half ||
      Math.abs(scratchQueryPt.y - c.y) > half ||
      Math.abs(scratchQueryPt.z - c.z) > half
    ) {
      break;
    }
    const cmds = node.commands as OceanOctreeLeafItem<T>[];
    for (let i = 0; i < cmds.length; i++) {
      const lf = cmds[i]!.leaf;
      if (
        clampedLat >= lf.south - 1.0e-9 &&
        clampedLat <= lf.north + 1.0e-9 &&
        wrappedLon >= lf.west - 1.0e-9 &&
        wrappedLon <= lf.east + 1.0e-9 &&
        lf.level > bestLevel
      ) {
        bestLevel = lf.level;
        bestLeaf = lf;
      }
    }
    if (node.isLeaf || !node.children) {
      break;
    }
    const octant =
      (scratchQueryPt.x >= c.x ? 1 : 0) |
      (scratchQueryPt.y >= c.y ? 2 : 0) |
      (scratchQueryPt.z >= c.z ? 4 : 0);
    node = node.children[octant];
  }
  return bestLeaf;
}

/**
 * Queries all active whole-Earth ocean leaves intersecting an ECEF sphere.
 */
export function queryOceanLeavesInSphere<T extends OceanLeafSpatialNodeLike>(
  root: OctreeNode,
  centerWC: Cartesian3,
  radiusMeters: number,
): T[] {
  const rSafe = Math.max(0.0, radiusMeters);
  const hits: T[] = [];
  const stack: OctreeNode[] = [root];
  while (stack.length > 0) {
    const node = stack.pop()!;
    const maxNodeDist = node.boundingSphere.radius + rSafe;
    if (
      Cartesian3.distanceSquared(node.boundingSphere.center, centerWC) >
      maxNodeDist * maxNodeDist
    ) {
      continue;
    }
    const cmds = node.commands as OceanOctreeLeafItem<T>[];
    for (let i = 0; i < cmds.length; i++) {
      const item = cmds[i]!;
      const maxLeafDist = item.boundingVolume.radius + rSafe;
      if (
        Cartesian3.distanceSquared(item.boundingVolume.center, centerWC) <=
        maxLeafDist * maxLeafDist
      ) {
        hits.push(item.leaf);
      }
    }
    if (!node.isLeaf && node.children) {
      for (let c = 0; c < 8; c++) {
        const child = node.children[c];
        if (child && child.totalCommandCount > 0) {
          stack.push(child);
        }
      }
    }
  }
  return hits;
}

export interface OceanHullExclusionInput {
  id?: string;
  centerWC?: Cartesian3;
  longitudeRadians?: number;
  latitudeRadians?: number;
  heightMeters?: number;
  headingRadians?: number;
  axisForward?: Cartesian3;
  axisStarboard?: Cartesian3;
  axisUp?: Cartesian3;
  halfLengthMeters: number;
  halfBeamMeters: number;
  draftMeters?: number;
  featherMeters?: number;
}

const scratchHullCenter = new Cartesian3();
const scratchHullEnu = new Matrix4();
const scratchHullFwd = new Cartesian3();
const scratchHullStbd = new Cartesian3();
const scratchHullUp = new Cartesian3();
const scratchHullEnc = { high: new Cartesian3(), low: new Cartesian3() };

/**
 * Packs up to `MAX_OCEAN_HULL_EXCLUSIONS` (`8`) ship waterplane OBB wave
 * exclusion zones (`16` floats / `64` bytes per hull).
 */
export function packOceanHullExclusionsImpl(
  hulls: ReadonlyArray<OceanHullExclusionInput> | undefined,
  ellipsoid: Ellipsoid = Ellipsoid.WGS84,
  outFloats: Float32Array = new Float32Array(
    MAX_OCEAN_HULL_EXCLUSIONS * HULL_EXCLUSION_STRIDE_FLOATS,
  ),
): number {
  outFloats.fill(0.0);
  if (!Array.isArray(hulls) || hulls.length === 0) {
    return 0;
  }
  let packed = 0;
  for (let i = 0; i < hulls.length && packed < MAX_OCEAN_HULL_EXCLUSIONS; i++) {
    const h = hulls[i];
    if (!h || !(h.halfLengthMeters > 0.0) || !(h.halfBeamMeters > 0.0)) {
      continue;
    }
    if (h.centerWC && Number.isFinite(h.centerWC.x)) {
      Cartesian3.clone(h.centerWC, scratchHullCenter);
    } else if (
      typeof h.longitudeRadians === "number" &&
      typeof h.latitudeRadians === "number" &&
      Number.isFinite(h.longitudeRadians) &&
      Number.isFinite(h.latitudeRadians)
    ) {
      Cartesian3.fromRadians(
        h.longitudeRadians,
        h.latitudeRadians,
        h.heightMeters ?? 0.0,
        ellipsoid,
        scratchHullCenter,
      );
    } else {
      continue;
    }

    const enu = Transforms.eastNorthUpToFixedFrame(
      scratchHullCenter,
      ellipsoid,
      scratchHullEnu,
    );
    if (h.axisUp && Cartesian3.magnitudeSquared(h.axisUp) > 1.0e-8) {
      Cartesian3.normalize(h.axisUp, scratchHullUp);
    } else {
      Cartesian3.normalize(
        Cartesian3.fromElements(enu[8], enu[9], enu[10], scratchHullUp),
        scratchHullUp,
      );
    }

    if (h.axisForward && Cartesian3.magnitudeSquared(h.axisForward) > 1.0e-8) {
      Cartesian3.normalize(h.axisForward, scratchHullFwd);
    } else {
      const heading = h.headingRadians ?? 0.0;
      const sinH = Math.sin(heading);
      const cosH = Math.cos(heading);
      Cartesian3.normalize(
        Cartesian3.fromElements(
          enu[0] * sinH + enu[4] * cosH,
          enu[1] * sinH + enu[5] * cosH,
          enu[2] * sinH + enu[6] * cosH,
          scratchHullFwd,
        ),
        scratchHullFwd,
      );
    }

    const fwdDotUp = Cartesian3.dot(scratchHullFwd, scratchHullUp);
    scratchHullFwd.x -= scratchHullUp.x * fwdDotUp;
    scratchHullFwd.y -= scratchHullUp.y * fwdDotUp;
    scratchHullFwd.z -= scratchHullUp.z * fwdDotUp;
    if (Cartesian3.magnitudeSquared(scratchHullFwd) <= 1.0e-8) {
      if (
        h.axisStarboard &&
        Cartesian3.magnitudeSquared(h.axisStarboard) > 1.0e-8
      ) {
        Cartesian3.normalize(h.axisStarboard, scratchHullStbd);
        Cartesian3.normalize(
          Cartesian3.cross(scratchHullUp, scratchHullStbd, scratchHullFwd),
          scratchHullFwd,
        );
      } else {
        Cartesian3.fromElements(1.0, 0.0, 0.0, scratchHullFwd);
      }
    } else {
      Cartesian3.normalize(scratchHullFwd, scratchHullFwd);
    }
    Cartesian3.normalize(
      Cartesian3.cross(scratchHullFwd, scratchHullUp, scratchHullStbd),
      scratchHullStbd,
    );

    EncodedCartesian3.fromCartesian(scratchHullCenter, scratchHullEnc);
    const base = packed * HULL_EXCLUSION_STRIDE_FLOATS;
    const put3 = (o: number, v: Cartesian3, w: number): void => {
      outFloats[o] = v.x;
      outFloats[o + 1] = v.y;
      outFloats[o + 2] = v.z;
      outFloats[o + 3] = w;
    };
    put3(base, scratchHullEnc.high, Math.max(0.25, h.featherMeters ?? 2.0));
    put3(base + 4, scratchHullEnc.low, h.halfLengthMeters);
    put3(base + 8, scratchHullFwd, h.halfBeamMeters);
    put3(base + 12, scratchHullStbd, Math.max(0.5, h.draftMeters ?? 6.0));
    packed++;
  }
  return packed;
}

export function computeCdlodMorphFactor(
  vertexDistanceMeters: number,
  morphStartMeters: number,
  morphEndMeters: number,
): number {
  const denom = Math.max(morphEndMeters - morphStartMeters, 1.0e-5);
  const t = (vertexDistanceMeters - morphStartMeters) / denom;
  return Math.max(0.0, Math.min(1.0, t));
}

export function morphCdlodGridUv(
  u: number,
  v: number,
  morphFactor: number,
  quadsPerSide = 64,
): { u: number; v: number } {
  const q = Math.max(2, quadsPerSide | 0);
  const gx = Math.round(u * q);
  const gy = Math.round(v * q);
  const oddX = gx & 1;
  const oddY = gy & 1;
  const m = Math.max(0.0, Math.min(1.0, morphFactor));
  return {
    u: (gx - m * oddX) / q,
    v: (gy - m * oddY) / q,
  };
}

export function createCdlodUnitGrid(quadsPerSide = 64): {
  vertices: Float32Array;
  indices: Uint32Array;
  quadsPerSide: number;
} {
  const q = Math.max(2, quadsPerSide | 0);
  const sideVerts = q + 1;
  const vertices = new Float32Array(sideVerts * sideVerts * 2);
  let vi = 0;
  for (let j = 0; j < sideVerts; j++) {
    const v = j / q;
    for (let i = 0; i < sideVerts; i++) {
      vertices[vi++] = i / q;
      vertices[vi++] = v;
    }
  }
  const indices = new Uint32Array(q * q * 6);
  let ii = 0;
  for (let j = 0; j < q; j++) {
    for (let i = 0; i < q; i++) {
      const a = j * sideVerts + i;
      const b = a + 1;
      const c = a + sideVerts;
      const d = c + 1;
      indices[ii++] = a;
      indices[ii++] = c;
      indices[ii++] = b;
      indices[ii++] = b;
      indices[ii++] = c;
      indices[ii++] = d;
    }
  }
  return { vertices, indices, quadsPerSide: q };
}

export default packOceanHullExclusionsImpl;
