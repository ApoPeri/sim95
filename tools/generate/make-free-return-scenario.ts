// Regenerates examples/free-return.json and its cinematic tour, web/public/cinematics/free-return.json.
//
// The showcase: a crewed capsule launched from Pad 39A at sunset on 3 March 2027, flown from
// first principles through ascent, parking orbit, translunar injection, a free-return loop past
// the lunar far side and a ballistic entry into the ocean (tools/generate/free-return.ts solves
// the launch time, coast and burn so the Moon's gravity bends the path home on its own). Around
// it: 42,600 broadband satellites in five shells, a 66-satellite polar laser mesh, three GEO
// relays, an orbital station, a pair of lunar relays and a lander at the south pole, the Deep
// Space Network, a recovery ship and an airliner, all networked live.
//   node tools/generate/make-free-return-scenario.ts
import { readFileSync, writeFileSync } from "node:fs";
import { DEG_TO_RAD, EARTH_MU_M3_S2, WGS84_SEMI_MAJOR_AXIS_M } from "../../src/core/constants.ts";
import { MOON_GM_M3_S2, MOON_RADIUS_M, moonPositionEciM } from "../../src/core/environment/moon.ts";
import { moonPoleEci, selenographicToMoonFixed } from "../../src/core/environment/moon-orientation.ts";
import { ecefVectorToEci, eciVectorToEcef } from "../../src/core/frames/frames.ts";
import { ecefToGeodetic, geodeticToEcef } from "../../src/core/frames/geodesy.ts";
import { elementsFromState } from "../../src/core/propagation/orbit.ts";
import { expandGenerators } from "../../src/core/scenario/generators.ts";
import { createDefaultConstellationNetwork, parseMission, serializeMission, simulateMission } from "../../src/core/scenario/mission.ts";
import type { Vector3 } from "../../src/core/types.ts";
import { parseCinematicScript } from "../../src/core/view/cinematic-script.ts";
import { resolveCameraShot } from "../../src/core/view/cinematic-timeline.ts";
import {
  add, altitude, ASCENT, bodiesAt, coast, cross, dot, earthSpin, flyAscent, flyEntry, gravity, measureFlyby, norm, rk4, row, scale,
  sub, tliBurn, unit, type Row, type State,
} from "./free-return.ts";

const deg = DEG_TO_RAD;

// --- Solve the free return ------------------------------------------------------------------------
// Launch time (seconds after the reference midnight), coast in the parking orbit before TLI, and
// TLI burn time: solved by Nelder–Mead for a 7,500 km far-side perilune and a 40 km vacuum
// perigee on return (an entry flight-path angle of about −6°). The start point came from a grid
// search over a day of launch times; re-solving from it takes about a minute. Solve again after any
// change to the Moon's position or the Earth's rotation: the return is very sensitive to both.
const reference = Date.parse(process.env.REF ?? "2027-03-03T00:00:00Z") / 1000;
const guess = process.env.GUESS ? JSON.parse(process.env.GUESS) as number[] : [82028.03, 5796.89, 1240.91];
const RETURN_PERIGEE_M = Number(process.env.PERIGEE ?? 40e3);
const PERILUNE_M = Number(process.env.PERILUNE ?? 7500e3);

const CAPSULE_OFFSET_M = 42; // capsule centre above the vehicle centre, along its axis
const SEPARATION_AFTER_TLI_S = 1200;
// Axis of a stacked vehicle as the viewer draws it: along the velocity relative to the ground,
// or straight up while it stands still.
const axisOf = (s: State): Vector3 => {
  const vRel = sub(s.v, earthSpin(s.r));
  return norm(vRel) > 1 ? unit(vRel) : unit(s.r);
};
/** The capsule as it leaves the stack: 42 m ahead on the axis, pushed off at 0.6 m/s. */
const separate = (stack: State): State => ({ t: stack.t, r: add(stack.r, axisOf(stack), CAPSULE_OFFSET_M), v: add(stack.v, unit(stack.v), 0.6) });
const fullyFly = (x: number[]) => {
  const ascent = flyAscent(reference + x[0]!);
  const parked = coast(ascent.insertion, ascent.insertion.t + x[1]!, false);
  const { end, deltaVMps } = tliBurn(parked, x[2]!);
  const stackAtSeparation = coast(end, end.t + SEPARATION_AFTER_TLI_S, true);
  return { ascent, parked, end, deltaVMps, flyby: measureFlyby(separate(stackAtSeparation)) };
};
const cost = (x: number[]) => {
  const f = fullyFly(x).flyby;
  return ((f.periluneAltM - PERILUNE_M) / 500e3) ** 2 + ((f.returnPerigeeAltM - RETURN_PERIGEE_M) / 10e3) ** 2;
};
function nelderMead(f: (x: number[]) => number, x0: number[], steps: number[], iterations: number): number[] {
  let simplex = [x0, ...x0.map((_, i) => x0.map((v, j) => v + (i === j ? steps[i]! : 0)))].map(x => ({ x, y: f(x) }));
  const n = x0.length;
  for (let k = 0; k < iterations; k++) {
    simplex.sort((a, b) => a.y - b.y);
    const c = x0.map((_, j) => simplex.slice(0, n).reduce((s, p) => s + p.x[j]!, 0) / n);
    const worst = simplex[n]!;
    const at = (t: number) => c.map((v, j) => v + t * (worst.x[j]! - v));
    const r = { x: at(-1), y: 0 }; r.y = f(r.x);
    if (r.y < simplex[0]!.y) { const e = { x: at(-2), y: 0 }; e.y = f(e.x); simplex[n] = e.y < r.y ? e : r; }
    else if (r.y < simplex[n - 1]!.y) simplex[n] = r;
    else {
      const ct = { x: at(0.5), y: 0 }; ct.y = f(ct.x);
      if (ct.y < worst.y) simplex[n] = ct;
      else simplex = simplex.map((p, i) => {
        if (i === 0) return p;
        const x = p.x.map((v, j) => simplex[0]!.x[j]! + 0.5 * (v - simplex[0]!.x[j]!));
        return { x, y: f(x) };
      });
    }
  }
  simplex.sort((a, b) => a.y - b.y);
  return simplex[0]!.x;
}
const solution = process.argv.includes("--solve") ? nelderMead(cost, guess, [120, 30, 0.5], 120) : guess;
if (process.argv.includes("--solve")) console.log(`solved: [${solution.map(v => v.toFixed(2)).join(", ")}], cost ${cost(solution).toFixed(3)}`);

// --- Fly it, recording the tables ------------------------------------------------------------------
const { ascent, parked } = fullyFly(solution);
const launchUnixS = ascent.rows[0]![0];
const epochUnixS = Math.floor((launchUnixS - 3600) / 60) * 60;

