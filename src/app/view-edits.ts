// Commits edits made with the 3D view's handles (sensor aim and field, mover waypoints, the
// coverage region, a constellation's plane spread and phasing). Like orbit edits, a drag's
// edits are applied at most once per frame and share a coalesce key, so a drag is one undo step.
import { validateMover } from "../core/propagation/movers.ts";
import { relayoutOrbit } from "../core/propagation/constellation-layout.ts";
import type { OrbitalElements, SatelliteAsset } from "../core/types.ts";
import type { WorkbenchContext } from "./context.ts";
import { element, errorText, input, select } from "./dom.ts";
import type { ViewEdit } from "./viewer/view-edit.ts";

export interface ViewEditSink { push(edit: ViewEdit): void }

const withOrbit = (asset: SatelliteAsset, orbit: OrbitalElements): SatelliteAsset => { const { tle: _tle, ...rest } = asset; return { ...rest, orbit }; };

export function viewEditSink(context: Pick<WorkbenchContext, "getMission" | "commitMission" | "requestDraw">, report: (message: string) => void): ViewEditSink {
  let pending: ViewEdit | null = null;
  let frame = 0;
  // A constellation gesture works from the members as they were when it began.
  let baseline: { gesture: string; orbits: Map<string, OrbitalElements> } | null = null;

  const apply = (edit: ViewEdit): void => {
    const mission = context.getMission();
    switch (edit.kind) {
      case "sensor": {
        const asset = mission.satellites.find(item => item.id === edit.satelliteId);
        const sensor = asset?.sensors.find(item => item.id === edit.sensorId);
        if (!asset || !sensor) { report("That sensor comes from its constellation's member template; edit it there."); return; }
        const changed = { ...sensor, ...(edit.pointing ? { pointing: edit.pointing } : {}), ...(edit.geometry ? { geometry: edit.geometry } : {}) };
        const what = edit.pointing ? "re-aimed" : "field of view changed";
        context.commitMission({ ...mission, satellites: mission.satellites.map(item => item === asset ? { ...asset, sensors: asset.sensors.map(s => s === sensor ? changed : s) } : item) },
          `${asset.name} ${sensor.name}: ${what}`, { coalesce: edit.gesture });
        return;
      }
      case "mover": {
        const mover = mission.movers?.find(item => item.id === edit.moverId);
        if (!mover) return;
        const changed = { ...mover, waypoints: edit.waypoints };
        validateMover(changed);
        context.commitMission({ ...mission, movers: mission.movers!.map(item => item === mover ? changed : item) },
          edit.message ?? `${mover.name}: waypoints moved`, { coalesce: edit.gesture });
        return;
      }
      case "coverage-region": {
        select("coverage-body").value = edit.body;
        select("coverage-region").value = "custom";
        input("coverage-lat-min").value = String(edit.latMinDeg);
        input("coverage-lat-max").value = String(edit.latMaxDeg);
        input("coverage-lon-min").value = String(edit.lonMinDeg);
        input("coverage-lon-max").value = String(edit.lonMaxDeg);
        element("coverage-custom-bounds").style.display = "block";
        element("coverage-polygon-bounds").style.display = "none";
        // The panel clears an old coverage map on change: only once the drag is over.
        if (edit.done) {
          select("coverage-region").dispatchEvent(new Event("change", { bubbles: true }));
          report(`Coverage region set: latitude ${edit.latMinDeg}° to ${edit.latMaxDeg}°, longitude ${edit.lonMinDeg}° to ${edit.lonMaxDeg}°${edit.body === "moon" ? " on the Moon" : ""}. Run coverage to map it.`);
        }
        context.requestDraw();
        return;
      }
      case "coverage-polygon": {
        select("coverage-body").value = edit.body;
        select("coverage-region").value = "polygon";
        (element("coverage-polygon") as HTMLTextAreaElement).value = edit.vertices.map(([lat, lon]) => `${lat}, ${lon}`).join("\n");
        element("coverage-custom-bounds").style.display = "none";
        element("coverage-polygon-bounds").style.display = "block";
        if (edit.done) {
          select("coverage-region").dispatchEvent(new Event("change", { bubbles: true }));
          report(`Coverage polygon set: ${edit.vertices.length} points${edit.body === "moon" ? " on the Moon" : ""}`);
        }
        context.requestDraw();
        return;
      }
      case "constellation-layout": {
        const group = mission.groups.find(item => item.id === edit.groupId);
        if (!group) return;
        if (baseline?.gesture !== edit.gesture) {
          baseline = { gesture: edit.gesture, orbits: new Map(mission.satellites.filter(item => edit.planeOf[item.id] !== undefined && !item.ephemeris).map(item => [item.id, item.orbit])) };
        }
        const start = baseline;
        const satellites = mission.satellites.map(item => {
          const orbit = start.orbits.get(item.id);
          return orbit ? withOrbit(item, relayoutOrbit(orbit, edit.planeOf[item.id]!, edit.raanStepRad, edit.phaseStepRad)) : item;
        });
        // A walker block keeps describing the members where the edit still fits its pattern.
        const walker = group.walker && {
          ...group.walker,
          ...(edit.phasing !== null ? { phasing: edit.phasing } : {}),
          ...(edit.pattern !== null ? { pattern: edit.pattern } : {}),
        };
        const groups = walker ? mission.groups.map(item => item === group ? { ...group, walker } : item) : mission.groups;
        context.commitMission({ ...mission, groups, satellites }, edit.summary, { coalesce: edit.gesture });
        return;
      }
    }
  };

  const flush = (): void => {
    frame = 0;
    const edit = pending;
    pending = null;
    if (!edit) return;
    try { apply(edit); } catch (error) { report(errorText(error)); }
  };

  return {
    push(edit) {
      // A different kind of edit doesn't wait behind one still pending.
      if (pending && (pending.kind !== edit.kind || ("gesture" in pending && "gesture" in edit && pending.gesture !== edit.gesture))) flush();
      pending = edit;
      if (edit.done) { if (frame) cancelAnimationFrame(frame); flush(); return; }
      frame ||= requestAnimationFrame(flush);
    },
  };
}
