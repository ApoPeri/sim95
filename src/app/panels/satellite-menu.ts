import { createDefaultBus } from "../../core/spacecraft/bus.ts";
import type { SatelliteAsset } from "../../core/types.ts";
import type { ClassicContext } from "../classic-context.ts";
import { element } from "../dom.ts";
import type { OrbitViewer } from "../viewer/viewer.ts";

// Right-click menu for one satellite, opened from its marker in the 3D view or its row in
// the object tree. Opening it selects the satellite, so the shared commands (rename, add
// sensor, duplicate, delete) and the selected-satellite display options (3D model,
// attitude rings) act on it.

type Item =
  | { readonly kind: "title"; readonly label: string }
  | { readonly kind: "separator" }
  | { readonly kind: "action"; readonly label: string; readonly action: string; readonly checked?: boolean; readonly disabled?: boolean; readonly title?: string };

export function initSatelliteMenu(context: ClassicContext, getViewer: () => OrbitViewer | undefined): void {
  const options = { signal: context.signal };
  const menu = document.createElement("div");
  menu.className = "context-menu satellite-menu";
  menu.id = "satellite-context-menu";
  menu.setAttribute("role", "menu");
  document.body.append(menu);
  context.signal.addEventListener("abort", () => menu.remove(), { once: true });
  const colorInput = document.createElement("input");
  colorInput.type = "color";
  colorInput.hidden = true;
  menu.after(colorInput);
  context.signal.addEventListener("abort", () => colorInput.remove(), { once: true });

  let satelliteId: string | null = null;
  const satellite = (): SatelliteAsset => {
    const asset = context.getMission().satellites.find(item => item.id === satelliteId);
    if (!asset) throw new RangeError("That satellite is no longer in the scenario");
    return asset;
  };
  const replace = (asset: SatelliteAsset, message: string): void => {
    const mission = context.getMission();
    context.commitMission({ ...mission, satellites: mission.satellites.map(item => item.id === asset.id ? asset : item) }, message);
  };
  const checkbox = (id: string): HTMLInputElement | null => {
    const node = document.getElementById(id);
    return node instanceof HTMLInputElement ? node : null;
  };
  const isChecked = (id: string): boolean => checkbox(id)?.checked ?? false;
  const setChecked = (id: string, on: boolean): void => {
    const box = checkbox(id);
    if (!box || box.checked === on) return;
    box.checked = on;
    box.dispatchEvent(new Event("change", { bubbles: true }));
  };
  const toggle = (id: string): void => setChecked(id, !isChecked(id));

  const actions: Record<string, () => void> = {
    "satmenu-focus": () => context.focusAsset("satellite", satellite().id),
    "satmenu-properties": () => context.showTab("properties"),
    "satmenu-model": () => {
      const asset = satellite();
      if (!asset.bus) { replace({ ...asset, bus: createDefaultBus() }, `Added a spacecraft bus to ${asset.name}`); setChecked("show-model", true); return; }
      toggle("show-model");
    },
    "satmenu-rings": () => {
      const asset = satellite();
      if (!asset.bus) replace({ ...asset, bus: createDefaultBus() }, `Added a spacecraft bus to ${asset.name}`);
      const on = !(isChecked("show-model") && isChecked("show-rings"));
      if (on) setChecked("show-model", true);
      setChecked("show-rings", on);
    },
    "satmenu-reset-attitude": () => {
      const asset = satellite();
      if (!asset.bus) return;
      const { attitudeOffset: _offset, ...bus } = asset.bus;
      replace({ ...asset, bus }, `Attitude offset cleared on ${asset.name}`);
    },
    "satmenu-orbit-handles": () => toggle("show-orbit-handles"),
    "satmenu-sensors": () => toggle("show-sensors"),
    "satmenu-trails": () => toggle("show-trails"),
    "satmenu-names": () => toggle("show-names"),
    "satmenu-color": () => {
      colorInput.value = /^#[0-9a-f]{6}$/i.test(satellite().color) ? satellite().color : "#ffffff";
      colorInput.click();
    },
  };
  for (const [name, action] of Object.entries(actions)) context.registerAction(name, action);
  colorInput.addEventListener("change", () => {
    try {
      const asset = satellite();
      replace({ ...asset, color: colorInput.value }, `${asset.name} colour set to ${colorInput.value}`);
    } catch (error) { context.report(error instanceof Error ? error.message : String(error)); }
  }, options);

  const items = (asset: SatelliteAsset): Item[] => {
    const offset = asset.bus?.attitudeOffset;
    const modelOn = Boolean(asset.bus) && isChecked("show-model");
    return [
      { kind: "title", label: asset.name },
      { kind: "action", label: "Focus Camera", action: "satmenu-focus" },
      { kind: "action", label: "Properties", action: "satmenu-properties" },
      { kind: "separator" },
      asset.bus
        ? { kind: "action", label: "3D Model", action: "satmenu-model", checked: modelOn }
        : { kind: "action", label: "Add Spacecraft Bus (3D Model)", action: "satmenu-model", title: "Gives this satellite the default bus so its 3D model and attitude rings can be shown" },
      { kind: "action", label: "Attitude Rings", action: "satmenu-rings", checked: modelOn && isChecked("show-rings") },
      ...(asset.ephemeris ? [] : [{ kind: "action", label: "Orbit Handles", action: "satmenu-orbit-handles", checked: isChecked("show-orbit-handles") } as const]),
      ...(offset && (offset.azimuthRad !== 0 || offset.elevationRad !== 0) ? [{ kind: "action", label: "Reset Attitude Offset", action: "satmenu-reset-attitude" } as const] : []),
      { kind: "separator" },
      { kind: "action", label: "Sensors", action: "satmenu-sensors", checked: isChecked("show-sensors"), title: "Shows sensor footprints for all satellites" },
      { kind: "action", label: "Orbit Trails", action: "satmenu-trails", checked: isChecked("show-trails"), title: "Shows orbit trails for all satellites" },
      { kind: "action", label: "Names", action: "satmenu-names", checked: isChecked("show-names"), title: "Shows name labels for all satellites" },
      { kind: "separator" },
      { kind: "action", label: "Add Sensor...", action: "add-sensor" },
      { kind: "action", label: "Rename...", action: "rename" },
      { kind: "action", label: "Change Colour...", action: "satmenu-color" },
      { kind: "action", label: "Duplicate", action: "duplicate" },
      { kind: "separator" },
      { kind: "action", label: "Delete", action: "delete" },
    ];
  };

  const open = (id: string, clientX: number, clientY: number): void => {
    const asset = context.getMission().satellites.find(item => item.id === id);
    if (!asset) return;
    satelliteId = id;
    context.selectAsset("satellite", id);
    // Close every other menu (the shell hides all .context-menu on Escape and clicks).
    for (const other of document.querySelectorAll<HTMLElement>(".context-menu")) other.style.display = "none";
    for (const open of document.querySelectorAll<HTMLElement>(".menu-item.open")) { open.classList.remove("open"); open.setAttribute("aria-expanded", "false"); }
    menu.replaceChildren(...items(asset).map(item => {
      const node = document.createElement("div");
      if (item.kind === "separator") { node.className = "context-menu-separator"; node.setAttribute("role", "separator"); return node; }
      if (item.kind === "title") { node.className = "context-menu-title"; node.textContent = item.label; return node; }
      node.className = "context-menu-item";
      node.dataset.action = item.action;
      node.textContent = item.label;
      node.setAttribute("role", item.checked === undefined ? "menuitem" : "menuitemcheckbox");
      if (item.checked !== undefined) node.setAttribute("aria-checked", String(item.checked));
      if (item.disabled) node.setAttribute("aria-disabled", "true");
      if (item.title) node.title = item.title;
      return node;
    }));
    menu.style.display = "block";
    menu.style.left = `${Math.max(0, Math.min(clientX, window.innerWidth - menu.offsetWidth - 4))}px`;
    menu.style.top = `${Math.max(0, Math.min(clientY, window.innerHeight - menu.offsetHeight - 4))}px`;
  };

  element("canvas-container").addEventListener("contextmenu", event => {
    if (document.body.classList.contains("embed")) return;
    const id = getViewer()?.pickSatelliteAt(event.clientX, event.clientY) ?? null;
    if (id === null) return;
    event.preventDefault();
    open(id, event.clientX, event.clientY);
  }, options);
  // A satellite row in the object tree gets the same menu (capture runs before the shell's
  // generic tree menu, which still serves constellations, targets, movers and sensors).
  element("object-tree").addEventListener("contextmenu", event => {
    const row = event.target instanceof Element ? event.target.closest<HTMLElement>(".tree-item") : null;
    if (row?.dataset.type !== "satellite" || !row.dataset.id) return;
    event.preventDefault();
    event.stopPropagation();
    open(row.dataset.id, event.clientX, event.clientY);
  }, { ...options, capture: true });
}
