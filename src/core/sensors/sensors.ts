import { TAU, WGS84_SEMI_MAJOR_AXIS_M, WGS84_SEMI_MINOR_AXIS_M } from "../constants.ts";
import { applyAttitudeOffset, bodyAxesEci, type AttitudeCentre } from "../spacecraft/attitude.ts";
import { lvlhAxes, vectorFromAxes, vectorToAxes } from "../frames/local-frames.ts";
import { solarIlluminationFraction } from "../environment/eclipse.ts";
import { earthAngularVelocityRadS, ecefVectorToEci, eciVectorToEcef } from "../frames/frames.ts";
import { MOON_RADIUS_M, moonPositionEciM, moonStateEci } from "../environment/moon.ts";
import { clearOfSphere } from "../environment/occultation.ts";
import { compileSensorExpression, evaluateSensorExpression } from "./sensor-expression.ts";
import { sunPositionEciM } from "../environment/sun.ts";
import { ecefToGeodetic } from "../frames/geodesy.ts";
import { hasEarthLineOfSight } from "../environment/observation.ts";
import { cameraOf, ifovOf } from "../imaging/payload.ts";
import type { AttitudeOffset, AttitudeProfile, CartesianState, Sensor, SensorGeometry, SensorPayload, SensorPayloadType, Vector3 } from "../types.ts";
import { finite, finiteVector, inRange, positive } from "../validation.ts";
import { add, cross, dot, magnitude, scale, subtract } from "../vector.ts";

const angularRoundoffTolerance = 32 * Number.EPSILON;
// Beyond this geocentric distance a line of sight may pass the Moon (perigee ~356 000 km).
const MOON_CHECK_RADIUS_M = 100_000e3;
// A target within this height of the Moon's mean radius counts as on its surface.
const LUNAR_SURFACE_BAND_M = 50e3;
export const rayRadiusRoundoffFactor = 16 * Number.EPSILON;

type SensorBasis = { x: Vector3; y: Vector3; z: Vector3 };

// Resolves a "track" pointing target id to its ECI position at a time, or null
// when the target is unknown. Provided by callers that hold the mission/snapshot.
export type SensorTargetResolver = (targetId: string, timeUnixS: number) => Vector3 | null;

// The pointing a sensor uses at a time: the active slew step's pointing when the
// schedule has a step with timeS <= now, else the sensor's base pointing.
export function resolveSlewPointing(sensor: Sensor, timeUnixS: number): Sensor["pointing"] {
  const slew = sensor.slew;
  if (!slew || slew.length === 0) return sensor.pointing;
  let active = sensor.pointing;
  for (const step of slew) if (step.timeS <= timeUnixS) active = step.pointing;
  return active;
}

function validateLabel(value: string, maximumLength: number, name: string): void {
  if (typeof value !== "string" || value.trim().length === 0 || value.length > maximumLength) {
    throw new RangeError(`${name} must be nonempty and at most ${maximumLength} characters`);
  }
}

function validateHalfAngle(value: number, name: string): void {
  positive(value, name);
  if (value >= Math.PI / 2) throw new RangeError(`${name} must be less than 90 degrees (pi/2)`);
}

function validatePointing(pointing: Sensor["pointing"]): void {
  if (!pointing || typeof pointing !== "object" || Array.isArray(pointing)) throw new RangeError("sensor.pointing must be an object");
  switch (pointing.mode) {
    case "nadir":
    case "zenith":
    case "velocity":
    case "fixed":
    case "target":
      break;
    case "radar":
      finite(pointing.referenceUnixS, "pointing.referenceUnixS");
      inRange(pointing.rateRadS, 0, TAU, "pointing.rateRadS");
      finite(pointing.phaseRad, "pointing.phaseRad");
      inRange(pointing.tiltRad, 0, Math.PI / 2, "pointing.tiltRad");
      if (pointing.tiltRad >= Math.PI / 2) throw new RangeError("pointing.tiltRad must be below 90 degrees");
      if (pointing.direction !== "cw" && pointing.direction !== "ccw") throw new RangeError("pointing.direction must be cw or ccw");
      break;
    case "rasterGround":
      finite(pointing.referenceUnixS, "pointing.referenceUnixS");
      if (!Number.isInteger(pointing.azimuthCount) || pointing.azimuthCount < 1 || pointing.azimuthCount > 360) throw new RangeError("pointing.azimuthCount must be an integer between 1 and 360");
      if (!Number.isInteger(pointing.elevationCount) || pointing.elevationCount < 1 || pointing.elevationCount > 360) throw new RangeError("pointing.elevationCount must be an integer between 1 and 360");
      positive(pointing.dwellS, "pointing.dwellS");
      finite(pointing.azimuthStepRad, "pointing.azimuthStepRad");
      finite(pointing.elevationStepRad, "pointing.elevationStepRad");
      inRange(pointing.elevationCenterRad, 0, Math.PI / 2, "pointing.elevationCenterRad");
      break;
    case "custom":
      inRange(pointing.offNadirRad, 0, Math.PI, "offNadirRad");
      finite(pointing.azimuthRad, "azimuthRad");
      break;
    case "limb":
      inRange(pointing.aboveLimbRad, -Math.PI / 2, Math.PI / 2, "aboveLimbRad");
      finite(pointing.azimuthRad, "azimuthRad");
      break;
    case "circularSweep":
      finite(pointing.referenceUnixS, "pointing.referenceUnixS");
      inRange(pointing.rateRadS, 0, TAU, "pointing.rateRadS");
      inRange(pointing.radiusRad, 0, Math.PI / 2, "pointing.radiusRad");
      finite(pointing.phaseRad, "pointing.phaseRad");
      if (pointing.direction !== "cw" && pointing.direction !== "ccw") throw new RangeError("pointing.direction must be cw or ccw");
      break;
    case "rasterSpace":
      finite(pointing.referenceUnixS, "pointing.referenceUnixS");
      if (!Number.isInteger(pointing.azimuthCount) || pointing.azimuthCount < 1 || pointing.azimuthCount > 360) throw new RangeError("pointing.azimuthCount must be an integer between 1 and 360");
      if (!Number.isInteger(pointing.elevationCount) || pointing.elevationCount < 1 || pointing.elevationCount > 360) throw new RangeError("pointing.elevationCount must be an integer between 1 and 360");
      positive(pointing.dwellS, "pointing.dwellS");
      finite(pointing.azimuthStepRad, "pointing.azimuthStepRad");
      finite(pointing.elevationStepRad, "pointing.elevationStepRad");
      if ((pointing.azimuthCount - 1) / 2 * Math.abs(pointing.azimuthStepRad) >= Math.PI / 2) throw new RangeError("pointing azimuth grid must stay below 90 degrees off nadir");
      if ((pointing.elevationCount - 1) / 2 * Math.abs(pointing.elevationStepRad) >= Math.PI / 2) throw new RangeError("pointing elevation grid must stay below 90 degrees off nadir");
      break;
    case "track":
      validateLabel(pointing.targetId, 128, "pointing.targetId");
      break;
    default:
      throw new RangeError("sensor pointing mode must be nadir, zenith, velocity, fixed, target, custom, limb, circularSweep, radar, rasterSpace, rasterGround or track");
  }
}

