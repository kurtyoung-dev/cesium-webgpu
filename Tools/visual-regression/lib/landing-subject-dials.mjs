/**
 * The landing stage's subject dials: a glTF model, a 3D tileset, cumulus
 * billboards of a CloudCollection, a classification primitive over the
 * tileset and a label, built on the staged page from repository data, awaited until each
 * is ready and read back with what the camera sees of it.
 * @purpose Dial piece for the landing stage (through lib/landing-stage-extensions.mjs): `SUBJECT_DIALS` (model with its optional silhouette and lighting - image-based lighting from local data, the dynamic environment map's switch, the scene light's intensity and the model's own light colour, each read back -, tileset, cumulusClouds, classification, label), the Node-side check `subjectDialViolations` (shapes, finite numbers, colours in [0, 1], a label text of 1 to 64 characters, local /Apps/SampleData/ URLs only, a classification only over a tileset), `subjectPayload` (the JSON-safe payload, a model's URL defaulting to the rig's `asset`) and `applySubjectDials`, which adds every subject in the page, renders frames at the pinned clock until each is ready or the frame cap, and records one {requested, observed, applied, reason?} row per dial: the model's and the tileset's readiness, the tileset's selected tiles and commands, the cloud collection's length and readiness, the classification primitive's readiness, the label collection's length and laid-out state, and for each whether its bounding sphere is inside the view frustum with its centre on the canvas.
 * @status ACTIVE
 *
 * THE DIALS. On a rig or a variant, each optional; `null` declares the subject
 * absent, so a control page of the same rig is a variant that sets it to null.
 * - `model`: `{url?, lon, lat, height, heading?, scale?, silhouetteSize?,
 *   silhouetteColor?}` (degrees, metres; `heading` in degrees about the local
 *   up axis, default 0; `url` defaults to the rig's `asset`; `silhouetteSize`
 *   in pixels, default 0, and `silhouetteColor` `[r, g, b, a]`, the model's
 *   own silhouette options). One `Model.fromGltfAsync` at that pose.
 *   Lighting, each optional: `imageBasedLighting` `{sphericalHarmonicCoefficients?,
 *   specularEnvironmentMaps?, imageBasedLightingFactor?}` (nine `[r, g, b]`
 *   triples; a `.ktx2` file under `/Apps/SampleData/`; `[diffuse, specular]`
 *   in [0, 1]), the model's own `ImageBasedLighting`; `environmentMapEnabled`
 *   (the model's dynamic environment map on or off); `sceneLightIntensity`
 *   (the scene's light replaced, before the model is added, by a
 *   `DirectionalLight` of that intensity, so 0 removes the direct term on
 *   both renderers); `lightColor` (`[r, g, b]`, non-negative, the
 *   model's own `lightColor`, which replaces the scene light's colour for
 *   this model). The row reads each back (the frame's light intensity,
 *   the manager's switch, the coefficient count, the specular cube ready,
 *   the model's light colour) and the model is ready only once a
 *   requested specular cube is.
 * - `tileset`: `{url, maximumScreenSpaceError?}`. One `Cesium3DTileset.fromUrl`.
 * - `cumulusClouds`: `{clouds: [{lon, lat, height, scale: [x, y],
 *   maximumSize: [x, y, z], slice, brightness}], noiseDetail?}`. One
 *   `CloudCollection` (billboard mode, the default) holding those clouds.
 * - `classification`: `{boxes: [{lon, lat, height, dimensions: [x, y, z],
 *   color: [r, g, b, a]}]}`. One `ClassificationPrimitive` of boxes with
 *   `ClassificationType.CESIUM_3D_TILE`, so it colours only the tileset; it
 *   needs a `tileset` on the same page.
 * - `label`: `{lon, lat, height, text, font?, fillColor?, backgroundColor?}`
 *   (`text` 1 to 64 characters; `font` a CSS font, default the collection's;
 *   the colours `[r, g, b, a]`; a `backgroundColor` turns the background on).
 *   One `LabelCollection` holding that label, centred on its position. The
 *   subjects are added in the order of {@link SUBJECT_DIALS}, so a label is
 *   added after a model of the same page and its commands follow the model's
 *   in the frame's command list.
 *
 * NO NETWORK ASSET. A URL must name a file under `/Apps/SampleData/` (with or
 * without the leading slash); it is resolved against the page's origin, so
 * the page reads what the build serves and nothing that can change.
 *
 * READY, THEN IN THE FRAME. Each subject is awaited (model `ready`, tileset
 * `tilesLoaded` with content ready, the collection's noise texture on WebGL or
 * its feature renderer on WebGPU, the classification primitive `ready`, the
 * label collection with no label left to lay out) over
 * at most `SUBJECT_READY_MAX_FRAMES` frames; then the subject's bounding
 * sphere is tested against the camera's culling volume and its centre
 * projected to the canvas. A row is applied only when its subject is ready and
 * in the frame (the tileset also with a selected tile), so
 * a subject that never loads, or sits behind the camera, makes the cell NOT
 * RUN instead of capturing a frame without it.
 *
 * @module Tools/visual-regression/lib/landing-subject-dials
 */

