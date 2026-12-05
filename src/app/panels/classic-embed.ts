// File > Embed Current View…: a copy-paste <iframe> that shows the scenario exactly as it is on
// screen now (camera, time, case, selection, display layers, globe style) in any other page.
// The scenario travels inside the link (see embed/embed-link.ts), so nothing else needs hosting
// beyond the simulator itself.
import { download, errorText } from "../dom.ts";
import { embedFrameUrl, embedSnippet, encodeInlineScenario, isLocalAddress } from "../embed/embed-link.ts";

export interface EmbedViewSource {
  /** The scenario as a file (base values, active case named) with the current view saved in it. */
  scenarioText(playing: boolean): string;
  name(): string;
  /** Study parameters the reader set, which a file does not keep. */
  parameters(): Readonly<Record<string, unknown>>;
  hasParameters(): boolean;
  playing(): boolean;
  report(message: string): void;
}

/** Above this the link still works in current browsers, but some sites cut long attributes. */
const LONG_LINK = 400_000;
const SIM_URL_KEY = "sim95.embedSimulatorUrl";

function make<K extends keyof HTMLElementTagNameMap>(tag: K, props: Partial<HTMLElementTagNameMap[K]> = {}, ...children: (Node | string)[]): HTMLElementTagNameMap[K] {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children);
  return node;
}

function checkbox(label: string, checked: boolean): { row: HTMLLabelElement; box: HTMLInputElement } {
  const box = make("input", { type: "checkbox", checked });
  return { row: make("label", { className: "embed-dialog-check" }, box, ` ${label}`), box };
}

function formatBytes(length: number): string {
  return length < 1024 ? `${length} B` : length < 1024 * 1024 ? `${(length / 1024).toFixed(1)} KB` : `${(length / 1024 / 1024).toFixed(2)} MB`;
}

