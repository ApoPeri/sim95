import {
  BufferAttribute, BufferGeometry, CanvasTexture, DataTexture, Group, NoColorSpace, RepeatWrapping, type Texture, TextureLoader, LineBasicMaterial, LineSegments, Matrix4, Mesh, type PerspectiveCamera,
  Points, PointsMaterial, Quaternion, ShaderMaterial, SphereGeometry, SRGBColorSpace, Vector2, Vector3 as ThreeVector3,
} from "three";
import { earthShadowRadiiM } from "../../core/environment/eclipse.ts";
import { earthMoonFrame, LAGRANGE_POINT_NAMES, lagrangePointsEci } from "../../core/environment/cr3bp.ts";
import { MOON_RADIUS_M, moonPositionEciM } from "../../core/environment/moon.ts";
import { sunPositionEciM } from "../../core/environment/sun.ts";
import { moonFixedAxesEci } from "../../core/frames/body-surface.ts";
import type { Vector3 } from "../../core/types.ts";
import type { TrailEnds } from "./trail-set.ts";
import { toRenderCoordinates } from "./render-frame.ts";

/**
 * The Moon, the Earth–Moon libration points, and the Earth–Moon rotating view.
 *
 * `group` lives in the viewer's ECI-aligned world group: the Moon and L1–L5 are
 * placed at their ECI positions every frame. In the rotating view the viewer
 * rotates that world group by `rotatingViewMatrix`, so the Earth–Moon line stays
 * fixed on screen. Trails in the rotating view cannot be a rigid rotation of
 * the ECI trail; `rotatingTrail` (added at scene root) holds each sample
 * rotated by the frame at its own time.
 */

const RENDER_SCALE_M = 6378137;
const moonVertexShader = /* glsl */ `
varying vec3 vNormalLocal;
varying vec3 vPositionLocal;
varying vec2 vUv;
void main() {
  vPositionLocal = position;
  vNormalLocal = normalize(position);
  vUv = uv;
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
}`;
const moonFragmentShader = /* glsl */ `
uniform sampler2D map;
uniform sampler2D normalMap;
uniform float normalStrength;
uniform vec3 sunLocal;
// The Earth's centre from the Moon's, and the size of its shadow at the Moon (umbra, penumbra), in mesh units.
uniform vec3 earthLocal;
uniform vec2 shadow;
varying vec3 vPositionLocal;
varying vec3 vNormalLocal;
varying vec2 vUv;
void main() {
  vec3 base = texture2D(map, vUv).rgb;
  vec3 up = normalize(vNormalLocal);
  // Tangent-space relief (R east, G north; tools/generate/make-moon-normal-map.mjs). Local +y is lunar north.
  vec3 east = normalize(cross(vec3(0.0, 1.0, 0.0), up) + vec3(1e-6, 0.0, 0.0));
  vec3 north = cross(up, east);
  vec3 relief = texture2D(normalMap, vUv).xyz * 2.0 - 1.0;
  vec3 shading = normalize(up + normalStrength * (relief.x * east + relief.y * north));
  // No atmosphere: a hard terminator from the geometric normal, crater walls lit by the relief normal.
  float facing = dot(up, sunLocal);
  float light = max(dot(shading, sunLocal), 0.0) * smoothstep(-0.02, 0.04, facing);
  // In the Earth's shadow only light bent through our air arrives: every sunset at once.
  vec3 fromEarth = vPositionLocal - earthLocal;
  float offAxis = length(fromEarth - sunLocal * dot(fromEarth, sunLocal));
  float sunShown = dot(fromEarth, sunLocal) < 0.0 ? smoothstep(shadow.x, shadow.y, offAxis) : 1.0;
  float depth = clamp(1.0 - offAxis / shadow.x, 0.0, 1.0);
  vec3 copper = mix(vec3(0.42, 0.20, 0.13), vec3(0.24, 0.062, 0.026), sqrt(depth));
  gl_FragColor = vec4(base * (0.02 + 1.05 * light * mix(copper, vec3(1.0), sunShown)), 1.0);
  #include <colorspace_fragment>
}`;

