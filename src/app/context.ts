import type { CoverageResult } from "../core/access/coverage.ts";
import type { NetworkEdge } from "../core/network/network.ts";
import type { Mission, MissionSnapshot } from "../core/types.ts";

export type Workspace = "design" | "coverage" | "network" | "engineering";
export type WorkbenchEvent = "mission" | "selection" | "time";
export type CoverageMetric = "coverageFraction" | "maxGapS" | "meanTimeToAccessS" | "ageOfDataS" | "accessCount";
export interface CoverageScaleStop { readonly thresholdS: number; readonly color: string; }

export interface Selection {
  readonly satelliteId: string | null;
  readonly stationId: string | null;
  readonly sensorId: string | null;
  readonly moverId: string | null;
  readonly kind: "satellite" | "station" | "mover";
}

export interface WorkbenchContext {
  readonly signal: AbortSignal;
  getMission(): Mission;
  getSnapshot(): MissionSnapshot;
  getTimeUnixS(): number;
  getSelection(): Selection;
  /** `coalesce`: commits sharing this key in a row (one drag gesture) make a single undo step. */
  commitMission(mission: Mission, message: string, options?: { resetTime?: boolean; coalesce?: string }): void;
  selectAsset(kind: "satellite" | "station" | "mover", id: string): void;
  selectSensor(id: string | null): void;
  subscribe(listener: (event: WorkbenchEvent) => void): () => void;
  requestDraw(): void;
  setCoverage(result: CoverageResult | null, metric: CoverageMetric, scale?: readonly CoverageScaleStop[]): void;
  /** Turns the live fold-of-coverage overlay on or off, on the Earth or the Moon. */
  setFoldEnabled(enabled: boolean, body?: "earth" | "moon"): number;
  // chain: node IDs of the active routed chain (source first), drawn highlighted; null hides it.
  setNetworkEdges(edges: readonly NetworkEdge[], timeUnixS: number | null, chain?: readonly string[] | null): void;
}
