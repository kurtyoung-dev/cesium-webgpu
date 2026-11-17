import TaskProcessor from "../../Core/TaskProcessor.js";

let processor: TaskProcessor | undefined;
let unavailable = false;
let owners = 0;
let inFlight = 0;

function retireIdleProcessor(): void {
  if (owners !== 0 || inFlight !== 0 || !processor) {
    return;
  }
  const retired = processor;
  processor = undefined;
  retired.destroy();
}

/** Keep the shared worker until this owner releases it and admitted tasks drain. */
export function retainWeatherWorker(): () => void {
  if (owners >= Number.MAX_SAFE_INTEGER) {
    throw new RangeError(
      "Weather worker owner count must remain a safe integer.",
    );
  }
  owners++;
  let retained = true;
  return () => {
    if (!retained) {
      return;
    }
    retained = false;
    owners--;
    retireIdleProcessor();
  };
}

export async function scheduleWeatherTask<T>(
  parameters: object,
): Promise<T | undefined> {
  if (
    unavailable ||
    typeof window === "undefined" ||
    typeof Worker === "undefined"
  ) {
    return undefined;
  }
  let admitted = false;
  try {
    processor ??= new TaskProcessor("createCloudWeather", 1);
    const task = processor.scheduleTask(parameters);
    if (task) {
      admitted = true;
      inFlight++;
      return (await task) as T;
    }
  } catch (error) {
    // A failed worker must not disable weather in restricted browsing contexts.
    unavailable = true;
    processor?.destroy();
    processor = undefined;
    //>>includeStart('debug', pragmas.debug);
    console.warn(
      "Cloud weather worker unavailable; using cooperative preparation.",
      error,
    );
    //>>includeEnd('debug');
  } finally {
    if (admitted) {
      inFlight--;
    }
    retireIdleProcessor();
  }
  return undefined;
}
