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

## Q-law guidance: `maneuvers-qlaw.ts`, `qlaw-averages.ts`

`solveQLaw(initial, { target, startUnixS, maxDurationS, thrustN, ispS, initialMassKg, … })` steers a full-thrust electric spiral toward target mean a, e, i, and optionally Ω and ω. It uses Petropoulos' Q-law Lyapunov function:

Q = (1 + W_p P) Σ W_k S_k ((oe_k − oe_T,k) / d_k)²

- S_a = √(1 + ((a − a_T)/3a_T)⁴).
- P = exp(k(1 − r_p/r_p,min)), with W_p = 1 and k = 100. r_p,min defaults to the body radius plus 200 km.
- Each d_k is the largest orbit-averaged rate available for that element.

The guidance does not use an instantaneous optimal thrust direction. Once per arc it chooses one of the fixed steering laws, and their orbit-averaged rates come from the closed forms of the `j2_lowthrust_analytical` reference (`averages.py`, `solver.py`). That reference contains no Q-law: the Lyapunov function and the law selection are added here. The law set is the table above plus **D**, `f_n = s f sgn(sin u)`, which is the averaged-optimal law for Ω. Each candidate law and sign is scored by dQ/dt from its averaged rates, and the arc flies the one that lowers Q fastest.

- **Effectivity.** The revolution is split into 12 sectors in eccentric anomaly. The chosen law thrusts only in the sectors where it lowers Q, and only where that sector's effectivity is at least `effectivity` (default 0.2) times the best sector's. Elsewhere it coasts. Raising the cutoff saves propellant and takes longer.
- **Eclipses** (on by default). A cylindrical shadow gives the sunlit windows of each revolution. The thruster is off in shadow, and the windowed averages are taken with 16-point Gauss–Legendre quadrature in E. Over a full revolution the quadrature reproduces the closed forms to round-off.
- **Arcs** last at most one revolution, and less when an element would overshoot its target. Each arc is integrated with the midpoint rule plus secular J2.
- **Convergence.** The solve ends when every weighted element is within tolerance: by default 1 km, 1e-3, 1e-3 rad, 1e-3 rad and 1e-2 rad. It also ends at `maxDurationS` (`timeLimit`) or at dry mass (`propellant`).
- **Cost.** One fixed law per arc costs more than a blended-direction Q-law. GTO→GEO takes about 3.5 km/s, against roughly 2.3 km/s for an optimal transfer.
- **Check.** `flyQLawSchedule(result)` re-flies the arc schedule on the instantaneous Gauss equations with RK4, in the same way as `verify.py`. On a LEO raise it agrees with the averaged solution to a few km in a.

## Low-thrust lunar arrival: `qlaw-lunar.ts`

`solveLunarArrival(initial, { lunarTarget, … })` flies from an Earth orbit to a Moon-centred orbit in four modes:

1. **Spiral.** The averaged Q-law above runs with a retargeted goal from `lunarPhasingTarget`. The goal is the Moon's orbital plane, a perigee at `phasingPerigeeFraction` (default 0.7) of the apoapsis, and a period that brings the apoapsis to the Moon's position. The spiral hands off when the phasing has converged, when the apoapsis passes 1.05 × the Moon's distance, or when the spacecraft comes within 1.5 Moon SOI.
2. **Encounter.** The numerical phase begins: Cartesian RK4 with Earth, Moon and Sun point masses. A single-shooting search picks the duration of an along-track burn that gives a closest approach of about 10,000 km.
3. **Capture.** Inside the SOI (≈66,000 km) the thruster fires against the Moon-relative velocity. It switches to transverse thrust when the osculating periapsis gets too low.
4. **Lunar orbit.** Once the orbit is bound and below 1.2 SOI, a Q-law in the Moon-centred frame brings it to `lunarTarget`. The lunar Q-law uses osculating elements and ECI axes, and its default tolerances are 20 km, 0.01, 0.01 rad, 0.01 rad and 0.02 rad.

