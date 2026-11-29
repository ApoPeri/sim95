// Draws constellations made as points (src/core/propagation/megaconstellation.ts): one point
// cloud per constellation, positions computed in the vertex shader. A shell's members share
// radius, inclination and secular-J2 rates (uniforms); per member the GPU only needs the node
// and argument of latitude at a base time, which grow at those rates over Δt = now − base. The
// CPU never touches members per frame.
//
// float32 precision: the shader's Δt stays within REBASE_WINDOW_S of the base. Past that the
// base moves to the current time and the angles are recomputed in float64 (one pass over the
// members, a few ms per million), so u̇·Δt stays under ~2 rad and its float32 rounding under a
// metre or so. Without rebasing, a day out the positions would drift by tens of metres and the
// GPU's sin/cos lose accuracy on large arguments.
import { BufferAttribute, BufferGeometry, Color, DynamicDrawUsage, Group, Points, ShaderMaterial, Sphere, Vector2, Vector3 as ThreeVector3 } from "three";
import { WGS84_SEMI_MAJOR_AXIS_M } from "../../core/constants.ts";
import { buildMegaconstellation, megaconstellationAnglesAt, megaconstellationTotal, type MegaconstellationPopulation } from "../../core/propagation/megaconstellation.ts";
import type { Mission } from "../../core/types.ts";

const REBASE_WINDOW_S = 1800;

const vertexShader = /* glsl */ `
  // position.xy = (node, argument of latitude) at the base time.
  uniform float dt;
  uniform float radius;
  uniform float inclination;
  uniform vec2 rates;
  uniform float pointSize;
  const float TAU = 6.283185307179586;
  void main() {
    float node = position.x + rates.x * dt;
    float u = mod(position.y + rates.y * dt, TAU);
    float cosO = cos(node), sinO = sin(node), cosU = cos(u), sinU = sin(u);
    float cosI = cos(inclination), sinI = sin(inclination);
    vec3 eci = radius * vec3(cosO * cosU - sinO * sinU * cosI, sinO * cosU + cosO * sinU * cosI, sinU * sinI);
    // Render axes are (x, z, −y) of ECI; see render-frame.ts.
    gl_Position = projectionMatrix * modelViewMatrix * vec4(eci.x, eci.z, -eci.y, 1.0);
    gl_PointSize = pointSize;
  }
`;

const fragmentShader = /* glsl */ `
  uniform vec3 color;
  uniform float opacity;
  void main() {
    vec2 offset = gl_PointCoord - 0.5;
    if (dot(offset, offset) > 0.25) discard;
    gl_FragColor = vec4(color, opacity);
    #include <colorspace_fragment>
  }
`;

interface Cloud {
  readonly population: MegaconstellationPopulation;
  readonly points: Points<BufferGeometry, ShaderMaterial>;
  readonly signature: string;
  baseUnixS: number;
}

export class MegaconstellationPoints {
  readonly object = new Group();
  private clouds = new Map<string, Cloud>();
  private total = 0;

  constructor() {
    this.object.name = "megaconstellations";
  }

  /** Members drawn across every constellation. */
  get memberCount(): number {
    return this.total;
  }

  setMission(mission: Mission): void {
    const next = new Map<string, Cloud>();
    for (const group of mission.groups) {
      const spec = group.megaconstellation;
      if (!spec) continue;
      const signature = JSON.stringify([mission.epochUnixS, spec]);
      const existing = this.clouds.get(group.id);
      const cloud = existing?.signature === signature ? existing : this.createCloud(buildMegaconstellation({ id: group.id, megaconstellation: spec }, mission.epochUnixS), signature);
      cloud.points.material.uniforms.color!.value.set(group.color);
      next.set(group.id, cloud);
    }
    for (const [id, cloud] of this.clouds) {
      if (next.get(id) === cloud) continue;
      this.object.remove(cloud.points);
      cloud.points.geometry.dispose();
      cloud.points.material.dispose();
    }
    for (const cloud of next.values()) if (cloud.points.parent !== this.object) this.object.add(cloud.points);
    this.clouds = next;
    this.total = megaconstellationTotal(mission);
  }

  private createCloud(population: MegaconstellationPopulation, signature: string): Cloud {
    const geometry = new BufferGeometry();
    geometry.setAttribute("position", new BufferAttribute(new Float32Array(population.count * 2), 2).setUsage(DynamicDrawUsage));
    const radius = population.radiusM / WGS84_SEMI_MAJOR_AXIS_M;
    geometry.boundingSphere = new Sphere(new ThreeVector3(), radius);
    const points = new Points(geometry, new ShaderMaterial({
      uniforms: {
        dt: { value: 0 }, radius: { value: radius }, inclination: { value: population.inclinationRad },
        rates: { value: new Vector2(population.raanRateRadS, population.latitudeRateRadS) },
        color: { value: new Color() }, pointSize: { value: 2 }, opacity: { value: 1 },
      },
      vertexShader, fragmentShader,
      // Translucent, so a dense cloud reads as a haze with the Earth showing through.
      transparent: true, depthWrite: false,
    }));
    points.frustumCulled = false;
    return { population, points, signature, baseUnixS: Number.NaN };
  }

  /** Moves the points to `timeUnixS`; `pixelRatio` keeps dots the same size on dense screens. */
  update(timeUnixS: number, pixelRatio: number, visible = true): void {
    this.object.visible = visible && this.total > 0;
    if (!this.object.visible) return;
    // A million dots at full size and opacity hide the Earth; a few thousand need to be seen.
    const size = (this.total > 200_000 ? 1 : this.total > 20_000 ? 1.5 : 3) * pixelRatio;
    const opacity = this.total > 200_000 ? 0.35 : this.total > 20_000 ? 0.6 : 1;
    for (const cloud of this.clouds.values()) {
      if (!(Math.abs(timeUnixS - cloud.baseUnixS) <= REBASE_WINDOW_S)) this.rebase(cloud, timeUnixS);
      const uniforms = cloud.points.material.uniforms;
      uniforms.dt!.value = timeUnixS - cloud.baseUnixS;
      uniforms.pointSize!.value = size;
      uniforms.opacity!.value = opacity;
    }
  }

  private rebase(cloud: Cloud, timeUnixS: number): void {
    const attribute = cloud.points.geometry.getAttribute("position") as BufferAttribute;
    const count = cloud.population.count;
    const raan = new Float32Array(count), latitude = new Float32Array(count);
    megaconstellationAnglesAt(cloud.population, timeUnixS, raan, latitude);
    const array = attribute.array as Float32Array;
    for (let index = 0; index < count; index += 1) {
      array[2 * index] = raan[index]!;
      array[2 * index + 1] = latitude[index]!;
    }
    attribute.needsUpdate = true;
    cloud.baseUnixS = timeUnixS;
  }

  dispose(): void {
    for (const cloud of this.clouds.values()) {
      cloud.points.geometry.dispose();
      cloud.points.material.dispose();
    }
    this.clouds.clear();
  }
}
