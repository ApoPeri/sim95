import { ephemerisSpan } from "../../core/propagation/ephemeris.ts";
import { createDefaultBus } from "../../core/spacecraft/bus.ts";
import { startOfDayUnixS } from "../../core/frames/clock.ts";
import { cameraOf, cameraQuality, ifovOf, USUAL_CAMERAS } from "../../core/imaging/payload.ts";
import { BAND_CENTRE_UM, cameraLine } from "../imaging/camera-words.ts";
import { DEG_TO_RAD, WGS84_SEMI_MAJOR_AXIS_M } from "../../core/constants.ts";
import { generateWalker } from "../../core/propagation/constellations.ts";
import { walkerMembers } from "../../core/scenario/generators.ts";
import { DEFAULT_NUMERICAL_FORCE_MODEL } from "../../core/propagation/numerical-propagator.ts";
import { cr3bpToEci, lagrangePoints, type LagrangePointName } from "../../core/environment/cr3bp.ts";
import { elementsFromState } from "../../core/propagation/orbit.ts";
import { createDefaultConstellationNetwork, createDefaultSensorAdvanced, validateMission } from "../../core/scenario/mission.ts";
import type { CentralBody, LightingRequirement, SensorConstraints, ConstellationGroup, GainPattern, ConstellationNetwork, Mission, MoverAsset, MoverWaypoint, NumericalForceModel, OrbitPropagator, SatelliteAsset, Sensor, SensorPayload, SensorAdvanced, SensorGeometry, SensorPointing, SlewStep } from "../../core/types.ts";
import type { ClassicContext } from "../classic-context.ts";
import { changeTo } from "../satellite-edits.ts";
import { download, element, errorText, format, input, options, readNumber, readUtc, select, text, utc } from "../dom.ts";
import { COLOR_SCALES, gainPatternCsvTemplate, parseGainPatternCsv } from "../../core/network/rf.ts";
import { DEFAULT_THERMAL_SENSORS } from "../../core/imaging/thermal.ts";
import { quantizeUnit } from "../../core/sensors/footprint-fields.ts";
import { SENSOR_DISPLAY_LIMIT } from "../viewer/render-limits.ts";
import { moverIcon, TREE_ICONS } from "./tree-icons.ts";
import { walkerHint, walkerPoints, walkerSize } from "./constellation-points.ts";
import { BODY_NAME, checkConstellationBody, groupBody, moveConstellationToBody, moveSatellite, moveSatelliteToBody, satelliteBody } from "../../core/scenario/central-body.ts";
import { megaconstellationCount, megaconstellationTotal } from "../../core/propagation/megaconstellation.ts";
import { sitePosition } from "../../core/scenario/ground-sites.ts";
import { MOON_RADIUS_M, moonPositionEciM } from "../../core/environment/moon.ts";
import { compileSensorExpression, SENSOR_EXPRESSION_EXAMPLES, SENSOR_EXPRESSION_VARIABLES } from "../../core/sensors/sensor-expression.ts";

type TreeSelection = { type: "satellite" | "target" | "sensor" | "constellation" | "mover"; id: string; parentId?: string } | null;

function id(prefix: string): string { return `${prefix}-${crypto.randomUUID()}`; }
function sensor(name = "Sensor", halfAngleDeg = 60): Sensor {
  return { id: id("sensor"), name, geometry: { shape: "cone", halfAngleRad: halfAngleDeg * DEG_TO_RAD }, pointing: { mode: "nadir" } };
}
/** What the sensor detects, from its fields; blank ones are left to the usual values. */
function readPayload(): SensorPayload | undefined {
  const type = select("prop-sensor-type").value as SensorPayload["type"] | "", given = (id: string, by: number) => input(id).value.trim() === "" ? undefined : readNumber(id) / by;
  if (type === "") return undefined;
  if (type === "sar") return { type };
  const focalLengthM = given("prop-sensor-focal", 1), pixelPitchM = given("prop-sensor-pitch", 1e6), apertureDiameterM = given("prop-sensor-aperture", 1), netdK = type === "visible" ? undefined : given("prop-sensor-netd", 1000);
  return { type, ...(focalLengthM === undefined ? {} : { focalLengthM }), ...(pixelPitchM === undefined ? {} : { pixelPitchM }), ...(apertureDiameterM === undefined ? {} : { apertureDiameterM }), ...(netdK === undefined ? {} : { netdK }) };
}
function copySensor(value: Sensor): Sensor {
  return { ...value, id: id("sensor"), geometry: { ...value.geometry }, pointing: { ...value.pointing }, ...(value.payload ? { payload: { ...value.payload } } : {}), ...(value.advanced ? { advanced: { ...value.advanced, gsd: { ...value.advanced.gsd }, rf: { ...value.advanced.rf }, custom: { ...value.advanced.custom } } } : {}) };
}
function copyName(name: string): string { return `${name.slice(0, 115)}-copy`; }
function set(id: string, value: string | number): void { input(id).value = typeof value === "number" ? String(Number(value.toPrecision(12))) : value; }
function visible(id: string, show: boolean): void { element(id).style.display = show ? "block" : "none"; }
/** Constellations with more members than this start collapsed in the scenario tree. */
const LARGE_CONSTELLATION_ROWS = 500;

