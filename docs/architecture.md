# SpaceSim95 architecture

## Supported application

The supported application is the deliberately reduced TypeScript implementation. The original layout `web/layout.html` is kept as the layout template the classic UI is built from; its legacy script tags are stripped at build time. The legacy engine it used to load (`spacesim95-*.js`, the `assembly/` WebAssembly sources and their `asconfig.json`) has been moved out of this repository to the sibling directory `../archive_sim95/` as reference only. It is not imported, compiled, or deployed, contains unvalidated physics, and remains in this repository's Git history.

```text
web/index.html
  └─ src/app/classic-main.ts               DOM controller and animation lifecycle
       ├─ src/app/viewer/viewer.ts          Three.js renderer, camera, drawable resources
       │    └─ render-frame.ts              physical-to-render coordinate conversion
       └─ src/core/scenario/mission.ts      scenario validation and snapshots
            ├─ propagation/orbit.ts         two-body elements → ECI state
            ├─ frames/frames.ts             Earth rotation and state transforms
            ├─ frames/geodesy.ts            WGS84 geodetic ↔ Earth-fixed position
            └─ environment/observation.ts   ENU look angles, range rate, occultation

src/core/frames/clock.ts               explicitly driven simulation clock
src/core/types.ts                      frame-tagged state and SI/radian inputs
src/core/constants.ts                  physical/model constants
src/core/vector.ts                     immutable vector operations
src/core/validation.ts                 numerical boundary validation
src/core/index.ts                      headless public exports
```

The data flow is one-way: inputs → validated scenario → timestamped physical snapshot → readouts and rendering. No physics function reads a scene object, DOM node, browser global, or system clock. No mutable state is exposed on `window`. Numerical results own their arrays; there are no shared WASM result buffers.

## Frame boundaries

Both physical frames are right-handed and Z-up. The type parameter and runtime `frame` distinguish `CartesianState<"ECI">` from `CartesianState<"ECEF">`. State transformations include rotational velocity terms. Function and property names carry units; generic vector helpers are internal mathematical operations without implicit unit conversion.

The rendering adapter alone maps `(x, y, z)` to `(x, z, -y)` in Earth-radius display units. In ECI view, the Earth rotates and the orbital plane remains fixed. In ECEF view, the Earth remains fixed and the orbital plane is rotated by the inverse Earth angle at the displayed instant. Changing the view must not alter observation results or time.

The exact simplified frame/time contract and physics limitations are in [docs/physics-and-frames.md](physics-and-frames.md). Do not relabel the uniform-rotation model as high-precision GMST, GCRF, TEME, or ITRF.

## Validation boundaries

The mathematical propagator accepts bound elliptic elements and an optional positive gravitational parameter. The Earth scenario adds a conservative above-surface periapsis constraint. Ground station masks and heights are validated separately from general geodetic conversion. Singular observations (coincident observer and target) fail explicitly; undefined azimuth is represented by `null`.

The browser converts displayed km/degrees into metres/radians once, before scenario validation. A rejected edit must leave the previous scenario intact. Time is explicit and repeatable: the simulation clock accepts elapsed wall seconds but never reads wall time itself. Backgrounding the browser pauses playback instead of silently advancing by a large frame gap.

## Build and verification

- `npm ci`: reproduce the locked dependencies with Node 22.18+.
- `npm test`: headless Node tests, reading TypeScript source directly.
- `npm run typecheck`: strict application, library, and test checks.
- `npm run build:core`: ES modules plus declarations in `lib/`, compiled without DOM/Node types.
- `npm run build`: typecheck, headless library, and static browser bundle in `dist/`.
- `npm run test:browser`: a quick set of production-browser integration tests using Playwright Chromium; `npm run test:browser:all` runs them all.
- `npm run dev`: Vite with `web/` as root; not the legacy root HTML.

The runtime core has no dependencies. Three.js is a locally pinned browser dependency, replacing the legacy CDN/import-map approach. Vite uses relative asset URLs for static subpath hosting. Existing output files are not deleted automatically by the configured build.

## Extending the model

