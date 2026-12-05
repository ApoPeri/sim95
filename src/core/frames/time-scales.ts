// Time scales: UTC (the core's Unix seconds), TAI and TT.
//
// The core's clock is Unix time: UTC calendar seconds without leap seconds. Ephemerides and body
// orientation are functions of TT (or TDB, which differs from TT by under 2 ms), which runs
// (TAI − UTC) + 32.184 s ahead of UTC: 69.184 s since 2017. Using UTC in their place would move the
// Moon by 38″ (about 70 km) and its prime meridian by 0.01°.

import { finite } from "../validation.ts";

/** Unix seconds at which each TAI − UTC value took effect, and the value (s). IERS Bulletin C. */
const LEAP_SECONDS: readonly (readonly [number, number])[] = [
  [63072000, 10], // 1972-01-01
  [78796800, 11], // 1972-07-01
  [94694400, 12], // 1973-01-01
  [126230400, 13], // 1974-01-01
  [157766400, 14], // 1975-01-01
  [189302400, 15], // 1976-01-01
  [220924800, 16], // 1977-01-01
  [252460800, 17], // 1978-01-01
  [283996800, 18], // 1979-01-01
  [315532800, 19], // 1980-01-01
  [362793600, 20], // 1981-07-01
  [394329600, 21], // 1982-07-01
  [425865600, 22], // 1983-07-01
  [489024000, 23], // 1985-07-01
  [567993600, 24], // 1988-01-01
  [631152000, 25], // 1990-01-01
  [662688000, 26], // 1991-01-01
  [709948800, 27], // 1992-07-01
  [741484800, 28], // 1993-07-01
  [773020800, 29], // 1994-07-01
  [820454400, 30], // 1996-01-01
  [867715200, 31], // 1997-07-01
  [915148800, 32], // 1999-01-01
  [1136073600, 33], // 2006-01-01
  [1230768000, 34], // 2009-01-01
  [1341100800, 35], // 2012-07-01
  [1435708800, 36], // 2015-07-01
  [1483228800, 37], // 2017-01-01
];

export const TT_MINUS_TAI_S = 32.184;
const JD_AT_UNIX_EPOCH = 2440587.5;
const JD_J2000 = 2451545.0;

/**
 * TAI − UTC (s) at a UTC instant. Before 1972 the 1972 value of 10 s is held (the earlier
 * "rubber second" offsets are not modelled); after the last entry the latest value is held.
 */
export function taiMinusUtcS(utcUnixS: number): number {
  finite(utcUnixS, "utcUnixS");
  if (utcUnixS < LEAP_SECONDS[0]![0]) return LEAP_SECONDS[0]![1];
  let lo = 0;
  let hi = LEAP_SECONDS.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (LEAP_SECONDS[mid]![0] <= utcUnixS) lo = mid;
    else hi = mid - 1;
  }
  return LEAP_SECONDS[lo]![1];
}

/** TT − UTC (s): 69.184 s since 2017. */
export function ttMinusUtcS(utcUnixS: number): number {
  return taiMinusUtcS(utcUnixS) + TT_MINUS_TAI_S;
}

/** Days of TT since J2000.0 (2000-01-01 12:00:00 TT) at a UTC instant. */
export function daysSinceJ2000Tt(utcUnixS: number): number {
  // The epoch offset is combined first (exactly −10957.5 d): adding the small day count to the
  // Julian date near 2.4e6 and subtracting J2000 afterwards would round at ~5e-10 d (40 µs).
  return (utcUnixS + ttMinusUtcS(utcUnixS)) / 86400 + (JD_AT_UNIX_EPOCH - JD_J2000);
}

/** Julian centuries of TT since J2000.0 at a UTC instant. */
export function centuriesSinceJ2000Tt(utcUnixS: number): number {
  return daysSinceJ2000Tt(utcUnixS) / 36525;
}
