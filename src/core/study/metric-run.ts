// Evaluates a "metric" analysis (metric.ts) over a time window.
import { lunarSiteState, siteBody, sitePosition } from "../scenario/ground-sites.ts";
import { solarIlluminationFractionEarthMoon } from "../environment/eclipse.ts";
import { earthOrientationVersion, ecefVectorToEci, eciToEcef } from "../frames/frames.ts";
import { ecefToGeodetic } from "../frames/geodesy.ts";
import { compileMetric, type MetricFields, type MetricQuantity } from "./metric.ts";
import { liveNetworkEdges, type LiveTopologyCache } from "../network/live-network.ts";
import { simulateMission } from "../scenario/mission.ts";
import { MOON_RADIUS_M, moonPositionEciM } from "../environment/moon.ts";
import { networkRouter, type NetworkRoute } from "../network/network.ts";
import { moverPosition } from "../propagation/movers.ts";
import { hasEarthLineOfSight } from "../environment/observation.ts";
import { propagateSatellite } from "../propagation/orbit.ts";
import { sunPositionEciM } from "../environment/sun.ts";
import type { CentralBody, GeodeticPosition, Mission, Vector3 } from "../types.ts";

export interface MetricSpan { readonly startUnixS: number; readonly durationS: number; readonly stepS: number }
export interface MetricResult {
  readonly summary: readonly (readonly [string, string])[];
  readonly figures: readonly { readonly label: string; readonly value: number | null; readonly unit: string }[];
  readonly table: { readonly headers: readonly string[]; readonly rows: readonly (readonly (string | number | boolean | null)[])[] };
}

const sub = (a: Vector3, b: Vector3): Vector3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const dot = (a: Vector3, b: Vector3): number => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const norm = (a: Vector3): number => Math.hypot(a[0], a[1], a[2]);

/** Whether the segment a–b passes through a sphere. */
function blockedBySphere(a: Vector3, b: Vector3, centre: Vector3, radius: number): boolean {
  const d = sub(b, a), f = sub(a, centre);
  const length2 = dot(d, d);
  if (length2 === 0) return false;
  const u = Math.max(0, Math.min(1, -dot(f, d) / length2));
  const closest: Vector3 = [f[0] + d[0] * u, f[1] + d[1] * u, f[2] + d[2] * u];
  return norm(closest) < radius;
}

/** Where things are: ECI positions for every asset id, "earth" and "moon", and ground positions for sites. */
function locator(mission: Mission) {
  const satellites = new Map(mission.satellites.map(item => [item.id, item]));
  const stations = new Map(mission.stations.map(item => [item.id, item]));
  const movers = new Map((mission.movers ?? []).map(item => [item.id, item]));
  const ground = (id: string, timeUnixS: number): GeodeticPosition | null => {
    const station = stations.get(id);
    if (station) return station.position;
    const mover = movers.get(id);
    return mover ? moverPosition(mover, timeUnixS).position : null;
  };
  const groundBody = (id: string): CentralBody => {
    const site = stations.get(id) ?? movers.get(id);
    return site ? siteBody(site) : "earth";
  };
  const position = (id: string, timeUnixS: number): Vector3 => {
    if (id === "earth") return [0, 0, 0];
    if (id === "moon") return moonPositionEciM(timeUnixS);
    const satellite = satellites.get(id);
    if (satellite) return propagateSatellite(satellite, timeUnixS).positionM;
    const site = ground(id, timeUnixS);
    if (!site) throw new RangeError(`Unknown asset: ${id}`);
    return sitePosition(site, groundBody(id), timeUnixS).eciPositionM;
  };
  return { position, ground, groundBody };
}

/**
 * Routes through the live network, built once per time step and shared by every route quantity
 * at that step (the same network the Network tab draws and the network analysis uses).
 */
function router(mission: Mission, span: MetricSpan) {
  // Link plans depend on the instants visited, so only a metric over the same instants shares them.
  const key = `${span.startUnixS}|${span.durationS}|${span.stepS}|${earthOrientationVersion()}`;
  const kept = routers.get(mission);
  if (kept?.key === key) return kept.route;
  const cache: LiveTopologyCache = new Map();
  const steps = new Map<number, { readonly find: ReturnType<typeof networkRouter>; readonly routes: Map<string, NetworkRoute | null> }>();
  let links = 0;
  const route = (fromId: string, toId: string, timeUnixS: number): NetworkRoute | null => {
    let step = steps.get(timeUnixS);
    if (!step) {
      const edges = liveNetworkEdges(mission, simulateMission(mission, timeUnixS), cache, { showIsl: true, showDownlinks: true, showMovers: true });
      step = { find: networkRouter(edges), routes: new Map() };
      links += edges.length;
      // Too big to keep for the next metric: hold only the instant at hand, and start afresh next time.
      if (links > MAX_KEPT_LINKS) { steps.clear(); routers.delete(mission); }
      steps.set(timeUnixS, step);
    }
    const pair = `${fromId}\n${toId}`;
    let found = step.routes.get(pair);
    if (found === undefined) { found = step.find(fromId, toId); step.routes.set(pair, found); }
    return found;
  };
  routers.set(mission, { key, route });
  return route;
}