const PATCH_MAX_HEIGHT_M = 150_000;
const PATCH_RINGS = 96;
const PATCH_SPOKES = 96;

function createPatchMesh(material: ShaderMaterial): Mesh<BufferGeometry, ShaderMaterial> {
  const geometry = new BufferGeometry();
  const vertices = 1 + PATCH_RINGS * PATCH_SPOKES;
  geometry.setAttribute("position", new BufferAttribute(new Float32Array(vertices * 3), 3));
  geometry.setAttribute("uv", new BufferAttribute(new Float32Array(vertices * 2), 2));
  const index: number[] = [];
  for (let spoke = 0; spoke < PATCH_SPOKES; spoke += 1) {
    const next = (spoke + 1) % PATCH_SPOKES;
    // Bearings run clockwise seen from above, so triangles are listed the other way to face up.
    index.push(0, 1 + next, 1 + spoke);
    for (let ring = 0; ring < PATCH_RINGS - 1; ring += 1) {
      const a = 1 + ring * PATCH_SPOKES + spoke, b = 1 + ring * PATCH_SPOKES + next;
      const c = a + PATCH_SPOKES, d = b + PATCH_SPOKES;
      index.push(a, b, c, b, d, c);
    }
  }
  geometry.setIndex(index);
  const mesh = new Mesh(geometry, material);
  mesh.visible = false;
  mesh.frustumCulled = false;
  mesh.name = "moon-ground-patch";
  return mesh;
}

// Rings out to well past the horizon, spaced geometrically from about a metre. Texture
// coordinates follow SphereGeometry's (u from atan2(z, −x), v from the polar angle), kept
// continuous across the map's seam so the patch never shows a wrapped stripe.
function buildPatch(geometry: BufferGeometry, center: ThreeVector3, heightM: number, radiusRender: number): void {
  const horizonM = Math.sqrt(2 * MOON_RADIUS_M * heightM + heightM * heightM);
  const outerM = Math.min(1_000_000, 3 * horizonM + 20_000);
  const innerM = Math.max(0.5, heightM / 50);
  const helper = Math.abs(center.y) < 0.9 ? new ThreeVector3(0, 1, 0) : new ThreeVector3(1, 0, 0);
  const east = new ThreeVector3().crossVectors(helper, center).normalize();
  const north = new ThreeVector3().crossVectors(center, east);
  const positions = geometry.getAttribute("position") as BufferAttribute;
  const uvs = geometry.getAttribute("uv") as BufferAttribute;
  const centerU = Math.atan2(center.z, -center.x) / (2 * Math.PI);
  const direction = new ThreeVector3();
  const write = (vertex: number, d: ThreeVector3): void => {
    positions.setXYZ(vertex, d.x * radiusRender, d.y * radiusRender, d.z * radiusRender);
    let u = Math.atan2(d.z, -d.x) / (2 * Math.PI);
    u = centerU + (((u - centerU) % 1) + 1.5) % 1 - 0.5;
    uvs.setXY(vertex, u, 1 - Math.acos(Math.max(-1, Math.min(1, d.y))) / Math.PI);
  };
  write(0, center);
  for (let ring = 0; ring < PATCH_RINGS; ring += 1) {
    const delta = innerM * (outerM / innerM) ** (ring / (PATCH_RINGS - 1)) / MOON_RADIUS_M;
    for (let spoke = 0; spoke < PATCH_SPOKES; spoke += 1) {
      const bearing = 2 * Math.PI * spoke / PATCH_SPOKES;
      direction.copy(center).multiplyScalar(Math.cos(delta))
        .addScaledVector(north, Math.sin(delta) * Math.cos(bearing))
        .addScaledVector(east, Math.sin(delta) * Math.sin(bearing));
      write(1 + ring * PATCH_SPOKES + spoke, direction);
    }
  }
  positions.needsUpdate = true;
  uvs.needsUpdate = true;
  geometry.computeBoundingSphere();
}

