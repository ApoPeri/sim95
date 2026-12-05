import { download, element, errorText, text } from "./dom.ts";

export function createClassicShell(signal: AbortSignal) {
  const actions = new Map<string, () => void>();
  const eventOptions = { signal };
  const footer = document.createElement("div");
  footer.className = "statusbar";
  const status = document.createElement("div");
  status.id = "classic-status";
  status.className = "statusbar-item";
  status.setAttribute("role", "status");
  const model = document.createElement("div");
  model.id = "frames-status";
  model.className = "statusbar-item";
  model.textContent = "Two-body/J2/SGP4/Numerical · WGS84 · simplified ECI/ECEF";
  model.title = "Uniform fixed-pole Earth rotation; not GCRF/ITRF. No drag, precession, nutation or terrain; J2 is secular only.";
  footer.append(status, model);
  element("main-window").append(footer);
  const report = (message: string): void => { status.textContent = message; status.title = message; };
  const attempt = (action: () => void): void => {
    try { action(); } catch (error) { report(errorText(error)); }
  };
  const bind = (id: string, action: () => void): void => {
    const node = element(id);
    node.dataset.parity = "ready";
    node.addEventListener("click", () => attempt(action), eventOptions);
  };
  const openModal = (id: string): void => {
    const modal = element(id);
    modal.style.display = "flex";
    modal.setAttribute("role", "dialog");
    modal.setAttribute("aria-modal", "true");
    modal.querySelector<HTMLElement>("button, textarea, input, [tabindex]")?.focus();
  };
  const closeMenus = (): void => {
    for (const menu of document.querySelectorAll<HTMLElement>(".menu-item.open")) {
      menu.classList.remove("open");
      menu.setAttribute("aria-expanded", "false");
    }
    for (const menu of document.querySelectorAll<HTMLElement>(".context-menu")) menu.style.display = "none";
  };
  const registerAction = (name: string, action: () => void): void => {
    actions.set(name, action);
    for (const node of document.querySelectorAll<HTMLElement>("[data-action]")) {
      if (node.dataset.action !== name) continue;
      node.dataset.parity = "ready";
      node.classList.remove("disabled");
    }
  };
  const runAction = (name: string): void => {
    const action = actions.get(name);
    if (action) attempt(action);
    else report(`Unknown command: ${name}`);
  };
  const showTab = (tab: string): void => {
    for (const node of document.querySelectorAll<HTMLElement>(".panel-tab")) {
      const active = node.dataset.tab === tab;
      node.classList.toggle("active", active);
      node.setAttribute("aria-selected", String(active));
    }
    for (const page of document.querySelectorAll<HTMLElement>(".tab-page")) page.classList.toggle("active", page.id === `tab-${tab}`);
  };
  const showResults = (title: string, body: string): void => {
    text("analysis-output", `${title}\n\n${body}`);
    text("results-modal-output", `${title}\n\n${body}`);
    openModal("results-modal");
  };
  for (const node of document.querySelectorAll<HTMLElement>(".toolbar-btn, .menu-item, .menu-dropdown-item, .context-menu-item, .panel-tab")) {
    node.tabIndex = 0;
    node.setAttribute("role", node.matches(".panel-tab") ? "tab" : "button");
    node.setAttribute("aria-label", node.title || node.childNodes[0]?.textContent?.trim() || node.textContent?.trim() || node.id);
    node.addEventListener("keydown", event => {
      if (event.target !== node || (event.key !== "Enter" && event.key !== " ")) return;
      event.preventDefault();
      event.stopPropagation();
      node.click();
    }, eventOptions);
  }
  for (const node of document.querySelectorAll<HTMLElement>(".menu-item")) {
    node.setAttribute("aria-haspopup", "true");
    node.setAttribute("aria-expanded", "false");
  }
  for (const tab of document.querySelectorAll<HTMLElement>(".panel-tab")) {
    tab.dataset.parity = "ready";
    tab.addEventListener("click", () => showTab(tab.dataset.tab!), eventOptions);
  }
  document.addEventListener("click", event => {
    if (!(event.target instanceof Element)) return;
    // Menu items, context-menu items, and plain buttons that name an action (data-action).
    const actionNode = event.target.closest<HTMLElement>(".menu-dropdown-item, .context-menu-item, button[data-action]");
    if (actionNode) {
      event.preventDefault();
      const name = actionNode.dataset.action ?? actionNode.textContent!.trim();
      const contextName = `context-${name}`;
      if (actionNode.getAttribute("aria-disabled") !== "true") runAction(actionNode.matches(".context-menu-item") && actions.has(contextName) ? contextName : name);
      closeMenus();
      return;
    }
    const menu = event.target.closest<HTMLElement>(".menu-item");
    if (menu) {
      const open = !menu.classList.contains("open");
      closeMenus();
      menu.classList.toggle("open", open);
      menu.setAttribute("aria-expanded", String(open));
      return;
    }
    closeMenus();
  }, eventOptions);
  const shortcuts: Record<string, string> = { n: "new", o: "open", s: "save", d: "duplicate", z: "undo", y: "redo", a: "selectall" };
  document.addEventListener("keydown", event => {
    if (event.key === "Escape") {
      closeMenus();
      for (const modal of document.querySelectorAll<HTMLElement>('[aria-modal="true"]')) modal.style.display = "none";
      hideTour();
      return;
    }
    const editing = event.target instanceof Element && Boolean(event.target.closest("input, textarea, select, [contenteditable=true]"));
    if (editing) return;
    const command = event.ctrlKey || event.metaKey;
    const action = command ? event.shiftKey && event.key.toLowerCase() === "z" ? "redo" : shortcuts[event.key.toLowerCase()]
      : event.key === "Delete" ? "delete" : event.key === "Home" ? "view-reset" : event.key.toLowerCase() === "g" && !event.altKey ? "view-ground" : event.key === "F1" ? "help-contents" : event.code === "Space" ? "toggle-play" : undefined;
    // An embedded view is for watching: only Space (play/pause) works there.
    if (action && document.body.classList.contains("embed") && action !== "toggle-play") return;
    if (action) { event.preventDefault(); runAction(action); }
  }, eventOptions);
  element("object-tree").addEventListener("contextmenu", event => {
    if (!(event.target instanceof Element)) return;
    event.preventDefault();
    const item = event.target.closest<HTMLElement>(".tree-item");
    // Earth and the Moon rows have no type, only their key; clicking them would move the view.
    const body = item?.dataset.key === "earth" || item?.dataset.key === "moon" ? item.dataset.key : null;
    if (!body) item?.click();
    openContextMenu(body ?? item?.dataset.type ?? "", item?.dataset.id ?? "", event.clientX, event.clientY);
  }, eventOptions);
  for (const [id, targets] of [
    ["results-modal", ["results-modal-close", "results-modal-close-btn"]],
    ["csv-modal", ["csv-modal-close", "csv-modal-close-btn"]],
    ["about-modal", ["about-modal-close", "about-modal-ok"]],
    ["tutorial-modal", ["tutorial-modal-close"]],
    ["tle-import-modal", ["tle-import-modal-close", "tle-import-cancel"]],
    ["slew-modal", ["slew-modal-close", "slew-modal-done"]],
    ["custom-vars-modal", ["custom-vars-modal-close"]],
  ] as const) {
    for (const close of targets) bind(close, () => { element(id).style.display = "none"; });
    element(id).addEventListener("click", event => { if (event.target === element(id)) element(id).style.display = "none"; }, eventOptions);
  }
  bind("results-expand-btn", () => { text("results-modal-output", element("analysis-output").textContent ?? ""); openModal("results-modal"); });
  bind("results-toggle", () => {
    const collapsed = element("results-content").style.display === "none";
    element("results-content").style.display = collapsed ? "block" : "none";
    text("results-toggle", collapsed ? "[−]" : "[+]");
  });
  // Every boxed group (fieldset) in the side-panel tabs folds from its title. The state is
  // remembered per box (tab, then legend text) so a tidy layout survives reloads.
  const FOLD_KEY = "sim95.foldedBoxes";
  let folded = new Set<string>();
  try { folded = new Set(JSON.parse(localStorage.getItem(FOLD_KEY) ?? "[]") as string[]); } catch { /* fresh layout */ }
  const saveFolded = (): void => { try { localStorage.setItem(FOLD_KEY, JSON.stringify([...folded])); } catch { /* not persisted */ } };
  for (const legend of document.querySelectorAll<HTMLLegendElement>(".tab-page fieldset > legend")) {
    const box = legend.parentElement as HTMLFieldSetElement;
    if (legend.querySelector("#results-toggle")) continue; // has its own collapse control
    const title = legend.textContent?.trim().replace(/\s+/g, " ") ?? "";
    const key = `${legend.closest(".tab-page")?.id ?? ""}/${title}`;
    const marker = document.createElement("span");
    marker.className = "fold-marker";
    marker.setAttribute("aria-hidden", "true");
    legend.prepend(marker);
    legend.classList.add("foldable");
    legend.tabIndex = 0;
    legend.setAttribute("role", "button");
    const apply = (collapsed: boolean): void => {
      box.classList.toggle("folded", collapsed);
      legend.setAttribute("aria-expanded", String(!collapsed));
      legend.title = collapsed ? `Show ${title}` : `Hide ${title}`;
      marker.textContent = collapsed ? "[+]" : "[−]";
    };
    apply(folded.has(key));
    const toggle = (): void => {
      const collapsed = !box.classList.contains("folded");
      apply(collapsed);
      if (collapsed) folded.add(key); else folded.delete(key);
      saveFolded();
    };
    legend.addEventListener("click", event => {
      // Controls inside a legend (checkboxes, buttons) keep their own behaviour.
      if (event.target instanceof Element && event.target.closest("input, select, button, a, label") && event.target !== legend) return;
      toggle();
    }, eventOptions);
    legend.addEventListener("keydown", event => {
      if (event.target !== legend || (event.key !== "Enter" && event.key !== " ")) return;
      event.preventDefault();
      toggle();
    }, eventOptions);
  }
  bind("results-modal-clear", () => { text("analysis-output", "Ready."); text("results-modal-output", "Ready."); });
  const copy = (id: string): void => {
    const failed = (error: unknown): void => report(`Could not copy: the browser blocked clipboard access (${errorText(error)}). Select the text in the box and copy it by hand.`);
    if (!navigator.clipboard?.writeText) { failed("clipboard unavailable"); return; }
    void navigator.clipboard.writeText(element(id).textContent ?? "").then(() => report("Copied to clipboard"), failed);
  };
  bind("results-modal-copy", () => copy("results-modal-output"));
  bind("csv-modal-copy", () => copy("csv-modal-output"));
  bind("csv-modal-download", () => download("analysis.csv", element("csv-modal-output").textContent ?? "", "text/csv;charset=utf-8"));
  registerAction("show-results", () => showTab("analysis"));
  registerAction("help-about", () => openModal("about-modal"));
  registerAction("help-shortcuts", () => alert("Keyboard Shortcuts:\n\nSpace - Play/Pause\nHome - Reset View\nDel - Delete selected\nCtrl+N - New scenario\nCtrl+S - Save scenario\nCtrl+O - Open scenario\nCtrl+D - Duplicate selected\nCtrl+Z / Ctrl+Y - Undo / Redo"));
  registerAction("help-contents", () => alert("oldreliable Help\n\n• Add constellations and satellites using Insert menu\n• Add ground targets to analyze coverage\n• Use Analysis menu to run contact analysis\n• Drag to rotate view, scroll to zoom\n• Use View menu to toggle axes and trails"));
  bind("btn-tutorial", () => openModal("tutorial-modal"));
  const layersButton = document.getElementById("btn-layers");
  const layersPanel = document.getElementById("layers-panel");
  if (layersButton && layersPanel) {
    const setLayersOpen = (open: boolean): void => {
      layersPanel.hidden = !open;
      layersButton.setAttribute("aria-expanded", String(open));
    };
    layersButton.addEventListener("click", () => setLayersOpen(layersPanel.hidden), eventOptions);
    document.addEventListener("pointerdown", event => {
      if (!layersPanel.hidden && !document.getElementById("layers-dropdown")?.contains(event.target as Node)) setLayersOpen(false);
    }, eventOptions);
    document.addEventListener("keydown", event => {
      if (event.key === "Escape" && !layersPanel.hidden) { setLayersOpen(false); layersButton.focus(); }
    }, eventOptions);
  }
  bind("prop-sensor-adv-custom-vars", () => openModal("custom-vars-modal"));
  const tourSteps = [
    { selector: ".toolbar", title: "Toolbar", body: "Use the toolbar for quick actions like adding a constellation, stepping time, opening analysis, and launching helpers like this tutorial.", placement: "bottom" },
    { selector: "#sidebar-pane", title: "Scenario Object Tree", body: "This tree is your main navigator. Expand a constellation to inspect its satellites, then expand a satellite to inspect its sensors.", placement: "right" },
    { selector: "#viewport-pane", title: "3D Viewport", body: "The center view is where you inspect geometry, footprints, and motion. Drag to rotate, scroll to zoom, and use the time controls to animate the scenario.", placement: "top" },
    { selector: ".panel-tabs", title: "Right-Side Tabs", body: "These tabs switch the active workspace on the right side. The Properties tab changes with your selection, while Network, Coverage, and Trails expose related tools.", placement: "left" },
    { selector: "#props-pane", title: "Active Properties Panel", body: "The right panel follows whatever you click in the object tree. Click a constellation for constellation settings, a satellite for orbit settings, or a sensor for payload settings.", placement: "left" },
    { selector: "#object-tree", title: "Suggested Workflow", body: "Try this flow: add a constellation, click it in the tree, inspect one satellite, then inspect its sensor. That sequence shows how the object tree drives the active menu.", placement: "right" },
  ] as const;
  let tourStep = -1;
  const hideTour = (): void => { element("tour-overlay").classList.remove("active"); tourStep = -1; };
  const renderTour = (): void => {
    const step = tourSteps[tourStep];
    const target = step ? document.querySelector(step.selector) : null;
    if (!step || !target) { hideTour(); return; }
    element("tour-overlay").classList.add("active");
    text("tour-callout-title", step.title);
    text("tour-callout-body", step.body);
    text("tour-progress", `Step ${tourStep + 1} of ${tourSteps.length}`);
    (element("tour-prev-btn") as HTMLButtonElement).disabled = tourStep === 0;
    text("tour-next-btn", tourStep === tourSteps.length - 1 ? "Finish" : "Next");
    const rect = target.getBoundingClientRect();
    const padding = 8;
    const highlight = element("tour-highlight");
    highlight.style.left = `${Math.max(4, rect.left - padding)}px`;
    highlight.style.top = `${Math.max(4, rect.top - padding)}px`;
    highlight.style.width = `${Math.max(24, rect.width + padding * 2)}px`;
    highlight.style.height = `${Math.max(24, rect.height + padding * 2)}px`;
    const callout = element("tour-callout");
    const box = callout.getBoundingClientRect();
    const gap = 14;
    let left = rect.right + gap;
    let top = rect.top;
    if (step.placement === "left") left = rect.left - box.width - gap;
    else if (step.placement === "top") { left = rect.left + rect.width / 2 - box.width / 2; top = rect.top - box.height - gap; }
    else if (step.placement === "bottom") { left = rect.left + rect.width / 2 - box.width / 2; top = rect.bottom + gap; }
    left = Math.max(8, Math.min(left, window.innerWidth - box.width - 8));
    top = Math.max(8, Math.min(top, window.innerHeight - box.height - 8));
    callout.style.left = `${left}px`;
    callout.style.top = `${top}px`;
  };
  const moveTour = (direction: number): void => {
    if (tourStep < 0 || tourStep + direction < 0) return;
    tourStep += direction;
    if (tourStep >= tourSteps.length) hideTour(); else renderTour();
  };
  bind("tutorial-modal-ok", () => { element("tutorial-modal").style.display = "none"; element("about-modal").style.display = "none"; tourStep = 0; renderTour(); });
  bind("tour-prev-btn", () => moveTour(-1));
  bind("tour-next-btn", () => moveTour(1));
  bind("tour-close-btn", hideTour);
  window.addEventListener("resize", () => { if (tourStep >= 0) renderTour(); }, eventOptions);
  bind("about-modal-tour", () => { element("about-modal").style.display = "none"; openModal("tutorial-modal"); });
  for (const [resizerId, panelId, minimum, maximum, direction] of [
    ["left-resizer", "sidebar-pane", 140, 320, 1], ["right-resizer", "props-pane", 200, 800, -1],
  ] as const) {
    const resizer = element(resizerId);
    const panel = element(panelId);
    let start: { x: number; width: number; pointer: number } | null = null;
    resizer.style.touchAction = "none";
    resizer.addEventListener("pointerdown", event => {
      if (event.button !== 0) return;
      event.preventDefault();
      start = { x: event.clientX, width: panel.getBoundingClientRect().width, pointer: event.pointerId };
      resizer.setPointerCapture(event.pointerId);
    }, eventOptions);
    resizer.addEventListener("pointermove", event => {
      if (!start || event.pointerId !== start.pointer) return;
      panel.style.width = `${Math.max(minimum, Math.min(maximum, start.width + direction * (event.clientX - start.x)))}px`;
    }, eventOptions);
    for (const event of ["pointerup", "pointercancel", "lostpointercapture"]) resizer.addEventListener(event, () => { start = null; }, eventOptions);
  }
  report("Ready");
  /**
   * Opens the shared context menu for a kind of item ("satellite", "constellation", "earth",
   * "moon", …). Entries marked data-for show only for those kinds and data-hide-for hide for
   * them; the menu remembers the item, and for a body a point on it when one was clicked.
   */
  function openContextMenu(type: string, id: string, clientX: number, clientY: number, place: { readonly latitudeRad: number; readonly longitudeRad: number } | null = null): void {
    closeMenus();
    const menu = element("context-menu");
    menu.dataset.targetId = id;
    menu.dataset.targetType = type;
    if (place) { menu.dataset.latitudeRad = String(place.latitudeRad); menu.dataset.longitudeRad = String(place.longitudeRad); }
    else { delete menu.dataset.latitudeRad; delete menu.dataset.longitudeRad; }
    for (const entry of menu.querySelectorAll<HTMLElement>("[data-for], [data-hide-for]")) {
      entry.hidden = entry.dataset.for !== undefined ? !entry.dataset.for.split(" ").includes(type) : entry.dataset.hideFor!.split(" ").includes(type);
    }
    menu.style.display = "block";
    menu.style.left = `${Math.max(0, Math.min(clientX, window.innerWidth - menu.offsetWidth - 4))}px`;
    menu.style.top = `${Math.max(0, Math.min(clientY, window.innerHeight - menu.offsetHeight - 4))}px`;
  }
  return { report, showResults, registerAction, showTab, runAction, bind, openModal, openContextMenu };
}
