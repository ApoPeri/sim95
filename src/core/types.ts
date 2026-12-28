import type { ControlLoopConfig } from "./maneuvers/control-loop.ts";
import type { SatelliteEphemeris } from "./propagation/ephemeris.ts";
import type { VehicleShape } from "./spacecraft/vehicle-shape.ts";
import type { ExtensionFields } from "./scenario/extension-fields.ts";
import type { SweepSetup } from "./study/sweep-setup.ts";
import type { AssetDescription, StudyAnalysis, StudyCase, StudyEvent, StudyInfo, StudyParameter, StudyView } from "./study/study.ts";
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
  /** Received Eb/N0 to reach (dB). The name is historical: the link budget adds 10·log10(rate/bandwidth), so this is per bit, not per hertz. */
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

/**
 * What kind of instrument a sensor is: a colour camera, an imaging radar, or a thermal camera in the
 * longwave (8–12 µm) or midwave (3.7–4.8 µm) infrared. Synthetic Imagery opens on that kind of picture.
 */
export type SensorPayloadType = "visible" | "sar" | "lwir" | "mwir";

/** The instrument behind a sensor's field of view. What is left out takes the type's usual value. */
export interface SensorPayload {
  readonly type: SensorPayloadType;
  /** Cameras: focal length, m. With the pitch it gives the angle one detector sees: pitch / focal length. */
  readonly focalLengthM?: number;
  /** Cameras: centre to centre distance of the detectors, m. */
  readonly pixelPitchM?: number;
  /** Cameras: angle one detector sees, rad, in place of a focal length and pitch. Ground sample distance is about range × this. */
  readonly ifovRad?: number;
  /** Cameras: aperture diameter, m, which sets the diffraction blur. */
  readonly apertureDiameterM?: number;
  /** Infrared: noise-equivalent temperature difference at 300 K, K. */
  readonly netdK?: number;
}

