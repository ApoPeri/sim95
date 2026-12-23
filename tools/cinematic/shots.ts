import { Vector3 } from "three";
import { propagateSgp4, parseTleText } from "../../src/core/propagation/sgp4.ts";
import { propagateSatellite } from "../../src/core/propagation/orbit.ts";
import { parseMission, simulateMission } from "../../src/core/scenario/mission.ts";
import { sunPositionEciM } from "../../src/core/environment/sun.ts";
import { solarIlluminationFraction } from "../../src/core/environment/eclipse.ts";
import { cr3bpToEci, earthMoonFrame, type Cr3bpState } from "../../src/core/environment/cr3bp.ts";
import { liveNetworkEdges, type LiveTopologyCache } from "../../src/core/network/live-network.ts";
import { routeNetwork, type NetworkEdge } from "../../src/core/network/network.ts";
import type { Mission } from "../../src/core/types.ts";
import { cislunarOrbits, type CislunarOrbit } from "../demo-reel/cislunar-orbits.ts";
import { buildCinematicMission } from "../../src/core/view/cinematic-scenario.ts";
import { type Lens, Lights, Ribbons, RE, vec } from "./look.ts";
import { clamp, curve, DEG, mix, moonAt, overEarth, overMoon, smooth, turned, unix } from "./kit.ts";

/** Lunar ground height (km); set by main.ts once the relief has loaded. */
let terrain = (_lat: number, _lon: number, _exaggeration: number): number => 0;
export function setTerrain(f: typeof terrain): void { terrain = f; }
export interface Label { id: string; text: string; at: Vector3; /** Further along its link: the text stands clear of that line. */ on: Vector3; /** For the legs to the ground: the route's middle, which the text keeps away from. */ clear?: Vector3 | undefined; opacity: number }
export interface Moment { time: number; eye: Vector3; look: Vector3; up: Vector3; fov: number; lens?: Partial<Lens>; mission?: Mission; labels?: Label[] }
export interface Shot { name: string; start: number; end: number; fadeIn: number; /** Go through black rather than dissolve. */ dip?: boolean; layers: { object: any }[]; prepare?(): Promise<void> | void; at(t: number): Moment }

// ---------------------------------------------------------------- 1. Dawn
/** The camera's place, film second by film second: a low orbit's track from the Nile to Iran. */
const track1 = (t: number, time: number) => overEarth(mix(22, 28.5, t / 18), mix(24, 42.5, t / 18), 430, time);
const SUNRISE = 11.5;
/** The moment that puts the Sun's first edge on the horizon at SUNRISE. */
const DAWN = (() => { let a = unix("2026-12-04T01:00:00Z"), b = unix("2026-12-04T05:00:00Z"); for (let i = 0; i < 40; i += 1) { const m = (a + b) / 2, eye = track1(SUNRISE, m), dip = Math.acos(1 / eye.length()) / DEG; if (90 - eye.angleTo(vec(sunPositionEciM(m))) / DEG < -dip - 0.1) a = m; else b = m; } return (a + b) / 2 - SUNRISE * 6; })();
const dawn: Shot = { name: "dawn", start: 0, end: 19.1, fadeIn: 0, layers: [], at(t) {
  const time = DAWN + t * 6, sun = vec(sunPositionEciM(time)).normalize();
  const eye = track1(t, time), up = eye.clone().normalize(), flat = sun.clone().sub(up.clone().multiplyScalar(sun.dot(up))).normalize();
  const right = flat.clone().cross(up).normalize(), yaw = mix(-15, -5, smooth(0, 18, t)), pitch = mix(-24, -17.5, smooth(0, 15, t));
  const look = turned(turned(flat, right, pitch), up, yaw);
  return { time, eye, look: eye.clone().add(look), up: turned(up, look, mix(-9, -3, smooth(0, 18, t))), fov: 46,
    lens: { air: 1, exposure: curve([[0, 10], [7, 13], [11, 9], [13, 4.4], [18, 2.7]])(t), stars: 0.45, milky: 0.0034, cities: curve([[0, 0.045], [7, 0.034], [11, 0.034], [18, 0.085]])(t), bloom: curve([[0, 0.12], [11, 0.12], [14, 0.17]])(t), airglow: 0.9, streak: 0.10, night: 0.007, clouds: 0.95, sunGain: 5000 } };
} };

