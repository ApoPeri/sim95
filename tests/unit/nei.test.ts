import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { WGS84_SEMI_MAJOR_AXIS_M } from "../../src/core/constants.ts";
import {
  buildBvh, intersectBvh, meshBounds, meshToObj, NEI_MATERIALS, parseObj, spaceplaneMesh, validateMesh, vehicleShapeMesh,
} from "../../src/core/imaging/mesh.ts";
import {
  findNeiOpportunity, inEarthShadow, jpegRoundTrip, NEI_BLACK_POINT, NEI_SEA, NEI_SELF_FILL, neiGeometry, neiSceneFromMission, neiToRgba, renderNei, targetBodyAxes,
  WORLDVIEW_CLASS_SENSOR, type NeiScene,
} from "../../src/core/imaging/nei.ts";
import { parseMission } from "../../src/core/scenario/mission.ts";
import type { Vector3 } from "../../src/core/types.ts";

const DEG = Math.PI / 180;
const R = WGS84_SEMI_MAJOR_AXIS_M;
const AU = 1.496e11;

/** Target at 400 km over the equator moving east (+y), observer straight above it; Sun overhead. */
function overhead(observerAboveM = 196e3, sun: Vector3 = [AU, 0, 0]): NeiScene {
  const target: Vector3 = [R + 400e3, 0, 0];
  return {
    timeUnixS: 1.8e9,
    targetEciM: target, targetVelocityEciMps: [0, 7670, 0],
    observerEciM: [target[0] + observerAboveM, 0, 0], observerVelocityEciMps: [0, 7560, 0],
    sunEciM: sun,
  };
}

test("NEI geometry: range, GSD, viewing angles and background", () => {
  const g = neiGeometry(overhead());
  assert.ok(Math.abs(g.rangeM - 196e3) < 1e-6);
  // WorldView-class: 8 µm / 13.3 m = 0.6 µrad, so about 12 cm at 196 km.
  assert.ok(Math.abs(g.ifovRad - 8e-6 / 13.3) < 1e-15);
  assert.ok(Math.abs(g.gsdM - 0.1179) < 0.001, `GSD ${g.gsdM}`);
  assert.ok(g.viewZenithAtTargetRad < 1e-9);
  assert.ok(Math.abs(g.lookDepressionRad - 90 * DEG) < 1e-9);
  assert.ok(Math.abs(g.sunElevationAtTargetRad - 90 * DEG) < 1e-3);
  assert.ok(g.phaseAngleRad < 1e-3);
  assert.equal(g.background, "earth");
  assert.equal(g.sunlit, true);
  assert.equal(g.lineOfSightClear, true);
  assert.ok(Math.abs(g.relativeSpeedMps - 110) < 1e-6);
  // GSD scales with range and with the IFOV.
  assert.ok(Math.abs(neiGeometry(overhead(392e3)).gsdM - 2 * g.gsdM) < 1e-9);
  assert.ok(Math.abs(neiGeometry(overhead(), { focalLengthM: 26.6 }).gsdM - g.gsdM / 2) < 1e-9);

  // Observer below the target looking up and out: black space; skimming the atmosphere: the limb.
  const up = { ...overhead(), observerEciM: [R + 300e3, 0, 0] as Vector3 };
  assert.equal(neiGeometry(up).background, "space");
  const horizontal = { ...overhead(), observerEciM: [R + 400e3, -300e3, 0] as Vector3, targetEciM: [R + 400e3, 300e3, 0] as Vector3 };
  // The line from (-300 km) to (+300 km) at 400 km altitude passes about 393 km up: space behind.
  assert.equal(neiGeometry(horizontal).background, "space");
  const grazing = { ...overhead(), observerEciM: [R + 30e3, -2400e3, 0] as Vector3, targetEciM: [R + 30e3, -2300e3, 0] as Vector3 };
  assert.notEqual(neiGeometry(grazing).background, "space");
});

