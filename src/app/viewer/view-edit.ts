// Edits made by dragging handles in the 3D view, sent to the app to commit (see
// app/view-edits.ts). A drag sends many with the same `gesture` and ends with `done`, so it
// becomes one undo step.
import type { CentralBody, MoverWaypoint, SensorGeometry, SensorPointing } from "../../core/types.ts";

export type ViewEdit =
  /** A sensor re-aimed (pointing) or widened (geometry) from its handles. */
  | { readonly kind: "sensor"; readonly satelliteId: string; readonly sensorId: string; readonly pointing?: SensorPointing; readonly geometry?: SensorGeometry; readonly gesture: string; readonly done: boolean }
  /** A mover's waypoints after a handle drag, an added point or a deleted one. */
  | { readonly kind: "mover"; readonly moverId: string; readonly waypoints: readonly MoverWaypoint[]; readonly gesture: string; readonly done: boolean; readonly message?: string }
  /** The coverage region drawn or resized on the globe, in degrees. */
  | { readonly kind: "coverage-region"; readonly body: CentralBody; readonly latMinDeg: number; readonly latMaxDeg: number; readonly lonMinDeg: number; readonly lonMaxDeg: number; readonly done: boolean }
  /** A polygonal coverage region drawn or reshaped on the globe: [latitude, longitude] vertices in degrees. */
  | { readonly kind: "coverage-polygon"; readonly body: CentralBody; readonly vertices: readonly (readonly [number, number])[]; readonly done: boolean }
  /**
   * A constellation's planes spread apart (RAAN step per plane) or phased (argument of
   * latitude step per plane), measured from where the members were when the drag began.
   * `planeOf` numbers each member's plane from the dragged reference plane (0).
   */
  | {
    readonly kind: "constellation-layout"; readonly groupId: string; readonly planeOf: Readonly<Record<string, number>>;
    readonly raanStepRad: number; readonly phaseStepRad: number; readonly phasing: number | null; readonly pattern: "delta" | "star" | null; readonly gesture: string; readonly done: boolean; readonly summary: string;
  };
