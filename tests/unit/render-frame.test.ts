import assert from "node:assert/strict";
import test from "node:test";
import { WGS84_SEMI_MAJOR_AXIS_M, WGS84_SEMI_MINOR_AXIS_M } from "../../src/core/constants.ts";
import type { Vector3 } from "../../src/core/types.ts";
import { fromRenderCoordinates, liftRenderPointAboveEarth, toRenderCoordinates } from "../../src/app/viewer/render-frame.ts";

function closeVector(actual: Vector3, expected: Vector3, tolerance = 1e-14): void {
  for (const index of [0, 1, 2] as const) {
    assert.ok(Math.abs(actual[index] - expected[index]) <= tolerance, `component ${index}: ${actual[index]} versus ${expected[index]}`);
  }
}

function cross(a: Vector3, b: Vector3): Vector3 {
  return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
}

const radius = WGS84_SEMI_MAJOR_AXIS_M;

test("physical +X, +Y, +Z map to render +X, -Z, +Y", () => {
  closeVector(toRenderCoordinates([radius, 0, 0]), [1, 0, 0]);
  closeVector(toRenderCoordinates([0, radius, 0]), [0, 0, -1]);
  closeVector(toRenderCoordinates([0, 0, radius]), [0, 1, 0]);
});

test("negative basis directions and the origin retain their orientation", () => {
  closeVector(toRenderCoordinates([-radius, 0, 0]), [-1, 0, 0]);
  closeVector(toRenderCoordinates([0, -radius, 0]), [0, 0, 1]);
  closeVector(toRenderCoordinates([0, 0, -radius]), [0, -1, 0]);
  closeVector(toRenderCoordinates([0, 0, 0]), [0, 0, 0]);
});

test("render lengths are physical lengths divided by WGS84 a", () => {
  const positions: readonly Vector3[] = [[3e6, -4e6, 12e6], [-radius, radius, radius], [42164e3, 0, -1200]];
  for (const position of positions) {
    const expected = Math.hypot(...position) / radius;
    assert.ok(Math.abs(Math.hypot(...toRenderCoordinates(position)) - expected) <= 1e-14);
  }
});

test("the rendering basis preserves right-handed cross products", () => {
  const x = toRenderCoordinates([radius, 0, 0]);
  const y = toRenderCoordinates([0, radius, 0]);
  const z = toRenderCoordinates([0, 0, radius]);
  closeVector(cross(x, y), z);
  closeVector(cross(y, z), x);
  closeVector(cross(z, x), y);
});

test("arbitrary cross products have the expected positive orientation and scale", () => {
  const a: Vector3 = [2 * radius, -radius, 3 * radius];
  const b: Vector3 = [-radius, 4 * radius, 2 * radius];
  const mappedCross = toRenderCoordinates(cross(a, b));
  const expected: Vector3 = [mappedCross[0] / radius, mappedCross[1] / radius, mappedCross[2] / radius];
  closeVector(cross(toRenderCoordinates(a), toRenderCoordinates(b)), expected);
});

test("conversion returns a new vector without mutating the physical input", () => {
  const position: Vector3 = Object.freeze([radius, 2 * radius, -3 * radius]);
  const rendered = toRenderCoordinates(position);
  closeVector(rendered, [1, -3, -2]);
  assert.deepEqual(position, [radius, 2 * radius, -3 * radius]);
  assert.notEqual(rendered, position);
});

test("render coordinates convert back to physical metres", () => {
  for (const physical of [[radius, 0, 0], [0, radius, 0], [0, 0, radius], [1.2e7, -3.4e6, 5.6e6]] as Vector3[]) {
    closeVector(fromRenderCoordinates(toRenderCoordinates(physical)), physical, 1e-6);
  }
});

test("camera positions inside the Earth are lifted radially clear of it, and exterior ones are left alone", () => {
  const polarRatio = WGS84_SEMI_MINOR_AXIS_M / WGS84_SEMI_MAJOR_AXIS_M;
  const scaledRadius = (position: Vector3): number => Math.hypot(position[0], position[2], position[1] / polarRatio);
  for (const outside of [[3, 2, 3], [0, 1.2, 0], [-5, 0, 0]] as Vector3[]) {
    closeVector(liftRenderPointAboveEarth(outside), outside, 1e-9);
  }
  for (const inside of [[0.5, 0, 0], [0, 0.2, 0], [0, 0, -0.9], [0.1, -0.2, 0.3], [0, 0, 0]] as Vector3[]) {
    const lifted = liftRenderPointAboveEarth(inside);
    assert.ok(scaledRadius(lifted) >= 1, `scaled radius ${scaledRadius(lifted)}`);
    assert.ok(scaledRadius(lifted) < 1 + 1e-4);
    if (scaledRadius(inside) > 0) {
      const direction = (position: Vector3): Vector3 => {
        const length = Math.hypot(...position);
        return [position[0] / length, position[1] / length, position[2] / length];
      };
      closeVector(direction(lifted), direction(inside), 1e-12);
    }
  }
});