test("Earth shadow and body axes", () => {
  assert.equal(inEarthShadow([R + 400e3, 0, 0], [AU, 0, 0]), false);
  assert.equal(inEarthShadow([-(R + 400e3), 0, 0], [AU, 0, 0]), true);
  assert.equal(inEarthShadow([-(R + 400e3), R + 400e3, 0], [AU, 0, 0]), false);
  const axes = targetBodyAxes(overhead());
  const near = (a: Vector3, b: Vector3) => a.every((value, k) => Math.abs(value - b[k]!) < 1e-12);
  assert.ok(near(axes.x, [0, 1, 0]), "nose along velocity");
  assert.ok(near(axes.z, [1, 0, 0]), "top to zenith");
  assert.ok(near(axes.y, [0, 0, 1]), "y completes the frame");
  const yawed = targetBodyAxes(overhead(), { yawRad: 90 * DEG });
  assert.ok(near(yawed.x, [0, 0, 1]));
});

test("meshes: spaceplane, vehicle shapes, OBJ round trip and ray queries", () => {
  const plane = spaceplaneMesh();
  validateMesh(plane);
  const { min, max } = meshBounds(plane);
  assert.ok(max[0] - min[0] > 8.9 && max[0] - min[0] < 9.6, `length ${max[0] - min[0]}`);
  // Wings reach 2.25 m to starboard; the 2.8 m array reaches about 3.85 m to port, or 4.35 m hung by its edge.
  assert.ok(min[1] < -2.2 && min[1] > -2.4, `starboard ${min[1]}`);
  assert.ok(max[1] > 3.7 && max[1] < 4, `port ${max[1]}`);
  const other = spaceplaneMesh({ arrayBoom: "edge", payloadFinish: "foil" }), reach = meshBounds(other).max[1];
  assert.ok(reach > 4.2 && reach < 4.5, `port by the edge ${reach}`);
  assert.ok(other.materials.some(material => material.name === "goldFoil") && !plane.materials.some(material => material.name === "goldFoil"), "foil only when asked for");
  for (const name of ["whiteTile", "blackTile", "solarCell", "bayLiner", "radiator"]) assert.ok(plane.materials.some(material => material.name === name), name);
  // Seen from outside, its solids are closed and face outward, whichever side the array is on. A few
  // rays may slip past an edge or under the cells, which float a few millimetres off their panel.
  for (const options of [{}, { arrayBoom: "edge" as const }, { arraySide: -1 as const, arrayRotationRad: 1 }, { doorOpenRad: 0 }]) {
    const mesh = spaceplaneMesh(options), tree = buildBvh(mesh);
    const corner = (triangle: number, k: number) => [0, 1, 2].map(axis => mesh.positions[mesh.indices[triangle * 3 + k]! * 3 + axis]!);
    let hits = 0, behind = 0;
    for (let i = 0; i < 4000; i += 1) {
      const z = 1 - 2 * (i + 0.5) / 4000, turn = i * 2.399963, r = Math.sqrt(1 - z * z);
      const direction: Vector3 = [r * Math.cos(turn), r * Math.sin(turn), z];
      const aim = [(i * 0.618034 % 1) * 9 - 4.7, (i * 0.754878 % 1) * 2 - 1, (i * 0.569840 % 1) * 1.2 - 0.6];
      const struck = intersectBvh(tree, [aim[0]! - 30 * direction[0], aim[1]! - 30 * direction[1], aim[2]! - 30 * direction[2]], direction);
      if (!struck) continue;
      hits += 1;
      const [a, p, q] = [corner(struck.triangle, 0), corner(struck.triangle, 1), corner(struck.triangle, 2)] as const;
      const u = p.map((value, k) => value - a[k]!), v = q.map((value, k) => value - a[k]!);
      const facing = (u[1]! * v[2]! - u[2]! * v[1]!) * direction[0] + (u[2]! * v[0]! - u[0]! * v[2]!) * direction[1] + (u[0]! * v[1]! - u[1]! * v[0]!) * direction[2];
      if (facing > 0) behind += 1;
    }
    assert.ok(hits > 2000 && behind < hits * 0.002, `${behind} of ${hits} hits from behind`);
  }
  for (const kind of ["rocket", "cylinder", "box"] as const) validateMesh(vehicleShapeMesh({ kind, lengthM: 6, diameterM: 1.2 }));

  const again = parseObj(meshToObj(other), { centre: false });
  assert.equal(again.indices.length, other.indices.length);
  assert.deepEqual(meshBounds(again).max.map(value => value.toFixed(3)), meshBounds(other).max.map(value => value.toFixed(3)));
  assert.ok(again.materials.some(material => material.name === "goldFoil"));

  // Axes: a model built nose along -Y, Z up (Blender's habit) comes in nose along +x.
  const obj = "v 0 -2 0\nv 0 0 0.5\nv 0.5 0 0\nusemtl GoldMLI\nf 1 2 3\n";
  const turned = parseObj(obj, { forward: "-y", up: "+z", centre: false, scale: 2 });
  assert.deepEqual([...turned.positions.slice(0, 3)], [4, 0, 0]);
  assert.equal(turned.materials[turned.front[0]!]!.name, "goldFoil");
  assert.throws(() => parseObj("v 0 0 0\nf 1 2 3\n"), /missing vertex/);
  assert.throws(() => parseObj("v 0 0 0\n"), /no faces/);

  // A ray straight down the z axis hits the top of a 2 × 1 × 1 box at z = 0.5.
  const bvh = buildBvh(vehicleShapeMesh({ kind: "box", lengthM: 2, diameterM: 1 }));
  const hit = intersectBvh(bvh, [0.1, 0.1, 10], [0, 0, -1]);
  assert.ok(hit && Math.abs(hit.distanceM - 9.5) < 1e-9);
  assert.ok(Math.abs(Math.abs(hit.normal[2]) - 1) < 1e-9);
  assert.equal(intersectBvh(bvh, [3, 0, 10], [0, 0, -1]), null);
  assert.ok(intersectBvh(bvh, [0, 0, 10], [0, 0, -1], 5, true) === null, "shadow ray stops at its length");
});

