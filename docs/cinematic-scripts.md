# Cinematic scripts

A cinematic script is a JSON document that describes a scenario and a directed playback of it: what exists, when simulation time jumps or speeds up, where the camera is, which layers are visible, what is selected, and which captions appear. Load one from **Camera → Camera Editor → Scripted Cinematic**.

The format is designed to be written by a language model. Paste this whole document into the model's context, describe the video you want, and ask for a script. The loader validates every field and reports errors as JSON paths (for example `$.timeline.keyframes[3].camera.target: unknown satellite, ground station or mover "iss"`), so errors can be pasted back to the model for correction.

## Conventions

- Distances are kilometres, angles are degrees, and times are UTC ISO-8601 strings ending in `Z`.
- Script time (`at`, `transitionS`, `durationS`) is seconds of playback. Simulation time is the scenario clock.
- Unknown fields are errors. Omitted optional fields take the defaults listed below.
- Object ids start with a letter or digit and contain only letters, digits, `.`, `_`, or `-`. Ids are shared across constellations, satellites, ground stations, and movers, so they must be unique.

## Top level

| Field | Type | Required | Notes |
|---|---|---|---|
| `format` | `"sim95-cinematic"` | yes | |
| `version` | `1` | yes | |
| `title` | string | no | Shown while playing. |
| `scenario` | object | no | Replaces the current scenario. Omit to direct the scenario that is already loaded, using its object ids. |
| `scenarioFile` | string | no | The scenario file the script directs, as a URL relative to the simulator page (the built-in examples are at `scenarios/<file>.json`). The file is opened before playing unless the scenario already open has every id the script uses. Use either `scenario` or `scenarioFile`, not both. |
| `timeline` | object | yes | |

## Scenario

| Field | Type | Default | Notes |
|---|---|---|---|
| `name` | string | `"Cinematic scenario"` | |
| `epoch` | ISO time | required | Orbit epoch and default start time. |
| `constellations` | array | `[]` | |
| `satellites` | array | `[]` | |
| `groundStations` | array | `[]` | |
| `movers` | array | `[]` | Aircraft, ships, vehicles, or UAVs following waypoints. |

### Constellation

| Field | Type | Default | Notes |
|---|---|---|---|
| `id` | id | required | |
| `name` | string | id | |
| `color` | hex color | `"#00ffff"` | |
| `walker` | object | none | Generates satellites with ids `<id>-sat-1` … `<id>-sat-N`. |
| `walker.pattern` | `"delta"` or `"star"` | `"delta"` | |
| `walker.total`, `walker.planes`, `walker.phasing` | integers | phasing `0` | `planes` must divide `total`; `phasing` is `0` … `planes - 1`. |
| `walker.altitudeKm`, `walker.inclinationDeg`, `walker.raanDeg` | numbers | raan `0` | Circular orbits. |
| `sensor` | Sensor | none | Applied to every generated satellite. |
| `links.enabled` | boolean | `true` | Inter-satellite links drawn live. |
| `links.maxRangeKm` | number | `2000` | |
| `links.maxPerSatellite` | integer | `4` | |
| `links.topology` | `"none"`, `"greedy"`, `"symgreedy"`, `"ring"`, `"grid"` | `"greedy"` | |

### Satellite

Define exactly one of `orbit` or `tle`.

| Field | Type | Default | Notes |
|---|---|---|---|
| `id` | id | required | |
| `name` | string | id | |
| `constellation` | constellation id | none | |
| `color` | hex color | constellation color | |
| `orbit.altitudeKm` | number | required | Semi-major axis minus the WGS84 equatorial radius. |
| `orbit.eccentricity` | number `0` … `0.99` | `0` | |
| `orbit.inclinationDeg` | number | required | |
| `orbit.raanDeg`, `orbit.argumentOfPerigeeDeg`, `orbit.meanAnomalyDeg` | numbers | `0` | At the scenario epoch. |
| `tle` | `[line1, line2]` | none | Propagated with SGP4. |
| `propagator` | `"j2"`, `"twoBody"` or `"numerical"` | `"j2"` | Ignored for TLE satellites. `"numerical"` uses the default force model (see docs/physics-and-frames.md). |
| `sensors` | array of Sensor | `[]` | |

### Sensor

