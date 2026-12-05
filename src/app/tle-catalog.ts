import { DEG_TO_RAD, EARTH_MU_M3_S2, TAU, WGS84_SEMI_MAJOR_AXIS_M } from "../core/constants.ts";
import { parseTleText, tleToOrbitalElements } from "../core/propagation/sgp4.ts";
import type { OrbitalElements, TleElements } from "../core/types.ts";

export type ConstellationCategory =
  | "All & Special"
  | "Stations & Science"
  | "Communications"
  | "Navigation"
  | "Earth Observation"
  | "Defense & Govt"
  | "More Constellations";

export type OrbitRegime = "LEO" | "MEO" | "GEO" | "HEO";

export interface TleConstellationDef {
  readonly id: string;
  readonly name: string;
  readonly category: ConstellationCategory;
  readonly description: string;
  readonly color: string;
  readonly menuShortcut?: boolean;
  /** Aggregate buckets (All Active, GEO, MEO) do not suppress auto-discovery of their members. */
  readonly aggregate?: boolean;
  readonly match: (entry: TleCatalogEntry) => boolean;
}

export interface TleConstellationGroup {
  readonly id: string;
  readonly name: string;
  readonly category: ConstellationCategory;
  readonly description: string;
  readonly color: string;
  readonly entries: readonly TleCatalogEntry[];
  readonly discovered?: boolean;
}

export interface TleCatalogManifest {
  readonly fetchedAt: string;
  readonly source: string;
  readonly count: number;
  readonly bytes: number;
}

export interface TleCatalogEntry {
  readonly key: string;
  readonly name: string;
  readonly noradId: string;
  readonly noradNumber: number;
  readonly intlDesignator: string;
  readonly launchYear: number | null;
  readonly epochUnixS: number;
  readonly epochDate: string;
  readonly altitudeKm: number;
  readonly perigeeKm: number;
  readonly apogeeKm: number;
  readonly inclinationDeg: number;
  readonly eccentricity: number;
  readonly periodMin: number;
  readonly regime: OrbitRegime;
  readonly orbit: OrbitalElements;
  readonly tle: TleElements;
}

export interface TleFilter {
  readonly query?: string;
  readonly launchYearMin?: number | null;
  readonly launchYearMax?: number | null;
  readonly epochFrom?: string | null;
  readonly epochTo?: string | null;
  readonly regime?: "all" | OrbitRegime;
  readonly altitudeMinKm?: number | null;
  readonly altitudeMaxKm?: number | null;
  readonly inclinationMinDeg?: number | null;
  readonly inclinationMaxDeg?: number | null;
}

export type TleSortKey = "name" | "noradId" | "launchYear" | "epoch" | "altitude" | "inclination" | "period";
export type TleSortDir = "asc" | "desc";
export type TleSampleMode = "even" | "first";

const byRegex = (re: RegExp) => (e: TleCatalogEntry): boolean => re.test(e.name);

