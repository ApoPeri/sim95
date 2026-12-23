# Example scenarios

Open these from the **Scenarios** menu, or with **File → Open**. Every JSON file in this folder appears in the Scenarios menu under its scenario `name`, so adding a scenario means adding a file here. A scenario can also carry a study: its prose, cases, analyses, timeline and saved view. See [docs/studies.md](../docs/studies.md).

## `leo-imaging-passes.json`

Twenty sun-synchronous imaging satellites and three ground targets, for studying passes over a
site across a few days.

- **Constellation** — Walker delta 20/4/1 at 500 km, 97.4° inclination, J2 propagation, epoch
  2026-03-01T00:00:00Z. Each satellite carries a pushbroom imager: 1.5° along track, 12° across
  track, usable above 20° elevation.
- **Targets** — Evanston (10° mask), Svalbard (5°), Sydney (10°).

### Tracking passes over a target

1. Open the scenario, then open the **Trails** tab and find the **Target Passes** panel.
2. Pick a ground target, a window in **Days**, and how much to **Draw** at once, then press
   **Find Passes**. The trails drawn are whichever **Orbit Trails** boxes are checked above
   (ECI, ECEF, ground track); with none checked it draws the ground track.
   You can also run it from **Covg → Contact Analysis → Pass Trails**, which reuses that
   panel's duration, step and selected ground target.
3. Each pass is drawn as that trail cropped to the part of the pass the target can actually see,
   inside the yellow visibility ring. The ring is where a satellite at the pass altitude sits
   exactly on the target's elevation mask.
4. A run simulates the whole window, so it leaves the clock at the end of it with every pass
   recorded. Passes covering the displayed instant are drawn bright and annotated with the
   satellite, the pass window, and its peak elevation, so they light up as each satellite
   crosses: step or play the clock back through the window, or hold it on a pass with a
   cinematic script. Changing a setting re-runs the same window rather than advancing it.
5. **CSV...** lists every pass with start, end, duration and peak elevation.

Over three days from the epoch, Evanston sees 204 passes from all 20 satellites, the best reaching
about 89° elevation. Svalbard sees far more, since the orbits are near-polar.

### The study

The file is also a worked example of a study (see [docs/studies.md](../docs/studies.md)). It
describes its question, assumptions and limits, and gives each object a role. It compares three
cases: the baseline, every satellite raised to 600 km, and the imager widened to ±18° across
track. It declares three analyses:

- imaging windows per target;
- Svalbard downlink contact;
- target lighting.

Open it and press **Run Analyses** on the **Report** tab. Or from the command line:

```bash
node src/cli/sim95.ts run examples/leo-imaging-passes.json
```

Over one day the baseline images Evanston twice, with a gap of about 22 h. The 600 km orbit brings
that gap down to about 5 h, and the wider imager brings Sydney's from about 19 h to about 13 h.

Regenerate the file after changing the generator with `node tools/generate/make-imaging-scenario.mjs`.

## `sounding-rocket-tracking.json`

A suborbital rocket from the Virginia coast, tracked by a radar at the pad and a recovery ship
downrange. It is the worked example of the data layer (see [docs/authoring.md](../docs/authoring.md)):

- **The rocket flies from an ephemeris table** (`frame: "ECEF"`, a row every 5 s). It sits on the
  pad until launch at T+10 min, climbs to 213 km, and splashes down 104 km downrange 7.6 minutes
  later.
- **The questions are formulas** (`metric` analyses):
  - Is either tracker seeing it above 2°?
  - How long is it above 100 km?
  - How close does the ship come?
- **A `shape`** (12 m long, 44 cm across) draws the rocket at true size in close-ups. Follow it
  and zoom in, on the pad or in flight.
- **Two cases** put the ship 80 km or 200 km downrange.
- An **`x-generatedBy`** field records where the file came from.

At 80 km the ship comes within 23 km of the rocket near splashdown. At 200 km it never gets closer
than 97 km. Either way, one of the two trackers sees the rocket for about 99% of the flight.

Regenerate with `node tools/generate/make-sounding-rocket.ts`.

## `multi-source-comms.json`

Five data sources must reach either of two operations centres, one in Maryland and one in
Germany. It was written to test how far a scenario file alone can go.

- **Sources:**
  - a research ship in the North Atlantic;
  - a New York–London airliner;
  - a survey UAV near Hawaii;
  - a remote sensor site at 74.7°N;
  - a stratospheric balloon, flown from an Earth-fixed ephemeris table.
- **Relays:**
  - a 24-satellite LEO mesh (1,000 km, 53°) with crosslinks up to 5,000 km;
  - three GEO relays, linked to the mesh, in two of the three cases.
- **Questions:** `metric` analyses built on the `routeLatency` and `routeHops` quantities, which
  route through the live network at every step:
  - Can each source reach the nearer centre?
  - Are all five delivering at once?
  - How long is the UAV's route?
- **Cases:**
  - LEO mesh only;
  - mesh + GEO;
  - mesh + GEO with a 3° elevation mask at the Arctic site.