/** Flat normal (no relief) until the LOLA normal map loads. */
function flatNormalTexture(): DataTexture {
  const texture = new DataTexture(new Uint8Array([128, 128, 255, 255]), 1, 1);
  texture.needsUpdate = true;
  return texture;
}

/**
 * NASA SVS CGI Moon Kit maps (app/public/textures/CREDITS.md): LROC colour and a LOLA-derived
 * normal map, both equirectangular with longitude 0 (the near side) at u = 0.5.
 */
function loadMoonMaps(detail: boolean, onLoad: (color: Texture, normal: Texture) => void): void {
  if (typeof document === "undefined") return;
  const load = (path: string): Promise<Texture> => new Promise((resolve, reject) => new TextureLoader().load(path, resolve, undefined, reject));
  // Startup uses 2K/1K maps (the 8K colour map alone blocked the page ~230 ms going to the GPU);
  // the full maps load once the Moon is big on screen.
  const [colorPath, normalPath] = detail ? ["textures/moon-color.jpg", "textures/moon-normal.jpg"] : ["textures/moon-color-2k.jpg", "textures/moon-normal-1k.jpg"];
  Promise.all([load(colorPath), load(normalPath)]).then(([color, normal]) => {
    color.colorSpace = SRGBColorSpace;
    normal.colorSpace = NoColorSpace;
    for (const texture of [color, normal]) { texture.wrapS = RepeatWrapping; texture.anisotropy = 8; }
    onLoad(color, normal);
  }).catch(() => { /* keep the procedural placeholder */ });
}

/** Placeholder grey Moon map (and fallback when the real maps cannot load): highland base, near-side maria, scattered craters. u = 0.5 faces Earth. */
function createMoonTexture(): CanvasTexture | null {
  if (typeof document === "undefined") return null;
  const canvas = document.createElement("canvas");
  canvas.width = 1024;
  canvas.height = 512;
  const g = canvas.getContext("2d");
  if (!g) return null;
  let seed = 0x5eed;
  const random = (): number => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296; };
  g.fillStyle = "#a3a29d";
  g.fillRect(0, 0, 1024, 512);
  // Maria: dark basalt plains concentrated on the near side (centre of the map).
  const maria: ReadonlyArray<readonly [number, number, number, number]> = [
    [0.47, 0.33, 0.07, 0.06], [0.53, 0.38, 0.05, 0.05], [0.56, 0.45, 0.06, 0.05], [0.44, 0.45, 0.05, 0.08],
    [0.40, 0.55, 0.09, 0.09], [0.36, 0.40, 0.05, 0.12], [0.58, 0.55, 0.04, 0.05], [0.50, 0.60, 0.04, 0.04],
    [0.62, 0.40, 0.03, 0.04], [0.30, 0.50, 0.03, 0.06], [0.75, 0.62, 0.02, 0.03],
  ];
  g.filter = "blur(6px)";
  for (const [u, v, ru, rv] of maria) {
    g.fillStyle = "rgba(80, 80, 78, 0.82)";
    g.beginPath();
    g.ellipse(u * 1024, v * 512, ru * 1024, rv * 512, random() * Math.PI, 0, Math.PI * 2);
    g.fill();
  }
  g.filter = "none";
  for (let i = 0; i < 900; i++) {
    const x = random() * 1024;
    const y = 30 + random() * 452;
    const r = 0.8 + random() ** 3 * 8;
    g.fillStyle = `rgba(60, 60, 58, ${0.15 + random() * 0.25})`;
    g.beginPath(); g.arc(x, y, r, 0, Math.PI * 2); g.fill();
    g.strokeStyle = `rgba(215, 214, 208, ${0.15 + random() * 0.3})`;
    g.lineWidth = Math.max(0.6, r * 0.18);
    g.beginPath(); g.arc(x - r * 0.12, y - r * 0.12, r, Math.PI * 0.9, Math.PI * 1.9); g.stroke();
  }
  const texture = new CanvasTexture(canvas);
  texture.colorSpace = SRGBColorSpace;
  return texture;
}

