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

Over three days from the epoch, Evanston sees 198 passes from all 20 satellites, the best reaching
about 85° elevation. Svalbard sees far more, since the orbits are near-polar.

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

Over one day the baseline never images Evanston. The 600 km orbit brings Evanston's longest gap
down to about 5 h, and the wider imager brings Sydney's down to about 7 h.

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
are connected at once 0.1% of the day on the mesh, and 21.4% with GEO and the low Arctic mask.
The Pacific UAV and the balloon, each served about 40–46% of the day, become the limit: that is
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
