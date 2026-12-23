// Film light: an optional, heavier way to draw the worlds behind the simulator's objects.
// The Earth with its air and clouds, the Moon, the Sun and the sky are traced per pixel in linear
// light (sky-shader.ts), then developed as a camera would: bloom round what is bright, and a film
// tone curve that rolls highlights off to white. The viewer lays its own objects (satellites,
// links, trails, handles) over the picture, hidden by its own globe and Moon as always.
//
// Loaded only when the option is first ticked. It costs far more than the ordinary globe, so
// live it draws at whatever resolution keeps the view moving; a recording gets every pixel.
import {
  AdditiveBlending, AlwaysDepth, BufferGeometry, ClampToEdgeWrapping, DataTexture, DataUtils, Float32BufferAttribute, HalfFloatType, LinearFilter, LinearMipmapLinearFilter,
  LinearSRGBColorSpace, Matrix3, Matrix4, Mesh, NoBlending, OrthographicCamera, PlaneGeometry, Points, Quaternion, RedFormat, RepeatWrapping, RGBAFormat, Scene, ShaderMaterial,
  type Texture, Vector2, Vector3 as ThreeVector3, WebGLRenderTarget, type PerspectiveCamera, type WebGLRenderer,
} from "three";
import { WGS84_SEMI_MAJOR_AXIS_M, WGS84_SEMI_MINOR_AXIS_M } from "../../core/constants.ts";
import { solarIlluminationFraction, SUN_RADIUS_M } from "../../core/environment/eclipse.ts";
import { MOON_RADIUS_M, moonPositionEciM } from "../../core/environment/moon.ts";
import { sunPositionEciM } from "../../core/environment/sun.ts";
import { fromRenderCoordinates, toRenderCoordinates } from "../viewer/render-frame.ts";
import { starField } from "../viewer/star-field.ts";
import { backdropFragment, backdropVertex } from "./sky-shader.ts";
import { filmExposure, FilmScale } from "./film-scale.ts";
import { type LunarRelief, RELIEF_HEIGHT, RELIEF_WIDTH } from "./lunar-relief.ts";

const KM = 1000 / WGS84_SEMI_MAJOR_AXIS_M;
const POLAR = WGS84_SEMI_MINOR_AXIS_M / WGS84_SEMI_MAJOR_AXIS_M;
const MOON_RADIUS = MOON_RADIUS_M / WGS84_SEMI_MAJOR_AXIS_M;
/** The air is drawn this much deeper than it is, so that it reads from orbit. */
const AIR_SCALE = 1.15;
const BLOOM_LEVELS = 7;
const FAINT_STARS = 24_000;

/** What the viewer hands over each frame. */
export interface FilmView {
  readonly renderer: WebGLRenderer;
  readonly camera: PerspectiveCamera;
  readonly timeUnixS: number;
  /** The frame's own time, for exposure that settles as an eye does. */
  readonly nowMs: number;
  /** Earth-fixed to world, inertial to world, and Moon-fixed to world. */
  readonly earthMatrix: Matrix4;
  readonly inertialMatrix: Matrix4;
  readonly moonMatrix: Matrix4;
  readonly moonShown: boolean;
  readonly cloudsShown: boolean;
  /** Mountains with their shadows, in place of the Moon's smooth sphere. */
  readonly terrain: boolean;
  /** Draw every pixel, however long it takes. */
  readonly fullQuality: boolean;
  readonly maps: { readonly day: Texture; readonly night: Texture; readonly clouds: Texture | null; readonly moon: Texture; readonly moonNormal: Texture; readonly galaxy: Texture };
}

