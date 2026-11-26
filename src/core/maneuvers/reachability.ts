// Reachable domains for a given delta-V budget, as inner/outer radius envelopes over a
// grid of inertial directions (two-body, time-free: a point is reachable if some
// trajectory within the budget passes through it).
//
// Impulsive (single impulse, applied anywhere on the current orbit):
//   Xue, D., Li, J., Baoyin, H., "Reachable Domain for Spacecraft with a Single Impulse",
//   J. Guidance, Control, and Dynamics 33(3):934–942, 2010. See also Vinh, Gilbert &
//   Howe, "Reachable domain for interception at hyperbolic speeds", Acta Astronautica
//   35(1), 1995. For an impulse point r0 (velocity v0) and a target direction u at
//   transfer angle theta, the post-impulse velocity must lie in the plane (r0, u):
//   v = vr r^ + vt t^, with (vr - v0r)^2 + (vt - v0t)^2 + v0n^2 <= dV^2. The radius
//   reached is given by the trajectory equation
//       1/r = mu (1 - cos theta) / h^2 + cos theta / r0 - vr sin theta / h,  h = r0 vt.
//   For theta not 0 or pi, 1/r has no interior extremum in (vr, vt), so the radius range
//   is found on the boundary circle of the admissible velocity disk. The domain is the
//   union over impulse points; its inner/outer envelopes are reported.
//
// Low thrust (continuous, many revolutions, quasi-circular):
//   Edelbaum, T. N., "Propulsion Requirements for Controllable Satellites",
//   ARS Journal 31(8):1079–1089, 1961; Kechichian, J. A., "Reformulation of Edelbaum's
//   Low-Thrust Transfer Problem Using Optimal Control Theory", JGCD 20(5), 1997.
//       dV = sqrt(v0^2 - 2 v0 v1 cos(pi/2 di) + v1^2).
//   A circular orbit of radius r1 whose plane is within di of the current one is
//   reachable; with free phasing, so is every point at radius r1 within angular
//   distance di of the current orbit plane. The initial orbit is replaced by the
//   circular orbit of the same semi-major axis (Edelbaum's assumption).
import { EARTH_MU_M3_S2 } from "../constants.ts";
import { propagateTwoBody } from "../propagation/orbit.ts";
import type { OrbitalElements, Vector3 } from "../types.ts";
import { finite, inRange } from "../validation.ts";
import { magnitude, scale } from "../vector.ts";

export interface ReachableDomain {
  /** Orbit-plane frame (ECI unit vectors): P to periapsis, Q in plane, W normal. */
  readonly frame: { readonly P: Vector3; readonly Q: Vector3; readonly W: Vector3 };
  /** In-plane angle samples from P toward Q over [0, 2 pi) (periodic). */
  readonly lambdaCount: number;
  /** Out-of-plane angle samples over [-betaMaxRad, betaMaxRad]. */
  readonly betaCount: number;
  readonly betaMaxRad: number;
  /** Envelope radii, m, index [beta * lambdaCount + lambda]; NaN where unreachable. */
  readonly innerM: Float64Array;
  readonly outerM: Float64Array;
  /** True when some direction is reachable on an escape (unbounded) trajectory; those radii are capped. */
  readonly escape: boolean;
  readonly maxRadiusM: number;
  readonly deltaVMps: number;
}

export interface ReachabilityOptions {
  readonly mu?: number;
  readonly lambdaCount?: number;
  readonly betaCount?: number;
  /** Impulse points sampled along the orbit (impulsive domain only). */
  readonly impulsePoints?: number;
  /** Samples on the admissible velocity circle (impulsive domain only). */
  readonly circleSamples?: number;
  /** Radius cap for escape / very large reach. Default 10 x apoapsis. */
  readonly maxRadiusM?: number;
}

function unit(v: Vector3): Vector3 {
  return scale(v, 1 / magnitude(v));
}

function perifocalFrame(el: OrbitalElements): { P: Vector3; Q: Vector3; W: Vector3 } {
  const cO = Math.cos(el.raanRad), sO = Math.sin(el.raanRad);
  const cw = Math.cos(el.argumentOfPeriapsisRad), sw = Math.sin(el.argumentOfPeriapsisRad);
  const ci = Math.cos(el.inclinationRad), si = Math.sin(el.inclinationRad);
  return {
    P: [cO * cw - sO * sw * ci, sO * cw + cO * sw * ci, sw * si],
    Q: [-cO * sw - sO * cw * ci, -sO * sw + cO * cw * ci, cw * si],
    W: [sO * si, -cO * si, ci],
  };
}