// ---------------------------------------------------------------- 2. Seventy years
const YEARS = unix("2026-12-04T03:00:00Z");
const swarm = new Lights(16000);
let catalogue: { tle: { line1: string; line2: string }; born: number }[] = [];
const cache = { t0: NaN, t1: NaN, a: new Float32Array(0), b: new Float32Array(0) };
function flown(t: number, out: Float32Array): void { catalogue.forEach((s, i) => { try { const p = propagateSgp4(s.tle, t).positionM; out[i * 3] = p[0] / RE; out[i * 3 + 1] = p[2] / RE; out[i * 3 + 2] = -p[1] / RE; } catch { out[i * 3] = NaN; } }); }
/** Film second at which a launch year is reached: a lifetime of slow growth, then the flood. */
const ERA = curve([[1964, 1.2], [1990, 4.2], [2000, 6.0], [2010, 7.9], [2017, 9.8], [2020, 11.4], [2023, 14.0], [2027, 18.6]]);
const seventy: Shot = { name: "years", start: 16.6, end: 43, fadeIn: 2.4, layers: [swarm],
  async prepare() {
    const text = await (await fetch("/tle/active.tle")).text(), seen = new Map<string, number>();
    catalogue = parseTleText(text).map(({ tle }) => { const yy = Number(tle.line1.slice(9, 11)), number = Number(tle.line1.slice(11, 14)), year = (yy < 57 ? 2000 : 1900) + yy, piece = seen.get(tle.line1.slice(9, 14)) ?? 0; seen.set(tle.line1.slice(9, 14), piece + 1); return { tle, born: ERA(year + Math.min(0.99, number / (year > 2020 ? 300 : 110))) + piece * 0.012 }; });
    cache.a = new Float32Array(catalogue.length * 3); cache.b = new Float32Array(catalogue.length * 3);
  },
  at(t) {
    const rate = curve([[0, 0], [8, 200], [16, 560], [27, 1240]]), time = YEARS + rate(t), sun = sunPositionEciM(time), step = 6;
    const k = Math.floor(time / step) * step; if (cache.t0 !== k) { if (cache.t1 === k) { const x = cache.a; cache.a = cache.b; cache.b = x; } else flown(k, cache.a); flown(k + step, cache.b); cache.t0 = k; cache.t1 = k + step; }
    const f = (time - k) / step; const far = curve([[0, 0], [14, 0.25], [24, 1]])(t); let n = 0;
    for (let i = 0; i < catalogue.length; i += 1) {
      const age = t - catalogue[i]!.born; if (age < 0) continue; const x = mix(cache.a[i * 3]!, cache.b[i * 3]!, f), y = mix(cache.a[i * 3 + 1]!, cache.b[i * 3 + 1]!, f), z = mix(cache.a[i * 3 + 2]!, cache.b[i * 3 + 2]!, f); if (!Number.isFinite(x)) continue;
      const lit = solarIlluminationFraction([x * RE, -z * RE, y * RE], sun), flash = Math.exp(-age * 2.6) * mix(1, 0.32, smooth(10, 15, t)), old = catalogue[i]!.born < 9, calm = mix(1.5, 0.75, smooth(9, 16, t)) * (old ? 1.35 : 1);
      swarm.position[n * 3] = x; swarm.position[n * 3 + 1] = y; swarm.position[n * 3 + 2] = z; const g = calm * mix(0.26, 0.95, lit) * (Math.hypot(x, y, z) > 3 ? 1 + 1.6 * far : 1) + flash * 4.5, w = flash;
      swarm.colour[n * 3] = g * mix(mix(0.30, 1.0, lit), 1, w); swarm.colour[n * 3 + 1] = g * mix(mix(0.52, 0.74, lit), 0.96, w); swarm.colour[n * 3 + 2] = g * mix(mix(1.0, 0.40, lit), 0.88, w); swarm.size[n] = mix(old ? 7.5 : 6, Math.hypot(x, y, z) > 3 ? 8.5 : 5, far) + flash * 15; n += 1;
    }
    swarm.show(n);
    const az = curve([[0, 134], [14, 118], [27, 70]])(t), dist = curve([[0, 1.75], [9, 2.5], [16, 3.6], [21, 6.4], [27, 11.8]])(t), high = curve([[0, 10], [12, 17], [27, 30]])(t);
    const sd = vec(sun).normalize(), pole = new Vector3(0, 1, 0), side = sd.clone().setY(0).normalize(), a = turned(side, pole, az), eye = a.multiplyScalar(Math.cos(high * DEG)).add(pole.clone().multiplyScalar(Math.sin(high * DEG))).multiplyScalar(dist);
    // Close in, look along the limb; from far, at the whole.
    const inward = eye.clone().normalize(), ahead = turned(inward, pole, -62).multiplyScalar(0.92), look = ahead.multiplyScalar(1 - smooth(1, 16, t));
    return { time, eye, look, up: pole, fov: curve([[0, 48], [12, 40], [27, 36]])(t), lens: { air: mix(1.1, 1.8, smooth(3, 15, t)), exposure: curve([[0, 1.9], [6, 2.4], [27, 2.6]])(t), stars: 0.55, milky: 0.005, cities: 0.22, bloom: 0.13, surface: 0.8, night: 0.012, sunGain: 5000 * smooth(0, 2.2, t) } };
  } };

