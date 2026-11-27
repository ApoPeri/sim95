# Embedding a scenario in a web page

`npm run build` writes a static site to `dist/`. Host it anywhere that serves files (GitHub Pages,
Netlify, S3, any web server). Any page can then show a live, controllable scenario. With the
installed package, `npx sim95 site <folder>` copies it into `<folder>/sim95/`, and
`npx sim95 serve <folder>` previews the result (see [package.md](package.md)).

The loader can come before or after the element. A page script anywhere after the element can use
`element.sim95` at once.

`dist/embed-demo/` is a worked example: an article with background, the embedded simulation,
buttons that jump to the study's key moments, the results and a conclusion. Run `npm run build`,
then `npm run preview`, and open `/embed-demo/`.

## The quick way: the loader script

```html
<script src="https://sim.example.com/sim95-embed.js"></script>
<div id="sim" data-sim95-scenario="studies/my-study.json" data-case="baseline" data-height="520"></div>
```

The script turns every element with `data-sim95-scenario` into an iframe running the simulator on
that file. The scenario URL is resolved against the host page, so a site can keep its own scenario
files next to its articles. If the simulator is on a different origin from the scenario file, the
file's server must allow cross-origin reads (CORS).

Attributes: `data-sim95-cinematic` (a cinematic script to play, below), `data-case`, `data-t`, `data-rate`, `data-play`, `data-follow`, `data-select`,
`data-title`, `data-controls` (the URL options below), plus `data-height` (pixels or any CSS
length; default 480px) and `data-label` (the iframe's accessible name). Frames load lazily as they
scroll into view.

### Controlling it from the page

The script puts a controller on the element (`element.sim95`), also returned by
`Sim95.embed(element, { scenario, case, t, ... })`:

```js
const sim = document.getElementById("sim").sim95;
sim.setCase("high");          // a case id from the file; null shows the base scenario
sim.seek(2656);               // seconds after the scenario epoch
sim.setRate(5);
sim.follow("imaging-20-sat-9");   // an asset id, "earth" or "moon"
sim.select("imaging-20-sat-9");
sim.play(); sim.pause();
sim.playCinematic("films/pass.json");  // a script URL (resolved against this page), or the script object
sim.stopCinematic();
sim.on("ready", state => {});     // once the scenario has opened
sim.on("state", state => {});     // after every command, and as the clock runs (up to 4 times a second)
sim.on("error", error => console.log(error.message));
```

Commands sent before the frame is ready are queued. `state` holds `name`, `epochUnixS`, `t`
(seconds after the epoch), `playing`, `activeCase`, `cases` (`{ id, name }`), the file's
`events` and `cinematic` (below). A page can build its own timeline or case picker from these.

### Cinematics

A frame can play a [cinematic script](cinematic-scripts.md): a directed camera tour with captions,
including ground views looking up at a satellite pass. Name the script on the element, alone or
together with a scenario. A script with its own `scenario` needs no scenario file. A script without
one directs the scenario file, using its ids; if it names a `scenarioFile` and no scenario is given,
that file is opened first.

```html
<div data-sim95-scenario="studies/leo-imaging-passes.json"
     data-sim95-cinematic="films/evening-pass.json" data-height="420"></div>
```

The script plays once the scenario has opened, and loops if the script says so. While it plays,
`state.cinematic` is `{ title, t, durationS, loop, paused }`, where `t` is seconds into the
script. When nothing is playing, `state.cinematic` is `null`. `play()` and `pause()`, and the
frame's own play button, resume and pause the cinematic rather than the clock. When the script
ends, the camera is handed back to the viewer.

`dist/cinematics/evening-pass-evanston.json` is a worked example, shown on the embed demo page. It
directs the imaging example and follows an evening pass over Evanston from the ground.
`dist/cinematics/lunar-eclipse-relay.json` directs the lunar example: the relays and landers
during the 3 March 2026 eclipse, the Moon at greatest eclipse through a telephoto view from
Goldstone, and the night imager's moonlight contour finding a fishing fleet. Open it on its own
with `/?cinematic=cinematics/lunar-eclipse-relay.json`.

## Without the script: a plain iframe

```html
<iframe src="https://sim.example.com/?embed=1&scenario=https://my.site/study.json&case=high&t=3600"
        style="width:100%;height:520px;border:0" title="Orbit simulation"></iframe>
```

### URL options

| Option | Meaning |
| --- | --- |
| `embed=1` | Show only the 3D view and a compact clock bar (play, time, rate, case, "Open ↗") |
| `scenario=` | Scenario file URL, relative to the simulator page. The build's own examples are at `scenarios/<file>.json` |
| `cinematic=` | Cinematic script URL, relative to the simulator page; plays once the scenario is open |
| `case=` | Study case to show instead of the file's `activeCase`; `case=base` shows the base scenario |
| `t=` | Start time, seconds after the scenario epoch |
| `rate=` | Time acceleration (negative runs backwards) |
| `play=1` / `play=0` | Start running or paused |
| `follow=` | Asset id, `earth` or `moon` for the camera to follow |
| `select=` | Asset id to select |
| `title=0` | Hide the scenario name over the view |
| `controls=0` | Hide the clock bar |
| `origin=` | The only origin allowed to send commands to the frame and receive its messages (the loader sets this to the host page's origin) |

The options also work without `embed=1`. A link such as
`/?scenario=scenarios/leo-imaging-passes.json&case=wide&t=32027` opens the full simulator at
that point. The embed's "Open ↗" link does exactly this.

Options override the scenario's saved `view` (see [studies.md](studies.md)). A malformed option
is skipped and reported in the status bar; the others still apply.

### Messages

The frame accepts `postMessage` commands from its parent page:

```js
frame.contentWindow.postMessage({ sim95: "seek", t: 3600 }, "https://sim.example.com");
```

The commands are `play`, `pause`, `seek` (`t`), `rate` (`rate`), `case` (`id`, or `null` for the
base), `follow` (`id`), `select` (`id`), `cinematic` (`url`, or `script` with the script object),
`stopCinematic` and `getState`. The frame posts back `{ sim95: "ready" | "state", ...state }`,
and `{ sim95: "error", message }` when a command or the scenario load fails.

An embedded view is for watching. Editing shortcuts are off and the first-launch frames prompt is
not shown; only Space (play/pause) and the mouse camera controls work.

## Private scenarios stay out of builds

The Scenarios menu lists every file in `examples/`. Builds leave out private study files
(`examples/private-*.json`), both from the menu and from `dist/scenarios/`, unless
`SIM95_PRIVATE=1` is set. The dev server lists everything. `dist/` is emptied on every build, so
nothing from an earlier build is left behind to be deployed.
