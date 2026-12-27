// The Report tab: everything a scenario file says about its study (prose, cases, timeline,
// asset roles) and the results of the analyses it declares, run in the analysis worker.
import { resolveStudyCases } from "../../core/study/study.ts";
import { analysisTitle, studyReportCsv, studyReportText, type StudyAnalysisResult, type StudyRun } from "../../core/study/study-runner.ts";
import type { Mission } from "../../core/types.ts";
import type { AnalysisRequest, AnalysisResponse } from "../analysis/analysis-protocol.ts";
import type { ClassicContext } from "../classic-context.ts";
import { download, element, errorText, utc } from "../dom.ts";

function node<K extends keyof HTMLElementTagNameMap>(tag: K, textContent?: string, className?: string): HTMLElementTagNameMap[K] {
  const item = document.createElement(tag);
  if (textContent !== undefined) item.textContent = textContent;
  if (className) item.className = className;
  return item;
}

function list(title: string, items: readonly string[] | undefined): HTMLElement[] {
  if (!items?.length) return [];
  const ul = node("ul");
  for (const item of items) ul.append(node("li", item));
  return [node("h4", title), ul];
}

function duration(seconds: number): string {
  const sign = seconds < 0 ? "−" : "+";
  const s = Math.abs(seconds);
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60);
  return `T${sign}${h}h${String(m).padStart(2, "0")}m`;
}

