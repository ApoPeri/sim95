// The film look: attaches to a running OrbitViewer and draws its scene as a camera would see it.
// The viewer keeps doing what it does (time, frames, camera, objects); this replaces its painted
// Earth, Moon and sky with sky-shader.ts, renders in linear HDR, gathers several moments per frame
// (motion blur and edges as smooth as film), and develops the result: bloom, tone curve, grain.
import { AdditiveBlending, AlwaysDepth, BufferAttribute, BufferGeometry, ClampToEdgeWrapping, CustomBlending, DataTexture, DepthTexture, DynamicDrawUsage, FloatType, HalfFloatType, InstancedBufferAttribute, InstancedBufferGeometry, LinearFilter, LinearMipmapLinearFilter, LinearSRGBColorSpace, Matrix3, Matrix4, Mesh, NoColorSpace, OneFactor, OrthographicCamera, PlaneGeometry, Points, Quaternion, RedFormat, RepeatWrapping, RGBAFormat, Scene, ShaderMaterial, SRGBColorSpace, type Texture, TextureLoader, UnsignedByteType, Vector2, Vector3, WebGLRenderTarget, DataUtils, type PerspectiveCamera, type WebGLRenderer } from "three";
import { MOON_RADIUS_M, moonPositionEciM } from "../../src/core/environment/moon.ts";
import { sunPositionEciM } from "../../src/core/environment/sun.ts";
import { solarIlluminationFraction, SUN_RADIUS_M } from "../../src/core/environment/eclipse.ts";
import { toRenderCoordinates } from "../../src/app/viewer/render-frame.ts";
import type { OrbitViewer } from "../../src/app/viewer/viewer.ts";
import { bakeFragment } from "../../src/app/viewer/sky-dome.ts";
import { backdropFragment, backdropVertex } from "../../src/app/cinematic/sky-shader.ts";
import { starField } from "./stars.ts";

export const RE = 6378137, KM = 1 / 6378.137, POLAR = 6356752.314245 / RE;
export const vec = (p: readonly number[]): Vector3 => new Vector3(...toRenderCoordinates(p as [number, number, number]));

/** What a shot may set about light and lens; anything left out takes these. */
export interface Lens {
  exposure: number; bloom: number; sunGain: number; stars: number; milky: number; air: number; clouds: number; cities: number; night: number; airglow: number;
  surface: number; relief: number; moonRelief: boolean; detail: number; vignette: number; streak: number; saturation: number; contrast: number; earthshine: number; copper: number; sunSize: number; ring: number; scatter: number; /** Sunlight on the dust between the planets. */ zodiac: number; /** Even red light on the eclipsed Moon. */ fill: number;
}
export const LENS: Lens = { exposure: 1, bloom: 0.10, sunGain: 9000, stars: 2.4, milky: 0.012, air: 1.5, clouds: 0.95, cities: 1.6, night: 0.006, airglow: 0.5, surface: 1.0, relief: 1, moonRelief: false, detail: 1, vignette: 0.32, streak: 0.0, saturation: 1.38, contrast: 1.32, earthshine: 0.004, copper: 1, sunSize: 1, ring: 0, scatter: 1, zodiac: 0, fill: 0 };

