# Writing a new scenario

A scenario is one JSON file. Writing one, by hand or with an AI assistant, needs no code changes.
The file can describe objects the simulator models itself (orbits, ground sites, ships and
aircraft) or trajectories computed anywhere else. It can ask its own questions with formulas, and
carry any data of its own. This page is the short path; [studies.md](studies.md) and
[embedding.md](embedding.md) have the details.

## The loop

With the installed package (see [package.md](package.md)), each step is a `sim95` command:
- `npx sim95 new my-scenario.json` starts one;
- `npx sim95 validate my-scenario.json` checks it;
- `npx sim95 run my-scenario.json` runs its analyses;
- `npx sim95 serve` shows it.

In this repository the same steps are:

1. Start from an example in `examples/`, or from the skeleton below.
2. Validate it:

   ```bash
   node src/cli/sim95.ts validate my-scenario.json
   ```

   It checks every field's shape against [`schema/scenario.schema.json`](../schema/scenario.schema.json),
   then runs the simulator's own checks (ranges, references, physics, every study case), then
   propagates every object. It lists every problem with its path, for example
   `satellites[sat-2].orbit.eccentricity: must be a number`. It also flags misspelled fields,
   which would otherwise be ignored: `propogator: is not a known field (did you mean "propagator"?)`.
   Add `--json` for output a script or a model can read.
3. Run its analyses: `node src/cli/sim95.ts run my-scenario.json`.
4. Look at it: put the file in `examples/` and open it from the **Scenarios** menu, or serve it
   and open `/?scenario=<url>`. Then embed it in a page (see [embedding.md](embedding.md)).

Add `"$schema": "../schema/scenario.schema.json"` (the path from the file to the schema) at the top,
and editors such as VS Code complete field names and show each field's documentation as you type.

## Skeleton

Units are SI throughout: metres, seconds, radians, m/s. Times are UTC Unix seconds, or seconds
after the scenario `epochUnixS` where a field says "offset".

```json
{
  "$schema": "../schema/scenario.schema.json",
  "version": 1,
  "name": "My mission",
  "epochUnixS": 1780322400,
  "study": { "summary": "What this studies and why.", "durationS": 86400 },
  "groups": [],
  "satellites": [],
  "stations": [],
  "movers": [],
  "analyses": []
}
```

## What can be in it

