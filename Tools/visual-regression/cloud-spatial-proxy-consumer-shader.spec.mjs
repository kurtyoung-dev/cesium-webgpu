import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import {
  load,
  fixture,
  naga,
  here,
  captureArtifacts,
} from "./cloud-spatial-proxy-consumer-shader-support.mjs";
import {
  runtime,
  compile,
  vec,
  vec2,
  vec4,
  laneValues,
} from "./cloud-spatial-proxy-consumer-wgsl-eval.mjs";
function writeArtifact(target, data) {
  if (captureArtifacts) fs.writeFileSync(target, data);
}
const api = await load();
const variants = ["base", "typed", "population", "wind", "joint"];
const zero = () => vec4(0, 0, 0, 0);
function shade(program, kind = "base", changes = {}) {
  const cloud = {
    planetRadius: 6378137,
    planetPolarRadius: 6356752,
    encodedCameraHigh: vec(7378137, 0, 0),
    encodedCameraLow: vec(0, 0, 0),
    cameraPosition: vec(7378137, 0, 0),
    cameraGeodeticHeight: 1000000,
    cloudLayerBottom: 1500,
    cloudLayerTop: 12000,
    deckBoundsLow: vec2(1500, 12000),
    deckBoundsMid: vec2(1500, 12000),
    deckBoundsHigh: vec2(1500, 12000),
    inverseProjection: [vec4(1, 0, 0, 0), vec4(0, 1, 0, 0)],
    inverseView: [zero(), zero(), vec4(1, 0, 0, 0)],
    resolution: vec2(2, 1),
    puffSize: 1,
    absorptionCoeff: 0.001,
    profileExtinction: 1,
    maxRayDistance: 0,
    nearPlane: 1,
    farPlane: 1e8,
    sunDirection: vec(1, 0, 0),
    qualityFlags: 3 << 4,
    powderStrength: 0.4,
    cloudBaseColor: vec(0.5, 0.6, 0.7),
    cloudTopColor: vec(0.9, 0.95, 1),
    ambientIntensity: 0.2,
    ambientFloor: 0.05,
    skyAmbientColor: vec(0.2, 0.3, 0.5),
    groundAmbientColor: vec(0.1, 0.12, 0.15),
    sunIntensity: 1,
    silverLiningIntensity: 0.2,
    isotropicFloor: 0.01,
    phaseG1: 0.7,
    phaseG2: -0.2,
    phaseBlend: 0.8,
    genusPhaseDelta: 0,
    msDecayA: 0.5,
    msDecayB: 0.5,
    msDecayC: 0.85,
  };
  if (kind === "joint") {
    cloud.deckBoundsLow = vec2(1500, 3000);
    cloud.deckBoundsMid = vec2(4500, 6000);
    cloud.deckBoundsHigh = vec2(7500, 9000);
  }
  const frame = {
    options: vec4(1, 1, 0, 4),
    parameters: vec4(0, 4, 8, 128),
    reserved: zero(),
  };
  const observed = {
    loads: [],
    scattering: [],
    resolved: [],
    detailed: 0,
    macro: 0,
  };
  const globals = {
    cloud,
    cloudSpatialProxyFrame: frame,
    cloudSpatialProxyTexture: {},
    true: true,
    false: false,
    PI: Math.PI,
    CLOUD_DENSITY_WORLD_TO_NOISE: 0.0001,
    QF_OCTAVES_SHIFT: 4,
    QF_AMBIENT_LUT: 1 << 20,
    cloudSpatialJointActive: false,
    cloudSpatialJointBlend: 0,
    cloudSpatialJointRays: Array.from({ length: 3 }, () => ({})),
    ...changes,
  };
  const constructors = {};
  for (const match of program.source.matchAll(
    /struct\s+(\w+)\s*\{([^}]+)\}/g,
  )) {
    const fields = [
      ...match[2].matchAll(/(?:@\w+(?:\([^)]*\))?\s*)*(\w+)\s*:\s*[^,;]+[,;]/g),
    ].map((v) => v[1]);
    constructors[match[1]] = (...args) =>
      Object.fromEntries(fields.map((name, i) => [name, args[i] ?? 0]));
  }
  globals.__zero = (name) => constructors[name]?.() ?? 0;
  globals.__functions = {
    ...constructors,
    highPrecisionEnabled: () => true,
    multiDeckEnabled: () => kind === "joint",
    genusForwardG: () => cloud.phaseG1,
    cloudMorphologyCoordinateAtRelative: (v) => v,
    cloudDensityCoordinatesAtRelative: (v) => v,
    cloudMacroSampleAt: () => {
      observed.macro++;
      return {
        profileHeight: 0.5,
        material: { fibrePhase: vec4(0, 0, 0, 0.8) },
      };
    },
    textureDimensions: (_texture, level = 0) =>
      vec2(Math.max(1, 128 >> level), Math.max(1, 64 >> level)),
    textureNumLayers: () =>
      kind === "joint" ? 6 : kind === "population" ? 2 : 3,
    textureLoad: (_texture, pixel, layer, level) => {
      observed.loads.push({ pixel: laneValues(pixel), layer, level });
      if (globals.zeroField) return zero();
      if (kind !== "joint" && layer === 1) return vec4(0.05, 0.05, 0.04, 0.07);
      const d = kind === "joint" && layer >= 3 ? 0.1 * (6 - layer) : 0.2;
      return vec4(d * 0.5, d * d * 0.5, d * d * d * 0.5, 0.5);
    },
    cloudLocalSunlight: () => vec(1, 0.9, 0.8),
    cloudLocalDaylight: () => 1,
    specialShadeTint: () => vec(1, 1, 1),
    cloudResolveDeck: (
      _origin,
      _ray,
      _sun,
      start,
      end,
      bottom,
      top,
      color,
      transmission,
      distance,
      altitude,
    ) => {
      observed.resolved.push({
        start,
        end,
        bottom,
        top,
        color,
        transmission,
        distance,
        altitude,
      });
      const opacity = 1 - transmission;
      return vec4(
        color.x / opacity,
        color.y / opacity,
        color.z / opacity,
        opacity,
      );
    },
    integrateCloudViewDetailed: () => {
      observed.detailed++;
      return { radiance: vec(0.11, 0.22, 0.33), alpha: 0.44 };
    },
  };
  const names = [
    "cloudSpatialProxyReadFrame",
    "cloudSpatialProxyDimensions",
    "cloudSpatialProxyLoad",
    "cloudSpatialProxyPixel",
    "cloudSpatialProxyLevel",
    "cloudSpatialProxyMoments",
    "cloudSpatialProxyNodes",
    "cloudSpatialProxyFirstMoment",
    "cloudSpatialProxyCentroid",
    "cloudSpatialProxyCellSize",
    "cloudSpatialProxyResolutionWeight",
    "cloudSpatialProxyCellAtLatitude",
    "cloudSpatialProxyPolicy",
    "cloudSpatialProxyWeight",
    "cloudSpatialProxyForRay",
    "cloudSpatialProxySunDepth",
    "cloudSpatialProxyTransfer",
    "cloudSpatialProxyUnsupportedDecks",
    "cloudSpatialProxySource",
    "cloudSpatialProxyIntegrateDeck",
    "cloudSpatialProxyView",
    "cloudSpatialProxyBlend",
    "integrateCloudView",
    "cloudSpatialProxyAmbientColors",
    "cloudShellAxes",
    "ellipsoidShellHeightFractionRTE",
    "rayEllipsoidIntersectRTE",
    "cloudViewPixelFootprint",
    "cloudDistantDensityWeight",
    "cloudMomentTransmittance",
    "effectiveAbsorption",
  ];
  if (kind === "joint")
    names.push(
      "cloudSpatialJointConditional",
      "cloudSpatialJointTransfer",
      "cloudSpatialProxyPrepareJoint",
      "cloudSpatialProxyJointForDeck",
    );
  if (kind === "population" || kind === "wind")
    names.push("cloudPopulationUnionBounds");
  const executable = program.source.replace(
    "((p.x % size.x) + size.x) % size.x",
    "wrapPixel(p.x, size.x)",
  );
  globals.__functions.wrapPixel = (x, w) => ((x % w) + w) % w;
  runtime(executable, globals, names);
  const actualScatter = compile(executable, "multiScatterLight", globals);
  runtime(executable, globals, ["hgPhase"]);
  globals.__functions.multiScatterLight = (...args) => {
    observed.scattering.push(args);
    return actualScatter(...args);
  };
  const ray = vec(-1, 0, 0),
    origin = cloud.cameraPosition;
  const run = (sceneDepth = 1) =>
    globals.__functions.integrateCloudView(
      origin,
      ray,
      sceneDepth,
      vec(-7378137, 0, 0),
      vec(0, 0, 0),
      0.5,
    );
  return {
    globals,
    cloud,
    frame,
    observed,
    run,
    functions: globals.__functions,
  };
}