/** Physics 3×3 rotation (row-major, ECI → target axes) expressed in render axes (x, y, z) → (x, z, −y). */
function physicsRotationToRender(m: readonly number[], out: Matrix4): Matrix4 {
  const axis = [0, 2, 1] as const;
  const sign = [1, 1, -1] as const;
  const a = (row: 0 | 1 | 2, column: 0 | 1 | 2): number => sign[row] * sign[column] * m[axis[row] * 3 + axis[column]]!;
  return out.set(a(0, 0), a(0, 1), a(0, 2), 0, a(1, 0), a(1, 1), a(1, 2), 0, a(2, 0), a(2, 1), a(2, 2), 0, 0, 0, 0, 1);
}

export interface MoonOverlayOptions {
  readonly showMoon: boolean;
  readonly showLagrangePoints: boolean;
}

export class MoonOverlay {
  readonly group = new Group();
  /**
   * The Moon-fixed frame (IAU mean-Earth/polar-axis, as moon-orientation.ts): a child placed at
   * the Moon's centre and turned with it, whose local coordinates are toRenderCoordinates of
   * Moon-fixed metres. Overlays drawn on the lunar surface (sensor fields, coverage) go here.
   */
  readonly surface = new Group();
  readonly rotatingTrail = new LineSegments(new BufferGeometry(), new LineBasicMaterial({ vertexColors: true, transparent: true, opacity: 0.65, depthWrite: false }));
  readonly rotatingTrailEnds = new LineSegments(new BufferGeometry(), this.rotatingTrail.material);
  readonly moonRadiusRender = MOON_RADIUS_M / RENDER_SCALE_M;
  private readonly moon: Mesh<SphereGeometry, ShaderMaterial>;
  private readonly lagrange: Points<BufferGeometry, PointsMaterial>;
  private readonly labels = new Map<string, HTMLSpanElement>();
  private readonly basis = new Matrix4();
  private readonly inverse = new Quaternion();
  private readonly sun = new ThreeVector3();
  private readonly projected = new ThreeVector3();
  private readonly worldPoint = new ThreeVector3();
  private readonly moonWorld = new ThreeVector3();
  private readonly toPoint = new ThreeVector3();
  private readonly toCenter = new ThreeVector3();
  private readonly xAxis = new ThreeVector3();
  private readonly yAxis = new ThreeVector3();
  private readonly zAxis = new ThreeVector3();
  private lastTimeUnixS = Number.NaN;
  private disposed = false;
  // A finely divided piece of the Moon under a low camera (see updateGroundPatch).
  private readonly patch: Mesh<BufferGeometry, ShaderMaterial>;
  private patchCenter: ThreeVector3 | null = null;
  private patchHeight = 0;
  private readonly cameraLocal = new ThreeVector3();
  private detailRequested = false;
  private mapsLoaded = false;

