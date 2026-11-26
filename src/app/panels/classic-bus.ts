// Satellite bus editor and live power/thermal readout in the Properties tab.
import { createDefaultBus, type BusPropagator, type BusReadout } from "../../core/spacecraft/bus.ts";
import { busChartSampleCount, releaseBusPropagator, selectedBusPropagator } from "./bus-cache.ts";
import { orbitalPeriod } from "../../core/propagation/orbit.ts";
import type { AttitudeProfile, SatelliteAsset, SatelliteBus, SolarArray, Vector3 } from "../../core/types.ts";
import type { ClassicContext } from "../classic-context.ts";
import { element, errorText, input, readNumber, select, text } from "../dom.ts";
import { maneuverTimeline } from "../../core/maneuvers/propulsion.ts";
import { eclipseBands, maneuverOverlays } from "./maneuver-timeline-view.ts";
import { StripChart, type Point } from "./strip-chart.ts";

const KELVIN = 273.15;
const CHART_REFRESH_MS = 1000;

type AttitudePreset = "yawSteer" | "lvlh" | "sun" | "inertial";
const PRESETS: Record<AttitudePreset, { label: string; profile: AttitudeProfile }> = {
  yawSteer: { label: "Nadir, yaw-steered", profile: { mode: "alignConstrain", primaryBody: [0, 0, 1], primaryTarget: "nadir", secondaryBody: [1, 0, 0], secondaryTarget: "sun" } },
  lvlh: { label: "Nadir, LVLH", profile: { mode: "alignConstrain", primaryBody: [0, 0, 1], primaryTarget: "nadir", secondaryBody: [1, 0, 0], secondaryTarget: "velocity" } },
  sun: { label: "Sun-pointing", profile: { mode: "alignConstrain", primaryBody: [0, 0, -1], primaryTarget: "sun", secondaryBody: [0, 1, 0], secondaryTarget: "antiOrbitNormal" } },
  inertial: { label: "Inertial", profile: { mode: "inertial", quaternion: [0, 0, 0, 1] } },
};

function presetOf(attitude: AttitudeProfile): AttitudePreset | "custom" {
  const key = JSON.stringify(attitude);
  for (const [name, preset] of Object.entries(PRESETS)) if (JSON.stringify(preset.profile) === key) return name as AttitudePreset;
  return "custom";
}

function setField(id: string, value: number): void {
  const node = input(id);
  if (document.activeElement !== node) node.value = String(Number(value.toPrecision(6)));
}

function driveAxis(array: SolarArray): Vector3 {
  if (array.axisBody) return array.axisBody;
  const [x, y, z] = array.normalBody;
  const length = Math.hypot(x, y, z);
  // Any body axis perpendicular to the cell normal: Y unless the normal is along Y.
  return Math.abs(y / length) < 0.9 ? [0, 1, 0] : [1, 0, 0];
}

function orthogonalize(axis: Vector3, normal: Vector3): Vector3 {
  const n = Math.hypot(...normal);
  const unitNormal: Vector3 = [normal[0] / n, normal[1] / n, normal[2] / n];
  const projection = axis[0] * unitNormal[0] + axis[1] * unitNormal[1] + axis[2] * unitNormal[2];
  return [axis[0] - projection * unitNormal[0], axis[1] - projection * unitNormal[1], axis[2] - projection * unitNormal[2]];
}