test("actual assembled vertex/view/mask basic, typed, population, wind and joint programs validate and reflect explicit default-device layouts", async () => {
  const validator = await naga();
  for (const variant of variants) {
    const f = fixture(api, variant),
      program = api.cloudSpatialProxyConsumerProgram(f.r);
    assert.ok(program, variant);
    const reflection = JSON.parse(validator.validate_wgsl(program.source));
    writeArtifact(
      path.join(here, "naga-consumer-" + variant + ".json"),
      JSON.stringify(reflection, null, 2),
    );
    writeArtifact(
      path.join(here, "assembled-consumer-" + variant + ".wgsl"),
      program.source,
    );
    assert.deepEqual(
      reflection.bindings.map((v) => v.group + ":" + v.binding).sort(),
      program.bindings.map((v) => v.group + ":" + v.binding).sort(),
    );
    assert.ok(program.sampledTextures <= 16 && program.storageBuffers <= 8);
    for (const reflected of reflection.bindings) {
      const layout = program.bindings.find(
        (v) => v.group === reflected.group && v.binding === reflected.binding,
      ).entry;
      if (reflected.minBindingSize !== undefined)
        assert.equal(layout.buffer.minBindingSize, reflected.minBindingSize);
      if (reflected.viewDimension)
        assert.equal(layout.texture.viewDimension, reflected.viewDimension);
    }
    assert.equal(
      program.bindings.find((v) => v.binding === 27).entry.texture.sampleType,
      "unfilterable-float",
    );
    assert.equal(
      program.bindings.find((v) => v.binding === 28).entry.buffer
        .minBindingSize,
      48,
    );
    assert.ok(!program.bindings.some((v) => v.entry.storageTexture));
    f.p.destroy();
    f.ack();
  }
});