const stageRows: Row[] = [];
const capsuleRows: Row[] = [];
const events: { t: number; label: string; assetId?: string; notes?: string }[] = [];

const pushStacked = (s: State) => {
  stageRows.push(row(s));
  capsuleRows.push(row({ ...s, r: add(s.r, axisOf(s), CAPSULE_OFFSET_M) }));
};

// On the pad: an Earth-fixed point, written in ECI. The table reaches back 31 days before the
// epoch, hourly, then every 30 s from the epoch, because the viewer draws a trail back up to 30
// days (an orbit's worth of the capsule's month-long osculating period at lunar distance), and
// before its first row an ECI table coasts two-body: from a pad state, straight into the Earth.
const padEcef = eciVectorToEcef([ascent.rows[0]![1], ascent.rows[0]![2], ascent.rows[0]![3]], launchUnixS);
for (let t = epochUnixS - 31 * 86400; t < launchUnixS - 0.5; t += t < epochUnixS ? 3600 : 30) {
  const r = ecefVectorToEci(padEcef, t);
  pushStacked({ t, r, v: earthSpin(r) });
}
for (const r of ascent.rows) pushStacked({ t: r[0], r: [r[1], r[2], r[3]], v: [r[4], r[5], r[6]] });
events.push({ t: launchUnixS, label: "Liftoff", assetId: "launcher", notes: "Pad 39A, Kennedy Space Center" });
for (const e of ascent.events) events.push({ t: e.t, label: e.label, assetId: "launcher" });
events.push({ t: launchUnixS + 128, label: "Booster and core stage separation", assetId: "launcher" });

// Parking orbit, then TLI with the stack.
let s = ascent.insertion;
let nextRow = s.t + 20;
s = coast(s, parked.t, false, st => { if (st.t >= nextRow) { pushStacked(st); nextRow = st.t + 20; } });
pushStacked(s);
const tliStart = s.t;
let nextBurnRow = s.t + 10;
const burn = tliBurn(s, solution[2]!, st => { if (st.t >= nextBurnRow) { pushStacked(st); nextBurnRow = st.t + 10; } });
s = burn.end;
pushStacked(s);
const tliEnd = s.t;
events.push({ t: tliStart, label: "Translunar injection burn", assetId: "launcher", notes: `${(solution[2]! / 60).toFixed(1)} min, ${(burn.deltaVMps / 1000).toFixed(2)} km/s` });
events.push({ t: tliEnd, label: "TLI cutoff: on course for the Moon", assetId: "capsule" });

// Coast together to separation, 20 minutes after cutoff.
const separation = tliEnd + SEPARATION_AFTER_TLI_S;
nextRow = s.t + 20;
s = coast(s, separation, true, st => { if (st.t >= nextRow) { pushStacked(st); nextRow = st.t + 20; } });
pushStacked(s);
events.push({ t: separation, label: "Capsule separates from the upper stage", assetId: "capsule" });

// The spent stage: a 90 s, 60 m/s retrograde disposal burn 40 minutes after separation, then it
// coasts on past the Moon. Its table runs six days; past that it coasts two-body.
const recordEvery = (st: State, rows: Row[], next: { t: number }) => {
  if (st.t < next.t) return;
  rows.push(row(st));
  const [moon] = bodiesAt(st.t);
  const near = Math.min(norm(st.r) - WGS84_SEMI_MAJOR_AXIS_M, norm(sub(st.r, moon)) - MOON_RADIUS_M);
  next.t = st.t + (near < 3000e3 ? 15 : near < 20_000e3 ? 60 : near < 60_000e3 ? 180 : 600);
};
{
  let st = { ...s };
  const next = { t: st.t + 20 };
  st = coast(st, separation + 2400, true, x => recordEvery(x, stageRows, next));
  const end = st.t + 90;
  while (st.t < end - 1e-9) {
    const h = Math.min(1, end - st.t);
    st = rk4(st, h, (t, r, v) => add(gravity(t, r, true), unit(v), -60 / 90));
    recordEvery(st, stageRows, next);
  }
  events.push({ t: separation + 2400, label: "Upper stage disposal burn", assetId: "launcher" });
  st = coast(st, separation + 6 * 86400, true, x => recordEvery(x, stageRows, next));
  stageRows.push(row(st));
}

// The capsule: from separation, 0.6 m/s apart, on to entry interface.
let capsule: State = separate(s);
const next = { t: capsule.t + 20 };
let perilune = { t: 0, d: Infinity };
let maxRange = { t: 0, r: 0 };
let losStart = 0;
const losWindows: [number, number][] = [];
const earthBlocked = (st: State): boolean => {
  // Is Earth's centre hidden behind the Moon, seen from the capsule?
  const [moon] = bodiesAt(st.t);
  const toEarth = scale(st.r, -1);
  const toMoon = sub(moon, st.r);
  const along = dot(toMoon, unit(toEarth));
  if (along <= 0 || along > norm(toEarth)) return false;
  return norm(sub(toMoon, scale(unit(toEarth), along))) < MOON_RADIUS_M;
};
capsule = coast(capsule, capsule.t + 14 * 86400, true, st => {
  recordEvery(st, capsuleRows, next);
  const [moon] = bodiesAt(st.t);
  const dm = norm(sub(st.r, moon));
  if (dm < perilune.d) perilune = { t: st.t, d: dm };
  if (norm(st.r) > maxRange.r) maxRange = { t: st.t, r: norm(st.r) };
  const blocked = earthBlocked(st);
  if (blocked && !losStart) losStart = st.t;
  if (!blocked && losStart) { losWindows.push([losStart, st.t]); losStart = 0; }
  return altitude(st) < 122e3 && st.t > perilune.t + 86400;
});
capsuleRows.push(row(capsule));
const entryInterface = capsule.t;

// Entry: 2 s rows through the plasma, 10 s under parachutes.
let lastEntryRow = capsule.t;
const entry = flyEntry(capsule, (st, phase) => {
  if (st.t - lastEntryRow >= (phase === "entry" ? 2 : 10)) { capsuleRows.push(row(st)); lastEntryRow = st.t; }
});
const splash = entry.splash;
const splashEcef = eciVectorToEcef(splash.r, splash.t);
const splashSite = ecefToGeodetic(splashEcef);
const splashGround = geodeticToEcef({ ...splashSite, heightM: 1.5 });
capsuleRows.push(row({ t: splash.t, r: ecefVectorToEci(splashGround, splash.t), v: earthSpin(ecefVectorToEci(splashGround, splash.t)) }));
const endUnixS = Math.ceil((splash.t + 4 * 3600) / 60) * 60;
for (let t = Math.ceil(splash.t / 60) * 60 + 60; t <= endUnixS; t += 300) {
  const r = ecefVectorToEci(splashGround, t);
  capsuleRows.push(row({ t, r, v: earthSpin(r) }));
}
for (const e of entry.events) events.push({ t: e.t, label: e.label, assetId: "capsule" });