export function initClassicReport(context: ClassicContext): void {
  const signal = context.signal;
  let run: StudyRun | null = null;
  let runKey = "";
  let worker: Worker | null = null;
  let jobId = 0;

  /** Identifies the study a result belongs to: everything but the active case and view. */
  const studyKey = (base: Mission): string => {
    const { view: _view, activeCase: _active, ...rest } = base;
    return JSON.stringify(rest);
  };

  function renderStudy(mission: Mission): boolean {
    const study = mission.study;
    const box = element("report-study-box");
    const body = element("report-study");
    body.replaceChildren();
    if (!study) { box.hidden = true; return false; }
    if (study.summary) body.append(node("p", study.summary));
    if (study.objective) { const p = node("p"); p.append(node("b", "Objective: "), study.objective); body.append(p); }
    body.append(...list("Questions", study.questions), ...list("Assumptions", study.assumptions), ...list("Limitations", study.limitations));
    if (study.references?.length) {
      const ul = node("ul");
      for (const reference of study.references) {
        const li = node("li");
        if (reference.url) {
          const a = node("a", reference.title);
          a.href = reference.url; a.target = "_blank"; a.rel = "noopener noreferrer";
          li.append(a);
        } else li.textContent = reference.title;
        ul.append(li);
      }
      body.append(node("h4", "References"), ul);
    }
    const meta = [study.author && `Author: ${study.author}`, study.revision && `Revision: ${study.revision}`, study.tags?.length && `Tags: ${study.tags.join(", ")}`,
      study.durationS && `Study span: ${(study.durationS / 3600).toFixed(1)} h from ${utc(mission.epochUnixS)}`].filter(Boolean) as string[];
    if (meta.length) body.append(node("p", meta.join(" · "), "bus-chart-caption"));
    box.hidden = false;
    return true;
  }

  function renderCases(mission: Mission): boolean {
    const cases = resolveStudyCases(mission.cases, mission.parameters);
    const box = element("report-cases-box");
    if (!cases.length) { box.hidden = true; return false; }
    const select = element("report-case") as HTMLSelectElement;
    const options = [new Option("Base scenario (no case)", ""), ...cases.map(item => new Option(item.name, item.id))];
    select.replaceChildren(...options);
    select.value = mission.activeCase ?? "";
    const active = cases.find(item => item.id === mission.activeCase);
    const description = element("report-case-description");
    description.replaceChildren();
    if (active?.description) description.append(node("p", active.description));
    if (active?.assignments.length) {
      const ul = node("ul");
      for (const [path, value] of active.assignments) {
        const li = node("li");
        li.append(node("code", path), ` = ${typeof value === "string" ? value : JSON.stringify(value)}`);
        ul.append(li);
      }
      description.append(ul);
    }
    box.hidden = false;
    return true;
  }

  function renderEvents(mission: Mission): boolean {
    const box = element("report-events-box");
    const events = [...(mission.events ?? []).map(event => ({ ...event, source: "" })),
      ...(mission.controlLoop?.targetBurns ?? []).map((burn, index) => ({ timeOffsetS: burn.timeOffsetS, label: `Target burn ${index + 1} (${Math.hypot(...burn.deltaVRtnMps).toFixed(1)} m/s)`, assetId: mission.controlLoop!.targetId, notes: undefined, source: "controlLoop" }))]
      .sort((a, b) => a.timeOffsetS - b.timeOffsetS);
    const container = element("report-events");
    container.replaceChildren();
    if (!events.length) { box.hidden = true; return false; }
    const names = new Map([...mission.satellites, ...mission.stations, ...(mission.movers ?? [])].map(asset => [asset.id, asset.name]));
    for (const event of events) {
      const button = node("button");
      button.type = "button";
      button.title = `${utc(mission.epochUnixS + event.timeOffsetS)}${event.notes ? `\n${event.notes}` : ""}\nClick to jump the clock here`;
      button.textContent = `${duration(event.timeOffsetS)}  ${event.label}${event.assetId ? ` — ${names.get(event.assetId) ?? event.assetId}` : ""}`;
      button.addEventListener("click", () => {
        context.setSimulationTime(context.getMission().epochUnixS + event.timeOffsetS);
        if (event.assetId && mission.satellites.some(asset => asset.id === event.assetId)) context.selectAsset("satellite", event.assetId);
      }, { signal });
      container.append(button);
    }
    box.hidden = false;
    return true;
  }

  function renderAssets(mission: Mission): boolean {
    const box = element("report-assets-box");
    const container = element("report-assets");
    container.replaceChildren();
    const described = [
      ...mission.groups.map(asset => ({ asset, kind: "Constellation" })),
      ...mission.satellites.map(asset => ({ asset, kind: "Satellite" })),
      ...mission.stations.map(asset => ({ asset, kind: "Ground site" })),
      ...(mission.movers ?? []).map(asset => ({ asset, kind: "Mover" })),
    ].filter(({ asset }) => asset.role || asset.notes);
    if (!described.length) { box.hidden = true; return false; }
    for (const { asset, kind } of described) {
      const p = node("p");
      p.append(node("b", asset.name), ` (${kind})`);
      if (asset.role) p.append(" — ", node("span", asset.role, "role"));
      if (asset.notes) p.append(node("br"), asset.notes);
      container.append(p);
    }
    box.hidden = false;
    return true;
  }

  function table(result: StudyAnalysisResult): HTMLElement {
    const wrap = node("div", undefined, "report-table-wrap");
    const t = node("table", undefined, "report-table");
    const head = node("tr");
    for (const header of result.table.headers) head.append(node("th", header));
    t.append(head);
    for (const row of result.table.rows) {
      const tr = node("tr");
      for (const cell of row) tr.append(node("td", cell === null ? "—" : typeof cell === "number" ? String(cell) : String(cell)));
      t.append(tr);
    }
    wrap.append(t);
    return wrap;
  }

  function renderResults(mission: Mission): boolean {
    const box = element("report-results-box");
    const container = element("report-results");
    container.replaceChildren();
    const analyses = mission.analyses ?? [];
    if (!analyses.length) { box.hidden = true; return false; }
    box.hidden = false;
    const current = run && runKey === studyKey(context.getStudyBase()) ? run : null;
    (element("report-csv") as HTMLButtonElement).disabled = !current;
    (element("report-text") as HTMLButtonElement).disabled = !current;
    for (const analysis of analyses) {
      const section = node("div", undefined, "report-analysis");
      section.append(node("h4", analysisTitle(analysis)));
      if (analysis.notes) section.append(node("div", analysis.notes, "bus-chart-caption"));
      const results = current?.results.filter(result => result.analysisId === analysis.id) ?? [];
      if (!results.length) {
        section.append(node("div", current ? "No results." : "Not run yet.", "bus-chart-caption"));
        container.append(section);
        continue;
      }
      // Headline figures side by side across cases.
      const labels = [...new Set(results.flatMap(result => result.summary.map(([label]) => label)))];
      if (labels.length) {
        const wrap = node("div", undefined, "report-table-wrap");
        const t = node("table", undefined, "report-table");
        const head = node("tr");
        head.append(node("th", ""));
        for (const result of results) {
          const th = node("th", result.caseName);
          if (result.caseId && result.caseId === mission.activeCase) th.style.background = "#ffffc0";
          head.append(th);
        }
        t.append(head);
        for (const label of labels) {
          const tr = node("tr");
          tr.append(node("td", label));
          for (const result of results) tr.append(result.error ? node("td", "error", "error") : node("td", result.summary.find(([key]) => key === label)?.[1] ?? "—"));
          t.append(tr);
        }
        wrap.append(t);
        section.append(wrap);
      }
      for (const result of results) {
        if (result.error) { section.append(node("div", `${result.caseName}: ${result.error}`, "bus-chart-caption error")); continue; }
        if (!result.table.rows.length) continue;
        const details = node("details");
        details.append(node("summary", `${result.caseName}: ${result.table.rows.length} row${result.table.rows.length === 1 ? "" : "s"}`), table(result));
        section.append(details);
      }
      container.append(section);
    }
    return true;
  }

  function render(): void {
    const mission = context.getMission();
    let any = false;
    for (const part of [renderStudy, renderCases, renderEvents, renderAssets, renderResults]) {
      try { any = part(mission) || any; } catch (error) { context.report(`Report: ${errorText(error)}`); }
    }
    element("report-empty").hidden = any || Boolean(mission.controlLoop);
  }

  function stop(): void {
    worker?.terminate();
    worker = null;
    element("report-run").textContent = "Run Analyses";
  }

  function start(): void {
    if (worker) { stop(); element("report-status").textContent = "Cancelled."; return; }
    const base = context.getStudyBase();
    if (!base.analyses?.length) return;
    const key = studyKey(base);
    const id = ++jobId;
    const status = element("report-status");
    status.textContent = "Starting...";
    element("report-run").textContent = "Cancel";
    worker = new Worker(new URL("../analysis/analysis-worker.ts", import.meta.url), { type: "module" });
    const current = (): boolean => !signal.aborted && id === jobId && worker !== null;
    worker.addEventListener("message", (event: MessageEvent<AnalysisResponse>) => {
      if (!current()) return;
      const response = event.data;
      if (response.jobId !== id) return;
      if (response.type === "progress") {
        const progress = response.progress;
        status.textContent = `${Math.min(progress.completed + 1, progress.total)} / ${progress.total}: ${"label" in progress ? progress.label : ""}`;
      } else if (response.type === "error") {
        stop();
        status.textContent = `Analyses failed: ${response.message}`;
      } else if (response.kind === "study") {
        stop();
        run = response.result;
        runKey = key;
        const failed = run.results.filter(result => result.error).length;
        status.textContent = `${run.results.length} result${run.results.length === 1 ? "" : "s"} at ${new Date().toLocaleTimeString()}${failed ? `; ${failed} failed` : ""}.`;
        render();
      }
    }, { signal });
    worker.addEventListener("error", event => { event.preventDefault(); if (current()) { stop(); status.textContent = `Analyses failed: ${event.message || "worker could not load"}`; } }, { signal });
    const request: AnalysisRequest = { jobId: id, kind: "study", mission: base };
    worker.postMessage(request);
  }

  element("report-run").addEventListener("click", start, { signal });
  context.registerAction("compare-cases", () => {
    context.applyStudyView({ playing: false, tab: "report" });
    if (!worker && !(run && runKey === studyKey(context.getStudyBase()))) start();
    element("report-results-box").scrollIntoView({ block: "start" });
  });
  element("report-csv").addEventListener("click", () => { if (run) download("study-results.csv", studyReportCsv(run), "text/csv"); }, { signal });
  element("report-text").addEventListener("click", () => { if (run) download("study-report.txt", studyReportText(context.getStudyBase(), run), "text/plain"); }, { signal });
  element("report-case").addEventListener("change", event => {
    const value = (event.target as HTMLSelectElement).value;
    try { context.selectStudyCase(value || null); } catch (error) { context.report(`Case not applied: ${errorText(error)}`); render(); }
  }, { signal });
  element("report-save-view").addEventListener("click", () => {
    try {
      context.commitMission({ ...context.getMission(), view: context.captureStudyView() }, "View saved to the scenario");
    } catch (error) { context.report(`View not saved: ${errorText(error)}`); }
  }, { signal });
  element("report-apply-view").addEventListener("click", () => {
    const view = context.getMission().view;
    if (!view) { context.report("This scenario has no saved view."); return; }
    context.applyStudyView(view);
  }, { signal });
  signal.addEventListener("abort", stop);
  context.subscribe(event => { if (event === "mission") render(); });
  render();
}
