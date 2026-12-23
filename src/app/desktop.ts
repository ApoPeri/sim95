// The desktop round the window: mission icons, sounds and the screensaver. All are off until
// switched on in the View menu, and remembered.
import { element } from "./dom.ts";
import { screensaverWhenIdle, startScreensaver } from "./screensaver.ts";
import { playClick, playStartup } from "./sounds.ts";

const IDLE_MS = 5 * 60_000;
const CLICKS = "button, select, input[type=checkbox], input[type=radio], .menu-item, .menu-dropdown-item, .context-menu-item, .toolbar-btn, .panel-tab, .tree-item";

const EARTH = `<circle cx="16" cy="17" r="11" fill="#000"/><circle cx="16" cy="17" r="10" fill="#0060d0"/><path fill="#00a040" d="M9 12h5v2h2v3h-3v3h-3v-3H8zM18 9h4v3h3v5h-3v4h-3v-4h-2v-5h1z"/>`;
const MOON = `<circle cx="16" cy="16" r="11" fill="#000"/><circle cx="16" cy="16" r="10" fill="#c0c0c0"/><path fill="#808080" d="M10 10h4v3h-4zM18 8h3v2h-3zM17 16h5v4h-5zM10 19h3v3h-3zM15 23h3v1h-3z"/>`;
/** Icons on a 32-pixel grid, named under them, each opening a scenario. */
const ICONS: readonly { readonly name: string; readonly action: string; readonly art: string }[] = [
  { name: "Demo", action: "scenario-default", art: `${EARTH}<path fill="none" stroke="#ff0" stroke-width="2" d="M3 22Q16 34 29 12"/><path fill="#fff" stroke="#000" d="M25.500 8.500h5v5h-5z"/>` },
  { name: "Lunar Free Return", action: "scenario:free-return.json", art: `${MOON}<path fill="none" stroke="#ff0" stroke-width="2" d="M2 29Q4 3 20 3q10 1 9 12-1 9-14 15"/>` },
  { name: "Satellite Pictures", action: "scenario:synthetic-imagery.json", art: `<path fill="#000" d="M2 8h8V5h12v3h8v19H2z"/><path fill="#c0c0c0" d="M3 9h8V6h10v3h8v17H3z"/><path fill="#fff" d="M3 9h8V6h10v1h-9v3H3z"/><circle cx="16" cy="17" r="7" fill="#000"/><circle cx="16" cy="17" r="5" fill="#0060d0"/><path fill="#0ff" d="M13 14h3v2h-3z"/><path fill="#f00" d="M24 11h3v2h-3z"/>` },
  { name: "Moon Spiral", action: "scenario:lowthrust-moon-spiral.json", art: `<path fill="none" stroke="#0ff" stroke-width="2" d="M16 16q3-3 4 1 0 5-5 5-7-1-6-8 2-8 10-7 10 2 9 12-2 11-14 10"/><path fill="#0060d0" stroke="#000" d="M12.500 13.500h6v6h-6z"/><circle cx="27" cy="6" r="4" fill="#c0c0c0" stroke="#000"/>` },
  { name: "Rocket Tracking", action: "scenario:sounding-rocket-tracking.json", art: `<path fill="#000" d="M15 1h2l4 7v12l5 5v4h-6l-1-3h-6l-1 3H6v-4l5-5V8z"/><path fill="#fff" d="M15 4h2l3 5v14h-8V9z"/><path fill="#c0c0c0" d="M17 4l3 5v14h-3z"/><path fill="#f00" d="M15 3h2l2 5h-6zM11 22v3l-2 3H7v-3zM21 22v3l2 3h2v-3z"/><path fill="#0060d0" d="M14 11h4v4h-4z"/><path fill="#ff0" d="M14 26h4v4h-4z"/>` },
  { name: "Eclipse Relay", action: "scenario:lunar-eclipse-relay.json", art: `<circle cx="16" cy="16" r="14" fill="#ff0"/><circle cx="16" cy="16" r="12" fill="#ff8000"/><circle cx="18" cy="15" r="11" fill="#000"/><circle cx="18" cy="15" r="10" fill="#404040"/><path fill="#606060" d="M13 10h4v3h-4zM20 15h4v4h-4z"/>` },
  { name: "Million Satellites", action: "scenario:megaconstellation-1m.json", art: `${EARTH}<path fill="#fff" d="M3 5h2v2H3zM9 2h2v2H9zM16 3h2v2h-2zM23 2h2v2h-2zM28 7h2v2h-2zM29 14h2v2h-2zM28 22h2v2h-2zM23 28h2v2h-2zM15 29h2v2h-2zM7 28h2v2H7zM2 22h2v2H2zM1 13h2v2H1zM12 7h2v2h-2zM21 6h2v2h-2zM25 19h2v2h-2zM19 23h2v2h-2zM10 24h2v2h-2z"/>` },
];

