// Builds web/public/maps/world-50m.json, the vector world map behind the Phosphor and Paper
// map themes, from three Natural Earth 1:50m GeoJSON files (public domain, naturalearthdata.com):
//
//   node tools/generate/make-world-map.mjs ne_50m_land.geojson ne_50m_coastline.geojson \
//     ne_50m_admin_0_boundary_lines_land.geojson web/public/maps/world-50m.json
//
// The sources are in nvkelso/natural-earth-vector under geojson/. Output: land rings (filled
// even-odd into the theme's surface texture), coastlines and land borders between countries
// (drawn as lines on the globe). Each path is a flat [lon, lat, lon, lat, ...] list in degrees,
// rounded to 0.01° (about 1 km, finer than the 1:50m source).
import { readFileSync, writeFileSync } from "node:fs";

const [landPath, coastPath, bordersPath, outPath] = process.argv.slice(2);
if (!outPath) {
  console.error("usage: make-world-map.mjs <land.geojson> <coastline.geojson> <borders.geojson> <out.json>");
  process.exit(1);
}

const read = (path) => JSON.parse(readFileSync(path, "utf8"));
const round = (value) => Math.round(value * 100) / 100;

function flatten(points) {
  const flat = [];
  let lastLon = NaN, lastLat = NaN;
  for (const [lon, lat] of points) {
    const x = round(lon), y = round(lat);
    if (x === lastLon && y === lastLat) continue;
    flat.push(x, y);
    lastLon = x; lastLat = y;
  }
  return flat;
}

function lines(collection) {
  const out = [];
  for (const feature of collection.features) {
    const geometry = feature.geometry;
    if (!geometry) continue;
    const parts = geometry.type === "LineString" ? [geometry.coordinates] : geometry.type === "MultiLineString" ? geometry.coordinates : [];
    for (const part of parts) { const flat = flatten(part); if (flat.length >= 4) out.push(flat); }
  }
  return out;
}

function rings(collection) {
  const out = [];
  for (const feature of collection.features) {
    const geometry = feature.geometry;
    if (!geometry) continue;
    const polygons = geometry.type === "Polygon" ? [geometry.coordinates] : geometry.type === "MultiPolygon" ? geometry.coordinates : [];
    for (const polygon of polygons) for (const ring of polygon) { const flat = flatten(ring); if (flat.length >= 6) out.push(flat); }
  }
  return out;
}

const map = {
  source: "Natural Earth 1:50m (public domain): ne_50m_land, ne_50m_coastline, ne_50m_admin_0_boundary_lines_land",
  land: rings(read(landPath)),
  coastline: lines(read(coastPath)),
  borders: lines(read(bordersPath)),
};
writeFileSync(outPath, JSON.stringify(map));
const count = (paths) => paths.reduce((sum, path) => sum + path.length / 2, 0);
console.log(`${outPath}: ${map.land.length} land rings (${count(map.land)} points), ${map.coastline.length} coastlines (${count(map.coastline)}), ${map.borders.length} borders (${count(map.borders)})`);