// ---------------------------------------------------------------- 3. The web
const NIGHT = 1780272000 + 75600;
const lines = new Ribbons(6000), nodes = new Lights(3000);
let web: Mission; const topology: LiveTopologyCache = new Map(); let held: { t: number; path: string[]; was: string[]; since: number } = { t: -1, path: [], was: [], since: 0 };
const the_web: Shot = { name: "web", start: 41.2, end: 58.5, fadeIn: 1.8, layers: [lines, nodes],
  prepare() {
    const built = buildCinematicMission({ name: "The web", epoch: new Date(1780272000e3).toISOString(), satellites: [], movers: [], constellations: [{ id: "mesh", name: "Mesh", color: "#8fd4ff", walker: { pattern: "delta", total: 220, planes: 20, phasing: 3, altitudeKm: 1050, inclinationDeg: 56, raanDeg: 12 }, links: { enabled: true, maxRangeKm: 4800, maxPerSatellite: 4, topology: "grid" } }],
      groundStations: [{ id: "lisbon", name: "Lisbon", latDeg: 38.72, lonDeg: -9.14, altitudeKm: 0, minElevationDeg: 20 }, { id: "mumbai", name: "Mumbai", latDeg: 19.08, lonDeg: 72.88, altitudeKm: 0, minElevationDeg: 20 }] } as any);
    web = { ...built, groups: built.groups.map(g => ({ ...g, network: { ...g.network!, updateRateS: 20, maxDownlinks: 1 } })) };
  },
  at(t) {
    const time = NIGHT + t * 16, snap = simulateMission(web, time), edges = liveNetworkEdges(web, snap, topology, { showIsl: true, showDownlinks: true, showMovers: false });
    const where = new Map<string, Vector3>(); for (const s of snap.satellites) where.set(s.id, vec(s.eci.positionM)); for (const s of snap.stations) where.set(s.id, vec(s.eciPositionM));
    lines.clear(); let n = 0; const arrive = smooth(0.4, 5, t), centre = where.get("lisbon")!.clone().add(where.get("mumbai")!).normalize();
    const put = (p: Vector3, c: readonly number[], size: number) => { nodes.position.set([p.x, p.y, p.z], n * 3); nodes.colour.set(c as number[], n * 3); nodes.size[n] = size; n += 1; };
    /** The mesh wakes outward from the middle of the route. */
    const awake = (p: Vector3) => smooth(0, 0.35, arrive * 3.4 - p.clone().normalize().angleTo(centre));
    const from = overEarth(curve([[0, 4], [17.3, 13]])(t), curve([[0, 62], [17.3, 24]])(t), curve([[0, 2300], [6, 3900], [17.3, 6400]])(t), time);
    /** Links thin into the distance and dim once there is a route to watch. */
    const web_ = (w: number, p: Vector3) => { const g = w * Math.exp(-p.distanceTo(from) * 0.75) * mix(1.5, 0.75, smooth(4.4, 8, t)); return [0.10 * g, 0.42 * g, 1.0 * g]; };
    edges.forEach((e: NetworkEdge, i) => { if (e.kind !== "space") return; const a = where.get(e.fromId), b = where.get(e.toId); if (!a || !b) return; const wa = awake(a), wb = awake(b); if (wa + wb <= 0) return;
      { const m = a.clone().lerp(b, 0.5), dim = web_((wa + wb) * 0.16, m); lines.line(a, m, web_(wa, a), dim, 3); lines.line(m, b, dim, web_(wb, b), 3); }
      const h = (Math.sin(i * 127.1) * 43758.5) % 1, s = (t * (0.35 + 0.3 * Math.abs(h)) + Math.abs(h) * 7) % 1.6; if (s < 1) { const p = a.clone().lerp(b, h < 0 ? 1 - s : s), w = Math.min(wa, wb) * Math.sin(Math.PI * s); put(p, [0.7 * w, 1.6 * w, 2.6 * w], 7); } });
    for (const s of snap.satellites) { const p = where.get(s.id)!, w = awake(p); { const g = w * mix(0.35, 1.5, Math.exp(-p.distanceTo(from) * 0.6)); put(p, [1.6 * g, 2.4 * g, 3.2 * g], 13); } }
    const bucket = Math.floor(time / 20); if (held.t !== bucket) { const route = routeNetwork(edges, "lisbon", "mumbai"), path = route?.nodeIds ?? []; if (path.join() !== held.path.join() && path.length) { held.was = held.path; held.path = [...path]; held.since = held.was.length ? t : -9; } held.t = bucket; }
    const labels: Label[] = [], begin = 4.4, turn = smooth(held.since, held.since + 0.5, t);
    for (const [ids, share] of [[held.was, 1 - turn], [held.path, turn]] as const) { const path = ids.map(id => where.get(id)!).filter(Boolean); if (path.length < 2 || t <= begin || share <= 0.002) continue;
      const lengths = path.slice(1).map((p, i) => p.distanceTo(path[i]!)), total = lengths.reduce((a, b) => a + b, 0), reach = smooth(begin, begin + 2.8, t) * total; let along = 0;
      path.slice(1).forEach((b, i) => { const a = path[i]!, len = lengths[i]!, show = clamp((reach - along) / len); if (show > 0) {
        const hue = (d: number) => { const k = d / total; return [mix(2.6, 0.45, k) * share, mix(0.95, 1.35, k) * share, mix(0.22, 2.6, k) * share]; }, end = a.clone().lerp(b, show); lines.line(a, end, hue(along), hue(along + len * show), 6.5);
        labels.push({ id: `${ids[i]}>${ids[i + 1]}`, text: `${Math.round(len * RE / 1000).toLocaleString("en-US")} km`, at: a.clone().lerp(b, 0.5), on: a.clone().lerp(b, 0.55), clear: i === 0 || i === path.length - 2 ? path[path.length >> 1]! : undefined, opacity: share * smooth(0.85, 1, show) * smooth(begin + 1.5, begin + 3.4, t) * (1 - smooth(15, 16.8, t)) }); }
        for (let q = 0; q < 9; q += 1) { const d = ((t - begin) * 0.62 + q * 0.42) % (0.42 * 9) - 0; if (d > along && d < along + len && d < reach) put(a.clone().lerp(b, (d - along) / len), [8 * share, 6.6 * share, 5.2 * share], 17); } along += len; });
      for (const p of [path[0]!, path[path.length - 1]!]) put(p, [6 * share, 4 * share, 2 * share], 20 + 6 * Math.sin(t * 5));
    }
    nodes.show(n); lines.done();
    const eye = from, aim = overEarth(curve([[0, 31], [17.3, 29]])(t), curve([[0, 40], [17.3, 33]])(t), 300, time);
    return { time, eye, look: aim, up: turned(new Vector3(0, 1, 0), eye.clone().normalize(), curve([[0, 18], [17.3, 4]])(t)), fov: curve([[0, 50], [17.3, 38]])(t), labels, lens: { air: 1.5, exposure: 1.6, stars: 0.7, milky: 0.008, cities: 0.36, night: 0.055, bloom: 0.15, clouds: 0.8, sunGain: 1500, airglow: 1 } };
  } };

