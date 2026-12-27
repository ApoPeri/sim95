# The sim95 package

One install gives a website, a script or an AI assistant everything needed to write, check, run
and embed scenarios:
- the built simulator;
- the embed loader;
- the `sim95` command;
- the headless library;
- the schema, guides and worked examples.

## Install

The package is not on a registry yet. Build a tarball from this repository:

```bash
npm pack        # builds everything, checks it, writes sim95-0.1.0.tgz (about 40 MB, mostly Earth maps)
```

Then, in any project:

```bash
npm install ./path/to/sim95-0.1.0.tgz
```

`npm pack` refuses to run with `SIM95_PRIVATE` set, and checks that no private scenario is in the
build. `"private": true` in package.json stops an accidental `npm publish`. Remove it when you mean
to publish, to npm or to a private registry.

## From an empty folder to an embedded scenario

```bash
npx sim95 new public/launch.json --from rocket   # or a small blank one: npx sim95 new public/launch.json
npx sim95 validate public/launch.json            # every problem, with its path and a fix hint
npx sim95 run public/launch.json                 # the scenario's analyses, for every case
npx sim95 site public                            # copies the simulator into public/sim95/
```

Then any page in `public/` embeds the scenario:

```html
<script src="sim95/sim95-embed.js"></script>
<div data-sim95-scenario="launch.json" data-case="far" data-height="520"></div>
<script>
  const sim = document.querySelector("[data-sim95-scenario]").sim95;
  sim.on("ready", () => sim.follow("rocket"));
</script>
```

To preview it exactly as it will be deployed, with the folder at `/` and the simulator at
`/sim95/`, run:

```bash
npx sim95 serve public
```

If the folder has no `index.html`, `/` lists its scenarios with links to open or embed each.
Deploy the folder to any static host. Run `npx sim95 site public` again after upgrading the package.

## With an AI assistant

`npx sim95 docs` prints where the authoring guide, embedding guide, schema and examples are
installed, and a prompt to start from. Point the assistant at those files and ask it to:
- write the scenario;
- run `npx sim95 validate` and fix what it reports;
- write the page that embeds it.

Files made by `sim95 new` carry a `$schema` path to the installed schema, so editors complete and
document every field.

## Connect an AI coding tool to the open page

Claude Code, Cursor, VS Code, Codex and other tools that speak the Model Context Protocol can work on
the scenario open in your browser. In the simulator choose **Help > Connect an AI Assistant**:
1. Download the connector, one file that needs Node.js and nothing else.
2. Add it to your tool, with the button or the command shown.
3. Press **Connect**. The browser may ask whether the page may reach this computer; allow it.
   Safari lets no secure page do so: use Chrome, Edge or Firefox.

The tool can then run the REPL's commands and read the scenario. It can replace the scenario only
while **Allow changes** is ticked, and Undo takes that back. The REPL shows all it does.

The connector (`web/public/sim95-connector.mjs`) listens at 127.0.0.1 only, on the first free port
from 47895 to 47899, and answers only pages of the site it was set up for. What the tool reads goes
to whatever AI service that tool uses.

## Commands

| Command | What it does |
| --- | --- |
| `sim95 new <file> [--from blank\|rocket\|comms\|imaging\|lunar]` | Start a scenario: a small valid one, or a copy of a worked example |
| `sim95 validate <file>... [--json]` | Shape, simulator rules and a dry run; exit code 1 on errors |
| `sim95 run <file> [--case a,b] [--csv out.csv]` | Run the declared analyses; print the study report |
| `sim95 serve [folder] [--port 4195] [--host 127.0.0.1]` | Preview a site folder, with the simulator at `/sim95/` |
| `sim95 site <folder> [--force]` | Copy the simulator into `<folder>/sim95/` |
| `sim95 docs` | Where the guides, schema and examples are; a prompt for an assistant |

## As a library

```js
import { parseMission, simulateMission, runStudyToCompletion, checkSchema } from "sim95";
import schema from "sim95/schema" with { type: "json" };

const mission = parseMission(text);
const snapshot = simulateMission(mission, mission.epochUnixS + 600); // every object's state
const results = runStudyToCompletion(mission);                       // every analysis, every case
```

`sim95` exports every core module: the scenario types, propagation, frames, contacts, coverage,
networks, studies and the rest. Each is also available on its own as `sim95/core/<name>`, for
example `sim95/core/ephemeris`. It is plain ES modules with type
declarations and no DOM dependency. Its only runtime dependency is `satellite.js`, for TLEs.
`sim95/embed` resolves to the loader script, for bundlers that copy assets.

## What is in it

```text
dist/       the simulator: a static site (index.html, assets, Earth and Moon maps, sim95-embed.js)
lib/core/   the headless library (JS and .d.ts)
lib/cli/    the sim95 command
schema/     scenario.schema.json
docs/       authoring.md, embedding.md, studies.md, package.md
examples/   sounding-rocket-tracking, multi-source-comms, leo-imaging-passes, lunar-eclipse-relay
```
