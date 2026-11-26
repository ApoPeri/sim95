import type { ControlLoopConfig } from "./maneuvers/control-loop.ts";
import type { SatelliteEphemeris } from "./propagation/ephemeris.ts";
import type { VehicleShape } from "./spacecraft/vehicle-shape.ts";
import type { ExtensionFields } from "./scenario/extension-fields.ts";
import type { AssetDescription, StudyAnalysis, StudyCase, StudyEvent, StudyInfo, StudyView } from "./study/study.ts";
export type Vector3 = readonly [number, number, number];
export type Frame = "ECI" | "ECEF";

export interface CartesianState<F extends Frame> {
  readonly frame: F;
  readonly timeUnixS: number;
  readonly positionM: Vector3;
  readonly velocityMps: Vector3;
}

export interface TleElements {
  readonly line1: string;
  readonly line2: string;
}

export interface OrbitalElements {
  readonly semiMajorAxisM: number;
  readonly eccentricity: number;
  readonly inclinationRad: number;
  readonly raanRad: number;
  readonly argumentOfPeriapsisRad: number;
  readonly meanAnomalyRad: number;
  readonly epochUnixS: number;
}

export interface GeodeticPosition {
  readonly latitudeRad: number;
  readonly longitudeRad: number;
  readonly heightM: number;
}

export interface GroundStation extends GeodeticPosition {
  readonly minimumElevationRad: number;
}

export type SensorGeometry =
  | { readonly shape: "cone"; readonly halfAngleRad: number }
  | { readonly shape: "rectangular"; readonly alongTrackHalfAngleRad: number; readonly crossTrackHalfAngleRad: number }
  | { readonly shape: "axeBlade"; readonly halfAngleRad: number; readonly bladeAngleRad: number; readonly cutoutHalfAngleRad: number };

export type SensorPointing =
  | { readonly mode: "nadir" | "zenith" | "velocity" | "fixed" | "target" }
  | { readonly mode: "custom"; readonly offNadirRad: number; readonly azimuthRad: number }
  // Off-limb, e.g. non-Earth imaging (NEI): the boresight sits aboveLimbRad above the Earth's
  // limb as seen from the satellite (negative dips below it), at azimuthRad (same convention as
  // custom: 0 = along track). The limb angle follows the altitude, so the view stays the same
  // height above the Earth's edge around an eccentric orbit.
  | { readonly mode: "limb"; readonly aboveLimbRad: number; readonly azimuthRad: number }
  | { readonly mode: "circularSweep"; readonly referenceUnixS: number; readonly rateRadS: number; readonly radiusRad: number; readonly direction: "cw" | "ccw"; readonly phaseRad: number }
  | { readonly mode: "rasterSpace"; readonly referenceUnixS: number; readonly azimuthStepRad: number; readonly elevationStepRad: number; readonly azimuthCount: number; readonly elevationCount: number; readonly dwellS: number }
  | { readonly mode: "radar"; readonly referenceUnixS: number; readonly rateRadS: number; readonly direction: "cw" | "ccw"; readonly phaseRad: number; readonly tiltRad: number }
  | { readonly mode: "rasterGround"; readonly referenceUnixS: number; readonly azimuthStepRad: number; readonly elevationStepRad: number; readonly azimuthCount: number; readonly elevationCount: number; readonly dwellS: number; readonly elevationCenterRad: number }
  | { readonly mode: "track"; readonly targetId: string };

// A pointing schedule step: at timeUnixS >= timeS the sensor uses `pointing`.
// Steps are sorted by timeS; the active step is the last one with timeS <= now.
export interface SlewStep {
  readonly timeS: number;
  readonly pointing: SensorPointing;
}

export type LightingRequirement = "any" | "sunlit" | "shadow";

