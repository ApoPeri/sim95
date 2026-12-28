import { DEG_TO_RAD, WGS84_SEMI_MAJOR_AXIS_M } from "../constants.ts";
import { MOON_RADIUS_M } from "../environment/moon.ts";
import { cloneControlLoop, validateControlLoop } from "../maneuvers/control-loop.ts";
import { eciToEcef, earthRotationAngle } from "../frames/frames.ts";
import { ecefToGeodetic, geodeticToEcef, validateEcefPosition } from "../frames/geodesy.ts";
import { moverPosition, validateMover } from "../propagation/movers.ts";
import { ephemerisDisplayOrbit, validateEphemeris } from "../propagation/ephemeris.ts";
import { extensionFields, validateExtensionFields } from "./extension-fields.ts";
import { validateNumericalForceModel } from "../propagation/numerical-propagator.ts";
import { propagateSatellite, validateOrbitalElements } from "../propagation/orbit.ts";
import { cloneBus, validateBus } from "../spacecraft/bus.ts";
import { validateVehicleShape } from "../spacecraft/vehicle-shape.ts";
import { cloneManeuver, validateManeuvers, validatePropulsion } from "../maneuvers/propulsion.ts";
import { validateSensor, type SensorTargetResolver } from "../sensors/sensors.ts";
import { cloneUserFrame, validateUserFrames } from "../frames/frame-graph.ts";
import type { ConstellationGroup, ConstellationNetwork, GeodeticPosition, Mission, MissionSnapshot, OrbitalElements, SatelliteAsset, SatelliteSnapshot, Sensor, SensorAdvanced, ConstellationWalker } from "../types.ts";
import { validateSweepSetup } from "../study/sweep-setup.ts";
import { applyStudyCase, cloneStudyFields, parameterAssignment, parameterTestValues, validateStudyParameters, describedAsset, resolveStudyCases, validateAssetDescription, validateStudyAnalyses, validateStudyEvents, validateStudyInfo, validateStudyView } from "../study/study.ts";
import { validateGroundRadio, validateLinkRf } from "../network/link-budget.ts";
import { sitePosition, siteBody } from "./ground-sites.ts";
import { compactGenerated, expandGenerators, validateWalkerGeometry, walkerGeometry, walkerMemberId } from "./generators.ts";
import { finite, inRange, positive } from "../validation.ts";
import { validateMegaconstellation, validateMegaconstellationTotal } from "../propagation/megaconstellation.ts";
import { BODY_NAME, groupBody, MAX_LUNAR_CONSTELLATION, migrateConstellationBodies, satelliteBody } from "./central-body.ts";

export const MAX_STATIONS = 200;
// Constellation sizes are uncapped; the file limit only guards the import dialog.
export const MAX_MISSION_JSON_LENGTH = 50000000;

function object(value: unknown, name: string): void {
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw new RangeError(`${name} must be an object`);
}

export function validateLabel(value: string, name: string, maximum = 120): void {
  if (typeof value !== "string" || value.trim().length === 0 || value.length > maximum) {
    throw new RangeError(`${name} must contain 1–${maximum} characters`);
  }
}

