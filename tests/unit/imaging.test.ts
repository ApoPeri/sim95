import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { WGS84_SEMI_MAJOR_AXIS_M } from "../../src/core/constants.ts";
import { directionFromElevationAzimuth, elevationAzimuth, type PlatformTrack, rayBlocked, shadowTracer, surfaceNormals, wallFacets } from "../../src/core/imaging/geometry.ts";
import { airMass, lightingRegime, renderOptical, opticalToRgba } from "../../src/core/imaging/optical.ts";
import { NEI_MATERIALS } from "../../src/core/imaging/mesh.ts";
import { NEI_BLACK_POINT, NEI_SEA, NEI_SELF_FILL } from "../../src/core/imaging/nei.ts";
import { bistaticSigma0, SAR_CORNERS, SAR_SHADOWS, SAR_WALLS, sarFromShares, sarShare, simulateSar, SPEED_OF_LIGHT_M_S, type SarCollectionOptions, type SarSurfaces } from "../../src/core/imaging/sar.ts";
import { generateScene, MATERIAL, MATERIAL_PROPERTIES, SCENE_KINDS, seededRandom, type SyntheticScene, SCRUB, TINT, YARDS } from "../../src/core/imaging/scene.ts";
import type { Vector3 } from "../../src/core/types.ts";

const DEG = Math.PI / 180;
// At latitude 0, longitude 0 local east, north, up are ECEF y, z, x.
const center = { latitudeRad: 0, longitudeRad: 0, heightM: 0 };
const toEcef = (local: Vector3): Vector3 => [WGS84_SEMI_MAJOR_AXIS_M + local[2], local[0], local[1]];

function linearTrack(id: string, startLocal: Vector3, velocityLocal: Vector3, t0 = 0): PlatformTrack {
  return {
    id, name: id, kind: "satellite",
    positionEcefM: t => toEcef([startLocal[0] + velocityLocal[0] * (t - t0), startLocal[1] + velocityLocal[1] * (t - t0), startLocal[2] + velocityLocal[2] * (t - t0)]),
  };
}

/** A flat scene of one material, for calibration. */
function flatScene(material: keyof typeof MATERIAL, cells = 96, sizeM = 240): SyntheticScene {
  const n = cells * cells;
  return {
    kind: "rural", seed: 1, center, sizeM, cells, cellM: sizeM / cells,
    terrainM: new Float32Array(n), surfaceM: new Float32Array(n), material: new Uint8Array(n).fill(MATERIAL[material]),
    albedo: new Float32Array(n * 3).fill(0.3), lights: new Float32Array(n * 3), objects: [], maxSurfaceM: 0, meanTerrainM: 0,
  };
}

test("scenes are deterministic, bounded and keep objects on the ground", () => {
  for (const kind of SCENE_KINDS) {
    const a = generateScene({ kind, center, sizeM: 400, cells: 128, seed: 5 });
    const b = generateScene({ kind, center, sizeM: 400, cells: 128, seed: 5 });
    assert.deepEqual(a.surfaceM, b.surfaceM, kind);
    assert.deepEqual(a.albedo, b.albedo, kind);
    for (let index = 0; index < a.surfaceM.length; index += 1) assert.ok(a.surfaceM[index]! >= a.terrainM[index]! - 1e-6, `${kind} DSM below DTM`);
    for (const value of a.albedo) assert.ok(value >= 0 && value < 1);
  }
  const canal = generateScene({ kind: "canal", center, sizeM: 800, cells: 256, seed: 2 });
  assert.ok(canal.objects.some(object => object.kind === "ship"));
  assert.throws(() => generateScene({ kind: "canal", center, cells: 4 }), /cells/);
});

