import { RELIEF_HEIGHT, RELIEF_WIDTH, solveRelief } from "./lunar-relief.ts";

/** Takes the slope map's address, answers with the heights' buffer or an error message. */
self.addEventListener("message", (event: MessageEvent<string>) => {
  void (async () => {
    const response = await fetch(event.data);
    if (!response.ok) throw new Error(`the slope map answered ${response.status}`);
    // The map holds slopes, not colours: no colour management.
    const image = await createImageBitmap(await response.blob(), { colorSpaceConversion: "none", premultiplyAlpha: "none", resizeWidth: RELIEF_WIDTH, resizeHeight: RELIEF_HEIGHT });
    const canvas = new OffscreenCanvas(RELIEF_WIDTH, RELIEF_HEIGHT), pen = canvas.getContext("2d")!;
    pen.drawImage(image, 0, 0);
    const heights = solveRelief(pen.getImageData(0, 0, RELIEF_WIDTH, RELIEF_HEIGHT).data, RELIEF_WIDTH, RELIEF_HEIGHT);
    postMessage(heights.buffer, { transfer: [heights.buffer] });
  })().catch((error: unknown) => postMessage(error instanceof Error ? error.message : String(error)));
});
