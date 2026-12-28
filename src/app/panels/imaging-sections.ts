/**
 * The folding sections of the Synthetic Imagery window: `fieldset.img-section` with a plain legend.
 *
 * A folded section says in its header what is set in it (the fields with `data-brief`, "{}" standing for
 * the value), and a changed one is bold and can be reset. Which are open is remembered.
 */
type Field = HTMLInputElement | HTMLSelectElement;
const OPEN_KEY = "sim95.imagerySections";

/** What a field holds when nobody has touched it: its sensor's value if that filled it, or the page's. */
const usual = (field: Field): string => {
  if (field instanceof HTMLSelectElement) return ([...field.options].find(option => option.defaultSelected) ?? field.options[0])?.value ?? "";
  return field.type === "checkbox" ? String(field.defaultChecked) : field.dataset.usual ?? field.defaultValue;
};
const current = (field: Field): string => field instanceof HTMLInputElement && field.type === "checkbox" ? String(field.checked) : field.value;
const put = (field: Field, value: string): void => { if (field instanceof HTMLInputElement && field.type === "checkbox") field.checked = value === "true"; else field.value = value; };

/** Fills a field with a value that is usual for the sensor in use, so it does not count as changed. */
export function fillUsual(field: HTMLInputElement, value: number): void {
  field.value = field.dataset.usual = String(Number(value.toPrecision(6)));
}

function brief(field: Field): string {
  const { brief: words, briefOff } = field.dataset;
  if (field instanceof HTMLInputElement && field.type === "checkbox") return (field.checked ? words : briefOff) ?? "";
  if (words === undefined) return "";
  const value = field instanceof HTMLSelectElement ? field.selectedOptions[0]?.textContent?.trim() ?? "" : field.value;
  return value && words.replace("{}", value);
}

/** Makes the sections fold. Returns what brings their headers up to date. */
export function initSections(root: HTMLElement, signal: AbortSignal): () => void {
  let open = new Set<string>();
  try { open = new Set(JSON.parse(localStorage.getItem(OPEN_KEY) ?? "[]") as string[]); } catch { /* all folded */ }
  const refreshers = [...root.querySelectorAll<HTMLFieldSetElement>("fieldset.img-section")].map(section => {
    const legend = section.querySelector("legend")!, title = legend.textContent!.trim(), marker = document.createElement("span"), name = document.createElement("span"), words = document.createElement("span");
    const header = document.createElement("button"), reset = document.createElement("button");
    // The receivers come and go with the scenario, so their boxes are not settings to reset.
    const fields = () => [...section.querySelectorAll<Field>("input[id], select[id]")].filter(field => !field.closest("[hidden]") && !field.disabled);
    const changed = () => fields().filter(field => current(field) !== usual(field));
    marker.className = "fold-marker"; marker.setAttribute("aria-hidden", "true");
    name.className = "img-section-name"; name.textContent = title;
    words.className = "img-section-brief";
    header.type = reset.type = "button"; header.className = "img-section-header"; header.setAttribute("aria-label", title);
    reset.className = "img-section-reset"; reset.textContent = "Reset"; reset.title = `Set ${title} back to the usual values`; reset.setAttribute("aria-label", `Reset ${title}`);
    header.append(marker, name, words);
    legend.replaceChildren(header, reset);
    const refresh = (): void => {
      const shown = open.has(title), edited = changed().length > 0;
      section.classList.toggle("folded", !shown);
      section.classList.toggle("changed", edited);
      header.setAttribute("aria-expanded", String(shown));
      marker.textContent = shown ? "−" : "+";
      reset.hidden = !edited;
      words.textContent = shown ? "" : fields().map(brief).filter(Boolean).join(" · ");
      header.title = words.textContent;
    };
    header.addEventListener("click", () => {
      if (!open.delete(title)) open.add(title);
      try { localStorage.setItem(OPEN_KEY, JSON.stringify([...open])); } catch { /* not remembered */ }
      refreshAll();
    }, { signal });
    reset.addEventListener("click", () => {
      for (const field of changed()) put(field, usual(field));
      // Where a choice above sets these fields, it goes back too.
      const preset = section.dataset.preset ? document.getElementById(section.dataset.preset) as HTMLSelectElement : null;
      if (preset) put(preset, usual(preset));
      (preset ?? fields()[0])?.dispatchEvent(new Event("change", { bubbles: true }));
      header.focus();
    }, { signal });
    return refresh;
  });
  const refreshAll = (): void => { for (const refresh of refreshers) refresh(); };
  root.addEventListener("change", refreshAll, { signal });
  refreshAll();
  return refreshAll;
}