  constructor(container: HTMLElement) {
    const texture = createMoonTexture();
    this.moon = new Mesh(new SphereGeometry(this.moonRadiusRender, 96, 48), new ShaderMaterial({
      uniforms: { map: { value: texture }, normalMap: { value: flatNormalTexture() }, normalStrength: { value: 0 }, sunLocal: { value: new ThreeVector3(1, 0, 0) }, earthLocal: { value: new ThreeVector3(1, 0, 0) }, shadow: { value: new Vector2(1, 2) } },
      vertexShader: moonVertexShader,
      fragmentShader: moonFragmentShader,
    }));
    this.moon.name = "moon";
    this.patch = createPatchMesh(this.moon.material);
    this.moon.add(this.patch);
    loadMoonMaps(false, (color, normal) => this.applyMaps(color, normal));
    const geometry = new BufferGeometry();
    geometry.setAttribute("position", new BufferAttribute(new Float32Array(LAGRANGE_POINT_NAMES.length * 3), 3));
    this.lagrange = new Points(geometry, new PointsMaterial({ color: "#ffd166", size: 7, sizeAttenuation: false, depthWrite: false }));
    this.lagrange.frustumCulled = false;
    this.rotatingTrail.frustumCulled = false;
    this.rotatingTrail.visible = false;
    this.rotatingTrailEnds.frustumCulled = false;
    this.rotatingTrailEnds.visible = false;
    this.group.add(this.moon, this.lagrange, this.surface);
    for (const name of LAGRANGE_POINT_NAMES) {
      const element = document.createElement("span");
      element.className = "axis-label lagrange-label";
      element.textContent = name;
      element.style.cssText = "position:absolute;pointer-events:none;color:#ffd166;font:10px monospace;transform:translate(5px,-50%);";
      element.setAttribute("aria-hidden", "true");
      element.hidden = true;
      container.append(element);
      this.labels.set(name, element);
    }
  }

  /** The Moon's picture and slope maps, once they have loaded. */
  get maps(): { readonly color: Texture; readonly normal: Texture } | null { return this.mapsLoaded ? { color: this.moon.material.uniforms.map!.value as Texture, normal: this.moon.material.uniforms.normalMap!.value as Texture } : null; }
  /** What the Moon and the ground under a low camera are drawn with. */
  get material(): ShaderMaterial { return this.moon.material; }

  /**
   * Under a camera within PATCH_MAX_HEIGHT_M of the Moon, a fine cap of the true sphere: the
   * 96×48 mesh's facets sag up to ~4 km inside the surface, which from a lunar ground view
   * would leave the horizon kilometres too low. `cameraWorld` is the camera's world position.
   */
  updateGroundPatch(cameraWorld: ThreeVector3): void {
    if (!this.moon.visible) { this.patch.visible = false; return; }
    this.moon.updateMatrixWorld(true);
    const local = this.moon.worldToLocal(this.cameraLocal.copy(cameraWorld));
    const heightM = (local.length() - this.moonRadiusRender) * RENDER_SCALE_M;
    if (!(heightM < PATCH_MAX_HEIGHT_M)) { this.patch.visible = false; this.patchCenter = null; return; }
    this.patch.visible = true;
    const height = Math.max(heightM, 1);
    const center = local.clone().normalize();
    const movedM = this.patchCenter ? this.patchCenter.angleTo(center) * MOON_RADIUS_M : Infinity;
    if (this.patchCenter && movedM < Math.max(1, 0.1 * height) && Math.abs(height - this.patchHeight) < 0.1 * height) return;
    this.patchCenter = center;
    this.patchHeight = height;
    buildPatch(this.patch.geometry, center, height, this.moonRadiusRender);
  }

  /** Moon centre in render coordinates of the ECI-aligned world group. */
  moonRenderPosition(timeUnixS: number): ThreeVector3 {
    return new ThreeVector3(...toRenderCoordinates(moonPositionEciM(timeUnixS)));
  }

  /** World-group rotation that maps ECI render axes to Earth–Moon rotating render axes. */
  rotatingViewMatrix(timeUnixS: number, out: Matrix4): Matrix4 {
    const frame = earthMoonFrame(timeUnixS);
    return physicsRotationToRender([...frame.xAxis, ...frame.yAxis, ...frame.zAxis], out);
  }