/** Off-nadir angle of the Earth's limb seen from a point (equatorial radius; 90° at or below the surface). */
export function earthLimbOffNadirRad(positionM: Vector3): number {
  return Math.asin(Math.min(1, WGS84_SEMI_MAJOR_AXIS_M / magnitude(positionM)));
}

export const SENSOR_PAYLOAD_TYPES = ["visible", "sar", "lwir", "mwir"] as const satisfies readonly SensorPayloadType[];

function validatePayload(payload: SensorPayload): void {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) throw new RangeError("sensor.payload must be an object");
  if (!SENSOR_PAYLOAD_TYPES.includes(payload.type)) throw new RangeError(`payload.type must be one of ${SENSOR_PAYLOAD_TYPES.join(", ")}`);
  if (payload.ifovRad !== undefined) inRange(payload.ifovRad, 1e-8, 1e-3, "payload.ifovRad");
  if (payload.apertureDiameterM !== undefined) inRange(payload.apertureDiameterM, 0.01, 50, "payload.apertureDiameterM");
  if (payload.focalLengthM !== undefined) inRange(payload.focalLengthM, 0.001, 10_000, "payload.focalLengthM");
  if (payload.pixelPitchM !== undefined) inRange(payload.pixelPitchM, 1e-7, 1e-3, "payload.pixelPitchM");
  if (payload.type !== "sar") {
    const { focalLengthM, pixelPitchM } = cameraOf(payload as Parameters<typeof cameraOf>[0]), angle = ifovOf({ focalLengthM, pixelPitchM });
    if (payload.ifovRad !== undefined && Math.abs(angle / payload.ifovRad - 1) > 0.01) throw new RangeError("payload.ifovRad must be pixelPitchM / focalLengthM: leave one out");
    inRange(angle, 1e-9, 1e-3, "payload pixelPitchM / focalLengthM");
  }
  if (payload.netdK !== undefined) inRange(payload.netdK, 0, 10, "payload.netdK");
}

export function validateSensor(sensor: Sensor): void {
  if (!sensor || typeof sensor !== "object" || Array.isArray(sensor)) throw new RangeError("sensor must be an object");
  validateLabel(sensor.id, 128, "sensor.id");
  validateLabel(sensor.name, 120, "sensor.name");
  const geometry = sensor.geometry;
  if (!geometry || typeof geometry !== "object" || Array.isArray(geometry)) throw new RangeError("sensor.geometry must be an object");
  switch (geometry.shape) {
    case "cone":
      validateHalfAngle(geometry.halfAngleRad, "halfAngleRad");
      break;
    case "rectangular":
      validateHalfAngle(geometry.alongTrackHalfAngleRad, "alongTrackHalfAngleRad");
      validateHalfAngle(geometry.crossTrackHalfAngleRad, "crossTrackHalfAngleRad");
      break;
    case "axeBlade":
      validateHalfAngle(geometry.halfAngleRad, "halfAngleRad");
      inRange(geometry.bladeAngleRad, 0, Math.PI, "bladeAngleRad");
      inRange(geometry.cutoutHalfAngleRad, 0, Math.PI / 2, "cutoutHalfAngleRad");
      if (geometry.bladeAngleRad <= 0) throw new RangeError("bladeAngleRad must be positive");
      if (geometry.cutoutHalfAngleRad >= geometry.halfAngleRad) throw new RangeError("cutoutHalfAngleRad must be smaller than halfAngleRad");
      break;
    default:
      throw new RangeError("sensor geometry shape must be cone, rectangular or axeBlade");
  }
  validatePointing(sensor.pointing);
  if (sensor.payload !== undefined) validatePayload(sensor.payload);
  const slew = sensor.slew;
  if (slew !== undefined) {
    if (!Array.isArray(slew)) throw new RangeError("sensor.slew must be an array");
    for (const step of slew) {
      if (!step || typeof step !== "object" || Array.isArray(step)) throw new RangeError("sensor.slew step must be an object");
      finite(step.timeS, "slew.timeS");
      validatePointing(step.pointing);
    }
  }
  const constraints = sensor.constraints;
  if (constraints === undefined) return;
  if (typeof constraints !== "object" || constraints === null || Array.isArray(constraints)) throw new RangeError("sensor.constraints must be an object");
  inRange(constraints.minimumRangeM, 0, Number.MAX_VALUE, "constraints.minimumRangeM");
  inRange(constraints.maximumRangeM, 0, Number.MAX_VALUE, "constraints.maximumRangeM");
  inRange(constraints.minimumElevationRad, 0, Math.PI / 2, "constraints.minimumElevationRad");
  inRange(constraints.innerCutoutHalfAngleRad, 0, Math.PI / 2, "constraints.innerCutoutHalfAngleRad");
  if (constraints.minimumRangeM > 0 && constraints.maximumRangeM > 0 && constraints.minimumRangeM >= constraints.maximumRangeM) {
    throw new RangeError("constraints.minimumRangeM must be less than constraints.maximumRangeM");
  }
  const maximumOffBoresightRad = geometry.shape === "rectangular"
    ? Math.atan(Math.hypot(Math.tan(geometry.alongTrackHalfAngleRad), Math.tan(geometry.crossTrackHalfAngleRad)))
    : geometry.halfAngleRad;
  if (constraints.innerCutoutHalfAngleRad >= maximumOffBoresightRad) {
    throw new RangeError("constraints.innerCutoutHalfAngleRad must be smaller than the field of regard");
  }
  const optionalAngle = (value: number | undefined, minimum: number, maximum: number, name: string): void => {
    if (value !== undefined) inRange(value, minimum, maximum, `constraints.${name}`);
  };
  optionalAngle(constraints.sunExclusionRad, 0, Math.PI, "sunExclusionRad");
  optionalAngle(constraints.moonExclusionRad, 0, Math.PI, "moonExclusionRad");
  optionalAngle(constraints.earthLimbExclusionRad, 0, Math.PI / 2, "earthLimbExclusionRad");
  optionalAngle(constraints.sunElevationMinRad, -Math.PI / 2, Math.PI / 2, "sunElevationMinRad");
  optionalAngle(constraints.sunElevationMaxRad, -Math.PI / 2, Math.PI / 2, "sunElevationMaxRad");
  optionalAngle(constraints.incidenceMinRad, 0, Math.PI / 2, "incidenceMinRad");
  optionalAngle(constraints.incidenceMaxRad, 0, Math.PI / 2, "incidenceMaxRad");
  if (constraints.maximumAngularRateRadS !== undefined) inRange(constraints.maximumAngularRateRadS, 0, Number.MAX_VALUE, "constraints.maximumAngularRateRadS");
  if ((constraints.sunElevationMinRad ?? -Infinity) > (constraints.sunElevationMaxRad ?? Infinity)) throw new RangeError("constraints.sunElevationMinRad must not exceed sunElevationMaxRad");
  if ((constraints.incidenceMinRad ?? -Infinity) > (constraints.incidenceMaxRad ?? Infinity)) throw new RangeError("constraints.incidenceMinRad must not exceed incidenceMaxRad");
  for (const [value, name] of [[constraints.targetLighting, "targetLighting"], [constraints.satelliteLighting, "satelliteLighting"]] as const) {
    if (value !== undefined && value !== "any" && value !== "sunlit" && value !== "shadow") throw new RangeError(`constraints.${name} must be any, sunlit or shadow`);
  }
  const gate = constraints.expressionGate;
  if (gate !== undefined) {
    if (!gate || typeof gate !== "object") throw new RangeError("constraints.expressionGate must be an object");
    if (typeof gate.minValue !== "number" || typeof gate.maxValue !== "number" || Number.isNaN(gate.minValue) || Number.isNaN(gate.maxValue)) throw new RangeError("constraints.expressionGate bounds must be numbers");
    if (gate.minValue > gate.maxValue) throw new RangeError("constraints.expressionGate.minValue must not exceed maxValue");
    const source = sensor.advanced?.custom.expression.trim() ?? "";
    if (!source) throw new RangeError("The expression access gate needs a custom expression");
    compileSensorExpression(source);
  }
}

