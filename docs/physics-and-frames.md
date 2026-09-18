# Physics and coordinate contract

The exact simplified frame, time and physics model the core implements, and the
limits that go with it. Read this before editing transforms, propagation or
geodesy.

## Units and axes

The core uses **metres, metres per second, seconds, and radians**. Positions and velocities are right-handed and Z-up. State objects carry an explicit `frame` and `timeUnixS`; a velocity is always the derivative of position in that frame.

- **ECI:** an idealized Earth-centred inertial frame with fixed north pole and fixed equatorial reference direction.
- **ECEF:** Earth-centred, X through latitude 0 / longitude 0, Y through latitude 0 / longitude +90° east, Z north.
- **ENU:** local east, north, and geodetic up at the ground station. Azimuth increases clockwise from north.

The viewer alone maps physical vectors to Three.js coordinates: `(x, y, z) → (x, z, −y) / 6378137`. This is a right-handed rotation and scale, not a reflection. Mesh positions are never physics inputs. The orbit line is the instantaneous orbit geometry in the selected frame, **not** a future ECEF trajectory or ground track. Marker sizes are exaggerated for visibility.

## Earth rotation and time

The Earth rotates uniformly about +Z:

```text
θ(t) = θref + ω (t − tref), modulo 2π
ω    = 7.292115e−5 rad/s
tref = 946728000 Unix seconds (2000-01-01 12:00:00 UTC)
θref = 280.46061837 degrees
```

The angle at the reference instant is a conventional Greenwich alignment. Away from that instant this is a **uniform-rotation model**, not a full GMST/IAU Earth-orientation calculation. Unix seconds are used as a uniform elapsed-time coordinate; UTC leap seconds and UT1−UTC are not represented. The reference instant is explicitly UTC, not the TT definition of J2000.

These simplified frames are **not GCRF, TEME, or ITRF**. Precession, nutation, polar motion, and Earth-orientation parameters are omitted. Do not combine real TLE/TEME or precision ephemeris coordinates with these states without a separately validated transformation.

Position and velocity transformations are:

```text
rECEF = Rz(−θ) rECI
vECEF = Rz(−θ) vECI − ω × rECEF
rECI  = Rz(+θ) rECEF
vECI  = Rz(+θ) (vECEF + ω × rECEF)
```

Merely rotating an inertial velocity is incorrect. A stationary Earth-fixed site has a nonzero inertial velocity; a geostationary orbit has zero Earth-fixed velocity in this model.

## Orbit and ground geometry

Gravity is a central point mass with `μ = 3.986004418e14 m³/s²`. Orbital elements are osculating two-body elements at `epochUnixS`. The solver supports `a > 0`, `0 ≤ e < 1`, and `0 ≤ i ≤ π`; it rejects nonfinite inputs and reports convergence failure rather than returning an unchecked iterate. Analytical propagation avoids time-step integration drift. The scenario layer conservatively requires periapsis above the WGS84 equatorial radius; the mathematical propagator is not restricted by Earth clearance.

The WGS84 ellipsoid has equatorial radius `6378137 m` and flattening `1 / 298.257223563`. Latitude is **geodetic**, not geocentric; height is above the ellipsoid, not above mean sea level. An oblate geometric surface is compatible with the deliberately simpler point-mass force model, but does not imply J2 is modeled.

Station visibility is instantaneous, requiring both the elevation mask and unobstructed straight-line geometry against the ellipsoid. Ground stations must have nonnegative ellipsoidal height and elevation masks between 0° and 90°. There is no atmospheric refraction, terrain, light-time correction, or link budget. Numerical surface-contact tolerance is not an atmospheric or occulting shell.

Station lighting uses a low-precision solar model (declination and equation-of-time class, roughly 0.01° near J2000) evaluated against the WGS84 geodetic normal. It reports a geometric terminator only: no atmospheric refraction, twilight bands, terrain shadowing, or satellite eclipse.

General geodetic conversion supports ordinary negative heights but rejects the ambiguous deep interior: ECEF radius must exceed `42841.312 m` (rounded), and forward height must exceed `−6335439.327 m`. Inverse longitude is normalized to `[−π, π)` and is defined as zero on the polar axis. LOS permits mathematical tangency and coincident exterior endpoints; a coincident station/target observation still rejects undefined angles. LOS roundoff tolerance is `32 × Number.EPSILON` in ellipsoid-scaled endpoint radius, scaled by endpoint distance for closest-point cancellation. Segments too large to numerically resolve Earth occultation are rejected. Very large finite timestamps also lose floating-point phase precision; accepting a finite input is not a precision guarantee.