// ---------------------------------------------------------------- 4. The spiral
const spiral = new Ribbons(26000), heads = new Lights(64); let track: { t: number; p: Vector3 }[] = [], launch = 0;
const the_spiral: Shot = { name: "spiral", start: 57, end: 75.5, fadeIn: 1.45, layers: [spiral, heads],
  async prepare() {
    const mission = parseMission(await (await fetch("/film/spiral.json")).text()), craft = mission.satellites[0]!; launch = mission.epochUnixS;
    for (let d = 0; d < 128;) { const s = propagateSatellite(craft, launch + d * 86400), r = Math.hypot(...s.positionM) / RE; track.push({ t: launch + d * 86400, p: vec(s.positionM) }); d += d > 100 ? 0.008 : clamp(r * 0.0009, 0.0011, 0.02); }
  },
  at(t) {
    const days = curve([[0, 4], [4.5, 38], [8.5, 74], [11.6, 107], [18.5, 119]]), time = launch + days(t) * 86400; spiral.clear();
    const moon = moonAt(time);
    let end = track.findIndex(p => p.t > time); if (end < 0) end = track.length; const stride = Math.max(1, Math.ceil(end / 25500));
    // Once the Moon has it, its path is drawn about the Moon rather than about the Earth.
    const held_ = (p: { t: number }) => smooth(103, 107, (p.t - launch) / 86400), carry = (p: { t: number; p: Vector3 }) => { const w = held_(p); return w > 0 ? p.p.clone().addScaledVector(moon.clone().sub(moonAt(p.t)), w) : p.p; };
    for (let i = 0; i + stride < end; i += stride) { const a = track[i]!, b = track[i + stride]!, age = (time - b.t) / 86400, warm = Math.exp(-age / 5);
      const ours = held_(b), g = (0.10 + 1.5 * Math.exp(-age / 1.6) + 0.42 * Math.exp(-age / 14)) * (1 - 3.9 * ours * (1 - ours)) * mix(1, 0.62, ours);
      spiral.line(carry(a), carry(b), [g * mix(0.16, 1.3, warm), g * mix(0.62, 0.82, warm), g * mix(1.0, 0.34, warm)], undefined, 3.2 + 3 * warm); }
    const last = track[Math.max(0, end - 1)]!, next = track[Math.min(track.length - 1, end)]!, head = carry(last).clone().lerp(carry(next), clamp((time - last.t) / Math.max(1, next.t - last.t))); spiral.done(); heads.position.set([head.x, head.y, head.z], 0); { const g = smooth(6, 16, last.p.length()) * mix(0.35, 1, smooth(16, 18, t)); heads.colour.set([14 * g, 11 * g, 8 * g], 0); } heads.size[0] = 24; heads.show(1);
    const normal = new Vector3(0, 1, 0), tilt = curve([[0, 34], [11, 50], [18.5, 24]])(t), az = curve([[0, 20], [10, 8], [18.5, -30]])(t), dist = Math.exp(curve([[0, Math.log(15)], [4.5, Math.log(34)], [8.8, Math.log(112)], [10.6, Math.log(122)], [15.4, Math.log(4.2)], [18.5, Math.log(3.0)]])(t)), aim = moon.clone().multiplyScalar(smooth(8.6, 13.4, t));
    const eye = new Vector3(Math.cos(az * DEG) * Math.cos(tilt * DEG), Math.sin(tilt * DEG), Math.sin(az * DEG) * Math.cos(tilt * DEG)).multiplyScalar(dist).add(aim);
    return { time, eye, look: aim, up: normal, fov: 38, lens: { air: 2, exposure: 1.3, stars: 0.9, milky: 0.014, bloom: 0.16, sunGain: 5000, clouds: 0.9 } };
  } };