test("air mass and lighting regimes", () => {
  assert.ok(Math.abs(airMass(Math.PI / 2) - 1) < 1e-3);
  assert.ok(Math.abs(airMass(30 * DEG) - 2) < 0.01);
  assert.ok(airMass(0) > 35 && airMass(0) < 40);
  assert.equal(lightingRegime(40 * DEG), "day");
  assert.equal(lightingRegime(5 * DEG), "low sun");
  assert.equal(lightingRegime(-3 * DEG), "civil twilight");
  assert.equal(lightingRegime(-9 * DEG), "nautical twilight");
  assert.equal(lightingRegime(-30 * DEG), "night");
});

test("optical: GSD, shadows, and day/twilight/night brightness", () => {
  const scene = generateScene({ kind: "urban", center, sizeM: 400, cells: 160, seed: 4 });
  const sensorLocalM = directionFromElevationAzimuth(80 * DEG, 200 * DEG).map(value => value * 500e3) as unknown as Vector3;
  const render = (elevationDeg: number, extra: Parameters<typeof renderOptical>[1]["shadows"] = true) => renderOptical(scene, {
    sensorLocalM, illumination: { sunLocal: directionFromElevationAzimuth(elevationDeg * DEG, 120 * DEG), moonLocal: null }, shadows: extra, sensor: { ifovRad: 4e-6 },
  });
  const mean = (image: ReturnType<typeof render>) => image.radiance.reduce((sum, value) => sum + value, 0) / image.radiance.length;
  const noon = render(60), low = render(10), dusk = render(-4), night = render(-30);
  assert.ok(Math.abs(noon.geometry.gsdM - 500e3 * 4e-6 / Math.sqrt(Math.sin(80 * DEG))) < 1e-6);
  assert.ok(mean(noon) > mean(low) && mean(low) > mean(dusk) && mean(dusk) > mean(night));
  assert.ok(mean(night) < mean(noon) * 1e-3);
  assert.equal(night.lighting, "night");
  // Long low-sun shadows darken the scene beyond the cosine loss alone.
  assert.ok(mean(render(10, false)) > mean(low) * 1.1);
  assert.ok(low.geometry.shadowLengthPer10mM > 50);
  const rgba = opticalToRgba(noon, "linear");
  assert.equal(rgba.length, noon.width * noon.height * 4);
  assert.throws(() => renderOptical(scene, { sensorLocalM: [500e3, 0, 1e3], illumination: { sunLocal: [0, 0, 1] } }), /elevation/);
});

const monostaticCase = (): SarCollectionOptions => {
  // 500 km up, 400 km west, flying north at 7 km/s: incidence atan(400/500).
  const tx = linearTrack("tx", [-400e3, 0, 500e3], [0, 7000, 0]);
  return { timeUnixS: 0, transmitter: tx, transmitterSystem: { bandwidthHz: 150e6, centerFrequencyHz: 9.65e9 }, receivers: [{ track: tx }], crossRangeResolutionM: 1, thermalNoise: false };
};

test("SAR monostatic resolution and layover match the closed forms", () => {
  const scene = flatScene("grass", 64, 160);
  const image = simulateSar(scene, monostaticCase());
  const pair = image.pairs[0]!;
  const incidence = Math.atan2(400, 500);
  assert.ok(pair.monostatic);
  assert.ok(Math.abs(pair.transmitterIncidenceRad - incidence) < 1e-6);
  assert.ok(Math.abs(pair.rangeResolutionM - SPEED_OF_LIGHT_M_S / (2 * 150e6 * Math.sin(incidence))) < 1e-6);
  assert.ok(Math.abs(pair.dopplerResolutionM - 1) < 1e-6);
  assert.ok(Math.abs(pair.gradientAngleRad - Math.PI / 2) < 1e-3);
  // Monostatic layover: cot(θ) per metre, toward the radar (west).
  assert.ok(Math.abs(pair.layoverPerMetre[0] + 1 / Math.tan(incidence)) < 1e-3);
  assert.ok(Math.abs(pair.layoverPerMetre[1]) < 1e-3);
  // Aperture time is λ / (2 ω ρ) with ω = v / R.
  const lambda = SPEED_OF_LIGHT_M_S / 9.65e9;
  assert.ok(Math.abs(pair.apertureTimeS - lambda / (2 * 7000 / Math.hypot(400e3, 500e3) * 1)) < 1e-3);
});

