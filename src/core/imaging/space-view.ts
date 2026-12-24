// What a sensor sees when its boresight misses the Earth: stars, the Sun and the Moon, and the
// Earth's limb if it reaches into the field of view. The stars are invented, but stay put in
// inertial space.
import { WGS84_SEMI_MAJOR_AXIS_M as A, WGS84_SEMI_MINOR_AXIS_M as B } from "../constants.ts";
import { moonPositionEciM } from "../environment/moon.ts";
import { sunDirectionEcef } from "../environment/sun.ts";
import { eciVectorToEcef } from "../frames/frames.ts";
import { propagateSatellite } from "../propagation/orbit.ts";
import { missionTargetResolver } from "../scenario/mission.ts";
import { mountedSensors, sensorBasis } from "../sensors/sensors.ts";
import type { Mission, SensorGeometry, Vector3 } from "../types.ts";
import { lattice } from "./scene.ts";
import type { SensorSight } from "./sensor-view.ts";
import { cross, magnitude, scale } from "../vector.ts";

export interface SpaceLook {
  /** The sensor's own frame, in place of a square one with north up. */
  readonly sight?: SensorSight;
  readonly positionEcefM: Vector3;
  readonly boresightEcef: Vector3;
  readonly geometry: SensorGeometry;
  readonly sunEcef: Vector3;
  readonly moonEcefM: Vector3;
  /** The inertial axes, Earth-fixed: the stars hang on these. */
  readonly inertial: readonly [Vector3, Vector3, Vector3];
}
/** A plate carrée map, north up, 180° W at the left edge. */
export interface EarthMap { readonly data: Uint8ClampedArray; readonly width: number; readonly height: number }

/** The widest field of view a flat picture can take. */
const WIDEST_RAD = 70 * Math.PI / 180;

export function spaceLook(mission: Mission, satelliteId: string, sensorId: string, timeUnixS: number): SpaceLook {
  const satellite = mission.satellites.find(asset => asset.id === satelliteId);
  const sensor = satellite && mountedSensors(satellite).find(item => item.id === sensorId);
  if (!satellite || !sensor) throw new RangeError(`Unknown sensor: ${satelliteId} ${sensorId}`);
  const state = propagateSatellite(satellite, timeUnixS), basis = sensorBasis(sensor, state, missionTargetResolver(mission)), fixed = (v: Vector3) => eciVectorToEcef(v, timeUnixS);
  return { positionEcefM: fixed(state.positionM), boresightEcef: fixed(basis.z), geometry: sensor.geometry, sunEcef: sunDirectionEcef(timeUnixS), moonEcefM: fixed(moonPositionEciM(timeUnixS)), inertial: [fixed([1, 0, 0]), fixed([0, 1, 0]), fixed([0, 0, 1])] };
}

/** Half the picture's width as an angle. */
export function spaceHalfAngleRad(geometry: SensorGeometry): number {
  const half = geometry.shape === "rectangular" ? Math.max(geometry.alongTrackHalfAngleRad, geometry.crossTrackHalfAngleRad) : geometry.halfAngleRad;
  return Math.min(WIDEST_RAD, half);
}

const normalize = (v: Vector3): Vector3 => scale(v, 1 / magnitude(v));
const SUN_RAD = 0.00465, MOON_M = 1_737_400;

const smooth = (low: number, high: number, value: number): number => { const t = Math.max(0, Math.min(1, (value - low) / (high - low))); return t * t * (3 - 2 * t); };

