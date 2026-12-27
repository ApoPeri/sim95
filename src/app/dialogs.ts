// What all windows over the workbench do alike: the newest one answers Escape, Tab stays inside it,
// its title bar moves it, and it starts at its first field rather than at its close button.

const CONTROLS = "a[href], button, input, select, textarea, [tabindex]";
const usable = (root: HTMLElement): HTMLElement[] => [...root.querySelectorAll<HTMLElement>(CONTROLS)]
  .filter(node => node.tabIndex >= 0 && !(node as HTMLButtonElement).disabled && node.getClientRects().length > 0);
const shown = (modal: HTMLElement): boolean => modal.getClientRects().length > 0;

export interface Dialogs {
  readonly open: (modal: HTMLElement) => void;
  /** Closes the newest one. False if there is none. */
  readonly closeTop: () => boolean;
}

export function createDialogs(signal: AbortSignal): Dialogs {
  const stack: { readonly modal: HTMLElement; readonly from: HTMLElement | null }[] = [], watched = new WeakSet<HTMLElement>();
  let byKeyboard = false;
  document.addEventListener("keydown", () => { byKeyboard = true; }, { signal, capture: true });
  document.addEventListener("pointerdown", () => { byKeyboard = false; }, { signal, capture: true });

  // However it is closed: whoever opened it with the keyboard goes on from where they were.
  const watch = new MutationObserver(records => {
    for (const { target } of records) {
      const at = stack.findIndex(({ modal }) => modal === target);
      if (at < 0 || shown(stack[at]!.modal)) continue;
      const [{ modal, from }] = stack.splice(at, 1) as [typeof stack[number]], active = document.activeElement;
      if (!from?.isConnected || active && active !== document.body && !modal.contains(active)) continue;
      (from.getClientRects().length > 0 ? from : from.closest<HTMLElement>(".menu-item"))?.focus();
    }
  });
  signal.addEventListener("abort", () => watch.disconnect(), { once: true });

  /** Moves a window, as far as its title bar can still be reached. */
  const move = (frame: HTMLElement, dx: number, dy: number): void => {
    const [x = 0, y = 0] = frame.style.translate.split(" ").map(part => parseFloat(part) || 0), box = frame.getBoundingClientRect(), keep = 60;
    const left = Math.max(keep - box.width, Math.min(window.innerWidth - keep, box.left + dx)), top = Math.max(0, Math.min(window.innerHeight - 24, box.top + dy));
    frame.style.translate = `${x + left - box.left}px ${y + top - box.top}px`;
  };

  document.addEventListener("pointerdown", event => {
    const target = event.target instanceof Element ? event.target : null, bar = target?.closest<HTMLElement>(".window-titlebar"), frame = bar?.closest<HTMLElement>(".window");
    if (!bar || !frame?.closest('[aria-modal="true"]') || event.button !== 0 || target!.closest(CONTROLS)?.closest(".window-titlebar")) return;
    let { clientX, clientY } = event;
    const done = new AbortController(), during = { signal: done.signal };
    bar.setPointerCapture(event.pointerId);
    bar.addEventListener("pointermove", next => { move(frame, next.clientX - clientX, next.clientY - clientY); ({ clientX, clientY } = next); }, during);
    for (const end of ["pointerup", "pointercancel"] as const) bar.addEventListener(end, () => done.abort(), during);
  }, { signal });

  document.addEventListener("keydown", event => {
    const top = stack.at(-1)?.modal;
    if (event.key !== "Tab" || !top || !shown(top)) return;
    const items = usable(top), first = items[0], last = items.at(-1), active = document.activeElement;
    if (!first || !last) return;
    const next = !top.contains(active) ? first : event.shiftKey && active === first ? last : !event.shiftKey && active === last ? first : null;
    if (!next) return;
    event.preventDefault();
    next.focus();
  }, { signal });

  return {
    open: modal => {
      const already = shown(modal) && stack.some(item => item.modal === modal);
      modal.style.display = "flex";
      modal.setAttribute("role", "dialog");
      modal.setAttribute("aria-modal", "true");
      if (!watched.has(modal)) { watched.add(modal); watch.observe(modal, { attributeFilter: ["style"] }); }
      if (!already) stack.push({ modal, from: byKeyboard && document.activeElement instanceof HTMLElement ? document.activeElement : null });
      const frame = modal.querySelector<HTMLElement>(".window");
      if (frame?.style.translate) move(frame, 0, 0);
      const items = usable(modal);
      (items.find(node => !node.closest(".window-titlebar")) ?? items[0])?.focus({ preventScroll: true });
    },
    closeTop: () => {
      const top = stack.filter(({ modal }) => shown(modal)).at(-1)?.modal ?? [...document.querySelectorAll<HTMLElement>('[aria-modal="true"]')].filter(shown).at(-1);
      if (!top) return false;
      top.style.display = "none";
      return true;
    },
  };
}
