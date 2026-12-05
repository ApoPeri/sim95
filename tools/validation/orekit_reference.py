#!/usr/bin/env python3
"""Reference results from Orekit for sim95's cross-validation (tools/validation/validate.ts).

    python orekit_reference.py <dir> --orekit-data <orekit-data dir> --egm96 <EGM96.gfc>

Reads <dir>/cases.json (written by `node tools/validation/validate.ts cases <dir>`) and writes
<dir>/reference.json. Orekit (https://www.orekit.org) is the independent reference: none of its
code is used in sim95. Every model here is Orekit's own:

- frames: IERS 1996 conventions (IAU-76/FK5) with IERS EOP from orekit-data, GCRF, EME2000, TEME;
- Sun and Moon: JPL DE440 (orekit-data);
- Moon orientation: Orekit's IAU pole and prime meridian model;
- Earth gravity: Holmes-Featherstone with EGM96 read from ICGEM's EGM96.gfc;
- drag: Orekit's Harris-Priester; SRP: Orekit's cannonball with conical Earth and Moon shadows;
- integration: Dormand-Prince 8(5,3), 0.1 mm position tolerance, Cartesian.

Unix seconds in cases.json are UTC calendar seconds without leap seconds, as in sim95.
"""
import argparse
import datetime
import json
import math
import os
import sys


