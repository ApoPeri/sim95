/**
 * A camera as an engineer sizes it, and the image quality to expect of it: from aperture, focal length and
 * detector pitch to ground sample distance, sampling ratio Q, MTF, signal-to-noise ratio and NIIRS.
 *
 * NIIRS is NGA's General Image Quality Equation, version 5.0 (16 September 2015), for visible pictures
 * before sharpening. The optics are taken as perfect and without a central obstruction, so a real telescope
 * does a little worse unless its losses are put into the blur.
 */
import type { SensorPayload } from "../types.ts";
import { inRange, positive } from "../validation.ts";

export interface CameraDesign {
  readonly apertureDiameterM: number;
  readonly focalLengthM: number;
  /** Centre to centre distance of the detectors, m. */
  readonly pixelPitchM: number;
}

/** What a camera is taken to be where its sensor does not say. The visible one is WorldView-2's. */
export const USUAL_CAMERAS: Readonly<Record<"visible" | "lwir" | "mwir", CameraDesign>> = {
  visible: { apertureDiameterM: 1.1, focalLengthM: 13.3, pixelPitchM: 8e-6 },
  lwir: { apertureDiameterM: 0.7, focalLengthM: 2, pixelPitchM: 20e-6 },
  mwir: { apertureDiameterM: 0.5, focalLengthM: 2, pixelPitchM: 14e-6 },
};

function ratio(over: number, overName: string, under: number, underName: string): number { positive(over, overName); positive(under, underName); return over / under; }
/** Angle one detector sees, rad. */
export const ifovOf = ({ pixelPitchM, focalLengthM }: Pick<CameraDesign, "pixelPitchM" | "focalLengthM">): number => ratio(pixelPitchM, "pixelPitchM", focalLengthM, "focalLengthM");
export const fNumberOf = ({ apertureDiameterM, focalLengthM }: Pick<CameraDesign, "apertureDiameterM" | "focalLengthM">): number => ratio(focalLengthM, "focalLengthM", apertureDiameterM, "apertureDiameterM");

/** The camera of a sensor: its own values, and the usual ones for the rest. A pixel angle alone gives the focal length for its pitch. */
export function cameraOf(payload: SensorPayload & { readonly type: "visible" | "lwir" | "mwir" }): CameraDesign {
  const usual = USUAL_CAMERAS[payload.type], { ifovRad, apertureDiameterM = usual.apertureDiameterM } = payload;
  if (ifovRad === undefined) return { apertureDiameterM, focalLengthM: payload.focalLengthM ?? usual.focalLengthM, pixelPitchM: payload.pixelPitchM ?? usual.pixelPitchM };
  const pixelPitchM = payload.pixelPitchM ?? (payload.focalLengthM === undefined ? usual.pixelPitchM : ifovRad * payload.focalLengthM);
  return { apertureDiameterM, focalLengthM: payload.focalLengthM ?? pixelPitchM / ifovRad, pixelPitchM };
}

/** MTF of a perfect round aperture, at a share of its cutoff frequency. */
const apertureMtf = (share: number): number => share >= 1 ? 0 : 2 / Math.PI * (Math.acos(share) - share * Math.sqrt(1 - share * share));

/** Contrast that reaches the picture at a frequency, cycles per pixel: optics, detector and other blur (1σ, pixels). Negative where the pattern comes out reversed. */
export function systemMtf(cyclesPerPx: number, q: number, blurPx: number): number {
  const x = Math.PI * cyclesPerPx;
  // The aperture's cutoff is 1/Q cycles a pixel.
  return apertureMtf(cyclesPerPx * q) * (x === 0 ? 1 : Math.sin(x) / x) * Math.exp(-2 * (x * blurPx) ** 2);
}

/** Relative edge response: how much of a sharp edge's height the picture climbs within one pixel. */
export function relativeEdgeResponse(q: number, blurPx: number): number {
  positive(q, "q");
  const top = 1 / q, steps = 2000, step = top / steps;
  let sum = 0;
  // From half a pixel before the edge to half a pixel after it.
  for (let k = 0; k < steps; k += 1) { const f = (k + 0.5) * step; sum += systemMtf(f, q, blurPx) * Math.sin(Math.PI * f) / f; }
  return 2 / Math.PI * sum * step;
}

/** GIQE 5.0. `gsdM` is square to the line of sight, `snr` that between surfaces of 7 % and 15 % reflectance. */
export function niirsOf({ gsdM, rer, snr, elevationRad }: { readonly gsdM: number; readonly rer: number; readonly snr: number; readonly elevationRad: number }): number {
  positive(gsdM, "gsdM"); positive(rer, "rer"); positive(snr, "snr"); inRange(elevationRad, 1e-6, Math.PI / 2, "elevationRad");
  const inches = gsdM / Math.sin(elevationRad) ** 0.25 / 0.0254, edge = Math.log10(rer);
  return 9.57 - 3.32 * Math.log10(inches) + 3.32 * (1 - Math.exp(-1.9 / snr)) * edge - 2 * edge ** 4 - 1.8 / snr;
}

export interface CameraQuality {
  /** Range × IFOV, square to the line of sight, m; and over √cos(view zenith), on the ground. */
  readonly sampleM: number;
  readonly gsdM: number;
  /** Rayleigh's limit, 1.22 λ/D at this range, m. */
  readonly diffractionM: number;
  /** λ × f-number / pitch. Under 1 the detectors limit the detail, over 2 the optics do. */
  readonly q: number;
  /** Contrast of the finest pattern the detectors can sample. */
  readonly mtfNyquist: number;
  readonly rer: number;
}

/** What a camera makes of its range: no scene, light or noise. */
export function cameraQuality({ ifovRad, apertureDiameterM, blurPx = DEFAULT_BLUR_PX }: { readonly ifovRad: number; readonly apertureDiameterM: number; readonly blurPx?: number }, rangeM: number, wavelengthUm: number, viewZenithRad = 0): CameraQuality {
  for (const [name, value] of Object.entries({ ifovRad, apertureDiameterM, rangeM, wavelengthUm })) positive(value, name);
  const angle = wavelengthUm * 1e-6 / apertureDiameterM, q = angle / ifovRad, sampleM = rangeM * ifovRad;
  return { sampleM, gsdM: sampleM / Math.sqrt(Math.cos(viewZenithRad)), diffractionM: 1.22 * angle * rangeM, q, mtfNyquist: systemMtf(0.5, q, blurPx), rer: relativeEdgeResponse(q, blurPx) };
}
/** Blur beside the optics' and the detector's own, 1σ in pixels: smear, jitter, focus and crosstalk. */
export const DEFAULT_BLUR_PX = 0.35;

/** Photon energy × wavelength, J m. */
const HC = 1.98644586e-25;
/** Electrons a second in one detector per unit of radiance, W m⁻² sr⁻¹ µm⁻¹. */
export function electronRate({ ifovRad, apertureDiameterM, efficiency, bandwidthUm }: { readonly ifovRad: number; readonly apertureDiameterM: number; readonly efficiency: number; readonly bandwidthUm: number }, wavelengthUm: number): number {
  return Math.PI / 4 * apertureDiameterM ** 2 * ifovRad ** 2 * bandwidthUm * efficiency * wavelengthUm * 1e-6 / HC;
}
