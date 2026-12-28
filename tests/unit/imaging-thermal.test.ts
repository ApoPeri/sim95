import assert from "node:assert/strict";
import { test } from "node:test";
import { MATERIAL, MATERIAL_PROPERTIES, generateScene, type MaterialName, type SyntheticScene } from "../../src/core/imaging/scene.ts";
import { DEFAULT_THERMAL_SENSORS, atSolarHour, bandRadiance, brightnessTemperature, exposeThermal, renderThermal, renderThermalRows, solarHour, stepResponse, thermalColour, thermalHeight, thermalPart, thermalRange, type ThermalRenderOptions, thermalToRgba } from "../../src/core/imaging/thermal.ts";
import { HEAT_EVENT_KINDS, heatEventPowerW, placeHeatEvents } from "../../src/core/imaging/heat-events.ts";
import { enlargedNote, thermalAt, type ThermalShot } from "../../src/app/imaging/shot.ts";
import { parseMission, serializeMission } from "../../src/core/scenario/mission.ts";
import { readFileSync } from "node:fs";

const DEG = Math.PI / 180, KELVIN = 273.15, center = { latitudeRad: 33.4 * DEG, longitudeRad: -112 * DEG, heightM: 0 }, july = Date.parse("2026-07-10T12:00:00Z") / 1000;
const from = [0, 1000, 5e5] as const;

/** Level ground of one material, with a square block in the middle if it has a height. */
function flat(name: MaterialName, blockM = 0, rgb: readonly number[] = MATERIAL_PROPERTIES[name].reflectanceRgb): SyntheticScene {
  const cells = 64, count = cells * cells, surfaceM = new Float32Array(count), material = new Uint8Array(count).fill(MATERIAL[name]);
  if (blockM > 0) for (let y = 24; y < 40; y += 1) for (let x = 24; x < 40; x += 1) surfaceM[y * cells + x] = blockM;
  return { kind: "rural", seed: 1, center, sizeM: 128, cells, cellM: 2, terrainM: new Float32Array(count), surfaceM, material, albedo: Float32Array.from({ length: count * 3 }, (_, k) => rgb[k % 3]!), lights: new Float32Array(count * 3), objects: [], maxSurfaceM: blockM, meanTerrainM: 0 };
}
const temperatureAt = (scene: SyntheticScene, hour: number, x = 5, y = 5, extra: Partial<ThermalRenderOptions> = {}): number =>
  renderThermalRows(scene, { sensorLocalM: [...from], timeUnixS: atSolarHour(center, july, hour), ...extra }, y, y + 1).data[x * 3 + 1]! - KELVIN;

test("band radiance follows Planck's law and turns back into a temperature", () => {
  // Published in-band radiance of a 300 K black body: about 38.6 W/m²/sr in 8–12 µm.
  assert.ok(Math.abs(bandRadiance("lwir", 300) - 38.6) < 0.5, String(bandRadiance("lwir", 300)));
  assert.ok(bandRadiance("mwir", 600) / bandRadiance("mwir", 300) > 200);
  for (const band of ["lwir", "mwir"] as const) for (const kelvin of [200, 288.3, 300, 420, 900]) assert.ok(Math.abs(brightnessTemperature(band, bandRadiance(band, kelvin)) - kelvin) < 0.02, `${band} ${kelvin}`);
});

test("a surface's step response starts at nothing, grows and ends whole", () => {
  for (const material of [{ inertia: 1250 }, { inertia: null, skin: 20_000 }]) {
    let last = 0;
    for (const seconds of [0, 60, 600, 3600, 86400, 1e9]) { const now = stepResponse(material, 20, seconds); assert.ok(now >= last - 1e-6 && now <= 1); last = now; }
    assert.ok(Math.abs(stepResponse(material, 20, 0)) < 1e-6 && last > 0.99);
  }
});

test("ground heats by day and cools by night, thin and dry things most, water hardly", () => {
  const swing = (name: MaterialName) => temperatureAt(flat(name), 14) - temperatureAt(flat(name), 5);
  const asphalt = temperatureAt(flat("asphalt"), 14), night = (name: MaterialName) => temperatureAt(flat(name), 4);
  assert.ok(asphalt > 50 && asphalt < 72, `asphalt ${asphalt}`);
  assert.ok(temperatureAt(flat("sand"), 14) > temperatureAt(flat("grass"), 14) + 10);
  assert.ok(swing("asphalt") > swing("grass") && swing("grass") > swing("forest") * 0.9);
  assert.ok(Math.abs(swing("water")) < 1);
  // What holds much heat is the warmest at night; a thin sheet falls below the air's temperature.
  assert.ok(night("concrete") > night("sand") + 1 && night("sand") > night("metal"));
  const { conditions } = renderThermalRows(flat("metal"), { sensorLocalM: [...from], timeUnixS: atSolarHour(center, july, 4) }, 0, 1);
  assert.ok(night("metal") < conditions.airK - KELVIN);
});