// Optional access constraints beyond the base four. Every optional field is off
// when absent (or 0 for the exclusion angles and the angular-rate limit).
export interface SensorConstraints {
  readonly minimumRangeM: number;
  readonly maximumRangeM: number;
  readonly minimumElevationRad: number;
  readonly innerCutoutHalfAngleRad: number;
  // Minimum angle between the line of sight and the Sun / Moon, seen from the satellite.
  readonly sunExclusionRad?: number;
  readonly moonExclusionRad?: number;
  // Minimum angle between the line of sight and Earth's limb (either side).
  readonly earthLimbExclusionRad?: number;
  // Sun elevation window at the target.
  readonly sunElevationMinRad?: number;
  readonly sunElevationMaxRad?: number;
  // Incidence angle window at the target (0 = straight down, 90° = grazing).
  readonly incidenceMinRad?: number;
  readonly incidenceMaxRad?: number;
  readonly targetLighting?: LightingRequirement;
  readonly satelliteLighting?: LightingRequirement;
  // Maximum inertial line-of-sight angular rate.
  readonly maximumAngularRateRadS?: number;
  // Uses advanced.custom.expression as an access gate: the target is visible only
  // while the expression lies in [minValue, maxValue].
  readonly expressionGate?: { readonly minValue: number; readonly maxValue: number };
}

export interface SensorGsdAdvanced {
  readonly enabled: boolean;
  readonly usePixelParams: boolean;
  readonly wavelengthNm: number;
  readonly focalLengthMm: number;
  readonly mirrorDiameterMm: number;
  readonly sensorWidthMm: number;
  readonly pixelCountX: number;
  readonly resolutionDeg: number;
  readonly colorScale: string;
  readonly minGsd: number;
  readonly maxGsd: number;
  readonly steps: number;
}

export interface GainPattern {
  readonly azimuthDeg: readonly number[];
  readonly offBoresightDeg: readonly number[];
  readonly gainDbi: readonly (readonly number[])[];
  readonly rowCount: number;
}

export interface SensorRfAdvanced {
  readonly enabled: boolean;
  readonly frequencyMHz: number;
  readonly targetSnrDb: number;
  readonly rxGainDbi: number;
  readonly noiseFigureDb: number;
  readonly bandwidthMHz: number;
  readonly dataRateMbps: number;
  readonly totalLossesDb: number;
  readonly atmospheric: boolean;
  readonly rain: boolean;
  readonly ionospheric: boolean;
  readonly resolutionDeg: number;
  readonly colorScale: string;
  readonly minEirpDbm: number;
  readonly maxEirpDbm: number;
  readonly steps: number;
  readonly gainPattern?: GainPattern | null;
}

export interface SensorCustomAdvanced {
  readonly enabled: boolean;
  readonly expression: string;
  readonly example: string;
  readonly resolutionDeg: number;
  readonly colorScale: string;
  readonly minValue: number;
  readonly maxValue: number;
  readonly steps: number;
}

export interface SensorAdvanced {
  readonly maskByPointing: boolean;
  readonly renderMode: string;
  readonly gsd: SensorGsdAdvanced;
  readonly rf: SensorRfAdvanced;
  readonly custom: SensorCustomAdvanced;
}

export interface Sensor extends ExtensionFields {
  readonly id: string;
  readonly name: string;
  readonly geometry: SensorGeometry;
  readonly pointing: SensorPointing;
  readonly slew?: readonly SlewStep[];
  readonly constraints?: SensorConstraints;
  readonly advanced?: SensorAdvanced;
  // Runtime only (never saved): the satellite's attitude profile and manual offset.
  // When present, the sensor turns with the body by the offset's rotation, so the
  // attitude rings re-point the sensors. Set by mountedSensors().
  readonly bodyMount?: { readonly attitude: AttitudeProfile; readonly offset: AttitudeOffset };
}

