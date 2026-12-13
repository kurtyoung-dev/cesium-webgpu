// @ts-check

import { FixedFrameTransforms } from "@cesium/core";
import CelestialFrameTransforms from "./CelestialFrameTransforms.js";

/**
 * Contains functions for transforming positions to various reference frames.
 *
 * @namespace Transforms
 *
 * @borrows FixedFrameTransforms.localFrameToFixedFrameGenerator as localFrameToFixedFrameGenerator
 * @borrows FixedFrameTransforms.eastNorthUpToFixedFrame as eastNorthUpToFixedFrame
 * @borrows FixedFrameTransforms.northEastDownToFixedFrame as northEastDownToFixedFrame
 * @borrows FixedFrameTransforms.northUpEastToFixedFrame as northUpEastToFixedFrame
 * @borrows FixedFrameTransforms.northWestUpToFixedFrame as northWestUpToFixedFrame
 * @borrows FixedFrameTransforms.headingPitchRollToFixedFrame as headingPitchRollToFixedFrame
 * @borrows FixedFrameTransforms.headingPitchRollQuaternion as headingPitchRollQuaternion
 * @borrows FixedFrameTransforms.fixedFrameToHeadingPitchRoll as fixedFrameToHeadingPitchRoll
 * @borrows FixedFrameTransforms.pointToWindowCoordinates as pointToWindowCoordinates
 * @borrows FixedFrameTransforms.rotationMatrixFromPositionVelocity as rotationMatrixFromPositionVelocity
 * @borrows CelestialFrameTransforms.computeIcrfToCentralBodyFixedMatrix as computeIcrfToCentralBodyFixedMatrix
 * @borrows CelestialFrameTransforms.computeTemeToPseudoFixedMatrix as computeTemeToPseudoFixedMatrix
 * @borrows CelestialFrameTransforms.preloadIcrfFixed as preloadIcrfFixed
 * @borrows CelestialFrameTransforms.computeIcrfToFixedMatrix as computeIcrfToFixedMatrix
 * @borrows CelestialFrameTransforms.computeMoonFixedToIcrfMatrix as computeMoonFixedToIcrfMatrix
 * @borrows CelestialFrameTransforms.computeIcrfToMoonFixedMatrix as computeIcrfToMoonFixedMatrix
 * @borrows CelestialFrameTransforms.computeFixedToIcrfMatrix as computeFixedToIcrfMatrix
 */
const Transforms = {
  ...FixedFrameTransforms,
  ...CelestialFrameTransforms,
};

// Scene needs to distinguish the documented, caller-replaceable central-body
// hook from Cesium's canonical Earth-fixed implementation. Keep that identity
// immutable and non-enumerable so an override installed before Scene is loaded
// is still observable without expanding the public barrel surface.
Object.defineProperty(
  Transforms,
  "_computeIcrfToCentralBodyFixedMatrixDefault",
  {
    value: Transforms.computeIcrfToCentralBodyFixedMatrix,
  },
);
export default Transforms;
