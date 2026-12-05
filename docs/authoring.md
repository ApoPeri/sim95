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
| A Walker constellation | `groups[].walker` instead of listing the members | Members are generated; a case can sweep `walker.total` to add satellites. See [studies.md](studies.md#generated-constellations-walker) |
| **Satellites or constellations around the Moon** | `centralBody: "moon"` on a satellite or on a constellation in `groups[]` | Numerical propagator with Moon gravity; up to 200 per lunar constellation. See below |
| **A megaconstellation** (up to 2 million) | `groups[].megaconstellation`, one Walker shell per constellation | Drawn as points and flown in bulk under J2; members are not satellites. See below |
| **Anything flown elsewhere** | `satellites[]` with `ephemeris` instead of `orbit` | A table of positions from GMAT, STK, a script, a launch simulation. See below |
| Ground-commanded burns and transfers | `propulsion` and `maneuvers[]` on a satellite | Impulsive, closed-form low-thrust, Q-law spirals, and low-thrust transfers to a lunar orbit. See below and [maneuvers.md](maneuvers.md) |
| A fixed site | `stations[]` | Latitude, longitude, height, elevation mask; optional `rf` antenna |
| A ship, aircraft, vehicle or UAV | `movers[]` | Timed waypoints |
| Inter-satellite and ground links | `groups[].network` | Range limits, store-and-forward, RF link budgets |
| Followers holding a standoff on a manoeuvring target | `controlLoop` | Hold time and command-path comparison ([physics-and-frames.md](physics-and-frames.md#closed-control-loops)) |
| Variants to compare | `cases` | Each case sets values by path; sweeps expand one case into several |
| **Questions in your own terms** | `analyses[]` with `"kind": "metric"` | A formula over ranges, angles, visibility and lighting. See below |
| Built-in questions | `analyses[]`: `contacts`, `sensorContacts`, `coverage`, `network`, `lighting`, `controlLoop` | See [studies.md](studies.md) |
| What a vehicle looks like up close | `shape` on a satellite | A rocket, cylinder or box at true size. See below |
| Coordinate frames of your own | `frames[]` | An antenna, gimbal or instrument frame, placed in any other frame. See below |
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

## Electric spirals: `qLaw` and `lunarTransfer` maneuvers

To use these goals, give the satellite `propulsion` with `electricThrustN` and `electricIspS`. The orbit must use the `twoBody` or `j2` propagator.

```json
"maneuvers": [
  { "id": "raise", "name": "GTO to GEO", "kind": "qLaw",
    "startUnixS": 1772323200, "maxDurationS": 25920000,
    "target": { "semiMajorAxisM": 42164000, "eccentricity": 0.001, "inclinationRad": 0 } }
]
```

`qLaw` thrusts at full rating toward the target mean elements. Its `target` takes any of `semiMajorAxisM`, `eccentricity`, `inclinationRad`, `raanRad` and `argumentOfPeriapsisRad`. Elements left out are free to drift.

Optional fields:
- `weights`: by default 1 for each targeted element.
- `tolerances`: by default 1 km, 1e-3, 1e-3 rad, 1e-3 rad and 1e-2 rad.
- `effectivity`: from 0 to 0.99, default 0.2. Higher values coast more and save propellant.
- `eclipses`: default `true`, which turns the thruster off in Earth's shadow.

If the target is not reached within `maxDurationS` (at most 5 years), the maneuver is skipped and the timeline shows why.

`"kind": "lunarTransfer"` has the same fields, but its `target` is a **Moon-centred** orbit. `semiMajorAxisM` is required, the periapsis must be more than 30 km above the surface, and the apoapsis must be below about 33,000 km. The transfer must be the last maneuver. It spirals out, phases with the Moon, captures, and then shapes the lunar orbit. The encounter and capture work at a departure thrust per unit mass of about 5e-4 to 1.5e-3 m/s²: 1 N on a 1000 kg spacecraft is the middle. Below that window the spiral is too slow to be steered into the Moon's sphere of influence. Above it the spacecraft meets the Moon too fast to capture. Size the tank for the Δv as well, with margin: about 6 km/s from GEO, 7 km/s from GTO and 10.5 km/s from LEO to a 4,000 km lunar orbit (`typicalLunarTransferDeltaV`), and single runs scatter by about 30%. The flight through the encounter is chaotic: a change of 0.1% in thrust, or a different start day, can turn an arrival into a miss or the reverse. When a well-sized transfer misses, nudge the thrust by 10–20% or start a few days later. A skipped transfer's message names the problem and suggests a tank and thrust. For the method, see [maneuvers.md](maneuvers.md#q-law-guidance-maneuvers-qlawts-qlaw-averagests).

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

## Coordinate frames: `frames`

Every scenario has a set of named frames, rooted at ECI:

| Frame | Origin | Axes |
| --- | --- | --- |
| `ECI` | Earth's centre | Inertial |
| `ECEF` | Earth's centre | Earth-fixed |
| `MOON` | Moon's centre | ECI's axes |
| `MOON_FIXED` | Moon's centre | Moon-fixed (IAU 2009) |
| `<satellite>/lvlh` | The satellite | +Z nadir, +X along track, +Y against the orbit normal |
| `<satellite>/body` | The satellite | Its bus attitude, offset included (satellites with a bus) |
| `<satellite>/<sensor>` | The satellite | The sensor's axes, +Z along the boresight |
| `<station>/enu`, `<mover>/enu` | The site | x east, y north, z up |

`frames[]` adds your own. Each one has an `id` (unique among all frames), a `parent` (any frame
above, or another of yours), an optional `originM` (the origin in the parent's coordinates,
metres), and an `orientation` of one of three types:

```json
"frames": [
  { "id": "ka-antenna", "name": "Ka-band antenna", "parent": "sat-1/body", "originM": [0.4, 0, -0.6],
    "orientation": { "type": "fixed", "euler": { "sequence": "ZYX", "anglesRad": [0.52, -0.26, 0] } } },
  { "id": "gimbal", "parent": "sat-1/body",
    "orientation": { "type": "table", "epochUnixS": 1789430400,
                     "rows": [[0, 0, 0, 0, 1], [600, 0, 0.1305, 0, 0.9914]] } },
  { "id": "relay-pointing", "parent": "sat-1/lvlh",
    "orientation": { "type": "alignConstrain", "primaryAxis": [0, 0, 1], "primaryTarget": { "object": "relay-a" },
                     "secondaryAxis": [0, 1, 0], "secondaryTarget": "sun" } }
]
```

- **`fixed`**: a constant rotation from the parent's axes. Give either a unit `quaternion`
  `[x, y, z, w]` (scalar last; it maps frame vectors to parent vectors, as the `inertial` attitude
  does) or `euler` angles. Euler sequences are intrinsic: `"ZYX"` turns about Z, then the new Y,
  then the new X. All twelve sequences are accepted. Positive angles turn right-handed.
- **`table`**: a quaternion that changes with time. Rows are `[t, x, y, z, w]`, with `t` in seconds
  after `epochUnixS` and strictly increasing. Between rows the rotation turns along the shortest
  arc (slerp). Before the first row and after the last, the end rows hold. Quaternions in a table
  need not be unit length; they are normalised.
- **`alignConstrain`**: `primaryAxis` points at `primaryTarget`, and the frame turns about it to
  bring `secondaryAxis` as close as it can to `secondaryTarget`. This is the same construction as
  the bus attitude. A target is `"sun"`, `"moon"` or `"earth"` (the body's centre, seen from the
  frame's origin), `{ "object": id }` (a satellite, station or mover), or `{ "frame": id, "axis":
  [x, y, z] }` (an axis of another frame, such as ECI's pole). The axes come from the targets
  alone: the parent only places the origin. If the two targets line up, ECI's +Z (or +X) settles
  the turn about the primary axis.

The validator checks every frame: the shapes above, unique ids, parents and targets that exist,
and no frame that depends on itself through its parents or targets. A frame can hang off an object
frame such as `sat-1/body`, so removing that satellite's bus in a case makes the case invalid,
and the validator says so.

Frames are kept with the scenario and solved by the simulator's frame graph
([src/core/frames/frame-graph.ts](../src/core/frames/frame-graph.ts)), but sensors, analyses and
the viewer do not refer to them yet.

## Around the Moon: `centralBody`

A satellite with `"centralBody": "moon"` has orbital elements referred to the Moon, with axes
parallel to ECI. It flies on the numerical propagator with Moon gravity on. A constellation has a
body too: `groups[].centralBody` (Earth by default), and every member must orbit it. Members flown
from an ephemeris table are the exception: they fly wherever their table's frame says.

```json
{ "id": "relays", "name": "Lunar relays", "color": "#c0c0ff", "centralBody": "moon",
  "walker": { "total": 6, "planes": 3, "altitudeM": 100000, "inclinationRad": 1.5 } }
```

- A lunar constellation can have at most 200 satellites. Numerical propagation is cheap during
  playback, but each satellite costs about 8 ms per simulated day whenever the clock jumps.
- A `walker` block around the Moon measures `altitudeM` above the Moon's surface. Constellations
  drawn as points (`megaconstellation`) orbit Earth only.
- Files written before constellations had a body still open as before: a constellation whose
  members all orbit the Moon becomes a lunar constellation.

In the app:

- **Satellite:** set **Central body** in its properties. It moves at the same altitude and on the
  same shape of orbit, restarting at the current time. If its constellation orbits the other body,
  it leaves that constellation.
- **Constellation:** set **Central body** in its properties to move it and every member. The
  **Walker Generator** then builds around that body.
- **Drag and drop** in the Scenario Objects tree:
  - Drag a constellation onto **Earth** (or the **Constellations** folder) or onto **Moon** to move it.
  - Drag a satellite onto a constellation to join it, taking that constellation's body.
  - Drag a satellite onto Earth, the Moon or **Ungrouped Satellites** to leave its constellation
    and orbit that body on its own.
- Lunar constellations and lone lunar satellites are listed under **Moon** in the tree.

## Very large constellations: `megaconstellation`

A constellation with a `megaconstellation` block has its members drawn as points instead of
listed as satellites. Each block is one circular Walker shell, so a design with several shells
is several constellations. The limit is 2,000,000 points across the scenario. Points fly under the
secular J2 model: the node regresses and the argument of latitude advances at fixed rates. This is
the same motion as a satellite with `"propagator": "j2"` and `eccentricity: 0`. The viewer computes
the positions on the GPU, so a million points animate as smoothly as one satellite.

```json
"groups": [
  { "id": "shell-53", "name": "53° shell", "color": "#9ad0ff",
    "megaconstellation": { "planes": 72, "perPlane": 22, "phasing": 17, "altitudeM": 550000, "inclinationRad": 0.925 } },
  { "id": "shell-polar", "name": "Polar shell", "color": "#ffb36b",
    "megaconstellation": { "planes": 36, "perPlane": 20, "altitudeM": 560000, "inclinationRad": 1.698 } }
]
```

- The block takes `planes` × `perPlane` members, `phasing` F (0 to planes − 1), and `pattern`:
  `delta` (planes spread over 360° of RAAN, the default) or `star` (over 180°). It also takes an
  optional first-plane `raanRad`, and `epochUnixS`, the time the elements hold (default: the
  scenario epoch). Slots are phased exactly as in `groups[].walker`.
- The points use the constellation's name and colour. Deleting, copying, renaming or recolouring
  the constellation applies to them too.
- A constellation drawn as points lists no satellites and has no `walker` block.
- Points are not satellites. They have no ids, sensors, links, trails or labels, they cannot be
  selected, and analyses do not see them. To study a few members in detail, add them as ordinary
  satellites in another constellation.
- In the app, select a constellation and use its **Walker Generator**. For a constellation drawn
  as points, the fields show its current pattern; change them and press **Generate Walker**. As
  **T** grows past 10,000, a note under it explains the limits, and generating offers to make the
  members as points. Past 50,000 (the most full satellites a constellation can hold), points are
  the only option. Generating 10,000 or fewer turns them back into full satellites.
- In code, `buildMegaconstellation` lays out a shell's members in typed arrays.
  `megaconstellationPositionsEci` then fills one array with every position (a million in roughly
  0.1 s on one CPU thread), and `megaconstellationMemberState` gives one member's state
  ([src/core/propagation/megaconstellation.ts](../src/core/propagation/megaconstellation.ts)).

## Your own data: `x-` fields

Any field whose name starts with `x-`, on the scenario or on any constellation, satellite, sensor,
ground site, mover or frame, belongs to you. It can hold any JSON value up to 1 MB per object. The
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