| Field | Type | Default | Notes |
|---|---|---|---|
| `shape` | `"cone"` or `"rectangular"` | `"cone"` | |
| `halfAngleDeg` | number | required | Cone half-angle, or along-track half-angle for rectangles. |
| `crossHalfAngleDeg` | number | required for rectangles | |
| `pointing` | `"nadir"`, `"zenith"`, `"velocity"`, `{ "track": id }`, or `{ "offNadirDeg": n, "azimuthDeg": n }` | `"nadir"` | `track` keeps the boresight on another object. |
| `minElevationDeg` | number | `0` | Coverage only counts ground points that see the satellite above this elevation. |

### Ground station

`id`, `name`, `latDeg`, `lonDeg`, `altitudeKm` (default `0`), `minElevationDeg` (default `10`).

### Mover

`id`, `name`, `type` (`"aircraft"`, `"ship"`, `"vehicle"`, `"uav"`; default `"aircraft"`), `color` (default `"#ffa500"`), `loop` (default `true`), and `waypoints`: an array of `{ "atS", "latDeg", "lonDeg", "altitudeKm" }` with strictly increasing `atS` seconds after the scenario epoch.

## Timeline

| Field | Type | Default | Notes |
|---|---|---|---|
| `durationS` | number `1` … `3600` | required | Playback length. |
| `loop` | boolean | `false` | |
| `keyframes` | array | required | Sorted by `at`. The first keyframe must be at `0` and must set `camera`. |

A keyframe changes only the channels it names. Every channel keeps its last value until another keyframe changes it.

| Field | Type | Default | Effect |
|---|---|---|---|
| `at` | number | required | Script second when the keyframe takes effect. |
| `simTime` | ISO time | none | Jump the simulation clock to this instant. |
| `advanceSimS` | number | none | Jump the clock forward (or backward) by this many seconds. Do not combine with `simTime`. |
| `rate` | number | `60` before the first `rate` | Simulation seconds per playback second. `0` holds time still; negative runs backward. |
| `camera` | Camera shot | none | New shot. |
| `transitionS` | number | `0` | Blend from the previous shot over this many seconds. `0` cuts. |
| `ease` | `"linear"`, `"easeIn"`, `"easeOut"`, `"easeInOut"` | `"easeInOut"` | Transition curve. |
| `select` | object id | none | Select a satellite, ground station, or mover (shows its footprint and properties). |
| `layers` | object | none | Any of `names`, `sensors`, `satellites`, `trails`, `links`, `folds`, `filmLight`, `lunarTerrain`, `music`: `true` or `false`. The last three are the options under **Cinematic Look** in the Camera Editor. They are off unless switched on, and `lunarTerrain` needs `filmLight`. |
| `caption` | string, `{ "text", "durationS" }`, or `null` | none | On-screen caption. A string lasts 4 seconds. `null` clears the caption. |

To save a script as a video, start it, then press **Record** in the Camera Editor: it goes back to the start and is recorded whole. See **Record Video** there for the size, frame rate and motion blur.

If no keyframe sets `simTime`, playback starts at the scenario epoch (or the current simulation time when the script has no `scenario`).

### Camera shots