test("SAR image is calibrated in sigma-nought", () => {
  const scene = flatScene("grass", 96, 240);
  const options = monostaticCase();
  const image = simulateSar(scene, { ...options, seed: 9 });
  const uT = directionFromElevationAzimuth(Math.atan2(500, 400), 270 * DEG);
  const expected = bistaticSigma0(MATERIAL.grass, [0, 0, 1], uT, uT);
  // Average the central part, away from the edges where the response is cut off.
  let sum = 0, count = 0;
  for (let row = image.height / 4; row < image.height * 3 / 4; row += 1) {
    for (let col = image.width / 4; col < image.width * 3 / 4; col += 1) { sum += image.sigma0[row * image.width + col]!; count += 1; }
  }
  const measured = sum / count;
  assert.ok(Math.abs(10 * Math.log10(measured / expected)) < 1, `measured ${measured}, expected ${expected}`);
});

test("SAR surfaces: brightness, walls and corners can be set, and what is left out keeps its default", () => {
  const mean = (scene: SyntheticScene, surfaces?: SarSurfaces) => {
    const { sigma0 } = simulateSar(scene, { ...monostaticCase(), seed: 9, ...(surfaces ? { surfaces } : {}) });
    return 10 * Math.log10(sigma0.reduce((sum, value) => sum + value, 0) / sigma0.length);
  };
  const grass = flatScene("grass", 64, 160), table = 10 * Math.log10(MATERIAL_PROPERTIES.grass.radar.gamma);
  assert.ok(Math.abs(mean(grass, { gammaDb: { grass: table } }) - mean(grass)) < 1e-6);
  assert.ok(Math.abs(mean(grass, { gammaDb: { grass: table + 6 } }) - mean(grass) - 6) < 0.01);
  assert.equal(mean(grass, { gammaDb: { water: 0 } }), mean(grass), "other materials stay as they are");
  const block = flatScene("grass", 64, 160);
  for (let iy = 24; iy < 40; iy += 1) for (let ix = 24; ix < 40; ix += 1) { block.surfaceM[iy * 64 + ix] = 20; block.material[iy * 64 + ix] = MATERIAL.concrete; }
  assert.equal(mean(block, { walls: SAR_WALLS, corners: SAR_CORNERS }), mean(block));
  assert.ok(mean(block, { walls: 100 }) > mean(block) + 0.5 && mean(block, { corners: 0.5 }) > mean(block) + 0.5);
  const tall = { ...block, maxSurfaceM: 20 };
  assert.ok(mean(tall, { shadows: 1 }) > mean(tall, { shadows: 0 }));
  assert.throws(() => mean(grass, { corners: 2 }), /corners/);
  assert.throws(() => mean(grass, { shadows: -1 }), /shadows/);
  assert.throws(() => mean(grass, { gammaDb: { grass: Number.NaN } }), /grass/);
});