Before restoring a legacy feature, define its inputs, frames, units, time scale, supported domain, and reference tests. Add force models, attitude/sensor geometry, coverage, or SGP4 behind explicit APIs, not UI switches that reuse incompatible coordinates. Keep a single authoritative propagation path. WASM optimizations must demonstrate numerical parity with the reference implementation before becoming selectable.

## WebAssembly acceleration

Coverage analysis evaluates grid-point visibility through `CoverageVisibilityKernel` (`src/core/access/coverage-kernel.ts`). The core defines only the interface and the flat `Float64Array` layouts (grid points, satellite Earth-fixed positions, sensor axes rotated into ECEF, geometry and constraints); it has no WebAssembly dependency, and `analyzeCoverage` without a kernel is the TypeScript reference.

```text
src/wasm/assembly/coverage-visibility.ts  AssemblyScript kernel (stub runtime, no imports)
src/wasm/asconfig.json                    → src/wasm/build/coverage-visibility.wasm (generated, gitignored)
src/wasm/coverage-visibility-kernel.ts    instantiates the module and implements the interface
src/app/analysis/analysis-worker.ts       loads the kernel once; falls back to TypeScript on failure
```

The kernel performs only the per-sample visibility test; propagation, sensor pointing, and statistics stay in TypeScript. Inputs are copied into module memory and results are copied into caller-owned arrays, so no WASM buffer escapes. Sensor tests run in ECEF, which is equivalent to the reference ECI test because both vectors rotate together. `tests/unit/coverage-kernel.test.ts` requires identical coverage results to the reference across every sensor shape, pointing mode, and constraint; `npm run build:wasm` runs automatically before `dev`, `test`, and `build`.

Legacy behavior is not an oracle. In particular, do not carry forward texture alignment offsets, mesh-derived physics, mixed Earth radii, spherical conversions labeled geodetic, or standard ECI and TEME interchangeability.

## Earth surface shading

`app/earth-textures.ts` loads the four Earth maps (the 8K Natural Earth III day basemap, 8K night and cloud maps, and a 4K normal map), which `app/map-loader.ts` unpacks off the main thread and sends to the GPU in strips so that the view keeps moving, and `app/earth-shaders.ts`
consumes them. Both the globe and the cloud shell derive their texture coordinate from the
model-space surface normal as a plain equirectangular mapping rather than from mesh UVs, so the
mapping is explicit and east/north are known exactly — which is what the tangent-space normal
map needs. Two conventions in that map were measured from the map itself rather than assumed,
using known slopes with flat ocean as the baseline: red encodes east, and green encodes **south**
(inverted from the OpenGL convention). There is no specular ocean glint. The day map is cloudless; the cloud map is a separate shell layer.

## Orbit trails

`core/trail-cache.ts` keeps trails smooth and cheap while the clock runs. Time is cut into cells
on a grid anchored at the Unix epoch; the grid step is a power of two of seconds. It is set by the
window and the panel's max step, and stays fixed as the window slides. Each cell is sampled once
and cached: its start point, plus midpoints wherever the path bends more than about a degree, in
ECI or ECEF. So points go where the path curves: dense round a perigee, sparse along a
transfer's outer arc.

As the window slides, only the cells newly inside it are sampled. The body changes only when a
cell boundary is crossed, so the viewer re-uploads it rarely. The two partial cells at the
window's edges are short end pieces to the exact positions at that frame's start and end time, so
the head sits on the vehicle every frame.

Cells fill from the head backwards within a few milliseconds a frame, so a long trail, or one per
satellite with **Trails for: All satellites**, appears progressively instead of stalling. Trail
lines store vertices relative to a point near the head and are moved there. float32 then keeps
centimetres where a close-up camera looks.

`app/trail-set.ts` holds one cache per satellite shown and splits a point budget between them.

## Close-ups

The near plane is half the distance to the nearest thing the camera could be next to:
- the ellipsoid below;
- satellites (less their drawn size);
- sensor cones;
- ground sites and movers;
- the Moon.

That lets a followed vehicle be approached to metres without clipping, and keeps depth precision
for everything further away. A satellite's `shape` (`core/vehicle-shape.ts`) is drawn at true
scale by `app/vehicle-shapes.ts` once it spans a few pixels, replacing its marker.

