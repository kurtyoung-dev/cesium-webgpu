import { cloneCloudMaterialFlow } from "./CloudMaterialFlow.js";
import {
  sampleEnvironmentalTensor,
  type EnvironmentalTensorSet,
} from "./EnvironmentalTensorMap.js";
import {
  extractPresentWeather,
  localPresentWeather,
  type LocalPresentWeather,
} from "./WeatherPresentWeather.js";
import type { WeatherSource } from "./WeatherSource.js";
import { snapshotWeatherPackInput } from "./WeatherTexPacker.js";
import type {
  WeatherField,
  WeatherFieldRequest,
  WeatherPresentWeather,
} from "./WeatherTypes.js";

export interface WeatherObservation {
  readonly sample?: LocalPresentWeather;
  readonly aggregate: WeatherPresentWeather | null;
}
interface AcquiredField {
  readonly observation: WeatherObservation;
  readonly field?: WeatherField;
  readonly cloudError?: unknown;
}

function ownField(
  field: WeatherField,
  time: WeatherFieldRequest["time"],
  typed: boolean,
): AcquiredField {
  const summary = extractPresentWeather(field);
  const observation = {
    aggregate: summary && Object.freeze(summary),
    sample: localPresentWeather(field, time),
  };
  // The source can reuse its planes as soon as its next fetch starts.
  // Retain one native field so a later cloud consumer can choose its output size.
  try {
    const owned = snapshotWeatherPackInput(field, typed);
    owned.environmentalTensors = cloneWeatherTensors(
      field.environmentalTensors,
    );
    owned.flow = field.flow && cloneCloudMaterialFlow(field.flow);
    return { field: owned, observation };
  } catch (cloudError) {
    // Malformed optional cloud data cannot invalidate an observed weather category.
    return { observation, cloudError };
  }
}

function cloneWeatherTensors(
  field: EnvironmentalTensorSet | undefined,
): EnvironmentalTensorSet | undefined {
  if (!field) {
    return undefined;
  }
  const copy: EnvironmentalTensorSet = {
    width: field.width,
    height: field.height,
    atmosphericBytes: field.atmosphericBytes.slice(),
    marineBytes: field.marineBytes.slice(),
  };
  copy.sample = (longitude, latitude) =>
    sampleEnvironmentalTensor(copy, longitude, latitude);
  return copy;
}

interface FieldRequest {
  readonly key: string;
  readonly controller: AbortController;
  readonly result: Promise<AcquiredField | undefined>;
  cloud: boolean;
  typed: boolean;
  pending: boolean;
  failed: boolean;
}

/** Native acquisition is shared across cloud output sizes and camera weather samples. */
export class WeatherFieldAcquisition {
  private _active?: FieldRequest;
  private _inactiveCloud?: FieldRequest;
  private readonly _observations = new Map<string, WeatherObservation>();

  get pending(): boolean {
    return this._active?.pending === true;
  }

  observation(key: string): WeatherObservation | undefined {
    return this._observations.get(key);
  }

  remember(key: string, observation: WeatherObservation): void {
    this._observations.delete(key);
    this._observations.set(key, observation);
    if (this._observations.size > this._limit) {
      const oldest = this._observations.keys().next().value;
      if (oldest !== undefined) {
        this._observations.delete(oldest);
      }
    }
  }

  private readonly _limit: number;
  constructor(limit: number) {
    this._limit = limit;
  }

  select(key: string, preserveHistoricalPack: boolean): void {
    const active = this._active;
    if (active && active.key !== key) {
      this._active = undefined;
      if (active.pending && active.cloud && preserveHistoricalPack) {
        this._inactiveCloud = active;
      } else if (active.pending) {
        active.controller.abort();
      }
    }
    const cached = this.observation(key);
    if (cached) {
      this.remember(key, cached);
    }
  }

  releaseTypedInput(): void {
    const active = this._active;
    if (!active?.typed) {
      return;
    }
    if (active.pending) {
      active.typed = false;
    } else {
      this._active = undefined;
    }
  }

  clear(): void {
    this._active?.controller.abort();
    this._inactiveCloud?.controller.abort();
    this._active = this._inactiveCloud = undefined;
    this._observations.clear();
  }

  get(
    key: string,
    source: WeatherSource,
    request: WeatherFieldRequest,
    demand: "weather" | "cloud" | "typedCloud",
    current = true,
  ): Promise<AcquiredField | undefined> {
    const cloud = demand !== "weather";
    const typed = demand === "typedCloud";
    const held =
      this._active?.key === key
        ? this._active
        : this._inactiveCloud?.key === key
          ? this._inactiveCloud
          : undefined;
    if (held && !held.failed && (!typed || held.typed || held.pending)) {
      held.cloud ||= cloud;
      held.typed ||= typed;
      if (current) {
        this._active = held;
      }
      return held.result;
    }
    const controller = new AbortController();
    const abort = () => controller.abort();
    request.signal?.addEventListener("abort", abort, { once: true });
    if (request.signal?.aborted) {
      abort();
    }
    const signal = controller.signal;
    let finishAbort: (() => void) | undefined;
    const aborted = new Promise<undefined>((resolve) => {
      finishAbort = () => resolve(undefined);
      signal.addEventListener("abort", finishAbort, { once: true });
    });
    // Install the slot before invoking user source code, including synchronous errors.
    let resolveField!: (value: AcquiredField | undefined) => void;
    let rejectField!: (error: unknown) => void;
    const result = new Promise<AcquiredField | undefined>((resolve, reject) => {
      resolveField = resolve;
      rejectField = reject;
    });
    const entry: FieldRequest = {
      key,
      controller,
      cloud,
      typed,
      pending: true,
      failed: false,
      result,
    };
    if (current) {
      this._active = entry;
    } else {
      this._inactiveCloud = entry;
    }
    const read = async (): Promise<AcquiredField | undefined> => {
      if (signal.aborted) {
        return undefined;
      }
      const field = await Promise.race([
        source.fetchField({ ...request, signal }),
        aborted,
      ]);
      if (!field || signal.aborted) {
        return undefined;
      }
      entry.pending = false;
      const acquired = ownField(field, request.time, entry.typed);
      if (this._active === entry) {
        this.remember(key, acquired.observation);
      }
      return acquired;
    };
    void read()
      .catch((error: unknown): undefined => {
        if (!signal.aborted) {
          entry.failed = true;
          throw error;
        }
        return undefined;
      })
      .finally(() => {
        entry.pending = false;
        if (this._inactiveCloud === entry) {
          this._inactiveCloud = undefined;
        }
        if (finishAbort) {
          signal.removeEventListener("abort", finishAbort);
        }
        request.signal?.removeEventListener("abort", abort);
      })
      .then(resolveField, rejectField);
    return result;
  }
}