/** Sunlight left after crossing the air, by height and zenith angle, laid out as sky-shader's sunAt reads it. */
function airTable(): DataTexture {
  const width = 256, height = 64, steps = 80;
  const top = 1 + 100 * KM * AIR_SCALE, reach = Math.sqrt(top * top - 1);
  const rayleigh = [5.802e-3, 13.558e-3, 33.1e-3], ozone = [0.65e-3, 1.881e-3, 0.085e-3], mie = 4.44e-3;
  const data = new Uint16Array(width * height * 4);
  for (let row = 0; row < height; row += 1) for (let column = 0; column < width; column += 1) {
    const rho = reach * row / (height - 1), r = Math.sqrt(1 + rho * rho), low = top - r, high = rho + reach;
    const length = low + (high - low) * column / (width - 1);
    const mu = length < 1e-9 ? 1 : Math.max(-1, Math.min(1, (reach * reach - rho * rho - length * length) / (2 * r * length)));
    let gas = 0, dust = 0, layer = 0;
    for (let step = 0; step < steps; step += 1) {
      const along = (step + 0.5) / steps * length;
      const km = Math.max(0, Math.sqrt(r * r + along * along + 2 * r * mu * along) - 1) / (KM * AIR_SCALE);
      gas += Math.exp(-km / 8);
      dust += Math.exp(-km / 1.2);
      layer += Math.max(0, 1 - Math.abs(km - 25) / 15);
    }
    const at = (row * width + column) * 4, perStep = length / steps / (KM * AIR_SCALE);
    for (let channel = 0; channel < 3; channel += 1) data[at + channel] = DataUtils.toHalfFloat(Math.exp(-(rayleigh[channel]! * gas + mie * dust + ozone[channel]! * layer) * perStep));
    data[at + 3] = DataUtils.toHalfFloat(1);
  }
  const texture = new DataTexture(data, width, height, RGBAFormat, HalfFloatType);
  texture.minFilter = texture.magFilter = LinearFilter;
  texture.wrapS = texture.wrapT = ClampToEdgeWrapping;
  texture.needsUpdate = true;
  return texture;
}

function starPoints(): Points<BufferGeometry, ShaderMaterial> {
  const stars = starField(FAINT_STARS, 3.6, 8), geometry = new BufferGeometry();
  const colour: number[] = [], size: number[] = [];
  for (const star of stars) {
    const flux = 10 ** (-0.4 * (star.magnitude - 2)), pixels = Math.min(9, 2.6 + 2 * flux ** 0.42), light = flux ** 0.8 / (pixels / 2.6) ** 1.2;
    colour.push(...star.colour.map(c => c * light));
    size.push(pixels);
  }
  geometry.setAttribute("position", new Float32BufferAttribute(stars.flatMap(star => star.direction), 3));
  geometry.setAttribute("colour", new Float32BufferAttribute(colour, 3));
  geometry.setAttribute("size", new Float32BufferAttribute(size, 1));
  const points = new Points(geometry, new ShaderMaterial({
    uniforms: { toWorld: { value: new Matrix3() }, scale: { value: 1 }, gain: { value: 1 } },
    vertexShader: `attribute vec3 colour; attribute float size; uniform mat3 toWorld; uniform float scale, gain; varying vec3 vColour;
      void main() {
        gl_Position = projectionMatrix * vec4(mat3(viewMatrix) * (toWorld * position), 1.0);
        gl_Position.z = gl_Position.w * 0.9999999;
        float pixels = size * scale;
        gl_PointSize = max(pixels, 2.0);
        vColour = colour * gain * min(1.0, pixels * pixels / 4.0);
      }`,
    fragmentShader: "varying vec3 vColour; void main() { vec2 p = gl_PointCoord * 2.0 - 1.0; float r = dot(p, p); if (r > 1.0) discard; gl_FragColor = vec4(vColour * (exp(-r * 4.5) - 0.011), 1.0); }",
    transparent: true, depthWrite: false, blending: AdditiveBlending,
  }));
  points.frustumCulled = false;
  points.renderOrder = 1;
  return points;
}

