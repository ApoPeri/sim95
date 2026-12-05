// Fills the staggered-rings study page from results.json (written by
// tools/generate/make-ring-study.ts) and ties the buttons to the embedded simulations.
(async function () {
  "use strict";
  const data = await fetch("results.json").then(response => response.json());
  const $ = id => document.getElementById(id);
  const css = name => getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  const result = (analysisId, caseId) => data.results.find(r => r.analysisId === analysisId && r.caseId === caseId);
  const summary = (r, key) => r ? (r.summary.find(([k]) => k === key) || [, ""])[1] : "";
  const percentOf = text => { const match = /\(([\d.]+)%\)/.exec(text); return match ? parseFloat(match[1]) : NaN; };
  const clock = t => {
    const s = Math.max(0, Math.round(t)), h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60);
    return `T+${h}h ${String(m).padStart(2, "0")}m ${String(s % 60).padStart(2, "0")}s`;
  };
  const caseName = id => (data.results.find(r => r.caseId === id) || {}).caseName || id;
  const caseIds = [...new Set(data.results.map(r => r.caseId))];
  const series = { walker: "--series-a", "ring-a": "--series-b", "planes-9": "--muted", "odd-11": "--good", quadrature: "--bad", planes: "--accent" };

  function wire(sim, statusNode) {
    sim.on("state", state => {
      const active = state.cases.find(item => item.id === state.activeCase);
      statusNode.textContent = `${clock(state.t)} · ${active ? active.name : "Base scenario"} · ${state.playing ? "playing" : "paused"}`;
    });
    sim.on("error", error => { statusNode.textContent = `Simulation error: ${error.message}`; });
  }
  function caseChips(bar, sim, ids, initial, onPick) {
    const chips = ids.map(id => {
      const chip = document.createElement("button");
      chip.className = "chip"; chip.textContent = caseName(id); chip.setAttribute("aria-pressed", String(id === initial));
      chip.addEventListener("click", () => {
        for (const other of chips) other.setAttribute("aria-pressed", String(other === chip));
        sim.setCase(id);
        if (onPick) onPick(id);
      });
      bar.appendChild(chip);
      return chip;
    });
  }

  // ------------------------------------------------------------------ charts
  const svgNS = "http://www.w3.org/2000/svg";
  const el = (name, attrs, parent) => {
    const node = document.createElementNS(svgNS, name);
    for (const [key, value] of Object.entries(attrs || {})) node.setAttribute(key, value);
    if (parent) parent.appendChild(node);
    return node;
  };
  function lineChart(svg, { lines, xMin, xMax, xTicks, xLabel, yMax, yTicks, yLabel, refs = [] }) {
    svg.replaceChildren();
    const W = 720, H = Number(svg.getAttribute("viewBox").split(" ")[3]);
    const L = 52, R = 14, T = 10, B = 28;
    const x = v => L + (v - xMin) / (xMax - xMin) * (W - L - R);
    const y = v => T + (1 - Math.max(0, Math.min(v, yMax)) / yMax) * (H - T - B);
    for (const tick of yTicks) {
      el("line", { x1: L, x2: W - R, y1: y(tick), y2: y(tick), class: "gridline" }, svg);
      el("text", { x: L - 6, y: y(tick) + 4, "text-anchor": "end" }, svg).textContent = yLabel(tick);
    }
    for (const tick of xTicks) el("text", { x: x(tick), y: H - 8, "text-anchor": "middle" }, svg).textContent = xLabel(tick);
    el("line", { x1: L, x2: W - R, y1: H - B, y2: H - B, class: "axis" }, svg);
    for (const ref of refs) {
      el("line", { x1: L, x2: W - R, y1: y(ref.y), y2: y(ref.y), class: "limit" }, svg);
      el("text", { x: W - R - 4, y: y(ref.y) - 5, "text-anchor": "end" }, svg).textContent = ref.label;
    }
    for (const line of lines) {
      const d = line.points.map(([px, py], i) => `${i ? "L" : "M"}${x(px).toFixed(1)},${y(py).toFixed(1)}`).join("");
      el("path", { d, fill: "none", stroke: line.color, "stroke-width": line.width || 2, "stroke-linejoin": "round", ...(line.dash ? { "stroke-dasharray": line.dash } : {}) }, svg);
      for (const [px, py] of line.points) if (line.dots) el("circle", { cx: x(px), cy: y(py), r: 2.6, fill: line.color }, svg);
    }
  }
  const bandCentre = label => { const [lo, hi] = String(label).split(" to ").map(Number); return (lo + hi) / 2; };

  // ------------------------------------------------------------------ coverage
  const coverageCases = ["walker", "ring-a", "odd-11", "quadrature"];
  const quarterH = data.design.periodMin / 60 / 4;
  function drawCoverage(analysisId) {
    const lines = coverageCases.map(id => ({
      color: css(series[id]), dots: true, width: id === "ring-a" ? 2.4 : 1.8, dash: id === "ring-a" ? "6 4" : null,
      points: result(analysisId, id).rows.map(row => [bandCentre(row[0]), row[3]]),
    }));
    lineChart($("covChart"), {
      lines, xMin: -90, xMax: 90, xTicks: [-90, -60, -30, 0, 30, 60, 90], xLabel: v => `${Math.abs(v)}°${v > 0 ? "N" : v < 0 ? "S" : ""}`,
      yMax: 2.5, yTicks: [0, 0.5, 1, 1.5, 2, 2.5], yLabel: v => v.toFixed(1),
      refs: [{ y: quarterH, label: "quarter orbit" }, { y: 2 * quarterH, label: "half orbit" }],
    });
    $("covLegend").replaceChildren(...coverageCases.map(id => {
      const span = document.createElement("span"); span.style.color = css(series[id]); span.textContent = caseName(id); return span;
    }));
    const head = $("covTable").tHead, body = $("covTable").tBodies[0];
    head.innerHTML = "<tr><th>Case</th><th>Mean revisit</th><th>Worst gap</th><th>Worst at the equator</th><th>Worst at 30–45°</th></tr>";
    body.replaceChildren(...caseIds.map(id => {
      const r = result(analysisId, id);
      const band = re => Math.max(...r.rows.filter(row => re.test(String(row[0]))).map(row => row[3]));
      const tr = document.createElement("tr");
      if (id === "ring-a") tr.className = "pick";
      tr.innerHTML = `<td>${caseName(id)}</td><td>${summary(r, "Mean revisit gap")}</td><td>${summary(r, "Worst revisit gap")}</td><td>${band(/^(-15 to 0|0 to 15)$/).toFixed(2)} h</td><td>${band(/^(-45 to -30|30 to 45)$/).toFixed(2)} h</td>`;
      return tr;
    }));
  }
  const maskChips = [...$("maskBar").querySelectorAll("button")];
  for (const chip of maskChips) chip.addEventListener("click", () => {
    for (const other of maskChips) other.setAttribute("aria-pressed", String(other === chip));
    drawCoverage(chip.dataset.mask);
  });
  drawCoverage("coverage-10");

  // ------------------------------------------------------------------ separation and links
  const sweepLine = (rows, key, color, dash) => ({ color, dash, dots: true, points: rows.map(g => [g.deltaDeg, g[key]]) });
  lineChart($("sepChart"), {
    lines: [sweepLine(data.sweep.planes, "minSepKm", css("--series-a")), sweepLine(data.sweep.ringA, "minSepKm", css("--series-b"), "6 4")],
    xMin: 0, xMax: 30, xTicks: [0, 5, 10, 15, 20, 25, 30], xLabel: v => `${v}°`,
    yMax: 1300, yTicks: [0, 250, 500, 750, 1000, 1250], yLabel: v => v.toLocaleString("en-US"),
  });
  lineChart($("linkChart"), {
    lines: [sweepLine(data.sweep.planes, "lowestKm", css("--series-a"))],
    xMin: 0, xMax: 30, xTicks: [0, 5, 10, 15, 20, 25, 30], xLabel: v => `${v}°`,
    yMax: 250, yTicks: [0, 50, 100, 150, 200, 250], yLabel: v => String(v),
    refs: [{ y: data.design.islMinimumHeightKm, label: "100 km" }],
  });
  const sepFor = id => ({ walker: data.sweep.planes[0], "ring-a": data.sweep.ringA[15], planes: data.sweep.planes[15], "planes-9": data.sweep.planes[9], quadrature: data.sweep.quadrature, "odd-11": data.sweep.odd11 })[id];
  $("linkTable").tBodies[0].replaceChildren(...caseIds.map(id => {
    const a = result("ring-a-links", id), b = result("ring-b-links", id), g = sepFor(id);
    const longest = r => r ? `${Math.round(parseFloat(summary(r, "Maximum"))).toLocaleString("en-US")} km` : `${g.maxLinkKm.toLocaleString("en-US")} km`;
    const share = r => r ? `${percentOf(summary(r, "Condition holds")).toFixed(0)}%` : "100%";
    const cls = r => r && percentOf(summary(r, "Condition holds")) < 99.9 ? "fail" : "ok";
    const tr = document.createElement("tr");
    if (id === "ring-a") tr.className = "pick";
    tr.innerHTML = `<td>${caseName(id)}</td><td>${longest(a)}</td><td class="${cls(a)}">${share(a)}</td><td>${longest(b)}</td><td class="${cls(b)}">${share(b)}</td><td class="${g.minSepKm < 1 ? "fail" : "ok"}">${g.minSepKm < 1 ? "0 km (collision)" : `${Math.round(g.minSepKm).toLocaleString("en-US")} km`}</td>`;
    return tr;
  }));

  // ------------------------------------------------------------------ real-time reach
  const reachIds = [["reach-1", "1.1 (ring A)"], ["reach-3", "2.1 (ring A, staggered plane)"], ["reach-2", "1.2 (ring B)"], ["reach-4", "2.2 (ring B, staggered plane)"]];
  $("reachTable").tHead.innerHTML = `<tr><th>Case</th>${reachIds.map(([, label]) => `<th>Sat ${label}</th>`).join("")}<th>Longest wait</th></tr>`;
  $("reachTable").tBodies[0].replaceChildren(...caseIds.map(id => {
    const tr = document.createElement("tr");
    if (id === "ring-a") tr.className = "pick";
    const waits = reachIds.map(([aid]) => parseFloat(summary(result(aid, id), "Longest gap")));
    tr.innerHTML = `<td>${caseName(id)}</td>${reachIds.map(([aid]) => `<td>${percentOf(summary(result(aid, id), "Condition holds")).toFixed(0)}%</td>`).join("")}<td>${Math.round(Math.max(...waits) * 60)} min</td>`;
    return tr;
  }));

  // ------------------------------------------------------------------ simulations
  const sim1 = $("sim1").sim95;
  wire(sim1, $("status1"));
  for (const chip of $("bar1").querySelectorAll("button")) chip.addEventListener("click", () => { sim1.seek(Number(chip.dataset.t)); sim1.pause(); });

  const sim2 = $("sim2").sim95;
  wire(sim2, $("status2"));
  caseChips($("bar2"), sim2, ["walker", "ring-a", "planes-9", "odd-11", "quadrature"], "odd-11", () => { sim2.seek(0); sim2.pause(); });

  const sim3 = $("sim3").sim95;
  wire(sim3, $("status3"));
  caseChips($("bar3"), sim3, ["walker", "ring-a", "planes-9"], "walker", () => { sim3.seek(0); sim3.follow("rings-sat-6"); sim3.select("rings-sat-6"); });

  wire($("sim4").sim95, $("status4"));
})();
