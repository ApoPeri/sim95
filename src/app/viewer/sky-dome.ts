// The sky behind everything: a star field fixed in inertial space, and a daylight sky lit by
// the Sun for views from the ground. Drawn first, without depth, on a sphere centred on the
// camera, so every other object draws over it whatever its distance.
import { AdditiveBlending, BackSide, BufferGeometry, Float32BufferAttribute, Group, Mesh, Points, ShaderMaterial, SphereGeometry, Vector3 as ThreeVector3, type Matrix4, type PerspectiveCamera } from "three";

/** "auto" lights the sky by the Sun's elevation at the camera, near the ground only. */
export type SkyMode = "auto" | "day" | "night";

export const SKY_MODES: readonly SkyMode[] = ["auto", "day", "night"];

const STAR_COUNT = 4000;

/** Below this height the auto sky is fully daylit (when the Sun is up), m. */
const DAYLIGHT_FULL_HEIGHT_M = 20_000;
/** Above this height the auto sky is black, m. */
const DAYLIGHT_NONE_HEIGHT_M = 120_000;

function smoothstep(edge0: number, edge1: number, x: number): number {
  const t = Math.min(1, Math.max(0, (x - edge0) / (edge1 - edge0)));
  return t * t * (3 - 2 * t);
}

/** A seeded generator, so the star field is the same on every load. */
function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function starGeometry(): BufferGeometry {
  const random = mulberry32(0x5eed95);
  const positions: number[] = [];
  const colors: number[] = [];
  const sizes: number[] = [];
  for (let index = 0; index < STAR_COUNT; index += 1) {
    // Uniform on the sphere, with a mild band along a "galactic" great circle for texture.
    let z = 2 * random() - 1;
    const band = random() < 0.35;
    if (band) z *= 0.18;
    const phi = 2 * Math.PI * random();
    const r = Math.sqrt(1 - z * z);
    const x = r * Math.cos(phi), y = r * Math.sin(phi);
    // Tilt the band about 60 degrees off the inertial equator.
    const tilt = 1.05;
    positions.push(x, y * Math.cos(tilt) - z * Math.sin(tilt), y * Math.sin(tilt) + z * Math.cos(tilt));
    // Most stars faint, a few bright: brightness follows a steep power law.
    const brightness = Math.pow(random(), band ? 9 : 6);
    const level = 0.25 + 0.75 * Math.pow(random(), 2) * 0.6 + brightness * 0.75;
    // Colour temperature: bluish to reddish white.
    const warmth = random();
    colors.push(level * (0.8 + 0.2 * warmth), level * (0.85 + 0.1 * warmth), level * (1.0 - 0.25 * warmth));
    sizes.push(1.0 + 3.0 * brightness);
  }
  const geometry = new BufferGeometry();
  geometry.setAttribute("position", new Float32BufferAttribute(positions, 3));
  geometry.setAttribute("color", new Float32BufferAttribute(colors, 3));
  geometry.setAttribute("size", new Float32BufferAttribute(sizes, 1));
  return geometry;
}

const domeVertex = /* glsl */ `
  varying vec3 vDirection;
  void main() {
    vDirection = position;
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  }
`;

const domeFragment = /* glsl */ `
  uniform vec3 up;
  uniform vec3 sun;
  uniform float day;
  uniform float brightness;
  uniform vec3 nightColor;
  varying vec3 vDirection;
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
    gl_FragColor = vec4(mix(nightColor, sky, day), 1.0);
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
    float falloff = 1.0 - smoothstep(0.15, 0.5, length(p));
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
      nightColor: { value: new ThreeVector3(0.027, 0.03, 0.045) },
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

  /**
   * Centres the sky on the camera and lights it.
   * @param upWorld the local vertical at the camera (unit, scene coordinates)
   * @param sunWorld the direction to the Sun (unit, scene coordinates)
   * @param inertialMatrix the inertial (ECI) group's world matrix: the stars are fixed in it
   * @param heightM the camera's height above the ellipsoid
   */
  update(camera: PerspectiveCamera, mode: SkyMode, upWorld: ThreeVector3, sunWorld: ThreeVector3, inertialMatrix: Matrix4, heightM: number, pixelRatio: number): void {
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
    this.starMaterial.uniforms.opacity!.value = Math.max(0, 1 - 1.4 * day);
    this.starMaterial.uniforms.pixelRatio!.value = pixelRatio;
    this.stars.visible = day < 0.7;
  }

  dispose(): void {
    this.dome.geometry.dispose();
    this.stars.geometry.dispose();
    this.domeMaterial.dispose();
    this.starMaterial.dispose();
  }
}