export const TLE_CONSTELLATIONS: readonly TleConstellationDef[] = [
  // All & Special
  { id: "all-active", name: "All Active Satellites", category: "All & Special", description: "Complete active satellite catalog — search or filter any satellite in orbit", color: "#90a4ae", aggregate: true, menuShortcut: true, match: () => true },
  { id: "geo", name: "Geostationary Belt (GEO)", category: "All & Special", description: "All active satellites in the geostationary belt", color: "#ffd54f", aggregate: true, menuShortcut: true, match: e => e.regime === "GEO" },
  { id: "meo", name: "Medium Earth Orbit (MEO)", category: "All & Special", description: "All active satellites in Medium Earth Orbit", color: "#80cbc4", aggregate: true, match: e => e.regime === "MEO" },

  // Stations & Science
  { id: "stations", name: "Space Stations", category: "Stations & Science", description: "ISS, Tiangong (CSS), and visiting vehicles", color: "#00e5ff", menuShortcut: true, match: byRegex(/^(ISS\b|CSS\s*\(|TIANHE|WENTIAN|MENGTIAN|ZARYA|TIANZHOU|SHENZHOU|SOYUZ|PROGRESS|CREW DRAGON|CYGNUS)/i) },

  // Communications
  { id: "starlink", name: "Starlink", category: "Communications", description: "SpaceX LEO broadband constellation", color: "#64b5f6", menuShortcut: true, match: byRegex(/^STARLINK/i) },
  { id: "oneweb", name: "OneWeb", category: "Communications", description: "Eutelsat OneWeb polar LEO broadband constellation", color: "#ba68c8", menuShortcut: true, match: byRegex(/^ONEWEB/i) },
  { id: "kuiper", name: "Kuiper", category: "Communications", description: "Amazon Project Kuiper LEO constellation", color: "#ff9800", match: byRegex(/^KUIPER/i) },
  { id: "qianfan", name: "Qianfan (Spacesail)", category: "Communications", description: "Qianfan / G60 LEO broadband constellation", color: "#ef5350", match: byRegex(/^QIANFAN/i) },
  { id: "guowang", name: "Guowang (Hulianwang)", category: "Communications", description: "Chinese Hulianwang / Guowang LEO broadband constellation", color: "#e57373", match: byRegex(/^HULIANWANG/i) },
  { id: "iridium", name: "Iridium NEXT", category: "Communications", description: "Iridium LEO voice & data constellation", color: "#ffaa00", menuShortcut: true, match: byRegex(/^IRIDIUM/i) },
  { id: "globalstar", name: "Globalstar", category: "Communications", description: "Globalstar LEO communications constellation", color: "#26a69a", match: byRegex(/^GLOBALSTAR/i) },
  { id: "orbcomm", name: "Orbcomm", category: "Communications", description: "Orbcomm LEO IoT / M2M constellation", color: "#8d6e63", match: byRegex(/^ORBCOMM/i) },
  { id: "o3b", name: "O3b / mPOWER", category: "Communications", description: "SES O3b equatorial MEO broadband constellation", color: "#42a5f5", match: byRegex(/^O3B/i) },
  { id: "geesat", name: "GeeSat (Geely)", category: "Communications", description: "Geely Future Mobility LEO IoT & navigation constellation", color: "#26c6da", match: byRegex(/^GEESAT/i) },
  { id: "tianqi", name: "Tianqi", category: "Communications", description: "Guodian Gaoke Tianqi LEO IoT constellation", color: "#ff8a65", match: byRegex(/^TIANQI\b/i) },
  { id: "kineis", name: "Kinéis", category: "Communications", description: "Kinéis LEO IoT nanosatellite constellation", color: "#7986cb", match: byRegex(/^KINEIS/i) },
  { id: "ast-spacemobile", name: "AST SpaceMobile", category: "Communications", description: "BlueWalker / BlueBird direct-to-cell constellation", color: "#29b6f6", match: byRegex(/^(BLUEWALKER|BLUEBIRD)/i) },

  // Navigation
  { id: "gps", name: "GPS (NAVSTAR)", category: "Navigation", description: "US GPS navigation constellation", color: "#4caf50", menuShortcut: true, match: byRegex(/^(GPS|NAVSTAR)/i) },
  { id: "galileo", name: "Galileo", category: "Navigation", description: "European Galileo navigation constellation", color: "#2196f3", menuShortcut: true, match: byRegex(/GALILEO/i) },
  { id: "glonass", name: "GLONASS", category: "Navigation", description: "Russian GLONASS navigation constellation", color: "#ff7043", match: byRegex(/GLONASS/i) },
  { id: "beidou", name: "BeiDou", category: "Navigation", description: "Chinese BeiDou navigation constellation", color: "#ffca28", match: byRegex(/^BEIDOU/i) },
  { id: "qzss", name: "QZSS (Michibiki)", category: "Navigation", description: "Japanese Quasi-Zenith Satellite System", color: "#f06292", match: byRegex(/^(QZS|MICHIBIKI)/i) },
  { id: "navic", name: "NavIC (IRNSS)", category: "Navigation", description: "Indian Regional Navigation Satellite System", color: "#ffa726", match: byRegex(/^(IRNSS|NVS-)/i) },

  // Earth Observation
  { id: "planet", name: "Planet (Flock / SkySat / Pelican)", category: "Earth Observation", description: "Planet Labs Dove/Flock, SkySat, Pelican & Tanager imaging fleet", color: "#66bb6a", menuShortcut: true, match: byRegex(/^(FLOCK|SKYSAT|PELICAN|TANAGER|DOVE)/i) },
  { id: "jilin", name: "Jilin-1", category: "Earth Observation", description: "Chang Guang Satellite Technology Jilin-1 optical EO fleet", color: "#00e676", menuShortcut: true, match: byRegex(/JILIN/i) },
  { id: "spire", name: "Spire (Lemur)", category: "Earth Observation", description: "Spire Lemur weather, AIS & RF CubeSat fleet", color: "#29b6f6", menuShortcut: true, match: byRegex(/^LEMUR/i) },
  { id: "iceye", name: "ICEYE (SAR)", category: "Earth Observation", description: "ICEYE synthetic aperture radar imaging constellation", color: "#00bcd4", menuShortcut: true, match: byRegex(/^ICEYE/i) },
  { id: "capella", name: "Capella Space (SAR)", category: "Earth Observation", description: "Capella synthetic aperture radar imaging constellation", color: "#80deea", match: byRegex(/^CAPELLA/i) },
  { id: "umbra", name: "Umbra (SAR)", category: "Earth Observation", description: "Umbra high-resolution SAR imaging satellites", color: "#b39ddb", match: byRegex(/^UMBRA/i) },
  { id: "blacksky", name: "BlackSky (Global)", category: "Earth Observation", description: "BlackSky high-revisit optical imaging constellation", color: "#78909c", match: byRegex(/^GLOBAL-\d/i) },
  { id: "satellogic", name: "Satellogic (NuSat)", category: "Earth Observation", description: "Satellogic Aleph / NuSat multispectral EO constellation", color: "#4db6ac", match: byRegex(/^NUSAT/i) },
  { id: "hawkeye", name: "HawkEye 360", category: "Earth Observation", description: "HawkEye 360 RF geolocation clusters", color: "#ffb74d", match: byRegex(/^HAWK[-\s]/i) },
  { id: "sentinel", name: "Sentinel (Copernicus)", category: "Earth Observation", description: "ESA Copernicus Sentinel Earth observation missions", color: "#81c784", match: byRegex(/^SENTINEL/i) },
  { id: "maxar", name: "Maxar (WorldView / Legion)", category: "Earth Observation", description: "WorldView, GeoEye, and WorldView Legion imaging satellites", color: "#aed581", match: byRegex(/^(WORLDVIEW|GEOEYE|LEGION)/i) },
  { id: "pleiades", name: "Pléiades / SPOT", category: "Earth Observation", description: "Airbus Pléiades, Pléiades Neo, and SPOT imaging fleet", color: "#9ccc65", match: byRegex(/^(PLEIADES|SPOT\s)/i) },
  { id: "gaofen", name: "Gaofen", category: "Earth Observation", description: "China High-resolution Earth Observation System (CHEOS)", color: "#dce775", match: byRegex(/^GAOFEN/i) },
  { id: "superview", name: "SuperView / Neo", category: "Earth Observation", description: "Siwei SuperView & SuperView Neo optical EO fleet", color: "#c5e1a5", match: byRegex(/^SUPERVIEW/i) },
  { id: "ghgsat", name: "GHGSat", category: "Earth Observation", description: "GHGSat greenhouse-gas monitoring constellation", color: "#a5d6a7", match: byRegex(/^GHGSAT/i) },
  { id: "weather", name: "Weather (NOAA / GOES / MetOp / FY)", category: "Earth Observation", description: "Meteorological satellites across polar & GEO orbits", color: "#4dd0e1", match: byRegex(/^(NOAA|GOES|METOP|FENGYUN|METEOSAT|HIMAWARI|JPSS|SUOMI|DMSP)/i) },

  // Defense & Govt
  { id: "yaogan", name: "Yaogan", category: "Defense & Govt", description: "Chinese Yaogan remote sensing & reconnaissance fleet", color: "#ff8a80", match: byRegex(/^YAOGAN/i) },
  { id: "sda", name: "SDA (Tranche / PWSA)", category: "Defense & Govt", description: "Space Development Agency Proliferated Warfighter Space Architecture", color: "#9fa8da", match: byRegex(/(^PRAETORIAN\s+SDA|^SDA_)/i) },
];

const DISCOVERED_PALETTE = [
  "#64b5f6", "#81c784", "#ffb74d", "#e57373", "#ba68c8",
  "#4dd0e1", "#aed581", "#ff8a65", "#9575cd", "#4db6ac",
  "#dce775", "#f06292", "#90caf9", "#ffd54f", "#a1887f",
];

function paletteColor(name: string): string {
  let hash = 0;
  for (let i = 0; i < name.length; i++) hash = (hash * 31 + name.charCodeAt(i)) | 0;
  return DISCOVERED_PALETTE[Math.abs(hash) % DISCOVERED_PALETTE.length]!;
}

/**
 * Normalizes a satellite name to its constellation family prefix so multi-satellite
 * families (e.g. "TIANMU-1 01", "EUTELSAT 7B", "SITRO-AIS 12") group cleanly together.
 */
export function extractFamilyName(rawName: string): string {
  const cleaned = rawName
    .trim()
    .replace(/\s*\([^)]*\)\s*/g, " ")
    .replace(/\s*\[[^\]]*\]\s*/g, " ")
    .replace(/[*]+$/g, "")
    .trim();
  const tokens = cleaned.split(/[\s_-]+/).filter(Boolean);
  if (tokens.length === 0) return rawName.trim().toUpperCase();
  const first = tokens[0]!.toUpperCase();
  if (tokens.length === 1) return first.replace(/\d+$/, "") || first;
  const second = tokens[1]!.toUpperCase();
  // Keep a meaningful second alphabetic word (e.g. "CONNECTA IOT", "ION SCV", "SITRO AIS")
  // while stripping pure numbers, version codes (3B, 1A, X2, FM1), or single letters.
  const keepSecond = /^[A-Z]{2,}$/.test(second) && !/^(FM|SV|PRN|SAT|II|III|IV|V|VI|NEXT|GEN|BLOCK|NEO|SC)$/.test(second);
  const family = keepSecond ? `${first} ${second}` : first;
  return family.replace(/\d+$/, "").trim() || first;
}

