// @purpose Pin that the default icon visualizers draw what the per-frame ones draw: one point, label or billboard for each entity of a data source that was filled before it was added, hidden, moved and removed with its entity or its folder, and gone with the entity that its position refers to; a static shape outlives the entity that it refers to without an error.
// @status ACTIVE
import assert from "node:assert/strict";
import test from "node:test";
import {
  ensureWave11HooksRegistered,
  importEngine,
} from "./wave11SpecHarness.mjs";
import { importCore, registerSlimCoreImports } from "./slimCoreImports.mjs";

ensureWave11HooksRegistered();
registerSlimCoreImports();

const engine = async (path) => (await importEngine(path)).default;
const { Cartesian3, Event, JulianDate } = await importCore(
  "Cartesian3",
  "Event",
  "JulianDate",
);
const EntityCollection = await engine("DataSources/EntityCollection.js");
const EntityCluster = await engine("DataSources/EntityCluster.js");
const CallbackPositionProperty = await engine(
  "DataSources/CallbackPositionProperty.js",
);
const ReferenceProperty = await engine("DataSources/ReferenceProperty.js");
const GeometryVisualizer = await engine("DataSources/GeometryVisualizer.js");
const PrimitiveCollection = await engine("Scene/PrimitiveCollection.js");
const kinds = [
  {
    graphics: { point: { pixelSize: 4 } },
    Default: await engine("DataSources/BulkPointVisualizer.js"),
    PerFrame: await engine("DataSources/PointVisualizer.js"),
    Collection: await engine("Scene/PointPrimitiveCollection.js"),
  },
  {
    graphics: { label: { text: "A" } },
    Default: await engine("DataSources/BulkLabelVisualizer.js"),
    PerFrame: await engine("DataSources/LabelVisualizer.js"),
    Collection: await engine("Scene/LabelCollection.js"),
  },
  {
    graphics: { billboard: { image: "a.png" } },
    Default: await engine("DataSources/BulkBillboardVisualizer.js"),
    PerFrame: await engine("DataSources/BillboardVisualizer.js"),
    Collection: await engine("Scene/BillboardCollection.js"),
  },
];

// A label reads its font from the page. The stub comes after the imports,
// because some modules ask while they load whether there is a page.
globalThis.document = {
  createElement: () => ({ style: {} }),
  body: { appendChild() {}, removeChild() {} },
  defaultView: {
    getComputedStyle: () => ({ getPropertyValue: () => "normal" }),
  },
};

const time = JulianDate.fromIso8601("2026-06-21T12:00:00Z");
const here = Cartesian3.fromDegrees(10.0, 50.0);
const there = Cartesian3.fromDegrees(20.0, 50.0);

function makeScene() {
  const context = { id: "spec", limits: {}, getFeatureRenderer() {} };
  return {
    mode: 3,
    context,
    frameState: { mode: 3, context },
    primitives: new PrimitiveCollection(),
    groundPrimitives: new PrimitiveCollection(),
    camera: { changed: new Event(), percentageChanged: 0.5 },
    preRender: new Event(),
    postRender: new Event(),
    terrainProviderChanged: new Event(),
    morphComplete: new Event(),
    requestRender() {},
    getHeight() {},
    updateHeight: () => () => {},
  };
}

/** A data source that was filled first and added to the viewer afterwards. */
function addFilledSource(
  Visualizer,
  Collection,
  graphics,
  position,
  parent = () => undefined,
) {
  const scene = makeScene();
  const cluster = new EntityCluster();
  cluster._initialize(scene);
  const entities = new EntityCollection();
  entities.add({ id: "ship", position: here });
  const icon = entities.add({
    id: "icon",
    position: position(entities),
    parent: parent(entities),
    ...graphics,
  });
  const visualizer = new Visualizer(cluster, entities, scene.primitives);
  const draw = () => visualizer.update(time);
  /** The longitudes at which the icon is drawn, one for each copy. */
  const drawnAt = () => {
    const found = new Set();
    const collect = (item) => {
      if (item instanceof Collection) {
        for (let i = 0; i < item.length; i++) {
          if (item.get(i).id === icon && item.get(i).show) {
            found.add(item.get(i));
          }
        }
      } else if (item instanceof PrimitiveCollection) {
        for (let i = 0; i < item.length; i++) {
          collect(item.get(i));
        }
      }
    };
    collect(scene.primitives);
    collect(cluster._pointCollection);
    collect(cluster._labelCollection);
    collect(cluster._billboardCollection);
    return [...found].map(({ position: at }) =>
      Math.round((Math.atan2(at.y, at.x) * 180.0) / Math.PI),
    );
  };
  draw();
  return { entities, cluster, icon, draw, drawnAt };
}