const TOP = 100 * KM;
/** Sunlight left after crossing the air from (radius, zenith cosine), as sky-shader's sunAt reads it. */
function airTable(scale: number): DataTexture {
  const W = 256, H = 128, top = 1 + TOP * scale, HH = Math.sqrt(top * top - 1), data = new Float32Array(W * H * 4);
  const R = [5.802e-3, 13.558e-3, 33.1e-3].map(x => x / KM / scale), O = [0.65e-3, 1.881e-3, 0.085e-3].map(x => x / KM / scale), M = 4.44e-3 / KM / scale;
  for (let j = 0; j < H; j += 1) for (let i = 0; i < W; i += 1) {
    const rho = HH * (j + 0) / (H - 1), r = Math.sqrt(1 + rho * rho), low = top - r, high = rho + HH, d = low + (high - low) * i / (W - 1), mu = d < 1e-9 ? 1 : Math.max(-1, Math.min(1, (HH * HH - rho * rho - d * d) / (2 * r * d)));
    let dr = 0, dm = 0, dz = 0; const n = 160;
    for (let k = 0; k < n; k += 1) { const t = (k + 0.5) / n * d, h = Math.max(0, Math.sqrt(r * r + t * t + 2 * r * mu * t) - 1) / (KM * scale); dr += Math.exp(-h / 8); dm += Math.exp(-h / 1.2); dz += Math.max(0, 1 - Math.abs(h - 25) / 15); }
    for (let c = 0; c < 3; c += 1) data[(j * W + i) * 4 + c] = Math.exp(-(R[c]! * dr + M * dm + O[c]! * dz) * d / n);
    data[(j * W + i) * 4 + 3] = 1;
  }
  const texture = new DataTexture(Uint16Array.from(data, DataUtils.toHalfFloat), W, H, RGBAFormat, HalfFloatType);
  texture.minFilter = texture.magFilter = LinearFilter; texture.wrapS = texture.wrapT = ClampToEdgeWrapping; texture.needsUpdate = true;
  return texture;
}