const quadVertex = "varying vec2 vUv; void main() { vUv = position.xy * 0.5 + 0.5; gl_Position = vec4(position.xy, 0.0, 1.0); }";
function pass(fragmentShader: string, uniforms: Record<string, unknown>, add = false): ShaderMaterial {
  return new ShaderMaterial({
    uniforms: Object.fromEntries(Object.entries(uniforms).map(([key, value]) => [key, { value }])), vertexShader: quadVertex, fragmentShader: `varying vec2 vUv;\n${fragmentShader}`,
    depthTest: false, depthWrite: false, transparent: add, blending: add ? AdditiveBlending : NoBlending,
  });
}
const downShader = `uniform sampler2D source; uniform vec2 texel;
  void main() {
    vec3 sum = texture2D(source, vUv).rgb * 0.125;
    for (int i = 0; i < 4; i++) {
      vec2 corner = vec2(i < 2 ? -1.0 : 1.0, (i == 0 || i == 2) ? -1.0 : 1.0) * texel;
      sum += texture2D(source, vUv + corner).rgb * 0.125 + texture2D(source, vUv + corner * 2.0).rgb * 0.03125;
    }
    sum += (texture2D(source, vUv + vec2(2.0, 0.0) * texel).rgb + texture2D(source, vUv - vec2(2.0, 0.0) * texel).rgb
      + texture2D(source, vUv + vec2(0.0, 2.0) * texel).rgb + texture2D(source, vUv - vec2(0.0, 2.0) * texel).rgb) * 0.0625;
    gl_FragColor = vec4(min(sum, vec3(30000.0)), 1.0);
  }`;
const upShader = `uniform sampler2D source; uniform vec2 texel; uniform float weight;
  void main() {
    vec3 sum = vec3(0.0);
    for (int x = -1; x <= 1; x++) for (int y = -1; y <= 1; y++) sum += texture2D(source, vUv + vec2(x, y) * texel).rgb * (x == 0 ? 2.0 : 1.0) * (y == 0 ? 2.0 : 1.0) / 16.0;
    gl_FragColor = vec4(sum * weight, 1.0);
  }`;
const developShader = `uniform sampler2D source, bloom; uniform float exposure; uniform vec2 size;
  // AgX (Troy Sobotka), by the polynomial fit in common use: bright colours go to white the way film does.
  vec3 agx(vec3 v) {
    const mat3 into = mat3(0.842479062253094, 0.0423282422610123, 0.0423756549057051, 0.0784335999999992, 0.878468636469772, 0.0784336, 0.0792237451477643, 0.0791661274605434, 0.879142973793104);
    const mat3 back = mat3(1.19687900512017, -0.0528968517574562, -0.0529716355144438, -0.0980208811401368, 1.15190312990417, -0.0980434501171241, -0.0990297440797205, -0.0989611768448433, 1.15107367264116);
    v = clamp((log2(max(into * v, 1e-10)) + 12.47393) / 16.5, 0.0, 1.0);
    vec3 a = v * v, b = a * a;
    v = 15.5 * b * a - 40.14 * b * v + 31.96 * b - 6.868 * a * v + 0.4298 * a + 0.1191 * v - 0.00232;
    v = pow(max(v, 0.0), vec3(1.32));
    float luminance = dot(v, vec3(0.2126, 0.7152, 0.0722));
    return back * (luminance + (v - luminance) * 1.38);
  }
  float random(vec3 p) { p = fract(p * 0.1031); p += dot(p, p.zyx + 31.32); return fract((p.x + p.y) * p.z); }
  void main() {
    vec3 light = mix(texture2D(source, vUv).rgb, texture2D(bloom, vUv).rgb, 0.045) * exposure;
    vec2 off = (vUv - 0.5) * vec2(size.x / size.y, 1.0);
    vec3 display = clamp(agx(light * exp2(-0.6 * dot(off, off))), 0.0, 1.0);
    gl_FragColor = vec4(display + (random(vec3(gl_FragCoord.xy, 9.0)) - 0.5) / 255.0, 1.0);
  }`;

