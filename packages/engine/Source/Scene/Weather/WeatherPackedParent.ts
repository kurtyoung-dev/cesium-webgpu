import type { PackedWeatherSnapshot } from "./WeatherProvider.js";
import type { WeatherSource } from "./WeatherSource.js";

export interface PackedParentRequest {
  readonly timeMs: number;
  readonly width: number;
  readonly height: number;
  readonly signal: AbortSignal;
}

// This encoding represents a complete global cell-registered control plane.
// Sources with layers, material, tensors, flow, present weather or gaps use
// fetchField so the packer can publish the associated metadata and planes.
export interface PackedWeatherParent {
  readonly encoding: "weather-rgba8-global-cell-v1";
  readonly source: string;
  readonly timeMs: number;
  readonly width: number;
  readonly height: number;
  readonly decodedSha256: string;
  readonly bytes: Uint8Array;
}

export async function readPackedParent(
  source: WeatherSource,
  request: PackedParentRequest,
): Promise<Omit<PackedWeatherSnapshot, "contentVersion"> | undefined> {
  const { signal, timeMs, width, height } = request;
  const pixels = width * height;
  if (
    !source.fetchPackedParent ||
    !globalThis.crypto?.subtle ||
    signal.aborted ||
    !Number.isSafeInteger(timeMs) ||
    !Number.isSafeInteger(pixels * 4) ||
    !Number.isInteger(width) ||
    !Number.isInteger(height) ||
    width < 1 ||
    height < 1
  ) {
    return undefined;
  }

  // A source may be unable to cancel an already issued transfer. Release the
  // provider's in-flight slot immediately and ignore that transfer's late result.
  let resolveAbort: (() => void) | undefined;
  const aborted = new Promise<undefined>((resolve) => {
    resolveAbort = () => resolve(undefined);
    signal.addEventListener("abort", resolveAbort, { once: true });
  });
  try {
    const fieldSource = source.getCapabilities().id;
    const page = await Promise.race([
      source.fetchPackedParent(request),
      aborted,
    ]);
    if (
      !page ||
      signal.aborted ||
      page.encoding !== "weather-rgba8-global-cell-v1" ||
      !fieldSource ||
      page.source !== fieldSource ||
      page.timeMs !== timeMs ||
      page.width !== width ||
      page.height !== height ||
      !(page.bytes instanceof Uint8Array) ||
      page.bytes.byteLength !== pixels * 4 ||
      !/^[a-f0-9]{64}$/.test(page.decodedSha256)
    ) {
      return undefined;
    }
    const expected = page.decodedSha256;
    const bytes = new Uint8Array(page.bytes);
    const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
    const actual = Array.from(digest, (value) =>
      value.toString(16).padStart(2, "0"),
    ).join("");
    if (actual !== expected || signal.aborted) {
      return undefined;
    }
    return {
      width,
      height,
      timeMs,
      bytes,
      validTime: new Date(timeMs).toISOString(),
      presentWeather: null,
      packStats: Object.freeze({
        observedTexels: pixels,
        filledTexels: 0,
        registration: "cell",
        fillKind: "procedural",
        global: true,
      }),
    };
  } catch {
    // A missing, corrupt or unavailable optional archive uses the same
    // source's ordinary field path. The provider handles cancellation.
    return undefined;
  } finally {
    if (resolveAbort) {
      signal.removeEventListener("abort", resolveAbort);
    }
  }
}