test("the imaging window starts with the tuned values", () => {
  const page = readFileSync(new URL("../../web/layout.html", import.meta.url), "utf8");
  const shown = (id: string) => { const tag = page.match(new RegExp(`<input[^>]*id="${id}"[^>]*>`))?.[0]; assert.ok(tag, id); return tag.match(/ value="([^"]*)"/)![1]!; };
  for (const name of ["water", "soil", "rock", "asphalt", "concrete"] as const) assert.ok(Math.abs(Number(shown(`img-sar-${name}`)) - 10 * Math.log10(MATERIAL_PROPERTIES[name].radar.gamma)) < 0.03, name);
  assert.equal(Number(shown("img-sar-water-patch")), MATERIAL_PROPERTIES.water.radarTexture.patchDb);
  assert.equal(Number(shown("img-sar-walls")), SAR_WALLS);
  assert.equal(Number(shown("img-sar-corners")) / 100, SAR_CORNERS);
  assert.equal(Number(shown("img-sar-shadows")) / 100, SAR_SHADOWS);
  assert.equal(Number(shown("img-yards")) / 100, YARDS);
  assert.equal(Number(shown("img-scrub")) / 100, SCRUB);
  assert.equal(Number(shown("img-greenness")), 100);
  assert.equal(Number(shown("img-snow")), 0);
  assert.equal(Number(shown("img-tint")) / 100, TINT);
  const rgb = (id: string) => shown(id).split(",").map(part => Math.round(Number(part) * 1000) / 1e5);
  for (const [id, name] of [["white", "whiteTile"], ["black", "blackTile"], ["wing", "wingTop"], ["radiator", "radiator"], ["liner", "bayLiner"], ["cell", "solarCell"], ["array-frame", "arrayFrame"]] as const) assert.deepEqual(rgb(`img-nei-${id}`), [...NEI_MATERIALS[name].albedo], name);
  assert.deepEqual(rgb("img-nei-sea"), [...NEI_SEA]);
  assert.equal(Number(shown("img-nei-fill")) / 100, NEI_SELF_FILL);
  assert.equal(Number(shown("img-nei-black-point")) / 100, NEI_BLACK_POINT);
});

test("SAR bistatic and multistatic geometry", () => {
  const scene = flatScene("soil", 64, 160);
  const tx = linearTrack("tx", [-400e3, 0, 500e3], [0, 7000, 0]);
  // A receiver on the other side of the scene: wide bistatic angle.
  const rx = linearTrack("rx", [300e3, 100e3, 500e3], [0, 7000, 0]);
  const image = simulateSar(scene, { timeUnixS: 0, transmitter: tx, transmitterSystem: { bandwidthHz: 100e6 }, receivers: [{ track: tx }, { track: rx }], thermalNoise: false, combine: "incoherent" });
  const [mono, bi] = image.pairs;
  const uT: Vector3 = [-400e3 / Math.hypot(400e3, 500e3), 0, 500e3 / Math.hypot(400e3, 500e3)];
  const rxRange = Math.hypot(300e3, 100e3, 500e3);
  const uR: Vector3 = [300e3 / rxRange, 100e3 / rxRange, 500e3 / rxRange];
  assert.ok(Math.abs(bi!.bistaticAngleRad - Math.acos(uT[0] * uR[0] + uT[1] * uR[1] + uT[2] * uR[2])) < 1e-6);
  // Bistatic range resolution: c / (B |û_T + û_R|_ground).
  assert.ok(Math.abs(bi!.rangeResolutionM - SPEED_OF_LIGHT_M_S / (100e6 * Math.hypot(uT[0] + uR[0], uT[1] + uR[1]))) < 1e-6);
  assert.ok(bi!.rangeResolutionM > mono!.rangeResolutionM);
  assert.equal(image.pairImages.length, 2);
  assert.equal(bi!.kSupport.length, 4);
  const coherent = simulateSar(scene, { timeUnixS: 0, transmitter: tx, receivers: [{ track: tx }, { track: rx }], thermalNoise: false, combine: "coherent" });
  assert.equal(coherent.combine, "coherent");
  const below = linearTrack("low", [900e3, 0, 1e3], [0, 0, 0]);
  assert.throws(() => simulateSar(scene, { timeUnixS: 0, transmitter: tx, receivers: [{ track: below }] }), /cannot see/);
});

test("SAR NESZ follows the radar equation", () => {
  const scene = flatScene("soil", 48, 120);
  const base = monostaticCase();
  const nesz = (system: SarCollectionOptions["transmitterSystem"]) => simulateSar(scene, { ...base, transmitterSystem: { ...base.transmitterSystem, ...system } }).pairs[0]!.neszDb;
  assert.ok(Math.abs(nesz({ averagePowerW: 1000 }) - nesz({ averagePowerW: 500 }) + 10 * Math.log10(2)) < 1e-6);
  const reference = nesz({});
  assert.ok(reference < -10 && reference > -35, `NESZ ${reference}`);
});

