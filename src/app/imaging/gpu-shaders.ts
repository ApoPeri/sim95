// The optical render of core/imaging/optical.ts as WebGL 2 shaders, on ground pieces
// from core/imaging/ground-tile.ts. The physics is the same, step for step; what is worked out
// once a picture (the air, the exposure, the display curve) comes in as uniforms.
import { BUILT_FLAG, HEADING_KNOWN, HEIGHT_STEP_M, LAMP_MOST, MOST_ROUGHNESS, TILE_BLOCKS, TILE_CELLS, TILE_RIM, WAREHOUSE } from "../../core/imaging/ground-tile.ts";
import { HEIGHT_BLOCK_CELLS, NATURAL } from "../../core/imaging/geometry.ts";
import { AEROSOL_ASYMMETRY, AEROSOL_SINGLE_SCATTER_ALBEDO, BAY_M, FLOOR_M, FOAM_REFLECTANCE, GLASS, NIGHT_SKY_RATIO, ROOM_LIGHT, SKYGLOW, STREET_REFLECTANCE, SUNWARD_SKY, TWILIGHT_DECADES_PER_DEG, TWILIGHT_REFERENCE_DEG, WALL_COLOURS } from "../../core/imaging/optical.ts";
import { HILL_WINDOW } from "../../core/imaging/hills.ts";
import { PHOTO_COLOUR as COLOUR, PHOTO_GAIN as GAIN, PHOTO_HAZE as HAZE } from "../../core/imaging/ground-map.ts";
import { DEEP_SEA, MATERIAL, MATERIAL_PROPERTIES } from "../../core/imaging/scene.ts";

/** Pieces a side of the window of ground a picture can draw on. */
export const WINDOW = 8;
/** Samples a side of a pixel. */
export const SUPERSAMPLE = 2;
/** The glow round lamps is worked out at this fraction of the resolution. */
export const AUREOLE_STEP = 4;

/** A photo's value from 0 to 1 is about this much reflectance (Sentinel-2's own colour pictures have 0.3558), less what haze adds in each band. Its colours come enriched: some of that is taken out. */
const PHOTO_GAIN = String(GAIN), PHOTO_HAZE = HAZE.join(", "), PHOTO_COLOUR = String(COLOUR);
/** The globe's own day map, the same way. */
const DAY_GAIN = "0.36";

const HEAD = `#version 300 es
precision highp float; precision highp int; precision highp sampler2DArray; precision highp sampler2D;`;

/** One triangle over everything. */
export const VERTEX = `${HEAD}
void main() { vec2 p = vec2(gl_VertexID == 1 ? 3.0 : -1.0, gl_VertexID == 2 ? 3.0 : -1.0); gl_Position = vec4(p, 0.0, 1.0); }`;

/** Share of the sky a cell sees past its horizon; worked out once, when a piece arrives. */
export const SKY = `${HEAD}
uniform sampler2D heights; uniform float cellM; out vec4 sky;
void main() {
  ivec2 at = ivec2(gl_FragCoord.xy) + ${TILE_RIM}; int span = ${TILE_CELLS + 2 * TILE_RIM};
  int reach = max(2, int(floor(40.0 / cellM + 0.5))), stride = max(1, int(floor(float(reach) / 12.0 + 0.5)));
  float h0 = texelFetch(heights, at, 0).r, sum = 0.0;
  for (int d = 0; d < 8; d += 1) {
    ivec2 way = ivec2(d < 2 || d == 7 ? 1 : d > 2 && d < 6 ? -1 : 0, d > 0 && d < 4 ? 1 : d > 4 ? -1 : 0);
    float stepM = (way.x != 0 && way.y != 0 ? 1.41421356 : 1.0) * cellM, most = 0.0;
    for (int k = stride; k <= reach; k += stride) {
      ivec2 p = at + way * k;
      if (p.x < 0 || p.y < 0 || p.x >= span || p.y >= span) break;
      most = max(most, (texelFetch(heights, p, 0).r - h0) / (float(k) * stepM));
    }
    sum += 1.0 / (1.0 + most * most);
  }
  sky = vec4(sum / 8.0);
}`;

const metal = MATERIAL_PROPERTIES.metal.opticalSpecular!, sea = MATERIAL_PROPERTIES.water.opticalSpecular!;
const number = (value: number) => Number.isInteger(value) ? `${value}.0` : String(value);
const colour = (rgb: readonly number[]) => `vec3(${rgb.map(number).join(", ")})`, colours = (list: readonly (readonly number[])[]) => `vec3[${list.length}](${list.map(colour).join(", ")})`;

const NOISE = `float lattice(int x, int y, int seed) {
  uint h = uint(x) * 0x27d4eb2du ^ uint(y) * 0x165667b1u ^ uint(seed) * 0x9e3779b1u;
  h = (h ^ (h >> 15)) * 0x85ebca6bu; h = (h ^ (h >> 13)) * 0xc2b2ae35u;
  return float(h ^ (h >> 16)) / 4294967296.0;
}
float noiseAt(vec2 p, int seed) {
  vec2 i = floor(p), f = p - i, s = f * f * (3.0 - 2.0 * f); int x = int(i.x), y = int(i.y);
  return mix(mix(lattice(x, y, seed), lattice(x + 1, y, seed), s.x), mix(lattice(x, y + 1, seed), lattice(x + 1, y + 1, seed), s.x), s.y);
}
float fbm(vec2 m, float scale, int seed, int octaves) {
  float total = 0.0, amplitude = 0.5, norm = 0.0, frequency = 1.0 / scale;
  for (int k = 0; k < octaves; k += 1) { total += amplitude * noiseAt(m * frequency, seed + k * 101); norm += amplitude; amplitude *= 0.5; frequency *= 2.0; }
  return total / norm;
}
float cloudAt(vec2 m) {
  if (clouds == 0) return 0.0; if (clouds == 2) return 1.0;
  return smoothstep(0.0, 1.0, clamp((fbm(m, 900.0, cloudSeed, 5) - cloudThreshold) / 0.08, 0.0, 1.0));
}
`;
/** A photo's reflectance as that of ground, and how surely it is water. */
const PHOTO_GROUND = `vec4 photoGround(vec3 hazy, vec3 haze) {
  vec3 seen = max(vec3(0.005), hazy - haze); float grey = dot(seen, vec3(0.3, 0.59, 0.11)); vec3 albedo = max(vec3(0.004), mix(vec3(grey), seen, ${PHOTO_COLOUR}));
  // Dark, and more blue than green, is water, or the flat colour the photos have for open sea: it takes the built sea's, which mirrors the sky.
  // The darkest water has nothing left once the haze is off: it shows by how blue it was before.
  float blue = max(smoothstep(0.92, 1.12, seen.b / seen.g) * smoothstep(0.005, 0.0065, seen.b), smoothstep(1.4, 1.9, hazy.b / max(0.0005, hazy.g)));
  float wet = (1.0 - smoothstep(0.062, 0.085, grey)) * blue;
  return vec4(mix(albedo, vec3(${DEEP_SEA.map(number).join(", ")}) + 0.5 * max(vec3(0.0), albedo - vec3(0.011)), wet), wet);
}`;

