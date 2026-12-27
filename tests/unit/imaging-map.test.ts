import assert from "node:assert/strict";
import test from "node:test";
import { directionFromElevationAzimuth } from "../../src/core/imaging/geometry.ts";
import { groundAnchor } from "../../src/core/imaging/ground-tile.ts";
import { decodeVectorTile, groundElevation, groundFeatures, tilePosition, tilesAround, type GroundMap } from "../../src/core/imaging/ground-map.ts";
import { opticalToRgba, renderOptical } from "../../src/core/imaging/optical.ts";
import { generateMapScene, MATERIAL } from "../../src/core/imaging/scene.ts";
import { encodeVectorTile } from "./vector-tile-fixture.ts";

const DEG = Math.PI / 180;
const center = { latitudeRad: 51.5 * DEG, longitudeRad: -0.12 * DEG, heightM: 0 };
const at = tilePosition(center.latitudeRad, center.longitudeRad, 14), tile = { z: 14, x: Math.floor(at.x), y: Math.floor(at.y) };
const metresPerUnit = 40_075_017 * Math.cos(center.latitudeRad) / 2 ** 14 / 4096;
/** Local east, north metres to tile units. */
const unit = (e: number, n: number): [number, number] => [Math.round((at.x - tile.x) * 4096 + e / metresPerUnit), Math.round((at.y - tile.y) * 4096 - n / metresPerUnit)];
/** Clockwise on the tile (y down): an outer ring; reversed, a hole. */
const box = (e: number, n: number, half: number): [number, number][] => [unit(e - half, n + half), unit(e + half, n + half), unit(e + half, n - half), unit(e - half, n - half)];
const level = (part: Pick<GroundMap, "areas" | "buildings" | "lines">): GroundMap => ({ center, ...part, elevation: null, regionRgb: null });

test("vector tiles decode to the features that went in, and damaged ones are refused", () => {
  const bytes = encodeVectorTile([
    { layer: "building", type: 3, tags: { render_height: 300, name: "tower" }, paths: [[[0, 0], [2048, 0], [2048, 4096]]] },
    { layer: "place", type: 2, tags: {}, paths: [[[1, 1], [2, 2]]] },
  ]);
  const features = decodeVectorTile(bytes, new Set(["building"]));
  assert.equal(features.length, 1);
  assert.deepEqual({ ...features[0]!.tags }, { render_height: 300, name: "tower" });
  assert.deepEqual([...features[0]!.paths[0]!], [0, 0, 0.5, 0, 0.5, 1, 0, 0], "the ring is closed");
  assert.throws(() => decodeVectorTile(bytes.slice(0, bytes.length - 20), new Set(["building"])), /cut short|malformed/);
  assert.equal(decodeVectorTile(new Uint8Array(0), new Set(["building"])).length, 0);
});

test("tiles about a point cover the square, wrap at the antimeridian and stop near the poles", () => {
  assert.ok(tilesAround(center, 800, 14).some(item => item.x === tile.x && item.y === tile.y));
  const fiji = tilesAround({ latitudeRad: -17 * DEG, longitudeRad: Math.PI }, 800, 14);
  assert.deepEqual([...new Set(fiji.map(item => item.x))].sort((a, b) => a - b), [0, 2 ** 14 - 1]);
  assert.ok(tilesAround({ latitudeRad: 80 * DEG, longitudeRad: 0 }, 20_000, 14).length <= 16);
  assert.throws(() => tilesAround({ latitudeRad: 88 * DEG, longitudeRad: 0 }, 800, 14), /85/);
});