// --- Lights: round points and ribbons, sized in pixels of a 2160-line picture, in HDR. ---
export class Lights {
  readonly object: Points<BufferGeometry, ShaderMaterial>;
  readonly position: Float32Array; readonly colour: Float32Array; readonly size: Float32Array;
  constructor(capacity: number, sky = false) {
    this.position = new Float32Array(capacity * 3); this.colour = new Float32Array(capacity * 3); this.size = new Float32Array(capacity);
    const g = new BufferGeometry();
    g.setAttribute("position", new BufferAttribute(this.position, 3).setUsage(DynamicDrawUsage)); g.setAttribute("colour", new BufferAttribute(this.colour, 3).setUsage(DynamicDrawUsage)); g.setAttribute("size", new BufferAttribute(this.size, 1).setUsage(DynamicDrawUsage));
    this.object = new Points(g, new ShaderMaterial({ uniforms: { scale: { value: 1 }, gain: { value: 1 } }, transparent: true, depthWrite: false, depthTest: true, blending: CustomBlending, blendSrc: OneFactor, blendDst: OneFactor,
      vertexShader: `attribute vec3 colour; attribute float size; uniform float scale, gain; varying vec3 c; void main() { c = colour * gain; gl_Position = projectionMatrix * modelViewMatrix * vec4(position${sky ? " + cameraPosition" : ""}, 1.0); ${sky ? "gl_Position.z = gl_Position.w * 0.9999999;" : ""} float s = size * scale; gl_PointSize = max(s, 2.0); c *= min(1.0, s * s / 4.0); if (c.r + c.g + c.b <= 0.0) gl_Position = vec4(2.0, 2.0, 2.0, 1.0); }`,
      fragmentShader: `varying vec3 c; void main() { vec2 p = gl_PointCoord * 2.0 - 1.0; float r = dot(p, p); if (r > 1.0) discard; gl_FragColor = vec4(c * (exp(-r * 4.5) - 0.011), 1.0); }` }));
    this.object.frustumCulled = false; this.object.renderOrder = 10; this.show(0);
  }
  show(count: number): void { this.object.geometry.setDrawRange(0, count); this.object.visible = count > 0; for (const k of ["position", "colour", "size"]) (this.object.geometry.getAttribute(k) as BufferAttribute).needsUpdate = true; }
}
export class Ribbons {
  readonly object: Mesh<InstancedBufferGeometry, ShaderMaterial>;
  private count = 0; private readonly a: Float32Array; private readonly b: Float32Array; private readonly ca: Float32Array; private readonly cb: Float32Array; private readonly w: Float32Array;
  private readonly capacity: number;
  constructor(capacity: number) {
    this.capacity = capacity; const make = (n: number) => new Float32Array(capacity * n), g = new InstancedBufferGeometry(); this.a = make(3); this.b = make(3); this.ca = make(3); this.cb = make(3); this.w = make(1);
    g.setAttribute("position", new BufferAttribute(new Float32Array([0, -1, 0, 1, -1, 0, 1, 1, 0, 0, -1, 0, 1, 1, 0, 0, 1, 0]), 3));
    for (const [k, x, n] of [["pa", this.a, 3], ["pb", this.b, 3], ["ca", this.ca, 3], ["cb", this.cb, 3], ["wide", this.w, 1]] as const) g.setAttribute(k, new InstancedBufferAttribute(x, n).setUsage(DynamicDrawUsage));
    this.object = new Mesh(g, new ShaderMaterial({ uniforms: { resolution: { value: new Vector2(3840, 2160) }, scale: { value: 1 }, gain: { value: 1 } }, transparent: true, depthWrite: false, depthTest: true, blending: CustomBlending, blendSrc: OneFactor, blendDst: OneFactor, side: 2,
      vertexShader: `attribute vec3 pa, pb, ca, cb; attribute float wide; uniform vec2 resolution; uniform float scale, gain; varying vec3 c; varying float v;
        void main() { vec4 a = modelViewMatrix * vec4(pa, 1.0), b = modelViewMatrix * vec4(pb, 1.0); float n = -projectionMatrix[3][2] / (1.0 - projectionMatrix[2][2]) * 0.5; n = -abs(projectionMatrix[3][2] / (projectionMatrix[2][2] - 1.0)) * 1.001; vec3 x = ca, y = cb;
          if (a.z > n && b.z > n) { gl_Position = vec4(2.0, 2.0, 2.0, 1.0); return; }
          if (a.z > n) { float k = (n - b.z) / (a.z - b.z); a = mix(b, a, k); x = mix(y, x, k); } else if (b.z > n) { float k = (n - a.z) / (b.z - a.z); b = mix(a, b, k); y = mix(x, y, k); }
          vec4 p = projectionMatrix * a, q = projectionMatrix * b; vec2 d = (q.xy / q.w - p.xy / p.w) * resolution; float l = length(d); d = l > 1e-4 ? d / l : vec2(1.0, 0.0);
          float w = max(wide * scale, 1.6), thin = min(1.0, wide * scale / 1.6); vec4 o = mix(p, q, position.x); vec2 side = vec2(-d.y, d.x) * position.y * w;
          o.xy += side / resolution * 2.0 * o.w; gl_Position = o; c = mix(x, y, position.x) * gain * thin; v = position.y; }`,
      fragmentShader: `varying vec3 c; varying float v; void main() { float r = v * v; gl_FragColor = vec4(c * (exp(-r * 4.5) - 0.011), 1.0); }` }));
    this.object.frustumCulled = false; this.object.renderOrder = 9; this.object.visible = false;
  }
  clear(): void { this.count = 0; }
  /** A line from a to b, coloured (HDR) at each end. */
  line(a: Vector3, b: Vector3, ca: readonly number[], cb: readonly number[] = ca, wide = 3): void {
    if (this.count >= this.capacity) return; const i = this.count * 3; this.a[i] = a.x; this.a[i + 1] = a.y; this.a[i + 2] = a.z; this.b[i] = b.x; this.b[i + 1] = b.y; this.b[i + 2] = b.z;
    this.ca[i] = ca[0]!; this.ca[i + 1] = ca[1]!; this.ca[i + 2] = ca[2]!; this.cb[i] = cb[0]!; this.cb[i + 1] = cb[1]!; this.cb[i + 2] = cb[2]!; this.w[this.count] = wide; this.count += 1;
  }
  done(): void { const g = this.object.geometry; g.instanceCount = this.count; this.object.visible = this.count > 0; for (const k of ["pa", "pb", "ca", "cb", "wide"]) (g.getAttribute(k) as InstancedBufferAttribute).needsUpdate = true; }
}

const quadVertex = `varying vec2 uv_; void main() { uv_ = position.xy * 0.5 + 0.5; gl_Position = vec4(position.xy, 0.0, 1.0); }`;
const pass = (fragmentShader: string, uniforms: Record<string, unknown>, extra = {}): ShaderMaterial => new ShaderMaterial({ uniforms: Object.fromEntries(Object.entries(uniforms).map(([k, value]) => [k, { value }])), vertexShader: quadVertex, fragmentShader: `varying vec2 uv_;\n${fragmentShader}`, depthTest: false, depthWrite: false, ...extra });
const LEVELS = 8;

