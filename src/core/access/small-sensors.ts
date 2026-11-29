// Finds sensors small enough that sampled coverage misreads them, so the app can offer the two
// coverage options made for them (sweep and wholeCell):
//   - stepped over: the footprint is shorter along track than the ground the satellite covers in
//     one coverage step, so samples skip past places the sensor did see (sweep fixes this);
//   - narrower than a cell: the swath is narrower than the grid spacing, so grid points fall in
//     and between swaths and the map comes out striped (wholeCell fixes this).
// Sizes are for the sensor looking straight down from the satellite's height at the mission
// epoch: the smallest the footprint gets, so pointing off nadir only makes it larger.

import { WGS84_SEMI_MAJOR_AXIS_M } from "../constants.ts";
import { simulateMission } from "../scenario/mission.ts";
import type { Mission, SensorGeometry } from "../types.ts";
import { magnitude } from "../vector.ts";

export interface SmallSensorFinding {
  readonly satelliteId: string;
  readonly satelliteName: string;
  readonly sensorId: string;
  readonly sensorName: string;
  /** Footprint length along track, km. */
  readonly alongTrackKm: number;
  /** Footprint width across track, km. */
  readonly acrossTrackKm: number;
  /** Ground the satellite's track covers in one coverage step, km. */
  readonly stepTravelKm: number;
  /** Grid spacing on the ground, km. */
  readonly cellKm: number;
  readonly steppedOver: boolean;
  readonly narrowerThanCell: boolean;
}

const EARTH_RADIUS_M = WGS84_SEMI_MAJOR_AXIS_M;

/** Ground width (m) seen by a half-angle from straight overhead at a radius, limited by the horizon. */
export function nadirFootprintWidthM(halfAngleRad: number, orbitRadiusM: number): number {
  const sine = Math.min(1, (orbitRadiusM / EARTH_RADIUS_M) * Math.sin(Math.min(halfAngleRad, Math.PI / 2)));
  const centralAngle = Math.asin(sine) - Math.min(halfAngleRad, Math.asin(EARTH_RADIUS_M / orbitRadiusM));
  return 2 * EARTH_RADIUS_M * Math.max(0, centralAngle);
}

/** Half-angles along and across track (a cone is the same both ways). */
function halfAngles(geometry: SensorGeometry): { along: number; across: number } {
  if (geometry.shape === "rectangular") return { along: geometry.alongTrackHalfAngleRad, across: geometry.crossTrackHalfAngleRad };
  return { along: geometry.halfAngleRad, across: geometry.halfAngleRad };
}

/** Sensors that coverage with this step and grid spacing would misread, one entry per sensor. */
export function findSmallSensors(mission: Mission, stepS: number, gridStepRad: number): readonly SmallSensorFinding[] {
  if (!(stepS > 0) || !(gridStepRad > 0)) return [];
  let snapshot;
  try { snapshot = simulateMission(mission, mission.epochUnixS); } catch { return []; }
  const cellKm = gridStepRad * EARTH_RADIUS_M / 1000;
  const findings: SmallSensorFinding[] = [];
  for (const satellite of mission.satellites) {
    const state = snapshot.satellites.find(item => item.id === satellite.id)?.eci;
    if (!state || satellite.sensors.length === 0) continue;
    const radiusM = magnitude(state.positionM);
    // Coverage is of the Earth: a satellite far out (near the Moon) is not an Earth imager.
    if (!(radiusM > EARTH_RADIUS_M) || radiusM > 100 * EARTH_RADIUS_M) continue;
    const stepTravelKm = magnitude(state.velocityMps) * (EARTH_RADIUS_M / radiusM) * stepS / 1000;
    for (const sensor of satellite.sensors) {
      if (sensor.pointing.mode === "zenith" || sensor.geometry.shape === "axeBlade") continue;
      const { along, across } = halfAngles(sensor.geometry);
      const alongTrackKm = nadirFootprintWidthM(along, radiusM) / 1000;
      const acrossTrackKm = nadirFootprintWidthM(across, radiusM) / 1000;
      if (!(alongTrackKm > 0) || !(acrossTrackKm > 0)) continue;
      const steppedOver = alongTrackKm < stepTravelKm;
      const narrowerThanCell = acrossTrackKm < cellKm;
      if (!steppedOver && !narrowerThanCell) continue;
      findings.push({
        satelliteId: satellite.id, satelliteName: satellite.name, sensorId: sensor.id, sensorName: sensor.name,
        alongTrackKm, acrossTrackKm, stepTravelKm, cellKm, steppedOver, narrowerThanCell,
      });
    }
  }
  return findings;
}