test("a radar image worked out in shares is the one worked out whole", () => {
  const scene = generateScene({ kind: "port", center: { latitudeRad: 0, longitudeRad: 0, heightM: 0 }, sizeM: 240, cells: 150, seed: 5 }), options = { ...monostaticCase(), seed: 3 };
  const whole = simulateSar(scene, options), parts = 7, shares = Array.from({ length: parts }, (_, part) => sarShare(scene, options, { part, parts })), image = sarFromShares(scene, options, shares);
  assert.equal(image.scatterers, whole.scatterers);
  const peak = whole.sigma0.reduce((most, value) => Math.max(most, value), 0);
  for (let index = 0; index < whole.sigma0.length; index += 1) assert.ok(Math.abs(image.sigma0[index]! - whole.sigma0[index]!) < 1e-5 * peak);
});

test("a radar image is the same whatever was imaged before it", () => {
  const scene = generateScene({ kind: "port", center: { latitudeRad: 0, longitudeRad: 0, heightM: 0 }, sizeM: 240, cells: 150, seed: 5 }), base = monostaticCase(), two = { ...base, receivers: [base.receivers[0]!, base.receivers[0]!] };
  const image = (options: SarCollectionOptions, seed: number) => simulateSar(scene, { ...options, seed }).sigma0, first = image(base, 3), pair = image(two, 3);
  // The noise is kept from one to the next: of another seed, then of the same with more and with fewer receivers.
  assert.notDeepEqual(image(base, 4), first);
  assert.deepEqual(image(base, 3), first);
  assert.deepEqual(image(two, 3), pair);
  assert.deepEqual(image(base, 3), first);
});

test("the quick shadow test answers as the plain one does, whatever the direction and the place", () => {
  const random = seededRandom(4);
  for (const kind of ["port", "rural"] as const) {
    const scene = generateScene({ kind, center: { latitudeRad: 0, longitudeRad: 0, heightM: 0 }, sizeM: 240, cells: 150, seed: 5 });
    for (let turn = 0; turn < 12; turn += 1) {
      const direction = directionFromElevationAzimuth((3 + 80 * random()) * DEG, 360 * random() * DEG), blocked = shadowTracer(scene, direction);
      for (let k = 0; k < 800; k += 1) {
        const e = (random() - 0.5) * 250, n = (random() - 0.5) * 250, z = random() * 1.1 * scene.maxSurfaceM;
        assert.equal(blocked(e, n, z, 0.4), rayBlocked(scene, e, n, z, direction, 0.4));
      }
    }
  }
});

test("a cliff of bare ground is a slope and not a wall, and a building is a wall", () => {
  const cliff = (material: keyof typeof MATERIAL, isGround: boolean) => {
    const scene = flatScene(material, 32, 64);
    for (let iy = 0; iy < 32; iy += 1) for (let ix = 16; ix < 32; ix += 1) { scene.surfaceM[iy * 32 + ix] = 12; if (isGround) scene.terrainM[iy * 32 + ix] = 12; }
    return scene;
  };
  const rock = cliff("rock", true), house = cliff("concrete", false), foot = (16 * 32 + 15) * 3;
  assert.equal(wallFacets(rock).length, 0);
  assert.ok(surfaceNormals(rock)[foot]! < -0.8, "the rock leans");
  assert.equal(wallFacets(house).length, 32);
  assert.equal(surfaceNormals(house)[foot + 2], 1, "the ground before a house is flat");
});

