// Simple or Advanced: how much of the workbench is on show. Simple hides whatever the markup
// marks data-advanced. Nothing is removed: loaded scenarios keep all their settings.
export type DetailLevel = "simple" | "advanced";

export const DETAIL_LEVEL_KEY = "sim95.detailLevel";
/** Fired on document after the level changes. */
export const DETAIL_LEVEL_EVENT = "sim95:detail-level";

export const isSimple = (): boolean => document.body.classList.contains("simple");

export function initDetailLevel(registerAction: (name: string, action: () => void) => void, report: (message: string) => void): void {
  const show = (level: DetailLevel): void => {
    document.body.classList.toggle("simple", level === "simple");
    for (const [id, own] of [["btn-level-simple", "simple"], ["btn-level-advanced", "advanced"]] as const) document.getElementById(id)?.setAttribute("aria-pressed", String(own === level));
    document.dispatchEvent(new CustomEvent(DETAIL_LEVEL_EVENT));
  };
  const choose = (level: DetailLevel) => (): void => {
    show(level);
    try { localStorage.setItem(DETAIL_LEVEL_KEY, level); } catch { /* this session only */ }
    report(level === "simple" ? "Simple view" : "Advanced view");
  };
  registerAction("level-simple", choose("simple"));
  registerAction("level-advanced", choose("advanced"));
  let level: DetailLevel = "simple";
  try { if (localStorage.getItem(DETAIL_LEVEL_KEY) === "advanced") level = "advanced"; } catch { /* the default */ }
  show(level);
}
