// Spacecraft bus resources: solar array power, battery state of charge and a
// lumped thermal model, driven by the orbit, the attitude profile and a conical
// Earth shadow.
//
// Model (deliberately simple; see docs/physics-and-frames.md):
// - Shadow: spherical-Earth conical umbra/penumbra with the visible fraction of the
//   solar disk (Montenbruck & Gill, Satellite Orbits, §3.4.2). Mean Earth radius.
// - Solar flux 1361 W/m² scaled by the almanac Earth–Sun distance.
// - Earth IR 237 W/m² and albedo 0.30 reach a plate through the view factor
//   (Re/r)²·max(0, n·nadir), exact only while the whole Earth disk is above the
//   plate's horizon. Albedo additionally scales with the cosine of the solar zenith
//   angle at the sub-satellite point.
// - Power: arrays deliver flux·area·efficiency·cos(incidence); a single-axis array
//   rotates about its drive axis for the best incidence. Surplus charges the battery
//   at chargeEfficiency; deficit drains it through dischargeEfficiency. A full
//   battery sheds surplus at the array (not heat on the bus); an empty battery
//   reports the unmet load.
// - Thermal: one isothermal bus node whose dissipation is the served load plus
//   battery losses, exchanging heat only through its radiators. Each array is its own
//   node, absorbing on its cell side, radiating from both sides, and removing the
//   electrical energy it delivers.
// - Integration: fixed steps on a grid anchored at the start time, Heun's method for
//   temperatures, so a state at time t does not depend on how it was reached.
import { bodyToEci, eciToBody, satelliteBodyAxes, validateAttitude, validateAttitudeOffset, type AttitudeCentre, type BodyAxes } from "./attitude.ts";
import { attitudeCentre } from "../scenario/central-body.ts";
import { solarIlluminationFractionEarthMoon } from "../environment/eclipse.ts";
import { moonPositionEciM } from "../environment/moon.ts";
import { propagateSatellite } from "../propagation/orbit.ts";
import { maneuverTimeline } from "../maneuvers/propulsion.ts";
import { sunPositionEciM } from "../environment/sun.ts";
import type { CartesianState, SatelliteBus, SolarArray, Vector3 } from "../types.ts";
import { finite, finiteVector, inRange, positive } from "../validation.ts";
import { cross, dot, magnitude, scale, subtract } from "../vector.ts";

export const SOLAR_CONSTANT_W_M2 = 1361;
export const EARTH_IR_W_M2 = 237;
export const EARTH_ALBEDO = 0.3;
/** The Moon's Bond albedo. */
export const MOON_ALBEDO = 0.12;
/** Infrared of the lunar night side (about 100 K), W/m². */
export const MOON_NIGHT_IR_W_M2 = 6;
export const STEFAN_BOLTZMANN = 5.670374419e-8;
export const EARTH_MEAN_RADIUS_M = 6371008.8;
const astronomicalUnitM = 149597870700;
const maximumBusSteps = 400000;

function unit(vector: Vector3): Vector3 {
  return scale(vector, 1 / magnitude(vector));
}

export function createDefaultBus(): SatelliteBus {
  const wing = (side: 1 | -1): SolarArray => ({
    id: side > 0 ? "array-plus-y" : "array-minus-y", name: side > 0 ? "+Y wing" : "−Y wing",
    areaM2: 0.4, efficiency: 0.28, normalBody: [0, 0, -1], tracking: "singleAxis", axisBody: [0, side, 0],
    absorptivity: 0.9, emissivity: 0.85, heatCapacityJPerK: 600,
  });
  return {
    // Nadir pointing with yaw steering: +Z to nadir, +X turned toward the Sun, so the
    // Sun stays in the body XZ plane, square to the ±Y array drives and edge-on to
    // the +Y radiator.
    attitude: { mode: "alignConstrain", primaryBody: [0, 0, 1], primaryTarget: "nadir", secondaryBody: [1, 0, 0], secondaryTarget: "sun" },
    solarArrays: [wing(1), wing(-1)],
    radiators: [{ id: "radiator-plus-y", name: "+Y radiator", areaM2: 0.5, normalBody: [0, 1, 0], absorptivity: 0.2, emissivity: 0.85 }],
    power: { batteryCapacityWh: 200, initialStateOfCharge: 0.8, loadW: 120, chargeEfficiency: 0.95, dischargeEfficiency: 0.95 },
    thermal: { heatCapacityJPerK: 25000, initialTemperatureK: 293.15 },
  };
}