test("map features land where they are, at their own height", () => {
  const features = groundFeatures(encodeVectorTile([
    // Two buildings in one feature, the first with a courtyard.
    { layer: "building", type: 3, tags: { render_height: 40 }, paths: [box(100, 50, 30), box(100, 50, 10).reverse(), box(-100, 50, 15)] },
    { layer: "water", type: 3, tags: { class: "river" }, paths: [box(0, -150, 40)] },
    { layer: "landcover", type: 3, tags: { class: "wood" }, paths: [box(-120, -120, 40)] },
    { layer: "transportation", type: 2, tags: { class: "primary" }, paths: [[unit(-190, 0), unit(190, 0)]] },
    { layer: "transportation", type: 2, tags: { class: "primary", brunnel: "tunnel" }, paths: [[unit(0, 190), unit(0, 100)]] },
  ]), tile, center, 400);
  assert.equal(features.buildings.length, 2);
  assert.equal(features.buildings[0]!.rings.length, 2);
  assert.equal(features.lines.length, 1, "tunnels are left out");
  const scene = generateMapScene(level(features), { sizeM: 400, cells: 200, seed: 3 });
  const cell = (e: number, n: number) => Math.floor((n + 200) / 2) * 200 + Math.floor((e + 200) / 2);
  assert.ok(Math.abs(scene.surfaceM[cell(80, 50)]! - 40) < 4, "roof height");
  assert.ok(scene.surfaceM[cell(100, 50)]! < 20, "the courtyard is open");
  assert.ok(Math.abs(scene.surfaceM[cell(-100, 50)]! - 40) < 5, "the second building stands apart");
  assert.equal(scene.material[cell(0, -150)], MATERIAL.water);
  assert.equal(scene.material[cell(0, 2)], MATERIAL.asphalt);
  let wood = 0;
  for (let e = -150; e < -90; e += 2) for (let n = -150; n < -90; n += 2) if (scene.material[cell(e, n)] === MATERIAL.forest) wood += 1;
  assert.ok(wood > 300, `trees in the wood: ${wood} of 900 cells`);
  for (let index = 0; index < scene.surfaceM.length; index += 1) assert.ok(scene.surfaceM[index]! >= scene.terrainM[index]! - 1e-3 && Number.isFinite(scene.surfaceM[index]!));
  assert.deepEqual(generateMapScene(level(features), { sizeM: 400, cells: 200, seed: 3 }).albedo, scene.albedo, "same map, same seed, same scene");
});

test("elevation tiles decode, interpolate across tile edges and shape the ground", () => {
  // 100 m at the west of the world rising 0.5 m per pixel to the east.
  const span = tilesAround(center, 3000, 14), tiles = span.map(item => {
    const rgba = new Uint8Array(256 * 256 * 4);
    for (let y = 0; y < 256; y += 1) for (let x = 0; x < 256; x += 1) {
      const value = 32768 + 100 + 0.5 * ((item.x - span[0]!.x) * 256 + x);
      rgba.set([Math.floor(value / 256), Math.floor(value) % 256, (value % 1) * 256, 255], (y * 256 + x) * 4);
    }
    return { tile: item, rgba, side: 256 };
  });
  const elevation = groundElevation(tiles, center, 2000)!;
  const { heightsM, side, spanM } = elevation, slope = 0.5 / (metresPerUnit * 16);
  for (let col = 1; col < side; col += 1) assert.ok(Math.abs((heightsM[col]! - heightsM[col - 1]!) / (spanM / (side - 1)) - slope) < slope * 0.05);
  const scene = generateMapScene({ ...level({ areas: [], buildings: [], lines: [] }), elevation }, { sizeM: 2000, cells: 200 });
  assert.ok(Math.abs(scene.terrainM[100 * 200 + 199]! - scene.terrainM[100 * 200]! - slope * 1990) < 1);
  assert.ok(Math.abs(scene.terrainM[100 * 200 + 100]!) < 1, "heights count from the scene's centre");
  assert.equal(groundElevation([], center, 800), null);
});

test("a clip's ground holds still as the view moves over it, and its traffic drives", () => {
  const lines = (shiftE: number) => groundFeatures(encodeVectorTile([
    { layer: "landcover", type: 3, tags: { class: "wood" }, paths: [box(-60, 90, 60)] },
    { layer: "building", type: 3, tags: { render_height: 20 }, paths: [box(60, -90, 20)] },
    { layer: "transportation", type: 2, tags: { class: "primary" }, paths: [[unit(-300, 0), unit(300, 0)]] },
  ]), tile, { ...center, longitudeRad: center.longitudeRad + shiftE / (6_378_137 * 1.00206 * Math.cos(center.latitudeRad)) }, 400);
  const options = { sizeM: 400, cells: 200, seed: 3 };
  const still = generateMapScene(level(lines(0)), options), moved = generateMapScene(level(lines(40)), { ...options, anchorM: [40, 0] });
  // 40 m is 20 cells: the same ground lies 20 columns further west.
  let same = 0, all = 0;
  for (let iy = 10; iy < 190; iy += 1) for (let ix = 30; ix < 190; ix += 1) {
    all += 1;
    if (Math.abs(still.albedo[(iy * 200 + ix) * 3 + 1]! - moved.albedo[(iy * 200 + ix - 20) * 3 + 1]!) < 0.01) same += 1;
  }
  assert.ok(same / all > 0.97, `${(100 * same / all).toFixed(1)} % of the ground is the same`);
  const later = generateMapScene(level(lines(0)), { ...options, timeS: 1 });
  assert.notDeepEqual([...later.surfaceM], [...still.surfaceM], "vehicles have moved");
  assert.deepEqual([...generateMapScene(level(lines(0)), { ...options, timeS: 1 }).albedo], [...later.albedo], "the same time gives the same scene");
});