// Peak deceleration over the entry rows.
let peakG = 0, peakGT = 0;
for (let i = 1; i < capsuleRows.length; i++) {
  const a = capsuleRows[i - 1]!, b = capsuleRows[i]!;
  if (a[0] < entryInterface || b[0] > splash.t) continue;
  const g = Math.hypot(b[4] - a[4], b[5] - a[5], b[6] - a[6]) / (b[0] - a[0]) / 9.80665;
  if (g > peakG) { peakG = g; peakGT = a[0]; }
}
const entrySpeed = (() => {
  const r = capsuleRows.find(x => x[0] >= entryInterface)!;
  return Math.hypot(r[4], r[5], r[6]);
})();

const periluneAltKm = (perilune.d - MOON_RADIUS_M) / 1000;
events.push({ t: perilune.t, label: `Perilune: ${Math.round(periluneAltKm).toLocaleString("en-US")} km above the far side`, assetId: "capsule" });
for (const [a, b] of losWindows) {
  events.push({ t: a, label: "Earth sets behind the Moon", assetId: "capsule", notes: "No direct line of sight to Earth: only the lunar relays can reach the crew" });
  events.push({ t: b, label: "Earthrise", assetId: "capsule" });
}
events.push({ t: maxRange.t, label: `Farthest from Earth: ${Math.round(maxRange.r / 1000).toLocaleString("en-US")} km`, assetId: "capsule" });
events.push({ t: peakGT, label: `Peak deceleration, ${peakG.toFixed(1)} g`, assetId: "capsule" });
events.sort((a, b) => a.t - b.t);

// --- The rest of the scenario --------------------------------------------------------------------
const durationS = endUnixS - epochUnixS;
const WEEK_S = 7 * 86400; // the longest window an analysis may cover
const station = (id: string, name: string, latDeg: number, lonDeg: number, heightM: number, role: string, minimumElevationDeg = 10, extra: Record<string, unknown> = {}) => ({
  id, name, role, ...extra, position: { latitudeRad: latDeg * deg, longitudeRad: lonDeg * deg, heightM, minimumElevationRad: minimumElevationDeg * deg },
});
const network = (overrides: Partial<ReturnType<typeof createDefaultConstellationNetwork>>) => ({ ...createDefaultConstellationNetwork(), ...overrides });

// Lunar relays: an elliptical frozen orbit (880 × 8,730 km, 13.2 h) with apolune over the south
// pole, its plane holding the lunar pole and facing Earth at perilune, half an orbit apart.
const periluneR = MOON_RADIUS_M + 880e3, apoluneR = MOON_RADIUS_M + 8730e3;
const relaySma = (periluneR + apoluneR) / 2;
const pole = moonPoleEci(perilune.t);
const southPole = scale(pole, -1);
const earthFromMoon = unit(scale(moonPositionEciM(perilune.t), -1));
const planeNormal = unit(sub(earthFromMoon, scale(pole, dot(earthFromMoon, pole))));
const apoluneSpeed = Math.sqrt(MOON_GM_M3_S2 * (2 / apoluneR - 1 / relaySma));
const relayPeriodS = 2 * Math.PI * Math.sqrt(relaySma ** 3 / MOON_GM_M3_S2);
// Elements at perilune time, wound back to the epoch by whole mean motion.
const relayAtPerilune = elementsFromState({ frame: "ECI", timeUnixS: perilune.t, positionM: scale(southPole, apoluneR), velocityMps: scale(unit(cross(planeNormal, southPole)), apoluneSpeed) }, MOON_GM_M3_S2);
const relayOrbit = (phase: number) => {
  const meanAnomaly = (Math.PI + phase - 2 * Math.PI * (perilune.t - epochUnixS) / relayPeriodS) % (2 * Math.PI);
  return { ...relayAtPerilune, meanAnomalyRad: (meanAnomaly + 2 * Math.PI) % (2 * Math.PI), epochUnixS };
};
const relayForceModel = {
  gravityDegree: 0, gravityOrder: 0, sunGravity: true, moonGravity: true, drag: false, solarRadiationPressure: true,
  massKg: 650, dragAreaM2: 0, dragCoefficient: 2.2, srpAreaM2: 8, reflectivityCoefficient: 1.4,
};
const shackleton = selenographicToMoonFixed(-89.67 * deg, 129.8 * deg, 1500, MOON_RADIUS_M).map(v => Math.round(v * 10) / 10);

// GEO data relays at three longitudes, as an inclined-zero circular orbit placed over each.
const geoRadius = 42164e3;
const geoOrbit = (lonDeg: number) => {
  const r = ecefVectorToEci(geodeticToEcef({ latitudeRad: 0, longitudeRad: lonDeg * deg, heightM: 0 }), epochUnixS);
  const u = unit([r[0], r[1], 0]);
  return { ...elementsFromState({ frame: "ECI", timeUnixS: epochUnixS, positionM: scale(u, geoRadius), velocityMps: scale([-u[1], u[0], 0], Math.sqrt(EARTH_MU_M3_S2 / geoRadius)) }), epochUnixS };
};

// An orbital station: 420 km, 51.6°, phased to pass near the Cape in the hour before launch.
const stationOrbit = { semiMajorAxisM: WGS84_SEMI_MAJOR_AXIS_M + 420e3, eccentricity: 0.0004, inclinationRad: 51.64 * deg, raanRad: 0, argumentOfPeriapsisRad: 0, meanAnomalyRad: 0, epochUnixS };
{
  // Point its plane so that at launch it is over the Atlantic north-east of the Cape.
  const target = ecefVectorToEci(geodeticToEcef({ latitudeRad: 36 * deg, longitudeRad: -68 * deg, heightM: 0 }), launchUnixS);
  const n = Math.sqrt(EARTH_MU_M3_S2 / stationOrbit.semiMajorAxisM ** 3);
  const dir = unit(target);
  const u = Math.asin(dir[2] / Math.sin(stationOrbit.inclinationRad)); // argument of latitude (ascending half)
  const ra = Math.atan2(dir[1], dir[0]);
  const dRa = Math.atan2(Math.cos(stationOrbit.inclinationRad) * Math.sin(u), Math.cos(u));
  stationOrbit.raanRad = ((ra - dRa) % (2 * Math.PI) + 2 * Math.PI) % (2 * Math.PI);
  stationOrbit.meanAnomalyRad = ((u - n * (launchUnixS - epochUnixS)) % (2 * Math.PI) + 2 * Math.PI) % (2 * Math.PI);
}

