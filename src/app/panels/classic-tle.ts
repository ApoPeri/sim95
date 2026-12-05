import { DEG_TO_RAD } from "../../core/constants.ts";
import { propagateSgp4 } from "../../core/propagation/sgp4.ts";
import type { ConstellationGroup, Mission, SatelliteAsset, Sensor, SensorGeometry, SensorPointing } from "../../core/types.ts";
import type { ClassicContext } from "../classic-context.ts";
import { element, errorText, input, readNumber, select } from "../dom.ts";
import {
  buildConstellationIndex,
  celestrakGroupUrl,
  filterTleEntries,
  localActiveUrl,
  medianEpochUnixS,
  parseTleCatalog,
  sampleTleEntries,
  sortTleEntries,
  type ConstellationCategory,
  type OrbitRegime,
  type TleCatalogEntry,
  type TleCatalogManifest,
  type TleConstellationGroup,
  type TleFilter,
  type TleSampleMode,
  type TleSortDir,
  type TleSortKey,
} from "../tle-catalog.ts";
import { SENSOR_DISPLAY_LIMIT } from "../viewer/render-limits.ts";

const CATEGORY_ORDER: readonly ConstellationCategory[] = [
  "All & Special",
  "Stations & Science",
  "Communications",
  "Navigation",
  "Earth Observation",
  "Defense & Govt",
  "More Constellations",
];

const RENDER_ROW_CAP = 300;
const LIVE_CACHE_TTL_MS = 2 * 60 * 60 * 1000;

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
  const summary = document.getElementById("tle-sensor-summary");
  if (!summary) return;
  if (shape === "none") {
    summary.textContent = "Default Sensor: None";
    return;
  }
  const pointing = select("tle-sensor-pointing").value;
  const fov = input("tle-sensor-fov").value || "60";
  const minElev = input("tle-sensor-min-elev").value || "5";
  const label = shape === "rect"
    ? `Rectangular ${fov}°×${input("tle-sensor-cross").value || "1.5"}°`
    : shape === "axeBlade"
      ? `Axe Blade ${fov}°`
      : `Cone ${fov}°`;
  summary.textContent = `Default Sensor: ${label} · ${pointing[0]!.toUpperCase()}${pointing.slice(1)} · ${minElev}° min elev`;
}

function optionalNumber(idName: string): number | null {
  const raw = input(idName).value.trim();
  if (!raw) return null;
  const value = Number(raw);
  return Number.isFinite(value) ? value : null;
}

export type TleImportMode = "catalog" | "file" | "paste";

export interface TleImporterController {
  open(mode?: TleImportMode, presetId?: string): void;
}