/** At-sensor radiance times `unit`, of ground looked down on, north up, or as the camera itself sees it. Alpha is 0 where the ground has not arrived. */
export const GROUND = `${HEAD}
precision highp usampler2DArray;
uniform sampler2DArray colourMap, heightMap, shapeMap, lampMap, glowMap, skyMap, blockMap, photoMap;
uniform usampler2DArray madeMap;
uniform vec4 pages[${WINDOW * WINDOW}]; // of the window: a piece's layer or -1, its highest point, and a photo's layer or -1
uniform vec2 photoCentre; uniform float photoCellM; // as centre and cellM, in the photos' own cells
uniform vec3 photoGlobe;      // over so much ground that the Earth's curve shows: cells a radian (or 0), the centre's latitude, and that on the map
uniform vec2 centre;          // of the picture, in cells of the window
uniform vec2 anchorM;         // of the picture's centre, from the clouds' origin
uniform vec2 rightStep, upStep; // cells over level ground from one sample of the raster to the next
uniform float cellM, sampleM, referenceM, topM, lowM;
uniform vec2 halfSize;        // of the raster, pixels
uniform vec3 view, sun, moon;
uniform vec3 sunBeam, moonBeam, sky, path, through, cloudLight, missing, lampMean;
uniform float unit, waveSpread, cloudHeightM, cloudThreshold; uniform int cloudSeed, seed, shadows, clouds, lamplit, moonlit;
out vec4 radiance;
const float PI = 3.14159265358979;
const int N = ${TILE_CELLS}, SPAN = ${TILE_CELLS * WINDOW}, BLOCK = ${HEIGHT_BLOCK_CELLS}, BLOCKS = ${TILE_BLOCKS};
const vec3 WALLS[${WALL_COLOURS.length}] = ${colours(WALL_COLOURS)}, ROOMS[${ROOM_LIGHT.length}] = ${colours(ROOM_LIGHT)};
const vec3 GLASS = ${colour(GLASS)}, STREET = ${colour(STREET_REFLECTANCE)};

vec4 pageAt(ivec2 c) { return c.x < 0 || c.y < 0 || c.x >= SPAN || c.y >= SPAN ? vec4(-1.0, -1e9, -1.0, 0.0) : pages[(c.y / N) * ${WINDOW} + c.x / N]; }
int layerAt(ivec2 c) { return int(pageAt(c).x); }
/** Whether a cell is bare ground, where a step in height is a slope: naturalGround. */
bool slope(ivec3 at) { int m = int(texelFetch(colourMap, at, 0).a * 255.0 + 0.5) & ${BUILT_FLAG - 1}; return (${[...NATURAL].flatMap((natural, material) => natural ? [`m == ${material}`] : []).join(" || ")}) && texelFetch(shapeMap, at, 0).z < 0.5; }
float heightAt(ivec2 c) { int layer = layerAt(c); return layer < 0 ? -1e9 : texelFetch(heightMap, ivec3(c % N + ${TILE_RIM}, layer), 0).r; }

${NOISE}

/** Steps a ray may take, d cells each, before it leaves its square of so many cells. */
float within(vec2 p, vec2 d, float size) {
  vec2 b = floor(p / size) * size;
  float x = d.x > 0.0 ? ceil((b.x + size - p.x) / d.x) : d.x < 0.0 ? floor((b.x - p.x) / d.x) + 1.0 : 1e6;
  float y = d.y > 0.0 ? ceil((b.y + size - p.y) / d.y) : d.y < 0.0 ? floor((b.y - p.y) / d.y) + 1.0 : 1e6;
  return max(1.0, min(x, y));
}

bool blocked(vec2 from, float z, vec3 way) {
  float flatwise = length(way.xy);
  if (flatwise < 1e-6) return false;
  vec3 d = vec3(0.5 * way.xy / flatwise, 0.5 * cellM * way.z / flatwise), p = vec3(from, z + 0.05) + d * 0.5;
  for (int k = 0; k < 600; k += 1) {
    if (p.z > topM) return false;
    ivec2 c = ivec2(floor(p.xy)); vec4 page = pageAt(c); int layer = int(page.x);
    if (layer < 0) return false;
    if (p.z >= page.y) { p += d * within(p.xy, d.xy, float(N)); continue; }
    if (p.z >= texelFetch(blockMap, ivec3(c % N / BLOCK, layer), 0).r) { p += d * within(p.xy, d.xy, float(BLOCK)); continue; }
    if (texelFetch(heightMap, ivec3(c % N + ${TILE_RIM}, layer), 0).r > p.z) return true;
    p += d;
  }
  return false;
}

/** Reflectance of a photo's cell, less the blue of the haze still in it; alpha 0 where there is no photo. */
vec4 photoCell(ivec2 c) {
  int layer = int(pageAt(c).z);
  return layer < 0 ? vec4(0.0) : vec4(texelFetch(photoMap, ivec3(c % N, layer), 0).rgb * ${PHOTO_GAIN}, 1.0);
}

${PHOTO_GROUND}
/** Where no ground has been built yet: the photo, level, under the same light, air and clouds. Its own shadows are in it. */
vec4 farGround(vec2 p) {
  vec2 m = (p - centre) * cellM, q = m / photoCellM;
  if (photoGlobe.x > 0.0) {
    float far = max(1.0, length(m)), a = far / 6371008.8, s = sin(photoGlobe.y), c = cos(photoGlobe.y);
    float north = clamp(asin(clamp(cos(a) * s + m.y * sin(a) * c / far, -1.0, 1.0)), -1.483, 1.483);
    q = photoGlobe.x * vec2(atan(m.x * sin(a), far * c * cos(a) - m.y * s * sin(a)), log(tan(PI / 4.0 + north / 2.0)) - photoGlobe.z);
  }
  q += photoCentre - 0.5; vec2 i = floor(q), f = q - i; ivec2 c = ivec2(i);
  vec4 photo = mix(mix(photoCell(c), photoCell(c + ivec2(1, 0)), f.x), mix(photoCell(c + ivec2(0, 1)), photoCell(c + ivec2(1, 1)), f.x), f.y);
  if (photo.a < 0.01) return vec4(missing, 0.0);
  float lit = max(0.0, sun.z); vec2 at = m + anchorM; float cover = cloudAt(at + view.xy / view.z * cloudHeightM);
  if (clouds > 0 && sun.z > 0.0) lit *= 1.0 - 0.88 * cloudAt(at + sun.xy * cloudHeightM / sun.z);
  vec4 ground = photoGround(photo.rgb / photo.a, vec3(${PHOTO_HAZE})); vec3 albedo = ground.rgb; float wet = ground.a;
  if (wet > 0.0) albedo *= 1.0 + wet * 0.5 * (fbm(at, 9000.0, seed + 71, 4) - 0.5);
  vec3 leaving = albedo / PI * (sunBeam * lit + (moonlit == 1 ? moonBeam * moon.z : vec3(0.0)) + sky * (1.0 - 0.4 * cover)) + wet * 0.025 * sky / PI;
  return vec4(mix(leaving * through + path, cloudLight, cover * 0.92), 1.0);
}

float pulse(float t, float share, float wide) {
  float w = max(1e-3, wide); t -= floor(t); vec2 x = vec2(t + w / 2.0, t - w / 2.0), whole = floor(x), sum = whole * share + min(x - whole, vec2(share));
  return clamp((sum.x - sum.y) / w, 0.0, 1.0);
}
/** Windows, floors and piers of a building's wall, averaged over a sample; alpha is the share that is glass. */
vec4 facade(int id, float heightM, bool warehouse, float alongM, float upM, float alongStepM, float upStepM) {
  int salt = seed + 95; bool tall = heightM > 45.0, home = heightM < 12.0; float style = lattice(id, 1, salt);
  vec3 colour = WALLS[int(lattice(id, 2, salt) * ${number(WALL_COLOURS.length)})];
  float storeyM = home ? 2.9 : 3.4 + 0.7 * lattice(id, 3, salt), bayM = home ? 3.6 : 2.6 + 2.6 * lattice(id, 4, salt), across, upright, spandrel = 1.0;
  if (warehouse) { across = 0.0; upright = 0.0; }
  else if (style < (tall ? 0.34 : 0.12)) { across = 0.9; upright = 0.78; spandrel = 0.45; }
  else if (style < (tall ? 0.5 : 0.3)) { across = 1.0; upright = 0.48; }
  else if (style < (tall ? 0.68 : 0.36)) { across = 0.55; upright = 1.0; }
  else { across = home ? 0.32 : 0.46 + 0.14 * lattice(id, 5, salt); upright = home ? 0.42 : 0.55; }
  float streetM = home || warehouse ? 0.0 : 4.6;
  float glass = across * upright == 0.0 ? 0.0 : pulse(alongM / bayM, across, alongStepM / bayM) * (upright >= 1.0 ? 0.9 : pulse((upM - streetM) / storeyM - 0.28, upright, upStepM / storeyM));
  if (upM < streetM) glass = 0.62 * pulse(alongM / (bayM * 2.0), 0.8, alongStepM / (bayM * 2.0));
  if (upM > heightM - 1.1) glass = 0.0;
  float stain = (0.86 + 0.28 * fbm(vec2(alongM, upM * 0.4), 14.0, seed + 96, 2)) * spandrel;
  return vec4(colour * stain * (1.0 - glass) + GLASS * glass, glass);
}
/** Light from the windows at a point of a wall: floors and bays, some of them lit. */
vec3 windowLight(float alongM, float heightM, int side, float share) {
  if (heightM < 0.0) return vec3(0.0);
  int storey = int(floor(heightM / ${number(FLOOR_M)})), bay = int(floor(alongM / ${number(BAY_M)})), row = storey * 8 + side;
  float up = heightM / ${number(FLOOR_M)} - float(storey);
  bool floorLit = lattice(row, int(floor(alongM / 45.0)), seed + 91) < 0.06 * min(1.0, share * 3.0);
  if (lattice(bay, row, seed + 90) >= (storey == 0 ? min(0.55, share * 1.6) : floorLit ? 0.9 : share)) return vec3(0.0);
  float glass = cellM > 1.6 ? 0.55 : up > 0.22 && up < 0.85 ? 0.95 : 0.12;
  return ROOMS[int(lattice(bay >> 1, row, seed + 92) * ${number(ROOM_LIGHT.length)})] * (storey == 0 ? 0.018 : 0.016) * (0.12 + 1.3 * pow(lattice(bay, row, seed + 93), 2.5)) * glass;
}

vec3 lampOf(vec4 kept) { vec3 square = kept.rgb * kept.rgb; return square * square * ${number(LAMP_MOST)}; }
/** Lamplight near a point, smoothed over some 20 m. */
vec3 lampsNear(vec2 p) {
  float blockM = float(BLOCK) * cellM, spread = 2.0 * (121.0 + blockM * blockM / 12.0); int reach = blockM < 15.0 ? 2 : 1;
  ivec2 b = ivec2(floor(p / float(BLOCK))); vec3 sum = vec3(0.0); float weights = 1e-6;
  for (int y = -reach; y <= reach; y += 1) for (int x = -reach; x <= reach; x += 1) {
    ivec2 at = b + ivec2(x, y); int layer = layerAt(at * BLOCK);
    if (layer < 0) continue;
    vec2 off = ((vec2(at) + 0.5) * float(BLOCK) - p) * cellM; float w = exp(-dot(off, off) / spread);
    sum += w * lampOf(texelFetch(glowMap, ivec3(at % BLOCKS, layer), 0)); weights += w;
  }
  return sum / weights;
}

vec4 seenAt(vec2 raster) {
  vec2 ground = centre + raster.x * rightStep + raster.y * upStep;
  // Down the line of sight to the first thing it meets.
  vec2 lean = view.xy / view.z; float across = length(lean);
  vec2 hit = ground; ivec2 cell = ivec2(floor(ground)); float z; ivec2 face = ivec2(0);
  if (across > 1e-4) {
    float dz = min(cellM * 0.5 / across, 2.0); vec3 d = vec3(-dz * lean / cellM, -dz), p = vec3(ground + (topM + 0.01 - referenceM) * lean / cellM, topM + 0.01);
    // A slanting line may start far outside the window.
    vec2 enter = vec2(d.x > 0.0 ? -p.x / d.x : d.x < 0.0 ? (float(SPAN) - p.x) / d.x : 0.0, d.y > 0.0 ? -p.y / d.y : d.y < 0.0 ? (float(SPAN) - p.y) / d.y : 0.0);
    p += d * max(0.0, floor(max(enter.x, enter.y)) + 1.0);
    ivec2 before = ivec2(floor(p.xy)); bool found = false, started = false;
    for (int k = 0; k < 2400; k += 1) {
      // A step down can pass the lowest ground by nearly its own length: level sea is still met.
      if (p.z < lowM - dz) break;
      ivec2 c = ivec2(floor(p.xy)); vec4 page = pageAt(c); int layer = int(page.x);
      if (layer < 0) {
        // Ground that is missing is a level photo in its place, and there is nothing past the window.
        if (c.x < 0 || c.y < 0 || c.x >= SPAN || c.y >= SPAN) break;
        p += d * within(p.xy, d.xy, float(N));
        if (p.z < referenceM) break;
        before = c; continue;
      }
      float clear = floor((p.z - page.y) / dz);
      if (clear > 1.0) { p += d * min(clear, within(p.xy, d.xy, float(N))); before = ivec2(floor(p.xy - d.xy)); started = true; continue; }
      clear = floor((p.z - texelFetch(blockMap, ivec3(c % N / BLOCK, layer), 0).r) / dz);
      if (clear > 1.0) { p += d * min(clear, within(p.xy, d.xy, float(BLOCK))); before = ivec2(floor(p.xy - d.xy)); started = true; continue; }
      float h = texelFetch(heightMap, ivec3(c % N + ${TILE_RIM}, layer), 0).r;
      if (h >= p.z) {
        hit = p.xy; cell = c; z = h; found = true;
        if (started && c != before && h > p.z + dz && h - heightAt(before) > 1.5 * cellM && !slope(ivec3(c % N, layer))) {
          z = p.z; ivec2 back = before - c;
          if (back.x != 0 && (back.y == 0 || abs(lean.x) >= abs(lean.y))) face = ivec2(sign(back.x), 0); else face = ivec2(0, sign(back.y));
        }
        break;
      }
      before = c; p += d; started = true;
    }
    if (!found) return farGround(ground);
  } else { z = heightAt(cell); if (z < -1e8) return farGround(ground); }
  int layer = layerAt(cell); ivec3 at = ivec3(cell % N, layer);
  vec4 colour = texelFetch(colourMap, at, 0), shape = texelFetch(shapeMap, at, 0); uvec4 made = texelFetch(madeMap, at, 0);
  int code = int(colour.a * 255.0 + 0.5); bool built = code >= ${BUILT_FLAG}; int material = code & ${BUILT_FLAG - 1};
  bool wall = face != ivec2(0), water = material == ${MATERIAL.water} && !wall, forest = material == ${MATERIAL.forest}, painted = false;
  vec3 albedo = colour.rgb * colour.rgb, normal; float glass = 0.0, alongM = 0.0; int side = face.x != 0 ? 2 + face.x : 5 + face.y;
  vec2 fromCentre = (hit - centre) * cellM + anchorM;
  // Above the bare ground.
  float above = z - (texelFetch(heightMap, at + ivec3(${TILE_RIM}, ${TILE_RIM}, 0), 0).r - shape.z);
  if (wall) {
    albedo *= 0.85;
    normal = forest ? vec3(vec2(face) * 0.75, 0.66) : vec3(face, 0.0); alongM = face.x != 0 ? fromCentre.y : fromCentre.x;
    if (built && !forest) {
      side = face.x != 0 ? 26 + face.x : 29 + face.y;
      if ((made.z & ${HEADING_KNOWN}u) != 0u) {
        // A sample cannot see the back of a wall: at a corner it is the one round it.
        float to = float(made.z & 4095u) / 4096.0 * 2.0 * PI, quarter = PI / 2.0;
        if (dot(vec2(sin(to), cos(to)), view.xy) <= 0.12) to += dot(vec2(sin(to - quarter), cos(to - quarter)), view.xy) > dot(vec2(sin(to + quarter), cos(to + quarter)), view.xy) ? -quarter : quarter;
        vec2 out2 = vec2(sin(to), cos(to));
        if (dot(out2, view.xy) > 0.02) { normal = vec3(out2, 0.0); side = (int(floor(to / (PI / 12.0) + 0.5)) % 24 + 24) % 24; }
      }
      alongM = fromCentre.y * normal.x - fromCentre.x * normal.y;
      float heightM = float(made.y) * ${number(HEIGHT_STEP_M)}, flatwise = length(view.xy);
      painted = above < heightM + 0.95;
      if (painted) {
        vec4 front = facade(int(made.x), heightM, (made.z & ${WAREHOUSE}u) != 0u, alongM, above, sampleM / max(0.25, abs(dot(normal.xy, view.xy)) / max(1e-6, flatwise)), min(sampleM / max(0.2, flatwise), 50.0));
        albedo = front.rgb; glass = front.a;
      }
    }
  } else normal = normalize(vec3(-shape.xy, 1.0));
  float foam = water ? shape.w : 0.0;
  albedo = mix(albedo, vec3(${number(FOAM_REFLECTANCE)}), foam);

  // A slope is stairs of flat cells: on one that climbs toward the light, start clear of the next stair.
  float facing = dot(normal, sun), lit = 0.0; vec2 from = hit + normal.xy * 0.3 / cellM;
  float stair = water ? 0.0 : slope(at) ? 1.5 : 0.75;
  if (facing > 0.0 && sun.z > 0.0) {
    float clearM = wall ? 0.0 : cellM * max(0.0, dot(shape.xy, normalize(sun.xy + 1e-9))) * stair;
    lit = shadows == 1 && blocked(from, z + clearM, sun) ? 0.0 : facing;
    if (lit > 0.0 && clouds > 0) lit *= 1.0 - 0.88 * cloudAt(fromCentre + sun.xy * (cloudHeightM - z + referenceM) / sun.z);
  }
  float moonLight = 0.0;
  if (moonlit == 1 && dot(normal, moon) > 0.0) {
    float clearM = wall ? 0.0 : cellM * max(0.0, dot(shape.xy, normalize(moon.xy + 1e-9))) * stair;
    moonLight = shadows == 1 && blocked(from, z + clearM, moon) ? 0.0 : dot(normal, moon);
  }
  float open = wall ? built ? 0.26 + 0.24 * (1.0 - exp(-max(0.0, above) / 14.0)) : 0.45 : texelFetch(skyMap, at, 0).r;

  float glint = 0.0, mirror = 0.0;
  vec3 halfway = normalize(sun + view); float schlick = pow(1.0 - max(0.0, dot(view, halfway)), 5.0), cosView = max(0.05, dot(normal, view)), cosHalf = dot(normal, halfway);
  if (!built && (water || material == ${MATERIAL.metal})) {
    float fresnel = water ? ${sea.fresnel.toFixed(4)} : ${metal.fresnel.toFixed(4)}, spread = water ? max(1e-4, waveSpread * float(made.y) / 65535.0 * ${number(MOST_ROUGHNESS)}) : ${metal.slopeVariance.toFixed(4)};
    if (cosHalf > 0.0 && lit > 0.0) {
      float c2 = cosHalf * cosHalf;
      float facets = exp(-(1.0 - c2) / (c2 * spread)) / (PI * spread * c2 * c2);
      if (water) facets = 0.75 * facets + 0.25 * exp(-(1.0 - c2) / (c2 * 3.0 * spread)) / (PI * 3.0 * spread * c2 * c2);
      glint = (fresnel + (1.0 - fresnel) * schlick) * facets / (4.0 * cosView) * (1.0 - foam) * min(1.0, lit / facing);
    }
    mirror = (fresnel + (1.0 - fresnel) * pow(1.0 - cosView, 5.0)) * (1.0 - foam);
    if (water) mirror *= (0.75 + 1.1 * (1.0 - clamp(2.0 * cosView * normal.z - view.z, 0.0, 1.0))) * (1.0 + ${number(SUNWARD_SKY)} * pow(max(0.0, 2.0 * cosView * facing - dot(view, sun)), 6.0));
  }
  if (glass > 0.0) {
    mirror = glass * (0.07 + 0.93 * pow(1.0 - cosView, 5.0)) * 1.3;
    if (cosHalf > 0.0 && lit > 0.0) { float c2 = cosHalf * cosHalf; glint = min(1.5, glass * (0.05 + 0.95 * schlick) * exp(-(1.0 - c2) / (c2 * 0.006)) / (PI * 0.006 * c2 * c2) / (4.0 * cosView)); }
  }
  float cover = cloudAt(fromCentre + lean * (cloudHeightM - z + referenceM));
  vec3 light = sunBeam * lit + moonBeam * moonLight + sky * open * (1.0 - 0.4 * cover);
  if (wall && built) light += 0.5 * STREET * (sunBeam * max(0.0, sun.z) * 0.55 + sky * 0.7);
  vec3 leaving = albedo / PI * light + glint * sunBeam + mirror * sky / PI;
  if (lamplit == 1) {
    float share = float(made.w) / 65535.0;
    leaving += (wall ? share > 0.0 ? 0.0 : 0.6 : 1.0) * lampOf(texelFetch(lampMap, at, 0));
    // Lamps light the lower storeys and the trees under them; roofs only get what comes back down.
    leaving += albedo * ((wall ? 0.9 : 0.3) * exp(-max(0.0, above) / 11.0) * lampsNear(hit) + ${number(SKYGLOW)} * lampMean * open);
    if (wall && share > 0.0) leaving += windowLight(alongM, above, side, share);
  }
  return vec4(mix(leaving * through + path, cloudLight, cover * 0.92), 1.0);
}

void main() { vec4 seen = seenAt(gl_FragCoord.xy - halfSize); radiance = vec4(seen.rgb * unit, seen.a); }`;