def start_orekit(data_dir: str):
    if "JAVA_HOME" not in os.environ:
        try:
            import jdk4py  # bundled Java runtime, if installed
            os.environ["JAVA_HOME"] = str(jdk4py.JAVA_HOME)
        except ImportError:
            pass
    import orekit_jpype
    orekit_jpype.initVM()
    from orekit_jpype.pyhelpers import setup_orekit_data
    setup_orekit_data(data_dir)


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("dir")
    parser.add_argument("--orekit-data", required=True)
    parser.add_argument("--egm96", required=True, help="ICGEM EGM96.gfc")
    args = parser.parse_args()
    start_orekit(args.orekit_data)

    from java.io import File
    from org.hipparchus.geometry.euclidean.threed import Vector3D
    from org.hipparchus.ode.nonstiff import DormandPrince853Integrator
    from org.orekit.bodies import CelestialBodyFactory, GeodeticPoint, OneAxisEllipsoid
    from org.orekit.data import DataContext, DirectoryCrawler
    from org.orekit.forces.drag import DragForce, IsotropicDrag
    from org.orekit.forces.gravity import HolmesFeatherstoneAttractionModel, ThirdBodyAttraction
    from org.orekit.forces.gravity.potential import GravityFieldFactory, ICGEMFormatReader, TideSystem
    from org.orekit.forces.radiation import IsotropicRadiationSingleCoefficient, SolarRadiationPressure
    from org.orekit.frames import FramesFactory, TopocentricFrame
    from org.orekit.models.earth.atmosphere import HarrisPriester
    from org.orekit.orbits import CartesianOrbit, KeplerianOrbit, OrbitType, PositionAngleType
    from org.orekit.propagation import SpacecraftState, ToleranceProvider
    from org.orekit.propagation.analytical import KeplerianPropagator
    from org.orekit.propagation.numerical import NumericalPropagator
    from org.orekit.time import AbsoluteDate, TimeScalesFactory
    from org.orekit.utils import Constants, IERSConventions, PVCoordinates, TimeStampedPVCoordinates

    with open(os.path.join(args.dir, "cases.json")) as handle:
        cases = json.load(handle)

    utc = TimeScalesFactory.getUTC()
    gcrf = FramesFactory.getGCRF()
    eme2000 = FramesFactory.getEME2000()
    teme = FramesFactory.getTEME()
    # simpleEOP = True: EOP interpolated without tidal corrections, as sim95 does.
    itrf = FramesFactory.getITRF(IERSConventions.IERS_1996, True)
    wgs84 = OneAxisEllipsoid(Constants.WGS84_EARTH_EQUATORIAL_RADIUS, Constants.WGS84_EARTH_FLATTENING, itrf)
    sun = CelestialBodyFactory.getSun()
    moon = CelestialBodyFactory.getMoon()
    earth = CelestialBodyFactory.getEarth()

    GravityFieldFactory.clearPotentialCoefficientsReaders()
    egm_dir = os.path.dirname(os.path.abspath(args.egm96))
    DataContext.getDefault().getDataProvidersManager().addProvider(DirectoryCrawler(File(egm_dir)))
    GravityFieldFactory.addPotentialCoefficientsReader(ICGEMFormatReader(os.path.basename(args.egm96), False))

    def date_of(unix_s: float):
        whole = math.floor(unix_s)
        moment = datetime.datetime(1970, 1, 1, tzinfo=datetime.timezone.utc) + datetime.timedelta(seconds=whole)
        return AbsoluteDate(moment.year, moment.month, moment.day, moment.hour, moment.minute, float(moment.second) + (unix_s - whole), utc)

    def vec(values) -> "Vector3D":
        return Vector3D(float(values[0]), float(values[1]), float(values[2]))

    def arr(vector) -> list:
        return [vector.getX(), vector.getY(), vector.getZ()]

    def matrix(transform) -> list:
        """Columns are the images of the source frame's axes: target = M · source."""
        cols = [arr(transform.transformVector(axis)) for axis in (Vector3D.PLUS_I, Vector3D.PLUS_J, Vector3D.PLUS_K)]
        return [[cols[c][r] for c in range(3)] for r in range(3)]

    out: dict = {"orekitVersion": str(__import__("org.orekit.utils", fromlist=["Constants"]).Constants.class_.getPackage().getImplementationVersion())}

    # Earth orientation.
    frames = []
    for t in cases.get("frames", {}).get("epochsUnixS", []):
        date = date_of(t)
        frames.append({
            "t": t,
            "itrfToGcrf": matrix(itrf.getTransformTo(gcrf, date)),
            "itrfToEme2000": matrix(itrf.getTransformTo(eme2000, date)),
            "temeToGcrf": matrix(teme.getTransformTo(gcrf, date)),
            "earthRateItrf": arr(gcrf.getTransformTo(itrf, date).getRotationRate()),
        })
    out["frames"] = frames

    # Sun and Moon (DE440), geocentric GCRF, and the Moon's body-fixed axes.
    bodies = []
    moon_fixed = moon.getBodyOrientedFrame()
    for t in cases.get("bodies", {}).get("timesUnixS", []):
        date = date_of(t)
        bodies.append({
            "t": t,
            "sun": arr(sun.getPVCoordinates(date, gcrf).getPosition()),
            "moon": arr(moon.getPVCoordinates(date, gcrf).getPosition()),
            "moonVelocity": arr(moon.getPVCoordinates(date, gcrf).getVelocity()),
            "moonFixedToGcrf": matrix(moon_fixed.getTransformTo(gcrf, date)),
        })
    out["bodies"] = bodies

    # Two-body: Keplerian elements to Cartesian and Keplerian propagation.
    two_body = []
    for case in cases.get("twoBody", []):
        el = case["elements"]
        epoch = date_of(case["epochUnixS"])
        orbit = KeplerianOrbit(float(el["a"]), float(el["e"]), float(el["i"]), float(el["argp"]), float(el["raan"]), float(el["M"]),
                               PositionAngleType.MEAN, gcrf, epoch, float(case["mu"]))
        propagator = KeplerianPropagator(orbit)
        states = []
        for t in case["timesUnixS"]:
            pv = propagator.propagate(date_of(t)).getPVCoordinates(gcrf)
            states.append(arr(pv.getPosition()) + arr(pv.getVelocity()))
        two_body.append({"id": case["id"], "states": states})
    out["twoBody"] = two_body

    def earth_field(degree: int, order: int):
        return GravityFieldFactory.getNormalizedProvider(degree, order)

    def normalization(n: int, m: int) -> float:
        """N with C_normalized = C / N (Heiskanen & Moritz): sqrt((2 - delta_m0)(2n + 1)(n - m)!/(n + m)!)."""
        return math.sqrt((1 if m == 0 else 2) * (2 * n + 1) * math.factorial(n - m) / math.factorial(n + m))

    def custom_field(radius: float, mu: float, spec: dict):
        """Normalized field from a spec of unnormalized [n, m, Cnm, Snm] rows, normalized here."""
        coefficients = [[n, m, c / normalization(int(n), int(m)), s / normalization(int(n), int(m))] for n, m, c, s in spec["unnormalized"]]
        degree = max(int(row[0]) for row in coefficients)
        c = [[0.0] * (n + 1) for n in range(degree + 1)]
        s = [[0.0] * (n + 1) for n in range(degree + 1)]
        c[0][0] = 1.0
        for n, m, cnm, snm in coefficients:
            c[int(n)][int(m)] = float(cnm)
            s[int(n)][int(m)] = float(snm)
        import jpype
        jc = jpype.JArray(jpype.JDouble, 2)([jpype.JArray(jpype.JDouble)(row) for row in c])
        js = jpype.JArray(jpype.JDouble, 2)([jpype.JArray(jpype.JDouble)(row) for row in s])
        return GravityFieldFactory.getNormalizedProvider(float(radius), float(mu), TideSystem.UNKNOWN, jc, js)

    def propagator_for(initial_orbit, mass: float, position_tolerance: float = 1e-6):
        tolerances = ToleranceProvider.getDefaultToleranceProvider(position_tolerance).getTolerances(initial_orbit, OrbitType.CARTESIAN)
        integrator = DormandPrince853Integrator(1e-6, 300.0, tolerances[0], tolerances[1])
        integrator.setInitialStepSize(10.0)
        propagator = NumericalPropagator(integrator)
        propagator.setOrbitType(OrbitType.CARTESIAN)
        propagator.setInitialState(SpacecraftState(initial_orbit).withMass(float(mass)))
        return propagator

    # Numerical propagation, Earth-centred (geocentric GCRF) or Moon-centred (selenocentric,
    # integrated about the Moon with the Earth and the Sun as third bodies).
    numerical = []
    for case in cases.get("numerical", []):
        model = case["model"]
        epoch = date_of(case["epochUnixS"])
        lunar = case.get("centralBody") == "moon"
        if lunar:
            frame = moon.getInertiallyOrientedFrame()
            mu = float(case["moonGm"])
            # sim95's relative state (about its own Moon) placed about Orekit's Moon.
            rel = case["initialRelative"]
            moon_pv = moon.getPVCoordinates(epoch, gcrf)
            geo = PVCoordinates(moon_pv.getPosition().add(vec(rel[0:3])), moon_pv.getVelocity().add(vec(rel[3:6])))
            pv = gcrf.getTransformTo(frame, epoch).transformPVCoordinates(geo)
            orbit = CartesianOrbit(TimeStampedPVCoordinates(epoch, pv.getPosition(), pv.getVelocity()), frame, mu)
        else:
            frame = gcrf
            mu = float(case.get("centralGm", 3.986004415e14))
            initial = case["initial"]
            orbit = CartesianOrbit(TimeStampedPVCoordinates(epoch, vec(initial[0:3]), vec(initial[3:6])), frame, mu)
        propagator = propagator_for(orbit, model["massKg"])
        if lunar:
            if model.get("moonField"):
                field = custom_field(model["moonField"]["radiusM"], mu, model["moonField"])
                propagator.addForceModel(HolmesFeatherstoneAttractionModel(moon.getBodyOrientedFrame(), field))
            propagator.addForceModel(ThirdBodyAttraction(earth))
            if model["sunGravity"]:
                propagator.addForceModel(ThirdBodyAttraction(sun))
        else:
            if model.get("customField"):
                field = custom_field(model["customField"]["radiusM"], mu, model["customField"])
                propagator.addForceModel(HolmesFeatherstoneAttractionModel(itrf, field))
            elif model["gravityDegree"] >= 2:
                propagator.addForceModel(HolmesFeatherstoneAttractionModel(itrf, earth_field(model["gravityDegree"], model["gravityOrder"])))
            if model["sunGravity"]:
                propagator.addForceModel(ThirdBodyAttraction(sun))
            if model["moonGravity"]:
                propagator.addForceModel(ThirdBodyAttraction(moon))
            if model["drag"] and model["dragAreaM2"] > 0:
                atmosphere = HarrisPriester(sun, wgs84, float(case["harrisPriesterExponent"]))
                propagator.addForceModel(DragForce(atmosphere, IsotropicDrag(float(model["dragAreaM2"]), float(model["dragCoefficient"]))))
            if model["solarRadiationPressure"] and model["srpAreaM2"] > 0:
                srp = SolarRadiationPressure(149597870700.0, 4.56e-6, sun, OneAxisEllipsoid(Constants.WGS84_EARTH_EQUATORIAL_RADIUS, 0.0, itrf),
                                             IsotropicRadiationSingleCoefficient(float(model["srpAreaM2"]), float(model["reflectivityCoefficient"])))
                srp.addOccultingBody(moon, 1737400.0)
                propagator.addForceModel(srp)
        states = []
        for t in case["timesUnixS"]:
            state = propagator.propagate(date_of(t))
            pv = state.getPVCoordinates(gcrf)
            if lunar:
                moon_pv = moon.getPVCoordinates(state.getDate(), gcrf)
                pv = PVCoordinates(pv.getPosition().subtract(moon_pv.getPosition()), pv.getVelocity().subtract(moon_pv.getVelocity()))
            states.append(arr(pv.getPosition()) + arr(pv.getVelocity()))
        numerical.append({"id": case["id"], "states": states})
        print(f"  {case['id']}: {len(states)} states", file=sys.stderr)
    out["numerical"] = numerical

    # Station look angles.
    topocentric = []
    for case in cases.get("topocentric", []):
        station = case["station"]
        point = GeodeticPoint(float(station["latRad"]), float(station["lonRad"]), float(station["heightM"]))
        topo = TopocentricFrame(wgs84, point, "station")
        rows = []
        for sample in case["samples"]:
            date = date_of(sample["t"])
            position = vec(sample["r"])
            rows.append([topo.getAzimuth(position, gcrf, date), topo.getElevation(position, gcrf, date), topo.getRange(position, gcrf, date)])
        topocentric.append({"id": case["id"], "azElRange": rows})
    out["topocentric"] = topocentric

    # Sunlight fraction (conical Earth and Moon shadows) and Harris-Priester density.
    lighting_srp = SolarRadiationPressure(149597870700.0, 4.56e-6, sun, OneAxisEllipsoid(Constants.WGS84_EARTH_EQUATORIAL_RADIUS, 0.0, itrf),
                                          IsotropicRadiationSingleCoefficient(1.0, 1.0))
    lighting_srp.addOccultingBody(moon, 1737400.0)
    lighting = []
    for sample in cases.get("lighting", []):
        date = date_of(sample["t"])
        orbit = CartesianOrbit(TimeStampedPVCoordinates(date, vec(sample["r"]), vec(sample["v"])), gcrf, 3.986004415e14)
        lighting.append(lighting_srp.getLightingRatio(SpacecraftState(orbit)))
    out["lighting"] = lighting
    density = []
    for sample in cases.get("density", []):
        atmosphere = HarrisPriester(sun, wgs84, float(sample["n"]))
        density.append(atmosphere.getDensity(date_of(sample["t"]), vec(sample["r"]), gcrf))
    out["density"] = density

    # Each force alone at given states: central attraction, field (degree/order 20, without the
    # central term), Sun and Moon third-body, drag and SRP, in GCRF.
    accelerations = []
    field20 = HolmesFeatherstoneAttractionModel(itrf, earth_field(20, 20))
    for sample in cases.get("accelerations", []):
        date = date_of(sample["t"])
        orbit = CartesianOrbit(TimeStampedPVCoordinates(date, vec(sample["r"]), vec(sample["v"])), gcrf, 3.986004415e14)
        state = SpacecraftState(orbit).withMass(float(sample["massKg"]))
        drag = DragForce(HarrisPriester(sun, wgs84, float(sample["n"])), IsotropicDrag(float(sample["dragAreaM2"]), float(sample["dragCoefficient"])))
        srp = SolarRadiationPressure(149597870700.0, 4.56e-6, sun, OneAxisEllipsoid(Constants.WGS84_EARTH_EQUATORIAL_RADIUS, 0.0, itrf),
                                     IsotropicRadiationSingleCoefficient(float(sample["srpAreaM2"]), float(sample["reflectivityCoefficient"])))
        srp.addOccultingBody(moon, 1737400.0)
        row = {}
        for name, force in (("field", field20), ("sun", ThirdBodyAttraction(sun)), ("moon", ThirdBodyAttraction(moon)), ("drag", drag), ("srp", srp)):
            row[name] = arr(force.acceleration(state, force.getParameters(date)))
        accelerations.append(row)
    out["accelerations"] = accelerations

    with open(os.path.join(args.dir, "reference.json"), "w") as handle:
        json.dump(out, handle)
    print(f"wrote {os.path.join(args.dir, 'reference.json')}", file=sys.stderr)


if __name__ == "__main__":
    main()