// The recovery ship holds station 25 km uprange of the splash point, closing on it after.
const offset = (latRad: number, lonRad: number, northM: number, eastM: number) => ({
  latitudeRad: latRad + northM / 6371e3, longitudeRad: lonRad + eastM / (6371e3 * Math.cos(latRad)),
});
const splashT = splash.t - epochUnixS;
const shipStart = offset(splashSite.latitudeRad, splashSite.longitudeRad, -9000, -22000);
const shipHold = offset(splashSite.latitudeRad, splashSite.longitudeRad, -6000, -14000);
const shipAlongside = offset(splashSite.latitudeRad, splashSite.longitudeRad, -150, -120);
const helo = (dn: number, de: number) => offset(splashSite.latitudeRad, splashSite.longitudeRad, dn, de);

const shells = [
  { id: "shell-53", name: "Broadband 53°", color: "#9ad0ff", planes: 120, perPlane: 120, phasing: 17, altitudeKm: 550, inclinationDeg: 53 },
  { id: "shell-43", name: "Broadband 43°", color: "#7cf2c4", planes: 100, perPlane: 100, phasing: 7, altitudeKm: 530, inclinationDeg: 43 },
  { id: "shell-33", name: "Broadband 33°", color: "#ffe28a", planes: 80, perPlane: 100, phasing: 11, altitudeKm: 525, inclinationDeg: 33 },
  { id: "shell-70", name: "Broadband 70°", color: "#d7a8ff", planes: 60, perPlane: 80, phasing: 5, altitudeKm: 570, inclinationDeg: 70 },
  { id: "shell-sso", name: "Broadband polar", color: "#ffb36b", planes: 90, perPlane: 60, phasing: 3, altitudeKm: 560, inclinationDeg: 97.6 },
];
const shellTotal = shells.reduce((n, sh) => n + sh.planes * sh.perPlane, 0);

const dsn = ["goldstone", "madrid", "canberra"] as const;
const routeToDsn = (from: string) => Object.fromEntries(dsn.map(id => [id, { of: "routeLatency" as const, from, to: id }]));
const offsetS = (t: number) => Math.round((t - epochUnixS) * 10) / 10;
const iso = (t: number) => new Date(Math.round(t) * 1000).toISOString().replace(".000Z", "Z");
const fmtKm = (m: number) => Math.round(m / 1000).toLocaleString("en-US");
const splashLat = splashSite.latitudeRad / deg, splashLon = splashSite.longitudeRad / deg;
const hemi = (v: number, p: string, n: string) => `${Math.abs(v).toFixed(1)}°${v >= 0 ? p : n}`;
const missionDays = (splash.t - launchUnixS) / 86400;
const losMinutes = losWindows.reduce((m, [a, b]) => m + (b - a) / 60, 0);

const ephemerisVehicle = (id: string, name: string, color: string, groupId: string | null, rows: Row[], shape: object, role: string, notes: string) => ({
  id, name, color, groupId, sensors: [], role, notes, shape,
  ephemeris: { frame: "ECI" as const, epochUnixS, interpolation: "hermite" as const, points: rows.filter((r, i) => i === 0 || r[0] > rows[i - 1]![0] + 1e-3).map(r => [Math.round((r[0] - epochUnixS) * 1000) / 1000, r[1], r[2], r[3], r[4], r[5], r[6]]) },
});

