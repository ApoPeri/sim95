import type { PassOverlay } from "./viewer.ts";
import type { WorkbenchContext } from "./context.ts";

export interface ClassicContext extends WorkbenchContext {
  report(message: string): void;
  showResults(title: string, body: string): void;
  registerAction(name: string, action: () => void): void;
  runAction(name: string): void;
  showTab(tab: string): void;
  focusAsset(kind: "satellite" | "station" | "mover" | "constellation", id: string): void;
  setSimulationTime(timeUnixS: number): void;
  setTargetPasses(overlay: PassOverlay | null): void;
  getRfFootprintStats(): { minEirpDbm: number; maxEirpDbm: number; samples: number } | null;
  getFieldFootprintStats(kind: "gsd" | "custom"): { minValue: number; maxValue: number; samples: number } | null;
}