function unit(vector: Vector3, name: string): Vector3 {
  finiteVector(vector, name);
  const maximum = Math.max(Math.abs(vector[0]), Math.abs(vector[1]), Math.abs(vector[2]));
  positive(maximum, `${name} magnitude`);
  const scaled: Vector3 = [vector[0] / maximum, vector[1] / maximum, vector[2] / maximum];
  return scale(scaled, 1 / magnitude(scaled));
}

function rotate(vector: Vector3, axis: Vector3, sine: number, cosine: number): Vector3 {
  return add(add(scale(vector, cosine), scale(cross(axis, vector), sine)), scale(axis, dot(axis, vector) * (1 - cosine)));
}

// Sensor axes in ECI. Pointing modes are defined in the orbit frame; a body-mounted
// sensor (see mountedSensors) is then turned by the rotation the satellite's manual
// attitude offset applies to its profile axes.
/**
 * What a drawn sensor ray can land on. The Earth always; the Moon too when its geocentric
 * state is given. A satellite orbiting the Moon points its nadir, LVLH axes and body attitude
 * about the Moon instead of the Earth: its sensors carry `referenceBody: "moon"` (see
 * mountedSensors), or `centralBody: "moon"` here says so for a bare sensor.
 */
export interface SensorSurfaces {
  readonly moon?: CartesianState<"ECI"> | null;
  readonly centralBody?: "earth" | "moon";
}

export type SensorSurfaceBody = "earth" | "moon";

export function sensorBasis(sensor: Sensor, state: CartesianState<"ECI">, resolveTarget?: SensorTargetResolver, surfaces?: SensorSurfaces): SensorBasis {
  const lunar = sensor.referenceBody === "moon" || surfaces?.centralBody === "moon";
  const moon = lunar ? surfaces?.moon ?? moonStateEci(state.timeUnixS) : null;
  if (moon) {
    // Directions do not change under a shift of origin: work about the Moon's centre, with
    // targets shifted the same way, and the axes that come back serve in geocentric ECI.
    const relative: CartesianState<"ECI"> = { frame: "ECI", timeUnixS: state.timeUnixS, positionM: subtract(state.positionM, moon.positionM), velocityMps: subtract(state.velocityMps, moon.velocityMps) };
    const shifted: SensorTargetResolver | undefined = resolveTarget && ((id, timeUnixS) => {
      const target = resolveTarget(id, timeUnixS);
      return target ? subtract(target, moon.positionM) : null;
    });
    return mountedBasis(sensor, pointingBasis(sensor, relative, shifted), state, { ...moon, radiusM: MOON_RADIUS_M });
  }
  return mountedBasis(sensor, pointingBasis(sensor, state, resolveTarget), state);
}

// A pointing basis turned with the satellite body when the sensor is body-mounted with an
// offset. The attitude is taken about `centre`, the body the satellite orbits.
function mountedBasis(sensor: Sensor, basis: SensorBasis, state: CartesianState<"ECI">, centre?: AttitudeCentre): SensorBasis {
  const mount = sensor.bodyMount;
  if (!mount || (mount.offset.azimuthRad === 0 && mount.offset.elevationRad === 0)) return basis;
  const nominal = bodyAxesEci(mount.attitude, state, centre);
  const turned = applyAttitudeOffset(nominal, mount.offset);
  // The sensor is fixed in the body: its axes keep their body coordinates as the body turns.
  const rotate = (vector: Vector3): Vector3 => vectorFromAxes(turned, vectorToAxes(nominal, vector));
  return { x: rotate(basis.x), y: rotate(basis.y), z: rotate(basis.z) };
}

/**
 * The custom pointing that aims a sensor's boresight along `directionEci` (from the
 * satellite): the inverse of the "custom" case of pointingBasis. A body-mounted sensor (see
 * mountedSensors) is aimed through its mount, so the turned boresight is the one that points
 * there; a lunar sensor's off-nadir angle is from the Moon's nadir.
 */
export function customPointingToward(sensor: Sensor, state: CartesianState<"ECI">, directionEci: Vector3): { readonly mode: "custom"; readonly offNadirRad: number; readonly azimuthRad: number } {
  let direction = unit(directionEci, "pointing direction");
  const moon = sensor.referenceBody === "moon" ? moonStateEci(state.timeUnixS) : null;
  const local: CartesianState<"ECI"> = moon
    ? { frame: "ECI", timeUnixS: state.timeUnixS, positionM: subtract(state.positionM, moon.positionM), velocityMps: subtract(state.velocityMps, moon.velocityMps) }
    : state;
  const mount = sensor.bodyMount;
  if (mount && (mount.offset.azimuthRad !== 0 || mount.offset.elevationRad !== 0)) {
    // mountedBasis turns a pointing axis v to turned·(nominal⁻¹·v); undo that.
    const nominal = bodyAxesEci(mount.attitude, state, moon ? { ...moon, radiusM: MOON_RADIUS_M } : undefined);
    const turned = applyAttitudeOffset(nominal, mount.offset);
    direction = vectorFromAxes(nominal, vectorToAxes(turned, direction));
  }
  const { x, y, z } = lvlhAxes(local);
  // pointingBasis gives boresight = cos θ z + sin θ (cos α x + sin α y).
  const offNadirRad = Math.acos(Math.max(-1, Math.min(1, dot(direction, z))));
  const azimuth = Math.atan2(dot(direction, y), dot(direction, x));
  return { mode: "custom", offNadirRad, azimuthRad: offNadirRad < 1e-12 ? 0 : (azimuth + TAU) % TAU };
}

