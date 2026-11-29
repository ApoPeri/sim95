// Draws megaconstellations (src/core/propagation/megaconstellation.ts) as one point cloud whose
// positions are computed in the vertex shader. Each member's secular-J2 motion is two angles
// growing at constant rates, so the GPU only needs the angles at a base time, the rates and
// Δt = now − base. The CPU never touches members per frame.
//
// float32 precision: the shader's Δt stays within REBASE_WINDOW_S of the base. Past that the
// base moves to the current time and the angles are recomputed in float64 (one pass over the
// members, a few ms per million), so u̇·Δt stays under ~2 rad and its float32 rounding under a
// metre or so. Without rebasing, a day out the positions would drift by tens of metres and the
// GPU's sin/cos lose accuracy on large arguments.
import {
  BufferAttribute, BufferGeometry, Color, DynamicDrawUsage, Points, ShaderMaterial, Sphere, Vector3 as ThreeVector3,
} from "three";
import { WGS84_SEMI_MAJOR_AXIS_M } from "../../core/constants.ts";
import { buildMegaconstellation, megaconstellationAnglesAt, type MegaconstellationPopulation } from "../../core/propagation/megaconstellation.ts";
import type { Megaconstellation, Mission } from "../../core/types.ts";

const REBASE_WINDOW_S = 1800;

const vertexShader = /* glsl */ `
  // position = (orbit radius in Earth radii, inclination, unused)
  attribute float raan;
  attribute float latitude;
  attribute vec2 rates;
  attribute vec3 color;
  uniform float dt;
  uniform float pointSize;
  varying vec3 vColor;
  const float TAU = 6.283185307179586;
  void main() {
    float node = raan + rates.x * dt;
    float u = mod(latitude + rates.y * dt, TAU);
    float cosO = cos(node), sinO = sin(node), cosU = cos(u), sinU = sin(u);
    float cosI = cos(position.y), sinI = sin(position.y);
    vec3 eci = position.x * vec3(cosO * cosU - sinO * sinU * cosI, sinO * cosU + cosO * sinU * cosI, sinU * sinI);
    // Render axes are (x, z, −y) of ECI; see render-frame.ts.
    vec4 view = modelViewMatrix * vec4(eci.x, eci.z, -eci.y, 1.0);
    gl_Position = projectionMatrix * view;
    gl_PointSize = pointSize;
    vColor = color;
  }
`;

const fragmentShader = /* glsl */ `
  uniform float opacity;
  varying vec3 vColor;
  void main() {
    vec2 offset = gl_PointCoord - 0.5;
    if (dot(offset, offset) > 0.25) discard;
    gl_FragColor = vec4(vColor, opacity);
    #include <colorspace_fragment>
  }
`;

/** A stable key for the parts of the specs that change where members are. */
function signatureOf(specs: readonly Megaconstellation[], missionEpochUnixS: number): string {
  return JSON.stringify([missionEpochUnixS, specs.map(({ id, color, epochUnixS, shells }) => [id, color, epochUnixS, shells])]);
}

export class MegaconstellationPoints {
  readonly object: Points<BufferGeometry, ShaderMaterial>;
  private populations: readonly MegaconstellationPopulation[] = [];
  private signature = "";
  private baseUnixS = Number.NaN;
  private count = 0;

  constructor() {
    this.object = new Points(new BufferGeometry(), new ShaderMaterial({
      uniforms: { dt: { value: 0 }, pointSize: { value: 2 }, opacity: { value: 1 } },
      vertexShader, fragmentShader,
      // Translucent, so a dense cloud reads as a haze with the Earth showing through.
      transparent: true, depthWrite: false,
    }));
    this.object.frustumCulled = false;
    this.object.visible = false;
    this.object.name = "megaconstellations";
  }

  /** Total members drawn. */
  get memberCount(): number {
    return this.count;
  }

  setMission(mission: Mission): void {
    const specs = mission.megaconstellations ?? [];
    const signature = signatureOf(specs, mission.epochUnixS);
    if (signature === this.signature) return;
    this.signature = signature;
    this.populations = specs.map(spec => buildMegaconstellation(spec, mission.epochUnixS));
    this.count = this.populations.reduce((sum, population) => sum + population.count, 0);
    const old = this.object.geometry;
    const geometry = new BufferGeometry();
    const shape = new Float32Array(this.count * 3);
    const rates = new Float32Array(this.count * 2);
    const colors = new Float32Array(this.count * 3);
    const color = new Color();
    let offset = 0;
    specs.forEach((spec, specIndex) => {
      const population = this.populations[specIndex]!;
      const shellColors = spec.shells.map(shell => color.set(shell.color ?? spec.color).toArray() as [number, number, number]);
      for (let index = 0; index < population.count; index += 1) {
        const at = offset + index;
        shape[3 * at] = population.radiusM[index]! / WGS84_SEMI_MAJOR_AXIS_M;
        shape[3 * at + 1] = population.inclinationRad[index]!;
        rates[2 * at] = population.raanRateRadS[index]!;
        rates[2 * at + 1] = population.latitudeRateRadS[index]!;
        const rgb = shellColors[population.shell[index]!]!;
        colors.set(rgb, 3 * at);
      }
      offset += population.count;
    });
    geometry.setAttribute("position", new BufferAttribute(shape, 3));
    geometry.setAttribute("rates", new BufferAttribute(rates, 2));
    geometry.setAttribute("color", new BufferAttribute(colors, 3));
    for (const name of ["raan", "latitude"]) geometry.setAttribute(name, new BufferAttribute(new Float32Array(this.count), 1).setUsage(DynamicDrawUsage));
    const outer = this.populations.reduce((most, population) => population.radiusM.reduce((max, value) => Math.max(max, value), most), 0) / WGS84_SEMI_MAJOR_AXIS_M;
    geometry.boundingSphere = new Sphere(new ThreeVector3(), outer);
    this.object.geometry = geometry;
    old.dispose();
    this.object.visible = this.count > 0;
    this.baseUnixS = Number.NaN;
  }

  /** Moves the points to `timeUnixS`; `pixelRatio` keeps dots the same size on dense screens. */
  update(timeUnixS: number, pixelRatio: number, visible = true): void {
    this.object.visible = visible && this.count > 0;
    if (!this.object.visible) return;
    if (!(Math.abs(timeUnixS - this.baseUnixS) <= REBASE_WINDOW_S)) this.rebase(timeUnixS);
    const uniforms = this.object.material.uniforms;
    uniforms.dt!.value = timeUnixS - this.baseUnixS;
    // A million dots at full size and opacity hide the Earth; a few thousand need to be seen.
    uniforms.pointSize!.value = (this.count > 200_000 ? 1 : this.count > 20_000 ? 1.5 : 3) * pixelRatio;
    uniforms.opacity!.value = this.count > 200_000 ? 0.35 : this.count > 20_000 ? 0.6 : 1;
  }

  private rebase(timeUnixS: number): void {
    const raan = this.object.geometry.getAttribute("raan") as BufferAttribute;
    const latitude = this.object.geometry.getAttribute("latitude") as BufferAttribute;
    let offset = 0;
    for (const population of this.populations) {
      megaconstellationAnglesAt(population, timeUnixS,
        (raan.array as Float32Array).subarray(offset, offset + population.count),
        (latitude.array as Float32Array).subarray(offset, offset + population.count));
      offset += population.count;
    }
    raan.needsUpdate = true;
    latitude.needsUpdate = true;
    this.baseUnixS = timeUnixS;
  }

  dispose(): void {
    this.object.geometry.dispose();
    this.object.material.dispose();
  }
}
