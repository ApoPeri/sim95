/** What a camera's design comes to, in the words of the imagery window and the sensor's properties. */
import { OPTICAL_BAND_CENTRES_UM } from "../../core/imaging/optical.ts";
import { type CameraDesign, fNumberOf, ifovOf } from "../../core/imaging/payload.ts";
import { THERMAL_BANDS_UM } from "../../core/imaging/thermal.ts";
import { format } from "../dom.ts";

/** The middle of each kind of camera's band, µm: green for the visible. */
export const BAND_CENTRE_UM = { visible: OPTICAL_BAND_CENTRES_UM[1], lwir: (THERMAL_BANDS_UM.lwir[0] + THERMAL_BANDS_UM.lwir[1]) / 2, mwir: (THERMAL_BANDS_UM.mwir[0] + THERMAL_BANDS_UM.mwir[1]) / 2 } as const;
/** f-number, pixel angle and sampling of a camera. */
export const cameraLine = (camera: CameraDesign, um: number): string => {
  const ifovRad = ifovOf(camera), q = um * 1e-6 / camera.apertureDiameterM / ifovRad;
  return `f/${format(fNumberOf(camera), 1)}  IFOV ${Number((ifovRad * 1e6).toPrecision(3))} µrad  Q ${format(q, 2)}: ${q < 1 ? "the detectors limit the detail" : q > 2 ? "the optics limit the detail" : "optics and detectors about match"}`;
};
/** A length to three figures, m. */
export const metres = (value: number): string => `${Number(value.toPrecision(3))} m`;
/** What the size of the picture hides of its camera. */
export const pictureLimit = (pixelM: number, sampleM: number, widthM: number, sceneLimited: boolean): string => widthM / sampleM < 64 ? `The scene is only ${Math.max(1, Math.round(widthM / sampleM))} camera pixels wide: widen it to judge the picture`
  : pixelM < sampleM * 1.15 ? "" : `Drawn at ${metres(pixelM)} a pixel, coarser than the camera: ${sceneLimited || sampleM < 0.8 ? "the scene has no finer detail" : `narrow the scene to ${Math.floor(1024 * sampleM / 100) * 100} m to see all of it`}`;