const mission = {
  $schema: "../schema/scenario.schema.json",
  version: 1 as const,
  name: "Free return: Kennedy to the far side and home",
  epochUnixS,
  "x-generatedBy": "tools/generate/make-free-return-scenario.ts",
  "x-cinematic": "web/public/cinematics/free-return.json",
  study: {
    summary: `A crew of four lifts off from Pad 39A at sunset on 3 March 2027, swings ${Math.round(periluneAltKm).toLocaleString("en-US")} km over the far side of the Moon and splashes down ${missionDays.toFixed(1)} days later without another major burn: the Moon's gravity bends the path home. Every second of it is flown from physics in the generator (a guided ascent, a parking orbit, a ${(solution[2]! / 60).toFixed(1)}-minute translunar injection, Earth J2 plus Moon and Sun gravity on the coast, and a lifting entry), then carried here as an ephemeris table. Around it, the rest of a busy sky: ${shellTotal.toLocaleString("en-US")} broadband satellites in five shells drawn on the GPU, a 66-satellite polar laser mesh, three GEO data relays, an orbital station, two relays and a lander at the Moon, and the Deep Space Network. Behind the Moon the crew loses Earth for ${Math.round(losMinutes)} minutes, and only the lunar relays can carry their voice home.`,
    objective: "Show a whole crewed lunar flight, launch pad to recovery ship, inside the same live network and sky as everything else in orbit.",
    questions: [
      "How far from Earth does the crew go, and how close to the Moon?",
      "How long is the crew out of contact behind the Moon, with and without the lunar relays?",
      "How hard is the entry: speed at entry interface and peak deceleration?",
      "Can an airliner over the Pacific stay online through the polar laser mesh?",
    ],
    assumptions: [
      "The launch vehicle is reduced to its acceleration history (thrust-to-weight 1.45 at liftoff, a 128 s first stage, a guided hydrogen upper stage); drag on ascent is left out.",
      "TLI is a finite prograde burn of a 110 kN, 462 s engine on a 58 t stack. The coast integrates Earth (point mass and J2), Moon and Sun gravity with the same Moon series the simulator uses.",
      "Entry flies a lift-to-drag ratio of 0.25 by one bank rule (lift up while descending, half lift-down once climbing) in an exponential atmosphere turning with the Earth; parachutes open below 9 km once subsonic.",
      "The broadband shells are drawn as points under secular J2 and take no part in the network or analyses.",
    ],
    limitations: [
      "The bank rule only keeps the entry from skipping out; it does not steer to a chosen recovery point. The splash point is wherever the path ends, and the recovery ship was placed there.",
      "Lunar relay orbits ignore the Moon's own gravity field, so they are not truly frozen over the twelve days.",
      "Links are geometric: line of sight and range, with no link budget.",
    ],
    tags: ["crewed", "launch", "free return", "cislunar", "megaconstellation", "network", "entry", "cinematic"],
    durationS,
  },
  groups: [
    ...shells.map(sh => ({
      id: sh.id, name: sh.name, color: sh.color, role: "Broadband shell",
      megaconstellation: { planes: sh.planes, perPlane: sh.perPlane, phasing: sh.phasing, altitudeM: sh.altitudeKm * 1000, inclinationRad: sh.inclinationDeg * deg },
    })),
    {
      id: "mesh", name: "Polar laser mesh", color: "#4ec9ff", role: "Optical relay mesh",
      walker: { total: 66, planes: 6, phasing: 2, pattern: "star", altitudeM: 780e3, inclinationRad: 86.4 * deg, member: { shape: { kind: "box", lengthM: 4, diameterM: 1.8 } } },
      network: network({ linkColor: "#38e1ff", downlinkColor: "#ffe066", maximumRangeM: 4_500_000, topology: "grid", maxIslPerSatellite: 4, maxDownlinks: 2, linkCapacityGbps: 100, role: "Optical crosslinks, Ka-band gateways" }),
    },
    {
      id: "geo", name: "GEO data relays", color: "#c792ea", role: "Tracking and data relays",
      network: network({ linksEnabled: false, linkColor: "#c792ea", downlinkColor: "#c792ea", maximumRangeM: 50_000_000, maxIslPerSatellite: 0, maxDownlinks: 1, linkType: "rf", linkCapacityGbps: 0.3, role: "Ka/S-band relays for launch and low orbit" }),
    },
    {
      id: "crew", name: "Crewed flight", color: "#ffffff", role: "Crew capsule",
      network: network({
        linksEnabled: true, linkColor: "#ffffff", downlinkColor: "#ffd166", maximumRangeM: 500_000_000, maxIslPerSatellite: 0, maxDownlinks: 1, linkType: "rf", linkCapacityGbps: 0.05,
        downlinkMinimumElevationRad: 6 * deg, role: "S-band to the GEO relays and lunar relays, X/Ka-band direct to the DSN",
        interConstellationLinks: [
          { targetGroupId: "geo", maxLinks: 1, capacityGbps: 0.05, maximumRangeM: 80_000_000 },
          { targetGroupId: "relays", maxLinks: 2, capacityGbps: 0.05, maximumRangeM: 40_000_000 },
        ],
      }),
    },
    { id: "launch", name: "Launch vehicle", color: "#ff9f43", role: "Launch vehicle" },
    {
      id: "relays", name: "Lunar relays", color: "#7fdbff", role: "Lunar relay pair", centralBody: "moon",
      network: network({ linkColor: "#7fdbff", downlinkColor: "#4ec9ff", maximumRangeM: 40_000_000, maxIslPerSatellite: 1, maxCrossLinks: 1, maxDownlinks: 1, linkType: "rf", linkCapacityGbps: 0.05, role: "Ka-band trunk to the DSN" }),
    },
    {
      id: "surface", name: "Lunar surface", color: "#ffd166", role: "Lander",
      network: network({ linkColor: "#ffd166", downlinkColor: "#ffd166", maximumRangeM: 15_000_000, maxIslPerSatellite: 0, maxCrossLinks: 0, maxDownlinks: 1, linkType: "rf", linkCapacityGbps: 0.002, role: "Surface terminal", interConstellationLinks: [{ targetGroupId: "relays", maxLinks: 2, capacityGbps: 0.01, maximumRangeM: 15_000_000 }] }),
    },
  ],
  satellites: [
    ephemerisVehicle("capsule", "Crew capsule", "#ffffff", "crew", capsuleRows, { kind: "cylinder", lengthM: 3.3, diameterM: 5 },
      "Crewed spacecraft",
      `Four crew. Rides the launch vehicle to TLI, separates, and flies the free return alone: perilune ${Math.round(periluneAltKm).toLocaleString("en-US")} km on ${iso(perilune.t)}, farthest from Earth ${fmtKm(maxRange.r)} km, entry at ${(entrySpeed / 1000).toFixed(1)} km/s and splashdown at ${hemi(splashLat, "N", "S")} ${hemi(splashLon, "E", "W")}.`),
    ephemerisVehicle("launcher", "Heavy launcher", "#ff9f43", "launch", stageRows, { kind: "rocket", lengthM: 98, diameterM: 8.4 },
      "Launch vehicle and upper stage",
      "The stack on Pad 39A, its ascent, and the upper stage that fires TLI. After separation the spent stage burns retrograde for disposal and flies on past the Moon. The table is the vehicle's centre; the capsule rides 42 m ahead of it on its axis until separation."),
    {
      id: "orbital-station", name: "Orbital station", color: "#e6e6e6", groupId: null, role: "Crewed station",
      notes: "420 km, 51.6°: crossing the Atlantic north-east of the Cape as the launcher climbs.",
      orbit: stationOrbit, propagator: "j2" as const, sensors: [],
      shape: { kind: "box", lengthM: 109, diameterM: 30 },
    },
    ...[["tdrs-west", "GEO relay West", -171], ["tdrs-east", "GEO relay East", -41], ["tdrs-indian", "GEO relay Indian Ocean", 85]].map(([id, name, lon]) => ({
      id: id as string, name: name as string, color: "#c792ea", groupId: "geo", role: "GEO data relay",
      orbit: geoOrbit(lon as number), propagator: "twoBody" as const, sensors: [],
      shape: { kind: "box" as const, lengthM: 6, diameterM: 3 },
    })),
    ...(["a", "b"] as const).map((letter, index) => ({
      id: `lunar-relay-${letter}`, name: `Lunar relay ${letter.toUpperCase()}`, color: index === 0 ? "#7fdbff" : "#b39ddb", groupId: "relays",
      role: index === 0 ? "Lunar relay, apolune over the south pole at perilune" : "Lunar relay, half an orbit behind",
      orbit: relayOrbit(index === 0 ? 0 : Math.PI), propagator: "numerical" as const, centralBody: "moon" as const, forceModel: relayForceModel,
      shape: { kind: "cylinder" as const, lengthM: 3, diameterM: 2.2 }, sensors: [],
    })),
    {
      id: "shackleton", name: "Shackleton lander", color: "#ffd166", groupId: "surface", sensors: [], role: "South-pole lander",
      notes: "On the rim of Shackleton crater (89.67°S, 129.8°E), held to the Moon by a two-row MOON_FIXED ephemeris.",
      shape: { kind: "box" as const, lengthM: 4, diameterM: 3, axis: "radial" as const },
      ephemeris: { frame: "MOON_FIXED" as const, epochUnixS, points: [[0, ...shackleton], [60, ...shackleton]] },
    },
  ],
  stations: [
    station("banana-creek", "Banana Creek viewing site", 28.5943, -80.6633, 3, "Launch spectators, 6 km from the pad", 5),
    station("white-sands", "White Sands", 32.5007, -106.6086, 1450, "GEO relay ground terminal", 5),
    station("goldstone", "Goldstone DSCC", 35.4267, -116.89, 1000, "Deep Space Network", 6),
    station("madrid", "Madrid DSCC", 40.4314, -4.2481, 830, "Deep Space Network", 6),
    station("canberra", "Canberra DSCC", -35.4014, 148.9817, 690, "Deep Space Network", 6),
    station("svalbard", "Svalbard gateway", 78.2298, 15.4078, 500, "Mesh gateway", 5),
    station("hawaii", "Hawaii gateway", 19.8206, -155.4681, 4200, "Mesh gateway", 5),
  ],
  movers: [
    {
      id: "recovery-ship", name: "Recovery ship", type: "ship" as const, color: "#7ee787", loop: false, startUnixS: epochUnixS, role: "Crew recovery",
      notes: "Holds station uprange of the splash point and comes alongside an hour after splashdown.",
      waypoints: [
        { timeS: 0, ...shipStart, heightM: 0 },
        { timeS: splashT - 1800, ...shipHold, heightM: 0 },
        { timeS: splashT + 3600, ...shipAlongside, heightM: 0 },
        { timeS: durationS, ...shipAlongside, heightM: 0 },
      ],
    },
    {
      id: "recovery-helo", name: "Recovery helicopter", type: "aircraft" as const, color: "#7ee787", loop: false, startUnixS: epochUnixS, role: "Crew recovery",
      waypoints: [
        { timeS: 0, ...shipHold, heightM: 0 },
        { timeS: splashT - 1200, ...shipHold, heightM: 0 },
        { timeS: splashT - 600, ...helo(-2000, -3000), heightM: 600 },
        { timeS: splashT + 300, ...helo(-300, -300), heightM: 150 },
        { timeS: splashT + 2400, ...helo(-200, -200), heightM: 60 },
        { timeS: durationS, ...helo(-200, -200), heightM: 60 },
      ],
    },
    {
      id: "airliner", name: "Airliner, Tokyo–San Francisco", type: "aircraft" as const, color: "#ffa94d", loop: true, startUnixS: epochUnixS, role: "Mesh user",
      waypoints: [
        { timeS: 0, latitudeRad: 35.55 * deg, longitudeRad: 139.78 * deg, heightM: 11000 },
        { timeS: 3.5 * 3600, latitudeRad: 47.5 * deg, longitudeRad: 170 * deg, heightM: 11500 },
        { timeS: 6.5 * 3600, latitudeRad: 47 * deg, longitudeRad: -150 * deg, heightM: 11500 },
        { timeS: 9.5 * 3600, latitudeRad: 37.62 * deg, longitudeRad: -122.38 * deg, heightM: 11000 },
      ],
    },
  ],
  events: events.map(e => ({ timeOffsetS: offsetS(e.t), label: e.label, ...(e.assetId ? { assetId: e.assetId } : {}), ...(e.notes ? { notes: e.notes } : {}) })),
  cases: [
    { id: "relays", name: "With lunar relays", description: "The crew can route through either lunar relay, or straight to the DSN and the GEO relays." },
    { id: "no-relays", name: "No lunar relays", description: "The lunar relays are switched off: behind the Moon the crew has no route home.", set: { "groups[relays].network.linksEnabled": false, "groups[crew].network.interConstellationLinks": [{ targetGroupId: "geo", maxLinks: 1, capacityGbps: 0.05, maximumRangeM: 80_000_000 }] } },
  ],
  activeCase: "relays",
  analyses: [
    {
      id: "crew-to-dsn", kind: "metric" as const, name: "Crew reaches a DSN complex", cases: ["relays", "no-relays"],
      startOffsetS: offsetS(perilune.t - 2 * 86400), durationS: 4 * 86400, stepS: 120,
      notes: "Fastest route from the capsule to any DSN complex through the live network, Earth and Moon blocking included. The value is the one-way latency.",
      quantities: routeToDsn("capsule"),
      expression: "min(goldstone, madrid, canberra) * 1000", unit: "ms",
      condition: "isFinite(min(goldstone, madrid, canberra))",
    },
    {
      id: "far-side-blackout", kind: "metric" as const, name: "Earth hidden by the Moon", cases: ["relays"],
      startOffsetS: offsetS(perilune.t - 6 * 3600), durationS: 12 * 3600, stepS: 20,
      notes: "Line of sight from the capsule to Earth's centre. The condition is Earth hidden behind the Moon.",
      quantities: { los: { of: "lineOfSight" as const, from: "capsule", to: "earth" } },
      expression: "los", unit: "", condition: "los < 0.5",
    },
    {
      id: "range-from-earth", kind: "metric" as const, name: "Distance from Earth", cases: ["relays"],
      startOffsetS: offsetS(Math.max(launchUnixS, Math.min(maxRange.t - 3.5 * 86400, splash.t - WEEK_S))), durationS: WEEK_S, stepS: 600,
      quantities: { r: { of: "range" as const, from: "earth", to: "capsule" } },
      expression: "r / 1000", unit: "km", condition: "r > 400171e3",
      notes: "The condition is farther than Apollo 13's 400,171 km, the farthest any crew had flown.",
    },
    {
      id: "moon-distance", kind: "metric" as const, name: "Height above the Moon", cases: ["relays"],
      startOffsetS: offsetS(perilune.t - 2 * 86400), durationS: 4 * 86400, stepS: 300,
      quantities: { d: { of: "moonRange" as const, asset: "capsule" } },
      expression: "(d - 1737.4e3) / 1000", unit: "km",
    },
    {
      id: "ascent", kind: "metric" as const, name: "Ascent: altitude", cases: ["relays"],
      startOffsetS: offsetS(launchUnixS), durationS: Math.round(ascent.insertion.t - launchUnixS + 60), stepS: 2,
      quantities: { h: { of: "altitude" as const, asset: "launcher" }, v: { of: "speed" as const, asset: "launcher" } },
      expression: "h / 1000", unit: "km", condition: "h > 100e3",
      notes: "Geodetic height of the vehicle's centre. The condition is above the 100 km line.",
    },
    {
      id: "entry", kind: "metric" as const, name: "Entry: speed", cases: ["relays"],
      startOffsetS: offsetS(entryInterface - 120), durationS: Math.round(splash.t - entryInterface + 240), stepS: 2,
      quantities: { v: { of: "speed" as const, asset: "capsule" }, h: { of: "altitude" as const, asset: "capsule" } },
      expression: "v / 1000", unit: "km/s", condition: "h < 80e3 && v > 3000",
      notes: "Inertial speed through entry. The condition marks the hot part of entry, below 80 km and above 3 km/s.",
    },
    {
      id: "capsule-sunlight", kind: "metric" as const, name: "Sunlight on the capsule", cases: ["relays"],
      startOffsetS: offsetS(ascent.insertion.t), durationS: WEEK_S, stepS: 300,
      quantities: { lit: { of: "sunlit" as const, asset: "capsule" } },
      expression: "lit * 100", unit: "%", condition: "lit < 0.5",
    },
    {
      id: "airliner-online", kind: "metric" as const, name: "Airliner online through the mesh", cases: ["relays"],
      startOffsetS: 0, durationS: 9.5 * 3600, stepS: 120,
      notes: "Route from the airliner to the Hawaii or Svalbard gateway through the polar laser mesh.",
      quantities: { hi: { of: "routeLatency" as const, from: "airliner", to: "hawaii" }, sv: { of: "routeLatency" as const, from: "airliner", to: "svalbard" } },
      expression: "min(hi, sv) * 1000", unit: "ms", condition: "isFinite(min(hi, sv))",
    },
  ],
  view: {
    startOffsetS: offsetS(launchUnixS - 60), timeRate: 1, playing: false, selectedId: "launcher", follow: "launcher",
    display: { moon: true, names: true, sensors: false, trails: true, isl: true, downlinks: true, moverLinks: true, route: true },
  },
};

