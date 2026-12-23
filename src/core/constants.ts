export const TAU = 2 * Math.PI;
export const DEG_TO_RAD = Math.PI / 180;
export const EARTH_MU_M3_S2 = 3.986004418e14;
export const EARTH_J2 = 1.08262668e-3;
export const WGS84_SEMI_MAJOR_AXIS_M = 6378137;
export const WGS84_FLATTENING = 1 / 298.257223563;
export const WGS84_SEMI_MINOR_AXIS_M = WGS84_SEMI_MAJOR_AXIS_M * (1 - WGS84_FLATTENING);
export const WGS84_ECCENTRICITY_SQUARED = WGS84_FLATTENING * (2 - WGS84_FLATTENING);
/**
 * Rate of Greenwich mean sidereal time (360.98564736629° per day), the Earth's rotation against the
 * mean equinox of date. The simplified ECI frame is mean of date (the Sun and Moon are given in it
 * and SGP4's TEME is read as it), so this, and not the inertial rate 7.292115e-5 rad/s, is its spin:
 * the two differ by the precession of the equinox, about 0.015° a year.
 */
export const EARTH_ROTATION_RAD_S = 360.98564736629 * DEG_TO_RAD / 86400;
export const ROTATION_REFERENCE_UNIX_S = 946728000;
export const ROTATION_REFERENCE_ANGLE_RAD = 280.46061837 * DEG_TO_RAD;
