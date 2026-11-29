import { BufferAttribute, BufferGeometry, CanvasTexture, Color, LinearFilter, LinearMipmapLinearFilter, LineBasicMaterial, LineSegments, RepeatWrapping, ShaderMaterial, SRGBColorSpace, type Texture } from "three";
import { geodeticToEcef } from "../../core/frames/geodesy.ts";
import { toRenderCoordinates } from "./render-frame.ts";
import type { MapTheme } from "../../core/study/study.ts";

export type { MapTheme };

/**
 * The stylized map themes. "natural" is the photographic globe (Natural Earth III imagery, lit by
 * the Sun); the others are flat vector maps built from the Natural Earth 1:50m land, coastline and
 * country-border data in web/public/maps/world-50m.json (see tools/generate/make-world-map.mjs).
 */
export interface MapThemeStyle {
  /** Scene background behind the globe. */
  readonly background: string;
  readonly ocean: string;
  readonly land: string;
  readonly coastline: { readonly color: string; readonly opacity: number };
  readonly borders: { readonly color: string; readonly opacity: number };
  /** Lat/lon graticule: grid, equator, prime meridian. */
  readonly graticule: readonly [string, string, string];
  /** Colour the globe's edge fades to (a thin outline on the limb). */
  readonly rim: string;
  readonly rimStrength: number;
  /** Phosphor bloom drawn into the surface texture around coastlines and borders, px. */
  readonly glow: number;
  /** CRT scanline strength, 0 for none. */
  readonly scanlines: number;
  /** How sensor cones and footprints are drawn on this map (DEFAULT_SENSOR_STYLE if absent). */
  readonly sensors?: SensorStyle;
  /** How network links and routed chains are drawn on this map (DEFAULT_LINK_STYLE if absent). */
  readonly links?: LinkStyle;
}

/** Darkening applied to overlay colours on a light map so they read against it. */
export interface InkStyle {
  /** Cap on sRGB HSL lightness, null to draw colours as given. */
  readonly inkLightness: number | null;
  /** Floor on HSL saturation when inking, so pastel colours keep their hue. */
  readonly inkSaturation: number;
  /**
   * Optional cap on relative luminance (linear, 0..1). HSL lightness alone leaves yellows and
   * cyans far brighter to the eye than blues; this evens hues out for thin lines.
   */
  readonly inkLuminance?: number;
}

/**
 * Sensor drawing. On a dark map the cones glow (additive) and their edges are lightened; additive
 * blending can only brighten, so on a light map it vanishes: there the cones are a normal tinted
 * fill and every sensor colour is darkened to an ink.
 */
export interface SensorStyle extends InkStyle {
  readonly blend: "additive" | "normal";
  readonly fillOpacity: number;
  readonly edgeOpacity: number;
  /** Mix of white into the footprint edge: 0.5 lightens it on a dark map, 0 keeps the ink. */
  readonly edgeHighlight: number;
}

/**
 * Network link drawing: the mesh lines, and the routed chain drawn over them. On a dark map the
 * chain's relays, packets and hop labels are lightened toward white; on a light map they are
 * darkened toward black instead, by `highlightScale` times the usual amount.
 */
export interface LinkStyle extends InkStyle {
  readonly opacity: number;
  /** Mesh opacity while a routed chain is on screen, so the route reads over it. */
  readonly chainActiveOpacity: number;
  readonly highlight: string;
  readonly highlightScale: number;
}

export const DEFAULT_SENSOR_STYLE: SensorStyle = { blend: "additive", fillOpacity: 0.1, edgeOpacity: 0.9, edgeHighlight: 0.5, inkLightness: null, inkSaturation: 0 };
export const DEFAULT_LINK_STYLE: LinkStyle = { opacity: 0.7, chainActiveOpacity: 0.4, highlight: "#ffffff", highlightScale: 1, inkLightness: null, inkSaturation: 0 };