test("NEI render: deterministic, target centred, Earth behind, no text", () => {
  // Sun 45° from the zenith (out of the sun-glint spot directly below).
  const options = { scene: overhead(196e3, [AU * Math.SQRT1_2, 0, AU * Math.SQRT1_2]), model: { kind: "spaceplane" as const }, frameSizePx: 64, oversample: 2, imageRotationRad: 0 };
  const a = renderNei(options), b = renderNei(options);
  assert.deepEqual(a.rgb, b.rgb);
  assert.deepEqual(a.dn, b.dn);
  const c = renderNei({ ...options, seed: 2 });
  assert.notDeepEqual(c.dn, a.dn, "the seed changes the noise");
  // The vehicle covers the frame centre; its length is ~9 m / 11.8 cm ≈ 76 px, so it overflows a 64 px frame.
  assert.ok(a.coverage[32 * 64 + 32]! > 0.9);
  assert.ok(a.geometry.targetSpanPx > 60);
  // Nose up: the nose cap is in the top half; the corners clear of the array (top right, bottom
  // left) are background.
  const clear = 63 * 64;
  assert.ok(a.coverage[63]! === 0 && a.coverage[clear]! === 0);
  // Ocean behind: blue dominates red in a corner; the white upper surfaces are bright and neutral.
  const corner = [a.rgb[clear * 3]!, a.rgb[clear * 3 + 1]!, a.rgb[clear * 3 + 2]!];
  assert.ok(corner[2]! > corner[0]! + 10, `corner ${corner}`);
  // Away from the target the background is smooth (nothing is drawn into the frame).
  let jumps = 0;
  for (let y = 54; y < 64; y += 1) for (let x = 1; x < 10; x += 1) if (Math.abs(a.rgb[(y * 64 + x) * 3 + 1]! - a.rgb[(y * 64 + x - 1) * 3 + 1]!) > 25) jumps += 1;
  assert.equal(jumps, 0);

  // Further away the target covers fewer pixels, in proportion to range.
  const far = renderNei({ ...options, scene: { ...options.scene, observerEciM: [R + 400e3 + 392e3, 0, 0] }, sensor: { noise: false } });
  const near = renderNei({ ...options, frameSizePx: 128, sensor: { noise: false } });
  const covered = (image: typeof a) => image.coverage.reduce((sum, value) => sum + value, 0);
  const ratio = covered(near) / covered(far);
  assert.ok(ratio > 3.6 && ratio < 4.4, `area ratio ${ratio}`);

  // In Earth's shadow only Earth-shine would light it: here the night side gives nothing.
  const dark = renderNei({ ...options, scene: overhead(196e3, [-AU, 0, 0]), sensor: { noise: false, jpegQuality: 0 } });
  assert.equal(dark.geometry.sunlit, false);

  const rgba = neiToRgba(a, 3);
  assert.equal(rgba.width, 192);
  assert.equal(rgba.rgba.length, 192 * 192 * 4);
  assert.throws(() => renderNei({ ...options, sensor: { ...WORLDVIEW_CLASS_SENSOR, bits: 4 } }), /bits/);
});

