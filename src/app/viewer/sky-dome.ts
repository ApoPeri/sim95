// The sky behind everything: the real stars, the Milky Way and the dust light of the zodiac, fixed
// in inertial space; the Sun with its corona when something eclipses it; and a daylight sky lit by
// the Sun for views from the ground. Drawn first, without depth, on a sphere centred on the
// camera, so every other object draws over it whatever its distance.
import { AdditiveBlending, BackSide, BufferGeometry, ClampToEdgeWrapping, Float32BufferAttribute, Group, LinearFilter, Matrix3, Mesh, OrthographicCamera, PlaneGeometry, Points, RepeatWrapping, Scene, ShaderMaterial, SphereGeometry, Vector3 as ThreeVector3, WebGLRenderTarget, type Matrix4, type PerspectiveCamera, type Texture, type WebGLRenderer } from "three";
import { ditherShader } from "./earth-shaders.ts";
import { ECLIPTIC_POLE, GALACTIC_CENTRE, GALACTIC_POLE, starField } from "./star-field.ts";

/** "auto" lights the sky by the Sun's elevation at the camera, near the ground only. */
export type SkyMode = "auto" | "day" | "night";

export const SKY_MODES: readonly SkyMode[] = ["auto", "day", "night"];

/** Faint stars besides the charted ones: about as many as the naked eye can see. */
const FAINT_STARS = 9000;
const glslVector = (v: readonly number[]): string => `vec3(${v.map(value => value.toFixed(6)).join(", ")})`;

/** Below this height the auto sky is fully daylit (when the Sun is up), m. */
const DAYLIGHT_FULL_HEIGHT_M = 20_000;
/** Above this height the auto sky is black, m. */
const DAYLIGHT_NONE_HEIGHT_M = 120_000;

function smoothstep(edge0: number, edge1: number, x: number): number {
  const t = Math.min(1, Math.max(0, (x - edge0) / (edge1 - edge0)));
  return t * t * (3 - 2 * t);
}

function starGeometry(): BufferGeometry {
  const positions: number[] = [], colors: number[] = [], sizes: number[] = [];
  for (const { direction, magnitude, colour } of starField(FAINT_STARS)) {
    // On a screen brightness cannot run over a thousandfold, so bright stars grow as well.
    const bright = Math.max(0, Math.min(1, (6.6 - magnitude) / 8));
    const level = 0.28 + 1.25 * bright ** 1.2;
    positions.push(...direction);
    colors.push(level * colour[0], level * colour[1], level * colour[2]);
    sizes.push(1.6 + 6.2 * bright ** 2.4);
  }
  const geometry = new BufferGeometry();
  geometry.setAttribute("position", new Float32BufferAttribute(positions, 3));
  geometry.setAttribute("color", new Float32BufferAttribute(colors, 3));
  geometry.setAttribute("size", new Float32BufferAttribute(sizes, 1));
  return geometry;
}

const noiseShader = /* glsl */ `
  float hash(vec3 p) { p = fract(p * vec3(0.1031, 0.1030, 0.0973)); p += dot(p, p.yxz + 33.33); return fract((p.x + p.y) * p.z); }
  float noise(vec3 x) {
    vec3 i = floor(x);
    vec3 f = fract(x);
    f = f * f * (3.0 - 2.0 * f);
    return mix(mix(mix(hash(i), hash(i + vec3(1, 0, 0)), f.x), mix(hash(i + vec3(0, 1, 0)), hash(i + vec3(1, 1, 0)), f.x), f.y),
               mix(mix(hash(i + vec3(0, 0, 1)), hash(i + vec3(1, 0, 1)), f.x), mix(hash(i + vec3(0, 1, 1)), hash(i + vec3(1, 1, 1)), f.x), f.y), f.z);
  }
`;