test("a shadow is cool, and stays so for a while after it has moved on", () => {
  const scene = flat("asphalt", 20), open = flat("asphalt"), hour = 10;
  // The Sun is east: the shadow falls west, at x just under 24 of 64.
  const shaded = temperatureAt(scene, hour, 21, 32), clear = temperatureAt(open, hour, 21, 32);
  assert.ok(clear - shaded > 5, `${clear} ${shaded}`);
  const later = temperatureAt(scene, 13, 21, 32), sunny = temperatureAt(open, 13, 21, 32);
  assert.ok(sunny - later > 1, `${sunny} ${later}`);
  assert.ok(Math.abs(temperatureAt(scene, hour, 21, 32, { shadows: false }) - temperatureAt(open, hour, 21, 32)) < 3);
});

test("snow does not go above freezing", () => assert.ok(temperatureAt(flat("rock", 0, [0.8, 0.83, 0.86]), 14) <= 0.001));

test("cloud hides the ground and reads as cold as the air up there", () => {
  const scene = flat("asphalt"), options = { sensorLocalM: [...from] as [number, number, number], timeUnixS: atSolarHour(center, july, 14) };
  const clear = renderThermal(scene, options), cloudy = renderThermal(scene, { ...options, weather: { cloudCover: 1, cloudHeightM: 3000 } });
  assert.equal(clear.radiometry.cloudFraction, 0);
  assert.ok(cloudy.radiometry.cloudFraction > 0.9);
  assert.ok(cloudy.radiometry.meanK < clear.radiometry.meanK - 20);
});

test("noise is the camera's NETD, and hot scenes saturate", () => {
  const scene = flat("water"), options: ThermalRenderOptions = { sensorLocalM: [...from], timeUnixS: atSolarHour(center, july, 2), noiseSeed: 7 };
  const spread = (netdK: number) => {
    const clean = renderThermal(scene, { ...options, sensor: { netdK: 0 } }).brightnessK, noisy = renderThermal(scene, { ...options, sensor: { netdK } }).brightnessK;
    return Math.sqrt(noisy.reduce((sum, value, k) => sum + (value - clean[k]!) ** 2, 0) / noisy.length);
  };
  assert.ok(Math.abs(spread(0.5) / 0.5 - 1) < 0.25, String(spread(0.5)));
  const full = renderThermal(flat("asphalt"), { ...options, timeUnixS: atSolarHour(center, july, 14), sensor: { saturationK: 300 } });
  assert.equal(full.radiometry.saturatedFraction, 1);
});

test("a ship under way shows its funnel, more so in the midwave, and heat sources can be turned off", () => {
  const scene = generateScene({ kind: "canal", center: { latitudeRad: 30.6 * DEG, longitudeRad: 32.3 * DEG, heightM: 0 }, sizeM: 600, cells: 400, seed: 3 });
  assert.ok(scene.heat!.some(({ kind }) => kind === "funnel"));
  const hottest = (band: "lwir" | "mwir", heatSources: number) => renderThermal(scene, { sensorLocalM: [...from], timeUnixS: atSolarHour(scene.center, july, 1), sensor: { band, ifovRad: 3e-6, apertureDiameterM: 2, netdK: 0 }, ground: { heatSources } }).radiometry.maxK;
  assert.ok(hottest("mwir", 1) > hottest("lwir", 1) + 5 && hottest("lwir", 1) > hottest("lwir", 0) + 5);
});

test("a picture made in bands is the same as the whole", () => {
  const scene = generateScene({ kind: "port", center, sizeM: 400, cells: 200, seed: 5 }), options: ThermalRenderOptions = { sensorLocalM: [2e5, 1e5, 5e5], timeUnixS: atSolarHour(center, july, 15), sensor: { ifovRad: 4e-6 } };
  const high = thermalHeight(scene, options), cut = Math.floor(high / 3), parts = [thermalPart(scene, options, 0, cut), thermalPart(scene, options, cut, high)], data = new Float32Array(parts[0]!.data.length + parts[1]!.data.length);
  data.set(parts[0]!.data); data.set(parts[1]!.data, parts[0]!.data.length);
  assert.deepEqual(exposeThermal(scene, options, { data, conditions: parts[0]!.conditions }).brightnessK, renderThermal(scene, options).brightnessK);
});

test("solar hours come out as asked, within half a day", () => {
  for (const hour of [0, 5, 14, 23.5]) { const time = atSolarHour(center, july, hour); assert.ok(Math.abs(time - july) <= 43200 && Math.abs(solarHour(center, time) - hour) < 1e-6); }
});