writeFileSync(new URL("../../examples/free-return.json", import.meta.url), `${serializeMission(expandGenerators(mission as never))}\n`);

// --- The cinematic tour ----------------------------------------------------------------------------
const losA = losWindows[0]?.[0] ?? perilune.t - 900;
const losB = losWindows[0]?.[1] ?? perilune.t + 900;
type Key = Record<string, unknown> & { at: number };
const key = (at: number, k: Omit<Key, "at">): Key => ({ at, ...k });
// Deep-space shots are framed numerically with the viewer's own camera model: the azimuth and
// elevation that put Earth or the Moon at a chosen place on a 16:9 screen behind the capsule.
const written = expandGenerators(parseMission(readFileSync(new URL("../../examples/free-return.json", import.meta.url), "utf8")));
function framed(target: string, t: number, rangeKm: number, fovDeg: number, body: "earth" | "moon", x: number, y: number) {
  const snapshot = simulateMission(written, t);
  const bodyM: Vector3 = body === "earth" ? [0, 0, 0] : moonPositionEciM(t);
  let best = { score: Infinity, az: 0, el: 0 };
  for (let az = 0; az < 360; az += 2) for (let el = -80; el <= 80; el += 2) {
    const pose = resolveCameraShot({ type: "orbit", target, rangeKm, azimuthDeg: az, elevationDeg: el, spinDegPerS: 0, fovDeg }, 0, written, snapshot);
    const f = unit(sub(pose.targetM, pose.positionM)), r = unit(cross(f, pose.up)), u = cross(r, f);
    const d = sub(bodyM, pose.positionM), z = dot(d, f);
    if (z <= 0) continue;
    const k = Math.tan(fovDeg * deg / 2);
    const score = (dot(d, r) / z / k / (16 / 9) - x) ** 2 + (dot(d, u) / z / k - y) ** 2;
    if (score < best.score) best = { score, az, el };
  }
  return { type: "orbit", target, rangeKm, azimuthDeg: best.az, elevationDeg: best.el, fovDeg };
}
const keyframes: Key[] = [
  // The sky before launch.
  key(0, { simTime: iso(launchUnixS - 50 * 60), rate: 90, camera: { type: "earth", latDeg: 22, lonDeg: -62, altitudeKm: 36000 }, layers: { names: false, sensors: false, trails: false, links: false }, caption: { text: `${shellTotal.toLocaleString("en-US")} satellites in five broadband shells, every one flown live`, durationS: 5.5 } }),
  key(5.5, { camera: { type: "earth", latDeg: 30, lonDeg: -72, altitudeKm: 14000, fovDeg: 50 }, transitionS: 5, layers: { links: true }, caption: { text: "A 66-satellite polar mesh routes traffic over laser crosslinks", durationS: 5 } }),
  key(11, { camera: { type: "earth", latDeg: 72, lonDeg: -60, altitudeKm: 9000, fovDeg: 55 }, transitionS: 5 }),
  // Pad 39A, liftoff at script second 26.5.
  key(17, { simTime: iso(launchUnixS - 9.5), rate: 1, camera: { type: "orbit", target: "launcher", rangeKm: 0.32, azimuthDeg: 235, elevationDeg: 8, fovDeg: 50 }, layers: { names: false, links: false, trails: false }, select: "launcher", caption: { text: "3 March 2027, Pad 39A, Kennedy Space Center. Sunset.", durationS: 4.5 } }),
  key(21.5, { camera: { type: "orbit", target: "launcher", rangeKm: 0.45, azimuthDeg: 200, elevationDeg: 4, fovDeg: 45 }, transitionS: 3, caption: { text: "A crew of four, bound for the far side of the Moon", durationS: 4.5 } }),
  key(26, { camera: { type: "ground", from: "banana-creek", target: "launcher", fovDeg: 10 }, caption: { text: "Liftoff", durationS: 3 } }),
  key(30, { rate: 3, camera: { type: "ground", from: "banana-creek", target: "launcher", fovDeg: 22 }, transitionS: 4 }),
  key(37, { rate: 8, camera: { type: "orbit", target: "launcher", rangeKm: 0.6, azimuthDeg: 160, elevationDeg: -12, fovDeg: 50 }, layers: { trails: true }, caption: { text: "Through Max-Q, 51 kPa, a minute into flight", durationS: 4 } }),
  key(44, { rate: 65, camera: { type: "orbit", target: "launcher", rangeKm: 900, azimuthDeg: 120, elevationDeg: 25, fovDeg: 45 }, transitionS: 4, caption: { text: `Orbit in ${Math.round((ascent.insertion.t - launchUnixS) / 60)} minutes: ${Math.round(ASCENT.targetAltitudeM / 1000)} km, 7.8 km/s`, durationS: 4.5 } }),
  // Translunar injection.
  key(52, { simTime: iso(tliStart - 90), rate: 45, camera: { type: "orbit", target: "launcher", rangeKm: 0.5, azimuthDeg: 200, elevationDeg: 12, fovDeg: 50 }, caption: { text: `Translunar injection: ${(solution[2]! / 60).toFixed(0)} minutes, ${(burn.deltaVMps / 1000).toFixed(1)} km/s`, durationS: 5 } }),
  key(57, { camera: { type: "orbit", target: "launcher", rangeKm: 9000, azimuthDeg: 240, elevationDeg: 40 }, transitionS: 7, ease: "easeIn" }),
  // The coast out.
  key(64, { simTime: iso(separation + 20 * 3600), rate: 6000, camera: framed("capsule", separation + 20 * 3600, 20000, 50, "earth", 0, -0.35), layers: { trails: true, names: true }, select: "capsule", caption: { text: "Three days to the Moon, coasting under Earth, Moon and Sun gravity", durationS: 6 } }),
  key(71, { simTime: iso(perilune.t - 2 * 3600), rate: 120, camera: framed("capsule", perilune.t - 2 * 3600, 12000, 50, "moon", 0, -0.2), layers: { links: true }, caption: { text: "No one aims at the Moon. You aim where it will be.", durationS: 5 } }),
  // Behind the Moon.
  key(77, { simTime: iso(losA - 240), rate: 30, camera: framed("capsule", losA, 2500, 25, "earth", 0, 0.05), layers: { names: false, links: false }, caption: { text: `Earth sets behind the Moon: ${Math.round(losMinutes)} minutes with no line of sight home`, durationS: 6 } }),
  key(85, { simTime: iso(losA + 600), rate: 60, camera: { type: "orbit", target: "capsule", rangeKm: 16000, azimuthDeg: 120, elevationDeg: 25, fovDeg: 50, spinDegPerS: 3 }, layers: { names: true, links: true }, caption: { text: "Two relays over the lunar south pole carry the crew's voice", durationS: 6 } }),
  key(92, { simTime: iso(perilune.t - 60), rate: 30, camera: framed("capsule", perilune.t, 5000, 55, "moon", 0, -0.6), layers: { names: false }, caption: { text: `Perilune, ${Math.round(periluneAltKm).toLocaleString("en-US")} km above the far side, Earth and Moon in one frame`, durationS: 6 } }),
  key(99, { simTime: iso(losB - 200), rate: 30, camera: framed("capsule", losB + 120, 2500, 25, "earth", 0.05, 0), caption: { text: "Earthrise", durationS: 5 } }),
  // The lander, then the long way home.
  key(108, { simTime: iso(perilune.t + 3600), rate: 0, camera: { type: "orbit", target: "shackleton", rangeKm: 900, azimuthDeg: 300, elevationDeg: 18, fovDeg: 50 }, layers: { names: true }, select: "shackleton", caption: { text: "Waiting at the south pole: a lander on the rim of Shackleton crater", durationS: 4.5 } }),
  key(112, { camera: { type: "orbit", target: "shackleton", rangeKm: 5000, azimuthDeg: 330, elevationDeg: 35, fovDeg: 50 }, transitionS: 3.5, rate: 120 }),
  key(116, { simTime: iso(maxRange.t - 3 * 3600), rate: 1200, camera: framed("capsule", maxRange.t, 40000, 80, "earth", 0, -0.45), select: "capsule", layers: { links: false }, caption: { text: `${fmtKm(maxRange.r)} km out: farther from Earth than any crew has flown`, durationS: 6 } }),
  // Entry and recovery, at night over the Atlantic.
  key(123, { simTime: iso(entryInterface - 300), rate: 25, camera: { type: "orbit", target: "capsule", rangeKm: 2500, azimuthDeg: 200, elevationDeg: 18, fovDeg: 50 }, layers: { trails: true, names: true, links: false }, caption: { text: `Home at ${(entrySpeed / 1000).toFixed(1)} km/s, into the night side, through ${peakG.toFixed(1)} g`, durationS: 6 } }),
  key(129, { camera: { type: "orbit", target: "capsule", rangeKm: 400, azimuthDeg: 180, elevationDeg: 8, fovDeg: 50 }, transitionS: 5 }),
  key(135, { simTime: iso(splash.t - 330), rate: 30, camera: { type: "ground", from: "recovery-ship", target: "capsule", fovDeg: 45 }, layers: { sensors: false, names: true, links: false, trails: false }, caption: { text: `Under parachutes at ${hemi(splashLat, "N", "S")} ${hemi(splashLon, "E", "W")}, beneath the satellites they flew past`, durationS: 6 } }),
  key(143, { simTime: iso(splash.t + 600), rate: 120, camera: { type: "earth", latDeg: splashLat, lonDeg: splashLon, altitudeKm: 8000, fovDeg: 45 }, caption: { text: `Splashdown, ${missionDays.toFixed(1)} days and ${fmtKm(totalDistance(capsuleRows))} km after liftoff`, durationS: 5 } }),
  key(149, { camera: { type: "earth", latDeg: splashLat, lonDeg: splashLon, altitudeKm: 60000, fovDeg: 45 }, transitionS: 8, layers: { names: true, trails: true, links: true }, caption: { text: "Every orbit, link and burn in this film was simulated, not animated", durationS: 7 } }),
];