function direction(vector: Vector3, name: string): void {
  finiteVector(vector, name);
  if (!(magnitude(vector) > 0)) throw new RangeError(`${name} must be nonzero`);
}

export function validateBus(bus: SatelliteBus): void {
  if (!bus || typeof bus !== "object" || Array.isArray(bus)) throw new RangeError("bus must be an object");
  validateAttitude(bus.attitude);
  if (bus.attitudeOffset !== undefined) validateAttitudeOffset(bus.attitudeOffset);
  if (!Array.isArray(bus.solarArrays) || bus.solarArrays.length > 16) throw new RangeError("bus.solarArrays must be an array with at most 16 arrays");
  if (!Array.isArray(bus.radiators) || bus.radiators.length > 16) throw new RangeError("bus.radiators must be an array with at most 16 radiators");
  const ids = new Set<string>();
  const identity = (item: { id: string; name: string }, kind: string): void => {
    if (typeof item.id !== "string" || !item.id || item.id.length > 128) throw new RangeError(`${kind} id must contain 1–128 characters`);
    if (typeof item.name !== "string" || !item.name.trim() || item.name.length > 120) throw new RangeError(`${kind} name must contain 1–120 characters`);
    if (ids.has(item.id)) throw new RangeError(`Duplicate bus component id: ${item.id}`);
    ids.add(item.id);
  };
  for (const array of bus.solarArrays) {
    if (!array || typeof array !== "object") throw new RangeError("solar array must be an object");
    identity(array, "Solar array");
    positive(array.areaM2, "solarArray.areaM2");
    inRange(array.efficiency, 0, 1, "solarArray.efficiency");
    inRange(array.absorptivity, 0, 1, "solarArray.absorptivity");
    inRange(array.emissivity, 0.01, 1, "solarArray.emissivity");
    if (array.efficiency > array.absorptivity) throw new RangeError("solarArray.efficiency cannot exceed its absorptivity");
    positive(array.heatCapacityJPerK, "solarArray.heatCapacityJPerK");
    direction(array.normalBody, "solarArray.normalBody");
    if (array.tracking !== "fixed" && array.tracking !== "singleAxis") throw new RangeError("solarArray.tracking must be fixed or singleAxis");
    if (array.tracking === "singleAxis") {
      if (array.axisBody === undefined) throw new RangeError("singleAxis solar arrays need axisBody");
      direction(array.axisBody, "solarArray.axisBody");
      if (Math.abs(dot(unit(array.axisBody), unit(array.normalBody))) > 1e-6) throw new RangeError("solarArray.axisBody must be perpendicular to normalBody");
    }
  }
  for (const radiator of bus.radiators) {
    if (!radiator || typeof radiator !== "object") throw new RangeError("radiator must be an object");
    identity(radiator, "Radiator");
    positive(radiator.areaM2, "radiator.areaM2");
    direction(radiator.normalBody, "radiator.normalBody");
    inRange(radiator.absorptivity, 0, 1, "radiator.absorptivity");
    inRange(radiator.emissivity, 0.01, 1, "radiator.emissivity");
  }
  const power = bus.power;
  if (!power || typeof power !== "object") throw new RangeError("bus.power must be an object");
  positive(power.batteryCapacityWh, "power.batteryCapacityWh");
  inRange(power.initialStateOfCharge, 0, 1, "power.initialStateOfCharge");
  inRange(power.loadW, 0, 1e7, "power.loadW");
  inRange(power.chargeEfficiency, 0.01, 1, "power.chargeEfficiency");
  inRange(power.dischargeEfficiency, 0.01, 1, "power.dischargeEfficiency");
  const thermal = bus.thermal;
  if (!thermal || typeof thermal !== "object") throw new RangeError("bus.thermal must be an object");
  positive(thermal.heatCapacityJPerK, "thermal.heatCapacityJPerK");
  inRange(thermal.initialTemperatureK, 1, 2000, "thermal.initialTemperatureK");
}