test("what is made up about the ground belongs to the place: it stays there when the picture is centred elsewhere, and differs from place to place", () => {
  const east = (shiftM: number) => ({ ...center, longitudeRad: center.longitudeRad + shiftM / (6_378_137 * 1.00206 * Math.cos(center.latitudeRad)) });
  const at = (shiftM: number) => generateMapScene({ center: east(shiftM), areas: [], buildings: [], lines: [], elevation: null, regionRgb: [0.11, 0.24, 0.12] }, { sizeM: 400, cells: 200, seed: 3, groundM: groundAnchor(east(shiftM)) });
  // A quarter of a degree on is the same spot of the next region that patterns are laid out in.
  const here = at(0), beside = at(40), far = at(5_000), region = generateMapScene({ center: { ...center, longitudeRad: center.longitudeRad + 0.25 * Math.PI / 180 }, areas: [], buildings: [], lines: [], elevation: null, regionRgb: [0.11, 0.24, 0.12] }, { sizeM: 400, cells: 200, seed: 3, groundM: groundAnchor({ ...center, longitudeRad: center.longitudeRad + 0.25 * Math.PI / 180 }) });
  const share = (other: typeof here, columns: number) => {
    let same = 0, all = 0;
    for (let iy = 10; iy < 190; iy += 1) for (let ix = 30; ix < 190; ix += 1) { all += 1; if (here.material[iy * 200 + ix] === other.material[iy * 200 + ix - columns]) same += 1; }
    return same / all;
  };
  assert.ok(new Set(here.material).size > 1, "grass and trees");
  assert.ok(share(beside, 20) > 0.97, `${(100 * share(beside, 20)).toFixed(1)} % holds still`);
  assert.ok(share(far, 0) < 0.8, `${(100 * share(far, 0)).toFixed(1)} % is alike 5 km away`);
  assert.ok(share(region, 0) < 0.8, `${(100 * share(region, 0)).toFixed(1)} % is alike a region on`);
});

test("water cut at a tile's edge lies at one level, whatever the terrain under each piece", () => {
  const side = 41, spanM = 440, heightsM = Float32Array.from({ length: side * side }, (_, k) => (k % side) / side * 12);
  const ring = (e0: number, e1: number) => new Float32Array([e0, -150, e1, -150, e1, 150, e0, 150, e0, -150]);
  const area = (e0: number, e1: number) => ({ layer: "water", kind: "ocean", rings: [ring(e0, e1)] }) as GroundMap["areas"][number];
  const scene = generateMapScene({ center, areas: [area(-150, 0), area(0, 150)], buildings: [], lines: [], elevation: { heightsM, side, spanM }, regionRgb: null }, { sizeM: 400, cells: 200, seed: 3 });
  const levels = new Set<number>();
  for (let index = 0; index < scene.material.length; index += 1) if (scene.material[index] === MATERIAL.water) levels.add(scene.surfaceM[index]!);
  assert.equal(levels.size, 1);
});

test("a river at the sea's level has the colour of the sea it meets, and one high up its own", () => {
  const side = 41, ring = (e0: number, e1: number) => new Float32Array([e0, -150, e1, -150, e1, 150, e0, 150, e0, -150]);
  const step = (heightM: number) => {
    const area = (kind: string, e0: number, e1: number) => ({ layer: "water", kind, rings: [ring(e0, e1)] }) as GroundMap["areas"][number], cells = 200;
    const scene = generateMapScene({ center, areas: [area("ocean", -150, 0), area("river", 0, 150)], buildings: [], lines: [], elevation: { heightsM: new Float32Array(side * side).fill(heightM), side, spanM: 440 }, regionRgb: null }, { sizeM: 400, cells, seed: 3 });
    // The hue, which the murk leaves alone: blue to red either side of the mouth.
    const hue = (ix: number) => { const at = (100 * cells + ix) * 3; return scene.albedo[at + 2]! / scene.albedo[at]!; };
    return hue(95) / hue(105);
  };
  assert.ok(Math.abs(step(0) - 1) < 0.02, `${step(0)}`);
  assert.ok(step(300) > 1.3, `${step(300)}`);
});

