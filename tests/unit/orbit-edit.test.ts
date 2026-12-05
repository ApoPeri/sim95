import assert from "node:assert/strict";
import test from "node:test";
import { DEG_TO_RAD, EARTH_MU_M3_S2, WGS84_SEMI_MAJOR_AXIS_M } from "../../src/core/constants.ts";
import { propagateTwoBody } from "../../src/core/propagation/orbit.ts";
import { applyShapeChange, conicPoint, dragPlaneNormal, dragPlanePoint, dragShape, handlePosition, nudgeShape, orbitShapeFromState, rayPlanePoint, type OrbitShape } from "../../src/core/propagation/orbit-edit.ts";
import type { OrbitalElements, Vector3 } from "../../src/core/types.ts";

const limits = { bodyRadiusM: WGS84_SEMI_MAJOR_AXIS_M, maxSemiMajorAxisM: 400_000_000 };
const orbit: OrbitalElements = { semiMajorAxisM: 8_000_000, eccentricity: 0.1, inclinationRad: 50 * DEG_TO_RAD, raanRad: 30 * DEG_TO_RAD, argumentOfPeriapsisRad: 40 * DEG_TO_RAD, meanAnomalyRad: 1, epochUnixS: 1_700_000_000 };
const shape = orbitShapeFromState(propagateTwoBody(orbit, orbit.epochUnixS), EARTH_MU_M3_S2);
const near = (a: number, b: number, tol: number, what: string): void => assert.ok(Math.abs(a - b) <= tol, `${what}: ${a} vs ${b}`);
const scaled = (v: Vector3, k: number): Vector3 => [v[0] * k, v[1] * k, v[2] * k];
const len = (v: Vector3): number => Math.hypot(...v);

test("the osculating shape of a two-body orbit at epoch is its elements, with the satellite on the conic", () => {
  near(shape.semiMajorAxisM, orbit.semiMajorAxisM, 1e-3, "a");
  near(shape.eccentricity, orbit.eccentricity, 1e-12, "e");
  near(shape.raanRad, orbit.raanRad, 1e-12, "raan");
  near(shape.argumentOfPeriapsisRad, orbit.argumentOfPeriapsisRad, 1e-12, "argp");
  const sat = propagateTwoBody(orbit, orbit.epochUnixS).positionM;
  const handle = handlePosition(shape, "satellite");
  near(len([handle[0] - sat[0], handle[1] - sat[1], handle[2] - sat[2]]), 0, 1e-3, "satellite handle");
  near(len(handlePosition(shape, "periapsis")), 8_000_000 * 0.9, 1e-3, "periapsis radius");
  near(handlePosition(shape, "node")[2], 0, 1e-6, "node on the equator");
});

test("dragging periapsis lowers it and turns the apse line, holding apoapsis and the satellite's place", () => {
  const turn = 20 * DEG_TO_RAD;
  const target = conicPoint({ ...shape, argumentOfPeriapsisRad: shape.argumentOfPeriapsisRad + turn }, 0);
  const moved = dragShape(shape, "periapsis", scaled(target, 7_000_000 / len(target)), limits);
  near(moved.semiMajorAxisM * (1 - moved.eccentricity), 7_000_000, 1e-3, "periapsis");
  near(moved.semiMajorAxisM * (1 + moved.eccentricity), 8_800_000, 1e-3, "apoapsis held");
  near(moved.argumentOfPeriapsisRad, shape.argumentOfPeriapsisRad + turn, 1e-9, "argp");
  near(moved.trueAnomalyRad, shape.trueAnomalyRad - turn, 1e-9, "satellite stays put");
  // Into the Earth: periapsis stops 100 km up.
  const low = dragShape(shape, "periapsis", scaled(target, 5_000_000 / len(target)), limits);
  near(low.semiMajorAxisM * (1 - low.eccentricity), WGS84_SEMI_MAJOR_AXIS_M + 100_000, 1e-3, "periapsis floor");
});

test("node, inclination knob and satellite handles set RAAN, inclination and anomaly from points on their planes", () => {
  const node = dragShape(shape, "node", [Math.cos(1), Math.sin(1), 0], limits);
  near(node.raanRad, 1, 1e-12, "raan");
  const knob = handlePosition({ ...shape, inclinationRad: 80 * DEG_TO_RAD }, "inclination");
  const tilted = dragShape(shape, "inclination", knob, limits);
  near(tilted.inclinationRad, 80 * DEG_TO_RAD, 1e-9, "inclination");
  const normal = dragPlaneNormal(shape, "inclination");
  near(knob[0] * normal[0] + knob[1] * normal[1] + knob[2] * normal[2], 0, 1e-3, "knob swings about the node line");
  const slid = dragShape(shape, "satellite", conicPoint(shape, 2), limits);
  near(slid.trueAnomalyRad, 2, 1e-9, "true anomaly");
});

