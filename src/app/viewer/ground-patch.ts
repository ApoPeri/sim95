// A finely divided piece of the true ellipsoid under a low camera. The globe mesh is a 128×96
// sphere whose flat facets lie up to about 2 km inside the real surface: from orbit that cannot
// be seen, but from a few hundred metres it leaves a vehicle on its pad hanging above the ground.
// The patch is drawn with the globe's own material (its shader takes texture coordinates from
// the surface normal), out past the horizon, so near the camera it is the ground that is seen.
import { BufferAttribute, BufferGeometry, Mesh, Vector3 as ThreeVector3, type Material, type Object3D } from "three";
import { WGS84_SEMI_MAJOR_AXIS_M } from "../../core/constants.ts";
import { ecefToGeodetic, geodeticToEcef } from "../../core/frames/geodesy.ts";
import { fromRenderCoordinates, toRenderCoordinates } from "./render-frame.ts";

/** Shown only below this camera height, m. */
const MAX_CAMERA_HEIGHT_M = 150_000;
const RINGS = 96;
const SPOKES = 96;
const MEAN_RADIUS_M = 6_371_000;
/** Moving less than this (m, or a tenth of the height) keeps the current patch. */
const REBUILD_FRACTION = 0.1;

export class GroundPatch {
  readonly mesh: Mesh<BufferGeometry, Material>;
  private center: { latitudeRad: number; longitudeRad: number; heightM: number } | null = null;
  private readonly local = new ThreeVector3();

  constructor(material: Material) {
    const geometry = new BufferGeometry();
    const vertices = 1 + RINGS * SPOKES;
    geometry.setAttribute("position", new BufferAttribute(new Float32Array(vertices * 3), 3));
    geometry.setAttribute("normal", new BufferAttribute(new Float32Array(vertices * 3), 3));
    const index: number[] = [];
    for (let spoke = 0; spoke < SPOKES; spoke += 1) {
      const next = (spoke + 1) % SPOKES;
      // Bearings run clockwise seen from above, so each triangle is listed the other way round to face up.
      index.push(0, 1 + next, 1 + spoke);
      for (let ring = 0; ring < RINGS - 1; ring += 1) {
        const a = 1 + ring * SPOKES + spoke, b = 1 + ring * SPOKES + next;
        const c = a + SPOKES, d = b + SPOKES;
        index.push(a, b, c, b, d, c);
      }
    }
    geometry.setIndex(index);
    this.mesh = new Mesh(geometry, material);
    this.mesh.visible = false;
    // Its bounds move with every rebuild; it is always under the camera when shown.
    this.mesh.frustumCulled = false;
  }

  /** `camera` is the camera position in the Earth group's own coordinates. */
  update(camera: ThreeVector3, earth: Object3D, material: Material): void {
    this.mesh.material = material;
    this.local.copy(camera);
    const here = ecefToGeodetic(fromRenderCoordinates([this.local.x, this.local.y, this.local.z]));
    if (here.heightM > MAX_CAMERA_HEIGHT_M) { this.mesh.visible = false; this.center = null; return; }
    if (this.mesh.parent !== earth) earth.add(this.mesh);
    this.mesh.visible = true;
    const moved = this.center ? Math.hypot((here.latitudeRad - this.center.latitudeRad) * MEAN_RADIUS_M, (here.longitudeRad - this.center.longitudeRad) * MEAN_RADIUS_M * Math.cos(here.latitudeRad)) : Infinity;
    const height = Math.max(here.heightM, 1);
    if (this.center && moved < Math.max(1, REBUILD_FRACTION * height) && Math.abs(height - this.center.heightM) < REBUILD_FRACTION * height) return;
    this.center = { latitudeRad: here.latitudeRad, longitudeRad: here.longitudeRad, heightM: height };
    this.build(here.latitudeRad, here.longitudeRad, height);
  }

  private build(latitudeRad: number, longitudeRad: number, heightM: number): void {
    // Out to well past the horizon, with rings spaced geometrically from a metre or so.
    const horizonM = Math.sqrt(2 * MEAN_RADIUS_M * heightM + heightM * heightM);
    const outerM = Math.min(3_000_000, 3 * horizonM + 20_000);
    const innerM = Math.max(0.5, heightM / 50);
    const origin = geodeticToEcef({ latitudeRad, longitudeRad, heightM: 0 });
    const originRender = toRenderCoordinates(origin);
    // Vertices are stored relative to the centre, so float32 keeps millimetres near the camera.
    this.mesh.position.set(...originRender);
    const positions = this.mesh.geometry.getAttribute("position") as BufferAttribute;
    const normals = this.mesh.geometry.getAttribute("normal") as BufferAttribute;
    const write = (vertex: number, lat: number, lon: number): void => {
      const point = toRenderCoordinates(geodeticToEcef({ latitudeRad: lat, longitudeRad: lon, heightM: 0 }));
      positions.setXYZ(vertex, point[0] - originRender[0], point[1] - originRender[1], point[2] - originRender[2]);
      // The geodetic up direction, in render axes.
      const up = toRenderCoordinates([Math.cos(lat) * Math.cos(lon) * WGS84_SEMI_MAJOR_AXIS_M, Math.cos(lat) * Math.sin(lon) * WGS84_SEMI_MAJOR_AXIS_M, Math.sin(lat) * WGS84_SEMI_MAJOR_AXIS_M]);
      normals.setXYZ(vertex, up[0], up[1], up[2]);
    };
    write(0, latitudeRad, longitudeRad);
    const sinLat = Math.sin(latitudeRad), cosLat = Math.cos(latitudeRad);
    for (let ring = 0; ring < RINGS; ring += 1) {
      const distance = innerM * (outerM / innerM) ** (ring / (RINGS - 1));
      const delta = distance / MEAN_RADIUS_M;
      for (let spoke = 0; spoke < SPOKES; spoke += 1) {
        const bearing = 2 * Math.PI * spoke / SPOKES;
        const lat = Math.asin(sinLat * Math.cos(delta) + cosLat * Math.sin(delta) * Math.cos(bearing));
        const lon = longitudeRad + Math.atan2(Math.sin(bearing) * Math.sin(delta) * cosLat, Math.cos(delta) - sinLat * Math.sin(lat));
        write(1 + ring * SPOKES + spoke, lat, lon);
      }
    }
    positions.needsUpdate = true;
    normals.needsUpdate = true;
    this.mesh.geometry.computeBoundingSphere();
  }

  dispose(): void {
    this.mesh.removeFromParent();
    this.mesh.geometry.dispose();
  }
}
