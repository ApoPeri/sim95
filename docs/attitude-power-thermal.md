# Attitude, power and thermal

A satellite may carry an optional `bus` (`SatelliteBus` in `src/core/types.ts`): an attitude profile, solar array wings, radiators, a battery and a lumped thermal model. Select a satellite to edit it under **Props → Attitude & Bus** and to watch **Power & Thermal Status**, with a chart of state of charge and bus temperature over the next two orbits.

Satellites are low complexity by default: no bus, just an orbit and sensors. Bus modelling is switched on per constellation: set `busModel: true` on the group in the scenario file, or tick **Bus model** in the constellation's properties. Ticking it gives every member the default bus (keeping any bus a member already has) and gives new members one too; unticking removes every member's bus. Scenario files written before `busModel` existed, where satellites carry a bus, open with `busModel` enabled on those satellites' constellations.

## Attitude (`src/core/spacecraft/attitude.ts`)

Attitude is kinematic: a function of the ECI state and time, with no actuators, rate limits or slews.

- `alignConstrain` uses the two-vector (TRIAD) construction from Markley & Crassidis, *Fundamentals of Spacecraft Attitude Determination and Control* (2014), §5.2. `primaryBody` points exactly at `primaryTarget`, and the spacecraft rolls about it to bring `secondaryBody` as close as possible to `secondaryTarget`. GMAT's `NadirPointing` (BodyAlignmentVector/BodyConstraintVector) and STK's *Aligned and Constrained* profile are special cases. Targets: nadir, zenith, (anti)velocity, (anti)orbit normal, (anti)Sun. If the two targets are parallel, the orbit normal stands in as the constraint.
- `inertial` holds a body→ECI quaternion `[x, y, z, w]`.
- `attitudeOffset` is a manual gimbal offset on top of the profile: azimuth (yaw about body +Z), then elevation (pitch about the rotated +Y, positive tips +X toward −Z). The final rotation is `R_profile · Rz(az) · Ry(el)`. In the 3D view, drag the amber (azimuth) or cyan (elevation) ring around the selected satellite. The change is previewed while you drag and committed as a single undoable edit on release.

The UI presets are:

| Preset | Primary | Secondary |
| --- | --- | --- |
| Nadir, yaw-steered to Sun (default) | +Z → nadir | +X → Sun |
| Nadir, LVLH | +Z → nadir | +X → velocity |
| Sun-pointing | −Z → Sun | +Y → −orbit normal |
| Inertial | identity quaternion | — |

LVLH matches the sensor nadir frame (+X along-track, +Y = −orbit normal, +Z nadir). Sensor pointing is still defined independently of the bus attitude: sensors behave as if gimballed.

## Power and thermal (`src/core/spacecraft/bus.ts`)

- **Shadow:** conical umbra/penumbra (Montenbruck & Gill, *Satellite Orbits*, §3.4.2), via `eclipse.ts`.
- **Flux:** 1361 W/m² scaled by the almanac Earth–Sun distance. Earth IR is 237 W/m² and albedo is 0.30, both through the plate view factor `(Re/r)²·max(0, n·nadir)`. That factor is exact only while the whole Earth disk sits above the plate's horizon. Albedo also scales with the cosine of the solar zenith angle at the sub-satellite point. Around the Moon the albedo is 0.12, and the infrared follows the Sun's height below the satellite: the day side re-emits the sunlight it absorbs, about 1200 W/m² under an overhead Sun, and the night side gives 6 W/m².
- **Arrays:** output is `flux·area·efficiency·cos(incidence)`. A `singleAxis` wing rotates about `axisBody` to minimise incidence. A `fixed` wing keeps `normalBody`.
- **Battery:** surplus charges at `chargeEfficiency`, and deficits drain through `dischargeEfficiency`. A full battery sheds surplus at the array. An empty battery reports the load it could not serve.
- **Thermal:**
  - The bus is one isothermal node. Its dissipation is the served load plus battery losses, and radiators are its only environmental exchange.
  - Each array is its own node: it absorbs on the cell side, radiates from both sides, and removes the electrical power it delivers.
- **Integration:** fixed 30 s steps on a grid anchored at the mission epoch, using Heun's method, with checkpoints. A state therefore does not depend on how the clock reached it. Times before the epoch have no bus state.

Not modelled: attitude dynamics and actuator limits, array/bus self-shadowing, conduction between nodes, heaters, battery temperature or voltage, and degradation.