test("real admitted positive basic and population field rays reach source lighting, manual texture loads, optical integration and final view output", () => {
  for (const kind of ["base", "typed", "population", "wind"]) {
    const f = fixture(api, kind),
      program = api.cloudSpatialProxyConsumerProgram(f.r),
      state = shade(program, kind === "typed" ? "base" : kind);
    const result = state.run();
    assert.ok(result.alpha > 0 && result.alpha < 1, kind + " opacity");
    assert.ok(
      result.radiance.x > 0 && result.radiance.y > 0 && result.radiance.z > 0,
    );
    assert.equal(
      state.observed.detailed,
      0,
      "fully admitted field bypasses detailed march",
    );
    assert.ok(
      state.observed.loads.length >= 8,
      "actual manual bilinear/trilinear lookup executes",
    );
    assert.ok(
      state.observed.scattering.length >= 1,
      "current detailed scattering law is reached",
    );
    for (const args of state.observed.scattering) {
      assert.equal(args[2], state.cloud.powderStrength);
      if (kind !== "base")
        assert.ok(
          Math.abs(args[4] - 0.7) < 1e-12,
          "actual packed material phase forwarded",
        );
    }
  }
});

test("missing, zero, clipped, oblique, inside-shell and unsupported solar field rays retain exact detailed premultiplied RGBA", () => {
  const program = api.cloudSpatialProxyConsumerProgram(fixture(api).r);
  const cases = [
    (s) => (s.frame.options.x = 0),
    (s) => (s.globals.zeroField = true),
    (s) => (s.cloud.maxRayDistance = 100),
    (s) => (s.cloud.cameraGeodeticHeight = 5000),
    (s) => (s.cloud.sunDirection = vec(0, 1, 0)),
    (s) => (s.functions.cloudSpatialProxyWeight = () => vec2(0, 0)),
  ];
  for (const change of cases) {
    const s = shade(program);
    change(s);
    const result = s.run();
    assert.deepEqual(result, { radiance: vec(0.11, 0.22, 0.33), alpha: 0.44 });
    assert.equal(s.observed.detailed, 1);
  }
  const oblique = shade(program);
  const rejected = oblique.functions.cloudSpatialProxyForRay(
    vec(0, 1, 0),
    988000,
    998500,
    998500,
    1500,
    12000,
  );
  assert.equal(rejected.blend, 0);
});

