// Atmospheric haze and aberration for views from the ground. After the scene is drawn, the
// frame is copied and redrawn through the air above the observer, by the airmass along each
// pixel's line of sight:
//  - extinction dims and reddens what lies behind the air (stars and satellites fade into the
//    horizon), and in-scattered light (daylit haze, a faint glow at night) takes its place;
//  - atmospheric dispersion lifts blue above red, most near the horizon, where refraction is
//    strongest (exaggerated about tenfold so it shows at ordinary fields of view);
//  - seeing makes the image shimmer, more so through more air;
//  - a little radial colour fringing from the lens towards the frame's corners.
// The canvas holds display (sRGB) values whatever drew them, so the copy is taken from it and
// blended in approximately linear light.
import { FramebufferTexture, LinearFilter, Matrix3, Mesh, OrthographicCamera, PlaneGeometry, Scene, ShaderMaterial, Vector2, Vector3 as ThreeVector3, type PerspectiveCamera, type WebGLRenderer } from "three";
import { ditherShader } from "./earth-shaders.ts";

/** Below this camera height the effects are at full strength, m. */
export const ATMOSPHERE_FULL_HEIGHT_M = 2_000;
/** Above this camera height they are off, m. */
export const ATMOSPHERE_NONE_HEIGHT_M = 25_000;

/** Effect strength for a camera at this height: 1 on the ground, 0 from the stratosphere up. */
export function atmosphereStrength(heightM: number): number {
  const t = Math.min(1, Math.max(0, (heightM - ATMOSPHERE_FULL_HEIGHT_M) / (ATMOSPHERE_NONE_HEIGHT_M - ATMOSPHERE_FULL_HEIGHT_M)));
  return 1 - t * t * (3 - 2 * t);
}

/** What the pass needs to know about the sky this frame (scene coordinates). */
export interface AtmosphereState {
  /** Local vertical at the camera (unit). */
  readonly up: ThreeVector3;
  /** Direction to the Sun (unit). */
  readonly sun: ThreeVector3;
  /** How daylit the sky is, 0 (night) to 1. */
  readonly daylight: number;
  /** Overall strength, 0 (off) to 1. */
  readonly strength: number;
}

const vertex = /* glsl */ `
  varying vec2 vUv;
  void main() {
    vUv = uv;
    gl_Position = vec4(position.xy, 0.0, 1.0);
  }
`;

