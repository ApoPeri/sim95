// URL options for opening the simulator on a scenario, embedded or full screen.
// Kept free of DOM and app imports so it can be unit tested on its own.

export interface EmbedOptions {
  /** `embed=1`: the 3D view and clock only, for an iframe in another page. */
  readonly embed: boolean;
  /** `scenario=`: a scenario file URL, resolved against the simulator page. */
  readonly scenario?: string;
  /** `cinematic=`: a cinematic script URL to play once the scenario is open (see docs/cinematic-scripts.md). */
  readonly cinematic?: string;
  /** `case=`: the study case to show instead of the file's `activeCase`; `case=base` shows the base. */
  readonly caseId?: string | null;
  /** `t=`: seconds after the scenario epoch to start at. */
  readonly startOffsetS?: number;
  /** `rate=`: time acceleration. */
  readonly timeRate?: number;
  /** `play=1` / `play=0`: start running or paused. */
  readonly playing?: boolean;
  /** `follow=`: an asset id, `earth` or `moon` to keep the camera on. */
  readonly follow?: string;
  /** `select=`: the asset to select. */
  readonly selectedId?: string;
  /** `title=0`: hide the scenario name over the view. */
  readonly showTitle: boolean;
  /** `controls=0`: hide the clock bar. */
  readonly showControls: boolean;
  /** `origin=`: the only page origin allowed to control this frame and receive its messages. */
  readonly origin?: string;
}

const MAX_TIME_RATE = 36000;

function flag(value: string | null): boolean | undefined {
  if (value === null) return undefined;
  if (["", "1", "true", "yes", "on"].includes(value.toLowerCase())) return true;
  if (["0", "false", "no", "off"].includes(value.toLowerCase())) return false;
  throw new RangeError(`Expected 1 or 0, got "${value}"`);
}

function finite(name: string, value: string | null): number | undefined {
  if (value === null || value === "") return undefined;
  const number = Number(value);
  if (!Number.isFinite(number)) throw new RangeError(`${name} must be a number, got "${value}"`);
  return number;
}

function id(name: string, value: string | null): string | undefined {
  if (value === null || value === "") return undefined;
  if (value.length > 200) throw new RangeError(`${name} is too long`);
  return value;
}

/**
 * Reads the options from a query string such as `location.search`. A malformed option is left
 * out and described in `problems`; the rest still apply.
 */
export function parseEmbedOptions(search: string): { readonly options: EmbedOptions; readonly problems: readonly string[] } {
  const params = new URLSearchParams(search);
  const problems: string[] = [];
  const read = <T>(parse: () => T): T | undefined => {
    try { return parse(); } catch (error) { problems.push(error instanceof Error ? error.message : String(error)); return undefined; }
  };
  const timeRate = read(() => {
    const value = finite("rate", params.get("rate"));
    if (value !== undefined && (value === 0 || Math.abs(value) > MAX_TIME_RATE)) throw new RangeError(`rate must be non-zero and at most ${MAX_TIME_RATE}`);
    return value;
  });
  const startOffsetS = read(() => {
    const value = finite("t", params.get("t"));
    if (value !== undefined && Math.abs(value) > 366 * 86400) throw new RangeError("t must be within a year of the epoch");
    return value;
  });
  const origin = read(() => {
    const value = params.get("origin");
    if (value === null) return undefined;
    let parsed: string | undefined;
    try { parsed = new URL(value).origin; } catch { /* reported below */ }
    if (parsed !== value) throw new RangeError(`origin must be a bare origin such as https://example.com, got "${value}"`);
    return value;
  });
  const caseParam = read(() => id("case", params.get("case")));
  const scenario = read(() => id("scenario", params.get("scenario")));
  const cinematic = read(() => id("cinematic", params.get("cinematic")));
  const follow = read(() => id("follow", params.get("follow")));
  const selectedId = read(() => id("select", params.get("select")));
  const playing = read(() => flag(params.get("play")));
  const options: EmbedOptions = {
    embed: read(() => flag(params.get("embed"))) ?? false,
    showTitle: read(() => flag(params.get("title"))) ?? true,
    showControls: read(() => flag(params.get("controls"))) ?? true,
    ...(scenario !== undefined ? { scenario } : {}),
    ...(cinematic !== undefined ? { cinematic } : {}),
    ...(caseParam !== undefined ? { caseId: caseParam === "base" ? null : caseParam } : {}),
    ...(startOffsetS !== undefined ? { startOffsetS } : {}),
    ...(timeRate !== undefined ? { timeRate } : {}),
    ...(playing !== undefined ? { playing } : {}),
    ...(follow !== undefined ? { follow } : {}),
    ...(selectedId !== undefined ? { selectedId } : {}),
    ...(origin !== undefined ? { origin } : {}),
  };
  return { options, problems };
}

/** Messages a host page sends to an embedded simulator: `{ sim95: "<command>", ... }`. */
export type EmbedCommand =
  | { readonly sim95: "play" }
  | { readonly sim95: "pause" }
  | { readonly sim95: "seek"; readonly t: number }
  | { readonly sim95: "rate"; readonly rate: number }
  | { readonly sim95: "case"; readonly id: string | null }
  | { readonly sim95: "follow"; readonly id: string }
  | { readonly sim95: "select"; readonly id: string }
  | { readonly sim95: "getState" }
  /** Plays a cinematic script: `url` to fetch, or the `script` itself. */
  | { readonly sim95: "cinematic"; readonly url: string }
  | { readonly sim95: "cinematic"; readonly script: unknown }
  | { readonly sim95: "stopCinematic" };

/** Checks a received message; returns null for anything that is not a well-formed command. */
export function readEmbedCommand(data: unknown): EmbedCommand | null {
  if (typeof data !== "object" || data === null) return null;
  const message = data as Record<string, unknown>;
  switch (message.sim95) {
    case "play": case "pause": case "getState": case "stopCinematic": return { sim95: message.sim95 };
    case "cinematic":
      if (typeof message.url === "string" && message.url !== "" && message.url.length <= 2000) return { sim95: "cinematic", url: message.url };
      return typeof message.script === "object" && message.script !== null ? { sim95: "cinematic", script: message.script } : null;
    case "seek": return typeof message.t === "number" && Number.isFinite(message.t) ? { sim95: "seek", t: message.t } : null;
    case "rate": return typeof message.rate === "number" && Number.isFinite(message.rate) && message.rate !== 0 && Math.abs(message.rate) <= MAX_TIME_RATE ? { sim95: "rate", rate: message.rate } : null;
    case "case": return message.id === null || typeof message.id === "string" ? { sim95: "case", id: message.id } : null;
    case "follow": case "select": return typeof message.id === "string" && message.id !== "" ? { sim95: message.sim95, id: message.id } : null;
    default: return null;
  }
}