export function initClassicTle(context: ClassicContext, openModal: (id: string) => void): TleImporterController {
  if (context.signal.aborted) return { open: () => {} };
  const events = { signal: context.signal };
  const attempt = (action: () => void): void => { try { action(); } catch (error) { context.report(errorText(error)); } };
  const on = (name: string, event: string, action: (event: Event) => void): void => element(name).addEventListener(event, e => attempt(() => action(e)), events);

  let masterEntries: TleCatalogEntry[] = [];
  let masterOrigin = "";
  let masterSource: "local" | "live" | null = null;
  let liveFetchedAtMs = 0;
  let constellationGroups: TleConstellationGroup[] = [];
  let manifestLoaded = false;

  let mode: TleImportMode = "catalog";
  let activeConstellationId: string | null = null;
  let allEntries: TleCatalogEntry[] = [];
  let visibleEntries: TleCatalogEntry[] = [];
  let selectedKeys = new Set<string>();
  let sortKey: TleSortKey = "name";
  let sortDir: TleSortDir = "asc";
  let showAllRows = false;
  let loadGeneration = 0;

  const setLoadStatus = (message: string, isError = false): void => {
    const node = element("tle-load-status");
    node.textContent = message;
    node.classList.toggle("error", isError);
  };

  const setMode = (next: TleImportMode): void => {
    mode = next;
    element("tle-import-catalog-area").style.display = next === "catalog" ? "flex" : "none";
    element("tle-import-file-area").style.display = next === "file" ? "flex" : "none";
    element("tle-import-paste-area").style.display = next === "paste" ? "flex" : "none";
    element("tle-source-controls").style.display = next === "catalog" ? "flex" : "none";
    for (const [btnId, tabMode] of [
      ["tle-import-catalog-btn", "catalog"],
      ["tle-import-file-btn", "file"],
      ["tle-import-paste-btn", "paste"],
    ] as const) {
      const btn = element(btnId);
      const active = next === tabMode;
      btn.classList.toggle("active", active);
      btn.setAttribute("aria-selected", String(active));
    }
    updateImportButton();
  };

  const readFilter = (): TleFilter => ({
    query: input("tle-filter-query").value,
    launchYearMin: optionalNumber("tle-filter-year-min"),
    launchYearMax: optionalNumber("tle-filter-year-max"),
    epochFrom: input("tle-filter-epoch-from").value || null,
    epochTo: input("tle-filter-epoch-to").value || null,
    regime: select("tle-filter-regime").value as "all" | OrbitRegime,
    altitudeMinKm: optionalNumber("tle-filter-alt-min"),
    altitudeMaxKm: optionalNumber("tle-filter-alt-max"),
    inclinationMinDeg: optionalNumber("tle-filter-inc-min"),
    inclinationMaxDeg: optionalNumber("tle-filter-inc-max"),
  });

  const readLimit = (): number | null => {
    const raw = select("tle-filter-limit").value;
    if (raw === "all") return null;
    const value = Number(raw);
    return Number.isFinite(value) && value > 0 ? value : null;
  };

  const readSampleMode = (): TleSampleMode =>
    select("tle-filter-sample-mode").value === "first" ? "first" : "even";

  const selectedVisibleEntries = (): TleCatalogEntry[] =>
    visibleEntries.filter(entry => selectedKeys.has(entry.key));

  const updateImportButton = (): void => {
    const confirmBtn = element("tle-import-confirm") as HTMLButtonElement;
    const hint = element("tle-footer-hint");
    const chosen = selectedVisibleEntries();
    if (mode === "catalog") {
      confirmBtn.disabled = chosen.length === 0;
      confirmBtn.textContent = chosen.length > 0 ? `Create Collection (${chosen.length})` : "Create Collection";
      if (chosen.length > SENSOR_DISPLAY_LIMIT) {
        hint.textContent = `Large collection (${chosen.length.toLocaleString()} sats): enable Layers → Sensors to draw wireframes above ${SENSOR_DISPLAY_LIMIT}.`;
      } else if (chosen.length > 0) {
        const med = medianEpochUnixS(chosen);
        hint.textContent = med !== null ? `Median TLE epoch: ${new Date(med * 1000).toISOString().slice(0, 16).replace("T", " ")} UTC` : "";
      } else {
        hint.textContent = allEntries.length > 0 ? "Select one or more satellites to create a collection." : "Choose a constellation on the left to browse satellites.";
      }
    } else if (mode === "paste") {
      const hasText = input("tle-import-textarea").value.trim().length > 0;
      confirmBtn.disabled = !hasText;
      confirmBtn.textContent = "Import Pasted TLEs";
      hint.textContent = "Tip: click 'Load into Filter Table' to search, filter, and pick individual satellites.";
    } else {
      confirmBtn.disabled = true;
      confirmBtn.textContent = "Create Collection";
      hint.textContent = "Drop or browse a .tle/.txt file to load it into the filterable table.";
    }
  };

  const updateSortHeaders = (): void => {
    for (const th of document.querySelectorAll<HTMLElement>(".tle-table thead th[data-sort]")) {
      const base = th.dataset.baseLabel ?? th.textContent!.trim();
      th.dataset.baseLabel = base;
      th.textContent = th.dataset.sort === sortKey ? `${base} ${sortDir === "asc" ? "▲" : "▼"}` : base;
    }
  };

  const updateSelectionSummary = (matchedCount: number): void => {
    const selectedCount = selectedVisibleEntries().length;
    const summary = element("tle-selection-summary");
    if (allEntries.length === 0) {
      summary.textContent = "No satellites loaded";
    } else if (visibleEntries.length < matchedCount) {
      summary.textContent = `${selectedCount.toLocaleString()} selected · ${visibleEntries.length.toLocaleString()} sampled from ${matchedCount.toLocaleString()} matches (${allEntries.length.toLocaleString()} total)`;
    } else if (matchedCount < allEntries.length) {
      summary.textContent = `${selectedCount.toLocaleString()} / ${matchedCount.toLocaleString()} matching selected (${allEntries.length.toLocaleString()} total)`;
    } else {
      summary.textContent = `${selectedCount.toLocaleString()} / ${allEntries.length.toLocaleString()} selected`;
    }

    const master = input("tle-table-master-check");
    master.checked = visibleEntries.length > 0 && selectedCount === visibleEntries.length;
    master.indeterminate = selectedCount > 0 && selectedCount < visibleEntries.length;
  };

  const renderTable = (): void => {
    const filtered = filterTleEntries(allEntries, readFilter());
    const sorted = sortTleEntries(filtered, sortKey, sortDir);
    visibleEntries = sampleTleEntries(sorted, readLimit(), readSampleMode());
    updateSortHeaders();
    updateSelectionSummary(filtered.length);
    updateImportButton();

    const tbody = element("tle-table-body");
    const notice = element("tle-table-notice");
    tbody.replaceChildren();

    if (visibleEntries.length === 0) {
      const row = document.createElement("tr");
      const cell = document.createElement("td");
      cell.colSpan = 9;
      cell.style.textAlign = "center";
      cell.style.color = "#666";
      cell.style.padding = "16px";
      cell.textContent = allEntries.length === 0 ? "Loading satellite catalog..." : "No satellites match the current filters.";
      row.append(cell);
      tbody.append(row);
      notice.hidden = true;
      return;
    }

    const renderCount = showAllRows ? visibleEntries.length : Math.min(visibleEntries.length, RENDER_ROW_CAP);
    const fragment = document.createDocumentFragment();
    for (let i = 0; i < renderCount; i++) {
      const entry = visibleEntries[i]!;
      const checked = selectedKeys.has(entry.key);
      const tr = document.createElement("tr");
      tr.dataset.key = entry.key;
      if (checked) tr.classList.add("selected");

      const tdCheck = document.createElement("td");
      tdCheck.className = "tle-col-check";
      const box = document.createElement("input");
      box.type = "checkbox";
      box.checked = checked;
      box.tabIndex = -1;
      tdCheck.append(box);

      const tdName = document.createElement("td");
      tdName.textContent = entry.name;
      tdName.title = entry.intlDesignator ? `${entry.name} (${entry.intlDesignator})` : entry.name;

      const tdNorad = document.createElement("td");
      tdNorad.className = "tle-num";
      tdNorad.textContent = entry.noradId || "—";

      const tdLaunch = document.createElement("td");
      tdLaunch.className = "tle-num";
      tdLaunch.textContent = entry.launchYear !== null ? String(entry.launchYear) : "—";
      if (entry.intlDesignator) tdLaunch.title = `Intl. Designator: ${entry.intlDesignator}`;

      const tdEpoch = document.createElement("td");
      tdEpoch.className = "tle-num";
      tdEpoch.textContent = entry.epochDate;

      const tdAlt = document.createElement("td");
      tdAlt.className = "tle-num";
      tdAlt.textContent = Math.round(entry.altitudeKm).toLocaleString();
      tdAlt.title = `Perigee ${Math.round(entry.perigeeKm)} km · Apogee ${Math.round(entry.apogeeKm)} km`;

      const tdInc = document.createElement("td");
      tdInc.className = "tle-num";
      tdInc.textContent = entry.inclinationDeg.toFixed(1);

      const tdPeriod = document.createElement("td");
      tdPeriod.className = "tle-num";
      tdPeriod.textContent = entry.periodMin >= 600 ? `${(entry.periodMin / 60).toFixed(1)}h` : `${entry.periodMin.toFixed(0)}m`;

      const tdRegime = document.createElement("td");
      const pill = document.createElement("span");
      pill.className = "tle-regime-pill";
      pill.textContent = entry.regime;
      tdRegime.append(pill);

      tr.append(tdCheck, tdName, tdNorad, tdLaunch, tdEpoch, tdAlt, tdInc, tdPeriod, tdRegime);
      fragment.append(tr);
    }
    tbody.append(fragment);

    if (visibleEntries.length > renderCount) {
      notice.hidden = false;
      notice.replaceChildren();
      const textSpan = document.createElement("span");
      textSpan.textContent = `Showing first ${renderCount.toLocaleString()} of ${visibleEntries.length.toLocaleString()} rows (Select All & Create Collection apply to all ${visibleEntries.length.toLocaleString()}).`;
      const showBtn = document.createElement("button");
      showBtn.type = "button";
      showBtn.className = "btn tle-btn-sm";
      showBtn.textContent = `Show all ${visibleEntries.length.toLocaleString()}`;
      showBtn.addEventListener("click", () => { showAllRows = true; renderTable(); }, { once: true });
      notice.append(textSpan, showBtn);
    } else {
      notice.hidden = true;
    }
  };

  const renderConstellationList = (): void => {
    const query = input("tle-constellation-search").value.trim().toLowerCase();
    const list = element("tle-constellation-list");
    list.replaceChildren();
    const fragment = document.createDocumentFragment();
    for (const category of CATEGORY_ORDER) {
      const items = constellationGroups.filter(item =>
        item.category === category &&
        (!query || `${item.name} ${item.description} ${item.id}`.toLowerCase().includes(query)),
      );
      if (items.length === 0) continue;
      const heading = document.createElement("div");
      heading.className = "tle-cat-heading";
      heading.textContent = `${category} (${items.length})`;
      fragment.append(heading);
      for (const item of items) {
        const row = document.createElement("div");
        row.className = "tle-const-item";
        if (item.id === activeConstellationId) row.classList.add("selected");
        row.dataset.constellationId = item.id;
        row.setAttribute("role", "option");
        row.setAttribute("aria-selected", String(item.id === activeConstellationId));
        row.title = item.description;

        const dot = document.createElement("span");
        dot.className = "tle-const-dot";
        dot.style.background = item.color;

        const nameSpan = document.createElement("span");
        nameSpan.className = "tle-const-name";
        nameSpan.textContent = item.name;

        const countSpan = document.createElement("span");
        countSpan.className = "tle-const-count";
        countSpan.textContent = item.entries.length.toLocaleString();

        row.append(dot, nameSpan, countSpan);
        fragment.append(row);
      }
    }
    list.append(fragment);
  };

  const loadEntriesIntoTable = (entries: readonly TleCatalogEntry[], title: string, description: string, collectionName: string, color: string): void => {
    allEntries = [...entries];
    selectedKeys = new Set(entries.map(e => e.key));
    showAllRows = false;
    element("tle-active-title").textContent = title;
    element("tle-active-desc").textContent = description;
    input("tle-collection-name").value = collectionName;
    input("tle-collection-color").value = color;
    renderTable();
  };

  const loadManifest = async (): Promise<void> => {
    if (manifestLoaded) return;
    manifestLoaded = true;
    try {
      const response = await fetch("./tle/manifest.json");
      if (!response.ok) return;
      const data = await response.json() as TleCatalogManifest;
      const dateStr = data.fetchedAt.slice(0, 10);
      element("tle-source-meta").textContent = `Snapshot: ${dateStr} · ${data.count.toLocaleString()} active`;
    } catch {
      // Optional metadata
    }
  };

  const ensureMasterCatalog = async (preferredSource: "local" | "live", forceRefresh = false): Promise<void> => {
    const liveFresh = preferredSource === "live" && masterSource === "live" && Date.now() - liveFetchedAtMs < LIVE_CACHE_TTL_MS;
    if (!forceRefresh && masterEntries.length > 0 && (masterSource === preferredSource || liveFresh)) return;

    const generation = ++loadGeneration;
    setLoadStatus(preferredSource === "live" ? "Fetching live CelesTrak active catalog..." : "Loading local active catalog...");

    let text = "";
    let origin = "";
    if (preferredSource === "live") {
      try {
        const response = await fetch(celestrakGroupUrl("active"));
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        text = await response.text();
        if (text.trim().length === 0) throw new Error("Empty response");
        origin = "Live (CelesTrak)";
        liveFetchedAtMs = Date.now();
      } catch (liveError) {
        const fallback = await fetch(localActiveUrl());
        if (!fallback.ok) throw liveError;
        text = await fallback.text();
        origin = "Local fallback (live unavailable)";
      }
    } else {
      const response = await fetch(localActiveUrl());
      if (!response.ok) {
        const liveResp = await fetch(celestrakGroupUrl("active"));
        if (!liveResp.ok) throw new Error(`Failed to load catalog (HTTP ${liveResp.status})`);
        text = await liveResp.text();
        origin = "Live (CelesTrak)";
        liveFetchedAtMs = Date.now();
      } else {
        text = await response.text();
        origin = "Local snapshot";
      }
    }

    if (generation !== loadGeneration || context.signal.aborted) return;
    masterEntries = parseTleCatalog(text);
    masterOrigin = origin;
    masterSource = origin.startsWith("Live") ? "live" : "local";
    constellationGroups = buildConstellationIndex(masterEntries);
    element("tle-source-meta").textContent = `${origin} · ${masterEntries.length.toLocaleString()} sats · ${constellationGroups.length} constellations`;
    renderConstellationList();
  };

  const selectConstellation = async (constellationId: string, forceRefresh = false): Promise<void> => {
    const preferredSource = select("tle-catalog-source").value === "live" ? "live" : "local";
    try {
      await ensureMasterCatalog(preferredSource, forceRefresh);
    } catch (error) {
      allEntries = [];
      selectedKeys.clear();
      renderTable();
      setLoadStatus(`Failed: ${errorText(error)}`, true);
      return;
    }
    const group = constellationGroups.find(c => c.id === constellationId) ?? constellationGroups[0];
    if (!group) return;
    activeConstellationId = group.id;
    renderConstellationList();
    loadEntriesIntoTable(group.entries, group.name, group.description, group.name, group.color);
    setLoadStatus(`${masterOrigin} · ${group.entries.length.toLocaleString()} TLEs`);
  };

  const commitEntries = (entries: readonly TleCatalogEntry[]): void => {
    if (entries.length === 0) throw new RangeError("Select at least one satellite to import.");
    const sensorTemplate = readTleSensor();
    const collectionName = input("tle-collection-name").value.trim() || "TLE Import";
    const collectionColor = input("tle-collection-color").value || "#ffaa00";
    const syncEpoch = input("tle-sync-epoch").checked;
    const replaceExisting = input("tle-replace-existing").checked;

    const targetTimeUnixS = syncEpoch ? (medianEpochUnixS(entries) ?? context.getTimeUnixS()) : context.getTimeUnixS();
    const group: ConstellationGroup = { id: id("group"), name: collectionName, color: collectionColor };
    const satellites: SatelliteAsset[] = [];
    let skipped = 0;

    for (const entry of entries) {
      try {
        propagateSgp4(entry.tle, targetTimeUnixS);
        satellites.push({
          id: id("sat"),
          name: entry.name,
          groupId: group.id,
          color: group.color,
          orbit: entry.orbit,
          tle: entry.tle,
          sensors: sensorTemplate ? [{ ...sensorTemplate, id: id("sensor") }] : [],
        });
      } catch {
        skipped++;
      }
    }
    if (satellites.length === 0) throw new RangeError("No valid TLE satellites could be propagated at this epoch.");

    const mission: Mission = context.getMission();
    const nextMission: Mission = {
      ...mission,
      ...(syncEpoch ? { epochUnixS: targetTimeUnixS } : {}),
      groups: replaceExisting ? [group] : [...mission.groups, group],
      satellites: replaceExisting ? satellites : [...mission.satellites, ...satellites],
    };
    const skipNote = skipped > 0 ? ` (${skipped} decayed/invalid skipped)` : "";
    const largeSensorNote = sensorTemplate && nextMission.satellites.length > SENSOR_DISPLAY_LIMIT
      ? " · enable Layers → Sensors to draw wireframes"
      : "";
    context.commitMission(
      nextMission,
      `Imported ${satellites.length} satellite${satellites.length === 1 ? "" : "s"} into "${group.name}"${skipNote}${largeSensorNote}`,
      syncEpoch ? { resetTime: true } : undefined,
    );
    // Ensure imported default sensors are visible when within the interactive wireframe limit
    if (sensorTemplate && nextMission.satellites.length <= SENSOR_DISPLAY_LIMIT) {
      const showSensors = document.getElementById("show-sensors") as HTMLInputElement | null;
      if (showSensors && !showSensors.checked) {
        showSensors.checked = true;
        showSensors.dispatchEvent(new Event("change", { bubbles: true }));
      }
    }
    context.selectAsset("satellite", satellites[0]!.id);
    context.focusAsset("constellation", group.id);
    element("tle-import-modal").style.display = "none";
  };

  const loadCustomTextIntoTable = (text: string, label: string): void => {
    const entries = parseTleCatalog(text);
    if (entries.length === 0) throw new RangeError("No valid TLE data found.");
    activeConstellationId = null;
    renderConstellationList();
    setMode("catalog");
    loadEntriesIntoTable(entries, label, `${entries.length.toLocaleString()} TLEs loaded`, label, input("tle-collection-color").value || "#ffaa00");
    setLoadStatus(`Custom · ${entries.length.toLocaleString()} TLEs`);
  };

  const importFile = async (file: File): Promise<void> => {
    const text = await file.text();
    const baseName = file.name.replace(/\.[^.]+$/, "") || "TLE File";
    loadCustomTextIntoTable(text, baseName);
  };

  const resetFilters = (): void => {
    input("tle-filter-query").value = "";
    select("tle-filter-regime").value = "all";
    select("tle-filter-limit").value = "all";
    select("tle-filter-sample-mode").value = "even";
    input("tle-filter-year-min").value = "";
    input("tle-filter-year-max").value = "";
    input("tle-filter-epoch-from").value = "";
    input("tle-filter-epoch-to").value = "";
    input("tle-filter-alt-min").value = "";
    input("tle-filter-alt-max").value = "";
    input("tle-filter-inc-min").value = "";
    input("tle-filter-inc-max").value = "";
    showAllRows = false;
    renderTable();
  };

  // Mode tabs
  on("tle-import-catalog-btn", "click", () => setMode("catalog"));
  on("tle-import-file-btn", "click", () => setMode("file"));
  on("tle-import-paste-btn", "click", () => setMode("paste"));

  // Source & refresh
  on("tle-catalog-source", "change", () => { void selectConstellation(activeConstellationId ?? "stations"); });
  on("tle-catalog-refresh", "click", () => { void selectConstellation(activeConstellationId ?? "stations", true); });

  // Constellation search & click delegation
  on("tle-constellation-search", "input", renderConstellationList);
  on("tle-constellation-list", "click", event => {
    const item = (event.target as Element).closest<HTMLElement>(".tle-const-item");
    if (item?.dataset.constellationId) void selectConstellation(item.dataset.constellationId);
  });

  // Filter inputs
  for (const filterId of [
    "tle-filter-query", "tle-filter-year-min", "tle-filter-year-max",
    "tle-filter-epoch-from", "tle-filter-epoch-to",
    "tle-filter-alt-min", "tle-filter-alt-max",
    "tle-filter-inc-min", "tle-filter-inc-max",
  ]) {
    on(filterId, "input", () => { showAllRows = false; renderTable(); });
  }
  for (const selectId of ["tle-filter-regime", "tle-filter-limit", "tle-filter-sample-mode"]) {
    on(selectId, "change", () => { showAllRows = false; renderTable(); });
  }
  on("tle-filter-reset", "click", resetFilters);

  // Selection buttons & table delegation
  on("tle-select-all", "click", () => {
    for (const entry of visibleEntries) selectedKeys.add(entry.key);
    renderTable();
  });
  on("tle-select-none", "click", () => {
    for (const entry of visibleEntries) selectedKeys.delete(entry.key);
    renderTable();
  });
  on("tle-select-invert", "click", () => {
    for (const entry of visibleEntries) {
      if (selectedKeys.has(entry.key)) selectedKeys.delete(entry.key);
      else selectedKeys.add(entry.key);
    }
    renderTable();
  });
  on("tle-table-master-check", "change", () => {
    const check = input("tle-table-master-check").checked;
    for (const entry of visibleEntries) {
      if (check) selectedKeys.add(entry.key);
      else selectedKeys.delete(entry.key);
    }
    renderTable();
  });
  on("tle-table-body", "click", event => {
    const row = (event.target as Element).closest<HTMLElement>("tr[data-key]");
    if (!row?.dataset.key) return;
    const key = row.dataset.key;
    const isCheckbox = (event.target as Element).tagName === "INPUT";
    const checked = isCheckbox ? (event.target as HTMLInputElement).checked : !selectedKeys.has(key);
    if (checked) selectedKeys.add(key);
    else selectedKeys.delete(key);
    row.classList.toggle("selected", checked);
    const box = row.querySelector<HTMLInputElement>('input[type="checkbox"]');
    if (box && !isCheckbox) box.checked = checked;
    const filteredCount = filterTleEntries(allEntries, readFilter()).length;
    updateSelectionSummary(filteredCount);
    updateImportButton();
  });

  // Column sorting
  for (const th of document.querySelectorAll<HTMLElement>(".tle-table thead th[data-sort]")) {
    th.addEventListener("click", () => {
      const nextKey = th.dataset.sort as TleSortKey;
      if (sortKey === nextKey) sortDir = sortDir === "asc" ? "desc" : "asc";
      else { sortKey = nextKey; sortDir = "asc"; }
      renderTable();
    }, events);
  }

  // File & Paste handlers
  on("tle-import-file-input", "change", () => {
    const file = input("tle-import-file-input").files?.[0];
    if (file) void importFile(file).catch(error => context.report(errorText(error)));
    input("tle-import-file-input").value = "";
  });
  on("tle-import-textarea", "input", updateImportButton);
  on("tle-import-paste-clear", "click", () => { input("tle-import-textarea").value = ""; updateImportButton(); });
  on("tle-import-paste-preview", "click", () => loadCustomTextIntoTable(input("tle-import-textarea").value, "Pasted TLEs"));
  on("tle-import-paste-import", "click", () => {
    const entries = parseTleCatalog(input("tle-import-textarea").value);
    if (entries.length === 0) throw new RangeError("No valid TLE data found.");
    commitEntries(entries);
  });

  // Primary confirm button
  on("tle-import-confirm", "click", () => {
    if (mode === "paste") {
      const entries = parseTleCatalog(input("tle-import-textarea").value);
      if (entries.length === 0) throw new RangeError("No valid TLE data found.");
      commitEntries(entries);
      return;
    }
    commitEntries(selectedVisibleEntries());
  });

  // Live sensor summary sync
  for (const sensorId of ["tle-sensor-shape", "tle-sensor-pointing", "tle-sensor-fov", "tle-sensor-cross", "tle-sensor-blade", "tle-sensor-cutout", "tle-sensor-min-elev"]) {
    on(sensorId, "change", syncTleSensorFields);
    on(sensorId, "input", syncTleSensorFields);
  }

  const dropZone = element("tle-dropzone");
  dropZone.addEventListener("click", () => input("tle-import-file-input").click(), events);
  dropZone.addEventListener("dragover", e => { e.preventDefault(); }, events);
  dropZone.addEventListener("drop", e => {
    e.preventDefault();
    const file = e.dataTransfer?.files?.[0];
    if (file) attempt(() => void importFile(file).catch(error => context.report(errorText(error))));
  }, events);

  syncTleSensorFields();

  return {
    open(targetMode: TleImportMode = "catalog", presetId?: string): void {
      openModal("tle-import-modal");
      setMode(targetMode);
      void loadManifest();
      if (targetMode === "catalog") {
        if (presetId) {
          resetFilters();
          void selectConstellation(presetId);
        } else if (!activeConstellationId && allEntries.length === 0) {
          void selectConstellation("stations");
        }
      }
    },
  };
}
