import {
  BoundingSphere,
  Color,
  Ellipsoid,
  Matrix3,
  defined,
} from "@cesium/core";
import {
  Simon1994PlanetaryPositions,
  CelestialFrameTransforms,
  Material,
  Moon,
} from "../../index.js";
import createScene from "../../../../Specs/createScene.js";

describe(
  "Scene/Moon",
  function () {
    let scene;
    const backgroundColor = [255, 0, 0, 255];

    beforeAll(function () {
      scene = createScene();
      Color.unpack(backgroundColor, 0, scene.backgroundColor);
    });

    afterAll(function () {
      scene.destroyForSpecs();
    });

    function lookAtMoon(camera, date) {
      const icrfToFixed = new Matrix3();
      if (
        !defined(
          CelestialFrameTransforms.computeIcrfToFixedMatrix(date, icrfToFixed),
        )
      ) {
        CelestialFrameTransforms.computeTemeToPseudoFixedMatrix(
          date,
          icrfToFixed,
        );
      }

      const moonPosition =
        Simon1994PlanetaryPositions.computeMoonPositionInEarthInertialFrame(
          date,
        );
      Matrix3.multiplyByVector(icrfToFixed, moonPosition, moonPosition);

      camera.viewBoundingSphere(
        new BoundingSphere(moonPosition, Ellipsoid.MOON.maximumRadius),
      );
    }

    it("default constructs the moon", function () {
      const moon = new Moon();
      expect(moon.show).toEqual(true);
      // C12-24 — the default albedo is now the 2K NASA CGI Moon Kit map.
      expect(moon.textureUrl).toContain(
        "Assets/Textures/Moon/lroc_color_poles_2k.jpg",
      );
      expect(moon.ellipsoid).toBe(Ellipsoid.MOON);
      expect(moon.onlySunLighting).toEqual(true);
    });

    it("selects a bundled albedo variant", function () {
      // C12-24 — the historical 256x128 map stays reachable as a fallback.
      const small = new Moon({ variant: Moon.Variant.SMALL });
      expect(small.textureUrl).toContain("Assets/Textures/moonSmall.jpg");

      const large = new Moon({ variant: Moon.Variant.LROC_COLOR_2K });
      expect(large.textureUrl).toContain(
        "Assets/Textures/Moon/lroc_color_poles_2k.jpg",
      );

      // An explicit textureUrl still wins over the variant.
      const custom = new Moon({
        variant: Moon.Variant.SMALL,
        textureUrl: "http://example.invalid/custom.jpg",
      });
      expect(custom.textureUrl).toEqual("http://example.invalid/custom.jpg");
    });

    it("keeps WebGL lifecycle methods on the prototype and URLs out of Material", function () {
      const moon = new Moon({ textureUrl: "moon-a.jpg" });
      expect(
        Object.prototype.hasOwnProperty.call(moon, "_updateWebGLMoonTextures"),
      ).toBe(false);
      expect(typeof Moon.prototype._updateWebGLMoonTextures).toBe("function");
      expect(moon._ellipsoidPrimitive.material.uniforms.image).toBe(
        Material.DefaultImageId,
      );
      expect(moon._ellipsoidPrimitive.material.uniforms.image).not.toBe(
        moon.textureUrl,
      );
      moon.destroy();
    });

    it("throws for an unknown albedo variant", function () {
      expect(function () {
        return new Moon({ variant: "NOT_A_VARIANT" });
      }).toThrowDeveloperError();
    });

    it("draws in 3D", function () {
      expect(scene).toRender(backgroundColor);
      scene.moon = new Moon();

      lookAtMoon(scene.camera, scene.frameState.time);

      expect(scene).notToRender(backgroundColor);
      scene.moon = scene.moon.destroy();
    });

    it("does not render when show is false", function () {
      expect(scene).toRender(backgroundColor);
      scene.moon = new Moon();

      lookAtMoon(scene.camera, scene.frameState.time);

      expect(scene).notToRender(backgroundColor);
      scene.moon.show = false;

      expect(scene).toRender(backgroundColor);
      scene.moon = scene.moon.destroy();
    });

    it("isDestroyed", function () {
      const moon = new Moon();
      expect(moon.isDestroyed()).toEqual(false);
      moon.destroy();
      expect(moon.isDestroyed()).toEqual(true);
    });
  },
  "WebGL",
);
