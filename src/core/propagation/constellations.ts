import { eciToEcef } from "../frames/frames.ts";
import { ecefToGeodetic, geodeticToEcef } from "../frames/geodesy.ts";
import { createDefaultConstellationNetwork, validateColor, validateLabel } from "../scenario/mission.ts";
import { orbitalPeriod, propagateTwoBody } from "./orbit.ts";
import type { ConstellationGroup, OrbitalElements, SatelliteAsset, Vector3 } from "../types.ts";
import { walkerElements, walkerMemberId } from "../scenario/generators.ts";

export interface WalkerOptions {
  readonly id: string;
  readonly name: string;
  readonly color: string;
  readonly pattern: "delta" | "star";
  readonly total: number;
  readonly planes: number;
  readonly phasing: number;
  readonly altitudeM: number;
  readonly inclinationRad: number;
  readonly raanRad: number;
  readonly epochUnixS: number;
}

export function generateWalker(options: WalkerOptions): { group: ConstellationGroup; satellites: readonly SatelliteAsset[] } {
  validateLabel(options.id, "Walker id", 100);
  validateLabel(options.name, "Walker name", 100);
  validateColor(options.color);
  const satellites = walkerElements(options).map(({ plane, slot, orbit }, index): SatelliteAsset => ({
    id: walkerMemberId(options.id, index), name: `${options.name} ${plane + 1}.${slot + 1}`, color: options.color, groupId: options.id, sensors: [], orbit,
  }));
  return { group: { id: options.id, name: options.name, color: options.color, network: createDefaultConstellationNetwork() }, satellites };
}

export function sampleGroundTrack(orbit: OrbitalElements, segments = 180): readonly Vector3[] {
  if (!Number.isInteger(segments) || segments < 4 || segments > 4096) throw new RangeError("Ground track segments must be between 4 and 4096");
  const period = orbitalPeriod(orbit.semiMajorAxisM);
  return Array.from({ length: segments + 1 }, (_, index) => {
    const position = ecefToGeodetic(eciToEcef(propagateTwoBody(orbit, orbit.epochUnixS + index * period / segments)).positionM);
    return geodeticToEcef({ ...position, heightM: 0 });
  });
}
