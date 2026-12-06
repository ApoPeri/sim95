/**
 * Low-thrust Earth-to-Moon transfer with Q-law guidance on the closed-form steering laws.
 *
 * 1. Spiral (orbit-averaged, `solveQLaw`): from the departure orbit, the Q-law drives the orbit
 *    into the Moon's orbital plane and toward an apoapsis at the Moon's distance. The a/e target is
 *    re-chosen every revolution so the orbit's period brings an apoapsis passage onto the Moon's
 *    passage of the apse line (period phasing, below). Ends once the apoapsis reaches
 *    `handoffApoapsisFraction` of the Moon's distance, where lunar gravity stops being a small
 *    perturbation.
 * 2. Encounter (numerical): Cartesian RK4 under Earth, Moon and Sun point-mass gravity plus thrust.
 *    The same Q-law decision (same laws, same phasing target) is taken on the osculating geocentric
 *    elements every quarter revolution, until the spacecraft enters the Moon's sphere of influence.
 * 3. Capture: inside the sphere of influence, thrust opposes the Moon-relative velocity until the
 *    Moon-centred orbit is bound with its apoapsis well inside the sphere.
 * 4. Lunar Q-law: the Q-law is then applied in the Moon-centred frame (ECI axes) toward the target
 *    lunar orbit, deciding once per lunar revolution, still flown under full point-mass gravity.
 *
 * The thruster is off in Earth's or the Moon's shadow throughout. Period phasing: with the apse
 * line fixed, let phi be how far the Moon is ahead of the apoapsis direction when the spacecraft
 * next reaches apoapsis. After j further revolutions of period T the Moon has moved n_moon j T, so
 * T = (2 pi m - phi) / (j n_moon) for integers j, m puts the Moon at the apoapsis; the feasible
 * (j, m) needing the smallest change of semi-major axis is targeted.
 */
import { EARTH_MU_M3_S2, TAU, WGS84_SEMI_MAJOR_AXIS_M } from "../constants.ts";
import { solarIlluminationFractionEarthMoon } from "../environment/eclipse.ts";
import { MOON_GM_M3_S2, MOON_RADIUS_M, moonPositionEciM, moonStateEci } from "../environment/moon.ts";
import { pointMassAccelerationInto } from "../environment/point-mass.ts";
import { sunDirectionEci, sunPositionEciM } from "../environment/sun.ts";
import type { OrbitalElements, Vector3 } from "../types.ts";
import { finite, positive } from "../validation.ts";
import {
  chooseQLawControl, EARTH_QLAW_BODY, qLawConverged, resolveQLawSettings, solveQLaw, STANDARD_GRAVITY,
  type QLawResult, type QLawTargetElements, type QLawTolerances, type QLawWeights,
} from "./maneuvers-qlaw.ts";
import { eccentricFromTrue, steeringAccelerationRtn, sunlitWindows, type QLawBody, type QLawSteeringLaw } from "./qlaw-averages.ts";

export const MOON_QLAW_BODY: QLawBody = { muM3S2: MOON_GM_M3_S2, radiusM: MOON_RADIUS_M, j2: 2.033e-4 };
/** Laplace sphere of influence of the Moon, m. */
/**
 * Default lunar-orbit tolerances: Earth's pull makes the osculating Moon-centred elements of a
 * low lunar orbit wander by about this much within a revolution.
 */
export const LUNAR_DEFAULT_TOLERANCES: QLawTolerances = { semiMajorAxisM: 20e3, eccentricity: 0.01, inclinationRad: 0.01, raanRad: 0.01, argumentOfPeriapsisRad: 0.02 };
/** How closely the geocentric orbit must match the phasing target before coasting to the Moon. */
const PHASING_TOLERANCES = (moonDistanceM: number): QLawTolerances => ({ semiMajorAxisM: 0.01 * moonDistanceM, eccentricity: 0.01, inclinationRad: 0.01, raanRad: 0.02 });
export const MOON_SOI_RADIUS_M = 384400e3 * (MOON_GM_M3_S2 / EARTH_MU_M3_S2) ** 0.4;