export function buildConstellationIndex(entries: readonly TleCatalogEntry[], minDiscoveredSize = 3): TleConstellationGroup[] {
  const groups: TleConstellationGroup[] = [];
  const claimed = new Set<string>();

  for (const def of TLE_CONSTELLATIONS) {
    const matched = entries.filter(def.match);
    if (matched.length === 0 && def.id !== "all-active") continue;
    groups.push({
      id: def.id,
      name: def.name,
      category: def.category,
      description: def.description,
      color: def.color,
      entries: matched,
    });
    if (!def.aggregate) {
      for (const item of matched) claimed.add(item.key);
    }
  }

  const buckets = new Map<string, TleCatalogEntry[]>();
  for (const entry of entries) {
    if (claimed.has(entry.key)) continue;
    const family = extractFamilyName(entry.name);
    if (family.length < 2) continue;
    let list = buckets.get(family);
    if (!list) {
      list = [];
      buckets.set(family, list);
    }
    list.push(entry);
  }

  const discovered = [...buckets.entries()]
    .filter(([, list]) => list.length >= minDiscoveredSize)
    .sort((a, b) => b[1].length - a[1].length || a[0].localeCompare(b[0]));

  for (const [family, list] of discovered) {
    const slug = `family:${family.toLowerCase().replace(/[^a-z0-9]+/g, "-")}`;
    groups.push({
      id: slug,
      name: family,
      category: "More Constellations",
      description: `Auto-detected family (${list.length} active satellites)`,
      color: paletteColor(family),
      entries: list,
      discovered: true,
    });
  }

  return groups;
}

