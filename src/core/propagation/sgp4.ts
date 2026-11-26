import { propagate, twoline2satrec, type SatRec } from "satellite.js";
import { EARTH_MU_M3_S2 } from "../constants.ts";
import { temeVectorToEci } from "../frames/frames.ts";
import type { CartesianState, OrbitalElements, TleElements, Vector3 } from "../types.ts";
import { finite, finiteVector } from "../validation.ts";

// SGP4 emits TEME (true equator, mean equinox). The core ECI frame is an idealized
// uniformly-rotating frame, not TEME — the difference is the equation of the
// equinoxes plus polar motion, on the order of tens of metres at LEO. We treat the
// SGP4 output as core ECI within that accuracy domain (suitable for visualization
// and coverage/link analysis, not precision geodesy), matching the legacy engine.

const JULIAN_DATE_AT_UNIX_EPOCH = 2440587.5;
const SECONDS_PER_DAY = 86400;

// Memoized satrec per unique TLE. satellite.js mutates the SatRec during
// propagation (t/error bookkeeping) but the emitted state is deterministic for a
// given (TLE, time), so sharing one record per TLE is the intended usage.
const satrecCache = new Map<string, SatRec>();

export function satrecFromTle(tle: TleElements): SatRec {
  const key = `${tle.line1}\n${tle.line2}`;
  let satrec = satrecCache.get(key);
  if (satrec === undefined) {
    satrec = twoline2satrec(tle.line1, tle.line2);
    if (satrec.error !== 0) throw new RangeError(`Invalid TLE (SGP4 init error ${satrec.error})`);
    satrecCache.set(key, satrec);
  }
  return satrec;
}

// Approximate Keplerian elements derived from a TLE's mean elements. Used for the
// properties panel, view extent, and the orbit line; the authoritative position
// comes from propagateSgp4. Mean elements differ slightly from osculating ones.
export function tleToOrbitalElements(tle: TleElements): OrbitalElements {
  const satrec = satrecFromTle(tle);
  const meanMotionRadS = satrec.no / 60; // satrec.no is radians per minute
  const semiMajorAxisM = Math.cbrt(EARTH_MU_M3_S2 / (meanMotionRadS * meanMotionRadS));
  return {
    epochUnixS: (satrec.jdsatepoch - JULIAN_DATE_AT_UNIX_EPOCH) * SECONDS_PER_DAY,
    semiMajorAxisM,
    eccentricity: satrec.ecco,
    inclinationRad: satrec.inclo,
    raanRad: satrec.nodeo,
    argumentOfPeriapsisRad: satrec.argpo,
    meanAnomalyRad: satrec.mo,
  };
}

export interface ParsedTle {
  readonly name: string;
  readonly tle: TleElements;
}

// Split TLE text into (name, line1, line2) triples. A name is the line immediately
// before a "1 " line when it isn't itself a TLE line; nameless 1/2 pairs are accepted.
export function parseTleText(text: string): ParsedTle[] {
  const lines = text.replace(/\r/g, "").split("\n");
  const result: ParsedTle[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line1 = lines[i]!.trimEnd();
    if (!line1.startsWith("1 ")) continue;
    const line2 = lines[i + 1]?.trimEnd() ?? "";
    if (!line2.startsWith("2 ")) continue;
    const prev = lines[i - 1]?.trimEnd() ?? "";
    const name = prev.length > 0 && !prev.startsWith("1 ") && !prev.startsWith("2 ") ? prev.replace(/^0\s+/, "").trim() : "";
    result.push({ name: name || "TLE Satellite", tle: { line1, line2 } });
    i++; // consume line 2
  }
  return result;
}

export function propagateSgp4(tle: TleElements, timeUnixS: number): CartesianState<"ECI"> {
  finite(timeUnixS, "timeUnixS");
  const satrec = satrecFromTle(tle);
  const result = propagate(satrec, new Date(timeUnixS * 1000));
  if (result === null) throw new RangeError("SGP4 propagation failed (satellite decayed or TLE invalid)");
  const positionM: Vector3 = [result.position.x * 1000, result.position.y * 1000, result.position.z * 1000];
  const velocityMps: Vector3 = [result.velocity.x * 1000, result.velocity.y * 1000, result.velocity.z * 1000];
  finiteVector(positionM, "positionM");
  finiteVector(velocityMps, "velocityMps");
  // TEME → ECI: identity under the simplified frames, P·N·ROT3(−EqEq) under IAU-76/FK5.
  return { frame: "ECI", timeUnixS, positionM: temeVectorToEci(positionM, timeUnixS), velocityMps: temeVectorToEci(velocityMps, timeUnixS) };
}

function tleChecksum(line: string): number {
  let sum = 0;
  for (const character of line) {
    if (character >= "0" && character <= "9") sum += Number(character);
    else if (character === "-") sum += 1;
  }
  return sum % 10;
}

function tleAngle(radians: number): string {
  const degrees = ((radians * 180 / Math.PI) % 360 + 360) % 360;
  return degrees.toFixed(4).padStart(8);
}

export function formatTle(elements: OrbitalElements, catalogNumber: number, mu = EARTH_MU_M3_S2): TleElements {
  if (!Number.isInteger(catalogNumber) || catalogNumber < 0 || catalogNumber > 99999) throw new RangeError("TLE catalog number must be an integer in 0-99999");
  if (!(elements.eccentricity >= 0 && elements.eccentricity < 1)) throw new RangeError("TLE export requires an elliptical orbit");
  const epoch = new Date(elements.epochUnixS * 1000);
  const yearStart = Date.UTC(epoch.getUTCFullYear(), 0, 1);
  const dayOfYear = 1 + (epoch.getTime() - yearStart) / (SECONDS_PER_DAY * 1000);
  const epochField = `${String(epoch.getUTCFullYear() % 100).padStart(2, "0")}${dayOfYear.toFixed(8).padStart(12, "0")}`;
  const catalog = String(catalogNumber).padStart(5, "0");
  const revolutionsPerDay = SECONDS_PER_DAY * Math.sqrt(mu / elements.semiMajorAxisM ** 3) / (2 * Math.PI);
  const body1 = `1 ${catalog}U 00000A   ${epochField}  .00000000  00000-0  00000-0 0  999`;
  const eccentricity = elements.eccentricity.toFixed(7).slice(2);
  const body2 = `2 ${catalog} ${tleAngle(elements.inclinationRad)} ${tleAngle(elements.raanRad)} ${eccentricity} ${tleAngle(elements.argumentOfPeriapsisRad)} ${tleAngle(elements.meanAnomalyRad)} ${revolutionsPerDay.toFixed(8).padStart(11)}    0`;
  return { line1: `${body1}${tleChecksum(body1)}`, line2: `${body2}${tleChecksum(body2)}` };
}
