import {
  validCloudMaterialFlow,
  type CloudMaterialFlowField,
} from "./CloudMaterialFlow.js";

type Triple = readonly [number, number, number];
export interface CloudSpatialPageState {
  readonly wind: Triple;
  readonly age: number;
  readonly previousAge: number;
  readonly weight: number;
  readonly speed: number;
  readonly previousSpeed: number;
}
export interface CloudSpatialWeatherEnclosure {
  readonly angularError: number;
  readonly uvError: readonly [number, number];
}
export interface CloudSpatialPageSource {
  readonly weather: Uint8Array | null;
  readonly previousWeather: Uint8Array | null;
  readonly width: number;
  readonly height: number;
  readonly bounds: readonly number[];
  readonly weatherEnabled: boolean;
  readonly geographic: boolean;
  readonly domain?: readonly number[];
  readonly weatherEnclosure?: CloudSpatialWeatherEnclosure;
  readonly verticalEnabled?: boolean;
  readonly vertical?: Uint8Array | null;
  readonly previousVertical?: Uint8Array | null;
  readonly populations?: Uint8Array;
  readonly previousPopulations?: Uint8Array;
  readonly materialKeys?: readonly unknown[];
  // Include publication, recipe, material and noise identities not represented by the sampled arrays.
  readonly sourceKeys?: readonly unknown[];
  readonly flow?: CloudMaterialFlowField;
  readonly previousFlow?: CloudMaterialFlowField;
}
export interface CloudSpatialPageRect {
  x: number;
  y: number;
  width: number;
  height: number;
}
export interface CloudSpatialPageCopy extends CloudSpatialPageRect {
  sourceX: number;
  sourceY: number;
}
interface AngularRegion {
  west: number;
  east: number;
  south: number;
  north: number;
  allLongitudes: boolean;
}
const pi = Math.PI,
  turn = 2 * pi,
  roundoff = 1e-4;