test("actual partial field blend shares exactly one weight between premultiplied radiance and opacity", () => {
  const program = api.cloudSpatialProxyConsumerProgram(fixture(api).r),
    state = shade(program);
  state.frame.parameters.x = 993250 / 1.125;
  const proxy = state.functions.cloudSpatialProxyView(
    state.cloud.cameraPosition,
    vec(-1, 0, 0),
    1,
  );
  assert.ok(proxy.blend > 0 && proxy.blend < 1);
  const result = state.run();
  const detailed = vec4(0.11, 0.22, 0.33, 0.44),
    expected = state.functions.cloudSpatialProxyBlend(
      detailed,
      proxy.color,
      proxy.blend,
    );
  assert.deepEqual(
    laneValues(
      vec4(
        result.radiance.x,
        result.radiance.y,
        result.radiance.z,
        result.alpha,
      ),
    ),
    laneValues(expected),
  );
  assert.equal(state.observed.detailed, 1);
});

test("joint own/prefix fields use actual conditional transport and never reinterpret a moment plane as packed material", () => {
  const f = fixture(api, "joint"),
    program = api.cloudSpatialProxyConsumerProgram(f.r),
    state = shade(program, "joint");
  const result = state.run();
  assert.ok(result.alpha > 0 && result.radiance.x > 0);
  assert.equal(state.observed.detailed, 0);
  assert.ok(state.observed.loads.some((v) => v.layer === 5));
  assert.ok(
    state.observed.macro > 0,
    "joint shading follows detailed material evaluation",
  );
  assert.ok(state.observed.scattering.every((args) => args[4] === 0.8));
});

test("unsupported recipes retain the detailed route and resource ceilings fail closed on actual reflected resources", () => {
  for (const option of [
    "cloudSpatialProxyProfiles",
    "cloudSpatialProxyRegion",
    "cloudSpatialProxyResidency",
    "cloudSpatialProxyPages",
    "cloudSpatialProxyTransition",
    "cloudSpatialProxyCurvedTransport",
  ]) {
    const f = fixture(api);
    f.r.options[option] = true;
    assert.equal(api.cloudSpatialProxyConsumerProgram(f.r), null, option);
  }
  const f = fixture(api);
  f.d.limits.maxSampledTexturesPerShaderStage = 8;
  assert.equal(api.cloudSpatialProxyConsumerProgram(f.r), null);
});

