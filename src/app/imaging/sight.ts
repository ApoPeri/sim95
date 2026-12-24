// Pictures of all that a sensor sees where that is more ground than can be built: in perspective,
// in the sensor's own shape, on the curved Earth.
import { geodeticToEcef } from "../../core/frames/geodesy.ts";
import { opticalViewFromMission } from "../../core/imaging/optical.ts";
import { sensorGroundView, type SensorSight, sensorSight } from "../../core/imaging/sensor-view.ts";
import { type SpaceLook, spaceLook } from "../../core/imaging/space-view.ts";
import type { Mission } from "../../core/types.ts";
import { type Aim, BORESIGHT, FRAMED_BELOW_RAD, type Ground, holds, MIN_CAMERA_ELEVATION_RAD, type OpticalShot, type OpticalView, WIDEST_BUILT_M } from "./shot.ts";

/** Under this height of the Sun a north-up photo will not do, having no lamps. */
const LEAST_SUN_RAD = 5 * Math.PI / 180;

export interface Sight { readonly sight: SensorSight; readonly look: SpaceLook; readonly looking: OpticalView; readonly rangeM: number }

/** The sensor's own view for a shot that asks for one, or null where built ground, a north-up photo or the sky alone is the picture. */
export function sightOf(mission: Mission, aim: Aim, lens: OpticalShot, ground: Ground, timeUnixS: number): Sight | null {
  const sensorId = aim.mode === "optical" && aim.targetId.startsWith(BORESIGHT) ? aim.targetId.slice(BORESIGHT.length) : "";
  if (!sensorId || !aim.satelliteId || ground.kind !== "map") return null;
  const view = sensorGroundView(mission, aim.satelliteId, sensorId, timeUnixS);
  if (view && (!aim.sensorFov || !view.widthM || !view.viewM)) return null;
  let north = false;
  if (view) {
    const { sensorLocalM, illumination: { sunLocal } } = opticalViewFromMission(mission, view, aim.satelliteId, timeUnixS, lens.sun), elevation = Math.asin(sensorLocalM[2] / Math.hypot(...sensorLocalM));
    if (lens.northUp || elevation >= FRAMED_BELOW_RAD) {
      if (view.widthM! <= WIDEST_BUILT_M || sunLocal[2] >= Math.sin(LEAST_SUN_RAD) * Math.hypot(...sunLocal)) return null;
      north = true;
    } else if (elevation >= MIN_CAMERA_ELEVATION_RAD && holds(view.viewM!, sensorLocalM)) return null;
  }
  const sight = sensorSight(mission, aim.satelliteId, sensorId, timeUnixS, north);
  if (!sight) return null;
  const at = geodeticToEcef(sight.center), rangeM = Math.hypot(...sight.positionEcefM.map((value, axis) => value - at[axis]!));
  return { sight, look: { ...spaceLook(mission, aim.satelliteId, sensorId, timeUnixS), sight }, looking: opticalViewFromMission(mission, sight, aim.satelliteId, timeUnixS, lens.sun), rangeM };
}

/** Darkens what lies outside the sensor's edges and draws them. */
export function drawOutline(context: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D, { outline }: SensorSight): void {
  const { width, height } = context.canvas, edges = new Path2D();
  for (const loop of outline) {
    loop.forEach(([x, y], k) => { edges[k === 0 ? "moveTo" : "lineTo"]((1 + x) / 2 * width, (1 - y) / 2 * height); });
    edges.closePath();
  }
  const outside = new Path2D(edges);
  outside.rect(0, 0, width, height);
  context.save();
  context.fillStyle = "rgba(0, 0, 0, 0.6)"; context.fill(outside, "evenodd");
  context.strokeStyle = "rgba(255, 255, 255, 0.55)"; context.lineWidth = Math.max(1, Math.max(width, height) / 400); context.stroke(edges);
  context.restore();
}

/** A finished picture with the sensor's edges on it. */
export function outlined(picture: ImageData, sight: SensorSight): ImageData {
  const context = new OffscreenCanvas(picture.width, picture.height).getContext("2d")!;
  context.putImageData(picture, 0, 0);
  drawOutline(context, sight);
  return context.getImageData(0, 0, picture.width, picture.height);
}