const direction = (frame: { P: Vector3; Q: Vector3; W: Vector3 }, lambda: number, beta: number): Vector3 => {
  const c = Math.cos(beta);
  return [
    c * (Math.cos(lambda) * frame.P[0] + Math.sin(lambda) * frame.Q[0]) + Math.sin(beta) * frame.W[0],
    c * (Math.cos(lambda) * frame.P[1] + Math.sin(lambda) * frame.Q[1]) + Math.sin(beta) * frame.W[1],
    c * (Math.cos(lambda) * frame.P[2] + Math.sin(lambda) * frame.Q[2]) + Math.sin(beta) * frame.W[2],
  ];
};

/**
 * Radius range reached in direction u from impulse point (r0, v0) with |dv| <= dV, over
 * both transfer senses. Returns [min, max] (max = Infinity on escape) or null.
 */
export function singleImpulseRadiusRange(r0: Vector3, v0: Vector3, u: Vector3, deltaVMps: number, mu = EARTH_MU_M3_S2, circleSamples = 48): [number, number] | null {
  const point = impulsePoint(r0, v0);
  const out = { lo: Infinity, hi: -Infinity };
  radiusRangeInto(point, u[0], u[1], u[2], deltaVMps, mu, unitCircle(circleSamples), out);
  return out.lo <= out.hi ? [out.lo, out.hi] : null;
}

interface ImpulsePoint { r0: number; rx: number; ry: number; rz: number; vx: number; vy: number; vz: number; v0r: number }

function impulsePoint(r0: Vector3, v0: Vector3): ImpulsePoint {
  const n = magnitude(r0);
  const rx = r0[0] / n, ry = r0[1] / n, rz = r0[2] / n;
  return { r0: n, rx, ry, rz, vx: v0[0], vy: v0[1], vz: v0[2], v0r: v0[0] * rx + v0[1] * ry + v0[2] * rz };
}

function unitCircle(samples: number): { cos: Float64Array; sin: Float64Array } {
  const cos = new Float64Array(samples), sin = new Float64Array(samples);
  for (let k = 0; k < samples; k++) { cos[k] = Math.cos(2 * Math.PI * k / samples); sin[k] = Math.sin(2 * Math.PI * k / samples); }
  return { cos, sin };
}

// Allocation-free core of singleImpulseRadiusRange; widens out.lo / out.hi.
function radiusRangeInto(p: ImpulsePoint, ux: number, uy: number, uz: number, deltaV: number, mu: number, circle: { cos: Float64Array; sin: Float64Array }, out: { lo: number; hi: number }): void {
  // n = r^ x u
  let nx = p.ry * uz - p.rz * uy, ny = p.rz * ux - p.rx * uz, nz = p.rx * uy - p.ry * ux;
  const s = Math.hypot(nx, ny, nz);
  if (s < 1e-9) return; // along the impulse radius: theta = 0 or pi, excluded
  nx /= s; ny /= s; nz /= s;
  const cosTheta = p.rx * ux + p.ry * uy + p.rz * uz;
  // t^ = n x r^ for the short way; both flip sign for the long way.
  const tx = ny * p.rz - nz * p.ry, ty = nz * p.rx - nx * p.rz, tz = nx * p.ry - ny * p.rx;
  const v0tShort = p.vx * tx + p.vy * ty + p.vz * tz;
  const v0n = p.vx * nx + p.vy * ny + p.vz * nz;
  const rho2 = deltaV * deltaV - v0n * v0n; // the normal velocity must be cancelled
  if (rho2 < 0) return;
  const rho = Math.sqrt(rho2);
  const a = mu * (1 - cosTheta);
  const samples = circle.cos.length;
  for (let sense = 1; sense >= -1; sense -= 2) {
    // sense +1: short way (theta in (0, pi)); -1: long way (theta in (pi, 2 pi)).
    const v0t = sense * v0tShort;
    const sinTheta = sense * s;
    for (let k = 0; k < samples; k++) {
      const vt = v0t + rho * circle.sin[k]!;
      if (vt <= 1e-6) continue;
      const vr = p.v0r + rho * circle.cos[k]!;
      const h = p.r0 * vt;
      const inv = a / (h * h) + cosTheta / p.r0 - vr * sinTheta / h;
      const r = inv > 0 ? 1 / inv : Infinity;
      if (r < out.lo) out.lo = r;
      if (r > out.hi) out.hi = r;
    }
  }
}

