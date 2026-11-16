// water-river-rigs.spec.mjs - the two river-mask-on rigs of the water landing's leg 2 against the rigs they stand
// beside. Pure Node: no browser, no GPU, no network.
//
// @purpose Asserts rigs/water-coast-50km-rivers.mjs and rigs/water-orbit-disc-rivers.mjs through the real rig registry: each validates, sets the river mask on, differs from its flags-ON twin (water-coast-50km, water-orbit-disc) in the river mask alone (id and prose apart), and from the flags-OFF twin only in the two mask flags; the flags-ON rigs keep riverWaterMask false (a record with banked readings keeps its meaning); and the replay key tells the pair apart.
// @status ACTIVE
//
// Signed: Eastbight (water-kit round 3).
//
// WHY THE PAIRS ARE COMPARED FIELD BY FIELD. The sheet's river rows (A2: "rivers
// in frame change with the rebake"; A4: "ON moves only on river pixels") read a
// capture of the river rig against a capture of the flags-ON rig, and the claim
// is only as good as the rigs' agreement on everything else: camera, clock,
// terrain, imagery, viewport and readiness. A rig that differed in a second
// value would put that value's pixels into the river reading.
//
// THE NEGATIVE CONTROL. The flags-ON rigs keep `riverWaterMask: false`: the
// first sitting's readings of them were taken with no river mask, and an edit
// in place would give those readings another meaning.
//
// Runner home: test-visual-regression-node.

import assert from "node:assert/strict";
import test from "node:test";

import { loadRigs, replayKeyFor, validateRig } from "./lib/rig-registry.mjs";

const PAIRS = [
  {
    rivers: "water-coast-50km-rivers",
    on: "water-coast-50km",
    off: "water-coast-50km-off",
  },
  {
    rivers: "water-orbit-disc-rivers",
    on: "water-orbit-disc",
    off: "water-orbit-disc-off",
  },
];

const rigs = await loadRigs();
const byId = (id) => {
  const rig = rigs.find((candidate) => candidate.id === id);
  assert.ok(rig, `${id} is not in the registry`);
  return rig;
};

// A rig without the fields that only name and describe it.
const withoutProse = (rig) => {
  const { id, description, declaredBy, ...rest } = rig;
  void id;
  void description;
  void declaredBy;
  return rest;
};
// The same, without the dials named.
const withoutDials = (rig, names) => {
  const base = withoutProse(rig);
  const dials = { ...base.dials };
  for (const name of names) {
    delete dials[name];
  }
  return { ...base, dials };
};

for (const { rivers, on, off } of PAIRS) {
  test(`W1: ${rivers} validates, is a water rig, and sets the river mask on`, () => {
    const rig = byId(rivers);
    assert.deepEqual(validateRig(rig), []);
    assert.deepEqual(rig.tags, ["water"]);
    assert.equal(rig.dials.riverWaterMask, true);
    assert.equal(rig.dials.globalWaterMask, true);
    assert.equal(rig.dials.enableEnhancedOcean, false);
    assert.match(rig.declaredBy, /river-mask-on twin/);
  });

  test(`W1: ${rivers} differs from ${on} in the river mask alone`, () => {
    const riverRig = byId(rivers);
    const onRig = byId(on);
    assert.deepEqual(
      withoutDials(riverRig, ["riverWaterMask"]),
      withoutDials(onRig, ["riverWaterMask"]),
    );
    assert.notEqual(riverRig.dials.riverWaterMask, onRig.dials.riverWaterMask);
    // Not the same rig under another name: the replay key tells them apart.
    assert.notEqual(replayKeyFor(riverRig), replayKeyFor(onRig));
  });

  test(`W1 negative control: ${on} keeps riverWaterMask false (its banked readings keep their meaning)`, () => {
    assert.equal(byId(on).dials.riverWaterMask, false);
  });

  test(`W1: ${off} differs from ${rivers} only in the water flags`, () => {
    const riverRig = byId(rivers);
    const offRig = byId(off);
    const flags = [
      "globalWaterMask",
      "lakeWaterMask",
      "riverWaterMask",
      "enableEnhancedOcean",
    ];
    assert.deepEqual(
      withoutDials(riverRig, flags),
      withoutDials(offRig, flags),
    );
    // The OFF twin has every flag off; the river rig has the two masks it names on.
    for (const flag of flags) {
      assert.equal(offRig.dials[flag], false, `${off} ${flag}`);
    }
    assert.equal(riverRig.dials.globalWaterMask, true);
    assert.equal(riverRig.dials.riverWaterMask, true);
  });
}
