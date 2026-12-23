// Portable embed links: a whole scenario packed into the `#scenario=` fragment of a simulator
// URL, so one <iframe> tag carries everything and no scenario file needs hosting. The fragment
// is the scenario JSON, compressed with raw DEFLATE and written as base64url. A fragment never
// reaches the server, so the scenario stays between the host page and the reader's browser.
// Kept free of DOM and app imports so it can be unit tested on its own.

/** The fragment key that carries an inline scenario: `#scenario=<base64url deflate-raw JSON>`. */
export const INLINE_SCENARIO_KEY = "scenario";

function toBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (let index = 0; index < bytes.length; index += 0x8000) binary += String.fromCharCode(...bytes.subarray(index, index + 0x8000));
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromBase64Url(text: string): Uint8Array<ArrayBuffer> {
  if (!/^[A-Za-z0-9_-]*$/.test(text)) throw new RangeError("The inline scenario is not valid base64url");
  const binary = atob(text.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - text.length % 4) % 4));
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return bytes;
}

async function collect(stream: ReadableStream<Uint8Array>, limit: number): Promise<Uint8Array> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    length += value.length;
    if (length > limit) { await reader.cancel(); throw new RangeError(`The inline scenario exceeds the ${Math.round(limit / 1e6)} MB limit`); }
    chunks.push(value);
  }
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length; }
  return bytes;
}

/** Packs scenario JSON text for the `#scenario=` fragment. */
export async function encodeInlineScenario(text: string): Promise<string> {
  const stream = new Blob([new TextEncoder().encode(text)]).stream().pipeThrough(new CompressionStream("deflate-raw"));
  return toBase64Url(await collect(stream, Number.POSITIVE_INFINITY));
}

/** Unpacks a `#scenario=` value back to scenario JSON text, refusing more than `limit` bytes. */
export async function decodeInlineScenario(value: string, limit: number): Promise<string> {
  const stream = new Blob([fromBase64Url(value)]).stream().pipeThrough(new DecompressionStream("deflate-raw"));
  try { return new TextDecoder().decode(await collect(stream, limit)); } catch (error) {
    if (error instanceof RangeError) throw error;
    throw new Error("The inline scenario could not be decompressed; the link may be cut short");
  }
}

/** The packed scenario in a location hash such as `#scenario=...`, or null when there is none. */
export function inlineScenarioFromHash(hash: string): string | null {
  const value = new URLSearchParams(hash.replace(/^#/, "")).get(INLINE_SCENARIO_KEY);
  return value === null || value === "" ? null : value;
}

export interface EmbedLinkSettings {
  /** The simulator page, e.g. `https://sim.example.com/` (any query or fragment is dropped). */
  readonly simulatorUrl: string;
  /** The packed scenario from encodeInlineScenario. */
  readonly packedScenario: string;
  /** Study parameters the reader set; the file keeps its own values, so they travel in the link. */
  readonly parameters?: Readonly<Record<string, unknown>>;
  readonly showControls: boolean;
  readonly showTitle: boolean;
  readonly showParameters: boolean;
}

/** The frame address: `embed=1` and the display options in the query, the scenario in the fragment. */
export function embedFrameUrl(settings: EmbedLinkSettings): string {
  const url = new URL(settings.simulatorUrl);
  url.search = "";
  url.hash = "";
  url.searchParams.set("embed", "1");
  if (!settings.showControls) url.searchParams.set("controls", "0");
  if (!settings.showTitle) url.searchParams.set("title", "0");
  if (settings.showParameters) url.searchParams.set("params", "1");
  for (const [id, value] of Object.entries(settings.parameters ?? {})) url.searchParams.set(`param.${id}`, typeof value === "string" ? value : JSON.stringify(value));
  return `${url.href}#${INLINE_SCENARIO_KEY}=${settings.packedScenario}`;
}

/** A link that opens the full app, not an embed, on a packed scenario. */
export function shareUrl(settings: Pick<EmbedLinkSettings, "simulatorUrl" | "packedScenario" | "parameters">): string {
  const url = new URL(settings.simulatorUrl);
  url.search = "";
  url.hash = "";
  for (const [id, value] of Object.entries(settings.parameters ?? {})) url.searchParams.set(`param.${id}`, typeof value === "string" ? value : JSON.stringify(value));
  return `${url.href}#${INLINE_SCENARIO_KEY}=${settings.packedScenario}`;
}

function escapeAttribute(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/** A ready-to-paste <iframe> tag for a frame URL. `height` is pixels or any CSS length. */
export function embedSnippet(frameUrl: string, title: string, height: string): string {
  const cssHeight = /^\d+(\.\d+)?$/.test(height.trim()) ? `${height.trim()}px` : height.trim() || "480px";
  return `<iframe src="${escapeAttribute(frameUrl)}" title="${escapeAttribute(title)}" style="width:100%;height:${escapeAttribute(cssHeight)};border:0" loading="lazy" allow="fullscreen"></iframe>`;
}

/** Whether a simulator address only works on this machine (a dev server), so the snippet would break elsewhere. */
export function isLocalAddress(simulatorUrl: string): boolean {
  try {
    const host = new URL(simulatorUrl).hostname;
    return host === "localhost" || host === "127.0.0.1" || host === "[::1]" || host.endsWith(".localhost") || host.startsWith("192.168.") || host.startsWith("10.");
  } catch { return false; }
}