export function cloneBus(bus: SatelliteBus): SatelliteBus {
  return {
    attitude: bus.attitude.mode === "inertial"
      ? { mode: "inertial", quaternion: [...bus.attitude.quaternion] as [number, number, number, number] }
      : { ...bus.attitude, primaryBody: [...bus.attitude.primaryBody] as unknown as Vector3, secondaryBody: [...bus.attitude.secondaryBody] as unknown as Vector3 },
    ...(bus.attitudeOffset ? { attitudeOffset: { ...bus.attitudeOffset } } : {}),
    solarArrays: bus.solarArrays.map(array => ({ ...array, normalBody: [...array.normalBody] as unknown as Vector3, ...(array.axisBody ? { axisBody: [...array.axisBody] as unknown as Vector3 } : {}) })),
    radiators: bus.radiators.map(radiator => ({ ...radiator, normalBody: [...radiator.normalBody] as unknown as Vector3 })),
    power: { ...bus.power },
    thermal: { ...bus.thermal },
  };
}

// The cell-side normal of an array in the body frame after its drive has turned.
export function solarArrayNormalBody(array: SolarArray, sunBody: Vector3): Vector3 {
  const normal = unit(array.normalBody);
  if (array.tracking !== "singleAxis" || !array.axisBody) return normal;
  const axis = unit(array.axisBody);
  const projected = subtract(sunBody, scale(axis, dot(sunBody, axis)));
  const length = magnitude(projected);
  return length < 1e-9 ? normal : scale(projected, 1 / length);
}

export interface SurfaceEnvironment {
  readonly solarWm2: number;
  readonly albedoWm2: number;
  readonly earthIrWm2: number;
  readonly sunIncidenceCos: number;
}

export interface BusEnvironment {
  readonly timeUnixS: number;
  readonly axes: BodyAxes;
  readonly sunBody: Vector3;
  readonly nadirBody: Vector3;
  readonly illumination: number;
  readonly solarFluxWm2: number;
  readonly betaAngleRad: number;
  readonly arrays: readonly { readonly id: string; readonly normalBody: Vector3; readonly surface: SurfaceEnvironment; readonly powerW: number }[];
  readonly radiators: readonly { readonly id: string; readonly surface: SurfaceEnvironment }[];
  readonly generatedW: number;
}

// Instantaneous geometry and incident fluxes; independent of the bus's history. `centre` is
// the body the satellite orbits (the Moon's state for a lunar satellite): attitude, nadir, the
// beta angle, the view factor and the albedo and infrared fluxes are that body's. The Earth's
// infrared is its global mean day and night. The Moon has no air and hardly conducts, so its day side
// re-emits the sunlight it absorbs on the spot: the infrared below follows the Sun's height there
// (about 1200 W/m² under a high Sun) and falls to a few W/m² at night.
export function busEnvironment(bus: SatelliteBus, state: CartesianState<"ECI">, centre?: AttitudeCentre): BusEnvironment {
  const axes = satelliteBodyAxes(bus, state, centre);
  const sunEci = sunPositionEciM(state.timeUnixS);
  const toSun = subtract(sunEci, state.positionM);
  const sunDistance = magnitude(toSun);
  const sunBody = eciToBody(axes, scale(toSun, 1 / sunDistance));
  const relativeM = centre ? subtract(state.positionM, centre.positionM) : state.positionM;
  const relativeMps = centre ? subtract(state.velocityMps, centre.velocityMps) : state.velocityMps;
  const radius = magnitude(relativeM);
  const nadirEci = scale(relativeM, -1 / radius);
  const nadirBody = eciToBody(axes, nadirEci);
  const illumination = solarIlluminationFractionEarthMoon(state.positionM, sunEci, moonPositionEciM(state.timeUnixS));
  const solarFluxWm2 = SOLAR_CONSTANT_W_M2 * (astronomicalUnitM / sunDistance) ** 2;
  const earthView = Math.min(1, ((centre?.radiusM ?? EARTH_MEAN_RADIUS_M) / radius) ** 2);
  const subSatelliteSunCos = Math.max(0, -dot(nadirEci, unit(sunEci)));
  const albedo = centre ? MOON_ALBEDO : EARTH_ALBEDO;
  const bodyIrWm2 = centre ? (1 - MOON_ALBEDO) * solarFluxWm2 * subSatelliteSunCos + MOON_NIGHT_IR_W_M2 : EARTH_IR_W_M2;
  const surface = (normal: Vector3): SurfaceEnvironment => {
    const sunIncidenceCos = Math.max(0, dot(normal, sunBody));
    const viewFactor = earthView * Math.max(0, dot(normal, nadirBody));
    return {
      solarWm2: solarFluxWm2 * illumination * sunIncidenceCos,
      albedoWm2: albedo * solarFluxWm2 * subSatelliteSunCos * viewFactor,
      earthIrWm2: bodyIrWm2 * viewFactor,
      sunIncidenceCos,
    };
  };
  let generatedW = 0;
  const arrays = bus.solarArrays.map(array => {
    const normalBody = solarArrayNormalBody(array, sunBody);
    const environment = surface(normalBody);
    const powerW = array.efficiency * array.areaM2 * environment.solarWm2;
    generatedW += powerW;
    return { id: array.id, normalBody, surface: environment, powerW };
  });
  const radiators = bus.radiators.map(radiator => ({ id: radiator.id, surface: surface(unit(radiator.normalBody)) }));
  const orbitNormal = unit(cross(relativeM, relativeMps));
  const betaAngleRad = Math.asin(Math.min(1, Math.max(-1, dot(orbitNormal, unit(sunEci)))));
  return { timeUnixS: state.timeUnixS, axes, sunBody, nadirBody, illumination, solarFluxWm2, betaAngleRad, arrays, radiators, generatedW };
}