/** A colour as drawn under `style`: unchanged, or darkened to a readable ink. */
export function inkColor(color: Color, style: InkStyle, out: Color): Color {
  out.copy(color);
  if (style.inkLightness === null) return out;
  const hsl = { h: 0, s: 0, l: 0 };
  // In sRGB, so the lightness cap matches what the eye sees (three's default is linear).
  out.getHSL(hsl, SRGBColorSpace);
  // Greys stay grey: only colours with a real hue get the saturation floor.
  const saturation = hsl.s < 0.05 ? hsl.s : Math.max(hsl.s, style.inkSaturation);
  out.setHSL(hsl.h, saturation, Math.min(hsl.l, style.inkLightness), SRGBColorSpace);
  const luminance = 0.2126 * out.r + 0.7152 * out.g + 0.0722 * out.b;
  if (style.inkLuminance !== undefined && luminance > style.inkLuminance) out.multiplyScalar(style.inkLuminance / luminance);
  return out;
}

export const MAP_THEME_STYLES: Readonly<Record<Exclude<MapTheme, "natural">, MapThemeStyle>> = {
  phosphor: {
    background: "#000300",
    ocean: "#010802",
    land: "#06260e",
    coastline: { color: "#4dff7a", opacity: 0.95 },
    borders: { color: "#2fd85a", opacity: 0.7 },
    graticule: ["#0f6a28", "#2fbf55", "#2fbf55"],
    rim: "#3dff6e",
    rimStrength: 0.9,
    glow: 6,
    scanlines: 0.18,
  },
  paper: {
    background: "#ffffff",
    ocean: "#f3f4f6",
    land: "#c4c6ca",
    coastline: { color: "#8e9196", opacity: 0.9 },
    borders: { color: "#ffffff", opacity: 1 },
    graticule: ["#d9dbdf", "#b5b8bd", "#b5b8bd"],
    rim: "#9a9da3",
    rimStrength: 1,
    glow: 0,
    scanlines: 0,
    sensors: { blend: "normal", fillOpacity: 0.25, edgeOpacity: 1, edgeHighlight: 0, inkLightness: 0.34, inkSaturation: 0.6 },
    links: { opacity: 0.9, chainActiveOpacity: 0.45, highlight: "#000000", highlightScale: 0.5, inkLightness: 0.4, inkSaturation: 0.65, inkLuminance: 0.12 },
  },
};

/** Flat paths of [lon, lat, lon, lat, ...] in degrees. */
export interface WorldMap {
  readonly land: readonly (readonly number[])[];
  readonly coastline: readonly (readonly number[])[];
  readonly borders: readonly (readonly number[])[];
}

let worldMap: Promise<WorldMap | null> | null = null;

/** The vector world map, fetched once; null if it cannot be loaded. */
export function loadWorldMap(): Promise<WorldMap | null> {
  worldMap ??= fetch(new URL("maps/world-50m.json", document.baseURI))
    .then(response => response.ok ? response.json() as Promise<WorldMap> : null)
    .catch(() => null);
  return worldMap;
}

const TEXTURE_WIDTH = 8192;
const TEXTURE_HEIGHT = 4096;

/** An equirectangular surface texture for a theme: ocean, filled land, and any phosphor bloom. */
export function themeTexture(style: MapThemeStyle, map: WorldMap): Texture {
  const canvas = document.createElement("canvas");
  canvas.width = TEXTURE_WIDTH;
  canvas.height = TEXTURE_HEIGHT;
  const g = canvas.getContext("2d")!;
  const x = (lon: number): number => (lon + 180) / 360 * TEXTURE_WIDTH;
  const y = (lat: number): number => (90 - lat) / 180 * TEXTURE_HEIGHT;
  const trace = (paths: readonly (readonly number[])[], close: boolean): void => {
    for (const path of paths) {
      g.moveTo(x(path[0]!), y(path[1]!));
      for (let index = 2; index < path.length; index += 2) g.lineTo(x(path[index]!), y(path[index + 1]!));
      if (close) g.closePath();
    }
  };
  g.fillStyle = style.ocean;
  g.fillRect(0, 0, TEXTURE_WIDTH, TEXTURE_HEIGHT);
  g.beginPath();
  trace(map.land, true);
  g.fillStyle = style.land;
  g.fill("evenodd");
  if (style.glow > 0) {
    // Phosphor bloom: the vector lines on the globe are one pixel wide, so the soft halo around
    // them lives in the texture, where it scales with the view like the land does.
    g.lineJoin = "round";
    g.shadowColor = style.coastline.color;
    g.shadowBlur = style.glow * 2;
    for (const [paths, line] of [[map.coastline, style.coastline], [map.borders, style.borders]] as const) {
      g.beginPath();
      trace(paths, false);
      g.strokeStyle = line.color;
      g.globalAlpha = 0.35 * line.opacity;
      g.lineWidth = style.glow * 0.5;
      g.stroke();
    }
    g.globalAlpha = 1;
    g.shadowBlur = 0;
  }
  const texture = new CanvasTexture(canvas);
  texture.colorSpace = SRGBColorSpace;
  texture.wrapS = RepeatWrapping;
  texture.minFilter = LinearMipmapLinearFilter;
  texture.magFilter = LinearFilter;
  texture.anisotropy = 8;
  return texture;
}