const fragment = /* glsl */ `
  ${ditherShader}
  uniform sampler2D tScene;
  uniform vec2 resolution;
  uniform mat4 projectionInverse;
  uniform vec2 projectionScale;
  uniform vec3 upView;
  uniform vec3 sunView;
  uniform float daylight;
  uniform float strength;
  uniform float pixelAngle;
  uniform float time;
  varying vec2 vUv;

  const float DEG = 0.017453292519943295;
  const float ARCMIN = DEG / 60.0;
  // Zenith optical depth (Rayleigh plus a light aerosol load) for red, green and blue.
  const vec3 TAU = vec3(0.11, 0.16, 0.29);
  // Blue's lift over green at the horizon (red sits 0.6 of this below), and seeing at the zenith.
  const float DISPERSION_HORIZON = 4.0 * ARCMIN;
  const float SEEING_ZENITH = 0.7 * ARCMIN;
  // Lens fringing at the frame's corners, pixels.
  const float LENS_FRINGE_PX = 1.4;

  // Relative airmass along a line of sight at this sine of elevation: Kasten and Young above
  // the horizon; below it, the path to the ground from a few hundred metres up.
  float airmass(float h) {
    if (h >= 0.0) {
      float elevationDeg = asin(h) / DEG;
      return 1.0 / (h + 0.50572 * pow(elevationDeg + 6.07995, -1.6364));
    }
    return min(37.9, 0.025 / max(-h, 1e-4));
  }

  // Refraction relative to its value at the horizon (Bennett's formula).
  float refraction(float h) {
    float elevationDeg = max(asin(h) / DEG, 0.0);
    return 1.0 / tan((elevationDeg + 7.31 / (elevationDeg + 4.4)) * DEG) / 34.5 * 0.5664;
  }

  float hash(vec3 p) {
    p = fract(p * 0.3183099 + 0.1);
    p *= 17.0;
    return fract(p.x * p.y * p.z * (p.x + p.y + p.z));
  }

  float noise(vec3 x) {
    vec3 i = floor(x);
    vec3 f = fract(x);
    f = f * f * (3.0 - 2.0 * f);
    return mix(mix(mix(hash(i), hash(i + vec3(1, 0, 0)), f.x), mix(hash(i + vec3(0, 1, 0)), hash(i + vec3(1, 1, 0)), f.x), f.y),
               mix(mix(hash(i + vec3(0, 0, 1)), hash(i + vec3(1, 0, 1)), f.x), mix(hash(i + vec3(0, 1, 1)), hash(i + vec3(1, 1, 1)), f.x), f.y), f.z) * 2.0 - 1.0;
  }

  vec2 project(vec3 p) {
    return projectionScale * p.xy / max(-p.z, 1e-6);
  }

  void main() {
    vec2 ndc = vUv * 2.0 - 1.0;
    vec4 clip = projectionInverse * vec4(ndc, 1.0, 1.0);
    vec3 view = normalize(clip.xyz / clip.w);
    float h = dot(view, upView);
    float X = airmass(h);

    // Which way is up on screen at this pixel, in pixels.
    vec2 screenUp = (project(view + upView * 1e-3) - project(view)) * resolution;
    screenUp = dot(screenUp, screenUp) > 1e-10 ? normalize(screenUp) : vec2(0.0, 1.0);
    vec2 texel = 1.0 / resolution;

    // Dispersion: blue lifted, red lowered, relative to green.
    float dispersionPx = min(DISPERSION_HORIZON * refraction(h) / pixelAngle, 5.0) * strength;
    vec2 blueShift = -screenUp * dispersionPx * texel;
    vec2 redShift = screenUp * dispersionPx * 0.6 * texel;

    // Seeing: a boiling, wind-carried displacement in sky angle, larger through more air.
    float seeingPx = min(SEEING_ZENITH * pow(X, 0.65) / pixelAngle, 3.5) * strength;
    vec2 angle = gl_FragCoord.xy * pixelAngle / (2.0 * DEG);
    vec3 cell = vec3(angle * 6.0 + vec2(time * 0.35, 0.0), time * 1.7);
    vec2 shimmer = vec2(noise(cell), noise(cell + vec3(19.1, 7.3, 3.7))) * seeingPx * texel;

    // Lens fringing, radial from the centre of the frame.
    vec2 centred = (vUv - 0.5) * vec2(resolution.x / resolution.y, 1.0);
    float cornerSq = 0.25 * (resolution.x * resolution.x / (resolution.y * resolution.y) + 1.0);
    float r2 = dot(centred, centred);
    vec2 radial = r2 > 1e-8 ? normalize(centred) * (LENS_FRINGE_PX * r2 / cornerSq * strength) * texel : vec2(0.0);

    vec2 uv = vUv + shimmer;
    vec3 display = vec3(
      texture2D(tScene, uv + redShift + radial).r,
      texture2D(tScene, uv).g,
      texture2D(tScene, uv + blueShift - radial).b);
    vec3 color = pow(display, vec3(2.2));

    // The haze the air scatters towards the eye: daylit horizon white-blue, warming towards a
    // low Sun and brightening around it; at night a faint airglow.
    float mu = dot(view, sunView);
    float sunHeight = dot(sunView, upView);
    vec3 flatView = view - upView * h;
    vec3 flatSun = sunView - upView * sunHeight;
    float toward = (dot(flatView, flatView) > 1e-8 && dot(flatSun, flatSun) > 1e-8) ? max(dot(normalize(flatView), normalize(flatSun)), 0.0) : 0.0;
    float lowSun = 1.0 - smoothstep(0.0, 0.3, abs(sunHeight));
    vec3 dayHaze = mix(vec3(0.50, 0.60, 0.74), vec3(1.0, 0.42, 0.16), lowSun * toward * toward * 0.7);
    dayHaze *= (0.5 + 0.5 * smoothstep(-0.05, 0.3, sunHeight)) * (1.0 + 2.5 * pow(max(mu, 0.0), 8.0));
    vec3 nightHaze = vec3(0.0045, 0.0050, 0.0075);
    vec3 haze = mix(nightHaze, dayHaze, daylight);

    // The sky dome already holds the light scattered along a path to the zenith, so only the
    // air beyond that is added here: the haze gathers at the horizon instead of paling the sky.
    vec3 transmission = exp(-TAU * max(X - 1.0, 0.0) * 0.6);
    vec3 hazed = color * transmission + haze * (1.0 - transmission);
    color = mix(color, hazed, strength);
    gl_FragColor = vec4(dithered(pow(max(color, 0.0), vec3(1.0 / 2.2))), 1.0);
  }
`;

