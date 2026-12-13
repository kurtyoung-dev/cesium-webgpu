import { Color } from "@cesium/core";
import { BatchTexture } from "../../index.js";
import createScene from "../../../../Specs/createScene.js";

describe(
  "Scene/BatchTexture",
  function () {
    let scene;
    const mockOwner = {};
    const mockTileset = {
      _statistics: {
        batchTableByteLength: 0,
      },
    };

    beforeAll(function () {
      scene = createScene();
    });

    const result = new Color();

    it("throws without featuresLength", function () {
      expect(function () {
        return new BatchTexture({
          featuresLength: undefined,
          owner: mockOwner,
        });
      }).toThrowDeveloperError();
    });

    it("throws without owner", function () {
      expect(function () {
        return new BatchTexture({
          featuresLength: 1,
          owner: undefined,
        });
      }).toThrowDeveloperError();
    });

    it("setShow throws with invalid batchId", function () {
      const batchTexture = new BatchTexture({
        owner: mockOwner,
        featuresLength: 1,
      });
      expect(function () {
        batchTexture.setShow();
      }).toThrowDeveloperError();
      expect(function () {
        batchTexture.setShow(-1);
      }).toThrowDeveloperError();
      expect(function () {
        batchTexture.setShow(1);
      }).toThrowDeveloperError();
    });

    it("setShow throws with undefined value", function () {
      const batchTexture = new BatchTexture({
        owner: mockOwner,
        featuresLength: 1,
      });
      expect(function () {
        batchTexture.setShow(0);
      }).toThrowDeveloperError();
    });

    it("setShow sets show", function () {
      const batchTexture = new BatchTexture({
        owner: mockOwner,
        featuresLength: 1,
      });

      // Batch table resources are undefined by default
      expect(batchTexture._batchValues).toBeUndefined();
      expect(batchTexture._batchTexture).toBeUndefined();

      // Check that batch table resources are still undefined because value is true by default
      batchTexture.setShow(0, true);
      batchTexture.update(mockTileset, scene.frameState);
      expect(batchTexture._batchValues).toBeUndefined();
      expect(batchTexture._batchTexture).toBeUndefined();
      expect(batchTexture.getShow(0)).toEqual(true);

      // Check that batch values are dirty and resources are created when value changes
      batchTexture.setShow(0, false);
      expect(batchTexture._batchValuesDirty).toEqual(true);
      batchTexture.update(mockTileset, scene.frameState);
      expect(batchTexture._batchValues).toBeDefined();
      expect(batchTexture._batchTexture).toBeDefined();
      expect(batchTexture._batchValuesDirty).toEqual(false);
      expect(batchTexture.getShow(0)).toEqual(false);

      // Check that dirty stays false when value is the same
      batchTexture.setShow(0, false);
      expect(batchTexture._batchValuesDirty).toEqual(false);
      expect(batchTexture.getShow(0)).toEqual(false);
    });

    it("getShow throws with invalid batchId", function () {
      const batchTexture = new BatchTexture({
        owner: mockOwner,
        featuresLength: 1,
      });
      expect(function () {
        batchTexture.getShow();
      }).toThrowDeveloperError();
      expect(function () {
        batchTexture.getShow(-1);
      }).toThrowDeveloperError();
      expect(function () {
        batchTexture.getShow(1);
      }).toThrowDeveloperError();
    });

    it("getShow", function () {
      const batchTexture = new BatchTexture({
        owner: mockOwner,
        featuresLength: 1,
      });
      // Show is true by default
      expect(batchTexture.getShow(0)).toEqual(true);
      batchTexture.setShow(0, false);
      expect(batchTexture.getShow(0)).toEqual(false);
    });

    it("advances the feature resource revision only for show changes", function () {
      const batchTexture = new BatchTexture({
        owner: mockOwner,
        featuresLength: 1,
      });

      expect(batchTexture._featureResourceRevision).toBe(0);

      batchTexture.setShow(0, true);
      expect(batchTexture._featureResourceRevision).toBe(0);

      batchTexture.setShow(0, false);
      expect(batchTexture._featureResourceRevision).toBe(1);

      batchTexture.setShow(0, false);
      expect(batchTexture._featureResourceRevision).toBe(1);

      batchTexture.setShow(0, true);
      expect(batchTexture._featureResourceRevision).toBe(2);
    });

    it("setColor throws with invalid batchId", function () {
      const batchTexture = new BatchTexture({
        owner: mockOwner,
        featuresLength: 1,
      });
      expect(function () {
        batchTexture.setColor();
      }).toThrowDeveloperError();
      expect(function () {
        batchTexture.setColor(-1);
      }).toThrowDeveloperError();
      expect(function () {
        batchTexture.setColor(1);
      }).toThrowDeveloperError();
    });

    it("setColor throws with undefined value", function () {
      const batchTexture = new BatchTexture({
        owner: mockOwner,
        featuresLength: 1,
      });
      expect(function () {
        batchTexture.setColor(0);
      }).toThrowDeveloperError();
    });

    it("setColor", function () {
      const batchTexture = new BatchTexture({
        owner: mockOwner,
        featuresLength: 1,
      });

      // Batch table resources are undefined by default
      expect(batchTexture._batchValues).toBeUndefined();
      expect(batchTexture._batchTexture).toBeUndefined();

      // Check that batch table resources are still undefined because value is true by default
      batchTexture.setColor(0, Color.WHITE);
      batchTexture.update(mockTileset, scene.frameState);
      expect(batchTexture._batchValues).toBeUndefined();
      expect(batchTexture._batchTexture).toBeUndefined();
      expect(batchTexture.getColor(0, result)).toEqual(Color.WHITE);

      // Check that batch values are dirty and resources are created when value changes
      batchTexture.setColor(0, Color.YELLOW);
      expect(batchTexture._batchValuesDirty).toEqual(true);
      batchTexture.update(mockTileset, scene.frameState);
      expect(batchTexture._batchValues).toBeDefined();
      expect(batchTexture._batchTexture).toBeDefined();
      expect(batchTexture._batchValuesDirty).toEqual(false);
      expect(batchTexture.getColor(0, result)).toEqual(Color.YELLOW);

      // Check that dirty stays false when value is the same
      batchTexture.setColor(0, Color.YELLOW);
      expect(batchTexture._batchValuesDirty).toEqual(false);
      expect(batchTexture.getColor(0, result)).toEqual(Color.YELLOW);
    });

    it("setAllColor throws with undefined value", function () {
      const batchTexture = new BatchTexture({
        owner: mockOwner,
        featuresLength: 1,
      });
      expect(function () {
        batchTexture.setAllColor();
      }).toThrowDeveloperError();
    });

    it("setAllColor", function () {
      const batchTexture = new BatchTexture({
        owner: mockOwner,
        featuresLength: 2,
      });
      batchTexture.setAllColor(Color.YELLOW);
      expect(batchTexture.getColor(0, result)).toEqual(Color.YELLOW);
      expect(batchTexture.getColor(1, result)).toEqual(Color.YELLOW);
    });

    it("setAllShow throws with undefined value", function () {
      const batchTexture = new BatchTexture({
        owner: mockOwner,
        featuresLength: 1,
      });
      expect(function () {
        batchTexture.setAllShow();
      }).toThrowDeveloperError();
    });

    it("setAllShow", function () {
      const batchTexture = new BatchTexture({
        owner: mockOwner,
        featuresLength: 2,
      });
      batchTexture.setAllShow(false);
      expect(batchTexture.getShow(0)).toBe(false);
      expect(batchTexture.getShow(1)).toBe(false);
    });

    it("getColor throws with invalid batchId", function () {
      const batchTexture = new BatchTexture({
        owner: mockOwner,
        featuresLength: 1,
      });
      expect(function () {
        batchTexture.getColor();
      }).toThrowDeveloperError();
      expect(function () {
        batchTexture.getColor(-1);
      }).toThrowDeveloperError();
      expect(function () {
        batchTexture.getColor(1);
      }).toThrowDeveloperError();
    });

    it("getColor throws with undefined result", function () {
      const batchTexture = new BatchTexture({
        owner: mockOwner,
        featuresLength: 1,
      });
      expect(function () {
        batchTexture.getColor(0);
      }).toThrowDeveloperError();
    });

    it("getColor", function () {
      const batchTexture = new BatchTexture({
        owner: mockOwner,
        featuresLength: 1,
      });
      // Color is true by default
      expect(batchTexture.getColor(0, result)).toEqual(Color.WHITE);
      batchTexture.setColor(0, Color.YELLOW);
      expect(batchTexture.getColor(0, result)).toEqual(Color.YELLOW);
    });

    it("advances the feature resource revision only for color changes", function () {
      const batchTexture = new BatchTexture({
        owner: mockOwner,
        featuresLength: 1,
      });

      expect(batchTexture._featureResourceRevision).toBe(0);

      batchTexture.setColor(0, Color.WHITE);
      expect(batchTexture._featureResourceRevision).toBe(0);

      batchTexture.setColor(0, Color.YELLOW);
      expect(batchTexture._featureResourceRevision).toBe(1);

      batchTexture.setColor(0, Color.YELLOW);
      expect(batchTexture._featureResourceRevision).toBe(1);

      batchTexture.setColor(0, Color.WHITE);
      expect(batchTexture._featureResourceRevision).toBe(2);
    });

    it("advances the feature resource revision for layout reconfiguration", function () {
      const batchTexture = new BatchTexture({
        owner: mockOwner,
        featuresLength: 4,
      });
      const frameState = {
        context: {
          defaultTexture: undefined,
          limits: {
            maximumTextureSize: 2,
          },
        },
        passes: {
          pick: false,
          postProcess: false,
        },
      };

      batchTexture.update(mockTileset, frameState, false);
      expect(batchTexture._featureResourceRevision).toBe(1);

      batchTexture.update(mockTileset, frameState, false);
      expect(batchTexture._featureResourceRevision).toBe(1);

      frameState.context.limits.maximumTextureSize = 4;
      batchTexture.update(mockTileset, frameState, false);
      expect(batchTexture._featureResourceRevision).toBe(2);
    });

    it("preserves omitted pass-derived legacy pick texture demand", function () {
      const passes = scene.frameState.passes;
      const previousPick = passes.pick;
      const previousPostProcess = passes.postProcess;

      try {
        for (const demandedPass of ["pick", "postProcess"]) {
          passes.pick = demandedPass === "pick";
          passes.postProcess = demandedPass === "postProcess";
          const owner = {
            getFeature: jasmine
              .createSpy("getFeature")
              .and.callFake((featureId) => ({ featureId })),
          };
          const batchTexture = new BatchTexture({
            owner,
            featuresLength: 2,
          });

          batchTexture.update(mockTileset, scene.frameState);

          expect(owner.getFeature).toHaveBeenCalledTimes(2);
          expect(batchTexture._pickIds.length).toBe(2);
          expect(batchTexture.pickTexture).toBeDefined();
          batchTexture.destroy();
        }
      } finally {
        passes.pick = previousPick;
        passes.postProcess = previousPostProcess;
      }
    });

    it("explicit false pick demand keeps styling live and pick resources cold", function () {
      const passes = scene.frameState.passes;
      const previousPick = passes.pick;
      const previousPostProcess = passes.postProcess;
      const owner = {
        getFeature: jasmine.createSpy("getFeature"),
      };
      const batchTexture = new BatchTexture({
        owner,
        featuresLength: 1,
      });

      try {
        passes.pick = true;
        passes.postProcess = true;
        batchTexture.setColor(0, Color.YELLOW);
        batchTexture.update(mockTileset, scene.frameState, false);

        expect(owner.getFeature).not.toHaveBeenCalled();
        expect(batchTexture._pickIds.length).toBe(0);
        expect(batchTexture.pickTexture).toBeUndefined();
        expect(batchTexture.batchTexture).toBeDefined();
        expect(batchTexture.getColor(0, result)).toEqual(Color.YELLOW);
      } finally {
        batchTexture.destroy();
        passes.pick = previousPick;
        passes.postProcess = previousPostProcess;
      }
    });

    it("explicit true pick demand realizes legacy resources without a pick pass", function () {
      const passes = scene.frameState.passes;
      const previousPick = passes.pick;
      const previousPostProcess = passes.postProcess;
      const owner = {
        getFeature: jasmine
          .createSpy("getFeature")
          .and.callFake((featureId) => ({ featureId })),
      };
      const batchTexture = new BatchTexture({
        owner,
        featuresLength: 1,
      });

      try {
        passes.pick = false;
        passes.postProcess = false;
        batchTexture.update(mockTileset, scene.frameState, true);

        expect(owner.getFeature).toHaveBeenCalledTimes(1);
        expect(batchTexture.pickTexture).toBeDefined();
      } finally {
        batchTexture.destroy();
        passes.pick = previousPick;
        passes.postProcess = previousPostProcess;
      }
    });
  },
  "WebGL",
);