test("white hot, black hot and the scale's ends", () => {
  assert.deepEqual(thermalColour("white", 1), [255, 255, 255]);
  assert.deepEqual(thermalColour("black", 1), [0, 0, 0]);
  const image = { brightnessK: Float32Array.of(280, 290, 300, 310), width: 2, height: 2 };
  assert.deepEqual([...thermalToRgba(image, "white", { minK: 280, maxK: 310 })].filter((_, k) => k % 4 === 0), [0, 85, 170, 255]);
  // An even scene is not stretched until its noise fills the scale.
  const { minK, maxK } = thermalRange({ brightnessK: new Float32Array(100).fill(290) });
  assert.ok(maxK - minK >= 4);
});

test("bad settings are refused", () => {
  const options: ThermalRenderOptions = { sensorLocalM: [...from], timeUnixS: july };
  for (const bad of [{ sensor: { netdK: -1 } }, { sensor: { band: "swir" as "lwir" } }, { weather: { humidity: 2 } }, { ground: { inertia: 0 } }, { sensorLocalM: [5e5, 0, 100] as [number, number, number] }]) assert.throws(() => renderThermal(flat("soil"), { ...options, ...bad }), RangeError);
});

test("a sensor's type is kept in its scenario, and checked", () => {
  const text = readFileSync(new URL("../../examples/synthetic-imagery.json", import.meta.url), "utf8"), mission = parseMission(text);
  const payloads = parseMission(serializeMission(mission)).satellites.flatMap(({ sensors }) => sensors.map(({ payload }) => payload));
  assert.deepEqual(payloads.map(payload => payload?.type), ["lwir", "mwir"]);
  assert.equal(payloads[0]!.netdK, 0.05);
  assert.throws(() => parseMission(text.replace('"lwir"', '"xray"')), /payload\.type/);
});

const events = placeHeatEvents("all", 128);
const looking = (scene: SyntheticScene, extra: Partial<ThermalRenderOptions> = {}) => renderThermal(scene, { sensorLocalM: [...from], timeUnixS: atSolarHour(center, july, 2), ...extra });

test("heat events span five orders of magnitude, weakest first", () => {
  const watts = HEAT_EVENT_KINDS.map(kind => heatEventPowerW({ kind }));
  assert.deepEqual(watts, [...watts].sort((a, b) => a - b));
  assert.ok(watts.at(-1)! / watts[0]! > 1e5);
  assert.ok(Math.abs(heatEventPowerW({ kind: "car", size: 10 }) / heatEventPowerW({ kind: "car" }) - 10) < 1e-9);
  assert.equal(new Set(events.map(({ eastM, northM }) => `${eastM},${northM}`)).size, HEAT_EVENT_KINDS.length);
});

test("a fire is found where it is, in either kind of picture, and what it radiates does not hang on the grid", () => {
  const scene = flat("grass"), event = { kind: "car", eastM: 30, northM: -20 } as const, sensor = { ifovRad: 4e-6, netdK: 0 };
  const map = looking(scene, { events: [event], sensor }), side = map.width, [seen] = map.events;
  let brightest = 0;
  map.brightnessK.forEach((kelvin, k) => { if (kelvin > map.brightnessK[brightest]!) brightest = k; });
  assert.ok(Math.abs(brightest % side + 0.5 - seen!.x) <= 1 && Math.abs(Math.floor(brightest / side) + 0.5 - seen!.y) <= 1 && seen!.detected);
  const slanted = looking(scene, { events: [event], sensor, sensorLocalM: [4e5, 2e5, 4e5], frame: { widthM: 90, heightM: 60 } }), [there] = slanted.events;
  brightest = 0;
  slanted.brightnessK.forEach((kelvin, k) => { if (kelvin > slanted.brightnessK[brightest]!) brightest = k; });
  assert.ok(Math.abs(brightest % slanted.width + 0.5 - there!.x) <= 1 && Math.abs(Math.floor(brightest / slanted.width) + 0.5 - there!.y) <= 1, JSON.stringify(there));
  const extra = (eastM: number) => { const options = { sensorLocalM: [...from] as [number, number, number], timeUnixS: atSolarHour(center, july, 2) }, bare = renderThermalRows(scene, options).data, lit = renderThermalRows(scene, { ...options, events: [{ kind: "car", eastM, northM: 0 }] }).data; let sum = 0; for (let k = 0; k < bare.length; k += 3) sum += lit[k]! - bare[k]!; return sum; };
  assert.ok(Math.abs(extra(0) / extra(0.7) - 1) < 0.01);
});