/** Single-impulse reachable domain (Xue, Li & Baoyin 2010) for budget deltaVMps. */
export function impulsiveReachableDomain(elements: OrbitalElements, deltaVMps: number, options: ReachabilityOptions = {}): ReachableDomain {
  finite(deltaVMps, "deltaVMps");
  inRange(deltaVMps, 0, 1e5, "deltaVMps");
  const mu = options.mu ?? EARTH_MU_M3_S2;
  const nl = options.lambdaCount ?? 96;
  const nb = options.betaCount ?? 25;
  const points = options.impulsePoints ?? 48;
  const circle = options.circleSamples ?? 48;
  const frame = perifocalFrame(elements);
  const ra = elements.semiMajorAxisM * (1 + elements.eccentricity);
  const maxRadiusM = options.maxRadiusM ?? 10 * ra;
  // Impulse points evenly spaced in eccentric anomaly.
  const samples = Array.from({ length: points }, (_, k) => {
    const E = 2 * Math.PI * k / points;
    const state = propagateTwoBody({ ...elements, meanAnomalyRad: E - elements.eccentricity * Math.sin(E) }, elements.epochUnixS, mu);
    return { r: state.positionM, v: state.velocityMps };
  });
  // Out-of-plane reach: the impulse can tilt the plane by at most asin(dV / v_min)
  // (2 asin(dV / 2v) for pure rotation); positions lie within that angle of the plane.
  const vMin = Math.min(...samples.map(p => magnitude(p.v)));
  const prepared = samples.map(p => impulsePoint(p.r, p.v));
  const unitSamples = unitCircle(circle);
  const range = { lo: Infinity, hi: -Infinity };
  const tilt = deltaVMps >= vMin ? Math.PI / 2 : Math.asin(deltaVMps / vMin);
  const betaMaxRad = Math.min(Math.PI / 2, 1.15 * tilt + 1e-4);
  const innerM = new Float64Array(nl * nb).fill(Number.NaN);
  const outerM = new Float64Array(nl * nb).fill(Number.NaN);
  let escape = false;
  for (let b = 0; b < nb; b++) {
    const beta = nb === 1 ? 0 : -betaMaxRad + 2 * betaMaxRad * b / (nb - 1);
    for (let l = 0; l < nl; l++) {
      const u = direction(frame, 2 * Math.PI * l / nl, beta);
      range.lo = Infinity;
      range.hi = -Infinity;
      for (const p of prepared) radiusRangeInto(p, u[0], u[1], u[2], deltaVMps, mu, unitSamples, range);
      const lo = range.lo;
      let hi = range.hi;
      if (lo > hi) continue;
      if (!Number.isFinite(hi) || hi > maxRadiusM) { escape ||= !Number.isFinite(hi); hi = maxRadiusM; }
      innerM[b * nl + l] = Math.min(lo, maxRadiusM);
      outerM[b * nl + l] = hi;
    }
  }
  return { frame, lambdaCount: nl, betaCount: nb, betaMaxRad, innerM, outerM, escape, maxRadiusM, deltaVMps };
}

/** Edelbaum delta-V between circular orbits with speeds v0, v1 and plane change di (rad). */
export function edelbaumDeltaV(v0: number, v1: number, inclinationChangeRad: number): number {
  return Math.sqrt(Math.max(0, v0 * v0 - 2 * v0 * v1 * Math.cos(Math.PI / 2 * inclinationChangeRad) + v1 * v1));
}

/** Largest plane change reachable at circular radius r1 with budget dV (Edelbaum), or -1. */
export function edelbaumMaxPlaneChange(r0M: number, r1M: number, deltaVMps: number, mu = EARTH_MU_M3_S2): number {
  const v0 = Math.sqrt(mu / r0M);
  const v1 = Math.sqrt(mu / r1M);
  if (Math.abs(v0 - v1) > deltaVMps) return -1;
  const c = (v0 * v0 + v1 * v1 - deltaVMps * deltaVMps) / (2 * v0 * v1);
  return c <= -1 ? 2 : (2 / Math.PI) * Math.acos(Math.min(1, c));
}

