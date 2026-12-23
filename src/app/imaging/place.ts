import type { GeodeticPosition } from "../../core/types.ts";

const DEG_TO_RAD = Math.PI / 180;

/** "48.8584, 2.2945" (also with N/S/E/W) as a position at sea level. */
export function parsePlace(value: string): GeodeticPosition {
  const match = /^\s*([+-]?\d+(?:\.\d+)?)\s*°?\s*([NS])?\s*[,;\s]\s*([+-]?\d+(?:\.\d+)?)\s*°?\s*([EW])?\s*$/i.exec(value);
  if (!match) throw new Error("Type the place as latitude, longitude in degrees, like 48.8584, 2.2945.");
  const latitude = Number(match[1]) * (/s/i.test(match[2] ?? "") ? -1 : 1), longitude = Number(match[3]) * (/w/i.test(match[4] ?? "") ? -1 : 1);
  if (Math.abs(latitude) > 90 || Math.abs(longitude) > 180) throw new Error("Latitude runs from -90 to 90 and longitude from -180 to 180.");
  return { latitudeRad: latitude * DEG_TO_RAD, longitudeRad: longitude * DEG_TO_RAD, heightM: 0 };
}
