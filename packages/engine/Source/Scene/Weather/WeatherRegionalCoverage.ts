import {
  type RegionalCoverageEncoding,
  regionalCoveragePlanes,
  regionalCoverageStride,
  validRegionalCoverageMass,
} from "./WeatherRegionalCoverageEncoding.js";
import { WeatherRegionalPageCache } from "./WeatherRegionalPageCache.js";
import { isWeatherSampleObserved } from "./WeatherFieldGrid.js";
import type { WeatherBounds, WeatherField } from "./WeatherTypes.js";

/** Screen footprint of a visible cloud-shell intersection, in radians and metres. */
export interface RegionalCoverageDemand {
  longitude: number;
  latitude: number;
  metersPerPixel: number;
}

export interface RegionalCoverageViewDemand {
  readonly samples: readonly RegionalCoverageDemand[];
}

export type RegionalCoverageRequest =
  RegionalCoverageDemand | RegionalCoverageViewDemand;

/** A north-first, cell-registered geographic coverage plane at one valid UTC. */
export interface RegionalCoverageDescriptor {
  readonly id: string;
  readonly source: string;
  readonly timeMs: number;
  readonly layer: "coverage";
  /** Omit for observed RG8. An inferred RGBA8 page must declare its encoding. */
  readonly encoding?: RegionalCoverageEncoding;
  /** Immutable identity of all four planes when a total-and-populations page is declared. */
  readonly populationRevision?: string;
  readonly bounds: Readonly<WeatherBounds>;
  readonly width: number;
  readonly height: number;
}

export interface RegionalCoverageTile extends RegionalCoverageDescriptor {
  /**
   * Read-only, north-first source bytes. R/G are observed cloud mass and area.
   * For observed-inferred-rgba8, B/A are inferred cloud mass and area within
   * the unobserved portion. Each mass is premultiplied by its area. The two
   * area bytes sum to at most 255. The remaining area uses the parent.
   *
   * A declared layered page contains four contiguous RGBA planes with the same bounds and UTC.
   */
  readonly bytes: Uint8Array;
}

export interface RegionalCoverageSource {
  /** Supplies dated total/low/middle/high pages for independent layer rendering. */
  readonly populationCoverage?: true;
  /** Synchronous local index lookup. Never initiates a transfer. */
  describe(
    timeMs: number,
    longitude: number,
    latitude: number,
  ): RegionalCoverageDescriptor | undefined;
  /** Optional synchronous index lookup for locally resolved points on the visible cloud shell. */
  describeView?(
    timeMs: number,
    samples: readonly RegionalCoverageDemand[],
  ): RegionalCoverageDescriptor | undefined;
  /** Fetch only the selected descriptor. The signal belongs to this demand. */
  fetch(
    descriptor: RegionalCoverageDescriptor,
    signal: AbortSignal,
  ): Promise<WeatherField | RegionalCoverageTile>;
}

interface Parent {
  width: number;
  height: number;
  timeMs: number | undefined;
  fieldSource?: string;
}

const earthRadius = 6378137;
const maxCells = 4 * 1024 * 1024;

function sameBounds(
  a: Readonly<WeatherBounds>,
  b: Readonly<WeatherBounds>,
): boolean {
  return (
    a.west === b.west &&
    a.east === b.east &&
    a.north === b.north &&
    a.south === b.south
  );
}

function sameTile(
  a: RegionalCoverageDescriptor,
  b: RegionalCoverageDescriptor,
): boolean {
  return (
    a.id === b.id &&
    (regionalCoveragePlanes(a.encoding) !== 4 ||
      a.populationRevision === b.populationRevision) &&
    a.source === b.source &&
    a.timeMs === b.timeMs &&
    a.layer === b.layer &&
    regionalCoverageStride(a.encoding) === regionalCoverageStride(b.encoding) &&
    regionalCoveragePlanes(a.encoding) === regionalCoveragePlanes(b.encoding) &&
    a.width === b.width &&
    a.height === b.height &&
    sameBounds(a.bounds, b.bounds)
  );
}

