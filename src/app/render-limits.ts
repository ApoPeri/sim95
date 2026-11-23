// Viewer limits shared with the shell. Kept out of viewer.ts so importing them does not
// pull the lazily loaded 3D viewer chunk into the shell.

// Sensor wireframes are the biggest per-frame cost. Above this many satellites the
// Sensors toggle is switched off once when the mission grows past it; the user can
// switch it back on and the viewer then draws every sensor.
export const SENSOR_DISPLAY_LIMIT = 100;
