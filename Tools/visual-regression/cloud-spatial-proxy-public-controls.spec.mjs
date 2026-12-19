import assert from "node:assert/strict";
import fs from "node:fs";
import { createHash } from "node:crypto";
import test from "node:test";
import ts from "typescript";
import {
  assertConstructorPath,
  assertSetterPath,
  controlMutation,
  defaults,
  loadControls,
  projected,
  selected,
  subject,
} from "./cloud-spatial-proxy-public-controls-support.mjs";

const keys = Object.keys(defaults);
const formedDefaults = {
  cloudSpatialProxyFormedMoments: false,
  cloudSpatialProxyFormedDomain: undefined,
};
const formedKeys = Object.keys(formedDefaults);
// Boolean dials added after the legacy baseline, admitted by name; the first
// three are pinned by their own specs (cloud-b3-guard-previews.spec.mjs,
// cloud-march-variant-ladder.spec.mjs). cloudSampledShape, the r8unorm shape
// volume for visible marches, has no spec of its own: only the loop below
// pins it present, boolean and off.
const laterKeys = [
  "cloudOwnedMaterialClock",
  "cloudFixedQualityMarch",
  "cloudSingleDeckSpecialization",
  "cloudSampledShape",
];
// The synoptic weather, toroidal clipmap, checkerboard march and scheduled
// shadow dials, each off (the synoptic time scale is 1 until evolution is on).
const intakeDefaults = {
  cloudSynopticEvolution: false,
  cloudSynopticTimeScale: 1.0,
  cloudToroidalClipmap: false,
  cloudCheckerboardMarch: false,
  cloudShadowScheduling: false,
};
const intakeKeys = Object.keys(intakeDefaults);
const regionalDefaults = {
  cloudRegionalCoverage: false,
  cloudRegionalCondensate: false,
  cloudRegionalFormationGuide: false,
  cloudFormationTopRelief: 0,
  cloudWeatherTimeBracket: false,
  cloudWeatherCoupling: false,
  regionalWeatherSource: undefined,
};
const regionalKeys = Object.keys(regionalDefaults);
// The wind-tensor debug overlay mode (0 off, 1 to 4 an overlay), read only by
// the cloud uniform packer, which ORs it into the quality flags.
const debugDefaults = { cloudDebugWindTensor: 0 };
const debugKeys = Object.keys(debugDefaults);
const currentDefaults = { ...defaults, ...formedDefaults };
const fixture = JSON.parse(
  fs.readFileSync(
    new URL(
      "./cloud-spatial-proxy-public-legacy-baseline.json",
      import.meta.url,
    ),
    "utf8",
  ),
);
const actual = await loadControls();
const { api } = actual;
const ranges = {
  cloudSpatialHlod: { valid: [false, true], invalid: [0, 1, "true", {}] },
  cloudSpatialImpostor: { valid: [false, true], invalid: [0, 1, "true", {}] },
  cloudSpatialProxyJointDecks: {
    valid: [false, true],
    invalid: [0, 1, "true", {}],
  },
  cloudSpatialProxyWidth: {
    valid: [128, 256, 512, 1024],
    invalid: [0, 127, 129, 2048, NaN, Infinity, "256"],
  },
  cloudSpatialProxyHeightSamples: {
    valid: [4, 8, 16],
    invalid: [0, 3, 5, 32, NaN, Infinity, "8"],
  },
  cloudSpatialProxyRowsPerFrame: {
    valid: [1, 8, 512],
    invalid: [0, -1, 513, 1.5, NaN, Infinity, "8"],
  },
  cloudSpatialProxyHlodSteps: {
    valid: [2, 4, 16],
    invalid: [0, 1, 17, 2.5, NaN, Infinity, "4"],
  },
  cloudSpatialProxyMinDistance: {
    valid: [0, 100000, 10000000, 0.5],
    invalid: [-1, 10000001, NaN, Infinity, -Infinity, "1"],
  },
  cloudSpatialProxyImpostorRatio: {
    valid: [2, 4, 32, 2.5],
    invalid: [1, 32.5, NaN, Infinity, -Infinity, "4"],
  },
};

function assertValidation(subjectApi, key, value) {
  assert.throws(
    () => projected(subjectApi, { [key]: value }),
    subjectApi.DeveloperError,
    "constructor must validate " + key,
  );
  const result = projected(subjectApi);
  const before = result.volumetric.experimental[key];
  assert.throws(
    () => {
      result.volumetric.experimental[key] = value;
    },
    subjectApi.DeveloperError,
    "setter must validate " + key,
  );
  assert.equal(
    result.volumetric.experimental[key],
    before,
    "rejected setter must retain previous value",
  );
}