export class FilmLook {
  readonly lens: Lens = { ...LENS };
  readonly width: number; readonly height: number;
  private readonly renderer: WebGLRenderer; private readonly camera: PerspectiveCamera;
  private readonly sky: Mesh<PlaneGeometry, ShaderMaterial>; private readonly stars: Lights;
  private readonly target: WebGLRenderTarget; private readonly sum: WebGLRenderTarget; private readonly chain: WebGLRenderTarget[]; readonly output: WebGLRenderTarget;
  private readonly add = pass(`uniform sampler2D source; uniform float weight; void main() { vec3 c = texture2D(source, uv_).rgb; if (!(c.r + c.g + c.b < 1e9)) c = vec3(0.0); gl_FragColor = vec4(c * weight, 1.0); }`, { source: null, weight: 1 }, { blending: CustomBlending, blendSrc: OneFactor, blendDst: OneFactor, transparent: true });
  private readonly down = pass(`uniform sampler2D source; uniform vec2 texel; void main() { vec3 s = vec3(0.0); vec2 t = texel;
    s += texture2D(source, uv_).rgb * 0.125; for (int i = 0; i < 4; i++) { vec2 d = vec2(i < 2 ? -1.0 : 1.0, (i == 0 || i == 2) ? -1.0 : 1.0); s += texture2D(source, uv_ + d * t).rgb * 0.125; s += texture2D(source, uv_ + d * 2.0 * t).rgb * 0.03125; }
    s += (texture2D(source, uv_ + vec2(2.0, 0.0) * t).rgb + texture2D(source, uv_ - vec2(2.0, 0.0) * t).rgb + texture2D(source, uv_ + vec2(0.0, 2.0) * t).rgb + texture2D(source, uv_ - vec2(0.0, 2.0) * t).rgb) * 0.0625; gl_FragColor = vec4(s, 1.0); }`, { source: null, texel: new Vector2() });
  private readonly rise = pass(`uniform sampler2D source; uniform vec2 texel; uniform float weight; void main() { vec3 s = vec3(0.0); for (int x = -1; x <= 1; x++) for (int y = -1; y <= 1; y++) s += texture2D(source, uv_ + vec2(x, y) * texel).rgb * (x == 0 ? 2.0 : 1.0) * (y == 0 ? 2.0 : 1.0) / 16.0; gl_FragColor = vec4(s * weight, 1.0); }`, { source: null, texel: new Vector2(), weight: 1 }, { blending: AdditiveBlending, transparent: true });
  private readonly develop = pass(`uniform sampler2D source, bloom, soft; uniform float exposure, bloomGain, vignette, seed, saturation, contrast, streak, fade; uniform vec2 size;
    // AgX (Troy Sobotka), by the polynomial fit in common use: bright colours go to white the way film does.
    vec3 agx(vec3 v) { const mat3 into = mat3(0.842479062253094, 0.0423282422610123, 0.0423756549057051, 0.0784335999999992, 0.878468636469772, 0.0784336, 0.0792237451477643, 0.0791661274605434, 0.879142973793104);
      v = into * max(v, 1e-10); v = clamp((log2(v) + 12.47393) / 16.5, 0.0, 1.0); vec3 a = v * v, b = a * a; v = 15.5 * b * a - 40.14 * b * v + 31.96 * b - 6.868 * a * v + 0.4298 * a + 0.1191 * v - 0.00232;
      float l = dot(v, vec3(0.2126, 0.7152, 0.0722)); v = pow(max(v, 0.0), vec3(contrast)); l = dot(v, vec3(0.2126, 0.7152, 0.0722)); v = l + (v - l) * saturation;
      const mat3 back = mat3(1.19687900512017, -0.0528968517574562, -0.0529716355144438, -0.0980208811401368, 1.15190312990417, -0.0980434501171241, -0.0990297440797205, -0.0989611768448433, 1.15107367264116); return back * v; }
    float rnd(vec3 p) { p = fract(p * 0.1031); p += dot(p, p.zyx + 31.32); return fract((p.x + p.y) * p.z); }
    void main() { vec2 q = uv_ - 0.5; float r2 = dot(q * vec2(size.x / size.y, 1.0), q * vec2(size.x / size.y, 1.0));
      vec2 split = q * r2 * 0.0011; vec3 c = vec3(texture2D(source, uv_ + split).r, texture2D(source, uv_).g, texture2D(source, uv_ - split).b);
      vec3 b = texture2D(bloom, uv_).rgb; if (streak > 0.0) { vec3 s = vec3(0.0); for (int i = -160; i <= 160; i++) { float x = float(i) / 160.0; s += texture2D(soft, uv_ + vec2(x * 0.4, 0.0)).rgb * exp(-5.0 * abs(x)) / 11.2; } b += s * vec3(0.35, 0.55, 1.0) * streak / 8.0; }
      c = mix(c, b, bloomGain) * exposure * exp2(-vignette * r2 * 3.0) * fade;
      vec3 d = clamp(agx(c), 0.0, 1.0); float l = dot(d, vec3(0.3, 0.6, 0.1)); vec2 g = floor(gl_FragCoord.xy * 1080.0 / size.y * 1.5);
      float grain = rnd(vec3(g, seed)) + rnd(vec3(g + 37.0, seed + 5.0)) - 1.0; d += grain * (0.004 + 0.018 * sqrt(l) * (1.0 - l)) * smoothstep(0.0, 0.02, l); d += (rnd(vec3(gl_FragCoord.xy, seed + 9.0)) - 0.5) / 255.0;
      gl_FragColor = vec4(d, 1.0); }`, { source: null, bloom: null, soft: null, exposure: 1, bloomGain: 0.1, vignette: 0.3, seed: 0, saturation: 1.1, contrast: 1.05, streak: 0, fade: 1, size: new Vector2() });
  private readonly show = pass(`uniform sampler2D source; void main() { gl_FragColor = texture2D(source, uv_); }`, { source: null });
  private readonly quad = new Mesh(new PlaneGeometry(2, 2), this.add); private readonly quadScene = new Scene(); private readonly flat = new OrthographicCamera(-1, 1, 1, -1, 0, 1);
  private airMade = 0; private sample = 0; private frames = 0; private jitter = new Vector2();
  time = 0;
  private readonly inside: any;