/** Most photos one picture of the globe draws on. */
export const GLOBE_TILES = 48;
/**
 * At-sensor radiance times `unit`, of all that a sensor sees, in perspective: the curved Earth under satellite photos, its
 * limb, and the sky past it. Light and air follow atmospherics() at every point. Alpha is under 1 off the Earth.
 */
export const GLOBE = `${HEAD}
uniform sampler2DArray photoMap; uniform sampler2D dayMap, nightMap;
uniform vec4 tiles[${GLOBE_TILES}]; uniform int tileCount; // a photo's zoom, how far the middle of the ground in view is into it (in photos, right and down), and layer
uniform vec3 from, bodyM;       // the satellite, on axes that make the Earth the unit sphere; the Earth's radii
uniform vec3 ahead, right, up;  // the last two as long as half the picture
uniform vec2 halfSize;          // of the raster, pixels
uniform vec3 sun, moonM; uniform mat3 inertial;
uniform vec3 middle;            // that middle: cosine and sine of its longitude, sine of its latitude
uniform vec3 origin, east, north; uniform vec2 anchorM; // of the clouds
uniform vec3 e0, rayleigh, aerosol; uniform float moonScale, unit, waveSpread, starLight, sampleRad, cloudHeightM, cloudThreshold;
uniform int cloudSeed, clouds;
uniform sampler2DArray hillMap; uniform int hills;      // whether there are any
uniform ivec4 hillCells[${HILL_WINDOW ** 2}];          // for each tile of the window: layer, how many levels coarser that is, and where in it the tile lies, in tiles
uniform vec4 hillAt;            // tiles across the whole map, how far the middle is into the window (right and down), and a cell's size, m
uniform vec3 fromHigh, highBodyM; uniform float highM; // the satellite and the Earth, were it as large as the tallest hill in view
out vec4 radiance;
const float PI = 3.14159265358979, DEG = PI / 180.0, EARTH_M = 6371008.8;
${NOISE}
${PHOTO_GROUND}
float airMass(float elevation) { float zenith = 90.0 - max(0.0, elevation) / DEG; return 1.0 / (cos(zenith * DEG) + 0.50572 * pow(96.07995 - zenith, -1.6364)); }

vec3 sunBeam, moonBeam, sky, path, through, cloudLight, thinRayleigh, thinAerosol; // the last two: the air over the point looked at
/** atmospherics(), for the Sun, the Moon and the sensor this high (sines), and the cosine of the angle light is turned by. */
void airAt(float sunUp, float moonUp, float viewUp, float turn) {
  float high = asin(clamp(sunUp, -1.0, 1.0)), least = ${number(TWILIGHT_REFERENCE_DEG)} * DEG, twilight = high < least ? pow(10.0, ${number(TWILIGHT_DECADES_PER_DEG)} * (high - least) / DEG) : 1.0;
  float effective = max(high, least), sunMass = airMass(effective), viewMass = airMass(asin(clamp(viewUp, 0.0, 1.0)));
  const float g = ${number(AEROSOL_ASYMMETRY)}, w = ${number(AEROSOL_SINGLE_SCATTER_ALBEDO)};
  vec3 rayleigh = thinRayleigh, aerosol = thinAerosol, tau = rayleigh + aerosol, scattering = rayleigh + w * aerosol, downward = (0.5 * rayleigh + w * aerosol * (1.0 + g) / 2.0) / scattering;
  sunBeam = high > 0.0 ? e0 * exp(-tau * airMass(high)) : vec3(0.0);
  vec3 slantPath = 0.5 * tau * (sunMass - 1.0), skyDay = e0 * sin(effective) * (1.0 - exp(-scattering * sunMass)) * downward * max(exp(-slantPath), 0.6 / (1.0 + slantPath));
  vec3 phase = (rayleigh * 0.75 * (1.0 + turn * turn) + w * aerosol * (1.0 - g * g) / pow(1.0 + g * g - 2.0 * g * turn, 1.5)) / tau;
  vec3 pathDay = e0 * phase / (4.0 * PI) * (1.0 / sunMass) / (1.0 / sunMass + 1.0 / viewMass) * (1.0 - exp(-tau * (sunMass + viewMass)));
  moonBeam = moonUp > 0.0 ? e0 * moonScale * exp(-tau * airMass(asin(moonUp))) : vec3(0.0);
  vec3 nightSky = e0 * ${number(NIGHT_SKY_RATIO)} + moonBeam * max(0.0, moonUp) * 0.12;
  sky = skyDay * twilight + nightSky; path = pathDay * twilight + nightSky * 0.05; through = exp(-tau * viewMass);
  cloudLight = 0.75 / PI * (e0 * max(0.0, sunUp) * exp(-0.3 * tau * sunMass) + 2.0 * skyDay * twilight + moonBeam * max(0.0, moonUp) + nightSky);
}

/** Clouds, in larger groups where the picture could not show single ones. */
float cloudsAt(vec2 m, float stepM) {
  if (clouds != 1) return float(clouds) * 0.5;
  float group = log2(max(1.0, stepM / 45.0)), whole = floor(group);
  return mix(cloudAt(m / exp2(whole)), cloudAt(m / exp2(whole + 1.0)), group - whole);
}

vec3 photoCell(ivec2 c, int layer) { return texelFetch(photoMap, ivec3(clamp(c, ivec2(0), ivec2(${TILE_CELLS - 1})), layer), 0).rgb * ${PHOTO_GAIN}; }
/** The sharpest photo there is of a point this far from the middle, the whole map being 1; alpha 0 without any. */
vec4 photoAt(vec2 map) {
  float best = -1.0; int layer = -1; vec2 q = vec2(0.0);
  for (int k = 0; k < tileCount; k += 1) {
    vec4 tile = tiles[k]; if (tile.x <= best) continue;
    float across = exp2(tile.x); vec2 p = map * across + tile.yz; p.x = mod(p.x, across);
    if (p.x >= 0.0 && p.y >= 0.0 && p.x < 1.0 && p.y < 1.0) { best = tile.x; layer = int(tile.w); q = p; }
  }
  if (layer < 0) return vec4(0.0);
  q = vec2(q.x, 1.0 - q.y) * ${number(TILE_CELLS)} - 0.5; vec2 i = floor(q), f = q - i; ivec2 c = ivec2(i);
  return vec4(mix(mix(photoCell(c, layer), photoCell(c + ivec2(1, 0), layer), f.x), mix(photoCell(c + ivec2(0, 1), layer), photoCell(c + ivec2(1, 1), layer), f.x), f.y), 1.0);
}

/** How far a point is from the middle on the map, the whole map being 1, by its upright. From the middle, not from the map's edge: a narrow view is a small part of the Earth. */
vec2 mapOf(vec3 upright) {
  float height = clamp(upright.z, -0.99627, 0.99627);
  return vec2(atan(upright.y * middle.x - upright.x * middle.y, upright.x * middle.x + upright.y * middle.y), -atanh((height - middle.z) / (1.0 - height * middle.z))) / (2.0 * PI);
}
/** Straight up at a place this high, whose coordinates are on the axes that make the Earth the unit sphere. */
vec3 uprightAt(vec3 p, float heightM) { vec3 body = bodyM + heightM; return normalize(p * bodyM / (body * body)); }

float hillTexel(ivec2 t) {
  ivec2 c = clamp(t >> 8, ivec2(0), ivec2(${HILL_WINDOW - 1})); ivec4 cell = hillCells[c.y * ${HILL_WINDOW} + c.x];
  return cell.x < 0 ? 0.0 : texelFetch(hillMap, ivec3(((t & 255) + cell.zw * 256) >> cell.y, cell.x), 0).r;
}
/** Height of the ground, m. */
float hillsAt(vec2 map) {
  vec2 q = (map * hillAt.x + hillAt.yz) * 256.0; ivec2 c = clamp(ivec2(floor(q)) >> 8, ivec2(0), ivec2(${HILL_WINDOW - 1}));
  int wide = 1 << hillCells[c.y * ${HILL_WINDOW} + c.x].y; q = q / float(wide) - 0.5; vec2 i = floor(q), f = q - i; ivec2 a = ivec2(i) * wide + wide / 2;
  return mix(mix(hillTexel(a), hillTexel(a + ivec2(wide, 0)), f.x), mix(hillTexel(a + ivec2(0, wide)), hillTexel(a + ivec2(wide, wide)), f.x), f.y);
}
/** Follows a line of sight down to the first hill in its way: its range (under 0 if it meets none), place on the map and height. seaM is where it meets the sea, or under 0. */
float hillAlong(vec3 way, float seaM, out vec2 map, out float heightM) {
  map = vec2(0.0); heightM = 0.0;
  vec3 d = way / highBodyM; float a = dot(d, d), b = dot(fromHigh, d), disc = b * b - a * (dot(fromHigh, fromHigh) - 1.0);
  if (disc < 0.0 || b > 0.0) return -1.0;
  float root = sqrt(disc), near = (-b - root) / a, far = seaM > 0.0 ? seaM : (-b + root) / a, lengthM = max(1.0, far - near), endM = seaM > 0.0 ? 0.0 : highM;
  // Height and place along the line, from its ends and middle: far closer than working them out from the Earth's centre each time.
  vec3 step1 = way / bodyM, n0 = uprightAt(from + step1 * near, highM), nm = uprightAt(from + step1 * (near + 0.5 * lengthM), 0.5 * (highM + endM)), n1 = uprightAt(from + step1 * far, endM);
  float level = 1.0 - pow(dot(nm, way), 2.0), sag = lengthM * lengthM * level / (2.0 * EARTH_M);
  vec2 m0 = mapOf(n0), mm = mapOf(nm), m1 = mapOf(n1), slope = 4.0 * mm - 3.0 * m0 - m1, bend = 2.0 * (m0 + m1) - 4.0 * mm;
  float least = max(0.4 * hillAt.w / lengthM, 1.0 / 200.0), before = 0.0, u = 0.0; bool met = false;
  for (int k = 0; k < 220; k += 1) {
    float over = mix(highM, endM, u) - u * (1.0 - u) * sag - hillsAt(m0 + u * (slope + u * bend));
    if (over <= 0.0) { met = true; break; }
    if (u >= 1.0) break;
    before = u; u = min(1.0, u + max(least, over / (1.3 * lengthM)));
  }
  if (!met) { if (seaM < 0.0) return -1.0; before = u = 1.0; }
  for (int k = 0; k < 7; k += 1) {
    float between = 0.5 * (before + u);
    if (mix(highM, endM, between) - between * (1.0 - between) * sag > hillsAt(m0 + between * (slope + between * bend))) before = between; else u = between;
  }
  map = m0 + u * (slope + u * bend); heightM = max(0.0, mix(highM, endM, u) - u * (1.0 - u) * sag);
  return near + u * lengthM;
}
/** Whether a hill stands between a place and the Sun, whose way over the map is per metre. */
bool hillShade(vec2 map, float heightM, vec2 sunward, float sunUp) {
  for (float along = hillAt.w; along < 60000.0; along *= 1.22) {
    float z = heightM + 0.04 * hillAt.w + along * sunUp + along * along * (1.0 - sunUp * sunUp) / (2.0 * EARTH_M);
    if (z > highM) return false;
    if (hillsAt(map + sunward * along) > z) return true;
  }
  return false;
}

/** Stars, the Sun and the Moon, 1 being bright: as in core/imaging/space-view.ts. */
vec3 heavens(vec3 way) {
  float toSun = acos(clamp(dot(way, sun), -1.0, 1.0)), glare = toSun < 0.00465 ? 1.0 : 0.8 * exp(-(toSun - 0.00465) / 0.02);
  float along = dot(way, moonM), miss = dot(moonM, moonM) - along * along; const float R = 1.7374;
  if (along > 0.0 && miss < R * R) return vec3(0.016 + 0.745 * pow(max(0.0, dot(way * (along - sqrt(R * R - miss)) - moonM, sun) / R), 0.6) + glare);
  vec3 p = transpose(inertial) * way, a = abs(p); int face = a.x >= a.y && a.x >= a.z ? (p.x > 0.0 ? 0 : 1) : a.y >= a.z ? (p.y > 0.0 ? 2 : 3) : p.z > 0.0 ? 4 : 5;
  float cells = exp2(floor(log2(7.0 / length(right)) + 0.5)), pixel = 2.0 * sampleRad; vec2 at = vec2(face < 2 ? p.y : p.x, face < 4 ? p.z : p.y) / max(a.x, max(a.y, a.z)) * cells, cell = floor(at); ivec2 c = ivec2(cell); int salt = face * 101;
  float off = length(at - cell - 0.2 - 0.6 * vec2(lattice(c.x, c.y, salt + 1), lattice(c.x, c.y, salt + 2))) / cells / pixel, bright = pow(lattice(c.x, c.y, salt + 3), 5.0), warmth = lattice(c.x, c.y, salt + 4);
  return (0.12 + 1.4 * bright) * exp(-off * off / (0.5 + 1.2 * bright)) * vec3(0.7 + 0.3 * warmth, 0.82 + 0.08 * warmth, 1.0 - 0.38 * warmth) + glare;
}

void main() {
  vec2 share = (gl_FragCoord.xy - halfSize) / halfSize; vec3 way = normalize(ahead + share.x * right + share.y * up), d = way / bodyM;
  float a = dot(d, d), b = dot(from, d), disc = b * b - a * (dot(from, from) - 1.0);
  bool ground = disc >= 0.0 && b <= 0.0; float rangeM = ground ? (-b - sqrt(disc)) / a : -1.0, heightM = 0.0; vec2 map = vec2(0.0);
  thinRayleigh = rayleigh; thinAerosol = aerosol;
  if (hills == 1) { rangeM = hillAlong(way, rangeM, map, heightM); ground = rangeM > 0.0; }
  if (!ground) {
    vec3 light = heavens(way) * starLight;
    if (b < 0.0) {
      // Past the limb the air still glows, by the ray's lowest height.
      vec3 near = from - d * b / a, upright = normalize(near / bodyM); float heightM = (length(near) - 1.0) * bodyM.x;
      airAt(dot(upright, sun), dot(upright, normalize(moonM)), 0.0, -dot(sun, -way));
      light = light * mix(vec3(1.0), through, exp(-heightM / 8000.0)) + path * exp(-heightM / 9000.0);
    }
    radiance = vec4(light * unit, 0.9); return;
  }
  vec3 p = from + d * rangeM, normal = uprightAt(p, heightM), view = -way, slope = normal;
  if (hills == 0) map = mapOf(normal);
  else { thinRayleigh *= exp(-heightM / 8000.0); thinAerosol *= exp(-heightM / 1500.0); }
  float viewUp = max(0.0, dot(normal, view)), sunUp = dot(normal, sun), stepM = rangeM * sampleRad / sqrt(max(0.02, viewUp));
  float latitude = asin(clamp(normal.z, -1.0, 1.0)), longitude = atan(p.y, p.x); vec3 moon = normalize(moonM);
  airAt(sunUp, dot(normal, moon), viewUp, -dot(sun, view));
  vec4 photo = photoAt(map);
  // The whole Earth's own map stands in where there is no photo.
  vec2 world = vec2(longitude / (2.0 * PI) + 0.5, 0.5 - latitude / PI); float level = max(0.0, log2(stepM / 9784.0));
  vec3 haze = vec3(${PHOTO_HAZE});
  if (photo.a < 0.5) { photo.rgb = textureLod(dayMap, world, level).rgb * ${DAY_GAIN}; haze = vec3(0.0); }
  vec4 cell = photoGround(photo.rgb, haze); photo.rgb = max(vec3(0.005), photo.rgb - haze); vec3 albedo = cell.rgb; float wet = cell.a, sunOn = max(0.0, sunUp), open = 1.0;
  if (hills == 1) {
    // The lie of the land, and the shadows of hills. Water is level.
    vec3 right = normalize(vec3(-normal.y, normal.x, 1e-9)), ahead = cross(normal, right); float mapM = 2.0 * PI * bodyM.x * length(normal.xy), wide = max(hillAt.w, stepM); vec2 to = vec2(wide / mapM, 0.0);
    vec2 rise = vec2(hillsAt(map + to) - hillsAt(map - to), hillsAt(map - to.yx) - hillsAt(map + to.yx)) / (2.0 * wide) * (1.0 - wet);
    slope = normalize(normal - rise.x * right - rise.y * ahead); open = 0.5 + 0.5 * dot(slope, normal);
    sunOn = max(0.0, dot(slope, sun));
    if (sunUp > 0.0 && sunOn > 0.0 && hillShade(map, heightM, vec2(dot(sun, right), -dot(sun, ahead)) / mapM, sunUp)) sunOn = 0.0;
  }
  vec3 offset = p * bodyM - origin; vec2 at = vec2(dot(offset, east), dot(offset, north)) + anchorM, lean = vec2(dot(view, east), dot(view, north)) / max(0.12, viewUp), sunward = vec2(dot(sun, east), dot(sun, north)) / max(0.1, sunUp);
  float cloudUpM = max(0.0, cloudHeightM - heightM), cover = cloudsAt(at + lean * cloudUpM, stepM), shade = sunUp > 0.0 ? cloudsAt(at + sunward * cloudUpM, stepM) : 0.0;
  sunBeam *= 1.0 - 0.88 * shade;
  vec3 face = normal; float spread = waveSpread;
  if (wet > 0.0) {
    // The sea's own variety: water of other colours over miles, gusts, and up close the swell.
    albedo *= 1.0 + wet * 0.5 * (fbm(at, 9000.0, cloudSeed + 21, 4) - 0.5);
    spread *= 1.0 + (0.4 * fbm(at, 2200.0, cloudSeed + 22, 3) - 0.2) * (1.0 - smoothstep(600.0, 2500.0, stepM));
    float near = wet * (1.0 - smoothstep(25.0, 80.0, stepM));
    if (near > 0.0) {
      const vec2 along = vec2(0.93, 0.37);
      float swell = 0.035 * near * cos(2.0 * PI * dot(at, along) / 135.0 + 7.0 * fbm(at, 900.0, cloudSeed + 23, 2)) * (0.3 + 1.2 * fbm(at, 1300.0, cloudSeed + 24, 2));
      face = normalize(normal - swell * (along.x * east + along.y * north));
    }
  }
  float fresnel = 0.02 + 0.98 * pow(1.0 - max(0.12, dot(face, view)), 5.0);
  vec3 leaving = albedo / PI * (sunBeam * sunOn + moonBeam * max(0.0, dot(slope, moon)) + sky * open * (1.0 - 0.4 * cover)) + wet * fresnel * sky / PI;
  float halfUp = dot(face, normalize(sun + view));
  if (wet > 0.0 && sunUp > 0.0) { float c2 = halfUp * halfUp; leaving += wet * fresnel * exp(-(1.0 - c2) / (c2 * spread)) / (PI * spread * c2 * c2) / (4.0 * max(0.12, viewUp)) * sunBeam; }
  float night = 1.0 - smoothstep(-0.035, 0.087, sunUp);
  if (night > 0.0) {
    // The map of lights is coarse: they are strongest where the photo is grey and bright, as built ground is.
    vec3 lamps = max(vec3(0.0), textureLod(nightMap, world, level).rgb - vec3(0.1, 0.1, 0.16)); float bright = max(photo.r, max(photo.g, photo.b)), grey = 1.0 - (bright - min(photo.r, min(photo.g, photo.b))) / bright;
    leaving += night * 0.006 * lamps * lamps * (0.25 + 2.2 * smoothstep(0.55, 0.85, grey) * smoothstep(0.05, 0.13, bright)) * (1.0 - wet) * vec3(1.0, 0.86, 0.62);
  }
  radiance = vec4(mix(leaving * through + path, cloudLight, cover * 0.92) * unit, 1.0);
}`;