/** Unresolved starlight on the galaxy's true plane, with dust lanes and its bright heart in Sagittarius. */
export const milkyWayShader = /* glsl */ `
  ${noiseShader}
  // Each octave is turned off the last one's axes, which hides the noise's cubic grid.
  const mat3 TURN = mat3(0.00, 0.80, 0.60, -0.80, 0.36, -0.48, -0.60, -0.48, 0.64);
  float fbm(vec3 p, int octaves) {
    float sum = 0.0, weight = 0.5;
    for (int octave = 0; octave < octaves; octave++) { sum += weight * noise(p); p = TURN * p * 2.07; weight *= 0.5; }
    return sum;
  }
  vec3 milkyWay(vec3 v) {
    const vec3 POLE = ${glslVector(GALACTIC_POLE)}, CENTRE = ${glslVector(GALACTIC_CENTRE)};
    float latitude = dot(v, POLE);
    float toCentre = dot(normalize(v - POLE * latitude + 1e-6), CENTRE);
    vec3 q = v * 4.0;
    float cloud = fbm(q + 1.3 * fbm(q * 2.0, 3), 6);
    float dust = fbm(v.yzx * 7.0 + 9.0 + 0.9 * fbm(q * 3.0, 3), 6);
    float width = mix(0.085, 0.20, smoothstep(0.3, 1.0, toCentre));
    float plane = latitude + (cloud - 0.5) * 0.09;
    float band = exp(-plane * plane / (2.0 * width * width)) * mix(0.30, 1.0, smoothstep(-0.6, 0.9, toCentre));
    vec2 offCentre = vec2(acos(clamp(toCentre, -1.0, 1.0)) * 0.9, latitude * 1.8) / 0.30;
    float bulge = exp(-dot(offCentre, offCentre));
    float lane = (latitude + (cloud - 0.5) * 0.10) / 0.055;
    lane = exp(-lane * lane) * smoothstep(0.36, 0.62, dust) * smoothstep(-0.5, 0.5, toCentre + 0.3);
    vec3 tone = mix(vec3(0.52, 0.66, 1.0), vec3(1.0, 0.80, 0.58), clamp(bulge * 1.2 + smoothstep(0.2, 1.0, toCentre) * 0.35, 0.0, 1.0));
    return tone * (band * (0.35 + 1.1 * smoothstep(0.32, 0.72, cloud)) + bulge * 1.5) * (1.0 - 0.86 * lane);
  }
`;

/**
 * The Milky Way costs a couple of dozen noise lookups a pixel, and never changes: it is drawn once
 * into an equirectangular map, and every frame after reads that.
 */
const MILKY_WAY_WIDTH = 2048;
/** Light the map's full scale stands for; the galaxy's heart peaks just under it. */
const MILKY_WAY_SCALE = 2.6;
export const bakeFragment = /* glsl */ `
  varying vec2 vUv;
  ${milkyWayShader}
  void main() {
    float longitude = (vUv.x - 0.5) * 6.283185307179586, latitude = (vUv.y - 0.5) * 3.141592653589793;
    vec3 light = milkyWay(vec3(cos(latitude) * cos(longitude), sin(latitude), -cos(latitude) * sin(longitude)));
    // Stored as a square root, for more steps where it is dark.
    gl_FragColor = vec4(sqrt(light / ${MILKY_WAY_SCALE.toFixed(1)}), 1.0);
  }
`;

const domeVertex = /* glsl */ `
  varying vec3 vDirection;
  void main() {
    vDirection = position;
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  }
`;

