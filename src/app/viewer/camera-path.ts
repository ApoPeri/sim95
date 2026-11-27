import type { Vector3 } from "../../core/types.ts";
import { add, cross, dot, magnitude, scale, subtract } from "../../core/vector.ts";
import type { CameraView } from "./viewer.ts";

export interface CameraKeyframe extends CameraView {
  readonly id: number;
  readonly label: string;
  readonly timeS: number;
  readonly speedToNext: number;
}

function unit(vector: Vector3): Vector3 {
  const length = magnitude(vector);
  if (!Number.isFinite(length) || length < 1e-12) throw new RangeError("Camera direction must have nonzero finite length.");
  return scale(vector, 1 / length);
}

function mix(a: Vector3, b: Vector3, fraction: number): Vector3 {
  return add(scale(a, 1 - fraction), scale(b, fraction));
}

function directionBetween(a: Vector3, b: Vector3, fraction: number): Vector3 {
  const cosine = Math.max(-1, Math.min(1, dot(a, b)));
  if (cosine > 0.999999) return unit(mix(a, b, fraction));
  const angle = Math.acos(cosine);
  const tangent = cosine < -0.999999
    ? unit(cross(a, Math.abs(a[1]) < 0.9 ? [0, 1, 0] : [1, 0, 0]))
    : unit(subtract(b, scale(a, cosine)));
  return add(scale(a, Math.cos(angle * fraction)), scale(tangent, Math.sin(angle * fraction)));
}

export function interpolateCamera(a: CameraView, b: CameraView, fraction: number): CameraView {
  if (!Number.isFinite(fraction) || fraction < 0 || fraction > 1) throw new RangeError("Camera interpolation fraction must be between zero and one.");
  if (fraction === 0) return a;
  if (fraction === 1) return b;
  const aOffset = subtract(a.position, a.target);
  const bOffset = subtract(b.position, b.target);
  const direction = directionBetween(unit(aOffset), unit(bOffset), fraction);
  const target = mix(a.target, b.target, fraction);
  const radius = magnitude(aOffset) * (1 - fraction) + magnitude(bOffset) * fraction;
  const up = directionBetween(unit(a.up), unit(b.up), fraction);
  const perpendicularUp = subtract(up, scale(direction, dot(up, direction)));
  const fovDeg = a.fovDeg !== undefined && b.fovDeg !== undefined ? a.fovDeg * (1 - fraction) + b.fovDeg * fraction : b.fovDeg;
  return {
    ...(fovDeg !== undefined ? { fovDeg } : {}),
    position: add(target, scale(direction, radius)),
    target,
    up: magnitude(perpendicularUp) > 1e-8 ? unit(perpendicularUp) : unit(cross(direction, Math.abs(direction[1]) < 0.9 ? [0, 1, 0] : [1, 0, 0])),
  };
}

/**
 * Blends two views that share an eye: the camera stays at `b`'s position and turns its look
 * direction, up and field of view from `a`'s to `b`'s. For moves between ground shots from
 * one observer, which orbiting the target (interpolateCamera) would carry off the ground.
 */
export function turnCamera(a: CameraView, b: CameraView, fraction: number): CameraView {
  if (!Number.isFinite(fraction) || fraction < 0 || fraction > 1) throw new RangeError("Camera interpolation fraction must be between zero and one.");
  if (fraction === 0) return { ...a, position: b.position, target: add(b.position, subtract(a.target, a.position)) };
  if (fraction === 1) return b;
  const aLook = subtract(a.target, a.position);
  const bLook = subtract(b.target, b.position);
  const direction = directionBetween(unit(aLook), unit(bLook), fraction);
  const distance = magnitude(aLook) * (1 - fraction) + magnitude(bLook) * fraction;
  const up = directionBetween(unit(a.up), unit(b.up), fraction);
  const perpendicularUp = subtract(up, scale(direction, dot(up, direction)));
  const fovDeg = a.fovDeg !== undefined && b.fovDeg !== undefined ? a.fovDeg * (1 - fraction) + b.fovDeg * fraction : b.fovDeg;
  return {
    ...(fovDeg !== undefined ? { fovDeg } : {}),
    position: b.position,
    target: add(b.position, scale(direction, distance)),
    up: magnitude(perpendicularUp) > 1e-8 ? unit(perpendicularUp) : unit(cross(direction, Math.abs(direction[1]) < 0.9 ? [0, 1, 0] : [1, 0, 0])),
  };
}

export function cameraPathDuration(frames: readonly CameraKeyframe[], loop: boolean): number {
  if (frames.length === 0 || frames.length > 100) throw new RangeError("Capture between one and 100 camera keyframes.");
  for (const frame of frames) {
    if (![frame.timeS, frame.speedToNext, ...frame.position, ...frame.target, ...frame.up].every(Number.isFinite) || frame.speedToNext < 0.01 || frame.speedToNext > 1000) {
      throw new RangeError("Camera fields must be finite; speed must be between 0.01 and 1000.");
    }
    unit(subtract(frame.position, frame.target));
    unit(frame.up);
  }
  let duration = 0;
  for (let index = 0; index < (frames.length === 1 ? 0 : loop ? frames.length : frames.length - 1); index += 1) {
    duration += Math.max(0.1, Math.abs(frames[(index + 1) % frames.length]!.timeS - frames[index]!.timeS)) / frames[index]!.speedToNext;
  }
  if (!Number.isFinite(duration) || duration > 86400) throw new RangeError("Camera playback exceeds 24 hours; shorten keyframe times or increase speed.");
  return duration;
}

export function sampleCameraPath(frames: readonly CameraKeyframe[], elapsedS: number, loop: boolean): { view: CameraView; finished: boolean } {
  if (!Number.isFinite(elapsedS) || elapsedS < 0) throw new RangeError("Camera elapsed time must be finite and nonnegative.");
  const duration = cameraPathDuration(frames, loop);
  if (frames.length === 1) return { view: frames[0]!, finished: !loop };
  if (!loop && elapsedS >= duration) return { view: frames[frames.length - 1]!, finished: true };
  let remaining = loop ? elapsedS % duration : elapsedS;
  for (let index = 0; index < (loop ? frames.length : frames.length - 1); index += 1) {
    const a = frames[index]!;
    const b = frames[(index + 1) % frames.length]!;
    const segmentDuration = Math.max(0.1, Math.abs(b.timeS - a.timeS)) / a.speedToNext;
    if (remaining <= segmentDuration) return { view: interpolateCamera(a, b, remaining / segmentDuration), finished: false };
    remaining -= segmentDuration;
  }
  return { view: frames[frames.length - 1]!, finished: !loop };
}