  private readonly relief: Uint16Array;
  constructor(viewer: OrbitViewer, moonHeight: Uint16Array) {
    this.relief = moonHeight;
    const v = this.inside = viewer as any; this.renderer = v.renderer; this.camera = v.camera;
    const ratio = window.devicePixelRatio; v.renderScale.next = () => ratio; this.renderer.setPixelRatio(ratio);
    const size = this.renderer.getDrawingBufferSize(new Vector2()); this.width = size.x; this.height = size.y;
    // Put the painted worlds away: their objects stay, so everything that measures against them still works.
    v.globe.visible = false; v.atmosphereMesh.material.visible = false; v.moonOverlay.moon.material.visible = false; for (const child of v.skyDome.object.children) child.visible = false;
    Object.defineProperty(v.skyDome.stars, "visible", { get: () => false, set: () => {} }); v.scene.background = null;
    const half = { type: HalfFloatType, minFilter: LinearFilter, magFilter: LinearFilter, depthBuffer: false, colorSpace: LinearSRGBColorSpace } as const;
    const depth = new DepthTexture(size.x, size.y, FloatType);
    this.target = new WebGLRenderTarget(size.x, size.y, { ...half, depthBuffer: true, depthTexture: depth }); this.sum = new WebGLRenderTarget(size.x, size.y, { ...half, type: FloatType });
    this.chain = Array.from({ length: LEVELS }, (_, i) => new WebGLRenderTarget(size.x >> (i + 1), size.y >> (i + 1), half));
    this.output = new WebGLRenderTarget(size.x, size.y, { type: UnsignedByteType, depthBuffer: false });
    const heights = new DataTexture(Uint16Array.from(moonHeight, (_, i) => DataUtils.toHalfFloat(moonHeight[(2047 - (i >> 12)) * 4096 + (i & 4095)]! / 65535)), 4096, 2048, RedFormat, HalfFloatType); heights.wrapS = RepeatWrapping; heights.flipY = false; heights.minFilter = LinearMipmapLinearFilter; heights.magFilter = LinearFilter; heights.generateMipmaps = true; heights.needsUpdate = true;
    // (The file runs north to south; the shader, like the picture maps, counts from the south.)
    const u = (value: unknown) => ({ value });
    this.sky = new Mesh(new PlaneGeometry(2, 2), new ShaderMaterial({ vertexShader: backdropVertex, fragmentShader: backdropFragment, depthFunc: AlwaysDepth, depthWrite: true, // (a disabled depth test would also stop the writing)
      uniforms: {
      resolution: u(size), jitter: u(this.jitter), right: u(new Vector3()), up: u(new Vector3()), forward: u(new Vector3()), tangent: u(new Vector2()), nearZ: u(0.1), farZ: u(100), seed: u(0), pixelAngle: u(0.001),
      eyeE: u(new Vector3()), sunE: u(new Vector3()), toE: u(new Matrix3()), eyeM: u(new Vector3()), sunM: u(new Vector3()), earthM: u(new Vector3()), toM: u(new Matrix3()), moonR: u(MOON_RADIUS_M / RE), moonOn: u(true), moonRelief: u(false),
      sunDir: u(new Vector3()), moonDirE: u(new Vector3()), sunAngular: u(0.00465), ring: u(0), scatterGain: u(1), zodiac: u(0), fillLight: u(new Vector3()), sunGain: u(9000), airScale: u(1), cloudGain: u(1), cityGain: u(1), nightGain: u(0), airglow: u(0), milky: u(0), surfaceGain: u(1), moonExaggeration: u(1), detail: u(1),
      moonLight: u(new Vector3(1, 1, 1)), earthshine: u(new Vector3()), dayMap: u(null), nightMap: u(null), cloudMap: u(null), airLut: u(null), moonMap: u(null), moonNormal: u(null), moonHeight: u(heights), galaxyMap: u(null), dayWidth: u(8192), moonWidth: u(8192), groundLift: u(0) } }));
    this.sky.frustumCulled = false; this.sky.renderOrder = -2000;
    this.sky.onBeforeRender = (_r, _s, camera) => this.aim(camera as PerspectiveCamera);
    const field = starField(); this.stars = new Lights(field.count, true); this.stars.position.set(field.positions); this.stars.colour.set(field.colours); this.stars.size.set(field.sizes); this.stars.show(field.count); this.stars.object.renderOrder = -1500;
    v.scene.add(this.sky, this.stars.object); this.quadScene.add(this.quad); this.quad.frustumCulled = false;
    const galaxy = new WebGLRenderTarget(8192, 4096, { ...half, wrapS: RepeatWrapping }); this.quad.material = new ShaderMaterial({ vertexShader: "varying vec2 vUv; void main() { vUv = position.xy * 0.5 + 0.5; gl_Position = vec4(position.xy, 0.0, 1.0); }", fragmentShader: bakeFragment, depthTest: false, depthWrite: false }); this.renderer.setRenderTarget(galaxy); this.renderer.render(this.quadScene, this.flat); this.renderer.setRenderTarget(null); this.sky.material.uniforms.galaxyMap!.value = galaxy.texture;
  }
  async load(): Promise<void> {
    const load = async (path: string, colour: boolean): Promise<Texture> => { const t = await new TextureLoader().loadAsync(path); t.colorSpace = colour ? SRGBColorSpace : NoColorSpace; t.wrapS = RepeatWrapping; t.minFilter = LinearMipmapLinearFilter; t.anisotropy = 8; return t; };
    const names = [["dayMap", "earth-day.jpg", true], ["nightMap", "earth-night.jpg", true], ["cloudMap", "earth-clouds.jpg", false], ["moonMap", "moon-color.jpg", true], ["moonNormal", "moon-normal.jpg", false]] as const;
    await Promise.all(names.map(async ([key, file, colour]) => { const t = await load(`/textures/${file}`, colour); this.sky.material.uniforms[key]!.value = t; this.renderer.initTexture(t); }));
  }
  /** Height of the lunar ground above the mean sphere, km (as drawn, with any exaggeration). */
  moonGroundKm(lat: number, lon: number, exaggeration = 1): number { const x = ((lon + 180) / 360 * 4096 - 0.5 + 4096) % 4096, y = Math.min(2046.9, Math.max(0, (90 - lat) / 180 * 2048 - 0.5)), i = Math.floor(x), j = Math.floor(y), at = (a: number, b: number) => this.relief[b * 4096 + a % 4096]! / 65535, u = x - i, v = y - j; return ((at(i, j) * (1 - u) + at(i + 1, j) * u) * (1 - v) + (at(i, j + 1) * (1 - u) + at(i + 1, j + 1) * u) * v - 0.5) * 22 * exaggeration; }
  /** Adds a layer of the film's own, in inertial axes like the viewer's. */
  attach(object: { object: Points | Mesh }): void { this.inside.inertial.add(object.object); }

