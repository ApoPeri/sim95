// Graphical "Realtime Route" panel: the routed chain as a strip of satellite / ground
// glyphs joined by links, coloured from source to target like the 3D chain overlay.
// Names and per-hop figures appear on hover or keyboard focus instead of as text, so a
// long route stays readable in the narrow side panel. Rows wrap in a snake so the flow
// direction is never ambiguous. No three.js here: this module ships with the shell.

export const CHAIN_SOURCE_COLOR = "#2ee6ff";
export const CHAIN_TARGET_COLOR = "#ff4fd8";
// The panel sits in a white Win95 well, so it uses the classic teal → purple pair instead
// of the 3D view's bright cyan → magenta.
const PANEL_SOURCE_COLOR = "#008080";
const PANEL_TARGET_COLOR = "#800080";
const BROKEN_COLOR = "#c00000";

export type RouteNodeKind = "satellite" | "station" | "mover";

export interface RouteDiagramNode {
  readonly id: string;
  readonly name: string;
  readonly kind: RouteNodeKind;
}

export interface RouteDiagramHop {
  readonly rangeM: number;
  readonly latencyS: number;
  readonly kind: "space" | "ground";
}

export interface RouteDiagramInput {
  readonly timeUnixS: number | null;
  // Present when a path exists: nodes source first, hops[i] joins nodes[i] and nodes[i + 1].
  readonly route: { readonly nodes: readonly RouteDiagramNode[]; readonly hops: readonly RouteDiagramHop[] } | null;
  // Endpoints, shown with a broken link when there is no path.
  readonly source: RouteDiagramNode;
  readonly target: RouteDiagramNode;
  readonly onFocus?: (node: RouteDiagramNode) => void;
}

const SVG = "http://www.w3.org/2000/svg";
const SPEED_OF_LIGHT_M_S = 299_792_458;

// 24×24 glyphs, drawn with currentColor.
const GLYPHS: Record<RouteNodeKind, string> = {
  satellite: `<rect x="9" y="9" width="6" height="6" rx="1" fill="currentColor"/>
    <rect x="1" y="9.5" width="6" height="5" fill="none" stroke="currentColor" stroke-width="1.4"/>
    <rect x="17" y="9.5" width="6" height="5" fill="none" stroke="currentColor" stroke-width="1.4"/>
    <path d="M4 9.5v5M20 9.5v5M7 12h2M15 12h2M12 9V5.5" stroke="currentColor" stroke-width="1.2"/>
    <circle cx="12" cy="4.5" r="1.3" fill="currentColor"/>`,
  station: `<path d="M4.5 8.5 Q12 19 19.5 8.5 Z" fill="currentColor"/>
    <path d="M12 13.5 L15.5 5" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/>
    <circle cx="15.8" cy="4.4" r="1.4" fill="currentColor"/>
    <path d="M8.5 21.5 L12 14 L15.5 21.5 M7 21.5h10" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round" stroke-linecap="round"/>`,
  mover: `<path d="M12 2.5 L13.4 9.5 L21 12.6 V14.2 L13.4 12.6 L13 18 L15.6 20 V21.3 L12 20.3 L8.4 21.3 V20 L11 18 L10.6 12.6 L3 14.2 V12.6 L10.6 9.5 Z" fill="currentColor"/>`,
};

const KIND_LABEL: Record<RouteNodeKind, string> = { satellite: "Satellite", station: "Ground station", mover: "Mover" };

function hexToRgb(hex: string): [number, number, number] {
  const value = Number.parseInt(hex.slice(1), 16);
  return [(value >> 16) & 255, (value >> 8) & 255, value & 255];
}
const SOURCE_RGB = hexToRgb(PANEL_SOURCE_COLOR);
const TARGET_RGB = hexToRgb(PANEL_TARGET_COLOR);
function gradientColor(fraction: number): string {
  const t = Math.max(0, Math.min(1, fraction));
  const channel = (index: 0 | 1 | 2): number => Math.round(SOURCE_RGB[index] + (TARGET_RGB[index] - SOURCE_RGB[index]) * t);
  return `rgb(${channel(0)}, ${channel(1)}, ${channel(2)})`;
}

