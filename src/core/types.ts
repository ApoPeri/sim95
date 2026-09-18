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

export interface SensorConstraints {
  readonly minimumRangeM: number;
  readonly maximumRangeM: number;
  readonly minimumElevationRad: number;
  readonly innerCutoutHalfAngleRad: number;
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

export interface Sensor {
  readonly id: string;
  readonly name: string;
  readonly geometry: SensorGeometry;
  readonly pointing: SensorPointing;
  readonly slew?: readonly SlewStep[];
  readonly constraints?: SensorConstraints;
  readonly advanced?: SensorAdvanced;
}

export interface SatelliteAsset {
  readonly id: string;
  readonly name: string;
  readonly color: string;
  readonly groupId: string | null;
  readonly orbit: OrbitalElements;
  readonly propagator?: "twoBody" | "j2";
  readonly tle?: TleElements;
  readonly sensors: readonly Sensor[];
}

export interface GroundAsset {
  readonly id: string;
  readonly name: string;
  readonly position: GroundStation;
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
  readonly downlinkMinimumElevationRad: number;
  readonly storeForward: StoreForwardConfig;
  readonly interConstellationLinks: readonly InterConstellationLink[];
}

export interface ConstellationGroup {
  readonly id: string;
  readonly name: string;
  readonly color: string;
  readonly sensorColor?: string;
  readonly trailColor?: string;
  readonly network?: ConstellationNetwork;
}

export interface MoverWaypoint {
  readonly timeS: number;
  readonly latitudeRad: number;
  readonly longitudeRad: number;
  readonly heightM: number;
}

export type MoverType = "aircraft" | "ship" | "vehicle" | "uav";

export interface MoverAsset {
  readonly id: string;
  readonly name: string;
  readonly type: MoverType;
  readonly color: string;
  readonly loop: boolean;
  readonly startUnixS: number;
  readonly waypoints: readonly MoverWaypoint[];
}

export interface Mission {
  readonly version: 1;
  readonly name: string;
  readonly epochUnixS: number;
  readonly satellites: readonly SatelliteAsset[];
  readonly stations: readonly GroundAsset[];
  readonly groups: readonly ConstellationGroup[];
  readonly movers: readonly MoverAsset[];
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