  private aim(camera: PerspectiveCamera): void {
    const u = this.sky.material.uniforms, L = this.lens, eye = camera.position, t = this.time;
    const e = camera.matrixWorld.elements; (u.right!.value as Vector3).set(e[0]!, e[1]!, e[2]!); (u.up!.value as Vector3).set(e[4]!, e[5]!, e[6]!); (u.forward!.value as Vector3).set(-e[8]!, -e[9]!, -e[10]!);
    const ty = Math.tan(camera.fov * Math.PI / 360); (u.tangent!.value as Vector2).set(ty * this.width / this.height, ty); u.pixelAngle!.value = 2 * ty / this.height; u.nearZ!.value = camera.near; u.farZ!.value = camera.far; u.seed!.value = this.sample % 1024;
    const sunM = vec(sunPositionEciM(t)), moon = vec(moonPositionEciM(t)), sunDir = sunM.clone().sub(eye); (u.sunDir!.value as Vector3).copy(sunDir).normalize(); u.sunAngular!.value = SUN_RADIUS_M / RE / sunDir.length() * L.sunSize;
    const turn = new Matrix4().extractRotation(this.inside.earth.matrixWorld).invert(), toE = new Matrix3().setFromMatrix4(turn), stretch = new Matrix3().set(1, 0, 0, 0, 1 / POLAR, 0, 0, 0, 1); toE.premultiply(stretch); (u.toE!.value as Matrix3).copy(toE);
    (u.eyeE!.value as Vector3).copy(eye).applyMatrix3(toE); (u.sunE!.value as Vector3).copy(sunM).normalize().applyMatrix3(toE).normalize(); (u.moonDirE!.value as Vector3).copy(moon).normalize().applyMatrix3(toE).normalize();
    const q = (this.inside.moonOverlay.moon.quaternion as Quaternion).clone().invert(), toM = new Matrix3().setFromMatrix4(new Matrix4().makeRotationFromQuaternion(q)); (u.toM!.value as Matrix3).copy(toM);
    (u.eyeM!.value as Vector3).copy(eye).sub(moon).applyMatrix3(toM); (u.sunM!.value as Vector3).copy(sunM).sub(moon).normalize().applyMatrix3(toM); (u.earthM!.value as Vector3).copy(moon).normalize().negate().applyMatrix3(toM);
    // In Earth's shadow the Moon is lit only by light bent through our air: every sunset at once.
    const p = moonPositionEciM(t), near = eye.distanceTo(moon) < 1, lit = solarIlluminationFraction(near ? [eye.x * RE, -eye.z * RE, eye.y * RE] : p, sunPositionEciM(t)); (u.moonLight!.value as Vector3).set(lit + 0.0042 * L.copper * (1 - lit), lit + 0.00105 * L.copper * (1 - lit), lit + 0.00042 * L.copper * (1 - lit));
    const phase = 0.5 * (1 - sunM.clone().normalize().dot(moon.clone().normalize())); (u.earthshine!.value as Vector3).set(0.62, 0.8, 1).multiplyScalar(L.earthshine * (1 - phase));
    // A lens loses the Sun's glare gradually as the disc nears the edge of the picture, not all at once.
    const s = sunDir.clone().normalize(), z = s.dot(u.forward!.value), out = z <= 0 ? 2 : Math.max(Math.abs(s.dot(u.right!.value)) / z / (u.tangent!.value as Vector2).x, Math.abs(s.dot(u.up!.value)) / z / ty), inside = Math.min(1, Math.max(0, (1.0 - out) / 0.24)); u.sunGain!.value = L.sunGain * (0.0008 + inside * inside * inside); u.ring!.value = L.ring; u.scatterGain!.value = L.scatter; u.zodiac!.value = L.zodiac; (u.fillLight!.value as Vector3).set(4.2, 1.15, 0.5).multiplyScalar(L.fill * (1 - lit)); u.airScale!.value = L.air; u.cloudGain!.value = L.clouds; u.cityGain!.value = L.cities; u.nightGain!.value = L.night; u.airglow!.value = L.airglow * 0.02; u.milky!.value = L.milky; u.surfaceGain!.value = L.surface; u.moonExaggeration!.value = L.relief; u.moonRelief!.value = L.moonRelief; u.detail!.value = L.detail;
    if (this.airMade !== L.air) { (u.airLut!.value as Texture | null)?.dispose(); u.airLut!.value = airTable(L.air); this.airMade = L.air; }
    this.sky.material.uniformsNeedUpdate = true;
  }
  /** Aims jitter for the next moment gathered: a Halton walk over the pixel. */
  private step(): void {
    const halton = (i: number, b: number) => { let f = 1, r = 0; for (; i > 0; i = Math.floor(i / b)) { f /= b; r += f * (i % b); } return r; }; this.sample += 1;
    const i = this.sample % 64 + 1; const x = halton(i, 2) - 0.5, y = halton(i, 3) - 0.5; this.camera.setViewOffset(this.width, this.height, x, y, this.width, this.height); this.jitter.set(x, -y);
  }
  begin(): void { const a = this.renderer.autoClear; this.renderer.setRenderTarget(this.sum); this.renderer.setClearColor(0, 0); this.renderer.clear(); this.renderer.autoClear = a; }
  /** Draws the viewer's scene for one moment and adds it, already exposed, to the frame. */
  gather(weight: number, draw: () => void): void {
    this.step(); const scale = this.height / 2160; this.inside.scene.traverse((o: any) => { const u = o.material?.uniforms; if (u?.scale && u?.gain) { u.scale.value = scale; if (u.resolution) u.resolution.value.set(this.width, this.height); } });
    this.stars.object.material.uniforms.gain!.value = this.lens.stars * 3;
    this.renderer.setRenderTarget(this.target); draw(); if (this.inside.contextLost) throw new Error("the viewer stopped drawing");
    this.blit(this.add, this.target.texture, this.sum, weight * this.lens.exposure);
  }
  private blit(material: ShaderMaterial, source: Texture, target: WebGLRenderTarget | null, weight?: number): void {
    const auto = this.renderer.autoClear; this.renderer.autoClear = false; material.uniforms.source!.value = source; if (weight !== undefined) material.uniforms.weight!.value = weight; if (material.uniforms.texel) { const i = source.image as { width: number; height: number }; material.uniforms.texel.value.set(1 / i.width, 1 / i.height); }
    this.quad.material = material; this.renderer.setRenderTarget(target); this.renderer.render(this.quadScene, this.flat); this.renderer.autoClear = auto;
  }
  /** Develops the gathered light into the finished 8-bit frame. */
  finish(fade = 1): void {
    this.frames += 1; let from: WebGLRenderTarget = this.sum; for (const t of this.chain) { this.blit(this.down, from.texture, t); from = t; }
    for (let i = LEVELS - 1; i > 0; i -= 1) this.blit(this.rise, this.chain[i]!.texture, this.chain[i - 1]!, 0.70);
    const u = this.develop.uniforms, L = this.lens; u.bloom!.value = this.chain[0]!.texture; u.soft!.value = this.chain[3]!.texture /* its texels must be no finer than the streak's steps, or it breaks into beads */; u.exposure!.value = 1; u.bloomGain!.value = L.bloom / 3.1; u.vignette!.value = L.vignette; u.saturation!.value = L.saturation; u.contrast!.value = L.contrast; u.streak!.value = L.streak; u.fade!.value = fade; u.seed!.value = this.frames % 997; (u.size!.value as Vector2).set(this.width, this.height);
    this.blit(this.develop, this.sum.texture, this.output); this.blit(this.show, this.output.texture, null);
  }
  pixels(into: Uint8Array): void { this.renderer.readRenderTargetPixels(this.output, 0, 0, this.width, this.height, into); }
}
