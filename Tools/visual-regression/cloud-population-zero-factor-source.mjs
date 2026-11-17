// @purpose Derives the comparison shader by narrowly reversing the population zero-factor optimization.
// @status ACTIVE
import assert from "node:assert/strict";

/** Reverses only the two exact-zero call guards and height placement. */
export function undoPopulationZeroFactor(source, name) {
  let text = source;
  const secondary = "  if (macroSample.densityFactor == 0.0) { return 0.0; }\n";
  const primary = "      if (macroSample.densityFactor == 0.0) { continue; }\n";
  const guard = name === "CloudPopulationWeather.wgsl" ? secondary : primary;
  assert.equal(
    text.split(guard).length - 1,
    1,
    name + ": installed exact-zero guard must occur once",
  );
  text = text.replace(guard, "");
  if (name === "CloudPopulationWeather.wgsl") {
    const macro = text.indexOf("fn cloudPopulationMacro(");
    const bounds = text.indexOf("  let innerScaled", macro);
    const start = text.indexOf("  var height: f32;", macro);
    const end = text.indexOf("  var coordinates", start);
    assert(
      macro >= 0 && bounds > macro && start > bounds && end > start,
      "installed height block must follow the shell earlyout",
    );
    const height = text.slice(start, end);
    assert.equal(
      height.split("ellipsoidShellHeightFractionRTE(").length - 1,
      1,
    );
    assert.equal(height.split("ellipsoidShellHeightFraction(").length - 1, 1);
    assert(
      text.slice(bounds, start).includes("return CloudMacroSample("),
      "height must follow the existing outside-shell return",
    );
    text = text.slice(0, start) + text.slice(end);
    text = text.slice(0, bounds) + height + text.slice(bounds);
  }
  return text;
}

/** Reapplies precisely the optimization for the inverse conservation check. */
export function applyPopulationZeroFactor(source, name) {
  let text = source;
  if (name === "CloudPopulationWeather.wgsl") {
    const start = text.indexOf("  var height: f32;");
    const end = text.indexOf("  let innerScaled", start);
    assert(start >= 0 && end > start, "comparison height precedes shell test");
    const height = text.slice(start, end);
    text = text.slice(0, start) + text.slice(end);
    const destination = text.indexOf(
      "  var coordinates = cloudDensityCoordinatesAtRelative(relative);",
    );
    assert(destination > start, "comparison shell return precedes coordinates");
    text = text.slice(0, destination) + height + text.slice(destination);
  }
  const primary = name === "CloudPopulationMarch.wgsl";
  const anchor =
    (primary ? "      " : "  ") +
    "let macroSample = cloudPopulationMacro(relative, population, footprint);";
  assert.equal(
    text.split(anchor).length - 1,
    1,
    name + ": one density call site",
  );
  return text.replace(
    anchor,
    anchor +
      "\n" +
      (primary
        ? "      if (macroSample.densityFactor == 0.0) { continue; }"
        : "  if (macroSample.densityFactor == 0.0) { return 0.0; }"),
  );
}