test("weak events are lost to a poor sensor, by day and to distance, and all of them to cloud", () => {
  const scene = { ...flat("grass"), sizeM: 3200, cellM: 50 }, all = placeHeatEvents("all", 3000), count = (extra: Partial<ThermalRenderOptions>) => looking(scene, { events: all, ...extra }).events.filter(({ detected }) => detected).length;
  assert.equal(count({ sensor: { band: "mwir" } }), 7);
  const small = count({ sensor: { ifovRad: 7e-5, apertureDiameterM: 0.1, netdK: 0.1 } });
  assert.ok(small >= 3 && small < 7, String(small));
  assert.equal(count({ weather: { cloudCover: 1 } }), 0);
  // With nothing burning there is nothing to find.
  assert.equal(looking(scene, { events: all.map(event => ({ ...event, size: 1e-6 })) }).events.filter(({ detected }) => detected).length, 0);
  assert.throws(() => looking(scene, { events: [{ kind: "sun" as "car", eastM: 0, northM: 0 }] }), RangeError);
});

test("an event stays on the ground as a video's scene moves", () => {
  const scene = flat("grass"), event = { kind: "car", eastM: 20, northM: 0 } as const, still = looking(scene, { events: [event] }).events[0]!, moved = looking({ ...scene, anchorM: [20, 0] }, { events: [event] }).events[0]!;
  assert.ok(Math.abs((still.x - moved.x) * looking(scene).pixelM - 20) < 1e-6);
});

test("trees do not hide an event, but a building does", () => {
  const behind = (name: MaterialName, built: boolean) => {
    const scene = flat("grass", 15), material = scene.material.slice();
    for (let k = 0; k < material.length; k += 1) if (scene.surfaceM[k]! > 0) material[k] = MATERIAL[name];
    // Seen from the east at 45 degrees; the event stands just west of a block 32 m across.
    return looking({ ...scene, material, ...(built ? { built: Uint32Array.from(scene.surfaceM, height => height > 0 ? 1 : 0), objects: [{ kind: "house", eastM: 0, northM: 0, lengthM: 32, widthM: 32, heightM: 15, headingRad: 0 }] as unknown as SyntheticScene["objects"] } : {}) }, { sensorLocalM: [5e5, 0, 5e5], events: [{ kind: "car", eastM: -20, northM: 0 }] }).events[0]!;
  };
  assert.ok(behind("forest", false).detected);
  assert.ok(!behind("roof", true).detected);
});

test("none of an event's power is lost, however coarse or slanted the look", () => {
  const scene = { ...flat("grass"), sizeM: 1280, cellM: 20 };
  for (const ifovRad of [4e-6, 2e-5, 7e-5]) {
    const base: ThermalRenderOptions = { sensorLocalM: [4e5, 2e5, 4e5], timeUnixS: atSolarHour(center, july, 2), sensor: { ifovRad }, frame: { widthM: 900, heightM: 600 } }, bare = renderThermalRows(scene, base).data, added: number[] = [];
    for (let k = 0; k < 12; k += 1) { const lit = renderThermalRows(scene, { ...base, events: [{ kind: "car", eastM: k * 7.3 - 40, northM: k * 11.9 - 60 }] }).data; let sum = 0; for (let i = 0; i < bare.length; i += 3) sum += lit[i]! - bare[i]!; added.push(sum); }
    assert.ok(Math.max(...added) / Math.min(...added) < 1.05, `${ifovRad}: ${added.map(value => value.toFixed(1)).join(" ")}`);
  }
});

test("detail coarsens in step with slant range for the camera as set, and holds beyond 1000 km only for an enlarged one", () => {
  const scene = { ...flat("grass"), sizeM: 3200, cellM: 50 }, sensor = DEFAULT_THERMAL_SENSORS.lwir;
  const seen = (rangeM: number, fit: boolean) => {
    const shot: ThermalShot = { settings: { sensor }, hour: undefined, palette: "white", range: null, fit, northUp: false, event: null, eventSize: 1 };
    return renderThermal(scene, thermalAt(shot, { sensorLocalM: [0, 0, rangeM] }, { position: center } as Parameters<typeof thermalAt>[2], july, 3000)).geometry;
  };
  const low = seen(5e5, false);
  for (const times of [2, 4, 16, 71.572]) {
    const high = seen(5e5 * times, false);
    assert.ok(Math.abs(high.gsdM / low.gsdM / times - 1) < 1e-6 && Math.abs(high.diffractionM / low.diffractionM / times - 1) < 1e-6);
  }
  // An enlarged camera is always said to be one.
  const shot = { settings: { sensor } } as unknown as ThermalShot;
  assert.equal(enlargedNote(shot, { sensor }), "");
  assert.match(enlargedNote(shot, { sensor: { ...sensor, ifovRad: sensor.ifovRad / 8, apertureDiameterM: sensor.apertureDiameterM * 8 } }), /×8.*1\.25 µrad, 5\.6 m mirror/);
  assert.ok(Math.abs(seen(8e6, true).gsdM / seen(1e6, true).gsdM - 1) < 1e-6);
});