/** The mean of 4 x 4 pixels. */
export const SHRINK = `${HEAD}
uniform sampler2D picture; out vec4 result;
void main() {
  ivec2 at = ivec2(gl_FragCoord.xy) * ${AUREOLE_STEP}, last = textureSize(picture, 0) - 1; vec4 sum = vec4(0.0);
  for (int y = 0; y < ${AUREOLE_STEP}; y += 1) for (int x = 0; x < ${AUREOLE_STEP}; x += 1) sum += texelFetch(picture, min(at + ivec2(x, y), last), 0);
  result = sum / ${AUREOLE_STEP ** 2}.0;
}`;

/** Some of every light spread over its surroundings, as haze and optics do. */
export const AUREOLE = `${HEAD}
uniform sampler2D picture, tight, wide; out vec4 result;
vec4 between(sampler2D from) {
  ivec2 last = textureSize(from, 0) - 1; vec2 p = clamp(gl_FragCoord.xy / ${AUREOLE_STEP}.0 - 0.5, vec2(0.0), vec2(last)), f = fract(p); ivec2 a = ivec2(p), b = min(a + 1, last);
  return mix(mix(texelFetch(from, a, 0), texelFetch(from, ivec2(b.x, a.y), 0), f.x), mix(texelFetch(from, ivec2(a.x, b.y), 0), texelFetch(from, b, 0), f.x), f.y);
}
void main() { vec4 own = texelFetch(picture, ivec2(gl_FragCoord.xy), 0); result = vec4(0.84 * own.rgb + 0.11 * between(tight).rgb + 0.05 * between(wide).rgb, own.a); }`;

