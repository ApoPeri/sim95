// Regenerates examples/nei-spaceplane.json: a non-Earth imaging (NEI) pair for Analysis →
// Synthetic Imagery → NEI (src/core/imaging/nei.ts).
//
// A large high-resolution imager (1.1 m aperture, 13.3 m focal length, 8 µm pixels: about
// 12 cm per pixel at 196 km) flies about 190 km above a small winged spaceplane in a 400 km,
// 51.6° orbit, in a plane shifted slightly east so it looks down about 13° off the target's
// zenith. The orbits are phased so the imager passes over the spaceplane twenty minutes
// after the epoch, above the central Pacific at about 11:30 local time: sunlit vehicle,
// ocean behind it. Next Opportunity from the epoch lands on that pass.
//   node tools/generate/make-nei-spaceplane-scenario.ts
import { writeFileSync } from "node:fs";
import { DEG_TO_RAD, EARTH_MU_M3_S2, WGS84_SEMI_MAJOR_AXIS_M } from "../../src/core/constants.ts";
import { earthRotationAngle } from "../../src/core/frames/frames.ts";
import { findNeiOpportunity, neiGeometry, neiSceneFromMission } from "../../src/core/imaging/nei.ts";
import { parseMission, serializeMission } from "../../src/core/scenario/mission.ts";
import type { Mission, SatelliteAsset } from "../../src/core/types.ts";

const deg = DEG_TO_RAD;
const passUnixS = Date.parse("2026-12-05T21:30:00Z") / 1000;
const leadS = 20 * 60;
const epochUnixS = passUnixS - leadS;
const inclinationRad = 51.6 * deg;
const targetAltitudeM = 400e3;
const argumentOfLatitudeAtPass = 15 * deg;
// Node placed so the pass is near 150° W: longitude = RAAN − Earth angle + in-plane offset.
const inPlaneLongitude = Math.atan2(Math.cos(inclinationRad) * Math.sin(argumentOfLatitudeAtPass), Math.cos(argumentOfLatitudeAtPass));
const wrap = (angle: number) => ((angle % (2 * Math.PI)) + 2 * Math.PI) % (2 * Math.PI);
const targetRaan = wrap(earthRotationAngle(passUnixS) - 150 * deg - inPlaneLongitude);

function satellite(id: string, name: string, color: string, altitudeM: number, raanRad: number, role: string, notes: string): SatelliteAsset {
  const semiMajorAxisM = WGS84_SEMI_MAJOR_AXIS_M + altitudeM;
  const meanMotion = Math.sqrt(EARTH_MU_M3_S2 / semiMajorAxisM ** 3);
  return {
    id, name, color, groupId: null, propagator: "j2", sensors: [], role, notes,
    orbit: { semiMajorAxisM, eccentricity: 0.0001, inclinationRad, raanRad, argumentOfPeriapsisRad: 0, meanAnomalyRad: wrap(argumentOfLatitudeAtPass - meanMotion * leadS), epochUnixS },
  } as SatelliteAsset;
}

const build = (observerAltitudeM: number, raanOffsetRad: number): Mission => ({
  version: 1,
  name: "NEI: imaging a spaceplane from orbit",
  epochUnixS,
  groups: [],
  movers: [],
  satellites: [
    satellite("imager", "Imager-1", "#ffd24e", observerAltitudeM, wrap(targetRaan + raanOffsetRad), "NEI imager (high-resolution optical)",
      "High-resolution optical imager used for non-Earth imaging: 1.1 m aperture, 13.3 m focal length, 8 µm pixels (0.6 µrad IFOV, about 12 cm per pixel at 196 km)."),
    satellite("spaceplane", "Spaceplane", "#e8e8e8", targetAltitudeM, targetRaan, "NEI target: spaceplane",
      "A small uncrewed winged orbital vehicle, about 8.9 m long with a 4.5 m span, flying bay-up with its doors open and one 2.8 m square solar array deployed on a boom. The NEI window draws it from the procedural spaceplane model."),
  ],
  stations: [],
  study: {
    summary: "Non-Earth imaging: a high-resolution imaging satellite photographs a spaceplane from about 196 km. Open Analysis → Synthetic Imagery, choose NEI, press Next Opportunity, then Render.",
    objective: "Show what a commercial-class optical imager resolves of a small spacecraft, and how range, lighting and background change the picture.",
    questions: [
      "What does the imager resolve of the vehicle at closest approach (about 12 cm per pixel)?",
      "How do the Sun angle and the ocean or cloud behind the target change the image over the pass?",
      "How much do diffraction, jitter, background smear and compression soften the product?",
    ],
    assumptions: ["J2 propagation.", "The spaceplane flies nose along its velocity, bay toward zenith; its array tracks the Sun about the boom.", "The spaceplane is a generic procedural model, not a model of any particular vehicle."],
    limitations: ["Single-scattering atmosphere behind the target, no light reflected between the vehicle's own surfaces, no sensor smear of the target itself."],
    tags: ["imaging", "NEI", "optical", "RPO", "example"],
    durationS: 86400,
  },
} as unknown as Mission);

// Tune the imager's altitude so closest approach is close to 196 km with a 45 km cross-track offset.
const raanOffsetRad = 0.42 * deg;
let observerAltitudeM = targetAltitudeM + 190e3;
let mission = build(observerAltitudeM, raanOffsetRad);
for (let iteration = 0; iteration < 4; iteration += 1) {
  const opportunity = findNeiOpportunity(mission, "imager", "spaceplane", epochUnixS, { stepS: 5 });
  if (!opportunity) throw new Error("no opportunity found");
  observerAltitudeM += 196e3 - opportunity.rangeM;
  mission = build(observerAltitudeM, raanOffsetRad);
}
const opportunity = findNeiOpportunity(mission, "imager", "spaceplane", epochUnixS, { stepS: 5 })!;
const geometry = neiGeometry(neiSceneFromMission(mission, "imager", "spaceplane", opportunity.timeUnixS));
console.log(`closest approach ${new Date(opportunity.timeUnixS * 1000).toISOString()} at ${(opportunity.rangeM / 1000).toFixed(1)} km, ` +
  `GSD ${(geometry.gsdM * 100).toFixed(1)} cm, view ${(geometry.viewZenithAtTargetRad / deg).toFixed(1)}° off zenith, Sun ${(geometry.sunElevationAtTargetRad / deg).toFixed(1)}° up, ` +
  `phase ${(geometry.phaseAngleRad / deg).toFixed(1)}°, background ${geometry.background}`);

const text = serializeMission(parseMission(JSON.stringify(mission)));
writeFileSync(new URL("../../examples/nei-spaceplane.json", import.meta.url), text);
console.log("wrote examples/nei-spaceplane.json");