// Directions an attitude profile can align a body axis with, all evaluated at the
// satellite's ECI state: nadir is −r̂, velocity is v̂, orbit normal is (r × v)^, and
// sun is the satellite-to-Sun unit vector.
export type AttitudeTarget = "nadir" | "zenith" | "velocity" | "antiVelocity" | "orbitNormal" | "antiOrbitNormal" | "sun" | "antiSun";

// Kinematic attitude profiles. alignConstrain points primaryBody exactly at
// primaryTarget and turns about it to bring secondaryBody as close as possible to
// secondaryTarget (the two-vector/TRIAD construction; GMAT NadirPointing and STK
// "Aligned and Constrained" are special cases). inertial holds a body→ECI
// quaternion [x, y, z, w]. Body vectors are unit-free directions in the body frame.
export type AttitudeProfile =
  | { readonly mode: "alignConstrain"; readonly primaryBody: Vector3; readonly primaryTarget: AttitudeTarget; readonly secondaryBody: Vector3; readonly secondaryTarget: AttitudeTarget }
  | { readonly mode: "inertial"; readonly quaternion: readonly [number, number, number, number] };

// A flat solar array wing. normalBody is the cell-side normal at the drive's zero
// angle; a singleAxis array rotates about axisBody (perpendicular to normalBody)
// to minimise the Sun incidence angle.
export interface SolarArray {
  readonly id: string;
  readonly name: string;
  readonly areaM2: number;
  readonly efficiency: number;
  readonly normalBody: Vector3;
  readonly tracking: "fixed" | "singleAxis";
  readonly axisBody?: Vector3;
  readonly absorptivity: number;
  readonly emissivity: number;
  readonly heatCapacityJPerK: number;
}

// A flat radiator on the bus, rejecting heat from the single bus thermal node.
export interface Radiator {
  readonly id: string;
  readonly name: string;
  readonly areaM2: number;
  readonly normalBody: Vector3;
  readonly absorptivity: number;
  readonly emissivity: number;
}

export interface PowerSystem {
  readonly batteryCapacityWh: number;
  readonly initialStateOfCharge: number;
  readonly loadW: number;
  readonly chargeEfficiency: number;
  readonly dischargeEfficiency: number;
}

// Single isothermal bus node: all electrical load and battery losses become heat,
// and radiators are its only exchange with the environment (the rest is insulated).
export interface BusThermal {
  readonly heatCapacityJPerK: number;
  readonly initialTemperatureK: number;
}

// A manual orientation offset applied in the body frame after the attitude
// profile: rotate azimuthRad about body +Z (yaw), then elevationRad about the
// rotated body +Y (pitch). Final body→ECI = R_profile · Rz(azimuth) · Ry(elevation).
export interface AttitudeOffset {
  readonly azimuthRad: number;
  readonly elevationRad: number;
}

export interface SatelliteBus {
  readonly attitude: AttitudeProfile;
  readonly attitudeOffset?: AttitudeOffset;
  readonly solarArrays: readonly SolarArray[];
  readonly radiators: readonly Radiator[];
  readonly power: PowerSystem;
  readonly thermal: BusThermal;
}

export type OrbitPropagator = "twoBody" | "j2" | "numerical";

/**
 * Body the satellite's orbital elements are referred to. "moon" elements are
 * Moon-centred with axes parallel to ECI, and need the numerical propagator.
 */
export type CentralBody = "earth" | "moon";

/**
 * Force model and spacecraft properties for the numerical propagator.
 * Units: kg, m², dimensionless coefficients. Gravity uses EGM96.
 */
export interface NumericalForceModel {
  readonly gravityDegree: number;
  readonly gravityOrder: number;
  readonly sunGravity: boolean;
  readonly moonGravity: boolean;
  readonly drag: boolean;
  readonly solarRadiationPressure: boolean;
  readonly massKg: number;
  readonly dragAreaM2: number;
  readonly dragCoefficient: number;
  readonly srpAreaM2: number;
  readonly reflectivityCoefficient: number;
}