export interface LunarArrivalOptions {
  readonly startUnixS: number;
  readonly maxDurationS: number;
  readonly thrustN: number;
  readonly ispS: number;
  readonly initialMassKg: number;
  readonly dryMassKg?: number;
  /** Target lunar orbit: Moon-centred elements with ECI axes. */
  readonly lunarTarget: QLawTargetElements;
  readonly lunarWeights?: QLawWeights;
  readonly lunarTolerances?: QLawTolerances;
  /** Thruster off in Earth and Moon shadow (default true). */
  readonly eclipses?: boolean;
  /** Q-law effectivity cutoff for every phase (default 0.2). */
  readonly effectivity?: number;
  /**
   * The averaged spiral ends once the orbit is phased with the Moon, or at the latest when its
   * apoapsis reaches this fraction of the Moon's distance (default 1.05).
   */
  readonly handoffApoapsisFraction?: number;
  /** Lowest perigee radius allowed while phasing, as a fraction of the Moon's distance (default 0.7). */
  readonly phasingPerigeeFraction?: number;
  /** Largest integration step of the numerical phases, s (default 600). */
  readonly maxStepS?: number;
}

export type LunarArrivalStatus = "arrived" | "timeLimit" | "propellant" | "impact" | "escaped" | "invalidOrbit";
export type LunarArrivalMode = "spiral" | "encounter" | "capture" | "lunar";

export interface LunarArrivalResult {
  readonly status: LunarArrivalStatus;
  readonly startUnixS: number;
  readonly endUnixS: number;
  /** The averaged geocentric spiral. */
  readonly spiral: QLawResult;
  /** Start of the numerical phases (end of the spiral). */
  readonly handoffUnixS: number;
  /** First time the Moon-centred orbit was bound inside the sphere of influence, if reached. */
  readonly captureUnixS: number | null;
  /** Numerical phases: one entry per integration step. */
  readonly samples: {
    readonly timesUnixS: Float64Array;
    /** Geocentric ECI position and velocity, 6 per sample. */
    readonly states: Float64Array;
    readonly massKg: Float64Array;
    /** Law code while thrusting (0 off, 1-5 laws A-E, 6 capture retro-thrust). */
    readonly thrust: Uint8Array;
    readonly count: number;
  };
  /** Moon-centred elements at the end, when the orbit is bound to the Moon. */
  readonly finalLunarElements: OrbitalElements | null;
  readonly finalMassKg: number;
  readonly deltaVMps: number;
  readonly propellantKg: number;
  readonly mode: LunarArrivalMode;
}

const LAW_CODES: Record<QLawSteeringLaw, number> = { A: 1, B: 2, C: 3, D: 4, E: 5 };

interface Osculating {
  a: number; e: number; i: number; raan: number; w: number; nu: number; M: number;
  rHat: Vector3; tHat: Vector3; nHat: Vector3;
}

const dot = (a: ArrayLike<number>, b: ArrayLike<number>): number => a[0]! * b[0]! + a[1]! * b[1]! + a[2]! * b[2]!;
const cross = (a: ArrayLike<number>, b: ArrayLike<number>): Vector3 => [a[1]! * b[2]! - a[2]! * b[1]!, a[2]! * b[0]! - a[0]! * b[2]!, a[0]! * b[1]! - a[1]! * b[0]!];
const norm = (a: ArrayLike<number>): number => Math.hypot(a[0]!, a[1]!, a[2]!);
const mod2pi = (x: number): number => ((x % TAU) + TAU) % TAU;

/** Osculating elements and RTN basis; null when the orbit is not bound (e >= 1). */
function osculate(r: Vector3, v: Vector3, mu: number): Osculating | null {
  const rn = norm(r);
  const v2 = dot(v, v);
  const h = cross(r, v);
  const hn = norm(h);
  const inv = 2 / rn - v2 / mu;
  if (!(inv > 0) || !(hn > 0)) return null;
  const a = 1 / inv;
  const rv = dot(r, v);
  const ev: Vector3 = [((v2 - mu / rn) * r[0] - rv * v[0]) / mu, ((v2 - mu / rn) * r[1] - rv * v[1]) / mu, ((v2 - mu / rn) * r[2] - rv * v[2]) / mu];
  const e = norm(ev);
  if (!(e < 1)) return null;
  const nHat: Vector3 = [h[0] / hn, h[1] / hn, h[2] / hn];
  const i = Math.acos(Math.max(-1, Math.min(1, nHat[2])));
  const raan = Math.hypot(nHat[0], nHat[1]) < 1e-12 ? 0 : Math.atan2(nHat[0], -nHat[1]);
  const node: Vector3 = [Math.cos(raan), Math.sin(raan), 0];
  const m = cross(nHat, node);
  const u = Math.atan2(dot(r, m), dot(r, node));
  const w = e < 1e-10 ? 0 : Math.atan2(dot(ev, m), dot(ev, node));
  const nu = u - w;
  const E = eccentricFromTrue(nu, e);
  const rHat: Vector3 = [r[0] / rn, r[1] / rn, r[2] / rn];
  return { a, e, i, raan: mod2pi(raan), w: mod2pi(w), nu, M: mod2pi(E - e * Math.sin(E)), rHat, tHat: cross(nHat, rHat), nHat };
}