// ---------------------------------------------------------------- 5. Threads round the Moon
const threads = new Ribbons(60000), beads = new Lights(600); let family: { orbit: CislunarOrbit; points: Cr3bpState[]; colour: number[] }[] = [];
let gauze: { family: string; order: number; points: Cr3bpState[] }[] = [];
const THREADS = unix("2027-01-14T06:00:00Z");
const the_threads: Shot = { name: "threads", start: 74, end: 88, fadeIn: 1.45, layers: [threads, beads],
  async prepare() {
    gauze = await (await fetch("/film/families.json")).json();
    const tones: Record<string, number[]> = { nrho: [1.5, 0.42, 0.75], "l2-halo": [1.5, 0.80, 0.22], "l1-halo": [0.25, 0.95, 1.5], "l1-lyapunov": [0.35, 1.2, 0.75], dro: [0.75, 0.55, 1.6] };
    family = cislunarOrbits().map(orbit => { const points: Cr3bpState[] = [], n = 700; for (const row of flow(orbit, n)) points.push(row); return { orbit, points, colour: tones[orbit.id]! }; });
  },
  at(t) {
    const time = THREADS + t * 5200, frame = earthMoonFrame(time), moon = moonAt(time), x = vec(frame.xAxis).normalize(), z = vec(frame.zAxis).normalize(), y = z.clone().cross(x); threads.clear(); let n = 0;
    // Each family entire, as gauze: member after member drawing itself, out from the orbit it grew from.
    const hues: Record<string, (k: number) => number[]> = { l2: k => [1.5, mix(0.42, 0.95, k), mix(0.85, 0.20, k)], l1: k => [mix(0.12, 0.35, k), mix(0.75, 1.1, k), 1.5], dro: k => [mix(0.75, 0.45, k), 0.52, 1.6] };
    // The rotating frame at this instant, as one matrix: every orbit is fixed in it.
    const zero = vec(cr3bpToEci([0, 0, 0, 0, 0, 0], time).positionM), ex = vec(cr3bpToEci([1, 0, 0, 0, 0, 0], time).positionM).sub(zero), ey = vec(cr3bpToEci([0, 1, 0, 0, 0, 0], time).positionM).sub(zero), ez = vec(cr3bpToEci([0, 0, 1, 0, 0, 0], time).positionM).sub(zero), place = (q: readonly number[]) => new Vector3(zero.x + ex.x * q[0]! + ey.x * q[1]! + ez.x * q[2]!, zero.y + ex.y * q[0]! + ey.y * q[1]! + ez.y * q[2]!, zero.z + ex.z * q[0]! + ey.z * q[1]! + ez.z * q[2]!);
    for (const g of gauze) {
      const k = clamp(Math.abs(g.order) / 24), begin = 2.1 + Math.abs(g.order) * 0.17 + (g.family === "dro" ? 2.2 : g.family === "l1" ? 1.0 : 0), n_ = g.points.length - 1, drawn = smooth(begin, begin + 3.4, t) * n_; if (drawn <= 1) continue; const c = hues[g.family]!(k), run = (t * 0.10 + k * 0.9) % 1 * n_; let was = place(g.points[0]!);
      for (let j = 1; j <= drawn; j += 1) { const now = place(g.points[j]!), behind = ((run - j + n_) % n_) / n_, b = 0.085 + 0.30 * Math.exp(-behind * 9) + 1.4 * Math.exp(-(drawn - j) / 9) * (drawn < n_ - 1 ? 1 : 0); threads.line(was, now, [c[0]! * b, c[1]! * b, c[2]! * b], undefined, 2.6); was = now; }
    }
    family.forEach(({ points, colour, orbit }, i) => {
      const p = points.map(s => vec(cr3bpToEci(s, time).positionM)), born = 0.1 + i * 1.0, drawn = smooth(born, born + 4.2, t) * p.length, head = (t * 0.075 / Math.sqrt(orbit.period / 2) + i * 0.21) % 1 * p.length;
      for (let k = 1; k < drawn; k += 1) { const behind = ((head - k + p.length) % p.length) / p.length, tip = Math.exp(-(drawn - k) / 16) * (drawn < p.length - 1 ? 1 : 0), g = 0.20 + 1.5 * Math.exp(-behind * 15) + 3.5 * tip; threads.line(p[k - 1]!, p[k]!, colour.map(c => c * g), undefined, 5 + 4 * Math.exp(-behind * 15)); }
      if (drawn >= p.length - 1) { const h = p[Math.floor(head)]!.clone().lerp(p[Math.min(p.length - 1, Math.floor(head) + 1)]!, head % 1); beads.position.set([h.x, h.y, h.z], n * 3); beads.colour.set(colour.map(c => 4 + c * 5), n * 3); beads.size[n] = 26; n += 1; }
    });
    threads.done(); beads.show(n);
    const az = curve([[0, -58], [14, -22]])(t), el = curve([[0, 24], [14, 9]])(t), d = curve([[0, 24], [8, 19.5], [14, 11.5]])(t);
    const out = x.clone().multiplyScalar(Math.cos(az * DEG)).addScaledVector(y, Math.sin(az * DEG)).multiplyScalar(Math.cos(el * DEG)).addScaledVector(z, Math.sin(el * DEG));
    return { time, eye: moon.clone().addScaledVector(out, d), look: moon.clone().addScaledVector(x, curve([[0, -2.4], [14, 0]])(t)), up: z, fov: 44, lens: { air: 2, exposure: 1.3, stars: 1.0, milky: 0.016, bloom: 0.15, relief: 1 } };
  } };
