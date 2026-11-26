import { DEG_TO_RAD, TAU, WGS84_SEMI_MAJOR_AXIS_M } from "../constants.ts";
import { startOfCurrentDayUnixS } from "../frames/clock.ts";
import { earthRotationAngle, ecefToEci, eciToEcef } from "../frames/frames.ts";
import { ecefToGeodetic, geodeticToEcef } from "../frames/geodesy.ts";
import { observeGroundStation } from "../environment/observation.ts";
import { propagateTwoBody, validateOrbitalElements } from "../propagation/orbit.ts";
import type { CartesianState, GeodeticPosition, GroundStation, OrbitalElements, Vector3 } from "../types.ts";
import { inRange } from "../validation.ts";

export interface Scenario {
  readonly orbit: OrbitalElements;
  readonly station: GroundStation;
}

export interface SimulationSnapshot {
  readonly timeUnixS: number;
  readonly earthAngleRad: number;
  readonly satelliteEci: CartesianState<"ECI">;
  readonly satelliteEcef: CartesianState<"ECEF">;
  readonly stationEcef: Vector3;
  readonly stationEci: Vector3;
  readonly subSatellite: GeodeticPosition;
  readonly observation: ReturnType<typeof observeGroundStation>;
}

export function createDefaultScenario(epochUnixS = startOfCurrentDayUnixS()): Scenario {
  return {
    orbit: {
      semiMajorAxisM: 7e6,
      eccentricity: 0,
      inclinationRad: 51.6 * DEG_TO_RAD,
      raanRad: (earthRotationAngle(epochUnixS) % TAU + TAU) % TAU,
      argumentOfPeriapsisRad: 0,
      meanAnomalyRad: 0,
      epochUnixS,
    },
    station: { latitudeRad: 0, longitudeRad: 0, heightM: 0, minimumElevationRad: 10 * DEG_TO_RAD },
  };
}

export function validateScenario(scenario: Scenario): void {
  validateOrbitalElements(scenario.orbit);
  const periapsisM = scenario.orbit.semiMajorAxisM * (1 - scenario.orbit.eccentricity);
  if (periapsisM <= WGS84_SEMI_MAJOR_AXIS_M) {
    throw new RangeError("Orbit periapsis must be above Earth's WGS84 equatorial radius");
  }
  geodeticToEcef(scenario.station);
  inRange(scenario.station.heightM, 0, Number.MAX_VALUE, "station heightM");
  inRange(scenario.station.minimumElevationRad, 0, Math.PI / 2, "minimumElevationRad");
}

export function simulate(scenario: Scenario, timeUnixS: number): SimulationSnapshot {
  validateScenario(scenario);
  const satelliteEci = propagateTwoBody(scenario.orbit, timeUnixS);
  const satelliteEcef = eciToEcef(satelliteEci);
  const stationEcef = geodeticToEcef(scenario.station);
  const stationEci = ecefToEci({ frame: "ECEF", timeUnixS, positionM: stationEcef, velocityMps: [0, 0, 0] }).positionM;
  return {
    timeUnixS,
    earthAngleRad: earthRotationAngle(timeUnixS),
    satelliteEci,
    satelliteEcef,
    stationEcef,
    stationEci,
    subSatellite: ecefToGeodetic(satelliteEcef.positionM),
    observation: observeGroundStation(scenario.station, satelliteEcef),
  };
}