/** The Moon's orbital plane, distance and angular rate at time t (geocentric ECI). */
function moonGeometry(t: number): { r: Vector3; distance: number; hHat: Vector3; inclination: number; raan: number; rate: number } {
  const s = moonStateEci(t);
  const h = cross(s.positionM, s.velocityMps);
  const hn = norm(h);
  const hHat: Vector3 = [h[0] / hn, h[1] / hn, h[2] / hn];
  const distance = norm(s.positionM);
  return { r: s.positionM, distance, hHat, inclination: Math.acos(hHat[2]), raan: mod2pi(Math.atan2(hHat[0], -hHat[1])), rate: hn / distance ** 2 };
}

/**
 * Geocentric Q-law target that matches the Moon's plane and puts an apoapsis at the Moon's
 * distance on the Moon's position (period phasing, see the file comment).
 */
export function lunarPhasingTarget(t: number, el: OrbitalElements, perigeeFraction = 0.3): QLawTargetElements {
  const moon = moonGeometry(t);
  const mu = EARTH_MU_M3_S2;
  const a = el.semiMajorAxisM;
  const n = Math.sqrt(mu / a ** 3);
  const tau = mod2pi(Math.PI - el.meanAnomalyRad) / n;
  // Apoapsis direction (minus the periapsis unit vector).
  const cO = Math.cos(el.raanRad), sO = Math.sin(el.raanRad), cw = Math.cos(el.argumentOfPeriapsisRad), sw = Math.sin(el.argumentOfPeriapsisRad);
  const ci = Math.cos(el.inclinationRad), si = Math.sin(el.inclinationRad);
  const apo: Vector3 = [-(cO * cw - sO * sw * ci), -(sO * cw + cO * sw * ci), -(sw * si)];
  const rm = moonPositionEciM(t + tau);
  const rmHat: Vector3 = [rm[0] / norm(rm), rm[1] / norm(rm), rm[2] / norm(rm)];
  const phi = mod2pi(Math.atan2(dot(cross(apo, rmHat), moon.hHat), dot(apo, rmHat)));
  const base = { inclinationRad: moon.inclination, raanRad: moon.raan };
  // Aim the apoapsis a quarter of the sphere of influence inside the Moon's distance at encounter.
  const apoapsisAt = (time: number): number => norm(moonPositionEciM(time)) - 0.25 * MOON_SOI_RADIUS_M;
  const shape = (aT: number, raT: number): QLawTargetElements => ({ ...base, semiMajorAxisM: aT, eccentricity: Math.max(1e-3, raT / aT - 1) });
  const encounterTolerance = 0.5 * MOON_SOI_RADIUS_M / moon.distance;
  if (phi < encounterTolerance || TAU - phi < encounterTolerance) {
    const raT = apoapsisAt(t + tau);
    return shape(Math.min(raT, Math.max((1 + perigeeFraction) * raT / 2, a)), raT);
  }
  let best: { aT: number; raT: number; cost: number } | null = null;
  for (let j = 1; j <= 8; j++) {
    for (let m = 1; m <= j + 1; m++) {
      const T = (TAU * m - phi) / (j * moon.rate);
      if (!(T > 0)) continue;
      const raT = apoapsisAt(t + tau + j * T);
      const aT = Math.cbrt(mu * (T / TAU) ** 2);
      if (aT < (1 + perigeeFraction) * raT / 2 || aT > raT) continue;
      const cost = Math.abs(aT - a) / raT + 0.02 * j;
      if (!best || cost < best.cost) best = { aT, raT, cost };
    }
  }
  if (best) return shape(best.aT, best.raT);
  const raT = apoapsisAt(t + tau);
  return shape((1 + perigeeFraction) * raT / 2 + (1 - perigeeFraction) * raT / 4, raT);
}

/**
 * Fly a low-thrust transfer from a geocentric orbit to a target lunar orbit. `initial` holds
 * geocentric mean elements (ECI) at or before `startUnixS`.
 */
