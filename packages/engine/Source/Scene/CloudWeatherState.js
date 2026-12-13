import { JulianDate } from "@cesium/core";
import { WeatherProvider } from "./Weather/WeatherProvider.js";
import { SynopticWeatherSource } from "./Weather/SynopticWeatherSource.js";

const UNIX_EPOCH_JULIAN_DAY_NUMBER = 2440587;
const HALF_DAY_SECONDS = 43200;
const SECONDS_PER_DAY = 86400;
const MS_PER_SECOND = 1000;

/**
 * Converts a {@link JulianDate} (or `{ dayNumber, secondsOfDay }` snapshot) into
 * UTC epoch milliseconds without backward 1-second jumps across positive leap
 * seconds, while matching `Date.UTC` to 0.0 ms outside leap-second insertions.
 *
 * @param {JulianDate|{dayNumber: number, secondsOfDay: number}} time
 * @param {number} [previousUtcMs]
 * @returns {number}
 */
export function sceneWeatherMilliseconds(time, previousUtcMs) {
  const rawOffset =
    typeof JulianDate?.computeTaiMinusUtc === "function"
      ? JulianDate.computeTaiMinusUtc(time)
      : undefined;
  if (typeof rawOffset !== "number" || !Number.isFinite(rawOffset)) {
    if (typeof JulianDate?.toDate === "function") {
      const d = JulianDate.toDate(time);
      if (d instanceof Date && Number.isFinite(d.getTime())) {
        return d.getTime();
      }
    }
    const fallbackTaiSeconds =
      (time.dayNumber - UNIX_EPOCH_JULIAN_DAY_NUMBER) * SECONDS_PER_DAY +
      (time.secondsOfDay - HALF_DAY_SECONDS) -
      37.0;
    return fallbackTaiSeconds * MS_PER_SECOND;
  }
  const taiSecondsSinceUnixEpoch =
    (time.dayNumber - UNIX_EPOCH_JULIAN_DAY_NUMBER) * SECONDS_PER_DAY +
    (time.secondsOfDay - HALF_DAY_SECONDS);
  let utcMs = (taiSecondsSinceUnixEpoch - rawOffset) * MS_PER_SECOND;
  // Detect positive leap-second insertion (`23:59:60.xxxZ`): during that 1 s
  // TAI window `computeTaiMinusUtc` still holds the pre-leap offset while +1 s
  // ahead has stepped +1 s. Clamping to `Math.floor(tai - rawOffset)` prevents
  // `utcMs` from overshooting `00:00:00Z` by up to +999 ms and rewinding at `:00Z`.
  const nextSeconds = time.secondsOfDay + 1.0;
  const nextProbe = {
    dayNumber:
      nextSeconds < SECONDS_PER_DAY ? time.dayNumber : time.dayNumber + 1,
    secondsOfDay:
      nextSeconds < SECONDS_PER_DAY
        ? nextSeconds
        : nextSeconds - SECONDS_PER_DAY,
  };
  const nextOffset = JulianDate.computeTaiMinusUtc(nextProbe);
  if (
    typeof nextOffset === "number" &&
    Number.isFinite(nextOffset) &&
    nextOffset - rawOffset >= 0.5
  ) {
    utcMs = Math.floor(taiSecondsSinceUnixEpoch - rawOffset) * MS_PER_SECOND;
  }
  if (
    typeof previousUtcMs === "number" &&
    Number.isFinite(previousUtcMs) &&
    utcMs < previousUtcMs &&
    previousUtcMs - utcMs <= MS_PER_SECOND
  ) {
    return previousUtcMs;
  }
  return utcMs;
}

// Older application providers expose the boolean setting without a demand API.
const legacyMaterials = new WeakMap();
function retainProviderMaterials(provider) {
  if (typeof provider.retainTypedMaterials === "function") {
    return provider.retainTypedMaterials();
  }
  if (!("typedMaterials" in provider)) {
    return undefined;
  }
  let demand = legacyMaterials.get(provider);
  if (!demand) {
    demand = { count: 0, configured: provider.typedMaterials };
    legacyMaterials.set(provider, demand);
    provider.typedMaterials = true;
  }
  demand.count++;
  return () => {
    if (--demand.count === 0) {
      legacyMaterials.delete(provider);
      if (provider.typedMaterials === true) {
        provider.typedMaterials = demand.configured;
      }
    }
  };
}

export default class CloudWeatherState {
  constructor() {
    this._provider = undefined;
    this._owned = undefined;
    this.prefetchPublication = undefined;
    this._seed = undefined;
    this._independentLayers = undefined;
    this._removeChanged = undefined;
    this._frameState = undefined;
    this._time = undefined;
    this._timeMs = undefined;
    this._materialsProvider = undefined;
    this._releaseMaterialDemand = undefined;
  }

  get provider() {
    return this._provider;
  }

  get ownsSynopticWeatherSource() {
    return (
      this._owned !== undefined &&
      this._provider === this._owned &&
      this._owned.getSource() instanceof SynopticWeatherSource
    );
  }

  // The same publication may remain bound while the next forecast is loading.
  get currentOwnedPublication() {
    return this._owned && this._provider === this._owned
      ? this._owned.currentScenePublication
      : undefined;
  }

