#!/usr/bin/env python3
"""Fits sim95's analytic Sun and Moon series to JPL DE440 and writes
src/core/environment/ephemeris-series.ts.

    python tools/generate/make-ephemeris-series.py <de440s.bsp> > src/core/environment/ephemeris-series.ts

de440s.bsp is JPL's DE440 short-span kernel (1849-2150), from
https://naif.jpl.nasa.gov/pub/naif/generic_kernels/spk/planets/; it is read with jplephem and numpy.

The series keep the classical analytic form (Meeus, Astronomical Algorithms, ch. 25 and 47; Chapront's
ELP-2000/82 arguments): mean ecliptic longitude, latitude and distance of date as trigonometric sums of
the Delaunay arguments D, M, M', F (with Meeus's eccentricity factor E for terms in M) and, for the Sun,
of multiples of its mean anomaly, the Moon's elongation and planetary synodic arguments. Only the
amplitudes are fitted, by least squares over 1900-2100; terms below the cut-off are dropped and the rest
refitted. The ecliptic of date is reached exactly as sim95 leaves it: IAU-1976 precession from the ICRF
(frame bias ignored) and the IAU-1980 mean obliquity. Time is TT (TDB within 2 ms).
"""
import argparse
import math
import os
import sys

MOON_CUTOFF_ARCSEC = 0.2
MOON_MAX_ORDER = 8
SUN_CUTOFF_ARCSEC = 0.5
FIT_START_JD_TT = 2415020.5  # 1900-01-01
FIT_END_JD_TT = 2488069.5    # 2100-01-01

