# Maneuvers

Two headless modules in `src/core/`, both exported from the core index. Elements are SI/radians. "J2" means the repo's secular mean-element model (`propagateJ2`).

## Impulsive: `maneuvers-impulsive.ts`

| Function | What it does |
| --- | --- |
| `applyImpulse(elements, t, dvRtn, {propagator})` | Adds an RTN delta-V at `t` and returns the post-burn elements (epoch `t`). |
| `coplanarApsisTransfer(from, to)` | Two-impulse transfer between any coplanar ellipses (any a, e, omega). The burn points are 180° apart and are the apsides of the transfer ellipse. Four closed-form candidates are compared and the cheapest is returned. For circles this is Hohmann. Changes shape only; does not phase. |
| `planeChangeManeuver(from, i, raan)` | One impulse at the line where the two planes cross, at the higher of the two crossing points. Gives `|dV| = 2 v_t sin(θ/2)` and keeps a and e. |
| `solveLambert(r1, r2, tof)` | Zero-revolution universal-variable Lambert solver using bracketed bisection. |
| `lambertTransfer(chaser, target, tDep, tArr)` | Two-impulse rendezvous that matches all six elements at `tArr`. |
| `searchLambertTransfer(...)` | Grid search over departure time and time of flight to find the lowest total delta-V. |

RTN frame: R = r̂, N = ĥ, T = N × R. A departure burn uses the orbit before the burn; an arrival burn uses the orbit after it. Transfer arcs are two-body. With the J2 propagator, the end states include J2 drift but the coast between burns does not.

## Low thrust: `maneuvers-lowthrust.ts`

`solveLowThrustTransfer(chaser, target, { arrivalUnixS, maxAccelerationMps2 })` is a closed-form, constant-acceleration rendezvous between elliptical orbits under J2 that matches all six mean elements at the arrival time. It is a port of the `j2_lowthrust_analytical` reference (`closed_form.py`) and reproduces that reference's Δv, branch and revolution counts to about 1e-12.

Sequence: wait to periapsis → B (e) → C (i) → A (a) → coast to the drift orbit, with law E rotating the apse line partway through the coast → C (i) → A (a), finishing at the arrival time. Each thrust arc lasts a whole number of revolutions at a throttled acceleration no greater than the maximum. The drift orbit `(dn, di, dω)` is found by solving a 3×3 linear phasing model with Cramer's rule. One correction step then uses the residual of the exact closed-form segment chain. Nothing iterates to convergence. The solver searches the mean-anomaly branches `branchRange` (default −60…60) and returns the feasible one with the lowest Δv, or `null` if none is feasible.

| Law | Steering (RTN) | Changes |
| --- | --- | --- |
| A | `f_t = s f` | a (with e·a^¾ held constant) |
| B | `f_r = s f sin ν, f_t = s f cos ν` | e |
| C | `f_n = s f sgn(cos u)` | i |
| E | `f_r = s f cos ν, f_t = −s f sin ν` | ω |

`propagateLowThrustTransfer(transfer, times, stepS)` flies the schedule numerically. It integrates the instantaneous Gauss equations (not the averaged ones) plus the secular J2 rates with fixed-step RK4, which independently checks the closed form. On the reference LEO case the final miss is about 40 m.

Domain: elliptical (e > 0), non-equatorial orbits. The model has no drag, no third-body effects and no eclipses. Accuracy is first order in the thrust-induced short-period terms.

## Propulsion, maneuver plans and depletion: `propulsion.ts`

A satellite can carry `propulsion` (dry mass, one shared propellant tank, a chemical Isp, and an electric thruster's thrust, Isp and power at full thrust) and a list of `maneuvers`. Each maneuver is stored as a goal: `deltaV`, `coplanarTransfer`, `planeChange`, `lambert` or `lowThrust`. `ManeuverTimeline` resolves the goals in time order, each against the orbit the previous one left. It skips, with a reason, any goal that overlaps the previous maneuver, has no feasible solution, or needs more propellant than is left.

- **Trajectory:** `propagateSatellite` follows the timeline for two-body and J2 satellites. Impulsive transfer arcs are two-body. Low-thrust arcs are flown numerically and sampled every 60 s. Maneuvers are not supported on TLE or numerical-propagator satellites.
- **Propellant:** the rocket equation for each chemical burn. For electric arcs, mass decays exponentially at constant acceleration, so the throttle is m(t)·f / F.
- **Battery:** electric-thruster power (throttle × rated power) is an extra load on the bus. It drains the battery but is not dissipated as heat in the bus node.

UI: under **Props**, select a satellite to edit **Propulsion**, plan **Maneuvers**, and watch **Propellant & Power Status**. That panel shows a propellant bar and a chart of propellant and battery SoC. Electric thrust is shaded and chemical burns are dashed. The panel warns when the battery cannot carry the thruster load.

## Reachability: `reachability.ts`

The overlay is drawn from the **current** propellant and the current orbit, recomputed as both change. It is two-body and time-free: a point counts as reachable if some trajectory within the budget passes through it.

- **Chemical, single impulse** (Xue, Li & Baoyin, *JGCD* 33(3), 2010; Vinh, Gilbert & Howe, *Acta Astronautica* 35(1), 1995). The impulse can be applied anywhere on the orbit. For each impulse point and target direction, the post-burn velocity must lie in the transfer plane and within the Δv ball. The radius reached follows from the trajectory equation. Its extremes lie on the boundary of the admissible velocity disk. The overlay shows the inner and outer envelopes of the union over all impulse points.
- **Electric, low thrust** (Edelbaum, *ARS Journal* 31(8), 1961; Kéchichian, *JGCD* 20(5), 1997). `ΔV = √(v0² − 2 v0 v1 cos(π Δi / 2) + v1²)`. The overlay shows the band of circular radii and planes (within Δi) that the electric Δv can reach. The current orbit is treated as circular at its semi-major axis.

Not modelled in reachability: J2, drag, arrival timing, multi-impulse or optimal low-thrust sets, and surfaces below the Earth's surface (clipped).
