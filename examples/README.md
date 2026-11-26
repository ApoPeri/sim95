# Example scenarios

Open these from the **Scenarios** menu, or with **File → Open**. Every JSON file in this folder appears in the Scenarios menu under its scenario `name`, so adding a scenario means adding a file here.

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

Regenerate the file after changing the generator with `node tools/make-imaging-scenario.mjs`.