  update(timeUnixS: number, options: MoonOverlayOptions): void {
    this.moon.visible = options.showMoon;
    this.lagrange.visible = options.showLagrangePoints;
    const surfaceShown = this.surface.children.some(child => child.visible);
    if (!options.showMoon && !options.showLagrangePoints && !surfaceShown) return;
    if (timeUnixS === this.lastTimeUnixS) return;
    this.lastTimeUnixS = timeUnixS;
    const moonM = moonPositionEciM(timeUnixS);
    this.moon.position.set(...toRenderCoordinates(moonM));
    // The IAU Moon-fixed frame. The sphere's texture is equirectangular with longitude 0 at
    // local +x, east toward local −z and north along local +y, so local (x, y, z) holds the
    // Moon-fixed (X, Z, −Y): the same axis swap as toRenderCoordinates, which makes craters
    // sit under landers and overlays placed in Moon-fixed coordinates.
    const [fixedX, fixedY, fixedZ] = moonFixedAxesEci(timeUnixS);
    this.xAxis.set(...toRenderCoordinates(fixedX)).normalize();
    this.yAxis.set(...toRenderCoordinates(fixedZ)).normalize();
    this.zAxis.set(...toRenderCoordinates(fixedY)).normalize().negate();
    this.basis.makeBasis(this.xAxis, this.yAxis, this.zAxis);
    this.moon.quaternion.setFromRotationMatrix(this.basis);
    this.surface.position.copy(this.moon.position);
    this.surface.quaternion.copy(this.moon.quaternion);
    const sunM = sunPositionEciM(timeUnixS);
    this.sun.set(...toRenderCoordinates([sunM[0] - moonM[0], sunM[1] - moonM[1], sunM[2] - moonM[2]])).normalize();
    this.inverse.copy(this.moon.quaternion).invert();
    (this.moon.material.uniforms.sunLocal!.value as ThreeVector3).copy(this.sun).applyQuaternion(this.inverse);
    (this.moon.material.uniforms.earthLocal!.value as ThreeVector3).copy(this.moon.position).negate().applyQuaternion(this.inverse);
    const { umbraM, penumbraM } = earthShadowRadiiM(Math.hypot(...moonM), Math.hypot(...sunM));
    (this.moon.material.uniforms.shadow!.value as Vector2).set(umbraM / RENDER_SCALE_M, penumbraM / RENDER_SCALE_M);
    const points = lagrangePointsEci(timeUnixS);
    const positions = this.lagrange.geometry.getAttribute("position") as BufferAttribute;
    LAGRANGE_POINT_NAMES.forEach((name, index) => positions.setXYZ(index, ...toRenderCoordinates(points[name])));
    positions.needsUpdate = true;
  }

  /** The per-frame pieces joining each rotating trail to its exact window edges. */
  updateRotatingTrailEnds(ends: readonly TrailEnds[] | undefined, colorOf: (trail: TrailEnds) => { r: number; g: number; b: number }): void {
    const vertices = (ends ?? []).reduce((count, item) => count + item.pairs.length * 2, 0);
    const geometry = this.rotatingTrailEnds.geometry;
    let positions = geometry.getAttribute("position") as BufferAttribute | undefined;
    let colors = geometry.getAttribute("color") as BufferAttribute | undefined;
    if (!positions || positions.count < vertices) {
      const capacity = 2 ** Math.ceil(Math.log2(Math.max(2, vertices)));
      positions = new BufferAttribute(new Float32Array(capacity * 3), 3);
      colors = new BufferAttribute(new Float32Array(capacity * 3), 3);
      geometry.setAttribute("position", positions);
      geometry.setAttribute("color", colors);
    }
    let vertex = 0;
    for (const item of ends ?? []) {
      const color = colorOf(item);
      for (const pair of item.pairs) {
        for (const point of pair) {
          positions.setXYZ(vertex, ...this.rotatedRender(point.eci, point.t));
          colors!.setXYZ(vertex, color.r, color.g, color.b);
          vertex += 1;
        }
      }
    }
    positions.needsUpdate = true;
    colors!.needsUpdate = true;
    geometry.setDrawRange(0, vertex);
  }

