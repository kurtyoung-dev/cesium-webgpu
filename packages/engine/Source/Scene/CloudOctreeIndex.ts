import {
  BoundingSphere,
  Cartesian3,
  CullingVolume,
  defined,
  Intersect,
} from "@cesium/core";
import OctreeNode from "./OctreeNode.js";

export const CLOUD_OCTREE_MIN_COUNT = 64;
const CLOUD_OCTREE_ROOT_HALF_EXTENT = 7200000.0;
const CLOUD_OCTREE_MAX_DEPTH = 8;
const CLOUD_OCTREE_MAX_PER_NODE = 32;

export interface CloudLikeItem {
  show?: boolean;
  position?: Cartesian3;
  scale?: { x: number; y: number };
  maximumSize?: Cartesian3;
  brightness?: number;
  slice?: number;
  color?: { red: number; green: number; blue: number; alpha: number };
  _index?: number;
  _prevPosHigh?: Cartesian3;
  _prevPosLow?: Cartesian3;
}

interface CloudOctreeEntry {
  boundingVolume: BoundingSphere;
  cloudIndex: number;
  cloud: CloudLikeItem;
}

const scratchMin = new Cartesian3();
const scratchMax = new Cartesian3();

function computeCloudRadius(cloud: CloudLikeItem): number {
  const sx = Math.abs(cloud.scale?.x ?? 20.0);
  const sy = Math.abs(cloud.scale?.y ?? 12.0);
  const ms = cloud.maximumSize;
  const maxAxis = ms
    ? Math.max(Math.abs(ms.x), Math.abs(ms.y), Math.abs(ms.z))
    : 0.0;
  return Math.max(0.5 * Math.hypot(sx, sy), 0.5 * maxAxis, 1.0);
}

/**
 * ECEF `f64` `OctreeNode`-backed spatial index and hierarchical frustum/horizon
 * culler for global `CloudCollection` (`CumulusCloud`) populations.
 */
export class CloudOctreeIndex {
  private _root: OctreeNode | null = null;
  private _boundingSphere: BoundingSphere | undefined = undefined;
  private _builtRevision = -1;
  private _revision = 0;
  private _indexedCount = 0;
  private _visibleIndices: number[] = [];

  get boundingSphere(): BoundingSphere | undefined {
    return this._boundingSphere;
  }

  get revision(): number {
    return this._revision;
  }

  get isOctreeActive(): boolean {
    return this._root !== null && this._indexedCount >= CLOUD_OCTREE_MIN_COUNT;
  }

  markDirty(): void {
    this._revision++;
  }

  sync(clouds: readonly (CloudLikeItem | undefined)[], dirty: boolean): void {
    if (dirty || clouds.length !== this._indexedCount) {
      this._revision++;
    }
    if (this._builtRevision === this._revision) {
      return;
    }

    this._indexedCount = clouds.length;
    this._builtRevision = this._revision;

    let hasAny = false;
    scratchMin.x = Infinity;
    scratchMin.y = Infinity;
    scratchMin.z = Infinity;
    scratchMax.x = -Infinity;
    scratchMax.y = -Infinity;
    scratchMax.z = -Infinity;

    const useTree = clouds.length >= CLOUD_OCTREE_MIN_COUNT;
    const root = useTree
      ? new OctreeNode(
          Cartesian3.ZERO,
          CLOUD_OCTREE_ROOT_HALF_EXTENT,
          0,
          CLOUD_OCTREE_MAX_DEPTH,
          CLOUD_OCTREE_MAX_PER_NODE,
        )
      : null;

    for (let i = 0; i < clouds.length; i++) {
      const cloud = clouds[i];
      if (!defined(cloud) || cloud.show === false || !defined(cloud.position)) {
        continue;
      }
      const pos = cloud.position;
      if (
        !Number.isFinite(pos.x) ||
        !Number.isFinite(pos.y) ||
        !Number.isFinite(pos.z)
      ) {
        continue;
      }
      const r = computeCloudRadius(cloud);
      hasAny = true;
      scratchMin.x = Math.min(scratchMin.x, pos.x - r);
      scratchMin.y = Math.min(scratchMin.y, pos.y - r);
      scratchMin.z = Math.min(scratchMin.z, pos.z - r);
      scratchMax.x = Math.max(scratchMax.x, pos.x + r);
      scratchMax.y = Math.max(scratchMax.y, pos.y + r);
      scratchMax.z = Math.max(scratchMax.z, pos.z + r);

      if (root !== null) {
        root.insert({
          boundingVolume: new BoundingSphere(Cartesian3.clone(pos), r),
          cloudIndex: i,
          cloud,
        } as CloudOctreeEntry);
      }
    }

    this._root = root;
    if (!hasAny) {
      this._boundingSphere = undefined;
    } else {
      const cx = 0.5 * (scratchMin.x + scratchMax.x);
      const cy = 0.5 * (scratchMin.y + scratchMax.y);
      const cz = 0.5 * (scratchMin.z + scratchMax.z);
      const radius = Math.hypot(
        scratchMax.x - cx,
        scratchMax.y - cy,
        scratchMax.z - cz,
      );
      if (!this._boundingSphere) {
        this._boundingSphere = new BoundingSphere(
          new Cartesian3(cx, cy, cz),
          radius,
        );
      } else {
        this._boundingSphere.center.x = cx;
        this._boundingSphere.center.y = cy;
        this._boundingSphere.center.z = cz;
        this._boundingSphere.radius = radius;
      }
    }
  }

  /**
   * Collects sorted original cloud indices visible in `cullingVolume` and not
   * occluded behind the planet horizon (`occluder`).
   */
  collectVisibleIndices(
    clouds: readonly (CloudLikeItem | undefined)[],
    cullingVolume?: CullingVolume,
    occluder?: { isBoundingSphereVisible?: (bs: BoundingSphere) => boolean },
  ): readonly number[] {
    const out = this._visibleIndices;
    out.length = 0;
    if (this._root === null || !defined(cullingVolume)) {
      for (let i = 0; i < clouds.length; i++) {
        const c = clouds[i];
        if (defined(c) && c.show !== false) {
          out.push(i);
        }
      }
      return out;
    }

    const visibleEntries: CloudOctreeEntry[] = [];
    this._root.collectVisible(cullingVolume, occluder, 0x3f, visibleEntries);
    for (let i = 0; i < visibleEntries.length; i++) {
      const entry = visibleEntries[i]!;
      if (
        cullingVolume.computeVisibility(entry.boundingVolume) ===
        Intersect.OUTSIDE
      ) {
        continue;
      }
      if (
        occluder &&
        typeof occluder.isBoundingSphereVisible === "function" &&
        !occluder.isBoundingSphereVisible(entry.boundingVolume)
      ) {
        continue;
      }
      out.push(entry.cloudIndex);
    }
    out.sort((a, b) => a - b);
    return out;
  }

  destroy(): void {
    if (this._root) {
      this._root.clear();
      this._root = null;
    }
    this._boundingSphere = undefined;
    this._visibleIndices.length = 0;
  }
}

export default CloudOctreeIndex;
