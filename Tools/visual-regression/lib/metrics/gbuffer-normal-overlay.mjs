/**
 * @purpose Reads a G-buffer normal overlay frame (the scene's `debugShowGBufferNormals` picture) over two regions, a surface and open ground, and decides whether the surface writes a normal of its own: its mean colour differs from the ground's by a channel distance and it varies pixel to pixel, so a surface that leaves the ground's normal under it (the shape of a lit surface that writes no G-buffer normal) reads as not written. Signed Coldfells.
 * @status ACTIVE
 *
 * The overlay shows the normal-roughness target as colour. A lit Water-material
 * lake that writes its perturbed normal into that target reads a colour of its
 * own with a pixel-to-pixel ripple; a lake that writes none shows the normal of
 * whatever was drawn under it (the globe), flat and equal to the open ground's.
 * Two readings decide: the distance between the two regions' mean colours
 * (the largest channel difference) and the surface region's mean neighbour
 * delta (the mean over horizontal pixel pairs of the mean channel difference).
 * Both bounds are PROVISIONAL (no Edge capture has registered them): the
 * decision says so, and the measured values ride with it.
 */

/**
 * A region of the frame in pixels, clamped to the image; a region with no area
 * is a caller error.
 *
 * @param {{width: number, height: number}} image
 * @param {{x0: number, y0: number, x1: number, y1: number}} roi
 * @returns {{x0: number, y0: number, x1: number, y1: number}}
 */
export function clampOverlayRoi(image, roi) {
  const x0 = Math.max(0, Math.min(image.width, Math.trunc(roi.x0)));
  const y0 = Math.max(0, Math.min(image.height, Math.trunc(roi.y0)));
  const x1 = Math.max(x0, Math.min(image.width, Math.trunc(roi.x1)));
  const y1 = Math.max(y0, Math.min(image.height, Math.trunc(roi.y1)));
  if (x1 <= x0 || y1 <= y0) {
    throw new RangeError(
      `overlay region (${roi.x0},${roi.y0})-(${roi.x1},${roi.y1}) has no area on ${image.width}x${image.height}`,
    );
  }
  return { x0, y0, x1, y1 };
}

/**
 * The mean colour of a region and its mean horizontal neighbour delta.
 *
 * @param {{width: number, height: number, data: ArrayLike<number>}} image
 *   Decoded RGBA.
 * @param {{x0: number, y0: number, x1: number, y1: number}} roi
 * @returns {{mean: number[], neighbourDelta: number, pixels: number}}
 */
export function overlayRegionStats(image, roi) {
  const box = clampOverlayRoi(image, roi);
  const sum = [0, 0, 0];
  let pixels = 0;
  let deltaSum = 0;
  let pairs = 0;
  for (let y = box.y0; y < box.y1; y += 1) {
    for (let x = box.x0; x < box.x1; x += 1) {
      const i = (y * image.width + x) * 4;
      sum[0] += image.data[i];
      sum[1] += image.data[i + 1];
      sum[2] += image.data[i + 2];
      pixels += 1;
      if (x + 1 < box.x1) {
        deltaSum +=
          (Math.abs(image.data[i] - image.data[i + 4]) +
            Math.abs(image.data[i + 1] - image.data[i + 5]) +
            Math.abs(image.data[i + 2] - image.data[i + 6])) /
          3;
        pairs += 1;
      }
    }
  }
  return {
    mean: sum.map((channel) => channel / pixels),
    neighbourDelta: pairs === 0 ? 0 : deltaSum / pairs,
    pixels,
  };
}

/**
 * Measure an overlay frame: the surface region against the open-ground region.
 *
 * @param {{width: number, height: number, data: ArrayLike<number>}} image
 * @param {{surface: object, ground: object}} regions Pixel boxes.
 * @returns {{surfaceMean: number[], groundMean: number[],
 *   channelDistance: number, surfaceVariation: number,
 *   groundVariation: number, surfacePixels: number, groundPixels: number}}
 */
export function measureGBufferNormalOverlay(image, { surface, ground }) {
  const lake = overlayRegionStats(image, surface);
  const open = overlayRegionStats(image, ground);
  const round = (value) => Number(value.toFixed(4));
  return {
    surfaceMean: lake.mean.map(round),
    groundMean: open.mean.map(round),
    channelDistance: round(
      Math.max(
        ...lake.mean.map((channel, i) => Math.abs(channel - open.mean[i])),
      ),
    ),
    surfaceVariation: round(lake.neighbourDelta),
    groundVariation: round(open.neighbourDelta),
    surfacePixels: lake.pixels,
    groundPixels: open.pixels,
  };
}

/**
 * Decide, from a measurement, whether the surface writes a G-buffer normal of
 * its own: its mean colour is at least `minChannelDistance` from the ground's
 * AND its neighbour delta is at least `minSurfaceVariation`. Both bounds are
 * provisional, and the answer carries both measured values.
 *
 * @param {ReturnType<typeof measureGBufferNormalOverlay>} measured
 * @param {{minChannelDistance: number, minSurfaceVariation: number}} bands
 * @returns {{pass: boolean, differsFromGround: boolean, varies: boolean,
 *   channelDistance: number, surfaceVariation: number, detail: string}}
 */
export function decideSurfaceGBufferNormal(measured, bands) {
  const differsFromGround =
    measured.channelDistance >= bands.minChannelDistance;
  const varies = measured.surfaceVariation >= bands.minSurfaceVariation;
  return {
    pass: differsFromGround && varies,
    differsFromGround,
    varies,
    channelDistance: measured.channelDistance,
    surfaceVariation: measured.surfaceVariation,
    detail:
      `lake mean ${measured.surfaceMean.join(",")} vs ground ${measured.groundMean.join(",")}: ` +
      `channel distance ${measured.channelDistance} (>= ${bands.minChannelDistance} to differ), ` +
      `lake neighbour delta ${measured.surfaceVariation} (>= ${bands.minSurfaceVariation} to vary)`,
  };
}
