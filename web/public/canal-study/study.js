// Fills the canal study page from results.json (written by tools/generate/make-canal-study.ts)
// and ties each table and chart to its embedded simulation.
(async function () {
  "use strict";
  const data = await fetch("results.json").then(response => response.json());
  const $ = id => document.getElementById(id);
  const fmt = (value, digits = 1) => Number(value).toFixed(digits);
  const hoursOf = text => parseFloat(String(text));
  const summaryValue = (result, key) => (result.summary.find(([k]) => k === key) || [, ""])[1];
  const percentOf = text => { const match = /\(([\d.]+)%\)/.exec(text); return match ? parseFloat(match[1]) : NaN; };
  const resultsFor = (file, analysisId, caseId) => data.results[file].find(r => r.analysisId === analysisId && r.caseId === caseId);
  const clock = t => {
    const s = Math.max(0, Math.round(t));
    const d = Math.floor(s / 86400), h = Math.floor((s % 86400) / 3600), m = Math.floor((s % 3600) / 60);
    return `T+${d ? d + "d " : ""}${h}h ${String(m).padStart(2, "0")}m`;
  };
  const svgNS = "http://www.w3.org/2000/svg";
  const el = (name, attrs, parent) => {
    const node = document.createElementNS(svgNS, name);
    for (const [key, value] of Object.entries(attrs || {})) node.setAttribute(key, value);
    if (parent) parent.appendChild(node);
    return node;
  };
  const status = (sim, node, extra) => sim.on("state", state => {
    const active = state.cases.find(item => item.id === state.activeCase);
    node.textContent = `${clock(state.t)} · ${active ? active.name : "Base scenario"} · ${state.playing ? "playing" : "paused"}${extra ? extra(state) : ""}`;
  });
  const failed = (sim, node) => sim.on("error", error => { node.textContent = `Simulation error: ${error.message}`; });

  /**
   * A line chart in a 720-wide SVG. series: [{ points: [[x, y]], cls }]; returns a function that
   * moves the time cursor, and calls onPick(x) when the chart is clicked.
   */
  function lineChart(svg, { series, xMax, yMin, yMax, yTicks, yLabel, xTickEvery, xLabel, limits = [], onPick }) {
    svg.replaceChildren();
    const W = 720, H = Number(svg.getAttribute("viewBox").split(" ")[3]);
    const L = 48, R = 12, T = 10, B = 28;
    const x = v => L + (v / xMax) * (W - L - R);
    const y = v => T + (1 - (v - yMin) / (yMax - yMin)) * (H - T - B);
    for (const tick of yTicks) {
      el("line", { x1: L, x2: W - R, y1: y(tick), y2: y(tick), class: "gridline" }, svg);
      el("text", { x: L - 6, y: y(tick) + 4, "text-anchor": "end" }, svg).textContent = yLabel(tick);
    }
    for (let v = 0; v <= xMax + 1e-6; v += xTickEvery) {
      el("text", { x: x(v), y: H - 8, "text-anchor": "middle" }, svg).textContent = xLabel(v);
    }
    el("line", { x1: L, x2: W - R, y1: H - B, y2: H - B, class: "axis" }, svg);
    for (const value of limits) el("line", { x1: L, x2: W - R, y1: y(value), y2: y(value), class: "limit" }, svg);
    for (const s of series) {
      const d = s.points.map(([px, py], i) => `${i ? "L" : "M"}${x(px).toFixed(1)},${y(py).toFixed(1)}`).join("");
      el("path", { d, fill: "none", stroke: s.color, "stroke-width": 1.8, "stroke-linejoin": "round" }, svg);
    }
    const cursor = el("line", { x1: L, x2: L, y1: T, y2: H - B, class: "cursor", visibility: "hidden" }, svg);
    if (onPick) {
      svg.style.cursor = "pointer";
      svg.addEventListener("click", event => {
        const box = svg.getBoundingClientRect();
        const px = (event.clientX - box.left) * (W / box.width);
        onPick(Math.min(xMax, Math.max(0, (px - L) / (W - L - R) * xMax)));
      });
    }
    return t => {
      if (t === null || t < 0 || t > xMax) { cursor.setAttribute("visibility", "hidden"); return; }
      cursor.setAttribute("x1", x(t)); cursor.setAttribute("x2", x(t)); cursor.setAttribute("visibility", "visible");
    };
  }
  const css = name => getComputedStyle(document.documentElement).getPropertyValue(name).trim();

  // ---------------------------------------------------------------- Step 1
  const sim1 = $("sim1").sim95;
  status(sim1, $("status1"));
  failed(sim1, $("status1"));
  const req = data.design.gsdRequirementM;
  const altRows = data.altitudes.map(alt => {
    const result = resultsFor("canal-watch-1-altitude", "revisit", alt.caseId);
    const rows = result.rows;
    return {
      ...alt,
      worstGapH: Math.max(...rows.map(r => r[4])),
      meanRevisitH: rows.reduce((sum, r) => sum + r[3], 0) / rows.length,
      looks: rows.reduce((sum, r) => sum + r[1], 0),
    };
  });
  const passing = altRows.filter(r => r.edgeGsdM <= req + 1e-9);
  const chosenAlt = passing[passing.length - 1];
  const altBody = $("altTable").querySelector("tbody");
  for (const row of altRows) {
    const tr = document.createElement("tr");
    tr.className = `clickable${row === chosenAlt ? " pick" : ""}`;
    tr.dataset.caseId = row.caseId;
    tr.innerHTML = `<td>${row.km} km</td><td>${fmt(row.nadirGsdM, 2)} m</td><td class="${row.edgeGsdM <= req + 1e-9 ? "ok" : "fail"}">${fmt(row.edgeGsdM, 2)} m</td><td>${row.reachKm} km</td><td>${fmt(row.worstGapH, 1)} h</td><td>${fmt(row.meanRevisitH, 2)} h</td><td>${row.looks}</td>`;
    tr.addEventListener("click", () => sim1.setCase(row.caseId));
    altBody.appendChild(tr);
  }
  sim1.on("state", state => altBody.querySelectorAll("tr").forEach(tr => tr.style.outline = tr.dataset.caseId === state.activeCase ? "2px solid var(--ink)" : ""));
  const low = altRows[0], high = altRows[altRows.length - 1];
  $("step1Result").innerHTML = `<p><strong>Fly at ${chosenAlt.km} km.</strong> It is the highest altitude that meets ${fmt(req, 1)} m at the edge of the field of regard (${fmt(chosenAlt.edgeGsdM, 2)} m). From ${low.km} km to ${chosenAlt.km} km the reach grows from ${low.reachKm} to ${chosenAlt.reachKm} km and the mean revisit improves from ${fmt(low.meanRevisitH, 2)} h to ${fmt(chosenAlt.meanRevisitH, 2)} h. Going on to ${high.km} km would improve it further, to ${fmt(high.meanRevisitH, 2)} h, but the edge pixels would grow to ${fmt(high.edgeGsdM, 2)} m.</p><p style="margin-top:8px">The worst-case gap hardly changes with altitude (${fmt(Math.min(...altRows.slice(0, 5).map(r => r.worstGapH)), 1)} to ${fmt(Math.max(...altRows.slice(0, 5).map(r => r.worstGapH)), 1)} h up to 600 km). It is set by how the ground tracks of the five planes fall relative to the sites, which is the subject of step 2.</p>`;

  // ---------------------------------------------------------------- Step 2
  const sim2 = $("sim2").sim95;
  status(sim2, $("status2"));
  failed(sim2, $("status2"));
  const siteNames = resultsFor("canal-watch-2-phasing", "revisit", data.patterns[0].caseId).rows.map(r => r[0]);
  const patternRows = data.patterns.map(p => {
    const rows = resultsFor("canal-watch-2-phasing", "revisit", p.caseId).rows;
    return { ...p, rows, worstGapH: Math.max(...rows.map(r => r[4])), meanRevisitH: rows.reduce((s, r) => s + r[3], 0) / rows.length };
  });
  const best = patternRows.reduce((a, b) => (b.worstGapH < a.worstGapH ? b : a));
  const gaps = patternRows.map(p => p.worstGapH);
  const gMin = Math.min(...gaps), gMax = Math.max(...gaps);
  const shade = v => {
    // Light to dark accent: short gaps strong, long gaps faint.
    const f = 1 - (v - gMin) / (gMax - gMin);
    return `color-mix(in srgb, var(--good) ${Math.round(10 + 60 * f)}%, transparent)`;
  };
  const planesList = [...new Set(data.patterns.map(p => p.planes))];
  const maxF = Math.max(...data.patterns.map(p => p.phasing));
  const grid = $("phaseGrid");
  grid.querySelector("thead").innerHTML = `<tr><th style="text-align:left">Planes P</th>${Array.from({ length: maxF + 1 }, (_, f) => `<th>F=${f}</th>`).join("")}</tr>`;
  const gridBody = grid.querySelector("tbody");
  for (const planes of planesList) {
    const tr = document.createElement("tr");
    tr.innerHTML = `<td>${planes} (${20 / planes} per plane)</td>`;
    for (let f = 0; f <= maxF; f++) {
      const p = patternRows.find(item => item.planes === planes && item.phasing === f);
      const td = document.createElement("td");
      if (!p) { td.className = "na"; td.textContent = "·"; }
      else {
        td.className = "cell";
        td.dataset.caseId = p.caseId;
        td.style.background = shade(p.worstGapH);
        td.style.fontWeight = p === best ? "700" : "400";
        td.textContent = `${fmt(p.worstGapH, 1)} h`;
        td.title = `20/${p.planes}/${p.phasing}: longest gap ${fmt(p.worstGapH, 2)} h at the worst site, mean revisit ${fmt(p.meanRevisitH, 2)} h`;
        td.addEventListener("click", () => sim2.setCase(p.caseId));
      }
      tr.appendChild(td);
    }
    gridBody.appendChild(tr);
  }
  const siteTable = $("siteTable");
  function showSites(caseId) {
    const p = patternRows.find(item => item.caseId === caseId) || best;
    siteTable.querySelector("thead").innerHTML = `<tr><th>20/${p.planes}/${p.phasing}, three days</th><th>Looks</th><th>Mean revisit</th><th>Longest gap</th></tr>`;
    siteTable.querySelector("tbody").innerHTML = p.rows.map(r => `<tr><td>${r[0]}</td><td>${r[1]}</td><td>${fmt(r[3], 2)} h</td><td>${fmt(r[4], 2)} h</td></tr>`).join("");
    gridBody.querySelectorAll("td.cell").forEach(td => td.classList.toggle("active", td.dataset.caseId === p.caseId));
  }
  showSites(best.caseId);
  sim2.on("state", state => showSites(state.activeCase));
  const byPlanes = planes => patternRows.filter(p => p.planes === planes);
  const bestOf = planes => byPlanes(planes).reduce((a, b) => (b.worstGapH < a.worstGapH ? b : a));
  const worstOf = planes => byPlanes(planes).reduce((a, b) => (b.worstGapH > a.worstGapH ? b : a));
  const worstSite = best.rows.reduce((a, b) => (b[4] > a[4] ? b : a));
  $("step2Text").innerHTML = `
    <p>Two planes are too few: the ground tracks of only two planes leave wide bands of longitude unvisited for hours, and the low-latitude sites at Panama and Malacca wait up to ${fmt(bestOf(2).worstGapH, 1)} h. Each step up in plane count spreads the ground tracks more evenly in longitude. At 10 planes the phasing factor matters more than anywhere else in the grid: the worst gap ranges from ${fmt(bestOf(10).worstGapH, 1)} h at F=${bestOf(10).phasing} to ${fmt(worstOf(10).worstGapH, 1)} h at F=${worstOf(10).phasing}, because some values of F make the ground tracks of different planes repeat on top of each other and leave longitude bands unvisited.</p>
    <div class="callout"><p><strong>Use 20/${best.planes}/${best.phasing}.</strong> It has the shortest worst-case gap of all 21 patterns: ${fmt(best.worstGapH, 2)} h, at ${worstSite[0]}. With F=0 the two satellites in each plane line up with those in the neighbouring planes, so the constellation flies as two loose groups of ten. Step 4 shows that this also helps the crosslinks.</p></div>`;

  // ---------------------------------------------------------------- Step 3
  const pw = data.power;
  $("powerTable").querySelector("tbody").innerHTML = pw.budget.map(line => `<tr><td>${line.item}</td><td>${line.peakW}</td><td>${Math.round(line.duty * 100)}%</td><td>${fmt(line.peakW * line.duty, 1)}</td></tr>`).join("")
    + `<tr><td>Subtotal</td><td></td><td></td><td>${fmt(pw.subtotalW, 1)}</td></tr>`
    + `<tr class="pick"><td>Design load with ${Math.round(pw.marginFraction * 100)}% margin</td><td></td><td></td><td>${pw.designLoadW}</td></tr>`;
  $("arrayText").innerHTML = `At 500 km the orbit period is ${fmt(pw.periodMin, 1)} min. The longest eclipse, when the Sun lies in the orbit plane, is ${fmt(pw.eclipseMin, 1)} min, leaving ${fmt(pw.periodMin - pw.eclipseMin, 1)} min of sunlight. With P<sub>e</sub> = P<sub>d</sub> = ${pw.designLoadW} W, X<sub>e</sub> = ${pw.Xe} and X<sub>d</sub> = ${pw.Xd} (direct energy transfer), the arrays must deliver <strong>${Math.round(pw.arrayPowerW)} W</strong> at the end of life. Triple-junction cells convert ${Math.round(pw.cellEfficiency * 100)}% of the 1361 W/m² sunlight. After packing and temperature losses (×${pw.inherentDegradation}) and five years of radiation damage (×${pw.lifeDegradation}) that is ${fmt(pw.effectiveEfficiency * 100, 1)}%, or ${Math.round(1361 * pw.effectiveEfficiency)} W/m². The arrays therefore need <strong>${fmt(pw.arrayAreaM2, 1)} m²</strong>, as two ${fmt(pw.arrayAreaM2 / 2, 2)} m² wings on single-axis drives.`;
  $("batteryText").innerHTML = `The battery carries the full load through the eclipse: ${pw.designLoadW} W × ${fmt(pw.eclipseMin, 1)} min = ${fmt(pw.eclipseEnergyWh, 1)} Wh. A lithium-ion battery in LEO goes through about 15 eclipses a day, or 27,000 cycles in five years, and lasts that long only if each discharge stays shallow. With a ${Math.round(pw.depthOfDischarge * 100)}% depth-of-discharge limit and ${Math.round(pw.batteryDelivery * 100)}% delivery efficiency, the battery needs <strong>${pw.batteryWh} Wh</strong>.`;
  $("radiatorText").innerHTML = `All the electrical power ends up as heat in the bus. A radiator with emissivity ${pw.radiatorEmissivity} at ${fmt(pw.radiatorTempC, 0)} °C rejects εσT⁴ = ${Math.round(pw.radiatorEmissivity * 5.670374419e-8 * (pw.radiatorTempC + 273.15) ** 4)} W/m², so ${pw.designLoadW} W needs <strong>${fmt(pw.radiatorAreaM2, 2)} m²</strong>. It goes on the +Y face, which yaw steering keeps edge-on to the Sun.`;

  const sim3 = $("sim3").sim95;
  status(sim3, $("status3"));
  failed(sim3, $("status3"));
  const traces = pw.traces;
  let traceName = "operations";
  let socCursor = () => {}, tempCursor = () => {};
  function drawBus() {
    const rows = traces[traceName];
    const offset = rows[0][0];
    const span = rows[rows.length - 1][0] - offset;
    const pick = traceName === "operations" ? t => { sim3.seek(t); } : null;
    const soc = rows.map(r => [r[0] - offset, r[1] * 100]);
    const temp = rows.map(r => [r[0] - offset, r[2]]);
    const hoursLabel = v => `${Math.round(v / 3600)} h`;
    const minSoc = Math.min(...soc.map(p => p[1]));
    socCursor = lineChart($("socChart"), {
      series: [{ points: soc, color: css("--series-a") }], xMax: span, yMin: Math.min(60, Math.floor(minSoc / 10) * 10), yMax: 100,
      yTicks: Math.min(60, Math.floor(minSoc / 10) * 10) === 60 ? [60, 70, 80, 90, 100] : [40, 60, 80, 100], yLabel: v => `${v}%`,
      xTickEvery: 6 * 3600, xLabel: hoursLabel, limits: [70], onPick: pick,
    });
    const temps = temp.map(p => p[1]);
    const tMin = Math.floor(Math.min(0, ...temps) / 10) * 10, tMax = Math.ceil(Math.max(40, ...temps) / 10) * 10;
    const ticks = []; for (let v = tMin; v <= tMax; v += tMax - tMin > 50 ? 20 : 10) ticks.push(v);
    tempCursor = lineChart($("tempChart"), {
      series: [{ points: temp, color: css("--series-b") }], xMax: span, yMin: tMin, yMax: tMax, yTicks: ticks, yLabel: v => `${v} °C`,
      xTickEvery: 6 * 3600, xLabel: hoursLabel, limits: [0, 40], onPick: pick,
    });
    const settled = rows.filter(r => r[0] - offset >= 6 * 3600);
    const s = settled.length ? settled : rows;
    $("busStats").innerHTML = [
      [`${fmt(Math.min(...s.map(r => r[1])) * 100, 0)}%`, "Lowest state of charge"],
      [`${fmt(Math.min(...s.map(r => r[2])), 1)} to ${fmt(Math.max(...s.map(r => r[2])), 1)} °C`, "Bus temperature range"],
      [`${Math.round(Math.max(...s.map(r => r[3])))} W`, "Peak array output"],
      traceName === "operations" ? [`${pw.designLoadW} W`, "Constant load"] : [`${pw.raisingLoadW + (traceName === "raisingHeated" ? pw.raisingHeaterW : 0)} W + ${Math.round(Math.max(...s.map(r => r[4])))} W`, "Bus load + thruster (sunlight only)"],
    ].map(([v, k]) => `<div class="stat"><div class="v">${v}</div><div class="k">${k}</div></div>`).join("");
    document.querySelectorAll("button[data-trace]").forEach(b => b.setAttribute("aria-pressed", String(b.dataset.trace === traceName)));
    if (traceName !== "operations") { socCursor(null); tempCursor(null); }
  }
  drawBus();
  document.querySelectorAll("button[data-trace]").forEach(b => b.addEventListener("click", () => { traceName = b.dataset.trace; drawBus(); }));
  sim3.on("state", state => {
    if (traceName !== "operations") return;
    const t = state.activeCase === "operations" ? state.t : null;
    socCursor(t); tempCursor(t);
  });
  matchMedia("(prefers-color-scheme: dark)").addEventListener("change", drawBus);
  const opsSettled = traces.operations.filter(r => r[0] >= 6 * 3600);
  const raiseRows = traces.raising, heatedRows = traces.raisingHeated;
  const noXlinkLoad = Math.round((pw.subtotalW - 60) * (1 + pw.marginFraction));
  $("step3Text").innerHTML = `
    <div class="callout"><p><strong>Two ${fmt(pw.arrayAreaM2 / 2, 2)} m² wings, a ${pw.batteryWh} Wh battery and a ${fmt(pw.radiatorAreaM2, 2)} m² radiator.</strong> In operations the battery never drops below ${fmt(Math.min(...opsSettled.map(r => r[1])) * 100, 0)}% and the bus stays between ${fmt(Math.min(...opsSettled.map(r => r[2])), 0)} and ${fmt(Math.max(...opsSettled.map(r => r[2])), 0)} °C.</p></div>
    <p>The lowest charge, ${fmt(Math.min(...opsSettled.map(r => r[1])) * 100, 0)}%, is only just above the 70% target. That is expected: in early June satellite 1 spends ${fmt(percentOf(summaryValue(resultsFor("canal-watch-3-bus", "sunlight", "operations"), "Condition holds")) / 100 * pw.periodMin, 1)} of every ${fmt(pw.periodMin, 1)} min in shadow, close to the ${fmt(pw.eclipseMin, 1)} min worst case the sizing assumed. The 15% load margin is what covers peaks above the orbit average, such as a long imaging pass followed by a downlink. </p>
    <h3>Orbit raising: a cold case</h3>
    <p>During orbit raising (step 5) the imager and crosslinks are off and the bus draws only ${pw.raisingLoadW} W, while the thruster takes 200 W whenever the satellite is in sunlight. Power is not the problem: the battery dips only to ${fmt(Math.min(...raiseRows.map(r => r[1])) * 100, 0)}%. Temperature is. The thruster's power leaves in the exhaust rather than as heat in the bus, and the radiator was sized to reject ${pw.designLoadW} W. With only ${pw.raisingLoadW} W to reject, the bus cools to <strong>${fmt(Math.min(...raiseRows.map(r => r[2])), 0)} °C</strong> within a day (select "Raising, no heaters" above).</p>
    <p>The fix is ${pw.raisingHeaterW} W of heaters while the payload is off. With them the bus settles at ${fmt(Math.min(...heatedRows.filter(r => r[0] - heatedRows[0][0] >= 6 * 3600).map(r => r[2])), 0)} to ${fmt(Math.max(...heatedRows.filter(r => r[0] - heatedRows[0][0] >= 6 * 3600).map(r => r[2])), 0)} °C but the battery now dips to ${fmt(Math.min(...heatedRows.map(r => r[1])) * 100, 0)}%: in sunlight the arrays must carry ${pw.raisingLoadW + pw.raisingHeaterW} W of bus load plus the 200 W thruster, which leaves little to recharge with. That is below the 70% target, but the target exists for battery life over 27,000 operational cycles. Orbit raising lasts about three weeks, roughly 300 cycles, so a deeper discharge during that time costs very little life. Two alternatives avoid it: throttle the thruster to about 150 W, which lengthens the climb, or fit radiator louvers that close when the bus is cold, which removes the need for heater power.</p>
    <p>The crosslink terminals are the largest load. Without them the design load would fall from ${pw.designLoadW} W to ${noXlinkLoad} W, and the arrays and battery would shrink by the same ${Math.round((1 - noXlinkLoad / pw.designLoadW) * 100)}%. Step 4 decides whether they earn that.</p>`;

  // ---------------------------------------------------------------- Step 4
  const sim4 = $("sim4").sim95;
  status(sim4, $("status4"));
  failed(sim4, $("status4"));
  const caseButtons4 = document.querySelectorAll("button[data-case4]");
  caseButtons4.forEach(b => b.addEventListener("click", () => sim4.setCase(b.dataset.case4)));
  sim4.on("state", state => caseButtons4.forEach(b => b.setAttribute("aria-pressed", String(b.dataset.case4 === state.activeCase))));
  const reach = caseId => data.results["canal-watch-4-crosslinks"].filter(r => r.analysisId.startsWith("reach-") && r.caseId === caseId).map(r => ({
    sat: Number(r.analysisId.slice(6)),
    share: percentOf(summaryValue(r, "Condition holds")),
    gapH: hoursOf(summaryValue(r, "Longest gap")),
    latencyMs: parseFloat(summaryValue(r, "Mean")),
    intervals: Number(summaryValue(r, "Intervals")),
  })).sort((a, b) => a.sat - b.sat);
  const net = { down: reach("downlink-only"), cross: reach("crosslinks"), f2: reach("crosslinks-f2") };
  const mean = list => list.reduce((s, v) => s + v, 0) / list.length;
  const median = list => { const s = [...list].sort((a, b) => a - b); return (s[(s.length - 1) >> 1] + s[s.length >> 1]) / 2; };
  const mesh = resultsFor("canal-watch-4-crosslinks", "mesh", "crosslinks");
  const meshF2 = resultsFor("canal-watch-4-crosslinks", "mesh", "crosslinks-f2");
  const netRows = [
    ["Share of the day with a route to the ground (mean of 20)", v => `${fmt(mean(v.map(s => s.share)), 1)}%`],
    ["Same, worst satellite", v => `${fmt(Math.min(...v.map(s => s.share)), 1)}%`],
    ["Longest wait for a route, median satellite", v => `${fmt(median(v.map(s => s.gapH)), 2)} h`],
    ["Longest wait for a route, worst satellite", v => `${fmt(Math.max(...v.map(s => s.gapH)), 2)} h`],
    ["Mean delay along the route when there is one", v => `${fmt(mean(v.filter(s => Number.isFinite(s.latencyMs)).map(s => s.latencyMs)), 1)} ms`],
  ];
  $("netTable").querySelector("tbody").innerHTML = netRows.map(([label, f]) => `<tr><td>${label}</td><td>${f(net.down)}</td><td>${f(net.cross)}</td><td>${f(net.f2)}</td></tr>`).join("")
    + `<tr><td>All 20 satellites in one connected network</td><td>—</td><td>${fmt(percentOf(summaryValue(mesh, "Condition holds")), 1)}% of the day</td><td>${fmt(percentOf(summaryValue(meshF2, "Condition holds")), 1)}% of the day</td></tr>`
    + `<tr><td>Satellites linked to satellite 1 (mean)</td><td>—</td><td>${fmt(parseFloat(summaryValue(mesh, "Mean")), 1)}</td><td>${fmt(parseFloat(summaryValue(meshF2, "Mean")), 1)}</td></tr>`;
  function drawReach() {
    const svg = $("reachChart");
    svg.replaceChildren();
    const W = 720, H = 200, L = 40, R = 8, T = 10, B = 26;
    const n = net.cross.length, band = (W - L - R) / n, bw = band * 0.36;
    const y = v => T + (1 - v / 100) * (H - T - B);
    for (const tick of [0, 25, 50, 75, 100]) {
      el("line", { x1: L, x2: W - R, y1: y(tick), y2: y(tick), class: "gridline" }, svg);
      el("text", { x: L - 6, y: y(tick) + 4, "text-anchor": "end" }, svg).textContent = `${tick}%`;
    }
    net.cross.forEach((c, i) => {
      const d = net.down[i];
      const x0 = L + i * band + band / 2;
      el("rect", { x: x0 - bw - 1, y: y(d.share), width: bw, height: y(0) - y(d.share), rx: 2, fill: css("--series-b") }, svg).appendChild(el("title", {})).textContent = `Satellite ${d.sat}, downlink only: ${fmt(d.share, 1)}%`;
      el("rect", { x: x0 + 1, y: y(c.share), width: bw, height: y(0) - y(c.share), rx: 2, fill: css("--series-a") }, svg).appendChild(el("title", {})).textContent = `Satellite ${c.sat}, crosslinks: ${fmt(c.share, 1)}%`;
      el("text", { x: x0, y: H - 8, "text-anchor": "middle" }, svg).textContent = String(c.sat);
    });
  }
  drawReach();
  matchMedia("(prefers-color-scheme: dark)").addEventListener("change", drawReach);
  const downShare = mean(net.down.map(s => s.share)), crossShare = mean(net.cross.map(s => s.share));
  $("step4Text").innerHTML = `
    <p>Without crosslinks a satellite can see one of the three stations only ${fmt(downShare, 1)}% of the day, in passes of a few minutes. With crosslinks it has a route ${fmt(crossShare, 1)}% of the time, about ${Math.round(crossShare / downShare)} times as often, and the median satellite's longest wait drops from ${fmt(median(net.down.map(s => s.gapH)), 1)} h to ${fmt(median(net.cross.map(s => s.gapH)), 1)} h. The delay along the route, a few tens of milliseconds, is negligible next to these waits.</p>
    <p>The network is not complete. The two groups of ten satellites that 20/10/0 creates stay linked inside each group, but the groups join into one network only ${fmt(percentOf(summaryValue(mesh, "Condition holds")), 0)}% of the day. A group with no station in view has to wait, which is where the remaining ${fmt(100 - crossShare, 0)}% comes from.</p>
    <p>The phasing chosen in step 2 matters here too. The last column is 20/10/2, the second-best pattern for revisit. With F=2 the satellites in neighbouring planes are spread along the orbit instead of lined up, so they are rarely within ${data.design.islRangeKm.toLocaleString("en-US")} km of each other. On average only ${fmt(parseFloat(summaryValue(meshF2, "Mean")), 1)} satellites can reach satellite 1, against ${fmt(parseFloat(summaryValue(mesh, "Mean")), 1)} with F=0, and the share of time with a route falls to ${fmt(mean(net.f2.map(s => s.share)), 0)}%.</p>
    <div class="callout"><p><strong>Keep the crosslinks.</strong> They cost ${Math.round(60 * (1 + pw.marginFraction))} W per satellite and roughly multiply by ${Math.round(crossShare / downShare)} the time each satellite can deliver data. Closing the remaining gaps would take either a ground station in each large gap (Africa, the Americas) or more satellites per group.</p></div>`;

  // ---------------------------------------------------------------- Step 5
  const dep = data.deployment;
  const A = dep.arcs["canal-1a"], Bs = dep.arcs["canal-1b"];
  const days = s => s / 86400;
  $("phasingText").innerHTML = `Satellite A starts climbing after one day of checkout. Satellite B makes exactly the same climb, starting ${fmt(days(dep.waitS), 2)} days later. B's altitude history is A's shifted by ${fmt(days(dep.waitS), 2)} days, so over the whole deployment B spends ${fmt(days(dep.waitS), 2)} days more in the faster 450 km orbit and the same time less at 500 km. Once both have arrived, B is ahead by Δn × ${fmt(days(dep.waitS), 2)} days ≈ 180°. The generator found the delay by flying both transfers and adjusting it until the final spacing was 180°. In the simulation, A satellites are blue and B satellites orange. The spiral is satellite 1A's planned climb, blue where the thruster fires and grey where it coasts; the thrust arcs line up on the sunlit side of each orbit.`;
  const sim5 = $("sim5").sim95;
  status(sim5, $("status5"));
  failed(sim5, $("status5"));
  const spanS = dep.deploymentDays * 86400;
  const altCursor = lineChart($("altChart"), {
    series: [{ points: A.altitude, color: css("--series-a") }, { points: Bs.altitude, color: css("--series-b") }],
    xMax: spanS, yMin: 440, yMax: 510, yTicks: [450, 470, 490, 510], yLabel: v => `${v} km`,
    xTickEvery: 2 * 86400, xLabel: v => `day ${Math.round(v / 86400)}`, onPick: t => sim5.seek(t),
  });
  sim5.on("state", state => altCursor(state.t));
  sim5.on("ready", state => {
    const box = $("eventButtons");
    box.replaceChildren();
    for (const event of state.events || []) {
      const button = document.createElement("button");
      button.className = "chip";
      button.textContent = `Day ${fmt(days(event.timeOffsetS), 1)}: ${event.label}`;
      button.addEventListener("click", () => { sim5.seek(event.timeOffsetS); if (event.assetId) sim5.select(event.assetId); sim5.play(); });
      box.appendChild(button);
    }
  });
  $("deployStats").innerHTML = [
    [`${fmt(days(A.endS - A.startS), 1)} days`, "Each climb, 450 to 500 km"],
    [`${fmt(A.deltaVMps, 1)} m/s`, "Δv per satellite"],
    [`${fmt(A.propellantKg * 1000, 0)} g`, "Xenon per satellite"],
    [`${fmt(Math.abs(dep.finalSeparationDeg), 1)}°`, "Final spacing in each plane"],
  ].map(([v, k]) => `<div class="stat"><div class="v">${v}</div><div class="k">${k}</div></div>`).join("");
  const accel = dep.propulsion.electricThrustN / (dep.propulsion.dryMassKg + dep.propulsion.propellantMassKg);
  $("step5Text").innerHTML = `
    <p>The climb takes ${fmt(days(A.endS - A.startS), 1)} days even though the thruster could supply the ${fmt(A.deltaVMps, 0)} m/s in ${fmt(A.deltaVMps / accel / 86400, 1)} days of continuous firing at ${(accel * 1000).toFixed(3)} mm/s². It fires only in sunlight, which is about 60% of each orbit, and the guidance skips the parts of the orbit where thrusting does the least good. The whole constellation is in place ${fmt(days(Bs.endS), 1)} days after release, and the phasing costs no propellant beyond the climb itself: B simply starts later. Note that A is still climbing when B starts, so at that moment the two are not yet 180° apart; the spacing is complete only when B arrives.</p>
    <p>${fmt(A.propellantKg * 1000, 0)} g of the ${dep.propulsion.propellantMassKg} kg of xenon goes on deployment. The rest is for holding altitude against drag over the mission and for lowering the orbit at the end of life.</p>`;

  // ---------------------------------------------------------------- Summary
  $("summaryTable").querySelector("tbody").innerHTML = [
    ["Constellation", `Walker 20/${data.design.planes}/${data.design.phasing}, ${data.design.altitudeKm} km, ${data.design.inclinationDeg}° inclination`],
    ["Imager", `1.0 m focal length, 4.7 µm pixels, ±30° field of regard; ${fmt(chosenAlt.nadirGsdM, 2)} m GSD at nadir, ${fmt(chosenAlt.edgeGsdM, 2)} m at the edge`],
    ["Revisit, three days", `longest gap ${fmt(best.worstGapH, 2)} h (${worstSite[0]}), mean revisit ${fmt(best.meanRevisitH, 2)} h over the five sites`],
    ["Power", `${pw.designLoadW} W orbit average; ${fmt(pw.arrayAreaM2, 1)} m² arrays, ${pw.batteryWh} Wh battery`],
    ["Thermal", `${fmt(pw.radiatorAreaM2, 2)} m² radiator on +Y; ${pw.raisingHeaterW} W of heaters while the payload is off`],
    ["Network", `up to 4 optical crosslinks, ${data.design.islRangeKm.toLocaleString("en-US")} km; route to ground ${fmt(crossShare, 0)}% of the time vs ${fmt(downShare, 0)}% without`],
    ["Deployment", `${dep.dropAltitudeKm} km drop-off, 13 mN Hall thruster; in place after ${fmt(days(Bs.endS), 1)} days on ${fmt(A.propellantKg * 1000, 0)} g of xenon each`],
  ].map(([k, v]) => `<tr><td>${k}</td><td style="text-align:left;white-space:normal">${v}</td></tr>`).join("");
  $("summaryText").innerHTML = `
    <p>The steps are not independent. The crosslink result in step 4 depends on the F=0 phasing chosen in step 2, and the power budget in step 3 depends on keeping the crosslinks. A real study would loop back through them: for example, re-running step 2 with the crosslink availability as a second score, or checking whether a 5 W lower crosslink load changes the array size enough to matter.</p>
    <p>What this study leaves out: daylight and cloud (an optical imager loses about half of the looks counted here to night), drag and orbit lifetime, link budgets and data volume, and tasking conflicts when two sites compete for one satellite.</p>`;
})();
