// Commits orbit-handle edits from the 3D view. A drag sends many edits; they are applied at
// most once per frame (re-flying the orbit is the costly part), and every edit of one
// gesture shares a coalesce key so the whole drag is a single undo step.
//
// A constellation edit adds the dragged change to every member, measured from the members'
// orbits when the gesture began, and keeps a walker block's altitude, inclination and RAAN
// in step so the constellation still describes its satellites.
import { DEG_TO_RAD } from "../core/constants.ts";
import { orbitEditLimits, shiftElements } from "../core/propagation/orbit-edit.ts";
import type { ConstellationWalker, Mission, OrbitalElements, SatelliteAsset } from "../core/types.ts";
import type { WorkbenchContext } from "./context.ts";
import { errorText } from "./dom.ts";
import { planFlights, unplannedFlights } from "./flight-plans.ts";
import type { OrbitEdit } from "./viewer/viewer.ts";

export interface OrbitEditSink { push(edit: OrbitEdit): void }

const deg = (rad: number): string => (rad / DEG_TO_RAD).toFixed(2);
const describe = (o: OrbitalElements): string =>
  `a ${(o.semiMajorAxisM / 1000).toFixed(1)} km, e ${o.eccentricity.toFixed(4)}, i ${deg(o.inclinationRad)}°, Ω ${deg(o.raanRad)}°, ω ${deg(o.argumentOfPeriapsisRad)}°, M ${deg(o.meanAnomalyRad)}°`;
// Elements now fly the satellite: a TLE would override them, so it goes.
const withOrbit = (asset: SatelliteAsset, orbit: OrbitalElements): SatelliteAsset => { const { tle: _tle, ...rest } = asset; return { ...rest, orbit }; };

export function orbitEditSink(context: Pick<WorkbenchContext, "getMission" | "commitMission" | "signal">, report: (message: string) => void): OrbitEditSink {
  let pending: OrbitEdit | null = null;
  let frame = 0;
  // Each constellation gesture works from the members as they were when it began.
  let baseline: { gesture: string; orbits: Map<string, OrbitalElements>; walker: ConstellationWalker | undefined } | null = null;

  let planning = false;
  const flush = (): void => {
    frame = 0;
    // The latest edit waits its turn while a worker plans the low-thrust flight of the one before.
    if (planning) return;
    const edit = pending;
    pending = null;
    if (edit) apply(edit);
  };
  /** Commits an edit once the low-thrust flights it changes are planned. */
  const commit = (edit: OrbitEdit, next: Mission, message: string, waited: boolean): void => {
    const flights = waited ? null : unplannedFlights(next);
    if (!flights?.size) { context.commitMission(next, message, { coalesce: edit.gesture }); return; }
    planning = true;
    void planFlights(flights).then(() => {
      planning = false;
      if (context.signal.aborted) return;
      apply(edit, true);
      flush();
    });
  };
  const apply = (edit: OrbitEdit, waited = false): void => {
    const mission = context.getMission();
    try {
      if (edit.group) {
        const { groupId, change } = edit.group;
        const group = mission.groups.find(item => item.id === groupId);
        if (!group) return;
        if (baseline?.gesture !== edit.gesture) {
          baseline = { gesture: edit.gesture, orbits: new Map(mission.satellites.filter(item => item.groupId === groupId && !item.ephemeris).map(item => [item.id, item.orbit])), walker: group.walker };
        }
        const start = baseline;
        const satellites = mission.satellites.map(item => {
          const orbit = start.orbits.get(item.id);
          return orbit ? withOrbit(item, shiftElements(orbit, change, orbitEditLimits(item.centralBody))) : item;
        });
        const walker = start.walker && {
          ...start.walker,
          altitudeM: Math.max(100_000, start.walker.altitudeM + change.semiMajorAxisM),
          inclinationRad: Math.min(Math.PI, Math.max(0, start.walker.inclinationRad + change.inclinationRad)),
          raanRad: (((start.walker.raanRad ?? 0) + change.raanRad) % (2 * Math.PI) + 2 * Math.PI) % (2 * Math.PI),
        };
        const groups = walker ? mission.groups.map(item => item.id === groupId ? { ...item, walker } : item) : mission.groups;
        const reference = satellites.find(item => item.id === edit.satelliteId);
        commit(edit, { ...mission, groups, satellites },
          `${group.name}: ${start.orbits.size} orbits moved together${reference ? ` (${reference.name}: ${describe(reference.orbit)})` : ""}`, waited);
        return;
      }
      const asset = mission.satellites.find(item => item.id === edit.satelliteId);
      if (!asset || asset.ephemeris) return;
      commit(edit, { ...mission, satellites: mission.satellites.map(item => item.id === asset.id ? withOrbit(item, edit.orbit) : item) },
        `${asset.name} orbit: ${describe(edit.orbit)}${asset.tle ? " (TLE replaced by these elements)" : ""}`, waited);
    } catch (error) { report(errorText(error)); }
  };
  return {
    push(edit) {
      pending = edit;
      if (edit.done) { if (frame) cancelAnimationFrame(frame); flush(); return; }
      frame ||= requestAnimationFrame(flush);
    },
  };
}
