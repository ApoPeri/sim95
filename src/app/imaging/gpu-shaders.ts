// The overhead optical render of core/imaging/optical.ts as WebGL 2 shaders, on ground pieces
// from core/imaging/ground-tile.ts. The physics is the same, step for step; what is worked out
// once a picture (the air, the exposure, the display curve) comes in as uniforms.
import { BUILT_FLAG, TILE_CELLS, TILE_RIM } from "../../core/imaging/ground-tile.ts";
import { HEIGHT_BLOCK_CELLS } from "../../core/imaging/geometry.ts";
import { MATERIAL, MATERIAL_PROPERTIES } from "../../core/imaging/scene.ts";

/** Pieces a side of the window of ground a picture can draw on. */
export const WINDOW = 8;
/** Samples a side of a pixel. */
export const SUPERSAMPLE = 2;

/** A photo's value from 0 to 1 is about this much reflectance (Sentinel-2's own colour pictures have 0.3558), less what haze adds in each band. Its colours come enriched: some of that is taken out. */
const PHOTO_GAIN = "0.36", PHOTO_HAZE = "0.0, 0.002, 0.016", PHOTO_COLOUR = "0.7";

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

/** At-sensor radiance, looking down on a square of ground, north up. Alpha is 0 where the ground has not arrived. */
export const GROUND = `${HEAD}
uniform sampler2DArray colourMap, heightMap, shapeMap, wallMap, skyMap, blockMap, photoMap;
uniform int pages[${WINDOW * WINDOW}], photoPages[${WINDOW * WINDOW}];
uniform vec2 photoCentre; uniform float photoCellM; // as centre and cellM, in the photos' own cells
uniform vec3 photoGlobe;      // over so much ground that the Earth's curve shows: cells a radian (or 0), the centre's latitude, and that on the map
uniform vec2 centre;          // of the picture, in cells of the window
uniform vec2 anchorM;         // of the picture's centre, from the clouds' origin
uniform float cellsPerPixel, cellM, referenceM, topM;
uniform vec2 halfSize;        // of the raster, pixels
uniform vec3 view, sun;
uniform vec3 sunBeam, sky, path, through, cloudLight, missing;
uniform float waveSpread, cloudHeightM, cloudThreshold; uniform int cloudSeed, shadows, clouds;
out vec4 radiance;
const float PI = 3.14159265358979;
const int N = ${TILE_CELLS}, SPAN = ${TILE_CELLS * WINDOW}, BLOCK = ${HEIGHT_BLOCK_CELLS};

int layerAt(ivec2 c) { return c.x < 0 || c.y < 0 || c.x >= SPAN || c.y >= SPAN ? -1 : pages[(c.y / N) * ${WINDOW} + c.x / N]; }
float heightAt(ivec2 c) { int layer = layerAt(c); return layer < 0 ? -1e9 : texelFetch(heightMap, ivec3(c % N + ${TILE_RIM}, layer), 0).r; }

float lattice(int x, int y, int seed) {
  uint h = uint(x) * 0x27d4eb2du ^ uint(y) * 0x165667b1u ^ uint(seed) * 0x9e3779b1u;
  h = (h ^ (h >> 15)) * 0x85ebca6bu; h = (h ^ (h >> 13)) * 0xc2b2ae35u;
  return float(h ^ (h >> 16)) / 4294967296.0;
}
float noiseAt(vec2 p, int seed) {
  vec2 i = floor(p), f = p - i, s = f * f * (3.0 - 2.0 * f); int x = int(i.x), y = int(i.y);
  return mix(mix(lattice(x, y, seed), lattice(x + 1, y, seed), s.x), mix(lattice(x, y + 1, seed), lattice(x + 1, y + 1, seed), s.x), s.y);
}
float cloudAt(vec2 m) {
  if (clouds == 0) return 0.0; if (clouds == 2) return 1.0;
  float total = 0.0, amplitude = 0.5, norm = 0.0, frequency = 1.0 / 900.0;
  for (int k = 0; k < 5; k += 1) { total += amplitude * noiseAt(m * frequency, cloudSeed + k * 101); norm += amplitude; amplitude *= 0.5; frequency *= 2.0; }
  return smoothstep(0.0, 1.0, clamp((total / norm - cloudThreshold) / 0.08, 0.0, 1.0));
}

/** Steps a ray may take, d cells each, before it leaves its block. */
float inBlock(vec2 p, vec2 d) {
  vec2 b = floor(p / float(BLOCK)) * float(BLOCK);
  float x = d.x > 0.0 ? ceil((b.x + float(BLOCK) - p.x) / d.x) : d.x < 0.0 ? floor((b.x - p.x) / d.x) + 1.0 : 1e6;
  float y = d.y > 0.0 ? ceil((b.y + float(BLOCK) - p.y) / d.y) : d.y < 0.0 ? floor((b.y - p.y) / d.y) + 1.0 : 1e6;
  return max(1.0, min(x, y));
}

bool blocked(vec2 from, float z) {
  float flatwise = length(sun.xy);
  if (flatwise < 1e-6) return false;
  vec3 d = vec3(0.5 * sun.xy / flatwise, 0.5 * cellM * sun.z / flatwise), p = vec3(from, z + 0.05) + d * 0.5;
  for (int k = 0; k < 600; k += 1) {
    if (p.z > topM) return false;
    ivec2 c = ivec2(floor(p.xy)); int layer = layerAt(c);
    if (layer < 0) return false;
    if (p.z >= texelFetch(blockMap, ivec3(c % N / BLOCK, layer), 0).r) { p += d * inBlock(p.xy, d.xy); continue; }
    if (texelFetch(heightMap, ivec3(c % N + ${TILE_RIM}, layer), 0).r > p.z) return true;
    p += d;
  }
  return false;
}

/** Reflectance of a photo's cell, less the blue of the haze still in it; alpha 0 where there is no photo. */
vec4 photoCell(ivec2 c) {
  int layer = c.x < 0 || c.y < 0 || c.x >= SPAN || c.y >= SPAN ? -1 : photoPages[(c.y / N) * ${WINDOW} + c.x / N];
  return layer < 0 ? vec4(0.0) : vec4(max(vec3(0.005), texelFetch(photoMap, ivec3(c % N, layer), 0).rgb * ${PHOTO_GAIN} - vec3(${PHOTO_HAZE})), 1.0);
}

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
  float lit = sun.z; vec2 at = m + anchorM; float cover = cloudAt(at + view.xy / view.z * cloudHeightM);
  if (clouds > 0) lit *= 1.0 - 0.88 * cloudAt(at + sun.xy * cloudHeightM / sun.z);
  vec3 albedo = photo.rgb / photo.a; albedo = max(vec3(0.004), mix(vec3(dot(albedo, vec3(0.3, 0.59, 0.11))), albedo, ${PHOTO_COLOUR}));
  // Dark, and more blue than green, is water, or the flat colour the photos have for open sea: it takes the built ground's, which mirrors the sky.
  vec3 seen = photo.rgb / photo.a;
  float wet = (1.0 - smoothstep(0.062, 0.085, dot(seen, vec3(0.3, 0.59, 0.11)))) * smoothstep(0.92, 1.12, seen.b / seen.g);
  albedo = mix(albedo, vec3(0.022, 0.036, 0.04), wet);
  vec3 leaving = albedo / PI * (sunBeam * lit + sky * (1.0 - 0.4 * cover)) + wet * 0.025 * sky / PI;
  return vec4(mix(leaving * through + path, cloudLight, cover * 0.92), 1.0);
}

void main() {
  vec2 ground = centre + (gl_FragCoord.xy - halfSize) * cellsPerPixel;
  // Down the line of sight to the first thing it meets.
  vec2 lean = view.xy / view.z; float across = length(lean);
  vec2 hit = ground; ivec2 cell = ivec2(floor(ground)); float z = heightAt(cell); ivec2 face = ivec2(0);
  if (z < -1e8) { radiance = farGround(ground); return; }
  if (across > 1e-4) {
    float dz = min(cellM * 0.5 / across, 2.0); vec3 d = vec3(-dz * lean / cellM, -dz), p = vec3(ground + (topM + 0.01 - referenceM) * lean / cellM, topM + 0.01);
    ivec2 before = ivec2(floor(p.xy)); bool found = false;
    for (int k = 0; k < 900; k += 1) {
      ivec2 c = ivec2(floor(p.xy)); int layer = layerAt(c);
      if (layer < 0) { if (p.z < referenceM - 500.0) break; p += d; before = c; continue; }
      float clear = floor((p.z - texelFetch(blockMap, ivec3(c % N / BLOCK, layer), 0).r) / dz);
      if (clear > 1.0) { p += d * min(clear, inBlock(p.xy, d.xy)); before = ivec2(floor(p.xy - d.xy)); continue; }
      float h = texelFetch(heightMap, ivec3(c % N + ${TILE_RIM}, layer), 0).r;
      if (h >= p.z) {
        hit = p.xy; cell = c; z = h; found = true;
        if (k > 0 && c != before && h > p.z + dz && h - heightAt(before) > 1.5 * cellM) {
          z = p.z; ivec2 back = before - c;
          if (back.x != 0 && (back.y == 0 || abs(lean.x) >= abs(lean.y))) face = ivec2(sign(back.x), 0); else face = ivec2(0, sign(back.y));
        }
        break;
      }
      before = c; p += d;
    }
    if (!found) { radiance = farGround(ground); return; }
  }
  int layer = layerAt(cell); ivec3 at = ivec3(cell % N, layer);
  vec4 colour = texelFetch(colourMap, at, 0), shape = texelFetch(shapeMap, at, 0), side = texelFetch(wallMap, at, 0);
  int code = int(colour.a * 255.0 + 0.5); bool built = code >= ${BUILT_FLAG}; int material = code & ${BUILT_FLAG - 1};
  bool wall = face != ivec2(0), water = material == ${MATERIAL.water} && !wall, painted = wall && built;
  vec3 albedo = colour.rgb * colour.rgb, normal; float glass = 0.0;
  if (wall) {
    normal = material == ${MATERIAL.forest} ? vec3(vec2(face) * 0.75, 0.66) : vec3(face, 0.0);
    if (painted) { albedo = side.rgb * side.rgb; glass = side.a; } else albedo *= 0.85;
  } else normal = normalize(vec3(-shape.xy, 1.0));
  float foam = water ? shape.w : 0.0;
  albedo = mix(albedo, vec3(0.42), foam);

  // A slope is stairs of flat cells: on one that climbs toward the Sun, start clear of the next stair.
  float clearM = wall ? 0.0 : cellM * max(0.0, dot(shape.xy, normalize(sun.xy + 1e-9))) * (water ? 0.0 : 0.75);
  float facing = dot(normal, sun), lit = 0.0; vec2 fromCentre = (hit - centre) * cellM + anchorM;
  if (facing > 0.0) {
    lit = shadows == 1 && blocked(hit + normal.xy * 0.3 / cellM, z + clearM) ? 0.0 : facing;
    if (lit > 0.0 && clouds > 0) lit *= 1.0 - 0.88 * cloudAt(fromCentre + sun.xy * (cloudHeightM - z + referenceM) / sun.z);
  }
  float above = max(0.0, z - (texelFetch(heightMap, at + ivec3(${TILE_RIM}, ${TILE_RIM}, 0), 0).r - shape.z));
  float open = wall ? built ? 0.26 + 0.24 * (1.0 - exp(-above / 14.0)) : 0.45 : texelFetch(skyMap, at, 0).r;

  float glint = 0.0, mirror = 0.0;
  vec3 halfway = normalize(sun + view); float schlick = pow(1.0 - max(0.0, dot(view, halfway)), 5.0), cosView = max(0.05, dot(normal, view)), cosHalf = dot(normal, halfway);
  if (!built && (water || material == ${MATERIAL.metal})) {
    float fresnel = water ? ${sea.fresnel.toFixed(4)} : ${metal.fresnel.toFixed(4)}, spread = water ? max(1e-4, waveSpread * side.r * 1.5) : ${metal.slopeVariance.toFixed(4)};
    if (cosHalf > 0.0 && lit > 0.0) {
      float c2 = cosHalf * cosHalf;
      glint = (fresnel + (1.0 - fresnel) * schlick) * exp(-(1.0 - c2) / (c2 * spread)) / (PI * spread * c2 * c2) / (4.0 * cosView) * (1.0 - foam) * min(1.0, lit / facing);
    }
    mirror = (fresnel + (1.0 - fresnel) * pow(1.0 - cosView, 5.0)) * (1.0 - foam);
    if (water) mirror *= 0.75 + 1.1 * (1.0 - clamp(2.0 * cosView * normal.z - view.z, 0.0, 1.0));
  }
  if (glass > 0.0) {
    mirror = glass * (0.07 + 0.93 * pow(1.0 - cosView, 5.0)) * 1.3;
    if (cosHalf > 0.0 && lit > 0.0) { float c2 = cosHalf * cosHalf; glint = min(1.5, glass * (0.05 + 0.95 * schlick) * exp(-(1.0 - c2) / (c2 * 0.006)) / (PI * 0.006 * c2 * c2) / (4.0 * cosView)); }
  }
  float cover = cloudAt(fromCentre + lean * (cloudHeightM - z + referenceM));
  vec3 light = sunBeam * lit + sky * open * (1.0 - 0.4 * cover);
  if (painted) light += 0.5 * vec3(0.2, 0.19, 0.17) * (sunBeam * max(0.0, sun.z) * 0.55 + sky * 0.7);
  vec3 leaving = albedo / PI * light + glint * sunBeam + mirror * sky / PI;
  radiance = vec4(mix(leaving * through + path, cloudLight, cover * 0.92), 1.0);
}`;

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
  value = max(vec3(0.0), value * exposure);
  value = value * (1.0 + value / (white * white)) / (1.0 + value);
  float grey = dot(GREY, value);
  shown = vec4(pow(clamp(grey + (value - grey) * 1.25, 0.0, 1.0), vec3(1.0 / 2.2)), 1.0);
}`;