In every mode the thruster stays off in Earth or Moon shadow.

Limits:
- The method needs an acceleration of at least about 5e-4 m/s² (1 N on 1000 kg works; 0.2 N does not, and fails with `escaped` or `timeLimit`).
- GTO → 4000 km polar lunar orbit at 1 N, 1000 kg and Isp 1800 s takes about 150 days and 6.5 km/s.
- The jump from mean elements to an osculating state at the hand-off moves the position by tens of km.

## Propulsion, maneuver plans and depletion: `propulsion.ts`

A satellite can carry `propulsion` (dry mass, one shared propellant tank, a chemical Isp, and an electric thruster's thrust, Isp and power at full thrust) and a list of `maneuvers`. Each maneuver is stored as a goal: `deltaV`, `coplanarTransfer`, `planeChange`, `lambert`, `lowThrust`, `qLaw` or `lunarTransfer`. `ManeuverTimeline` resolves the goals in time order, each against the orbit the previous one left. It skips, with a reason, any goal that overlaps the previous maneuver, has no feasible solution, or needs more propellant than is left.

- **Trajectory:** `propagateSatellite` follows the timeline for two-body and J2 satellites. Impulsive transfer arcs are two-body. Low-thrust arcs are flown numerically and sampled every 60 s. Q-law spirals follow the averaged element history. The numerical part of a lunar transfer is Hermite-interpolated, and the final lunar orbit is a two-body orbit about the Moon. Maneuvers listed after a `lunarTransfer` are skipped. Maneuvers are not supported on TLE or numerical-propagator satellites.
- **Propellant:** the rocket equation for each chemical burn. For electric arcs, mass decays exponentially at constant acceleration, so the throttle is m(t)·f / F.
- **Battery:** electric-thruster power (throttle × rated power) is an extra load on the bus. It drains the battery but is not dissipated as heat in the bus node.
- **Opening and editing:** `qLaw` and `lunarTransfer` flights take a tenth of a second or more to plan, so `app/flight-plans.ts` plans them in workers first and the timeline cache takes them over. The flights of the study's other cases follow in the background. An edit that changes such a flight waits for a worker too (`app/satellite-edits.ts`): edits of a satellite then apply in the order they were made, and a newer one of the same fields replaces one still waiting.

UI: under **Props**, select a satellite to edit **Propulsion**, plan **Maneuvers**, and watch **Propellant & Power Status**. That panel shows a propellant bar and a chart of propellant and battery SoC. Electric thrust is shaded and chemical burns are dashed. The panel warns when the battery cannot carry the thruster load.

## Reachability: `reachability.ts`

The overlay is drawn from the **current** propellant and the current orbit, recomputed as both change. It is two-body and time-free: a point counts as reachable if some trajectory within the budget passes through it.

- **Chemical, single impulse** (Xue, Li & Baoyin, *JGCD* 33(3), 2010; Vinh, Gilbert & Howe, *Acta Astronautica* 35(1), 1995). The impulse can be applied anywhere on the orbit. For each impulse point and target direction, the post-burn velocity must lie in the transfer plane and within the Δv ball. The radius reached follows from the trajectory equation. Its extremes lie on the boundary of the admissible velocity disk. The overlay shows the inner and outer envelopes of the union over all impulse points.
- **Electric, low thrust** (Edelbaum, *ARS Journal* 31(8), 1961; Kéchichian, *JGCD* 20(5), 1997). `ΔV = √(v0² − 2 v0 v1 cos(π Δi / 2) + v1²)`. The overlay shows the band of circular radii and planes (within Δi) that the electric Δv can reach. The current orbit is treated as circular at its semi-major axis.

Not modelled in reachability: J2, drag, arrival timing, multi-impulse or optimal low-thrust sets, and surfaces below the Earth's surface (clipped).