const FORCE_MODEL_FIELDS = ["prop-fm-degree", "prop-fm-order", "prop-fm-sun", "prop-fm-moon", "prop-fm-drag", "prop-fm-srp", "prop-fm-mass", "prop-fm-dragarea", "prop-fm-cd", "prop-fm-srparea", "prop-fm-cr"] as const;
function showForceModel(model: NumericalForceModel, show: boolean): void {
  set("prop-fm-degree", model.gravityDegree);
  set("prop-fm-order", model.gravityOrder);
  input("prop-fm-sun").checked = model.sunGravity;
  input("prop-fm-moon").checked = model.moonGravity;
  input("prop-fm-drag").checked = model.drag;
  input("prop-fm-srp").checked = model.solarRadiationPressure;
  set("prop-fm-mass", model.massKg);
  set("prop-fm-dragarea", model.dragAreaM2);
  set("prop-fm-cd", model.dragCoefficient);
  set("prop-fm-srparea", model.srpAreaM2);
  set("prop-fm-cr", model.reflectivityCoefficient);
  visible("prop-force-model", show);
}
function readForceModel(): NumericalForceModel {
  return {
    gravityDegree: readNumber("prop-fm-degree"), gravityOrder: readNumber("prop-fm-order"),
    sunGravity: input("prop-fm-sun").checked, moonGravity: input("prop-fm-moon").checked,
    drag: input("prop-fm-drag").checked, solarRadiationPressure: input("prop-fm-srp").checked,
    massKg: readNumber("prop-fm-mass"), dragAreaM2: readNumber("prop-fm-dragarea"), dragCoefficient: readNumber("prop-fm-cd"),
    srpAreaM2: readNumber("prop-fm-srparea"), reflectivityCoefficient: readNumber("prop-fm-cr"),
  };
}
/** The first unused "Sat-9" style name, counting from the number of objects there are. */
function nextName(prefix: string, items: readonly { readonly name: string }[]): string {
  const taken = new Set(items.map(item => item.name));
  let number = items.length + 1;
  while (taken.has(`${prefix}-${number}`)) number += 1;
  return `${prefix}-${number}`;
}
/** How far on a new waypoint starts, in degrees for ten minutes: about cruise speed for each kind. */
const WAYPOINT_STEP_DEG: Record<MoverAsset["type"], number> = { aircraft: 1, uav: 0.25, vehicle: 0.1, ship: 0.05 };
const AIRCRAFT_HEIGHT_M = 10_000;
function geometry(shape: string, along: number, cross: number, bladeDeg = 120, cutoutDeg = 40): SensorGeometry {
  if (shape === "cone") return { shape: "cone", halfAngleRad: along * DEG_TO_RAD };
  if (shape === "rect") return { shape: "rectangular", alongTrackHalfAngleRad: along * DEG_TO_RAD, crossTrackHalfAngleRad: cross * DEG_TO_RAD };
  if (shape === "axeBlade") return { shape: "axeBlade", halfAngleRad: along * DEG_TO_RAD, bladeAngleRad: bladeDeg * DEG_TO_RAD, cutoutHalfAngleRad: cutoutDeg * 0.5 * DEG_TO_RAD };
  throw new RangeError(`Unknown sensor geometry "${shape}"; choose conical, rectangular or axe blade`);
}
function pointing(mode: string, elevation = -90, azimuth = 0, referenceUnixS = 0): SensorPointing {
  if (mode === "nadir" || mode === "zenith" || mode === "velocity" || mode === "fixed" || mode === "target") return { mode };
  if (mode === "custom") return { mode, offNadirRad: (90 + elevation) * DEG_TO_RAD, azimuthRad: azimuth * DEG_TO_RAD };
  // For off-limb pointing the elevation field is the angle above the Earth's limb.
  if (mode === "limb") return { mode, aboveLimbRad: elevation * DEG_TO_RAD, azimuthRad: azimuth * DEG_TO_RAD };
  if (mode === "circularSweep") return { mode, referenceUnixS, rateRadS: readNumber("prop-sensor-sweeprate"), radiusRad: readNumber("prop-sensor-sweepradius") * DEG_TO_RAD, direction: select("prop-sensor-sweepdirection").value === "ccw" ? "ccw" : "cw", phaseRad: readNumber("prop-sensor-sweepphase") * DEG_TO_RAD };
  if (mode === "rasterSpace" || mode === "raster") return { mode: "rasterSpace", referenceUnixS, azimuthStepRad: readNumber("prop-sensor-raster-az-step") * DEG_TO_RAD, elevationStepRad: readNumber("prop-sensor-raster-el-step") * DEG_TO_RAD, azimuthCount: Math.round(readNumber("prop-sensor-raster-az-count")), elevationCount: Math.round(readNumber("prop-sensor-raster-el-count")), dwellS: readNumber("prop-sensor-raster-dwell") };
  const scanElevationRad = (input("prop-sensor-minelev").value.trim() && readNumber("prop-sensor-minelev") > 0 ? readNumber("prop-sensor-minelev") : 5) * DEG_TO_RAD;
  if (mode === "radar") return { mode, referenceUnixS, rateRadS: readNumber("prop-sensor-sweeprate"), direction: select("prop-sensor-sweepdirection").value === "ccw" ? "ccw" : "cw", phaseRad: readNumber("prop-sensor-sweepphase") * DEG_TO_RAD, tiltRad: scanElevationRad };
  if (mode === "rasterGround") return { mode, referenceUnixS, azimuthStepRad: readNumber("prop-sensor-raster-az-step") * DEG_TO_RAD, elevationStepRad: readNumber("prop-sensor-raster-el-step") * DEG_TO_RAD, azimuthCount: Math.round(readNumber("prop-sensor-raster-az-count")), elevationCount: Math.round(readNumber("prop-sensor-raster-el-count")), dwellS: readNumber("prop-sensor-raster-dwell"), elevationCenterRad: scanElevationRad };
  throw new RangeError(`Unknown pointing mode "${mode}"`);
}
function sensorAdvancedFields(): void {
  visible("prop-sensor-adv-gsd-panel", input("prop-sensor-adv-gsd-enabled").checked);
  visible("prop-sensor-adv-rf-panel", input("prop-sensor-adv-rf-enabled").checked);
  visible("prop-sensor-adv-custom-panel", input("prop-sensor-adv-custom-enabled").checked);
  visible("prop-sensor-gate-panel", input("prop-sensor-gate-enabled").checked);
  updateCompileStatus();
}
const EXTENDED_CONSTRAINT_FIELDS = ["prop-sensor-sun-excl", "prop-sensor-moon-excl", "prop-sensor-limb-excl", "prop-sensor-sunel-min", "prop-sensor-sunel-max", "prop-sensor-inc-min", "prop-sensor-inc-max", "prop-sensor-target-light", "prop-sensor-sat-light", "prop-sensor-max-rate", "prop-sensor-gate-enabled", "prop-sensor-gate-min", "prop-sensor-gate-max"];
// A blank input means the constraint is off; returns the value in radians.
function optionalDegrees(id: string): number | undefined {
  const raw = input(id).value.trim();
  if (!raw) return undefined;
  const value = Number(raw);
  if (!Number.isFinite(value)) throw new RangeError(`${id.replace("prop-sensor-", "")} must be a number or blank`);
  return value * DEG_TO_RAD;
}
function readExtendedConstraints(): Partial<SensorConstraints> {
  const out: { -readonly [K in keyof SensorConstraints]?: SensorConstraints[K] } = {};
  const sunExclusionRad = optionalDegrees("prop-sensor-sun-excl");
  const moonExclusionRad = optionalDegrees("prop-sensor-moon-excl");
  const earthLimbExclusionRad = optionalDegrees("prop-sensor-limb-excl");
  if (sunExclusionRad) out.sunExclusionRad = sunExclusionRad;
  if (moonExclusionRad) out.moonExclusionRad = moonExclusionRad;
  if (earthLimbExclusionRad) out.earthLimbExclusionRad = earthLimbExclusionRad;
  const windows = { sunElevationMinRad: "prop-sensor-sunel-min", sunElevationMaxRad: "prop-sensor-sunel-max", incidenceMinRad: "prop-sensor-inc-min", incidenceMaxRad: "prop-sensor-inc-max" } as const;
  for (const [key, id] of Object.entries(windows) as [keyof typeof windows, string][]) {
    const value = optionalDegrees(id);
    if (value !== undefined) out[key] = value;
  }
  const targetLighting = select("prop-sensor-target-light").value as LightingRequirement;
  const satelliteLighting = select("prop-sensor-sat-light").value as LightingRequirement;
  if (targetLighting !== "any") out.targetLighting = targetLighting;
  if (satelliteLighting !== "any") out.satelliteLighting = satelliteLighting;
  const rate = optionalDegrees("prop-sensor-max-rate");
  if (rate) out.maximumAngularRateRadS = rate;
  if (input("prop-sensor-gate-enabled").checked) out.expressionGate = { minValue: readNumber("prop-sensor-gate-min"), maxValue: readNumber("prop-sensor-gate-max") };
  return out;
}
function populateExtendedConstraints(constraints: SensorConstraints | undefined): void {
  const degrees = (id: string, rad: number | undefined): void => { input(id).value = rad === undefined || rad === 0 ? "" : String(+(rad / DEG_TO_RAD).toFixed(6)); };
  degrees("prop-sensor-sun-excl", constraints?.sunExclusionRad);
  degrees("prop-sensor-moon-excl", constraints?.moonExclusionRad);
  degrees("prop-sensor-limb-excl", constraints?.earthLimbExclusionRad);
  degrees("prop-sensor-max-rate", constraints?.maximumAngularRateRadS);
  // Window bounds can legitimately be 0, so only undefined clears them.
  const bound = (id: string, rad: number | undefined): void => { input(id).value = rad === undefined ? "" : String(+(rad / DEG_TO_RAD).toFixed(6)); };
  bound("prop-sensor-sunel-min", constraints?.sunElevationMinRad);
  bound("prop-sensor-sunel-max", constraints?.sunElevationMaxRad);
  bound("prop-sensor-inc-min", constraints?.incidenceMinRad);
  bound("prop-sensor-inc-max", constraints?.incidenceMaxRad);
  select("prop-sensor-target-light").value = constraints?.targetLighting ?? "any";
  select("prop-sensor-sat-light").value = constraints?.satelliteLighting ?? "any";
  const gate = constraints?.expressionGate;
  input("prop-sensor-gate-enabled").checked = gate !== undefined;
  if (gate) { set("prop-sensor-gate-min", gate.minValue); set("prop-sensor-gate-max", gate.maxValue); }
  const active = [constraints?.sunExclusionRad, constraints?.moonExclusionRad, constraints?.earthLimbExclusionRad, constraints?.sunElevationMinRad, constraints?.sunElevationMaxRad, constraints?.incidenceMinRad, constraints?.incidenceMaxRad, constraints?.maximumAngularRateRadS].some(value => value !== undefined && value !== 0)
    || (constraints?.targetLighting ?? "any") !== "any" || (constraints?.satelliteLighting ?? "any") !== "any";
  if (active) (element("prop-sensor-more-constraints") as HTMLDetailsElement).open = true;
  sensorAdvancedFields();
}
function updateCompileStatus(): void {
  const status = element("prop-sensor-adv-custom-status");
  const source = input("prop-sensor-adv-custom-expression").value;
  status.classList.remove("ok", "error");
  if (!source.trim()) { status.textContent = "Expression is empty"; status.classList.add("error"); return; }
  try {
    const compiled = compileSensorExpression(source);
    status.textContent = `✓ Compiles · reads ${compiled.variables.length ? compiled.variables.join(", ") : "no variables"}`;
    status.classList.add("ok");
  } catch (error) {
    status.textContent = `✗ ${errorText(error)}`;
    status.classList.add("error");
  }
}
function renderVariablesTable(): void {
  const body = element("custom-vars-tbody");
  body.replaceChildren();
  let group = "";
  for (const variable of SENSOR_EXPRESSION_VARIABLES) {
    if (variable.group !== group) {
      group = variable.group;
      const header = document.createElement("tr");
      header.className = "vars-group-row";
      const cell = document.createElement("td");
      cell.colSpan = 3;
      cell.textContent = group;
      header.append(cell);
      body.append(header);
    }
    const row = document.createElement("tr");
    for (const [value, mono] of [[variable.name, true], [variable.unit, false], [variable.description, false]] as const) {
      const cell = document.createElement("td");
      cell.style.padding = "4px";
      if (mono) cell.style.fontFamily = "monospace";
      cell.textContent = value;
      row.append(cell);
    }
    body.append(row);
  }
}
function populateSensorAdvanced(adv: SensorAdvanced): void {
  input("prop-sensor-adv-mask-pointing").checked = adv.maskByPointing;
  select("prop-sensor-adv-render").value = adv.renderMode;
  const gsd = adv.gsd;
  input("prop-sensor-adv-gsd-enabled").checked = gsd.enabled;
  input("prop-sensor-adv-gsd-use-pixels").checked = gsd.usePixelParams;
  set("prop-sensor-adv-gsd-wavelength", gsd.wavelengthNm);
  set("prop-sensor-adv-gsd-focal", gsd.focalLengthMm);
  set("prop-sensor-adv-gsd-mirror", gsd.mirrorDiameterMm);
  set("prop-sensor-adv-gsd-width", gsd.sensorWidthMm);
  set("prop-sensor-adv-gsd-pixels", gsd.pixelCountX);
  set("prop-sensor-adv-gsd-res", gsd.resolutionDeg);
  select("prop-sensor-adv-gsd-scale").value = gsd.colorScale;
  set("prop-sensor-adv-gsd-min", gsd.minGsd);
  set("prop-sensor-adv-gsd-max", gsd.maxGsd);
  set("prop-sensor-adv-gsd-steps", gsd.steps);
  const rf = adv.rf;
  input("prop-sensor-adv-rf-enabled").checked = rf.enabled;
  select("prop-sensor-adv-rf-band").value = String(rf.frequencyMHz);
  set("prop-sensor-adv-rf-target-snr", rf.targetSnrDb);
  set("prop-sensor-adv-rf-rx-gain", rf.rxGainDbi);
  set("prop-sensor-adv-rf-nf", rf.noiseFigureDb);
  set("prop-sensor-adv-rf-bw", rf.bandwidthMHz);
  set("prop-sensor-adv-rf-rate", rf.dataRateMbps);
  set("prop-sensor-adv-rf-losses", rf.totalLossesDb);
  input("prop-sensor-adv-rf-atm").checked = rf.atmospheric;
  input("prop-sensor-adv-rf-rain").checked = rf.rain;
  input("prop-sensor-adv-rf-iono").checked = rf.ionospheric;
  set("prop-sensor-adv-rf-res", rf.resolutionDeg);
  select("prop-sensor-adv-rf-scale").value = rf.colorScale;
  set("prop-sensor-adv-rf-min-dbm", rf.minEirpDbm);
  set("prop-sensor-adv-rf-max-dbm", rf.maxEirpDbm);
  set("prop-sensor-adv-rf-steps", rf.steps);
  const custom = adv.custom;
  input("prop-sensor-adv-custom-enabled").checked = custom.enabled;
  set("prop-sensor-adv-custom-expression", custom.expression);
  set("prop-sensor-adv-custom-example", custom.example);
  set("prop-sensor-adv-custom-res", custom.resolutionDeg);
  select("prop-sensor-adv-custom-scale").value = custom.colorScale;
  set("prop-sensor-adv-custom-min", custom.minValue);
  set("prop-sensor-adv-custom-max", custom.maxValue);
  set("prop-sensor-adv-custom-steps", custom.steps);
  sensorAdvancedFields();
}
function withGainPattern(advanced: SensorAdvanced, pattern: GainPattern | null | undefined): SensorAdvanced {
  return pattern ? { ...advanced, rf: { ...advanced.rf, gainPattern: pattern } } : advanced;
}
function readSensorAdvanced(): SensorAdvanced {
  return {
    maskByPointing: input("prop-sensor-adv-mask-pointing").checked,
    renderMode: select("prop-sensor-adv-render").value,
    gsd: {
      enabled: input("prop-sensor-adv-gsd-enabled").checked,
      usePixelParams: input("prop-sensor-adv-gsd-use-pixels").checked,
      wavelengthNm: readNumber("prop-sensor-adv-gsd-wavelength"),
      focalLengthMm: readNumber("prop-sensor-adv-gsd-focal"),
      mirrorDiameterMm: readNumber("prop-sensor-adv-gsd-mirror"),
      sensorWidthMm: readNumber("prop-sensor-adv-gsd-width"),
      pixelCountX: Math.round(readNumber("prop-sensor-adv-gsd-pixels")),
      resolutionDeg: readNumber("prop-sensor-adv-gsd-res"),
      colorScale: select("prop-sensor-adv-gsd-scale").value,
      minGsd: readNumber("prop-sensor-adv-gsd-min"),
      maxGsd: readNumber("prop-sensor-adv-gsd-max"),
      steps: Math.max(0, Math.floor(readNumber("prop-sensor-adv-gsd-steps"))),
    },
    rf: {
      enabled: input("prop-sensor-adv-rf-enabled").checked,
      frequencyMHz: Number(select("prop-sensor-adv-rf-band").value),
      targetSnrDb: readNumber("prop-sensor-adv-rf-target-snr"),
      rxGainDbi: readNumber("prop-sensor-adv-rf-rx-gain"),
      noiseFigureDb: readNumber("prop-sensor-adv-rf-nf"),
      bandwidthMHz: readNumber("prop-sensor-adv-rf-bw"),
      dataRateMbps: readNumber("prop-sensor-adv-rf-rate"),
      totalLossesDb: readNumber("prop-sensor-adv-rf-losses"),
      atmospheric: input("prop-sensor-adv-rf-atm").checked,
      rain: input("prop-sensor-adv-rf-rain").checked,
      ionospheric: input("prop-sensor-adv-rf-iono").checked,
      resolutionDeg: readNumber("prop-sensor-adv-rf-res"),
      colorScale: select("prop-sensor-adv-rf-scale").value,
      minEirpDbm: readNumber("prop-sensor-adv-rf-min-dbm"),
      maxEirpDbm: readNumber("prop-sensor-adv-rf-max-dbm"),
      steps: Math.max(0, Math.floor(readNumber("prop-sensor-adv-rf-steps"))),
    },
    custom: {
      enabled: input("prop-sensor-adv-custom-enabled").checked,
      expression: input("prop-sensor-adv-custom-expression").value,
      example: input("prop-sensor-adv-custom-example").value,
      resolutionDeg: readNumber("prop-sensor-adv-custom-res"),
      colorScale: select("prop-sensor-adv-custom-scale").value,
      minValue: readNumber("prop-sensor-adv-custom-min"),
      maxValue: readNumber("prop-sensor-adv-custom-max"),
      steps: Math.max(0, Math.floor(readNumber("prop-sensor-adv-custom-steps"))),
    },
  };
}
/** A longitude typed past a half turn (200°) is the same place as -160°: keep it in [-180, 180). */
function wrapLongitudeDeg(degrees: number): number {
  return ((degrees + 180) % 360 + 360) % 360 - 180;
}

export function readConstellationNetwork(interConstellationLinks: ConstellationNetwork["interConstellationLinks"] = []): ConstellationNetwork {
  return {
    linksEnabled: input("prop-const-links-enabled").checked,
    linkColor: input("prop-const-link-color").value,
    downlinkColor: input("prop-const-downlink-color").value,
    minimumRangeM: readNumber("prop-const-link-min") * 1000,
    maximumRangeM: readNumber("prop-const-link-max") * 1000,
    topology: select("prop-const-topology").value,
    maxIslPerSatellite: readNumber("prop-const-max-isl"),
    linkCapacityGbps: readNumber("prop-const-link-capacity"),
    linkType: select("prop-const-link-type").value,
    updateRateS: readNumber("prop-const-update-rate"),
    role: select("prop-const-role").value,
    maxCrossLinks: readNumber("prop-const-max-cross-links"),
    maxDownlinks: readNumber("prop-const-max-downlinks"),
    ...(input("prop-const-downlinks-enabled").checked ? {} : { downlinksEnabled: false }),
    downlinkMinimumElevationRad: readNumber("prop-const-downlink-min-elev") * DEG_TO_RAD,
    storeForward: {
      enabled: input("prop-const-store-forward-enabled").checked,
      windowS: readNumber("prop-const-store-forward-window"),
      stepS: readNumber("prop-const-store-forward-step"),
      objective: select("prop-const-store-forward-objective").value === "hop" ? "hop" : "latency",
    },
    interConstellationLinks,
  };
}
function populateConstellationNetwork(network: ConstellationNetwork): void {
  input("prop-const-links-enabled").checked = network.linksEnabled;
  set("prop-const-link-color", network.linkColor);
  set("prop-const-downlink-color", network.downlinkColor);
  set("prop-const-link-min", network.minimumRangeM / 1000);
  set("prop-const-link-max", network.maximumRangeM / 1000);
  const topologySelect = select("prop-const-topology");
  if (![...topologySelect.options].some(option => option.value === network.topology)) topologySelect.append(new Option("Shortest-first (degree capped)", network.topology));
  topologySelect.value = network.topology;
  set("prop-const-max-isl", network.maxIslPerSatellite);
  set("prop-const-link-capacity", network.linkCapacityGbps);
  select("prop-const-link-type").value = network.linkType;
  set("prop-const-update-rate", network.updateRateS);
  select("prop-const-role").value = network.role;
  set("prop-const-max-cross-links", network.maxCrossLinks);
  set("prop-const-max-downlinks", network.maxDownlinks);
  input("prop-const-downlinks-enabled").checked = network.downlinksEnabled !== false;
  set("prop-const-downlink-min-elev", network.downlinkMinimumElevationRad / DEG_TO_RAD);
  input("prop-const-store-forward-enabled").checked = network.storeForward.enabled;
  set("prop-const-store-forward-window", network.storeForward.windowS);
  set("prop-const-store-forward-step", network.storeForward.stepS);
  select("prop-const-store-forward-objective").value = network.storeForward.objective;
}

interface TreeRow {
  readonly label: string; readonly key: string; readonly type: string; readonly parentId: string;
  readonly branch: boolean; readonly isOpen: boolean; readonly active: boolean;
  readonly icon: string; readonly tint: string; readonly children: readonly TreeRow[];
}
/** What each row on the page shows. */
const shownRows = new WeakMap<Element, TreeRow>();
const sameRow = (a: TreeRow, b: TreeRow): boolean => a.key === b.key && a.type === b.type && a.parentId === b.parentId;

/** Rows share a dozen icons: each is parsed once and copied. */
const iconPieces = new Map<string, DocumentFragment>();
function iconPiece(markup: string): Node {
  let piece = iconPieces.get(markup);
  if (!piece) iconPieces.set(markup, piece = document.createRange().createContextualFragment(markup));
  return piece.cloneNode(true);
}

function newRow(row: TreeRow): HTMLElement {
  const wrapper = document.createElement("div"), item = document.createElement("div"), expander = document.createElement("span"), icon = document.createElement("span"), children = document.createElement("div");
  item.className = "tree-item";
  item.tabIndex = 0;
  item.dataset.id = item.dataset.key = row.key;
  item.dataset.type = row.type;
  // Constellations and satellites can be dragged onto Earth, the Moon or a constellation.
  if (row.type === "constellation" || row.type === "satellite") item.draggable = true;
  if (row.parentId) item.dataset.parentId = row.parentId;
  item.setAttribute("role", "treeitem");
  expander.className = "tree-expander";
  icon.className = "tree-icon";
  children.className = "tree-children";
  children.setAttribute("role", "group");
  item.append(expander, icon, document.createTextNode(""));
  wrapper.append(item, children);
  return wrapper;
}

