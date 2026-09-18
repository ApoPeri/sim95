import type { ContactOptions, ContactWindow } from "../core/contacts.ts";
import type { AnalysisProgress, CoverageOptions, CoverageResult } from "../core/coverage.ts";
import type { ContactTargetRef, SensorContactOptions, SensorContactsResult } from "../core/sensor-contacts.ts";
import type { Mission } from "../core/types.ts";

export type CoverageEngine = "wasm" | "typescript";

export type AnalysisKind = "coverage" | "contacts" | "sensorContacts";

export interface ContactsResult {
  readonly options: ContactOptions;
  readonly satelliteId: string;
  readonly stationId: string;
  readonly windows: readonly ContactWindow[];
}

export type AnalysisRequest =
  | { readonly jobId: number; readonly kind: "coverage"; readonly mission: Mission; readonly options: CoverageOptions }
  | { readonly jobId: number; readonly kind: "contacts"; readonly mission: Mission; readonly options: ContactOptions; readonly satelliteId: string; readonly stationId: string }
  | { readonly jobId: number; readonly kind: "sensorContacts"; readonly mission: Mission; readonly options: SensorContactOptions; readonly observerIds: readonly string[]; readonly targets: readonly ContactTargetRef[] };

export type AnalysisResponse =
  | { readonly type: "progress"; readonly jobId: number; readonly kind: AnalysisKind; readonly progress: AnalysisProgress }
  | { readonly type: "result"; readonly jobId: number; readonly kind: "coverage"; readonly result: CoverageResult; readonly engine: CoverageEngine }
  | { readonly type: "result"; readonly jobId: number; readonly kind: "contacts"; readonly result: ContactsResult }
  | { readonly type: "result"; readonly jobId: number; readonly kind: "sensorContacts"; readonly result: SensorContactsResult }
  | { readonly type: "error"; readonly jobId: number; readonly kind: AnalysisKind; readonly message: string };