export function celestrakGroupUrl(group: string): string {
  return `https://celestrak.org/NORAD/elements/gp.php?GROUP=${encodeURIComponent(group)}&FORMAT=tle`;
}

export function localActiveUrl(): string {
  return "./tle/active.tle";
}

export function parseLaunchYear(intlDesignator: string): number | null {
  const trimmed = intlDesignator.trim();
  if (trimmed.length < 2) return null;
  const yy = Number(trimmed.slice(0, 2));
  if (!Number.isInteger(yy) || yy < 0 || yy > 99) return null;
  return yy >= 57 ? 1900 + yy : 2000 + yy;
}

export function classifyOrbitRegime(altitudeKm: number, eccentricity: number): OrbitRegime {
  if (eccentricity >= 0.25 || altitudeKm > 36500) return "HEO";
  if (altitudeKm >= 35000 && altitudeKm <= 36500 && eccentricity < 0.05) return "GEO";
  if (altitudeKm < 2000) return "LEO";
  return "MEO";
}

function formatUtcDate(unixS: number): string {
  return new Date(unixS * 1000).toISOString().slice(0, 10);
}

export function parseTleCatalog(text: string): TleCatalogEntry[] {
  const parsed = parseTleText(text);
  const entries: TleCatalogEntry[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < parsed.length; i++) {
    const { name, tle } = parsed[i]!;
    try {
      const orbit = tleToOrbitalElements(tle);
      if (!Number.isFinite(orbit.semiMajorAxisM) || !Number.isFinite(orbit.epochUnixS)) continue;
      const noradId = tle.line1.slice(2, 7).trim();
      const noradNumber = Number.parseInt(noradId, 10) || 0;
      const intlDesignator = tle.line1.slice(9, 17).trim();
      const launchYear = parseLaunchYear(intlDesignator);
      const altitudeKm = (orbit.semiMajorAxisM - WGS84_SEMI_MAJOR_AXIS_M) / 1000;
      const perigeeKm = (orbit.semiMajorAxisM * (1 - orbit.eccentricity) - WGS84_SEMI_MAJOR_AXIS_M) / 1000;
      const apogeeKm = (orbit.semiMajorAxisM * (1 + orbit.eccentricity) - WGS84_SEMI_MAJOR_AXIS_M) / 1000;
      const inclinationDeg = orbit.inclinationRad / DEG_TO_RAD;
      const periodMin = (TAU * Math.sqrt(orbit.semiMajorAxisM ** 3 / EARTH_MU_M3_S2)) / 60;
      const regime = classifyOrbitRegime(altitudeKm, orbit.eccentricity);
      const epochDate = formatUtcDate(orbit.epochUnixS);
      const baseKey = noradId ? `${noradId}:${orbit.epochUnixS.toFixed(0)}` : `row-${i}`;
      const key = seen.has(baseKey) ? `${baseKey}:${i}` : baseKey;
      seen.add(key);
      entries.push({
        key,
        name,
        noradId,
        noradNumber,
        intlDesignator,
        launchYear,
        epochUnixS: orbit.epochUnixS,
        epochDate,
        altitudeKm,
        perigeeKm,
        apogeeKm,
        inclinationDeg,
        eccentricity: orbit.eccentricity,
        periodMin,
        regime,
        orbit,
        tle,
      });
    } catch {
      // Skip malformed TLE records that fail SGP4 initialization
    }
  }
  return entries;
}

