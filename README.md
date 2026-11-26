# SpaceSim95

Browser-based satellite and space-domain simulator: orbit propagation (two-body, J2, SGP4/TLE, numerical with Earth–Moon–Sun forces), Moon-centred orbits and Earth–Moon three-body (CR3BP) tools, ground stations and passes, sensor coverage, constellations, RF/networking, RPO, and scripted cinematic camera paths, rendered with Three.js. The physics core is pure TypeScript with no DOM dependencies, plus an AssemblyScript WebAssembly kernel for coverage visibility.

## Quick start

Requires Node.js 22.18 or newer.

```bash
npm install
npm run dev        # build the WASM kernel and start Vite at http://127.0.0.1:5173
```

## Scripts

| Command | What it does |
| --- | --- |
| `npm run dev` | WASM build + Vite dev server |
| `npm test` | WASM build + unit tests (`node --test`) |
| `npm run test:browser` | Production build + Playwright browser tests |
| `npm run typecheck` | `tsc --noEmit` |
| `npm run build` | WASM, typecheck, headless core library (`lib/`) and app bundle (`dist/`) |
| `npm run check` | Unit tests + full build |

## Layout

```text
app/                  Vite root
  index.html          app entry
  layout.html         classic UI layout template (legacy script tags stripped at build)
  public/textures/    Earth textures (see CREDITS.md)
src/
  core/               headless physics and mission model (published to lib/)
  app/                browser UI, Three.js viewer, workers
  wasm/               TypeScript loader for the WASM kernel
wasm/                 AssemblyScript kernel source and asconfig
tests/
  unit/               node:test suites for src/core and app helpers
  browser/            Playwright specs
docs/                 architecture, physics/frames contract, cinematic script guide
examples/             sample scenarios (File → Open in the app)
tools/                scenario generation scripts
```

See [docs/architecture.md](docs/architecture.md) for the design and data flow, and [docs/physics-and-frames.md](docs/physics-and-frames.md) for the model's limitations.

## License

MIT
