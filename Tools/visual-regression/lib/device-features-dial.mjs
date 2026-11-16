/**
 * The device-features dial: a page init source that makes the page's WebGPU
 * device requested without named features, and the Node side that reads back
 * whether the device the engine got has them.
 * @purpose Page init piece for probe-landing-cells.mjs (installed by `installFeatureDialScript`, which the probe calls beside the cell's init scripts, for a page whose rig carries the step dial `deviceWithoutFeatures`, a list of GPU feature names): `deviceFeaturesDialInitSource(names)` wraps `GPUAdapter.prototype.requestDevice` before the page's scripts so the descriptor that reaches the browser leaves the named features out of `requiredFeatures` (everything else passes through, the page's object is never modified), recording what the page asked for and what was passed in `window.__deviceFeaturesDial`; `pageReadDeviceFeatures` reads the engine context's device; `featureDialStop({page, rig, record})` records the read-back on `record.deviceFeatures` and answers the page's NOT RUN reason when the device still has a named feature or cannot be read (`feature-dial-not-applied`, `feature-dial-unread`), else null; `deviceFeaturesDialViolations` checks the dial's value in Node.
 * @status ACTIVE
 *
 * WHY. A device that lacks a feature the adapter offers (this machine's adapter
 * offers `primitive-index`) is how a page meets the path where the engine must
 * do without it: `E-SEQ-F1`'s `*-nopi` pages run the debug views on such a
 * device. It is the sibling of lib/device-limits-dial.mjs, which strips
 * `requiredLimits` the same way.
 *
 * WHAT IT CANNOT DO. The adapter still offers the feature: an engine that reads
 * `adapter.features` rather than `device.features` to choose a shader would
 * not be told; the read-back of the device is what the page is judged on.
 *
 * @module Tools/visual-regression/lib/device-features-dial
 */

/** The rig step dial that names the features to leave out. */
export const DEVICE_FEATURES_DIAL = "deviceWithoutFeatures";

/**
 * What is wrong with the dial's value. Pure.
 *
 * @param {unknown} value
 * @returns {string[]}
 */
export function deviceFeaturesDialViolations(value) {
  if (!Array.isArray(value) || value.length === 0) {
    return [
      `${DEVICE_FEATURES_DIAL} must be a non-empty list of feature names`,
    ];
  }
  return value
    .map((name, index) =>
      typeof name === "string" && /^[a-z0-9-]+$/.test(name)
        ? null
        : `${DEVICE_FEATURES_DIAL}[${index}] is not a feature name`,
    )
    .filter((violation) => violation !== null);
}

/**
 * Page-context installer. Self-contained; `names` arrives through the source.
 * A page without `GPUAdapter.prototype.requestDevice` gets `installed: false`.
 *
 * @param {string[]} names
 */
export function installDeviceFeaturesDial(names) {
  const w = /** @type {any} */ (globalThis);
  if (w.__deviceFeaturesDial) {
    return;
  }
  const dial = { installed: false, without: names.slice(), requests: [] };
  w.__deviceFeaturesDial = dial;
  const AdapterProto = w.GPUAdapter && w.GPUAdapter.prototype;
  if (!AdapterProto || typeof AdapterProto.requestDevice !== "function") {
    return;
  }
  const requestDevice = AdapterProto.requestDevice;
  AdapterProto.requestDevice = function (descriptor, ...rest) {
    const given = descriptor !== null && typeof descriptor === "object";
    const asked =
      given && descriptor.requiredFeatures
        ? Array.from(descriptor.requiredFeatures, String)
        : [];
    const kept = asked.filter((name) => !names.includes(name));
    dial.requests.push({ requiredFeatures: asked, passed: kept });
    const passed = given
      ? { ...descriptor, requiredFeatures: kept }
      : descriptor;
    return requestDevice.call(this, passed, ...rest);
  };
  dial.installed = true;
}

/**
 * The init script for `names`, as source text:
 * `page.addInitScript({ content: deviceFeaturesDialInitSource(names) })`.
 *
 * @param {string[]} names
 * @returns {string}
 */
export function deviceFeaturesDialInitSource(names) {
  return `(${installDeviceFeaturesDial.toString()})(${JSON.stringify(names)});`;
}

/**
 * NODE SIDE. Install the dial's init script on a page whose rig carries the
 * dial, before the page loads (the probe calls it beside the cell's own init
 * scripts); a page without the dial gets nothing.
 *
 * @param {{addInitScript: Function}} page
 * @param {object} rig The page's rig (its variant's dials merged).
 * @returns {Promise<boolean>} Whether the script was installed.
 */
export async function installFeatureDialScript(page, rig) {
  const without = rig?.dials?.[DEVICE_FEATURES_DIAL];
  if (!Array.isArray(without) || without.length === 0) {
    return false;
  }
  await page.addInitScript({ content: deviceFeaturesDialInitSource(without) });
  return true;
}

/**
 * PAGE SIDE. Whether the engine context's device has each named feature, and
 * what the dial saw. Self-contained.
 *
 * @param {{names: string[]}} args
 * @returns {{available: boolean, has?: Record<string, boolean>,
 *   dial?: object|null, reason?: string}}
 */
export function pageReadDeviceFeatures({ names }) {
  const w = /** @type {any} */ (globalThis);
  const ctx = w.viewer?.scene?.context;
  const device = ctx?.device ?? ctx?._device ?? null;
  const dial = w.__deviceFeaturesDial
    ? {
        installed: w.__deviceFeaturesDial.installed === true,
        requests: w.__deviceFeaturesDial.requests.slice(0, 8),
      }
    : null;
  if (!device || !device.features) {
    return { available: false, reason: "the context exposes no device", dial };
  }
  const has = {};
  for (const name of names) {
    has[name] = device.features.has(name);
  }
  return { available: true, has, dial };
}

/**
 * NODE SIDE. For a page whose rig carries the dial: read the device back onto
 * `record.deviceFeatures` and answer the page's NOT RUN reason, or null (also
 * for a page without the dial, which is not read).
 *
 * @param {{page: {evaluate: Function}, rig: object, record: object}} input
 * @returns {Promise<string|null>}
 */
export async function featureDialStop({ page, rig, record }) {
  const names = rig?.dials?.[DEVICE_FEATURES_DIAL];
  if (names === undefined) {
    return null;
  }
  let read;
  try {
    read = await page.evaluate(pageReadDeviceFeatures, { names });
  } catch (error) {
    read = { available: false, reason: String(error?.message ?? error) };
  }
  record.deviceFeatures = { without: names, ...read };
  if (read?.available !== true) {
    return `feature-dial-unread: the device's features could not be read (${read?.reason ?? "no answer"})`;
  }
  const still = names.filter((name) => read.has?.[name] !== false);
  return still.length > 0
    ? `feature-dial-not-applied: the device still has ${still.join(", ")}`
    : null;
}