export function initClassicBus(context: ClassicContext): void {
  const events = { signal: context.signal };
  const chart = new StripChart(element<HTMLCanvasElement>("bus-chart"), { stripHeight: 62, signal: context.signal, onSeek: t => context.setSimulationTime(t) });
  let lastChartMs = -Infinity;
  let chartKey = "";

  const selectedSatellite = (): SatelliteAsset | undefined => {
    const id = context.getSelection().satelliteId;
    return context.getMission().satellites.find(asset => asset.id === id);
  };
  const replaceBus = (bus: SatelliteBus | undefined, message: string): void => {
    const mission = context.getMission();
    const asset = selectedSatellite();
    if (!asset) throw new RangeError("Select a satellite first");
    const { bus: _old, ...rest } = asset;
    const updated: SatelliteAsset = bus ? { ...rest, bus } : rest;
    context.commitMission({ ...mission, satellites: mission.satellites.map(item => item.id === asset.id ? updated : item) }, message);
  };

  function populate(): void {
    const asset = selectedSatellite();
    const bus = asset?.bus;
    element("bus-none").style.display = bus ? "none" : "block";
    if (!bus) {
      const group = context.getMission().groups.find(item => item.id === asset?.groupId);
      element("btn-bus-add").style.display = group?.busModel ? "" : "none";
      text("bus-none-text", group?.busModel ? "No solar arrays, radiator or battery modeled."
        : group ? `Low-complexity satellite: no bus modeled. Turn on Bus model in ${group.name}'s constellation properties to model attitude, power and thermal.`
        : "Low-complexity satellite: no bus modeled. Bus models are enabled per constellation.");
    }
    element("bus-config").style.display = bus ? "block" : "none";
    element("bus-status-fieldset").style.display = bus ? "block" : "none";
    if (!bus) return;
    select("prop-bus-attitude").value = presetOf(bus.attitude);
    setField("prop-bus-az", (bus.attitudeOffset?.azimuthRad ?? 0) * 180 / Math.PI);
    setField("prop-bus-el", (bus.attitudeOffset?.elevationRad ?? 0) * 180 / Math.PI);
    const array = bus.solarArrays[0];
    select("prop-bus-array-tracking").value = array?.tracking ?? "singleAxis";
    setField("prop-bus-array-area", array?.areaM2 ?? 0.4);
    setField("prop-bus-array-eff", (array?.efficiency ?? 0.28) * 100);
    setField("prop-bus-battery", bus.power.batteryCapacityWh);
    setField("prop-bus-soc0", bus.power.initialStateOfCharge * 100);
    setField("prop-bus-load", bus.power.loadW);
    const radiator = bus.radiators[0];
    setField("prop-bus-rad-area", radiator?.areaM2 ?? 0.5);
    setField("prop-bus-rad-eps", radiator?.emissivity ?? 0.85);
    setField("prop-bus-heatcap", bus.thermal.heatCapacityJPerK / 1000);
    setField("prop-bus-temp0", bus.thermal.initialTemperatureK - KELVIN);
    const uniform = bus.solarArrays.every(item => item.areaM2 === array?.areaM2 && item.efficiency === array?.efficiency && item.tracking === array?.tracking);
    input("prop-bus-array-area").title = uniform ? "Area of each solar array wing" : "Wings differ; editing applies this value to every wing";
    chartKey = "";
  }

  const applyBus = (): void => {
    const bus = selectedSatellite()?.bus;
    if (!bus) throw new RangeError("Select a satellite with a bus first");
    const preset = select("prop-bus-attitude").value;
    const tracking = select("prop-bus-array-tracking").value === "fixed" ? "fixed" : "singleAxis";
    const areaM2 = readNumber("prop-bus-array-area");
    const efficiency = readNumber("prop-bus-array-eff") / 100;
    const defaults = createDefaultBus();
    const solarArrays = (bus.solarArrays.length ? bus.solarArrays : defaults.solarArrays).map((array): SolarArray => {
      const { axisBody: _axis, ...rest } = array;
      const axisBody = orthogonalize(driveAxis(array), array.normalBody);
      return { ...rest, areaM2, efficiency, tracking, ...(tracking === "singleAxis" || array.axisBody ? { axisBody } : {}) };
    });
    const radiator = bus.radiators[0] ?? defaults.radiators[0]!;
    const azimuthRad = readNumber("prop-bus-az") * Math.PI / 180;
    const elevationRad = readNumber("prop-bus-el") * Math.PI / 180;
    const next: SatelliteBus = {
      attitude: preset in PRESETS ? PRESETS[preset as AttitudePreset].profile : bus.attitude,
      ...(azimuthRad || elevationRad ? { attitudeOffset: { azimuthRad, elevationRad } } : {}),
      solarArrays,
      radiators: [{ ...radiator, areaM2: readNumber("prop-bus-rad-area"), emissivity: readNumber("prop-bus-rad-eps") }, ...bus.radiators.slice(1)],
      power: { ...bus.power, batteryCapacityWh: readNumber("prop-bus-battery"), initialStateOfCharge: readNumber("prop-bus-soc0") / 100, loadW: readNumber("prop-bus-load") },
      thermal: { heatCapacityJPerK: readNumber("prop-bus-heatcap") * 1000, initialTemperatureK: readNumber("prop-bus-temp0") + KELVIN },
    };
    replaceBus(next, "Bus updated (attitude, arrays, battery, radiator). SoC and temperature integrate from the mission epoch.");
  };
  const attempt = (action: () => void): void => {
    try { action(); } catch (error) { context.report(errorText(error)); populate(); }
  };
  for (const id of ["prop-bus-az", "prop-bus-el", "prop-bus-attitude", "prop-bus-array-tracking", "prop-bus-array-area", "prop-bus-array-eff", "prop-bus-battery", "prop-bus-soc0", "prop-bus-load", "prop-bus-rad-area", "prop-bus-rad-eps", "prop-bus-heatcap", "prop-bus-temp0"]) {
    element(id).addEventListener("change", () => attempt(applyBus), events);
  }
  element("btn-bus-add").addEventListener("click", () => attempt(() => replaceBus(createDefaultBus(), "Default bus added: two Sun-tracking wings, +Y radiator, 200 Wh battery, yaw-steered nadir attitude.")), events);
  element("btn-bus-offset-reset").addEventListener("click", () => attempt(() => {
    const bus = selectedSatellite()?.bus;
    if (!bus) throw new RangeError("Select a satellite with a bus first");
    const { attitudeOffset: _offset, ...rest } = bus;
    replaceBus(rest, "Attitude offset cleared");
  }), events);
  element("btn-bus-remove").addEventListener("click", () => attempt(() => replaceBus(undefined, "Bus removed")), events);

  const table = element<HTMLTableElement>("bus-status");
  function row(label: string, value: string, warn = false): HTMLTableRowElement {
    const tr = document.createElement("tr");
    const th = document.createElement("th");
    th.textContent = label;
    const td = document.createElement("td");
    td.textContent = value;
    if (warn) td.className = "warn";
    tr.append(th, td);
    return tr;
  }
  const celsius = (kelvin: number): string => `${(kelvin - KELVIN).toFixed(1)} °C`;
  const watts = (value: number): string => `${value.toFixed(1)} W`;

  function renderStatus(asset: SatelliteAsset & { bus: SatelliteBus }, readout: BusReadout | null): void {
    const fill = element("bus-soc-fill");
    if (!readout) {
      table.replaceChildren(row("State", "Before mission epoch"));
      fill.style.width = "0";
      return;
    }
    const environment = readout.environment;
    const preset = presetOf(asset.bus.attitude);
    const light = environment.illumination >= 1 ? "Sunlit" : environment.illumination <= 0 ? "Umbra" : `Penumbra ${(environment.illumination * 100).toFixed(0)}%`;
    const battery = readout.shedW > 0 ? `Full, shed ${watts(readout.shedW)}`
      : readout.batteryPowerW > 0 ? `+${watts(readout.batteryPowerW)} charge`
      : readout.batteryPowerW < 0 ? `${watts(readout.batteryPowerW)} discharge` : "Idle";
    const soc = readout.stateOfCharge;
    const incidence = environment.arrays.map(array => `${(Math.acos(Math.min(1, array.surface.sunIncidenceCos)) / Math.PI * 180).toFixed(0)}°`).join(" / ");
    table.replaceChildren(
      row("Attitude", (preset === "custom" ? "Custom" : PRESETS[preset].label) + (asset.bus.attitudeOffset ? ` ${(asset.bus.attitudeOffset.azimuthRad * 180 / Math.PI).toFixed(0)}°/${(asset.bus.attitudeOffset.elevationRad * 180 / Math.PI).toFixed(0)}°` : "")),
      row("Lighting", light),
      row("β angle", `${(environment.betaAngleRad * 180 / Math.PI).toFixed(1)}°`),
      row("Array output", watts(environment.generatedW)),
      row("Sun incidence", incidence || "—"),
      row("Load served", `${watts(readout.servedLoadW)} / ${watts(readout.loadW)}`, readout.servedLoadW < readout.loadW),
      row("Battery", battery),
      row("State of charge", `${(soc * 100).toFixed(1)}% (${readout.batteryEnergyWh.toFixed(0)} Wh)`, soc < 0.2),
      row("Bus temperature", celsius(readout.busTemperatureK), readout.busTemperatureK < KELVIN - 10 || readout.busTemperatureK > KELVIN + 40),
      row("Bus dissipation", watts(readout.busDissipationW)),
      row("Radiator out / in", `${watts(readout.radiatorRejectionW)} / ${watts(readout.radiatorAbsorbedW)}`),
      row("Array temps", readout.arrayTemperaturesK.map(celsius).join(" / ") || "—"),
    );
    fill.style.width = `${(soc * 100).toFixed(1)}%`;
    fill.style.background = soc < 0.2 ? "#c00000" : soc < 0.4 ? "#c08000" : "#008000";
  }

  function renderChart(asset: SatelliteAsset & { bus: SatelliteBus }, propagator: BusPropagator, nowUnixS: number): void {
    const periodS = asset.tle ? 5400 : orbitalPeriod(asset.orbit.semiMajorAxisM);
    const spanS = Math.min(2 * periodS, 2 * 86400);
    const from = Math.max(nowUnixS, propagator.startUnixS);
    const samples = propagator.sample(from, from + spanS, busChartSampleCount(spanS));
    if (samples.length < 2) { chart.clear(); return; }
    const at = (value: (sample: BusReadout) => number): Point[] => samples.map(sample => [sample.timeUnixS, value(sample)] as const);
    const overlays = asset.maneuvers?.length && !asset.tle ? maneuverOverlays(maneuverTimeline(asset)) : { bands: [], markers: [] };
    chart.render({
      title: `Power & Thermal — ${asset.name}`,
      from, to: from + spanS, now: nowUnixS,
      bands: [...eclipseBands(samples), ...overlays.bands],
      markers: overlays.markers,
      strips: [
        { label: "Battery SoC", floor: 0, ceiling: 1, minSpan: 0.1, format: v => `${(v * 100).toFixed(0)}%`,
          thresholds: [{ value: 0.2, color: "#c00000", label: "20%" }],
          series: [{ label: "SoC", color: "#008000", points: at(s => s.stateOfCharge), fill: true }] },
        { label: "Power", include: [0], minSpan: 10, format: v => `${v.toFixed(0)} W`,
          series: [
            { label: "Array", color: "#c08000", points: at(s => s.environment.generatedW), fill: true },
            { label: "Load", color: "#0040c0", points: at(s => s.loadW) },
          ] },
        { label: "Bus temp", minSpan: 4, format: v => `${v.toFixed(Math.abs(v) < 10 ? 1 : 0)}°`,
          series: [{ label: "Bus", color: "#c00000", points: at(s => s.busTemperatureK - KELVIN) }] },
      ],
    });
    const minSoc = Math.min(...samples.map(sample => sample.stateOfCharge));
    const temps = samples.map(sample => sample.busTemperatureK - KELVIN);
    element("bus-chart-caption").textContent = `Next ${spanS >= 2 * periodS - 1 ? "2 orbits" : "48 h"} · min SoC ${(minSoc * 100).toFixed(0)}% · bus ${Math.min(...temps).toFixed(1)}…${Math.max(...temps).toFixed(1)} °C · eclipse shaded · click to jump`;
  }

  function update(): void {
    if (element("props-satellite").style.display === "none") return;
    const asset = selectedSatellite();
    releaseBusPropagator(asset?.bus ? asset.id : null);
    if (!asset?.bus) return;
    const withBus = asset as SatelliteAsset & { bus: SatelliteBus };
    try {
      const mission = context.getMission();
      const propagator = selectedBusPropagator(mission, withBus);
      const now = context.getTimeUnixS();
      renderStatus(withBus, propagator.readoutAt(now));
      const wall = performance.now();
      const key = `${asset.id}|${JSON.stringify([withBus.bus, asset.orbit, asset.maneuvers])}`;
      if (key !== chartKey || wall - lastChartMs >= CHART_REFRESH_MS) {
        renderChart(withBus, propagator, now);
        chartKey = key;
        lastChartMs = wall;
      }
    } catch (error) {
      table.replaceChildren(row("Error", errorText(error), true));
    }
  }

  context.subscribe(event => {
    if (event === "selection") releaseBusPropagator(context.getSelection().satelliteId);
    if (event !== "time") populate();
    update();
  });
  // The design panel decides when the satellite page is visible; follow its clicks.
  element("object-tree")?.addEventListener("click", () => queueMicrotask(() => { populate(); update(); }), events);
  populate();
}
