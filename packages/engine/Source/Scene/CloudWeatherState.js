import JulianDate from "../Core/JulianDate.js";
import { WeatherProvider } from "./Weather/WeatherProvider.js";
import { SynopticWeatherSource } from "./Weather/SynopticWeatherSource.js";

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
  }

  get provider() {
    return this._provider;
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
        this._releaseMaterials(this._owned, true);
        this._owned?.setSource(null);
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
      this._releaseMaterials(this._owned, true);
      this._owned.setSource(null);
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
    if (!JulianDate.equals(this._time, time)) {
      this._time = JulianDate.clone(time, this._time);
      this._timeMs = JulianDate.toDate(time).getTime();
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
      if ("typedMaterials" in provider) {
        provider.typedMaterials = true;
        this._materialsProvider = provider;
      }
    }
  }

  _releaseMaterials(provider, discarded = false) {
    if (provider && provider === this._materialsProvider) {
      this._materialsProvider = undefined;
      if (!discarded) {
        provider.typedMaterials = false;
      }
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
    this._releaseMaterials(
      this._materialsProvider,
      this._materialsProvider === this._owned,
    );
    this._owned?.setSource(null);
    this._owned = undefined;
    this.prefetchPublication = undefined;
    this._seed = undefined;
    this._time = undefined;
    this._timeMs = undefined;
  }
}