/** What both visualizers of each kind draw, before and after an edit. */
function compare(position, edit, after, parent, more) {
  for (const { Default, PerFrame, Collection, graphics } of kinds) {
    for (const Visualizer of [PerFrame, Default]) {
      const [[kind, values]] = Object.entries(graphics);
      const source = addFilledSource(
        Visualizer,
        // A clamped point is drawn as a billboard.
        more && kind === "point" ? kinds[2].Collection : Collection,
        { [kind]: { ...values, ...more } },
        position,
        parent,
      );
      assert.deepEqual(source.drawnAt(), [10], `${Visualizer.name}: once`);
      edit(source);
      source.draw();
      assert.deepEqual(source.drawnAt(), after, Visualizer.name);
    }
  }
}

const fixed = () => here;
const onShip = (entities) =>
  new ReferenceProperty(entities, "ship", ["position"]);

test("an entity that was there before its data source was added is drawn once", () => {
  compare(fixed, () => {}, [10]);
});

test("hiding, moving and removing an entity leaves no copy behind", () => {
  compare(fixed, ({ icon }) => (icon.show = false), []);
  compare(fixed, ({ icon }) => (icon.position = there), [20]);
  compare(fixed, ({ entities }) => entities.removeById("icon"), []);
});

test("an icon that is clamped to the ground is hidden, shown and moved", () => {
  const clamped = { heightReference: 1 };
  const check = (edit, after) =>
    compare(fixed, edit, after, undefined, clamped);
  check(({ icon }) => (icon.show = false), []);
  check(({ entities }) => (entities.show = false), []);
  check(({ icon }) => (icon.position = there), [20]);
  check(
    (source) => {
      source.icon.show = false;
      source.draw();
      source.icon.show = true;
    },
    [10],
  );
});

test("an icon of a clustered source is hidden and moved", () => {
  const cluster = ({ cluster: shared, draw }) => {
    shared.minimumClusterSize = 99;
    shared.enabled = true;
    draw();
  };
  const check = (edit, after) =>
    compare(
      fixed,
      (source) => {
        cluster(source);
        edit(source);
      },
      after,
    );
  check(({ icon }) => (icon.show = false), []);
  check(({ icon }) => (icon.position = there), [20]);
});

test("an icon follows a position callback that says it is constant", () => {
  let at = here;
  const byCallback = () => {
    at = here;
    return new CallbackPositionProperty(() => at, true);
  };
  compare(byCallback, () => (at = there), [20]);
});

test("an icon in a folder is drawn once and goes with its folder", () => {
  const folder = (entities) => entities.add({ id: "folder" });
  const open = (shown) => (source) =>
    (source.entities.getById("folder").show = shown);
  compare(fixed, () => {}, [10], folder);
  compare(fixed, open(false), [], folder);
  compare(fixed, ({ icon }) => (icon.position = there), [20], folder);
  compare(fixed, ({ entities }) => entities.removeById("icon"), [], folder);
  compare(
    fixed,
    (source) => {
      open(false)(source);
      source.draw();
      open(true)(source);
    },
    [10],
    folder,
  );
});

test("an icon goes with the entity its position refers to, and comes back with it", () => {
  const sink = ({ entities }) => entities.removeById("ship");
  compare(onShip, sink, []);
  compare(
    onShip,
    (source) => {
      sink(source);
      source.draw();
      source.entities.add({ id: "ship", position: there });
    },
    [20],
  );
  compare(
    onShip,
    ({ entities }) => (entities.getById("ship").position = there),
    [20],
  );
});

test("a static shape outlives the entity it refers to and stops nothing", () => {
  const scene = makeScene();
  const entities = new EntityCollection();
  entities.add({ id: "ship", position: here });
  entities.add({
    id: "zone",
    position: onShip(entities),
    ellipse: { semiMajorAxis: 500.0, semiMinorAxis: 400.0, height: 0.0 },
  });
  const visualizer = new GeometryVisualizer(
    scene,
    entities,
    scene.primitives,
    scene.groundPrimitives,
  );
  visualizer.update(time);
  assert.equal(scene.primitives.length, 1);
  entities.removeById("ship");
  assert.doesNotThrow(() => visualizer.update(time));
  assert.equal(scene.primitives.length, 1);
});