| To model | Use | Notes |
| --- | --- | --- |
| A satellite on an orbit | `satellites[]` with `orbit` (Keplerian elements) and optional `propagator` (`twoBody`, `j2`, `numerical`) or `tle` | `groups[]` makes constellations; `sensors[]` adds payloads |
| **Anything flown elsewhere** | `satellites[]` with `ephemeris` instead of `orbit` | A table of positions from GMAT, STK, a script, a launch simulation. See below |
| A fixed site | `stations[]` | Latitude, longitude, height, elevation mask; optional `rf` antenna |
| A ship, aircraft, vehicle or UAV | `movers[]` | Timed waypoints |
| Inter-satellite and ground links | `groups[].network` | Range limits, store-and-forward, RF link budgets |
| Followers holding a standoff on a manoeuvring target | `controlLoop` | Hold time and command-path comparison ([physics-and-frames.md](physics-and-frames.md#closed-control-loops)) |
| Variants to compare | `cases` | Each case sets values by path; sweeps expand one case into several |
| **Questions in your own terms** | `analyses[]` with `"kind": "metric"` | A formula over ranges, angles, visibility and lighting. See below |
| Built-in questions | `analyses[]`: `contacts`, `sensorContacts`, `coverage`, `network`, `lighting`, `controlLoop` | See [studies.md](studies.md) |
| What a vehicle looks like up close | `shape` on a satellite | A rocket, cylinder or box at true size. See below |
| Story and presentation | `study`, `events`, `view`, `role`/`notes` on any object | Shown on the Report tab and to embedding pages |
| **Anything else** | Fields named `x-…` on the scenario or any object | Kept through open, edit and save; never read by the simulator |

## Trajectories from anywhere: `ephemeris`

A satellite with `ephemeris` flies from a table instead of an orbit model. Use it for launch
vehicles, landers, interplanetary or lunar transfers, re-entries, high-fidelity products from
another tool, or anything the built-in propagators don't cover. It then works everywhere a
satellite does: drawing, follow camera, sensors, contacts, networks, and every analysis.

```json
{
  "id": "rocket", "name": "Sounding rocket", "color": "#ff8c42", "groupId": null, "sensors": [],
  "ephemeris": {
    "frame": "ECEF",
    "epochUnixS": 1780323000,
    "points": [[0, 1275633.2, -4890104.6, 3891822.4], [5, 1275640.1, -4890131.0, 3891843.3]]
  }
}
```

- `points` rows are `[t, x, y, z]` or `[t, x, y, z, vx, vy, vz]`: seconds after the table's
  `epochUnixS`, metres and m/s. Times must strictly increase; up to 200,000 rows.
- `frame`:
  - `ECI` (default): Earth-centred inertial.
  - `ECEF`: Earth-fixed, for anything tied to the ground.
  - `MOON`: Moon-centred with ECI axes.
  - `MOON_FIXED`: Moon-centred and turning with the Moon (selenographic axes: x through 0° N 0° E,
    z through the north pole), for landers, rovers and anything else on the lunar surface. The
    Moon's orientation is the IAU model. A lander needs only two rows at the same position.
- Between rows the default is Lagrange interpolation of degree 7 (`degree`: 1–15). It is accurate
  to centimetres with a minute between LEO rows, and to tens of metres with five minutes. Set
  `interpolation` to `hermite` (needs velocities) or `linear` when it suits the data better.
- Outside the table, an `ECI` or `MOON` trajectory coasts on a two-body orbit from its end state,
  and an `ECEF` or `MOON_FIXED` one stays where it is on its body (a rocket sits on its pad, then
  at its impact point; a lander stays on the Moon).
- `orbit` may be left out. The app derives the osculating orbit at the first row for its panels,
  and the Properties panel shows it read-only.
- An ephemeris satellite cannot also have `tle`, `propagator`, `centralBody`, `forceModel` or
  `maneuvers`.

`tools/generate/make-sounding-rocket.ts` builds such a table from a few lines of physics. Any tool that
writes JSON can do the same.

## Close-ups: `shape`

From a distance every satellite is a marker. Give one a `shape` and, once the camera is close
enough for it to span a few pixels, the vehicle itself is drawn at true size instead:

```json
{ "id": "rocket", ..., "shape": { "kind": "rocket", "lengthM": 12, "diameterM": 0.44 } }
```

- `kind`:
  - `rocket`: a body with a nose cone and four fins;
  - `cylinder`;
  - `box`: length × width × width.
- `lengthM` and `diameterM` (the width, for a box) are in metres, from 1 cm to 10 km.
- `axis` sets which way the long axis points:
  - `velocity` (the default): nose first along the velocity relative to the ground;
  - `radial`: straight up.

  A vehicle that isn't moving points straight up.
- `color` (`#rrggbb`) defaults to the satellite's colour.

A vehicle at the surface, such as a rocket on its pad, stands on the ground rather than being half
buried. Following an object, the camera can close to a few metres (or most of the vehicle's own
length), and it can come down to 2 m above the ground. Close in, the horizon is levelled to the
local vertical. The shape is for display only; no analysis reads it.

## Questions in your own terms: `metric` analyses

A `metric` analysis names some **quantities**, then evaluates an **expression** over them at every
step. With an optional **condition**, it also reports when that condition holds.

```json
{
  "id": "tracking", "kind": "metric", "name": "In view of a tracker",
  "startOffsetS": 600, "durationS": 458, "stepS": 1,
  "quantities": {
    "pad":  { "of": "elevation", "from": "pad-radar", "to": "rocket" },
    "ship": { "of": "elevation", "from": "ship", "to": "rocket" }
  },
  "expression": "deg(max(pad, ship))", "unit": "deg",
  "condition": "max(pad, ship) > rad(2)"
}
```

Quantities:

| `of` | Takes | Value |
| --- | --- | --- |
| `range` | `from`, `to` | Distance, m |
| `rangeRate` | `from`, `to` | Rate of change of range, m/s (positive when separating) |
| `lineOfSight` | `from`, `to` | 1 when neither Earth nor Moon is in the way, else 0 |
| `elevation`, `azimuth` | `from` (a station or mover), `to` | Look angles from the site, rad (azimuth clockwise from north) |
| `altitude`, `latitude`, `longitude` | `asset` | Geodetic height (m) and position (rad) |
| `speed` | `asset` | Inertial speed, m/s |
| `sunlit` | `asset` | Lit fraction 0–1, with Earth and Moon shadow |
| `moonRange` | `asset` | Distance to the Moon's centre, m |
| `routeLatency`, `routeHops` | `from`, `to` (network nodes) | Fastest route through the live network: latency (s) and hop count, `Infinity` when there is no route |

Route quantities use the same network the Network tab draws:
- each constellation's crosslinks and ground links;
- links to ships, aircraft and other movers;
- links between constellations;
- Earth and Moon blocking.

The network is built once per step and shared, so many routes cost little more than one. To ask
whether a source reaches *any* of several sinks, take `min` of its latencies. To ask whether
*every* source is connected, `&&` the `isFinite` tests. `examples/multi-source-comms.json` does
both.

`from`, `to` and `asset` are object ids. `from` and `to` may also be `"earth"` or `"moon"`.

The expression and condition use the simulator's sandboxed formula language, the same one used for
custom sensor contours:
- numbers, the quantity names, and `t` (seconds after the epoch);
- arithmetic, comparisons, `&&`, `||`, `!` and `a ? b : c`;
- functions including `min`, `max`, `abs`, `sqrt`, `deg`, `rad`, `sind`, `cosd`, `atan2`,
  `clamp`, `between`, `db` and `interp`.

It cannot reach anything outside the formula, so a shared scenario file is safe to run.

Results:
- the expression's minimum and maximum (with times) and its mean;
- with a condition: the time it holds (and fraction of the window), the number of intervals, the
  longest interval, the longest gap, and when it first holds;
- a table: the intervals, or without a condition a sampled time series.

Like every analysis, a metric runs once per case and is compared across cases on the Report tab.

## Your own data: `x-` fields

Any field whose name starts with `x-`, on the scenario or on any constellation, satellite, sensor,
ground site or mover, belongs to you. It can hold any JSON value up to 1 MB per object. The
simulator keeps it through open, edit and save, and never interprets it:

```json
{ "id": "sat-1", "x-requirements": ["REQ-114"], "x-cost": { "usd": 4.2e7 }, ... }
```

Use them for requirements, costs, provenance, or labels an embedding page reads from the file.
Any other unknown field is a mistake: the validator and the app both name it, and it is dropped.

## Asking an assistant to write one

Point the assistant at this page and the schema, and ask for a scenario. For example:

> Using docs/authoring.md and schema/scenario.schema.json, write examples/relay-handover.json: two
> relay satellites at GEO, a lunar lander given as a MOON_FIXED ephemeris, and a metric analysis
> of when the lander can see at least one relay. Validate it with `sim95 validate` and
> fix whatever it reports.

The validator's paths and "did you mean" hints are written so that a model can fix its own output
in one pass.
