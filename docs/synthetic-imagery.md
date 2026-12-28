# Synthetic imagery

**Imagery** in the toolbar (or Analysis → **Synthetic Imagery...**) renders what a satellite would see of a ground target at the clock time. There are three sensors: an RGB optical camera with full lighting, a [thermal infrared camera](#infrared-imagery), and a synthetic aperture radar that can be monostatic, bistatic or multistatic. A fourth mode, **NEI** (non-Earth imaging), renders what one satellite's telescope sees of another spacecraft ([below](#non-earth-imaging-nei)). The models live in `src/core/imaging/` and have no DOM dependencies, so they run the same in the app, in tests and from scripts.

```text
src/core/imaging/scene.ts     procedural ground: DTM, DSM, materials, reflectance, lights
src/core/imaging/ground-map.ts  real ground: decodes map and elevation tiles into local metres
src/core/imaging/ocean.ts     wind waves, ship wakes and foam on a scene's water
src/core/imaging/hills.ts     which height tiles a slanted satellite photo takes, and their decoding
src/core/imaging/geometry.ts  local ENU frame, platform tracks, Sun/Moon, heightfield rays, walls
src/core/imaging/optical.ts   radiometric optical renderer and sensor model
src/core/imaging/thermal.ts   surface temperatures, thermal infrared renderer and sensor model, palettes
src/core/imaging/payload.ts   a camera's design, and the image quality to expect of it
src/core/imaging/heat-events.ts  fires to find: how hot, how large, where
src/core/imaging/sar.ts       pair geometry (k-space, resolution, layover, NESZ) and SAR image simulation
src/core/imaging/mesh.ts      triangle meshes: procedural spaceplane, vehicle shapes, OBJ/MTL import, BVH ray queries
src/core/imaging/nei.ts       NEI: pair geometry, next opportunity, ray-traced render and sensor chain
src/app/panels/classic-imaging.ts   the window
src/app/imaging/              worker pool that renders off the main thread, and the map fetcher
examples/synthetic-imagery.json     optical imager, thermal infrared imager, SAR transmitter, two passive receivers, a hilltop receiver
examples/nei-spaceplane.json        a high-resolution imager passing 196 km above a spaceplane
```

Open `examples/synthetic-imagery.json`, choose a target, press **Next Pass** to move the clock to the next pass, then **Render**.

The everyday choices are at the top of the window. **More options** lists the rest in sections that fold. A folded section says what is set in it; one with changed settings is bold and has a **Reset**. The window remembers which sections were open.

## Scenes

A scene is a square patch, 200 m to 20 km on a side, centred on a ground station or on any latitude and longitude (choose *Latitude, longitude...* as the target). It sits on the local east-north-up tangent plane (Earth's curvature is under 1 m across 3.6 km). Every cell stores:

- bare-earth height (DTM) and surface height including objects (DSM);
- a material: water, grass, forest, soil, sand, asphalt, concrete, roof, metal, rock or runway. Each material carries an optical reflectance, an optional specular lobe, and radar parameters: diffuse γ⁰, facet slope variance and Fresnel reflectance;
- RGB reflectance, so containers and hulls each have their own colour;
- artificial light (street lights, ship lights, lit windows).

Scene kinds are `canal` (a channel with a container ship and a tanker, embankments, roads, dunes, tanks), `port`, `urban` and `rural`. They are seeded, so the same seed always gives the same scene. These are stand-ins for the ground, not maps of the real sites.

### Real map

The scene kind **Real map** builds the scene from what is really there, anywhere below 85° latitude:

- building footprints and heights, roads, railways, bridges, runways, water, woods and fields from OpenStreetMap, through OpenFreeMap's vector tiles;
- terrain from the Terrain Tiles elevation data;
- where the map is empty, bare ground chosen by the colour of the globe's own day map there: sand, ice, or grass and scrub, anywhere from straw to pasture. The day map is a painted one, about twice as bright as grass is, so it decides which kind of grass and not how bright; *Green* under More options makes it a drier or a wetter season than usual. Blank land the colour of crops is mostly open, as unmapped fields are, and the greener the region the more scrub stands on it; *Scrub* sets how much there is where it is as green as forest. Airfields are kept clear of it. Blank land high up has no trees, then ever more bare stones, then snow all year on all but the steepest ground. How high that starts goes by latitude (`snowLineM`: 4,900 m on the equator, 5,900 m in the Himalaya, 2,900 m in the Alps, 450 m on Svalbard, the middle of the published range for each); wet coasts have it lower and dry inland ranges higher, which *Snow* under More options makes up for. A radar sees through the snow to the stones.

The map does not hold everything. Roof shapes and colours, single trees, crop rows, lane paint, traffic, and the heights of buildings nobody has measured are filled in from the seed, so the image shows what stands where and not what a photograph would show. What is filled in belongs to the place: it stays put when a picture is centred elsewhere, radar and optical images of one place show the same woods and fields, and other places have others. Busy industrial and railway land (many buildings about, or many service roads, as in a container port) gets stacks of containers and parked vehicles in its yards; *Yards* under More options sets how many lots hold any, and mines and lone sites stay empty. A pyramid, for example, comes out as a flat-topped block, because the map stores a footprint and one height. Map tiles are 5 to 10 m coarse in places, terrain is 10 to 30 m, and coverage follows OpenStreetMap's.

Rendering a real map needs the internet. The browser asks `tiles.openfreemap.org` and `s3.amazonaws.com` for the few tiles around the target, so those services see roughly which place you are imaging; nothing else about the scenario is sent, and nothing is fetched for the other scene kinds. Without terrain the ground is drawn level and the status says so. Keep the [attribution](third-party-notices.md) with images you publish.

From code, fetch tiles any way you like and pass them on:

```ts
import { generateMapScene, groundElevation, groundFeatures, tilesAround } from "sim95";

const [tile] = tilesAround(center, 800, 14);           // zoom 14 is the deepest
const features = groundFeatures(vectorTileBytes, tile, center, 800);
const elevation = groundElevation([{ tile, rgba, side: 256 }], center, 800);  // or null for level ground
const scene = generateMapScene({ center, ...features, elevation, regionRgb: null }, { sizeM: 800, cells: 1000 });
```

Both renderers take any `SyntheticScene`, so you can also fill one from your own rasters.

### Water

Water carries a wind-driven sea: a JONSWAP spectrum for the wind speed and the open water upwind, summed as Fourier tiles of several sizes, with whitecaps as the wind rises. Over a real map the sea's depth, from one coarse elevation tile, sets its colour (turquoise shallows, deep blue beyond; a river at the sea's level has the colour of its shore, so no line shows at the mouth) and how open it is: open water gets the waves of a long fetch, a background swell, gust streaks down the wind and breakers in groups. Ships under way leave Kelvin wakes, a foam trail and a smoothed strip behind them. Waves the grid resolves tilt the surface in both the optical and the radar image; finer ones go into its roughness. The wind setting drives both sensors. The model is ported from Truth Tracks ([notices](third-party-notices.md)).

## Optical imagery and lighting

The at-sensor radiance in each band (red, green, blue: 0.66 / 0.56 / 0.48 µm) is

```text
L = T_view · L_ground + L_path
L_ground = ρ/π · (E_beam · cos i · lit · cloud + E_sky · skyView + E_moon · cos i_moon · lit_moon)
         + specular + emitted
```

| Term | How it is computed |
|---|---|
| Sun and Moon directions | The scenario's ephemeris at the clock time (`sun.ts`, `moon.ts`), or an override |
| Beam irradiance `E_beam` | Exo-atmospheric irradiance scaled by 1/r² and attenuated by Rayleigh (`0.0088 λ^-4.05`) plus aerosol extinction. The aerosol term comes from visibility (Koschmieder, 1.2 km scale height, Ångström 1.3) over the Kasten–Young air mass |
| Sky light `E_sky` | The scattered part of the beam, the downward share, damped along long slant paths. It is weighted per cell by the **sky-view factor** (horizon angles in 8 directions), so streets between tall buildings are darker |
| Shadows | A ray march from every visible surface point through the DSM toward the Sun, and toward the Moon at night |
| Relief and occlusion | The view ray is marched through the DSM too, so tall objects lean away from the sensor and hide what is behind them. The sensor is aimed at the mean height of the ground in the middle. Over hills the scene is built wider than the picture (`sceneSideOver`), for the ground that leans in at its edges. Walls facing the sensor are drawn with their own orientation and lighting. A building's walls are squared to its plan and have made-up floors, windows, piers or curtain wall; the glass reflects the sky, and light comes back off the street |
| Picture plane | By default the image is laid out on the ground, north up. With a `frame` it is the camera's own view: square to the line of sight, up away from the satellite, so a low pass foreshortens the ground and shows buildings standing up |
| Path radiance (haze) | Single scattering from a plane-parallel layer, with Rayleigh and Henyey–Greenstein (g = 0.7) phase functions at the true scattering angle |
| Sun glint | A Beckmann microfacet lobe on water (Cox–Munk slope variance from wind speed) and metal. Water also reflects the sky by Fresnel |
| Clouds | A fractal field at the cloud height, with the cover fraction you set. Cloud shadows are offset along the Sun direction, and clouds are seen with parallax along the view ray |
| Twilight | Below 1° solar elevation, sky light and haze fall by 0.35 decades per degree. That gives civil, nautical and astronomical twilight without a separate model |
| Moonlight | Full-moon irradiance (about 2×10⁻⁶ of sunlight), scaled by the Krisciunas–Schaefer phase law and the Moon's own air mass |
| Night | A starlight and airglow floor, plus artificial light: lamps along each road, spaced, tall and bright by its class; head and tail lamps on moving traffic; ships' lights; lit windows by floor and bay in the walls the sensor sees. Lamplight spills onto walls and trees near it, a little returns from the sky, and bright lamps have a soft aureole. The display exposes for the lamps, so unlit ground stays dark. Brightness and spacing are typical values, not measurements of the place |

The window uses the camera's own view below 60° elevation and a north-up map above it; *Always north up* under More options keeps the map. Low pictures are wide rather than square, because the strip of ground behind them grows as 1/sin(elevation). Drag moves the ground under the pointer in either. In code, make the scene large enough with `sceneSideFor`:

```ts
const frame = { widthM: 800, heightM: 450 };
const sizeM = sceneSideFor(view.sensorLocalM, frame);
const scene = generateScene({ kind: "urban", center: station.position, sizeM, cells: 1536 });
const image = renderOptical(scene, { ...view, frame });
```

The sensor turns radiance into digital numbers. A Gaussian PSF covers diffraction (0.45 λ/D at range) and *Smear and jitter*. Shot noise, read noise, full-well saturation and quantisation follow. **Fixed** exposure keeps the daytime gain, so a low Sun gives a dark, noisy image. **Auto** raises the gain to fill the range, up to 64×, or 5000× in night mode. The window and live views start with **Automatic after dark**: the daytime gain with the Sun 10° up or more, and the night mode's below that, picture by picture. The status block reports the lighting regime, Sun and view angles, the shadow length and relief lean of a 10 m object, the share of the signal that is haze, the gain and the SNR.

**Sizing a camera.** A camera is set by what an engineer chooses, and the status says what image quality that gives at this range, in this light.

| You set | It gives |
|---|---|
| Aperture D, focal length f, detector pitch p | f-number `f / D`, pixel angle `p / f`, sampling `Q = λ · (f/D) / p`: under 1 the detectors limit the detail, over 2 the optics do |
| … at the slant range R | ground sample distance `R · p/f / √cos(view zenith)`, diffraction limit `1.22 λ/D · R` |
| Smear and jitter (1σ, pixels) | with the optics and detector, the MTF at Nyquist and the edge response |
| Efficiency, band width, full well, read noise, bits | electrons a second for the scene's light, `π/4 · D² · (p/f)² · Δλ · η · λ/hc` |
| Exposure: automatic, or *Set integration time* | the SNR between surfaces of 7 and 15 % reflectance, as GIQE has it |
| All of these | NIIRS, by [GIQE 5](https://github.com/Kitware/pybsm/blob/main/docs/GIQE-5_for_Public_Release.pdf) |

With an automatic exposure the status works the other way: it gives the integration time the picture needs, and how many TDI lines that is at the satellite's speed over the ground. More than some 256 calls for a camera that holds still on its target. The usual camera is WorldView-2's (1.1 m, 13.3 m, 8 µm). From 770 km the formulas give it a 0.46 m GSD, as published, and 46 TDI lines, where it has 8 to 64.

The quality is the camera's. The picture can show less, where the scene is wider than 1024 of its pixels or has no finer detail, and the status then says so. Taken as perfect: the telescope's optics, with no central obstruction. Its losses belong in *Smear and jitter*. The three colours are full resolution, as if pan-sharpened, and NIIRS is for the picture before sharpening. In code, `cameraQuality` and `niirsOf` (`src/core/imaging/payload.ts`) do this without a picture, and `renderOptical` returns `quality`.

**Simulating lighting conditions.** Tick *Override the Sun* and drag elevation and azimuth. The image re-renders as you drag, with the view geometry fixed, so only the light changes. Visibility, cloud and wind change the atmosphere. To see what a real collection would look like, leave the override off and step the clock, or use Next Pass. Without the window:

```ts
import { generateScene, renderOptical, opticalViewFromMission, opticalToRgba } from "sim95";

const scene = generateScene({ kind: "canal", center: station.position, sizeM: 800, cells: 500 });
for (const elevationDeg of [60, 30, 10, 2, -4, -10]) {
  const view = opticalViewFromMission(mission, scene, "optical-1", timeUnixS,
    { elevationRad: elevationDeg * Math.PI / 180, azimuthRad: 135 * Math.PI / 180 });
  const image = renderOptical(scene, { ...view, sensor: { exposure: "auto" }, atmosphere: { visibilityKm: 15 } });
  // image.dn (12-bit RGB), image.radiance, image.lighting, image.radiometry.snr ...
}
```

Not modelled: multiple scattering, adjacency, light reflected between surfaces, refraction, spectral bands outside RGB, and sensor smear. The view and light rays are parallel across the patch.

### Speed

The window renders in up to four Web Workers, so the globe keeps moving. Scenes are deterministic, so each worker builds its own copy and makes bands of the picture with `opticalPart`, resampled and blurred; one then adds exposure and noise with `exposeOptical` and the display colours. A radar image is shared the same way, with `sarShare` and `sarFromShares`. Optical scenes use cells of about 0.8 m (up to 1024 × 1024, or 1536 × 1536 for the camera's own view), radar about 1.6 m (up to 640 × 640). Light rays skip 16 × 16 blocks of cells they pass above. Changing the light, haze or wind reuses the built scene. Changes made while an image renders are drawn in one more pass afterwards.

**Next Pass** moves to the first usable pass: for the camera one in daylight, unless the night exposure or a Sun override is set, and for the radar one that is not nearly overhead, where ranges smear together. The status says how many it skipped.

### Quick set-up

A place button, or **Satellite Image Here...** in the globe's right-click menu, picks the satellite that passes there first (high enough, and in daylight for the camera), moves the clock to that pass and renders. Picking a target or satellite that cannot see the other yet moves the clock to the next pass too. Changing anything renders again. On a real map, drag the picture to move over the ground and scroll to zoom. Light and Weather set the finer fields under More options; changing one of those shows *Custom*. The camera and the radar tabs share the satellite and the target. A running clock waits at the pass while the window is open and runs on when it closes or becomes a live view.

### Sensor boresight

The window opens on what the selected satellite's sensor sees, at its field of view. Without a sensor it opens on the scenario's ground target. The target list also has the satellite's own sensors. A radar cannot image straight down, so where a sensor (or a satellite without one) points there, the radar looks 35° to the right of its track instead. The boresight is followed to the ellipsoid at the clock time, with the sensor's pointing, slews, target tracking and bus attitude, and the scene about that point is the Size field's width, or the footprint's if that is smaller. A satellite with no sensor has Nadir, at the Size field's width.

**Match sensor's field of view** (optical) takes in all the sensor sees and sets the Size field aside. Looking steeply down that is a north-up square round the whole footprint. Below 60° elevation, where the picture is the camera's own, it has the sensor's width and height at the boresight's range, so a rectangular sensor gives a rectangular picture. Ground is built up to 20 km across. On a real map a wider footprint is shown whole from satellite photos. Looking steeply down by day that is a north-up photo, up to 2000 km across, laid out over the Earth's curve. Below 60° elevation, and at night, it is the sensor's own view in perspective (`sensorSight`, `sight.ts`): every pixel's line of sight is followed to the curved Earth, up is away from the Earth, and the sensor's edges are drawn with what lies outside them darkened, so the picture covers the footprint on the globe and nothing else. A narrow sensor pointed far to the side soon needs this: 0.3° of half angle at 62° off nadir from 500 km already reaches over 46 km of ground. It goes on past the horizon, where a boresight that misses the Earth still shows the ground below it, the limb and the stars. Haze, sunlight and dusk follow each point's own angles; hills are flat unless *Terrain on satellite photos* is on (below), and at night the lights are those of the globe's map, about 10 km a cell, brightest where the photo looks built up. *Always north up* keeps the day photo a map. The graphics chip draws all this; without one the perspective view comes from the globe's own map, which is coarse, and of a steep one only the middle is shown, and the caption says how much. Scrolling to zoom turns the setting off.

When the boresight misses the Earth, a camera shows the sky along it, as wide as the field of view (`space-view.ts`): the Sun, the Moon in its phase, the Earth's limb if it reaches in, and stars. The stars are invented, though fixed in inertial space.

Scale with altitude (off by default) lengthens the lens and widens the mirror in proportion beyond a range of 1000 km, so a geostationary camera sees as finely as a low one. The status, video notes and live views then say how much larger the camera is than the one set. Off, the camera is exactly as set and detail coarsens with range.

### Live views

The window's minimize button, Live View, or Live View in a satellite's menu turns the picture into a small one over the 3D view that is imaged again as the clock runs, up to six at once. ⓘ shows the credits of its map and photos, as it does under the window's picture. Drag it by the picture and size it by the corner; Restore opens the window again with its settings. Pictures are 128 to 288 pixels across, one to six workers render them (all but four of the cores), and they wait while the window itself renders. Radar views of a place that stays the same also use the workers that have nothing else to do, up to four to a picture. A live view that sweeps over a real map fetches at most three new tiles a second (sixty at first), shared by all views, and none after ten minutes without anyone at the controls.

#### On the graphics chip

Where the browser has WebGL 2 on a real graphics chip, optical live views of a real map are drawn there instead (`gpu-live.ts`, `gpu-shaders.ts`), by day and by night, looking down or in the camera's own slanted view. Radar, invented ground, views of other satellites, the imaging window and videos stay on the processor, and so does everything where the chip cannot do it.

The ground is built once, in pieces a map tile wide with heights, colours, materials, waves, lamps and what each building's walls need (`ground-tile.ts`, the same `generateMapScene`), and stays on the chip, 96 pieces of it, or 48 on a phone or tablet. Moving the boresight or the clock only lights and draws it again. A slanted view takes the pieces its strip of ground meets, coarser ones when there would be more than its share. The map's tiles have an allowance of 120 files at first and then three a second.

The processor draws until the shaders are built, at most 1.5 s, and whenever the chip cannot: with no WebGL 2, with one that is only software, or after the browser takes the chip away (sleep, a driver reset), in which case it is tried again after 2 s, then 4, 8 and so on up to 5 minutes. The 3D view shares the chip, so no more than two rounds of pictures wait for it. One that takes over 50 ms a round several times running gets fewer pictures at a time, then smaller ones while the view changes, and is left alone for 5 minutes if that does not help (`gpu-pace.ts`). For testing, `?gpu-imagery=0` in the address, or `sim95.gpuImagery` set to `off` in local storage, leaves everything to the processor; `1` or `on` takes a software chip too.

**Terrain on satellite photos** (Camera, off to start with) puts real hills on the perspective view: they stand up, hide what is behind them, cast shadows and have thinner air before them. The browser fetches their heights itself from the Terrain Tiles data set on AWS, about 0.4 to 1.3 MB for a new view and never more than 32 tiles, and nothing at all while the switch is off. Coarse tiles come first and say how tall the hills may be, which sets how much ground is in view. Cells are about two to four pixels wide, coarser for a view that reaches far, so ridges are a little rounded. Ground below sea level counts as at it, and heights are taken from the ellipsoid. The photo has the shadows of its own day in it as well as ours. The tile choice is in `hills.ts`, the drawing in `hillAlong` in `gpu-shaders.ts`; it needs the graphics chip.

**Photo (%)** (Scene, advanced; 80 to start with) gives natural ground the broad colours of the same photos: fields, soil, sand, rock, woods and water, but not roads or buildings, and not radar pictures. What is finer than about 15 m stays made up. The browser fetches one to a few files of 5 to 20 KB for it from `tiles.maps.eox.at`, for stills and clips too, which so sees roughly where the picture is; at 0 it asks for none. If they do not come within 4 s the ground is built without them, and none are asked for in the next minute. A photo is turned to reflectance by a fit to calibrated Sentinel-2 data at 46 places; its season is that of the mosaic, and a **Green** other than 100 overrules it on open ground.

Where no ground is built yet the chip shows a real satellite photo, captioned *Satellite photo*: EOX's cloudless Sentinel-2 mosaic of 2016, 10 m, loaded by the browser from `tiles.maps.eox.at` (which so sees roughly where the view looks) with an allowance of its own, sixty files at first and then three a second. None are stored with the app. A sweep shows only photos, as sharp as would last a second in view, and leaves the map's tiles for where it ends. Any view that moves before its ground is there has photos as sharp as last until the next can have come, going by how long they lately took, over one sixteen times as large that loads first, so the picture goes on when they are late. Under a fast clock a narrow boresight view would never be more than a blur (a photo cell over 3 pixels wide), so it skims (`skim.ts`), captioned *Slowed*: it shows short stretches of the ground it really crosses, each at the times it crosses them but slowed down to about half a picture's width a second, and jumps to the next once that ground has loaded, usually within a second. Each stretch is chosen close to where the clock will be and, where it can be, inside one tile, so ten or a thousand times real time takes the same few files. Pictures coarser than 10 m a pixel are the photo and no more, since the map's tiles leave out buildings at that size. Our Sun, haze, clouds and camera are applied to a photo, but the shadows, the season and the relief are those of the day it was taken: do not measure from it. If photos cannot be had, the ground is waited for, or built coarsely. With the Sun below 5° lamps matter and a photo has none, so there one only stands in until the first ground is built: a sweep goes over coarser ground instead, and a view the clock carries across its own width in under 3 s skims over built ground.

A radar live view of a real map does the same on the processor (`radar-strip.ts`) once the clock carries it over more than about half its width a second: a worker images a strip of ground around each stretch, as a radar in strip mode does, with cells 1.5 times as fine as a still's, and the view slides over it at the screen's own rate. Geometry and speckle are those of the stretch's middle, a fraction of a second of the clock away. Slower views, and any view while the clock stands still, are imaged one still after another at the clock's own time.

The shaders follow `renderOpticalRows` and `finishOptical` step for step, with these differences: samples are 2 × 2 a pixel; lamplight that spills onto walls and trees is smoothed from averages over 16 cells; heights in a slanted view are measured from the mean of the ground near its middle rather than of the whole scene, which in mountains moves the picture up or down a little against the window's; ground beyond the picture's edge casts its shadows into it; traffic and waves move twice a second; exposure follows a sample of 96 × 96 pixels; and invented detail (fields, trees, roof tones) is placed from a regional origin, so it is laid out differently than in the window's picture of the same place.

### Video

Video renders the seconds after the clock time: span ÷ speed × frame rate gives the frames, at most 160, each up to 512 pixels across. The satellite, the Sun, the waves and, on a real map, the traffic move. Ships and vehicles of the synthetic scenes do not. A boresight that sweeps over the ground gets the map under each frame, at most 300 tiles a clip; ground patterns are fixed to the clip's ground (`anchorM`) so they do not swim. NEI makes video too, SAR does not. Save writes MP4 or WebM, whichever the browser records, in real time.

## Infrared imagery

The **Infrared** tab shows how warm things are, by day or by night. Two bands: longwave (8–12 µm), which sees the ground's own warmth and hardly any sunlight, and midwave (3.7–4.8 µm), which is sharper for the same aperture, shows hot things far more strongly, and by day also sees some reflected sunlight. **Next Pass** keeps night passes. The scale beside the picture gives temperatures, and pointing at the picture reads one.

A sensor can say what it is: **Sensor Type** in its properties, or `payload` in the scenario file.

```json
{ "id": "ir", "name": "Longwave IR", "geometry": { "shape": "cone", "halfAngleRad": 0.0087 }, "pointing": { "mode": "nadir" },
  "payload": { "type": "lwir", "apertureDiameterM": 0.7, "focalLengthM": 2, "pixelPitchM": 2e-5, "netdK": 0.05 } }
```

`type` is `visible`, `lwir`, `mwir` or `sar`; the rest is optional. `ifovRad` can stand in for the focal length and pitch. The sensor's properties show the GSD and diffraction limit these give from the satellite's height. `netdK` is that of the whole camera, so it does not follow the aperture. The window opens on the tab of the sensor you look through, with its optics filled in. The Infrared tab picks a satellite that has such a sensor, if the current one has none.

### Temperatures

Each surface follows its sol-air temperature: the air's, plus what absorbed sunlight adds, less what the cold sky and evaporation take. It follows with its material's step response, so concrete and rock lag by hours and a metal roof by minutes. The last 24 hours are cut into 16 steps, each with the Sun where it was then, and with its own shadows. So a shadow that has moved on leaves a cool patch, land is warmer than water by day and colder before dawn, and metal roofs under a clear night sky fall below the air's temperature.

**Local time** shows the ground as at another solar hour, seen from the same place. Under **More options**, in *Weather and air*, *Ground heat* and *Thermal camera*:

| Setting | What it does |
|---|---|
| Air, Water | Temperatures now. Blank: climatology by latitude, season, height and hour |
| Day–night swing | How far the air goes either side of the day's mean |
| Humidity | Water vapour, which hides the ground from the longwave most in the tropics, and warms the night sky |
| Heat sources | Engines, funnels, roof machinery, and heat through walls and roofs |
| Thermal inertia | How long ground and roofs hold the day's heat |
| Evaporation | How much plants and wet ground cool themselves |
| NETD | The camera's noise, as a temperature difference |

Cloud, wind and visibility are shared with the optical tab. Cloud hides the ground and reads as cold as the air at its height.

### Detail and altitude

The camera is used as set, so detail follows the slant range: the ground sample distance is `range × IFOV / √cos(view zenith)` and the diffraction limit `1.22 λ/D × range`. Straight down, the default longwave camera samples 5 m from 500 km, 20 m from 2000 km and 360 m from geostationary height, where a scene 3 km wide is only a few samples across: widen it. *Scale with altitude* under **Thermal camera** (off by default) instead lengthens the lens and widens the mirror in proportion beyond 1000 km, and the status then says what camera that makes.

### Heat events

**Heat event** puts something hot at the target, or all seven in two rows. They span five orders of magnitude:

| Event | Radiates | Temperature | Size |
|---|---|---|---|
| Campfire | 25 kW | 1000 K | 0.5 m² |
| Burning car | 520 kW | 1100 K | 7 m² |
| House fire | 9.7 MW | 1100 K | 130 m² |
| Gas flare | 70 MW | 1800 K | 130 m² |
| Rocket launch | 320 MW | 1800 K | 600 m² |
| Wildfire front | 610 MW | 1000 K | 400 × 30 m |
| Fuel explosion | 3.5 GW | 1700 K | 90 × 90 m |

*Event size* under **Ground heat** makes them up to 100 times stronger, or 10,000 times weaker. The status gives each one's contrast and signal-to-noise ratio, measured in the finished picture: its brightest pixel against the noise and the unevenness of the ground about it. An SNR of 5 counts as seen, and its corners are green; red ones are not seen. So range, optics, noise, daylight, cloud and a busy background all count. Ground that happens to be hot there can pass for a faint event: in about 2% of trials with nothing burning (0–6% by scene).

The values are round and typical, not measurements; real ones vary tenfold either way. Trees close by do not hide an event, but buildings and hills do. Events do not flicker, grow, rise or smoke, and each stays on for as long as you look. In code they are `events` of `renderThermal`, from `placeHeatEvents` or placed one by one.

### What the camera reads

Radiance is `τ · [ε B(T) + (1 − ε) L_sky + reflected sunlight] + (1 − τ) B(T_air column)`, blurred by the aperture's diffraction, with noise, saturation and 14-bit steps. The picture shows it as brightness temperature: that of a black body as bright. It is lower than the true temperature on a warm day, because emissivity is below 1 and the air between is colder; no atmospheric correction is made.

### What it is not

Material properties are typical textbook values and the climate is a zonal mean, so read the temperatures as plausible, not as a forecast for a place. They have not been fitted to measured thermal images. Left out: lateral heat flow, rain and dew, snow melt, sea ice, temperature inversions, and the spectrum inside a band. Live infrared views are drawn on the processor.

From code:

```ts
import { atSolarHour, renderThermal, thermalRange, thermalToRgba } from "sim95";

const image = renderThermal(scene, { sensorLocalM: [0, 0, 520e3], timeUnixS: atSolarHour(scene.center, time, 5), sensor: { band: "lwir" } });
const rgba = thermalToRgba(image, "iron", thermalRange(image));   // image.brightnessK holds kelvins
```

## SAR

### The model in one idea: each transmitter–receiver pair fills a patch of k-space

A radar measures the phase `k · R` of the bistatic range `R(r) = |T − r| + |R − r|`. Linearised about the scene centre, a pair at one frequency and one instant measures the scene's reflectivity at one spatial frequency

```text
k = (2π f / c) · (û_T + û_R)
```

where `û_T` and `û_R` are unit vectors from the scene to the transmitter and the receiver. Across the band, `|k|` sweeps along `û_T + û_R`. Across the synthetic aperture, `û_T + û_R` turns. So the pair fills a small parallelogram of k-space, and everything about the image follows from that patch:

| Property | Formula | Monostatic special case |
|---|---|---|
| Range resolution (iso-range spacing) | `c / (B · |û_T + û_R|_ground)` | `c / (2B sin θ)` |
| Doppler resolution (iso-Doppler spacing) | `λ / (T · |d(û_T + û_R)/dt|_ground)` | `λ / (2 Δθ)` |
| Cell skew | angle between the range and Doppler gradients | ≈ 90° |
| Cell area | `(2π)² / |det[a₁ a₂]|` | ρ_r · ρ_a |
| Layover per metre of height | solves `u·d = u_z`, `w·d = w_z` (u = û_T + û_R, w = du/dt) | `cot θ` toward the radar |
| NESZ | `(4π)³ R_T² R_R² k T₀ F L / (P_avg T G_T G_R λ² A_cell)` | the usual monostatic NESZ |

A bistatic pair has worse range resolution, because `|û_T + û_R|` shrinks as the bistatic angle β grows. It can have a strongly skewed resolution cell, and its layover and shadows point a different way than the transmitter's. In forward-scatter geometries, specular returns from water and flat roofs light up where a monostatic radar sees them dark.

### Modelling multistatic systems

A multistatic system is **one transmitter and N receivers, so N such patches**. To model one in sim95:

1. Put the platforms in a scenario: satellites flying in formation (same orbit with a phase offset for along-track baselines, a shifted node or inclination for cross-track ones), or ground stations as hitchhiker receivers. `examples/synthetic-imagery.json` has all three kinds.
2. In the window, choose the transmitter and tick the receivers. Ticking the transmitter itself adds the monostatic channel. The status block lists, per pair: bistatic angle, incidence at each end, range and Doppler resolution and the angle between them, cell area, aperture time, NESZ, layover and Doppler centroid. The k-space plot shows each pair's patch.
3. Combine the receivers:
   - **Incoherent**: average the intensity images. Each receiver sees a different patch of k-space, so their speckle decorrelates and the sum looks smoother (more looks) at the same resolution. Receivers need no phase synchronisation.
   - **Coherent**: add the complex images. The patches add, so where they touch the combined response is sharper. Where they leave gaps you get grating lobes (fringes). This is how synchronised formations such as TanDEM-X-type pairs or distributed apertures improve resolution. It needs phase-locked receivers.
4. Design by moving the receivers. Small baselines give nearly monostatic images that decorrelate little. Wide angles give different layover and shadow, at the cost of range resolution and NESZ. Pick from the numbers and the k-space plot, and use the pair images (Show: Pair N) to check what each receiver contributes.

From code:

```ts
import { simulateSar, sarCollectionFromMission, sarToRgba } from "sim95";

const collection = sarCollectionFromMission(mission, "sar-tx", ["sar-tx", "sar-rx-a", "sar-rx-b"], timeUnixS,
  { transmitter: { centerFrequencyHz: 9.65e9, bandwidthHz: 150e6, averagePowerW: 500 }, receiver: { antennaAreaM2: 1 } });
const image = simulateSar(scene, { ...collection, crossRangeResolutionM: 1.5, combine: "incoherent" });
image.pairs;       // per-pair geometry: resolution, layover, NESZ, k-space corners
image.pairImages;  // per-pair sigma-nought images
image.sigma0;      // combined
```

Any object with `positionEcefM(t)` can be a platform (`PlatformTrack`), so formations not yet in a scenario (an ephemeris, a relative-motion solution) plug in directly.

### How the image is formed

High ground shows nearer the radar than it lies, so in hills some from outside the picture falls in it: the scene is then built wider (`sarSceneSide`, up to 2.4 times, or 1.6 live) and `pictureM` images the middle. Each scene cell becomes one or more scatterers with a fixed random complex amplitude, which is where speckle comes from. Points follow the slope inside their cell, so steep ground stays whole however far it is stretched; a cliff of bare ground is a slope, not a wall. Wall facets add scatterers up their height, which lay over toward the radar, and a wall–ground dihedral at their foot, which gives the bright double-bounce line along buildings and hulls. For each pair, a scatterer's power is a bistatic σ⁰: a diffuse γ⁰·√(cos i cos s) term plus a geometric-optics specular lobe about the bistatic half-vector. When the transmitter or the receiver cannot see the point (shadow), a wall gives nothing and the ground a tenth: what stands round a real shadow lights it a little. It is then laid down as the pair's point response, the inverse Fourier transform of its k-space patch: sinc × sinc on the skewed axes, optionally Hann-weighted, with the exact carrier phase of its 3D position, at its layover-displaced position on the focus surface (datum or bare terrain). Under the far-field, small-scene linearisation this is what backprojecting the pair's phase history would produce, at a small fraction of the cost. The scatterers are shared out between the browser's workers and the shares added up: five million take under a second on four of them. Receiver noise is added at each pair's NESZ, and the image is calibrated to σ⁰. The unit tests check that the closed forms above hold and that a uniform field images at its analytic σ⁰ within 1 dB.

**How bright things are.** The diffuse γ⁰ of water, soil, rock, asphalt and concrete, the patches on water, the strength of walls (2×) and the share of a perfect corner's echo that a wall and the ground give back (1 %), and what a shadow still gives (10 %) were set by comparing the same ground, imaged from the same direction, with real X-band images from [Umbra's open data](https://registry.opendata.aws/umbra-open-data/). The error combines how far brightness spreads over a picture, how bright each kind of ground is against grass, how rough the texture is, and whether bright and dark fall in the same places. Values were tuned on 55 places, kept only where they are physically plausible, and then checked once on 29 others, from airports and ports to deserts and tundra: the error fell from 8.60 to 7.90, and in 20 of the 29 pictures. Asphalt was made twice as bright and corners half as strong afterwards, because both groups of places asked for it, so the 29 are no longer untouched. Pixel for pixel the agreement stays low (a correlation of 0.20, from 0.17): the map does not say what stands in a yard or grows in a field. All of these can be changed under More options, *Surfaces*, or with `surfaces` in code. Runways and taxiways are a material of their own, smooth and so darker than other asphalt.

Not modelled: raw echoes and range migration (no CPHD-style phase history output yet), antenna patterns and ambiguities, the direct-path signal at a ground receiver, platform motion and synchronisation errors, polarimetry, and bounces beyond the wall–ground dihedral. The model assumes both platforms are far from the scene compared with its size. Each pair reports `farFieldRatio`, and the window warns below 20.

## Non-Earth imaging (NEI)

NEI is one satellite photographing another. Open `examples/nei-spaceplane.json`, open Analysis → Synthetic Imagery, choose **NEI**, press **Next Opportunity**, then **Render**. The example's imager (1.1 m aperture, 13.3 m focal length, 8 µm pixels) passes about 196 km above a small spaceplane over the central Pacific at 11:30 local time. At closest approach it sees the vehicle from about 11° off its zenith, at about 11.8 cm per pixel, against sunlit ocean. The example is regenerated by `node tools/generate/make-nei-spaceplane-scenario.ts`.

### Geometry from the scenario

Pick an **observer** (the camera) and a **target**. Both are propagated to the clock time. From the two states and the Sun ephemeris the window works out:

| Quantity | How |
|---|---|
| Range and sample distance | `GSD = range × pixel pitch / focal length` at the target (0.6 µrad × 196 km = 11.8 cm) |
| Phase angle | Sun–target–observer angle: small means the camera sees the lit side |
| Sunlit | Outside Earth's cylindrical shadow (ellipsoid-scaled) |
| Background | The line of sight continued past the target: `earth` if it meets the WGS-84 ellipsoid, `limb` if it passes within 120 km of it, otherwise `space` |
| Line of sight | Blocked when the Earth is between the two |
| View angles | Off the target's zenith (0 is looking straight down on it), and below the observer's horizon |

**Next Opportunity** steps 10 s at a time through the next three days for a window in which the target is within *Max range*, the line of sight is clear, the target is sunlit and the phase angle is under 110°. It then finds the closest approach in that window by golden-section search and moves the clock there. A window already open at the clock time is skipped, so pressing it again moves on to the next one.

The target flies nose along its velocity with its top (+z) to zenith. `targetBodyAxes` takes yaw, pitch and roll offsets from that attitude.

### Target models

A model is a triangle mesh in the body frame: +x nose, +y port (left), +z top, metres. Each triangle has a front material and a back material, so a sheet can carry solar cells on one face and a white substrate on the other. The window offers:

- **Spaceplane (procedural)**: a generic winged orbital vehicle (`spaceplaneMesh`), 8.9 m long with a 4.5 m span. It has a white lofted fuselage with a flat black underside and a rounded, drooped nose with a dark cap; a ribbed 2.6 m payload bay mid-body with its doors folded flat outward, radiators up, over a payload in matte brown blankets with a dish, a tank and an instrument; slim swept wings of airfoil section with elevons, whose near-black tips show beyond the open doors; twin ruddervators canted 55° outward and swept back past the tail; a body flap, engine bells and thruster ports; and one 2.8 m square array of near-black cells hung by its middle on a jointed boom that shows as a bright strip across it. About 19,000 triangles. The array turns about its boom to face the Sun unless `trackSun` is false. Its proportions and finishes follow published overhead imagery of the class; it is an illustration, not a model of any particular vehicle, and carries no markings. A target whose role or name says "spaceplane" gets this model by default.
- **Scenario vehicle shape**: the satellite's `shape` (rocket, cylinder, box) in its colour.
- **Box bus 2 × 1 m**.
- **OBJ file...**: any Wavefront OBJ, with its MTL if it has one. The parser reads `v`, `f` (polygons are fanned; negative and `v/vt/vn` indices work) and `usemtl`. Material names are matched to the built-in finishes, first by exact name and then by keyword: `gold`/`mli` → gold foil, `solar`/`cell` → solar cells, `black`/`tps` → black tiles, `white`/`tile`/`blanket` → white tiles, `radiator`, `carbon`/`rcc`, `metal`/`truss`. Names that match nothing take `Kd`/`Ks`/`Ns` from the MTL. Pick which file axes are the nose and the top, and a scale to metres. Blender models built facing −Y with Z up use "-Y nose, +Z up". **Model OBJ...** saves the current target model as OBJ (for example, to start from the procedural spaceplane in Blender).

From code, any `TriangleMesh` works: `{ kind: "mesh", mesh }`. A mesh from another tool only needs `positions`, `indices`, per-triangle `front`/`back` material indices and a `materials` list.

### Rendering

Rays are traced from the observer through each sub-pixel (3 × 3 per detector pixel by default), in the target's body frame, through a bounding volume hierarchy.

| Term | Model |
|---|---|
| Surfaces | Lambertian diffuse plus a GGX microfacet lobe with Schlick Fresnel and Smith shadowing. Metals (gold and silver foil) tint their reflection and are dark off the specular direction. Foil is crinkled: its facet normals are tilted by smooth noise, so it glitters. White and black tiles vary tile to tile by ±12 % / ±25 % |
| Finishes | White tiles and blankets, black tiles, carbon leading edges, a silver/white radiator on the inside of the bay doors, gold foil, near-black solar cells in a dark frame, a bay liner and metal booms (`NEI_MATERIALS`). The spaceplane's can be changed under More options, *Spaceplane finish*, or with `finishes` in code |
| Sunlight | Exo-atmospheric irradiance in the optical renderer's three bands, scaled by 1/r². Shadows are ray-traced through the mesh, so the array shades the wing and the fins shade the body. In Earth's shadow the Sun term is zero |
| Earth-shine | A broad fill from below: band albedo of the Earth (ocean to cloud, mixed by the cloud cover) × sunlight × the Sun's cosine over the point beneath the target × the share of the sky the Earth fills, `(R/r)²`. It is weighted toward surfaces facing the Earth |
| Self-fill | Light scattered between the vehicle's own surfaces, approximated as a uniform 2 % of sunlight (*Fill light*), so shadows on a sunlit vehicle are very dark but not black |
| Background | The ellipsoid seen through a single-scattering atmosphere (Rayleigh plus aerosol at 25 km visibility, the same path-radiance form as the optical renderer). Ocean reflectance is low and blue, with sea texture and Cox–Munk sun glint. Clouds are fractal in Earth-fixed coordinates at the chosen cover. A ray that misses the Earth but passes within 120 km of it sees scattered light along the tangent path, if that path is sunlit. Otherwise the background is black |

The sensor chain:

1. **Background smear.** The camera tracks the target, so the background sweeps past at the difference between the angular rates of the two lines of sight: the Earth point behind (rotating with the Earth) and the target. The background layer is blurred along that vector over the exposure. With the example at 0.4 ms this is about 8 pixels, which is why the ocean is featureless.
2. **Point-spread function.** A Gaussian with σ = √(diffraction² + MTF blur² + jitter²), with diffraction 0.42 λ/D per band (0.36 px in green for the example).
3. **Pixel integration** over the sub-pixel grid at the detector pitch.
4. **Radiometry.** White balance to sunlight, so white paint renders white. In pan mode the bands are averaged. Exposure is set so a white surface facing the Sun reaches *exposureLevel* (45 %) of full well, so glints saturate. A target in Earth's shadow is scaled to what there is to see, up to 2000×. Shot noise, read noise and quantisation follow.
5. **Product.** A linear stretch with white at the exposure reference and black at 0.2 % of it, sRGB gamma, then optional JPEG-style compression (`jpegQuality`, off by default and not offered in the window): YCbCr, 4:2:0 chroma, 8×8 DCT quantised with the standard tables at the chosen quality. The window enlarges the frame by bicubic interpolation (×4 by default) for display and for **Save...**.

Nothing is drawn into the image: no text, scale bar, label or logo. The numbers appear in the status block beside it, not on it.

```ts
import { findNeiOpportunity, neiSceneFromMission, renderNei, neiToRgba, parseObj } from "sim95";

const pass = findNeiOpportunity(mission, "imager", "spaceplane", mission.epochUnixS, { maxRangeM: 300e3 });
const image = renderNei({
  scene: neiSceneFromMission(mission, "imager", "spaceplane", pass!.timeUnixS),
  model: { kind: "spaceplane" },             // or { kind: "mesh", mesh: parseObj(objText, { forward: "-y", up: "+z" }) }
  sensor: { focalLengthM: 13.3, pixelPitchM: 8e-6, apertureDiameterM: 1.1 },
  frameSizePx: 160, imageRotationRad: 35 * Math.PI / 180, cloudCover: 0.3,
});
image.geometry;                       // range, GSD, phase, background, smear, target span in pixels
const { rgba, width, height } = neiToRgba(image, 4);
```

The same inputs and seed always give the same image.

Not modelled: light reflected between the vehicle's surfaces beyond the uniform fill, smear of the target itself (tracking is perfect apart from jitter), the observer's own attitude limits and keep-out angles, atmospheric refraction near the limb, stray light, and detector effects beyond shot and read noise. The Earth behind the target is a procedural ocean and cloud field, not imagery of the real place.