const mountCache = new WeakMap<readonly Sensor[], { readonly key: string; readonly sensors: readonly Sensor[] }>();
// The satellite's sensors, mounted on its body when it has a nonzero attitude offset, and
// tagged with referenceBody "moon" when it orbits the Moon. `offset` overrides the bus offset
// (e.g. a ring drag preview).
export function mountedSensors(satellite: { readonly sensors: readonly Sensor[]; readonly bus?: { readonly attitude: AttitudeProfile; readonly attitudeOffset?: AttitudeOffset }; readonly centralBody?: "earth" | "moon"; readonly ephemeris?: { readonly frame?: string } }, offset?: AttitudeOffset): readonly Sensor[] {
  const bus = satellite.bus;
  const effective = offset ?? bus?.attitudeOffset;
  // The same test as satelliteBody (central-body.ts): an ephemeris in a Moon frame, else centralBody.
  const lunar = satellite.ephemeris ? satellite.ephemeris.frame === "MOON" || satellite.ephemeris.frame === "MOON_FIXED" : satellite.centralBody === "moon";
  const mounted = Boolean(bus && effective && (effective.azimuthRad !== 0 || effective.elevationRad !== 0));
  if ((!mounted && !lunar) || satellite.sensors.length === 0) return satellite.sensors;
  const key = `${lunar}|${mounted ? `${effective!.azimuthRad},${effective!.elevationRad},${JSON.stringify(bus!.attitude)}` : ""}`;
  const hit = mountCache.get(satellite.sensors);
  if (hit?.key === key) return hit.sensors;
  const sensors = satellite.sensors.map(sensor => ({
    ...sensor,
    ...(mounted ? { bodyMount: { attitude: bus!.attitude, offset: effective! } } : {}),
    ...(lunar ? { referenceBody: "moon" as const } : {}),
  }));
  mountCache.set(satellite.sensors, { key, sensors });
  return sensors;
}

function pointingBasis(sensor: Sensor, state: CartesianState<"ECI">, resolveTarget?: SensorTargetResolver): SensorBasis {
  validateSensor(sensor);
  if (!state || state.frame !== "ECI") throw new RangeError("state.frame must be ECI");
  finite(state.timeUnixS, "timeUnixS");
  finiteVector(state.positionM, "positionM");
  finiteVector(state.velocityMps, "velocityMps");
  const { x, y, z } = lvlhAxes(state);
  const pointing = resolveSlewPointing(sensor, state.timeUnixS);
  switch (pointing.mode) {
    case "nadir":
    case "fixed":
    case "target":
      return { x, y, z };
    case "zenith":
      return { x: scale(x, -1), y, z: scale(z, -1) };
    case "velocity": {
      const velocity = unit(state.velocityMps, "velocityMps");
      const velocityX = unit(cross(y, velocity), "velocity-pointing X");
      return { x: velocityX, y: unit(cross(velocity, velocityX), "velocity-pointing Y"), z: velocity };
    }
    case "track": {
      const target = resolveTarget?.(pointing.targetId, state.timeUnixS);
      if (!target) return { x, y, z }; // unknown target: fall back to nadir
      const boresight = unit(subtract(target, state.positionM), "track boresight");
      const reference = Math.abs(dot(x, boresight)) < 1 - angularRoundoffTolerance ? x : y;
      const alongTrack = unit(subtract(reference, scale(boresight, dot(reference, boresight))), "track reference axis");
      return { x: alongTrack, y: unit(cross(boresight, alongTrack), "track cross axis"), z: boresight };
    }
    case "custom":
    case "limb": {
      const azimuth = pointing.azimuthRad % TAU;
      const axis = unit(subtract(scale(y, Math.cos(azimuth)), scale(x, Math.sin(azimuth))), "pointing rotation axis");
      const angle = pointing.mode === "custom" ? pointing.offNadirRad
        : Math.min(Math.PI, Math.max(0, earthLimbOffNadirRad(state.positionM) + pointing.aboveLimbRad));
      const sine = angle === Math.PI ? 0 : Math.sin(angle);
      const cosine = Math.cos(angle);
      return { x: rotate(x, axis, sine, cosine), y: rotate(y, axis, sine, cosine), z: rotate(z, axis, sine, cosine) };
    }
    case "circularSweep": {
      const direction = pointing.direction === "ccw" ? -1 : 1;
      const phase = direction * (state.timeUnixS - pointing.referenceUnixS) * pointing.rateRadS + pointing.phaseRad;
      const sine = Math.sin(pointing.radiusRad);
      const boresight = unit(add(add(scale(z, Math.cos(pointing.radiusRad)), scale(x, sine * Math.sin(phase))), scale(y, -sine * Math.cos(phase))), "sweep boresight");
      const reference = Math.abs(dot(x, boresight)) < 1 - angularRoundoffTolerance ? x : y;
      const alongTrack = unit(subtract(reference, scale(boresight, dot(reference, boresight))), "sweep reference axis");
      return { x: alongTrack, y: unit(cross(boresight, alongTrack), "sweep cross axis"), z: boresight };
    }
    case "radar":
    case "rasterGround": {
      const up = scale(z, -1);
      const pole: Vector3 = [0, 0, 1];
      const northRaw = subtract(pole, scale(up, dot(up, pole)));
      const north = magnitude(northRaw) > angularRoundoffTolerance ? unit(northRaw, "local north") : x;
      const east = unit(cross(north, up), "local east");
      let azimuth: number;
      let elevation: number;
      if (pointing.mode === "radar") {
        azimuth = pointing.phaseRad + (pointing.direction === "ccw" ? -1 : 1) * (state.timeUnixS - pointing.referenceUnixS) * pointing.rateRadS;
        elevation = pointing.tiltRad;
      } else {
        const cycle = pointing.azimuthCount * pointing.elevationCount;
        const cell = ((Math.floor((state.timeUnixS - pointing.referenceUnixS) / pointing.dwellS) % cycle) + cycle) % cycle;
        const row = Math.floor(cell / pointing.azimuthCount);
        const column = row % 2 === 0 ? cell % pointing.azimuthCount : pointing.azimuthCount - 1 - (cell % pointing.azimuthCount);
        azimuth = (column - (pointing.azimuthCount - 1) / 2) * pointing.azimuthStepRad;
        elevation = Math.min(Math.max(pointing.elevationCenterRad + (row - (pointing.elevationCount - 1) / 2) * pointing.elevationStepRad, 0), 89 * Math.PI / 180);
      }
      const horizontal = add(scale(east, Math.cos(azimuth)), scale(north, Math.sin(azimuth)));
      const boresight = unit(add(scale(horizontal, Math.cos(elevation)), scale(up, Math.sin(elevation))), "horizon-scan boresight");
      const reference = Math.abs(dot(x, boresight)) < 1 - angularRoundoffTolerance ? x : y;
      const alongTrack = unit(subtract(reference, scale(boresight, dot(reference, boresight))), "horizon-scan reference axis");
      return { x: alongTrack, y: unit(cross(boresight, alongTrack), "horizon-scan cross axis"), z: boresight };
    }
    case "rasterSpace": {
      const cycle = pointing.azimuthCount * pointing.elevationCount;
      const cell = ((Math.floor((state.timeUnixS - pointing.referenceUnixS) / pointing.dwellS) % cycle) + cycle) % cycle;
      const row = Math.floor(cell / pointing.azimuthCount);
      const column = row % 2 === 0 ? cell % pointing.azimuthCount : pointing.azimuthCount - 1 - (cell % pointing.azimuthCount);
      const azimuth = (column - (pointing.azimuthCount - 1) / 2) * pointing.azimuthStepRad;
      const elevation = (row - (pointing.elevationCount - 1) / 2) * pointing.elevationStepRad;
      const boresight = unit(add(add(z, scale(x, Math.tan(azimuth))), scale(y, Math.tan(elevation))), "raster boresight");
      const reference = Math.abs(dot(x, boresight)) < 1 - angularRoundoffTolerance ? x : y;
      const alongTrack = unit(subtract(reference, scale(boresight, dot(reference, boresight))), "raster reference axis");
      return { x: alongTrack, y: unit(cross(boresight, alongTrack), "raster cross axis"), z: boresight };
    }
  }
}