test("NEI finishes, sea, fill light and black point can be set, and change nothing where they repeat the defaults", () => {
  const render = (options: Partial<Parameters<typeof renderNei>[0]> = {}) => renderNei({ scene: overhead(), model: { kind: "spaceplane" }, frameSizePx: 48, oversample: 1, sensor: { noise: false }, cloudCover: 0, ...options });
  const plain = render(), sum = (image: typeof plain, on: boolean) => image.rgb.reduce((total, value, index) => total + ((image.coverage[Math.floor(index / 3)]! > 0.5) === on ? value : 0), 0);
  const same = render({ model: { kind: "spaceplane", options: { finishes: { whiteTile: NEI_MATERIALS.whiteTile.albedo } } }, seaReflectance: NEI_SEA, selfFill: NEI_SELF_FILL, blackPoint: NEI_BLACK_POINT });
  assert.deepEqual(same.rgb, plain.rgb);
  const dark = render({ model: { kind: "spaceplane", options: { finishes: { whiteTile: [0, 0, 0], radiator: [0, 0, 0] } } } });
  assert.ok(sum(dark, true) < sum(plain, true));
  assert.ok(sum(render({ seaReflectance: [0.2, 0.2, 0.2] }), false) > sum(plain, false));
  assert.ok(sum(render({ blackPoint: 0.1 }), true) < sum(plain, true));
  assert.throws(() => render({ selfFill: 2 }), /selfFill/);
});

test("JPEG-style compression: quality 100 is near lossless, flat areas stay flat", () => {
  const width = 24, height = 16;
  const rgb = new Uint8ClampedArray(width * height * 3);
  for (let index = 0; index < width * height; index += 1) { rgb[index * 3] = (index * 7) % 256; rgb[index * 3 + 1] = (index * 13) % 256; rgb[index * 3 + 2] = 90; }
  const best = jpegRoundTrip(rgb, width, height, 100, true);
  const grey = new Uint8ClampedArray(rgb.length);
  for (let index = 0; index < width * height; index += 1) grey[index * 3] = grey[index * 3 + 1] = grey[index * 3 + 2] = Math.round(0.299 * rgb[index * 3]! + 0.587 * rgb[index * 3 + 1]! + 0.114 * rgb[index * 3 + 2]!);
  let error = 0;
  for (let index = 0; index < rgb.length; index += 1) error = Math.max(error, Math.abs(best[index]! - grey[index]!));
  assert.ok(error <= 3, `max error ${error}`);
  // A flat field stays flat (only its level may shift by DC quantisation).
  const flat = jpegRoundTrip(new Uint8ClampedArray(width * height * 3).fill(120), width, height, 20);
  assert.ok(flat.every(value => value === flat[0]) && Math.abs(flat[0]! - 120) <= 3, `flat ${flat[0]}`);
});

test("example scenario: Next Opportunity finds the overhead pass at about 196 km", () => {
  const mission = parseMission(readFileSync(new URL("../../examples/nei-spaceplane.json", import.meta.url), "utf8"));
  const found = findNeiOpportunity(mission, "imager", "spaceplane", mission.epochUnixS);
  assert.ok(found);
  assert.ok(found.timeUnixS - mission.epochUnixS < 30 * 60, "within half an hour of the epoch");
  assert.ok(Math.abs(found.rangeM - 196e3) < 2e3, `range ${found.rangeM}`);
  assert.ok(Math.abs(found.geometry.gsdM - 0.12) < 0.005);
  assert.equal(found.geometry.sunlit, true);
  assert.equal(found.geometry.background, "earth");
  assert.ok(found.geometry.viewZenithAtTargetRad < 20 * DEG, "seen from above");
  // Closest approach: the range is larger a minute either side.
  const range = (t: number) => neiGeometry(neiSceneFromMission(mission, "imager", "spaceplane", t)).rangeM;
  assert.ok(range(found.timeUnixS - 60) > found.rangeM && range(found.timeUnixS + 60) > found.rangeM);
  // Searching from inside the window moves on to a later one (or none).
  const next = findNeiOpportunity(mission, "imager", "spaceplane", found.timeUnixS, { durationS: 86400 });
  assert.ok(next === null || next.timeUnixS > found.endUnixS);
  assert.throws(() => neiSceneFromMission(mission, "imager", "imager", found.timeUnixS), /two different/);
});
