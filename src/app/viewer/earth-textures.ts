import { CanvasTexture, LinearFilter, NoColorSpace, RepeatWrapping, SRGBColorSpace, Texture, TextureLoader } from "three";

const WIDTH = 1024;
const HEIGHT = 512;

function toRgb(hex: string): [number, number, number] {
  const value = parseInt(hex.slice(1), 16);
  return [(value >> 16) & 0xff, (value >> 8) & 0xff, value & 0xff];
}

function mix(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

function landValue(lon: number, lat: number): number {
  let value = 0;
  value += 0.35 * Math.sin(lon * 1.2 + 0.3) * Math.sin(lat * 1.1 - 0.2);
  value += 0.25 * Math.sin(lon * 2.7 - 1.1) * Math.sin(lat * 2.3 + 0.7);
  value += 0.20 * Math.sin(lon * 4.1 + 2.0) * Math.sin(lat * 3.8 - 1.4);
  value += 0.15 * Math.sin(lon * 6.5 - 2.5) * Math.sin(lat * 6.2 + 2.8);
  value += 0.10 * Math.sin(lon * 10.0 + 3.0) * Math.sin(lat * 9.5 - 2.0);
  value += 0.08 * Math.cos(lat * 0.9) * Math.sin(lon * 0.7 + 0.5);
  return (value + 0.45) / 1.35;
}

function generateTextures(): { day: CanvasTexture; night: CanvasTexture } {
  const dayCanvas = document.createElement("canvas");
  const nightCanvas = document.createElement("canvas");
  dayCanvas.width = WIDTH;
  dayCanvas.height = HEIGHT;
  nightCanvas.width = WIDTH;
  nightCanvas.height = HEIGHT;
  const dayCtx = dayCanvas.getContext("2d")!;
  const nightCtx = nightCanvas.getContext("2d")!;
  const dayData = dayCtx.createImageData(WIDTH, HEIGHT);
  const nightData = nightCtx.createImageData(WIDTH, HEIGHT);

  const ocean = toRgb("#1a4d7a");
  const deepOcean = toRgb("#12375c");
  const landLow = toRgb("#2d6a4f");
  const landHigh = toRgb("#5c4e36");
  const sand = toRgb("#d4c59a");
  const ice = toRgb("#f0f8ff");
  const nightOcean = toRgb("#02050a");
  const nightLand = toRgb("#0a0f05");
  const city = toRgb("#ffd166");

  for (let y = 0; y < HEIGHT; y += 1) {
    const v = y / (HEIGHT - 1);
    const lat = (0.5 - v) * Math.PI;
    for (let x = 0; x < WIDTH; x += 1) {
      const u = x / WIDTH;
      const lon = -Math.PI + u * 2 * Math.PI;
      const value = landValue(lon, lat);
      const polar = Math.abs(lat) > 1.05 ? (Math.abs(lat) - 1.05) / 0.52 : 0;
      const coastal = Math.abs(value - 0.55) < 0.08;
      const isLand = value > 0.55;
      const isIce = polar > 0.35 || (Math.abs(lat) > 1.0 && Math.random() > 0.7);
      const index = (y * WIDTH + x) * 4;

      let r = 0, g = 0, b = 0;
      if (isIce && isLand) {
        r = ice[0]; g = ice[1]; b = ice[2];
      } else if (isLand) {
        const elevation = Math.max(0, Math.min(1, (value - 0.55) * 2.5 + Math.sin(lat * 3) * 0.1));
        r = mix(landLow[0], landHigh[0], elevation);
        g = mix(landLow[1], landHigh[1], elevation);
        b = mix(landLow[2], landHigh[2], elevation);
        if (elevation < 0.15 && lat > -0.35 && lat < 0.45) {
          r = mix(r, sand[0], 0.6);
          g = mix(g, sand[1], 0.6);
          b = mix(b, sand[2], 0.6);
        }
      } else {
        const depth = Math.max(0, Math.min(1, 0.7 - value * 0.6));
        r = mix(ocean[0], deepOcean[0], depth);
        g = mix(ocean[1], deepOcean[1], depth);
        b = mix(ocean[2], deepOcean[2], depth);
      }

      if (coastal && !isLand) {
        r = mix(r, sand[0], 0.35);
        g = mix(g, sand[1], 0.35);
        b = mix(b, sand[2], 0.35);
      }

      dayData.data[index] = r;
      dayData.data[index + 1] = g;
      dayData.data[index + 2] = b;
      dayData.data[index + 3] = 255;

      if (isLand) {
        r = nightLand[0];
        g = nightLand[1];
        b = nightLand[2];
        if (Math.random() < 0.05 * (value - 0.4)) {
          const intensity = 0.6 + Math.random() * 0.4;
          r = Math.min(255, city[0] * intensity + nightLand[0] * (1 - intensity));
          g = Math.min(255, city[1] * intensity + nightLand[1] * (1 - intensity));
          b = Math.min(255, city[2] * intensity + nightLand[2] * (1 - intensity));
        }
      } else {
        r = nightOcean[0];
        g = nightOcean[1];
        b = nightOcean[2];
      }
      if (polar > 0.5) {
        r = mix(r, ice[0], 0.3);
        g = mix(g, ice[1], 0.3);
        b = mix(b, ice[2], 0.3);
      }
      nightData.data[index] = r;
      nightData.data[index + 1] = g;
      nightData.data[index + 2] = b;
      nightData.data[index + 3] = 255;
    }
  }

  dayCtx.putImageData(dayData, 0, 0);
  nightCtx.putImageData(nightData, 0, 0);

  const day = new CanvasTexture(dayCanvas);
  const night = new CanvasTexture(nightCanvas);
  for (const texture of [day, night]) {
    texture.colorSpace = SRGBColorSpace;
    texture.generateMipmaps = false;
    texture.minFilter = LinearFilter;
    texture.magFilter = LinearFilter;
  }
  return { day, night };
}

function loadTexture(path: string): Promise<Texture | null> {
  return new Promise((resolve) => {
    new TextureLoader().load(path, resolve, undefined, () => resolve(null));
  });
}

export interface EarthTextures {
  readonly day: Texture;
  readonly night: Texture;
  readonly normal?: Texture;
}

function prepare(texture: Texture, colour: boolean): Texture {
  // Surface normals and cloud coverage are data, not colour.
  texture.colorSpace = colour ? SRGBColorSpace : NoColorSpace;
  // Longitude wraps, so filtering across the antimeridian must too (see surfaceTexture).
  texture.wrapS = RepeatWrapping;
  // Keeps the ground sharp where it is seen at a slant, towards the limb and the horizon.
  texture.anisotropy = 8;
  return texture;
}

// The Earth maps (see app/public/textures/CREDITS.md). They are plain
// north-up equirectangular images: the globe shader derives their UV from the surface
// normal, so no mirrored repeat/offset is involved. The day map is cloudless; clouds are
// the separate layer on the cloud shell, toggled by the toolbar checkbox.
//
// Startup uses 4K colour maps and a 2K normal map: sending an 8K map to the GPU blocks the
// page for about 200 ms each, which made the first frames freeze for most of a second. The 8K
// maps (loadEarthDetail) replace them once the camera is close enough to see the difference,
// and the cloud map (loadCloudTexture) loads the first time clouds are turned on.
export async function loadEarthTextures(): Promise<EarthTextures> {
  const [day, night, normal] = await Promise.all([
    loadTexture("textures/earth-day-4k.webp"),
    loadTexture("textures/earth-night-4k.webp"),
    loadTexture("textures/earth-normal-2k.webp"),
  ]);
  const textures = day && night ? { day, night } : generateTextures();
  prepare(textures.day, true);
  prepare(textures.night, true);
  return { ...textures, ...(normal ? { normal: prepare(normal, false) } : {}) };
}

/** The full-resolution Earth maps (8K colour, 4K normal), or null if any cannot be loaded. */
export async function loadEarthDetail(): Promise<Required<EarthTextures> | null> {
  const [day, night, normal] = await Promise.all([
    loadTexture("textures/earth-day.webp"),
    loadTexture("textures/earth-night.webp"),
    loadTexture("textures/earth-normal.webp"),
  ]);
  if (!day || !night || !normal) { for (const texture of [day, night, normal]) texture?.dispose(); return null; }
  return { day: prepare(day, true), night: prepare(night, true), normal: prepare(normal, false) };
}

/** The 8K cloud map, or null if it cannot be loaded. */
export async function loadCloudTexture(): Promise<Texture | null> {
  const clouds = await loadTexture("textures/earth-clouds.webp");
  return clouds ? prepare(clouds, false) : null;
}
