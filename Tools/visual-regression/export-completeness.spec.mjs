// export-completeness.spec.mjs
// @purpose Pins the kit helper lib/export-completeness.mjs: the tests it generates pass on a complete table and fail, by name, on an unlisted export, a listed name the module lacks, an unlisted or missing object key, an unfrozen shared object, a function key with a wrong return, refusal or no call, an entry with nothing, and a reading row that differs on any fixture variant.
// @status ACTIVE
//
// The helper registers its tests through an injected `test` function. Here a
// collector stands in for node:test, so each generated test is run directly
// and its failure (or pass) is asserted on a small synthetic module.
//
// Run: node --test Tools/visual-regression/export-completeness.spec.mjs

import assert from "node:assert/strict";
import test from "node:test";

import {
  assertFrozenUnlessReasoned,
  registerExportCompleteness,
} from "./lib/export-completeness.mjs";

const SHARED = Object.freeze({ id: 1, name: "one" });

function syntheticModule(overrides = {}) {
  return {
    VALUE: 7,
    read: (fixture) => fixture.level * 2,
    NAMESPACE: Object.freeze({
      ONE: SHARED,
      size: 3,
      pick: (flag) => (flag ? SHARED : null),
      refuse: () => {
        throw new Error("refused");
      },
    }),
    ...overrides,
  };
}

function completeNames(module) {
  return {
    VALUE: { reason: "a constant no row reads" },
    read: {
      row: (fixture) => module.read(fixture),
      main: 2,
      on: 6,
    },
    NAMESPACE: {
      label: "the namespace",
      members: {
        ONE: { value: { id: 1, name: "one" } },
        size: { value: 3 },
        pick: {
          calls: [
            { args: [true], returns: "ONE" },
            { args: [false], returns: null },
          ],
        },
        refuse: { calls: [{ args: [], throws: "refused" }] },
      },
    },
  };
}

/** Registers the helper's tests for one table and returns them by name. */
function generate({ module, names, variants }) {
  const registered = [];
  registerExportCompleteness({
    test: (name, fn) => registered.push({ name, fn }),
    readings: { Synthetic: { module, names } },
    variants: variants ?? [
      {
        key: "main",
        shown: "on a default page",
        fixture: () => ({ level: 1 }),
      },
      {
        key: "on",
        fallback: "main",
        shown: "with the option on",
        fixture: () => ({ level: 3 }),
      },
    ],
    readingTitle: (moduleName, name) => `reading ${moduleName}.${name}`,
    resolveReturn: (returns) =>
      typeof returns === "string" ? module.NAMESPACE[returns] : returns,
  });
  return registered;
}

async function outcome(registered, name) {
  const found = registered.find((t) => t.name === name);
  assert.ok(found, `the helper must register "${name}"`);
  try {
    await found.fn();
    return "pass";
  } catch (error) {
    return error.message;
  }
}

const OBJECT_TEST =
  "every key of the object export Synthetic.NAMESPACE (the namespace) has a reading";
const EXPORT_TEST =
  "every export of Synthetic has a reading row or a stated reason";
const ROW_TEST = "reading Synthetic.read";

test("a complete table generates the object, export and row tests in order, and every one passes", async () => {
  const module = syntheticModule();
  const registered = generate({ module, names: completeNames(module) });
  assert.deepEqual(
    registered.map((t) => t.name),
    [OBJECT_TEST, EXPORT_TEST, ROW_TEST],
  );
  for (const { name } of registered) {
    assert.equal(await outcome(registered, name), "pass", name);
  }
});

