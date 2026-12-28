# SpaceSim95

Browser-based satellite and space-domain simulator: orbit propagation (two-body, J2, SGP4/TLE, numerical with Earth–Moon–Sun forces), Moon-centred orbits and Earth–Moon three-body (CR3BP) tools, closed-loop command-path analysis (followers holding a standoff on a manoeuvring target), parametric sweeps with variables, formulas, constraints and objectives of your own and a parallel coordinates plot, self-describing studies (prose, cases, declared analyses and a saved view in the scenario file, shown on the Report tab and runnable with `node src/cli/sim95.ts run`; see docs/studies.md), embedding a live scenario in any web page with one script tag (see docs/embedding.md), new scenarios written as plain JSON with trajectory tables, formula analyses and custom fields, checked by a generated JSON Schema (see docs/authoring.md), ground stations and passes, sensor coverage, synthetic optical and multistatic SAR imagery with lighting (see docs/synthetic-imagery.md), constellations, RF/networking, RPO, and scripted cinematic camera paths with an optional film look, music and recording to video, rendered with Three.js. The physics core is pure TypeScript with no DOM dependencies, plus an AssemblyScript WebAssembly kernel for coverage visibility.

## Quick start

Requires Node.js 22.18 or newer.

```bash
npm install
npm run dev        # build the WASM kernel and start Vite at http://127.0.0.1:5173
```

## Install as a package

`npm pack` builds an installable `sim95-0.1.0.tgz`. It holds the simulator, the embed loader, the
`sim95` command (`new`, `validate`, `run`, `serve`, `site`, `docs`), the headless library, the
schema and the guides. In any project:

```bash
npm install ./sim95-0.1.0.tgz
npx sim95 new public/launch.json --from rocket
npx sim95 site public          # copies the simulator into public/sim95/
npx sim95 serve public         # preview
```

See docs/package.md.

## Scripts

| Command | What it does |
| --- | --- |
| `npm run dev` | WASM build + Vite dev server |
| `npm test` | WASM build + unit tests (`node --test`) |
| `npm run test:browser` | Production build + a quick set of Playwright browser tests |
| `npm run test:browser:all` | Production build + every Playwright browser test |
| `npm run typecheck` | `tsc --noEmit` |
| `npm run build` | WASM, typecheck, app bundle (`dist/`), and the library and `sim95` command (`lib/`) |
| `npm pack` | Build, check that no private scenario is included, and write the installable tarball |
| `npm run check` | Unit tests + full build |
| `npm run validate -- file.json` | Check a scenario file and list every problem with its path |
| `npm run schema` | Regenerate `schema/scenario.schema.json` from the types (a unit test fails when it is stale) |

## Layout

```text
web/                    Vite root: the page shell and files served as-is
  index.html            app entry
  layout.html           classic UI layout template (legacy script tags stripped at build)
  public/textures/      Earth and Moon textures (see CREDITS.md)
  public/sim95-embed.js loader script for embedding a scenario in another page
  public/embed-demo/    example article with an embedded study
src/
  core/                 headless physics and mission model (built to lib/core; the package's library)
    frames/             time, ECI/ECEF frames, geodesy, Earth orientation
    environment/        Sun, Moon, gravity fields, atmosphere, eclipses, line of sight
    propagation/        two-body/J2, SGP4, numerical propagator, ephemeris tables, movers
    maneuvers/          impulsive and low-thrust maneuvers, propulsion, RPO, control loops
    spacecraft/         bus power and thermal, attitude, vehicle shapes
    sensors/            sensor geometry and custom sensor expressions
    access/             contacts, sensor contacts, passes, coverage
    network/            links, routing, store-and-forward, RF budgets
    scenario/           the mission model, scenario files, validation, REPL commands
    study/              studies, cases, analyses, metrics
    view/               data behind the 3D view: trails, cinematic scripts
  app/                  browser UI
    viewer/             Three.js viewer and everything it draws
    panels/             side panels, dialogs and charts
    analysis/           the analysis worker and its message protocol
    embed/              embedded mode
  cli/                  the sim95 command: new, validate, run, serve, site, docs (built to lib/cli)
  wasm/                 coverage kernel: AssemblyScript source (assembly/), asconfig and its loader
tests/
  unit/                 node:test suites for src/core and app helpers
  browser/              Playwright specs
tools/
  generate/             scripts that generate tables, textures, the schema and example scenarios
  gmat/                 GMAT cross-validation
  bench/                timings and result fingerprints of the heavy work (node tools/bench/bench.ts)
  check-package.ts      npm pack guard against private scenarios
docs/                   architecture, physics/frames contract, scenario authoring, studies, embedding
schema/                 JSON Schema for scenario files (generated by tools/generate/make-schema.ts)
examples/               sample scenarios (Scenarios menu in the app)
```

See [docs/architecture.md](docs/architecture.md) for the design and data flow, and [docs/physics-and-frames.md](docs/physics-and-frames.md) for the model's limitations. Borrowed code and map-data credits are in [docs/third-party-notices.md](docs/third-party-notices.md).

## License

MIT