export class FilmLight {
  private readonly scale = new FilmScale();
  private readonly stars = starPoints();
  private readonly sky: Mesh<PlaneGeometry, ShaderMaterial>;
  private readonly skyScene = new Scene();
  private target: WebGLRenderTarget | null = null;
  private chain: WebGLRenderTarget[] = [];
  private readonly down = pass(downShader, { source: null, texel: new Vector2() });
  private readonly up = pass(upShader, { source: null, texel: new Vector2(), weight: 0.7 }, true);
  private readonly develop = pass(developShader, { source: null, bloom: null, exposure: 1, size: new Vector2() });
  private readonly quad = new Mesh(new PlaneGeometry(2, 2), this.down);
  private readonly quadScene = new Scene();
  private readonly flat = new OrthographicCamera(-1, 1, 1, -1, 0, 1);
  private readonly blankMap = new DataTexture(new Uint8Array([0, 0, 0, 255]), 1, 1);
  private relief: LunarRelief | null = null;
  private exposure: number | null = null;
  private lastMs = 0;
  private frame = 0;
  private readonly bufferSize = new Vector2();

  constructor() {
    this.blankMap.needsUpdate = true;
    const uniform = <T>(value: T): { value: T } => ({ value });
    this.sky = new Mesh(new PlaneGeometry(2, 2), new ShaderMaterial({
      vertexShader: backdropVertex, fragmentShader: backdropFragment,
      depthFunc: AlwaysDepth, depthWrite: true, // a disabled depth test would stop the writing too
      uniforms: {
        resolution: uniform(new Vector2()), jitter: uniform(new Vector2()), right: uniform(new ThreeVector3()), up: uniform(new ThreeVector3()), forward: uniform(new ThreeVector3()), tangent: uniform(new Vector2()),
        nearZ: uniform(0.1), farZ: uniform(100), seed: uniform(0), pixelAngle: uniform(0.001),
        eyeE: uniform(new ThreeVector3()), sunE: uniform(new ThreeVector3()), toE: uniform(new Matrix3()), eyeM: uniform(new ThreeVector3()), sunM: uniform(new ThreeVector3()), earthM: uniform(new ThreeVector3()), toM: uniform(new Matrix3()),
        moonR: uniform(MOON_RADIUS), moonOn: uniform(true), moonRelief: uniform(false), groundLift: uniform(0), dayWidth: uniform(4096), moonWidth: uniform(2048),
        sunDir: uniform(new ThreeVector3()), moonDirE: uniform(new ThreeVector3()), sunAngular: uniform(0.00465), sunGain: uniform(0), ring: uniform(0), scatterGain: uniform(1), zodiac: uniform(0), fillLight: uniform(new ThreeVector3()),
        airScale: uniform(AIR_SCALE), cloudGain: uniform(0.95), cityGain: uniform(0), nightGain: uniform(0.012), airglow: uniform(0.02), milky: uniform(0), surfaceGain: uniform(0.9), moonExaggeration: uniform(1), detail: uniform(1),
        moonLight: uniform(new ThreeVector3(1, 1, 1)), earthshine: uniform(new ThreeVector3()),
        dayMap: uniform<Texture | null>(null), nightMap: uniform<Texture | null>(null), cloudMap: uniform<Texture | null>(null), airLut: uniform(airTable()), moonMap: uniform<Texture | null>(null), moonNormal: uniform<Texture | null>(null), moonHeight: uniform<Texture>(this.blankMap), galaxyMap: uniform<Texture | null>(null),
      },
    }));
    this.sky.frustumCulled = this.quad.frustumCulled = false;
    this.skyScene.add(this.sky, this.stars);
    this.quadScene.add(this.quad);
  }

  /** The Moon's heights, once they have been worked out; until then `terrain` draws a sphere. */
  setRelief(relief: LunarRelief): void {
    this.relief = relief;
    // The heights run north to south; the shader, like the picture maps, counts from the south.
    const data = new Uint16Array(RELIEF_WIDTH * RELIEF_HEIGHT);
    for (let row = 0; row < RELIEF_HEIGHT; row += 1) for (let column = 0; column < RELIEF_WIDTH; column += 1) data[row * RELIEF_WIDTH + column] = DataUtils.toHalfFloat(relief.heights[(RELIEF_HEIGHT - 1 - row) * RELIEF_WIDTH + column]! / 65535);
    const texture = new DataTexture(data, RELIEF_WIDTH, RELIEF_HEIGHT, RedFormat, HalfFloatType);
    texture.wrapS = RepeatWrapping;
    texture.minFilter = LinearMipmapLinearFilter;
    texture.magFilter = LinearFilter;
    texture.generateMipmaps = true;
    texture.needsUpdate = true;
    this.sky.material.uniforms.moonHeight!.value = texture;
  }
  get hasRelief(): boolean { return this.relief !== null; }
  /** The resolution it is drawing at, as a share of the view's own. */
  get resolution(): number { return this.scale.value; }