// Each case breaks one thing of the complete table; `test` names the
// generated test that must fail and `message` a part of its failure.
const BREAKS = [
  {
    name: "an export with no row and no reason",
    module: () => syntheticModule({ EXTRA: 1 }),
    test: EXPORT_TEST,
    message: "exports with neither a row nor a reason",
  },
  {
    name: "a listed name the module does not export",
    module: () => {
      const module = syntheticModule();
      delete module.VALUE;
      return module;
    },
    test: EXPORT_TEST,
    message: "names listed that the module does not export",
  },
  {
    name: "an entry with neither a row, members nor a reason",
    names: (names) => ({ ...names, VALUE: {} }),
    test: EXPORT_TEST,
    message: "Synthetic.VALUE: a row, members or a reason",
  },
  {
    name: "an object key with no reading",
    module: () =>
      syntheticModule({
        NAMESPACE: Object.freeze({ ...syntheticModule().NAMESPACE, more: 1 }),
      }),
    test: OBJECT_TEST,
    message: "keys with neither a value, calls nor a reason",
  },
  {
    name: "a listed key the object does not have",
    module: () => {
      const rest = { ...syntheticModule().NAMESPACE };
      delete rest.size;
      return syntheticModule({ NAMESPACE: Object.freeze(rest) });
    },
    test: OBJECT_TEST,
    message: "keys listed that the object does not have",
  },
  {
    name: "an object export left unfrozen",
    module: () =>
      syntheticModule({ NAMESPACE: { ...syntheticModule().NAMESPACE } }),
    test: OBJECT_TEST,
    message: "the namespace must be frozen",
  },
  {
    name: "an object-valued key left unfrozen",
    module: () =>
      syntheticModule({
        NAMESPACE: Object.freeze({
          ...syntheticModule().NAMESPACE,
          ONE: { id: 1, name: "one" },
        }),
      }),
    test: OBJECT_TEST,
    message: "the namespace.ONE must be frozen",
  },
  {
    name: "an object stated not frozen that is frozen",
    names: (names) => ({
      ...names,
      NAMESPACE: { ...names.NAMESPACE, notFrozen: "a per-page copy" },
    }),
    test: OBJECT_TEST,
    message: "is stated not frozen (a per-page copy)",
  },
  {
    name: "an object key whose value differs",
    names: (names) => ({
      ...names,
      NAMESPACE: {
        ...names.NAMESPACE,
        members: { ...names.NAMESPACE.members, size: { value: 4 } },
      },
    }),
    test: OBJECT_TEST,
    message: "the namespace.size",
  },
  {
    name: "a function key that returns something else",
    module: () =>
      syntheticModule({
        NAMESPACE: Object.freeze({
          ...syntheticModule().NAMESPACE,
          pick: () => null,
        }),
      }),
    test: OBJECT_TEST,
    message: 'the namespace.pick([true]) must return "ONE"',
  },
  {
    name: "a function key that refuses with another message",
    module: () =>
      syntheticModule({
        NAMESPACE: Object.freeze({
          ...syntheticModule().NAMESPACE,
          refuse: () => {
            throw new Error("other");
          },
        }),
      }),
    test: OBJECT_TEST,
    message: 'the namespace.refuse([]) must refuse with "refused"',
  },
  {
    name: "a function key with neither calls nor a reason",
    names: (names) => ({
      ...names,
      NAMESPACE: {
        ...names.NAMESPACE,
        members: { ...names.NAMESPACE.members, refuse: {} },
      },
    }),
    test: OBJECT_TEST,
    message: "the namespace.refuse: a function needs calls or a reason",
  },
  {
    name: "a value key with no value",
    names: (names) => ({
      ...names,
      NAMESPACE: {
        ...names.NAMESPACE,
        members: { ...names.NAMESPACE.members, size: { reason: "x" } },
      },
    }),
    test: OBJECT_TEST,
    message: "the namespace.size: a value is needed",
  },
  {
    name: "a row whose default-page value differs",
    names: (names) => ({ ...names, read: { ...names.read, main: 3 } }),
    test: ROW_TEST,
    message: "Synthetic.read on a default page",
  },
  {
    name: "a row whose option-on value differs",
    names: (names) => ({ ...names, read: { ...names.read, on: 5 } }),
    test: ROW_TEST,
    message: "Synthetic.read with the option on",
  },
  {
    name: "a row with no option-on value falls back to the default-page value",
    names: (names) => {
      const read = { ...names.read };
      delete read.on;
      return { ...names, read };
    },
    test: ROW_TEST,
    message: "Synthetic.read with the option on",
  },
  {
    name: "a row that returns a promise and does not ask to be awaited",
    names: (names) => ({
      ...names,
      read: { ...names.read, row: async (fixture) => fixture.level * 2 },
    }),
    test: ROW_TEST,
    message: "Synthetic.read on a default page",
  },
];

for (const row of BREAKS) {
  test(`the generated test fails on ${row.name}`, async () => {
    const module = row.module ? row.module() : syntheticModule();
    const base = completeNames(module);
    const names = row.names ? row.names(base) : base;
    const result = await outcome(generate({ module, names }), row.test);
    assert.notEqual(result, "pass", `${row.name}: "${row.test}" must fail`);
    assert.ok(
      result.includes(row.message),
      `${row.name}: the failure must say "${row.message}", it said: ${result}`,
    );
  });
}

test("a row that asks to be awaited is compared on its resolved value", async () => {
  const module = syntheticModule();
  const names = completeNames(module);
  names.read = {
    ...names.read,
    awaits: true,
    row: async (fixture) => fixture.level * 2,
  };
  assert.equal(await outcome(generate({ module, names }), ROW_TEST), "pass");
});

test("an empty variant list is refused before any test is registered", () => {
  assert.throws(
    () => generate({ module: syntheticModule(), names: {}, variants: [] }),
    /at least one fixture variant/,
  );
});

test("assertFrozenUnlessReasoned asserts frozen, or not frozen under a reason", () => {
  assert.doesNotThrow(() => assertFrozenUnlessReasoned(SHARED, {}, "shared"));
  assert.throws(
    () => assertFrozenUnlessReasoned({}, {}, "plain"),
    /plain must be frozen/,
  );
  assert.doesNotThrow(() =>
    assertFrozenUnlessReasoned({}, { notFrozen: "a copy" }, "plain"),
  );
  assert.throws(
    () => assertFrozenUnlessReasoned(SHARED, { notFrozen: "a copy" }, "shared"),
    /shared is stated not frozen \(a copy\)/,
  );
});