export function filterTleEntries(entries: readonly TleCatalogEntry[], filter: TleFilter): TleCatalogEntry[] {
  const rawQuery = (filter.query ?? "").trim().toLowerCase();
  const terms = rawQuery ? rawQuery.split(",").map(t => t.trim()).filter(Boolean) : [];
  const launchMin = filter.launchYearMin ?? null;
  const launchMax = filter.launchYearMax ?? null;
  const epochFrom = filter.epochFrom?.trim() || null;
  const epochTo = filter.epochTo?.trim() || null;
  const regime = filter.regime && filter.regime !== "all" ? filter.regime : null;
  const altMin = filter.altitudeMinKm ?? null;
  const altMax = filter.altitudeMaxKm ?? null;
  const incMin = filter.inclinationMinDeg ?? null;
  const incMax = filter.inclinationMaxDeg ?? null;

  return entries.filter(entry => {
    if (terms.length > 0) {
      const haystack = `${entry.name} ${entry.noradId} ${entry.intlDesignator}`.toLowerCase();
      if (!terms.some(term => haystack.includes(term))) return false;
    }
    if (launchMin !== null && (entry.launchYear === null || entry.launchYear < launchMin)) return false;
    if (launchMax !== null && (entry.launchYear === null || entry.launchYear > launchMax)) return false;
    if (epochFrom !== null && entry.epochDate < epochFrom) return false;
    if (epochTo !== null && entry.epochDate > epochTo) return false;
    if (regime !== null && entry.regime !== regime) return false;
    if (altMin !== null && entry.altitudeKm < altMin) return false;
    if (altMax !== null && entry.altitudeKm > altMax) return false;
    if (incMin !== null && entry.inclinationDeg < incMin) return false;
    if (incMax !== null && entry.inclinationDeg > incMax) return false;
    return true;
  });
}

export function sortTleEntries(entries: readonly TleCatalogEntry[], key: TleSortKey, dir: TleSortDir): TleCatalogEntry[] {
  const sign = dir === "asc" ? 1 : -1;
  return [...entries].sort((a, b) => {
    let cmp = 0;
    switch (key) {
      case "name": cmp = a.name.localeCompare(b.name); break;
      case "noradId": cmp = a.noradNumber - b.noradNumber; break;
      case "launchYear": cmp = (a.launchYear ?? -1) - (b.launchYear ?? -1); break;
      case "epoch": cmp = a.epochUnixS - b.epochUnixS; break;
      case "altitude": cmp = a.altitudeKm - b.altitudeKm; break;
      case "inclination": cmp = a.inclinationDeg - b.inclinationDeg; break;
      case "period": cmp = a.periodMin - b.periodMin; break;
    }
    return cmp !== 0 ? cmp * sign : a.name.localeCompare(b.name);
  });
}

export function sampleTleEntries<T>(items: readonly T[], limit: number | null, mode: TleSampleMode = "even"): T[] {
  if (limit === null || !Number.isFinite(limit) || limit <= 0 || items.length <= limit) return [...items];
  const count = Math.floor(limit);
  if (mode === "first" || count === 1) return items.slice(0, count);
  const out: T[] = [];
  const step = (items.length - 1) / (count - 1);
  for (let i = 0; i < count; i++) out.push(items[Math.round(i * step)]!);
  return out;
}

export function medianEpochUnixS(entries: readonly TleCatalogEntry[]): number | null {
  if (entries.length === 0) return null;
  const sorted = entries.map(e => e.epochUnixS).sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)]!;
}