  /** Draws the worlds and the sky over the whole canvas. */
  render(view: FilmView): void {
    const { renderer } = view;
    renderer.getDrawingBufferSize(this.bufferSize);
    const scale = view.fullQuality ? 1 : this.scale.next(performance.now());
    this.resize(Math.max(16, Math.round(this.bufferSize.x * scale)), Math.max(16, Math.round(this.bufferSize.y * scale)));
    const target = this.target!, autoClear = renderer.autoClear;
    this.aim(view, target.width, target.height, view.nowMs);
    try {
      renderer.autoClear = true;
      renderer.setRenderTarget(target);
      renderer.render(this.skyScene, view.camera);
      renderer.autoClear = false;
      let source = target;
      for (const level of this.chain) { this.blit(renderer, this.down, source.texture, level); source = level; }
      for (let level = this.chain.length - 1; level > 0; level -= 1) this.blit(renderer, this.up, this.chain[level]!.texture, this.chain[level - 1]!);
      const uniforms = this.develop.uniforms;
      uniforms.bloom!.value = this.chain[0]!.texture;
      uniforms.exposure!.value = this.exposure;
      (uniforms.size!.value as Vector2).copy(this.bufferSize);
      this.blit(renderer, this.develop, target.texture, null);
    } finally {
      renderer.setRenderTarget(null);
      renderer.autoClear = autoClear;
    }
  }

  private blit(renderer: WebGLRenderer, material: ShaderMaterial, source: Texture, target: WebGLRenderTarget | null): void {
    const image = source.image as { width: number; height: number };
    material.uniforms.source!.value = source;
    (material.uniforms.texel?.value as Vector2 | undefined)?.set(1 / image.width, 1 / image.height);
    this.quad.material = material;
    renderer.setRenderTarget(target);
    renderer.render(this.quadScene, this.flat);
  }

