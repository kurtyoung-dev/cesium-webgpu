// billboard-placement-scene.mjs — a grid of billboards and labels, one per
// cell, each anchored at its cell's centre, for a placement comparison.
//
// @purpose The billboard and label placement scene: the in-page step that hides the globe and sky over black, pins the camera, anchors each sprite of a rig's grid on the pick ray through its cell's centre at a fixed distance, adds the billboards and labels with their placement inputs, and renders until every billboard image is loaded and the frames settle; plus the Node-side cell windows the placement metric reads each sprite in.
// @status ACTIVE
//
// WHY A CELL PER SPRITE. Each sprite is anchored on the pick ray through the
// centre of its own grid cell, at `anchorDistance` metres from the camera, so
// its anchor lands on that centre on every renderer whatever the globe does,
// and everything lit inside the cell belongs to it. A placement input (origin,
// pixel offset, eye offset, size in metres, rotation, scale) moves the sprite
// inside its cell; the cell is large enough for every input the rig declares.
//
// WHAT THE STEP RETURNS. How the frame driver's run ended, how many billboards
// were still loading, each sprite's anchor as `SceneTransforms` projects it
// (CSS pixels), and the drawing buffer's size against the canvas's CSS size,
// so the probe can scale the cells to the captured frame.

/**
 * Each sprite's cell, in row-major order over the grid, as CSS-pixel bounds.
 *
 * @param {{width: number, height: number}} viewport The rig's CSS viewport.
 * @param {{columns: number, rows: number}} grid The rig's grid.
 * @param {number} count How many sprites the grid holds.
 * @returns {Array<{column: number, row: number, centre: {x: number, y: number},
 *   bounds: {x0: number, y0: number, x1: number, y1: number}}>}
 */
export function placementCells(viewport, grid, count) {
  const cellWidth = viewport.width / grid.columns;
  const cellHeight = viewport.height / grid.rows;
  if (count > grid.columns * grid.rows) {
    throw new RangeError(
      `placementCells: ${count} sprites do not fit a ${grid.columns}x${grid.rows} grid`,
    );
  }
  const cells = [];
  for (let index = 0; index < count; index++) {
    const column = index % grid.columns;
    const row = Math.floor(index / grid.columns);
    cells.push({
      column,
      row,
      centre: { x: (column + 0.5) * cellWidth, y: (row + 0.5) * cellHeight },
      bounds: {
        x0: column * cellWidth,
        y0: row * cellHeight,
        x1: (column + 1) * cellWidth,
        y1: (row + 1) * cellHeight,
      },
    });
  }
  return cells;
}

/**
 * The window each sprite is read in, in captured-frame pixels: its cell scaled
 * by the frame's pixels per CSS pixel and shrunk by `insetPx` on every side, so
 * a neighbour's anti-aliased edge never enters it.
 *
 * @param {ReturnType<typeof placementCells>} cells
 * @param {number} scale Frame pixels per CSS pixel.
 * @param {number} insetPx Frame pixels taken off each side.
 * @returns {Array<{x0: number, y0: number, x1: number, y1: number}>}
 */
export function placementWindows(cells, scale, insetPx) {
  return cells.map(({ bounds }) => ({
    x0: bounds.x0 * scale + insetPx,
    y0: bounds.y0 * scale + insetPx,
    x1: bounds.x1 * scale - insetPx,
    y1: bounds.y1 * scale - insetPx,
  }));
}

/**
 * A stable id for a sprite, from its kind, origins and the inputs it sets.
 *
 * @param {object} sprite One entry of the rig's `dials.sprites`.
 * @param {number} index Its place in the list.
 * @returns {string}
 */
export function spriteId(sprite, index) {
  const inputs = [
    "pixelOffset",
    "eyeOffset",
    "sizeInMeters",
    "rotation",
    "scale",
    "showBackground",
  ].filter((key) => sprite[key] !== undefined);
  const suffix = inputs.length > 0 ? `+${inputs.join("+")}` : "";
  return `${String(index).padStart(2, "0")}-${sprite.kind}-${sprite.horizontalOrigin}-${sprite.verticalOrigin}${suffix}`;
}

