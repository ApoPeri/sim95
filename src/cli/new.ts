// sim95 new <file.json> [--from blank|rocket|comms|imaging|lunar]
//
// Starts a scenario: a small valid one to grow from, or a copy of one of the worked examples.
// Its "$schema" points at the installed schema, so editors complete and document every field.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import { DEG_TO_RAD } from "../core/constants.ts";
import { serializeMission } from "../core/scenario/mission.ts";
import type { Mission } from "../core/types.ts";
import { examplesDir, schemaPath } from "./paths.ts";

export const EXAMPLES: Record<string, string> = {
  rocket: "sounding-rocket-tracking.json",
  comms: "multi-source-comms.json",
  imaging: "leo-imaging-passes.json",
  lunar: "lunar-eclipse-relay.json",
};

/** A small scenario that already works: one satellite, one ground station, one question. */
export function starterScenario(epochUnixS: number): Mission {
  const deg = DEG_TO_RAD;
  return {
    version: 1,
    name: "New scenario",
    epochUnixS,
    study: { summary: "Describe what this scenario studies and why.", durationS: 86_400 },
    groups: [],
    satellites: [{
      id: "sat-1", name: "Satellite 1", color: "#4ec9ff", groupId: null, sensors: [], propagator: "j2",
      orbit: { semiMajorAxisM: 6_378_137 + 550_000, eccentricity: 0.0005, inclinationRad: 53 * deg, raanRad: 0, argumentOfPeriapsisRad: 0, meanAnomalyRad: 0, epochUnixS },
    }],
    stations: [{ id: "station-1", name: "Ground station", position: { latitudeRad: 38.9 * deg, longitudeRad: -77.0 * deg, heightM: 0, minimumElevationRad: 10 * deg } }],
    movers: [],
    analyses: [{
      id: "in-view", kind: "metric", name: "Satellite in view of the station",
      quantities: { el: { of: "elevation", from: "station-1", to: "sat-1" } },
      expression: "deg(el)", unit: "deg", condition: "el > rad(10)",
    }],
  } as Mission;
}

export function newCommand(args: readonly string[]): number {
  const option = (name: string): string | undefined => { const index = args.indexOf(name); return index >= 0 ? args[index + 1] : undefined; };
  const file = args.find((arg, index) => !arg.startsWith("--") && !args[index - 1]?.startsWith("--"));
  const from = option("--from") ?? "blank";
  if (!file || (from !== "blank" && !EXAMPLES[from])) {
    console.error(`Usage: sim95 new <file.json> [--from blank|${Object.keys(EXAMPLES).join("|")}]`);
    return 2;
  }
  const path = resolve(file);
  if (existsSync(path) && !args.includes("--force")) {
    console.error(`${file} already exists; pass --force to overwrite it.`);
    return 1;
  }
  const schemaRef = relative(dirname(path), schemaPath).split("\\").join("/");
  let text: string;
  if (from === "blank") {
    const epoch = Math.ceil(Date.now() / 3_600_000) * 3600;
    text = serializeMission({ $schema: schemaRef, ...starterScenario(epoch) } as Mission);
  } else {
    const example = JSON.parse(readFileSync(`${examplesDir}${EXAMPLES[from]}`, "utf8")) as Record<string, unknown>;
    text = JSON.stringify({ ...example, $schema: schemaRef }, null, 2);
  }
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${text}\n`);
  console.log(`Wrote ${file}${from === "blank" ? "" : ` (from the ${from} example)`}.`);
  console.log(`Check it:   npx sim95 validate ${file}`);
  console.log(`See it:     npx sim95 serve ${relative(process.cwd(), dirname(path)) || "."}`);
  return 0;
}