test("open grass is as bright as grass wherever it grows, greener in greener country and in a wetter season", () => {
  const grass = (regionRgb: [number, number, number] | null, greenness?: number) => {
    const scene = generateMapScene({ center, areas: [], buildings: [], lines: [], elevation: null, regionRgb }, { sizeM: 400, cells: 120, seed: 3, ...(greenness === undefined ? {} : { greenness }) });
    const sum = [0, 0, 0];
    let count = 0;
    for (let index = 0; index < scene.material.length; index += 1) if (scene.material[index] === MATERIAL.grass) { count += 1; for (let band = 0; band < 3; band += 1) sum[band]! += scene.albedo[index * 3 + band]!; }
    assert.ok(count > 0.4 * scene.material.length, "mostly grass");
    return sum.map(value => value / count) as [number, number, number];
  };
  // Day-map colours from dark taiga to pale steppe, and an unknown place.
  for (const region of [[0.28, 0.48, 0.35], [0.37, 0.5, 0.37], [0.41, 0.58, 0.43], [0.51, 0.57, 0.4], [0.59, 0.6, 0.48], [0.36, 0.51, 0.51], null] as ([number, number, number] | null)[]) {
    const [red, green, blue] = grass(region);
    assert.ok(green > 0.055 && green < 0.16, `green ${green} for ${region}`);
    assert.ok(green / red > 0.8 && green / red < 1.45 && green / blue > 1.4 && green / blue < 2.4, `${red} ${green} ${blue} for ${region}`);
  }
  const hue = ([red, green]: [number, number, number]) => green / red;
  assert.ok(hue(grass([0.41, 0.58, 0.43])) > hue(grass([0.59, 0.6, 0.48])));
  assert.ok(hue(grass([0.51, 0.57, 0.4], 0)) < 0.9 && hue(grass([0.59, 0.6, 0.48], 2)) > hue(grass([0.59, 0.6, 0.48])));
});

test("blank land the colour of crops is mostly open, and blank land as green as forest has more scrub", () => {
  const trees = (regionRgb: [number, number, number], scrub?: number) => {
    const { material } = generateMapScene({ center, areas: [], buildings: [], lines: [], elevation: null, regionRgb }, { sizeM: 1600, cells: 400, seed: 3, ...(scrub === undefined ? {} : { scrub }) });
    return material.reduce((sum, value) => sum + (value === MATERIAL.forest ? 1 : 0), 0) / material.length;
  };
  const crops: [number, number, number] = [0.45, 0.5, 0.35], forest: [number, number, number] = [0.2, 0.36, 0.26];
  assert.ok(trees(crops) > 0.005 && trees(crops) < 0.09, `${trees(crops)}`);
  assert.ok(trees(forest) > 3 * trees(crops) && trees(forest) < 0.45, `${trees(forest)}`);
  assert.equal(trees(forest, 0), 0);
  assert.ok(trees(crops, 1) > 2 * trees(crops));
});

test("grass keeps its colour in a photo with nothing dark in it: it is not taken for haze", () => {
  const ring = (e: number, n: number) => new Float32Array([-e, -n, e, -n, e, n, -e, n, -e, -n]);
  const areas = [{ layer: "aeroway", kind: "aerodrome", rings: [ring(500, 500)] }, { layer: "aeroway", kind: "apron", rings: [ring(300, 25)] }] as unknown as GroundMap["areas"];
  const scene = generateMapScene({ center, areas, buildings: [], lines: [], elevation: null, regionRgb: [0.3, 0.42, 0.3] }, { sizeM: 400, cells: 200, seed: 3 });
  const image = renderOptical(scene, { sensorLocalM: [0, 0, 6e5], illumination: { sunLocal: directionFromElevationAzimuth(Math.PI / 4, 2.4) }, sensor: { ifovRad: 3e-6 }, maxPixels: 128 });
  assert.ok(image.mostHaze.every(level => level > 0 && level < 2 ** image.bits / 4), `${image.mostHaze}`);
  // The top fifth is grass alone, in the scene and in the picture.
  const mean = (values: ArrayLike<number>, stride: number, count: number, of = (value: number) => value) => [0, 1, 2].map(band => { let sum = 0; for (let index = 0; index < count; index += 1) sum += of(values[index * stride + band]!); return sum / count; }) as [number, number, number];
  const truth = mean(scene.albedo, 3, 200 * 40), linear = (value: number) => ((value / 255 + 0.055) / 1.055) ** 2.4;
  const off = (picture: Parameters<typeof opticalToRgba>[0]) => { const [red, green, blue] = mean(opticalToRgba(picture), 4, image.width * Math.floor(image.height / 5), linear); return Math.hypot(Math.log(red / green / (truth[0] / truth[1])), Math.log(blue / green / (truth[2] / truth[1]))); };
  assert.ok(off(image) < 0.25, `${off(image)}`);
  const { mostHaze: _known, ...unknown } = image;
  assert.ok(off(unknown) > 2 * off(image), `${off(unknown)} with the haze unknown, ${off(image)} known`);
});