/** Renders `sizePx` square, north up, or `sizePx` across in the shape of its sight. */
export function renderSpaceView(look: SpaceLook, maps: { readonly day: EarthMap; readonly night: EarthMap }, sizePx: number, highPx = sizePx): Uint8ClampedArray {
  const { positionEcefM: from, geometry, sunEcef: sun } = look, out = new Uint8ClampedArray(sizePx * highPx * 4), { sight } = look;
  const ahead = normalize(look.boresightEcef), pole: Vector3 = Math.abs(ahead[2]) > 0.9999 ? [1, 0, 0] : [0, 0, 1];
  const right = sight?.right ?? normalize(cross(ahead, pole)), up = sight?.up ?? cross(right, ahead), reach = sight?.halfWide ?? Math.tan(spaceHalfAngleRad(geometry)), tall = sight?.halfTall ?? reach;
  // On axes stretched so the ellipsoid is the unit sphere.
  const ox = from[0] / A, oy = from[1] / A, oz = from[2] / B, over = ox * ox + oy * oy + oz * oz - 1;
  const texel = [0, 0, 0];
  const sample = ({ data, width, height }: EarthMap, u: number, v: number): void => {
    const x = u * width - 0.5 + width, y = Math.max(0, Math.min(height - 1.001, v * height - 0.5)), x0 = Math.floor(x), y0 = Math.floor(y), fx = x - x0, fy = y - y0;
    const a = (y0 * width + x0 % width) * 4, b = (y0 * width + (x0 + 1) % width) * 4, below = width * 4;
    for (let band = 0; band < 3; band += 1) texel[band] = (data[a + band]! * (1 - fx) + data[b + band]! * fx) * (1 - fy) + (data[a + below + band]! * (1 - fx) + data[b + below + band]! * fx) * fy;
  };
  const pixelRad = 2 * reach / sizePx, moon = look.moonEcefM.map((value, axis) => value - from[axis]!) as [number, number, number], moonM = magnitude(moon);
  // One star at most to a cell of the sky, a fourteenth of the picture or so across: a narrow view shows fainter ones.
  const cells = 2 ** Math.round(Math.log2(14 / reach / 2)), found: [number, number, number] = [0, 0, 0];
  const heavens = (dx: number, dy: number, dz: number): [number, number, number] => {
    found[0] = found[1] = found[2] = 0;
    const toSun = Math.acos(Math.min(1, dx * sun[0] + dy * sun[1] + dz * sun[2]));
    const glare = toSun < SUN_RAD ? 1 : 0.8 * Math.exp(-(toSun - SUN_RAD) / 0.02);
    const along = (dx * moon[0] + dy * moon[1] + dz * moon[2]), miss = moonM * moonM - along * along;
    if (along > 0 && miss < MOON_M * MOON_M) {
      const range = along - Math.sqrt(MOON_M * MOON_M - miss), light = Math.max(0, ((dx * range - moon[0]) * sun[0] + (dy * range - moon[1]) * sun[1] + (dz * range - moon[2]) * sun[2]) / MOON_M);
      found[0] = found[1] = found[2] = 4 + 190 * light ** 0.6;
    } else {
      const [ix, iy, iz] = look.inertial, x = dx * ix[0] + dy * ix[1] + dz * ix[2], y = dx * iy[0] + dy * iy[1] + dz * iy[2], z = dx * iz[0] + dy * iz[1] + dz * iz[2];
      const ax = Math.abs(x), ay = Math.abs(y), az = Math.abs(z), face = ax >= ay && ax >= az ? (x > 0 ? 0 : 1) : ay >= az ? (y > 0 ? 2 : 3) : z > 0 ? 4 : 5, most = Math.max(ax, ay, az);
      const u = (face < 2 ? y : x) / most * cells, v = (face < 4 ? z : y) / most * cells, cu = Math.floor(u), cv = Math.floor(v);
      const pick = (salt: number) => lattice(cu, cv, face * 101 + salt);
      // Kept clear of the cell's edges, so no star is cut off.
      const off = Math.hypot(u - cu - 0.2 - 0.6 * pick(1), v - cv - 0.2 - 0.6 * pick(2)) / cells / pixelRad, bright = pick(3) ** 5;
      const level = 255 * (0.12 + 1.4 * bright) * Math.exp(-off * off / (0.5 + 1.2 * bright)), warmth = pick(4);
      if (level > 1) { found[0] = level * (0.7 + 0.3 * warmth); found[1] = level * (0.82 + 0.08 * warmth); found[2] = level * (1 - 0.38 * warmth); }
    }
    for (let band = 0; band < 3; band += 1) found[band] = found[band]! + 255 * glare;
    return found;
  };
  for (let row = 0; row < highPx; row += 1) for (let column = 0; column < sizePx; column += 1) {
    const s = (2 * (column + 0.5) / sizePx - 1) * reach, t = (1 - 2 * (row + 0.5) / highPx) * tall;
    let dx = ahead[0] + s * right[0] + t * up[0], dy = ahead[1] + s * right[1] + t * up[1], dz = ahead[2] + s * right[2] + t * up[2];
    const norm = 1 / Math.hypot(dx, dy, dz);
    dx *= norm; dy *= norm; dz *= norm;
    const ex = dx / A, ey = dy / A, ez = dz / B, a = ex * ex + ey * ey + ez * ez, b = ox * ex + oy * ey + oz * ez, disc = b * b - a * over;
    let r = 0, g = 0, blue = 0;
    if (disc >= 0 && b < 0) {
      const range = (-b - Math.sqrt(disc)) / a, px = ox + ex * range, py = oy + ey * range, pz = oz + ez * range;
      let nx = px / A, ny = py / A, nz = pz / B;
      const n = 1 / Math.hypot(nx, ny, nz);
      nx *= n; ny *= n; nz *= n;
      const u = Math.atan2(py, px) / (2 * Math.PI) + 0.5, v = 0.5 - Math.asin(Math.max(-1, Math.min(1, nz))) / Math.PI;
      const high = nx * sun[0] + ny * sun[1] + nz * sun[2], lit = smooth(-0.1, 0.3, high), facing = Math.max(0, -(nx * dx + ny * dy + nz * dz));
      sample(maps.day, u, v);
      const light = lit * (0.55 + 0.6 * Math.max(0, high)), sea = texel[2]! > texel[0]! * 1.15 && texel[2]! > texel[1]! ? 1 : 0;
      r = texel[0]! * light; g = texel[1]! * light; blue = texel[2]! * light;
      if (sea && high > 0) {
        // The Sun's glitter: how nearly the water would have to tilt to mirror it here.
        const hx = sun[0] - dx, hy = sun[1] - dy, hz = sun[2] - dz, glint = 150 * Math.max(0, (hx * nx + hy * ny + hz * nz) / Math.hypot(hx, hy, hz)) ** 90;
        r += glint; g += glint * 0.95; blue += glint * 0.85;
      }
      if (lit < 1) { sample(maps.night, u, v); const dark = 1 - lit; r += texel[0]! * dark; g += texel[1]! * dark; blue += texel[2]! * dark; }
      // Air: a blue veil, thicker towards the limb.
      const veil = 0.05 + 0.6 * (1 - facing) ** 3;
      r += (110 * lit - r) * veil; g += (155 * lit - g) * veil; blue += (225 * lit - blue) * veil;
    } else {
      const sky = heavens(dx, dy, dz);
      r = sky[0]; g = sky[1]; blue = sky[2];
    }
    if (disc < 0 && b < 0) {
      // Past the limb: the air's glow, by the ray's lowest height.
      const near = -b / a, px = ox + ex * near, py = oy + ey * near, pz = oz + ez * near, radius = Math.hypot(px, py, pz), height = (radius - 1) * A;
      const lit = smooth(-0.15, 0.25, (px * sun[0] + py * sun[1] + pz * sun[2]) / radius), glow = Math.exp(-height / 18_000) * lit;
      r += 120 * glow; g += 170 * glow; blue += 245 * glow;
    }
    const at = (row * sizePx + column) * 4;
    out[at] = r; out[at + 1] = g; out[at + 2] = blue; out[at + 3] = 255;
  }
  return out;
}