test("SAR shadows: a tall wall hides the ground behind it from the radar", () => {
  const scene = flatScene("grass", 96, 240);
  // A 40 m wall running north-south through the middle; the radar is to the west.
  const n = scene.cells;
  for (let iy = 0; iy < n; iy += 1) for (let ix = 48; ix < 51; ix += 1) { scene.surfaceM[iy * n + ix] = 40; scene.material[iy * n + ix] = MATERIAL.concrete; }
  const tall = { ...scene, maxSurfaceM: 40 };
  const image = simulateSar(tall, { ...monostaticCase(), seed: 3, surfaces: { shadows: 0 } }), usual = simulateSar(tall, { ...monostaticCase(), seed: 3 });
  const column = (eastM: number) => Math.floor((eastM + 120) / image.pixelM);
  const meanAt = (eastM: number, { sigma0 } = image) => {
    let sum = 0;
    for (let row = image.height / 4; row < image.height * 3 / 4; row += 1) sum += sigma0[row * image.width + column(eastM)]!;
    return sum / (image.height / 2);
  };
  // Behind the wall (east), out to 40 m × tan(θ) = 32 m, is radar shadow.
  assert.ok(meanAt(20) < meanAt(-80) / 20, `shadow ${meanAt(20)} vs open ${meanAt(-80)}`);
  const over = (from: number, image?: typeof usual) => [0, 3, 6, 9, 12].reduce((sum, step) => sum + meanAt(from + step, image), 0) / 5, share = (over(10, usual) - over(10)) / over(-90);
  assert.ok(share > SAR_SHADOWS / 2 && share < SAR_SHADOWS * 2, `a shadow gives ${share} of open ground`);
  assert.ok(elevationAzimuth([1, 0, 0]).azimuthRad > 0);
});

test("SAR refuses a geometry that cannot resolve the scene, instead of smearing it for minutes", () => {
  const tx = linearTrack("geo", [-1000e3, 0, 35_700e3], [0, 3, 0]);
  assert.throws(() => simulateSar(flatScene("grass", 64, 160), { ...monostaticCase(), transmitter: tx, receivers: [{ track: tx }] }), /too coarse/);
});

test("open sea at sunset is displayed dark and nearly grey, not as blue noise", () => {
  const image = renderOptical(flatScene("water", 200, 200), {
    sensorLocalM: [0, 0, 600e3], illumination: { sunLocal: directionFromElevationAzimuth(1 * DEG, 0), sunDistanceM: 1.496e11, moonLocal: [0, 0, -1], moonPhaseAngleRad: 0 },
  });
  const rgba = opticalToRgba(image), sum = [0, 0, 0];
  for (let k = 0; k < rgba.length; k += 1) if (k % 4 < 3) sum[k % 4]! += rgba[k]!;
  assert.ok(sum[2]! / sum[0]! < 2, `blue over red ${sum[2]! / sum[0]!}`);
  assert.ok(sum[1]! / (rgba.length / 4) < 110);
});

test("night: lamps stay on the streets, windows on the walls, and the picture stays mostly dark", () => {
  const scene = generateScene({ kind: "urban", center: { latitudeRad: 0.5, longitudeRad: 0.5, heightM: 0 }, sizeM: 400, cells: 256, seed: 1 });
  const windows = scene.windows!;
  let roofLight = 0, streetLight = 0;
  for (let index = 0; index < windows.length; index += 1) if (windows[index]! > 0) roofLight = Math.max(roofLight, scene.lights[index * 3 + 1]!); else streetLight = Math.max(streetLight, scene.lights[index * 3 + 1]!);
  assert.ok(streetLight > 0.004 && roofLight < streetLight / 4);
  const image = renderOptical(scene, { sensorLocalM: [230e3, -130e3, 520e3], illumination: { sunLocal: [0.6, 0.6, -0.53], moonLocal: null }, sensor: { exposure: "auto", maxExposureGain: 5000 } });
  const rgba = opticalToRgba(image), greens = Array.from({ length: rgba.length / 4 }, (_, k) => rgba[k * 4 + 1]!).sort((a, b) => a - b);
  assert.ok(greens[Math.floor(greens.length * 0.99)]! > 150, "lamps are bright");
  assert.ok(greens[Math.floor(greens.length * 0.25)]! < 90, "unlit ground is dark");
  assert.ok(image.radiometry.saturatedFraction < 0.02);
});
