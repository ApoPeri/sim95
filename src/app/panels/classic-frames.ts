import { createIau76Fk5Model, interpolateEop, mjdToIsoDate, parseCelestrakEopCsv, type EopTable } from "../../core/frames/earth-orientation.ts";
import { getEarthOrientationModel, isSimplifiedFrames, setEarthOrientationModel } from "../../core/frames/frames.ts";
import { DEFAULT_NUMERICAL_FORCE_MODEL } from "../../core/propagation/numerical-propagator.ts";
import type { OrbitPropagator } from "../../core/types.ts";
import type { ClassicContext } from "../classic-context.ts";
import { errorText } from "../dom.ts";

/**
 * Frames & Propagator dialog: the frame model, the propagator for every satellite,
 * and the Earth-orientation table lifecycle.
 *
 * Accepting downloads CelesTrak's EOP table (UT1−UTC, polar motion, nutation
 * corrections, TAI−UTC), caches it in Cache Storage for a week, and switches
 * the core to IAU-76/FK5 GCRF/ITRF frames. The frame choice can be remembered;
 * View → Frames & Propagator… reopens the dialog. The propagator choice is part
 * of the mission (TLE satellites always use SGP4). Choosing Simple or Advanced also picks a
 * propagator (J2 or numerical); opening the dialog shows the mission's own, so nothing changes
 * until a choice is made and applied.
 */

export const FRAMES_PREFERENCE_KEY = "sim95.frames";
export const EOP_URL = "https://celestrak.org/SpaceData/EOP-All.csv";
const CACHE_NAME = "sim95-eop-v1";
const FETCHED_HEADER = "x-sim95-fetched";
const MAX_AGE_MS = 7 * 86400000;

type Preference = "advanced" | "simplified" | null;

function readPreference(): Preference {
  try {
    const value = localStorage.getItem(FRAMES_PREFERENCE_KEY);
    return value === "advanced" || value === "simplified" ? value : null;
  } catch { return null; }
}

function writePreference(value: Preference): void {
  try {
    if (value) localStorage.setItem(FRAMES_PREFERENCE_KEY, value);
    else localStorage.removeItem(FRAMES_PREFERENCE_KEY);
  } catch { /* storage unavailable: the prompt simply returns next launch */ }
}

interface LoadedTable { readonly table: EopTable; readonly fetchedMs: number; readonly stale: boolean }

async function openCache(): Promise<Cache | null> {
  try { return "caches" in globalThis ? await caches.open(CACHE_NAME) : null; } catch { return null; }
}

/** Returns a cached table younger than a week, else downloads a fresh one (falling back to a stale cache). */
async function loadEopTable(forceRefresh: boolean, signal: AbortSignal): Promise<LoadedTable> {
  const cache = await openCache();
  const cached = await cache?.match(EOP_URL).catch(() => undefined);
  const cachedAt = Number(cached?.headers.get(FETCHED_HEADER));
  const cachedText = cached ? await cached.text() : null;
  if (cachedText && !forceRefresh && Number.isFinite(cachedAt) && Date.now() - cachedAt < MAX_AGE_MS) {
    return { table: parseCelestrakEopCsv(cachedText, "CelesTrak EOP-All.csv"), fetchedMs: cachedAt, stale: false };
  }
  try {
    const response = await fetch(EOP_URL, { cache: "no-store", signal });
    if (!response.ok) throw new Error(`CelesTrak returned HTTP ${response.status}`);
    const text = await response.text();
    const table = parseCelestrakEopCsv(text, "CelesTrak EOP-All.csv");
    const fetchedMs = Date.now();
    await cache?.put(EOP_URL, new Response(text, { headers: { "content-type": "text/csv", [FETCHED_HEADER]: String(fetchedMs) } })).catch(() => undefined);
    return { table, fetchedMs, stale: false };
  } catch (error) {
    if (cachedText) return { table: parseCelestrakEopCsv(cachedText, "CelesTrak EOP-All.csv"), fetchedMs: cachedAt, stale: true };
    throw error;
  }
}

function describeTable(table: EopTable): string {
  const first = mjdToIsoDate(table.mjd[0]!);
  const last = mjdToIsoDate(table.mjd[table.mjd.length - 1]!);
  const predicted = table.firstPredictedMjd === null ? "" : `, predicted from ${mjdToIsoDate(table.firstPredictedMjd)}`;
  return `EOP ${first} to ${last}${predicted}`;
}

function button(label: string, id: string): HTMLButtonElement {
  const node = document.createElement("button");
  node.className = "btn";
  node.id = id;
  node.textContent = label;
  node.style.minWidth = "96px";
  return node;
}

