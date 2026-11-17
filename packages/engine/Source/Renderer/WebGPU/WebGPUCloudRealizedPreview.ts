/** Resolved source intent; resource readiness cannot prove that weather is absent. @private */
export interface CloudRealizedPreviewConfig {
  cloudWeatherMap?: unknown;
  weatherProvider?: unknown;
  cloudGeographicWind?: unknown;
  cloudWeatherInterpolation?: unknown;
  cloudVerticalWeather?: unknown;
  cloudIndependentWeatherLayers?: unknown;
  cloudWeatherMaterials?: unknown;
  cloudHighPrecision?: unknown;
  cloudMultiDeck?: unknown;
}
/** Selects only an explicitly disabled weather source and known optional requests. @private */
export function cloudRealizedPreviewSourceOff(
  config: CloudRealizedPreviewConfig,
): boolean {
  const notRequested = (value: unknown): boolean =>
    value === undefined || value === false;
  return (
    config.cloudWeatherMap === false &&
    (config.weatherProvider === undefined || config.weatherProvider === null) &&
    notRequested(config.cloudGeographicWind) &&
    notRequested(config.cloudWeatherInterpolation) &&
    notRequested(config.cloudVerticalWeather) &&
    notRequested(config.cloudIndependentWeatherLayers) &&
    notRequested(config.cloudWeatherMaterials) &&
    notRequested(config.cloudMultiDeck) &&
    (config.cloudHighPrecision === undefined ||
      config.cloudHighPrecision === true)
  );
}