function eligible(
  d: RegionalCoverageDescriptor,
  p: Parent,
  v: RegionalCoverageDemand,
  allowWrapped: boolean,
): boolean {
  const b = d.bounds;
  if (
    !d.id ||
    d.source !== p.fieldSource ||
    d.timeMs !== p.timeMs ||
    d.layer !== "coverage" ||
    regionalCoverageStride(d.encoding) === 0 ||
    (regionalCoveragePlanes(d.encoding) === 4 &&
      (typeof d.populationRevision !== "string" ||
        !d.populationRevision.trim())) ||
    !Number.isSafeInteger(d.width) ||
    !Number.isSafeInteger(d.height) ||
    d.width < 1 ||
    d.height < 1 ||
    d.width * d.height > maxCells ||
    !b ||
    !(
      b.west >= -Math.PI &&
      b.west <= Math.PI &&
      b.east >= -Math.PI &&
      b.east <= Math.PI &&
      (b.west < b.east ||
        (allowWrapped && b.west > b.east && b.west - b.east < 2 * Math.PI)) &&
      b.south >= -Math.PI / 2 &&
      b.north <= Math.PI / 2 &&
      b.south < b.north &&
      (b.west < b.east
        ? (v.longitude >= b.west && v.longitude <= b.east) ||
          (v.longitude === Math.PI && b.west === -Math.PI) ||
          (v.longitude === -Math.PI && b.east === Math.PI)
        : v.longitude >= b.west || v.longitude <= b.east) &&
      v.latitude >= b.south &&
      v.latitude <= b.north
    )
  ) {
    return false;
  }
  const metersPerLongitudeRadian = earthRadius * Math.cos(v.latitude);
  const parentX = (2 * Math.PI * metersPerLongitudeRadian) / p.width;
  const parentY = (Math.PI * earthRadius) / p.height;
  const span =
    b.east >= b.west ? b.east - b.west : b.east - b.west + 2 * Math.PI;
  const childX = (span * metersPerLongitudeRadian) / d.width;
  const childY = ((b.north - b.south) * earthRadius) / d.height;
  const threshold = 2 * v.metersPerPixel;
  return (
    childX <= parentX &&
    childY <= parentY &&
    ((childX < parentX && parentX > threshold) ||
      (childY < parentY && parentY > threshold))
  );
}

function unpack(
  descriptor: RegionalCoverageDescriptor,
  value: WeatherField | RegionalCoverageTile,
): Uint8Array | undefined {
  const cells = descriptor.width * descriptor.height;
  const stride = regionalCoverageStride(descriptor.encoding);
  if ("bytes" in value) {
    if (
      !sameTile(descriptor, value) ||
      !(value.bytes instanceof Uint8Array) ||
      !stride ||
      value.bytes.length !==
        stride * cells * regionalCoveragePlanes(descriptor.encoding)
    ) {
      return;
    }
    const bytes = new Uint8Array(value.bytes);
    return validRegionalCoverageMass(bytes, stride) ? bytes : undefined;
  }
  if (
    stride !== 2 ||
    value.source !== descriptor.source ||
    Date.parse(value.validTime ?? "") !== descriptor.timeMs ||
    value.registration !== "cell" ||
    value.gridWidth !== descriptor.width ||
    value.gridHeight !== descriptor.height ||
    !sameBounds(value.bounds, descriptor.bounds) ||
    !(value.coverage instanceof Float32Array) ||
    value.coverage.length !== cells
  ) {
    return;
  }
  const bytes = new Uint8Array(2 * cells);
  for (let i = 0; i < cells; i++) {
    const n = value.coverage[i];
    if (!isWeatherSampleObserved(n, value.noDataValue)) {
      continue;
    }
    if (n < 0 || n > 1) {
      return;
    }
    bytes[2 * i] = Math.round(n * 255);
    bytes[2 * i + 1] = 255;
  }
  return bytes;
}

function lookup(
  owner: RegionalCoverageSource,
  timeMs: number,
  samples: readonly RegionalCoverageDemand[],
  view: boolean,
): RegionalCoverageDescriptor | undefined {
  try {
    if (view) {
      return owner.describeView?.(timeMs, samples);
    }
    const point = samples[0];
    return owner.describe(timeMs, point.longitude, point.latitude);
  } catch {
    return undefined;
  }
}

function containsBounds(
  outer: Readonly<WeatherBounds>,
  inner: Readonly<WeatherBounds>,
): boolean {
  if (inner.south < outer.south || inner.north > outer.north) {
    return false;
  }
  const turn = 2 * Math.PI;
  const width = (b: Readonly<WeatherBounds>) =>
    b.east >= b.west ? b.east - b.west : b.east - b.west + turn;
  const outerWidth = width(outer);
  const west = inner.west - outer.west;
  const offset = west < 0 ? west + turn : west === turn ? 0 : west;
  return outerWidth === turn || offset + width(inner) <= outerWidth + 1e-14;
}

function rememberSamples(
  samples: readonly RegionalCoverageDemand[],
  previous: readonly RegionalCoverageDemand[],
): readonly RegionalCoverageDemand[] {
  if (
    previous.length === samples.length &&
    previous.every((old, i) => {
      const sample = samples[i];
      return (
        old.longitude === sample.longitude &&
        old.latitude === sample.latitude &&
        old.metersPerPixel === sample.metersPerPixel
      );
    })
  ) {
    return previous;
  }
  return samples.map((sample) => ({ ...sample }));
}