export interface SatelliteAsset extends AssetDescription {
  readonly id: string;
  readonly name: string;
  readonly color: string;
  readonly groupId: string | null;
  readonly orbit: OrbitalElements;
  readonly propagator?: OrbitPropagator;
  /** Defaults to "earth". "moon" requires the numerical propagator with Moon gravity. */
  readonly centralBody?: CentralBody;
  /** Used only when propagator is "numerical"; defaults to DEFAULT_NUMERICAL_FORCE_MODEL. */
  readonly forceModel?: NumericalForceModel;
  readonly tle?: TleElements;
  /**
   * Fly the satellite from a table of positions instead of an orbit model. `orbit` is then
   * optional in the file and stands in only where the app needs elements (see ephemeris.ts).
   */
  readonly ephemeris?: SatelliteEphemeris;
  readonly sensors: readonly Sensor[];
  /** The vehicle's outline at true scale, shown in close-ups. Presentation only. */
  readonly shape?: VehicleShape;
  readonly bus?: SatelliteBus;
  readonly propulsion?: PropulsionSystem;
  /** Planned maneuvers; applied in time order by src/core/maneuvers/propulsion.ts. */
  readonly maneuvers?: readonly Maneuver[];
}

// One shared propellant tank feeding a chemical thruster (impulsive maneuvers) and an
// electric thruster (low-thrust maneuvers). electricPowerW is drawn from the bus at
// full thrust and scales with throttle.
export interface PropulsionSystem {
  readonly dryMassKg: number;
  readonly propellantMassKg: number;
  readonly chemicalIspS: number;
  readonly electricThrustN: number;
  readonly electricIspS: number;
  readonly electricPowerW: number;
}

// Maneuver goals. Each is resolved against the orbit left by the previous maneuver.
// Targets are mean elements (any epoch). Times are UTC Unix seconds.
export type ManeuverGoal =
  | { readonly kind: "deltaV"; readonly timeUnixS: number; readonly deltaVRtnMps: Vector3 }
  | { readonly kind: "coplanarTransfer"; readonly earliestUnixS: number; readonly semiMajorAxisM: number; readonly eccentricity: number; readonly argumentOfPeriapsisRad: number }
  | { readonly kind: "planeChange"; readonly earliestUnixS: number; readonly inclinationRad: number; readonly raanRad: number }
  | { readonly kind: "lambert"; readonly departureUnixS: number; readonly arrivalUnixS: number; readonly target: OrbitalElements }
  | { readonly kind: "lowThrust"; readonly departureUnixS: number; readonly arrivalUnixS: number; readonly target: OrbitalElements };

export type Maneuver = { readonly id: string; readonly name: string } & ManeuverGoal;

export interface GroundAsset extends AssetDescription {
  readonly id: string;
  readonly name: string;
  readonly position: GroundStation;
  /** The site's receiving antenna for link budgets. */
  readonly rf?: GroundRadio;
}

/** A receiving antenna: its gain and system noise temperature. */
export interface GroundRadio {
  readonly antennaGainDbi: number;
  readonly systemNoiseTemperatureK: number;
}

export interface StoreForwardConfig {
  readonly enabled: boolean;
  readonly windowS: number;
  readonly stepS: number;
  readonly objective: "latency" | "hop";
}

export interface InterConstellationLink {
  readonly targetGroupId: string;
  readonly maxLinks: number;
  readonly capacityGbps: number;
  readonly maximumRangeM: number;
}

export interface ConstellationNetwork {
  readonly linksEnabled: boolean;
  readonly linkColor: string;
  readonly downlinkColor: string;
  readonly minimumRangeM: number;
  readonly maximumRangeM: number;
  readonly topology: string;
  readonly maxIslPerSatellite: number;
  readonly linkCapacityGbps: number;
  readonly linkType: string;
  readonly updateRateS: number;
  readonly role: string;
  readonly maxCrossLinks: number;
  readonly maxDownlinks: number;
  /** Members link to ground stations (default true). Off for satellites that only talk in space. */
  readonly downlinksEnabled?: boolean;
  readonly downlinkMinimumElevationRad: number;
  readonly storeForward: StoreForwardConfig;
  readonly interConstellationLinks: readonly InterConstellationLink[];
  /** Members' radio, for a free-space link budget on their links (src/core/network/link-budget.ts). */
  readonly rf?: LinkRf;
}