// targetVelocityEciMps feeds the angular-rate limit and the expression gate; when it is
// omitted the target is treated as fixed to the rotating Earth. `knownBasis` is
// sensorBasis(sensor, stateECI, resolveTarget) when the caller already has it (it depends on
// the satellite and pointing, not the target), saving its work across many targets.
export function sensorCoversTarget(sensor: Sensor, stateECI: CartesianState<"ECI">, targetPositionEciM: Vector3, resolveTarget?: SensorTargetResolver, targetVelocityEciMps?: Vector3, knownBasis?: ReturnType<typeof sensorBasis>): boolean {
  const basis = knownBasis ?? sensorBasis(sensor, stateECI, resolveTarget);
  finiteVector(targetPositionEciM, "targetPositionEciM");
  const displacement = subtract(targetPositionEciM, stateECI.positionM);
  finiteVector(displacement, "sensor-target displacementM");
  if (displacement.every((value) => value === 0)) return false;
  const direction = unit(displacement, "sensor-target direction");
  const forward = dot(direction, basis.z);
  if (forward <= 0) return false;
  const along = dot(direction, basis.x);
  const across = dot(direction, basis.y);
  const geometry = sensor.geometry;
  const offBoresightRad = Math.atan2(Math.hypot(along, across), forward);
  let withinAngles: boolean;
  if (geometry.shape === "cone") {
    withinAngles = offBoresightRad <= geometry.halfAngleRad + angularRoundoffTolerance;
  } else if (geometry.shape === "axeBlade") {
    // Two blade lobes centred on ±90° azimuth, each an annular sector: cutoutHalfAngleRad is
    // the central hole the blades are cut around, halfAngleRad the outer edge. Azimuths
    // between the lobes see nothing, as in the legacy footprint shader.
    const azimuth = Math.atan2(across, along);
    const lobeDistance = Math.abs(Math.abs(azimuth) - Math.PI / 2);
    withinAngles = lobeDistance <= geometry.bladeAngleRad / 2 + angularRoundoffTolerance
      && offBoresightRad <= geometry.halfAngleRad + angularRoundoffTolerance
      && offBoresightRad >= geometry.cutoutHalfAngleRad - angularRoundoffTolerance;
  } else {
    withinAngles = Math.atan2(Math.abs(along), forward) <= geometry.alongTrackHalfAngleRad + angularRoundoffTolerance
      && Math.atan2(Math.abs(across), forward) <= geometry.crossTrackHalfAngleRad + angularRoundoffTolerance;
  }
  if (!withinAngles || !hasEarthLineOfSight(stateECI.positionM, targetPositionEciM)) return false;
  // The Moon blocks the view too, but only a path with an end beyond cislunar-near space can
  // reach it (the Moon never comes within 350 000 km), so Earth-orbit coverage skips the test.
  let moonM: Vector3 | null = null;
  const nearMoon = magnitude(stateECI.positionM) > MOON_CHECK_RADIUS_M || magnitude(targetPositionEciM) > MOON_CHECK_RADIUS_M;
  if (nearMoon) {
    moonM = moonPositionEciM(stateECI.timeUnixS);
    // A target on the surface touches the sphere: test against one a hair smaller.
    if (!clearOfSphere(stateECI.positionM, targetPositionEciM, moonM, MOON_RADIUS_M * (1 - 1e-7))) return false;
  }
  const constraints = sensor.constraints;
  if (!constraints) return true;
  if (constraints.innerCutoutHalfAngleRad > 0 && offBoresightRad <= constraints.innerCutoutHalfAngleRad + angularRoundoffTolerance) return false;
  const rangeM = magnitude(displacement);
  if (constraints.minimumRangeM > 0 && rangeM < constraints.minimumRangeM) return false;
  if (constraints.maximumRangeM > 0 && rangeM > constraints.maximumRangeM) return false;
  const onMoon = moonM !== null && magnitude(subtract(targetPositionEciM, moonM)) < MOON_RADIUS_M + LUNAR_SURFACE_BAND_M;
  if (constraints.minimumElevationRad > 0 && onMoon) {
    // A target on the Moon: elevation above its local horizon, the sphere's normal.
    const up = unit(subtract(targetPositionEciM, moonM!), "lunar target up");
    const sineElevation = dot(up, scale(displacement, -1 / magnitude(displacement)));
    if (sineElevation < Math.sin(constraints.minimumElevationRad)) return false;
  } else if (constraints.minimumElevationRad > 0) {
    const targetEcefM = eciVectorToEcef(targetPositionEciM, stateECI.timeUnixS);
    const satelliteEcefM = eciVectorToEcef(stateECI.positionM, stateECI.timeUnixS);
    const geodetic = ecefToGeodetic(targetEcefM);
    const cosineLatitude = Math.abs(geodetic.latitudeRad) === Math.PI / 2 ? 0 : Math.cos(geodetic.latitudeRad);
    const up: Vector3 = [
      cosineLatitude * Math.cos(geodetic.longitudeRad),
      cosineLatitude * Math.sin(geodetic.longitudeRad),
      Math.sin(geodetic.latitudeRad),
    ];
    const displacementEcefM = subtract(satelliteEcefM, targetEcefM);
    const sineElevation = dot(up, scale(displacementEcefM, 1 / magnitude(displacementEcefM)));
    if (sineElevation < Math.sin(constraints.minimumElevationRad)) return false;
  }
  if (!hasExtendedConstraints(sensor)) return true;
  return passesExtendedConstraints(sensor, stateECI, basis, targetPositionEciM, displacement, targetVelocityEciMps);
}