export class AtmospherePass {
  private texture: FramebufferTexture | null = null;
  private readonly size = new Vector2();
  private readonly material = new ShaderMaterial({
    uniforms: {
      tScene: { value: null },
      resolution: { value: new Vector2(1, 1) },
      projectionInverse: { value: null },
      projectionScale: { value: new Vector2(1, 1) },
      upView: { value: new ThreeVector3(0, 1, 0) },
      sunView: { value: new ThreeVector3(1, 0, 0) },
      daylight: { value: 0 },
      strength: { value: 0 },
      pixelAngle: { value: 1e-3 },
      time: { value: 0 },
    },
    vertexShader: vertex,
    fragmentShader: fragment,
    depthTest: false,
    depthWrite: false,
  });
  private readonly scene = new Scene();
  private readonly camera = new OrthographicCamera(-1, 1, 1, -1, 0, 1);
  private readonly viewRotation = new Matrix3();

  constructor() {
    const quad = new Mesh(new PlaneGeometry(2, 2), this.material);
    quad.frustumCulled = false;
    this.scene.add(quad);
  }

  /** Redraws the frame already on the canvas through the atmosphere. */
  render(renderer: WebGLRenderer, camera: PerspectiveCamera, state: AtmosphereState): void {
    renderer.getDrawingBufferSize(this.size);
    const width = Math.max(1, Math.floor(this.size.x)), height = Math.max(1, Math.floor(this.size.y));
    if (!this.texture || this.texture.image.width !== width || this.texture.image.height !== height) {
      this.texture?.dispose();
      this.texture = new FramebufferTexture(width, height);
      this.texture.minFilter = LinearFilter;
      this.texture.magFilter = LinearFilter;
    }
    renderer.copyFramebufferToTexture(this.texture);
    const uniforms = this.material.uniforms;
    this.viewRotation.setFromMatrix4(camera.matrixWorldInverse);
    uniforms.tScene!.value = this.texture;
    (uniforms.resolution!.value as Vector2).set(width, height);
    uniforms.projectionInverse!.value = camera.projectionMatrixInverse;
    (uniforms.projectionScale!.value as Vector2).set(camera.projectionMatrix.elements[0]!, camera.projectionMatrix.elements[5]!);
    (uniforms.upView!.value as ThreeVector3).copy(state.up).applyMatrix3(this.viewRotation).normalize();
    (uniforms.sunView!.value as ThreeVector3).copy(state.sun).applyMatrix3(this.viewRotation).normalize();
    uniforms.daylight!.value = state.daylight;
    uniforms.strength!.value = state.strength;
    uniforms.pixelAngle!.value = camera.getEffectiveFOV() * Math.PI / 180 / height;
    uniforms.time!.value = (performance.now() / 1000) % 10_000;
    const autoClear = renderer.autoClear;
    renderer.autoClear = false;
    renderer.render(this.scene, this.camera);
    renderer.autoClear = autoClear;
  }

  dispose(): void {
    this.texture?.dispose();
    this.material.dispose();
    for (const child of this.scene.children) if (child instanceof Mesh) child.geometry.dispose();
  }
}