interface CoverageView {
  pending: object;
  displayed?: {
    subscription: object;
    tile: RegionalCoverageTile;
    samples: readonly RegionalCoverageDemand[];
    view: boolean;
  };
}

/** Selects a coverage page per view and shares identical pages across the provider. */
export class RegionalCoverageResidency extends WeatherRegionalPageCache<
  RegionalCoverageDescriptor,
  RegionalCoverageTile
> {
  private publication?: Parent;
  private owner?: RegionalCoverageSource;
  private readonly coverageViews = new Map<object, CoverageView>();

  override clear(): void {
    super.clear();
    this.coverageViews.clear();
    this.publication = undefined;
    this.owner = undefined;
  }

  override release(consumer: object): void {
    const state = this.coverageViews.get(consumer);
    if (!state) {
      return;
    }
    super.release(state.pending);
    if (state.displayed) {
      super.release(state.displayed.subscription);
    }
    this.coverageViews.delete(consumer);
    if (this.coverageViews.size === 0) {
      this.publication = undefined;
      this.owner = undefined;
    }
  }

  select(
    owner: RegionalCoverageSource,
    parent: Parent,
    demand: RegionalCoverageRequest,
    onReady: () => void,
    consumer: object = this,
  ): RegionalCoverageTile | null {
    if (
      this.publication &&
      (owner !== this.owner || parent !== this.publication)
    ) {
      this.clear();
    }
    const timeMs = parent.timeMs;
    if (timeMs === undefined || !parent.fieldSource) {
      this.release(consumer);
      return null;
    }
    // The renderer supplies both the visible hits and the legacy center.
    // Only a source with a view index can use the hit list. A view-only
    // request has no fallback point and must never guess one.
    const view =
      "samples" in demand && typeof owner.describeView === "function";
    const candidates = view
      ? demand.samples
      : "longitude" in demand
        ? [demand]
        : [];
    if (candidates.length > 49) {
      this.release(consumer);
      return null;
    }
    const samples = candidates.filter((v) => {
      if (
        !Number.isFinite(v.longitude) ||
        !Number.isFinite(v.latitude) ||
        !Number.isFinite(v.metersPerPixel) ||
        v.metersPerPixel <= 0
      ) {
        return false;
      }
      if (!view) {
        return true;
      }
      const parentX =
        (2 * Math.PI * earthRadius * Math.cos(v.latitude)) / parent.width;
      const parentY = (Math.PI * earthRadius) / parent.height;
      return (
        Math.abs(v.longitude) <= Math.PI &&
        Math.abs(v.latitude) <= Math.PI / 2 &&
        Math.max(parentX, parentY) > 2 * v.metersPerPixel
      );
    });
    const descriptorInView = samples.length
      ? lookup(owner, timeMs, samples, view)
      : undefined;
    if (
      !descriptorInView ||
      !samples.some((v) => eligible(descriptorInView, parent, v, view))
    ) {
      this.release(consumer);
      return null;
    }
    this.owner = owner;
    this.publication = parent;
    let state = this.coverageViews.get(consumer);
    if (!state) {
      state = { pending: {} };
      this.coverageViews.set(consumer, state);
    }
    const shown = state.displayed;
    if (shown && sameTile(shown.tile, descriptorInView)) {
      shown.samples = rememberSamples(samples, shown.samples);
      shown.view = view;
      super.release(state.pending);
      return shown.tile;
    }
    const next = this.selectPage(
      state.pending,
      owner,
      descriptorInView,
      sameTile,
      async (descriptor, signal) => {
        const data = await owner.fetch(descriptor, signal);
        const bytes = !signal.aborted && unpack(descriptor, data);
        return bytes ? Object.freeze({ ...descriptor, bytes }) : null;
      },
      onReady,
    );
    if (next) {
      if (shown) {
        super.release(shown.subscription);
      }
      state.displayed = {
        subscription: state.pending,
        tile: next,
        samples: samples.map((sample) => ({ ...sample })),
        view,
      };
      state.pending = shown?.subscription ?? {};
      return next;
    }
    if (shown) {
      const tile = shown.tile;
      const sharedFootprint =
        (containsBounds(tile.bounds, descriptorInView.bounds) ||
          containsBounds(descriptorInView.bounds, tile.bounds)) &&
        samples.some(
          (sample) =>
            eligible(tile, parent, sample, view) &&
            eligible(descriptorInView, parent, sample, view),
        );
      // The source may withdraw a resident page before its replacement arrives.
      const donor =
        sharedFootprint && lookup(owner, timeMs, shown.samples, shown.view);
      if (donor && donor.bounds && sameTile(tile, donor)) {
        return tile;
      }
      super.release(shown.subscription);
      state.displayed = undefined;
    }
    return null;
  }
}
