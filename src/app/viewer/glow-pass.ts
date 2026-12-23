// An optional soft glow around network links and city lights. What glows is in its own layer
// (GLOW_LAYER), with the globe, which hides what is behind it and shows only its city lights. The
// layer is drawn small, blurred by halving it a few times and adding the halves back up, and laid
// over the finished frame. Everything else, the handles above all, is never drawn into it.
import { AdditiveBlending, CustomBlending, HalfFloatType, LinearFilter, Mesh, NoBlending, OneFactor, OneMinusDstColorFactor, OrthographicCamera, PlaneGeometry, Scene, ShaderMaterial, Vector2, WebGLRenderTarget, type PerspectiveCamera, type Texture, type WebGLRenderer } from "three";
import { ditherShader } from "./earth-shaders.ts";

/** Objects in this layer glow. */
export const GLOW_LAYER = 1;
const LEVELS = 5;

const vertexShader = /* glsl */ `
  varying vec2 vUv;
  void main() {
    vUv = uv;
    gl_Position = vec4(position.xy, 0.0, 1.0);
  }
`;
// Four samples between texels average sixteen of them.
const downShader = /* glsl */ `
  uniform sampler2D source;
  uniform vec2 texel;
  varying vec2 vUv;
  void main() {
    gl_FragColor = 0.25 * (texture2D(source, vUv + texel * vec2(-1.0, -1.0)) + texture2D(source, vUv + texel * vec2(1.0, -1.0))
      + texture2D(source, vUv + texel * vec2(-1.0, 1.0)) + texture2D(source, vUv + texel));
  }
`;
// A 3 × 3 tent, so the coarse levels do not show as squares.
const tent = /* glsl */ `
  uniform sampler2D source;
  uniform vec2 texel;
  uniform float strength;
  varying vec2 vUv;
  vec3 tent() {
    vec3 sum = texture2D(source, vUv).rgb * 4.0;
    sum += (texture2D(source, vUv + texel * vec2(1.0, 0.0)).rgb + texture2D(source, vUv - texel * vec2(1.0, 0.0)).rgb
      + texture2D(source, vUv + texel * vec2(0.0, 1.0)).rgb + texture2D(source, vUv - texel * vec2(0.0, 1.0)).rgb) * 2.0;
    sum += texture2D(source, vUv + texel).rgb + texture2D(source, vUv - texel).rgb
      + texture2D(source, vUv + texel * vec2(1.0, -1.0)).rgb + texture2D(source, vUv + texel * vec2(-1.0, 1.0)).rgb;
    return sum / 16.0;
  }
`;
const upShader = `${tent} void main() { gl_FragColor = vec4(tent() * strength, 1.0); }`;
// Encoded for the display, which keeps each link's own hue; the curve holds bright knots of links
// back from burning out to white.
const finalShader = `const float EXPOSURE = 0.22; ${tent} ${ditherShader}
  void main() {
    vec3 light = tent() * EXPOSURE;
    light /= 1.0 + max(light.r, max(light.g, light.b));
    gl_FragColor = vec4(dithered(pow(light, vec3(1.0 / 2.2)) * strength), 1.0);
  }`;

export class GlowPass {
  private targets: WebGLRenderTarget[] = [];
  private readonly down = this.material(downShader, false);
  private readonly up = this.material(upShader, true);
  private readonly final = this.material(finalShader, true);
  private readonly quad = new Mesh(new PlaneGeometry(2, 2), this.down);
  private readonly quadScene = new Scene();
  private readonly camera = new OrthographicCamera(-1, 1, 1, -1, 0, 1);

  constructor() {
    this.quad.frustumCulled = false;
    // A screen blend: full over the dark, little over sunlit ground, which it would only wash out.
    Object.assign(this.final, { blending: CustomBlending, blendSrc: OneMinusDstColorFactor, blendDst: OneFactor });
    this.quadScene.add(this.quad);
  }

  private material(fragmentShader: string, add: boolean): ShaderMaterial {
    return new ShaderMaterial({ uniforms: { source: { value: null }, texel: { value: new Vector2() }, strength: { value: 1 } }, vertexShader, fragmentShader, depthTest: false, depthWrite: false, transparent: add, blending: add ? AdditiveBlending : NoBlending });
  }

  /** Lays the glow over the frame on the canvas. Sizes are in CSS pixels, so it looks the same on every screen. */
  render(renderer: WebGLRenderer, scene: Scene, camera: PerspectiveCamera, width: number, height: number, strength: number): void {
    this.resize(Math.ceil(width / 2), Math.ceil(height / 2));
    const { background, matrixWorldAutoUpdate } = scene, mask = camera.layers.mask, autoClear = renderer.autoClear;
    try {
      scene.background = null;
      scene.matrixWorldAutoUpdate = false;
      camera.layers.set(GLOW_LAYER);
      renderer.autoClear = true;
      renderer.setRenderTarget(this.targets[0]!);
      renderer.render(scene, camera);
      for (let level = 1; level < LEVELS; level += 1) this.pass(renderer, this.down, this.targets[level - 1]!.texture, this.targets[level]!, 1);
      renderer.autoClear = false;
      for (let level = LEVELS - 1; level > 1; level -= 1) this.pass(renderer, this.up, this.targets[level]!.texture, this.targets[level - 1]!, 0.65);
      this.pass(renderer, this.final, this.targets[1]!.texture, null, strength);
    } finally {
      renderer.setRenderTarget(null);
      renderer.autoClear = autoClear;
      camera.layers.mask = mask;
      scene.background = background;
      scene.matrixWorldAutoUpdate = matrixWorldAutoUpdate;
    }
  }

  private pass(renderer: WebGLRenderer, material: ShaderMaterial, source: Texture, target: WebGLRenderTarget | null, strength: number): void {
    const image = source.image as { width: number; height: number };
    material.uniforms.source!.value = source;
    material.uniforms.strength!.value = strength;
    (material.uniforms.texel!.value as Vector2).set(1 / image.width, 1 / image.height);
    this.quad.material = material;
    renderer.setRenderTarget(target);
    renderer.render(this.quadScene, this.camera);
  }

  private resize(width: number, height: number): void {
    if (this.targets[0]?.width === width && this.targets[0].height === height) return;
    for (const target of this.targets) target.dispose();
    this.targets = Array.from({ length: LEVELS }, (_, level) => new WebGLRenderTarget(Math.max(1, width >> level), Math.max(1, height >> level), { type: HalfFloatType, minFilter: LinearFilter, magFilter: LinearFilter, depthBuffer: level === 0 }));
  }

  dispose(): void {
    for (const target of this.targets) target.dispose();
    for (const material of [this.down, this.up, this.final]) material.dispose();
    this.quad.geometry.dispose();
  }
}