function* flow(orbit: CislunarOrbit, n: number): Generator<Cr3bpState> {
  const MU = 0.012150585; let s = [...orbit.state]; const steps = 6, h = orbit.period / n / steps;
  const f = (q: number[]) => { const [x, y, z, u, v, w] = q as [number, number, number, number, number, number], a = Math.hypot(x + MU, y, z) ** 3, b = Math.hypot(x - 1 + MU, y, z) ** 3; return [u, v, w, x + 2 * v - (1 - MU) * (x + MU) / a - MU * (x - 1 + MU) / b, y - 2 * u - (1 - MU) * y / a - MU * y / b, -(1 - MU) * z / a - MU * z / b]; };
  const go = (q: number[], k: number[], m: number) => q.map((v, i) => v + k[i]! * m);
  yield s as unknown as Cr3bpState;
  for (let i = 0; i < n; i += 1) { for (let j = 0; j < steps; j += 1) { const a = f(s), b = f(go(s, a, h / 2)), c = f(go(s, b, h / 2)), d = f(go(s, c, h)); s = s.map((v, k) => v + h / 6 * (a[k]! + 2 * b[k]! + 2 * c[k]! + d[k]!)); } yield s as unknown as Cr3bpState; }
}

// ---------------------------------------------------------------- 6. Earthrise over the far side
const RISE = unix("2026-12-16T00:00:00Z");
const earthrise: Shot = { name: "earthrise", start: 86.3, end: 103.8, fadeIn: 1.7, layers: [], at(t) {
  const time = RISE + t * 20, lat = mix(-73.5, -82.5, t / 16.2), km = curve([[0, 36], [16.2, 28]])(t), eye = overMoon(lat, 168, km, time), ahead = overMoon(lat - 12, 168, 0, time), moon = moonAt(time), up = eye.clone().sub(moon).normalize();
  const flat = ahead.sub(eye); flat.addScaledVector(up, -flat.dot(up)).normalize(); const earth = eye.clone().negate().normalize(), bearing = earth.clone().addScaledVector(up, -earth.dot(up)).normalize();
  const f = flat.lerp(bearing, 0.85).normalize(), right = f.clone().cross(up).normalize(), look = turned(f, right, curve([[0, -17], [8, -11], [16.2, -7.4]])(t));
  return { time, eye, look: eye.clone().add(look), up, fov: curve([[0, 34], [16.2, 11]])(t), lens: { air: 2, exposure: 2.6, stars: 0.16, milky: 0.002, bloom: 0.10, moonRelief: true, relief: 1.2, earthshine: 0.003, cities: 0.28, detail: 0.6 } };
} };

