import {
  ShaderDefine,
  ShaderDefineHi,
  ShaderDefineExt,
  ShaderSourceId,
  defineKeyToNames,
  defineHiKeyToNames,
  resolveDefineBit,
  resolveDefineBitHi,
  resolveDefineBitExt,
} from "../../../Source/Renderer/WebGPU/WebGPUShaderDefines.js";

describe("Renderer/WebGPU/WebGPUShaderDefines", function () {
  // This module is pure data + two pure lookup functions. It needs no
  // GPU device, no scene context, and no async setup. The values below
  // are load-bearing: per the module's "add-only; never reorder or
  // remove" rule, a careless renumber would silently alias cached shader
  // modules across rebuilds. These assertions pin every bit and source
  // ID so an accidental reorder fails fast in CI.

  describe("ShaderDefine bitmask registry", function () {
    it("assigns each define a distinct single-bit value", function () {
      expect(ShaderDefine.GEODETIC_NORMAL).toBe(1 << 0);
      expect(ShaderDefine.DISABLE_DEPTH_DISTANCE).toBe(1 << 1);
      expect(ShaderDefine.SPLIT_ENABLED).toBe(1 << 2);
      expect(ShaderDefine.COMPRESSED_VERTICES).toBe(1 << 3);
      expect(ShaderDefine.DISTANCE_DISPLAY_CONDITION).toBe(1 << 4);
      expect(ShaderDefine.EYE_DISTANCE_TRANSLUCENCY).toBe(1 << 5);
      expect(ShaderDefine.EYE_DISTANCE_PIXEL_OFFSET).toBe(1 << 6);
      expect(ShaderDefine.EYE_DISTANCE_SCALING).toBe(1 << 7);
      expect(ShaderDefine.VS_THREE_POINT_DEPTH_CHECK).toBe(1 << 8);
      expect(ShaderDefine.MODEL_HAS_KHR_TEXTURES).toBe(1 << 9);
      expect(ShaderDefine.STOCHASTIC_DITHER_ALPHA).toBe(1 << 10);
      expect(ShaderDefine.STENCIL_PICK_WINNER).toBe(1 << 11);
      expect(ShaderDefine.MODEL_HAS_TEXCOORD_1).toBe(1 << 12);
      expect(ShaderDefine.MODEL_HAS_FEATURE_ID_0).toBe(1 << 13);
      expect(ShaderDefine.MATERIAL_APPLY).toBe(1 << 14);
      expect(ShaderDefine.LOG_DEPTH).toBe(1 << 15);
      expect(ShaderDefine.GLOBE_IMAGERY_REDUCED).toBe(1 << 16);
      expect(ShaderDefine.CAPTURE_MODE).toBe(1 << 17);
      expect(ShaderDefine.MODEL_HAS_METADATA).toBe(1 << 18);
      expect(ShaderDefine.MODEL_HAS_PROPERTY_TEXTURES).toBe(1 << 19);
      expect(ShaderDefine.MODEL_HAS_PROPERTY_TABLES).toBe(1 << 20);
      expect(ShaderDefine.METADATA_PICKING_ENABLED).toBe(1 << 21);
      expect(ShaderDefine.POINT_CLOUD_EDL_DEPTH).toBe(1 << 22);
      expect(ShaderDefine.MODEL_HAS_WGSL_CUSTOM_SHADER).toBe(1 << 23);
      expect(ShaderDefine.MODEL_HAS_WGSL_CUSTOM_VERTEX).toBe(1 << 24);
      expect(ShaderDefine.VOXEL_CUSTOM_SHADER_COLOR).toBe(1 << 25);
      expect(ShaderDefine.MODEL_SPLIT_ENABLED).toBe(1 << 26);
      expect(ShaderDefine.MODEL_HAS_COLOR).toBe(1 << 27);
      expect(ShaderDefine.MODEL_SILHOUETTE).toBe(1 << 28);
      expect(ShaderDefine.VOXEL_USER_CUSTOM_SHADER).toBe(1 << 29);
      expect(ShaderDefine.MODEL_METADATA_MAT_TRANSPORT).toBe(1 << 30);
    });

    it("pins every declared define (no unpinned additions)", function () {
      // The block above pins each bit by name. This count guard forces a
      // newly-added define to come with its own explicit pin: bump the
      // expected count here only after adding the matching expect() above.
      // Bits 0..30 inclusive => 31 entries.
      expect(Object.keys(ShaderDefine).length).toBe(31);
    });

    it("uses each bit exactly once (no aliasing)", function () {
      const bits = Object.values(ShaderDefine);
      const unique = new Set(bits);
      expect(unique.size).toBe(bits.length);
    });

    it("declares every value as a single power of two", function () {
      for (const bit of Object.values(ShaderDefine)) {
        // Power-of-two check: exactly one bit set.
        expect(bit & (bit - 1)).toBe(0);
        expect(bit).toBeGreaterThan(0);
      }
    });

    it("keeps all defines within the full Uint32 cache-key field", function () {
      // The cache key retains `(defines >>> 0)` in a safe 40-bit integer,
      // so all 32 Uint32 bits are available to the add-only registry.
      for (const bit of Object.values(ShaderDefine)) {
        expect(bit >>> 0).toBe(bit);
      }
    });

    it("is frozen (add-only registry cannot be mutated at runtime)", function () {
      expect(Object.isFrozen(ShaderDefine)).toBe(true);
    });
  });

  describe("ShaderSourceId registry", function () {
    it("assigns the documented stable numeric identity to each source", function () {
      expect(ShaderSourceId.GLOBE_TERRAIN).toBe(1);
      expect(ShaderSourceId.BILLBOARD_COLLECTION).toBe(2);
      expect(ShaderSourceId.BILLBOARD_COLLECTION_PICK).toBe(3);
      expect(ShaderSourceId.BILLBOARD_COLLECTION_SDF).toBe(4);
      expect(ShaderSourceId.POINT_PRIMITIVE_COLOR).toBe(5);
      expect(ShaderSourceId.POINT_PRIMITIVE_PICK).toBe(6);
      expect(ShaderSourceId.POLYLINE_COLLECTION).toBe(7);
      expect(ShaderSourceId.POLYLINE_COLLECTION_PICK).toBe(8);
      expect(ShaderSourceId.POLYLINE_ARROW).toBe(9);
      expect(ShaderSourceId.POLYLINE_DASH).toBe(10);
      expect(ShaderSourceId.POLYLINE_GLOW).toBe(11);
      expect(ShaderSourceId.POLYLINE_OUTLINE).toBe(12);
      expect(ShaderSourceId.CLOUD_COLLECTION).toBe(13);
      expect(ShaderSourceId.VOXEL_PRIMITIVE).toBe(14);
      expect(ShaderSourceId.WEATHER_PARTICLE_RENDER).toBe(15);
      expect(ShaderSourceId.WEATHER_PARTICLES_COMPUTE).toBe(16);
      expect(ShaderSourceId.ENVIRONMENT_SUN).toBe(17);
      expect(ShaderSourceId.ENVIRONMENT_MOON).toBe(18);
      expect(ShaderSourceId.VOLUMETRIC_FOG_COMPUTE).toBe(19);
      expect(ShaderSourceId.VOLUMETRIC_FOG_COMPOSITE).toBe(20);
      expect(ShaderSourceId.POINT_CLOUD).toBe(21);
      expect(ShaderSourceId.POINT_CLOUD_LOD).toBe(22);
      expect(ShaderSourceId.MODEL_PBR_COMPLETE).toBe(23);
      expect(ShaderSourceId.VECTOR_3DTILE_PRIMITIVE).toBe(24);
      expect(ShaderSourceId.VECTOR_3DTILE_POLYLINES).toBe(25);
      expect(ShaderSourceId.VECTOR_3DTILE_CLAMPED_POLYLINES).toBe(26);
      expect(ShaderSourceId.BUFFER_POINT_MATERIAL).toBe(27);
      expect(ShaderSourceId.BUFFER_POLYLINE_MATERIAL).toBe(28);
      expect(ShaderSourceId.BUFFER_POLYGON_MATERIAL).toBe(29);
      expect(ShaderSourceId.GROUND_PRIMITIVE).toBe(30);
      expect(ShaderSourceId.GROUND_POLYLINE).toBe(31);
      expect(ShaderSourceId.SKY_ATMOSPHERE).toBe(32);
      expect(ShaderSourceId.ELLIPSOID_PRIMITIVE).toBe(33);
      expect(ShaderSourceId.COMPUTE_INSTANCE_SCAFFOLD).toBe(34);
      expect(ShaderSourceId.COMPUTE_INSTANCE_RENDER).toBe(35);
      expect(ShaderSourceId.GAUSSIAN_SPLAT).toBe(36);
      expect(ShaderSourceId.STAR_FIELD_CATALOG).toBe(37);
      expect(ShaderSourceId.POINT_CLOUD_EDL_DEPTH).toBe(38);
      expect(ShaderSourceId.POINT_CLOUD_EDL_BLEND).toBe(39);
      expect(ShaderSourceId.FLOW_FIELD_RENDER).toBe(40);
      expect(ShaderSourceId.OCEAN_SURFACE).toBe(41);
      // Batch 821 (UP144-SNAP-WEBGPU-EDGES) added this entry without its pin;
      // caught by the count guard below on the suite's first Edge run since
      // (Batch 951). The registry addition itself was legitimate add-only.
      expect(ShaderSourceId.EDGE_EMITTER).toBe(42);
      expect(ShaderSourceId.PROCEDURAL_CLOUDS).toBe(43);
      expect(ShaderSourceId.CLOUD_PRIMARY_COMPOSITE).toBe(44);
      expect(ShaderSourceId.CLOUD_SPATIAL_PROXY_COLUMNS).toBe(45);
      expect(ShaderSourceId.CLOUD_SPATIAL_PROXY_MIPS).toBe(46);
      expect(ShaderSourceId.CLOUD_SPATIAL_PROXY_VIEW).toBe(47);
      // The FFT ocean compute modules sit in their own block, 64..70, above
      // the 1..47 run.
      expect(ShaderSourceId.OCEAN_INITIAL_SPECTRUM).toBe(64);
      expect(ShaderSourceId.OCEAN_TIME_SPECTRUM).toBe(65);
      expect(ShaderSourceId.OCEAN_TWIDDLE).toBe(66);
      expect(ShaderSourceId.OCEAN_IFFT).toBe(67);
      expect(ShaderSourceId.OCEAN_MERGE).toBe(68);
      expect(ShaderSourceId.OCEAN_STOCKHAM_IFFT).toBe(69);
      expect(ShaderSourceId.OCEAN_FOAM_ADVECT).toBe(70);
      // Later additions, each in the block of its feature.
      expect(ShaderSourceId.PROCEDURAL_WEATHER_MAP).toBe(48);
      expect(ShaderSourceId.OCEAN_SLOPE_MIP_SPD).toBe(71);
      expect(ShaderSourceId.WATER_CLIPMAP_BAKE).toBe(72);
      expect(ShaderSourceId.OCEAN_CDLOD_INDIRECT).toBe(73);
      expect(ShaderSourceId.WATER_UNDERWATER_GOD_RAYS).toBe(74);
      expect(ShaderSourceId.WATER_SHALLOW_SWE).toBe(75);
      expect(ShaderSourceId.AURORA_RENDER).toBe(96);
      expect(ShaderSourceId.VEGETATION_SCATTER).toBe(128);
      expect(ShaderSourceId.VEGETATION_RENDER).toBe(129);
    });

    it("pins every declared source ID (no unpinned additions)", function () {
      // As with the defines, this count guard forces a newly-added source
      // ID to come with its own explicit pin above. IDs 1..48, 64..75, 96,
      // 128 and 129, with 0 reserved => 63 entries.
      expect(Object.keys(ShaderSourceId).length).toBe(63);
    });

    it("reserves source ID 0 (no entry uses it)", function () {
      // ID 0 is intentionally unused so a cache key of zero is
      // distinguishable from "no source."
      expect(Object.values(ShaderSourceId)).not.toContain(0);
    });

    it("uses a unique ID per source (no collisions)", function () {
      const ids = Object.values(ShaderSourceId);
      const unique = new Set(ids);
      expect(unique.size).toBe(ids.length);
    });

    it("keeps every source ID within the 8-bit cache-key field", function () {
      // The cache key reserves its low byte for sourceId, and the cache
      // rejects callers outside this range rather than masking collisions.
      for (const id of Object.values(ShaderSourceId)) {
        expect(id & 0xff).toBe(id);
      }
    });

    it("is frozen (add-only registry cannot be mutated at runtime)", function () {
      expect(Object.isFrozen(ShaderSourceId)).toBe(true);
    });
  });

  describe("defineKeyToNames", function () {
    it("returns an empty array for a zero bitmask", function () {
      expect(defineKeyToNames(0)).toEqual([]);
    });

    it("returns the single matching name for a single bit", function () {
      expect(defineKeyToNames(ShaderDefine.GEODETIC_NORMAL)).toEqual([
        "GEODETIC_NORMAL",
      ]);
      expect(defineKeyToNames(ShaderDefine.LOG_DEPTH)).toEqual(["LOG_DEPTH"]);
    });

    it("expands a multi-bit mask in registry order", function () {
      const mask =
        ShaderDefine.GEODETIC_NORMAL |
        ShaderDefine.SPLIT_ENABLED |
        ShaderDefine.MATERIAL_APPLY;
      // Object.entries iterates in insertion order, so the returned
      // names follow the declaration order in the registry.
      expect(defineKeyToNames(mask)).toEqual([
        "GEODETIC_NORMAL",
        "SPLIT_ENABLED",
        "MATERIAL_APPLY",
      ]);
    });

    it("ignores bits that don't correspond to any define", function () {
      // Bit 31 is PERMANENTLY RESERVED (C11-149 — it was historically
      // aliased by the collections' noDepthTest pipeline-key fold and is
      // never claimable); it must not produce a name and must not throw.
      const mask = ShaderDefine.COMPRESSED_VERTICES | 0x80000000;
      expect(defineKeyToNames(mask)).toEqual(["COMPRESSED_VERTICES"]);
    });

    it("returns every name when all declared bits are set", function () {
      let mask = 0;
      for (const bit of Object.values(ShaderDefine)) {
        mask |= bit;
      }
      expect(defineKeyToNames(mask)).toEqual(Object.keys(ShaderDefine));
    });
  });

  describe("resolveDefineBit", function () {
    it("resolves a known flag name to its bit", function () {
      expect(resolveDefineBit("GEODETIC_NORMAL")).toBe(
        ShaderDefine.GEODETIC_NORMAL,
      );
      expect(resolveDefineBit("DISABLE_DEPTH_DISTANCE")).toBe(
        ShaderDefine.DISABLE_DEPTH_DISTANCE,
      );
      expect(resolveDefineBit("LOG_DEPTH")).toBe(ShaderDefine.LOG_DEPTH);
    });

    it("returns undefined for an unknown flag name", function () {
      expect(resolveDefineBit("NOT_A_REAL_DEFINE")).toBeUndefined();
    });

    it("is the inverse of defineKeyToNames for each single define", function () {
      for (const [name, bit] of Object.entries(ShaderDefine)) {
        expect(resolveDefineBit(name)).toBe(bit);
        expect(defineKeyToNames(bit)).toEqual([name]);
      }
    });
  });

  describe("ShaderDefineHi registry (C11-149 hi-word widening)", function () {
    it("pins the probe entry to hi-word bit 0", function () {
      expect(ShaderDefineHi.HI_WORD_PROBE).toBe(1 << 0);
    });

    it("pins enhanced ocean to hi-word bit 1", function () {
      expect(ShaderDefineHi.ENHANCED_OCEAN).toBe(1 << 1);
    });

    it("pins the splat attribute-record layout axis to hi-word bit 2", function () {
      // C15-G3. This pin (and the count bump below) was missed when the bit
      // landed at Batch 881, leaving this suite red at HEAD; restored with
      // C15-G5.
      expect(ShaderDefineHi.SPLAT_PACKED_WASM).toBe(1 << 2);
    });

    it("pins the splat spherical-harmonics axis to hi-word bit 3", function () {
      // C15-G5.
      expect(ShaderDefineHi.SPLAT_SPHERICAL_HARMONICS).toBe(1 << 3);
    });

    it("pins the cloud reconstruction-emission axis to hi-word bit 4", function () {
      // C13-10. Gates `ProceduralClouds.wgsl`'s per-sample front/weighted depth
      // accumulation and the producer's matching read. Compile-time rather than
      // a uniform because C13-39 established that WGSL register allocation is
      // STATIC — a uniform gate would charge the four non-emitting march
      // pipelines for registers only the half-resolution march uses.
      expect(ShaderDefineHi.CLOUD_MARCH_EMIT_RECONSTRUCTION).toBe(1 << 4);
    });

    it("pins the cloud reconstruction-consumption axis to hi-word bit 5", function () {
      // C13-10, kept SEPARATE from bit 4 on purpose: C13-09's recorded
      // "produced but NOT consumed" state is only A/B-testable while a build
      // can compile the producer without the consumer.
      expect(ShaderDefineHi.CLOUD_RECONSTRUCTION_CONSUME).toBe(1 << 5);
    });

    it("pins the lazy underwater optics axis to hi-word bit 6", function () {
      expect(ShaderDefineHi.UNDERWATER_OPTICS).toBe(1 << 6);
    });

    it("pins the opt-in water-provider parity ocean axis to hi-word bit 7", function () {
      expect(ShaderDefineHi.WATER_PROVIDER_PARITY).toBe(1 << 7);
    });

    it("pins cloud allocations to their subsystem ranges", function () {
      expect(ShaderDefineHi.CLOUD_NOISE_BAKED_ONLY).toBe(1 << 8);
      expect(ShaderDefineHi.CLOUD_MORPHOLOGY_BASE_ONLY).toBe(1 << 9);
      expect(ShaderDefineHi.CLOUD_DENSITY_MOMENTS).toBe(1 << 10);
      expect(ShaderDefineHi.CLOUD_PRIMARY_REUSE).toBe(1 << 11);
      expect(ShaderDefineHi.CLOUD_SPATIAL_OCCUPANCY).toBe(1 << 12);
      expect(ShaderDefineHi.CLOUD_DENSITY_SAMPLE_CACHE).toBe(1 << 13);
      expect(ShaderDefineHi.CLOUD_PRIMARY_DENSITY_CACHE).toBe(1 << 14);
      expect(ShaderDefineHi.CLOUD_LIGHTING_PREVIEW).toBe(1 << 15);
      expect(ShaderDefineHi.CLOUD_DIRECTIONAL_LIGHTING).toBe(1 << 16);
      expect(ShaderDefineHi.CLOUD_DEEP_SHADOW_CACHE).toBe(1 << 17);
      expect(ShaderDefineHi.CLOUD_LIGHTING_RESPONSE).toBe(1 << 18);
      expect(ShaderDefineHi.CLOUD_CONTRIBUTION_LIGHTING).toBe(1 << 19);
      expect(ShaderDefineHi.CLOUD_WEATHER_VOLUME_BOUNDS).toBe(1 << 20);
      expect(ShaderDefineHi.CLOUD_WEATHER_TRANSITION).toBe(1 << 21);
      expect(ShaderDefineHi.CLOUD_WEATHER_VERTICAL).toBe(1 << 22);
      expect(ShaderDefineHi.CLOUD_WEATHER_POPULATIONS).toBe(1 << 23);
      expect(ShaderDefineHi.CLOUD_GEOGRAPHIC_WIND).toBe(1 << 24);
      expect(ShaderDefineHi.CLOUD_SINGLE_LEVEL_WIND).toBe(1 << 25);
      expect(ShaderDefineHi.CLOUD_VELOCITY_ONLY_WIND).toBe(1 << 26);
      expect(ShaderDefineHi.CLOUD_PADDED_MATERIAL_FLOW).toBe(1 << 27);
      expect(ShaderDefineHi.CLOUD_MATERIAL_REPROJECTION).toBe(1 << 28);
      expect(ShaderDefineHi.CLOUD_SPATIAL_PROXY).toBe(1 << 29);
      expect(ShaderDefineHi.CLOUD_JOINT_SPATIAL_PROXY).toBe(1 << 30);
    });

    it("pins every declared hi define (no unpinned additions)", function () {
      // Same discipline as the lo table: a newly-claimed hi bit must come
      // with its own explicit pin above; bump this count with it.
      expect(Object.keys(ShaderDefineHi).length).toBe(31);
    });

    it("uses each hi bit exactly once, as a power of two, below bit 31", function () {
      const bits = Object.values(ShaderDefineHi);
      expect(new Set(bits).size).toBe(bits.length);
      for (const bit of bits) {
        expect(bit & (bit - 1)).toBe(0);
        expect(bit).toBeGreaterThan(0);
        // Hi-word bit 31 is reserved — every entry must fit bits 0..30.
        expect(bit >>> 0).toBeLessThanOrEqual(0x40000000);
      }
    });

    it("shares no flag name with the lo-word ShaderDefine table", function () {
      // A duplicated name would make `//>>ifdef NAME` ambiguous between
      // the lo and hi test — the module has a load-time assertion for
      // this; the spec pins the same invariant in CI.
      for (const name of Object.keys(ShaderDefineHi)) {
        expect(name in ShaderDefine).toBe(false);
      }
    });

    it("is frozen (add-only registry cannot be mutated at runtime)", function () {
      expect(Object.isFrozen(ShaderDefineHi)).toBe(true);
    });
  });

  describe("ShaderDefineExt registry", function () {
    it("pins each allocation to its stable bit and declaration order", function () {
      expect(ShaderDefineExt.CLOUD_WEATHER_MATERIAL).toBe(1 << 0);
      expect(ShaderDefineExt.CLOUD_GEOGRAPHIC_FIBRES).toBe(1 << 1);
      expect(ShaderDefineExt.CLOUD_WEATHER_FORMATIONS).toBe(1 << 2);
      expect(ShaderDefineExt.CLOUD_OPTICAL_JOINT_COLUMNS).toBe(1 << 3);
      expect(ShaderDefineExt.CLOUD_SPATIAL_PROFILES).toBe(1 << 4);
      expect(ShaderDefineExt.CLOUD_JOINT_HEIGHT_PROFILES).toBe(1 << 5);
      expect(ShaderDefineExt.CLOUD_PROFILE_LATERAL_LIGHTING).toBe(1 << 6);
      expect(ShaderDefineExt.CLOUD_SPATIAL_PROXY_REGION).toBe(1 << 7);
      expect(ShaderDefineExt.CLOUD_SPARSE_PROFILES).toBe(1 << 8);
      expect(ShaderDefineExt.CLOUD_PROFILE_BAND_SUPPORT).toBe(1 << 9);
      expect(ShaderDefineExt.CLOUD_REGIONAL_PROXY_LEVELS).toBe(1 << 10);
      expect(ShaderDefineExt.CLOUD_REGIONAL_HEIGHT_SUPPORT).toBe(1 << 11);
      expect(ShaderDefineExt.CLOUD_FILTERED_HEIGHT_PROFILES).toBe(1 << 12);
      expect(ShaderDefineExt.CLOUD_SPATIAL_PROXY_PAGES).toBe(1 << 13);
      expect(ShaderDefineExt.CLOUD_SINGLE_DECK_PREVIEW).toBe(1 << 19);
      expect(ShaderDefineExt.CLOUD_REALIZED_PREVIEW).toBe(1 << 20);
      expect(ShaderDefineExt.CLOUD_SINGLE_DECK_FULL).toBe(1 << 14);
      expect(ShaderDefineExt.WATER_TOROIDAL_CLIPMAP).toBe(1 << 21);
      expect(ShaderDefineExt.OCEAN_ELLIPSOIDAL_CDLOD).toBe(1 << 22);
      expect(ShaderDefineExt.WATER_SCENE_VOLUME).toBe(1 << 23);
      expect(ShaderDefineExt.GLOBE_IMAGERY_ARRAY).toBe(1 << 24);
      expect(ShaderDefineExt.IBL_SH_SUBGROUPS).toBe(1 << 25);
      expect(ShaderDefineExt.PRIMITIVE_LIT_SHADING).toBe(1 << 26);
      expect(ShaderDefineExt.MODEL_SCENE_IBL).toBe(1 << 27);
      expect(ShaderDefineExt.DUAL_SOURCE_OIT).toBe(1 << 28);
      expect(ShaderDefineExt.SHADER_F16).toBe(1 << 30);
      expect(ShaderDefineExt.CLOUD_REVERSE_Z_DEPTH).toBe(1 << 15);
      expect(ShaderDefineExt.GLOBE_SURFACE_WEATHERING).toBe(1 << 29);
      expect(ShaderDefineExt.CLOUD_REGIONAL_WEATHER_COVERAGE).toBe(1 << 16);
      expect(ShaderDefineExt.CLOUD_REGIONAL_CONDENSATE).toBe(1 << 17);
      expect(ShaderDefineExt.CLOUD_REGIONAL_FORMATION_GUIDE).toBe(1 << 18);
      expect(Object.keys(ShaderDefineExt)).toEqual([
        "CLOUD_WEATHER_MATERIAL",
        "CLOUD_GEOGRAPHIC_FIBRES",
        "CLOUD_WEATHER_FORMATIONS",
        "CLOUD_OPTICAL_JOINT_COLUMNS",
        "CLOUD_SPATIAL_PROFILES",
        "CLOUD_JOINT_HEIGHT_PROFILES",
        "CLOUD_PROFILE_LATERAL_LIGHTING",
        "CLOUD_SPATIAL_PROXY_REGION",
        "CLOUD_SPARSE_PROFILES",
        "CLOUD_PROFILE_BAND_SUPPORT",
        "CLOUD_REGIONAL_PROXY_LEVELS",
        "CLOUD_REGIONAL_HEIGHT_SUPPORT",
        "CLOUD_FILTERED_HEIGHT_PROFILES",
        "CLOUD_SPATIAL_PROXY_PAGES",
        "CLOUD_SINGLE_DECK_PREVIEW",
        "CLOUD_REALIZED_PREVIEW",
        "CLOUD_SINGLE_DECK_FULL",
        "WATER_TOROIDAL_CLIPMAP",
        "OCEAN_ELLIPSOIDAL_CDLOD",
        "WATER_SCENE_VOLUME",
        "GLOBE_IMAGERY_ARRAY",
        "IBL_SH_SUBGROUPS",
        "PRIMITIVE_LIT_SHADING",
        "MODEL_SCENE_IBL",
        "DUAL_SOURCE_OIT",
        "SHADER_F16",
        "CLOUD_REVERSE_Z_DEPTH",
        "GLOBE_SURFACE_WEATHERING",
        "CLOUD_REGIONAL_WEATHER_COVERAGE",
        "CLOUD_REGIONAL_CONDENSATE",
        "CLOUD_REGIONAL_FORMATION_GUIDE",
      ]);
    });

    it("pins every declared ext define (no unpinned additions)", function () {
      expect(Object.keys(ShaderDefineExt).length).toBe(31);
    });

    it("uses unique powers of two within the ext define word", function () {
      const bits = Object.values(ShaderDefineExt);
      expect(new Set(bits).size).toBe(bits.length);
      for (const [name, bit] of Object.entries(ShaderDefineExt)) {
        expect(bit & (bit - 1)).toBe(0);
        expect(bit).toBeGreaterThan(0);
        expect(bit).toBeLessThanOrEqual(1 << 30);
        if (name.startsWith("CLOUD_")) {
          expect(bit).toBeLessThan(1 << 21);
        }
      }
    });

    it("shares no name with either earlier define word", function () {
      for (const name of Object.keys(ShaderDefineExt)) {
        expect(name in ShaderDefine).toBe(false);
        expect(name in ShaderDefineHi).toBe(false);
      }
    });

    it("is frozen (add-only registry cannot be mutated at runtime)", function () {
      expect(Object.isFrozen(ShaderDefineExt)).toBe(true);
    });
  });

  describe("resolveDefineBitExt", function () {
    it("resolves every ext-word flag to its own word", function () {
      for (const [name, bit] of Object.entries(ShaderDefineExt)) {
        expect(resolveDefineBitExt(name)).toBe(bit);
        expect(resolveDefineBitHi(name)).toBeUndefined();
      }
    });

    it("returns undefined for unknown names and earlier words", function () {
      expect(resolveDefineBitExt("NOT_A_REAL_DEFINE")).toBeUndefined();
      expect(resolveDefineBitExt("LOG_DEPTH")).toBeUndefined();
      expect(resolveDefineBitExt("HI_WORD_PROBE")).toBeUndefined();
    });

    it("rejects every ext-word name through the lo resolver", function () {
      for (const name of Object.keys(ShaderDefineExt)) {
        expect(function () {
          resolveDefineBit(name);
        }).toThrowError(/EXT-word define/);
      }
    });
  });

  describe("resolveDefineBitHi", function () {
    it("resolves a hi-word flag name to its bit", function () {
      expect(resolveDefineBitHi("HI_WORD_PROBE")).toBe(
        ShaderDefineHi.HI_WORD_PROBE,
      );
    });

    it("returns undefined for unknown names AND lo-word names (never throws)", function () {
      // The preprocessor probes the hi resolver FIRST and falls through
      // to the lo path, so lo names must return undefined here.
      expect(resolveDefineBitHi("NOT_A_REAL_DEFINE")).toBeUndefined();
      expect(resolveDefineBitHi("LOG_DEPTH")).toBeUndefined();
      expect(resolveDefineBitHi("GEODETIC_NORMAL")).toBeUndefined();
    });
  });

  describe("resolveDefineBit fail-loud on hi-word names (C11-149)", function () {
    it("throws when handed a hi-word define name", function () {
      // A legacy caller resolving a hi name through the lo path and
      // testing the result against a lo mask would silently read the
      // wrong bit — the lo resolver must fail loudly instead.
      expect(function () {
        resolveDefineBit("HI_WORD_PROBE");
      }).toThrowError(/HI-word define/);
    });
  });

  describe("defineHiKeyToNames", function () {
    it("returns an empty array for a zero hi mask", function () {
      expect(defineHiKeyToNames(0)).toEqual([]);
    });

    it("returns the matching hi name for a set bit", function () {
      expect(defineHiKeyToNames(ShaderDefineHi.HI_WORD_PROBE)).toEqual([
        "HI_WORD_PROBE",
      ]);
    });

    it("ignores hi bits that don't correspond to any hi define", function () {
      expect(
        defineHiKeyToNames(ShaderDefineHi.HI_WORD_PROBE | 0x80000000),
      ).toEqual(["HI_WORD_PROBE"]);
    });
  });
});