test("nothing tall grows on an airfield, and what is mapped there still shows", () => {
  const ring = (half: number) => new Float32Array([-half, -half, half, -half, half, half, -half, half, -half, -half]);
  const made = (areas: GroundMap["areas"]) => generateMapScene({ center, areas, buildings: [], lines: [], elevation: null, regionRgb: [0.2, 0.36, 0.26] }, { sizeM: 800, cells: 200, seed: 3 }).material;
  const count = (material: ArrayLike<number>, kind: number) => Array.from(material).filter(value => value === kind).length;
  const field = { layer: "aeroway", kind: "aerodrome", rings: [ring(500)] } as GroundMap["areas"][number], apron = { layer: "aeroway", kind: "apron", rings: [ring(100)] } as GroundMap["areas"][number];
  assert.ok(count(made([]), MATERIAL.forest) > 1000);
  assert.equal(count(made([field]), MATERIAL.forest), 0);
  assert.equal(count(made([apron, field]), MATERIAL.concrete), count(made([apron]), MATERIAL.concrete));
});

test("pale desert is sand, and only what is bluish on the day map is ice", () => {
  const mean = (regionRgb: [number, number, number]) => {
    const { albedo } = generateMapScene({ center, areas: [], buildings: [], lines: [], elevation: null, regionRgb }, { sizeM: 400, cells: 120, seed: 3 });
    return [0, 1, 2].map(band => albedo.reduce((sum, value, k) => k % 3 === band ? sum + value : sum, 0) / (albedo.length / 3)) as [number, number, number];
  };
  // Abu Dhabi, Qatar and Dubai; then Greenland, Antarctica and Vatnajokull.
  for (const region of [[0.85, 0.87, 0.81], [0.84, 0.84, 0.78], [0.8, 0.8, 0.72]] as [number, number, number][]) { const [red, , blue] = mean(region); assert.ok(blue < 0.8 * red && red > 0.3 && red < 0.48, `${red} ${blue}`); }
  for (const region of [[0.84, 0.89, 0.94], [0.94, 0.95, 0.96], [0.86, 0.87, 0.9]] as [number, number, number][]) { const [red, , blue] = mean(region); assert.ok(blue > red && red > 0.6, `${red} ${blue}`); }
});

test("yards line up with their buildings, lanes and fences, wherever the scene is centred", () => {
  const turned = (deg: number, half: number, wide: number) => ([[-half, wide], [half, wide], [half, -wide], [-half, -wide], [-half, wide]] as const).map(([x, y]) => unit(x * Math.cos(deg * DEG) - y * Math.sin(deg * DEG), x * Math.sin(deg * DEG) + y * Math.cos(deg * DEG)));
  const along = (deg: number, shiftE = 0) => groundFeatures(encodeVectorTile([
    { layer: "landuse", type: 3, tags: { class: "industrial" }, paths: [box(0, 0, 60)] }, { layer: "building", type: 3, tags: { render_height: 9 }, paths: [turned(deg, 150, 40)] },
  ]), tile, { ...center, longitudeRad: center.longitudeRad + shiftE / 4e6 }, 900).areas[0]!.alongRad! / DEG;
  // Clockwise, and square is as good as along.
  for (const deg of [0, 20, -35]) assert.ok(Math.abs(along(deg) + deg) < 6, `${deg}: ${along(deg)}`);
  assert.ok(Math.abs(along(110) + 20) < 6);
  assert.equal(along(20, 150), along(20));
});