/** Diffraction and detector blur along one axis; the first pass also gathers the samples of a pixel across it. */
export const BLUR = `${HEAD}
uniform sampler2D picture; uniform ivec2 along; uniform float sigma; uniform int gather; out vec4 result;
void main() {
  ivec2 size = textureSize(picture, 0), at = ivec2(gl_FragCoord.xy); vec4 sum = vec4(0.0); float weights = 0.0;
  // Along the axis, samples are finer than the pixels written.
  int fine = gather; vec2 middle = vec2(at) + 0.5; middle = mix(middle, middle * float(fine), vec2(along));
  int reach = int(ceil(3.0 * sigma)) + fine;
  for (int k = -reach; k <= reach; k += 1) {
    vec2 p = floor(middle) + float(k) * vec2(along); vec2 off = (p + 0.5 - middle) * vec2(along); float w = exp(-dot(off, off) / (2.0 * sigma * sigma));
    sum += w * texelFetch(picture, clamp(ivec2(p), ivec2(0), size - 1), 0); weights += w;
  }
  result = sum / weights;
}`;

/** A thin sample of the picture for the exposure to be set from. */
export const SAMPLE = `${HEAD}
uniform sampler2D picture; uniform vec2 size; out vec4 result;
void main() { result = texelFetch(picture, ivec2(gl_FragCoord.xy / size * vec2(textureSize(picture, 0))), 0); }`;