export interface BusState {
  readonly timeUnixS: number;
  readonly batteryEnergyWh: number;
  readonly busTemperatureK: number;
  readonly arrayTemperaturesK: readonly number[];
}

export interface BusReadout extends BusState {
  readonly stateOfCharge: number;
  readonly environment: BusEnvironment;
  // Total demanded load: bus load plus electric-propulsion power while thrusting.
  readonly loadW: number;
  readonly servedLoadW: number;
  readonly batteryPowerW: number;
  readonly shedW: number;
  readonly busDissipationW: number;
  readonly radiatorRejectionW: number;
  readonly propulsionW: number;
  readonly radiatorAbsorbedW: number;
}

interface Rates {
  readonly batteryPowerW: number;
  readonly servedLoadW: number;
  readonly shedW: number;
  readonly busDissipationW: number;
  readonly radiatorRejectionW: number;
  readonly radiatorAbsorbedW: number;
  readonly busTemperatureRateKs: number;
  readonly arrayTemperatureRatesKs: readonly number[];
}

// propulsionW is electric-thruster power: it drains the bus like any load but leaves
// as jet power, so only its share of the served load is not dissipated in the bus.
function rates(bus: SatelliteBus, environment: BusEnvironment, state: BusState, propulsionW = 0): Rates {
  const { power } = bus;
  const capacityWh = power.batteryCapacityWh;
  const demandW = power.loadW + propulsionW;
  const surplusW = environment.generatedW - demandW;
  let batteryPowerW = 0;
  let servedLoadW = demandW;
  let shedW = 0;
  let lossW = 0;
  if (surplusW >= 0) {
    if (state.batteryEnergyWh < capacityWh) {
      batteryPowerW = surplusW * power.chargeEfficiency;
      lossW = surplusW - batteryPowerW;
    } else shedW = surplusW;
  } else if (state.batteryEnergyWh > 0) {
    batteryPowerW = surplusW / power.dischargeEfficiency;
    lossW = -batteryPowerW + surplusW;
  } else {
    servedLoadW = environment.generatedW;
  }
  const temperature = state.busTemperatureK;
  let radiatorRejectionW = 0;
  let radiatorAbsorbedW = 0;
  bus.radiators.forEach((radiator, index) => {
    const surface = environment.radiators[index]!.surface;
    radiatorAbsorbedW += radiator.areaM2 * (radiator.absorptivity * (surface.solarWm2 + surface.albedoWm2) + radiator.emissivity * surface.earthIrWm2);
    radiatorRejectionW += radiator.areaM2 * radiator.emissivity * STEFAN_BOLTZMANN * temperature ** 4;
  });
  const busDissipationW = servedLoadW * (demandW > 0 ? power.loadW / demandW : 1) + lossW;
  const busTemperatureRateKs = (busDissipationW + radiatorAbsorbedW - radiatorRejectionW) / bus.thermal.heatCapacityJPerK;
  const arrayTemperatureRatesKs = bus.solarArrays.map((array, index) => {
    const entry = environment.arrays[index]!;
    const absorbed = array.areaM2 * (array.absorptivity * (entry.surface.solarWm2 + entry.surface.albedoWm2) + array.emissivity * entry.surface.earthIrWm2);
    const emitted = 2 * array.areaM2 * array.emissivity * STEFAN_BOLTZMANN * state.arrayTemperaturesK[index]! ** 4;
    return (absorbed - entry.powerW - emitted) / array.heatCapacityJPerK;
  });
  return { batteryPowerW, servedLoadW, shedW, busDissipationW, radiatorRejectionW, radiatorAbsorbedW, busTemperatureRateKs, arrayTemperatureRatesKs };
}