const formatKm = (meters: number): string => `${Math.round(meters / 1000).toLocaleString("en-US")} km`;
const formatMs = (seconds: number): string => `${(seconds * 1000).toFixed(seconds * 1000 < 10 ? 2 : 1)} ms`;
const latencyOf = (hop: RouteDiagramHop): number => hop.latencyS > 0 ? hop.latencyS : hop.rangeM / SPEED_OF_LIGHT_M_S;

function svg<K extends keyof SVGElementTagNameMap>(tag: K, attributes: Record<string, string | number>): SVGElementTagNameMap[K] {
  const node = document.createElementNS(SVG, tag);
  for (const [name, value] of Object.entries(attributes)) node.setAttribute(name, String(value));
  return node;
}

function chip(text: string, title: string): HTMLSpanElement {
  const node = document.createElement("span");
  node.className = "route-chip";
  node.textContent = text;
  node.title = title;
  return node;
}

interface DiagramState {
  readonly key: string;
  update(input: RouteDiagramInput): void;
}
const states = new WeakMap<HTMLElement, DiagramState>();

// Live refreshes arrive several times a second. The DOM is rebuilt only when the route's
// shape (its nodes and link kinds) or the panel width changes; otherwise the time, totals,
// hop labels and any open tooltip are updated in place so hover and focus survive.
export function renderRouteDiagram(container: HTMLElement, input: RouteDiagramInput): void {
  // The SVG is sized from the panel, so it must never widen the panel itself (see
  // .route-diagram's inline-size containment), or each refresh would grow it again.
  const width = Math.max(160, Math.floor(container.clientWidth) - 16 || 240);
  const key = [width, input.route ? input.route.nodes.map(node => `${node.kind}:${node.id}`).join(",") + "|" + input.route.hops.map(hop => hop.kind).join(",") : `none:${input.source.id}:${input.target.id}`].join("#");
  const previous = states.get(container);
  if (previous && previous.key === key && container.querySelector(".route-svg")) { previous.update(input); return; }
  buildRouteDiagram(container, input, width, key);
}

