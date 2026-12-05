// Propulsion editor, maneuver planner and live propellant / battery readout in the
// Properties tab (satellite page). Maneuvers are stored as goals on the satellite and
// resolved by src/core/maneuvers/propulsion.ts; the bus model draws electric-thruster power, so
// battery depletion during low-thrust arcs shows up here and in Power & Thermal Status.
import type { BusPropagator, BusReadout } from "../../core/spacecraft/bus.ts";
import { busChartSampleCount, selectedBusPropagator } from "./bus-cache.ts";
import { EARTH_MU_M3_S2 } from "../../core/constants.ts";
import { searchLambertTransfer } from "../../core/maneuvers/maneuvers-impulsive.ts";
import { propagateMeanElementsJ2 } from "../../core/maneuvers/maneuvers-lowthrust.ts";
import { orbitalPeriod } from "../../core/propagation/orbit.ts";
import { createDefaultPropulsion, ManeuverTimeline, maneuverTimeline, STANDARD_GRAVITY_MPS2 } from "../../core/maneuvers/propulsion.ts";
import { impulsiveReachableDomain, lowThrustReachableDomain, reachableSurfaceTriangles, type ReachableDomain } from "../../core/maneuvers/reachability.ts";
import type { Maneuver, OrbitalElements, PropulsionSystem, SatelliteAsset, SatelliteBus } from "../../core/types.ts";
import type { ClassicContext } from "../classic-context.ts";
import { element, errorText, input, readNumber, readUtc, select } from "../dom.ts";
import type { OrbitViewer } from "../viewer/viewer.ts";
import { maneuverOverlays } from "./maneuver-timeline-view.ts";
import { StripChart, type Strip } from "./strip-chart.ts";

const DEG = Math.PI / 180;
const CHART_REFRESH_MS = 1000;
const SOC_SPAN_LIMIT_S = 2 * 86400;
const KIND_LABEL: Record<Maneuver["kind"], string> = {
  deltaV: "Δv burn", coplanarTransfer: "Transfer", planeChange: "Plane change", lambert: "Lambert rdv", lowThrust: "Low-thrust rdv",
  qLaw: "Q-law transfer", lunarTransfer: "Lunar transfer",
};

function propagateMeanElementsJ2Or(phase: { elements: OrbitalElements; propagator: "j2" | "twoBody" }, timeUnixS: number): OrbitalElements {
  if (phase.propagator === "j2") return propagateMeanElementsJ2(phase.elements, timeUnixS);
  const n = Math.sqrt(EARTH_MU_M3_S2 / phase.elements.semiMajorAxisM ** 3);
  return { ...phase.elements, meanAnomalyRad: phase.elements.meanAnomalyRad + n * (timeUnixS - phase.elements.epochUnixS), epochUnixS: timeUnixS };
}

function setField(id: string, value: number): void {
  const node = input(id);
  if (document.activeElement !== node) node.value = String(Number(value.toPrecision(6)));
}

function utcInput(timeUnixS: number): string {
  return new Date(Math.round(timeUnixS) * 1000).toISOString().slice(0, 19);
}

function duration(seconds: number): string {
  const s = Math.abs(seconds);
  if (s < 3600) return `${(s / 60).toFixed(0)} min`;
  if (s < 2 * 86400) return `${(s / 3600).toFixed(1)} h`;
  return `${(s / 86400).toFixed(1)} d`;
}