/** Longest step between line vertices before it is split, so chords stay above the globe, degrees. */
const MAX_STEP_DEG = 0.5;

/** Map paths as line segments on the ellipsoid (render coordinates), split into short chords. */
export function mapLineGeometry(paths: readonly (readonly number[])[]): BufferGeometry {
  const out: number[] = [];
  const point = (lon: number, lat: number): void => {
    out.push(...toRenderCoordinates(geodeticToEcef({ latitudeRad: lat * Math.PI / 180, longitudeRad: lon * Math.PI / 180, heightM: 0 })));
  };
  for (const path of paths) {
    for (let index = 2; index < path.length; index += 2) {
      const lon0 = path[index - 2]!, lat0 = path[index - 1]!, lon1 = path[index]!, lat1 = path[index + 1]!;
      const steps = Math.max(1, Math.ceil(Math.max(Math.abs(lon1 - lon0), Math.abs(lat1 - lat0)) / MAX_STEP_DEG));
      for (let step = 0; step < steps; step += 1) {
        point(lon0 + (lon1 - lon0) * step / steps, lat0 + (lat1 - lat0) * step / steps);
        point(lon0 + (lon1 - lon0) * (step + 1) / steps, lat0 + (lat1 - lat0) * (step + 1) / steps);
      }
    }
  }
  const geometry = new BufferGeometry();
  geometry.setAttribute("position", new BufferAttribute(new Float32Array(out), 3));
  return geometry;
}

export function mapLines(paths: readonly (readonly number[])[], line: { readonly color: string; readonly opacity: number }): LineSegments<BufferGeometry, LineBasicMaterial> {
  const lines = new LineSegments(mapLineGeometry(paths), new LineBasicMaterial({ color: line.color, transparent: true, opacity: line.opacity, depthWrite: false }));
  lines.frustumCulled = false;
  return lines;
}

/** The unlit globe material for a stylized theme: the map texture, a limb outline and optional scanlines. */
export function themeMaterial(style: MapThemeStyle, texture: Texture, surfaceShader: string): ShaderMaterial {
  return new ShaderMaterial({
    uniforms: {
      mapTexture: { value: texture },
      rimColor: { value: new Color(style.rim) },
      rimStrength: { value: style.rimStrength },
      scanlines: { value: style.scanlines },
    },
    vertexShader: `
varying vec3 vModelNormal;
varying vec3 vViewNormal;
varying vec3 vViewPosition;
void main() {
    vModelNormal = normalize(normal);
    vViewNormal = normalize(normalMatrix * normal);
    vec4 mvPosition = modelViewMatrix * vec4(position, 1.0);
    vViewPosition = -mvPosition.xyz;
    gl_Position = projectionMatrix * mvPosition;
}`,
    fragmentShader: `
uniform sampler2D mapTexture;
uniform vec3 rimColor;
uniform float rimStrength;
uniform float scanlines;
varying vec3 vModelNormal;
varying vec3 vViewNormal;
varying vec3 vViewPosition;
${surfaceShader}
void main() {
    vec3 color = surfaceTexture(mapTexture, surfaceUv(normalize(vModelNormal))).rgb;
    gl_FragColor = vec4(color, 1.0);
    #include <colorspace_fragment>
    // A thin outline on the limb, so the globe reads against any background.
    float facing = abs(dot(normalize(vViewNormal), normalize(vViewPosition)));
    float edge = 1.0 - smoothstep(0.0, 0.12 + 0.6 * fwidth(facing), facing);
    gl_FragColor.rgb = mix(gl_FragColor.rgb, rimColor, edge * rimStrength);
    if (scanlines > 0.0) gl_FragColor.rgb *= 1.0 - scanlines * step(0.5, fract(gl_FragCoord.y * 0.5));
}`,
    polygonOffset: true,
    polygonOffsetFactor: 1,
    polygonOffsetUnits: 1,
  });
}