// ---------------------------------------------------------------- 7. Totality, from the Moon
const SITE = [-47, 89.5] as const, RELIEF = 1.15; let ground = 0;
/** When the last of the Sun goes behind the Earth, as seen from the site. */
const COVERED = (() => { const sun = (t: number) => { const p = overMoon(SITE[0], SITE[1], 2, t); return solarIlluminationFraction([p.x * RE, -p.z * RE, p.y * RE], sunPositionEciM(t)); }; let a = unix("2026-03-03T09:30:00Z"), b = unix("2026-03-03T11:33:00Z"); for (let i = 0; i < 30; i += 1) { const m = (a + b) / 2; if (sun(m) > 0.0005) a = m; else b = m; } return a; })();
const totality: Shot = { name: "totality", start: 101.4, end: 132, fadeIn: 2.4, dip: true, layers: [], prepare() { ground = Math.max(...[-0.6, -0.3, 0, 0.3, 0.6].flatMap(a => [-0.6, -0.3, 0, 0.3, 0.6].map(b => terrain(SITE[0] + a, SITE[1] + b, RELIEF)))); }, at(t) {
  const time = COVERED + curve([[0, -1000], [8.4, 0], [14, 1000], [31, 2800]])(t), eye = overMoon(SITE[0], SITE[1], ground + curve([[0, 1.6], [31.2, 2.8]])(t), time), moon = moonAt(time), up = eye.clone().sub(moon).normalize(), earth = eye.clone().negate().normalize();
  const right = earth.clone().cross(up).normalize(), fov = curve([[0, 12], [9, 7.0], [15.5, 6.0], [31, 27]])(t), look = turned(earth, right, curve([[0, -2.5], [9, -1.0], [15.5, -0.5], [31, 2.6]])(t));
  return { time, eye, look: eye.clone().add(look), up, fov, lens: { air: 3, exposure: curve([[0, 0.9], [6, 1.1], [8.3, 2.4], [12, 14], [31, 17]])(t), stars: curve([[0, 0.0], [9, 0.02], [17, 3.2]])(t), milky: curve([[9, 0], [18, 0.006]])(t), zodiac: curve([[9, 0], [22, 0.0014]])(t), fill: 0.0014, detail: 0.35, ring: 1.1, scatter: 0.55, bloom: curve([[0, 0.10], [12, 0.20]])(t), moonRelief: true, relief: RELIEF, copper: 7, cities: 0.012, night: 0, airglow: 0.02, sunGain: 5000, earthshine: 0, clouds: 0.9 } };
} };

export const shots: Shot[] = [dawn, seventy, the_web, the_spiral, the_threads, earthrise, totality];
export const LENGTH = 132;