test("nine defaults survive actual constructor, collection flattening and RootOptions", () => {
  const result = projected(api);
  assert.deepEqual(result.options, currentDefaults);
  const namespace = Object.getOwnPropertyDescriptor(
    result.volumetric,
    "experimental",
  );
  assert.equal(namespace.enumerable, false);
  assert.equal(namespace.writable, false);
  for (const key of keys) {
    const descriptor = Object.getOwnPropertyDescriptor(
      result.volumetric.experimental,
      key,
    );
    assert.equal(descriptor.enumerable, true, key);
    assert.equal(typeof descriptor.get, "function", key);
    assert.equal(typeof descriptor.set, "function", key);
    assert.equal(result.config[key], defaults[key], key);
  }
  assert(Object.isFrozen(result.options));
});

for (const key of keys) {
  test("actual public constructor reaches RootOptions: " + key, () =>
    assertConstructorPath(api, key),
  );
  test("actual public setter reaches RootOptions: " + key, () =>
    assertSetterPath(api, key),
  );
  test("actual public value bounds: " + key, () => {
    for (const value of ranges[key].valid) {
      const result = projected(api, { [key]: value });
      assert.equal(result.options[key], value);
      result.volumetric.experimental[key] = value;
      assert.equal(
        api.cloudSpatialProxyRootOptions(
          result.collection._resolveVolumetricConfig(),
        )[key],
        value,
      );
    }
    for (const value of ranges[key].invalid) assertValidation(api, key, value);
  });
}

test("nine original and two formed keys are isolated; legacy core and experimental behavior is preserved", () => {
  const volumetric = new api.CloudVolumetrics();
  assert.deepEqual(Object.keys(volumetric), fixture.coreOwnKeys);
  assert.deepEqual(
    JSON.parse(JSON.stringify(volumetric)),
    fixture.coreDefaults,
  );
  const experimental = volumetric.experimental;
  const legacyKeys = Object.keys(fixture.experimentalDefaults);
  assert.deepEqual(
    Object.keys(experimental).filter(
      (key) =>
        !keys.includes(key) &&
        !formedKeys.includes(key) &&
        !laterKeys.includes(key) &&
        !intakeKeys.includes(key) &&
        !regionalKeys.includes(key) &&
        !debugKeys.includes(key),
    ),
    legacyKeys,
    "the legacy experimental keys, in order, and no unlisted key",
  );
  assert.deepEqual(
    Object.keys(experimental).filter(
      (key) =>
        !legacyKeys.includes(key) &&
        !formedKeys.includes(key) &&
        !laterKeys.includes(key) &&
        !intakeKeys.includes(key) &&
        !regionalKeys.includes(key) &&
        !debugKeys.includes(key),
    ),
    keys,
    "the spatial-proxy experimental keys, in order, and no unlisted key",
  );
  // A name on the later list must be a real dial: present, boolean, off.
  for (const key of laterKeys) {
    assert.ok(Object.keys(experimental).includes(key), key + ": present");
    assert.equal(typeof experimental[key], "boolean", key + ": boolean");
    assert.equal(experimental[key], false, key + ": defaults to false");
  }
  assert.deepEqual(
    Object.keys(experimental).filter((key) => intakeKeys.includes(key)),
    intakeKeys,
    "the intake's five experimental keys, in order: " + intakeKeys.join(", "),
  );
  for (const key of intakeKeys) {
    assert.equal(experimental[key], intakeDefaults[key], key + ": default");
  }
  for (const key of regionalKeys) {
    assert.equal(experimental[key], regionalDefaults[key], key);
  }
  for (const key of debugKeys) {
    assert.ok(Object.keys(experimental).includes(key), key + ": present");
    assert.equal(experimental[key], debugDefaults[key], key + ": off");
  }
  for (const key of legacyKeys) {
    assert.equal(experimental[key], fixture.experimentalDefaults[key], key);
    const descriptor = Object.getOwnPropertyDescriptor(experimental, key);
    assert.deepEqual(
      {
        enumerable: descriptor.enumerable,
        configurable: descriptor.configurable,
        get: typeof descriptor.get,
        set: typeof descriptor.set,
      },
      fixture.experimentalDescriptors[key],
      key,
    );
  }
  const configured = projected(api, {
    ...fixture.experimentalSelected,
    ...selected,
  });
  for (const [key, value] of Object.entries(fixture.experimentalSelected)) {
    assert.equal(configured.volumetric.experimental[key], value, key);
    assert.equal(configured.config[key], value, key);
  }
});