// True when the sensor uses any constraint beyond range, elevation and inner cutout. Those
// are evaluated only on the scalar path, so the WASM coverage kernel must be skipped.
export function hasExtendedConstraints(sensor: Sensor): boolean {
  const c = sensor.constraints;
  if (!c) return false;
  return (c.sunExclusionRad ?? 0) > 0 || (c.moonExclusionRad ?? 0) > 0 || (c.earthLimbExclusionRad ?? 0) > 0
    || c.sunElevationMinRad !== undefined || c.sunElevationMaxRad !== undefined
    || c.incidenceMinRad !== undefined || c.incidenceMaxRad !== undefined
    || (c.targetLighting ?? "any") !== "any" || (c.satelliteLighting ?? "any") !== "any"
    || (c.maximumAngularRateRadS ?? 0) > 0 || c.expressionGate !== undefined;
}

const clampUnit = (value: number): number => Math.max(-1, Math.min(1, value));
const sunDiscHalfAngleRad = 0.267 * Math.PI / 180;

// Velocity of a point fixed to the rotating Earth, in ECI (rotation about the ECI z axis).
export function earthFixedVelocityEci(positionEciM: Vector3, timeUnixS: number): Vector3 {
  const omega = earthAngularVelocityRadS(timeUnixS);
  return [-omega * positionEciM[1], omega * positionEciM[0], 0];
}

function passesExtendedConstraints(sensor: Sensor, stateECI: CartesianState<"ECI">, basis: SensorBasis, targetPositionEciM: Vector3, displacement: Vector3, targetVelocityEciMps: Vector3 | undefined): boolean {
  const c = sensor.constraints!;
  const timeUnixS = stateECI.timeUnixS;
  const satM = stateECI.positionM;
  const rangeM = magnitude(displacement);
  const los = scale(displacement, 1 / rangeM);
  const angleFromLos = (vector: Vector3): number => Math.acos(clampUnit(dot(los, vector) / magnitude(vector)));
  let sunCache: Vector3 | undefined;
  const sun = (): Vector3 => (sunCache ??= sunPositionEciM(timeUnixS));

  if ((c.sunExclusionRad ?? 0) > 0 && angleFromLos(subtract(sun(), satM)) < c.sunExclusionRad!) return false;
  if ((c.moonExclusionRad ?? 0) > 0 && angleFromLos(subtract(moonPositionEciM(timeUnixS), satM)) < c.moonExclusionRad!) return false;
  if ((c.earthLimbExclusionRad ?? 0) > 0) {
    const satRadiusM = magnitude(satM);
    const earthAngularRadiusRad = Math.asin(Math.min(1, WGS84_SEMI_MAJOR_AXIS_M / satRadiusM));
    const offNadirRad = Math.acos(clampUnit(-dot(los, satM) / satRadiusM));
    if (Math.abs(offNadirRad - earthAngularRadiusRad) < c.earthLimbExclusionRad!) return false;
  }

  let groundCache: { readonly upEci: Vector3; readonly latitudeRad: number; readonly longitudeRad: number; readonly heightM: number } | undefined;
  const ground = (): NonNullable<typeof groundCache> => {
    if (groundCache) return groundCache;
    const geodetic = ecefToGeodetic(eciVectorToEcef(targetPositionEciM, timeUnixS));
    const cosLat = Math.cos(geodetic.latitudeRad);
    const upEcef: Vector3 = [cosLat * Math.cos(geodetic.longitudeRad), cosLat * Math.sin(geodetic.longitudeRad), Math.sin(geodetic.latitudeRad)];
    groundCache = { upEci: ecefVectorToEci(upEcef, timeUnixS), latitudeRad: geodetic.latitudeRad, longitudeRad: geodetic.longitudeRad, heightM: geodetic.heightM };
    return groundCache;
  };
  const targetLighting = c.targetLighting ?? "any";
  if (c.sunElevationMinRad !== undefined || c.sunElevationMaxRad !== undefined || targetLighting !== "any") {
    const toSun = subtract(sun(), targetPositionEciM);
    const sunElevationRad = Math.asin(clampUnit(dot(toSun, ground().upEci) / magnitude(toSun)));
    if (c.sunElevationMinRad !== undefined && sunElevationRad < c.sunElevationMinRad) return false;
    if (c.sunElevationMaxRad !== undefined && sunElevationRad > c.sunElevationMaxRad) return false;
    if (targetLighting !== "any") {
      // Within 10 km of the ellipsoid the conical shadow model is ill-posed, so ground
      // points use the Sun's elevation with its disc, as the expression variables do.
      const fraction = ground().heightM < 10_000
        ? Math.max(0, Math.min(1, (sunElevationRad + sunDiscHalfAngleRad) / (2 * sunDiscHalfAngleRad)))
        : solarIlluminationFraction(targetPositionEciM, sun());
      if ((fraction >= 0.5) !== (targetLighting === "sunlit")) return false;
    }
  }
  if (c.incidenceMinRad !== undefined || c.incidenceMaxRad !== undefined) {
    const incidenceRad = Math.PI / 2 - Math.asin(clampUnit(-dot(los, ground().upEci)));
    if (c.incidenceMinRad !== undefined && incidenceRad < c.incidenceMinRad) return false;
    if (c.incidenceMaxRad !== undefined && incidenceRad > c.incidenceMaxRad) return false;
  }
  const satelliteLighting = c.satelliteLighting ?? "any";
  if (satelliteLighting !== "any" && (solarIlluminationFraction(satM, sun()) >= 0.5) !== (satelliteLighting === "sunlit")) return false;

  const targetVelocity = targetVelocityEciMps ?? earthFixedVelocityEci(targetPositionEciM, timeUnixS);
  if ((c.maximumAngularRateRadS ?? 0) > 0) {
    const relative = subtract(stateECI.velocityMps, targetVelocity);
    const transverse = subtract(relative, scale(los, dot(relative, los)));
    if (magnitude(transverse) / rangeM > c.maximumAngularRateRadS!) return false;
  }
  if (c.expressionGate) {
    const source = sensor.advanced?.custom.expression.trim() ?? "";
    if (!source) return false;
    const g = ground();
    const value = evaluateSensorExpression(compileSensorExpression(source), sensor, stateECI, basis, {
      positionEciM: targetPositionEciM, velocityEciMps: targetVelocity, latitudeRad: g.latitudeRad, longitudeRad: g.longitudeRad, heightM: g.heightM,
    });
    if (!(value >= c.expressionGate.minValue && value <= c.expressionGate.maxValue)) return false;
  }
  return true;
}