Over one day the mesh alone serves the ship and the airliner about 83% of the time. GEO closes
both to 100%. It does nothing for the Arctic site (2.5%) until the mask drops to 3°, since the
60°W relay sits at about 6.7° there; then the site is served 100% of the day. All five sources
are connected at once 0.1% of the day on the mesh, and 21.3% with GEO and the low Arctic mask.
The Pacific UAV and the balloon, each served about 40–45% of the day, become the limit: that is
the next thing to fix.

Regenerate with `node tools/generate/make-comms-scenario.ts`. `--pairs` writes the same study as one
`network` analysis per source–sink pair instead, which is what the file format could express
before route quantities existed.

## `lunar-eclipse-relay.json`

The showcase: two lunar landers, a relay pair on Moon-centred orbits, the Deep Space Network,
and an Earth night imager that draws a custom sensor contour of moonlight, all on the total
lunar eclipse of 3 March 2026 (totality 11:04–12:03 UTC).

- **Landers on the Moon**, each pinned to its site by a two-row `MOON_FIXED` ephemeris, so they
  turn with the Moon (IAU orientation model) and stay on the surface however far the clock runs:
  - on the rim of Shackleton crater (89.67°S), where Earth stays just above the horizon this week;
  - in Schrödinger basin (75°S, 132°E) on the far side, which never sees Earth.
- **Two relays** on an elliptical lunar frozen orbit (880 × 8,730 km, 13.2 h), apolune over the
  south pole, half an orbit apart: `centralBody: "moon"` with the numerical propagator, Earth and
  Sun gravity and solar pressure. Each points an antenna (`pointing.mode: "track"`) at the far-side
  lander.
- **A live lunar network**: landers to relays (inter-constellation links), relay crosslink, and
  links down to Goldstone, Madrid and Canberra, with Earth and the Moon blocking the view. `metric`
  analyses route through it with `routeLatency`.
- **A custom sensor contour**: the Lantern night imager (830 km, sun-synchronous, 01:30 ascending
  node) carries a day–night band whose `advanced.custom.expression` maps moonlight on the ground,
  as a share of an overhead full Moon:

  ```text
  sunElevationDeg < -12 && moonElevationDeg > 0 ? 100 * moonIllumination * sind(moonElevationDeg) : 0
  ```

  Select Lantern to see it drawn under the sensor. The same expression is the sensor's
  `expressionGate`, so `sensorContacts` and `coverage` only count looks with enough moonlight.
  Its targets are three fishing fleets (movers), whose deck lights are what such sensors pick out.
- **Cases**: with and without the relays, and a sweep of the imager's moonlight threshold
  (25%, 50%, 75%).

Over the day:
- Shackleton has under half the Sun's disc for 2.8 h (10:07–12:53 UTC) and is fully dark at
  10:55. The relays, thousands of kilometres out, are eclipsed later, about 11:23–13:28.
- Schrödinger reaches a DSN complex 100% of the day through the relays (about 1.27–1.34 s one
  way) and 0% without them. Both relays are in its view 58% of the time.
- Shackleton reaches the DSN directly 99.9% of the day; the relays only fill one four-minute gap.
- At a 25% threshold the imager sees the three fleets in 6 windows (28 min). At 50% the Barents
  Sea trawlers drop out, and at 75% only one window over the Sea of Japan is left. Over the day,
  93% of 30°N–75°N is imaged by moonlight at least once.

The moonlight formula reads the Moon's phase, not Earth's shadow on it, so during totality it
still reports full moonlight. See the scenario's `limitations`.

A cinematic tour of it is in `web/public/cinematics/lunar-eclipse-relay.json` (72 s): open
`/?cinematic=cinematics/lunar-eclipse-relay.json`, or load it with **File → Open**.

Regenerate with `node tools/generate/make-lunar-scenario.ts`.

## `lowthrust-moon-spiral.json`

A solar-electric spacecraft reaches the Moon on 1 N of thrust: the full low-thrust
Earth–Moon transfer, flown by the simulator rather than drawn.

- **The mission** — a 1,000 kg Hall-thruster orbiter (SMART-1 class, 1 mm/s² at departure)
  is released in a standard GTO on 1 March 2026. Its `lunarTransfer` maneuver spirals out
  under orbit-averaged Q-law guidance — thrusting only in sunlight, retargeting every
  revolution so the growing apoapsis stays phased with the Moon's own motion — then the
  encounter, powered capture and lunar orbit shaping are integrated numerically under
  Earth, Moon and Sun gravity. Arrival is a polar lunar orbit at 2,260 km.
- **The timeline** — separation, the end of the 79-day spiral, sphere-of-influence entry,
  capture at day 124 and the mission orbit at day 153 are real solver milestones, written
  into `events` by the generator. Total cost: 309 kg of xenon and 6.5 km/s of low-thrust Δv.
- **The parametric study** — a `thrust` parameter (600 / 1,000 / 1,500 mN, exposed as a
  slider in embedded pages) drives a case sweep: at 0.6 N the transfer takes 273 days, at
  1.5 N just 93. A `no-eclipses` case fires through shadow (137 days), and the
  over-powered 2 N case never arrives at all — the faster spiral meets the Moon at a speed
  the capture cannot survive, and the Maneuvers panel says so.