  private aim(view: FilmView, width: number, height: number, nowMs: number): void {
    const uniforms = this.sky.material.uniforms, camera = view.camera, eye = camera.position, time = view.timeUnixS;
    const vector = (key: string): ThreeVector3 => uniforms[key]!.value as ThreeVector3;
    const elements = camera.matrixWorld.elements;
    vector("right").set(elements[0]!, elements[1]!, elements[2]!);
    vector("up").set(elements[4]!, elements[5]!, elements[6]!);
    vector("forward").set(-elements[8]!, -elements[9]!, -elements[10]!);
    const tangent = Math.tan(camera.fov * Math.PI / 360);
    (uniforms.tangent!.value as Vector2).set(tangent * camera.aspect, tangent);
    (uniforms.resolution!.value as Vector2).set(width, height);
    uniforms.pixelAngle!.value = 2 * tangent / height;
    uniforms.nearZ!.value = camera.near;
    uniforms.farZ!.value = camera.far;
    this.frame += 1;
    uniforms.seed!.value = this.frame % 1024;

    const inertial = new Matrix3().setFromMatrix4(view.inertialMatrix);
    const world = (point: readonly [number, number, number]): ThreeVector3 => new ThreeVector3(...toRenderCoordinates(point)).applyMatrix3(inertial);
    const moonM = moonPositionEciM(time), sunM = sunPositionEciM(time), moon = world(moonM), sun = world(sunM);
    const sunward = sun.clone().sub(eye);
    vector("sunDir").copy(sunward).normalize();
    uniforms.sunAngular!.value = SUN_RADIUS_M / WGS84_SEMI_MAJOR_AXIS_M / sunward.length();

    // The Earth, with its polar axis stretched so the ellipsoid is a sphere.
    const toEarth = new Matrix3().setFromMatrix4(new Matrix4().extractRotation(view.earthMatrix).invert());
    (uniforms.toE!.value as Matrix3).copy(toEarth).premultiply(new Matrix3().set(1, 0, 0, 0, 1 / POLAR, 0, 0, 0, 1));
    const stretched = uniforms.toE!.value as Matrix3;
    vector("eyeE").copy(eye).applyMatrix3(stretched);
    vector("sunE").copy(sun).normalize().applyMatrix3(stretched).normalize();
    vector("moonDirE").copy(moon).normalize().applyMatrix3(stretched).normalize();

    const toMoon = uniforms.toM!.value as Matrix3;
    toMoon.setFromMatrix4(new Matrix4().makeRotationFromQuaternion(new Quaternion().setFromRotationMatrix(new Matrix4().extractRotation(view.moonMatrix)).invert()));
    vector("eyeM").copy(eye).sub(moon).applyMatrix3(toMoon);
    vector("sunM").copy(sun).sub(moon).normalize().applyMatrix3(toMoon);
    vector("earthM").copy(moon).normalize().negate().applyMatrix3(toMoon);
    uniforms.moonOn!.value = view.moonShown;
    uniforms.moonRelief!.value = view.terrain && this.relief !== null;
    uniforms.groundLift!.value = uniforms.moonRelief!.value ? this.groundLift(vector("eyeM")) : 0;

    // In the Earth's shadow the Moon is lit only by light bent through our air. Close to the Moon,
    // the shadow that counts is the one where the camera is.
    const inverse = inertial.clone().transpose(), eyeEci = fromRenderCoordinates(eye.clone().applyMatrix3(inverse).toArray());
    const lit = solarIlluminationFraction(eye.distanceTo(moon) < 1 ? eyeEci : moonM, sunM);
    vector("moonLight").set(lit + 0.026 * (1 - lit), lit + 0.0068 * (1 - lit), lit + 0.0027 * (1 - lit));
    const phase = 0.5 * (1 - sun.clone().normalize().dot(moon.clone().normalize()));
    vector("earthshine").set(0.62, 0.8, 1).multiplyScalar(0.012 * (1 - phase));

    // Held open by the light in view, following changes over most of a second as an eye would.
    const wanted = filmExposure(this.sunlit(view, moon, sun, lit));
    const elapsed = Math.min(200, Math.max(0, nowMs - this.lastMs));
    this.lastMs = nowMs;
    this.exposure = this.exposure === null ? wanted : this.exposure * (wanted / this.exposure) ** (1 - Math.exp(-elapsed / 450));
    const open = this.exposure, sunShown = solarIlluminationFraction(eyeEci, sunM);
    // A lens loses the Sun's glare gradually as the disc nears the edge of the picture, not all at once.
    const toward = sunward.normalize(), ahead = toward.dot(vector("forward"));
    const out = ahead <= 0 ? 2 : Math.max(Math.abs(toward.dot(vector("right"))) / camera.aspect, Math.abs(toward.dot(vector("up")))) / ahead / tangent;
    const inside = Math.min(1, Math.max(0, (1 - out) / 0.24));
    uniforms.sunGain!.value = 11_000 / open * (0.0008 + inside ** 3);
    uniforms.ring!.value = 1 - sunShown;
    uniforms.zodiac!.value = 0.05 / open;
    uniforms.milky!.value = 0.016 / open;
    uniforms.cityGain!.value = 0.55 / open;
    uniforms.nightGain!.value = 0.036 / open;
    uniforms.cloudGain!.value = view.cloudsShown && view.maps.clouds ? 0.95 : 0;
    const starUniforms = this.stars.material.uniforms;
    starUniforms.gain!.value = 4.2 / open;
    starUniforms.scale!.value = Math.max(0.5, height / 2160);
    (starUniforms.toWorld!.value as Matrix3).copy(inertial);

    const { maps } = view;
    uniforms.dayMap!.value = maps.day;
    uniforms.nightMap!.value = maps.night;
    uniforms.cloudMap!.value = maps.clouds ?? this.blankMap;
    uniforms.moonMap!.value = maps.moon;
    uniforms.moonNormal!.value = maps.moonNormal;
    uniforms.galaxyMap!.value = maps.galaxy;
    uniforms.dayWidth!.value = (maps.day.image as { width?: number } | undefined)?.width ?? 4096;
    uniforms.moonWidth!.value = (maps.moon.image as { width?: number } | undefined)?.width ?? 2048;
  }

