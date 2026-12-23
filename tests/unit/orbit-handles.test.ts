import assert from "node:assert/strict";
import { test } from "node:test";
import type { InstancedMesh, LineSegments, Material } from "three";
import { showsAsCircular, type OrbitShape } from "../../src/core/propagation/orbit-edit.ts";
import { distinctOrbits, OrbitHandles, steadyDashPixel } from "../../src/app/viewer/orbit-handles.ts";

const shape: OrbitShape = { semiMajorAxisM: 7_000_000, eccentricity: 0.01, inclinationRad: 1, raanRad: 0.5, argumentOfPeriapsisRad: 1, trueAnomalyRad: 2 };

test("the dashes keep their size while the camera drifts, and step when it zooms", () => {
  let pixel = steadyDashPixel(0, 0.001);
  const first = pixel;
  for (let k = 0; k < 200; k += 1) pixel = steadyDashPixel(pixel, 0.001 * (1 + 0.1 * Math.sin(k)));
  assert.equal(pixel, first);
  const zoomed = steadyDashPixel(pixel, 0.01);
  assert.ok(zoomed > first && zoomed / 0.01 < 1.5 && zoomed / 0.01 > 0.7);
});

test("the guides measure their dashes from the body centre", () => {
  const handles = new OrbitHandles();
  handles.update("a", shape, [0, 0, 0], 6_378_137, "#00ffff", null, () => 0.001);
  const guides = (handles as unknown as { guides: LineSegments }).guides;
  const position = guides.geometry.getAttribute("position"), distance = guides.geometry.getAttribute("lineDistance");
  for (let k = 0; k < 4; k += 1) {
    assert.deepEqual([position.getX(2 * k), position.getY(2 * k), position.getZ(2 * k), distance.getX(2 * k)].map(Math.abs), [0, 0, 0, 0]);
    const reach = Math.hypot(position.getX(2 * k + 1), position.getY(2 * k + 1), position.getZ(2 * k + 1));
    assert.ok(Math.abs(distance.getX(2 * k + 1) - reach) < 1e-6);
  }
  handles.dispose();
});

test("the handles' lines write no depth, so an overlapping trail cannot flicker through them", () => {
  const handles = new OrbitHandles();
  handles.group.traverse(object => {
    const line = object as LineSegments;
    if (line.isLineSegments) assert.equal((line.material as Material).depthWrite, false, line.name);
  });
  handles.dispose();
});

test("an eccentricity hovering at the threshold does not flip the apse handles", () => {
  let circular = showsAsCircular(0);
  let flips = 0;
  for (let k = 0; k < 100; k += 1) {
    const next = showsAsCircular(1e-4 * (1 + 0.4 * Math.sin(k)), circular);
    if (next !== circular) flips += 1;
    circular = next;
  }
  assert.equal(flips, 0);
  assert.equal(showsAsCircular(0.01, true), false);
  assert.equal(showsAsCircular(1e-6, false), true);
});

test("a constellation's handle marks each other orbit it moves, and every member for the satellite handle", () => {
  const round = { ...shape, eccentricity: 0 };
  // Three planes of two, the first being the one that carries the handles.
  const members = [0, 1, 2].flatMap(plane => [0, 1].map(slot => ({ ...round, raanRad: round.raanRad + plane, trueAnomalyRad: slot * Math.PI, argumentOfPeriapsisRad: plane })));
  assert.equal(distinctOrbits(round, members).length, 2);
  const handles = new OrbitHandles(), marks = (handles as unknown as { marks: InstancedMesh }).marks, kin = (handles as unknown as { kin: LineSegments }).kin;
  handles.update("a", round, [0, 0, 0], 6_378_137, "#00ffff", "inclination", () => 0.001);
  handles.updateKin(members, "#00ffff", "inclination", () => 0.001);
  assert.equal(marks.count, 2);
  assert.equal(kin.visible, true);
  handles.updateKin(members, "#00ffff", "satellite", () => 0.001);
  assert.equal(marks.count, members.length);
  handles.updateKin(members, "#00ffff", null, () => 0.001);
  assert.equal(marks.count, 0);
  handles.updateKin([], "#00ffff", "inclination", () => 0.001);
  assert.equal(kin.visible, false);
  assert.match(handles.describe("inclination", round), /^Inclination 57\.3°$/);
  handles.dispose();
});