function totalDistance(rows: Row[]): number {
  let d = 0;
  for (let i = 1; i < rows.length; i++) d += Math.hypot(rows[i]![1] - rows[i - 1]![1], rows[i]![2] - rows[i - 1]![2], rows[i]![3] - rows[i - 1]![3]);
  return d;
}

const cinematic = {
  format: "sim95-cinematic",
  version: 1,
  title: "Free return",
  scenarioFile: "scenarios/free-return.json",
  timeline: { durationS: 158, keyframes },
};
parseCinematicScript(JSON.stringify(cinematic)); // throws with a JSON path if the script is malformed
writeFileSync(new URL("../../web/public/cinematics/free-return.json", import.meta.url), `${JSON.stringify(cinematic, null, 2)}\n`);

const kmh = (m: number) => `${Math.round(m / 1000).toLocaleString("en-US")} km`;
console.log([
  `launch ${iso(launchUnixS)}, insertion T+${(ascent.insertion.t - launchUnixS).toFixed(0)} s at ${(altitude(ascent.insertion) / 1000).toFixed(0)} km`,
  `TLI ${iso(tliStart)} for ${solution[2]!.toFixed(0)} s, ${burn.deltaVMps.toFixed(0)} m/s`,
  `perilune ${iso(perilune.t)} at ${periluneAltKm.toFixed(0)} km; Earth hidden ${losWindows.map(([a, b]) => `${iso(a)}–${iso(b)}`).join(", ")} (${losMinutes.toFixed(0)} min)`,
  `max range ${kmh(maxRange.r)} at ${iso(maxRange.t)}`,
  `entry interface ${iso(entryInterface)} at ${(entrySpeed / 1000).toFixed(2)} km/s, peak ${peakG.toFixed(1)} g, splashdown ${iso(splash.t)} at ${hemi(splashLat, "N", "S")} ${hemi(splashLon, "E", "W")}`,
  `mission ${missionDays.toFixed(2)} days; rows: capsule ${capsuleRows.length}, launcher ${stageRows.length}; ${shellTotal} shell points`,
].join("\n"));
