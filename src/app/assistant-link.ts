// The page's end of web/public/sim95-connector.mjs: asks the connectors running on this computer for work and answers them.

/** As in the connector. */
export const CONNECTOR_PORTS = [47895, 47896, 47897, 47898, 47899];
const RETRY_MS = 3000;

export interface Work { readonly tool: string; readonly args: Readonly<Record<string, unknown>> }
export type Answer = { readonly text: string } | { readonly error: string };

export class AssistantLink {
  /** Who is connected, by port. */
  private readonly clients = new Map<number, string>();
  private stopper: AbortController | null = null;
  /** Whether the browser keeps this page from reaching the computer. */
  blocked = false;
  private readonly perform: (work: Work, client: string) => Promise<Answer>;
  private readonly changed: () => void;

  constructor(perform: (work: Work, client: string) => Promise<Answer>, changed: () => void) {
    this.perform = perform;
    this.changed = changed;
  }

  get running(): boolean { return this.stopper !== null; }
  get names(): string[] { return [...this.clients.values()]; }

  start(): void {
    if (this.stopper) return;
    this.stopper = new AbortController();
    void this.search(this.stopper.signal);
    this.changed();
  }
  stop(): void {
    this.stopper?.abort();
    this.stopper = null;
    this.clients.clear();
    this.changed();
  }

  /** Looks for connectors one after another, so that a browser that asks the user first asks once. */
  private async search(signal: AbortSignal): Promise<void> {
    while (!signal.aborted) {
      const blocked = await refused();
      if (signal.aborted) return;
      if (blocked !== this.blocked) { this.blocked = blocked; this.changed(); }
      for (const port of CONNECTOR_PORTS) {
        if (signal.aborted || this.clients.has(port)) continue;
        try {
          const { client } = await ask(port, "/hello", { signal }) as { client?: unknown };
          this.clients.set(port, typeof client === "string" ? client : "AI assistant");
          this.changed();
          void this.serve(port, signal);
        } catch { /* nothing runs there */ }
      }
      await new Promise(resolve => setTimeout(resolve, RETRY_MS));
    }
  }

  private async serve(port: number, signal: AbortSignal): Promise<void> {
    try {
      while (!signal.aborted) {
        const work = await ask(port, "/work", { signal }) as { id?: number; tool?: string; args?: Record<string, unknown> };
        if (work.id === undefined || !work.tool) continue;
        // The tool may have named itself since.
        let answer: Answer;
        try { answer = await this.perform({ tool: work.tool, args: work.args ?? {} }, this.clients.get(port)!); } catch (error) { answer = { error: error instanceof Error ? error.message : String(error) }; }
        await ask(port, "/answer", { signal, method: "POST", body: JSON.stringify({ id: work.id, ...answer }) });
      }
    } catch { /* it has gone; search finds the next */ }
    if (signal.aborted) return;
    this.clients.delete(port);
    this.changed();
  }
}

async function refused(): Promise<boolean> {
  // The permission's name now, and in the browsers that had it first.
  for (const name of ["loopback-network", "local-network-access"]) {
    try { return (await navigator.permissions.query({ name: name as PermissionName })).state === "denied"; } catch { /* no such permission here */ }
  }
  return false;
}
async function ask(port: number, path: string, init: RequestInit): Promise<unknown> {
  // A secure page may ask this computer if it says that is what it asks; the browser may want the user's permission.
  const response = await fetch(`http://127.0.0.1:${port}${path}`, { ...init, cache: "no-store", credentials: "omit", targetAddressSpace: "loopback" } as RequestInit);
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.json();
}

export interface Tool { readonly id: string; readonly name: string; /** A command to run in a terminal, or a file's text to add. */ readonly command?: string; /** What a browser opens to have the tool set itself up. */ readonly link?: string; readonly where?: string }

/** How each tool is told to start the connector, downloaded to the usual folder, for a page of this site. */
export function assistantTools(origin: string): Tool[] {
  const file = "Downloads/sim95-connector.mjs", shell = `node "$HOME/${file}" ${origin}`, config = { command: "node", args: [`\${userHome}/${file}`, origin] };
  return [
    { id: "claude", name: "Claude Code", command: `claude mcp add --scope user sim95 -- ${shell}` },
    { id: "cursor", name: "Cursor", link: `cursor://anysphere.cursor-deeplink/mcp/install?name=sim95&config=${encodeURIComponent(btoa(JSON.stringify(config)))}` },
    { id: "vscode", name: "VS Code", link: `vscode:mcp/install?${encodeURIComponent(JSON.stringify({ name: "sim95", ...config }))}` },
    { id: "codex", name: "Codex", command: `codex mcp add sim95 -- ${shell}` },
    { id: "other", name: "Other", where: "MCP settings file, with your own folder:", command: JSON.stringify({ mcpServers: { sim95: { command: "node", args: [`/path/to/${file}`, origin] } } }, null, 2) },
  ];
}
