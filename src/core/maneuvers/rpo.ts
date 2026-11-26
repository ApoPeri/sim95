import { propagateSatellite } from "../propagation/orbit.ts";
import type { CartesianState, SatelliteAsset, Vector3 } from "../types.ts";
import { add, cross, dot, magnitude, scale, subtract } from "../vector.ts";

// Relative-position-operations frame: RTN and LVLH share the legacy basis
// (X = radial, Y = along-track, Z = cross-track); ECI uses the inertial axes.
export type RpoFrame = "RTN" | "LVLH" | "ECI";

export interface RpoBasis {
  readonly x: Vector3;
  readonly y: Vector3;
  readonly z: Vector3;
}

export interface RpoState {
  readonly chief: SatelliteAsset;
  readonly deputy: SatelliteAsset;
  readonly chiefEci: CartesianState<"ECI">;
  readonly deputyEci: CartesianState<"ECI">;
  readonly basis: RpoBasis;
  // Deputy position relative to the chief, expressed in the frame axes (metres).
  readonly relative: Vector3;
}

export interface RpoTrail extends RpoState {
  // Absolute-ECI trail points: chiefCurrent + (deputy(t) - chief(t)) — the deputy's
  // relative history anchored at the chief's current position (matches the legacy render).
  readonly points: readonly Vector3[];
}

function unit(vector: Vector3, name: string): Vector3 {
  const length = magnitude(vector);
  if (!(length > 0)) throw new RangeError(`${name} is zero or numerically unresolved`);
  return scale(vector, 1 / length);
}

export function rpoFrameBasis(chiefEci: CartesianState<"ECI">, frame: RpoFrame): RpoBasis {
  if (frame === "ECI") return { x: [1, 0, 0], y: [0, 1, 0], z: [0, 0, 1] };
  const radial = unit(chiefEci.positionM, "chief radial");
  const velocity = chiefEci.velocityMps;
  let alongTrack = subtract(velocity, scale(radial, dot(velocity, radial)));
  if (magnitude(alongTrack) < 1e-9) alongTrack = subtract([0, 0, 1], scale(radial, dot([0, 0, 1], radial)));
  alongTrack = unit(alongTrack, "along-track");
  const crossTrack = unit(cross(radial, alongTrack), "cross-track");
  alongTrack = unit(cross(crossTrack, radial), "along-track");
  return { x: radial, y: alongTrack, z: crossTrack };
}

export function rpoRelativePosition(chiefEci: CartesianState<"ECI">, deputyEci: CartesianState<"ECI">, basis: RpoBasis): Vector3 {
  const rel = subtract(deputyEci.positionM, chiefEci.positionM);
  return [dot(rel, basis.x), dot(rel, basis.y), dot(rel, basis.z)];
}

// The current RPO state: chief/deputy ECI states, the frame basis, and the
// deputy's relative position in that frame. Returns null for a same-asset pair.
export function rpoState(chief: SatelliteAsset, deputy: SatelliteAsset, timeUnixS: number, frame: RpoFrame): RpoState | null {
  if (chief.id === deputy.id) return null;
  const chiefEci = propagateSatellite(chief, timeUnixS);
  const deputyEci = propagateSatellite(deputy, timeUnixS);
  const basis = rpoFrameBasis(chiefEci, frame);
  return { chief, deputy, chiefEci, deputyEci, basis, relative: rpoRelativePosition(chiefEci, deputyEci, basis) };
}

// Samples the deputy's relative trail over `times`: each point is the deputy's
// position relative to the chief at that time, re-anchored at the chief's current
// position (absolute ECI, ready to render as a trail line).
export function computeRpoTrail(chief: SatelliteAsset, deputy: SatelliteAsset, timeUnixS: number, times: readonly number[], frame: RpoFrame): RpoTrail | null {
  const state = rpoState(chief, deputy, timeUnixS, frame);
  if (!state) return null;
  const points: Vector3[] = [];
  for (const t of times) {
    const c = propagateSatellite(chief, t);
    const d = propagateSatellite(deputy, t);
    points.push(add(state.chiefEci.positionM, subtract(d.positionM, c.positionM)));
  }
  return { ...state, points };
}