export function initClassicFrames(context: ClassicContext, onFramesChanged: (message: string) => void): void {
  const overlay = document.createElement("div");
  overlay.id = "frames-modal";
  overlay.setAttribute("role", "dialog");
  overlay.setAttribute("aria-modal", "true");
  overlay.setAttribute("aria-labelledby", "frames-modal-title");
  Object.assign(overlay.style, {
    display: "none", position: "fixed", inset: "0", background: "rgba(0, 0, 0, 0.5)", zIndex: "10000",
    alignItems: "center", justifyContent: "center", padding: "8px",
  });
  overlay.innerHTML = `
    <div class="window" style="position: relative; width: 380px; max-width: 100%">
      <div class="window-titlebar">
        <span id="frames-modal-title">Frames &amp; Propagator</span>
        <div class="window-buttons"><button class="window-btn" id="frames-modal-close" aria-label="Close">&#215;</button></div>
      </div>
      <div class="frames-dialog">
        <fieldset>
          <legend>Accuracy</legend>
          <label class="frames-choice frames-mode" title="Uniform Earth rotation about a fixed pole. No download."><input type="radio" name="frames-model" value="simplified" id="frames-simplified" /><span><b>Simple</b> <span class="cost cost-low">fast</span><small>Fast propagator, simplified dynamics</small></span></label>
          <label class="frames-choice frames-mode" title="GCRF/ITRF via IAU-76/FK5 with UT1, polar motion, nutation corrections and leap seconds. Downloads CelesTrak EOP tables (~2.4 MB, cached a week). TLEs are converted from TEME."><input type="radio" name="frames-model" value="advanced" id="frames-advanced" /><span><b>Advanced</b> <span class="cost cost-mid">2.4 MB download</span><small>Slower propagator, closer to &ldquo;real&rdquo; dynamics</small></span></label>
        </fieldset>
        <details id="frames-details" class="frames-details">
          <summary>Current selection: <span id="frames-summary"></span></summary>
          <div class="frames-details-body">
            <div class="frames-detail-row"><span>Coordinate frames</span><span id="frames-detail-frames"></span></div>
            <label class="frames-detail-label" for="frames-propagator">Propagator (all satellites)</label>
            <select id="frames-propagator" style="width: 100%">
              <option value="twoBody">Two-body Keplerian · fastest</option>
              <option value="j2">J2 secular · fast</option>
              <option value="numerical">Numerical RKF7(8), EGM96 · slow</option>
              <option value="mixed" disabled>Mixed (set per satellite)</option>
            </select>
            <div id="frames-propagator-note" class="frames-note"></div>
          </div>
        </details>
        <div id="frames-modal-warning" class="frames-warning" role="note"></div>
        <div id="frames-modal-status" role="status" class="frames-status"></div>
        <label style="display: flex; align-items: center; gap: 4px; margin-bottom: 8px"><input type="checkbox" id="frames-modal-remember" />Don't ask on launch</label>
        <div id="frames-modal-actions" style="display: flex; justify-content: flex-end; gap: 6px; flex-wrap: wrap"></div>
      </div>
    </div>`;
  document.body.append(overlay);

  const status = overlay.querySelector<HTMLElement>("#frames-modal-status")!;
  const remember = overlay.querySelector<HTMLInputElement>("#frames-modal-remember")!;
  const actions = overlay.querySelector<HTMLElement>("#frames-modal-actions")!;
  const warning = overlay.querySelector<HTMLElement>("#frames-modal-warning")!;
  const propagatorSelect = overlay.querySelector<HTMLSelectElement>("#frames-propagator")!;
  const propagatorNote = overlay.querySelector<HTMLElement>("#frames-propagator-note")!;
  const advancedRadio = overlay.querySelector<HTMLInputElement>("#frames-advanced")!;
  const simplifiedRadio = overlay.querySelector<HTMLInputElement>("#frames-simplified")!;

  // The propagator the mission uses now: one value, "mixed", or null with no orbit-propagated satellites.
  const missionPropagator = (): OrbitPropagator | "mixed" | null => {
    const kinds = new Set(context.getMission().satellites.filter(satellite => !satellite.tle && !satellite.ephemeris && satellite.centralBody !== "moon").map(satellite => satellite.propagator ?? "j2"));
    return kinds.size === 0 ? null : kinds.size === 1 ? [...kinds][0]! : "mixed";
  };
  const syncPropagator = (): void => {
    const current = missionPropagator();
    const satellites = context.getMission().satellites;
    const tleCount = satellites.filter(satellite => satellite.tle).length;
    const lunarCount = satellites.filter(satellite => !satellite.tle && satellite.centralBody === "moon").length;
    propagatorSelect.disabled = current === null;
    propagatorSelect.value = current ?? "j2";
    const free = satellites.length - tleCount - lunarCount;
    const parts = [`${free} satellite${free === 1 ? "" : "s"}`];
    if (tleCount) parts.push(`${tleCount} TLE on SGP4`);
    if (lunarCount) parts.push(`${lunarCount} Moon-centred on numerical`);
    propagatorNote.textContent = parts.join(" · ");
  };
  const summaryText = overlay.querySelector<HTMLElement>("#frames-summary")!;
  const detailFrames = overlay.querySelector<HTMLElement>("#frames-detail-frames")!;
  // The collapsed line and the frames row show what the dialog's controls select now.
  const updateSummary = (): void => {
    const frames = advancedRadio.checked ? "GCRF/ITRF (IAU-76/FK5)" : "Simplified ECI/ECEF";
    const propagator = propagatorSelect.disabled ? "no orbit-propagated satellites" : propagatorSelect.selectedOptions[0]?.textContent?.split(" · ")[0] ?? propagatorSelect.value;
    summaryText.textContent = `${advancedRadio.checked ? "Advanced" : "Simple"} frames · ${propagator}`;
    const table = getEarthOrientationModel().eop;
    detailFrames.textContent = advancedRadio.checked && table ? `${frames}, ${describeTable(table)}` : frames;
  };
  // One short line on what the selected options cost.
  const updateWarning = (): void => {
    updateSummary();
    const notes: string[] = [];
    if (propagatorSelect.value === "numerical") {
      notes.push("Numerical slows playback and analysis, especially with many satellites.");
      const maneuvering = context.getMission().satellites.filter(satellite => !satellite.tle && satellite.maneuvers?.length).length;
      if (maneuvering) notes.push(`It ignores maneuvers (${maneuvering} satellite${maneuvering === 1 ? "" : "s"} have them).`);
    }
    if (advancedRadio.checked && isSimplifiedFrames()) notes.push("GCRF/ITRF adds a small per-frame cost.");
    warning.textContent = notes.length ? `⚠ ${notes.join(" ")}` : "";
    warning.style.display = notes.length ? "block" : "none";
  };
  const applyPropagator = (): boolean => {
    const choice = propagatorSelect.value as OrbitPropagator | "mixed";
    const current = missionPropagator();
    if (choice === "mixed" || current === null || choice === current) return false;
    const mission = context.getMission();
    context.commitMission({
      ...mission,
      // TLE satellites stay on SGP4, ephemeris satellites on their tables, and Moon-centred
      // satellites need the numerical propagator.
      satellites: mission.satellites.map(satellite => satellite.tle || satellite.ephemeris || satellite.centralBody === "moon" ? satellite : {
        ...satellite, propagator: choice,
        ...(choice === "numerical" ? { forceModel: satellite.forceModel ?? DEFAULT_NUMERICAL_FORCE_MODEL } : {}),
      }),
    }, `Propagator set to ${propagatorSelect.selectedOptions[0]?.textContent?.split(" · ")[0] ?? choice} for all Earth-centred, non-TLE satellites.`);
    return true;
  };
  propagatorSelect.addEventListener("change", updateWarning, { signal: context.signal });
  // Simple and Advanced each come with a propagator: J2 for Simple, numerical for Advanced. Picking
  // one sets the drop-down under Current selection, where it can still be changed before Apply.
  const choosePreset = (propagator: OrbitPropagator): void => {
    if (!propagatorSelect.disabled) propagatorSelect.value = propagator;
    updateWarning();
  };
  advancedRadio.addEventListener("change", () => choosePreset("numerical"), { signal: context.signal });
  simplifiedRadio.addEventListener("change", () => choosePreset("j2"), { signal: context.signal });
  const statusBar = document.getElementById("frames-status");
  const baseStatusText = statusBar?.textContent ?? "";
  let busy: AbortController | null = null;
  let loadedAt = 0;
  let stale = false;

  const setStatusBar = (): void => {
    if (!statusBar) return;
    const model = getEarthOrientationModel();
    statusBar.textContent = model.eop ? baseStatusText.replace("simplified ECI/ECEF", "GCRF/ITRF (IAU-76/FK5)") : baseStatusText;
    statusBar.title = model.eop
      ? `IAU-76/FK5 reduction with IAU-1980 nutation, IERS corrections, UT1, polar motion and leap seconds. ${describeTable(model.eop)}; downloaded ${new Date(loadedAt).toISOString().slice(0, 16).replace("T", " ")} UTC${stale ? " (offline: using cached copy)" : ""}.`
      : "Uniform fixed-pole Earth rotation; not GCRF/ITRF. View → Frames & Propagator… to switch.";
  };

  const rememberChoice = (choice: "advanced" | "simplified"): void => writePreference(remember.checked ? choice : null);
  const close = (): void => { overlay.style.display = "none"; };

  const enable = async (forceRefresh: boolean, closeOnSuccess: boolean): Promise<void> => {
    busy?.abort();
    const controller = new AbortController();
    busy = controller;
    render();
    status.textContent = forceRefresh ? "Downloading fresh Earth orientation tables…" : "Loading Earth orientation tables…";
    context.report("Loading Earth orientation tables…");
    try {
      const loaded = await loadEopTable(forceRefresh, controller.signal);
      if (controller.signal.aborted || context.signal.aborted) return;
      loadedAt = loaded.fetchedMs;
      stale = loaded.stale;
      setEarthOrientationModel(createIau76Fk5Model(loaded.table));
      setStatusBar();
      const outside = interpolateEop(loaded.table, context.getTimeUnixS()).status === "outside" ? " Current time is outside the table; nearest values are held." : "";
      const offline = loaded.stale ? " Download failed, so the cached copy is in use." : "";
      onFramesChanged(`Advanced frames on: GCRF/ITRF (IAU-76/FK5), ${describeTable(loaded.table)}.${offline}${outside}`);
      if (closeOnSuccess) close();
      else status.textContent = `On. ${describeTable(loaded.table)}.${offline}${outside}`;
    } catch (error) {
      if (controller.signal.aborted) return;
      status.textContent = `Could not load the tables: ${errorText(error)}. Still using simplified frames.`;
      context.report(`Advanced frames unavailable: ${errorText(error)}`);
      if (closeOnSuccess) open();
    } finally {
      if (busy === controller) busy = null;
      render();
    }
  };

  const disable = (): void => {
    busy?.abort();
    setEarthOrientationModel(null);
    setStatusBar();
    onFramesChanged("Simplified frames on: uniform Earth rotation about a fixed pole.");
  };

  function render(): void {
    actions.replaceChildren();
    const on = !isSimplifiedFrames();
    const apply = button(busy ? "Downloading…" : "Apply", "frames-apply");
    apply.disabled = busy !== null;
    apply.addEventListener("click", () => {
      const wantAdvanced = advancedRadio.checked;
      rememberChoice(wantAdvanced ? "advanced" : "simplified");
      applyPropagator();
      if (wantAdvanced && !on) void enable(false, true);
      else {
        if (!wantAdvanced && on) disable();
        close();
      }
    });
    const cancel = button("Cancel", "frames-dismiss");
    cancel.addEventListener("click", () => { busy?.abort(); if (!on) rememberChoice("simplified"); close(); });
    if (on) {
      const refresh = button("Refresh tables", "frames-refresh");
      refresh.disabled = busy !== null;
      refresh.addEventListener("click", () => { rememberChoice("advanced"); void enable(true, false); });
      actions.append(refresh);
    }
    actions.append(apply, cancel);
    updateWarning();
  }

  function open(): void {
    remember.checked = readPreference() !== null;
    const on = !isSimplifiedFrames() || busy !== null;
    advancedRadio.checked = on;
    simplifiedRadio.checked = !on;
    syncPropagator();
    if (!busy) {
      const model = getEarthOrientationModel();
      status.textContent = model.eop
        ? `On. ${describeTable(model.eop)}${stale ? " (cached copy; last download failed)" : ""}.`
        : "";
    }
    render();
    overlay.style.display = "flex";
    overlay.querySelector<HTMLButtonElement>("#frames-modal-actions button")?.focus();
  }

  overlay.querySelector("#frames-modal-close")!.addEventListener("click", () => {
    if (isSimplifiedFrames() && !busy) rememberChoice("simplified");
    close();
  }, { signal: context.signal });
  overlay.addEventListener("keydown", event => { if (event.key === "Escape") close(); }, { signal: context.signal });
  context.signal.addEventListener("abort", () => { busy?.abort(); overlay.remove(); });
  context.registerAction("frames-settings", open);
  setStatusBar();

  const preference = readPreference();
  if (preference === "advanced") void enable(false, true);
  // An embedded view never asks: it runs on the simplified frames unless this browser chose otherwise.
  else if (preference === null && !document.body.classList.contains("embed")) open();
}