function equal(a: ArrayLike<unknown>, b: ArrayLike<unknown>): boolean {
  if (a.length !== b.length) {
    return false;
  }
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) {
      return false;
    }
  }
  return true;
}
const globalDomain = [0, 0, 1, 1];
function validDomain(domain: readonly number[]): boolean {
  return (
    domain.length === 4 &&
    domain.every(Number.isFinite) &&
    domain[0] >= 0 &&
    domain[0] < 1 &&
    domain[1] >= 0 &&
    domain[2] > 0 &&
    domain[2] <= 1 &&
    domain[3] > 0 &&
    domain[1] + domain[3] <= 1
  );
}
function validState(state: CloudSpatialPageState): boolean {
  return (
    state.wind.length === 3 &&
    state.wind.every(Number.isFinite) &&
    [
      state.age,
      state.previousAge,
      state.weight,
      state.speed,
      state.previousSpeed,
    ].every(Number.isFinite) &&
    state.weight >= 0 &&
    state.weight <= 1 &&
    state.speed >= 0 &&
    state.previousSpeed >= 0
  );
}
function validSource(source: CloudSpatialPageSource): boolean {
  if (
    source.previousPopulations !== undefined &&
    source.populations === undefined
  ) {
    return false;
  }
  const enclosure = source.weatherEnclosure;
  const keys = (values: readonly unknown[] | undefined) =>
    !!values &&
    values.length > 0 &&
    values.every(
      (value) =>
        value !== undefined &&
        value !== null &&
        (typeof value !== "number" || Number.isFinite(value)),
    );
  if (
    !validDomain(source.domain ?? globalDomain) ||
    !keys(source.sourceKeys) ||
    !keys(source.materialKeys) ||
    (enclosure &&
      (!Number.isFinite(enclosure.angularError) ||
        enclosure.angularError < 0 ||
        enclosure.uvError.length !== 2 ||
        !enclosure.uvError.every(
          (value) => Number.isFinite(value) && value >= 0,
        )))
  ) {
    return false;
  }
  if (
    source.weatherEnabled ||
    source.verticalEnabled ||
    source.populations !== undefined
  ) {
    if (
      !Number.isSafeInteger(source.width) ||
      !Number.isSafeInteger(source.height) ||
      source.width <= 0 ||
      source.height <= 0 ||
      !Number.isSafeInteger(source.width * source.height * 36) ||
      source.bounds.length !== 4 ||
      !source.bounds.every(Number.isFinite) ||
      Math.abs(source.bounds[2]) <= 1e-8 ||
      Math.abs(source.bounds[3]) <= 1e-8
    ) {
      return false;
    }
    const length = source.width * source.height * 4;
    const bytes = (array: Uint8Array | null | undefined, planes = 1) =>
      array instanceof Uint8Array && array.length === length * planes;
    if (
      (source.weatherEnabled &&
        (!bytes(source.weather) ||
          (source.previousWeather !== null &&
            !bytes(source.previousWeather)))) ||
      (source.verticalEnabled &&
        (!bytes(source.vertical) ||
          (source.previousVertical !== undefined &&
            !bytes(source.previousVertical)))) ||
      (source.populations !== undefined &&
        (!bytes(source.populations, 9) ||
          (source.previousPopulations !== undefined &&
            !bytes(source.previousPopulations, 9))))
    ) {
      return false;
    }
  }
  return (
    !source.geographic ||
    (validCloudMaterialFlow(source.flow) &&
      (source.previousFlow === undefined ||
        validCloudMaterialFlow(source.previousFlow)))
  );
}
function pageOffset(
  source: CloudSpatialPageSource,
  previous: CloudSpatialPageSource | undefined,
  width: number,
  height: number,
  pageSize: number,
): readonly [number, number] | null {
  if (!previous) {
    return null;
  }
  const a = source.domain ?? globalDomain,
    b = previous.domain ?? globalDomain;
  if (
    [a, b].some(
      (d) =>
        d.length !== 4 ||
        !d.every(Number.isFinite) ||
        d[0] < 0 ||
        d[0] >= 1 ||
        d[1] < 0 ||
        d[2] <= 0 ||
        d[2] > 1 ||
        d[3] <= 0 ||
        d[1] + d[3] > 1,
    ) ||
    a[2] !== b[2] ||
    a[3] !== b[3]
  ) {
    return null;
  }
  const longitude = a[0] - b[0],
    x = ((longitude - Math.round(longitude)) * width) / a[2];
  const y = ((a[1] - b[1]) * height) / a[3],
    dx = Math.round(x),
    dy = Math.round(y);
  if (
    Math.abs(x - dx) > 1e-6 ||
    Math.abs(y - dy) > 1e-6 ||
    dx % pageSize !== 0 ||
    dy % pageSize !== 0
  ) {
    return null;
  }
  return [dx, dy];
}
function region(
  page: CloudSpatialPageRect,
  width: number,
  height: number,
  radius = 0,
  domain: readonly number[] = globalDomain,
): AngularRegion {
  const south = Math.max(
    -pi / 2,
    (0.5 - domain[1] - (domain[3] * (page.y + page.height)) / height) * pi -
      radius -
      roundoff,
  );
  const north = Math.min(
    pi / 2,
    (0.5 - domain[1] - (domain[3] * page.y) / height) * pi + radius + roundoff,
  );
  const cosine = Math.cos(Math.max(Math.abs(south), Math.abs(north)));
  const extra =
    radius > 0 ? (cosine > 1e-6 ? Math.min(pi, radius / cosine) : pi) : 0;
  const west =
    (domain[0] + (domain[2] * page.x) / width - 0.5) * turn - extra - roundoff;
  const east =
    (domain[0] + (domain[2] * (page.x + page.width)) / width - 0.5) * turn +
    extra +
    roundoff;
  return {
    west,
    east,
    south,
    north,
    allLongitudes: east - west >= turn || extra >= pi,
  };
}
function rectangle(
  area: AngularRegion,
  width: number,
  height: number,
  bounds: readonly number[],
  poleRows: boolean,
  uvError: readonly number[] = [0, 0],
) {
  const u = [
    (area.west - bounds[0]) / bounds[2],
    (area.east - bounds[0]) / bounds[2],
  ];
  const v = [
    1 - (area.north - bounds[1]) / bounds[3],
    1 - (area.south - bounds[1]) / bounds[3],
  ];
  const xHalo = 2 + Math.ceil(uvError[0] * width),
    yHalo = 2 + Math.ceil(uvError[1] * height);
  const x0 = Math.floor(Math.min(...u) * width - 0.5) - xHalo,
    x1 = Math.ceil(Math.max(...u) * width - 0.5) + xHalo;
  const y0 = Math.floor(Math.min(...v) * height - 0.5) - yHalo,
    y1 = Math.ceil(Math.max(...v) * height - 0.5) + yHalo;
  return {
    x0,
    x1,
    y0: Math.max(0, Math.min(height - 1, y0)),
    y1: Math.max(0, Math.min(height - 1, y1)),
    all:
      area.allLongitudes ||
      x1 - x0 + 1 >= width ||
      (poleRows && (y0 < 0 || y1 >= height)),
  };
}
function weatherRectangles(
  area: AngularRegion,
  width: number,
  height: number,
  bounds: readonly number[],
  uvError: readonly number[] = [0, 0],
) {
  if (area.allLongitudes) {
    return [rectangle(area, width, height, bounds, false, uvError)];
  }
  const boxes = [];
  // Weather UVs apply their period after atan2 wraps physical longitude.
  for (
    let cycle = Math.floor((area.west + pi) / turn);
    cycle <= Math.floor((area.east + pi) / turn);
    cycle++
  ) {
    const west = Math.max(area.west, cycle * turn - pi) - cycle * turn;
    const east = Math.min(area.east, cycle * turn + pi) - cycle * turn;
    if (east >= west) {
      boxes.push(
        rectangle(
          { ...area, west, east },
          width,
          height,
          bounds,
          false,
          uvError,
        ),
      );
    }
  }
  return boxes;
}
export function cloudSpatialWeatherTapRectangles(
  width: number,
  height: number,
  bounds: readonly number[],
  domain: readonly number[],
  angularError = 0,
  uvError: readonly number[] = [0, 0],
) {
  if (
    !Number.isSafeInteger(width) ||
    !Number.isSafeInteger(height) ||
    width <= 0 ||
    height <= 0
  ) {
    throw new RangeError("Invalid weather grid dimensions.");
  }
  if (
    !validDomain(domain) ||
    bounds.length !== 4 ||
    !bounds.every(Number.isFinite) ||
    Math.abs(bounds[2]) <= 1e-8 ||
    Math.abs(bounds[3]) <= 1e-8 ||
    !Number.isFinite(angularError) ||
    angularError < 0 ||
    uvError.length !== 2 ||
    !uvError.every((value) => Number.isFinite(value) && value >= 0)
  ) {
    return [{ x0: 0, x1: width - 1, y0: 0, y1: height - 1, all: true }];
  }
  return weatherRectangles(
    region({ x: 0, y: 0, width: 1, height: 1 }, 1, 1, angularError, domain),
    width,
    height,
    bounds,
    uvError,
  );
}
function weatherEqual(
  a: Uint8Array | null,
  b: Uint8Array | null,
  source: CloudSpatialPageSource,
  area: AngularRegion,
  planes = 1,
): boolean {
  if (
    !a ||
    !b ||
    a.length !== source.width * source.height * 4 * planes ||
    b.length !== a.length
  ) {
    return false;
  }
  if (a === b) {
    return true;
  }
  for (const box of weatherRectangles(
    area,
    source.width,
    source.height,
    source.bounds,
    source.weatherEnclosure?.uvError,
  )) {
    const start = box.all ? 0 : box.x0,
      end = box.all ? source.width - 1 : box.x1;
    for (let y = box.y0; y <= box.y1; y++) {
      for (let x = start; x <= end; x++) {
        const index =
          (y * source.width +
            (((x % source.width) + source.width) % source.width)) *
          4;
        for (let plane = 0; plane < planes; plane++) {
          const offset = index + plane * source.width * source.height * 4;
          for (let c = 0; c < 4; c++) {
            if (a[offset + c] !== b[offset + c]) {
              return false;
            }
          }
        }
      }
    }
  }
  return true;
}
function flowEqual(
  a: CloudMaterialFlowField | undefined,
  b: CloudMaterialFlowField | undefined,
  page: CloudSpatialPageRect,
  width: number,
  height: number,
  age: number,
  speed: number,
  domain?: readonly number[],
): boolean {
  if (!validCloudMaterialFlow(a) || !validCloudMaterialFlow(b)) {
    return false;
  }
  if (
    a.epochTimeMs !== b.epochTimeMs ||
    a.timeMs !== b.timeMs ||
    !equal(a.fronts ?? [], b.fronts ?? [])
  ) {
    return false;
  }
  if (a === b) {
    return true;
  }
  if (
    !a ||
    !b ||
    a.width !== b.width ||
    a.height !== b.height ||
    a.velocity.length !== b.velocity.length ||
    !equal(a.altitudes ?? [], b.altitudes ?? [])
  ) {
    return false;
  }
  const radius = Math.min(pi, (Math.abs(age) * speed) / 6371008.8);
  const box = rectangle(
    region(page, width, height, radius, domain),
    a.width,
    a.height,
    [-pi, -pi / 2, turn, pi],
    true,
  );
  const start = box.all ? 0 : box.x0,
    end = box.all ? a.width - 1 : box.x1;
  const levels = a.altitudes?.length ?? 1,
    plane = a.width * a.height;
  for (let level = 0; level < levels; level++) {
    for (let y = box.y0; y <= box.y1; y++) {
      for (let x = start; x <= end; x++) {
        const index =
          (level * plane +
            y * a.width +
            (((x % a.width) + a.width) % a.width)) *
          4;
        for (let c = 0; c < 4; c++) {
          if (
            a.velocity[index + c] !== b.velocity[index + c] ||
            a.displacement[index + c] !== b.displacement[index + c]
          ) {
            return false;
          }
        }
      }
    }
  }
  return true;
}
export class CloudSpatialPagePlan {
  readonly dirty: CloudSpatialPageRect[] = [];
  readonly copies: CloudSpatialPageCopy[] = [];
  readonly states: CloudSpatialPageState[] = [];
  readonly width: number;
  readonly height: number;
  readonly pageSize: number;
  private index = 0;
  private readonly source: CloudSpatialPageSource;
  private readonly target: CloudSpatialPageState;
  private readonly previous?: CloudSpatialPageSource;
  private readonly previousStates?: readonly CloudSpatialPageState[];
  private readonly reusable: (state: CloudSpatialPageState) => boolean;
  private readonly compatible: boolean;
  private readonly offset: readonly [number, number] | null;