export function initialBusState(bus: SatelliteBus, timeUnixS: number): BusState {
  return {
    timeUnixS,
    batteryEnergyWh: bus.power.batteryCapacityWh * bus.power.initialStateOfCharge,
    busTemperatureK: bus.thermal.initialTemperatureK,
    arrayTemperaturesK: bus.solarArrays.map(() => bus.thermal.initialTemperatureK),
  };
}

function readout(bus: SatelliteBus, environment: BusEnvironment, state: BusState, propulsionW: number): BusReadout {
  const rate = rates(bus, environment, state, propulsionW);
  return {
    ...state,
    stateOfCharge: state.batteryEnergyWh / bus.power.batteryCapacityWh,
    environment,
    loadW: bus.power.loadW + propulsionW,
    propulsionW,
    servedLoadW: rate.servedLoadW,
    batteryPowerW: rate.batteryPowerW,
    shedW: rate.shedW,
    busDissipationW: rate.busDissipationW,
    radiatorRejectionW: rate.radiatorRejectionW,
    radiatorAbsorbedW: rate.radiatorAbsorbedW,
  };
}

type Satellite = Parameters<typeof propagateSatellite>[0] & { readonly bus: SatelliteBus };

// Deterministic fixed-step integrator with checkpoints. Times are mapped onto the
// grid startUnixS + k·stepS; a query between grid points finishes with one partial
// step from the grid point below it, so stateAt(t) is the same however it is reached.
export class BusPropagator {
  readonly startUnixS: number;
  readonly stepS: number;
  private readonly satellite: Satellite;
  private readonly propulsionW: (timeUnixS: number) => number;
  private readonly checkpoints: BusState[] = [];
  private readonly checkpointEvery = 120;
  private cursor: { index: number; state: BusState } | null = null;
  private environment: { timeUnixS: number; value: BusEnvironment } | null = null;
  /** What `track` last read out for each chart, by step. */
  private readonly tracked = new Map<string, Map<number, BusReadout>>();

  constructor(satellite: Satellite, startUnixS: number, stepS = 30) {
    finite(startUnixS, "startUnixS");
    inRange(stepS, 0.1, 3600, "stepS");
    validateBus(satellite.bus);
    this.satellite = satellite;
    this.propulsionW = satellite.maneuvers?.length ? timeUnixS => maneuverTimeline(satellite).electricPowerW(timeUnixS) : () => 0;
    this.startUnixS = startUnixS;
    this.stepS = stepS;
    this.checkpoints.push(initialBusState(satellite.bus, startUnixS));
  }

  environmentAt(timeUnixS: number): BusEnvironment {
    // The end of a step is the start of the next, and is read out as well.
    if (this.environment?.timeUnixS === timeUnixS) return this.environment.value;
    const value = busEnvironment(this.satellite.bus, propagateSatellite(this.satellite, timeUnixS), attitudeCentre(this.satellite, timeUnixS));
    this.environment = { timeUnixS, value };
    return value;
  }

  private step(state: BusState, deltaS: number): BusState {
    const bus = this.satellite.bus;
    const start = this.environmentAt(state.timeUnixS);
    const startRates = rates(bus, start, state, this.propulsionW(state.timeUnixS));
    const endTime = state.timeUnixS + deltaS;
    const capacity = bus.power.batteryCapacityWh;
    const predicted: BusState = {
      timeUnixS: endTime,
      batteryEnergyWh: Math.min(capacity, Math.max(0, state.batteryEnergyWh + startRates.batteryPowerW * deltaS / 3600)),
      busTemperatureK: Math.max(1, state.busTemperatureK + startRates.busTemperatureRateKs * deltaS),
      arrayTemperaturesK: state.arrayTemperaturesK.map((value, index) => Math.max(1, value + startRates.arrayTemperatureRatesKs[index]! * deltaS)),
    };
    const endRates = rates(bus, this.environmentAt(endTime), predicted, this.propulsionW(endTime));
    const battery = (startRates.batteryPowerW + endRates.batteryPowerW) / 2;
    return {
      timeUnixS: endTime,
      batteryEnergyWh: Math.min(capacity, Math.max(0, state.batteryEnergyWh + battery * deltaS / 3600)),
      busTemperatureK: Math.max(1, state.busTemperatureK + (startRates.busTemperatureRateKs + endRates.busTemperatureRateKs) / 2 * deltaS),
      arrayTemperaturesK: state.arrayTemperaturesK.map((value, index) => Math.max(1, value + (startRates.arrayTemperatureRatesKs[index]! + endRates.arrayTemperatureRatesKs[index]!) / 2 * deltaS)),
    };
  }