export function initClassicManeuvers(context: ClassicContext, getViewer: () => OrbitViewer | undefined): void {
  const events = { signal: context.signal };
  const chart = new StripChart(element<HTMLCanvasElement>("prop-chart"), { stripHeight: 70, signal: context.signal, onSeek: t => context.setSimulationTime(t) });
  let lastChartMs = -Infinity;
  let chartKey = "";

  const selectedSatellite = (): SatelliteAsset | undefined => {
    const id = context.getSelection().satelliteId;
    return context.getMission().satellites.find(asset => asset.id === id);
  };
  const replaceSatellite = (update: (asset: SatelliteAsset) => SatelliteAsset, message: string): void => {
    const mission = context.getMission();
    const asset = selectedSatellite();
    if (!asset) throw new RangeError("Select a satellite first");
    const updated = update(asset);
    context.commitMission({ ...mission, satellites: mission.satellites.map(item => item.id === asset.id ? updated : item) }, message);
  };

  // ---------------------------------------------------------------- form
  function showKindFields(): void {
    const kind = select("mnv-kind").value;
    for (const node of document.querySelectorAll<HTMLElement>("[data-mnv-kinds]")) {
      node.style.display = (node.dataset.mnvKinds ?? "").split(" ").includes(kind) ? "" : "none";
    }
    const manual = select("mnv-target").value === "manual";
    for (const node of document.querySelectorAll<HTMLElement>("[data-mnv-manual]")) node.style.display = manual ? "" : "none";
    element("mnv-start-label").textContent = kind === "lambert" || kind === "lowThrust" ? "Departure (UTC):" : kind === "deltaV" ? "Burn time (UTC):" : "Earliest start (UTC):";
    const hints: Record<string, string> = {
      deltaV: "Chemical burn in the radial / along-track / orbit-normal frame.",
      coplanarTransfer: "Two chemical burns through a 180° transfer ellipse; keeps the orbit plane.",
      planeChange: "One chemical burn at the line of nodes; keeps a and e.",
      lambert: "Two chemical burns; meets the target's position and velocity at arrival.",
      lowThrust: "Electric thruster, closed-form J2 transfer (B, C, A, coast + E, C, A arcs). Needs days to weeks.",
      qLaw: "Electric thruster, Q-law: each orbit flies the fixed steering law that closes on the target a, e, i fastest; off in eclipse. Ends when the target is reached.",
      lunarTransfer: "Electric thruster: Q-law spiral phased with the Moon, encounter and capture under Earth-Moon-Sun gravity, then Q-law to the lunar orbit above (Moon-centred a, e, i). Works at 0.5–1.5 mm/s² thrust/mass (1 mm/s²: thrust in mN = mass in kg) and takes about 6 km/s from GEO, 7 from GTO, 10.5 from LEO, so size the tank with margin. The encounter is sensitive: if a well-sized transfer misses, nudge the thrust 10–20% or the start a few days.",
    };
    element("mnv-hint").textContent = hints[kind] ?? "";
    swapQLawTarget(kind);
  }

  // Q-law and lunar transfers share the a, e, i fields, but a geocentric target (GEO by default)
  // is meaningless as a Moon-centred orbit: each kind keeps its own values.
  const qLawTargets: Record<string, { a: string; e: string; i: string }> = {
    lunarTransfer: { a: "4000", e: "0.1", i: "90" },
  };
  let qLawKind = "qLaw";
  function swapQLawTarget(kind: string): void {
    if ((kind !== "qLaw" && kind !== "lunarTransfer") || kind === qLawKind) return;
    qLawTargets[qLawKind] = { a: input("mnv-q-a").value, e: input("mnv-q-e").value, i: input("mnv-q-i").value };
    const next = qLawTargets[kind];
    if (next) { input("mnv-q-a").value = next.a; input("mnv-q-e").value = next.e; input("mnv-q-i").value = next.i; }
    qLawKind = kind;
  }

  function populateTargets(asset: SatelliteAsset): void {
    const node = select("mnv-target");
    const previous = node.value;
    const others = context.getMission().satellites.filter(item => item.id !== asset.id && !item.tle);
    node.replaceChildren(...others.map(item => new Option(item.name, item.id)), new Option("Manual elements", "manual"));
    node.value = [...node.options].some(option => option.value === previous) ? previous : node.options[0]!.value;
  }

  function populate(): void {
    const asset = selectedSatellite();
    const propulsion = asset?.propulsion;
    element("prop-none").style.display = propulsion ? "none" : "block";
    element("prop-config").style.display = propulsion ? "block" : "none";
    // Maneuvers are flown on the analytic (J2 / two-body) propagators. Keep the section
    // visible for TLE and numerical satellites and say why it is unavailable, rather than
    // hiding it, so planned maneuvers never disappear silently.
    element("mnv-fieldset").style.display = asset ? "block" : "none";
    const blocked = asset?.tle ? "TLE satellites follow SGP4; maneuvers need orbital elements." : asset?.propagator === "numerical" ? `Numerical propagation ignores maneuvers${asset.maneuvers?.length ? ` (${asset.maneuvers.length} planned, not flown)` : ""}.` : "";
    element("mnv-unavailable").hidden = !blocked;
    element("mnv-unavailable-text").textContent = blocked;
    element("btn-mnv-use-j2").hidden = Boolean(asset?.tle);
    element("mnv-editor").setAttribute("aria-disabled", blocked ? "true" : "false");
    for (const control of element("mnv-editor").querySelectorAll<HTMLInputElement | HTMLSelectElement | HTMLButtonElement>("input, select, button, textarea")) control.disabled = Boolean(blocked);
    element("prop-status-fieldset").style.display = propulsion ? "block" : "none";
    if (!asset) return;
    if (propulsion) {
      setField("prop-dry", propulsion.dryMassKg);
      setField("prop-propellant", propulsion.propellantMassKg);
      setField("prop-chem-isp", propulsion.chemicalIspS);
      setField("prop-ep-thrust", propulsion.electricThrustN * 1000);
      setField("prop-ep-isp", propulsion.electricIspS);
      setField("prop-ep-power", propulsion.electricPowerW);
    }
    populateTargets(asset);
    const now = context.getTimeUnixS();
    const start = input("mnv-start");
    if (document.activeElement !== start && !start.value) start.value = utcInput(now + 600);
    const orbit = asset.orbit;
    if (!input("mnv-a").value) {
      setField("mnv-a", orbit.semiMajorAxisM / 1000 + 100);
      setField("mnv-e", orbit.eccentricity);
      setField("mnv-w", orbit.argumentOfPeriapsisRad / DEG);
      setField("mnv-i", orbit.inclinationRad / DEG);
      setField("mnv-raan", orbit.raanRad / DEG);
      setField("mnv-t-a", orbit.semiMajorAxisM / 1000 + 20);
      setField("mnv-t-e", Math.max(0.001, orbit.eccentricity));
      setField("mnv-t-i", orbit.inclinationRad / DEG);
      setField("mnv-t-raan", orbit.raanRad / DEG);
      setField("mnv-t-argp", orbit.argumentOfPeriapsisRad / DEG);
      setField("mnv-t-m", 0);
      setField("mnv-duration", 1);
    }
    renderList(asset);
    showKindFields();
    chartKey = "";
  }

  function renderList(asset: SatelliteAsset): void {
    const table = element<HTMLTableElement>("mnv-list");
    const list = asset.maneuvers ?? [];
    if (!list.length) {
      const tr = document.createElement("tr");
      const td = document.createElement("td");
      td.textContent = "No maneuvers planned.";
      td.style.color = "#808080";
      tr.append(td);
      table.replaceChildren(tr);
      return;
    }
    const timeline = maneuverTimeline(asset);
    table.replaceChildren(...timeline.maneuvers.map(item => {
      const tr = document.createElement("tr");
      const th = document.createElement("th");
      th.textContent = `${item.name} (${KIND_LABEL[item.kind]})`;
      const td = document.createElement("td");
      td.textContent = item.status === "planned"
        ? `${utcInput(item.startUnixS).replace("T", " ")} · ${item.deltaVMps.toFixed(1)} m/s · ${item.propellantKg.toFixed(2)} kg · ${item.message}`
        : `Skipped: ${item.message}`;
      if (item.status === "skipped") td.className = "skipped";
      const remove = document.createElement("button");
      remove.className = "btn";
      remove.textContent = "×";
      remove.title = "Remove maneuver";
      remove.addEventListener("click", () => attempt(() => replaceSatellite(sat => {
        const rest = (sat.maneuvers ?? []).filter(m => m.id !== item.id);
        const { maneuvers: _m, ...base } = sat;
        return rest.length ? { ...base, maneuvers: rest } : base;
      }, `Maneuver ${item.name} removed`)), events);
      const cell = document.createElement("td");
      cell.append(remove);
      tr.append(th, td, cell);
      return tr;
    }));
  }

  const readPropulsion = (): PropulsionSystem => ({
    dryMassKg: readNumber("prop-dry"), propellantMassKg: readNumber("prop-propellant"), chemicalIspS: readNumber("prop-chem-isp"),
    electricThrustN: readNumber("prop-ep-thrust") / 1000, electricIspS: readNumber("prop-ep-isp"), electricPowerW: readNumber("prop-ep-power"),
  });

  function readTarget(asset: SatelliteAsset, departureUnixS: number): OrbitalElements {
    const source = select("mnv-target").value;
    if (source !== "manual") {
      const target = context.getMission().satellites.find(item => item.id === source);
      if (!target) throw new RangeError("Pick a target satellite");
      // Snapshot of the target's mean elements at departure (after any of its own maneuvers
      // up to then); later target maneuvers are not followed.
      if (target.tle || target.propagator === "numerical") throw new RangeError("Target must use the two-body or J2 propagator");
      if ((asset.propagator ?? "j2") !== (target.propagator ?? "j2")) throw new RangeError("Chaser and target must use the same propagator");
      return propagateMeanElementsJ2Or(maneuverTimeline(target).elementsAt(departureUnixS), departureUnixS);
    }
    return {
      semiMajorAxisM: readNumber("mnv-t-a") * 1000, eccentricity: readNumber("mnv-t-e"), inclinationRad: readNumber("mnv-t-i") * DEG,
      raanRad: readNumber("mnv-t-raan") * DEG, argumentOfPeriapsisRad: readNumber("mnv-t-argp") * DEG, meanAnomalyRad: readNumber("mnv-t-m") * DEG,
      epochUnixS: departureUnixS,
    };
  }

  function readManeuver(asset: SatelliteAsset): Maneuver {
    const kind = select("mnv-kind").value as Maneuver["kind"];
    const start = readUtc("mnv-start");
    const count = (asset.maneuvers?.length ?? 0) + 1;
    const name = input("mnv-name").value.trim() || `${KIND_LABEL[kind]} ${count}`;
    const id = `mnv-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
    switch (kind) {
      case "deltaV": return { id, name, kind, timeUnixS: start, deltaVRtnMps: [readNumber("mnv-dv-r"), readNumber("mnv-dv-t"), readNumber("mnv-dv-n")] };
      case "coplanarTransfer": return { id, name, kind, earliestUnixS: start, semiMajorAxisM: readNumber("mnv-a") * 1000, eccentricity: readNumber("mnv-e"), argumentOfPeriapsisRad: readNumber("mnv-w") * DEG };
      case "planeChange": return { id, name, kind, earliestUnixS: start, inclinationRad: readNumber("mnv-i") * DEG, raanRad: readNumber("mnv-raan") * DEG };
      case "lambert": case "lowThrust": {
        const arrival = start + readNumber("mnv-duration") * 3600;
        return { id, name, kind, departureUnixS: start, arrivalUnixS: arrival, target: readTarget(asset, start) };
      }
      case "qLaw": case "lunarTransfer":
        return {
          id, name, kind, startUnixS: start, maxDurationS: readNumber("mnv-q-days") * 86400,
          target: { semiMajorAxisM: readNumber("mnv-q-a") * 1000, eccentricity: readNumber("mnv-q-e"), inclinationRad: readNumber("mnv-q-i") * DEG },
        };
    }
  }

  function addManeuver(): void {
    const asset = selectedSatellite();
    if (!asset) throw new RangeError("Select a satellite first");
    const maneuver = readManeuver(asset);
    const candidate: SatelliteAsset = { ...asset, propulsion: asset.propulsion ?? createDefaultPropulsion(), maneuvers: [...(asset.maneuvers ?? []), maneuver] };
    // Resolve before committing so an infeasible goal is reported instead of stored.
    const resolved = new ManeuverTimeline(candidate).maneuvers.find(item => item.id === maneuver.id)!;
    if (resolved.status === "skipped") throw new RangeError(`${maneuver.name}: ${resolved.message}`);
    replaceSatellite(() => candidate, `${maneuver.name} planned: ${resolved.deltaVMps.toFixed(1)} m/s, ${resolved.propellantKg.toFixed(2)} kg propellant${asset.propulsion ? "" : " (default propulsion added)"}`);
    input("mnv-name").value = "";
  }

  function optimizeLambert(): void {
    const asset = selectedSatellite();
    if (!asset) throw new RangeError("Select a satellite first");
    const start = readUtc("mnv-start");
    const period = orbitalPeriod(asset.orbit.semiMajorAxisM);
    const { elements: chaser, propagator } = maneuverTimeline(asset).elementsAt(start);
    const target = readTarget(asset, start);
    const best = searchLambertTransfer(chaser, target, {
      departureStartUnixS: start, departureEndUnixS: start + 86400, minTimeOfFlightS: 0.2 * period, maxTimeOfFlightS: 1.5 * period,
      departureSteps: 96, timeOfFlightSteps: 40, propagator,
    });
    if (!best) throw new RangeError("No Lambert solution found in the next day");
    input("mnv-start").value = utcInput(best.departureUnixS);
    setField("mnv-duration", (best.arrivalUnixS - best.departureUnixS) / 3600);
    context.report(`Cheapest Lambert rendezvous in the next day: ${best.totalDeltaVMps.toFixed(1)} m/s, departing ${utcInput(best.departureUnixS)} UTC. Press Add maneuver to plan it.`);
  }

  const attempt = (action: () => void): void => {
    try { action(); } catch (error) { context.report(errorText(error)); populate(); }
  };
  for (const id of ["prop-dry", "prop-propellant", "prop-chem-isp", "prop-ep-thrust", "prop-ep-isp", "prop-ep-power"]) {
    element(id).addEventListener("change", () => attempt(() => replaceSatellite(asset => ({ ...asset, propulsion: readPropulsion() }), "Propulsion updated; maneuvers re-solved against the new mass and thrust.")), events);
  }
  element("btn-mnv-use-j2").addEventListener("click", () => attempt(() => replaceSatellite(asset => ({ ...asset, propagator: "j2" }), "Propagator set to J2 so planned maneuvers are flown.")), events);
  // Insert → Propulsion & Maneuvers: add default propulsion to the selected satellite if it
  // has none, then bring the section into view.
  context.registerAction("add-propulsion", () => attempt(() => {
    const asset = selectedSatellite();
    if (!asset) throw new RangeError("Select a satellite first, then choose Insert → Propulsion & Maneuvers.");
    context.showTab("properties");
    if (!asset.propulsion) replaceSatellite(item => ({ ...item, propulsion: createDefaultPropulsion() }), "Default propulsion added: 150 kg dry, 30 kg propellant, 220 s chemical, 20 mN / 1500 s / 400 W electric.");
    queueMicrotask(() => {
      const section = element("prop-config-fieldset");
      section.scrollIntoView({ block: "start", behavior: "smooth" });
      section.classList.remove("section-flash");
      void section.offsetWidth;
      section.classList.add("section-flash");
      input("prop-dry").focus({ preventScroll: true });
    });
  }));
  element("btn-prop-add").addEventListener("click", () => attempt(() => replaceSatellite(asset => ({ ...asset, propulsion: createDefaultPropulsion() }), "Default propulsion added: 150 kg dry, 30 kg propellant, 220 s chemical, 20 mN / 1500 s / 400 W electric.")), events);
  element("btn-prop-remove").addEventListener("click", () => attempt(() => replaceSatellite(asset => {
    const { propulsion: _p, maneuvers: _m, ...rest } = asset;
    return rest;
  }, "Propulsion and maneuvers removed")), events);
  element("mnv-kind").addEventListener("change", showKindFields, events);
  element("mnv-target").addEventListener("change", showKindFields, events);
  element("btn-mnv-add").addEventListener("click", () => {
    // Electric transfers take seconds to solve (longer when a miss is diagnosed): say so first.
    if (select("mnv-kind").value !== "qLaw" && select("mnv-kind").value !== "lunarTransfer") { attempt(addManeuver); return; }
    context.report("Solving the low-thrust transfer…");
    requestAnimationFrame(() => setTimeout(() => attempt(addManeuver), 0));
  }, events);
  element("btn-mnv-optimize").addEventListener("click", () => attempt(optimizeLambert), events);
  element("prop-chart-span").addEventListener("change", () => { chartKey = ""; update(); }, events);

  // ---------------------------------------------------------------- status
  const table = element<HTMLTableElement>("prop-status");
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

  function renderStatus(asset: SatelliteAsset & { propulsion: PropulsionSystem }, timeline: ManeuverTimeline, now: number, bus: BusReadout | null): void {
    const p = asset.propulsion;
    const mass = timeline.massAt(now);
    const propellant = timeline.propellantAt(now);
    const fraction = p.propellantMassKg > 0 ? propellant / p.propellantMassKg : 0;
    const dvChem = p.chemicalIspS * STANDARD_GRAVITY_MPS2 * Math.log(mass / timeline.dryMassKg);
    const dvElec = p.electricIspS * STANDARD_GRAVITY_MPS2 * Math.log(mass / timeline.dryMassKg);
    const thrust = timeline.thrustAt(now);
    const next = timeline.maneuvers.find(item => item.status === "planned" && item.endUnixS >= now);
    const planned = timeline.maneuvers.filter(item => item.status === "planned");
    const rows = [
      row("Mass", `${mass.toFixed(2)} kg (dry ${timeline.dryMassKg.toFixed(1)})`),
      row("Propellant", `${propellant.toFixed(2)} kg (${(fraction * 100).toFixed(1)}%)`, fraction < 0.1),
      row("Δv left", `${dvChem.toFixed(0)} m/s chemical or ${dvElec.toFixed(0)} m/s electric`),
      row("Thrust/mass", `${(p.electricThrustN / mass * 1000).toFixed(2)} mm/s² electric`),
      row("Thruster", thrust ? `Electric, ${thrust.law === "capture" ? "lunar capture" : `law ${thrust.law}`}, throttle ${(thrust.throttle * 100).toFixed(0)}%, ${thrust.powerW.toFixed(0)} W` : "Off"),
      row("Next maneuver", next ? (next.startUnixS > now ? `${next.name} in ${duration(next.startUnixS - now)}` : `${next.name} in progress, ends in ${duration(next.endUnixS - now)}`) : "None"),
      row("Plan total", `${planned.reduce((s, m) => s + m.deltaVMps, 0).toFixed(1)} m/s, ${planned.reduce((s, m) => s + m.propellantKg, 0).toFixed(2)} kg`),
    ];
    if (bus) {
      const unserved = bus.loadW - bus.servedLoadW;
      rows.push(
        row("Battery", `${(bus.stateOfCharge * 100).toFixed(1)}% (${bus.batteryEnergyWh.toFixed(0)} Wh)`, bus.stateOfCharge < 0.2),
        row("Power demand", `${bus.loadW.toFixed(0)} W (thruster ${bus.propulsionW.toFixed(0)} W) vs array ${bus.environment.generatedW.toFixed(0)} W`, unserved > 0.5),
      );
      if (unserved > 0.5) rows.push(row("Warning", `Battery empty: ${unserved.toFixed(0)} W unserved; the thruster would stall`, true));
    } else if (timeline.maneuvers.some(m => m.kind === "lowThrust")) {
      rows.push(row("Battery", "No bus modeled: thruster power not checked"));
    }
    const skipped = timeline.maneuvers.filter(item => item.status === "skipped").length;
    if (skipped) rows.push(row("Skipped", `${skipped} maneuver(s); see the list above`, true));
    table.replaceChildren(...rows);
    const fill = element("prop-fill");
    fill.style.width = `${(fraction * 100).toFixed(1)}%`;
    fill.style.background = fraction < 0.1 ? "#c00000" : fraction < 0.25 ? "#c08000" : "#c06000";
  }

  function chartSpan(asset: SatelliteAsset, timeline: ManeuverTimeline, now: number): { from: number; to: number; label: string } {
    const period = orbitalPeriod(asset.orbit.semiMajorAxisM);
    const mode = select("prop-chart-span").value;
    if (mode === "day") return { from: now, to: now + 86400, label: "Next 24 h" };
    if (mode === "plan") {
      const planned = timeline.maneuvers.filter(m => m.status === "planned");
      if (planned.length) {
        const from = Math.min(now, planned[0]!.startUnixS - period);
        const to = Math.max(now + period, ...planned.map(m => m.endUnixS + period));
        return { from, to, label: "Whole plan" };
      }
    }
    return { from: now, to: now + 2 * period, label: "Next 2 orbits" };
  }

  function renderChart(asset: SatelliteAsset & { propulsion: PropulsionSystem }, timeline: ManeuverTimeline, now: number, bus: BusPropagator | null, missionEpoch: number): void {
    const { from, to, label } = chartSpan(asset, timeline, now);
    const span = to - from;
    const count = 400;
    // Sample densely enough to resolve impulsive steps, and add points either side of every burn.
    const times = Array.from({ length: count }, (_, k) => from + span * k / (count - 1));
    for (const interval of timeline.thrustIntervals()) {
      for (const t of [interval.startUnixS - 1e-3, interval.startUnixS, interval.endUnixS, interval.endUnixS + 1e-3]) if (t > from && t < to) times.push(t);
    }
    times.sort((a, b) => a - b);
    const overlays = maneuverOverlays(timeline);
    const strips: Strip[] = [{
      label: "Propellant", floor: 0, minSpan: Math.max(0.2, asset.propulsion.propellantMassKg * 0.02), format: v => `${v.toFixed(v < 10 ? 1 : 0)} kg`,
      thresholds: asset.propulsion.propellantMassKg > 0 ? [{ value: asset.propulsion.propellantMassKg * 0.1, color: "#c00000", label: "10%" }] : [],
      series: [{ label: "Propellant", color: "#c06000", points: times.map(t => [t, timeline.propellantAt(t)] as const), fill: true }],
    }];
    const electric = timeline.thrustIntervals().some(i => i.kind === "electric" && i.endUnixS > from && i.startUnixS < to);
    if (electric) {
      strips.push({ label: "Thruster", floor: 0, include: [0, asset.propulsion.electricPowerW], format: v => `${v.toFixed(0)} W`, weight: 0.6,
        series: [{ label: "Thruster power", color: "#8000c0", points: times.map(t => [t, timeline.thrustAt(t)?.powerW ?? 0] as const), fill: true }] });
    }
    let socNote = "";
    if (bus && span <= SOC_SPAN_LIMIT_S) {
      const socFrom = Math.max(from, missionEpoch);
      if (to > socFrom) {
        strips.push({ label: "Battery SoC", floor: 0, ceiling: 1, minSpan: 0.1, format: v => `${(v * 100).toFixed(0)}%`,
          thresholds: [{ value: 0.2, color: "#c00000", label: "20%" }],
          series: [{ label: "SoC", color: "#008000", points: bus.sample(socFrom, to, busChartSampleCount(to - socFrom)).map(r => [r.timeUnixS, r.stateOfCharge] as const) }] });
      }
    } else if (bus) socNote = " · SoC shown for spans ≤ 48 h";
    chart.render({ title: `Propellant & Power — ${asset.name}`, from, to, now, strips, bands: overlays.bands, markers: overlays.markers });
    element("prop-chart-caption").textContent = `${label} · ▼ chemical burns · purple: electric thrust${socNote} · click to jump`;
  }

  function update(): void {
    if (element("props-satellite").style.display === "none") return;
    const asset = selectedSatellite();
    if (!asset?.propulsion) return;
    const withProp = asset as SatelliteAsset & { propulsion: PropulsionSystem };
    try {
      const mission = context.getMission();
      const timeline = maneuverTimeline(asset);
      const now = context.getTimeUnixS();
      const busPropagator = asset.bus ? selectedBusPropagator(mission, asset as SatelliteAsset & { bus: SatelliteBus }) : null;
      renderStatus(withProp, timeline, now, busPropagator?.readoutAt(now) ?? null);
      const wall = performance.now();
      const key = `${asset.id}|${JSON.stringify([asset.propulsion, asset.maneuvers, asset.bus])}|${select("prop-chart-span").value}`;
      if (key !== chartKey || wall - lastChartMs >= CHART_REFRESH_MS) {
        renderChart(withProp, timeline, now, busPropagator, mission.epochUnixS);
        chartKey = key;
        lastChartMs = wall;
      }
    } catch (error) {
      table.replaceChildren(row("Error", errorText(error), true));
    }
  }

  // ---------------------------------------------------------------- reachability overlay
  const REACH_REFRESH_MS = 500;
  const EARTH_RADIUS_M = 6378137;
  let reachKey = "";
  let lastReachMs = -Infinity;
  const reachTable = element<HTMLTableElement>("reach-status");
  const altitudeKm = (r: number): string => `${((r - EARTH_RADIUS_M) / 1000).toFixed(0)} km`;
  const envelope = (domain: ReachableDomain): { min: number; max: number } => {
    let min = Infinity, max = -Infinity;
    domain.innerM.forEach(r => { if (Number.isFinite(r)) min = Math.min(min, r); });
    domain.outerM.forEach(r => { if (Number.isFinite(r)) max = Math.max(max, r); });
    return { min, max };
  };

  function updateReachability(force = false): void {
    const showImpulsive = input("reach-impulsive").checked;
    const showLowThrust = input("reach-lowthrust").checked;
    const asset = selectedSatellite();
    const viewer = getViewer();
    if (!asset?.propulsion || asset.tle || asset.propagator === "numerical" || (!showImpulsive && !showLowThrust)) {
      if (reachKey !== "off") { viewer?.setReachability(null); reachTable.replaceChildren(); reachKey = "off"; }
      return;
    }
    if (!viewer) return;
    const wall = performance.now();
    if (!force && wall - lastReachMs < REACH_REFRESH_MS) return;
    const now = context.getTimeUnixS();
    const timeline = maneuverTimeline(asset);
    const { elements } = timeline.elementsAt(now);
    const mass = timeline.massAt(now);
    const p = asset.propulsion;
    const ratio = Math.max(1, mass / timeline.dryMassKg);
    const dvChem = p.chemicalIspS * STANDARD_GRAVITY_MPS2 * Math.log(ratio);
    const dvElec = p.electricThrustN > 0 ? p.electricIspS * STANDARD_GRAVITY_MPS2 * Math.log(ratio) : 0;
    // The domain depends on the orbit's shape/plane and the budget, not on the phase.
    const round = (x: number, q: number): number => Math.round(x / q);
    const key = JSON.stringify([asset.id, showImpulsive, showLowThrust, round(elements.semiMajorAxisM, 100), round(elements.eccentricity, 1e-4),
      round(elements.inclinationRad, 1e-3), round(elements.raanRad, 1e-3), round(elements.argumentOfPeriapsisRad, 1e-3), round(dvChem, 0.5), round(dvElec, 2)]);
    lastReachMs = wall;
    if (key === reachKey && !force) return;
    reachKey = key;
    const surfaces: { trianglesM: Float32Array; color: string; opacity: number }[] = [];
    const rows: HTMLTableRowElement[] = [];
    if (showImpulsive) {
      const domain = impulsiveReachableDomain(elements, dvChem);
      const { min, max } = envelope(domain);
      surfaces.push({ trianglesM: reachableSurfaceTriangles(domain, "outer", EARTH_RADIUS_M), color: "#ff8000", opacity: 0.16 });
      surfaces.push({ trianglesM: reachableSurfaceTriangles(domain, "inner", EARTH_RADIUS_M), color: "#ffb060", opacity: 0.12 });
      rows.push(row("Chemical reach", Number.isFinite(min) ? `${dvChem.toFixed(0)} m/s: altitude ${altitudeKm(Math.max(min, EARTH_RADIUS_M))}–${domain.escape ? "escape" : altitudeKm(max)}, ±${(domain.betaMaxRad / DEG).toFixed(2)}° off plane` : `${dvChem.toFixed(0)} m/s: no reach`));
    }
    if (showLowThrust) {
      const domain = lowThrustReachableDomain(elements, dvElec);
      const { min, max } = envelope(domain);
      surfaces.push({ trianglesM: reachableSurfaceTriangles(domain, "outer", EARTH_RADIUS_M), color: "#2080ff", opacity: 0.12 });
      surfaces.push({ trianglesM: reachableSurfaceTriangles(domain, "inner", EARTH_RADIUS_M), color: "#60a0ff", opacity: 0.10 });
      rows.push(row("Electric reach", Number.isFinite(min) ? `${dvElec.toFixed(0)} m/s: altitude ${altitudeKm(Math.max(min, EARTH_RADIUS_M))}–${domain.escape ? "escape" : altitudeKm(max)}, Δi up to ${(domain.betaMaxRad / DEG).toFixed(1)}°` : `${dvElec.toFixed(0)} m/s: no reach`));
    }
    viewer?.setReachability(surfaces);
    reachTable.replaceChildren(...rows);
  }
  for (const id of ["reach-impulsive", "reach-lowthrust"]) element(id).addEventListener("change", () => attempt(() => updateReachability(true)), events);

  context.subscribe(event => {
    if (event !== "time") populate();
    update();
    try { updateReachability(event !== "time"); } catch (error) { context.report(errorText(error)); }
  });
  element("object-tree")?.addEventListener("click", () => queueMicrotask(() => { populate(); update(); }), events);
  populate();
}