export function solveLunarArrival(initial: OrbitalElements, options: LunarArrivalOptions): LunarArrivalResult {
  finite(options.startUnixS, "startUnixS");
  positive(options.maxDurationS, "maxDurationS");
  positive(options.thrustN, "thrustN");
  positive(options.ispS, "ispS");
  positive(options.initialMassKg, "initialMassKg");
  const dry = options.dryMassKg ?? 0;
  const eclipses = options.eclipses ?? true;
  const eta = options.effectivity ?? 0.2;
  const handoff = options.handoffApoapsisFraction ?? 1.05;
  const perigeeFraction = options.phasingPerigeeFraction ?? 0.7;
  const maxStep = options.maxStepS ?? 600;
  const end = options.startUnixS + options.maxDurationS;
  const mdot = options.thrustN / (options.ispS * STANDARD_GRAVITY);
  // Periapsis penalty: high enough to ride out Earth's pull on large capture orbits, but below
  // the target orbit's own periapsis.
  const targetRp = options.lunarTarget.semiMajorAxisM !== undefined ? options.lunarTarget.semiMajorAxisM * (1 - (options.lunarTarget.eccentricity ?? 0)) : Infinity;
  const lunarRpMin = Math.max(MOON_RADIUS_M + 30e3, Math.min(MOON_RADIUS_M + 1000e3, MOON_RADIUS_M + 0.5 * (targetRp - MOON_RADIUS_M)));
  const lunarSettings = resolveQLawSettings(options.lunarTarget, options.lunarWeights, { ...LUNAR_DEFAULT_TOLERANCES, ...options.lunarTolerances }, lunarRpMin);

  // ---- 1. averaged spiral
  const spiral = solveQLaw(initial, {
    target: lunarPhasingTarget(options.startUnixS, initial, perigeeFraction),
    retarget: (t, el) => lunarPhasingTarget(t, el, perigeeFraction),
    stopWhen: (t, el) => {
      if (el.semiMajorAxisM * (1 + el.eccentricity) >= handoff * moonGeometry(t).distance) return true;
      // The averaged model ignores lunar gravity: hand over before passing near the Moon.
      const [p] = stateFromElements(el, EARTH_MU_M3_S2);
      const m = moonPositionEciM(t);
      return Math.hypot(p[0] - m[0], p[1] - m[1], p[2] - m[2]) < 1.5 * MOON_SOI_RADIUS_M;
    },
    startUnixS: options.startUnixS, maxDurationS: options.maxDurationS, thrustN: options.thrustN, ispS: options.ispS,
    initialMassKg: options.initialMassKg, dryMassKg: dry, eclipses, effectivity: eta, maxArcS: 6 * 3600,
    tolerances: PHASING_TOLERANCES(moonGeometry(options.startUnixS).distance),
  });
  const times: number[] = [];
  const states: number[] = [];
  const masses: number[] = [];
  const thrustCodes: number[] = [];
  const fail = (status: LunarArrivalStatus): LunarArrivalResult => ({
    status, startUnixS: options.startUnixS, endUnixS: spiral.endUnixS, spiral, handoffUnixS: spiral.endUnixS, captureUnixS: null,
    samples: { timesUnixS: new Float64Array(0), states: new Float64Array(0), massKg: new Float64Array(0), thrust: new Uint8Array(0), count: 0 },
    finalLunarElements: null, finalMassKg: spiral.finalMassKg, deltaVMps: spiral.deltaVMps, propellantKg: spiral.propellantKg, mode: "spiral",
  });
  if (spiral.status !== "converged") return fail(spiral.status === "timeLimit" ? "timeLimit" : spiral.status === "propellant" ? "propellant" : "invalidOrbit");

  // ---- 2-4. numerical phases
  let t = spiral.endUnixS;
  let mass = spiral.finalMassKg;
  const el0 = spiral.final;
  const s0 = stateFromElements(el0, EARTH_MU_M3_S2);
  const y = new Float64Array([...s0[0], ...s0[1]]);
  let mode: LunarArrivalMode = "encounter";
  let status: LunarArrivalStatus = "timeLimit";
  let captureUnixS: number | null = null;
  let decision: { law: QLawSteeringLaw | null; sign: number; windows: [number, number][]; until: number } = { law: null, sign: 0, windows: [], until: -Infinity };
  const acc = new Float64Array(3);
  const k = [new Float64Array(6), new Float64Array(6), new Float64Array(6), new Float64Array(6)];
  const tmp = new Float64Array(6);

  const record = (code: number): void => {
    times.push(t);
    for (let j = 0; j < 6; j++) states.push(y[j]!);
    masses.push(mass);
    thrustCodes.push(code);
  };

  const deriv = (time: number, s: Float64Array, thrust: Vector3, out: Float64Array): void => {
    pointMassAccelerationInto(s, moonPositionEciM(time), sunPositionEciM(time), acc, 0);
    out[0] = s[3]!; out[1] = s[4]!; out[2] = s[5]!;
    out[3] = acc[0]! + thrust[0]; out[4] = acc[1]! + thrust[1]; out[5] = acc[2]! + thrust[2];
  };

  let alongTrack = 0;
  let alongUntil = -Infinity;
  const maxSteps = 5_000_000;
  for (let step = 0; step < maxSteps; step++) {
    if (t >= end) { status = "timeLimit"; break; }
    const rm = moonPositionEciM(t);
    const sm = moonStateEci(t);
    const r: Vector3 = [y[0]!, y[1]!, y[2]!];
    const v: Vector3 = [y[3]!, y[4]!, y[5]!];
    const d: Vector3 = [r[0] - rm[0], r[1] - rm[1], r[2] - rm[2]];
    const vRel: Vector3 = [v[0] - sm.velocityMps[0], v[1] - sm.velocityMps[1], v[2] - sm.velocityMps[2]];
    const dn = norm(d);
    const rn = norm(r);
    if (dn <= MOON_RADIUS_M || rn <= WGS84_SEMI_MAJOR_AXIS_M) { status = "impact"; break; }
    if (rn > 3e9) { status = "escaped"; break; }
    const lunarOsc = dn < 1.5 * MOON_SOI_RADIUS_M ? osculate(d, vRel, MOON_GM_M3_S2) : null;

    // mode transitions
    if (mode === "encounter" && dn < MOON_SOI_RADIUS_M) { mode = "capture"; decision.until = -Infinity; }
    const safeRp = MOON_RADIUS_M + 100e3;
    if (mode === "capture") {
      if (lunarOsc && lunarOsc.a * (1 + lunarOsc.e) < 1.2 * MOON_SOI_RADIUS_M && lunarOsc.a * (1 - lunarOsc.e) > safeRp) {
        mode = "lunar"; decision.until = -Infinity; captureUnixS ??= t;
      } else if (dn > 1.1 * MOON_SOI_RADIUS_M) { mode = "encounter"; decision.until = -Infinity; }
    } else if (mode === "lunar" && (!lunarOsc || dn > 1.2 * MOON_SOI_RADIUS_M || lunarOsc.a * (1 + lunarOsc.e) > 1.5 * MOON_SOI_RADIUS_M)) {
      mode = "capture"; decision.until = -Infinity;
    }

    const f = options.thrustN / mass;
    let thrust: Vector3 = [0, 0, 0];
    let code = 0;
    const sunM = sunPositionEciM(t);
    const lit = !eclipses || solarIlluminationFractionEarthMoon(r, sunM, rm) > 0.5;
    let period: number;

    if (mode === "lunar") {
      const o = lunarOsc!;
      period = TAU * Math.sqrt(o.a ** 3 / MOON_GM_M3_S2);
      const x = [o.a, o.e, o.i, o.raan, o.w];
      if (qLawConverged(x, lunarSettings)) { status = "arrived"; break; }
      if (t >= decision.until) {
        const win = eclipses ? sunlitWindows(o.a, o.e, o.i, o.raan, o.w, sunDirectionEci(t), MOON_RADIUS_M) : [[0, TAU] as [number, number]];
        const c = chooseQLawControl(x, f, MOON_GM_M3_S2, lunarSettings, win, eta);
        let dt = Math.min(period, 0.5 * 86400);
        if (c.law !== null) {
          for (let j = 0; j < 5; j++) {
            if (!(lunarSettings.weights[j]! > 0)) continue;
            const err = j >= 3 ? ((((x[j]! - lunarSettings.target[j]! + Math.PI) % TAU) + TAU) % TAU) - Math.PI : x[j]! - lunarSettings.target[j]!;
            const rate = c.rates[j]!;
            if (Math.abs(err) > 0.5 * lunarSettings.tolerances[j]! && err * rate < 0) dt = Math.min(dt, Math.max(60, Math.abs(err / rate)));
          }
        }
        decision = { law: c.law, sign: c.sign, windows: c.windows, until: t + dt };
      }
      ({ thrust, code } = lawThrust(decision, o, f, lit));
    } else if (mode === "capture") {
      period = TAU * Math.sqrt(dn ** 3 / MOON_GM_M3_S2);
      // Retro-thrust against the Moon-relative velocity; while the conic's periapsis is unsafe,
      // thrust along the Moon-relative transverse direction instead, which raises it.
      const vn = norm(vRel);
      const h = cross(d, vRel);
      const hn = norm(h);
      const energy = vn * vn / 2 - MOON_GM_M3_S2 / dn;
      const ecc = Math.sqrt(Math.max(0, 1 + 2 * energy * hn * hn / MOON_GM_M3_S2 ** 2));
      const rp = hn * hn / MOON_GM_M3_S2 / (1 + ecc);
      if (lit && vn > 0 && hn > 0) {
        if (rp < safeRp) {
          const tHat = cross(h, d);
          const tn = norm(tHat);
          thrust = [tHat[0] / tn * f, tHat[1] / tn * f, tHat[2] / tn * f];
        } else thrust = [-vRel[0] / vn * f, -vRel[1] / vn * f, -vRel[2] / vn * f];
        code = 6;
      }
    } else {
      const o = osculate(r, v, EARTH_MU_M3_S2);
      if (!o) {
        period = 27.3 * 86400;
        const vn = norm(v);
        if (lit && vn > 0) { thrust = [-v[0] / vn * f, -v[1] / vn * f, -v[2] / vn * f]; code = 1; }
        decision.until = -Infinity;
      } else {
        period = TAU * Math.sqrt(o.a ** 3 / EARTH_MU_M3_S2);
        if (t >= decision.until) {
          const plan = planEncounter(t, y, f, Math.min(ENCOUNTER_HORIZON_S, 2.2 * period));
          alongTrack = plan.sign;
          decision = { law: null, sign: 0, windows: [], until: t + (plan.sign === 0 ? ENCOUNTER_REPLAN_S : Math.min(plan.thrustS, ENCOUNTER_REPLAN_S)) };
          alongUntil = t + plan.thrustS;
        }
        if (alongTrack !== 0 && t < alongUntil && lit) {
          const vn = norm(v);
          thrust = [alongTrack * v[0] / vn * f, alongTrack * v[1] / vn * f, alongTrack * v[2] / vn * f];
          code = 1;
        }
      }
    }
    if (code !== 0 && mass - mdot * 1 < dry) { status = "propellant"; break; }
    record(code);

    // step size: resolve the faster of the Earth and Moon orbits
    let h = Math.min(maxStep, Math.max(5, 0.01 * Math.sqrt(rn ** 3 / EARTH_MU_M3_S2)));
    if (dn < 3 * MOON_SOI_RADIUS_M) h = Math.min(h, Math.max(5, 0.01 * Math.sqrt(dn ** 3 / MOON_GM_M3_S2)));
    h = Math.min(h, period / 100, end - t);
    if (code !== 0 && mass - mdot * h < dry) h = Math.max(1, (mass - dry) / mdot);

    // RK4 with the thrust acceleration held over the step
    deriv(t, y, thrust, k[0]!);
    for (let j = 0; j < 6; j++) tmp[j] = y[j]! + h / 2 * k[0]![j]!;
    deriv(t + h / 2, tmp, thrust, k[1]!);
    for (let j = 0; j < 6; j++) tmp[j] = y[j]! + h / 2 * k[1]![j]!;
    deriv(t + h / 2, tmp, thrust, k[2]!);
    for (let j = 0; j < 6; j++) tmp[j] = y[j]! + h * k[2]![j]!;
    deriv(t + h, tmp, thrust, k[3]!);
    for (let j = 0; j < 6; j++) y[j] = y[j]! + h / 6 * (k[0]![j]! + 2 * k[1]![j]! + 2 * k[2]![j]! + k[3]![j]!);
    if (code !== 0) mass -= mdot * h;
    t += h;
  }
  record(0);

  const rm = moonStateEci(t);
  const finalOsc = osculate([y[0]! - rm.positionM[0], y[1]! - rm.positionM[1], y[2]! - rm.positionM[2]], [y[3]! - rm.velocityMps[0], y[4]! - rm.velocityMps[1], y[5]! - rm.velocityMps[2]], MOON_GM_M3_S2);
  return {
    status, startUnixS: options.startUnixS, endUnixS: t, spiral, handoffUnixS: spiral.endUnixS, captureUnixS,
    samples: { timesUnixS: Float64Array.from(times), states: Float64Array.from(states), massKg: Float64Array.from(masses), thrust: Uint8Array.from(thrustCodes), count: times.length },
    finalLunarElements: finalOsc ? { semiMajorAxisM: finalOsc.a, eccentricity: finalOsc.e, inclinationRad: finalOsc.i, raanRad: finalOsc.raan, argumentOfPeriapsisRad: finalOsc.w, meanAnomalyRad: finalOsc.M, epochUnixS: t } : null,
    finalMassKg: mass,
    deltaVMps: options.ispS * STANDARD_GRAVITY * Math.log(options.initialMassKg / mass),
    propellantKg: options.initialMassKg - mass,
    mode,
  };
}