  /** Lunar ground under a low camera, so that it stands on the hills instead of inside them. */
  private groundLift(eye: ThreeVector3): number {
    const heightKm = (eye.length() - MOON_RADIUS) / KM;
    if (heightKm > 60 || !this.relief) return 0;
    const direction = eye.clone().normalize();
    const ground = this.relief.heightM(Math.asin(direction.y), Math.atan2(-direction.z, direction.x)) / 1000;
    const fade = Math.min(1, Math.max(0, (60 - heightKm) / 40));
    return ground * KM * fade * fade * (3 - 2 * fade);
  }

  /** How much of the picture is sunlit ground, from a coarse grid of rays. */
  private sunlit(view: FilmView, moon: ThreeVector3, sun: ThreeVector3, moonLit: number): number {
    const uniforms = this.sky.material.uniforms, eye = view.camera.position, tangent = uniforms.tangent!.value as Vector2;
    const ray = new ThreeVector3(), offset = new ThreeVector3(), sunward = sun.clone().normalize();
    const hit = (centre: ThreeVector3 | null, radius: number): number | null => {
      offset.copy(eye);
      if (centre) offset.sub(centre);
      const b = offset.dot(ray), c = offset.lengthSq() - radius * radius, h = b * b - c;
      const t = h < 0 ? -1 : -b - Math.sqrt(h);
      return t > 0 ? Math.max(0, offset.addScaledVector(ray, t).normalize().dot(sunward)) : null;
    };
    const side = 9;
    let light = 0;
    for (let row = 0; row < side; row += 1) for (let column = 0; column < side; column += 1) {
      const x = (2 * (column + 0.5) / side - 1) * tangent.x, y = (2 * (row + 0.5) / side - 1) * tangent.y;
      ray.copy(uniforms.forward!.value as ThreeVector3).addScaledVector(uniforms.right!.value as ThreeVector3, x).addScaledVector(uniforms.up!.value as ThreeVector3, y).normalize();
      const earth = hit(null, 1), lunar = view.moonShown ? hit(moon, MOON_RADIUS) : null;
      light += earth ?? (lunar === null ? 0 : lunar * moonLit * 0.6);
    }
    return light / (side * side);
  }

  private resize(width: number, height: number): void {
    if (this.target?.width === width && this.target.height === height) return;
    this.release();
    const options = { type: HalfFloatType, minFilter: LinearFilter, magFilter: LinearFilter, colorSpace: LinearSRGBColorSpace } as const;
    this.target = new WebGLRenderTarget(width, height, { ...options, depthBuffer: true });
    this.chain = Array.from({ length: BLOOM_LEVELS }, (_, level) => new WebGLRenderTarget(Math.max(1, width >> (level + 1)), Math.max(1, height >> (level + 1)), { ...options, depthBuffer: false }));
  }
  private release(): void {
    this.target?.dispose();
    for (const level of this.chain) level.dispose();
  }

  dispose(): void {
    this.release();
    const uniforms = this.sky.material.uniforms;
    for (const key of ["airLut", "moonHeight"]) (uniforms[key]!.value as Texture).dispose();
    this.blankMap.dispose();
    for (const object of [this.sky, this.stars, this.quad]) object.geometry.dispose();
    for (const material of [this.sky.material, this.stars.material, this.down, this.up, this.develop]) material.dispose();
  }
}