/** A satellite constellation's radio: transmitter and receiver (src/core/network/link-budget.ts). */
export interface LinkRf extends GroundRadio {
  readonly frequencyHz: number;
  readonly transmitPowerW: number;
  readonly dataRateBps: number;
  readonly requiredEbN0Db: number;
  /** Pointing, polarisation, implementation and other losses on transmit. */
  readonly otherLossesDb?: number;
}

export interface ConstellationGroup extends AssetDescription {
  readonly id: string;
  readonly name: string;
  readonly color: string;
  readonly sensorColor?: string;
  readonly trailColor?: string;
  readonly network?: ConstellationNetwork;
  /**
   * Model each member's bus (attitude, solar arrays, battery, radiator). Off by default:
   * satellites are low-complexity point masses with sensors unless their constellation opts in.
   */
  readonly busModel?: boolean;
}

export interface MoverWaypoint {
  readonly timeS: number;
  readonly latitudeRad: number;
  readonly longitudeRad: number;
  readonly heightM: number;
}

export type MoverType = "aircraft" | "ship" | "vehicle" | "uav";

export interface MoverAsset extends AssetDescription {
  readonly id: string;
  readonly name: string;
  readonly type: MoverType;
  readonly color: string;
  readonly loop: boolean;
  readonly startUnixS: number;
  readonly waypoints: readonly MoverWaypoint[];
}

export interface Mission extends ExtensionFields {
  /** Optional JSON Schema reference for editors (schema/scenario.schema.json); kept on save. */
  readonly $schema?: string;
  readonly version: 1;
  readonly name: string;
  readonly epochUnixS: number;
  readonly satellites: readonly SatelliteAsset[];
  readonly stations: readonly GroundAsset[];
  readonly groups: readonly ConstellationGroup[];
  readonly movers: readonly MoverAsset[];
  /** Optional closed control loop: followers holding a standoff on a manoeuvring target (src/core/maneuvers/control-loop.ts). */
  readonly controlLoop?: ControlLoopConfig;
  /** What the study is for: prose shown in the Report tab and written into reports (src/core/study/study.ts). */
  readonly study?: StudyInfo;
  /** Notable moments on the study timeline. */
  readonly events?: readonly StudyEvent[];
  /** How the scene looks when the file opens. */
  readonly view?: StudyView;
  /** Variants of this scenario that the study compares. */
  readonly cases?: readonly StudyCase[];
  /** The case currently applied (the file's own values are the base when absent). */
  readonly activeCase?: string;
  /** Analyses that produce the study's results, run for every case. */
  readonly analyses?: readonly StudyAnalysis[];
}

export interface SatelliteSnapshot {
  readonly id: string;
  readonly eci: CartesianState<"ECI">;
  readonly ecef: CartesianState<"ECEF">;
  readonly subSatellite: GeodeticPosition;
}

export interface StationSnapshot {
  readonly id: string;
  readonly eciPositionM: Vector3;
  readonly ecefPositionM: Vector3;
}

export interface MoverSnapshot {
  readonly id: string;
  readonly position: GeodeticPosition;
  readonly headingRad: number;
  readonly ecefPositionM: Vector3;
  readonly eciPositionM: Vector3;
}

export interface MissionSnapshot {
  readonly timeUnixS: number;
  readonly earthAngleRad: number;
  readonly satellites: readonly SatelliteSnapshot[];
  readonly stations: readonly StationSnapshot[];
  readonly movers: readonly MoverSnapshot[];
}
