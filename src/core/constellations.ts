import { TAU, WGS84_SEMI_MAJOR_AXIS_M } from "./constants.ts";
import { eciToEcef } from "./frames.ts";
import { ecefToGeodetic, geodeticToEcef } from "./geodesy.ts";
import { createDefaultConstellationNetwork, MAX_SATELLITES, validateColor, validateLabel } from "./mission.ts";
import { orbitalPeriod, propagateTwoBody } from "./orbit.ts";
import type { ConstellationGroup, OrbitalElements, SatelliteAsset, Vector3 } from "./types.ts";
import { finite, inRange, positive } from "./validation.ts";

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
  if (options.pattern !== "delta" && options.pattern !== "star") throw new RangeError("Walker pattern must be delta or star");
  inRange(options.total, 1, MAX_SATELLITES, "Walker total");
  inRange(options.planes, 1, options.total, "Walker planes");
  inRange(options.phasing, 0, options.planes - 1, "Walker phasing");
  if (![options.total, options.planes, options.phasing].every(Number.isInteger) || options.total % options.planes !== 0) {
    throw new RangeError("Walker T/P/F must be integers and total must be divisible by planes");
  }
  positive(options.altitudeM, "Walker altitudeM");
  inRange(options.inclinationRad, 0, Math.PI, "Walker inclinationRad");
  finite(options.raanRad, "Walker raanRad");
  finite(options.epochUnixS, "Walker epochUnixS");
  const perPlane = options.total / options.planes;
  const wrap = (angle: number): number => (angle % TAU + TAU) % TAU;
  const satellites = Array.from({ length: options.total }, (_, index): SatelliteAsset => {
    const plane = Math.floor(index / perPlane);
    const slot = index % perPlane;
    return {
      id: `${options.id}-sat-${index + 1}`, name: `${options.name} ${plane + 1}.${slot + 1}`, color: options.color, groupId: options.id, sensors: [],
      orbit: {
        semiMajorAxisM: WGS84_SEMI_MAJOR_AXIS_M + options.altitudeM, eccentricity: 0, inclinationRad: options.inclinationRad,
        raanRad: wrap(options.raanRad + plane * (options.pattern === "delta" ? TAU : Math.PI) / options.planes),
        argumentOfPeriapsisRad: 0, meanAnomalyRad: wrap(TAU * (slot / perPlane + options.phasing * plane / options.total)), epochUnixS: options.epochUnixS,
      },
    };
  });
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