function buildRouteDiagram(container: HTMLElement, initial: RouteDiagramInput, width: number, key: string): void {
  let input = initial;
  container.replaceChildren();
  container.classList.add("route-diagram");

  const header = document.createElement("div");
  header.className = "route-header";
  const time = document.createElement("time");
  time.className = "route-time";
  header.append(time);
  const setTime = (): void => {
    if (input.timeUnixS === null) { time.textContent = ""; return; }
    const iso = new Date(input.timeUnixS * 1000).toISOString();
    time.dateTime = iso;
    time.textContent = `${iso.slice(11, 19)} UTC`;
  };
  setTime();
  container.append(header);

  const route = input.route;
  const nodes = route?.nodes ?? [input.source, input.target];
  const hops = (): readonly RouteDiagramHop[] => input.route?.hops ?? [];

  const hopChip = chip("", "");
  const kmChip = chip("", "Total path length");
  const msChip = chip("", "One-way light time");
  const setStats = (): void => {
    const list = hops();
    const isl = list.filter(hop => hop.kind === "space").length;
    hopChip.textContent = `${list.length} hop${list.length === 1 ? "" : "s"}`;
    hopChip.title = `${isl} inter-satellite, ${list.length - isl} ground`;
    kmChip.textContent = formatKm(list.reduce((sum, hop) => sum + hop.rangeM, 0));
    msChip.textContent = formatMs(list.reduce((sum, hop) => sum + latencyOf(hop), 0));
  };
  if (route) {
    const stats = document.createElement("div");
    stats.className = "route-stats";
    stats.append(hopChip, kmChip, msChip);
    container.append(stats);
    setStats();
  }

  // Snake layout: as many glyphs per row as fit, alternate rows run right to left.
  // Small glyphs so typical routes fit one or two rows of the side panel.
  const pad = 12;
  const pitch = 32;
  const rowHeight = 32;
  const columns = Math.max(2, Math.floor((width - 2 * pad) / pitch) + 1);
  const used = Math.min(columns, nodes.length);
  const span = used > 1 ? Math.min(pitch, (width - 2 * pad) / (used - 1)) : 0;
  const left = (width - span * (used - 1)) / 2;
  const rows = Math.ceil(nodes.length / columns);
  const height = rows * rowHeight - 2;
  const position = (index: number): [number, number] => {
    const row = Math.floor(index / columns);
    const column = index % columns;
    const slot = row % 2 === 0 ? column : columns - 1 - column;
    const x = rows === 1 ? left + slot * span : pad + slot * ((width - 2 * pad) / (columns - 1));
    return [x, 14 + row * rowHeight];
  };

  const figure = svg("svg", { width, height, viewBox: `0 0 ${width} ${height}`, role: "img", "aria-label": route ? `Route: ${nodes.map(node => node.name).join(" to ")}` : `No path from ${input.source.name} to ${input.target.name}` });
  figure.classList.add("route-svg");
  const linkLayer = svg("g", {});
  const nodeLayer = svg("g", {});
  figure.append(linkLayer, nodeLayer);

  const tip = document.createElement("div");
  tip.className = "route-tip";
  tip.hidden = true;
  let openTip: (() => void) | null = null;
  const showTip = (anchor: [number, number], title: string, lines: readonly string[]): void => {
    const heading = document.createElement("strong");
    heading.textContent = title;
    tip.replaceChildren(heading, ...lines.map(line => { const row = document.createElement("div"); row.textContent = line; return row; }));
    tip.hidden = false;
    const svgBox = figure.getBoundingClientRect();
    const hostBox = container.getBoundingClientRect();
    const x = svgBox.left - hostBox.left + anchor[0];
    const y = svgBox.top - hostBox.top + anchor[1] + 14;
    tip.style.left = `${Math.max(2, Math.min(x - tip.offsetWidth / 2, container.clientWidth - tip.offsetWidth - 2))}px`;
    tip.style.top = `${y}px`;
  };
  const hideTip = (): void => { tip.hidden = true; openTip = null; };
  const hopLabels: SVGTextElement[] = [];

  const fraction = (index: number): number => nodes.length > 1 ? index / (nodes.length - 1) : 0;

  // Links.
  if (route) {
    hops().forEach((hop, index) => {
      const [x1, y1] = position(index);
      const [x2, y2] = position(index + 1);
      const gradientId = `route-grad-${index}-${Math.random().toString(36).slice(2, 7)}`;
      const gradient = svg("linearGradient", { id: gradientId, gradientUnits: "userSpaceOnUse", x1, y1, x2, y2 });
      gradient.append(svg("stop", { offset: 0, "stop-color": gradientColor(fraction(index)) }), svg("stop", { offset: 1, "stop-color": gradientColor(fraction(index + 1)) }));
      linkLayer.append(gradient);
      // Row changes bend around the end of the row.
      const sameRow = y1 === y2;
      const bulge = x1 > width / 2 ? 12 : -12;
      const d = sameRow ? `M${x1} ${y1} L${x2} ${y2}` : `M${x1} ${y1} C${x1 + bulge} ${y1}, ${x2 + bulge} ${y2}, ${x2} ${y2}`;
      const line = svg("path", { d, fill: "none", stroke: `url(#${gradientId})`, "stroke-width": 1.5, ...(hop.kind === "ground" ? { "stroke-dasharray": "5 3" } : {}) });
      line.classList.add("route-link");
      // A flowing dash shows direction of travel.
      const flow = svg("path", { d, fill: "none", stroke: "#000", "stroke-width": 2, "stroke-dasharray": "2 10", opacity: 0.55 });
      flow.classList.add("route-flow");
      const hit = svg("path", { d, fill: "none", stroke: "transparent", "stroke-width": 10 });
      hit.style.cursor = "help";
      const mid: [number, number] = sameRow ? [(x1 + x2) / 2, y1] : [x1 + bulge * 0.75, (y1 + y2) / 2];
      const lines = (): string[] => {
        const current = hops()[index] ?? hop;
        return [`${nodes[index]!.name} → ${nodes[index + 1]!.name}`, `${formatKm(current.rangeM)} · ${formatMs(latencyOf(current))}`];
      };
      const open = (): void => { showTip(mid, hop.kind === "space" ? "Inter-satellite link" : "Ground link", lines()); openTip = open; };
      hit.addEventListener("pointerenter", open);
      hit.addEventListener("pointerleave", hideTip);
      linkLayer.append(line, flow, hit);
      if (sameRow && span >= 50) {
        const label = svg("text", { x: mid[0], y: y1 + 27, "text-anchor": "middle" });
        label.classList.add("route-hop-label");
        label.dataset.hop = String(index);
        hopLabels.push(label);
        linkLayer.append(label);
      }
    });
  } else {
    const [x1, y1] = position(0);
    const [x2, y2] = position(1);
    linkLayer.append(svg("path", { d: `M${x1 + 11} ${y1} L${x2 - 11} ${y2}`, stroke: BROKEN_COLOR, "stroke-width": 1.5, "stroke-dasharray": "4 3", fill: "none" }));
    const mx = (x1 + x2) / 2;
    const cross = svg("path", { d: `M${mx - 5} ${y1 - 5} L${mx + 5} ${y1 + 5} M${mx + 5} ${y1 - 5} L${mx - 5} ${y1 + 5}`, stroke: BROKEN_COLOR, "stroke-width": 2 });
    linkLayer.append(cross);
  }

  // Nodes.
  nodes.forEach((node, index) => {
    const [x, y] = position(index);
    const isEndpoint = index === 0 || index === nodes.length - 1;
    const color = route ? gradientColor(fraction(index)) : index === 0 ? PANEL_SOURCE_COLOR : PANEL_TARGET_COLOR;
    const group = svg("g", { transform: `translate(${x} ${y})`, tabindex: 0, role: "button", "aria-label": `${KIND_LABEL[node.kind]} ${node.name}` });
    group.classList.add("route-node");
    group.style.color = color;
    const radius = isEndpoint ? 9 : 8;
    if (isEndpoint) group.append(svg("circle", { r: radius + 2, fill: "none", stroke: color, "stroke-width": 1 }));
    group.append(svg("circle", { r: radius, class: "route-badge", stroke: color, "stroke-width": 1.5 }));
    const scale = (radius * 1.3) / 24;
    const glyph = svg("g", { transform: `translate(${-12 * scale} ${-12 * scale}) scale(${scale})` });
    glyph.innerHTML = GLYPHS[node.kind];
    group.append(glyph);
    const title = svg("title", {});
    title.textContent = `${node.name} (${KIND_LABEL[node.kind]})`;
    group.append(title);
    const role = !route ? (index === 0 ? "Source" : "Target") : index === 0 ? "Source" : index === nodes.length - 1 ? "Destination" : `Relay ${index} of ${nodes.length - 2}`;
    const show = (): void => {
      const lines = [`${KIND_LABEL[node.kind]} · ${role}`];
      const next = hops()[index];
      if (route && next) lines.push(`Next: ${nodes[index + 1]!.name}, ${formatKm(next.rangeM)}`);
      showTip([x, y], node.name, lines);
      openTip = show;
    };
    group.addEventListener("pointerenter", show);
    group.addEventListener("focus", show);
    group.addEventListener("pointerleave", hideTip);
    group.addEventListener("blur", hideTip);
    if (initial.onFocus) {
      group.style.cursor = "pointer";
      const focus = (): void => input.onFocus?.(node);
      group.addEventListener("click", focus);
      group.addEventListener("keydown", event => { if (event.key === "Enter" || event.key === " ") { event.preventDefault(); focus(); } });
    }
    nodeLayer.append(group);
  });

  const stage = document.createElement("div");
  stage.className = "route-stage";
  stage.append(figure);
  container.append(stage, tip);

  const legend = document.createElement("div");
  legend.className = "route-legend";
  legend.innerHTML = route
    ? `<span><svg width="22" height="6"><line x1="1" y1="3" x2="21" y2="3" stroke="#404040" stroke-width="1.5"/></svg>ISL</span><span><svg width="22" height="6"><line x1="1" y1="3" x2="21" y2="3" stroke="#404040" stroke-width="1.5" stroke-dasharray="5 3"/></svg>Ground</span><span class="route-legend-hint">${span >= 50 ? "km per hop · " : ""}hover for names</span>`
    : `<span class="route-legend-hint">No path over the drawn links right now. Hover the ends for names.</span>`;
  container.append(legend);

  const setHopLabels = (): void => {
    for (const label of hopLabels) {
      const hop = hops()[Number(label.dataset.hop)];
      label.textContent = hop ? Math.round(hop.rangeM / 1000).toLocaleString("en-US") : "";
    }
  };
  setHopLabels();
  states.set(container, {
    key,
    update(next) {
      input = next;
      setTime();
      if (route) { setStats(); setHopLabels(); }
      openTip?.();
    },
  });
}