test("a shape change carries over to epoch elements as a difference", () => {
  const to: OrbitShape = { ...shape, raanRad: shape.raanRad + 0.1, inclinationRad: shape.inclinationRad - 0.05, semiMajorAxisM: shape.semiMajorAxisM + 100_000 };
  const drifted: OrbitalElements = { ...orbit, raanRad: orbit.raanRad - 0.3 };
  const next = applyShapeChange(drifted, shape, to, limits);
  near(next.raanRad, drifted.raanRad + 0.1, 1e-12, "raan");
  near(next.inclinationRad, orbit.inclinationRad - 0.05, 1e-12, "inc");
  near(next.semiMajorAxisM, orbit.semiMajorAxisM + 100_000, 1e-6, "a");
  near(next.meanAnomalyRad, orbit.meanAnomalyRad, 1e-12, "mean anomaly");
  // Sliding the satellite moves the epoch mean anomaly by the same mean-anomaly change.
  const slid = applyShapeChange(orbit, shape, dragShape(shape, "satellite", conicPoint(shape, shape.trueAnomalyRad + 0.5), limits), limits);
  const after = propagateTwoBody(slid, orbit.epochUnixS).positionM;
  const expected = conicPoint(shape, shape.trueAnomalyRad + 0.5);
  near(len([after[0] - expected[0], after[1] - expected[1], after[2] - expected[2]]), 0, 1, "satellite lands where dropped");
});

test("keyboard nudges step one degree, or a tenth with Shift, and rays meet drag planes", () => {
  near(nudgeShape(shape, "node", "right", false, limits).raanRad - shape.raanRad, DEG_TO_RAD, 1e-12, "node step");
  near(nudgeShape(shape, "inclination", "left", true, limits).inclinationRad - shape.inclinationRad, -0.1 * DEG_TO_RAD, 1e-12, "fine step");
  const raised = nudgeShape(shape, "apoapsis", "up", false, limits);
  near(raised.semiMajorAxisM * (1 + raised.eccentricity), 8_800_000 * 1.005, 1e-3, "apoapsis raised");
  const hit = rayPlanePoint([0, 0, 10], [1, 0, -1], [0, 0, 1]);
  assert.deepEqual(hit, [10, 0, 0]);
  assert.equal(rayPlanePoint([0, 0, 10], [1, 0, 1], [0, 0, 1]), null);
});

test("two-body and J2 satellites land exactly on the dragged orbit at the display time", async () => {
  const { epochElementsForShape } = await import("../../src/core/propagation/orbit-edit.ts");
  const { propagateJ2 } = await import("../../src/core/propagation/orbit.ts");
  const t = orbit.epochUnixS + 3 * 86400 + 1234;
  for (const propagator of ["twoBody", "j2"] as const) {
    const fly = propagator === "j2" ? propagateJ2 : propagateTwoBody;
    const from = orbitShapeFromState(fly(orbit, t), EARTH_MU_M3_S2);
    const to = dragShape(dragShape(from, "node", [Math.cos(2), Math.sin(2), 0], limits), "inclination", handlePosition({ ...from, raanRad: 2, inclinationRad: 70 * DEG_TO_RAD }, "inclination"), limits);
    const epoch = epochElementsForShape({ orbit, propagator }, from, to, t, EARTH_MU_M3_S2, limits);
    const flown = fly(epoch, t).positionM;
    const expected = handlePosition(to, "satellite");
    near(len([flown[0] - expected[0], flown[1] - expected[1], flown[2] - expected[2]]), 0, 1, `${propagator} satellite position`);
  }
});

test("a circular orbit shows its apse handles clear of the node, and members shift together", async () => {
  const { handleChange, shiftElements } = await import("../../src/core/propagation/orbit-edit.ts");
  const circular: OrbitalElements = { ...orbit, eccentricity: 0, argumentOfPeriapsisRad: 0 };
  const round = orbitShapeFromState(propagateTwoBody(circular, circular.epochUnixS), EARTH_MU_M3_S2);
  const nodeToPeri = len(handlePosition(round, "node").map((x, k) => x - handlePosition(round, "periapsis")[k]!) as unknown as Vector3);
  assert.ok(nodeToPeri > 1_000_000, "periapsis is away from the node");
  const raised = dragShape(round, "apoapsis", scaled(handlePosition(round, "apoapsis"), 1.2), limits);
  const change = handleChange("apoapsis", round, raised);
  const member = shiftElements({ ...circular, raanRad: 2, meanAnomalyRad: 0.3 }, change, limits);
  near(member.eccentricity, raised.eccentricity, 1e-12, "member eccentricity");
  near(member.argumentOfPeriapsisRad, raised.argumentOfPeriapsisRad, 1e-12, "member takes the dragged periapsis direction");
  near(member.raanRad, 2, 1e-12, "member keeps its plane");
  const node = handleChange("node", round, dragShape(round, "node", [0, 1, 0], limits));
  near(shiftElements({ ...circular, raanRad: 2 }, node, limits).raanRad, 2 + Math.PI / 2 - round.raanRad, 1e-9, "members turn together");
});

test("dragPlanePoint stays steady when the drag plane is seen edge-on", () => {
  const normal: [number, number, number] = [0, 0, 1];
  const anchor: [number, number, number] = [7e6, 0, 0];
  // Looking almost along the plane: a plain ray-plane hit would fly off toward infinity.
  const origin: [number, number, number] = [7e6, -3e7, 1e3];
  const hit = dragPlanePoint(origin, [0, 1, -1e-6], normal, anchor)!;
  assert.ok(Math.abs(hit[2]) < 1e-6, "on the plane");
  assert.ok(Math.hypot(hit[0] - anchor[0], hit[1] - anchor[1]) < 1e4, "near the handle, not thrown far away");
  // Facing the plane squarely, it is the true intersection.
  const square = dragPlanePoint([1, 2, 10], [0, 0, -1], normal, anchor)!;
  assert.deepEqual(square.map(v => Math.round(v)), [1, 2, 0]);
  // Pointing away from the handle gives nothing.
  assert.equal(dragPlanePoint(origin, [0, -1, 0], normal, anchor), null);
});
