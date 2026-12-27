export function element<T extends HTMLElement = HTMLElement>(id: string): T {
  const node = document.getElementById(id);
  if (!node) throw new Error(`Missing application element: ${id}`);
  return node as T;
}

export function input(id: string): HTMLInputElement { return element<HTMLInputElement>(id); }
export function select(id: string): HTMLSelectElement { return element<HTMLSelectElement>(id); }
export function text(id: string, value: string): void { element(id).textContent = value; }
export function format(value: number, digits = 3): string {
  if (!Number.isFinite(value)) return "Undefined";
  const rounded = Number(value.toFixed(digits));
  return (Object.is(rounded, -0) ? 0 : rounded).toFixed(digits);
}
export function utc(timeUnixS: number): string { return new Date(timeUnixS * 1000).toISOString(); }

/** The field's visible label ("SMA (km)"), falling back to its element id. */
function fieldName(node: HTMLInputElement): string {
  // Most panel fields put a bare <label> just before the input (no for=), so look there too.
  const owner = node.labels?.[0] ?? (node.previousElementSibling instanceof HTMLLabelElement ? node.previousElementSibling : node.closest(".form-group")?.querySelector("label"));
  const label = owner?.textContent?.replace(/\s+/g, " ").replace(/:\s*$/, "").trim();
  return label || node.id;
}

export function readNumber(id: string): number {
  const node = input(id);
  const value = node.valueAsNumber;
  if (node.value.trim() === "" || !Number.isFinite(value)) throw new RangeError(`${fieldName(node)}: enter a finite number`);
  const minimum = node.min === "" ? -Infinity : Number(node.min);
  const maximum = node.max === "" ? Infinity : Number(node.max);
  const clipped = Math.min(maximum, Math.max(minimum, value));
  if (clipped !== value) node.value = String(clipped);
  return clipped;
}

export function readUtc(id: string): number {
  const value = input(id).value;
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?$/.test(value) || value.startsWith("0000")) {
    throw new RangeError("Enter a complete UTC date and time (year 0001–9999)");
  }
  const milliseconds = Date.parse(`${value}Z`);
  const normalized = value.includes(".") ? value.padEnd(23, "0") : value.length === 16 ? `${value}:00.000` : `${value}.000`;
  if (!Number.isFinite(milliseconds) || new Date(milliseconds).toISOString().slice(0, -1) !== normalized) throw new RangeError("Enter a valid UTC calendar date and time");
  return milliseconds / 1000;
}

export function errorText(error: unknown): string { return error instanceof Error ? error.message : String(error); }
export function showError(id: string, error: unknown): void {
  text(id, errorText(error));
  element(id).hidden = false;
}
export function clearError(id: string): void { text(id, ""); element(id).hidden = true; }

/** Makes a list offer `items`, changing only what is not so already: a mission's satellites can fill many long lists. */
export function fillOptions(node: HTMLSelectElement, items: readonly { readonly id: string; readonly name: string }[]): void {
  let option = node.firstElementChild as HTMLOptionElement | null;
  for (const { id, name } of items) {
    if (!option) { node.append(new Option(name, id)); continue; }
    if (option.value !== id) option.value = id;
    if (option.textContent !== name) option.textContent = name;
    option = option.nextElementSibling as HTMLOptionElement | null;
  }
  while (option) { const next = option.nextElementSibling as HTMLOptionElement | null; option.remove(); option = next; }
}

export function options(id: string, items: readonly { id: string; name: string }[], preferred?: string | null): void {
  const node = select(id);
  const previous = preferred ?? node.value;
  fillOptions(node, items);
  node.value = items.some(item => item.id === previous) ? previous : items[0]?.id ?? "";
  node.disabled = items.length === 0;
}

export function tableRows(id: string, rows: readonly (readonly (string | number)[])[]): void {
  // Rows and cells are kept and only their text changed: live tables are filled several times a second.
  const body = element(id);
  let tr = body.firstElementChild;
  for (const row of rows) {
    if (!tr) { tr = document.createElement("tr"); body.append(tr); }
    let td = tr.firstElementChild;
    for (const value of row) {
      if (!td) { td = document.createElement("td"); tr.append(td); }
      const shown = String(value);
      if (td.textContent !== shown) td.textContent = shown;
      td = td.nextElementSibling;
    }
    while (td) { const next: Element | null = td.nextElementSibling; td.remove(); td = next; }
    tr = tr.nextElementSibling;
  }
  while (tr) { const next: Element | null = tr.nextElementSibling; tr.remove(); tr = next; }
}

export function download(name: string, content: string, type: string): void {
  const url = URL.createObjectURL(new Blob([content], { type }));
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = name;
  anchor.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