The camera always looks at its target and moves with it. It is never placed inside the Earth or the Moon: a shot whose position would fall below the surface (a steep negative `elevationDeg`, or a range longer than the target's altitude) skims about 100 m above it instead. Moves between shots are held clear in the same way.

**Earth view** looks at the centre of the Earth from above a latitude and longitude (which turn with the Earth).

```json
{ "type": "earth", "latDeg": 30, "lonDeg": -90, "altitudeKm": 20000 }
```

Defaults: `latDeg` `20`, `lonDeg` `0`, `altitudeKm` `20000`.

Every shot takes `fovDeg`, the vertical field of view in degrees (`1` … `120`). It defaults to `42` for earth and orbit shots and `60` for ground shots. A narrow field of view (`10` … `30`) works like a telephoto lens. A transition blends the field of view along with the camera.

**Orbit view** circles a satellite, ground station, or mover. Azimuth is measured in the target's local horizontal plane from its direction of travel (`0` in front, `90` to the right, `180` behind); elevation is above that plane. For an object near the Moon (a lander or a lunar orbiter), that plane is the lunar horizon and the direction of travel is relative to the Moon. `spinDegPerS` rotates the camera around the target.

```json
{ "type": "orbit", "target": "iss", "rangeKm": 300, "azimuthDeg": 180, "elevationDeg": 15, "spinDegPerS": 0 }
```

Defaults: `rangeKm` `2000`, `azimuthDeg` `180`, `elevationDeg` `20`, `spinDegPerS` `0`. For a ground station or mover, `0` azimuth is north.

**Ground view** looks up at the sky from a ground station or mover, 200 m above it, with the horizon kept level. It works in one of two ways:

- **Tracking.** With `target`, the camera follows that object across the sky. While the object is below the horizon, the camera waits 2° above the horizon at the object's compass bearing, so a shot that starts a little before a pass shows it rising into view.
- **Fixed direction.** Without `target`, the camera looks at `azimuthDeg` (degrees from north through east) and `elevationDeg` (`0` is the horizon, `90` is straight overhead), turning by `panDegPerS`. Use this to watch satellites cross a patch of sky.

A grid marks the horizon, the 30° and 60° elevation rings, azimuth lines every 30° and the compass points. Set `skyGrid` to `false` to hide it.

The sky behind the shot follows the viewer's **Sky** setting on the toolbar. With the default, `Auto`, a ground view shows a blue daytime sky while the Sun is up at the site and stars once it has set (about 6° below the horizon), so choose `simTime` to get the sky you want. `Day` and `Night` force one or the other. Outside a script, **View > Ground View from Selected Site** (key `G`) opens the same view by hand.

```json
{ "type": "ground", "from": "djibouti", "target": "iss" }
{ "type": "ground", "from": "djibouti", "target": "iss", "fovDeg": 25 }
{ "type": "ground", "from": "ship-1", "azimuthDeg": 180, "elevationDeg": 40, "panDegPerS": 2, "skyGrid": false }
```

| Field | Default | Notes |
|---|---|---|
| `from` | required | A ground station or mover id. |
| `target` | none | The object to track. If you give it, leave out `azimuthDeg`, `elevationDeg` and `panDegPerS`. |
| `azimuthDeg` | `0` | Fixed-direction shots only. |
| `elevationDeg` | `45` | Fixed-direction shots only, `0` … `90`. |
| `panDegPerS` | `0` | Fixed-direction shots only. Positive values turn east. |
| `fovDeg` | `60` | |
| `skyGrid` | `true` | |

## Direction tips

- Establish with a wide `earth` shot (`altitudeKm` 20000–40000), then move closer with `transitionS` 3–6 seconds.
- Satellites in low orbit travel about 7.5 km/s. An `orbit` shot at `rangeKm` 100–500 feels close; `rate` `1` shows real speed, `60` shows a pass in under a minute of playback, and `600` shows whole orbits.
- Cut (`transitionS` `0`) when you also jump `simTime`; blending across a time jump looks like a teleport.
- Use `caption` for one short sentence at a time, and give each 3–6 seconds.
- Turn on `folds` to show how many sensors cover each point on Earth, and `links` to show the network.
- For a ground view of a pass, cut to a tracking `ground` shot (with a `simTime` jump) a minute or two before the satellite rises, and use `rate` `10`–`30`. A low-orbit pass then lasts 20–60 seconds of playback. Turn `sensors` off for the ground shot: from inside a sensor's footprint, the cone fills the view.

## Example: ISS pass over a ground station

```json
{
  "format": "sim95-cinematic",
  "version": 1,
  "title": "ISS pass over Djibouti",
  "scenario": {
    "name": "ISS and Djibouti",
    "epoch": "2026-03-20T12:00:00Z",
    "satellites": [
      {
        "id": "iss",
        "name": "ISS",
        "color": "#ffffff",
        "orbit": { "altitudeKm": 420, "inclinationDeg": 51.6, "raanDeg": 40, "meanAnomalyDeg": 300 },
        "sensors": [{ "halfAngleDeg": 45, "minElevationDeg": 10 }]
      }
    ],
    "groundStations": [
      { "id": "djibouti", "name": "Djibouti", "latDeg": 11.59, "lonDeg": 43.15, "minElevationDeg": 5 }
    ]
  },
  "timeline": {
    "durationS": 40,
    "keyframes": [
      { "at": 0, "rate": 60, "camera": { "type": "earth", "latDeg": 5, "lonDeg": 35, "altitudeKm": 30000 }, "layers": { "names": true, "sensors": true, "trails": true }, "caption": "The International Space Station, 420 km up" },
      { "at": 5, "camera": { "type": "orbit", "target": "iss", "rangeKm": 1500, "azimuthDeg": 200, "elevationDeg": 25 }, "transitionS": 5, "select": "iss" },
      { "at": 15, "rate": 20, "camera": { "type": "orbit", "target": "iss", "rangeKm": 400, "azimuthDeg": 160, "elevationDeg": 10, "spinDegPerS": 4 }, "transitionS": 4, "caption": { "text": "Its sensor footprint sweeps across East Africa", "durationS": 6 } },
      { "at": 28, "camera": { "type": "ground", "from": "djibouti", "target": "iss" }, "caption": "Seen from the Djibouti ground station" },
      { "at": 34, "camera": { "type": "earth", "latDeg": 15, "lonDeg": 45, "altitudeKm": 25000 }, "transitionS": 5, "caption": null }
    ]
  }
}
```

## Example: watching the sky from a ship

```json
{
  "format": "sim95-cinematic",
  "version": 1,
  "title": "Night watch from the Indian Ocean",
  "scenario": {
    "epoch": "2026-06-01T18:00:00Z",
    "constellations": [
      { "id": "leo", "color": "#ffd166", "walker": { "total": 24, "planes": 6, "phasing": 1, "altitudeKm": 550, "inclinationDeg": 53 }, "links": { "enabled": false } }
    ],
    "movers": [
      { "id": "ship", "name": "Research vessel", "type": "ship", "waypoints": [{ "atS": 0, "latDeg": -20, "lonDeg": 70 }, { "atS": 86400, "latDeg": -22, "lonDeg": 75 }] }
    ]
  },
  "timeline": {
    "durationS": 30,
    "keyframes": [
      { "at": 0, "rate": 60, "camera": { "type": "orbit", "target": "ship", "rangeKm": 4000, "elevationDeg": 50 }, "layers": { "names": false, "trails": true }, "caption": "A research vessel in the Indian Ocean" },
      { "at": 6, "camera": { "type": "ground", "from": "ship", "azimuthDeg": 0, "elevationDeg": 35, "panDegPerS": 6 }, "layers": { "trails": false }, "caption": { "text": "From the deck, satellites cross the sky every few minutes", "durationS": 6 } },
      { "at": 20, "camera": { "type": "ground", "from": "ship", "elevationDeg": 90, "fovDeg": 100 }, "transitionS": 3, "caption": "Straight up, north at the top" }
    ]
  }
}
```

## Example: Walker constellation coverage

```json
{
  "format": "sim95-cinematic",
  "version": 1,
  "title": "A 24-satellite Walker constellation",
  "scenario": {
    "epoch": "2026-06-01T00:00:00Z",
    "constellations": [
      {
        "id": "leo",
        "name": "LEO-24",
        "color": "#00ffcc",
        "walker": { "total": 24, "planes": 6, "phasing": 1, "altitudeKm": 1200, "inclinationDeg": 55 },
        "sensor": { "halfAngleDeg": 40 },
        "links": { "maxRangeKm": 5000, "maxPerSatellite": 4 }
      }
    ]
  },
  "timeline": {
    "durationS": 45,
    "keyframes": [
      { "at": 0, "rate": 120, "camera": { "type": "earth", "latDeg": 20, "lonDeg": -40, "altitudeKm": 45000 }, "layers": { "names": false, "sensors": true, "links": false }, "caption": "24 satellites in six orbital planes" },
      { "at": 8, "layers": { "links": true }, "caption": "Inter-satellite links form a mesh" },
      { "at": 16, "camera": { "type": "orbit", "target": "leo-sat-1", "rangeKm": 3000, "elevationDeg": 35, "spinDegPerS": 6 }, "transitionS": 5 },
      { "at": 28, "layers": { "folds": true, "links": false }, "camera": { "type": "earth", "latDeg": 0, "lonDeg": 0, "altitudeKm": 40000 }, "transitionS": 4, "caption": { "text": "Colors show how many sensors cover each point", "durationS": 8 } },
      { "at": 38, "advanceSimS": 21600, "caption": "Six hours later" }
    ]
  }
}
```

## Example: directing the loaded scenario

Omit `scenario` to direct whatever is loaded. This script uses the demo scenario's ids. To direct a particular scenario file whatever is open, name it in `scenarioFile`, for example `"scenarioFile": "scenarios/leo-imaging-passes.json"`.

```json
{
  "format": "sim95-cinematic",
  "version": 1,
  "title": "Demo tour",
  "timeline": {
    "durationS": 20,
    "loop": true,
    "keyframes": [
      { "at": 0, "camera": { "type": "earth", "altitudeKm": 35000 } },
      { "at": 6, "camera": { "type": "orbit", "target": "satellite-4", "rangeKm": 2500 }, "transitionS": 4, "select": "satellite-4" },
      { "at": 14, "camera": { "type": "orbit", "target": "station-1", "rangeKm": 3000, "elevationDeg": 60 }, "transitionS": 3 }
    ]
  }
}
```
