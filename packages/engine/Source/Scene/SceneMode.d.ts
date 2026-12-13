/**
 * Type declarations for SceneMode.js.
 */
type SceneMode = number;
declare const SceneMode: {
  readonly MORPHING: 0;
  readonly COLUMBUS_VIEW: 1;
  readonly SCENE2D: 2;
  readonly SCENE3D: 3;
  getMorphTime(value: number): number | undefined;
};

export type SceneModeValue = 0 | 1 | 2 | 3;
export default SceneMode;