export function initClassicEmbed(source: EmbedViewSource, signal: AbortSignal): { open(): void } {
  const close = make("button", { className: "window-btn", type: "button", textContent: "×", title: "Close" });
  close.setAttribute("aria-label", "Close");
  const titlebar = make("div", { className: "window-titlebar" }, make("span", { textContent: "Embed Current View" }), make("div", { className: "window-buttons" }, close));

  const intro = make("p", { className: "embed-dialog-intro", textContent: "Paste this into any web page to show the scenario exactly as you see it now: camera, time, case, selection and layers. The scenario rides inside the link, so there is no file to upload." });

  const simulatorInput = make("input", { type: "url", id: "embed-sim-url", spellcheck: false });
  const heightInput = make("input", { type: "text", id: "embed-height", value: "520", size: 6 });
  const controls = checkbox("Clock bar", true);
  const title = checkbox("Scenario name", true);
  const play = checkbox("Start playing", false);
  const sliders = checkbox("Parameter sliders", false);
  const settings = make("fieldset", { className: "embed-dialog-settings" },
    make("legend", { textContent: "Options" }),
    make("label", { className: "embed-dialog-field" }, make("span", { textContent: "Simulator address" }), simulatorInput),
    make("label", { className: "embed-dialog-field" }, make("span", { textContent: "Height (px or CSS)" }), heightInput),
    make("div", { className: "embed-dialog-checks" }, controls.row, title.row, play.row, sliders.row));

  const warning = make("p", { className: "embed-dialog-warning", hidden: true });
  warning.setAttribute("role", "status");
  const snippet = make("textarea", { id: "embed-snippet", readOnly: true, spellcheck: false, rows: 6 });
  snippet.setAttribute("aria-label", "Embed code");
  const size = make("span", { className: "embed-dialog-size" });
  const copy = make("button", { className: "btn", type: "button", id: "embed-copy", textContent: "Copy code" });
  const preview = make("a", { className: "btn embed-dialog-link", id: "embed-preview", target: "_blank", rel: "noopener", textContent: "Preview ↗" });
  const save = make("button", { className: "btn", type: "button", id: "embed-download", textContent: "Download .html" });
  const done = make("button", { className: "btn", type: "button", textContent: "Done" });
  const actions = make("div", { className: "embed-dialog-actions" }, size, copy, preview, save, done);

  const body = make("div", { className: "embed-dialog-body" }, intro, settings, warning, snippet, actions);
  const dialog = make("div", { className: "window embed-dialog" }, titlebar, body);
  const modal = make("div", { id: "embed-modal", className: "embed-modal", hidden: true }, dialog);
  modal.setAttribute("role", "dialog");
  modal.setAttribute("aria-modal", "true");
  modal.setAttribute("aria-label", "Embed current view");
  document.body.append(modal);

  // The view is captured when the dialog opens; option changes only rebuild the link around it.
  let packed: { readonly playing: boolean; readonly value: string } | null = null;
  let generation = 0;
  let frameUrl = "";

  const defaultSimulatorUrl = (): string => {
    const here = new URL(location.href);
    here.search = "";
    here.hash = "";
    return here.href;
  };

  async function rebuild(): Promise<void> {
    const current = ++generation;
    try {
      if (!packed || packed.playing !== play.box.checked) {
        snippet.value = "Packing the scenario…";
        const value = await encodeInlineScenario(source.scenarioText(play.box.checked));
        if (current !== generation) return;
        packed = { playing: play.box.checked, value };
      }
      const simulatorUrl = new URL(simulatorInput.value.trim() || defaultSimulatorUrl()).href;
      frameUrl = embedFrameUrl({
        simulatorUrl, packedScenario: packed.value, parameters: source.parameters(),
        showControls: controls.box.checked, showTitle: title.box.checked, showParameters: sliders.box.checked,
      });
      snippet.value = embedSnippet(frameUrl, source.name(), heightInput.value);
      preview.href = frameUrl;
      size.textContent = formatBytes(snippet.value.length);
      const notes: string[] = [];
      if (isLocalAddress(simulatorUrl)) notes.push("The simulator address is on this computer, so the embed only works here. Put the address where the simulator is deployed (for example your GitHub Pages or Netlify URL) to use it elsewhere.");
      if (snippet.value.length > LONG_LINK) notes.push("This scenario makes a long link. Browsers handle it, but some site editors trim long code; use Download .html if yours does.");
      warning.textContent = notes.join(" ");
      warning.hidden = notes.length === 0;
      copy.disabled = false;
      save.disabled = false;
    } catch (error) {
      if (current !== generation) return;
      snippet.value = "";
      warning.textContent = `Embed code not made: ${errorText(error)}`;
      warning.hidden = false;
      copy.disabled = true;
      save.disabled = true;
    }
  }

  function hide(): void {
    modal.hidden = true;
    packed = null;
  }

  for (const node of [controls.box, title.box, play.box, sliders.box]) node.addEventListener("change", () => void rebuild(), { signal });
  for (const node of [simulatorInput, heightInput]) node.addEventListener("input", () => void rebuild(), { signal });
  simulatorInput.addEventListener("change", () => {
    try { localStorage.setItem(SIM_URL_KEY, simulatorInput.value.trim()); } catch { /* not remembered */ }
  }, { signal });
  copy.addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(snippet.value);
      copy.textContent = "Copied ✓";
      setTimeout(() => { copy.textContent = "Copy code"; }, 1500);
      source.report("Embed code copied: paste it into any HTML page");
    } catch {
      snippet.focus();
      snippet.select();
      source.report("Select-all is ready: press Ctrl+C (⌘C) to copy the embed code");
    }
  }, { signal });
  save.addEventListener("click", () => {
    const name = source.name();
    const page = `<!doctype html>\n<html lang="en">\n<head>\n<meta charset="utf-8">\n<meta name="viewport" content="width=device-width, initial-scale=1">\n<title>${name.replace(/</g, "&lt;")}</title>\n</head>\n<body style="margin:0">\n${snippet.value}\n</body>\n</html>\n`;
    const file = `${name.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-|-$/g, "").toLowerCase() || "scenario"}-embed.html`;
    download(file, page, "text/html");
    source.report(`Saved ${file}`);
  }, { signal });
  snippet.addEventListener("focus", () => snippet.select(), { signal });
  close.addEventListener("click", hide, { signal });
  done.addEventListener("click", hide, { signal });
  modal.addEventListener("click", event => { if (event.target === modal) hide(); }, { signal });
  modal.addEventListener("keydown", event => { if (event.key === "Escape") { event.stopPropagation(); hide(); } }, { signal });

  return {
    open(): void {
      let remembered = "";
      try { remembered = localStorage.getItem(SIM_URL_KEY) ?? ""; } catch { /* none */ }
      simulatorInput.value = remembered || defaultSimulatorUrl();
      play.box.checked = source.playing();
      sliders.row.hidden = !source.hasParameters();
      if (!source.hasParameters()) sliders.box.checked = false;
      packed = null;
      modal.style.display = "";
      modal.hidden = false;
      copy.focus();
      void rebuild();
    },
  };
}