  private gridState(index: number): BusState {
    if (index > maximumBusSteps) throw new RangeError(`Bus integration is limited to ${maximumBusSteps} steps (${(maximumBusSteps * this.stepS / 86400).toFixed(0)} days) after the mission epoch`);
    let checkpoint = Math.min(Math.floor(index / this.checkpointEvery), this.checkpoints.length - 1);
    let current = { index: checkpoint * this.checkpointEvery, state: this.checkpoints[checkpoint]! };
    if (this.cursor && this.cursor.index <= index && this.cursor.index > current.index) current = this.cursor;
    while (current.index < index) {
      const next = { index: current.index + 1, state: this.step(current.state, this.stepS) };
      // Re-anchor time on the grid so roundoff never accumulates.
      current = { index: next.index, state: { ...next.state, timeUnixS: this.startUnixS + next.index * this.stepS } };
      checkpoint = current.index / this.checkpointEvery;
      if (Number.isInteger(checkpoint) && checkpoint === this.checkpoints.length) this.checkpoints.push(current.state);
    }
    this.cursor = current;
    return current.state;
  }

  // The integrated state, or null before the start time.
  stateAt(timeUnixS: number): BusState | null {
    finite(timeUnixS, "timeUnixS");
    if (timeUnixS < this.startUnixS) return null;
    const offset = (timeUnixS - this.startUnixS) / this.stepS;
    const index = Math.floor(offset + 1e-9);
    const grid = this.gridState(index);
    const remainder = timeUnixS - grid.timeUnixS;
    return remainder > 1e-9 ? { ...this.step(grid, remainder), timeUnixS } : grid;
  }

  readoutAt(timeUnixS: number): BusReadout | null {
    const state = this.stateAt(timeUnixS);
    return state ? readout(this.satellite.bus, this.environmentAt(timeUnixS), state, this.propulsionW(timeUnixS)) : null;
  }

  /** Readouts at both ends and at steps of the integration between, `most` at most, for a chart that moves with the clock: the steps `chart` had before are kept. */
  track(chart: string, fromUnixS: number, toUnixS: number, most: number): BusReadout[] {
    if (!(most >= 3) || !(toUnixS > fromUnixS)) throw new RangeError("track needs at least 3 points and a positive span");
    const stride = Math.max(1, Math.ceil((toUnixS - fromUnixS) / this.stepS / (most - 2))), out: BusReadout[] = [], had = this.tracked.get(chart), kept = new Map<number, BusReadout>();
    const first = this.readoutAt(fromUnixS);
    if (first) out.push(first);
    for (let index = stride * Math.max(0, Math.floor((fromUnixS - this.startUnixS) / this.stepS / stride) + 1); this.startUnixS + index * this.stepS < toUnixS; index += stride) {
      const value = had?.get(index) ?? this.readoutAt(this.startUnixS + index * this.stepS)!;
      kept.set(index, value);
      out.push(value);
    }
    this.tracked.set(chart, kept);
    const last = this.readoutAt(toUnixS);
    if (last) out.push(last);
    return out;
  }

  // Evenly spaced readouts across [fromUnixS, toUnixS], for plotting.
  sample(fromUnixS: number, toUnixS: number, count: number): BusReadout[] {
    if (!(count >= 2) || !(toUnixS > fromUnixS)) throw new RangeError("sample needs count ≥ 2 and a positive span");
    const out: BusReadout[] = [];
    for (let i = 0; i < count; i += 1) {
      const value = this.readoutAt(fromUnixS + (toUnixS - fromUnixS) * i / (count - 1));
      if (value) out.push(value);
    }
    return out;
  }
}

export function bodyVectorEci(axes: BodyAxes, vector: Vector3): Vector3 {
  return bodyToEci(axes, vector);
}