/** Makes `parent` hold `rows`, keeping the rows it has and changing only what they show: a large tree is slow to build. */
function showRows(parent: Element, rows: readonly TreeRow[]): void {
  let node = parent.firstElementChild;
  // The rows there already come in the same order nearly always, so the ones between are gone.
  const wanted = new Set(rows.map(row => `${row.type} ${row.parentId} ${row.key}`));
  for (const row of rows) {
    let shown = node && shownRows.get(node);
    while (node && (!shown || (!sameRow(shown, row) && !wanted.has(`${shown.type} ${shown.parentId} ${shown.key}`)))) {
      const next: Element | null = node.nextElementSibling;
      node.remove();
      node = next;
      shown = node && shownRows.get(node);
    }
    if (!node || !shown || !sameRow(shown, row)) {
      const made = newRow(row);
      parent.insertBefore(made, node);
      showRow(made, row, undefined);
    } else {
      showRow(node, row, shown);
      node = node.nextElementSibling;
    }
  }
  while (node) { const next: Element | null = node.nextElementSibling; node.remove(); node = next; }
}
/** A list of thousands goes in blocks: the browser lays out only those in sight (classic.css). */
const BLOCK_ROWS = 100;
function showBlocks(parent: Element, rows: readonly TreeRow[]): void {
  if (parent.firstElementChild?.className !== "tree-block") parent.replaceChildren();
  const blocks = Math.ceil(rows.length / BLOCK_ROWS);
  while (parent.childElementCount > blocks) parent.lastElementChild!.remove();
  for (let k = 0; k < blocks; k += 1) {
    let block = parent.children[k] as HTMLElement | undefined;
    if (!block) { block = document.createElement("div"); block.className = "tree-block"; parent.append(block); }
    const slice = rows.slice(k * BLOCK_ROWS, (k + 1) * BLOCK_ROWS);
    block.style.setProperty("--rows", String(slice.length));
    showRows(block, slice);
  }
}
function showRow(wrapper: Element, row: TreeRow, before: TreeRow | undefined): void {
  const item = wrapper.firstElementChild as HTMLElement, children = wrapper.lastElementChild!, icon = item.children[1] as HTMLElement;
  if (row.active !== before?.active) { item.classList.toggle("selected", row.active); item.setAttribute("aria-selected", String(row.active)); }
  if (row.branch !== before?.branch || row.isOpen !== before.isOpen) {
    children.classList.toggle("expanded", row.isOpen);
    if (row.branch) item.setAttribute("aria-expanded", String(row.isOpen)); else item.removeAttribute("aria-expanded");
    item.firstElementChild!.textContent = !row.branch ? "" : row.isOpen ? "−" : "+";
  }
  if (row.icon !== before?.icon) icon.replaceChildren(iconPiece(row.icon));
  if (row.tint !== (before?.tint ?? "")) icon.style.color = row.tint;
  if (row.label !== before?.label) item.lastChild!.nodeValue = row.label;
  if (row.children.length > LARGE_CONSTELLATION_ROWS || children.firstElementChild?.className === "tree-block") showBlocks(children, row.children);
  else if (row.children.length > 0 || children.firstElementChild) showRows(children, row.children);
  shownRows.set(wrapper, row);
}

