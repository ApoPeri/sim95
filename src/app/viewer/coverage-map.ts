import type { CoverageResult } from "../../core/access/coverage.ts";
import type { CoverageMetric, CoverageScaleStop } from "../context.ts";

// 2D coverage-map popup: an equirectangular lat/lon canvas that draws each
// coverage grid point colored by the selected metric, modeled on the legacy
// "Open 2D Map" window. Self-contained so it survives in a bare popup.
interface MapPoint {
  readonly lat: number;
  readonly lon: number;
  readonly accessCount: number;
  readonly coverageFraction: number;
  readonly maxGapS: number;
  readonly mttaS: number;
  readonly ageOfDataS: number | null;
}

const METRICS: readonly { id: CoverageMetric; label: string }[] = [
  { id: "coverageFraction", label: "Coverage %" },
  { id: "maxGapS", label: "Max Gap" },
  { id: "meanTimeToAccessS", label: "MTTA" },
  { id: "ageOfDataS", label: "Age of Data" },
  { id: "accessCount", label: "Access Count" },
];

export function openCoverageMap(result: CoverageResult, metric: CoverageMetric, scale: readonly CoverageScaleStop[], currentTimeUnixS: number): void {
  if (result.cells.length === 0) throw new Error("No coverage data. Run coverage analysis first.");
  const options = result.options;
  const payload = {
    bounds: {
      latMin: options.latitudeMinRad * 180 / Math.PI,
      latMax: options.latitudeMaxRad * 180 / Math.PI,
      lonMin: options.longitudeMinRad * 180 / Math.PI,
      lonMax: options.longitudeMaxRad * 180 / Math.PI,
    },
    resolutionDeg: options.gridStepRad * 180 / Math.PI,
    metric,
    analysisStartUnixS: options.startUnixS,
    analysisEndUnixS: options.startUnixS + options.durationS,
    currentTimeUnixS,
    colorScale: scale.map(stop => ({ thresholdS: stop.thresholdS, color: stop.color })),
    points: result.cells.map(cell => ({
      lat: cell.latitudeRad * 180 / Math.PI,
      lon: cell.longitudeRad * 180 / Math.PI,
      accessCount: cell.accessCount,
      coverageFraction: cell.coverageFraction,
      maxGapS: cell.maxGapS,
      mttaS: cell.meanTimeToAccessS,
      ageOfDataS: cell.ageOfDataS,
    } satisfies MapPoint)),
  };
  const basemapUrl = new URL("textures/earth-day.jpg", window.location.href).href;
  const payloadJson = JSON.stringify(payload).replaceAll("<", "\\u003c");
  const metricsJson = JSON.stringify(METRICS);
  const popup = window.open("", "coverage-gap-map", "width=1100,height=760,resizable=yes,scrollbars=yes");
  if (!popup) throw new Error("Popup blocked. Allow popups to open the 2D coverage map.");
  popup.document.open();
  popup.document.write(`<!doctype html>
<html lang="en"><head><meta charset="UTF-8"><title>Coverage Map</title>
<style>
  body { font-family: "Segoe UI", Tahoma, sans-serif; font-size: 12px; margin: 0; background: #c0c0c0; color: #000; }
  header { display: flex; gap: 8px; align-items: center; padding: 6px 8px; background: #000080; color: #fff; }
  header select { font: inherit; }
  #stage { position: relative; margin: 8px; border: 1px solid #555; background: #202028; }
  canvas { display: block; width: 100%; }
  #readout { padding: 4px 8px; color: #000080; min-height: 16px; }
  #legend { display: flex; gap: 2px; align-items: center; padding: 4px 8px; }
  .sw { width: 14px; height: 12px; border: 1px solid #666; }
</style></head>
<body>
<header><strong>Coverage Map</strong><label>Metric <select id="metric"></select></label><span id="meta"></span></header>
<div id="stage"><canvas id="map" width="1600" height="800"></canvas></div>
<div id="legend"></div><div id="readout">Move over the map.</div>
<script>
const payload = ${payloadJson};
const basemap = new Image();
basemap.onload = () => draw(metricSelect.value);
basemap.src = ${JSON.stringify(basemapUrl)};
const METRICS = ${metricsJson};
const bounds = payload.bounds;
const latSpan = Math.max(1e-6, bounds.latMax - bounds.latMin);
const lonSpan = Math.max(1e-6, bounds.lonMax - bounds.lonMin);
const canvas = document.getElementById('map');
const ctx = canvas.getContext('2d');
const metricSelect = document.getElementById('metric');
METRICS.forEach(m => { const o = document.createElement('option'); o.value = m.id; o.textContent = m.label; metricSelect.appendChild(o); });
metricSelect.value = payload.metric;
document.getElementById('meta').textContent = payload.points.length + ' points · ' + payload.resolutionDeg + '° · ' + ((payload.analysisEndUnixS - payload.analysisStartUnixS) / 3600).toFixed(1) + 'h';
function metricValue(p, metric) {
  if (metric === 'coverageFraction') return p.coverageFraction * 100;
  if (metric === 'accessCount') return p.accessCount;
  if (metric === 'ageOfDataS') return p.ageOfDataS === null ? null : p.ageOfDataS;
  if (metric === 'meanTimeToAccessS') return p.mttaS;
  return p.maxGapS;
}
function isTimeMetric(m) { return m === 'maxGapS' || m === 'meanTimeToAccessS' || m === 'ageOfDataS'; }
function scaleColor(valueS) {
  const stops = payload.colorScale;
  if (valueS === null || !isFinite(valueS)) return 'rgb(80,80,80)';
  let chosen = stops[stops.length - 1].color;
  for (let i = 0; i < stops.length; i++) { if (valueS <= stops[i].thresholdS) { chosen = stops[i].color; break; } }
  return chosen;
}
function gradientColor(t) {
  const hue = (1 - Math.max(0, Math.min(1, t))) * 240;
  return 'hsl(' + hue + ',100%,45%)';
}
function draw(metric) {
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  ctx.fillStyle = '#202028'; ctx.fillRect(0, 0, canvas.width, canvas.height);
  if (basemap.complete && basemap.naturalWidth > 0) {
    const sx = ((bounds.lonMin + 180) / 360) * basemap.naturalWidth;
    const sy = ((90 - bounds.latMax) / 180) * basemap.naturalHeight;
    ctx.drawImage(basemap, sx, sy, (lonSpan / 360) * basemap.naturalWidth, (latSpan / 180) * basemap.naturalHeight, 0, 0, canvas.width, canvas.height);
  }
  const values = payload.points.map(p => metricValue(p, metric)).filter(v => v !== null && isFinite(v));
  const max = Math.max(1e-6, ...values);
  payload.points.forEach(p => {
    const x = ((p.lon - bounds.lonMin) / lonSpan) * canvas.width;
    const y = ((bounds.latMax - p.lat) / latSpan) * canvas.height;
    const lonCellDeg = payload.resolutionDeg / Math.max(Math.abs(Math.cos(p.lat * Math.PI / 180)), 0.1);
    const cellW = Math.max(1, (lonCellDeg / lonSpan) * canvas.width);
    const cellH = Math.max(1, (payload.resolutionDeg / latSpan) * canvas.height);
    const v = metricValue(p, metric);
    ctx.fillStyle = isTimeMetric(metric) ? scaleColor(v) : gradientColor(v === null ? 0 : v / max);
    ctx.globalAlpha = 0.6;
    ctx.fillRect(x - cellW / 2, y - cellH / 2, cellW + 1, cellH + 1);
  });
  ctx.globalAlpha = 1;
}
function legend(metric) {
  const el = document.getElementById('legend');
  el.innerHTML = '';
  if (isTimeMetric(metric)) {
    payload.colorScale.forEach(s => {
      const sw = document.createElement('span'); sw.className = 'sw'; sw.style.background = s.color; el.appendChild(sw);
      const lab = document.createElement('span'); lab.textContent = '<= ' + (s.thresholdS / 60) + 'm'; lab.style.marginRight = '6px'; el.appendChild(lab);
    });
  } else {
    const lab = document.createElement('span'); lab.textContent = 'low → high'; el.appendChild(lab);
  }
}
function redraw() { draw(metricSelect.value); legend(metricSelect.value); }
metricSelect.addEventListener('change', redraw);
canvas.addEventListener('mousemove', e => {
  const r = canvas.getBoundingClientRect();
  const lon = bounds.lonMin + ((e.clientX - r.left) / r.width) * lonSpan;
  const lat = bounds.latMax - ((e.clientY - r.top) / r.height) * latSpan;
  document.getElementById('readout').textContent = 'Lat ' + lat.toFixed(2) + '°, Lon ' + lon.toFixed(2) + '°';
});
redraw();
</script></body></html>`);
  popup.document.close();
  popup.focus();
}