/** Low-thrust reachable domain (Edelbaum 1961) for an electric budget deltaVMps. */
export function lowThrustReachableDomain(elements: OrbitalElements, deltaVMps: number, options: ReachabilityOptions = {}): ReachableDomain {
  finite(deltaVMps, "deltaVMps");
  inRange(deltaVMps, 0, 1e6, "deltaVMps");
  const mu = options.mu ?? EARTH_MU_M3_S2;
  const nl = options.lambdaCount ?? 96;
  const nb = options.betaCount ?? 25;
  const frame = perifocalFrame(elements);
  const r0 = elements.semiMajorAxisM;
  const v0 = Math.sqrt(mu / r0);
  const maxRadiusM = options.maxRadiusM ?? 10 * r0 * (1 + elements.eccentricity);
  const escape = deltaVMps >= v0; // v1 -> 0 costs exactly v0 (Edelbaum limit)
  const rMin = deltaVMps >= v0 ? 0 : mu / (v0 + deltaVMps) ** 2;
  const rMax = deltaVMps >= v0 ? maxRadiusM : Math.min(maxRadiusM, mu / (v0 - deltaVMps) ** 2);
  const betaMaxRad = Math.min(Math.PI / 2, edelbaumMaxPlaneChange(r0, r0, deltaVMps, mu) + 1e-4);
  // For each |beta|, the reachable radii form an interval around r0: bisect its ends.
  const radiusRange = (beta: number): [number, number] | null => {
    const ok = (r: number): boolean => edelbaumMaxPlaneChange(r0, r, deltaVMps, mu) >= Math.abs(beta);
    if (!ok(r0)) return null;
    const bisect = (good: number, bad: number): number => {
      if (ok(bad)) return bad;
      for (let k = 0; k < 60; k++) {
        const mid = Math.sqrt(good * bad);
        if (ok(mid)) good = mid; else bad = mid;
      }
      return good;
    };
    return [bisect(r0, Math.max(rMin, 1)), bisect(r0, rMax)];
  };
  const innerM = new Float64Array(nl * nb).fill(Number.NaN);
  const outerM = new Float64Array(nl * nb).fill(Number.NaN);
  for (let b = 0; b < nb; b++) {
    const beta = nb === 1 ? 0 : -betaMaxRad + 2 * betaMaxRad * b / (nb - 1);
    const range = radiusRange(beta);
    if (!range) continue;
    for (let l = 0; l < nl; l++) {
      innerM[b * nl + l] = range[0];
      outerM[b * nl + l] = range[1];
    }
  }
  return { frame, lambdaCount: nl, betaCount: nb, betaMaxRad, innerM, outerM, escape, maxRadiusM, deltaVMps };
}

/** Unit direction of grid cell (lambda index, beta index) in ECI. */
export function reachableDirection(domain: ReachableDomain, lambdaIndex: number, betaIndex: number): Vector3 {
  const beta = domain.betaCount === 1 ? 0 : -domain.betaMaxRad + 2 * domain.betaMaxRad * betaIndex / (domain.betaCount - 1);
  return unit(direction(domain.frame, 2 * Math.PI * (lambdaIndex % domain.lambdaCount) / domain.lambdaCount, beta));
}

/**
 * Triangle soup (ECI metres, 9 numbers per triangle) of one envelope surface, skipping
 * cells with an unreachable corner. Used by the 3D overlay.
 */
export function reachableSurfaceTriangles(domain: ReachableDomain, which: "inner" | "outer", minimumRadiusM = 0): Float32Array {
  const radii = which === "inner" ? domain.innerM : domain.outerM;
  const { lambdaCount: nl, betaCount: nb } = domain;
  const out: number[] = [];
  const point = (l: number, b: number): Vector3 | null => {
    const r = radii[b * nl + (l % nl)]!;
    if (!Number.isFinite(r) || r < minimumRadiusM) return null;
    return scale(reachableDirection(domain, l, b), r);
  };
  for (let b = 0; b < nb - 1; b++) {
    for (let l = 0; l < nl; l++) {
      const a = point(l, b), c = point(l + 1, b), d = point(l + 1, b + 1), e = point(l, b + 1);
      if (!a || !c || !d || !e) continue;
      out.push(...a, ...c, ...d, ...a, ...d, ...e);
    }
  }
  return new Float32Array(out);
}