export interface Sensor extends ExtensionFields {
  readonly id: string;
  readonly name: string;
  readonly payload?: SensorPayload;
  readonly geometry: SensorGeometry;
  readonly pointing: SensorPointing;
  readonly slew?: readonly SlewStep[];
  readonly constraints?: SensorConstraints;
  readonly advanced?: SensorAdvanced;
  // Runtime only (never saved): the satellite's attitude profile and manual offset.
  // When present, the sensor turns with the body by the offset's rotation, so the
  // attitude rings re-point the sensors. Set by mountedSensors().
  readonly bodyMount?: { readonly attitude: AttitudeProfile; readonly offset: AttitudeOffset };
  // Runtime only (never saved): "moon" for a sensor on a satellite orbiting the Moon, so its
  // nadir, LVLH axes and attitude are taken about the Moon's centre. Set by mountedSensors().
  readonly referenceBody?: "moon";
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
  /**
   * Degree of the Moon's gravity field near it (within 66,000 km): 0 is a point mass, 2 adds its
   * flattening and ellipticity (J2, C22), 3 (the default) the degree-3 terms of LP150Q.
   */
  readonly moonGravityDegree?: number;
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
  | { readonly kind: "lowThrust"; readonly departureUnixS: number; readonly arrivalUnixS: number; readonly target: OrbitalElements }
  | QLawManeuverGoal
  | LunarTransferManeuverGoal;

/** Orbital elements a Q-law drives toward. Leave an element out to leave it free. Metres, radians. */
export interface QLawTarget {
  readonly semiMajorAxisM?: number;
  readonly eccentricity?: number;
  readonly inclinationRad?: number;
  readonly raanRad?: number;
  readonly argumentOfPeriapsisRad?: number;
}

/** Relative importance of each targeted element in the Q-law (default 1 for every element in the target). */
export interface QLawWeights {
  readonly semiMajorAxis?: number;
  readonly eccentricity?: number;
  readonly inclination?: number;
  readonly raan?: number;
  readonly argumentOfPeriapsis?: number;
}

/** How close each targeted element must come for the Q-law to finish. Metres, radians. */
export interface QLawTolerances {
  readonly semiMajorAxisM?: number;
  readonly eccentricity?: number;
  readonly inclinationRad?: number;
  readonly raanRad?: number;
  readonly argumentOfPeriapsisRad?: number;
}

/**
 * Electric-thruster orbit transfer with orbit-averaged Q-law guidance: each revolution flies whichever
 * fixed steering law (transverse, anti-apse, out-of-plane or apse-rotating) lowers the Q-law's distance
 * to the target fastest. No arrival time: it ends when every targeted element is within tolerance.
 */
export interface QLawManeuverGoal {
  readonly kind: "qLaw";
  readonly startUnixS: number;
  /** Give up (and skip the maneuver) if the target is not reached within this long, s. */
  readonly maxDurationS: number;
  /** Geocentric mean elements to reach. */
  readonly target: QLawTarget;
  readonly weights?: QLawWeights;
  /** Defaults: 1 km, 0.001, 0.001 rad, 0.001 rad, 0.01 rad. */
  readonly tolerances?: QLawTolerances;
  /** Thrust only in the most effective parts of each orbit: 0 (thrust whenever it helps) to below 1. Default 0.2. Higher saves propellant and takes longer. */
  readonly effectivity?: number;
  /** Thruster off in Earth's shadow (default true). */
  readonly eclipses?: boolean;
}

/**
 * Electric-thruster transfer from the current Earth orbit to a lunar orbit: an orbit-averaged Q-law spiral
 * phased with the Moon, an encounter flown under Earth, Moon and Sun gravity, powered capture, then the
 * Q-law around the Moon. Must be the satellite's last maneuver.
 */
export interface LunarTransferManeuverGoal {
  readonly kind: "lunarTransfer";
  readonly startUnixS: number;
  /** Give up (and skip the maneuver) if the lunar orbit is not reached within this long, s. */
  readonly maxDurationS: number;
  /** Moon-centred elements to reach (axes parallel to ECI). semiMajorAxisM is required. */
  readonly target: QLawTarget;
  readonly weights?: QLawWeights;
  /** Defaults: 20 km, 0.01, 0.01 rad, 0.01 rad, 0.02 rad. */
  readonly tolerances?: QLawTolerances;
  /** Q-law effectivity cutoff, 0 to below 1 (default 0.2). */
  readonly effectivity?: number;
  /** Thruster off in Earth's or the Moon's shadow (default true). */
  readonly eclipses?: boolean;
}

export type Maneuver = { readonly id: string; readonly name: string } & ManeuverGoal;

export interface GroundAsset extends AssetDescription {
  readonly id: string;
  readonly name: string;
  readonly position: GroundStation;
  /**
   * The body the site stands on. Default "earth" (geodetic WGS84 position). On "moon" the
   * position is selenographic: IAU mean-Earth/polar-axis latitude, east longitude and
   * height above the 1737.4 km mean radius.
   */
  readonly body?: CentralBody;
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
  /**
   * Generate the constellation's members as a Walker pattern instead of listing them. The
   * members get ids `<group id>-sat-1` … `<group id>-sat-<total>`, and are regenerated whenever
   * a case changes this block, so a case can sweep `groups[<id>].walker.total` to add satellites.
   * See src/core/scenario/generators.ts.
   */
  readonly walker?: ConstellationWalker;
  /**
   * Make the constellation's members as points instead of satellites: up to millions, drawn
   * only (see `Megaconstellation`). The constellation then lists no satellites and no `walker`.
   */
  readonly megaconstellation?: Megaconstellation;
  /**
   * The body every member orbits. Default Earth. Members around the Moon fly on the numerical
   * propagator, so a lunar constellation holds at most 200 satellites and cannot be points.
   * See src/core/scenario/central-body.ts.
   */
  readonly centralBody?: CentralBody;
}

/**
 * A constellation's members as points: one circular Walker shell of up to millions of members,
 * flown in bulk by a secular-J2 propagator over typed arrays
 * (src/core/propagation/megaconstellation.ts) and drawn as points moved on the GPU. The points
 * take the constellation's name and colour. They are not satellites: they carry no sensors,
 * links, labels or analyses. For several shells, use one constellation per shell.
 */
export interface Megaconstellation {
  /** "delta" spreads the planes over 360° of RAAN, "star" over 180°. Default "delta". */
  readonly pattern?: "delta" | "star";
  readonly planes: number;
  readonly perPlane: number;
  /** Relative phasing F between adjacent planes, 0 to planes − 1. Default 0. */
  readonly phasing?: number;
  /** Altitude above the WGS84 equatorial radius. */
  readonly altitudeM: number;
  readonly inclinationRad: number;
  /** RAAN of the first plane. Default 0. */
  readonly raanRad?: number;
  /** Epoch of the elements. Default: the scenario epoch. */
  readonly epochUnixS?: number;
}

/** A Walker constellation: `total` satellites in `planes` evenly spaced circular planes. */
export interface ConstellationWalker {
  /** "delta" spreads the planes over 360° of RAAN, "star" over 180°. Default "delta". */
  readonly pattern?: "delta" | "star";
  /** Number of satellites; must be a multiple of `planes`. */
  readonly total: number;
  readonly planes: number;
  /** Relative phasing F between adjacent planes, 0 to planes − 1. Default 0. */
  readonly phasing?: number;
  /** Altitude above the WGS84 equatorial radius. */
  readonly altitudeM: number;
  readonly inclinationRad: number;
  /** RAAN of the first plane. Default 0. */
  readonly raanRad?: number;
  /** Epoch of the generated elements. Default: the scenario epoch. */
  readonly epochUnixS?: number;
  /**
   * Moves every other plane (the 2nd, 4th, …): some of its slots ahead along the orbit, and the
   * plane itself in RAAN. With F = 0, each slot's satellites form a ring that shares one argument
   * of latitude; staggering alternate members zigzags that ring. Default: no stagger.
   */
  readonly stagger?: WalkerStagger;
  /** What every member carries. Sensor ids are prefixed with the member id to stay unique. */
  readonly member?: ConstellationWalkerMember;
}

/** An offset for alternate planes (the 2nd, 4th, …) of a Walker pattern. */
export interface WalkerStagger {
  /** How far the staggered slots move ahead in argument of latitude, −π to π. Default 0. */
  readonly phaseRad?: number;
  /** Which slots move along the orbit, numbered from 1 within each plane. Default: every slot. */
  readonly slots?: readonly number[];
  /** How far alternate planes turn east in RAAN, −π to π. The whole plane moves. Default 0. */
  readonly raanRad?: number;
}

/** The fields every member of a generated constellation shares. */
export interface ConstellationWalkerMember {
  /** Default: the constellation's color. */
  readonly color?: string;
  readonly sensors?: readonly Sensor[];
  readonly propagator?: OrbitPropagator;
  readonly forceModel?: NumericalForceModel;
  readonly shape?: VehicleShape;
  readonly bus?: SatelliteBus;
  readonly propulsion?: PropulsionSystem;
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
  /** The body the waypoints are on (selenographic on the Moon). Default "earth". */
  readonly body?: CentralBody;
}

/**
 * A direction a user frame's axis can be aimed at, seen from the frame's origin: the centre of
 * the Sun, Moon or Earth; a satellite, station or mover (`{ "object": id }`); or an axis of
 * another frame (`{ "frame": id, "axis": [x, y, z] }`).
 */
export type FrameTarget =
  | "sun" | "moon" | "earth"
  | { readonly object: string }
  | { readonly frame: string; readonly axis: Vector3 };

/** Intrinsic Euler (or Tait–Bryan) rotation order: about the first axis, then the new second, then the new third. */
export type EulerSequence = "XYZ" | "XZY" | "YXZ" | "YZX" | "ZXY" | "ZYX" | "XYX" | "XZX" | "YXY" | "YZY" | "ZXZ" | "ZYZ";

export interface FrameEulerAngles {
  readonly sequence: EulerSequence;
  /** The three rotation angles, radians, in sequence order. Positive angles turn right-handed about each axis. */
  readonly anglesRad: Vector3;
}

/**
 * How a user frame's axes are set.
 * - fixed: a constant rotation from the parent's axes, as a unit quaternion [x, y, z, w] that
 *   maps frame vectors to parent vectors (the attitude convention), or as Euler angles. Give one.
 * - table: a time-tagged quaternion table, rows [t, x, y, z, w] with t in seconds after the
 *   table's epochUnixS, strictly increasing. Interpolated along the shortest arc (slerp); before
 *   the first row and after the last, the end rows hold.
 * - alignConstrain: primaryAxis points at primaryTarget, and the frame turns about it to bring
 *   secondaryAxis as close as possible to secondaryTarget. These axes are set from the targets
 *   alone; the parent places only the origin.
 */
export type FrameOrientation =
  | { readonly type: "fixed"; readonly quaternion?: readonly [number, number, number, number]; readonly euler?: FrameEulerAngles }
  | { readonly type: "table"; readonly epochUnixS: number; readonly rows: readonly (readonly number[])[] }
  | { readonly type: "alignConstrain"; readonly primaryAxis: Vector3; readonly primaryTarget: FrameTarget; readonly secondaryAxis: Vector3; readonly secondaryTarget: FrameTarget };

/** A coordinate frame of the author's own, placed relative to another frame. */
export interface UserFrame extends ExtensionFields {
  /** Unique among all frames, including the built-in ones and each object's (such as "sat-1/body"). */
  readonly id: string;
  readonly name?: string;
  /**
   * The frame this one is placed in: ECI, ECEF, MOON, MOON_FIXED; an object's frame
   * ("<satellite>/lvlh", "<satellite>/body", "<satellite>/<sensor>", "<station or mover>/enu");
   * or another frame in the list.
   */
  readonly parent: string;
  /** The origin in the parent's coordinates, metres. Defaults to the parent's origin. */
  readonly originM?: Vector3;
  readonly orientation: FrameOrientation;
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
  /** Named settings a reader can change, e.g. from an embedded page (src/core/study/study.ts). */
  readonly parameters?: readonly StudyParameter[];
  /** Variants of this scenario that the study compares. */
  readonly cases?: readonly StudyCase[];
  /** The case currently applied (the file's own values are the base when absent). */
  readonly activeCase?: string;
  /** Analyses that produce the study's results, run for every case. */
  readonly analyses?: readonly StudyAnalysis[];
  /** The parameter sweep: variables, formulas, constraints and objectives (docs/studies.md, "Parameter sweeps"). */
  readonly sweep?: SweepSetup;
  /** Coordinate frames of the author's own (docs/authoring.md, "Coordinate frames"). */
  readonly frames?: readonly UserFrame[];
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