const ENCOUNTER_HORIZON_S = 60 * 86400;
const ENCOUNTER_REPLAN_S = 86400;
const ENCOUNTER_STEP_S = 1800;
/** Closest approach the encounter targeting aims for, m. */
export const ENCOUNTER_AIM_M = 10000e3;
const ENCOUNTER_THRUST_GRID_S = [-4, -3, -2, -1.5, -1, -0.5, -0.25, 0, 0.25, 0.5, 1, 1.5, 2, 3, 4].map(d => d * 86400);

/**
 * Encounter targeting by single shooting in the point-mass model: thrust along (+) or against
 * (-) the velocity for |s| seconds from now, then coast; choose s so the predicted closest
 * approach to the Moon within the horizon comes nearest ENCOUNTER_AIM_M (and above the surface).
 * Moon and Sun positions are computed once on the step grid and shared by every trial.
 */
export function planEncounter(t: number, y: ArrayLike<number>, f: number, horizonS: number): { sign: number; thrustS: number; closestM: number } {
  const h = ENCOUNTER_STEP_S;
  const n = Math.max(1, Math.ceil(horizonS / h));
  const moon: Vector3[] = [];
  const sun: Vector3[] = [];
  for (let k = 0; k <= 2 * n; k++) { moon.push(moonPositionEciM(t + k * h / 2)); sun.push(sunPositionEciM(t + k * h / 2)); }
  const acc = new Float64Array(3);
  const s = new Float64Array(6);
  const tmp = new Float64Array(6);
  const k1 = new Float64Array(6), k2 = new Float64Array(6), k3 = new Float64Array(6), k4 = new Float64Array(6);
  const deriv = (state: Float64Array, idx: number, thrustSign: number, out: Float64Array): void => {
    pointMassAccelerationInto(state, moon[idx]!, sun[idx]!, acc, 0);
    let tx = 0, ty = 0, tz = 0;
    if (thrustSign !== 0) {
      const vn = Math.hypot(state[3]!, state[4]!, state[5]!);
      tx = thrustSign * f * state[3]! / vn; ty = thrustSign * f * state[4]! / vn; tz = thrustSign * f * state[5]! / vn;
    }
    out[0] = state[3]!; out[1] = state[4]!; out[2] = state[5]!;
    out[3] = acc[0]! + tx; out[4] = acc[1]! + ty; out[5] = acc[2]! + tz;
  };
  const evaluate = (thrustS: number): { closestM: number; cost: number } => {
    for (let j = 0; j < 6; j++) s[j] = y[j]!;
    const sign = Math.sign(thrustS);
    let best = Infinity;
    let hazard = 0;
    for (let k = 0; k < n; k++) {
      const on = k * h < Math.abs(thrustS) ? sign : 0;
      deriv(s, 2 * k, on, k1);
      for (let j = 0; j < 6; j++) tmp[j] = s[j]! + h / 2 * k1[j]!;
      deriv(tmp, 2 * k + 1, on, k2);
      for (let j = 0; j < 6; j++) tmp[j] = s[j]! + h / 2 * k2[j]!;
      deriv(tmp, 2 * k + 1, on, k3);
      for (let j = 0; j < 6; j++) tmp[j] = s[j]! + h * k3[j]!;
      deriv(tmp, 2 * k + 2, on, k4);
      for (let j = 0; j < 6; j++) s[j] = s[j]! + h / 6 * (k1[j]! + 2 * k2[j]! + 2 * k3[j]! + k4[j]!);
      const rEarth = Math.hypot(s[0]!, s[1]!, s[2]!);
      if (rEarth <= WGS84_SEMI_MAJOR_AXIS_M + 200e3) { hazard = 2e12 - rEarth; break; }
      if (rEarth > 3e9) { hazard = 1.5e12; break; }
      const m = moon[2 * k + 2]!;
      const dist = Math.hypot(s[0]! - m[0], s[1]! - m[1], s[2]! - m[2]);
      if (dist < best) best = dist;
      if (dist < MOON_RADIUS_M) { hazard = 1e12 - dist; break; }
    }
    const c = hazard > 0 ? hazard : (best < MOON_RADIUS_M + 2000e3 ? 1e12 - best : Math.abs(best - ENCOUNTER_AIM_M));
    return { closestM: best, cost: c };
  };
  let bestS = 0;
  const coast = evaluate(0);
  let bestD = coast.closestM;
  let bestCost = coast.cost;
  if (bestCost < 0.4 * MOON_SOI_RADIUS_M) return { sign: 0, thrustS: 0, closestM: bestD };
  for (const g of ENCOUNTER_THRUST_GRID_S) {
    if (g === 0) continue;
    const ev = evaluate(g);
    if (ev.cost < bestCost - 1e-6) { bestCost = ev.cost; bestS = g; bestD = ev.closestM; }
  }
  // Golden-section refinement between the neighbouring grid points.
  const idx = ENCOUNTER_THRUST_GRID_S.indexOf(bestS);
  let lo = ENCOUNTER_THRUST_GRID_S[Math.max(0, idx - 1)]!;
  let hi = ENCOUNTER_THRUST_GRID_S[Math.min(ENCOUNTER_THRUST_GRID_S.length - 1, idx + 1)]!;
  const gr = (Math.sqrt(5) - 1) / 2;
  for (let it = 0; it < 8; it++) {
    const a = hi - gr * (hi - lo);
    const b = lo + gr * (hi - lo);
    const ea = evaluate(a);
    const eb = evaluate(b);
    if (ea.cost < bestCost) { bestCost = ea.cost; bestS = a; bestD = ea.closestM; }
    if (eb.cost < bestCost) { bestCost = eb.cost; bestS = b; bestD = eb.closestM; }
    if (ea.cost < eb.cost) hi = b; else lo = a;
  }
  return { sign: Math.sign(bestS), thrustS: Math.abs(bestS), closestM: bestD };
}