function ellipsoidScaled(vector: Vector3): Vector3 {
  return [vector[0] / WGS84_SEMI_MAJOR_AXIS_M, vector[1] / WGS84_SEMI_MAJOR_AXIS_M, vector[2] / WGS84_SEMI_MINOR_AXIS_M];
}

function ellipsoidSurfaceM(scaledPosition: Vector3): Vector3 {
  const point = unit(scaledPosition, "ellipsoid intersection");
  return [point[0] * WGS84_SEMI_MAJOR_AXIS_M, point[1] * WGS84_SEMI_MAJOR_AXIS_M, point[2] * WGS84_SEMI_MINOR_AXIS_M];
}

export function intersectEarthRay(originM: Vector3, direction: Vector3): Vector3 | null {
  finiteVector(originM, "originM");
  const scaledDirection = unit(ellipsoidScaled(unit(direction, "ray direction")), "ellipsoid-scaled direction");
  const origin = ellipsoidScaled(originM);
  const originRadius = magnitude(origin);
  const radiusRoundoff = rayRadiusRoundoffFactor * Math.max(1, originRadius);
  if (radiusRoundoff >= 1) throw new RangeError("ray roundoff is too large to resolve Earth intersection");
  if (Math.abs(originRadius - 1) <= radiusRoundoff) return ellipsoidSurfaceM(origin);
  const projection = dot(origin, scaledDirection);
  const perpendicular = cross(origin, scaledDirection);
  const closestRadius = magnitude(perpendicular);
  if (closestRadius > 1 + radiusRoundoff) return null;
  const halfChord = Math.sqrt(Math.max(0, (1 - closestRadius) * (1 + closestRadius)));
  const constant = (originRadius - 1) * (originRadius + 1);
  const stableRoot = -projection - (projection >= 0 ? halfChord : -halfChord);
  const otherRoot = constant / stableRoot;
  const nearRoot = projection >= 0 ? stableRoot : otherRoot;
  const farRoot = projection >= 0 ? otherRoot : stableRoot;
  if (farRoot < 0) return null;
  const offset = nearRoot >= 0 ? -halfChord : halfChord;
  const closest = cross(scaledDirection, perpendicular);
  return ellipsoidSurfaceM(add(closest, scale(scaledDirection, offset)));
}

// The shortest beam drawn for a sensor ray that misses the Earth, for satellites so low that
// their horizon is close by.
export const MINIMUM_SPACE_BEAM_M = 2_000e3;

/** Where a ray first meets the Moon's sphere centred at `moonM`, or null when it misses. */
export function intersectMoonRay(originM: Vector3, direction: Vector3, moonM: Vector3): Vector3 | null {
  const d = unit(direction, "ray direction");
  const offset = subtract(originM, moonM);
  const along = dot(offset, d);
  const discriminant = along * along - (dot(offset, offset) - MOON_RADIUS_M * MOON_RADIUS_M);
  if (discriminant < 0) return null;
  const root = Math.sqrt(discriminant);
  const near = -along - root;
  const distance = near >= 0 ? near : -along + root;
  if (distance < 0) return null;
  return add(originM, scale(d, distance));
}

/** The first surface a ray meets, the Earth or (when given) the Moon, or null. */
export function intersectSurfaceRay(originM: Vector3, direction: Vector3, surfaces?: SensorSurfaces): { readonly pointM: Vector3; readonly body: SensorSurfaceBody } | null {
  const earth = intersectEarthRay(originM, direction);
  const moon = surfaces?.moon ? intersectMoonRay(originM, direction, surfaces.moon.positionM) : null;
  if (earth && moon) {
    return magnitude(subtract(moon, originM)) < magnitude(subtract(earth, originM)) ? { pointM: moon, body: "moon" } : { pointM: earth, body: "earth" };
  }
  if (earth) return { pointM: earth, body: "earth" };
  if (moon) return { pointM: moon, body: "moon" };
  return null;
}

/**
 * Where a sensor ray from `originM` ends when drawn: on the Earth (or the Moon, when the
 * surfaces include it) where it hits, otherwise out in space at the horizon distance of the
 * body the satellite orbits (where a ray grazing its limb meets it, so the beam runs on
 * smoothly as the ray leaves the limb), and never shorter than the minimum beam.
 */
export function sensorRayEnd(originM: Vector3, direction: Vector3, surfaces?: SensorSurfaces): { readonly pointM: Vector3; readonly hit: boolean; readonly body: SensorSurfaceBody | null } {
  const hit = intersectSurfaceRay(originM, direction, surfaces);
  if (hit) return { pointM: hit.pointM, hit: true, body: hit.body };
  const aboutMoon = surfaces?.centralBody === "moon" && surfaces.moon;
  const radius = aboutMoon ? magnitude(subtract(originM, surfaces.moon!.positionM)) : magnitude(originM);
  const bodyRadius = aboutMoon ? MOON_RADIUS_M : WGS84_SEMI_MAJOR_AXIS_M;
  const horizonRange = Math.sqrt(Math.max(0, radius * radius - bodyRadius * bodyRadius));
  const minimumBeam = MINIMUM_SPACE_BEAM_M * bodyRadius / WGS84_SEMI_MAJOR_AXIS_M;
  return { pointM: add(originM, scale(unit(direction, "ray direction"), Math.max(horizonRange, minimumBeam))), hit: false, body: null };
}

export function boundaryDirection(geometry: SensorGeometry, fraction: number): Vector3 {
  const azimuth = TAU * fraction;
  if (geometry.shape === "cone" || geometry.shape === "axeBlade") {
    let offBoresightRad = geometry.halfAngleRad;
    if (geometry.shape === "axeBlade") {
      const lobeDistance = Math.abs((azimuth % Math.PI) - Math.PI / 2);
      offBoresightRad = lobeDistance <= geometry.bladeAngleRad / 2 ? geometry.halfAngleRad : geometry.cutoutHalfAngleRad;
    }
    const sine = Math.sin(offBoresightRad);
    return [sine * Math.cos(azimuth), sine * Math.sin(azimuth), Math.cos(offBoresightRad)];
  }
  const along = Math.tan(geometry.alongTrackHalfAngleRad);
  const across = Math.tan(geometry.crossTrackHalfAngleRad);
  const perimeter = 4 * fraction;
  if (perimeter < 1) return unit([along, across * (2 * perimeter - 1), 1], "rectangle boundary");
  if (perimeter < 2) return unit([along * (3 - 2 * perimeter), across, 1], "rectangle boundary");
  if (perimeter < 3) return unit([-along, across * (5 - 2 * perimeter), 1], "rectangle boundary");
  return unit([along * (2 * perimeter - 7), -across, 1], "rectangle boundary");
}

