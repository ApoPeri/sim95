// Classic Earth–Moon periodic orbits for the reel's cislunar shot: an L2 NRHO, L1 and L2 halos,
// an L1 Lyapunov orbit and a distant retrograde orbit. Each is corrected to periodicity in the
// circular restricted three-body problem, then one period is repeated over the shot and turned
// into an ECI ephemeris through the real Earth–Moon frame, so every orbit closes on itself in
// the app's Earth–Moon rotating view.
import { cr3bpDerivative, cr3bpToEci, EARTH_MOON_MU, type Cr3bpState } from "../../src/core/environment/cr3bp.ts";

type State = [number, number, number, number, number, number];

const derivative = cr3bpDerivative(EARTH_MOON_MU);
/** Mean Earth–Moon angular rate, rad/s: one nondimensional time unit is 1/n seconds. */
const MEAN_MOTION = 2.6617e-6;

function rk4(state: State, h: number): State {
  const y = Float64Array.from(state), k1 = new Float64Array(6), k2 = new Float64Array(6), k3 = new Float64Array(6), k4 = new Float64Array(6), tmp = new Float64Array(6);
  derivative(0, y, k1);
  for (let i = 0; i < 6; i++) tmp[i] = y[i]! + h / 2 * k1[i]!;
  derivative(0, tmp, k2);
  for (let i = 0; i < 6; i++) tmp[i] = y[i]! + h / 2 * k2[i]!;
  derivative(0, tmp, k3);
  for (let i = 0; i < 6; i++) tmp[i] = y[i]! + h * k3[i]!;
  derivative(0, tmp, k4);
  return Array.from(y, (v, i) => v + h / 6 * (k1[i]! + 2 * k2[i]! + 2 * k3[i]! + k4[i]!)) as State;
}

const STEP = 2e-4;

/** State and time at the first crossing of y = 0 after leaving it (half a symmetric orbit). */
function halfPeriod(start: State): { state: State; t: number } {
  let state = start, t = 0;
  for (let i = 0; i < 200_000; i++) {
    const next = rk4(state, STEP);
    if (t > 0.05 && Math.sign(next[1]) !== Math.sign(state[1]) && next[1] !== 0) {
      // Step exactly onto the plane with a short final step.
      const h = STEP * Math.abs(state[1]) / (Math.abs(state[1]) + Math.abs(next[1]));
      return { state: rk4(state, h), t: t + h };
    }
    state = next; t += STEP;
  }
  throw new Error("No y = 0 crossing");
}

/**
 * Single shooting on an orbit symmetric about the x–z plane: starting on y = 0 with only vy
 * (and z), adjust two free components until vx = vz = 0 at the next crossing (vx only, for a
 * planar orbit). Finite-difference Newton.
 */
function correct(guess: State, free: readonly number[], planar: boolean): { state: State; period: number } {
  let state = [...guess] as State;
  for (let iteration = 0; iteration < 40; iteration++) {
    const residual = (s: State) => { const { state: end } = halfPeriod(s); return planar ? [end[3]] : [end[3], end[5]]; };
    const r = residual(state);
    if (Math.max(...r.map(Math.abs)) < 1e-10) break;
    const columns = free.map(index => { const d = 1e-7, s = [...state] as State; s[index] = s[index]! + d; return residual(s).map((v, i) => (v - r[i]!) / d); });
    if (planar) {
      const i = free[0]!;
      state[i] = state[i]! - r[0]! / columns[0]![0]!;
    } else {
      const [a, c] = columns[0]!, [b, d] = columns[1]!, det = a! * d! - b! * c!;
      const i = free[0]!, j = free[1]!;
      state[i] = state[i]! - (d! * r[0]! - b! * r[1]!) / det;
      state[j] = state[j]! - (a! * r[1]! - c! * r[0]!) / det;
    }
  }
  return { state, period: 2 * halfPeriod(state).t };
}

export interface CislunarOrbit { readonly id: string; readonly name: string; readonly color: string; readonly state: State; readonly period: number }

export function cislunarOrbits(): CislunarOrbit[] {
  const orbits: [string, string, string, State, number[], boolean][] = [
    ["nrho", "L2 southern NRHO", "#ff5ad1", [1.0221, 0, -0.1821, 0, -0.1033, 0], [2, 4], false],
    ["l2-halo", "L2 northern halo", "#ffb400", [1.1500, 0, 0.1000, 0, -0.2100, 0], [2, 4], false],
    ["l1-halo", "L1 halo", "#38d9ff", [0.8250, 0, 0.0800, 0, 0.2200, 0], [0, 4], false],
    ["l1-lyapunov", "L1 Lyapunov", "#7dff6b", [0.8000, 0, 0, 0, 0.2000, 0], [4], true],
    ["dro", "Distant retrograde", "#b48cff", [0.8800, 0, 0, 0, 0.4800, 0], [4], true],
  ];
  return orbits.map(([id, name, color, guess, free, planar]) => ({ id, name, color, ...correct(guess, free, planar) }));
}

/** ECI rows [t, x, y, z, vx, vy, vz] over spanS, one corrected period repeated. */
export function ephemerisRows(orbit: CislunarOrbit, epochUnixS: number, spanS: number, stepS = 3600): number[][] {
  // One period sampled finely in nondimensional time, then looked up by phase.
  const samples: State[] = [];
  const n = Math.ceil(orbit.period / STEP);
  const h = orbit.period / n;
  let state = orbit.state;
  for (let i = 0; i <= n; i++) { samples.push(state); state = rk4(state, h); }
  const rows: number[][] = [];
  for (let t = 0; t <= spanS; t += stepS) {
    const tau = (t * MEAN_MOTION) % orbit.period;
    const s = samples[Math.round(tau / h)]! as Cr3bpState;
    const eci = cr3bpToEci(s, epochUnixS + t);
    rows.push([t, ...eci.positionM, ...eci.velocityMps]);
  }
  return rows;
}
