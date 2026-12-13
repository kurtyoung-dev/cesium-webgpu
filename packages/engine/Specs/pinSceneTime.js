import { JulianDate } from "@cesium/core";

/**
 * A scene time at which the sun is well above the horizon at every camera of the
 * specs that read lit pixels from the globe or the sky atmosphere. `Scene.render`
 * falls back to the current time when it is given none, and those pixels are dark
 * whenever the sun is below the horizon at the camera.
 *
 * Sun elevation at this instant, from the sun's Earth-fixed direction
 * (`Simon1994PlanetaryPositions.computeSunPositionInEarthInertialFrame` rotated by
 * `Transforms.computeIcrfToCentralBodyFixedMatrix`) dotted with the ellipsoid
 * surface normal at the camera:
 *   - 0.0015 rad longitude, 0.0015 rad latitude (the globe specs' rectangle): 47 degrees
 *   - -1.5 degrees, -1.5 degrees (the cartographic limit rectangle): 47 degrees
 *   - -75.5847 degrees, 40.0397 degrees, 1000 m (the sky color-correction camera): 54 degrees
 */
export const sunlitSceneTime = JulianDate.fromIso8601("2026-06-21T14:30:00Z");

/**
 * Makes every `render` of the scene that is given no time render at
 * `sunlitSceneTime`. A time passed to `render` is used as given.
 * @param {Scene} scene
 * @returns {Scene} the same scene
 */
export default function pinSceneTime(scene) {
  const render = scene.render;
  scene.render = function (time) {
    return render.call(this, time ?? sunlitSceneTime);
  };
  return scene;
}
