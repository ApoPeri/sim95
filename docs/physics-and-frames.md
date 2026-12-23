# Physics and coordinate contract

The exact simplified frame, time and physics model the core implements, and the
limits that go with it. Read this before editing transforms, propagation or
geodesy. [Accuracy](#accuracy) says how far each result can be trusted.

## Units and axes

The core uses **metres, metres per second, seconds, and radians**. Positions and velocities are right-handed and Z-up. State objects carry an explicit `frame` and `timeUnixS`; a velocity is always the derivative of position in that frame.

- **ECI:** Earth-centred, Z along the Earth's axis, X towards the mean equinox **of date** (simplified frames) or GCRF (advanced frames).
- **ECEF:** Earth-centred, X through latitude 0 / longitude 0, Y through latitude 0 / longitude +90° east, Z north.
- **ENU:** local east, north, and geodetic up at the ground station. Azimuth increases clockwise from north.

The viewer alone maps physical vectors to Three.js coordinates: `(x, y, z) → (x, z, −y) / 6378137`. This is a right-handed rotation and scale, not a reflection. Mesh positions are never physics inputs. The orbit line is the instantaneous orbit geometry in the selected frame, **not** a future ECEF trajectory or ground track. Marker sizes are exaggerated for visibility.

## Earth rotation and time

Two Earth-orientation models exist; all ECI↔ECEF conversions go through the active one (`setEarthOrientationModel` in `src/core/frames/frames.ts`). The **simplified** model below is the default and needs no data. The **advanced** IAU-76/FK5 model is described under [Advanced frames](#advanced-frames-iau-76fk5).

In the simplified model the Earth rotates uniformly about +Z at the rate of Greenwich mean sidereal time:

```text
θ(t) = θref + ω (t − tref), modulo 2π
ω    = 360.98564736629°/day = 7.2921158553e−5 rad/s
tref = 946728000 Unix seconds (2000-01-01 12:00:00 UTC)
θref = 280.46061837 degrees
```

This is the linear part of GMST82 with UTC standing in for UT1; the quadratic term left out is below 0.0001° until 2050. The rate is measured against the moving equinox, so it is slightly faster than the Earth's inertial spin (7.292115147e−5 rad/s): the inertial rate would let the Earth fall 0.015° a year behind the equinox the Sun, the Moon and TLEs are referred to. UT1−UTC (under 0.9 s, 420 m at the equator) is not represented. The reference instant is explicitly UTC, not the TT definition of J2000.

Simplified ECI is therefore the mean equator and equinox of date, treated as if it did not turn (it precesses 0.014° a year). The analytic Sun and Moon are given in it, and SGP4's TEME is read as it: the resulting Earth-fixed position of a TLE satellite is within a few metres of the full IAU chain, plus UT1 and polar motion. It is **not GCRF/J2000**: in 2026 the two are 0.37° apart, so rotate J2000 state vectors or elements to date before entering them, or use the advanced frames.

Position and velocity transformations are:

```text
rECEF = Rz(−θ) rECI
vECEF = Rz(−θ) vECI − ω × rECEF
rECI  = Rz(+θ) rECEF
vECI  = Rz(+θ) (vECEF + ω × rECEF)
```

Merely rotating an inertial velocity is incorrect. A stationary Earth-fixed site has a nonzero inertial velocity; a geostationary orbit has zero Earth-fixed velocity in this model.

## Orbit and ground geometry

The analytical propagators use a central point mass with `μ = 3.986004418e14 m³/s²` (`twoBody`), optionally with secular J2 drift of RAAN, argument of periapsis and mean anomaly (`j2`, the default); TLE satellites use SGP4. The `numerical` propagator is described under [Numerical propagation](#numerical-propagation). What the elements mean depends on the propagator. For `twoBody` and `numerical` they are osculating at `epochUnixS`. For `j2` they are **mean** elements: only the secular drift is applied, and the short-period J2 oscillation (up to about 10 km in LEO) is left out. The same numbers flown by `j2` and by `numerical` are therefore different orbits, and drift apart along the track by 100–600 km a day in LEO. Neither is wrong; do not read the difference as propagation error. TLE export writes the J2 mean-anomaly rate as the mean motion, so SGP4 stays with a `j2` satellite. TLEs of `twoBody` and `numerical` satellites are approximate. The solver supports `a > 0`, `0 ≤ e < 1`, and `0 ≤ i ≤ π`; it rejects nonfinite inputs and reports convergence failure rather than returning an unchecked iterate. Analytical propagation avoids time-step integration drift. The scenario layer conservatively requires periapsis above the WGS84 equatorial radius; the mathematical propagator is not restricted by Earth clearance.

The WGS84 ellipsoid has equatorial radius `6378137 m` and flattening `1 / 298.257223563`. Latitude is **geodetic**, not geocentric; height is above the ellipsoid, not above mean sea level. The oblate geometric surface is independent of the gravity model chosen for each satellite.

Station visibility is instantaneous, requiring both the elevation mask and unobstructed straight-line geometry against the ellipsoid. Ground stations must have nonnegative ellipsoidal height and elevation masks between 0° and 90°. There is no atmospheric refraction, terrain, light-time correction, or link budget. Numerical surface-contact tolerance is not an atmospheric or occulting shell.

Station lighting uses a low-precision solar model (within 0.012° of JPL Horizons from 2000 to 2030) evaluated against the WGS84 geodetic normal. It reports a geometric terminator only: no atmospheric refraction, twilight bands, terrain shadowing, or satellite eclipse.

General geodetic conversion supports ordinary negative heights but rejects the ambiguous deep interior: ECEF radius must exceed `42841.312 m` (rounded), and forward height must exceed `−6335439.327 m`. Inverse longitude is normalized to `[−π, π)` and is defined as zero on the polar axis. LOS permits mathematical tangency and coincident exterior endpoints; a coincident station/target observation still rejects undefined angles. LOS roundoff tolerance is `32 × Number.EPSILON` in ellipsoid-scaled endpoint radius, scaled by endpoint distance for closest-point cancellation. Segments too large to numerically resolve Earth occultation are rejected. Very large finite timestamps also lose floating-point phase precision; accepting a finite input is not a precision guarantee.

## Numerical propagation

`propagator: "numerical"` integrates Cowell's equations in the core ECI frame with a [`NumericalForceModel`](../src/core/types.ts) per satellite (default: `DEFAULT_NUMERICAL_FORCE_MODEL`, which uses GMAT's DefaultSC properties: 850 kg, 15 m² drag area, Cd 2.2, 1 m² SRP area, Cr 1.8). The implementation is written from published formulations, not ported from GMAT; GMAT is used only as an external reference (see `tools/gmat/`).

| Piece | Model | Source |
| --- | --- | --- |
| Integrator | Runge-Kutta-Fehlberg 7(8), adaptive, 8th-order solution propagated; relative tolerance 1e-11, absolute 0.1 mm and 0.1 µm/s per step; maximum step min(period/40, 600 s) | Fehlberg, NASA TR R-287 (1968) |
| Earth gravity | EGM96, degree and order 0–20 (tide-free, GM 3.986004415e14, R 6378136.3 m), Cunningham V/W recursion in ECEF | `src/core/environment/egm96.ts`, generated by `tools/generate/make-egm96-table.mjs` from ICGEM's EGM96.gfc; Montenbruck & Gill (2000) §3.2 |
| Sun, Moon | Analytic series: the Sun within 0.012° and the Moon within 15 km of JPL DE441, 2000–2030. The Sun is a point mass. The Moon has a degree-3 field (LP150Q) within 66,000 km of it and is a point mass beyond | Montenbruck & Gill §3.3; Meeus ch. 47 |
| Drag | Harris-Priester density, 100–1000 km, mean solar activity, bulge lag 30°, cos^n with n = 2 (i ≤ 45°) or 6; atmosphere co-rotates with the Earth | Montenbruck & Gill §3.5.2, Table 3.8 |
| SRP | Cannonball, 4.56e-6 N/m² at 1 AU, conical umbra/penumbra from a spherical Earth and a spherical Moon (R 1737.4 km); the darker of the two shadows is used | Montenbruck & Gill §3.4 |

Under the simplified frames the gravity field rotates with the sidereal angle above: no nutation, polar motion or UT1. Sun and Moon positions are equator-and-equinox-of-date, evaluated in TT.

### Moon-centred orbits

A satellite may set `centralBody: "moon"`. Its orbital elements are then Moon-centred, with axes parallel to ECI, and it must use the numerical propagator with `moonGravity` on. The initial state is the two-body state about the Moon (GM 4.9028e12) plus the Moon's geocentric state at the orbit epoch; the Moon's velocity is the ±30 s central difference of the position series. Integration still runs in geocentric ECI with the same force model, so the Earth–Moon–satellite (and Sun) three-body motion is the same physics as for Earth orbiters. The Moon's field stops at degree 3 (LP150Q), which turns the orbit plane at the right rate but leaves out the mascons, so do not trust the lifetime of a low lunar orbit beyond a few weeks. The Moon's axes follow the IAU 2009 orientation model. Integration stops on lunar impact (distance to the Moon's centre below its mean radius). Mission validation requires a Moon-centred periapsis above 1737.4 km. Manoeuvres stay unsupported with the numerical propagator.

Every other module asks for states at arbitrary times, so each (orbit, force model) pair owns a lazily extended ephemeris. The integrator runs outward from the orbit epoch in both directions in 6-hour chunks, keeps every accepted step (position, velocity, acceleration), and answers queries by quintic Hermite interpolation. Against the analytic two-body solution, integration and interpolation together stay within 0.1 m and 0.13 mm/s over a day in LEO, and within 0.2 m and 1.6 mm/s in GTO and Molniya orbits, where the steps near perigee are hardest to interpolate. Ephemerides are cached by object identity and then by value (LRU of 256), so clones from undo, workers and file reloads reuse finished work.

Limits: the ephemeris extends at most 60 days either side of the orbit epoch. Integration stops when geodetic height drops below 100 km. Requests past either limit throw a `RangeError` that names the reason; the app pauses the simulation and shows it. Cost on a laptop is about 50 ms per simulated day with the full 20×20 model in LEO, paid once per satellite and span.

Verification in `tests/unit/numerical-propagator.test.ts`: tableau consistency and observed 8th-order convergence; gravity acceleration against finite differences of an independently coded potential; point-mass motion against analytic two-body (under 1 m over ±3 days); Jacobi-integral conservation for the 20×20 field; J2 nodal regression against the secular rate (within 1%); the Moon series against Meeus's example 47.a; shadow geometry; Harris-Priester bounds; drag decay against the analytic rate; SRP magnitude; span and re-entry limits. `tests/unit/moon.test.ts` checks a low lunar orbit against an independently coded selenocentric integration (under 5 m over a day), the Moon velocity, lunar impact, the Moon shadow and mission validation.

## Accuracy

What was measured, against what, and how far it holds. The first five rows are checked on every test
run by `tests/unit/physics-references.test.ts`.

| Quantity | Difference | Reference |
| --- | --- | --- |
| Earth angle, simplified frames | under 0.0001°, plus UT1−UTC (at most 0.004°) | GMST82; Vallado example 3-5 |
| Moon position | 4 km rms, 14 km at most | JPL Horizons (DE441), 2000–2030 |
| Moon orientation | 0.004° rms in longitude, 0.001° in latitude | Horizons sub-Earth point |
| SGP4 | under 2 mm | published vectors for satellite 00005 |
| Rain attenuation per km | under 0.2% at 10, 20 and 30 GHz | ITU-R P.838-3 |
| Sun direction | 0.005° rms, 0.011° at most | Horizons, 2000–2030 |
| Moon velocity | 0.02 m/s rms | Horizons, 2000–2030 |
| Numerical, high orbit (Chandra) | 2 m after 1 day, 19 m after 6 | Horizons trajectory, SRP off |
| Numerical, high orbit (TESS) | 0.3 km after 1 day, 17 km after 12 | Horizons trajectory, SRP area and mass guessed |

The numerical propagator has not been compared with a tracked satellite in LEO, where drag dominates.

Where not to trust it:

- **Real satellites.** SGP4 itself is about 1 km off at the TLE's epoch and 1–3 km worse each day.
  `j2` and `twoBody` are design tools: nothing in them follows a real satellite for more than an orbit.
- **Drag.** Harris-Priester at mean solar activity only. Real density at 400 km swings by several
  times over the solar cycle and in storms, and so does any decay time computed here.
- **Contact and pass times** ignore refraction, which raises a satellite on the horizon by about half
  a degree. A pass shorter than the time step can be missed; the peak elevation and the edges of a
  pass that is found are refined between samples.
- **Link budgets** are first-order. Gas loss is a stepped table and omits the 60 GHz oxygen band
  altogether (real zenith loss there is over 100 dB), so do not use it from 50 to 70 GHz. Rain is
  uniform at one rate up to 4 km, with none of P.618's path reduction or statistics: read it as "in
  this rain", not as an availability figure.
- **Attitude, power and thermal** are single-node models for sizing, not verification.
- **Low-thrust and lunar transfers** use orbit averaging and shaped guidance. They fly, but they are
  not optimal. The leg home of a free return is especially sensitive: two integrations of the shipped
  example that agree to 6 km at the Moon are 1,300 km apart by re-entry.
- **Collision or safety decisions.** Not for these, with any propagator here.

## Earth–Moon rotating frame and CR3BP

`src/core/environment/cr3bp.ts` provides the circular restricted three-body problem (CR3BP) for the Earth–Moon system and the frame that connects it to ECI.

- **Units:** length = Earth–Moon distance, mass = Earth + Moon, time = 1/mean motion. μ = GM_Moon / (GM_Earth + GM_Moon) ≈ 0.0121506. Earth is at (−μ, 0, 0), the Moon at (1 − μ, 0, 0), origin at the barycentre.
- **Dynamics:** `propagateCr3bp` integrates the standard synodic equations with adaptive RKF7(8) and stops inside either primary. `jacobiConstant` returns C = 2Ω − v².
- **Libration points:** L1–L3 by Newton iteration on dΩ/dx = 0, L4/L5 at the equilateral points.
- **Instantaneous rotating frame:** built from the modelled Moon at each time: x from Earth to the Moon, z along the Moon's orbital angular momentum, origin at the barycentre, rate |h|/|r|². `eciToEarthMoonRotating`/`earthMoonRotatingToEci` are exact inverses. `eciToCr3bp`/`cr3bpToEci` also scale by the instantaneous distance and rate, so a CR3BP state maps to a real ECI state, but CR3BP motion is only an approximation of the eccentric, Sun-perturbed motion that the numerical propagator flies.

**In the app:** the Moon is drawn at true scale and position (turned by the IAU orientation model, lit by the Sun, with LROC colour and LOLA relief; see `web/public/textures/CREDITS.md`). View → Lagrange Points marks L1–L5. View → Rotating Earth–Moon Frame rotates the whole inertial scene about Earth's centre (not the barycentre, so the globe stays at the origin) so that the Moon stays on the +x axis. Trails → Moon-centred Trail draws the path near the Moon (inside its sphere of influence, 66,183 km) as seen from the Moon, so an orbit about it closes. ECI trails are redrawn with each sample rotated by the frame at its own time, so they show the motion relative to the Earth–Moon line. The satellite panel's **Central body** selects Moon-centred elements, and **Place at** puts the satellite at rest in the rotating frame at a libration point (Earth-centred elements, numerical propagator with Moon gravity). With the real, eccentric and Sun-perturbed Moon, a satellite placed this way drifts: thousands of kilometres within days at L4/L5, and it leaves the unstable collinear points within weeks.

Verification (`tests/unit/cr3bp.test.ts`): μ and the collinear points against published values, zero acceleration at all five points, Jacobi-constant conservation (under 1e-9 over about two months), time reversibility, L4 stability, frame round-trips, and the Earth and Moon on the rotating x axis.

## Closed control loops

`src/core/maneuvers/control-loop.ts` flies followers that try to hold a standoff on a manoeuvring target,
where every command has to travel a **command path** before it is applied. Several paths are
flown on the same run so they can be compared.

**Dynamics.** Every vehicle is integrated in ECI with a fixed-step RKF7(8) under Earth, Moon and
Sun point masses (`src/core/environment/point-mass.ts`). The target flies scripted impulsive burns in its
radial / along-track / cross-track frame about `frameBody` (`earth` or `moon`).

**Command paths.** A path is a list of nodes from the sensor to the follower. A node is a
satellite id, `"ground"` (any listed station) or `"follower"` (the follower itself). The first
node measures the target, exactly one node `decides` (computes the command), and the last node is
the follower. Each node may add `processingS`. For example:

- the follower decides for itself: `[{ "at": "follower", "processingS": 30, "decides": true }]`;
- a relay decides: `[{ "at": "relay", "processingS": 10, "decides": true }, { "at": "follower" }]`;
- the ground decides through a relay: `relay → ground (decides) → relay → follower`.

Every hop needs a line of sight that neither the Moon sphere nor the Earth ellipsoid blocks
(`src/core/environment/occultation.ts`). A ground hop also needs a station above its elevation mask, inside a
`groundWindows` entry when the block lists any. Each hop adds light time. A message waiting for a
hop is replaced by a newer one for the same follower. A command older than `commandTimeoutS` is
dropped and the follower coasts. `sensorRangeM` limits what the path's sensor sees.

**Guidance.** Every path uses the same law; only its loop delay τ differs.

- The deciding node predicts the measured relative state forward to when the command will apply.
- The commanded closing speed is min(v_max, √(a_max·|e|), (k/4)·|e|).
- Acceleration tracks that speed with gain k = min(0.05, 0.25/τ) and saturates at a_max.

A slower loop therefore gets a lower gain, as a stable design would require. The law assumes the
gravity gradient across the standoff is small next to a_max: high orbits and lunar orbits, not
low Earth orbit.

**In a scenario file.** The `controlLoop` block (`ControlLoopConfig`) names the target and
followers by id and sets timing, guidance limits, target burns, ground stations and windows, the
`paths`, the `pathId` the scenario represents, and an optional `sweep` that re-flies one path with
continuous ground time and other processing times at its deciding node.

There is no command to start it: the block itself is the request. Opening a scenario with a
`controlLoop` block runs the comparison in the background, and editing it or the satellites and
stations it uses runs it again. Results appear in the **Control Loop** box on the Report tab:

- a one-line hold summary per path;
- a strip chart of each follower's range to the target per path, with ground windows and target
  burns;
- the full report: time within `holdRangeM`, path availability, latency, Δv and coasting per
  follower, plus the sweep.

The report also goes to the Results box, so **CSV...** exports every row. Opening the file
validates the block and names any bad field.

Limits of the model:

- Measurements are exact.
- The deciding node knows the followers' states.
- Point-mass gravity only.
- The 3D view shows ballistic orbits; target burns and follower thrust exist only in the
  analysis.

## Advanced frames (IAU-76/FK5)

On launch the app asks whether to use advanced frames (View → Coordinate Frames… reopens the dialog; the choice can be remembered). Accepting downloads CelesTrak's [EOP-All.csv](https://celestrak.org/SpaceData/EOP-All.csv) (about 2.4 MB: daily IERS polar motion, UT1−UTC, LOD, nutation corrections dPsi/dEps and TAI−UTC from 1962, plus about six months of predictions). It is cached in the browser's Cache Storage and re-downloaded after 7 days; if a download fails, a cached copy is used. The core then uses `createIau76Fk5Model(table)` from `src/core/frames/earth-orientation.ts`:

```text
r_GCRF = P · N · R · W · r_ITRF                  (Vallado, 4th ed., §3.7)
P = ROT3(ζ) ROT2(−θ) ROT3(z)                    IAU-1976 precession, TT
N = ROT1(−ε̄) ROT3(Δψ) ROT1(ε̄ + Δε)             IAU-1980 nutation + IERS dPsi/dEps
R = ROT3(−GAST), GAST = GMST82(UT1) + Δψ cos ε̄ + 0.00264″ sin Ω + 0.000063″ sin 2Ω
W = ROT1(yp) ROT2(xp)                           polar motion
v: Earth spin ω = 7.292115146706979e−5 (1 − LOD/86400) applied in PEF
```

- **ECI is GCRF** (FK5 J2000 corrected by dPsi/dEps; the ~20 mas frame bias is ignored) and **ECEF is ITRF**. Orbital elements, numerical states and the viewer's inertial scene are all in GCRF.
- **Time scales:** UTC → TAI uses the table's TAI−UTC; TT = TAI + 32.184 s; UT1 = UTC + (UT1−UTC). UT1−UTC is interpolated as UT1−TAI so leap seconds do not smear it. Unix time itself still has no leap seconds.
- **TEME:** SGP4 output is rotated by P·N·ROT3(−Δψ cos ε̄), using IAU-1980 nutation without the IERS corrections, as is conventional for TEME.
- **Sun and Moon:** the analytic series are of date; they are rotated by P into GCRF.
- **Coefficients:** the 106-term nutation table is generated from ERFA `nut80.c` (BSD-3) by `tools/generate/make-nutation-table.mjs`.
- **Performance:** P·N is evaluated exactly on an hourly grid and interpolated linearly (error below 1e-10 rad). EOP values are interpolated linearly between daily rows.
- **Outside the table** the nearest row is held and the status message says so. Predictions beyond the observed data degrade gradually (UT1 to tens of milliseconds within months).

Switching models changes `earthOrientationVersion()`. The app's snapshot cache and numerical ephemerides key on it, and analysis jobs carry the table so workers use the same frames.

Verification (`tests/unit/earth-orientation.test.ts`): Vallado Example 3-15 ITRF→GCRF to under 1 m and 1 mm/s, and TEME→GCRF to under 2 m; leap-second handling; hourly-grid interpolation; model switching. In ECI and ECEF views the globe orientation agrees with the transforms to nanometres. Switching models does not convert the elements in a scenario: the same numbers are read as mean-of-date under one and as GCRF under the other, which at 2026-11-22 are 0.376° apart, 45 km in LEO. TLE satellites, which carry their own frame, move by metres.