/** Electrons, noise and digital numbers. */
export const DETECT = `${HEAD}
uniform sampler2D picture; uniform float gain, readNoise, fullWell, maxDn; uniform uint seed; out vec4 result;
uint mixed(uint h) { h ^= h >> 16; h *= 0x7feb352du; h ^= h >> 15; h *= 0x846ca68bu; return h ^ (h >> 16); }
void main() {
  ivec2 at = ivec2(gl_FragCoord.xy); uint key = mixed(uint(at.x) + 4096u * uint(at.y)) ^ seed;
  vec4 from = texelFetch(picture, at, 0); vec3 electrons = from.rgb * gain, noise;
  for (int k = 0; k < 3; k += 1) {
    float u = (float(mixed(key + uint(2 * k))) + 1.0) / 4294967297.0, v = float(mixed(key + uint(2 * k + 1))) / 4294967296.0;
    noise[k] = sqrt(-2.0 * log(u)) * cos(6.28318530718 * v);
  }
  vec3 measured = max(vec3(0.0), electrons + sqrt(electrons + readNoise * readNoise) * noise);
  result = vec4(floor(min(vec3(1.0), measured / fullWell) * maxDn + 0.5), from.a);
}`;

/** The display curve: opticalToRgba. */
export const DISPLAY = `${HEAD}
uniform sampler2D picture; uniform vec3 low, balance; uniform float exposure, white, maxDn, quiet, detail; uniform int linear; out vec4 shown;
const vec3 GREY = vec3(0.3, 0.59, 0.11);
void main() {
  ivec2 at = ivec2(gl_FragCoord.xy), last = textureSize(picture, 0) - 1; vec3 dn = texelFetch(picture, at, 0).rgb;
  if (linear == 1) { shown = vec4(pow(clamp(dn / maxDn, 0.0, 1.0), vec3(1.0 / 2.2)), 1.0); return; }
  vec3 value = (dn - low) * balance;
  if (quiet > 0.0) {
    vec3 soft = vec3(0.0);
    for (int y = -2; y <= 2; y += 1) for (int x = -2; x <= 2; x += 1) soft += texelFetch(picture, clamp(at + ivec2(x, y), ivec2(0), last), 0).rgb;
    soft = (soft / 25.0 - low) * balance;
    value = mix(value, soft + detail * dot(GREY, value - soft), quiet);
  }
  vec3 full = (maxDn - low) * balance;
  value = max(vec3(0.0), min(value, min(full.r, min(full.g, full.b))) * exposure);
  value = value * (1.0 + value / (white * white)) / (1.0 + value);
  float grey = dot(GREY, value);
  shown = vec4(pow(clamp(grey + (value - grey) * 1.25, 0.0, 1.0), vec3(1.0 / 2.2)), 1.0);
}`;
