// Regenerates examples/synthetic-imagery.json: the satellites and targets for Analysis →
// Synthetic Imagery (src/core/imaging/).
//
// A thermal infrared satellite passes in the early afternoon and again at night.
//
// A 10:30 sun-synchronous optical imager, a dawn–dusk X-band SAR transmitter, and two
// passive receiver smallsats flying with it: one trailing in the same orbit (a small
// along-track bistatic angle) and one in a plane shifted east (a wider, cross-track bistatic
// angle). A hilltop receiver 8 km from the canal target listens to the same echoes from
// the ground, the "hitchhiker" geometry. Targets are a point on the Suez Canal (canal scene)
// and Port Said (port scene).
//   node tools/generate/make-synthetic-imagery-scenario.ts
import { writeFileSync } from "node:fs";
import { DEG_TO_RAD, WGS84_SEMI_MAJOR_AXIS_M } from "../../src/core/constants.ts";
import { sunDirectionEci } from "../../src/core/environment/sun.ts";
import { parseMission, serializeMission } from "../../src/core/scenario/mission.ts";
import type { Mission, SatelliteAsset, Sensor } from "../../src/core/types.ts";

const deg = DEG_TO_RAD;
const epochUnixS = Date.parse("2026-12-05T00:00:00Z") / 1000;
const altitudeM = 520e3;
const semiMajorAxisM = WGS84_SEMI_MAJOR_AXIS_M + altitudeM;
// Sun-synchronous inclination at 520 km.
const inclinationRad = 97.45 * deg;
const sun = sunDirectionEci(epochUnixS);
const sunRightAscension = Math.atan2(sun[1], sun[0]);
/** RAAN for a local time of ascending node, in hours. */
const raanForLtan = (hours: number) => ((sunRightAscension + (hours - 12) * 15 * deg) % (2 * Math.PI) + 2 * Math.PI) % (2 * Math.PI);

function satellite(id: string, name: string, color: string, raanRad: number, meanAnomalyRad: number, role: string, notes: string, sensors: readonly Sensor[] = []): SatelliteAsset {
  return {
    id, name, color, groupId: null, propagator: "j2", sensors, role, notes,
    orbit: { semiMajorAxisM, eccentricity: 0.0001, inclinationRad, raanRad, argumentOfPeriapsisRad: 0, meanAnomalyRad, epochUnixS },
  };
}

const sarRaan = raanForLtan(18);
const mission: Mission = {
  version: 1,
  name: "Synthetic imagery: optical, infrared and multistatic SAR",
  epochUnixS,
  groups: [],
  movers: [],
  satellites: [
    satellite("optical-1", "Optical-1", "#ffd24e", raanForLtan(10.5), 0, "Optical imager",
      "520 km sun-synchronous, 10:30 descending node. Its pictures use the imagery window's own camera: 1.1 m aperture, 13.3 m focal length, 8 µm detectors (0.31 m GSD at nadir)."),
    satellite("sar-tx", "SAR-Tx", "#ff6a4e", sarRaan, 0, "SAR transmitter",
      "520 km dawn–dusk sun-synchronous (always lit, as SAR prefers for power). X-band, 150 MHz, 500 W average, 3.2 m² antenna."),
    satellite("sar-rx-a", "SAR-Rx A", "#4ec9ff", sarRaan, -0.5 * deg, "Passive SAR receiver",
      "Trails SAR-Tx by 0.5° (about 60 km) in the same orbit: a small along-track bistatic angle, nearly monostatic images."),
    satellite("sar-rx-b", "SAR-Rx B", "#8aff7a", (sarRaan + 1.6 * deg) % (2 * Math.PI), -0.25 * deg, "Passive SAR receiver",
      "Orbit plane 1.6° east of SAR-Tx: a cross-track baseline of about 180 km, so a wider bistatic angle and different layover."),
    satellite("ir-1", "IR-1", "#ff9ad5", raanForLtan(13.5), 0, "Thermal infrared imager",
      "520 km sun-synchronous, passing about 13:30 and 01:30 local time. A longwave camera (8–12 µm, 5 m pixels) and a sharper midwave one (3.7–4.8 µm, 3.5 m).", [
        { id: "ir-1-lwir", name: "Longwave IR", geometry: { shape: "cone", halfAngleRad: 0.5 * deg }, pointing: { mode: "nadir" }, payload: { type: "lwir", apertureDiameterM: 0.7, focalLengthM: 2, pixelPitchM: 20e-6, netdK: 0.05 } },
        { id: "ir-1-mwir", name: "Midwave IR", geometry: { shape: "cone", halfAngleRad: 0.35 * deg }, pointing: { mode: "nadir" }, payload: { type: "mwir", apertureDiameterM: 0.5, focalLengthM: 2, pixelPitchM: 14e-6, netdK: 0.03 } },
      ]),
  ],
  stations: [
    {
      id: "suez-canal", name: "Suez Canal (Ismailia)", role: "Imaging target: canal scene",
      position: { latitudeRad: 30.58 * deg, longitudeRad: 32.33 * deg, heightM: 10, minimumElevationRad: 35 * deg },
    },
    {
      id: "port-said", name: "Port Said", role: "Imaging target: port scene",
      position: { latitudeRad: 31.26 * deg, longitudeRad: 32.31 * deg, heightM: 5, minimumElevationRad: 35 * deg },
    },
    {
      id: "hilltop-rx", name: "Hilltop receiver", role: "Ground SAR receiver (hitchhiker)",
      notes: "A passive receiver on a 400 m hill 8 km west of the canal target, looking down on it from about 3° above its horizon. Tick it as a receiver to form a space–ground bistatic image.",
      position: { latitudeRad: 30.58 * deg, longitudeRad: 32.2465 * deg, heightM: 400, minimumElevationRad: 0 },
    },
  ],
  study: {
    summary: "Satellites and ground targets for synthetic imagery. Open Analysis → Synthetic Imagery, pick a target and a satellite, use Next Pass, and render optical, infrared or SAR images at the clock time.",
    objective: "Show how lighting changes an optical image and how receiver geometry changes a multistatic SAR image of the same scene.",
    questions: [
      "How do shadow length, haze and noise change from noon to dusk for the optical imager?",
      "What is warm by day and cool by night, and the other way round, in the infrared?",
      "How do resolution, layover and NESZ differ between the monostatic, along-track and cross-track receivers?",
      "What does combining the receivers incoherently or coherently do to speckle and resolution?",
    ],
    assumptions: ["J2 propagation.", "Procedural scenes (src/core/imaging/scene.ts) stand in for the ground; they are not maps of the real sites."],
    limitations: ["Image-domain SAR simulation (no raw phase history), single-scattering atmosphere, no antenna patterns or ambiguities."],
    tags: ["imaging", "infrared", "SAR", "multistatic", "optical", "lighting", "example"],
    durationS: 86400,
  },
} as Mission;

const text = serializeMission(parseMission(JSON.stringify(mission)));
writeFileSync(new URL("../../examples/synthetic-imagery.json", import.meta.url), text);
console.log("wrote examples/synthetic-imagery.json");
