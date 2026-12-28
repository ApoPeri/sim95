import assert from "node:assert/strict";
import { test } from "node:test";
import { cameraOf, cameraQuality, electronRate, fNumberOf, ifovOf, niirsOf, relativeEdgeResponse, systemMtf, USUAL_CAMERAS } from "../../src/core/imaging/payload.ts";
import { frameOf } from "../../src/app/imaging/shot.ts";
import { renderOptical } from "../../src/core/imaging/optical.ts";
import { generateScene } from "../../src/core/imaging/scene.ts";

const near = (value: number, wanted: number, part: number, what = "") => assert.ok(Math.abs(value / wanted - 1) < part, `${what} ${value}, not ${wanted}`);

test("real cameras get their published ground sample distance", () => {
  // Aperture, focal length, pitch, altitude, GSD at nadir: ESA and NASA instrument pages.
  for (const [name, apertureDiameterM, focalLengthM, pixelPitchM, altitudeM, gsdM] of [["WorldView-2", 1.1, 13.3, 8e-6, 770e3, 0.46], ["Pléiades", 0.65, 12.905, 13e-6, 694e3, 0.7], ["Landsat 8 TIRS", 0.1083, 0.1776, 25e-6, 705e3, 100]] as const) {
    near(cameraQuality({ ifovRad: ifovOf({ focalLengthM, pixelPitchM }), apertureDiameterM }, altitudeM, 0.65).gsdM, gsdM, 0.015, name);
  }
  near(fNumberOf(USUAL_CAMERAS.visible), 12.1, 0.01);
});

test("NIIRS is GIQE 5's: NGA's own example is a 5", () => {
  near(niirsOf({ gsdM: 0.52832, rer: 0.35, snr: 50, elevationRad: Math.PI / 2 }), 5, 0.01);
  // Half the sample distance is one level more.
  near(niirsOf({ gsdM: 0.25, rer: 0.5, snr: 50, elevationRad: 1 }) - niirsOf({ gsdM: 0.5, rer: 0.5, snr: 50, elevationRad: 1 }), 1, 0.001);
});

test("detail follows range, aperture and pitch as optics has it", () => {
  const at = (rangeM: number, apertureDiameterM = 1) => cameraQuality({ ifovRad: 1e-6, apertureDiameterM }, rangeM, 0.56);
  near(at(1e6).gsdM / at(5e5).gsdM, 2, 1e-9); near(at(1e6).diffractionM / at(5e5).diffractionM, 2, 1e-9); near(at(5e5, 2).diffractionM / at(5e5).diffractionM, 0.5, 1e-9);
  assert.ok(at(5e5, 2).mtfNyquist > at(5e5).mtfNyquist && at(5e5, 2).rer > at(5e5).rer);
  assert.equal(systemMtf(0, 1, 0.35), 1);
  // No contrast past the optics' cutoff; and with neither diffraction nor blur, an edge is as wide as a pixel.
  assert.equal(systemMtf(0.5, 2, 0), 0);
  near(relativeEdgeResponse(0.005, 0), 1, 0.01);
});

test("a sensor's camera may be given by focal length and pitch, or by pixel angle", () => {
  near(ifovOf(cameraOf({ type: "lwir", ifovRad: 4e-6 })), 4e-6, 1e-12);
  near(ifovOf(cameraOf({ type: "visible", focalLengthM: 5, pixelPitchM: 1e-5 })), 2e-6, 1e-12);
  assert.deepEqual(cameraOf({ type: "mwir" }), USUAL_CAMERAS.mwir);
});

test("a set integration time gives the signal the aperture gathers, and the noise that goes with it", () => {
  const scene = generateScene({ kind: "rural", center: { latitudeRad: 0.5, longitudeRad: 0.5, heightM: 0 }, sizeM: 300, cells: 150, seed: 3 });
  const seen = (sensor: object, up = 5e5) => renderOptical(scene, { sensorLocalM: [0, 0, up], illumination: { sunLocal: [0.5, 0, 0.8660254] }, sensor: { ifovRad: 6e-6, apertureDiameterM: 0.2, integrationS: 2e-4, fullWellElectrons: 1e6, readNoiseElectrons: 0, bits: 16, ...sensor } });
  const usual = seen({}), wide = seen({ apertureDiameterM: 0.4 }), long = seen({ integrationS: 8e-4 });
  near(usual.quality.integrationS, 2e-4, 1e-9);
  near(wide.radiometry.meanSignalElectrons / usual.radiometry.meanSignalElectrons, 4, 0.01);
  near(long.quality.contrastSnr / usual.quality.contrastSnr, 2, 0.01);
  assert.ok(long.quality.niirs! > usual.quality.niirs!);
  // Further off: fewer levels, and the same light on each detector.
  near(seen({}, 1e6).quality.niirs! - usual.quality.niirs!, -1, 0.02);
  near(electronRate({ ifovRad: 6e-6, apertureDiameterM: 0.2, efficiency: 0.5, bandwidthUm: 0.1 }, 0.56), Math.PI / 4 * 0.04 * 36e-12 * 0.05 * 0.56e-6 / (6.62607015e-34 * 299792458), 1e-6);
});

test("a wide slanted scene is made smaller rather than refused", () => {
  const { frame, sideM } = frameOf({ northUp: false }, [{ sensorLocalM: [2e7, 2e7, 2.4e7] } as unknown as Parameters<typeof frameOf>[1][number]], 20_000)!;
  assert.ok(sideM <= 20_000 && frame.widthM > 10_000);
});