test("busy industrial land has goods and vehicles in its yards, empty industrial land and mines have none, and runways are smooth", () => {
  const made = (buildings: number, yards?: number, roadKm = 0) => {
    // Small buildings in a far corner of the tile, out of the scene: they only say how busy the place is.
    const features = groundFeatures(encodeVectorTile([
      { layer: "landuse", type: 3, tags: { class: "industrial" }, paths: [box(0, 0, 190)] },
      { layer: "aeroway", type: 3, tags: { class: "runway" }, paths: [box(170, 170, 15)] },
      { layer: "building", type: 3, tags: { render_height: 6 }, paths: Array.from({ length: buildings }, (_, k) => box(-1000 + 12 * (k % 40), 800 + 12 * Math.floor(k / 40), 4)) },
      { layer: "transportation", type: 2, tags: { class: "service" }, paths: Array.from({ length: roadKm }, (_, k) => [unit(-500, -600 - 2 * k), unit(500, -600 - 2 * k)]) },
    ]), tile, center, 400);
    return generateMapScene(level(features), { sizeM: 400, cells: 400, seed: 3, ...(yards === undefined ? {} : { yards }) });
  };
  const metal = (scene: ReturnType<typeof made>) => scene.material.reduce((sum, value) => sum + (value === MATERIAL.metal ? 1 : 0), 0) / scene.material.length;
  const busy = made(400), km2 = (metresPerUnit * 4096 / 1000) ** 2;
  assert.ok(400 / km2 > 120 / 2 && metal(busy) > 0.1, `metal over ${(100 * metal(busy)).toFixed(1)}% of a busy place`);
  assert.ok(metal(made(Math.floor(29 * km2))) < 0.01, "too few buildings for a yard");
  assert.ok(metal(made(0, undefined, Math.ceil(7 * km2))) > 0.1, "a port: hardly a building, and service roads everywhere");
  assert.ok(metal(made(0, undefined, Math.floor(2.9 * km2))) < 0.01, "a mine and its few roads");
  assert.equal(metal(made(400, 0)), 0, "switched off");
  assert.ok(metal(made(400, 1)) > metal(busy));
  assert.equal(busy.material[Math.floor(370 * 400 + 370)], MATERIAL.runway);
  for (let index = 0; index < busy.surfaceM.length; index += 1) if (busy.material[index] === MATERIAL.metal) assert.ok(busy.surfaceM[index]! - busy.terrainM[index]! < 5.3, "stacks of at most two");
});

test("natural ground takes the broad colours of a satellite photo and keeps its own detail; roads and a season asked for do not", () => {
  const side = 45, spanM = 440, rgb = new Float32Array(side * side * 3), brown = [0.2, 0.13, 0.09], green = [0.03, 0.07, 0.035], cells = 200;
  for (let k = 0; k < side * side; k += 1) rgb.set(k % side < side / 2 ? brown : green, k * 3);
  const lines = [{ layer: "transportation", kind: "primary", path: new Float32Array([-200, 0, 200, 0]) }] as unknown as GroundMap["lines"];
  const scene = (photo: boolean, options: { tint?: number; greenness?: number } = {}) => generateMapScene({ center, areas: [], buildings: [], lines, elevation: null, regionRgb: null, ...(photo ? { photo: { rgb, side, spanM } } : {}) }, { sizeM: 400, cells, seed: 3, scrub: 0, ...options });
  const mean = ({ albedo, material }: ReturnType<typeof scene>, from: number, to: number, kind: number) => [0, 1, 2].map(band => { let sum = 0, count = 0; for (let k = 0; k < material.length; k += 1) if (material[k] === kind && k % cells >= from && k % cells < to) { sum += albedo[k * 3 + band]!; count += 1; } return sum / count; });
  const full = scene(true, { tint: 1 }), plain = scene(false);
  for (const [want, from, to] of [[brown, 10, 80], [green, 120, 190]] as const) mean(full, from, to, MATERIAL.grass).forEach((value, band) => assert.ok(Math.abs(value / want[band]! - 1) < 0.15, `${value} for ${want[band]}`));
  // Next cells differ as much as they did.
  const rough = ({ albedo, material }: ReturnType<typeof scene>) => { let sum = 0, count = 0; for (let k = 1; k < material.length; k += 1) if (k % cells > 10 && k % cells < 80 && material[k] === MATERIAL.grass && material[k - 1] === MATERIAL.grass) { sum += Math.abs(Math.log(albedo[k * 3 + 1]! / albedo[k * 3 - 2]!)); count += 1; } return sum / count; };
  assert.ok(rough(full) > 0.8 * rough(plain), `${rough(full)} of ${rough(plain)}`);
  assert.deepEqual(mean(full, 0, cells, MATERIAL.asphalt), mean(plain, 0, cells, MATERIAL.asphalt));
  assert.deepEqual(scene(true, { tint: 0 }).albedo, plain.albedo);
  assert.deepEqual(scene(true, { greenness: 0 }).albedo, scene(false, { greenness: 0 }).albedo);
});
