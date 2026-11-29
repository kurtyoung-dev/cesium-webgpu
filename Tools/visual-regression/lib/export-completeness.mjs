// export-completeness.mjs — the generated completeness tests of a default-
// configuration spec: every export of each loaded module, and every key of each
// exported object, has a reading or a stated reason, with the list taken from
// the module at run time.
// @purpose Register node:test completeness tests over loaded modules: each export needs a reading row, members or a reason (both directions), each exported object is read down to its own keys with frozenness asserted unless a reason says otherwise, each function key is called with its listed argument sets, and each reading row is run against every fixture variant (the first variant is a page that sets nothing).
// @status ACTIVE
//
// The table a spec hands over:
//
//   readings = {
//     <moduleName>: {
//       module,                         the loaded module namespace
//       names: {
//         <exportName>: { reason }      why the export has no reading, or
//         <exportName>: { row, <variant key>: value, ..., awaits? }
//                                       `row(fixture)` reads the value; it is
//                                       compared with the entry's value for
//                                       each variant (assert.equal; with
//                                       `awaits: true` the row's promise is
//                                       awaited first, otherwise a promise is
//                                       compared as it is), or
//         <exportName>: { label?, members: { <key>: member }, notFrozen? }
//                                       an object export read down to its keys
//       },
//     },
//   }
//
//   member = { value }                  a value key (assert.deepStrictEqual),
//          | { calls: [{ args, returns } | { args, throws }] }
//                                       a function key, called per argument set
//          | { reason }                 a function key with no call
//          (+ notFrozen: "<why>"        an object value that is not frozen)
//
// An object export (or an object-valued key) is frozen unless its entry states
// in `notFrozen` why it is not; then it must NOT be frozen. `resolveArgument`
// maps a listed argument to the one passed and `resolveReturn` a listed return
// to the value expected (both identity unless given). Each variant is
// `{ key, shown, fixture, fallback? }`: the row test reads `entry[key]`, or
// `entry[fallback]` when the entry has no value for that key.
//
// The test function is injected so the helper's own spec can run the generated
// tests and see them fail.

import assert from "node:assert/strict";

const identity = (value) => value;

/**
 * Asserts that `object` is frozen, or, when `entry.notFrozen` states why it
 * is not, that it is NOT frozen.
 */
export function assertFrozenUnlessReasoned(object, entry, shown) {
  if (typeof entry.notFrozen === "string" && entry.notFrozen.length > 0) {
    assert.equal(
      Object.isFrozen(object),
      false,
      `${shown} is stated not frozen (${entry.notFrozen})`,
    );
    return;
  }
  assert.equal(Object.isFrozen(object), true, `${shown} must be frozen`);
}

/** Reads every own key of one object export against its `members`. */
function assertObjectExport(exported, entry, label, resolve) {
  assertFrozenUnlessReasoned(exported, entry, label);
  const members = entry.members ?? {};
  const keys = Object.keys(exported).sort();
  const listed = Object.keys(members).sort();
  assert.deepEqual(
    keys.filter((key) => !listed.includes(key)),
    [],
    `${label}: keys with neither a value, calls nor a reason`,
  );
  assert.deepEqual(
    listed.filter((key) => !keys.includes(key)),
    [],
    `${label}: keys listed that the object does not have`,
  );
  for (const key of keys) {
    const member = members[key];
    if (typeof exported[key] === "function") {
      assert.ok(
        Array.isArray(member.calls) || typeof member.reason === "string",
        `${label}.${key}: a function needs calls or a reason`,
      );
      for (const call of member.calls ?? []) {
        const args = call.args.map(resolve.argument);
        const shown = `${label}.${key}(${JSON.stringify(call.args)})`;
        if ("throws" in call) {
          assert.throws(
            () => exported[key](...args),
            (error) => error.message === call.throws,
            `${shown} must refuse with "${call.throws}"`,
          );
        } else {
          assert.equal(
            exported[key](...args),
            resolve.returned(call.returns),
            `${shown} must return ${resolve.describeReturn(call.returns)}`,
          );
        }
      }
    } else {
      assert.ok("value" in member, `${label}.${key}: a value is needed`);
      if (exported[key] !== null && typeof exported[key] === "object") {
        assertFrozenUnlessReasoned(exported[key], member, `${label}.${key}`);
      }
      assert.deepStrictEqual(exported[key], member.value, `${label}.${key}`);
    }
  }
}

/**
 * Registers the completeness tests for `readings`, in this order: one test per
 * object export ("every key of the object export ..."), then per module one
 * test of its export list and one test per reading row.
 *
 * @param {object} options
 * @param {Function} options.test the node:test `test` function (or a collector)
 * @param {object} options.readings the table described in the header
 * @param {Array<{key: string, shown: string, fixture: Function, fallback?: string}>} options.variants
 * @param {(moduleName: string, name: string) => string} options.readingTitle the name of a reading row's test
 * @param {(arg: unknown) => unknown} [options.resolveArgument]
 * @param {(returns: unknown) => unknown} [options.resolveReturn]
 * @param {(returns: unknown) => string} [options.describeReturn] how a failing call names what it expected
 */
export function registerExportCompleteness({
  test,
  readings,
  variants,
  readingTitle,
  resolveArgument = identity,
  resolveReturn = identity,
  describeReturn = (returns) => JSON.stringify(returns),
}) {
  assert.ok(
    Array.isArray(variants) && variants.length > 0,
    "at least one fixture variant (a page that sets nothing) is needed",
  );
  const resolve = {
    argument: resolveArgument,
    returned: resolveReturn,
    describeReturn,
  };
  for (const [moduleName, { module, names }] of Object.entries(readings)) {
    for (const name of Object.keys(module)) {
      const exported = module[name];
      if (exported === null || typeof exported !== "object") {
        continue;
      }
      const entry = names[name] ?? {};
      const label = entry.label ?? `${moduleName}.${name}`;
      test(`every key of the object export ${moduleName}.${name} (${label}) has a reading`, () => {
        assertObjectExport(exported, entry, label, resolve);
      });
    }
  }
  for (const [moduleName, { module, names }] of Object.entries(readings)) {
    test(`every export of ${moduleName} has a reading row or a stated reason`, () => {
      const exported = Object.keys(module).sort();
      const listed = Object.keys(names).sort();
      assert.deepEqual(
        exported.filter((name) => !listed.includes(name)),
        [],
        `${moduleName}: exports with neither a row nor a reason`,
      );
      assert.deepEqual(
        listed.filter((name) => !exported.includes(name)),
        [],
        `${moduleName}: names listed that the module does not export`,
      );
      for (const [name, entry] of Object.entries(names)) {
        assert.ok(
          typeof entry.row === "function" ||
            typeof entry.members === "object" ||
            (typeof entry.reason === "string" && entry.reason.length > 0),
          `${moduleName}.${name}: a row, members or a reason`,
        );
      }
    });
    for (const [name, entry] of Object.entries(names)) {
      if (typeof entry.row !== "function") {
        continue;
      }
      test(readingTitle(moduleName, name), async () => {
        for (const variant of variants) {
          const expected =
            variant.key in entry || variant.fallback === undefined
              ? entry[variant.key]
              : entry[variant.fallback];
          const read = entry.row(variant.fixture());
          assert.equal(
            entry.awaits === true ? await read : read,
            expected,
            `${moduleName}.${name} ${variant.shown}`,
          );
        }
      });
    }
  }
}