const domeFragment = /* glsl */ `
  ${ditherShader}
  uniform vec3 up;
  uniform vec3 sun;
  uniform float day;
  uniform float brightness;
  uniform vec3 nightColor;
  uniform float sunShown;
  // How much of the Sun is hidden from the camera by the Earth or the Moon, 0 to 1.
  uniform float eclipse;
  uniform float sunAngular;
  // Scene to inertial axes, in which the stars stand still.
  uniform mat3 toInertial;
  uniform sampler2D galaxy;
  varying vec3 vDirection;
  ${noiseShader}
  vec3 starlight(vec3 d) {
    vec2 uv = vec2(0.5 + atan(-d.z, d.x) / 6.283185307179586, 0.5 + asin(clamp(d.y, -1.0, 1.0)) / 3.141592653589793);
    vec3 stored = textureLod(galaxy, uv, 0.0).rgb;
    // The finest grain is made here: a map this size is soft in a close-up.
    return stored * stored * (0.8 + 0.4 * noise(d * 260.0));
  }
  // Dust in the plane of the planets, lit by the Sun: a faint cone along the ecliptic.
  vec3 zodiacalLight(vec3 d, float mu) {
    float along = acos(clamp(mu, -1.0, 1.0)), across = asin(clamp(dot(d, ${glslVector(ECLIPTIC_POLE)}), -1.0, 1.0));
    return vec3(1.0, 0.90, 0.78) * 0.013 * pow(sqrt(along * along + 9.0 * across * across) + 0.12, -1.35);
  }
  // The Sun's corona, streaming a dozen radii out. Only an eclipse is dark enough to show it.
  vec3 corona(vec3 d, float mu) {
    float radii = acos(clamp(mu, -1.0, 1.0)) / sunAngular;
    if (radii > 14.0) return vec3(0.0);
    vec3 around = normalize(cross(d, sun) + 1e-9);
    float rays = noise(around * 3.0 + 3.0);
    rays = 0.75 + 0.7 * rays * rays + 0.12 * noise(around * 11.0);
    float r = max(radii, 1.0), fade = 1.0 - radii / 14.0;
    return vec3(0.95, 0.97, 1.0) * rays * (0.85 * pow(r, -4.5) + 0.32 * pow(r, -1.7)) * fade * fade;
  }
  void main() {
    vec3 v = normalize(vDirection);
    float h = dot(v, up);
    float s = dot(sun, up);
    float t = pow(clamp(h, 0.0, 1.0), 0.45);
    vec3 zenith = vec3(0.09, 0.30, 0.74);
    vec3 horizon = vec3(0.62, 0.77, 0.94);
    vec3 sky = mix(horizon, zenith, t);
    if (h < 0.0) sky = mix(horizon, horizon * 0.5, clamp(-h * 4.0, 0.0, 1.0));
    // Warm horizon on the Sun's side while it is low.
    vec3 flatV = v - up * h;
    vec3 flatSun = sun - up * s;
    float toward = (dot(flatV, flatV) > 1e-8 && dot(flatSun, flatSun) > 1e-8) ? max(dot(normalize(flatV), normalize(flatSun)), 0.0) : 0.0;
    float low = 1.0 - smoothstep(0.0, 0.3, abs(s));
    sky = mix(sky, vec3(1.0, 0.55, 0.28), low * toward * toward * (1.0 - t) * 0.65);
    sky *= brightness;
    float mu = max(dot(v, sun), 0.0);
    // A broad halo, a tight glare, and the disc itself (about half a degree across).
    sky += vec3(1.0, 0.95, 0.85) * (pow(mu, 16.0) * 0.18 + pow(mu, 1500.0) * 0.55 + smoothstep(0.99995, 0.99998, mu) * 2.0);
    vec3 night = nightColor;
    if (day < 1.0) {
      vec3 inertial = toInertial * v;
      night += starlight(inertial) * 0.20;
      if (sunShown > 0.0) {
        night += zodiacalLight(inertial, mu);
        // The Sun in a black sky: a disc and the glare around it, without a daylit halo. The glare
        // is made in the eye, so it goes when the disc is covered.
        night += (1.0 - eclipse) * (vec3(1.0, 0.97, 0.90) * smoothstep(0.99994, 0.99998, mu) * 1.5
          + vec3(1.0, 0.86, 0.62) * (pow(mu, 9000.0) * 0.9 + pow(mu, 700.0) * 0.30 + pow(mu, 60.0) * 0.07));
        if (eclipse > 0.9) night += corona(v, mu) * smoothstep(0.9, 1.0, eclipse);
      }
      // Dither: these are the darkest gradients on screen, and 8 bits would band them.
      night += (fract(sin(dot(gl_FragCoord.xy, vec2(12.9898, 78.233))) * 43758.5453) - 0.5) / 255.0;
    }
    gl_FragColor = vec4(mix(night, dithered(sky), day), 1.0);
  }
`;

const starVertex = /* glsl */ `
  attribute float size;
  attribute vec3 color;
  uniform float pixelRatio;
  varying vec3 vColor;
  void main() {
    vColor = color;
    gl_PointSize = size * pixelRatio;
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  }
`;

const starFragment = /* glsl */ `
  uniform float opacity;
  varying vec3 vColor;
  void main() {
    vec2 p = gl_PointCoord - 0.5;
    float r = length(p);
    // A hard core with a soft skirt, so bright stars bloom instead of drawing as discs.
    float falloff = (1.0 - smoothstep(0.10, 0.28, r)) * 0.75 + pow(max(1.0 - 2.0 * r, 0.0), 2.0) * 0.45;
    gl_FragColor = vec4(vColor * falloff * opacity, 1.0);
  }
`;

export class SkyDome {
  readonly object = new Group();
  private readonly domeMaterial = new ShaderMaterial({
    uniforms: {
      up: { value: new ThreeVector3(0, 1, 0) },
      sun: { value: new ThreeVector3(1, 0, 0) },
      day: { value: 0 },
      brightness: { value: 1 },
      nightColor: { value: new ThreeVector3(0.014, 0.016, 0.028) },
      sunShown: { value: 1 },
      toInertial: { value: new Matrix3() },
      eclipse: { value: 0 },
      sunAngular: { value: 0.00465 },
      galaxy: { value: null },
    },
    vertexShader: domeVertex,
    fragmentShader: domeFragment,
    side: BackSide,
    depthTest: false,
    depthWrite: false,
  });
  private readonly starMaterial = new ShaderMaterial({
    uniforms: { opacity: { value: 1 }, pixelRatio: { value: 1 } },
    vertexShader: starVertex,
    fragmentShader: starFragment,
    blending: AdditiveBlending,
    depthTest: false,
    depthWrite: false,
  });
  private readonly dome = new Mesh(new SphereGeometry(1, 48, 24), this.domeMaterial);
  private readonly stars = new Points(starGeometry(), this.starMaterial);
  private milkyWay: WebGLRenderTarget | null = null;
  /** The Milky Way's map (square roots of light), once prepare has drawn it. */
  get galaxy(): Texture | null { return this.milkyWay?.texture ?? null; }
  /** How daylit the sky is now, 0 (night) to 1; for tests and the HUD. */
  daylight = 0;