export function validateColor(color: string): void {
  if (typeof color !== "string" || !/^#[0-9a-f]{6}$/i.test(color)) throw new RangeError("Color must be a six-digit hexadecimal color");
}

function validateConstellationNetwork(network: ConstellationNetwork): void {
  object(network, "Constellation network");
  if (typeof network.linksEnabled !== "boolean") throw new RangeError("Constellation network linksEnabled must be a boolean");
  validateColor(network.linkColor);
  validateColor(network.downlinkColor);
  inRange(network.minimumRangeM, 0, Number.MAX_VALUE, "Constellation network minimumRangeM");
  inRange(network.maximumRangeM, 0, Number.MAX_VALUE, "Constellation network maximumRangeM");
  if (network.maximumRangeM < network.minimumRangeM) throw new RangeError("Constellation network maximumRangeM must be at least minimumRangeM");
  if (typeof network.topology !== "string" || !network.topology) throw new RangeError("Constellation network topology must be a non-empty string");
  inRange(network.maxIslPerSatellite, 0, 64, "Constellation network maxIslPerSatellite");
  inRange(network.linkCapacityGbps, 0, Number.MAX_VALUE, "Constellation network linkCapacityGbps");
  if (typeof network.linkType !== "string" || !network.linkType) throw new RangeError("Constellation network linkType must be a non-empty string");
  inRange(network.updateRateS, 0, Number.MAX_VALUE, "Constellation network updateRateS");
  if (typeof network.role !== "string" || !network.role) throw new RangeError("Constellation network role must be a non-empty string");
  inRange(network.maxCrossLinks, 0, 64, "Constellation network maxCrossLinks");
  inRange(network.maxDownlinks, 0, 64, "Constellation network maxDownlinks");
  if (network.downlinksEnabled !== undefined && typeof network.downlinksEnabled !== "boolean") throw new RangeError("Constellation network downlinksEnabled must be a boolean");
  inRange(network.downlinkMinimumElevationRad, 0, Math.PI / 2, "Constellation network downlinkMinimumElevationRad");
  object(network.storeForward, "Constellation network storeForward");
  if (typeof network.storeForward.enabled !== "boolean") throw new RangeError("Constellation network storeForward.enabled must be a boolean");
  inRange(network.storeForward.windowS, 1, Number.MAX_VALUE, "Constellation network storeForward.windowS");
  inRange(network.storeForward.stepS, 1, Number.MAX_VALUE, "Constellation network storeForward.stepS");
  if (network.storeForward.stepS > network.storeForward.windowS) throw new RangeError("Constellation network storeForward.stepS must not exceed windowS");
  if (network.storeForward.objective !== "latency" && network.storeForward.objective !== "hop") throw new RangeError("Constellation network storeForward.objective must be latency or hop");
  if (!Array.isArray(network.interConstellationLinks)) throw new RangeError("Constellation network interConstellationLinks must be an array");
  for (const link of network.interConstellationLinks) {
    object(link, "Constellation network interConstellationLinks entry");
    if (typeof link.targetGroupId !== "string" || !link.targetGroupId) throw new RangeError("interConstellationLinks.targetGroupId must be a non-empty string");
    inRange(link.maxLinks, 1, 64, "interConstellationLinks.maxLinks");
    inRange(link.capacityGbps, 0, Number.MAX_VALUE, "interConstellationLinks.capacityGbps");
    positive(link.maximumRangeM, "interConstellationLinks.maximumRangeM");
  }
  if (network.rf !== undefined) validateLinkRf(network.rf);
}

export function createDefaultSensor(id: string): Sensor {
  return { id, name: "Nadir imager", geometry: { shape: "cone", halfAngleRad: 25 * DEG_TO_RAD }, pointing: { mode: "nadir" } };
}

export function createDefaultSensorAdvanced(): SensorAdvanced {
  return {
    maskByPointing: true,
    renderMode: "mesh",
    gsd: {
      enabled: false, usePixelParams: false, wavelengthNm: 550, focalLengthMm: 1000, mirrorDiameterMm: 300,
      sensorWidthMm: 36, pixelCountX: 4096, resolutionDeg: 1.0, colorScale: "rdylgn", minGsd: 0.5, maxGsd: 100, steps: 0,
    },
    rf: {
      enabled: false, frequencyMHz: 2200, targetSnrDb: 10, rxGainDbi: 30, noiseFigureDb: 2, bandwidthMHz: 10,
      dataRateMbps: 50, totalLossesDb: 2.5, atmospheric: true, rain: false, ionospheric: false,
      resolutionDeg: 1.0, colorScale: "rdylgn", minEirpDbm: 0, maxEirpDbm: 60, steps: 0,
    },
    custom: {
      enabled: false, expression: "offNadirDeg", example: "", resolutionDeg: 0.4,
      colorScale: "rdylgn", minValue: 0, maxValue: 1000, steps: 0,
    },
  };
}

export function createDefaultConstellationNetwork(): ConstellationNetwork {
  return {
    linksEnabled: true, linkColor: "#00ff00", downlinkColor: "#ffff00",
    minimumRangeM: 0, maximumRangeM: 2000 * 1000, topology: "greedy", maxIslPerSatellite: 4,
    linkCapacityGbps: 10, linkType: "optical", updateRateS: 30, role: "access",
    maxCrossLinks: 2, maxDownlinks: 4, downlinkMinimumElevationRad: 10 * DEG_TO_RAD,
    storeForward: { enabled: false, windowS: 3600, stepS: 60, objective: "latency" },
    interConstellationLinks: [],
  };
}

export function createDefaultMission(epochUnixS = Date.now() / 1000): Mission {
  const deg = DEG_TO_RAD;
  const orbit = (smaKm: number, ecc: number, incDeg: number, raanDeg: number, argpDeg: number, maDeg: number): OrbitalElements => ({
    semiMajorAxisM: smaKm * 1000, eccentricity: ecc, inclinationRad: incDeg * deg,
    raanRad: raanDeg * deg, argumentOfPeriapsisRad: argpDeg * deg, meanAnomalyRad: maDeg * deg, epochUnixS,
  });
  const sensor = (id: string, geometry: Sensor["geometry"]): Sensor => ({
    id, name: "Sensor", geometry, pointing: { mode: "nadir" },
    constraints: { minimumRangeM: 0, maximumRangeM: 0, minimumElevationRad: 5 * deg, innerCutoutHalfAngleRad: 0 },
  });
  const cone = (id: string, halfDeg: number): Sensor => sensor(id, { shape: "cone", halfAngleRad: halfDeg * deg });
  const satellite = (index: number, elements: OrbitalElements, payload: Sensor): SatelliteAsset => ({
    id: `satellite-${index}`, name: `Sat-${index}`, color: "#00ffff", groupId: "group-1", orbit: elements, sensors: [payload],
  });
  return {
    version: 1, name: "Demo", epochUnixS,
    groups: [{ id: "group-1", name: "Demo Fleet", color: "#00ffff", network: createDefaultConstellationNetwork() }],
    satellites: [
      satellite(1, orbit(42164, 0.001, 0, 0, 0, 0), sensor("sensor-1", { shape: "rectangular", alongTrackHalfAngleRad: 1.5 * deg, crossTrackHalfAngleRad: 1.5 * deg })),
      satellite(2, orbit(26600, 0.74, 62.5, 0, 270, 90), cone("sensor-2", 5)),
      satellite(3, orbit(7000, 0.001, 51.6, 0, 0, 180), sensor("sensor-3", { shape: "axeBlade", halfAngleRad: 45 * deg, bladeAngleRad: 90 * deg, cutoutHalfAngleRad: 20 * deg })),
      satellite(4, orbit(7000, 0.001, 51.6, 0, 0, 270), cone("sensor-4", 60)),
      satellite(5, orbit(7000, 0.001, 51.6, 120, 0, 45), cone("sensor-5", 60)),
      satellite(6, orbit(7000, 0.001, 51.6, 120, 0, 135), cone("sensor-6", 60)),
      satellite(7, orbit(7000, 0.001, 51.6, 240, 0, 22), cone("sensor-7", 60)),
      satellite(8, orbit(7000, 0.001, 51.6, 240, 0, 202), cone("sensor-8", 60)),
    ],
    stations: [
      { id: "station-1", name: "Atlanta", position: { latitudeRad: 33.749 * deg, longitudeRad: -84.388 * deg, heightM: 0, minimumElevationRad: 10 * deg } },
      { id: "station-2", name: "Tokyo", position: { latitudeRad: 35.682 * deg, longitudeRad: 139.759 * deg, heightM: 0, minimumElevationRad: 10 * deg } },
      { id: "station-3", name: "Sydney", position: { latitudeRad: -33.868 * deg, longitudeRad: 151.209 * deg, heightM: 0, minimumElevationRad: 10 * deg } },
    ],
    movers: [
      { id: "mover-1", name: "Aircraft-1", type: "aircraft", color: "#00ffff", loop: true, startUnixS: epochUnixS, waypoints: [
        { timeS: 0, latitudeRad: 40.6413 * deg, longitudeRad: -73.7781 * deg, heightM: 30000 },
        { timeS: 1800, latitudeRad: 51.47 * deg, longitudeRad: -0.4543 * deg, heightM: 31000 },
        { timeS: 3600, latitudeRad: 40.6413 * deg, longitudeRad: -73.7781 * deg, heightM: 30000 },
      ] },
      { id: "mover-2", name: "Ship-1", type: "ship", color: "#ffff00", loop: true, startUnixS: epochUnixS, waypoints: [
        { timeS: 0, latitudeRad: 25.7617 * deg, longitudeRad: -80.1918 * deg, heightM: 0 },
        { timeS: 1800, latitudeRad: 18.2208 * deg, longitudeRad: -66.5901 * deg, heightM: 0 },
        { timeS: 3600, latitudeRad: 25.7617 * deg, longitudeRad: -80.1918 * deg, heightM: 0 },
      ] },
    ],
  };
}

export function validateMission(mission: Mission): void {
  object(mission, "Mission");
  if (mission.version !== 1) throw new RangeError("Unsupported mission version; expected version 1, not a legacy scenario");
  validateLabel(mission.name, "Mission name");
  if (mission.$schema !== undefined && (typeof mission.$schema !== "string" || mission.$schema.length > 2000)) throw new RangeError("$schema must be a URL or path");
  validateExtensionFields(mission, "Mission");
  finite(mission.epochUnixS, "Mission epochUnixS");
  for (const [items, name] of [[mission.satellites, "satellites"], [mission.groups, "groups"]] as const) {
    if (!Array.isArray(items)) throw new RangeError(`Mission ${name} must be an array`);
  }
  for (const [items, maximum, name] of [[mission.stations, MAX_STATIONS, "stations"], [mission.movers ?? [], MAX_STATIONS, "movers"]] as const) {
    if (!Array.isArray(items) || items.length > maximum) throw new RangeError(`Mission ${name} must be an array with at most ${maximum} entries`);
  }
  const ids = new Set<string>();
  const identity = (item: { id: string; name: string }): void => {
    object(item, "Asset");
    validateLabel(item.id, "Asset id", 128);
    validateLabel(item.name, "Asset name");
    if (ids.has(item.id)) throw new RangeError(`Duplicate asset id: ${item.id}`);
    ids.add(item.id);
  };
  for (const group of mission.groups) {
    identity(group); validateColor(group.color);
    if (group.network !== undefined) validateConstellationNetwork(group.network);
    if (group.busModel !== undefined && typeof group.busModel !== "boolean") throw new TypeError("busModel must be a boolean");
  }
  const groups = new Set(mission.groups.map(group => group.id));
  for (const group of mission.groups) if (group.walker !== undefined) validateWalkerGroup(mission, group);
  for (const satellite of mission.satellites) {
    identity(satellite);
    validateColor(satellite.color);
    if (satellite.groupId !== null && !groups.has(satellite.groupId)) throw new RangeError("Satellite groupId does not reference a constellation");
    if (satellite.ephemeris !== undefined) {
      validateEphemeris(satellite.ephemeris, `Satellite ${satellite.id} ephemeris`);
      if (satellite.tle !== undefined || satellite.propagator !== undefined || satellite.centralBody !== undefined || satellite.forceModel !== undefined || satellite.maneuvers?.length) {
        throw new RangeError(`Satellite ${satellite.id} flies from its ephemeris, so it cannot also have a tle, propagator, centralBody, forceModel or maneuvers`);
      }
    }
    // A table-driven satellite needs no orbit in the file: one is derived for display.
    if (satellite.ephemeris === undefined || satellite.orbit !== undefined) {
      object(satellite.orbit, "Orbit");
      validateOrbitalElements(satellite.orbit);
    }
    if (satellite.propagator !== undefined && !["twoBody", "j2", "numerical"].includes(satellite.propagator)) throw new RangeError("Satellite propagator must be twoBody, j2 or numerical");
    if (satellite.forceModel !== undefined) validateNumericalForceModel(satellite.forceModel);
    if (satellite.centralBody !== undefined && satellite.centralBody !== "earth" && satellite.centralBody !== "moon") throw new RangeError("Satellite centralBody must be earth or moon");
    const periapsisM = satellite.ephemeris ? Infinity : satellite.orbit.semiMajorAxisM * (1 - satellite.orbit.eccentricity);
    if (satellite.centralBody === "moon") {
      if (satellite.tle !== undefined || satellite.propagator !== "numerical") throw new RangeError("Moon-centred satellites need the numerical propagator");
      if (satellite.forceModel !== undefined && !satellite.forceModel.moonGravity) throw new RangeError("Moon-centred satellites need Moon gravity in the force model");
      if (periapsisM <= MOON_RADIUS_M) throw new RangeError("Orbit periapsis must be above the Moon's mean radius");
    } else if (satellite.tle === undefined && periapsisM <= WGS84_SEMI_MAJOR_AXIS_M) {
      throw new RangeError("Orbit periapsis must be above Earth's WGS84 equatorial radius");
    }
    if (!Array.isArray(satellite.sensors) || satellite.sensors.length > 16) throw new RangeError("Satellite sensors must be an array with at most 16 payloads");
    for (const sensor of satellite.sensors) { validateSensor(sensor); identity(sensor); validateExtensionFields(sensor, `Sensor ${sensor.id}`); }
    if (satellite.shape !== undefined) validateVehicleShape(satellite.shape, `Satellite ${satellite.id} shape`);
    if (satellite.bus !== undefined) validateBus(satellite.bus);
    if (satellite.propulsion !== undefined) validatePropulsion(satellite.propulsion);
    validateManeuvers(satellite);
  }
  for (const station of mission.stations) {
    identity(station);
    object(station.position, "Station position");
    if (station.body !== undefined && station.body !== "earth" && station.body !== "moon") throw new RangeError(`Station ${station.id} body must be earth or moon`);
    if (station.body !== "moon") geodeticToEcef(station.position);
    inRange(station.position.heightM, 0, Number.MAX_VALUE, "Station heightM");
    inRange(station.position.minimumElevationRad, 0, Math.PI / 2, "Station minimumElevationRad");
    if (station.rf !== undefined) validateGroundRadio(station.rf);
  }
  for (const mover of mission.movers ?? []) {
    identity(mover);
    validateColor(mover.color);
    validateMover(mover);
    if (mover.body !== undefined && mover.body !== "earth" && mover.body !== "moon") throw new RangeError(`Mover ${mover.id} body must be earth or moon`);
  }
  if (mission.controlLoop !== undefined) validateControlLoop(mission.controlLoop, mission);
  for (const asset of [...mission.groups, ...mission.satellites, ...mission.stations, ...(mission.movers ?? [])]) validateAssetDescription(asset, `${asset.id}`);
  validateUserFrames(mission);
  // Constellations drawn as points: their members are made from the block, never listed.
  const pointGroups = new Set(mission.groups.filter(group => group.megaconstellation !== undefined).map(group => group.id));
  for (const group of mission.groups) {
    if (group.megaconstellation === undefined) continue;
    validateMegaconstellation(group.megaconstellation, `Constellation ${group.id} megaconstellation`);
    if (group.walker !== undefined) throw new RangeError(`Constellation ${group.id} cannot have both walker and megaconstellation`);
  }
  // A constellation's members orbit its body.
  const bodies = new Map(mission.groups.map(group => [group.id, groupBody(group)]));
  const lunarCounts = new Map<string, number>();
  for (const group of mission.groups) {
    if (group.centralBody !== undefined && group.centralBody !== "earth" && group.centralBody !== "moon") throw new RangeError(`Constellation ${group.id} centralBody must be earth or moon`);
    if (group.centralBody === "moon" && group.megaconstellation !== undefined) throw new RangeError(`Constellation ${group.id} is drawn as points, and points orbit Earth only`);
  }
  for (const satellite of mission.satellites) {
    // A trajectory table flies where its frame says; it is not held to the constellation's body.
    if (satellite.groupId === null || satellite.ephemeris) continue;
    const body = bodies.get(satellite.groupId);
    if (body === "moon") lunarCounts.set(satellite.groupId, (lunarCounts.get(satellite.groupId) ?? 0) + 1);
    if (body !== undefined && satelliteBody(satellite) !== body) throw new RangeError(`Satellite ${satellite.id} orbits ${BODY_NAME[satelliteBody(satellite)]}, but its constellation ${satellite.groupId} orbits ${BODY_NAME[body]}`);
  }
  for (const [groupId, count] of lunarCounts) if (count > MAX_LUNAR_CONSTELLATION) throw new RangeError(`Constellation ${groupId} has ${count} satellites around the Moon; the limit is ${MAX_LUNAR_CONSTELLATION}`);
  const listed = pointGroups.size ? mission.satellites.find(satellite => satellite.groupId !== null && pointGroups.has(satellite.groupId)) : undefined;
  if (listed) throw new RangeError(`Constellation ${listed.groupId} is drawn as points (megaconstellation), so it cannot also list satellites such as ${listed.id}`);
  validateMegaconstellationTotal(mission);
  validateStudy(mission, ids);
}

/**
 * A generated constellation: the block is well formed, its member template is valid, and the
 * group's members are the ones it makes (same ids, same order). Members' other fields may have
 * been edited.
 */
function validateWalkerGroup(mission: Mission, group: ConstellationGroup): void {
  const where = `Constellation ${group.id} walker`;
  const spec = group.walker!;
  object(spec, where);
  if (spec.pattern !== undefined && spec.pattern !== "delta" && spec.pattern !== "star") throw new RangeError(`${where} pattern must be delta or star`);
  for (const key of ["total", "planes", "altitudeM", "inclinationRad"] as const) if (typeof spec[key] !== "number") throw new RangeError(`${where} needs ${key}`);
  for (const key of ["phasing", "raanRad", "epochUnixS"] as const) if (spec[key] !== undefined && typeof spec[key] !== "number") throw new RangeError(`${where} ${key} must be a number`);
  const geometry = walkerGeometry(spec, mission.epochUnixS);
  validateWalkerGeometry(geometry, where);
  const member = spec.member;
  if (member !== undefined) {
    object(member, `${where} member`);
    if (member.color !== undefined) validateColor(member.color);
    if (member.sensors !== undefined) {
      if (!Array.isArray(member.sensors) || member.sensors.length > 16) throw new RangeError(`${where} member sensors must be an array with at most 16 payloads`);
      const sensorIds = new Set<string>();
      for (const sensor of member.sensors) {
        validateSensor(sensor);
        validateLabel(sensor.id, `${where} member sensor id`, 64);
        if (sensorIds.has(sensor.id)) throw new RangeError(`${where} member has two sensors with id ${sensor.id}`);
        sensorIds.add(sensor.id);
      }
    }
  }
  const members = mission.satellites.filter(satellite => satellite.groupId === group.id);
  const mismatch = members.length !== geometry.total ? members.length : members.findIndex((satellite, index) => satellite.id !== walkerMemberId(group.id, index));
  if (members.length !== geometry.total || mismatch !== -1) {
    throw new RangeError(`${where} makes ${geometry.total} satellites (${walkerMemberId(group.id, 0)} … ${walkerMemberId(group.id, geometry.total - 1)}), but the constellation has ${members.length}${members.length === geometry.total ? ` and ${members[mismatch]!.id} is out of place` : ""}. Remove its satellites from the file to have them generated.`);
  }
}

/** Study fields: prose, events, view, and cases that must each still produce a valid scenario. */
function validateStudy(mission: Mission, assetIds: ReadonlySet<string>): void {
  if (mission.study !== undefined) validateStudyInfo(mission.study);
  if (mission.events !== undefined) validateStudyEvents(mission.events, assetIds);
  if (mission.view !== undefined) validateStudyView(mission.view, assetIds);
  if (mission.parameters !== undefined) validateStudyParameters(mission.parameters);
  if (mission.sweep !== undefined) validateSweepSetup(mission.sweep);
  const cases = resolveStudyCases(mission.cases, mission.parameters);
  if (mission.activeCase !== undefined && !cases.some(item => item.id === mission.activeCase)) throw new RangeError(`activeCase names an unknown case: ${mission.activeCase}`);
  for (const item of cases) {
    let variant: Mission;
    try { variant = applyStudyCase(mission, item); } catch (error) { throw new RangeError(`case ${item.id}: ${error instanceof Error ? error.message : String(error)}`); }
    const { cases: _cases, analyses: _analyses, activeCase: _active, parameters: _parameters, sweep: _sweep, ...plain } = variant;
    try { validateMission(plain); } catch (error) { throw new RangeError(`case ${item.id} does not produce a valid scenario: ${error instanceof Error ? error.message : String(error)}`); }
  }
  // Each choice a parameter offers (or a range's two ends) must give a valid scenario on its own.
  for (const parameter of mission.parameters ?? []) {
    for (const value of parameterTestValues(parameter)) {
      const where = `parameter ${parameter.id} = ${JSON.stringify(value)}`;
      let variant: Mission;
      try { variant = applyStudyCase(mission, { id: parameter.id, name: parameter.label, assignments: [parameterAssignment(parameter, value)] }); } catch (error) { throw new RangeError(`${where}: ${error instanceof Error ? error.message : String(error)}`); }
      const { cases: _cases, analyses: _analyses, activeCase: _active, parameters: _parameters, sweep: _sweep, ...plain } = variant;
      try { validateMission(plain); } catch (error) { throw new RangeError(`${where} does not produce a valid scenario: ${error instanceof Error ? error.message : String(error)}`); }
    }
  }
  if (mission.analyses !== undefined) validateStudyAnalyses(mission.analyses, mission, new Set(cases.map(item => item.id)));
}

export function cloneMission(mission: Mission): Mission {
  return {
    ...(mission.$schema !== undefined ? { $schema: mission.$schema } : {}),
    version: mission.version, name: mission.name, epochUnixS: mission.epochUnixS,
    groups: mission.groups.map(group => ({ id: group.id, name: group.name, color: group.color, ...(group.sensorColor ? { sensorColor: group.sensorColor } : {}), ...(group.trailColor ? { trailColor: group.trailColor } : {}), ...(group.network ? { network: { ...group.network, storeForward: { ...group.network.storeForward }, interConstellationLinks: group.network.interConstellationLinks.map(link => ({ ...link })), ...(group.network.rf ? { rf: { ...group.network.rf } } : {}) } } : {}), ...(group.busModel ? { busModel: true } : {}), ...(group.walker ? { walker: JSON.parse(JSON.stringify(group.walker)) as ConstellationWalker } : {}), ...(group.megaconstellation ? { megaconstellation: { ...group.megaconstellation } } : {}), ...(group.centralBody === "moon" ? { centralBody: group.centralBody } : {}), ...describedAsset(group) })),
    satellites: mission.satellites.map(satellite => ({
      id: satellite.id, name: satellite.name, color: satellite.color, groupId: satellite.groupId,
      orbit: satellite.orbit ? { ...satellite.orbit } : ephemerisDisplayOrbit(satellite.ephemeris!),
      // The table is shared, not copied: it can be large and is never edited in place.
      ...(satellite.ephemeris ? { ephemeris: { ...satellite.ephemeris } } : {}),
      ...(satellite.propagator ? { propagator: satellite.propagator } : {}),
      ...(satellite.centralBody === "moon" ? { centralBody: satellite.centralBody } : {}),
      ...(satellite.forceModel ? { forceModel: { ...satellite.forceModel } } : {}),
      ...(satellite.tle ? { tle: { ...satellite.tle } } : {}),
      sensors: satellite.sensors.map(sensor => ({ id: sensor.id, name: sensor.name, ...(sensor.payload ? { payload: { ...sensor.payload } } : {}), geometry: { ...sensor.geometry }, pointing: { ...sensor.pointing }, ...(sensor.slew ? { slew: sensor.slew.map(step => ({ ...step, pointing: { ...step.pointing } })) } : {}), ...(sensor.constraints ? { constraints: { ...sensor.constraints, ...(sensor.constraints.expressionGate ? { expressionGate: { ...sensor.constraints.expressionGate } } : {}) } } : {}), ...(sensor.advanced ? { advanced: { ...sensor.advanced, gsd: { ...sensor.advanced.gsd }, rf: { ...sensor.advanced.rf }, custom: { ...sensor.advanced.custom } } } : {}), ...extensionFields(sensor) })),
      ...(satellite.shape ? { shape: { ...satellite.shape } } : {}),
      ...(satellite.bus ? { bus: cloneBus(satellite.bus) } : {}),
      ...(satellite.propulsion ? { propulsion: { ...satellite.propulsion } } : {}),
      ...(satellite.maneuvers ? { maneuvers: satellite.maneuvers.map(cloneManeuver) } : {}),
      ...describedAsset(satellite),
    })),
    stations: mission.stations.map(station => ({ id: station.id, name: station.name, position: { ...station.position }, ...(station.body === "moon" ? { body: "moon" as const } : {}), ...(station.rf ? { rf: { ...station.rf } } : {}), ...describedAsset(station) })),
    movers: (mission.movers ?? []).map(mover => ({ ...mover, waypoints: mover.waypoints.map(waypoint => ({ ...waypoint })) })),
    ...(mission.controlLoop ? { controlLoop: cloneControlLoop(mission.controlLoop) } : {}),
    ...(mission.frames ? { frames: mission.frames.map(cloneUserFrame) } : {}),
    ...cloneStudyFields(mission),
    ...extensionFields(mission),
  };
}

export function parseMission(text: string): Mission {
  if (typeof text !== "string" || text.length > MAX_MISSION_JSON_LENGTH) throw new RangeError("Mission JSON exceeds the size limit");
  let value: unknown;
  try { value = JSON.parse(text); } catch { throw new RangeError("Mission file is not valid JSON"); }
  // A generated constellation's members are usually not in the file; make them first, so
  // analyses, events and cases can refer to them.
  const mission = migrateConstellationBodies(expandGenerators(value as Mission));
  validateMission(mission);
  return migrateBusModel(cloneMission(mission));
}

/**
 * Files written before constellations carried `busModel` stored a bus on every satellite.
 * A constellation whose members carry a bus is treated as having bus modelling enabled.
 */
function migrateBusModel(mission: Mission): Mission {
  if (!mission.groups.some(group => group.busModel === undefined && mission.satellites.some(item => item.groupId === group.id && item.bus))) return mission;
  return { ...mission, groups: mission.groups.map(group => group.busModel === undefined && mission.satellites.some(item => item.groupId === group.id && item.bus) ? { ...group, busModel: true } : group) };
}

export function serializeMission(mission: Mission): string {
  validateMission(mission);
  return JSON.stringify(compactGenerated(cloneMission(mission)), null, 2);
}

// Missions are immutable values (edits produce a new object), so each one is validated once
// rather than on every snapshot: with 10,000 satellites validation was a fifth of a frame.
const validatedMissions = new WeakSet<Mission>();

/** The point below a satellite is worked out when read: one readout of one satellite uses it, and with 10,000 it was a third of a frame. */
class SatelliteAt implements SatelliteSnapshot {
  readonly id: string;
  readonly eci: SatelliteSnapshot["eci"];
  readonly ecef: SatelliteSnapshot["ecef"];
  constructor(id: string, eci: SatelliteSnapshot["eci"]) {
    this.id = id;
    this.eci = eci;
    this.ecef = eciToEcef(eci);
    validateEcefPosition(this.ecef.positionM);
  }
  get subSatellite(): GeodeticPosition { return ecefToGeodetic(this.ecef.positionM); }
}

export function simulateMission(mission: Mission, timeUnixS: number): MissionSnapshot {
  if (!validatedMissions.has(mission)) {
    validateMission(mission);
    validatedMissions.add(mission);
  }
  finite(timeUnixS, "timeUnixS");
  return {
    timeUnixS, earthAngleRad: earthRotationAngle(timeUnixS),
    satellites: mission.satellites.map(satellite => new SatelliteAt(satellite.id, propagateSatellite(satellite, timeUnixS))),
    stations: mission.stations.map(station => {
      const { ecefPositionM, eciPositionM } = sitePosition(station.position, siteBody(station), timeUnixS);
      return { id: station.id, ecefPositionM, eciPositionM };
    }),
    movers: (mission.movers ?? []).map(mover => {
      const { position, headingRad } = moverPosition(mover, timeUnixS);
      const { ecefPositionM, eciPositionM } = sitePosition(position, siteBody(mover), timeUnixS);
      return { id: mover.id, position, headingRad, ecefPositionM, eciPositionM };
    }),
  };
}

// Resolves a "track" pointing targetId to its ECI position by propagating the
// mission at the requested time. Returns null for unknown targets.
export function missionTargetResolver(mission: Mission): SensorTargetResolver {
  const satellites = new Map(mission.satellites.map(asset => [asset.id, asset]));
  const stations = new Map(mission.stations.map(asset => [asset.id, asset]));
  const movers = new Map((mission.movers ?? []).map(asset => [asset.id, asset]));
  return (targetId, timeUnixS) => {
    const satellite = satellites.get(targetId);
    if (satellite) return propagateSatellite(satellite, timeUnixS).positionM;
    const station = stations.get(targetId);
    if (station) return sitePosition(station.position, siteBody(station), timeUnixS).eciPositionM;
    const mover = movers.get(targetId);
    if (mover) return sitePosition(moverPosition(mover, timeUnixS).position, siteBody(mover), timeUnixS).eciPositionM;
    return null;
  };
}

const snapshotSatellites = new WeakMap<MissionSnapshot, ReadonlyMap<string, SatelliteSnapshot>>();
function satellitesById(snapshot: MissionSnapshot): ReadonlyMap<string, SatelliteSnapshot> {
  let found = snapshotSatellites.get(snapshot);
  if (!found) snapshotSatellites.set(snapshot, found = new Map(snapshot.satellites.map(satellite => [satellite.id, satellite])));
  return found;
}

// Resolves a "track" pointing targetId from a precomputed snapshot's positions.
export function snapshotTargetResolver(snapshot: MissionSnapshot): SensorTargetResolver {
  return (targetId) => {
    const satellite = satellitesById(snapshot).get(targetId);
    if (satellite) return satellite.eci.positionM;
    const station = snapshot.stations.find(asset => asset.id === targetId);
    if (station) return station.eciPositionM;
    const mover = snapshot.movers.find(asset => asset.id === targetId);
    if (mover) return mover.eciPositionM;
    return null;
  };
}
