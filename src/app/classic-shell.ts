import { isSimple } from "./detail-level.ts";
import { createDialogs } from "./dialogs.ts";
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
  model.dataset.advanced = "";
  model.textContent = "Two-body/J2/SGP4/Numerical · WGS84 · simplified ECI/ECEF";
  model.title = "Uniform Earth rotation: no precession, nutation or terrain; J2 is secular only";
  footer.append(status, model);
  element("main-window").append(footer);
  const hint = document.createElement("div");
  hint.className = "statusbar-item status-hint";
  hint.hidden = true;
  status.after(hint);
  const report = (message: string): void => { hint.hidden = true; status.textContent = message; status.title = message; };
  // Keep transient help separate from the live region and the last operation's result.
  const showHint = (event: Event): void => {
    const target = event.target instanceof Element ? event.target.closest<HTMLElement>(".tree-item, .toolbar [title], .form-group [title], .panel-tab") : null;
    const help = target?.matches(".tree-item") ? "Right-click for actions" : target?.title;
    hint.hidden = !help;
    hint.textContent = help ?? "";
  };
  document.addEventListener("pointerover", showHint, eventOptions);
  document.addEventListener("focusin", showHint, eventOptions);
  document.addEventListener("pointerout", event => { if (!event.relatedTarget) hint.hidden = true; }, eventOptions);
  const attempt = (action: () => void): void => {
    try { action(); } catch (error) { report(errorText(error)); }
  };
  const bind = (id: string, action: () => void): void => {
    const node = element(id);
    node.dataset.parity = "ready";
    node.addEventListener("click", () => attempt(action), eventOptions);
  };
  const dialogs = createDialogs(eventOptions.signal);
  const openModal = (id: string): void => {
    dialogs.open(element(id));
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
  const setPane = (id: string, open: boolean): void => {
    const toggle = element(id);
    element(toggle.getAttribute("aria-controls")!).hidden = !open;
    toggle.setAttribute("aria-expanded", String(open));
  };
  for (const id of ["btn-toggle-tree", "btn-toggle-properties"]) {
    bind(id, () => setPane(id, element(id).getAttribute("aria-expanded") !== "true"));
  }
  const focusMode = (on: boolean): void => {
    document.body.classList.toggle("focus-mode", on);
    const button = element("btn-focus");
    button.setAttribute("aria-pressed", String(on));
    button.textContent = on ? "Exit Focus" : "Focus";
    button.title = on ? "Show panels (Esc)" : "Hide panels (F)";
    if (on) button.focus();
  };
  registerAction("view-focus", () => focusMode(!document.body.classList.contains("focus-mode")));
  // The title-bar buttons: minimize clears the workbench away, maximize drops the desktop margin.
  const MAXIMIZED_KEY = "sim95.maximized";
  const maximize = (on: boolean): void => {
    document.body.classList.toggle("maximized", on);
    const button = element("btn-window-maximize");
    button.setAttribute("aria-label", on ? "Restore" : "Maximize");
    button.title = on ? "Restore" : "Maximize";
  };
  let startMaximized = false;
  try { startMaximized = localStorage.getItem(MAXIMIZED_KEY) === "1"; } catch { /* default size */ }
  maximize(startMaximized);
  const toggleMaximized = (): void => {
    const on = !document.body.classList.contains("maximized");
    maximize(on);
    try { localStorage.setItem(MAXIMIZED_KEY, on ? "1" : "0"); } catch { /* this session only */ }
  };
  bind("btn-window-minimize", () => runAction("view-focus"));
  bind("btn-window-maximize", toggleMaximized);
  bind("btn-window-close", () => runAction("exit"));
  document.querySelector("#main-window > .window-titlebar")?.addEventListener("dblclick", event => {
    if (event.target instanceof Element && !event.target.closest(".window-btn")) toggleMaximized();
  }, eventOptions);
  const showTab = (tab: string): void => {
    if (!document.body.classList.contains("focus-mode")) setPane("btn-toggle-properties", true);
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
  // Arrow keys go along the menu bar, a menu and the tabs.
  document.addEventListener("keydown", event => {
    const node = event.target instanceof Element ? event.target.closest<HTMLElement>(".menu-item, .menu-dropdown-item, .context-menu-item, .panel-tab") : null;
    if (!node || event.ctrlKey || event.metaKey || event.altKey || !/^(Arrow(Up|Down|Left|Right)|Home|End)$/.test(event.key)) return;
    const seen = (nodes: Iterable<HTMLElement>) => [...nodes].filter(item => item.getClientRects().length > 0 && !item.classList.contains("disabled") && item.getAttribute("aria-disabled") !== "true");
    const step = (nodes: readonly HTMLElement[], from: HTMLElement, by: number) => nodes[(nodes.indexOf(from) + by + nodes.length) % nodes.length];
    const along = event.key === "ArrowRight" ? 1 : event.key === "ArrowLeft" ? -1 : 0, down = event.key === "ArrowDown" ? 1 : event.key === "ArrowUp" ? -1 : 0;
    const bar = node.closest<HTMLElement>(".menu-item"), open = (menu: HTMLElement) => { closeMenus(); menu.classList.add("open"); menu.setAttribute("aria-expanded", "true"); };
    if (node.matches(".panel-tab")) {
      const tab = along ? step(seen(document.querySelectorAll<HTMLElement>(".panel-tab")), node, along) : undefined;
      if (!tab) return;
      tab.click(); tab.focus();
    } else if (bar && along) {
      const next = step(seen(document.querySelectorAll<HTMLElement>(".menu-item")), bar, along)!;
      if (bar.classList.contains("open")) open(next);
      (node === bar ? next : seen(next.querySelectorAll<HTMLElement>(".menu-dropdown-item"))[0] ?? next).focus();
    } else if (!along) {
      if (node === bar && down) open(bar);
      const items = seen((node.closest(".context-menu") ?? bar!).querySelectorAll<HTMLElement>(".menu-dropdown-item, .context-menu-item"));
      (event.key === "Home" || node === bar && down > 0 ? items[0] : event.key === "End" || node === bar ? items.at(-1) : step(items, node, down))?.focus();
    }
    event.preventDefault();
    event.stopImmediatePropagation();
  }, eventOptions);
  for (const node of document.querySelectorAll<HTMLElement>(".menu-item")) {
    node.setAttribute("aria-haspopup", "true");
    node.setAttribute("aria-expanded", "false");
    // With one menu open, sliding along the bar opens its neighbours.
    node.addEventListener("pointerenter", event => {
      if (event.pointerType !== "mouse" || node.classList.contains("open") || !document.querySelector(".menu-item.open")) return;
      closeMenus();
      node.classList.add("open");
      node.setAttribute("aria-expanded", "true");
    }, eventOptions);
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
      if (actionNode.getAttribute("aria-disabled") !== "true") runAction(name);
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
  const shortcuts: Record<string, string> = { o: "open", s: "save", d: "duplicate", z: "undo", y: "redo", a: "selectall" };
  document.addEventListener("keydown", event => {
    if (event.key === "Escape") {
      // One thing at a time, the newest first.
      const menu = document.querySelector<HTMLElement>(".menu-item.open"), menus = menu !== null || [...document.querySelectorAll<HTMLElement>(".context-menu")].some(node => node.style.display === "block");
      closeMenus();
      if (menu?.contains(document.activeElement)) menu.focus();
      if (menus || dialogs.closeTop()) { event.stopImmediatePropagation(); return; }
      if (tourStep >= 0) hideTour();
      else if (document.body.classList.contains("focus-mode")) focusMode(false);
      return;
    }
    const editing = event.target instanceof Element && Boolean(event.target.closest("input, textarea, select, [contenteditable=true]"));
    if (editing) return;
    if (event.code === "Space" && event.target instanceof HTMLButtonElement) return;
    const command = event.ctrlKey || event.metaKey;
    if (!command && !event.altKey && event.key.toLowerCase() === "f" && !document.fullscreenElement && !document.body.classList.contains("embed")) {
      if (!event.repeat) runAction("view-focus");
      return;
    }
    const action = command ? event.shiftKey && event.key.toLowerCase() === "z" ? "redo" : shortcuts[event.key.toLowerCase()]
      : event.key === "Delete" || event.key === "Backspace" ? "delete" : event.key === "Home" ? "view-reset" : event.key.toLowerCase() === "g" && !event.altKey ? "view-ground" : event.key === "F1" ? "help-shortcuts" : event.code === "Space" ? "toggle-play" : undefined;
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
    const type = body ?? (item?.dataset.type === "root" ? item.dataset.key : item?.dataset.type) ?? "blank";
    openContextMenu(type, item?.dataset.id ?? "", event.clientX, event.clientY);
  }, eventOptions);
  for (const [id, targets] of [
    ["results-modal", ["results-modal-close", "results-modal-close-btn"]],
    ["csv-modal", ["csv-modal-close", "csv-modal-close-btn"]],
    ["about-modal", ["about-modal-close", "about-modal-ok"]],
    ["shortcuts-modal", ["shortcuts-modal-close"]],
    ["tle-import-modal", ["tle-import-modal-close", "tle-import-cancel"]],
    ["slew-modal", ["slew-modal-close", "slew-modal-done"]],
    ["custom-vars-modal", ["custom-vars-modal-close"]],
    ["imaging-modal", ["imaging-modal-close"]],
    ["sweep-modal", ["sweep-modal-close"]],
  ] as const) {
    for (const close of targets) bind(close, () => { element(id).style.display = "none"; });
    // A click beside the window, but not the end of a drag that began in it.
    let beside = false;
    element(id).addEventListener("pointerdown", event => { beside = event.target === element(id); }, eventOptions);
    element(id).addEventListener("click", event => { if (beside && event.target === element(id)) element(id).style.display = "none"; }, eventOptions);
  }
  bind("results-expand-btn", () => { text("results-modal-output", element("analysis-output").textContent ?? ""); openModal("results-modal"); });
  // Every boxed group (fieldset) in the side-panel tabs folds from its title. The state is
  // remembered per box (tab, then legend text) so a tidy layout survives reloads.
  const FOLD_KEY = "sim95.foldedBoxes";
  let folded = new Set<string>();
  let freshLayout = true;
  try {
    const saved = localStorage.getItem(FOLD_KEY);
    if (saved !== null) { folded = new Set(JSON.parse(saved) as string[]); freshLayout = false; }
  } catch { /* fresh layout */ }
  const saveFolded = (): void => { try { localStorage.setItem(FOLD_KEY, JSON.stringify([...folded])); } catch { /* not persisted */ } };
  for (const legend of document.querySelectorAll<HTMLLegendElement>(".tab-page fieldset > legend")) {
    const box = legend.parentElement as HTMLFieldSetElement;
    const title = legend.textContent?.trim().replace(/\s+/g, " ") ?? "";
    const key = `${legend.closest(".tab-page")?.id ?? ""}/${title}`;
    if (freshLayout && box.hasAttribute("data-fold-default")) folded.add(key);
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
      marker.textContent = collapsed ? "+" : "−";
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
  bind("results-modal-clear", () => { text("analysis-output", "No results yet."); text("results-modal-output", "No results yet."); });
  const copy = (id: string): void => {
    const failed = (error: unknown): void => report(`Could not copy (${errorText(error)}). Select the text and copy it by hand.`);
    if (!navigator.clipboard?.writeText) { failed("clipboard unavailable"); return; }
    void navigator.clipboard.writeText(element(id).textContent ?? "").then(() => report("Copied"), failed);
  };
  bind("results-modal-copy", () => copy("results-modal-output"));
  bind("csv-modal-copy", () => copy("csv-modal-output"));
  bind("csv-modal-download", () => download("analysis.csv", element("csv-modal-output").textContent ?? "", "text/csv;charset=utf-8"));
  registerAction("show-results", () => showTab("analysis"));
  registerAction("help-about", () => openModal("about-modal"));
  // Shortcuts are written for the reader's own keyboard, in the menus and in the list.
  const mac = /Mac|iPhone|iPad/.test(navigator.platform);
  const keyText = (keys: string): string => mac ? keys.replace(/Ctrl\+/g, "⌘").replace(/\bDel\b/, "⌫") : keys;
  for (const node of document.querySelectorAll<HTMLElement>(".menu-dropdown-item .shortcut")) node.textContent = keyText(node.textContent ?? "");
  element<HTMLTableElement>("shortcuts-table").append(...([
    ["Space", "Play / pause"], ["Home", "Reset view"], ["F", "Hide panels"], ["G", "Ground view"], ["Del", "Delete"],
    ["Ctrl+D", "Duplicate"], ["Ctrl+A", "Select all"], ["Ctrl+Z", "Undo"], ["Ctrl+Y", "Redo"], ["Ctrl+O", "Open"], ["Ctrl+S", "Save"], ["Esc", "Close"],
  ] as const).map(([keys, label]) => {
    const row = document.createElement("tr");
    const key = document.createElement("th");
    key.scope = "row";
    key.textContent = keyText(keys);
    row.append(key);
    row.insertCell().textContent = label;
    return row;
  }));
  registerAction("help-shortcuts", () => openModal("shortcuts-modal"));
  const welcome = element("getting-started");
  registerAction("getting-started", () => { setPane("btn-toggle-tree", true); welcome.hidden = false; });
  bind("close-start", () => {
    welcome.hidden = true;
    try { localStorage.setItem("sim95.welcomeDismissed", "1"); } catch { /* session only */ }
  });
  welcome.addEventListener("click", event => {
    if (event.target instanceof Element && event.target.closest('[data-action^="scenario:"], [data-action^="start:"]')) welcome.hidden = true;
  }, eventOptions);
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
  const allTourSteps = [
    { selector: ".toolbar", title: "Toolbar", body: "Add objects, run the clock, open analysis.", placement: "bottom" },
    { selector: "#sidebar-pane", title: "Objects", body: "Click to select, right-click for actions.", placement: "right" },
    { selector: "#viewport-pane", title: "3D view", body: "Drag to rotate, scroll to zoom. Right-click the globe to add something there.", placement: "top" },
    { selector: "#props-pane", title: "Properties", body: "Edits to the selected object apply as you make them.", placement: "left" },
    { selector: ".panel-tabs", title: "Tabs", body: "Links, analysis, trails and reports.", placement: "left", advanced: true },
    { selector: "#btn-focus", title: "Focus", body: "Hides the panels (F). Esc brings them back.", placement: "bottom" },
  ] as const;
  let tourSteps: readonly (typeof allTourSteps)[number][] = allTourSteps;
  let tourStep = -1;
  const hideTour = (): void => { element("tour-overlay").classList.remove("active"); tourStep = -1; };
  const renderTour = (): void => {
    const step = tourSteps[tourStep];
    const target = step ? document.querySelector(step.selector) : null;
    if (!step || !target) { hideTour(); return; }
    element("tour-overlay").classList.add("active");
    if (window.matchMedia("(max-width: 980px)").matches) target.scrollIntoView({ block: "center" });
    text("tour-callout-title", step.title);
    text("tour-callout-body", step.body);
    text("tour-progress", `${tourStep + 1} / ${tourSteps.length}`);
    (element("tour-prev-btn") as HTMLButtonElement).disabled = tourStep === 0;
    text("tour-next-btn", tourStep === tourSteps.length - 1 ? "Done" : "Next");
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
  const startTour = (): void => {
    setPane("btn-toggle-tree", true);
    setPane("btn-toggle-properties", true);
    tourSteps = allTourSteps.filter(step => !("advanced" in step) || !isSimple());
    tourStep = 0;
    renderTour();
    element("tour-next-btn").focus();
  };
  registerAction("tour", startTour);
  bind("btn-tutorial", startTour);
  bind("start-tour", startTour);
  bind("tour-prev-btn", () => moveTour(-1));
  bind("tour-next-btn", () => moveTour(1));
  bind("tour-close-btn", hideTour);
  window.addEventListener("resize", () => { if (tourStep >= 0) renderTour(); }, eventOptions);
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
   * "moon", a tree folder's key, "blank", …). Each entry's data-for lists the kinds it shows for;
   * the menu remembers the item, and for a body a point on it when one was clicked.
   */
  function openContextMenu(type: string, id: string, clientX: number, clientY: number, place: { readonly latitudeRad: number; readonly longitudeRad: number } | null = null): void {
    closeMenus();
    const menu = element("context-menu");
    menu.dataset.targetId = id;
    menu.dataset.targetType = type;
    if (place) { menu.dataset.latitudeRad = String(place.latitudeRad); menu.dataset.longitudeRad = String(place.longitudeRad); }
    else { delete menu.dataset.latitudeRad; delete menu.dataset.longitudeRad; }
    let any = false;
    for (const entry of menu.querySelectorAll<HTMLElement>("[data-for]")) {
      entry.hidden = !entry.dataset.for!.split(" ").includes(type);
      any ||= !entry.hidden;
    }
    if (!any) return;
    menu.style.display = "block";
    menu.style.left = `${Math.max(0, Math.min(clientX, window.innerWidth - menu.offsetWidth - 4))}px`;
    menu.style.top = `${Math.max(0, Math.min(clientY, window.innerHeight - menu.offsetHeight - 4))}px`;
  }
  return { report, showResults, registerAction, showTab, runAction, bind, openModal, openContextMenu };
}