  constructor() {
    // Opaque-pass objects draw in render order: the dome first, then the stars over it, then
    // everything else (nothing tests against their depth, as neither writes any).
    this.dome.renderOrder = -1001;
    this.stars.renderOrder = -1000;
    for (const object of [this.dome, this.stars]) object.frustumCulled = false;
    this.object.add(this.dome, this.stars);
  }

  /** Draws the Milky Way's map, once: call before the first frame. */
  prepare(renderer: WebGLRenderer): void {
    if (this.milkyWay) return;
    const target = this.milkyWay = new WebGLRenderTarget(MILKY_WAY_WIDTH, MILKY_WAY_WIDTH / 2, { wrapS: RepeatWrapping, wrapT: ClampToEdgeWrapping, minFilter: LinearFilter, magFilter: LinearFilter, depthBuffer: false, generateMipmaps: false });
    const quad = new Mesh(new PlaneGeometry(2, 2), new ShaderMaterial({ vertexShader: "varying vec2 vUv; void main() { vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }", fragmentShader: bakeFragment, depthTest: false, depthWrite: false }));
    quad.frustumCulled = false;
    const scene = new Scene();
    scene.add(quad);
    renderer.setRenderTarget(target);
    renderer.render(scene, new OrthographicCamera(-1, 1, 1, -1, 0, 1));
    renderer.setRenderTarget(null);
    quad.geometry.dispose();
    quad.material.dispose();
    this.domeMaterial.uniforms.galaxy!.value = target.texture;
  }

  /**
   * Centres the sky on the camera and lights it.
   * @param upWorld the local vertical at the camera (unit, scene coordinates)
   * @param sunWorld the direction to the Sun (unit, scene coordinates)
   * @param inertialMatrix the inertial (ECI) group's world matrix: the stars are fixed in it
   * @param heightM the camera's height above the ellipsoid
   * @param eclipse how much of the Sun the Earth or the Moon hides from the camera, 0 to 1
   */
  update(camera: PerspectiveCamera, mode: SkyMode, upWorld: ThreeVector3, sunWorld: ThreeVector3, inertialMatrix: Matrix4, heightM: number, pixelRatio: number, eclipse = 0): void {
    this.object.position.copy(camera.position);
    // Anywhere between the near and far planes will do: nothing tests against the sky's depth.
    this.object.scale.setScalar((camera.near + camera.far) / 2);
    this.object.updateMatrix();
    this.stars.quaternion.setFromRotationMatrix(inertialMatrix);
    const sunElevation = upWorld.dot(sunWorld);
    let day: number;
    let brightness: number;
    if (mode === "night") { day = 0; brightness = 1; }
    else if (mode === "day") { day = 1; brightness = 1; }
    else {
      // Daylight from about 6 degrees below the horizon (civil twilight) to just above it.
      const sunUp = smoothstep(-0.1, 0.06, sunElevation);
      day = sunUp * (1 - smoothstep(DAYLIGHT_FULL_HEIGHT_M, DAYLIGHT_NONE_HEIGHT_M, heightM));
      brightness = 0.45 + 0.55 * smoothstep(-0.05, 0.3, sunElevation);
    }
    this.daylight = day;
    const uniforms = this.domeMaterial.uniforms;
    (uniforms.up!.value as ThreeVector3).copy(upWorld);
    (uniforms.sun!.value as ThreeVector3).copy(sunWorld);
    uniforms.day!.value = day;
    uniforms.brightness!.value = brightness;
    // A forced night sky is a planetarium: no Sun in it.
    uniforms.sunShown!.value = mode === "night" ? 0 : 1;
    uniforms.eclipse!.value = eclipse;
    (uniforms.toInertial!.value as Matrix3).setFromMatrix4(inertialMatrix).transpose();
    this.starMaterial.uniforms.opacity!.value = Math.max(0, 1 - 1.4 * day);
    this.starMaterial.uniforms.pixelRatio!.value = pixelRatio;
    this.stars.visible = day < 0.7;
  }

  dispose(): void {
    this.milkyWay?.dispose();
    this.dome.geometry.dispose();
    this.stars.geometry.dispose();
    this.domeMaterial.dispose();
    this.starMaterial.dispose();
  }
}