Below 150 km, `app/ground-patch.ts` draws a finely divided piece of the true ellipsoid under the
camera, out past the horizon, with the globe's own material. The 128×96 globe's facets lie up to
2 km inside the surface, which would otherwise leave a vehicle on its pad hanging in the air.
Ground-site pins are raised by half their on-screen height, so their tips touch the site at any
zoom. Close in on a followed object, the camera's up turns to the local vertical, so the horizon
stays level.

## Target passes

`core/target-passes.ts` turns contact windows into drawable passes: `analyzeTargetPasses` asks
`predictContacts` for each satellite's windows over one ground target, then samples the requested
trail (ground track, Earth-fixed or inertial) only inside those windows, so the drawn trail is the
ground track cropped to the target's visibility. `targetVisibilityFootprint` returns the ring where
a satellite at the pass altitude sits on the target's elevation mask — a spherical approximation,
accurate to about 0.1° of elevation, sized from the highest sampled pass altitude so it encloses
every drawn track. One request records every trail kind the Orbit Trails checkboxes have active, sampling each
satellite state once. `app/classic-passes.ts` owns the panel and the CSV, leaves the clock at the
end of the simulated window, and exposes the run as the `target-passes` action so Contact Analysis
can hand over its own window; the viewer holds one line pair per trail kind and decides per frame
which passes are drawn, highlighted and annotated.

## Cinematic scripts

`docs/cinematic-scripts.md` defines a versioned JSON format for directed playback, written to be authored by a language model. The core splits the feature into three pure stages:

```text
src/core/view/cinematic-script.ts     strict parser; errors carry the JSON path ($.timeline.keyframes[3].camera.target)
src/core/view/cinematic-scenario.ts   friendly units → validated Mission; cross-reference checks
src/core/view/cinematic-timeline.ts   script seconds → sim time, camera blend, layers, selection, caption;
                                 camera shots → ECI poses from a snapshot
src/app/panels/classic-cinematic.ts     player: drives the clock, camera, toolbar layers and caption overlay
```

`geodesy.liftAboveEllipsoid` keeps every resolved shot outside the Earth, and `render-frame.liftRenderPointAboveEarth` (applied in `viewer.applyCamera` and once per rendered frame) does the same for blends, follow mode and user drags, so no camera path passes through the globe.

The evaluator is a function of elapsed playback time only, so playback is deterministic and seekable. `tests/unit/cinematic.test.ts` parses and plays every example in the guide, including a check that tracking ground shots of stations only point at objects above the horizon. Ground shots resolve the observer's local east-north-up frame (`groundSkyFrame`), and the viewer draws it as the sky grid (`src/app/viewer/sky-grid.ts`).

### Cinematic look and recording

The Camera Editor's **Cinematic Look** and **Record Video** boxes (`src/app/panels/classic-cinematic-look.ts`) are off until used, and nothing in `src/app/cinematic/` is loaded before then.

```text
src/app/cinematic/film-light.ts     the worlds and the sky traced per pixel (sky-shader.ts), bloom, film tone curve
src/app/cinematic/film-scale.ts     exposure for what is in view; resolution for what the machine can do
src/app/cinematic/lunar-relief.ts   the Moon's heights solved from its slope map, in a worker
src/app/cinematic/score.ts          the music, synthesised in a worker; music.ts plays it
src/app/cinematic/recorder.ts       frame-by-frame recording; frame-gather.ts blends motion blur, mp4.ts writes the file
```

Film light draws behind the ordinary scene. The globe and the Moon then draw into the depth buffer only, so satellites, links, trails and handles are hidden by them exactly as before. Live, it lowers its own resolution to keep the view moving, and gives the resolution back when lowering it does not help.

While recording, `OrbitViewer.setCapture` fixes the picture's size and supplies the time, and the page's own animation loop stands aside. Each frame is drawn at its own time however long that takes, so a recording does not depend on the speed of the machine. It waits for maps, trails and terrain that are still loading. The page's labels are drawn over each frame.