test("all original experimental descriptor bodies and JSDoc survive extraction", () => {
  const found = {};
  for (const relative of [
    "Scene/CloudVolumetrics.js",
    "Scene/CloudVolumetricCacheControls.ts",
  ]) {
    const source = subject(relative),
      parsed = ts.createSourceFile(
        relative,
        source,
        ts.ScriptTarget.Latest,
        true,
      );
    function inspect(node) {
      if (
        ts.isPropertyAssignment(node) &&
        node.name &&
        Object.hasOwn(
          fixture.descriptorSourceSha256,
          node.name.getText(parsed),
        ) &&
        ts.isObjectLiteralExpression(node.initializer)
      ) {
        const names = node.initializer.properties.map((property) =>
          property.name?.getText(parsed),
        );
        if (
          names.includes("get") &&
          names.includes("set") &&
          names.includes("enumerable")
        ) {
          const key = node.name.getText(parsed);
          assert(
            !Object.hasOwn(found, key),
            "unique actual legacy descriptor: " + key,
          );
          found[key] = createHash("sha256")
            .update(
              node
                .getFullText(parsed)
                .replace(/:\s*(?:boolean|number)(?=[,)])/g, "")
                .replace(/\s/g, ""),
            )
            .digest("hex");
        }
      }
      ts.forEachChild(node, inspect);
    }
    inspect(parsed);
  }
  assert.deepEqual(found, fixture.descriptorSourceSha256);
});

test("all 89 original constructor assignments survive unchanged", () => {
  const parsed = ts.createSourceFile(
    "CloudVolumetrics.js",
    subject("Scene/CloudVolumetrics.js"),
    ts.ScriptTarget.Latest,
    true,
  );
  const owner = parsed.statements.find(
    (node) =>
      ts.isClassDeclaration(node) && node.name?.text === "CloudVolumetrics",
  );
  const constructor = owner.members.find(ts.isConstructorDeclaration);
  const assignments = constructor.body.statements
    .filter(
      (node) =>
        ts.isExpressionStatement(node) &&
        ts.isBinaryExpression(node.expression) &&
        node.expression.operatorToken.kind === ts.SyntaxKind.EqualsToken,
    )
    .map((node) => node.getText(parsed).replace(/\s/g, ""));
  const legacy = assignments.filter(
    (text) =>
      ![...laterKeys, ...intakeKeys, ...debugKeys].some((key) =>
        text.startsWith(`experimental.${key}=`),
      ),
  );
  assert.deepEqual(
    assignments.filter((text) =>
      debugKeys.some((key) => text.startsWith(`experimental.${key}=`)),
    ),
    debugKeys.map(
      (key) =>
        `experimental.${key}=options.experimental?.${key}??${debugDefaults[key]};`,
    ),
    "the debug overlay's constructor assignment",
  );
  assert.deepEqual(
    assignments.filter((text) =>
      intakeKeys.some((key) => text.startsWith(`experimental.${key}=`)),
    ),
    intakeKeys.map(
      (key) =>
        `experimental.${key}=options.experimental?.${key}??${key === "cloudSynopticTimeScale" ? "1.0" : "false"};`,
    ),
    "the intake's five constructor assignments: " + intakeKeys.join(", "),
  );
  assert.deepEqual(
    legacy,
    fixture.constructorAssignments,
    "the 89 legacy constructor assignments, and no unlisted one",
  );
});

test("actual query and producer budgets receive the validated public controls", () => {
  const options = projected(api, selected).options;
  const query = new Float32Array(12);
  api.writeCloudSpatialProxyQuery(query, true, options, 11, 1024);
  assert.deepEqual([...query], [1, 1, 1, 9, 234567, 7.5, 11, 1024, 0, 0, 0, 0]);
  assert.equal(api.cloudSpatialProxyWidth(options), 1024);
  assert.equal(api.cloudSpatialProxyHeightSamples(options), 16);
  assert.equal(api.cloudSpatialProxyRows(options, 512), 11);
  assert.equal(
    api.cloudSpatialProxyRows(
      projected(api, { cloudSpatialProxyRowsPerFrame: 512 }).options,
      64,
    ),
    64,
  );
  for (const steps of [2, 16]) {
    api.writeCloudSpatialProxyQuery(
      query,
      true,
      projected(api, { cloudSpatialProxyHlodSteps: steps }).options,
      1,
      128,
    );
    assert.equal(query[3], steps);
  }
  assert.equal(
    projected(api, selected).volumetric.cloudQuality,
    projected(api).volumetric.cloudQuality,
  );
});

test("ignored constructor mutants fail the same real collection predicate for all nine controls", async () => {
  for (const key of keys) {
    const mutant = await loadControls([
      controlMutation(key, "ignored-constructor"),
    ]);
    assert.throws(
      () => assertConstructorPath(mutant.api, key),
      assert.AssertionError,
      key,
    );
  }
});

test("non-enumerable mutants fail the same real collection predicate for all nine controls", async () => {
  for (const key of keys) {
    const mutant = await loadControls([controlMutation(key, "nonenumerable")]);
    assert.throws(
      () => assertConstructorPath(mutant.api, key),
      assert.AssertionError,
      key,
    );
  }
});