export function initClassicDesign(context: ClassicContext): void {
  if (context.signal.aborted) return;
  const events = { signal: context.signal };
  const tree = element("object-tree");
  const search = input("object-search");
  const searchStatus = element("search-status");
  const expanded = new Map<string, boolean>();
  let selected: TreeSelection = null;
  let selecting = false;
  let allSelected = false;
  let propertyKey = "";
  const attempt = (action: () => void): void => { try { action(); } catch (error) { context.report(errorText(error)); } };
  const bind = (name: string, action: () => void): void => {
    const node = element(name);
    node.dataset.parity = "ready";
    node.addEventListener("click", () => attempt(action), events);
  };
  const commit = (mission: Mission, message: string): void => {
    validateMission(mission);
    context.commitMission(mission, message);
  };
  const live = (action: () => void, fieldIds: readonly string[]): void => {
    for (const fieldId of fieldIds) {
      const node = document.getElementById(fieldId);
      if (node) node.addEventListener("change", () => attempt(action), events);
    }
  };
  const satellite = (): SatelliteAsset => {
    const satelliteId = selected?.type === "sensor" ? selected.parentId : selected?.type === "satellite" ? selected.id : null;
    const result = context.getMission().satellites.find(asset => asset.id === satelliteId);
    if (!result) throw new RangeError("Select a satellite first");
    return result;
  };
  const group = () => {
    const result = context.getMission().groups.find(asset => selected?.type === "constellation" && asset.id === selected.id);
    if (!result) throw new RangeError("Select a constellation first");
    return result;
  };
  // Moving between Earth and the Moon (src/core/scenario/central-body.ts): the same height and
  // shape of orbit around the new body, restarting now.
  const moveConstellationTo = (groupId: string, body: CentralBody): void => {
    const mission = context.getMission();
    const target = mission.groups.find(item => item.id === groupId)!;
    if (groupBody(target) === body) return;
    commit(moveConstellationToBody(mission, groupId, body, context.getTimeUnixS()), `${target.name} now orbits ${BODY_NAME[body]} at the same altitudes${body === "moon" ? " (numerical propagator with Moon gravity)" : " (J2 propagator)"}`);
    expanded.set(body === "moon" ? "moon" : "root-const", true);
  };
  const moveSatelliteTo = (satelliteId: string, target: { readonly groupId: string } | { readonly body: CentralBody }): void => {
    const mission = context.getMission();
    const asset = mission.satellites.find(item => item.id === satelliteId)!;
    const updated = moveSatellite(mission, satelliteId, target, context.getTimeUnixS());
    const moved = updated.satellites.find(item => item.id === satelliteId)!;
    const body = satelliteBody(moved);
    const into = moved.groupId ? mission.groups.find(item => item.id === moved.groupId)!.name : null;
    const left = asset.groupId && asset.groupId !== moved.groupId ? mission.groups.find(item => item.id === asset.groupId)?.name : undefined;
    const where = body !== satelliteBody(asset) ? ` now orbits ${BODY_NAME[body]} at the same altitude${body === "moon" ? " (numerical propagator with Moon gravity)" : ""}` : "";
    commit(updated, `${asset.name}${into ? ` moved to ${into}` : left ? ` left ${left}` : ""}${where}${where && left && !into ? `; ${left} orbits ${BODY_NAME[satelliteBody(asset)]}` : ""}`);
    expanded.set(moved.groupId ?? (body === "moon" ? "moon" : "root-ungrouped"), true);
  };
  const replaceSatellite = (asset: SatelliteAsset, message: string): void => {
    const before = context.getMission().satellites.find(item => item.id === asset.id);
    if (!before) throw new RangeError("Select a satellite first");
    const { update, fields } = changeTo(before, asset);
    context.edits.edit(asset.id, update, message, fields);
  };
  const mover = (): MoverAsset => {
    const result = (context.getMission().movers ?? []).find(asset => selected?.type === "mover" && asset.id === selected.id);
    if (!result) throw new RangeError("Select a mover first");
    return result;
  };
  const replaceMover = (asset: MoverAsset, message: string): void => {
    const mission = context.getMission();
    commit({ ...mission, movers: (mission.movers ?? []).map(item => item.id === asset.id ? asset : item) }, message);
  };
  function choose(value: TreeSelection): void {
    selecting = true;
    try {
      allSelected = false;
      selected = value;
      if (value?.type === "satellite" || value?.type === "sensor") {
        const satelliteId = value.type === "sensor" ? value.parentId! : value.id;
        context.selectAsset("satellite", satelliteId);
        context.selectSensor(value.type === "sensor" ? value.id : null);
        context.focusAsset("satellite", satelliteId);
      } else if (value?.type === "target") { context.selectAsset("station", value.id); context.focusAsset("station", value.id); }
      else if (value?.type === "mover") { context.selectAsset("mover", value.id); context.focusAsset("mover", value.id); }
      else if (value?.type === "constellation") context.focusAsset("constellation", value.id);
    } finally { selecting = false; }
    propertyKey = "";
    render();
    context.showTab("properties");
  }
  /** The object selected, whatever its kind. */
  function selectedAsset(): { readonly id: string; readonly name: string } | undefined {
    const mission = context.getMission();
    const find = <T extends { readonly id: string }>(items: readonly T[] | undefined): T | undefined => items?.find(item => item.id === selected?.id);
    return selected?.type === "constellation" ? find(mission.groups) : selected?.type === "target" ? find(mission.stations) : selected?.type === "mover" ? find(mission.movers)
      : selected?.type === "sensor" ? find(mission.satellites.find(item => item.id === selected?.parentId)?.sensors) : find(mission.satellites);
  }
  const nameField = input("prop-name");
  function editName(): void {
    if (document.body.classList.contains("focus-mode")) context.runAction("view-focus");
    context.showTab("properties");
    nameField.focus();
    nameField.select();
  }
  /** Shows something just added, ready to be named. */
  function chooseAdded(value: NonNullable<TreeSelection>): void { choose(value); editName(); }
  const applyName = (): void => {
    const asset = selectedAsset();
    if (!asset) return;
    const name = nameField.value.trim();
    // Every object has a name: clearing the field puts the old one back.
    if (!name || name === asset.name) { nameField.value = asset.name; return; }
    const renamed = <T extends { readonly id: string }>(item: T): T => item.id === asset.id ? { ...item, name } : item;
    const mission = context.getMission();
    commit({ ...mission, groups: mission.groups.map(renamed), stations: mission.stations.map(renamed), movers: (mission.movers ?? []).map(renamed),
      satellites: mission.satellites.map(item => item.id === asset.id ? renamed(item) : item.sensors.some(payload => payload.id === asset.id) ? { ...item, sensors: item.sensors.map(renamed) } : item) }, `Renamed to ${name}`);
  };
  nameField.addEventListener("change", () => attempt(applyName), events);
  nameField.addEventListener("keydown", event => {
    if (event.key !== "Enter" && event.key !== "Escape") return;
    event.preventDefault();
    event.stopPropagation();
    if (event.key === "Escape") nameField.value = selectedAsset()?.name ?? "";
    nameField.blur();
  }, events);
  function syncSelection(): void {
    const current = context.getSelection();
    if (current.kind === "station" && current.stationId) selected = { type: "target", id: current.stationId };
    else if (current.kind === "mover" && current.moverId) selected = { type: "mover", id: current.moverId };
    else if (current.satelliteId) selected = current.sensorId
      ? { type: "sensor", id: current.sensorId, parentId: current.satelliteId }
      : { type: "satellite", id: current.satelliteId };
    else selected = null;
    allSelected = false;
  }
  function revealSelection(): void {
    if (!selected) return;
    const mission = context.getMission();
    const { id, type, parentId } = selected;
    search.value = "";
    if (type === "target" || type === "mover") expanded.set(type === "target" ? "root-targets" : "root-movers", true);
    if (type === "satellite" || type === "sensor") {
      const asset = mission.satellites.find(item => item.id === (parentId ?? id));
      if (!asset) return;
      if (type === "sensor") expanded.set(asset.id, true);
      expanded.set(satelliteBody(asset) === "moon" ? "moon" : "root-const", true);
      const group = asset.groupId ?? "root-ungrouped";
      // Don't expand thousands of DOM rows just to reveal a picked satellite.
      if (asset.groupId && !expanded.get(group) && mission.satellites.filter(item => item.groupId === group).length > LARGE_CONSTELLATION_ROWS) search.value = id;
      else expanded.set(group, true);
    }
  }
  function renderTree(): void {
    const mission = context.getMission();
    const rows: TreeRow[] = [];
    const query = search.value.trim().toLowerCase();
    searchStatus.hidden = !query;
    function row(parent: TreeRow[], label: string, key: string, value: TreeSelection, branch = false, open = true, symbol?: string, tint?: string): TreeRow[] {
      const isOpen = branch && (expanded.get(key) ?? open), children: TreeRow[] = [];
      const active = allSelected ? value !== null : value !== null && selected?.type === value.type && selected.id === value.id;
      const icon = symbol ?? (value ? (value.type === "mover" ? moverIcon(undefined) : TREE_ICONS[value.type]) : key === "earth" ? TREE_ICONS.earth
        : key === "moon" ? TREE_ICONS.moon : isOpen ? TREE_ICONS.folderOpen : TREE_ICONS.folder);
      parent.push({ label, key, type: value?.type ?? "root", parentId: value?.parentId ?? "", branch, isOpen, active, icon, tint: tint ?? "", children });
      return children;
    }
    if (query) {
      // Search the mission, not just the expanded DOM. Cap the result list for large catalogs.
      let count = 0;
      const match = (asset: { name: string; id: string }, type: NonNullable<TreeSelection>["type"], parent?: SatelliteAsset): void => {
        if (!asset.name.toLowerCase().includes(query) && !asset.id.toLowerCase().includes(query)) return;
        if (++count > 100) return;
        const label = parent ? `${parent.name} / ${asset.name}` : asset.name;
        row(rows, label, asset.id, { type, id: asset.id, ...(parent ? { parentId: parent.id } : {}) });
      };
      for (const group of mission.groups) match(group, "constellation");
      for (const asset of mission.satellites) {
        match(asset, "satellite");
        for (const sensor of asset.sensors) match(sensor, "sensor", asset);
      }
      for (const station of mission.stations) match(station, "target");
      for (const mover of mission.movers ?? []) match(mover, "mover");
      searchStatus.textContent = count > 100 ? `First 100 of ${count}` : count ? `${count} found` : "No matches";
      showRows(tree, rows);
      return;
    }
    function satelliteRow(parent: TreeRow[], asset: SatelliteAsset): void {
      const children = row(parent, asset.name, asset.id, { type: "satellite", id: asset.id }, asset.sensors.length > 0, false);
      for (const payload of asset.sensors) row(children, payload.name, payload.id, { type: "sensor", id: payload.id, parentId: asset.id });
    }
    row(rows, "Earth", "earth", null);
    function constellationRow(parent: TreeRow[], asset: ConstellationGroup): void {
      const members = mission.satellites.filter(item => item.groupId === asset.id);
      const points = asset.megaconstellation;
      const label = points ? `${asset.name} (${megaconstellationCount(points).toLocaleString("en-US")} points)` : asset.name;
      // A large catalog import starts collapsed, and a collapsed constellation builds no member
      // rows (expanding re-renders the tree): 10,000 rows took most of a second to build.
      const open = expanded.get(asset.id) ?? members.length <= LARGE_CONSTELLATION_ROWS;
      const children = row(parent, label, asset.id, { type: "constellation", id: asset.id }, members.length > 0, open, undefined, asset.color);
      if (open) for (const member of members) satelliteRow(children, member);
    }
    // The Moon is a central body too: lunar constellations and lone lunar satellites hang under it.
    const lunarGroups = mission.groups.filter(asset => groupBody(asset) === "moon");
    const lunarGroupIds = new Set(lunarGroups.map(asset => asset.id));
    const lunar = mission.satellites.filter(asset => asset.groupId === null && satelliteBody(asset) === "moon");
    const orbiting = lunar.length + mission.satellites.filter(asset => asset.groupId !== null && lunarGroupIds.has(asset.groupId)).length;
    const moon = row(rows, orbiting ? `Moon (${orbiting} orbiting)` : "Moon", "moon", null, lunarGroups.length + lunar.length > 0);
    for (const asset of lunarGroups) constellationRow(moon, asset);
    for (const member of lunar) satelliteRow(moon, member);
    const constellations = row(rows, "Constellations", "root-const", null, true);
    for (const asset of mission.groups) if (!lunarGroupIds.has(asset.id)) constellationRow(constellations, asset);
    const ungrouped = mission.satellites.filter(asset => asset.groupId === null && satelliteBody(asset) !== "moon");
    if (ungrouped.length) {
      const children = row(constellations, "Ungrouped Satellites", "root-ungrouped", null, true);
      for (const member of ungrouped) satelliteRow(children, member);
    }
    const targets = row(rows, "Ground Targets", "root-targets", null, true);
    for (const asset of mission.stations) row(targets, asset.name, asset.id, { type: "target", id: asset.id });
    const movers = row(rows, "Movers", "root-movers", null, true);
    for (const asset of mission.movers ?? []) row(movers, asset.name, asset.id, { type: "mover", id: asset.id }, false, true, moverIcon(asset.type));
    showRows(tree, rows);
  }
  /** What the camera's fields come to, from the satellite's own height. */
  function sensorDerived(): void {
    const payload = readPayload();
    if (!payload || payload.type === "sar") return;
    const type = payload.type, usual = USUAL_CAMERAS[type], note = element("sensor-camera-derived"), um = BAND_CENTRE_UM[type];
    for (const [id, value] of [["aperture", usual.apertureDiameterM], ["focal", usual.focalLengthM], ["pitch", usual.pixelPitchM * 1e6]] as const) input(`prop-sensor-${id}`).placeholder = String(Number(value.toPrecision(6)));
    if (type !== "visible") input("prop-sensor-netd").placeholder = String(DEFAULT_THERMAL_SENSORS[type].netdK * 1000);
    try {
      const camera = cameraOf({ ...payload, type }), { orbit, centralBody } = satellite(), heightM = orbit.semiMajorAxisM - WGS84_SEMI_MAJOR_AXIS_M;
      const seen = centralBody !== "moon" && heightM > 0 ? cameraQuality({ ifovRad: ifovOf(camera), apertureDiameterM: camera.apertureDiameterM }, heightM, um) : null;
      note.textContent = `${cameraLine(camera, um)}${seen ? `\nStraight down from ${Math.round(heightM / 1000)} km: GSD ${Number(seen.gsdM.toPrecision(3))} m, diffraction limit ${Number(seen.diffractionM.toPrecision(3))} m, MTF at Nyquist ${seen.mtfNyquist.toFixed(2)}` : ""}`;
    } catch { note.textContent = ""; }
  }
  function sensorFields(): void {
    visible("sensor-rect-group", select("prop-sensor-shape").value === "rect");
    visible("sensor-axe-group", select("prop-sensor-shape").value === "axeBlade");
    const type = select("prop-sensor-type").value;
    visible("sensor-camera-group", type !== "" && type !== "sar");
    visible("sensor-netd-group", type === "lwir" || type === "mwir");
    sensorDerived();
    const anglesMode = select("prop-sensor-pointing").value;
    visible("sensor-custom-angles", anglesMode === "custom" || anglesMode === "limb");
    const elevationLabel = element("prop-sensor-el-label");
    elevationLabel.textContent = anglesMode === "limb" ? "Above limb (deg):" : "Elevation (deg):";
    elevationLabel.title = anglesMode === "limb" ? "Above the Earth's limb; negative dips below it" : "Above the local horizontal; −90 is nadir";
    visible("sensor-sweep-control", ["circularSweep", "radar"].includes(select("prop-sensor-pointing").value));
    visible("sensor-raster-control", ["rasterSpace", "rasterGround", "raster"].includes(select("prop-sensor-pointing").value));
    visible("const-sensor-rect-group", select("prop-const-sensor-shape").value === "rect");
  }
  function renderProperties(): void {
    const mission = context.getMission();
    const value = selectedAsset();
    if (!value && selected) selected = null;
    const count = selected?.type === "constellation" ? mission.satellites.filter(asset => asset.groupId === selected?.id).length : 0;
    const key = JSON.stringify([selected, value, count, allSelected]);
    if (key === propertyKey) return;
    propertyKey = key;
    clearOrbitFeedback();
    for (const type of ["none", "satellite", "target", "sensor", "constellation", "mover"]) visible(`props-${type}`, !allSelected && (value ? type === selected?.type : type === "none"));
    visible("network-constellation-panel", !allSelected && selected?.type === "constellation");
    element("prop-common-header").style.display = value && !allSelected ? "grid" : "none";
    text("prop-id-display", value?.id ?? "");
    text("props-none-text", allSelected ? "Everything selected" : "Nothing selected");
    if (allSelected) visible("props-none", true);
    nameField.value = value?.name ?? "";
    if (!value || allSelected) return;
    if (selected?.type === "satellite") {
      const asset = satellite();
      const orbit = asset.orbit;
      set("prop-sma", orbit.semiMajorAxisM / 1000);
      set("prop-ecc", orbit.eccentricity);
      for (const [field, angle] of [["inc", orbit.inclinationRad], ["raan", orbit.raanRad], ["argp", orbit.argumentOfPeriapsisRad], ["ma", orbit.meanAnomalyRad]] as const) set(`prop-${field}`, angle / DEG_TO_RAD);
      set("prop-epoch", utc(orbit.epochUnixS).slice(0, 23));
      input("prop-epoch").title = "UTC epoch (not browser local time)";
      select("prop-propagator").value = asset.propagator ?? "j2";
      select("prop-central-body").value = asset.centralBody ?? "earth";
      showForceModel(asset.forceModel ?? DEFAULT_NUMERICAL_FORCE_MODEL, asset.propagator === "numerical");
      // A table-driven satellite's elements are a stand-in: show them, but not as editable.
      const ephemeris = asset.ephemeris;
      const note = element("prop-ephemeris-note");
      note.hidden = !ephemeris;
      element("prop-orbit-fieldset").toggleAttribute("disabled", Boolean(ephemeris));
      for (const id of ["prop-propagator", "prop-central-body"]) select(id).disabled = Boolean(ephemeris);
      if (ephemeris) {
        const span = ephemerisSpan(ephemeris);
        note.textContent = `Ephemeris table: ${ephemeris.points.length} rows, ${ephemeris.frame ?? "ECI"} frame, ${utc(span.startUnixS).slice(0, 19)} to ${utc(span.endUnixS).slice(0, 19)} UTC. Elements below are from its first row; edit the table in the scenario file.`;
      }
    } else if (selected?.type === "target") {
      const asset = mission.stations.find(asset => asset.id === selected?.id)!;
      select("prop-target-body").value = asset.body === "moon" ? "moon" : "earth";
      set("prop-lat", asset.position.latitudeRad / DEG_TO_RAD);
      set("prop-lon", asset.position.longitudeRad / DEG_TO_RAD);
    } else if (selected?.type === "sensor") {
      const payload = satellite().sensors.find(asset => asset.id === selected?.id)!;
      const instrument = payload.payload, scaled = (value: number | undefined, by: number) => value === undefined ? "" : Number((value * by).toPrecision(9));
      select("prop-sensor-type").value = instrument?.type ?? "";
      // A pixel angle is shown as the focal length that gives it.
      const design = instrument && instrument.type !== "sar" && instrument.ifovRad !== undefined ? cameraOf({ ...instrument, type: instrument.type }) : instrument;
      set("prop-sensor-focal", scaled(design?.focalLengthM, 1));
      set("prop-sensor-pitch", scaled(design?.pixelPitchM, 1e6));
      set("prop-sensor-aperture", scaled(instrument?.apertureDiameterM, 1));
      set("prop-sensor-netd", scaled(instrument?.netdK, 1000));
      select("prop-sensor-shape").value = payload.geometry.shape === "rectangular" ? "rect" : payload.geometry.shape;
      set("prop-sensor-halfangle", (payload.geometry.shape === "rectangular" ? payload.geometry.alongTrackHalfAngleRad : payload.geometry.halfAngleRad) / DEG_TO_RAD);
      set("prop-sensor-crossangle", (payload.geometry.shape === "rectangular" ? payload.geometry.crossTrackHalfAngleRad : payload.geometry.halfAngleRad) / DEG_TO_RAD);
      set("prop-sensor-blade", (payload.geometry.shape === "axeBlade" ? payload.geometry.bladeAngleRad : 120 * DEG_TO_RAD) / DEG_TO_RAD);
      set("prop-sensor-cutout", (payload.geometry.shape === "axeBlade" ? payload.geometry.cutoutHalfAngleRad * 2 : 40 * DEG_TO_RAD) / DEG_TO_RAD);
      select("prop-sensor-pointing").value = payload.pointing.mode === "track" ? "target" : payload.pointing.mode;
      set("prop-sensor-az", payload.pointing.mode === "custom" || payload.pointing.mode === "limb" ? payload.pointing.azimuthRad / DEG_TO_RAD : 0);
      set("prop-sensor-el", payload.pointing.mode === "custom" ? payload.pointing.offNadirRad / DEG_TO_RAD - 90 : payload.pointing.mode === "limb" ? payload.pointing.aboveLimbRad / DEG_TO_RAD : -90);
      const aim = payload.pointing;
      set("prop-sensor-sweeprate", aim.mode === "circularSweep" || aim.mode === "radar" ? aim.rateRadS : 0.02);
      set("prop-sensor-sweepradius", (aim.mode === "circularSweep" ? aim.radiusRad : 5 * DEG_TO_RAD) / DEG_TO_RAD);
      select("prop-sensor-sweepdirection").value = aim.mode === "circularSweep" || aim.mode === "radar" ? aim.direction : "cw";
      set("prop-sensor-sweepphase", (aim.mode === "circularSweep" || aim.mode === "radar" ? aim.phaseRad : 0) / DEG_TO_RAD);
      set("prop-sensor-raster-az-step", ((aim.mode === "rasterSpace" || aim.mode === "rasterGround") ? aim.azimuthStepRad : 2 * DEG_TO_RAD) / DEG_TO_RAD);
      set("prop-sensor-raster-el-step", ((aim.mode === "rasterSpace" || aim.mode === "rasterGround") ? aim.elevationStepRad : 1 * DEG_TO_RAD) / DEG_TO_RAD);
      set("prop-sensor-raster-az-count", (aim.mode === "rasterSpace" || aim.mode === "rasterGround") ? aim.azimuthCount : 5);
      set("prop-sensor-raster-el-count", (aim.mode === "rasterSpace" || aim.mode === "rasterGround") ? aim.elevationCount : 3);
      set("prop-sensor-raster-dwell", (aim.mode === "rasterSpace" || aim.mode === "rasterGround") ? aim.dwellS : 0.8);
      const constraints = payload.constraints;
      set("prop-sensor-minrange", (constraints?.minimumRangeM ?? 0) / 1000);
      set("prop-sensor-minelev", (constraints?.minimumElevationRad ?? 0) / DEG_TO_RAD);
      set("prop-sensor-maxrange", (constraints?.maximumRangeM ?? 0) / 1000);
      set("prop-sensor-inner-cutout", (constraints?.innerCutoutHalfAngleRad ?? 0) / DEG_TO_RAD);
      populateSensorAdvanced(payload.advanced ?? createDefaultSensorAdvanced());
      populateExtendedConstraints(constraints);
      input("prop-sensor-adv-rf-gp-file").value = "";
      text("prop-sensor-adv-rf-gp-status", payload.advanced?.rf.gainPattern ? `Loaded ${payload.advanced.rf.gainPattern.rowCount} rows` : "Constant gain");
      updateLegends();
      sensorFields();
      element("sensor-slew-control").style.display = "block";
      const slewCount = payload.slew?.length ?? 0;
      text("prop-sensor-slew-summary", slewCount ? `${slewCount} step${slewCount > 1 ? "s" : ""}` : "No sequence");
    } else if (selected?.type === "mover") {
      const asset = (mission.movers ?? []).find(asset => asset.id === selected?.id)!;
      select("prop-mover-type").value = asset.type;
      input("prop-mover-loop").checked = asset.loop;
      select("prop-mover-body").value = asset.body === "moon" ? "moon" : "earth";
      renderWaypoints(asset);
    } else if (selected?.type === "constellation") {
      const asset = group();
      set("prop-const-sat-color", asset.color);
      set("prop-const-sensor-color", asset.sensorColor ?? asset.color);
      set("prop-const-trail-color", asset.trailColor ?? asset.color);
      const points = asset.megaconstellation;
      select("prop-const-body").value = groupBody(asset);
      text("prop-const-satcount", points ? `${megaconstellationCount(points).toLocaleString("en-US")} as points` : String(count));
      // The generator shows what a points constellation is made of, so editing starts from it.
      if (points) {
        set("walker-t", megaconstellationCount(points));
        set("walker-p", points.planes);
        set("walker-f", points.phasing ?? 0);
        set("walker-alt", points.altitudeM / 1000);
        set("walker-inc", points.inclinationRad / DEG_TO_RAD);
      }
      updateWalkerHint();
      const note = element("prop-const-points-note");
      note.hidden = !points;
      note.textContent = points ? "Points only: no sensors, links or analyses. Generate 10,000 or fewer for full satellites." : "";
      input("prop-const-bus-model").checked = asset.busModel === true;
      populateConstellationNetwork(asset.network ?? createDefaultConstellationNetwork());
      renderInterLinks(asset);
    }
  }
  const WAYPOINT_FIELDS = [
    { key: "timeS", label: "time (s)", unit: 1 }, { key: "latitudeRad", label: "latitude (deg)", unit: DEG_TO_RAD, limit: 90 },
    { key: "longitudeRad", label: "longitude (deg)", unit: DEG_TO_RAD }, { key: "heightM", label: "altitude (km)", unit: 1000 },
  ] as const;
  const commitWaypoints = (waypoints: readonly MoverWaypoint[], message: string): void => {
    const asset = mover();
    replaceMover({ ...asset, waypoints: [...waypoints].sort((a, b) => a.timeS - b.timeS) }, `${asset.name}: ${message}`);
  };
  function renderWaypoints(asset: MoverAsset): void {
    const body = element<HTMLTableSectionElement>("prop-mover-waypoints");
    // Rows are reused when only values changed, so tabbing from cell to cell keeps its place.
    if (body.rows.length !== asset.waypoints.length) body.replaceChildren(...asset.waypoints.map((_, index) => {
      const row = document.createElement("tr");
      for (const field of WAYPOINT_FIELDS) {
        const cell = document.createElement("input");
        cell.type = "number";
        cell.step = "any";
        cell.setAttribute("aria-label", `Waypoint ${index + 1} ${field.label}`);
        cell.addEventListener("change", () => attempt(() => {
          let value = cell.valueAsNumber;
          if (!Number.isFinite(value)) throw new RangeError(`Waypoint ${index + 1}: enter a ${field.label}`);
          if ("limit" in field) value = Math.max(-field.limit, Math.min(field.limit, value));
          commitWaypoints(mover().waypoints.map((item, at) => at === index ? { ...item, [field.key]: (field.key === "longitudeRad" ? wrapLongitudeDeg(value) : value) * field.unit } : item), "waypoint updated");
        }), events);
        row.insertCell().append(cell);
      }
      const remove = document.createElement("button");
      remove.type = "button";
      remove.className = "btn";
      remove.textContent = "×";
      remove.title = "Delete waypoint";
      remove.setAttribute("aria-label", `Delete waypoint ${index + 1}`);
      remove.addEventListener("click", () => attempt(() => commitWaypoints(mover().waypoints.filter((_, at) => at !== index), "waypoint deleted")), events);
      row.insertCell().append(remove);
      return row;
    }));
    asset.waypoints.forEach((waypoint, index) => {
      const cells = body.rows[index]!.querySelectorAll("input");
      WAYPOINT_FIELDS.forEach((field, column) => { cells[column]!.value = String(+(waypoint[field.key] / field.unit).toFixed(6)); });
      body.rows[index]!.querySelector("button")!.disabled = asset.waypoints.length === 1;
    });
  }
  function renderInterLinks(asset: ConstellationGroup): void {
    const mission = context.getMission();
    const others = mission.groups.filter(item => item.id !== asset.id);
    options("prop-const-target-constellation", others);
    const links = asset.network?.interConstellationLinks ?? [];
    const list = element("inter-link-list");
    list.replaceChildren(...links.map((link, index) => {
      const target = mission.groups.find(item => item.id === link.targetGroupId);
      const row = document.createElement("div");
      row.style.cssText = "display:flex;justify-content:space-between;align-items:center;padding:2px 4px;border-bottom:1px solid #ddd;";
      const label = document.createElement("span");
      label.textContent = `${target?.name ?? link.targetGroupId} — ${link.maxLinks} links, ${link.capacityGbps} Gbps, ${link.maximumRangeM / 1000} km`;
      const remove = document.createElement("button");
      remove.type = "button";
      remove.className = "btn";
      remove.textContent = "×";
      remove.style.cssText = "padding:0 6px;color:#a00000;font-weight:bold;";
      remove.addEventListener("click", () => attempt(() => {
        const current = group();
        const network = current.network ?? createDefaultConstellationNetwork();
        const updated = { ...current, network: { ...network, interConstellationLinks: network.interConstellationLinks.filter((_, i) => i !== index) } };
        commit({ ...context.getMission(), groups: context.getMission().groups.map(item => item.id === current.id ? updated : item) }, "Link removed");
      }), events);
      row.append(label, remove);
      return row;
    }));
    if (links.length === 0) list.innerHTML = '<div style="color:#808080;text-align:center;padding:6px;">None</div>';
  }
  function updateWalkerHint(): void {
    const current = selected?.type === "constellation" ? context.getMission().groups.find(item => item.id === selected?.id) : undefined;
    const hint = walkerHint(Number(input("walker-t").value), current ? groupBody(current) : "earth");
    const node = element("walker-limit-hint");
    node.textContent = hint;
    node.hidden = hint === "";
  }
  function render(): void { renderProperties(); renderTree(); }
  function treeClick(event: MouseEvent): void {
    if (!(event.target instanceof Element)) return;
    const item = event.target.closest<HTMLElement>(".tree-item");
    if (!item) return;
    if (event.target.closest(".tree-expander") && item.hasAttribute("aria-expanded")) {
      expanded.set(item.dataset.key!, item.getAttribute("aria-expanded") !== "true");
      renderTree();
      return;
    }
    const type = item.dataset.type;
    if (type === "satellite" || type === "target" || type === "sensor" || type === "constellation" || type === "mover") choose({ type, id: item.dataset.id!, ...(item.dataset.parentId ? { parentId: item.dataset.parentId } : {}) });
    else if (item.dataset.key === "earth") {
      choose(null);
      document.querySelector<HTMLElement>('[data-action="view-reset"]')?.click();
    } else if (item.dataset.key === "moon") {
      choose(null);
      context.focusAsset("moon", null);
    }
  }
  tree.setAttribute("role", "tree");
  search.addEventListener("input", () => { renderTree(); tree.scrollTop = 0; }, events);
  search.addEventListener("keydown", event => {
    if (event.key === "Escape" && search.value) {
      event.preventDefault();
      event.stopPropagation();
      search.value = "";
      renderTree();
    } else if (event.key === "Enter" && search.value.trim()) {
      event.preventDefault();
      tree.querySelector<HTMLElement>(".tree-item")?.click();
    }
  }, events);
  tree.addEventListener("click", treeClick, events);
  // Drag and drop between bodies: a constellation onto Earth (or Constellations) or the Moon
  // moves it and its members there; a satellite onto a constellation joins it, and onto a body
  // or Ungrouped Satellites leaves its constellation to orbit that body on its own.
  let dragging: { readonly type: "constellation" | "satellite"; readonly id: string } | null = null;
  const clearDropTargets = (): void => { for (const node of tree.querySelectorAll(".drop-target")) node.classList.remove("drop-target"); };
  const dropAction = (event: DragEvent): { readonly item: HTMLElement; readonly apply: () => void } | null => {
    const item = event.target instanceof Element ? event.target.closest<HTMLElement>(".tree-item") : null;
    if (!item || !dragging) return null;
    const { type, id: draggedId } = dragging;
    const mission = context.getMission();
    const key = item.dataset.key;
    const body: CentralBody | null = key === "earth" || key === "root-const" || key === "root-ungrouped" ? "earth" : key === "moon" ? "moon" : null;
    if (type === "constellation") {
      const asset = mission.groups.find(group => group.id === draggedId);
      if (!asset || body === null || key === "root-ungrouped" || groupBody(asset) === body) return null;
      return { item, apply: () => moveConstellationTo(draggedId, body) };
    }
    const asset = mission.satellites.find(satellite => satellite.id === draggedId);
    if (!asset) return null;
    if (item.dataset.type === "constellation") {
      const groupId = item.dataset.id!;
      return groupId === asset.groupId ? null : { item, apply: () => moveSatelliteTo(draggedId, { groupId }) };
    }
    if (body === null || (asset.groupId === null && satelliteBody(asset) === body)) return null;
    return { item, apply: () => moveSatelliteTo(draggedId, { body }) };
  };
  tree.addEventListener("dragstart", event => {
    const item = event.target instanceof Element ? event.target.closest<HTMLElement>(".tree-item") : null;
    const type = item?.dataset.type;
    if (!item?.draggable || (type !== "constellation" && type !== "satellite")) return;
    dragging = { type, id: item.dataset.id! };
    event.dataTransfer?.setData("text/plain", item.dataset.id!);
    if (event.dataTransfer) event.dataTransfer.effectAllowed = "move";
  }, events);
  tree.addEventListener("dragover", event => {
    const action = dropAction(event);
    clearDropTargets();
    if (!action) return;
    event.preventDefault();
    if (event.dataTransfer) event.dataTransfer.dropEffect = "move";
    action.item.classList.add("drop-target");
  }, events);
  tree.addEventListener("drop", event => {
    const action = dropAction(event);
    clearDropTargets();
    dragging = null;
    if (!action) return;
    event.preventDefault();
    attempt(action.apply);
  }, events);
  tree.addEventListener("dragend", () => { dragging = null; clearDropTargets(); }, events);
  tree.addEventListener("keydown", event => {
    if (!(event.target instanceof HTMLElement) || !event.target.matches(".tree-item")) return;
    const item = event.target;
    if (event.key === "Enter" || event.key === " ") { event.preventDefault(); item.click(); }
    if ((event.key === "ArrowLeft" || event.key === "ArrowRight") && item.hasAttribute("aria-expanded")) {
      event.preventDefault();
      expanded.set(item.dataset.key!, event.key === "ArrowRight");
      renderTree();
      Array.from(tree.querySelectorAll<HTMLElement>(".tree-item")).find(node => node.dataset.key === item.dataset.key)?.focus();
    }
  }, events);
  for (const name of ["prop-sensor-shape", "prop-sensor-pointing", "prop-const-sensor-shape"]) element(name).addEventListener("change", sensorFields, events);
  // Entering off-limb pointing from a nadir-style elevation starts 5° above the limb.
  // (Registered before the live apply below, so the new value is what gets applied.)
  let previousPointingMode = select("prop-sensor-pointing").value;
  select("prop-sensor-pointing").addEventListener("focus", () => { previousPointingMode = select("prop-sensor-pointing").value; }, events);
  select("prop-sensor-pointing").addEventListener("change", () => {
    const mode = select("prop-sensor-pointing").value;
    if (mode === "limb" && previousPointingMode !== "limb") set("prop-sensor-el", 5);
    else if (mode === "custom" && previousPointingMode === "limb") set("prop-sensor-el", -90);
    previousPointingMode = mode;
  }, events);
  input("prop-sensor-el").title = "−90° is nadir, +90° is zenith";
  input("prop-sensor-az").title = "From along-track toward cross-track";
  input("prop-sensor-minrange").title = "Slant range; 0 is off";
  input("prop-sensor-maxrange").title = "Slant range; 0 is off";
  input("prop-sensor-minelev").title = "Satellite elevation above the target's horizon; 0 is off";
  input("prop-sensor-inner-cutout").title = "Half-angle left out around the boresight (SAR near range); 0 is off";

  const orbitFields = [...document.querySelectorAll<HTMLInputElement>(".orbit-pairs input, #prop-epoch")];
  for (const field of orbitFields) {
    const title = field.labels?.[0]?.title;
    if (title) field.title = title;
    field.setAttribute("aria-describedby", "orbit-feedback");
    field.addEventListener("input", checkOrbit, events);
  }
  function clearOrbitFeedback(): void {
    element("orbit-feedback").hidden = true;
    for (const field of orbitFields) field.removeAttribute("aria-invalid");
  }
  function checkOrbit(): string | null {
    clearOrbitFeedback();
    const issue = (message: string, ...fields: HTMLInputElement[]): string => {
      for (const field of fields) field.setAttribute("aria-invalid", "true");
      text("orbit-feedback", message);
      element("orbit-feedback").hidden = false;
      return message;
    };
    for (const field of orbitFields) {
      if (!Number.isFinite(field.valueAsNumber)) return issue(`Enter a value for ${field.labels?.[0]?.textContent?.replace(/:$/, "")}.`, field);
    }
    const a = input("prop-sma");
    const e = input("prop-ecc");
    const i = input("prop-inc");
    if (a.valueAsNumber <= 0) return issue("Enter a positive semi-major axis in km.", a);
    if (e.valueAsNumber < 0 || e.valueAsNumber >= 1) return issue("Use an eccentricity from 0 up to, but not including, 1.", e);
    if (i.valueAsNumber < 0 || i.valueAsNumber > 180) return issue("Inclination must be between 0 and 180 degrees.", i);
    const lunar = select("prop-central-body").value === "moon";
    const radiusKm = (lunar ? MOON_RADIUS_M : WGS84_SEMI_MAJOR_AXIS_M) / 1000;
    const minSma = radiusKm / (1 - e.valueAsNumber);
    if (a.valueAsNumber <= minSma) {
      return issue(`Orbit periapsis intersects ${lunar ? "the Moon" : "Earth"}. Raise the semi-major axis to at least ${Math.floor(minSma) + 1} km or reduce eccentricity.`, a, e);
    }
    return null;
  }
  const applySatellite = (): void => {
    if (selected?.type !== "satellite") throw new RangeError("Select a satellite first");
    if (satellite().ephemeris) throw new RangeError("Set by its ephemeris table; edit the scenario file");
    const centralBody = select("prop-central-body").value as CentralBody;
    if (centralBody !== satelliteBody(satellite())) {
      // Same height and shape of orbit around the new body. A constellation orbits one body, so
      // the satellite leaves one that orbits the other.
      moveSatelliteTo(satellite().id, { body: centralBody });
      return;
    }
    const problem = checkOrbit();
    if (problem) throw new RangeError(problem);
    const { tle: _tle, ...asset } = satellite();
    if (centralBody === "moon") {
      select("prop-propagator").value = "numerical";
      input("prop-fm-moon").checked = true;
    }
    const propagator = select("prop-propagator").value as OrbitPropagator;
    const forceModel = propagator === "numerical" ? readForceModel() : asset.forceModel;
    visible("prop-force-model", propagator === "numerical");
    replaceSatellite({ ...asset, propagator, ...(forceModel ? { forceModel } : {}), orbit: { semiMajorAxisM: readNumber("prop-sma") * 1000, eccentricity: readNumber("prop-ecc"), inclinationRad: readNumber("prop-inc") * DEG_TO_RAD, raanRad: readNumber("prop-raan") * DEG_TO_RAD, argumentOfPeriapsisRad: readNumber("prop-argp") * DEG_TO_RAD, meanAnomalyRad: readNumber("prop-ma") * DEG_TO_RAD, epochUnixS: readUtc("prop-epoch") } }, "Orbit updated");
  };
  // Earth-centred elements of a point at rest in the Earth–Moon rotating frame. The
  // numerical propagator then flies it with the full Earth, Moon and Sun forces.
  bind("btn-place-lagrange", () => {
    if (selected?.type !== "satellite") throw new RangeError("Select a satellite first");
    const { tle: _tle, centralBody: _body, ...asset } = satellite();
    const name = select("prop-lagrange-point").value as LagrangePointName;
    const epochUnixS = context.getTimeUnixS();
    const point = lagrangePoints()[name];
    const orbit = elementsFromState(cr3bpToEci([point[0], point[1], point[2], 0, 0, 0], epochUnixS));
    const forceModel = { ...(asset.forceModel ?? DEFAULT_NUMERICAL_FORCE_MODEL), moonGravity: true };
    replaceSatellite({ ...asset, propagator: "numerical", forceModel, orbit }, `${asset.name} placed at Earth–Moon ${name}${["L1", "L2", "L3"].includes(name) ? "; unstable, drifts within weeks" : ""}`);
  });
  live(applySatellite, ["prop-central-body", "prop-sma", "prop-ecc", "prop-inc", "prop-raan", "prop-argp", "prop-ma", "prop-epoch", "prop-propagator", ...FORCE_MODEL_FIELDS]);
  const applyTarget = (): void => {
    const mission = context.getMission();
    const asset = mission.stations.find(asset => selected?.type === "target" && asset.id === selected.id);
    if (!asset) throw new RangeError("Select a ground target first");
    const lunar = select("prop-target-body").value === "moon";
    const { body: _body, ...rest } = asset;
    const updated = { ...rest, ...(lunar ? { body: "moon" as const } : {}), position: { ...asset.position, latitudeRad: readNumber("prop-lat") * DEG_TO_RAD, longitudeRad: wrapLongitudeDeg(readNumber("prop-lon")) * DEG_TO_RAD } };
    commit({ ...mission, stations: mission.stations.map(item => item.id === asset.id ? updated : item) }, "Position updated");
  };
  live(applyTarget, ["prop-target-body", "prop-lat", "prop-lon"]);
  const applySensor = (): void => {
    const asset = satellite();
    const payload = asset.sensors.find(item => selected?.type === "sensor" && item.id === selected.id);
    if (!payload) throw new RangeError("Select a sensor first");
    const shape = select("prop-sensor-shape").value;
    const mode = select("prop-sensor-pointing").value;
    const constraints = {
      minimumRangeM: readNumber("prop-sensor-minrange") * 1000,
      minimumElevationRad: readNumber("prop-sensor-minelev") * DEG_TO_RAD,
      maximumRangeM: readNumber("prop-sensor-maxrange") * 1000,
      innerCutoutHalfAngleRad: readNumber("prop-sensor-inner-cutout") * DEG_TO_RAD,
      ...readExtendedConstraints(),
    };
    const { payload: _, ...rest } = payload, instrument = readPayload();
    const updated: Sensor = { ...rest, ...(instrument ? { payload: instrument } : {}), geometry: geometry(shape, readNumber("prop-sensor-halfangle"), shape === "rect" ? readNumber("prop-sensor-crossangle") : 0, shape === "axeBlade" ? readNumber("prop-sensor-blade") : 120, shape === "axeBlade" ? readNumber("prop-sensor-cutout") : 40), pointing: mode === "target" && payload.pointing.mode === "track" ? payload.pointing : pointing(mode, mode === "custom" || mode === "limb" ? readNumber("prop-sensor-el") : -90, mode === "custom" || mode === "limb" ? readNumber("prop-sensor-az") : 0, context.getMission().epochUnixS), constraints, advanced: withGainPattern(readSensorAdvanced(), payload.advanced?.rf.gainPattern) };
    replaceSatellite({ ...asset, sensors: asset.sensors.map(item => item.id === payload.id ? updated : item) }, "Sensor updated");
  };
  // A sensor of another kind has other optics, and the footprint's GSD goes by its wavelength.
  select("prop-sensor-type").addEventListener("change", () => {
    const type = select("prop-sensor-type").value as SensorPayload["type"] | "";
    for (const id of ["prop-sensor-focal", "prop-sensor-pitch", "prop-sensor-aperture", "prop-sensor-netd"]) set(id, "");
    if (type === "visible") set("prop-sensor-adv-gsd-wavelength", 550);
    if (type === "lwir" || type === "mwir") {
      set("prop-sensor-adv-gsd-wavelength", type === "lwir" ? 10_000 : 4250);
      set("prop-sensor-adv-gsd-mirror", DEFAULT_THERMAL_SENSORS[type].apertureDiameterM * 1000);
    }
  }, events);
  live(applySensor, ["prop-sensor-type", "prop-sensor-focal", "prop-sensor-pitch", "prop-sensor-aperture", "prop-sensor-netd", "prop-sensor-shape", "prop-sensor-pointing", "prop-sensor-halfangle", "prop-sensor-crossangle", "prop-sensor-blade", "prop-sensor-cutout", "prop-sensor-az", "prop-sensor-el", "prop-sensor-sweeprate", "prop-sensor-sweepradius", "prop-sensor-sweepdirection", "prop-sensor-sweepphase", "prop-sensor-raster-az-step", "prop-sensor-raster-el-step", "prop-sensor-raster-az-count", "prop-sensor-raster-el-count", "prop-sensor-raster-dwell", "prop-sensor-minrange", "prop-sensor-minelev", "prop-sensor-maxrange", "prop-sensor-inner-cutout", ...EXTENDED_CONSTRAINT_FIELDS,
    "prop-sensor-adv-mask-pointing", "prop-sensor-adv-render",
    "prop-sensor-adv-gsd-enabled", "prop-sensor-adv-gsd-use-pixels", "prop-sensor-adv-gsd-wavelength", "prop-sensor-adv-gsd-focal", "prop-sensor-adv-gsd-mirror", "prop-sensor-adv-gsd-width", "prop-sensor-adv-gsd-pixels", "prop-sensor-adv-gsd-res", "prop-sensor-adv-gsd-scale", "prop-sensor-adv-gsd-min", "prop-sensor-adv-gsd-max", "prop-sensor-adv-gsd-steps",
    "prop-sensor-adv-rf-enabled", "prop-sensor-adv-rf-band", "prop-sensor-adv-rf-target-snr", "prop-sensor-adv-rf-rx-gain", "prop-sensor-adv-rf-nf", "prop-sensor-adv-rf-bw", "prop-sensor-adv-rf-rate", "prop-sensor-adv-rf-losses", "prop-sensor-adv-rf-atm", "prop-sensor-adv-rf-rain", "prop-sensor-adv-rf-iono", "prop-sensor-adv-rf-res", "prop-sensor-adv-rf-scale", "prop-sensor-adv-rf-min-dbm", "prop-sensor-adv-rf-max-dbm", "prop-sensor-adv-rf-steps",
    "prop-sensor-adv-custom-enabled", "prop-sensor-adv-custom-expression", "prop-sensor-adv-custom-example", "prop-sensor-adv-custom-res", "prop-sensor-adv-custom-scale", "prop-sensor-adv-custom-min", "prop-sensor-adv-custom-max", "prop-sensor-adv-custom-steps"]);
  for (const field of ["gsd", "rf", "custom"]) input(`prop-sensor-adv-${field}-enabled`).addEventListener("change", sensorAdvancedFields, events);
  input("prop-sensor-gate-enabled").addEventListener("change", sensorAdvancedFields, events);
  element("prop-sensor-adv-custom-expression").addEventListener("input", updateCompileStatus, events);
  select("prop-sensor-adv-custom-example").addEventListener("change", () => {
    const example = SENSOR_EXPRESSION_EXAMPLES[select("prop-sensor-adv-custom-example").value];
    if (!example) return;
    input("prop-sensor-adv-custom-expression").value = example.source;
    set("prop-sensor-adv-custom-min", example.minValue);
    set("prop-sensor-adv-custom-max", example.maxValue);
    updateCompileStatus();
    attempt(applySensor);
  }, events);
  renderVariablesTable();
  const legendSpec = {
    gsd: { min: "prop-sensor-adv-gsd-min", max: "prop-sensor-adv-gsd-max", scale: "prop-sensor-adv-gsd-scale", steps: "prop-sensor-adv-gsd-steps", log: true, unit: " m" },
    rf: { min: "prop-sensor-adv-rf-min-dbm", max: "prop-sensor-adv-rf-max-dbm", scale: "prop-sensor-adv-rf-scale", steps: "prop-sensor-adv-rf-steps", log: false, unit: " dBm" },
    custom: { min: "prop-sensor-adv-custom-min", max: "prop-sensor-adv-custom-max", scale: "prop-sensor-adv-custom-scale", steps: "prop-sensor-adv-custom-steps", log: false, unit: "" },
  } as const;
  const updateLegend = (kind: keyof typeof legendSpec): void => {
    const spec = legendSpec[kind];
    const canvas = element<HTMLCanvasElement>(`prop-sensor-adv-${kind}-legend`);
    const ticks = element(`prop-sensor-adv-${kind}-legend-ticks`);
    const minValue = Number(input(spec.min).value);
    const maxValue = Number(input(spec.max).value);
    const steps = Math.max(0, Math.floor(Number(input(spec.steps).value) || 0));
    const ctx = canvas.getContext("2d");
    if (ctx) {
      const scale = COLOR_SCALES[select(spec.scale).value] ?? COLOR_SCALES.rdylgn!;
      const image = ctx.createImageData(canvas.width, canvas.height);
      for (let x = 0; x < canvas.width; x += 1) {
        const c = scale(quantizeUnit(x / (canvas.width - 1), steps));
        for (let y = 0; y < canvas.height; y += 1) {
          const i = (y * canvas.width + x) * 4;
          image.data[i] = Math.round(c.r * 255); image.data[i + 1] = Math.round(c.g * 255); image.data[i + 2] = Math.round(c.b * 255); image.data[i + 3] = 255;
        }
      }
      ctx.putImageData(image, 0, 0);
    }
    ticks.textContent = "";
    for (const fraction of [0, 0.25, 0.5, 0.75, 1]) {
      const value = spec.log ? 10 ** (Math.log10(Math.max(minValue, 1e-9)) + (Math.log10(Math.max(maxValue, 1e-9)) - Math.log10(Math.max(minValue, 1e-9))) * fraction) : minValue + (maxValue - minValue) * fraction;
      const tick = document.createElement("span");
      tick.textContent = `${format(value, spec.log && value < 10 ? 2 : 0)}${fraction === 1 ? spec.unit : ""}`;
      ticks.append(tick);
    }
  };
  const updateLegends = (): void => { for (const kind of ["gsd", "rf", "custom"] as const) updateLegend(kind); };
  bind("prop-sensor-adv-rf-fit", () => {
    const stats = context.getRfFootprintStats();
    if (!stats) throw new RangeError("No RF footprint yet: enable RF on this sensor");
    set("prop-sensor-adv-rf-min-dbm", Math.floor(stats.minEirpDbm));
    set("prop-sensor-adv-rf-max-dbm", Math.ceil(stats.maxEirpDbm));
    applySensor();
    updateLegend("rf");
  });
  bind("prop-sensor-adv-gsd-fit", () => {
    const stats = context.getFieldFootprintStats("gsd");
    if (!stats) throw new RangeError("No GSD footprint yet: enable GSD on this sensor");
    set("prop-sensor-adv-gsd-min", Number(Math.max(0.01, stats.minValue * 0.95).toPrecision(3)));
    set("prop-sensor-adv-gsd-max", Number((stats.maxValue * 1.05).toPrecision(3)));
    applySensor();
    updateLegend("gsd");
  });
  bind("prop-sensor-adv-custom-fit", () => {
    const stats = context.getFieldFootprintStats("custom");
    if (!stats) throw new RangeError("No contour yet: enable a valid expression on this sensor");
    set("prop-sensor-adv-custom-min", Math.floor(stats.minValue));
    set("prop-sensor-adv-custom-max", Math.ceil(stats.maxValue));
    applySensor();
    updateLegend("custom");
  });
  for (const [kind, spec] of Object.entries(legendSpec) as [keyof typeof legendSpec, (typeof legendSpec)[keyof typeof legendSpec]][]) {
    for (const field of [spec.min, spec.max, spec.scale, spec.steps]) element(field).addEventListener("input", () => updateLegend(kind), events);
    select(spec.scale).addEventListener("change", () => updateLegend(kind), events);
  }
  const gainPatternStatus = (pattern: GainPattern | null | undefined): void => {
    text("prop-sensor-adv-rf-gp-status", pattern ? `Loaded ${pattern.rowCount} rows — az [${pattern.azimuthDeg[0]}..${pattern.azimuthDeg.at(-1)}] off-boresight [${pattern.offBoresightDeg[0]}..${pattern.offBoresightDeg.at(-1)}]°` : "Constant gain");
  };
  const setGainPattern = (pattern: GainPattern | null): void => {
    const asset = satellite();
    const payload = asset.sensors.find(item => selected?.type === "sensor" && item.id === selected.id);
    if (!payload) throw new RangeError("Select a sensor first");
    const advanced = payload.advanced ?? readSensorAdvanced();
    replaceSatellite({ ...asset, sensors: asset.sensors.map(item => item.id === payload.id ? { ...item, advanced: { ...advanced, rf: { ...advanced.rf, gainPattern: pattern } } } : item) }, pattern ? "Gain pattern loaded" : "Gain pattern cleared");
    gainPatternStatus(pattern);
  };
  bind("prop-sensor-adv-rf-gp-template", () => download("gain_pattern_template.csv", gainPatternCsvTemplate(), "text/csv;charset=utf-8"));
  bind("prop-sensor-adv-rf-gp-clear", () => { input("prop-sensor-adv-rf-gp-file").value = ""; setGainPattern(null); });
  input("prop-sensor-adv-rf-gp-file").addEventListener("change", () => {
    const file = input("prop-sensor-adv-rf-gp-file").files?.[0];
    if (!file) return;
    void file.text().then(content => setGainPattern(parseGainPatternCsv(content))).catch(error => { text("prop-sensor-adv-rf-gp-status", `Parse error: ${errorText(error)}`); context.report(errorText(error)); });
  }, events);

  // Slew sequence editor — edits the selected sensor's `slew` schedule.
  const slewSensor = (): Sensor => {
    const asset = satellite();
    const sensor = asset.sensors.find(item => selected?.type === "sensor" && item.id === selected.id);
    if (!sensor) throw new RangeError("Select a sensor first.");
    return sensor;
  };
  const commitSlew = (slew: readonly SlewStep[]): void => {
    const asset = satellite();
    const sensor = slewSensor();
    replaceSatellite({ ...asset, sensors: asset.sensors.map(item => item.id === sensor.id ? { ...item, slew } : item) }, "Slew sequence updated");
  };
  const slewStepLabel = (step: SlewStep): string => {
    const p = step.pointing;
    if (p.mode !== "track") return p.mode;
    const mission = context.getMission();
    return mission.satellites.find(a => a.id === p.targetId)?.name ?? mission.stations.find(a => a.id === p.targetId)?.name ?? (mission.movers ?? []).find(a => a.id === p.targetId)?.name ?? p.targetId;
  };
  const refreshSlewList = (): void => {
    const slew = slewSensor().slew ?? [];
    const epoch = context.getMission().epochUnixS;
    const list = element("slew-modal-list");
    list.innerHTML = "";
    if (slew.length === 0) { const empty = document.createElement("div"); empty.style.color = "#808080"; empty.textContent = "No sequence"; list.append(empty); }
    for (const step of slew) { const row = document.createElement("div"); row.textContent = `+${format(step.timeS - epoch, 0)}s  ${slewStepLabel(step)}`; list.append(row); }
    text("prop-sensor-slew-summary", slew.length ? `${slew.length} step${slew.length > 1 ? "s" : ""}` : "No sequence");
  };
  const populateSlewTargets = (): void => {
    const kind = select("slew-modal-type").value;
    const tracking = kind === "ground" || kind === "satellite" || kind === "mover";
    element("slew-modal-target-group").style.display = tracking ? "block" : "none";
    if (!tracking) return;
    const mission = context.getMission();
    const targets = kind === "ground" ? mission.stations : kind === "satellite" ? mission.satellites : (mission.movers ?? []);
    options("slew-modal-target", targets);
  };
  const openSlewEditor = (): void => {
    slewSensor();
    populateSlewTargets();
    refreshSlewList();
    element("slew-modal").style.display = "flex";
    element("slew-modal").setAttribute("aria-modal", "true");
  };
  const addSlewStep = (): void => {
    const sensor = slewSensor();
    const kind = select("slew-modal-type").value;
    const timeS = context.getMission().epochUnixS + readNumber("slew-modal-time");
    let stepPointing: SensorPointing;
    if (kind === "nadir" || kind === "zenith" || kind === "velocity") stepPointing = { mode: kind };
    else if (kind === "circularSweep") stepPointing = pointing("circularSweep", -90, 0, context.getMission().epochUnixS);
    else {
      const targetId = select("slew-modal-target").value;
      if (!targetId) throw new RangeError("Select a target for the track step.");
      stepPointing = { mode: "track", targetId };
    }
    commitSlew([...(sensor.slew ?? []), { timeS, pointing: stepPointing }].sort((a, b) => a.timeS - b.timeS));
    refreshSlewList();
  };
  const clearSlew = (): void => { commitSlew([]); refreshSlewList(); };
  bind("btn-open-slew-editor", openSlewEditor);
  bind("slew-modal-add", addSlewStep);
  bind("slew-modal-clear", clearSlew);
  select("slew-modal-type").addEventListener("change", populateSlewTargets, events);

  const applyConstellation = (): void => {
    const asset = group();
    const mission = context.getMission();
    const color = input("prop-const-sat-color").value;
    const sensorColor = input("prop-const-sensor-color").value;
    const trailColor = input("prop-const-trail-color").value;
    // A sensor or trail colour equal to the satellite colour is not stored, so it keeps
    // following the satellite colour when that changes.
    const { sensorColor: _sensor, trailColor: _trail, ...rest } = asset;
    const updated = {
      ...rest, color,
      ...(sensorColor.toLowerCase() !== color.toLowerCase() ? { sensorColor } : {}),
      ...(trailColor.toLowerCase() !== color.toLowerCase() ? { trailColor } : {}),
      network: readConstellationNetwork(asset.network?.interConstellationLinks ?? []),
    };
    commit({ ...mission, groups: mission.groups.map(item => item.id === asset.id ? updated : item), satellites: mission.satellites.map(item => item.groupId === asset.id ? { ...item, color } : item) }, "Constellation updated");
  };
  select("prop-const-body").addEventListener("change", () => attempt(() => {
    const asset = group();
    try { moveConstellationTo(asset.id, select("prop-const-body").value as CentralBody); } catch (error) { select("prop-const-body").value = groupBody(asset); throw error; }
  }), events);
  // Bus modelling is a constellation-level switch: on gives every member the default bus
  // (keeping any it already has), off removes every member's bus.
  input("prop-const-bus-model").addEventListener("change", () => attempt(() => {
    const asset = group();
    const mission = context.getMission();
    const enabled = input("prop-const-bus-model").checked;
    const { busModel: _old, ...rest } = asset;
    const updated: ConstellationGroup = enabled ? { ...rest, busModel: true } : rest;
    const satellites = mission.satellites.map(item => {
      if (item.groupId !== asset.id) return item;
      if (enabled) return item.bus ? item : { ...item, bus: createDefaultBus() };
      const { bus: _bus, ...plain } = item;
      return plain;
    });
    commit({ ...mission, groups: mission.groups.map(item => item.id === asset.id ? updated : item), satellites }, enabled ? `${asset.name}: bus on every satellite` : `${asset.name}: buses removed`);
  }), events);
  bind("btn-add-inter-link", () => {
    const asset = group();
    const mission = context.getMission();
    const targetGroupId = select("prop-const-target-constellation").value;
    if (!targetGroupId) throw new RangeError("Select a target constellation first");
    const network = asset.network ?? createDefaultConstellationNetwork();
    if (network.interConstellationLinks.some(link => link.targetGroupId === targetGroupId)) throw new RangeError("A link to that constellation already exists");
    const link = { targetGroupId, maxLinks: Math.max(1, Math.floor(readNumber("prop-const-inter-max-links")) || 2), capacityGbps: readNumber("prop-const-inter-capacity") || 10, maximumRangeM: (readNumber("prop-const-inter-range") || 3000) * 1000 };
    const updated = { ...asset, network: { ...network, interConstellationLinks: [...network.interConstellationLinks, link] } };
    commit({ ...mission, groups: mission.groups.map(item => item.id === asset.id ? updated : item) }, `Linked to ${mission.groups.find(item => item.id === targetGroupId)?.name ?? targetGroupId}`);
  });
  live(applyConstellation, ["prop-const-sat-color", "prop-const-sensor-color", "prop-const-trail-color", "prop-const-links-enabled", "prop-const-link-color", "prop-const-link-min", "prop-const-link-max", "prop-const-downlink-color", "prop-const-downlink-min-elev", "prop-const-topology", "prop-const-max-isl", "prop-const-link-capacity", "prop-const-link-type", "prop-const-update-rate", "prop-const-role", "prop-const-store-forward-enabled", "prop-const-store-forward-window", "prop-const-store-forward-step", "prop-const-store-forward-objective", "prop-const-max-cross-links", "prop-const-max-downlinks", "prop-const-downlinks-enabled"]);
  const applyConstSensors = (): void => {
    const asset = group();
    const mission = context.getMission();
    const shape = select("prop-const-sensor-shape").value;
    const mode = select("prop-const-sensor-pointing").value;

    if (mode) pointing(mode);
    const minimumRangeM = input("prop-const-sensor-minrange").value.trim() ? readNumber("prop-const-sensor-minrange") * 1000 : null;
    const along = input("prop-const-sensor-halfangle").value.trim() ? readNumber("prop-const-sensor-halfangle") : null;
    const cross = input("prop-const-sensor-crossangle").value.trim() ? readNumber("prop-const-sensor-crossangle") : null;
    const satellites = mission.satellites.map(item => item.groupId !== asset.id ? item : { ...item, sensors: item.sensors.map(payload => {
      const previousAlong = (payload.geometry.shape === "rectangular" ? payload.geometry.alongTrackHalfAngleRad : payload.geometry.halfAngleRad) / DEG_TO_RAD;
      const previousCross = (payload.geometry.shape === "rectangular" ? payload.geometry.crossTrackHalfAngleRad : payload.geometry.halfAngleRad) / DEG_TO_RAD;
      const previousBlade = payload.geometry.shape === "axeBlade" ? payload.geometry.bladeAngleRad / DEG_TO_RAD : 120;
      const previousCutout = payload.geometry.shape === "axeBlade" ? payload.geometry.cutoutHalfAngleRad * 2 / DEG_TO_RAD : 40;
      const constraints = minimumRangeM === null ? payload.constraints : { minimumRangeM, maximumRangeM: payload.constraints?.maximumRangeM ?? 0, minimumElevationRad: payload.constraints?.minimumElevationRad ?? 0, innerCutoutHalfAngleRad: payload.constraints?.innerCutoutHalfAngleRad ?? 0 };
      return { ...payload, geometry: geometry(shape || (payload.geometry.shape === "rectangular" ? "rect" : payload.geometry.shape), along ?? previousAlong, cross ?? previousCross, previousBlade, previousCutout), pointing: mode ? pointing(mode) : payload.pointing, ...(constraints ? { constraints } : {}) };
    }) });
    commit({ ...mission, satellites }, "Sensors updated on every satellite");
  };
  live(applyConstSensors, ["prop-const-sensor-shape", "prop-const-sensor-pointing", "prop-const-sensor-minrange", "prop-const-sensor-halfangle", "prop-const-sensor-crossangle"]);
  const applyMover = (): void => {
    const asset = mover();
    const type = select("prop-mover-type").value;
    const lunar = select("prop-mover-body").value === "moon";
    const { body: _body, ...rest } = asset;
    // A ship or a car made from an aircraft comes down from its cruise height.
    const grounded = (type === "ship" || type === "vehicle") && asset.type !== type && asset.waypoints.every(item => item.heightM === AIRCRAFT_HEIGHT_M);
    replaceMover({ ...rest, ...(lunar ? { body: "moon" as const } : {}), type: type as MoverAsset["type"], loop: input("prop-mover-loop").checked,
      ...(grounded ? { waypoints: asset.waypoints.map(item => ({ ...item, heightM: 0 })) } : {}) }, "Mover updated");
  };
  live(applyMover, ["prop-mover-type", "prop-mover-loop", "prop-mover-body"]);
  bind("btn-add-waypoint", () => {
    const { waypoints, type } = mover();
    const last = waypoints.at(-1)!;
    const before = waypoints.at(-2);
    // Carries on the last leg, or heads east at about cruise speed.
    const next: MoverWaypoint = before
      ? { timeS: 2 * last.timeS - before.timeS, latitudeRad: Math.max(-Math.PI / 2, Math.min(Math.PI / 2, 2 * last.latitudeRad - before.latitudeRad)), longitudeRad: 2 * last.longitudeRad - before.longitudeRad, heightM: last.heightM }
      : { ...last, timeS: last.timeS + 600, longitudeRad: last.longitudeRad + WAYPOINT_STEP_DEG[type] * DEG_TO_RAD };
    commitWaypoints([...waypoints, { ...next, longitudeRad: wrapLongitudeDeg(next.longitudeRad / DEG_TO_RAD) * DEG_TO_RAD }], "waypoint added");
  });
  input("walker-t").addEventListener("input", updateWalkerHint, events);
  bind("btn-generate-walker", () => {
    const asset = group();
    const mission = context.getMission();
    const request = { total: readNumber("walker-t"), planes: readNumber("walker-p"), phasing: readNumber("walker-f"), altitudeM: readNumber("walker-alt") * 1000, inclinationRad: readNumber("walker-inc") * DEG_TO_RAD, epochUnixS: startOfDayUnixS(context.getTimeUnixS()) };
    const pattern = `Walker ${request.total.toLocaleString("en-US")}/${request.planes}/${request.phasing}`;
    const body = groupBody(asset);
    // Around the Moon members fly numerically, so the limit is small and points are not offered.
    if (body === "moon") {
      const { megaconstellation: _points, ...plain } = asset;
      checkConstellationBody(plain, request.total, body);
    }
    // Past what full satellites handle well, say what the limits are and offer points.
    const size = body === "moon" ? { kind: "full" as const } : walkerSize(request.total, megaconstellationTotal(mission, asset.id));
    if (size.kind === "too-many") throw new RangeError(size.message);
    const asPoints = size.kind !== "full" && window.confirm(size.message);
    if (size.kind === "points" && !asPoints) return;
    if (asPoints) {
      const { walker: _walker, ...plain } = asset;
      const updated: Mission = { ...mission, groups: mission.groups.map(item => item.id === asset.id ? { ...plain, megaconstellation: walkerPoints(request) } : item), satellites: mission.satellites.filter(item => item.groupId !== asset.id) };
      commit(updated, `${asset.name}: ${pattern} as points`);
      return;
    }
    // A constellation the file defines by a rule keeps one, for the new pattern, with its own payloads: its members must match it, and cases may set its fields.
    const { stagger: _stagger, ...spec } = asset.walker ?? {};
    const rule = asset.walker && body === "earth" ? { ...spec, pattern: "delta" as const, ...request, raanRad: 0 } : undefined;
    const generated = generateWalker({ ...asset, pattern: "delta", ...request, raanRad: 0 });
    // Altitude is above the constellation's body: generated around Earth, then moved there.
    const satellites = rule ? walkerMembers({ ...asset, walker: rule }, mission.epochUnixS) : generated.satellites.map(item => moveSatelliteToBody({ ...item, orbit: { ...item.orbit, eccentricity: 0.001 }, sensors: [sensor()] }, body, request.epochUnixS));
    const { megaconstellation: _points, walker: _walker, ...plain } = asset;
    const full = rule ? { ...plain, walker: rule } : plain;
    const updated: Mission = { ...mission, groups: mission.groups.map(item => item.id === asset.id ? full : item), satellites: [...mission.satellites.filter(item => item.groupId !== asset.id), ...satellites] };
    const large = updated.satellites.length > SENSOR_DISPLAY_LIMIT;
    commit(updated, `${asset.name}: ${pattern} generated${large ? ". Sensors hidden for speed" : ""}`);
  });

  /** The body the context menu was opened on, and the point on it when one was clicked. */
  const bodyMenuTarget = (): { readonly body: CentralBody; readonly place: { readonly latitudeRad: number; readonly longitudeRad: number } | null } => {
    const data = element("context-menu").dataset;
    const body: CentralBody = data.targetType === "moon" ? "moon" : "earth";
    const latitudeRad = Number(data.latitudeRad), longitudeRad = Number(data.longitudeRad);
    return { body, place: data.latitudeRad !== undefined && Number.isFinite(latitudeRad) && Number.isFinite(longitudeRad) ? { latitudeRad, longitudeRad } : null };
  };
  /** Where a new ground object goes when no place was clicked: the middle of the view. */
  const viewPlace = (): { readonly body: CentralBody; readonly latitudeRad: number; readonly longitudeRad: number } => context.viewCentre() ?? { body: "earth", latitudeRad: 0, longitudeRad: 0 };
  const menuPlace = (): { readonly body: CentralBody; readonly latitudeRad: number; readonly longitudeRad: number } => {
    const { body, place } = bodyMenuTarget();
    if (place) return { body, ...place };
    const centre = viewPlace();
    return centre.body === body ? centre : { body, latitudeRad: 0, longitudeRad: 0 };
  };
  const placeText = (at: { readonly body: CentralBody; readonly latitudeRad: number; readonly longitudeRad: number }): string => `${(at.latitudeRad / DEG_TO_RAD).toFixed(2)}°, ${(at.longitudeRad / DEG_TO_RAD).toFixed(2)}°${at.body === "moon" ? " on the Moon" : ""}`;
  const newSensor = (name: string): Sensor => ({ ...sensor(name, 60), constraints: { minimumRangeM: 0, maximumRangeM: 0, minimumElevationRad: 5 * DEG_TO_RAD, innerCutoutHalfAngleRad: 0 } });
  const addTarget = ({ body, latitudeRad, longitudeRad }: ReturnType<typeof viewPlace>): void => {
    const mission = context.getMission();
    const asset = { id: id("site"), name: nextName("Target", mission.stations), ...(body === "moon" ? { body } : {}), position: { latitudeRad, longitudeRad, heightM: 0, minimumElevationRad: 10 * DEG_TO_RAD } };
    commit({ ...mission, stations: [...mission.stations, asset] }, `Added ${asset.name} at ${placeText({ body, latitudeRad, longitudeRad })}`);
    expanded.set("root-targets", true);
    chooseAdded({ type: "target", id: asset.id });
  };
  const addMover = ({ body, latitudeRad, longitudeRad }: ReturnType<typeof viewPlace>): void => {
    const mission = context.getMission();
    // No air on the Moon: a rover there.
    const type = body === "moon" ? "vehicle" : "aircraft";
    const asset: MoverAsset = {
      id: id("mover"), name: nextName("Mover", mission.movers ?? []), type, color: "#ffa500", loop: true, startUnixS: context.getTimeUnixS(),
      ...(body === "moon" ? { body } : {}),
      waypoints: [{ timeS: 0, latitudeRad, longitudeRad, heightM: type === "aircraft" ? AIRCRAFT_HEIGHT_M : 0 }],
    };
    commit({ ...mission, movers: [...(mission.movers ?? []), asset] }, `Added ${asset.name} at ${placeText({ body, latitudeRad, longitudeRad })}`);
    expanded.set("root-movers", true);
    chooseAdded({ type: "mover", id: asset.id });
  };

  const actions: Record<string, () => void> = {
    "add-constellation": () => {
      const mission = context.getMission();
      const asset = { id: id("group"), name: nextName("Constel", mission.groups), color: "#00ffff" };
      commit({ ...mission, groups: [...mission.groups, asset] }, `Added ${asset.name}`);
      chooseAdded({ type: "constellation", id: asset.id });
    },
    // Joins the selected constellation, else the only one, else flies on its own.
    "add-satellite": () => {
      const mission = context.getMission();
      const groupId = selected?.type === "constellation" ? selected.id : selected?.type === "satellite" || selected?.type === "sensor" ? satellite().groupId : mission.groups.length === 1 ? mission.groups[0]!.id : null;
      const group = mission.groups.find(item => item.id === groupId);
      const members = mission.satellites.filter(item => item.groupId === (group?.id ?? null));
      const time = context.getTimeUnixS();
      if (group) checkConstellationBody(group, members.length + 1, groupBody(group));
      const asset: SatelliteAsset = moveSatelliteToBody({ id: id("sat"), name: nextName("Sat", members), groupId: group?.id ?? null, color: group?.color ?? "#ffffff", orbit: { semiMajorAxisM: 6878137, eccentricity: 0, inclinationRad: 45 * DEG_TO_RAD, raanRad: 0, argumentOfPeriapsisRad: 0, meanAnomalyRad: Math.random() * 2 * Math.PI, epochUnixS: time }, sensors: [newSensor("Sensor")], ...(group?.busModel ? { bus: createDefaultBus() } : {}) }, group ? groupBody(group) : "earth", time);
      commit({ ...mission, satellites: [...mission.satellites, asset] }, `Added ${asset.name}${group ? ` to ${group.name}` : ""}`);
      expanded.set(group?.id ?? "root-ungrouped", true);
      chooseAdded({ type: "satellite", id: asset.id });
    },
    "add-target": () => addTarget(viewPlace()),
    "add-mover": () => addMover(viewPlace()),
    // Right-click Earth or the Moon (in the tree or the 3D view) to add something there. From the
    // view, the menu carries the point clicked: stations and movers go there, and a satellite's
    // orbit is laid to pass over it now.
    "body-add-satellite": () => {
      const { body, place } = bodyMenuTarget();
      const mission = context.getMission();
      const time = context.getTimeUnixS();
      let inclinationRad = 45 * DEG_TO_RAD, raanRad = 0, meanAnomalyRad = 0;
      if (place) {
        // Circular, so mean anomaly is the argument of latitude u: sin δ = sin i sin u, and the
        // right ascension α sits atan2(cos i sin u, cos u) east of the node.
        const site = sitePosition({ ...place, heightM: 0 }, body, time).eciPositionM;
        const centre = body === "moon" ? moonPositionEciM(time) : [0, 0, 0];
        const r = [site[0] - centre[0]!, site[1] - centre[1]!, site[2] - centre[2]!];
        const declination = Math.asin(r[2]! / Math.hypot(...r));
        const rightAscension = Math.atan2(r[1]!, r[0]!);
        inclinationRad = Math.min(Math.PI / 2, Math.max(45 * DEG_TO_RAD, Math.abs(declination) + DEG_TO_RAD));
        meanAnomalyRad = Math.asin(Math.max(-1, Math.min(1, Math.sin(declination) / Math.sin(inclinationRad))));
        raanRad = rightAscension - Math.atan2(Math.cos(inclinationRad) * Math.sin(meanAnomalyRad), Math.cos(meanAnomalyRad));
        raanRad = ((raanRad % (2 * Math.PI)) + 2 * Math.PI) % (2 * Math.PI);
        meanAnomalyRad = (meanAnomalyRad + 2 * Math.PI) % (2 * Math.PI);
      }
      // 500 km up around Earth, 100 km around the Moon (moveSatelliteToBody keeps the height).
      const altitudeM = body === "moon" ? 100_000 : 500_000;
      const asset: SatelliteAsset = moveSatelliteToBody({
        id: id("sat"), name: nextName("Sat", mission.satellites), groupId: null, color: "#ffffff",
        orbit: { semiMajorAxisM: 6378137 + altitudeM, eccentricity: 0, inclinationRad, raanRad, argumentOfPeriapsisRad: 0, meanAnomalyRad, epochUnixS: time },
        sensors: [newSensor("Sensor")],
      }, body, time);
      commit({ ...mission, satellites: [...mission.satellites, asset] }, `Added ${asset.name}: ${altitudeM / 1000} km above ${BODY_NAME[body]}, i ${(inclinationRad / DEG_TO_RAD).toFixed(1)}°`);
      expanded.set(body === "moon" ? "moon" : "root-ungrouped", true);
      chooseAdded({ type: "satellite", id: asset.id });
    },
    "body-add-target": () => addTarget(menuPlace()),
    "body-add-mover": () => addMover(menuPlace()),
    "add-sensor": () => {
      const asset = satellite();
      const payload = newSensor(nextName("Sensor", asset.sensors));
      replaceSatellite({ ...asset, sensors: [...asset.sensors, payload] }, `Added ${payload.name} to ${asset.name}`);
      expanded.set(asset.id, true);
      chooseAdded({ type: "sensor", id: payload.id, parentId: asset.id });
    },
    rename: () => {
      if (allSelected || !selectedAsset()) throw new RangeError("Select one object to rename");
      editName();
    },
    delete: () => {
      const mission = context.getMission();
      if (!selected && !allSelected) throw new RangeError("Select an object to delete");
      const target = selected;
      const updated: Mission = allSelected ? { ...mission, groups: [], satellites: [], stations: [], movers: [] } : { ...mission,
        groups: mission.groups.filter(item => !(target?.type === "constellation" && item.id === target.id)),
        stations: mission.stations.filter(item => !(target?.type === "target" && item.id === target.id)),
        movers: (mission.movers ?? []).filter(item => !(target?.type === "mover" && item.id === target.id)),
        satellites: mission.satellites.filter(item => !(target?.type === "satellite" && item.id === target.id) && !(target?.type === "constellation" && item.groupId === target.id)).map(item => target?.type === "sensor" && item.id === target.parentId ? { ...item, sensors: item.sensors.filter(payload => payload.id !== target.id) } : item),
      };
      commit(updated, "Deleted");
      syncSelection();
      render();
    },
    duplicate: () => {
      const mission = context.getMission();
      if (!selected && !allSelected) throw new RangeError("Select an object to duplicate");
      const cloneSatellite = (asset: SatelliteAsset, groupId = asset.groupId, phaseOffsetRad = 0): SatelliteAsset => ({ ...asset, id: id("sat"), name: copyName(asset.name), groupId, orbit: { ...asset.orbit, meanAnomalyRad: asset.orbit.meanAnomalyRad + phaseOffsetRad }, sensors: asset.sensors.map(copySensor) });
      if (allSelected || selected?.type === "constellation") {
        const groups = mission.groups.filter(item => allSelected || item.id === selected?.id).map(item => ({ ...item, id: id("group"), name: copyName(item.name) }));
        const originals = mission.groups.filter(item => allSelected || item.id === selected?.id);
        const mapping = new Map(originals.map((item, index) => [item.id, groups[index]!.id]));
        const satellites = mission.satellites.filter(item => allSelected || item.groupId === selected?.id).map(item => cloneSatellite(item, item.groupId === null ? null : mapping.get(item.groupId)!));
        const stations = allSelected ? mission.stations.map(item => ({ ...item, id: id("site"), name: copyName(item.name), position: { ...item.position } })) : [];
        const movers = allSelected ? (mission.movers ?? []).map(item => ({ ...item, id: id("mover"), name: copyName(item.name), waypoints: item.waypoints.map(waypoint => ({ ...waypoint })) })) : [];
        commit({ ...mission, groups: [...mission.groups, ...groups], satellites: [...mission.satellites, ...satellites], stations: [...mission.stations, ...stations], movers: [...(mission.movers ?? []), ...movers] }, groups[0] && !allSelected ? `Duplicated: ${groups[0].name}` : "Everything duplicated");
        if (groups[0]) choose({ type: "constellation", id: groups[0].id });
      } else if (selected?.type === "target") {
        const source = mission.stations.find(item => item.id === selected?.id)!;
        const asset = { ...source, id: id("site"), name: copyName(source.name), position: { ...source.position, latitudeRad: Math.min(Math.PI / 2, source.position.latitudeRad + DEG_TO_RAD) } };
        commit({ ...mission, stations: [...mission.stations, asset] }, `Duplicated: ${asset.name}`);
        choose({ type: "target", id: asset.id });
      } else if (selected?.type === "mover") {
        const source = mover();
        const asset = { ...source, id: id("mover"), name: copyName(source.name), waypoints: source.waypoints.map(waypoint => ({ ...waypoint })) };
        commit({ ...mission, movers: [...(mission.movers ?? []), asset] }, `Duplicated: ${asset.name}`);
        choose({ type: "mover", id: asset.id });
      } else if (selected?.type === "satellite") {
        const asset = cloneSatellite(satellite(), undefined, 0.1);
        commit({ ...mission, satellites: [...mission.satellites, asset] }, `Duplicated: ${asset.name}`);
        choose({ type: "satellite", id: asset.id });
      } else if (selected?.type === "sensor") {
        const asset = satellite();
        const source = asset.sensors.find(item => item.id === selected?.id)!;
        const payload = { ...copySensor(source), name: copyName(source.name) };
        replaceSatellite({ ...asset, sensors: [...asset.sensors, payload] }, `Duplicated: ${payload.name}`);
        choose({ type: "sensor", id: payload.id, parentId: asset.id });
      }
    },
    selectall: () => { allSelected = true; render(); context.report("Everything selected"); },
  };
  for (const [name, action] of Object.entries(actions)) context.registerAction(name, () => attempt(action));
  bind("btn-add-constellation", actions["add-constellation"]!);
  bind("btn-add-ground-target", actions["add-target"]!);
  bind("btn-add-mover", actions["add-mover"]!);
  bind("btn-clear-all", () => {
    commit({ ...context.getMission(), groups: [], satellites: [], stations: [], movers: [] }, "Cleared. Undo brings it back.");
    choose(null);
  });
  const unsubscribe = context.subscribe(event => {
    if (selecting || event === "time") return;
    if (event === "selection") { syncSelection(); revealSelection(); }
    render();
    if (event === "selection") tree.querySelector(".tree-item.selected")?.scrollIntoView({ block: "nearest" });
  });
  context.signal.addEventListener("abort", unsubscribe, { once: true });
  syncSelection();
  render();
}