  /** An ECI point (m) in the rotating view at its own time: each sample rotated by the Earth–Moon frame then. */
  rotatedRender(point: Vector3, time: number): Vector3 {
    const f = earthMoonFrame(time);
    const dot = (a: Vector3): number => a[0] * point[0] + a[1] * point[1] + a[2] * point[2];
    return toRenderCoordinates([dot(f.xAxis), dot(f.yAxis), dot(f.zAxis)]);
  }


  private applyMaps(color: Texture, normal: Texture): void {
    const uniforms = this.moon.material.uniforms;
    if (this.disposed) { color.dispose(); normal.dispose(); return; }
    (uniforms.map!.value as Texture | null)?.dispose();
    (uniforms.normalMap!.value as Texture).dispose();
    uniforms.map!.value = color;
    uniforms.normalMap!.value = normal;
    this.mapsLoaded = true;
    // True slopes at ~2.7 km per texel are gentle; exaggerate so relief reads at globe scale.
    uniforms.normalStrength!.value = 3;
  }

  placeLabels(camera: PerspectiveCamera, width: number, height: number): void {
    const positions = this.lagrange.geometry.getAttribute("position") as BufferAttribute;
    this.moon.getWorldPosition(this.moonWorld);
    // Load the full maps once the Moon is more than ~400 px across: on a 2x screen the 2K map turns soft there.
    if (!this.detailRequested && this.moon.visible) {
      const distance = this.moonWorld.distanceTo(camera.position);
      const pixels = 2 * this.moonRadiusRender / Math.max(distance, 1e-9) / (2 * Math.tan(camera.fov * Math.PI / 360)) * height;
      if (pixels > 400) { this.detailRequested = true; loadMoonMaps(true, (color, normal) => this.applyMaps(color, normal)); }
    }
    LAGRANGE_POINT_NAMES.forEach((name, index) => {
      const label = this.labels.get(name)!;
      if (!this.lagrange.visible) { label.hidden = true; return; }
      this.worldPoint.set(positions.getX(index), positions.getY(index), positions.getZ(index)).applyMatrix4(this.group.matrixWorld);
      this.projected.copy(this.worldPoint).project(camera);
      const occluded = this.occludedBy(camera.position, this.worldPoint, this.origin, 1)
        || (this.moon.visible && this.occludedBy(camera.position, this.worldPoint, this.moonWorld, this.moonRadiusRender));
      label.hidden = occluded || !(this.projected.z >= -1 && this.projected.z <= 1 && Math.abs(this.projected.x) < 0.96 && Math.abs(this.projected.y) < 0.94);
      label.style.left = `${(this.projected.x + 1) * width / 2}px`;
      label.style.top = `${(1 - this.projected.y) * height / 2}px`;
    });
  }

  private readonly origin = new ThreeVector3();

  /** True when a sphere lies on the segment from the camera to the point. */
  private occludedBy(cameraPosition: ThreeVector3, point: ThreeVector3, center: ThreeVector3, radius: number): boolean {
    const segment = this.toPoint.subVectors(point, cameraPosition);
    const length = segment.length();
    segment.divideScalar(length);
    const along = this.toCenter.subVectors(center, cameraPosition).dot(segment);
    if (along <= 0 || along >= length) return false;
    return this.toCenter.lengthSq() - along * along < radius * radius;
  }

  dispose(): void {
    for (const label of this.labels.values()) label.remove();
    this.labels.clear();
    this.disposed = true;
    this.moon.material.uniforms.map?.value?.dispose();
    this.moon.material.uniforms.normalMap?.value?.dispose();
    this.patch.geometry.dispose();
    for (const object of [this.moon, this.lagrange, this.rotatingTrail, this.rotatingTrailEnds]) {
      object.geometry.dispose();
      (object.material as { dispose(): void }).dispose();
    }
  }
}
