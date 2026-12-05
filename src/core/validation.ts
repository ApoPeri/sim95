import type { Vector3 } from "./types.ts";

export function finite(value: number, name: string): void {
  if (!Number.isFinite(value)) throw new RangeError(`${name} must be finite`);
}

export function positive(value: number, name: string): void {
  finite(value, name);
  if (value <= 0) throw new RangeError(`${name} must be positive`);
}

export function inRange(value: number, minimum: number, maximum: number, name: string): void {
  finite(value, name);
  if (value < minimum || value > maximum) {
    throw new RangeError(`${name} must be between ${minimum} and ${maximum}`);
  }
}

export function finiteVector(vector: Vector3, name: string): void {
  // Spelled out rather than vector.every(Number.isFinite): this runs on nearly every vector
  // operation, and the callback form dominated hot loops such as footprint sampling.
  if (!Array.isArray(vector) || vector.length !== 3 || !Number.isFinite(vector[0]) || !Number.isFinite(vector[1]) || !Number.isFinite(vector[2])) {
    throw new RangeError(`${name} must contain three finite numbers`);
  }
}