export interface DesktopHooks {
  registerAction(name: string, action: () => void): void;
  runAction(name: string): void;
  report(message: string): void;
}

const SETTINGS = {
  icons: { key: "sim95.desktopIcons", action: "toggle-desktop-icons", name: "Desktop icons" },
  sounds: { key: "sim95.sounds", action: "toggle-sounds", name: "Sounds" },
  screensaver: { key: "sim95.screensaver", action: "toggle-screensaver", name: "Screensaver" },
} as const;
type Setting = keyof typeof SETTINGS;

export function initDesktop(hooks: DesktopHooks, signal: AbortSignal): void {
  const on: Record<Setting, boolean> = { icons: false, sounds: false, screensaver: false };
  const show = (setting: Setting): void => {
    const item = document.querySelector<HTMLElement>(`[data-action="${SETTINGS[setting].action}"]`);
    item?.setAttribute("role", "menuitemcheckbox");
    item?.setAttribute("aria-checked", String(on[setting]));
    if (setting === "icons") document.body.classList.toggle("desktop-icons", on.icons);
  };
  for (const setting of Object.keys(SETTINGS) as Setting[]) {
    const { key, action, name } = SETTINGS[setting];
    try { const kept = localStorage.getItem(key); if (kept !== null) on[setting] = kept === "1"; } catch { /* the default */ }
    show(setting);
    hooks.registerAction(action, () => {
      // Icons behind a maximized window come out from under it.
      const covered = setting === "icons" && document.body.classList.contains("maximized");
      if (covered) element("btn-window-maximize").click();
      on[setting] = covered || !on[setting];
      show(setting);
      try { localStorage.setItem(key, on[setting] ? "1" : "0"); } catch { /* this session only */ }
      if (setting === "sounds" && on.sounds) playStartup();
      hooks.report(`${name} ${on[setting] ? "on" : "off"}`);
    });
  }
  hooks.registerAction("start-screensaver", startScreensaver);
  // An embed is a frame in someone else's page: no icons, sounds or screensaver there.
  if (document.body.classList.contains("embed")) return;

  const desktop = document.createElement("nav");
  desktop.id = "desktop";
  desktop.setAttribute("aria-label", "Missions");
  desktop.append(...ICONS.map(({ name, action, art }) => {
    const icon = document.createElement("button"), label = document.createElement("span");
    icon.type = "button";
    icon.innerHTML = `<svg viewBox="0 0 32 32" width="32" height="32" shape-rendering="crispEdges" aria-hidden="true">${art}</svg>`;
    label.textContent = name;
    icon.append(label);
    // As on any desktop: a click picks it, a double click or Enter opens it. A finger just taps.
    const open = (): void => hooks.runAction(action);
    icon.addEventListener("dblclick", open, { signal });
    icon.addEventListener("click", event => { if ((event as PointerEvent).pointerType === "touch" || event.detail === 0) open(); }, { signal });
    return icon;
  }));
  document.body.prepend(desktop);

  // Browsers allow sound only once the page has been clicked or typed in, so the chime waits for that.
  let greeted = false;
  const sound = (event: Event): void => {
    const first = !greeted;
    greeted = true;
    if (!on.sounds) return;
    if (first) playStartup();
    else if (event.type === "pointerdown" && event.target instanceof Element && event.target.closest(CLICKS)) playClick();
  };
  for (const type of ["pointerdown", "keydown"]) window.addEventListener(type, sound, { signal, capture: true, passive: true });
  screensaverWhenIdle(IDLE_MS, () => on.screensaver && !document.hidden && !document.fullscreenElement && !document.body.classList.contains("camera-fullscreen") && !document.querySelector(".live-view"), signal);
}
