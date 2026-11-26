import { DEG_TO_RAD } from "../../core/constants.ts";
import { parseTleText, propagateSgp4, tleToOrbitalElements } from "../../core/propagation/sgp4.ts";
import type { ConstellationGroup, Mission, SatelliteAsset, Sensor, SensorGeometry, SensorPointing } from "../../core/types.ts";
import type { ClassicContext } from "../classic-context.ts";
import { element, errorText, input, readNumber, select } from "../dom.ts";

function id(prefix: string): string { return `${prefix}-${crypto.randomUUID()}`; }

function readTleSensor(): Sensor | null {
  const shape = select("tle-sensor-shape").value;
  if (shape === "none") return null;
  const pointing: SensorPointing = { mode: select("tle-sensor-pointing").value as "nadir" | "zenith" | "velocity" };
  const fov = readNumber("tle-sensor-fov") * DEG_TO_RAD;
  let geometry: SensorGeometry;
  if (shape === "rect") geometry = { shape: "rectangular", alongTrackHalfAngleRad: fov, crossTrackHalfAngleRad: readNumber("tle-sensor-cross") * DEG_TO_RAD };
  else if (shape === "axeBlade") geometry = { shape: "axeBlade", halfAngleRad: fov, bladeAngleRad: readNumber("tle-sensor-blade") * DEG_TO_RAD, cutoutHalfAngleRad: readNumber("tle-sensor-cutout") * DEG_TO_RAD };
  else geometry = { shape: "cone", halfAngleRad: fov };
  return {
    id: id("sensor"), name: "Sensor", geometry, pointing,
    constraints: { minimumRangeM: 0, maximumRangeM: 0, minimumElevationRad: readNumber("tle-sensor-min-elev") * DEG_TO_RAD, innerCutoutHalfAngleRad: 0 },
  };
}

function syncTleSensorFields(): void {
  const shape = select("tle-sensor-shape").value;
  element("tle-sensor-cross-group").style.display = shape === "rect" ? "" : "none";
  element("tle-sensor-blade-group").style.display = shape === "axeBlade" ? "" : "none";
  element("tle-sensor-fov-label").textContent = shape === "rect" ? "Along (°):" : "FOV half (°):";
}

export function initClassicTle(context: ClassicContext): void {
  if (context.signal.aborted) return;
  const events = { signal: context.signal };
  const attempt = (action: () => void): void => { try { action(); } catch (error) { context.report(errorText(error)); } };
  const on = (name: string, event: string, action: (event: Event) => void): void => element(name).addEventListener(event, e => attempt(() => action(e)), events);

  const showMode = (mode: "file" | "paste"): void => {
    element("tle-import-file-area").style.display = mode === "file" ? "" : "none";
    element("tle-import-paste-area").style.display = mode === "paste" ? "flex" : "none";
  };

  const importText = (text: string): void => {
    const sensorTemplate = readTleSensor();
    const group: ConstellationGroup = { id: id("group"), name: "TLE Import", color: "#ffaa00" };
    const satellites: SatelliteAsset[] = [];
    for (const { name, tle } of parseTleText(text)) {
      try {
        const orbit = tleToOrbitalElements(tle);
        propagateSgp4(tle, context.getTimeUnixS()); // reject decayed/invalid TLEs up front
        satellites.push({
          id: id("sat"), name, groupId: group.id, color: group.color, orbit, tle,
          sensors: sensorTemplate ? [{ ...sensorTemplate, id: id("sensor") }] : [],
        });
      } catch { /* skip TLEs that fail to initialize or have already decayed */ }
    }
    if (satellites.length === 0) throw new RangeError("No valid TLE data found.");
    const mission: Mission = context.getMission();
    context.commitMission({ ...mission, groups: [...mission.groups, group], satellites: [...mission.satellites, ...satellites] }, `Imported ${satellites.length} satellites from TLE`);
    element("tle-import-modal").style.display = "none";
  };

  const importFile = async (file: File): Promise<void> => { importText(await file.text()); };

  on("tle-import-file-btn", "click", () => showMode("file"));
  on("tle-import-paste-btn", "click", () => showMode("paste"));
  on("tle-import-file-input", "change", () => { const file = input("tle-import-file-input").files?.[0]; if (file) void importFile(file); });
  on("tle-import-paste-clear", "click", () => { input("tle-import-textarea").value = ""; });
  on("tle-import-paste-import", "click", () => importText(input("tle-import-textarea").value));
  on("tle-sensor-shape", "change", syncTleSensorFields);

  const dropZone = element("tle-import-file-area").firstElementChild as HTMLElement;
  dropZone.addEventListener("click", () => input("tle-import-file-input").click(), events);
  dropZone.addEventListener("dragover", e => { e.preventDefault(); }, events);
  dropZone.addEventListener("drop", e => {
    e.preventDefault();
    const file = e.dataTransfer?.files?.[0];
    if (file) attempt(() => void importFile(file));
  }, events);

  syncTleSensorFields();
}