const MAX_KEPT_LINKS = 400_000;
const routers = new WeakMap<Mission, { readonly key: string; readonly route: (fromId: string, toId: string, timeUnixS: number) => NetworkRoute | null }>();

function quantityValue(quantity: MetricQuantity, timeUnixS: number, where: ReturnType<typeof locator>, route: ReturnType<typeof router>): number {
  const at = (id: string, time = timeUnixS): Vector3 => where.position(id, time);
  switch (quantity.of) {
    case "range": return norm(sub(at(quantity.to!), at(quantity.from!)));
    case "rangeRate": {
      const h = 0.5;
      return (norm(sub(at(quantity.to!, timeUnixS + h), at(quantity.from!, timeUnixS + h))) - norm(sub(at(quantity.to!, timeUnixS - h), at(quantity.from!, timeUnixS - h)))) / (2 * h);
    }
    case "lineOfSight": {
      const a = at(quantity.from!), b = at(quantity.to!);
      // A body's own centre is never blocked by that body.
      const earthClear = quantity.from === "earth" || quantity.to === "earth" || hasEarthLineOfSight(a, b);
      const moonClear = quantity.from === "moon" || quantity.to === "moon" || !blockedBySphere(a, b, moonPositionEciM(timeUnixS), MOON_RADIUS_M);
      return earthClear && moonClear ? 1 : 0;
    }
    case "elevation": case "azimuth": {
      const site = where.ground(quantity.from!, timeUnixS)!;
      const direction = sub(at(quantity.to!), at(quantity.from!));
      const unit = direction.map(value => value / norm(direction)) as unknown as Vector3;
      const sinLat = Math.sin(site.latitudeRad), cosLat = Math.cos(site.latitudeRad), sinLon = Math.sin(site.longitudeRad), cosLon = Math.cos(site.longitudeRad);
      // A lunar site's horizon turns with the Moon.
      const lunar = where.groundBody(quantity.from!) === "moon" ? lunarSiteState(site, timeUnixS) : null;
      const up = lunar ? lunar.upEci : ecefVectorToEci([cosLat * cosLon, cosLat * sinLon, sinLat], timeUnixS);
      if (quantity.of === "elevation") return Math.asin(Math.max(-1, Math.min(1, dot(unit, up))));
      const east = lunar ? lunar.eastEci : ecefVectorToEci([-sinLon, cosLon, 0], timeUnixS);
      const north = lunar ? lunar.northEci : ecefVectorToEci([-sinLat * cosLon, -sinLat * sinLon, cosLat], timeUnixS);
      const azimuth = Math.atan2(dot(unit, east), dot(unit, north));
      return azimuth < 0 ? azimuth + 2 * Math.PI : azimuth;
    }
    case "altitude": case "latitude": case "longitude": {
      const ground = where.ground(quantity.asset!, timeUnixS);
      const geodetic = ground ?? ecefToGeodetic(eciToEcef({ frame: "ECI", timeUnixS, positionM: at(quantity.asset!), velocityMps: [0, 0, 0] }).positionM);
      return quantity.of === "altitude" ? geodetic.heightM : quantity.of === "latitude" ? geodetic.latitudeRad : geodetic.longitudeRad;
    }
    case "speed": {
      const h = 0.5;
      return norm(sub(at(quantity.asset!, timeUnixS + h), at(quantity.asset!, timeUnixS - h))) / (2 * h);
    }
    case "routeLatency": return route(quantity.from!, quantity.to!, timeUnixS)?.latencyS ?? Infinity;
    case "routeHops": return route(quantity.from!, quantity.to!, timeUnixS)?.edgeCount ?? Infinity;
    case "sunlit": return solarIlluminationFractionEarthMoon(at(quantity.asset!), sunPositionEciM(timeUnixS), moonPositionEciM(timeUnixS));
    case "moonRange": return norm(sub(moonPositionEciM(timeUnixS), at(quantity.asset!)));
  }
}

const clock = (seconds: number): string => {
  const sign = seconds < 0 ? "−" : "";
  const s = Math.abs(Math.round(seconds));
  return `T${sign || "+"}${Math.floor(s / 3600)}:${String(Math.floor((s % 3600) / 60)).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`;
};
const format = (value: number, unit: string | undefined): string => {
  if (!Number.isFinite(value)) return "—";
  const text = Math.abs(value) >= 1e5 || (Math.abs(value) < 1e-3 && value !== 0) ? value.toExponential(3) : Number(value.toPrecision(5)).toString();
  return unit ? `${text} ${unit}` : text;
};
const hours = (seconds: number): string => `${(seconds / 3600).toFixed(2)} h`;
const MAX_SERIES_ROWS = 100;
const MAX_INTERVAL_ROWS = 500;

