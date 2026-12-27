import { Box2, NoColorSpace, RepeatWrapping, SRGBColorSpace, Texture, TextureLoader, Vector2, type WebGLRenderer } from "three";

// The maps of the Earth and the Moon, up to 8192 × 4096. Handed to the GPU as they are, each stops
// the page for 200 to 600 ms: the browser unpacks the picture there and then, and copies 128 MB.
// Here it unpacks them off the main thread, and they go over in strips: one a frame, or as the app
// starts, when there is nothing to hold up, one after another.

/** Time a strip should take, ms. */
const STRIP_MS = 7;
/** Texels of the first strip, and the most and fewest of any: 128 rows and 8 of the widest map. */
const FIRST_TEXELS = 2 ** 19, MOST_TEXELS = 2 ** 20, LEAST_TEXELS = 2 ** 16;

/** Texels for the next strip, from how long the last took. */
export const nextStripTexels = (texels: number, tookMs: number): number => Math.min(MOST_TEXELS, texels * 2, Math.max(LEAST_TEXELS, texels * STRIP_MS / Math.max(tookMs, 0.1)));

const nextFrame = (): Promise<unknown> => new Promise(resolve => requestAnimationFrame(resolve));
/** Lets what is waiting have its turn, frames too. */
const nextTurn = (): Promise<unknown> => new Promise(resolve => { const { port1, port2 } = new MessageChannel(); port1.onmessage = () => { port1.close(); resolve(null); }; port2.postMessage(null); });

function prepare(texture: Texture, colour: boolean): Texture {
  // Surface normals and cloud coverage are data, not colour.
  texture.colorSpace = colour ? SRGBColorSpace : NoColorSpace;
  // Longitude wraps, so filtering across the antimeridian must too (see surfaceTexture).
  texture.wrapS = RepeatWrapping;
  // Keeps the ground sharp where it is seen at a slant, towards the limb and the horizon.
  texture.anisotropy = 8;
  return texture;
}

/** One map at a time goes over, so that several together take no more of a frame. */
let sending: Promise<unknown> = Promise.resolve();

async function sendInStrips(renderer: WebGLRenderer, bitmap: ImageBitmap, colour: boolean, starting: boolean): Promise<Texture | null> {
  const { width, height } = bitmap, texture = prepare(new Texture(bitmap), colour), strips = new Texture(bitmap);
  // The bitmap is upside down already; room for it and its smaller copies first, and nothing in it.
  texture.flipY = strips.flipY = false;
  texture.source.dataReady = false;
  texture.needsUpdate = true;
  renderer.initTexture(texture);
  const lost = (): boolean => renderer.getContext().isContextLost();
  for (let from = 0, texels = FIRST_TEXELS; from < height && !lost();) {
    const to = Math.min(height, from + Math.max(1, Math.round(texels / width))), start = performance.now();
    // The smaller copies are made with the last strip.
    texture.generateMipmaps = to === height;
    renderer.copyTextureToTexture(strips, texture, new Box2(new Vector2(0, from), new Vector2(width, to)), new Vector2(0, from));
    texels = nextStripTexels(texels, performance.now() - start);
    from = to;
    await (starting ? nextTurn() : nextFrame());
  }
  bitmap.close();
  // Its size is still asked for.
  texture.image = { width, height };
  if (!lost()) return texture;
  texture.dispose();
  return null;
}

/** A map ready to draw with, already on the GPU where the browser allows; null if it cannot be loaded. `starting`: sooner, at the cost of frames. */
export async function loadMap(renderer: WebGLRenderer, path: string, colour: boolean, starting = false): Promise<Texture | null> {
  try {
    const response = await fetch(path);
    if (!response.ok) return null;
    const bitmap = await createImageBitmap(await response.blob(), { imageOrientation: "flipY", colorSpaceConversion: "none", premultiplyAlpha: "none" });
    if (Math.max(bitmap.width, bitmap.height) <= renderer.capabilities.maxTextureSize) {
      const sent = sending.then(() => sendInStrips(renderer, bitmap, colour, starting));
      sending = sent.catch(() => null);
      return await sent;
    }
    bitmap.close();
  } catch { /* the plain way */ }
  return new Promise(resolve => new TextureLoader().load(path, texture => resolve(prepare(texture, colour)), undefined, () => resolve(null)));
}