function lawThrust(decision: { law: QLawSteeringLaw | null; sign: number; windows: [number, number][] }, o: Osculating, f: number, lit: boolean): { thrust: Vector3; code: number } {
  if (decision.law === null || !lit) return { thrust: [0, 0, 0], code: 0 };
  const E = mod2pi(eccentricFromTrue(o.nu, o.e));
  if (!decision.windows.some(([lo, hi]) => E >= lo && E <= hi)) return { thrust: [0, 0, 0], code: 0 };
  const [fr, ft, fn] = steeringAccelerationRtn(decision.law, decision.sign, f, o.nu, o.w);
  return {
    thrust: [fr * o.rHat[0] + ft * o.tHat[0] + fn * o.nHat[0], fr * o.rHat[1] + ft * o.tHat[1] + fn * o.nHat[1], fr * o.rHat[2] + ft * o.tHat[2] + fn * o.nHat[2]],
    code: LAW_CODES[decision.law],
  };
}

/** Position and velocity from classical elements (two-body, at the elements' epoch). */
export function stateFromElements(el: OrbitalElements, mu: number): [Vector3, Vector3] {
  const e = el.eccentricity;
  const M = mod2pi(el.meanAnomalyRad);
  let E = e < 0.8 ? M : Math.PI;
  for (let it = 0; it < 50; it++) { const dE = (E - e * Math.sin(E) - M) / (1 - e * Math.cos(E)); E -= dE; if (Math.abs(dE) < 1e-15) break; }
  const a = el.semiMajorAxisM;
  const b = Math.sqrt(1 - e * e);
  const n = Math.sqrt(mu / a ** 3);
  const rc = a * (1 - e * Math.cos(E));
  const xp = a * (Math.cos(E) - e);
  const yp = a * b * Math.sin(E);
  const vxp = -a * n * Math.sin(E) * a / rc;
  const vyp = a * n * b * Math.cos(E) * a / rc;
  const cO = Math.cos(el.raanRad), sO = Math.sin(el.raanRad), cw = Math.cos(el.argumentOfPeriapsisRad), sw = Math.sin(el.argumentOfPeriapsisRad);
  const ci = Math.cos(el.inclinationRad), si = Math.sin(el.inclinationRad);
  const P: Vector3 = [cO * cw - sO * sw * ci, sO * cw + cO * sw * ci, sw * si];
  const Q: Vector3 = [-cO * sw - sO * cw * ci, -sO * sw + cO * cw * ci, cw * si];
  return [
    [xp * P[0] + yp * Q[0], xp * P[1] + yp * Q[1], xp * P[2] + yp * Q[2]],
    [vxp * P[0] + vyp * Q[0], vxp * P[1] + vyp * Q[1], vxp * P[2] + vyp * Q[2]],
  ];
}

export { EARTH_QLAW_BODY };
