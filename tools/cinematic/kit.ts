import { Vector3 } from "three";
import { ecefVectorToEci } from "../../src/core/frames/frames.ts";
import { geodeticToEcef } from "../../src/core/frames/geodesy.ts";
import { moonFixedVectorToEci, selenographicToMoonFixed } from "../../src/core/environment/moon-orientation.ts";
import { MOON_RADIUS_M, moonPositionEciM } from "../../src/core/environment/moon.ts";
import { vec } from "./look.ts";
export const DEG = Math.PI / 180, clamp = (x: number, a = 0, b = 1) => Math.min(b, Math.max(a, x));
export const smooth = (a: number, b: number, x: number) => { const t = clamp((x - a) / (b - a)); return Math.min(1, t * t * t * (t * (6 * t - 15) + 10)); };
export const mix = (a: number, b: number, t: number) => a + (b - a) * t;
export const unix = (iso: string) => Date.parse(iso) / 1000;
/** A smooth curve through (time, value) knots, monotone between them (Fritsch–Carlson), flat at the ends. */
export function curve(knots: readonly (readonly [number, number])[]): (t: number) => number {
  const n = knots.length, d = knots.slice(1).map((k, i) => (k[1] - knots[i]![1]) / (k[0] - knots[i]![0])), m = knots.map((_, i) => i === 0 || i === n - 1 ? 0 : d[i - 1]! * d[i]! <= 0 ? 0 : 2 * d[i - 1]! * d[i]! / (d[i - 1]! + d[i]!));
  return t => { if (t <= knots[0]![0]) return knots[0]![1]; if (t >= knots[n - 1]![0]) return knots[n - 1]![1]; let i = 0; while (t > knots[i + 1]![0]) i += 1; const h = knots[i + 1]![0] - knots[i]![0], s = (t - knots[i]![0]) / h, a = s * s, b = a * s; return (2 * b - 3 * a + 1) * knots[i]![1] + (b - 2 * a + s) * h * m[i]! + (3 * a - 2 * b) * knots[i + 1]![1] + (b - a) * h * m[i + 1]!; };
}
/** A place over the Earth, in the scene (inertial axes, Earth radii). */
export const overEarth = (lat: number, lon: number, km: number, t: number): Vector3 => vec(ecefVectorToEci(geodeticToEcef({ latitudeRad: lat * DEG, longitudeRad: lon * DEG, heightM: km * 1000 }), t));
/** A place over the Moon, in the scene. */
export const overMoon = (lat: number, lon: number, km: number, t: number): Vector3 => { const m = moonPositionEciM(t), p = moonFixedVectorToEci(selenographicToMoonFixed(lat * DEG, lon * DEG, km * 1000, MOON_RADIUS_M), t); return vec([m[0] + p[0], m[1] + p[1], m[2] + p[2]]); };
export const moonAt = (t: number): Vector3 => vec(moonPositionEciM(t));
/** Turns a direction about an axis. */
export const turned = (v: Vector3, axis: Vector3, deg: number): Vector3 => v.clone().applyAxisAngle(axis, deg * DEG);
/** A handheld breath: slow, tiny and never repeating. */
export const drift = (t: number, k: number): number => Math.sin(t * 0.37 + k) * 0.6 + Math.sin(t * 0.83 + k * 2.3) * 0.4;