- **Analyses** — first-week altitude across all thrust levels (the spiral divergence is
  visible within days), the range collapse through encounter week, speed through the
  capture, and the lunar-range oscillation of the finished mission orbit.
- The Deep Space Network tracks the orbiter the whole way out; a lander on the rim of
  Shackleton crater waits at the destination.

Regenerate with `node tools/generate/make-lowthrust-moon-scenario.ts` — it re-solves the
transfer and rewrites the milestone events.

## `free-return.json`

The flagship demo: a crewed lunar flyby, from the launch pad to the recovery ship, flown from
physics and set in a crowded sky.

- **The flight** is one ephemeris table built by `tools/generate/free-return.ts`. A heavy
  launcher lifts off from Pad 39A at sunset on 3 March 2027 and flies a guided ascent to a
  185 km parking orbit. A 21-minute TLI burn (3.3 km/s) follows. The capsule then coasts under
  Earth J2, Moon and Sun gravity past the far side at 7,461 km and climbs to 463,845 km, farther
  than Apollo 13's record. It returns on its own 12.1 days after launch: a lifting entry at
  11.0 km/s and 7.8 g, then parachutes into the Atlantic at 13.1°N 55.7°W. The generator solves
  the launch time, the coast and the burn (Nelder–Mead) so that the Moon's gravity bends the path
  home with no further burn.
- **The launcher** is drawn at true size (98 m) on the pad and through ascent, with the capsule
  riding on top of it. After separation the spent stage burns for disposal and flies on past
  the Moon.
- **The sky around it**:
  - 42,600 broadband satellites in five megaconstellation shells;
  - a 66-satellite polar mesh with optical crosslinks and gateways;
  - three GEO data relays and an orbital station;
  - two lunar relays on frozen orbits and a lander on the rim of Shackleton crater;
  - the Deep Space Network, a recovery ship and helicopter, and an airliner using the mesh.
- **Analyses**:
  - The crew's route to the DSN, with and without the lunar relays. Behind the Moon, Earth is
    hidden for 44 minutes, and only the relays close that gap.
  - Distance from Earth, against the Apollo 13 record.
  - Altitude above the Moon.
  - Ascent altitude, entry speed and sunlight on the capsule.
  - The airliner's latency through the mesh.
- **The cinematic**, `web/public/cinematics/free-return.json` (158 s), runs from the shells to
  liftoff from the Banana Creek stands, then TLI, Earth setting behind the Moon, Earthrise over
  the limb, the record distance, the night entry and splashdown. Open
  `/?cinematic=cinematics/free-return.json`. The deep-space shots are framed numerically with
  the viewer's own camera model, so Earth and the Moon land where the script means them to.

Regenerate both files with `node tools/generate/make-free-return-scenario.ts`. Add `--solve` to
re-run the targeting from the stored guess.

## `canal-watch-1-altitude.json` … `canal-watch-5-deployment.json`

A five-step design study for a 20-satellite imaging constellation over the Panama and Suez
canals, the Strait of Malacca and two Mediterranean straits, with crosslinks so the satellites
can relay their own data to the ground. Each file is one step, and
`web/public/canal-study/` is the article that embeds all five (open `/canal-study/` on the dev
server, or `dist/canal-study/` after a build).

1. **Altitude** — seven altitudes from 400 to 700 km with a fixed imager (4.7 µrad IFOV, ±30°
   field of regard). The footprints are coloured by ground sample distance. 500 km is the highest
   altitude that meets 3.0 m at the edge of the field of regard.
2. **Planes and phasing** — all 21 Walker patterns 20/P/F at 500 km, ranked by the longest gap at
   the worst-served site. 20/10/0 is best at 2.3 h.
3. **Power and thermal** — the sized bus (1.3 m² of arrays, 340 Wh battery, 0.46 m² radiator) on
   every satellite, with and without the crosslink load.
4. **Crosslinks** — up to four optical links per satellite against downlink-only operation, and
   against the same links on 20/10/2. With crosslinks each satellite has a route to one of three
   ground stations about 57% of the day instead of 6%.
5. **Deployment** — each plane's pair is dropped at 450 km and climbs to 500 km on a 13 mN Hall
   thruster. The second satellite starts three days later and ends up 180° ahead.

Regenerate the files and the page's `results.json` with `node tools/generate/make-canal-study.ts`
(about two minutes; `--no-run` writes the scenarios only).

## `staggered-rings.json`

Walker 20/10/0 at 70° and 550 km: slot 1 of every plane forms ring A, slot 2 forms ring B, and
each ring is a permanent crosslink chain (`"topology": "ring"`). The study compares the plain
pattern, ring A's alternate members staggered 15° along track, whole planes staggered 15°, 9° and
90°, and 22/11/0. It measures revisit by latitude for a wide-area receiver at 5° and 10°
elevation masks, node conjunctions, ring link lengths against a 100 km atmosphere clearance, and
real-time routes to seven ground stations. The article page is `web/public/ring-study/`.

Regenerate with `node tools/generate/make-ring-study.ts` (about 40 seconds).