/** The dial names this piece owns, in the order the page adds them. */
export const SUBJECT_DIALS = Object.freeze([
  "model",
  "tileset",
  "cumulusClouds",
  "classification",
  "label",
]);

/** The frame cap of the readiness loop (about ten seconds at 60 Hz). */
export const SUBJECT_READY_MAX_FRAMES = 600;

const isNumber = (v) => typeof v === "number" && Number.isFinite(v);
const isVector = (v, n) =>
  Array.isArray(v) && v.length === n && v.every(isNumber);
const isObject = (v) =>
  v !== null && typeof v === "object" && !Array.isArray(v);
const isLocalAsset = (v) =>
  typeof v === "string" && /^\/?Apps\/SampleData\/[^?#:]+$/.test(v);
const isColor = (v) => isVector(v, 4) && v.every((c) => c >= 0 && c <= 1);

function positionViolations(at, p) {
  const out = [];
  if (!isNumber(p.lon) || Math.abs(p.lon) > 180) {
    out.push(`${at}.lon must be a finite longitude in degrees`);
  }
  if (!isNumber(p.lat) || Math.abs(p.lat) > 90) {
    out.push(`${at}.lat must be a finite latitude in degrees`);
  }
  if (!isNumber(p.height)) {
    out.push(`${at}.height must be a finite height in metres`);
  }
  return out;
}

function listViolations(at, list, check) {
  if (!Array.isArray(list) || list.length === 0) {
    return [`${at} must be a non-empty list`];
  }
  return list.flatMap((entry, i) =>
    isObject(entry)
      ? check(`${at}[${i}]`, entry)
      : [`${at}[${i}] must be an object`],
  );
}

/** The fields a model dial's `imageBasedLighting` may carry. */
const MODEL_IBL_FIELDS = Object.freeze([
  "sphericalHarmonicCoefficients",
  "specularEnvironmentMaps",
  "imageBasedLightingFactor",
]);

/**
 * PURE. What is wrong with a model dial's lighting fields; empty when nothing
 * is or when it declares none.
 *
 * @param {Record<string, unknown>} model
 * @returns {string[]}
 */
function modelLightingViolations(model) {
  const out = [];
  if (
    model.sceneLightIntensity !== undefined &&
    !(isNumber(model.sceneLightIntensity) && model.sceneLightIntensity >= 0)
  ) {
    out.push("model.sceneLightIntensity must be a non-negative number");
  }
  if (
    model.environmentMapEnabled !== undefined &&
    typeof model.environmentMapEnabled !== "boolean"
  ) {
    out.push("model.environmentMapEnabled must be true or false");
  }
  if (
    model.lightColor !== undefined &&
    !(isVector(model.lightColor, 3) && model.lightColor.every((c) => c >= 0))
  ) {
    out.push("model.lightColor must be three non-negative numbers");
  }
  const ibl = model.imageBasedLighting;
  if (ibl === undefined) {
    return out;
  }
  if (!isObject(ibl)) {
    out.push("model.imageBasedLighting must be an object");
    return out;
  }
  for (const key of Object.keys(ibl)) {
    if (!MODEL_IBL_FIELDS.includes(key)) {
      out.push(`model.imageBasedLighting.${key} is not a lighting field`);
    }
  }
  const sh = ibl.sphericalHarmonicCoefficients;
  if (
    sh !== undefined &&
    !(Array.isArray(sh) && sh.length === 9 && sh.every((c) => isVector(c, 3)))
  ) {
    out.push(
      "model.imageBasedLighting.sphericalHarmonicCoefficients must be nine [r, g, b] triples",
    );
  }
  const maps = ibl.specularEnvironmentMaps;
  if (maps !== undefined && !(isLocalAsset(maps) && /\.ktx2$/i.test(maps))) {
    out.push(
      "model.imageBasedLighting.specularEnvironmentMaps must name a .ktx2 file under /Apps/SampleData/",
    );
  }
  const factor = ibl.imageBasedLightingFactor;
  if (
    factor !== undefined &&
    !(isVector(factor, 2) && factor.every((c) => c >= 0 && c <= 1))
  ) {
    out.push(
      "model.imageBasedLighting.imageBasedLightingFactor must be two numbers in [0, 1]",
    );
  }
  return out;
}

/**
 * PURE. What is wrong with a rig's subject dials; empty when nothing is.
 *
 * @param {Record<string, unknown>} subjects The subject dials by name (a null
 *   value is an absent subject).
 * @param {{asset?: string}} [rig] The rig, for the model's default URL.
 * @returns {string[]} One `<dial> (<reason>)` string per problem.
 */
export function subjectDialViolations(subjects, rig = {}) {
  const out = [];
  const present = Object.fromEntries(
    Object.entries(subjects ?? {}).filter(([, v]) => v !== null),
  );
  for (const key of Object.keys(present)) {
    if (!SUBJECT_DIALS.includes(key)) {
      out.push(`${key} (not a subject dial)`);
    } else if (!isObject(present[key])) {
      out.push(`${key} (must be an object or null)`);
    }
  }
  if (out.length > 0) {
    return out;
  }
  const { model, tileset, cumulusClouds, classification, label } = present;
  if (model) {
    const reasons = positionViolations("model", model);
    const url = model.url ?? rig?.asset;
    if (!isLocalAsset(url)) {
      reasons.push(
        "model.url (or the rig's asset) must name a file under /Apps/SampleData/",
      );
    }
    if (model.heading !== undefined && !isNumber(model.heading)) {
      reasons.push("model.heading must be finite degrees");
    }
    if (
      model.scale !== undefined &&
      !(isNumber(model.scale) && model.scale > 0)
    ) {
      reasons.push("model.scale must be a positive number");
    }
    if (
      model.silhouetteSize !== undefined &&
      !(isNumber(model.silhouetteSize) && model.silhouetteSize >= 0)
    ) {
      reasons.push("model.silhouetteSize must be a non-negative number");
    }
    if (
      model.silhouetteColor !== undefined &&
      !isColor(model.silhouetteColor)
    ) {
      reasons.push("model.silhouetteColor must be four numbers in [0, 1]");
    }
    reasons.push(...modelLightingViolations(model));
    out.push(...reasons.map((r) => `model (${r})`));
  }
  if (tileset) {
    const reasons = [];
    if (!isLocalAsset(tileset.url)) {
      reasons.push("tileset.url must name a file under /Apps/SampleData/");
    }
    if (
      tileset.maximumScreenSpaceError !== undefined &&
      !(
        isNumber(tileset.maximumScreenSpaceError) &&
        tileset.maximumScreenSpaceError > 0
      )
    ) {
      reasons.push("tileset.maximumScreenSpaceError must be a positive number");
    }
    out.push(...reasons.map((r) => `tileset (${r})`));
  }
  if (cumulusClouds) {
    const reasons = listViolations(
      "cumulusClouds.clouds",
      cumulusClouds.clouds,
      (at, c) => [
        ...positionViolations(at, c),
        ...(isVector(c.scale, 2) && c.scale.every((v) => v > 0)
          ? []
          : [`${at}.scale must be two positive numbers`]),
        ...(isVector(c.maximumSize, 3) && c.maximumSize.every((v) => v > 0)
          ? []
          : [`${at}.maximumSize must be three positive numbers`]),
        ...(isNumber(c.slice) && c.slice >= 0 && c.slice <= 1
          ? []
          : [`${at}.slice must be a number in [0, 1]`]),
        ...(isNumber(c.brightness) && c.brightness >= 0
          ? []
          : [`${at}.brightness must be a non-negative number`]),
      ],
    );
    if (
      cumulusClouds.noiseDetail !== undefined &&
      !(isNumber(cumulusClouds.noiseDetail) && cumulusClouds.noiseDetail > 0)
    ) {
      reasons.push("cumulusClouds.noiseDetail must be a positive number");
    }
    out.push(...reasons.map((r) => `cumulusClouds (${r})`));
  }
  if (classification) {
    const reasons = listViolations(
      "classification.boxes",
      classification.boxes,
      (at, b) => [
        ...positionViolations(at, b),
        ...(isVector(b.dimensions, 3) && b.dimensions.every((v) => v > 0)
          ? []
          : [`${at}.dimensions must be three positive numbers`]),
        ...(isVector(b.color, 4) && b.color.every((v) => v >= 0 && v <= 1)
          ? []
          : [`${at}.color must be four numbers in [0, 1]`]),
      ],
    );
    if (!tileset) {
      reasons.push(
        "a classification primitive classifies 3D tiles: the page needs a tileset dial",
      );
    }
    out.push(...reasons.map((r) => `classification (${r})`));
  }
  if (label) {
    const reasons = positionViolations("label", label);
    if (!(
      typeof label.text === "string" &&
      label.text.length > 0 &&
      label.text.length <= 64
    )) {
      reasons.push("label.text must be 1 to 64 characters");
    }
    if (
      label.font !== undefined &&
      !(typeof label.font === "string" && label.font.length > 0)
    ) {
      reasons.push("label.font must be a non-empty CSS font");
    }
    for (const field of ["fillColor", "backgroundColor"]) {
      if (label[field] !== undefined && !isColor(label[field])) {
        reasons.push(`label.${field} must be four numbers in [0, 1]`);
      }
    }
    out.push(...reasons.map((r) => `label (${r})`));
  }
  return out;
}

/**
 * PURE. The JSON-safe payload of the present subjects, or null when the rig
 * declares none. Call only after {@link subjectDialViolations} is empty.
 *
 * @param {Record<string, unknown>} subjects
 * @param {{asset?: string}} [rig]
 * @returns {object|null}
 */
export function subjectPayload(subjects, rig = {}) {
  const present = Object.fromEntries(
    Object.entries(subjects ?? {}).filter(([, v]) => v !== null),
  );
  if (Object.keys(present).length === 0) {
    return null;
  }
  const payload = JSON.parse(JSON.stringify(present));
  if (payload.model && payload.model.url === undefined) {
    payload.model.url = rig?.asset;
  }
  return payload;
}

/**
 * PAGE SIDE. Add the subjects, await them and read them back. Self-contained:
 * everything it uses arrives in its argument.
 *
 * @param {{moduleUrl: string, subjects: object, maxFrames: number}} input
 * @returns {Promise<{dials: Record<string, object>, frames: number}>}
 */
export async function pageApplySubjectDials(input) {
  const C = await import(input.moduleUrl);
  const viewer = globalThis.viewer;
  const scene = viewer.scene;
  const subjects = input.subjects;
  const message = (e) => String(e && e.message ? e.message : e);
  const assetUrl = (url) =>
    new URL(`/${String(url).replace(/^\/+/, "")}`, location.origin).href;
  const built = {};
  const failed = {};
  const at = (s) => C.Cartesian3.fromDegrees(s.lon, s.lat, s.height);

  if (subjects.model) {
    const m = subjects.model;
    try {
      const position = at(m);
      const hpr = new C.HeadingPitchRoll(
        C.Math.toRadians(m.heading ?? 0),
        0,
        0,
      );
      if (m.sceneLightIntensity !== undefined) {
        scene.light = new C.DirectionalLight({
          direction: new C.Cartesian3(0, 0, -1),
          intensity: m.sceneLightIntensity,
        });
      }
      const ibl = m.imageBasedLighting;
      built.model = scene.primitives.add(
        await C.Model.fromGltfAsync({
          url: assetUrl(m.url),
          ...(m.lightColor === undefined
            ? {}
            : { lightColor: new C.Cartesian3(...m.lightColor) }),
          ...(m.environmentMapEnabled === undefined
            ? {}
            : { environmentMapOptions: { enabled: m.environmentMapEnabled } }),
          ...(ibl === undefined
            ? {}
            : {
                imageBasedLighting: new C.ImageBasedLighting({
                  ...(ibl.sphericalHarmonicCoefficients === undefined
                    ? {}
                    : {
                        sphericalHarmonicCoefficients:
                          ibl.sphericalHarmonicCoefficients.map(
                            (c) => new C.Cartesian3(...c),
                          ),
                      }),
                  ...(ibl.specularEnvironmentMaps === undefined
                    ? {}
                    : {
                        specularEnvironmentMaps: assetUrl(
                          ibl.specularEnvironmentMaps,
                        ),
                      }),
                  ...(ibl.imageBasedLightingFactor === undefined
                    ? {}
                    : {
                        imageBasedLightingFactor: new C.Cartesian2(
                          ...ibl.imageBasedLightingFactor,
                        ),
                      }),
                }),
              }),
          modelMatrix: C.Transforms.headingPitchRollToFixedFrame(position, hpr),
          scale: m.scale ?? 1,
          ...(m.silhouetteSize === undefined
            ? {}
            : { silhouetteSize: m.silhouetteSize }),
          ...(m.silhouetteColor === undefined
            ? {}
            : { silhouetteColor: new C.Color(...m.silhouetteColor) }),
        }),
      );
    } catch (e) {
      failed.model = `the model was not created: ${message(e)}`;
    }
  }
  if (subjects.tileset) {
    const t = subjects.tileset;
    try {
      built.tileset = scene.primitives.add(
        await C.Cesium3DTileset.fromUrl(assetUrl(t.url), {
          ...(t.maximumScreenSpaceError === undefined
            ? {}
            : { maximumScreenSpaceError: t.maximumScreenSpaceError }),
        }),
      );
    } catch (e) {
      failed.tileset = `the tileset was not created: ${message(e)}`;
    }
  }
  if (subjects.cumulusClouds) {
    const k = subjects.cumulusClouds;
    try {
      const collection = new C.CloudCollection({
        ...(k.noiseDetail === undefined ? {} : { noiseDetail: k.noiseDetail }),
      });
      for (const c of k.clouds) {
        collection.add({
          position: at(c),
          scale: new C.Cartesian2(c.scale[0], c.scale[1]),
          maximumSize: new C.Cartesian3(...c.maximumSize),
          slice: c.slice,
          brightness: c.brightness,
        });
      }
      built.cumulusClouds = scene.primitives.add(collection);
    } catch (e) {
      failed.cumulusClouds = `the cloud collection was not created: ${message(e)}`;
    }
  }
  if (subjects.classification) {
    try {
      const instances = subjects.classification.boxes.map(
        (b, i) =>
          new C.GeometryInstance({
            id: `classification-box-${i}`,
            geometry: C.BoxGeometry.fromDimensions({
              vertexFormat: C.PerInstanceColorAppearance.VERTEX_FORMAT,
              dimensions: new C.Cartesian3(...b.dimensions),
            }),
            modelMatrix: C.Transforms.eastNorthUpToFixedFrame(at(b)),
            attributes: {
              color: C.ColorGeometryInstanceAttribute.fromColor(
                new C.Color(...b.color),
              ),
            },
          }),
      );
      built.classification = scene.primitives.add(
        new C.ClassificationPrimitive({
          geometryInstances: instances,
          classificationType: C.ClassificationType.CESIUM_3D_TILE,
        }),
      );
    } catch (e) {
      failed.classification = `the classification primitive was not created: ${message(e)}`;
    }
  }
  if (subjects.label) {
    const l = subjects.label;
    try {
      const collection = new C.LabelCollection();
      collection.add({
        position: at(l),
        text: l.text,
        ...(l.font === undefined ? {} : { font: l.font }),
        ...(l.fillColor === undefined
          ? {}
          : { fillColor: new C.Color(...l.fillColor) }),
        ...(l.backgroundColor === undefined
          ? {}
          : {
              showBackground: true,
              backgroundColor: new C.Color(...l.backgroundColor),
            }),
        horizontalOrigin: C.HorizontalOrigin.CENTER,
        verticalOrigin: C.VerticalOrigin.CENTER,
      });
      built.label = scene.primitives.add(collection);
    } catch (e) {
      failed.label = `the label collection was not created: ${message(e)}`;
    }
  }

  const readiness = {
    // A requested specular cube loads after the model is ready; the model
    // is ready only once the cube is, on either renderer.
    model: (p) =>
      p.ready === true &&
      (subjects.model?.imageBasedLighting?.specularEnvironmentMaps ===
        undefined ||
        p.imageBasedLighting?.specularEnvironmentCubeMap?.ready === true),
    tileset: (p) =>
      p.tilesLoaded === true && p.statistics.numberOfTilesWithContentReady > 0,
    // WebGL bakes the noise texture in a compute command and sets `_ready`;
    // WebGPU bakes it on the CPU and hands the collection to its renderer.
    cumulusClouds: (p) => p._ready === true || p._featureRenderer !== undefined,
    classification: (p) => p.ready === true,
    // A label is laid out by the collection's update: ready once a frame has
    // emptied the collection's queue of labels to lay out.
    label: (p) =>
      p.length > 0 &&
      Array.isArray(p._labelsToUpdate) &&
      p._labelsToUpdate.length === 0,
  };
  const allReady = () =>
    Object.entries(built).every(([key, p]) => readiness[key](p));
  let frames = 0;
  while (frames < input.maxFrames && !allReady()) {
    scene.initializeFrame();
    scene.render(viewer.clock.currentTime);
    frames += 1;
    await new Promise((resolve) => requestAnimationFrame(resolve));
  }

  const camera = scene.camera;
  const culling = camera.frustum.computeCullingVolume(
    camera.positionWC,
    camera.directionWC,
    camera.upWC,
  );
  const width = scene.canvas.clientWidth;
  const height = scene.canvas.clientHeight;
  const inFrame = (sphere) => {
    if (!sphere) {
      return { inFrustum: false, onCanvas: false, window: null };
    }
    const inFrustum = culling.computeVisibility(sphere) !== C.Intersect.OUTSIDE;
    const w = C.SceneTransforms.worldToWindowCoordinates(scene, sphere.center);
    const onCanvas =
      !!w && w.x >= 0 && w.y >= 0 && w.x <= width && w.y <= height;
    return {
      inFrustum,
      onCanvas,
      window: w ? [Math.round(w.x), Math.round(w.y)] : null,
      radius: sphere.radius,
    };
  };
  const sphereOf = (s, extent) =>
    new C.BoundingSphere(at(s), 0.5 * Math.hypot(...extent));
  const spheresIn = (list, extentOf) =>
    list.map((s) => inFrame(sphereOf(s, extentOf(s))));

  // The model's lighting fields read back: the frame's light intensity, the
  // dynamic environment map's switch, the coefficient count and the
  // specular cube's readiness. Null when the model declares none.
  const modelLighting = (p, m) => {
    if (
      m.sceneLightIntensity === undefined &&
      m.environmentMapEnabled === undefined &&
      m.imageBasedLighting === undefined &&
      m.lightColor === undefined
    ) {
      return null;
    }
    const ibl = p.imageBasedLighting;
    const shOf = ibl?.sphericalHarmonicCoefficients;
    const lc = p.lightColor;
    const out = {
      sceneLightIntensity: scene.light?.intensity,
      environmentMapEnabled: p.environmentMapManager?.enabled,
      sphericalHarmonics: Array.isArray(shOf) ? shOf.length : 0,
      specularReady: ibl?.specularEnvironmentCubeMap?.ready === true,
      lightColor: lc ? [lc.x, lc.y, lc.z] : null,
      mismatch: [],
    };
    if (
      m.lightColor !== undefined &&
      JSON.stringify(out.lightColor) !== JSON.stringify(m.lightColor)
    ) {
      out.mismatch.push("lightColor");
    }
    if (
      m.sceneLightIntensity !== undefined &&
      out.sceneLightIntensity !== m.sceneLightIntensity
    ) {
      out.mismatch.push("sceneLightIntensity");
    }
    if (
      m.environmentMapEnabled !== undefined &&
      out.environmentMapEnabled !== m.environmentMapEnabled
    ) {
      out.mismatch.push("environmentMapEnabled");
    }
    const askedIbl = m.imageBasedLighting ?? {};
    if (
      askedIbl.sphericalHarmonicCoefficients !== undefined &&
      out.sphericalHarmonics !== 9
    ) {
      out.mismatch.push("sphericalHarmonicCoefficients");
    }
    if (askedIbl.specularEnvironmentMaps !== undefined && !out.specularReady) {
      out.mismatch.push("specularEnvironmentMaps");
    }
    return out;
  };

  const dials = {};
  for (const key of Object.keys(subjects)) {
    const requested = subjects[key];
    const p = built[key];
    if (!p) {
      dials[key] = {
        requested,
        observed: undefined,
        applied: false,
        reason: failed[key] ?? "not created",
      };
      continue;
    }
    const ready = readiness[key](p);
    let observed;
    let visible;
    if (key === "model") {
      const view = ready ? inFrame(p.boundingSphere) : inFrame(null);
      const lighting = modelLighting(p, requested);
      observed = { ready, ...view, ...(lighting ? { lighting } : {}) };
      visible =
        view.inFrustum &&
        view.onCanvas &&
        (lighting === null || lighting.mismatch.length === 0);
    } else if (key === "tileset") {
      const s = p.statistics;
      const view = inFrame(p.boundingSphere);
      observed = {
        ready,
        tilesLoaded: p.tilesLoaded,
        tilesWithContentReady: s.numberOfTilesWithContentReady,
        selected: s.selected,
        commands: s.numberOfCommands,
        ...view,
      };
      // `commands` is recorded, never required: the count is the growth of
      // the frame's command list, and the WebGPU tile pass draws its content
      // outside that list (it reads 0 there while the tiles draw).
      visible = view.inFrustum && view.onCanvas && s.selected > 0;
    } else if (key === "cumulusClouds") {
      const views = spheresIn(requested.clouds, (c) => [
        c.scale[0],
        c.scale[1],
        c.scale[0],
      ]);
      observed = {
        ready,
        length: p.length,
        inFrame: views.filter((v) => v.inFrustum && v.onCanvas).length,
        windows: views.map((v) => v.window),
      };
      visible =
        p.length === requested.clouds.length &&
        observed.inFrame === requested.clouds.length;
    } else if (key === "label") {
      // A point: its position in the frustum and on the canvas.
      const view = inFrame(new C.BoundingSphere(at(requested), 0));
      observed = { ready, length: p.length, ...view };
      visible = view.inFrustum && view.onCanvas;
    } else {
      const views = spheresIn(requested.boxes, (b) => b.dimensions);
      observed = {
        ready,
        boxes: requested.boxes.length,
        inFrame: views.filter((v) => v.inFrustum && v.onCanvas).length,
        windows: views.map((v) => v.window),
      };
      visible =
        observed.inFrame === requested.boxes.length &&
        built.tileset !== undefined;
    }
    const applied = ready && visible;
    dials[key] = {
      requested,
      observed,
      applied,
      ...(applied
        ? {}
        : {
            reason: ready
              ? observed?.lighting?.mismatch?.length > 0
                ? `the model's lighting did not read back: ${observed.lighting.mismatch.join(", ")}`
                : "the subject is ready but not in the frame"
              : `the subject was not ready after ${frames} frames`,
          }),
    };
  }
  return { dials, frames };
}

/**
 * NODE SIDE. Add a payload's subjects on the page; the answer's `dials` are
 * the read-back rows the stage merges.
 *
 * @param {{evaluate: Function}} page
 * @param {{moduleUrl: string, subjects: object}} input
 * @returns {Promise<{dials: Record<string, object>, frames: number}>}
 */
export function applySubjectDials(page, { moduleUrl, subjects }) {
  return page.evaluate(pageApplySubjectDials, {
    moduleUrl,
    subjects,
    maxFrames: SUBJECT_READY_MAX_FRAMES,
  });
}

export default {
  SUBJECT_DIALS,
  SUBJECT_READY_MAX_FRAMES,
  applySubjectDials,
  pageApplySubjectDials,
  subjectDialViolations,
  subjectPayload,
};