  update(config, frameState) {
    let provider = config.weatherProvider;
    if (!provider && config.cloudWeatherMap === true) {
      const seed = config.cloudWeatherSeed ?? 1;
      const independentLayers =
        (config.experimental?.cloudIndependentWeatherLayers ??
          config.cloudIndependentWeatherLayers) === true;
      if (
        !this._owned ||
        seed !== this._seed ||
        independentLayers !== this._independentLayers
      ) {
        this._unbind();
        this._owned?.setSource(null);
        this._releaseMaterials(this._owned);
        const owned = new WeatherProvider(new SynopticWeatherSource(seed), {
          independentCloudLayers: independentLayers,
        });
        this._owned = owned;
        // The hook stays published until a request starts the provider, so a
        // request whose render went stale before its check is asked again by
        // the next eligible frame. Replacing, releasing or destroying the
        // owner withdraws it. A provider that already holds data or has failed
        // is left to the render path; one already preparing ignores the call.
        const prefetch = (width, height, isCurrent) => {
          // Creating the synoptic field allocates its grids before its first yield.
          // Start after the requesting render has finished its synchronous work.
          queueMicrotask(() => {
            if (
              this.prefetchPublication !== prefetch ||
              !isCurrent() ||
              owned.hasData ||
              owned.lastError
            ) {
              return;
            }
            this.prefetchPublication = undefined;
            owned.getPackedPublication(width, height);
          });
        };
        this.prefetchPublication = prefetch;
        this._independentLayers = independentLayers;
        this._owned.setQuantizeHours(1 / 6);
        this._owned.setTimeMode("scene");
        this._seed = seed;
      }
      this._owned.useWorkers = config.cloudWeatherWorkers === true;
      provider = this._owned;
    } else if (this._owned) {
      this._unbind();
      this._owned.setSource(null);
      this._releaseMaterials(this._owned);
      this._owned = undefined;
      this.prefetchPublication = undefined;
      this._seed = undefined;
    }
    this._requestMaterials(
      provider,
      (config.experimental?.cloudWeatherMaterials ??
        config.cloudWeatherMaterials) === true,
    );
    this._bind(provider, frameState);
    const time = frameState.time;
    if (
      provider?.getTimeMode?.() !== "scene" ||
      !time ||
      !Number.isFinite(time.dayNumber) ||
      !Number.isFinite(time.secondsOfDay)
    ) {
      return;
    }
    const isSameInstant =
      typeof JulianDate?.equals === "function" &&
      this._time !== undefined &&
      JulianDate.equals(this._time, time) === true;
    if (!isSameInstant) {
      const prevTime = this._time;
      const advancing =
        prevTime !== undefined &&
        (time.dayNumber > prevTime.dayNumber ||
          (time.dayNumber === prevTime.dayNumber &&
            time.secondsOfDay >= prevTime.secondsOfDay));
      this._time =
        typeof JulianDate?.clone === "function"
          ? (JulianDate.clone(time, this._time) ?? {
              dayNumber: time.dayNumber,
              secondsOfDay: time.secondsOfDay,
            })
          : { dayNumber: time.dayNumber, secondsOfDay: time.secondsOfDay };
      this._timeMs = sceneWeatherMilliseconds(
        time,
        advancing ? this._timeMs : undefined,
      );
    }
    provider.tickSceneTime(this._timeMs);
  }

  // The provider packs typed materials only for a state whose dial asks for
  // them, and only a state that asked releases the request.
  _requestMaterials(provider, requested) {
    const held = this._materialsProvider;
    if (held && (held !== provider || !requested)) {
      this._releaseMaterials(held);
    }
    if (requested && provider && !this._materialsProvider) {
      const release = retainProviderMaterials(provider);
      if (release) {
        this._releaseMaterialDemand = release;
        this._materialsProvider = provider;
      }
    }
  }

  _releaseMaterials(provider) {
    if (provider && provider === this._materialsProvider) {
      this._materialsProvider = undefined;
      const release = this._releaseMaterialDemand;
      this._releaseMaterialDemand = undefined;
      release?.();
    }
  }

  _bind(provider, frameState) {
    if (this._provider === provider && this._frameState === frameState) {
      return;
    }
    this._unbind();
    this._provider = provider;
    this._frameState = frameState;
    if (!provider?.changed?.addEventListener || !frameState.afterRender) {
      return;
    }
    let pending = false;
    this._removeChanged = provider.changed.addEventListener(() => {
      if (pending) {
        return;
      }
      pending = true;
      // The scene drains these callbacks even when a requested draw was skipped.
      frameState.afterRender.push(() => {
        pending = false;
        return this._provider === provider && this._frameState === frameState;
      });
    });
  }

  _unbind() {
    this._removeChanged?.();
    this._removeChanged = undefined;
    this._provider = undefined;
    this._frameState = undefined;
  }

  destroy() {
    this._unbind();
    this._owned?.setSource(null);
    this._releaseMaterials(this._materialsProvider);
    this._owned = undefined;
    this.prefetchPublication = undefined;
    this._seed = undefined;
    this._time = undefined;
    this._timeMs = undefined;
  }
}