export function runMetric(mission: Mission, metric: MetricFields, span: MetricSpan): MetricResult {
  const compiled = compileMetric(metric);
  const where = locator(mission);
  const route = router(mission, span);
  const quantities = compiled.names.map(name => metric.quantities[name]!);
  const values = new Float64Array(compiled.names.length + 1);
  const steps = Math.max(1, Math.round(span.durationS / span.stepS));
  const step = span.durationS / steps;
  const series: [number, number][] = [];
  let min = Infinity, max = -Infinity, sum = 0, count = 0, minAt = NaN, maxAt = NaN;
  const intervals: { start: number; end: number; low: number; high: number }[] = [];
  let open: { start: number; end: number; low: number; high: number } | null = null;
  let trueTime = 0;
  for (let index = 0; index <= steps; index += 1) {
    const timeUnixS = span.startUnixS + index * step;
    const offset = timeUnixS - mission.epochUnixS;
    for (let q = 0; q < quantities.length; q += 1) values[q] = quantityValue(quantities[q]!, timeUnixS, where, route);
    values[quantities.length] = offset;
    const value = compiled.expression.evaluate(values);
    series.push([offset, value]);
    if (Number.isFinite(value)) {
      sum += value; count += 1;
      if (value < min) { min = value; minAt = offset; }
      if (value > max) { max = value; maxAt = offset; }
    }
    if (compiled.condition) {
      const holds = compiled.condition.evaluate(values);
      if (holds !== 0 && !Number.isNaN(holds)) {
        if (!open) open = { start: offset, end: offset, low: value, high: value };
        else { open.end = offset; open.low = Math.min(open.low, value); open.high = Math.max(open.high, value); }
        if (index > 0) trueTime += step;
      } else if (open) { intervals.push(open); open = null; }
    }
  }
  if (open) intervals.push(open);

  const summary: [string, string][] = [
    ["Minimum", count ? `${format(min, metric.unit)} at ${clock(minAt)}` : "—"],
    ["Maximum", count ? `${format(max, metric.unit)} at ${clock(maxAt)}` : "—"],
    ["Mean", count ? format(sum / count, metric.unit) : "—"],
  ];
  const unit = metric.unit ?? "", some = (value: number): number | null => count ? value : null;
  const figures: { label: string; value: number | null; unit: string }[] = [
    { label: "Minimum", value: some(min), unit }, { label: "Maximum", value: some(max), unit }, { label: "Mean", value: some(sum / count), unit },
  ];
  if (!compiled.condition) {
    const every = Math.max(1, Math.ceil(series.length / MAX_SERIES_ROWS));
    return {
      summary, figures,
      table: { headers: ["Time", "Offset (s)", metric.unit ? `Value (${metric.unit})` : "Value"], rows: series.filter((_, index) => index % every === 0 || index === series.length - 1).map(([offset, value]) => [clock(offset), Math.round(offset), Number.isFinite(value) ? Number(value.toPrecision(6)) : null]) },
    };
  }
  // Gaps run between intervals and to the window's edges.
  const startOffset = span.startUnixS - mission.epochUnixS, endOffset = startOffset + span.durationS;
  let longestGap = 0, cursor = startOffset;
  for (const interval of intervals) { longestGap = Math.max(longestGap, interval.start - cursor); cursor = interval.end; }
  longestGap = Math.max(longestGap, endOffset - cursor);
  const longestTrue = intervals.reduce((most, interval) => Math.max(most, interval.end - interval.start), 0);
  summary.push(
    ["Condition holds", `${hours(trueTime)} (${(100 * trueTime / span.durationS).toFixed(1)}%)`],
    ["Intervals", String(intervals.length)],
    ["Longest interval", hours(longestTrue)],
    ["Longest gap", hours(longestGap)],
    ["First holds", intervals.length ? clock(intervals[0]!.start) : "never"],
  );
  figures.push(
    { label: "Condition holds", value: 100 * trueTime / span.durationS, unit: "%" }, { label: "Intervals", value: intervals.length, unit: "" },
    { label: "Longest interval", value: longestTrue / 3600, unit: "h" }, { label: "Longest gap", value: longestGap / 3600, unit: "h" },
  );
  return {
    summary, figures,
    table: {
      headers: ["Start", "End", "Duration (min)", metric.unit ? `Low (${metric.unit})` : "Low", metric.unit ? `High (${metric.unit})` : "High"],
      rows: intervals.slice(0, MAX_INTERVAL_ROWS).map(interval => [clock(interval.start), clock(interval.end), Number(((interval.end - interval.start) / 60).toFixed(2)), Number.isFinite(interval.low) ? Number(interval.low.toPrecision(5)) : null, Number.isFinite(interval.high) ? Number(interval.high.toPrecision(5)) : null]),
    },
  };
}