/**
 * Build the grid and render it. Runs in the page; everything it needs is
 * passed in, because a page function cannot see this module's bindings.
 *
 * @param {object} args Inputs.
 * @param {string} args.moduleUrl The engine module the page serves.
 * @param {{lon: number, lat: number, height: number, heading?: number,
 *   pitch?: number, roll?: number}} args.camera The view to pin.
 * @param {Array<{x: number, y: number}>} args.centres Each sprite's cell
 *   centre, CSS pixels.
 * @param {number} args.anchorDistance Metres from the camera to each anchor.
 * @param {Array<object>} args.sprites The rig's sprites, in cell order.
 * @param {{width: number, height: number}} args.image The billboard image's
 *   size in pixels; the image is solid white.
 * @param {string} args.font The CSS font every label uses.
 * @param {string} args.text The text every label shows.
 * @param {number} args.settleFrames Frames rendered once every billboard is
 *   loaded.
 * @param {number} args.maxFrames The frame count that ends the run early.
 * @param {number} args.deadlineMs Wall-clock milliseconds the frames may take.
 * @param {string} args.driverGlobal The page global the frame driver is
 *   installed under.
 * @returns {Promise<object>} The driver's outcome, the loading count, the
 *   projected anchors and the drawing-buffer scale.
 */
export async function pageBuildPlacementGrid({
  moduleUrl,
  camera,
  centres,
  anchorDistance,
  sprites,
  image,
  font,
  text,
  settleFrames,
  maxFrames,
  deadlineMs,
  driverGlobal,
}) {
  const drive = globalThis[driverGlobal];
  if (typeof drive !== "function") {
    throw new Error(
      `the scene frame driver is not installed as globalThis.${driverGlobal}`,
    );
  }
  const viewer = globalThis.viewer;
  const C = await import(moduleUrl);
  const scene = viewer.scene;
  scene.globe.show = false;
  for (const key of ["skyBox", "skyAtmosphere", "sun", "moon"]) {
    if (scene[key]) {
      scene[key].show = false;
    }
  }
  scene.backgroundColor = C.Color.BLACK;
  viewer.camera.setView({
    destination: C.Cartesian3.fromDegrees(
      camera.lon,
      camera.lat,
      camera.height,
    ),
    orientation: {
      heading: camera.heading ?? 0,
      pitch: camera.pitch ?? -Math.PI / 2,
      roll: camera.roll ?? 0,
    },
  });

  const canvas = document.createElement("canvas");
  canvas.width = image.width;
  canvas.height = image.height;
  const context2d = canvas.getContext("2d");
  context2d.fillStyle = "#ffffff";
  context2d.fillRect(0, 0, image.width, image.height);

  const billboards = scene.primitives.add(new C.BillboardCollection({ scene }));
  const labels = scene.primitives.add(new C.LabelCollection({ scene }));
  const anchors = [];
  const added = [];
  sprites.forEach((sprite, index) => {
    const ray = viewer.camera.getPickRay(
      new C.Cartesian2(centres[index].x, centres[index].y),
    );
    const position = C.Ray.getPoint(ray, anchorDistance);
    const projected = C.SceneTransforms.worldToWindowCoordinates(
      scene,
      position,
    );
    anchors.push(projected ? { x: projected.x, y: projected.y } : null);
    const common = {
      position,
      horizontalOrigin: C.HorizontalOrigin[sprite.horizontalOrigin],
      verticalOrigin: C.VerticalOrigin[sprite.verticalOrigin],
      pixelOffset: sprite.pixelOffset
        ? new C.Cartesian2(sprite.pixelOffset[0], sprite.pixelOffset[1])
        : C.Cartesian2.ZERO,
      eyeOffset: sprite.eyeOffset
        ? new C.Cartesian3(...sprite.eyeOffset)
        : C.Cartesian3.ZERO,
      scale: sprite.scale ?? 1.0,
      disableDepthTestDistance: Number.POSITIVE_INFINITY,
    };
    if (sprite.kind === "billboard") {
      added.push(
        billboards.add({
          ...common,
          image: canvas,
          width: sprite.width ?? image.width,
          height: sprite.height ?? image.height,
          sizeInMeters: sprite.sizeInMeters === true,
          rotation: sprite.rotation ?? 0,
        }),
      );
    } else {
      labels.add({
        ...common,
        text,
        font,
        fillColor: C.Color.WHITE,
        showBackground: sprite.showBackground === true,
        backgroundColor: new C.Color(0.6, 0.6, 0.6, 1.0),
      });
    }
  });

  let loadedOnFrame = null;
  const run = await drive(scene, {
    maxFrames,
    deadlineMs,
    onFrame(frame) {
      if (loadedOnFrame === null && added.every((b) => b.ready)) {
        loadedOnFrame = frame;
      }
      return loadedOnFrame !== null && frame - loadedOnFrame >= settleFrames;
    },
  });
  return {
    ...run,
    completed: run.outcome === "done",
    loadedOnFrame,
    stillLoading: added.filter((b) => !b.ready).length,
    anchors,
    drawingBuffer: {
      width: scene.drawingBufferWidth,
      height: scene.drawingBufferHeight,
      cssWidth: scene.canvas.clientWidth,
      cssHeight: scene.canvas.clientHeight,
    },
  };
}