# Mean arguments, degrees, T in Julian centuries of TT from J2000 (Meeus 47.1-47.5, 25.2-25.3, 31.A).
MOON_ARGS = {
    "Lp": (218.3164477, 481267.88123421, -0.0015786, 1 / 538841, -1 / 65194000),
    "D": (297.8501921, 445267.1114034, -0.0018819, 1 / 545868, -1 / 113065000),
    "M": (357.5291092, 35999.0502909, -0.0001536, 1 / 24490000, 0.0),
    "Mp": (134.9633964, 477198.8675055, 0.0087414, 1 / 69699, -1 / 14712000),
    "F": (93.2720950, 483202.0175233, -0.0036539, -1 / 3526000, 1 / 863310000),
}
PLANETS = {"V": (181.979801, 58517.8156760), "Ma": (355.433000, 19140.2993039), "J": (34.351519, 3034.9056606), "S": (50.077444, 1222.1138488)}
EARTH_MEAN_LONGITUDE = (100.466457, 35999.3728565)
SUN_MEAN_LONGITUDE = (280.46646, 36000.76983, 0.0003032)
SUN_MEAN_ANOMALY = (357.52911, 35999.05029, -0.0001537)


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("kernel", help="de440s.bsp")
    args = parser.parse_args()
    import numpy as np
    from jplephem.spk import SPK

    kernel = SPK.open(args.kernel)
    deg = math.pi / 180
    arcsec = deg / 3600

    def ecliptic_of_date(T, x, y, z):
        """ICRF vectors to the mean ecliptic and equinox of date: IAU-1976 precession, IAU-1980 obliquity."""
        zeta = (2306.2181 * T + 0.30188 * T ** 2 + 0.017998 * T ** 3) * arcsec
        theta = (2004.3109 * T - 0.42665 * T ** 2 - 0.041833 * T ** 3) * arcsec
        zz = (2306.2181 * T + 1.09468 * T ** 2 + 0.018203 * T ** 3) * arcsec
        eps = (84381.448 - 46.815 * T - 0.00059 * T ** 2 + 0.001813 * T ** 3) * arcsec
        # P = R3(-z) R2(theta) R3(-zeta), applied to the vector.
        c1, s1 = np.cos(zeta), np.sin(zeta)
        x1, y1 = c1 * x - s1 * y, s1 * x + c1 * y
        c2, s2 = np.cos(theta), np.sin(theta)
        x2, z2 = c2 * x1 - s2 * z, s2 * x1 + c2 * z
        c3, s3 = np.cos(zz), np.sin(zz)
        x3, y3 = c3 * x2 - s3 * y1, s3 * x2 + c3 * y1
        ce, se = np.cos(eps), np.sin(eps)
        return x3, ce * y3 + se * z2, -se * y3 + ce * z2

    def sample(body, step_days):
        jd = np.arange(FIT_START_JD_TT, FIT_END_JD_TT, step_days)
        earth = kernel[3, 399].compute(jd)
        if body == "moon":
            p = kernel[3, 301].compute(jd) - earth
        else:
            p = kernel[0, 10].compute(jd) - kernel[0, 3].compute(jd) - earth
        T = (jd - 2451545.0) / 36525
        x, y, z = ecliptic_of_date(T, p[0] * 1000, p[1] * 1000, p[2] * 1000)
        r = np.sqrt(x * x + y * y + z * z)
        return T, np.arctan2(y, x), np.arcsin(z / r), r

    def poly(coefficients, T):
        return sum(c * T ** k for k, c in enumerate(coefficients)) * deg

    def fit(y, columns, names, fixed, threshold, group=lambda name: name):
        """Least squares, dropping groups of columns whose combined amplitude is below threshold."""
        A = np.column_stack(columns)
        keep = list(range(A.shape[1]))
        for _ in range(6):
            coef, *_ = np.linalg.lstsq(A[:, keep], y, rcond=None)
            amplitude: dict = {}
            for i, c in zip(keep, coef):
                amplitude[group(names[i])] = math.hypot(amplitude.get(group(names[i]), 0.0), c)
            new_keep = [i for i in keep if names[i] in fixed or amplitude[group(names[i])] >= threshold]
            if new_keep == keep:
                break
            keep = new_keep
        coef, *_ = np.linalg.lstsq(A[:, keep], y, rcond=None)
        return {names[i]: c for i, c in zip(keep, coef)}, y - A[:, keep] @ coef

    # ---- Moon.
    T, lam, bet, rad = sample("moon", 0.91373)
    a = {name: poly(c, T) for name, c in MOON_ARGS.items()}
    E = 1 - 0.002516 * T - 0.0000074 * T ** 2
    A1, A2, A3 = (119.75 + 131.849 * T) * deg, (53.09 + 479264.290 * T) * deg, (313.45 + 481266.484 * T) * deg

    def combos(f_values):
        out = []
        for d in range(0, 5):
            for m in range(-2, 3):
                for mp in range(-4, 5):
                    for f in f_values:
                        if (d, m, mp, f) == (0, 0, 0, 0) or abs(d) + abs(m) + abs(mp) + abs(f) > MOON_MAX_ORDER:
                            continue
                        if next(c for c in (d, m, mp, f) if c != 0) < 0:
                            continue
                        out.append((d, m, mp, f))
        return out

    def lunar_columns(cs, fn):
        return [fn(d * a["D"] + m * a["M"] + mp * a["Mp"] + f * a["F"]) * E ** abs(m) for d, m, mp, f in cs]

    even, odd = combos([-2, 0, 2]), combos([-3, -1, 1, 3])
    lon_extra = {"c0": np.ones_like(T), "c1": T, "c2": T * T, "sinA1": np.sin(A1), "cosA1": np.cos(A1), "sinLp-F": np.sin(a["Lp"] - a["F"]),
                 "cosLp-F": np.cos(a["Lp"] - a["F"]), "sinA2": np.sin(A2), "cosA2": np.cos(A2)}
    lat_extra = {"c0": np.ones_like(T), "sinLp": np.sin(a["Lp"]), "sinA3": np.sin(A3), "sinA1-F": np.sin(A1 - a["F"]), "sinA1+F": np.sin(A1 + a["F"]),
                 "sinLp-Mp": np.sin(a["Lp"] - a["Mp"]), "sinLp+Mp": np.sin(a["Lp"] + a["Mp"])}
    dl = np.angle(np.exp(1j * (lam - a["Lp"])))
    lon, lon_res = fit(dl, lunar_columns(even, np.sin) + list(lon_extra.values()), even + list(lon_extra), set(lon_extra), MOON_CUTOFF_ARCSEC * arcsec)
    lat, lat_res = fit(bet, lunar_columns(odd, np.sin) + list(lat_extra.values()), odd + list(lat_extra), set(lat_extra), MOON_CUTOFF_ARCSEC * arcsec)
    dist, dist_res = fit(rad, lunar_columns(even, np.cos) + [np.ones_like(T)], even + ["c0"], {"c0"}, 1000 * MOON_CUTOFF_ARCSEC / 1.0)
    moon_pos = np.sqrt((lon_res * rad * np.cos(bet)) ** 2 + (lat_res * rad) ** 2 + dist_res ** 2)
    moon_stats = (np.sqrt(np.mean(lon_res ** 2)) / arcsec, np.max(np.abs(lon_res)) / arcsec, np.sqrt(np.mean(lat_res ** 2)) / arcsec,
                  np.max(np.abs(lat_res)) / arcsec, np.sqrt(np.mean(moon_pos ** 2)) / 1000, np.max(moon_pos) / 1000)

    # ---- Sun.
    T, lam, bet, rad = sample("sun", 2.1137)
    AU = 149597870700.0
    L0 = poly(SUN_MEAN_LONGITUDE, T)
    M = poly(SUN_MEAN_ANOMALY, T)
    D = poly(MOON_ARGS["D"], T)
    LE = poly(EARTH_MEAN_LONGITUDE, T)
    sun_args = [(("M", k, "", 0), k * M) for k in range(1, 6)] + [(("D", 1, "", 0), D)]
    for planet, (p0, p1) in PLANETS.items():
        Lp = (p0 + p1 * T) * deg
        for k1 in range(1, 6):
            # k2 = 0 terms are the Sun's reflex about the barycentre, at the planet's own period.
            for k2 in range(0, 9):
                sun_args.append(((planet, k1, "E", k2), k1 * Lp - k2 * LE))
    columns, names = [], []
    for key, value in sun_args:
        columns += [np.sin(value), np.cos(value)]
        names += [("sin", key), ("cos", key)]
    # The Earth's eccentricity shrinks: terms in k·M change amplitude in proportion to T (Meeus 25.4).
    for k in range(1, 4):
        columns += [T * np.sin(k * M), T * np.cos(k * M)]
        names += [("sin", ("TM", k, "", 0)), ("cos", ("TM", k, "", 0))]

    def sun_fit(y, extra):
        return fit(y, list(extra.values()) + columns, list(extra) + names, set(extra), SUN_CUTOFF_ARCSEC * arcsec,
                   group=lambda name: name[1] if isinstance(name, tuple) else name)
    slon, slon_res = sun_fit(np.angle(np.exp(1j * (lam - L0))), {"c0": np.ones_like(T), "c1": T, "c2": T * T})
    slat, slat_res = sun_fit(bet, {"c0": np.ones_like(T), "c1": T})
    sdist, sdist_res = sun_fit(rad / AU, {"c0": np.ones_like(T), "c1": T})
    sun_stats = (np.sqrt(np.mean(slon_res ** 2)) / arcsec, np.max(np.abs(slon_res)) / arcsec, np.sqrt(np.mean(slat_res ** 2)) / arcsec,
                 np.max(np.abs(slat_res)) / arcsec, np.sqrt(np.mean(sdist_res ** 2)) * AU / 1000, np.max(np.abs(sdist_res)) * AU / 1000)

    # ---- TypeScript.
    def num(value, digits):
        text = f"{value:.{digits}f}".rstrip("0").rstrip(".")
        return "0" if text in ("-0", "") else text

    def lunar_table(terms, scale, digits):
        rows = sorted(((k, v) for k, v in terms.items() if isinstance(k, tuple)), key=lambda kv: -abs(kv[1]))
        return ",\n".join(f"  {d}, {m}, {mp}, {f}, {num(v * scale, digits)}" for (d, m, mp, f), v in rows)

    def sun_table(terms, scale, digits):
        pairs: dict = {}
        for name, value in terms.items():
            if isinstance(name, tuple):
                pairs.setdefault(name[1], [0.0, 0.0])[0 if name[0] == "sin" else 1] = value
        rows = sorted(pairs.items(), key=lambda kv: -math.hypot(*kv[1]))
        index = {"M": 0, "D": 1, "V": 2, "Ma": 3, "J": 4, "S": 5, "TM": 6}
        body = ",\n".join(f"  {index[p]}, {k1}, {k2}, {num(s * scale, digits)}, {num(c * scale, digits)}" for (p, k1, _, k2), (s, c) in rows)
        return body + "," if body else ""

    out = sys.stdout
    out.write(f"""// Generated by tools/generate/make-ephemeris-series.py: amplitudes fitted to JPL DE440 (de440s.bsp)
// over 1900-2100, in the mean ecliptic and equinox of date (IAU-1976/1980), time TT. Do not edit by hand.
//
// Fit residuals over that span:
//   Moon: longitude rms {moon_stats[0]:.2f}" (max {moon_stats[1]:.2f}"), latitude rms {moon_stats[2]:.2f}" (max {moon_stats[3]:.2f}"),
//         position rms {moon_stats[4]:.1f} km (max {moon_stats[5]:.1f} km)
//   Sun:  longitude rms {sun_stats[0]:.2f}" (max {sun_stats[1]:.2f}"), latitude rms {sun_stats[2]:.2f}" (max {sun_stats[3]:.2f}"),
//         distance rms {sun_stats[4]:.0f} km (max {sun_stats[5]:.0f} km)

/** Moon longitude terms: D, M, M', F multipliers and the sine amplitude in arcseconds (times E^|M|). */
export const MOON_LONGITUDE_TERMS: readonly number[] = [
{lunar_table(lon, 1 / arcsec, 4)},
];
/** Moon latitude terms: D, M, M', F multipliers and the sine amplitude in arcseconds (times E^|M|). */
export const MOON_LATITUDE_TERMS: readonly number[] = [
{lunar_table(lat, 1 / arcsec, 4)},
];
/** Moon distance terms: D, M, M', F multipliers and the cosine amplitude in metres (times E^|M|). */
export const MOON_DISTANCE_TERMS: readonly number[] = [
{lunar_table(dist, 1.0, 1)},
];
/** Longitude: constant, T and T² (arcsec), then sine and cosine of A1, of L' - F and of A2 (arcsec). */
export const MOON_LONGITUDE_EXTRA = [{", ".join(num(lon[k] / arcsec, 4) for k in lon_extra)}] as const;
/** Latitude: constant, then sines of L', A3, A1 - F, A1 + F, L' - M', L' + M' (arcsec). */
export const MOON_LATITUDE_EXTRA = [{", ".join(num(lat[k] / arcsec, 4) for k in lat_extra)}] as const;
/** Mean distance (m). */
export const MOON_DISTANCE_MEAN_M = {num(dist["c0"], 1)};

/**
 * Sun terms: argument kind (0: k1·M, 1: D, 2-5: k1·L(Venus, Mars, Jupiter, Saturn) - k2·L(Earth),
 * 6: k1·M with amplitudes per century of T), k1, k2, then sine and cosine amplitudes: arcseconds for
 * longitude and latitude, AU for distance.
 */
export const SUN_LONGITUDE_TERMS: readonly number[] = [
{sun_table(slon, 1 / arcsec, 4)}
];
export const SUN_LATITUDE_TERMS: readonly number[] = [
{sun_table(slat, 1 / arcsec, 4)}
];
export const SUN_DISTANCE_TERMS: readonly number[] = [
{sun_table(sdist, 1.0, 9)}
];
/** Longitude: constant, T, T² (arcsec). Latitude: constant, T (arcsec). Distance: constant, T (AU). */
export const SUN_LONGITUDE_EXTRA = [{", ".join(num(slon[k] / arcsec, 4) for k in ("c0", "c1", "c2"))}] as const;
export const SUN_LATITUDE_EXTRA = [{", ".join(num(slat[k] / arcsec, 4) for k in ("c0", "c1"))}] as const;
export const SUN_DISTANCE_EXTRA = [{", ".join(num(sdist[k], 10) for k in ("c0", "c1"))}] as const;
""")
    print(f"Moon: {len(lon)} + {len(lat)} + {len(dist)} terms; Sun: {len(slon)} + {len(slat)} + {len(sdist)} columns", file=sys.stderr)
    print(f"Moon residual position rms {moon_stats[4]:.2f} km max {moon_stats[5]:.2f} km; Sun longitude rms {sun_stats[0]:.2f}\"", file=sys.stderr)


if __name__ == "__main__":
    main()