test("inert setter mutants fail the same real setter predicate for all nine controls", async () => {
  for (const key of keys) {
    const mutant = await loadControls([controlMutation(key, "inert-setter")]);
    assert.throws(
      () => assertSetterPath(mutant.api, key),
      assert.AssertionError,
      key,
    );
  }
});

test("inert numeric validators fail the same actual out-of-range predicate", async () => {
  const file = "Scene/CloudSpatialProxyControls.ts",
    source = subject(file);
  const parsed = ts.createSourceFile(
    file,
    source,
    ts.ScriptTarget.Latest,
    true,
  );
  for (const [name, key, value] of [
    ["checkChoice", "cloudSpatialProxyWidth", 129],
    ["checkRange", "cloudSpatialProxyRowsPerFrame", 0],
  ]) {
    const declaration = parsed.statements.find(
      (node) => ts.isFunctionDeclaration(node) && node.name?.text === name,
    );
    const branch = declaration.body.statements.find((node) =>
      ts.isIfStatement(node),
    );
    assert(branch);
    const mutation = {
      file,
      before: branch.getText(parsed),
      after: "if (false) " + branch.thenStatement.getText(parsed),
    };
    const mutant = await loadControls([mutation]);
    assert.throws(
      () => assertValidation(mutant.api, key, value),
      assert.AssertionError,
      key,
    );
  }
});

test("new Scene owners reject an undeclared backend import before execution", async () => {
  const mutation = {
    file: "Scene/CloudSpatialProxyControls.ts",
    before: 'import { Check, DeveloperError } from "@cesium/core";',
    after:
      'import { Check, DeveloperError } from "@cesium/core";\nimport "../Renderer/WebGPU/WebGPUCloudSpatialProxyRootOptions.js";',
  };
  await assert.rejects(
    loadControls([mutation]),
    /fail-closed actual Scene import census/,
  );
});

test("actual dependency graph contains both new Scene owners and real collection/RootOptions/query", () => {
  for (const relative of [
    "Scene/CloudVolumetrics.js",
    "Scene/CloudCollection.js",
    "Scene/CloudVolumetricCacheControls.ts",
    "Scene/CloudSpatialProxyControls.ts",
    "Renderer/WebGPU/WebGPUCloudSpatialProxyRootOptions.ts",
    "Renderer/WebGPU/WebGPUCloudSpatialProxyQuery.ts",
    "Renderer/WebGPU/WebGPUCloudSpatialProxyMaterial.ts",
    "../../core/Source/Check.js",
    "../../core/Source/DeveloperError.js",
  ])
    assert(actual.loaded.has(relative), relative);
});

test("actual release pragma stripping preserves own accessors, defaults and all public paths", async () => {
  const production = await loadControls([], { release: true });
  for (const relative of [
    "Scene/CloudVolumetrics.js",
    "Scene/CloudVolumetricCacheControls.ts",
    "Scene/CloudSpatialProxyControls.ts",
  ])
    assert(production.stripped.has(relative), relative);
  assert.deepEqual(projected(production.api).options, currentDefaults);
  for (const key of keys) {
    assertConstructorPath(production.api, key);
    assertSetterPath(production.api, key);
    assert.equal(
      Object.getOwnPropertyDescriptor(
        projected(production.api).volumetric.experimental,
        key,
      ).enumerable,
      true,
    );
  }
  const volumetric = new production.api.CloudVolumetrics();
  assert.deepEqual(
    JSON.parse(JSON.stringify(volumetric)),
    fixture.coreDefaults,
  );
  for (const [key, value] of Object.entries(fixture.experimentalDefaults))
    assert.equal(volumetric.experimental[key], value, key);
  const options = projected(production.api, selected).options;
  const query = new Float32Array(12);
  production.api.writeCloudSpatialProxyQuery(query, true, options, 11, 1024);
  assert.deepEqual([...query], [1, 1, 1, 9, 234567, 7.5, 11, 1024, 0, 0, 0, 0]);
});

test("formed controls are isolated, default OFF and domain unset", () => {
  assert.equal(keys.length, 9);
  const value = projected(api);
  for (const key of formedKeys) {
    assert.equal(value.options[key], formedDefaults[key]);
    assert.equal(value.config[key], formedDefaults[key]);
    assert.equal(value.volumetric.experimental[key], formedDefaults[key]);
  }
  const domain = [0, 0, 0.25, 0.25];
  value.volumetric.experimental.cloudSpatialProxyFormedMoments = true;
  value.volumetric.experimental.cloudSpatialProxyFormedDomain = domain;
  const options = api.cloudSpatialProxyRootOptions(
    value.collection._resolveVolumetricConfig(),
  );
  assert.equal(options.cloudSpatialProxyFormedMoments, true);
  assert.deepEqual(options.cloudSpatialProxyFormedDomain, domain);
  for (const key of keys) assert.equal(options[key], defaults[key], key);
});
