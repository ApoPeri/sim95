// The one mission the LinkedIn reel follows: the canal-watch study (examples/canal-watch-*.json)
// as a single photoreal scenario with a compact trade (pattern x crosslinks), plus the radar trio
// from examples/synthetic-imagery.json. Only the recording browser sees it.
import { readFileSync } from "node:fs";

const example = (name: string) => JSON.parse(readFileSync(new URL(`../../examples/${name}.json`, import.meta.url), "utf8"));

export interface ReelOptions { radar?: boolean; walker?: Record<string, unknown>; links?: boolean; trade?: boolean; empty?: boolean; radarOrbit?: { raanRad: number; meanAnomalyRad: number }; view?: Record<string, unknown> }

export function canalWatch(options: ReelOptions = {}): Record<string, any> {
  const patterns = example("canal-watch-2-phasing"), links = example("canal-watch-4-crosslinks"), radar = example("synthetic-imagery");
  const group = structuredClone(links.groups[0]);
  group.network.linksEnabled = options.links ?? true;
  Object.assign(group.walker, options.walker);
  Object.assign(group.network, { linkColor: "#38ffb4", downlinkColor: "#ffb02e" }); // the study's inks suit its paper map; these suit the photoreal globe
  if (options.empty) delete group.walker;
  const w = "groups[imagers].walker", net = "groups[imagers].network";
  // The study's own downlink-only settings: ground passes still work, only the crosslinks go.
  const downlinkOnly = links.cases.find((c: { id: string }) => c.id === "downlink-only").set[net];
  const dubai = { ...patterns.stations[0], id: "dubai", name: "Dubai", role: "Monitoring target", notes: "", position: { ...patterns.stations[0].position, latitudeRad: 25.1972 * Math.PI / 180, longitudeRad: 55.2744 * Math.PI / 180, heightM: 0 } };
  return {
    ...patterns, name: "Canal watch", groups: [group],
    satellites: options.radar ? radar.satellites.filter((s: { id: string }) => s.id.startsWith("sar")).map((s: any) => ({ ...s, orbit: { ...s.orbit, raanRad: s.orbit.raanRad + (options.radarOrbit?.raanRad ?? 0), meanAnomalyRad: s.orbit.meanAnomalyRad + (options.radarOrbit?.meanAnomalyRad ?? 0), epochUnixS: patterns.epochUnixS } })) : [],
    stations: [...patterns.stations, dubai, ...links.stations],
    study: { ...patterns.study, durationS: 86400 },
    cases: !options.trade ? [] : [
      { id: "a", name: "5 planes", set: { [`${w}.planes`]: 5, [`${w}.phasing`]: 1, [net]: downlinkOnly } },
      { id: "b", name: "10 planes", set: { [`${w}.planes`]: 10, [`${w}.phasing`]: 0, [net]: downlinkOnly } },
      { id: "c", name: "+ crosslinks", set: { [`${w}.planes`]: 10, [`${w}.phasing`]: 0 } },
      { id: "d", name: "40 sats", set: { [`${w}.total`]: 40, [`${w}.planes`]: 10, [`${w}.phasing`]: 0 } },
    ],
    activeCase: undefined,
    analyses: !options.trade ? [] : [
      { id: "revisit", kind: "sensorContacts", name: "Looks at each chokepoint", observerIds: ["imagers"], targetIds: ["suez", "panama", "malacca"].map(k => patterns.stations.find((s: any) => s.id.includes(k) || s.name.toLowerCase().includes(k)).id), stepS: 30 },
      { id: "network", kind: "network", name: "Satellite to ground, through the mesh", fromId: "imagers-sat-1", toId: links.stations[0].id, stepS: 60 },
    ],
    view: { timeRate: 60, playing: true, display: { sensors: true, trails: true, names: false, isl: true, downlinks: true }, ...options.view },
  };
}