function coneDirection(azimuth: number, offBoresightRad: number): Vector3 {
  const sine = Math.sin(offBoresightRad);
  return [sine * Math.cos(azimuth), sine * Math.sin(azimuth), Math.cos(offBoresightRad)];
}

// The half angle of the hole at the centre of a sensor's field of view: an axe blade's own
// cutout, or the near-range exclusion a SAR sets with constraints.innerCutoutHalfAngleRad,
// whichever is wider. sensorCoversTarget rejects both, so the drawn footprint must too.
export function sensorCutoutHalfAngleRad(sensor: Sensor): number {
  const geometryCutoutRad = sensor.geometry.shape === "axeBlade" ? sensor.geometry.cutoutHalfAngleRad : 0;
  return Math.max(geometryCutoutRad, sensor.constraints?.innerCutoutHalfAngleRad ?? 0);
}

// A boundary direction pulled in to the central hole along its own azimuth. Where the
// boundary is already inside the hole (between axe-blade lobes, or a narrow rectangle side)
// it is returned unchanged, so the region between the two collapses to nothing.
export function cutoutDirection(boundary: Vector3, cutoutHalfAngleRad: number): Vector3 {
  const offBoresightRad = Math.acos(Math.max(-1, Math.min(1, boundary[2] / magnitude(boundary))));
  if (cutoutHalfAngleRad >= offBoresightRad) return boundary;
  return coneDirection(Math.atan2(boundary[1], boundary[0]), cutoutHalfAngleRad);
}

// Whether the sensor covers anything at all at one azimuth (the same fraction
// boundaryDirection takes). An axe blade's two lobes leave the azimuths between them
// uncovered, so nothing should be drawn there — legacy built each blade's geometry only
// across its own angular width. Every other shape covers every azimuth.
export function sensorAzimuthCovered(geometry: SensorGeometry, fraction: number): boolean {
  if (geometry.shape !== "axeBlade") return true;
  const azimuth = TAU * fraction;
  const lobeDistance = Math.abs((azimuth % Math.PI) - Math.PI / 2);
  return lobeDistance <= geometry.bladeAngleRad / 2;
}

// How many closed loops the covered region's outline needs. A cone or rectangle is one
// loop, plus one around its central hole if it has one; an axe blade is two, one per lobe,
// because the lobes are separate regions each already drawn around the hole.
export function sensorOutlineLoops(geometry: SensorGeometry, cutoutHalfAngleRad = 0): number {
  return geometry.shape === "axeBlade" || cutoutHalfAngleRad > 0 ? 2 : 1;
}

// A point on the outline of one loop, traced over fraction in [0, 1). A blade lobe runs
// along its outer arc, in along one radial edge, back along the central cutout arc, and out
// along the other edge. For a cone or rectangle, loop 0 is the boundary and loop 1 the hole.
export function sensorOutlineDirection(geometry: SensorGeometry, fraction: number, loop = 0, cutoutHalfAngleRad = 0): Vector3 {
  if (!Number.isInteger(loop) || loop < 0 || loop >= sensorOutlineLoops(geometry, cutoutHalfAngleRad)) throw new RangeError("sensor outline loop is out of range");
  if (geometry.shape !== "axeBlade") {
    const boundary = boundaryDirection(geometry, fraction);
    return loop === 0 ? boundary : cutoutDirection(boundary, cutoutHalfAngleRad);
  }
  const centre = loop === 0 ? Math.PI / 2 : -Math.PI / 2;
  const half = geometry.bladeAngleRad / 2;
  const outer = geometry.halfAngleRad;
  const inner = Math.min(outer, Math.max(geometry.cutoutHalfAngleRad, cutoutHalfAngleRad));
  const arc = 0.45;
  if (fraction < arc) return coneDirection(centre - half + (fraction / arc) * 2 * half, outer);
  if (fraction < 0.5) return coneDirection(centre + half, outer + ((fraction - arc) / (0.5 - arc)) * (inner - outer));
  if (fraction < 0.5 + arc) return coneDirection(centre + half - ((fraction - 0.5) / arc) * 2 * half, inner);
  return coneDirection(centre - half, inner + ((fraction - 0.5 - arc) / (0.5 - arc)) * (outer - inner));
}

export function sensorFootprint(sensor: Sensor, stateECI: CartesianState<"ECI">, samples = 64, resolveTarget?: SensorTargetResolver, surfaces?: SensorSurfaces): readonly (Vector3 | null)[] {
  if (!Number.isInteger(samples) || samples < 4 || samples > 4096) throw new RangeError("samples must be an integer between 4 and 4096");
  const basis = sensorBasis(sensor, stateECI, resolveTarget, surfaces);
  // With the Moon among the surfaces, the outline lands on whichever body each ray meets first.
  const castRay = (direction: Vector3): Vector3 | null => surfaces?.moon ? intersectSurfaceRay(stateECI.positionM, direction, surfaces)?.pointM ?? null : intersectEarthRay(stateECI.positionM, direction);
  const boresightHit = castRay(basis.z);
  // Multi-loop outlines (an axe blade's two lobes, or a boundary and its central hole) are returned in one array with a null
  // between the loops, the same separator a boundary point that misses the Earth uses: a
  // caller draws each run of consecutive points as its own closed outline.
  const cutoutRad = sensorCutoutHalfAngleRad(sensor);
  const loops = sensorOutlineLoops(sensor.geometry, cutoutRad);
  const perLoop = Math.floor(samples / loops) - (loops > 1 ? 1 : 0);
  const points: (Vector3 | null)[] = [];
  for (let index = 0; index < samples; index += 1) {
    const loop = Math.min(loops - 1, Math.floor(index / (perLoop + (loops > 1 ? 1 : 0))));
    const step = index - loop * (perLoop + (loops > 1 ? 1 : 0));
    if (step >= perLoop) {
      points.push(null);
      continue;
    }
    const local = sensorOutlineDirection(sensor.geometry, step / perLoop, loop, cutoutRad);
    const boundary = add(add(scale(basis.x, local[0]), scale(basis.y, local[1])), scale(basis.z, local[2]));
    const boundaryHit = castRay(boundary);
    if (boundaryHit !== null || boresightHit === null) {
      points.push(boundaryHit);
      continue;
    }
    let lower = 0;
    let upper = 1;
    let limbHit = boresightHit;
    for (let iteration = 0; iteration < 60; iteration += 1) {
      const fraction = (lower + upper) / 2;
      if (fraction === lower || fraction === upper) break;
      const ray = add(scale(basis.z, 1 - fraction), scale(boundary, fraction));
      const hit = castRay(ray);
      if (hit === null) upper = fraction;
      else {
        lower = fraction;
        limbHit = hit;
      }
    }
    points.push(limbHit);
  }
  return points;
}