  constructor(
    width: number,
    height: number,
    pageSize: number,
    source: CloudSpatialPageSource,
    target: CloudSpatialPageState,
    previous?: CloudSpatialPageSource,
    previousStates?: readonly CloudSpatialPageState[],
    reusable: (state: CloudSpatialPageState) => boolean = (state) =>
      equal(state.wind, target.wind) &&
      state.age === target.age &&
      state.previousAge === target.previousAge &&
      state.weight === target.weight &&
      state.speed === target.speed &&
      state.previousSpeed === target.previousSpeed,
  ) {
    if (
      ![width, height, pageSize].every(
        (value) => Number.isSafeInteger(value) && value > 0,
      ) ||
      !Number.isSafeInteger(width * height) ||
      Math.ceil(width / pageSize) * Math.ceil(height / pageSize) > 1048576
    ) {
      throw new RangeError("Invalid spatial page dimensions.");
    }
    this.width = width;
    this.height = height;
    this.pageSize = pageSize;
    this.source = source;
    this.previous = previous;
    this.target = target;
    this.previousStates = previousStates;
    this.reusable = reusable;
    this.offset = pageOffset(source, previous, width, height, pageSize);
    this.compatible =
      validState(target) &&
      validSource(source) &&
      !!previous &&
      validSource(previous) &&
      equal(source.sourceKeys!, previous.sourceKeys!) &&
      this.offset !== null &&
      !!previous &&
      previousStates?.length === this.count &&
      source.weatherEnabled === previous.weatherEnabled &&
      source.geographic === previous.geographic &&
      (source.verticalEnabled === true) ===
        (previous.verticalEnabled === true) &&
      (source.populations !== undefined) ===
        (previous.populations !== undefined) &&
      equal(source.materialKeys ?? [], previous.materialKeys ?? []) &&
      (source.weatherEnclosure?.angularError ?? 0) ===
        (previous.weatherEnclosure?.angularError ?? 0) &&
      equal(
        source.weatherEnclosure?.uvError ?? [0, 0],
        previous.weatherEnclosure?.uvError ?? [0, 0],
      ) &&
      (!(
        source.weatherEnabled ||
        source.verticalEnabled === true ||
        source.populations !== undefined
      ) ||
        (source.width === previous.width &&
          source.height === previous.height &&
          equal(source.bounds, previous.bounds) &&
          source.width > 0 &&
          source.height > 0 &&
          source.bounds.length === 4 &&
          source.bounds.every(Number.isFinite) &&
          Math.abs(source.bounds[2]) > 1e-8 &&
          Math.abs(source.bounds[3]) > 1e-8));
  }
  get count(): number {
    return (
      Math.ceil(this.width / this.pageSize) *
      Math.ceil(this.height / this.pageSize)
    );
  }
  get complete(): boolean {
    return this.index === this.count;
  }
  step(budget = 1): void {
    if (!Number.isFinite(budget)) {
      throw new RangeError("Invalid spatial page budget.");
    }
    const columns = Math.ceil(this.width / this.pageSize),
      end = Math.min(
        this.count,
        this.index + Math.max(1, Math.min(16, Math.floor(budget))),
      );
    while (this.index < end) {
      const x = (this.index % columns) * this.pageSize,
        y = Math.floor(this.index / columns) * this.pageSize;
      const page = {
        x,
        y,
        width: Math.min(this.pageSize, this.width - x),
        height: Math.min(this.pageSize, this.height - y),
      };
      const sourceX = x + (this.offset?.[0] ?? 0),
        sourceY = y + (this.offset?.[1] ?? 0);
      const inside =
        sourceX >= 0 &&
        sourceY >= 0 &&
        sourceX + page.width <= this.width &&
        sourceY + page.height <= this.height;
      const old = inside
        ? this.previousStates?.[
            (sourceY / this.pageSize) * columns + sourceX / this.pageSize
          ]
        : undefined;
      if (
        this.compatible &&
        old &&
        validState(old) &&
        this.reusable(old) &&
        this.unchanged(page, old)
      ) {
        this.copies.push({ ...page, sourceX, sourceY });
        this.states.push({ ...old, wind: [...old.wind] });
      } else {
        this.dirty.push(page);
        this.states.push({ ...this.target, wind: [...this.target.wind] });
      }
      this.index++;
    }
  }
  private unchanged(
    page: CloudSpatialPageRect,
    old: CloudSpatialPageState,
  ): boolean {
    const a = this.previous!,
      b = this.source;
    if (old.weight < 1 || this.target.weight < 1) {
      for (const source of [a, b]) {
        if (
          (source.weatherEnabled && !source.previousWeather) ||
          (source.verticalEnabled && !source.previousVertical) ||
          (source.populations !== undefined && !source.previousPopulations) ||
          (source.geographic && !source.previousFlow)
        ) {
          return false;
        }
      }
    }
    const area = region(
      page,
      this.width,
      this.height,
      b.weatherEnclosure?.angularError ?? 0,
      b.domain,
    );
    for (let bank = 0; bank < 2; bank++) {
      if (
        bank === 0
          ? old.weight <= 0 && this.target.weight <= 0
          : old.weight >= 1 && this.target.weight >= 1
      ) {
        continue;
      }
      const weatherA = bank ? (a.previousWeather ?? a.weather) : a.weather;
      const weatherB = bank ? (b.previousWeather ?? b.weather) : b.weather;
      if (b.weatherEnabled && !weatherEqual(weatherA, weatherB, b, area)) {
        return false;
      }
      if (b.verticalEnabled) {
        const heightsA = bank
          ? (a.previousVertical ?? null)
          : (a.vertical ?? null);
        const heightsB = bank
          ? (b.previousVertical ?? null)
          : (b.vertical ?? null);
        if (!weatherEqual(heightsA, heightsB, b, area)) {
          return false;
        }
      }
      const populationsA = bank ? a.previousPopulations : a.populations;
      const populationsB = bank ? b.previousPopulations : b.populations;
      if (
        b.populations !== undefined &&
        !weatherEqual(populationsA ?? null, populationsB ?? null, b, area, 9)
      ) {
        return false;
      }
      if (b.geographic) {
        const first = bank ? a.previousFlow : a.flow,
          second = bank ? b.previousFlow : b.flow;
        const age = Math.max(
          Math.abs(bank ? old.previousAge : old.age),
          Math.abs(bank ? this.target.previousAge : this.target.age),
        );
        const speed = Math.max(
          bank ? old.previousSpeed : old.speed,
          bank ? this.target.previousSpeed : this.target.speed,
        );
        if (
          !flowEqual(
            first,
            second,
            page,
            this.width,
            this.height,
            age,
            speed,
            this.source.domain,
          )
        ) {
          return false;
        }
      }
    }
    return true;
  }
}