test("inert field selection, inverse-alpha output and bypassed solar guard mutants are detected by executable production functions", async () => {
  const mutants = [
    [
      "selection",
      (text) =>
        text.replace(
          "if (!distant.valid || distant.blend <= 0.0)",
          "if (true || !distant.valid || distant.blend <= 0.0)",
        ),
      (s) => assert.equal(s.observed.detailed, 0),
    ],
    [
      "inverse alpha",
      (text) =>
        text.replace("resolved.rgb * resolved.a", "resolved.rgb / resolved.a"),
      (s) => {
        const resolved = s.observed.resolved[0];
        assert.ok(Math.abs(s.runResult.radiance.x - resolved.color.x) < 1e-10);
      },
    ],
    [
      "solar admission",
      (text) =>
        text
          .replace("if (cosine < .25)", "if (false && cosine < .25)")
          .replace(
            "if (exit.y <= 0.0 || (ground.x > 0.0",
            "if (false && (exit.y <= 0.0 || (ground.x > 0.0",
          )
          .replace(
            "abs(exit.y - planar) > max(10.0, .02 * exit.y))",
            "abs(exit.y - planar) > max(10.0, .02 * exit.y)))",
          ),
      (s) => {
        s.cloud.sunDirection = vec(0, 1, 0);
        assert.deepEqual(s.run(), {
          radiance: vec(0.11, 0.22, 0.33),
          alpha: 0.44,
        });
      },
    ],
  ];
  for (const [name, mutate, check] of mutants) {
    const changed = await load((text, file) =>
      file.endsWith(".wgsl") ? mutate(text) : text,
    );
    const f = fixture(changed),
      program = changed.cloudSpatialProxyConsumerProgram(f.r),
      state = shade(program);
    state.runResult = state.run();
    let failure;
    try {
      check(state);
    } catch (error) {
      failure = error;
    }
    assert.equal(
      failure?.name,
      "AssertionError",
      name + " must fail numerically, not by parser error",
    );
    assert.equal(failure?.code, "ERR_ASSERTION");
    writeArtifact(
      path.join(here, "mutant-consumer-" + name.replaceAll(" ", "-") + ".json"),
      JSON.stringify(
        {
          name,
          message: failure.message,
          actual: failure.actual,
          expected: failure.expected,
          radiance: laneValues(state.runResult.radiance),
          alpha: state.runResult.alpha,
          detailedCalls: state.observed.detailed,
          sourceLightingCalls: state.observed.scattering.length,
        },
        null,
        2,
      ),
    );
  }
});

test("impostor uses one lighting sample and radial lookup remains distinct from ellipsoid-normal weather coordinates", () => {
  const program = api.cloudSpatialProxyConsumerProgram(fixture(api).r),
    impostor = shade(program);
  impostor.frame.options.y = 0;
  impostor.frame.options.z = 1;
  const result = impostor.run();
  assert.ok(result.alpha > 0);
  assert.equal(impostor.observed.scattering.length, 1);
  const radial = shade(program),
    axis = 7378137 / Math.sqrt(2);
  radial.cloud.encodedCameraHigh = vec(axis, 0, axis);
  radial.cloud.cameraPosition = vec(axis, 0, axis);
  const ray = vec(-1 / Math.sqrt(2), 0, -1 / Math.sqrt(2));
  const inner = radial.functions.rayEllipsoidIntersectRTE(
    ray,
    vec(-axis, 0, -axis),
    vec(0, 0, 0),
    radial.functions.cloudShellAxes(1500),
  );
  const outer = radial.functions.rayEllipsoidIntersectRTE(
    ray,
    vec(-axis, 0, -axis),
    vec(0, 0, 0),
    radial.functions.cloudShellAxes(12000),
  );
  const sampled = radial.functions.cloudSpatialProxyForRay(
    ray,
    outer.x,
    inner.x,
    inner.x,
    1500,
    12000,
  );
  assert.ok(sampled.blend > 0);
  assert.ok(
    Math.abs(sampled.uv.y - 0.25) < 1e-12,
    "producer field uses radial latitude",
  );
  const normalLatitude = Math.atan2(
    1 / (6356752 * 6356752),
    1 / (6378137 * 6378137),
  );
  assert.ok(
    Math.abs(sampled.uv.y - (0.5 - normalLatitude / Math.PI)) > 0.0005,
    "normal-weather latitude must not replace field latitude",
  );
  radial.functions.cloudSpatialProxyPixel(vec2(-1, 1000), vec2(128, 64), 0, 0);
  assert.deepEqual(radial.observed.loads.at(-1).pixel, [127, 63]);
});

test("emit and primary reuse stay outside the bounded consumer recipe", () => {
  for (const flag of [
    api.H.CLOUD_MARCH_EMIT_RECONSTRUCTION,
    api.H.CLOUD_PRIMARY_REUSE,
  ]) {
    const f = fixture(api);
    f.r.inputs.definesHi |= flag;
    assert.equal(api.cloudSpatialProxyConsumerProgram(f.r), null);
  }
});
