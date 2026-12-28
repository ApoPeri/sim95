import { DEG_TO_RAD, WGS84_SEMI_MAJOR_AXIS_M } from "../../core/constants.ts";
import { predictContacts } from "../../core/access/contacts.ts";
import { framedGround, meanStretch, type OpticalImage, type OpticalPicture, opticalStretch, type OpticalStretch, opticalToRgba, opticalViewFromMission } from "../../core/imaging/optical.ts";
import { type CameraDesign, cameraOf, cameraQuality, ifovOf, USUAL_CAMERAS } from "../../core/imaging/payload.ts";
import { BAND_CENTRE_UM, cameraLine, metres, pictureLimit } from "../imaging/camera-words.ts";
import { HEAT_EVENT_KINDS, HEAT_EVENTS, heatEventPowerW } from "../../core/imaging/heat-events.ts";
import { DEFAULT_THERMAL_SENSORS, type HeatDetection, type ThermalBand, thermalColour, type ThermalImage, type ThermalPalette, type ThermalRange, thermalRange, thermalToRgba } from "../../core/imaging/thermal.ts";
import { sarToRgba, SAR_BANDS, type SarImage } from "../../core/imaging/sar.ts";
import { meshToObj, parseObj, vehicleShapeMesh, type SignedAxis, type TriangleMesh } from "../../core/imaging/mesh.ts";
import { findNeiOpportunity, neiModelMesh, neiSceneFromMission, neiToRgba, type NeiImage, type NeiModel } from "../../core/imaging/nei.ts";
import type { GeodeticPosition, GroundAsset, Mission, SatelliteAsset, SensorPayload, Vector3 } from "../../core/types.ts";
import { MAX_SCENE_CELLS } from "../../core/imaging/scene.ts";
import { ImagingClient } from "../imaging/imaging-client.ts";
import type { ShownOptical } from "../imaging/imaging-protocol.ts";
import { spaceLook } from "../../core/imaging/space-view.ts";
import { ecefToLocal, localFrame } from "../../core/imaging/geometry.ts";
import { geodeticToEcef } from "../../core/frames/geodesy.ts";
import { type LiveView, LiveViews } from "../imaging/live-views.ts";
import { LIGHTS, PLACES, WEATHERS } from "../imaging/presets.ts";
import { isCredit, PHOTO_NOTE, TERRAIN_CREDIT, tileCount } from "../imaging/map-source.ts";
import { GPU_LEAST_SUN_RAD, GPU_MOST_PX, type GpuViewState, newGpuViewState } from "../imaging/gpu-live.ts";
import { outlined, type Sight, sightOf } from "../imaging/sight.ts";
import { widerSight } from "../../core/imaging/sensor-view.ts";
import { type Aim, ANY_PLACE, NIGHT_GAIN, BORESIGHT, cameraAt, enlargedNote, framedCells, framedAcross, frameOf, type Ground, type Mode, type NeiShot, NotInView, type OpticalShot, ownView, type Place, placeOf, type SarShot, sceneOf, radarView, type SceneRequest, sceneSizeM, type Shot, thermalAt, thermalCellM, type ThermalShot, viewOf, spaceOf, WIDEST_BUILT_M, WIDEST_PHOTO_M } from "../imaging/shot.ts";
import { fillUsual, initSections } from "./imaging-sections.ts";
import { DETAIL_LEVEL_EVENT, isSimple } from "../detail-level.ts";
import type { ClassicContext } from "../classic-context.ts";
import { download, element, errorText, format, input, options, readNumber, select, text, utc } from "../dom.ts";

/** Longest clip, and the most map tiles one may need. */
const MOST_SAR_ELEVATION_RAD = 72 * DEG_TO_RAD, MOST_CANDIDATES = 24, MAX_FRAMES = 160, SPACE_PX = 768, MAX_CLIP_TILES = 300;
/** Frames either side whose display stretch a moving view shares. */
const STRETCH_REACH = 4;

interface Clip { readonly frames: (ImageData | undefined)[]; readonly times: readonly number[]; readonly fps: number }

const PAIR_COLOURS = ["#c00000", "#0040c0", "#008000", "#a000a0", "#c06000", "#007080", "#606000", "#404040"];
const deg = (radians: number, digits = 1) => format(radians / DEG_TO_RAD, digits);
const KELVIN = 273.15, celsius = (kelvin: number, digits = 1) => format(kelvin - KELVIN, digits);
/** A thermal camera sees more coarsely than a colour one, so its pictures start wider, m; and a named place is shown this many times wider. */
const IR_WIDTH_M = 3000, IR_WIDER = 2.5;
/** The tab for each kind of instrument. */
const MODE_OF = { visible: "optical", sar: "sar", lwir: "ir", mwir: "ir" } as const satisfies Record<SensorPayload["type"], Mode>;
/** 25 kW, 9.7 MW, 3.5 GW. */
const power = (watts: number): string => { const step = Math.max(0, Math.min(3, Math.floor(Math.log10(watts) / 3))); return `${Number((watts / 1000 ** step).toPrecision(2))} ${["W", "kW", "MW", "GW"][step]}`; };
const km = (metres: number) => format(metres / 1000, 0);

/** Analysis → Synthetic Imagery: optical, infrared and (multistatic) SAR images of a ground target, and NEI images of one satellite by another, at the clock time. */
export function initClassicImaging(context: ClassicContext, openModal: (id: string) => void): void {
  if (context.signal.aborted) return;
  const eventOptions = { signal: context.signal };
  let mode: Mode = "optical";
  let lastSar: SarImage | null = null;
  let lastOptical: ShownOptical | null = null;
  /** Where the camera stood for that image, and for the picture on show, if it is the camera's own view and not a map. */
  let opticalLook: Vector3 | null = null, lastLook: Vector3 | null = null;
  let lastNei: NeiImage | null = null;
  /** The infrared picture on show: what is under the pointer is read from it. */
  let lastThermal: { readonly image: ThermalImage; readonly look: Vector3 | null } | null = null;
  let thermalShown = false;
  let neiTargetSeen = "";
  let objFile: { name: string; obj: string; mtl?: string } | null = null;
  let objCache: { key: string; mesh: TriangleMesh } | null = null;
  let rendering = false;
  // Changes made while an image renders ask for one more, with the settings as they are then.
  let again = false;
  const client = new ImagingClient();
  context.signal.addEventListener("abort", () => client.stop(), { once: true });
  let pendingTimer: ReturnType<typeof setTimeout> | null = null;

  // The status in full, and in short for when the options are folded away.
  let report = { full: "", plain: "" };
  const fewer = (): boolean => element("imaging-modal").classList.contains("fewer-options");
  let clip: Clip | null = null;
  let clipping: AbortController | null = null;
  /** The sources' credits wait behind their own button. */
  const showReport = (): void => {
    const lines = (fewer() ? report.plain : report.full).split("\n"), credits = lines.filter(isCredit);
    text("img-status", lines.filter(line => !isCredit(line)).join("\n"));
    text("img-credits-text", credits.join("\n"));
    element("img-credits").hidden = credits.length === 0;
    showSections();
  };
  const status = (full: string, plain = full): void => { report = { full, plain }; showReport(); };
  // Before the fields are read: the events by name and power.
  select("img-ir-event").append(...HEAT_EVENT_KINDS.map(kind => new Option(`${HEAT_EVENTS[kind].name}, ${power(heatEventPowerW({ kind }))}`, kind)));
  const showSections = initSections(element("img-setup"), context.signal);
  const setFewer = (on: boolean): void => {
    element("imaging-modal").classList.toggle("fewer-options", on);
    element("btn-img-more").setAttribute("aria-expanded", String(!on));
    text("btn-img-more", on ? "More options >>" : "Fewer options <<");
    if (report.full) showReport();
  };
  const mission = () => context.getMission();
  const earthStations = () => mission().stations.filter(station => station.body !== "moon");
  const earthSatellites = () => mission().satellites.filter(satellite => satellite.centralBody !== "moon");

  // First choice: what is already picked; then an asset whose role or name says what it is; then the selection.
  const preferred = <T extends { id: string; name: string; role?: string }>(items: readonly T[], current: string, pattern: RegExp, exclude?: RegExp): string | null => {
    if (items.some(item => item.id === current)) return current;
    const match = items.find(item => pattern.test(`${item.role ?? ""} ${item.name}`) && !(exclude?.test(`${item.role ?? ""} ${item.name}`)));
    return match?.id ?? null;
  };
  const populate = (): void => {
    const satellites = earthSatellites();
    options("img-opt-sat", satellites, preferred(satellites, select("img-opt-sat").value, /optical|imager|camera/i) ?? context.getSelection().satelliteId);
    options("img-sar-tx", satellites, preferred(satellites, select("img-sar-tx").value, /sar|radar/i, /receiver|passive|\brx\b/i) ?? context.getSelection().satelliteId);
    populateTargets();
    populateReceivers();
    populateNei();
  };

  const imagingSatelliteId = (): string => select(mode === "sar" ? "img-sar-tx" : "img-opt-sat").value;
  /** Whether the imaging satellite can see a place now. */
  const inView = (stationId: string): boolean => {
    const seen = { ...aim(), satelliteId: imagingSatelliteId(), targetId: stationId };
    try { viewOf(mission(), seen, placeOf(mission(), seen, context.getTimeUnixS()), context.getTimeUnixS()); return true; } catch { return false; }
  };
  const populateTargets = (): void => {
    const stations = earthStations(), satellite = earthSatellites().find(item => item.id === imagingSatelliteId());
    const views = satellite ? (satellite.sensors.length > 0 ? satellite.sensors.map(sensor => ({ id: `${BORESIGHT}${sensor.id}`, name: satellite.sensors.length > 1 ? `Boresight: ${sensor.name}` : "Sensor boresight" })) : [{ id: BORESIGHT, name: mode === "sar" ? "To the side" : "Nadir" }]) : [];
    const rows = [...stations, ...views, { id: ANY_PLACE, name: "Latitude, longitude..." }], was = select("img-target").value;
    // A sensor of the satellite before becomes one of this satellite's.
    const kept = was.startsWith(BORESIGHT) && !rows.some(row => row.id === was) ? views[0]?.id ?? "" : was;
    // At first: what the satellite's sensor sees. Without one: the scenario's target or the selected station if in view now.
    const first = satellite?.sensors.length ? undefined : [preferred(stations, "", /target/i), context.getSelection().stationId].find(id => id && satellite && stations.some(station => station.id === id) && inView(id));
    options("img-target", rows, rows.some(row => row.id === kept) ? kept : first ?? views[0]?.id ?? rows[0]!.id);
    showPlaceRow();
  };

  const sensorsOf = (satelliteId: string): SatelliteAsset["sensors"] => earthSatellites().find(item => item.id === satelliteId)?.sensors ?? [];
  /** The tabs that a satellite's sensors are for; none if they do not say. */
  const kindsOf = (satelliteId: string): Mode[] => sensorsOf(satelliteId).flatMap(({ payload }) => payload ? [MODE_OF[payload.type]] : []);
  /** The sensor picked as the target, to look through. */
  const sensorChosen = () => { const id = select("img-target").value; return id.startsWith(BORESIGHT) ? sensorsOf(imagingSatelliteId()).find(sensor => `${BORESIGHT}${sensor.id}` === id) : undefined; };
  /** Fills the camera's fields of a tab, "opt" or "ir". */
  const fillCamera = (tab: "opt" | "ir", { apertureDiameterM, focalLengthM, pixelPitchM }: CameraDesign): void => {
    for (const [id, value] of [["aperture", apertureDiameterM], ["focal", focalLengthM], ["pitch", pixelPitchM * 1e6]] as const) fillUsual(input(`img-${tab}-${id}`), value);
  };
  const cameraSet = (tab: "opt" | "ir"): CameraDesign => ({ apertureDiameterM: readNumber(`img-${tab}-aperture`), focalLengthM: readNumber(`img-${tab}-focal`), pixelPitchM: readNumber(`img-${tab}-pitch`) * 1e-6 });
  const fillThermal = (camera: CameraDesign, { netdK, saturationK }: Pick<typeof DEFAULT_THERMAL_SENSORS[ThermalBand], "netdK" | "saturationK">): void => {
    fillCamera("ir", camera);
    for (const [id, value] of [["img-ir-netd", netdK * 1000], ["img-ir-saturation", saturationK - KELVIN]] as const) fillUsual(input(id), value);
  };
  /** Under the camera's fields, what they come to. */
  const showDerived = (): void => {
    for (const [tab, um] of [["opt", BAND_CENTRE_UM.visible], ["ir", BAND_CENTRE_UM[select("img-ir-band").value as ThermalBand]]] as const) {
      const camera = cameraSet(tab);
      text(`img-${tab}-derived`, Object.values(camera).every(value => value > 0) ? cameraLine(camera, um) : "");
    }
  };
  /** Sets the camera's fields to those of the sensor that is to take the picture, where it says what it is. */
  const fitPayload = (): void => {
    const payload = (sensorChosen() ?? sensorsOf(imagingSatelliteId()).find(sensor => sensor.payload && MODE_OF[sensor.payload.type] === mode))?.payload;
    if (!payload || MODE_OF[payload.type] !== mode) return;
    const { type, netdK } = payload;
    if (type === "lwir" || type === "mwir") {
      const usual = DEFAULT_THERMAL_SENSORS[type];
      select("img-ir-band").value = type;
      fillThermal(cameraOf({ ...payload, type }), { ...usual, netdK: netdK ?? usual.netdK });
    } else if (type === "visible") fillCamera("opt", cameraOf({ ...payload, type }));
    showDerived();
  };
  /** Looks through a sensor of this tab's kind, if the one looked through is of another. */
  const pickSensor = (): void => {
    const chosen = sensorChosen(), suits = sensorsOf(imagingSatelliteId()).find(sensor => sensor.payload && MODE_OF[sensor.payload.type] === mode);
    if (chosen?.payload && MODE_OF[chosen.payload.type] !== mode && suits) { select("img-target").value = `${BORESIGHT}${suits.id}`; showPlaceRow(); }
    fitPayload();
  };
  /** Goes to the tab of the sensor just picked, or of a satellite with sensors of other kinds only. */
  const followPayload = (): void => {
    const satelliteId = imagingSatelliteId(), type = sensorChosen()?.payload?.type, kinds = kindsOf(satelliteId), next = type ? MODE_OF[type] : kinds.length > 0 && !kinds.includes(mode) ? kinds[0]! : mode;
    if (next !== mode && mode !== "nei") {
      const target = select("img-target").value;
      if (next === "sar") select("img-sar-tx").value = satelliteId; else select("img-opt-sat").value = satelliteId;
      setMode(next);
      if ([...select("img-target").options].some(option => option.value === target)) select("img-target").value = target;
      populateReceivers();
      showPlaceRow();
    }
    fitPayload();
  };

  /** Only a camera aimed by a sensor of the satellite's has a field of view to match. */
  const matchable = (): boolean => (mode === "optical" || mode === "ir") && select("img-target").value.length > BORESIGHT.length && select("img-target").value.startsWith(BORESIGHT);
  /** The sensor sets the width while the picture matches it. */
  const showFov = (): void => {
    const box = input("img-sensor-fov");
    box.disabled = !matchable();
    box.parentElement!.hidden = box.disabled;
    input("img-size").disabled = matchable() && box.checked;
  };

  const markPlaces = (): void => {
    const now = select("img-target").value === ANY_PLACE ? input("img-place").value.trim() : "";
    for (const button of element("img-places").querySelectorAll("button")) button.setAttribute("aria-pressed", String(button.dataset.place === now));
  };

  const showPlaceRow = (): void => {
    showFov();
    const boresight = select("img-target").value.startsWith(BORESIGHT);
    element<HTMLButtonElement>("btn-img-pass").disabled = mode !== "nei" && boresight;
    markPlaces();
    element("img-place-row").style.display = select("img-target").value === ANY_PLACE ? "block" : "none";
  };

  const nameIn = (id: string): string => select(id).selectedOptions[0]?.textContent ?? "";
  const satelliteField = (): string => mode === "optical" || mode === "ir" ? "img-opt-sat" : mode === "sar" ? "img-sar-tx" : "img-nei-observer";
  const targetField = (): string => mode === "nei" ? "img-nei-target" : "img-target";
  const aim = (): Aim => ({
    mode, satelliteId: select(satelliteField()).value, satelliteName: nameIn(satelliteField()),
    targetId: select(targetField()).value, targetName: select(targetField()).value === ANY_PLACE ? PLACES.find(item => item.place === input("img-place").value.trim())?.name ?? input("img-place").value.trim() : nameIn(targetField()),
    place: input("img-place").value, sizeM: readNumber("img-size"), sensorFov: matchable() && input("img-sensor-fov").checked,
  });
  const ground = (): Ground => ({ kind: select("img-scene").value as Ground["kind"], seed: Math.round(readNumber("img-seed")), yards: readNumber("img-yards") / 100, scrub: readNumber("img-scrub") / 100, snowM: readNumber("img-snow"), tint: readNumber("img-tint") / 100, greenness: readNumber("img-greenness") / 100 });

  let txSeen = "";
  const populateReceivers = (): void => {
    const box = element("img-sar-receivers");
    const checked = new Set([...box.querySelectorAll<HTMLInputElement>("input:checked")].map(node => node.value));
    const tx = select("img-sar-tx").value;
    // The transmitter's own receiver goes with it when the radar moves to another satellite.
    if (tx !== txSeen && checked.delete(txSeen)) checked.add(tx);
    txSeen = tx;
    if (checked.size === 0) checked.add(tx);
    const rows = [
      ...earthSatellites().map(satellite => ({ id: satellite.id, label: satellite.id === tx ? `${satellite.name} (monostatic)` : satellite.name })),
      ...earthStations().filter(station => station.id !== select("img-target").value).map(station => ({ id: station.id, label: `${station.name} (ground)` })),
    ];
    box.replaceChildren(...rows.map(row => {
      const label = document.createElement("label");
      label.style.display = "block";
      const box = document.createElement("input");
      box.type = "checkbox";
      box.value = row.id;
      box.checked = checked.has(row.id);
      label.append(box, ` ${row.label}`);
      return label;
    }));
  };

  const populateNei = (): void => {
    const satellites = earthSatellites();
    options("img-nei-observer", satellites, preferred(satellites, select("img-nei-observer").value, /\bnei\b|imager|camera|optical|observer/i, /target/i) ?? context.getSelection().satelliteId);
    const observer = select("img-nei-observer").value;
    const others = satellites.filter(satellite => satellite.id !== observer);
    options("img-nei-target", others, preferred(others, select("img-nei-target").value, /spaceplane|target/i));
    defaultNeiModel();
  };

  // A new target gets the model its role suggests: the spaceplane, its scenario shape, or a box.
  const defaultNeiModel = (): void => {
    const target = earthSatellites().find(satellite => satellite.id === select("img-nei-target").value);
    if (!target || target.id === neiTargetSeen) return;
    neiTargetSeen = target.id;
    const role = `${(target as { role?: string }).role ?? ""} ${target.name}`;
    select("img-nei-model").value = /spaceplane|space plane|orbital vehicle/i.test(role) ? "spaceplane" : target.shape ? "shape" : "box";
    showObjRow();
  };

  const showObjRow = (): void => { element("img-nei-obj-row").style.display = select("img-nei-model").value === "obj" ? "block" : "none"; element("img-nei-finish").style.display = select("img-nei-model").value === "spaceplane" ? "" : "none"; };

  /** Three shares of light, red, green and blue, given in percent. */
  const readRgb = (id: string): [number, number, number] => {
    const parts = input(id).value.split(/[\s,;]+/).filter(Boolean).map(Number);
    if (parts.length !== 3 || !parts.every(part => part >= 0 && part <= 100)) throw new Error(`${input(id).labels?.[0]?.textContent?.replace(/:$/, "") ?? id}: three numbers from 0 to 100.`);
    return parts.map(part => part / 100) as [number, number, number];
  };

  const neiModel = (): NeiModel => {
    const choice = select("img-nei-model").value;
    if (choice === "spaceplane") return {
      kind: "spaceplane", options: {
        finishes: { whiteTile: readRgb("img-nei-white"), blackTile: readRgb("img-nei-black"), wingTop: readRgb("img-nei-wing"), radiator: readRgb("img-nei-radiator"), bayLiner: readRgb("img-nei-liner"), solarCell: readRgb("img-nei-cell"), arrayFrame: readRgb("img-nei-array-frame") },
        arrayBoom: select("img-nei-boom").value as "edge" | "middle", payloadFinish: select("img-nei-payload").value as "foil" | "matte", noseCapM: readNumber("img-nei-nose"),
      },
    };
    const target = earthSatellites().find(satellite => satellite.id === select("img-nei-target").value);
    if (choice === "shape") {
      if (!target?.shape) throw new Error(`${target?.name ?? "The target"} has no vehicle shape in the scenario. Pick another model.`);
      return { kind: "mesh", mesh: vehicleShapeMesh(target.shape, target.color) };
    }
    if (choice === "box") return { kind: "mesh", mesh: vehicleShapeMesh({ kind: "box", lengthM: 2, diameterM: 1 }, target?.color ?? "#c8c8c8") };
    if (!objFile) throw new Error("Choose an .obj file for the target model (and its .mtl, if it has one).");
    const [forward, up] = select("img-nei-obj-axes").value.split(",") as [SignedAxis, SignedAxis];
    const scaleValue = readNumber("img-nei-obj-scale");
    const key = [objFile.name, objFile.obj.length, objFile.mtl?.length ?? 0, forward, up, scaleValue].join("|");
    if (objCache?.key !== key) objCache = { key, mesh: parseObj(objFile.obj, { forward, up, scale: scaleValue, ...(objFile.mtl ? { mtl: objFile.mtl } : {}) }) };
    return { kind: "mesh", mesh: objCache.mesh };
  };

  const loadObj = async (): Promise<void> => {
    const files = [...(input("img-nei-obj-file").files ?? [])];
    const obj = files.find(file => /\.obj$/i.test(file.name));
    if (!obj) { text("img-nei-obj-name", "Pick an .obj file (and optionally its .mtl)."); return; }
    const mtl = files.find(file => /\.mtl$/i.test(file.name));
    objFile = { name: obj.name, obj: await obj.text(), ...(mtl ? { mtl: await mtl.text() } : {}) };
    objCache = null;
    try {
      const mesh = neiModel().kind === "mesh" ? (neiModel() as { mesh: TriangleMesh }).mesh : null;
      text("img-nei-obj-name", `${obj.name}${mtl ? ` + ${mtl.name}` : ""}: ${mesh ? (mesh.indices.length / 3).toLocaleString() : "?"} triangles`);
      schedule();
    } catch (error) {
      objFile = null;
      text("img-nei-obj-name", errorText(error));
    }
  };

  const paint = (picture: ImageData): void => {
    element("img-canvas").classList.remove("stale");
    const canvas = element<HTMLCanvasElement>("img-canvas");
    if (canvas.width !== picture.width || canvas.height !== picture.height) { canvas.width = picture.width; canvas.height = picture.height; }
    canvas.getContext("2d")?.putImageData(picture, 0, 0);
    canvas.style.transform = "";
    canvas.dataset.sizeM = input("img-size").value;
  };
  /** Shows a still, which takes the place of any clip. */
  const draw = (rgba: Uint8ClampedArray, width: number, height: number): void => {
    setClip(null);
    lastLook = null;
    thermalShown = false;
    text("img-ir-readout", "");
    paint(new ImageData(new Uint8ClampedArray(rgba), width, height));
  };

  let playing = 0, shown = 0;
  const showFrame = (index: number): void => {
    const picture = clip?.frames[index];
    if (!clip || !picture) return;
    shown = index;
    paint(picture);
    input("img-frame").value = String(index);
    text("img-frame-time", `${utc(clip.times[index]!).slice(11, 21)}Z`);
  };
  const play = (on: boolean): void => {
    if (playing) clearInterval(playing);
    playing = 0;
    if (on && clip) {
      const { frames, fps } = clip;
      // While a clip renders, play what there is so far.
      playing = window.setInterval(() => {
        if (element("imaging-modal").style.display === "none") return;
        const next = (shown + 1) % frames.length;
        showFrame(frames[next] ? next : 0);
      }, 1000 / fps);
    }
    text("btn-img-play", playing ? "Pause" : "Play");
  };
  const setClip = (next: Clip | null): void => {
    play(false);
    clip = next;
    shown = 0;
    element("img-player").style.display = next ? "flex" : "none";
    if (next) input("img-frame").max = String(next.frames.length - 1);
  };
  context.signal.addEventListener("abort", () => play(false), { once: true });

  /** Renders the seconds after the clock time as a clip, showing it as it comes in. */
  const renderClip = async (): Promise<void> => {
    const fps = readNumber("img-video-fps"), speed = readNumber("img-video-speed"), spanS = readNumber("img-video-span");
    const count = Math.round(spanS / speed * fps);
    if (count < 2) throw new Error("Lengthen the span or lower the speed.");
    if (count > MAX_FRAMES) throw new Error(`${count} frames: at most ${MAX_FRAMES}. Shorten the span, raise the speed or lower the frame rate.`);
    const start = context.getTimeUnixS(), times = Array.from({ length: count }, (_, k) => start + k * speed / fps);
    const abort = new AbortController(), signal = AbortSignal.any([abort.signal, context.signal]);
    const frames: Clip["frames"] = new Array(count).fill(undefined);
    let done = 0, head = "", note = "";
    const arrived = (index: number, picture: { rgba: Uint8ClampedArray; width: number; height: number }): void => {
      if (signal.aborted) return;
      frames[index] = new ImageData(new Uint8ClampedArray(picture.rgba), picture.width, picture.height);
      done += 1;
      if (index === 0) { setClip({ frames, times, fps }); showFrame(0); play(true); }
      status(done < count ? `Rendering frame ${done} of ${count}…` : [`${utc(start).slice(0, 19)}Z  ${format(spanS, 1)} s at ×${format(speed, 1)}  ${count} frames`, head, note].filter(Boolean).join("\n"));
    };
    clipping = abort;
    text("btn-img-video", "Stop");
    try {
      if (mode === "nei") {
        const observer = select("img-nei-observer").value, seen = select("img-nei-target").value;
        if (!observer || !seen) throw new Error("NEI needs two satellites in the scenario: an observer and a target.");
        const flown = mission(), model = neiModel(), settings = neiSettings(), upsample = Number(select("img-nei-upsample").value);
        await client.neiClip(count, index => ({ scene: neiSceneFromMission(flown, observer, seen, times[index]!), model, ...settings, noiseSeed: settings.seed + index }), (index, image) => arrived(index, neiToRgba(image, upsample)), signal);
        return;
      }
      if (mode === "ir") { note = await renderThermalClip(times, arrived, signal); return; }
      const at = aim(), under = ground(), lens = opticalShot(), { sun, stretch: stretched } = lens, flown = mission();
      if (!at.satelliteId) throw new Error("Add a satellite to carry the camera.");
      const sights = times.map(time => sightOf(flown, at, lens, under, time)), seen = sights.filter(item => item !== null);
      if (seen.length > 0 || spaceOf(flown, at, start)) {
        if (seen[0]) head = enlargedNote(lens, cameraAt(lens, seen[0].looking));
        // One frame for the whole clip.
        const halfWide = Math.max(...seen.map(({ sight }) => sight.halfWide)), halfTall = Math.max(...seen.map(({ sight }) => sight.halfTall)), state = newGpuViewState();
        for (let index = 0; index < count; index += 1) {
          signal.throwIfAborted();
          const sighted = sights[index];
          if (sighted) {
            const made = await sightPicture({ ...sighted, sight: widerSight(sighted.sight, halfWide, halfTall) }, lens, under.seed, state);
            if (made.photo) note = made.terrain ? `${PHOTO_NOTE}\n${TERRAIN_CREDIT}` : PHOTO_NOTE;
            arrived(index, made);
            continue;
          }
          arrived(index, { rgba: await client.space(spaceLook(flown, at.satelliteId, at.targetId.slice(BORESIGHT.length), times[index]!), SPACE_PX), width: SPACE_PX, height: SPACE_PX });
        }
        return;
      }
      const places = times.map(time => placeOf(flown, at, time)), views = places.map((place, index) => viewOf(flown, at, place, times[index]!, sun));
      // One size for the whole clip, and every frame placed on the ground of the first.
      const widthM = Math.max(...places.map(place => sceneSizeM(at, place))), framed = frameOf(lens, views, widthM, ownView(at, places)), sizeM = framed?.sideM ?? widthM, origin = localFrame(places[0]!.position);
      const fixed = places.every(place => place.position === places[0]!.position || (place.position.latitudeRad === places[0]!.position.latitudeRad && place.position.longitudeRad === places[0]!.position.longitudeRad));
      const tiles = under.kind === "map" ? tileCount(places.map(place => place.position), sizeM) : 0;
      if (tiles > MAX_CLIP_TILES) throw new Error(`This clip crosses ${tiles} map tiles: at most ${MAX_CLIP_TILES}. Shorten the span.`);
      head = [fixed ? "" : `Boresight moves ${format(Math.hypot(...ecefToLocal(origin, geodeticToEcef(places.at(-1)!.position))) / 1000, 1)} km`, enlargedNote(lens, cameraAt(lens, views[0]!))].filter(Boolean).join("\n");
      const linear = !stretched, stretches: (OpticalStretch | undefined)[] = [], waiting = new Map<number, OpticalPicture>();
      const develop = (index: number, stretch: OpticalStretch | "linear"): void => {
        const picture = waiting.get(index)!;
        waiting.delete(index);
        arrived(index, { rgba: opticalToRgba(picture, stretch), width: picture.width, height: picture.height });
      };
      status("Rendering…");
      await client.clip(count, async index => {
        const place = places[index]!, [east, north] = ecefToLocal(origin, geodeticToEcef(place.position));
        const built = await sceneOf(under, place, { sizeM, cellM: 0.8, mostCells: framed ? framedCells(512, sizeM, widthM) : 512, view: { ...views[index]!, frame: framed?.frame }, signal, motion: { timeS: times[index]!, anchorM: [east, north], from: places[0]!.position } });
        note = built.note;
        return { source: built.source, options: { ...views[index]!, ...cameraAt(lens, views[index]!), seed: built.source.seed, noiseSeed: built.source.seed + index, maxPixels: framed ? framedAcross(512, framed.frame) : 512, ...(framed ? { frame: framed.frame } : { marginCells: built.marginCells }) } };
      }, (index, image) => {
        waiting.set(index, { width: image.width, height: image.height, bits: image.bits, dn: image.dn, whiteBalance: image.whiteBalance, geometry: image.geometry });
        if (linear) { develop(index, "linear"); return; }
        // No flicker: a fixed view keeps the first frame's stretch, a moving one takes the mean of the frames about each.
        if (index === 0 || !fixed) stretches[index] = opticalStretch(image);
        for (const at of [...waiting.keys()]) {
          if (fixed) { if (stretches[0]) develop(at, stretches[0]); continue; }
          const near = Array.from({ length: 2 * STRETCH_REACH + 1 }, (_, k) => at - STRETCH_REACH + k).filter(k => k >= 0 && k < count).map(k => stretches[k]);
          if (near.every(item => item !== undefined)) develop(at, meanStretch(near as OpticalStretch[]));
        }
      }, signal);
    } catch (error) {
      if (!abort.signal.aborted) throw error;
      // Stopped by hand: keep the frames up to the first gap.
      const gap = frames.indexOf(undefined), whole = gap < 0 ? count : gap;
      setClip(whole > 1 ? { frames: frames.slice(0, whole), times, fps } : null);
      play(true);
      status(["Stopped.", note].filter(Boolean).join("\n"));
    } finally {
      clipping = null;
      text("btn-img-video", "Video");
    }
  };

  const drawArrow = (context2d: CanvasRenderingContext2D, x: number, y: number, dx: number, dy: number, colour: string, label: string): void => {
    context2d.strokeStyle = colour; context2d.fillStyle = colour; context2d.lineWidth = Math.max(1.5, context2d.canvas.width / 300);
    context2d.beginPath(); context2d.moveTo(x, y); context2d.lineTo(x + dx, y + dy); context2d.stroke();
    const angle = Math.atan2(dy, dx), head = context2d.canvas.width / 70;
    context2d.beginPath();
    context2d.moveTo(x + dx, y + dy);
    context2d.lineTo(x + dx - head * Math.cos(angle - 0.4), y + dy - head * Math.sin(angle - 0.4));
    context2d.lineTo(x + dx - head * Math.cos(angle + 0.4), y + dy - head * Math.sin(angle + 0.4));
    context2d.fill();
    context2d.font = `${Math.round(context2d.canvas.width / 45)}px sans-serif`;
    context2d.fillText(label, x + dx + 3, y + dy + 3);
  };

  const opticalShot = (): OpticalShot => {
    const exposure = select("img-opt-exposure").value;
    return {
      settings: {
        sensor: {
          ifovRad: ifovOf(cameraSet("opt")), apertureDiameterM: readNumber("img-opt-aperture"),
          efficiency: readNumber("img-opt-efficiency") / 100, bandwidthUm: readNumber("img-opt-bandwidth") / 1000, fullWellElectrons: readNumber("img-opt-well"), readNoiseElectrons: readNumber("img-opt-read"), bits: Math.round(readNumber("img-opt-bits")), blurPx: readNumber("img-opt-blur"),
          ...(exposure === "set" ? { integrationS: readNumber("img-opt-integration") / 1000 } : {}),
          exposure: exposure === "auto" || exposure === "night" ? "auto" : "fixed", maxExposureGain: exposure === "night" ? NIGHT_GAIN : 64,
        },
        atmosphere: { visibilityKm: readNumber("img-opt-visibility"), cloudCover: readNumber("img-opt-cloud") / 100, windSpeedMS: readNumber("img-opt-wind") },
        shadows: input("img-opt-shadows").checked,
      },
      sun: input("img-opt-sun-override").checked ? { elevationRad: readNumber("img-opt-sun-el") * DEG_TO_RAD, azimuthRad: readNumber("img-opt-sun-az") * DEG_TO_RAD } : undefined,
      stretch: input("img-opt-stretch").checked,
      nightGain: exposure === "light",
      fit: input("img-opt-fit").checked,
      northUp: input("img-opt-north").checked,
      terrain: input("img-opt-terrain").checked,
    };
  };

  /** The scene of a still, saying so while its map is fetched. */
  const still = async (at: Aim, place: Place, cellM: number, mostCells: number, sizeM = sceneSizeM(at, place), view?: SceneRequest["view"]) => {
    const under = at.mode === "sar" ? { ...ground(), tint: 0 } : ground();
    if (under.kind === "map") status("Fetching the map…");
    const made = await sceneOf(under, place, { sizeM, cellM, mostCells, signal: context.signal, ...(view ? { view } : {}) });
    status(at.mode === "sar" ? "Simulating SAR collection…" : "Rendering…");
    return made;
  };

  /** All that a sensor sees, in perspective: on the graphics chip from satellite photos, or by the processor from the globe's own map. */
  const sightPicture = async (sighted: Sight, lens: OpticalShot, seed: number, state?: GpuViewState): Promise<{ rgba: Uint8ClampedArray; width: number; height: number; photo: boolean; terrain: boolean }> => {
    const { sight, look, looking } = sighted, across = framedAcross(GPU_MOST_PX, { widthM: sight.halfWide, heightM: sight.halfTall }), chip = await views.chipSoon();
    const drawn = await chip?.still({ shot: lens, settings: cameraAt(lens, looking), seed, sight, look: { ...look, sight }, looking, mostPx: across, anchorM: [0, 0], running: state !== undefined && state.sampled.count > 0 }, 12_000, state) ?? null;
    const high = Math.max(8, Math.round(across * sight.halfTall / sight.halfWide)), picture = drawn?.picture ?? new ImageData(new Uint8ClampedArray(await client.space({ ...look, sight }, across, high)), across, high);
    return { rgba: outlined(picture, sight).data, width: picture.width, height: picture.height, photo: drawn?.photo ?? false, terrain: drawn?.terrain ?? false };
  };

  /** How long the camera looked, and how many lines of a scanning detector that takes. */
  const exposureLine = (at: Aim, place: Place, time: number, { integrationS, gsdM }: OpticalImage["quality"]): string => {
    const [before, after] = [time - 0.5, time + 0.5].map(when => opticalViewFromMission(mission(), { center: place.position }, at.satelliteId, when).sensorLocalM), [e, n, u] = after!;
    const speed = Math.hypot(...after!.map((value, axis) => value - before![axis]!)) * WGS84_SEMI_MAJOR_AXIS_M / Math.hypot(e, n, u + WGS84_SEMI_MAJOR_AXIS_M), lines = integrationS * speed / gsdM;
    return `Exposure ${Number((integrationS * 1000).toPrecision(3))} ms: ${speed < 100 ? "the satellite hardly moves over the ground" : lines <= 1 ? "less than a line of motion" : `${format(lines, 0)} TDI lines at ${format(speed / 1000, 1)} km/s over the ground${lines > 256 ? ", more than detectors have: it must hold still on the target" : ""}`}`;
  };
  const stretchOf = () => input("img-opt-stretch").checked ? "auto" : "linear";
  const renderOpticalImage = async (): Promise<void> => {
    const at = aim();
    if (!at.satelliteId) throw new Error("Add a satellite to carry the camera.");
    const time = context.getTimeUnixS(), lens = opticalShot(), { sun } = lens, sighted = sightOf(mission(), at, lens, ground(), time);
    if (sighted) {
      status("Fetching the satellite photo…");
      const { sight, looking, rangeM } = sighted, { rgba, width, height, photo, terrain } = await sightPicture(sighted, lens, ground().seed), [e, n, u] = looking.sensorLocalM, half = (tangent: number) => format(2 * Math.atan(tangent) / DEG_TO_RAD, 1);
      lastOptical = null;
      wideShown = true;
      draw(rgba, width, height);
      lastLook = sight.aimed ? looking.sensorLocalM : null;
      status([
        `${utc(time).slice(0, 19)}Z  ${photo ? "Satellite photo" : "Globe map"}, as the sensor sees it${sight.aimed ? `: ${deg(Math.asin(u / Math.hypot(e, n, u)))}° elevation, range ${km(rangeM)} km` : ", past the horizon"}`,
        `Sensor sees ${half(sight.halfWide)}° × ${half(sight.halfTall)}°${sight.aimed ? `, ${format(2 * rangeM * sight.halfWide / 1000, 1)} km across at the boresight` : ""}`,
        photo && sight.aimed ? cameraSees(lens, looking) : "",
        photo ? enlargedNote(lens, cameraAt(lens, looking)) : "",
        photo ? PHOTO_NOTE : "",
        terrain ? TERRAIN_CREDIT : "",
      ].filter(Boolean).join("\n"));
      return;
    }
    const space = spaceOf(mission(), at, time);
    if (space) {
      const rgba = await client.space(space, SPACE_PX);
      lastOptical = null;
      draw(rgba, SPACE_PX, SPACE_PX);
      status(`${utc(time).slice(0, 16)}Z  space`);
      return;
    }
    const place = placeOf(mission(), at, time), view = viewOf(mission(), at, place, time, sun);
    if (at.sensorFov && ground().kind === "map" && place.widthM && place.widthM > WIDEST_BUILT_M && await renderWide(at, place, view, lens, time)) return;
    const own = ownView(at, [place]), framed = frameOf(lens, [view], sceneSizeM(at, place), own);
    const { source, note, marginCells } = await still(at, place, 0.8, framed ? MAX_SCENE_CELLS : 1024, framed?.sideM, { ...view, frame: framed?.frame }), settings = cameraAt(lens, view);
    const image = await client.optical(source, { ...view, ...settings, maxPixels: framed ? framedAcross(1024, framed.frame) : 1024, ...(framed ? { frame: framed.frame } : { marginCells }) }, stretchOf());
    lastOptical = image;
    wideShown = false;
    opticalLook = framed ? view.sensorLocalM : null;
    drawOptical();
    const q = image.quality, growth = settings.sensor!.ifovRad! / lens.settings.sensor!.ifovRad!, given = cameraSet("opt"), set = { ...given, apertureDiameterM: settings.sensor!.apertureDiameterM!, focalLengthM: given.focalLengthM / growth };
    const niirs = (value: number) => value < 1 ? "below 1" : format(value, 1), limit = pictureLimit(image.pixelM, framed ? q.sampleM : q.gsdM, framed?.frame.widthM ?? sceneSizeM(at, place), image.geometry.sceneLimited);
    const g = image.geometry, r = image.radiometry, whole = own && (framed ? own.widthM : place.widthM!), shownM = framed?.frame.widthM ?? sceneSizeM(at, place);
    const sees = whole ? `Sensor sees ${format(whole / 1000, 1)}${framed ? ` × ${format(own.heightM / 1000, 1)}` : ""} km${whole > shownM * 1.02 ? `: the middle ${format(shownM / 1000, 1)} km shown` : ""}` : framed && shownM < sceneSizeM(at, place) * 0.995 ? `Shown ${format(shownM / 1000, 1)} km wide: the most slanted ground that can be built` : "";
    status([
      `${utc(time).slice(0, 19)}Z  ${image.lighting.toUpperCase()}${sun ? "  (Sun overridden)" : ""}`,
      `Sun   el ${deg(g.sunElevationRad)}°  az ${deg(g.sunAzimuthRad, 0)}°   shadow of 10 m: ${g.shadowLengthPer10mM < 1e4 ? `${format(g.shadowLengthPer10mM, 1)} m` : Number.isFinite(g.shadowLengthPer10mM) ? "over 10 km" : "none (Sun down)"}`,
      `View  zenith ${deg(g.viewZenithRad)}°  az ${deg(g.viewAzimuthRad, 0)}°  range ${km(g.rangeM)} km   ${framed ? `as the camera sees it, up is ${deg((g.viewAzimuthRad + Math.PI) % (2 * Math.PI), 0)}°` : `north up, lean of 10 m: ${format(g.reliefDisplacementPer10mM, 1)} m`}`,
      `GSD ${metres(q.gsdM)}  diffraction limit ${metres(q.diffractionM)}${q.niirs === null ? "" : `  NIIRS ${niirs(q.niirs)}`}`,
      `MTF at Nyquist ${format(q.mtfNyquist, 2)}  SNR ${format(q.contrastSnr, 0)} (7 to 15% reflectance)`,
      cameraLine(set, BAND_CENTRE_UM.visible),
      exposureLine(at, place, time, q),
      limit,
      `${limit ? "" : `Pixel ${format(image.pixelM, 2)} m   `}Phase ${deg(g.phaseAngleRad, 0)}°  glint ${deg(g.glintAngleRad, 0)}°`,
      g.moonElevationRad !== null ? `Moon  el ${deg(g.moonElevationRad)}°  ${format((g.moonIlluminatedFraction ?? 0) * 100, 0)}% lit` : "",
      `Irradiance (green) beam ${format(r.beamIrradiance, 1)}  sky ${format(r.diffuseIrradiance, 2)} W/m²/µm   haze ${format(r.pathRadianceFraction * 100, 0)}% of signal`,
      `Gain ×${format(r.exposureGain, 1)}  signal ${format(r.meanSignalElectrons, 0)} e⁻  SNR of the scene ${format(r.snr, 1)}  saturated ${format(r.saturatedFraction * 100, 1)}%`,
      enlargedNote(lens, settings),
      sees,
      note,
    ].filter(Boolean).join("\n"), [`${utc(time).slice(0, 16)}Z  ${image.lighting.toUpperCase()}  range ${km(g.rangeM)} km  GSD ${metres(q.gsdM)}${q.niirs === null ? "" : `  NIIRS ${niirs(q.niirs)}`}  SNR ${format(q.contrastSnr, 0)}`, limit, enlargedNote(lens, settings), sees, note].filter(Boolean).join("\n"));
  };

  let wideShown = false;
  /** All that a wide sensor sees: more ground than can be built, so a satellite photo under our Sun, air and camera. False if it cannot be had. */
  const renderWide = async (at: Aim, place: Place, view: ReturnType<typeof viewOf>, lens: OpticalShot, time: number): Promise<boolean> => {
    const sizeM = sceneSizeM(at, place, WIDEST_PHOTO_M);
    if (view.illumination.sunLocal[2] < Math.sin(GPU_LEAST_SUN_RAD)) return false;
    const chip = await views.chipSoon();
    if (!chip) return false;
    status("Fetching the satellite photo…");
    const made = await chip.still({ shot: lens, settings: cameraAt(lens, view), seed: ground().seed, yards: ground().yards, scrub: ground().scrub, snowM: ground().snowM, tint: ground().tint, greenness: ground().greenness, center: place.position, looking: view, sizeM, mostPx: GPU_MOST_PX, timeS: time, anchorM: [0, 0] });
    if (!made) return false;
    const { picture } = made;
    lastOptical = null;
    wideShown = true;
    draw(picture.data, picture.width, picture.height);
    status([
      `${utc(time).slice(0, 19)}Z  Satellite photo, north up  pixel ${format(sizeM / picture.width, 0)} m`,
      `Sensor sees ${format(place.widthM! / 1000, 0)} km${place.widthM! > sizeM * 1.02 ? `: the middle ${format(sizeM / 1000, 0)} km shown` : ""}`,
      cameraSees(lens, view),
      enlargedNote(lens, cameraAt(lens, view)),
      PHOTO_NOTE,
    ].filter(Boolean).join("\n"));
    return true;
  };

  /** The camera's own detail, beside a satellite photo that may be coarser. */
  const cameraSees = (lens: OpticalShot, view: ReturnType<typeof viewOf>): string => {
    const { ifovRad, apertureDiameterM, blurPx } = cameraAt(lens, view).sensor!, rangeM = Math.hypot(...view.sensorLocalM), q = cameraQuality({ ifovRad: ifovRad!, apertureDiameterM: apertureDiameterM!, ...(blurPx === undefined ? {} : { blurPx }) }, rangeM, BAND_CENTRE_UM.visible, Math.acos(view.sensorLocalM[2] / rangeM));
    return `Camera GSD ${metres(q.gsdM)}  diffraction limit ${metres(q.diffractionM)}; the photo may be coarser`;
  };
  const drawOptical = (): void => {
    if (!lastOptical) { if (wideShown) schedule(); return; }
    draw(stretchOf() === lastOptical.stretch ? lastOptical.rgba : opticalToRgba(lastOptical, stretchOf()), lastOptical.width, lastOptical.height);
    lastLook = opticalLook;
  };

  /** The scale beside the picture. */
  const showScale = (palette: ThermalPalette, { minK, maxK }: ThermalRange): void => {
    text("img-ir-scale-min", `${celsius(minK, 0)} °C`); text("img-ir-scale-max", `${celsius(maxK, 0)} °C`);
    const legend = element<HTMLCanvasElement>("img-ir-legend"), strip = new ImageData(legend.width, 1);
    for (let k = 0; k < legend.width; k += 1) strip.data.set([...thermalColour(palette, k / (legend.width - 1)), 255], k * 4);
    legend.getContext("2d")?.putImageData(strip, 0, 0);
  };
  const thermalShot = (): ThermalShot => {
    const band = select("img-ir-band").value as ThermalBand, hour = select("img-ir-hour").value, given = (id: string) => input(id).value.trim() === "" ? null : readNumber(id) + KELVIN;
    const range = input("img-ir-auto").checked ? null : { minK: readNumber("img-ir-min") + KELVIN, maxK: readNumber("img-ir-max") + KELVIN };
    if (range && range.maxK <= range.minK) throw new Error("The scale's maximum must be above its minimum.");
    return {
      settings: {
        sensor: { band, ifovRad: ifovOf(cameraSet("ir")), apertureDiameterM: readNumber("img-ir-aperture"), netdK: readNumber("img-ir-netd") / 1000, saturationK: readNumber("img-ir-saturation") + KELVIN },
        weather: {
          visibilityKm: readNumber("img-opt-visibility"), cloudCover: readNumber("img-opt-cloud") / 100, windSpeedMS: readNumber("img-opt-wind"),
          airTemperatureK: given("img-ir-air"), waterTemperatureK: given("img-ir-water"), daySwingK: readNumber("img-ir-swing"), humidity: readNumber("img-ir-humidity") / 100,
        },
        ground: { heatSources: readNumber("img-ir-heat") / 100, inertia: readNumber("img-ir-inertia") / 100, evaporation: readNumber("img-ir-evaporation") / 100, indoorK: readNumber("img-ir-indoor") + KELVIN },
        shadows: input("img-ir-shadows").checked,
      },
      event: (select("img-ir-event").value || null) as ThermalShot["event"], eventSize: readNumber("img-ir-event-size") / 100,
      hour: hour === "" ? undefined : Number(hour), palette: select("img-ir-palette").value as ThermalPalette, range,
      fit: input("img-ir-fit").checked, northUp: input("img-ir-north").checked,
    };
  };
  /** Corners about each event, and its name: green where the sensor finds it, red where it does not. */
  const markEvents = (events: readonly HeatDetection[]): void => {
    const canvas = element<HTMLCanvasElement>("img-canvas"), context2d = canvas.getContext("2d");
    if (!context2d) return;
    // Sized for the screen, however fine the picture is.
    const unit = Math.max(1, canvas.width / 560), reach = 9 * unit;
    context2d.font = `${11 * unit}px Tahoma, sans-serif`; context2d.textAlign = "center"; context2d.lineJoin = "round";
    for (const { x, y, name, detected, inPicture } of events) {
      if (!inPicture) continue;
      const corners = new Path2D(), label = detected ? name : `${name}: not seen`, edge = context2d.measureText(label).width / 2 + 2 * unit, below = y + reach + 13 * unit < canvas.height;
      for (const [sx, sy] of [[-1, -1], [1, -1], [1, 1], [-1, 1]] as const) { corners.moveTo(x + sx * reach, y + sy * reach / 2); corners.lineTo(x + sx * reach, y + sy * reach); corners.lineTo(x + sx * reach / 2, y + sy * reach); }
      const at = [Math.max(edge, Math.min(canvas.width - edge, x)), below ? y + reach + 11 * unit : y - reach - 4 * unit] as const;
      context2d.strokeStyle = "#000"; context2d.lineWidth = 3.5 * unit; context2d.stroke(corners); context2d.strokeText(label, ...at);
      context2d.strokeStyle = context2d.fillStyle = detected ? "#5f5" : "#f77"; context2d.lineWidth = 1.5 * unit; context2d.stroke(corners); context2d.fillText(label, ...at);
    }
  };
  const drawThermal = (): void => {
    if (!lastThermal) return;
    const { image, look } = lastThermal, { palette, range } = thermalShot(), scale = range ?? thermalRange(image);
    // Marks need finer pixels than a coarse camera's: each of its own then becomes a square of them.
    const marked = image.events.length > 0 && input("img-ir-event-marks").checked, zoom = marked ? Math.ceil(560 / image.width) : 1, rgba = thermalToRgba(image, palette, scale), width = image.width * zoom, height = image.height * zoom;
    if (zoom === 1) draw(rgba, width, height); else {
      const from = new Uint32Array(rgba.buffer), to = new Uint32Array(width * height);
      for (let y = 0, k = 0; y < height; y += 1) for (let x = 0; x < width; x += 1, k += 1) to[k] = from[Math.floor(y / zoom) * image.width + Math.floor(x / zoom)]!;
      draw(new Uint8ClampedArray(to.buffer), width, height);
    }
    if (marked) markEvents(image.events.map(event => ({ ...event, x: event.x * zoom, y: event.y * zoom })));
    lastLook = look;
    thermalShown = true;
    showScale(palette, scale);
  };
  const renderThermalImage = async (): Promise<void> => {
    const at = aim(), time = context.getTimeUnixS(), shot = thermalShot();
    if (!at.satelliteId) throw new Error("Add a satellite to carry the camera.");
    const place = placeOf(mission(), at, time), view = viewOf(mission(), at, place, time), own = ownView(at, [place]), widthM = sceneSizeM(at, place), framed = frameOf(shot, [view], widthM, own), settings = thermalAt(shot, view, place, time, framed?.frame.widthM ?? widthM);
    const { source, note, marginCells } = await still(at, place, thermalCellM(settings), framed ? MAX_SCENE_CELLS : 1024, framed?.sideM, { ...view, frame: framed?.frame });
    const image = await client.thermal(source, { ...settings, seed: source.seed, maxPixels: framed ? framedAcross(1024, framed.frame) : 1024, ...(framed ? { frame: framed.frame } : { marginCells }) });
    lastThermal = { image, look: framed ? view.sensorLocalM : null };
    drawThermal();
    const { conditions: c, geometry: g, radiometry: r } = image, whole = own && (framed ? own.widthM : place.widthM!), shownM = framed?.frame.widthM ?? widthM, minutes = Math.round(c.solarHour * 60) % 1440, clock = `${String(Math.floor(minutes / 60)).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}`;
    const sees = whole ? `Sensor sees ${format(whole / 1000, 1)}${framed ? ` × ${format(own.heightM / 1000, 1)}` : ""} km${whole > shownM * 1.02 ? `: the middle ${format(shownM / 1000, 1)} km shown` : ""}` : framed && shownM < sceneSizeM(at, place) * 0.995 ? `Shown ${format(shownM / 1000, 1)} km wide: the most slanted ground that can be built` : "";
    const seen = image.events.filter(({ detected }) => detected).length, found = image.events.length === 0 ? [] : image.events.map(({ name, powerW, contrastK, snr, detected, saturated, inPicture }) => !inPicture ? `${name}: outside the picture`
      : `${detected ? "SEEN    " : "NOT SEEN"}  ${name.padEnd(14)} ${power(powerW).padStart(7)}  +${format(contrastK, 1)} K  SNR ${format(snr, snr < 100 ? 1 : 0)}${saturated ? "  saturated" : ""}`);
    const quality = cameraQuality({ ifovRad: settings.sensor!.ifovRad!, apertureDiameterM: settings.sensor!.apertureDiameterM! }, g.rangeM, BAND_CENTRE_UM[image.band], g.viewZenithRad), limit = pictureLimit(image.pixelM, framed ? quality.sampleM : quality.gsdM, shownM, false);
    const band = image.band === "lwir" ? "LONGWAVE IR" : "MIDWAVE IR", when = `${clock} solar time${shot.hour === undefined ? "" : " (set)"}`;
    status([
      `${utc(time).slice(0, 19)}Z  ${band}  ${when}  Sun el ${deg(c.sunElevationRad)}°`,
      `Reads ${celsius(r.minK)} to ${celsius(r.maxK)} °C, mean ${celsius(r.meanK)} °C${r.saturatedFraction > 0 ? `   saturated ${format(r.saturatedFraction * 100, 2)}%` : ""}${r.cloudFraction > 0.005 ? `   cloud hides ${format(r.cloudFraction * 100, 0)}%` : ""}`,
      `Air ${celsius(c.airK)} °C  water ${celsius(c.waterK)} °C   the air lets ${format(c.transmittance * 100, 0)}% through (${format(c.precipitableWaterCm, 1)} cm of water vapour)`,
      `View  zenith ${deg(g.viewZenithRad)}°  az ${deg(g.viewAzimuthRad, 0)}°  range ${km(g.rangeM)} km   ${framed ? "as the camera sees it" : "north up"}`,
      `GSD ${format(g.gsdM, 1)} m  pixel ${format(image.pixelM, 1)} m  diffraction limit ${format(g.diffractionM, 1)} m  MTF at Nyquist ${format(quality.mtfNyquist, 2)}  NETD ${format(settings.sensor!.netdK! * 1000, 0)} mK`,
      cameraLine({ ...cameraSet("ir"), apertureDiameterM: settings.sensor!.apertureDiameterM!, focalLengthM: cameraSet("ir").pixelPitchM / settings.sensor!.ifovRad! }, BAND_CENTRE_UM[image.band]),
      limit, enlargedNote(shot, settings), ...found, sees, note,
    ].filter(Boolean).join("\n"), [image.events.length === 0 ? "" : image.events.length === 1 ? found[0]! : `${seen} of ${image.events.length} heat events seen`, `${utc(time).slice(0, 16)}Z  ${when}  ${celsius(r.minK, 0)} to ${celsius(r.maxK, 0)} °C  air ${celsius(c.airK, 0)} °C  detail ${format(Math.max(g.gsdM, g.diffractionM), 0)} m from ${km(g.rangeM)} km`, limit, enlargedNote(shot, settings), sees, note].filter(Boolean).join("\n"));
  };
  /** The seconds after the clock time in the infrared, all on the first frame's scale. Returns the map's credits. */
  const renderThermalClip = async (times: readonly number[], arrived: (index: number, picture: { rgba: Uint8ClampedArray; width: number; height: number }) => void, signal: AbortSignal): Promise<string> => {
    const at = aim(), under = ground(), shot = thermalShot(), flown = mission();
    if (!at.satelliteId) throw new Error("Add a satellite to carry the camera.");
    const places = times.map(time => placeOf(flown, at, time)), views = places.map((place, index) => viewOf(flown, at, place, times[index]!));
    const widthM = Math.max(...places.map(place => sceneSizeM(at, place))), framed = frameOf(shot, views, widthM, ownView(at, places)), sizeM = framed?.sideM ?? widthM, origin = localFrame(places[0]!.position);
    const tiles = under.kind === "map" ? tileCount(places.map(place => place.position), sizeM) : 0;
    if (tiles > MAX_CLIP_TILES) throw new Error(`This clip crosses ${tiles} map tiles: at most ${MAX_CLIP_TILES}. Shorten the span.`);
    let scale = shot.range, note = "", enlarged = "";
    const early = new Map<number, ThermalImage>(), develop = (index: number, image: ThermalImage): void => arrived(index, { rgba: thermalToRgba(image, shot.palette, scale!), width: image.width, height: image.height });
    status("Rendering…");
    await client.thermalClip(times.length, async index => {
      const place = places[index]!, [east, north] = ecefToLocal(origin, geodeticToEcef(place.position)), settings = thermalAt(shot, views[index]!, place, times[index]!, framed?.frame.widthM ?? widthM);
      const built = await sceneOf(under, place, { sizeM, cellM: thermalCellM(settings), mostCells: framed ? framedCells(512, sizeM, widthM) : 512, view: { ...views[index]!, frame: framed?.frame }, signal, motion: { timeS: times[index]!, anchorM: [east, north], from: places[0]!.position } });
      if (index === 0) enlarged = enlargedNote(shot, settings);
      note = built.note;
      return { source: built.source, options: { ...settings, seed: built.source.seed, noiseSeed: built.source.seed + index, maxPixels: framed ? framedAcross(512, framed.frame) : 512, ...(framed ? { frame: framed.frame } : { marginCells: built.marginCells }) } };
    }, (index, image) => {
      if (index === 0) scale ??= thermalRange(image);
      if (!scale) { early.set(index, image); return; }
      if (index === 0) showScale(shot.palette, scale);
      develop(index, image);
      for (const [waiting, picture] of early) develop(waiting, picture);
      early.clear();
    }, signal);
    return [enlarged, note].filter(Boolean).join("\n");
  };

  const neiSettings = (): NeiShot["settings"] => ({
    sensor: {
      apertureDiameterM: readNumber("img-nei-aperture"), focalLengthM: readNumber("img-nei-focal"), pixelPitchM: readNumber("img-nei-pitch") * 1e-6,
      bands: select("img-nei-bands").value as "rgb" | "pan", mtfBlurPx: readNumber("img-nei-mtf"), jitterRad: readNumber("img-nei-jitter") * 1e-6,
      exposureS: readNumber("img-nei-exposure") / 1000, noise: input("img-nei-noise").checked,
    },
    frameSizePx: Number(select("img-nei-frame").value),
    imageRotationRad: readNumber("img-nei-rotation") * DEG_TO_RAD,
    cloudCover: readNumber("img-nei-cloud") / 100,
    seed: Math.round(readNumber("img-nei-seed")),
    shadows: input("img-nei-shadows").checked,
    earthShine: input("img-nei-earthshine").checked,
    seaReflectance: readRgb("img-nei-sea"), selfFill: readNumber("img-nei-fill") / 100, blackPoint: readNumber("img-nei-black-point") / 100,
  });

  const drawNei = (): void => {
    if (!lastNei) return;
    const out = neiToRgba(lastNei, Number(select("img-nei-upsample").value));
    draw(out.rgba, out.width, out.height);
  };

  const renderNeiImage = async (): Promise<void> => {
    const observer = select("img-nei-observer").value, target = select("img-nei-target").value;
    if (!observer || !target) throw new Error("NEI needs two satellites in the scenario: an observer and a target.");
    const time = context.getTimeUnixS();
    const name = (id: string) => select(id).selectedOptions[0]?.textContent ?? "";
    const pair = `${name("img-nei-observer")} → ${name("img-nei-target")}`;
    const image = await client.nei({ scene: neiSceneFromMission(mission(), observer, target, time), model: neiModel(), ...neiSettings() });
    lastNei = image;
    drawNei();
    const g = image.geometry, r = image.radiometry;
    status([
      `${utc(time).slice(0, 19)}Z  ${pair}`,
      `Range ${format(g.rangeM / 1000, 1)} km  IFOV ${format(g.ifovRad * 1e6, 3)} µrad  GSD ${format(g.gsdM * 100, 1)} cm  frame ${format(g.frameWidthM, 1)} m`,
      `Target ${g.sunlit ? "sunlit" : "IN EARTH SHADOW"}  Sun ${deg(g.sunElevationAtTargetRad)}° above its horizon  phase ${deg(g.phaseAngleRad, 0)}°`,
      `View ${deg(g.viewZenithAtTargetRad)}° from the target's zenith  look ${deg(g.lookDepressionRad)}° below the observer's horizon`,
      `Background ${g.background}  smear ${format(g.smearPx, 1)} px  relative speed ${format(g.relativeSpeedMps, 0)} m/s`,
      `Target spans ${format(g.targetSpanPx, 0)} px  diffraction σ ${format(g.diffractionBlurPx, 2)} px  SNR ${format(r.snr, 0)}  saturated ${format(r.saturatedFraction * 100, 1)}%`,
      g.targetSpanPx < 3 ? "! The target is only a few pixels across at this range: press Next Opportunity." : "",
    ].filter(Boolean).join("\n"), `${utc(time).slice(0, 16)}Z  ${pair}\nRange ${format(g.rangeM / 1000, 1)} km  GSD ${format(g.gsdM * 100, 1)} cm${g.sunlit ? "" : "  IN EARTH SHADOW"}`);
  };

  const selectedReceivers = (): string[] => [...element("img-sar-receivers").querySelectorAll<HTMLInputElement>("input:checked")].map(node => node.value);

  const sarShot = (): SarShot => {
    const receiverIds = selectedReceivers();
    if (receiverIds.length === 0) throw new Error("Tick at least one receiver (the transmitter itself is the monostatic channel).");
    return {
      receiverIds,
      systems: {
        transmitter: {
          centerFrequencyHz: SAR_BANDS[select("img-sar-band").value as keyof typeof SAR_BANDS], bandwidthHz: readNumber("img-sar-bw") * 1e6,
          averagePowerW: readNumber("img-sar-power"), antennaAreaM2: readNumber("img-sar-tx-area"),
        },
        receiver: { antennaAreaM2: readNumber("img-sar-rx-area") },
      },
      options: {
        windSpeedMS: readNumber("img-opt-wind"), crossRangeResolutionM: readNumber("img-sar-res"),
        weighting: select("img-sar-weighting").value as "hann" | "uniform", focus: select("img-sar-focus").value as "datum" | "terrain",
        combine: select("img-sar-combine").value as "incoherent" | "coherent", thermalNoise: input("img-sar-noise").checked,
        surfaces: {
          gammaDb: { water: readNumber("img-sar-water"), soil: readNumber("img-sar-soil"), rock: readNumber("img-sar-rock"), asphalt: readNumber("img-sar-asphalt"), concrete: readNumber("img-sar-concrete") },
          waterPatchDb: readNumber("img-sar-water-patch"), walls: readNumber("img-sar-walls"), corners: readNumber("img-sar-corners") / 100, shadows: readNumber("img-sar-shadows") / 100,
        },
      },
      minDb: readNumber("img-sar-min"), maxDb: readNumber("img-sar-max"),
    };
  };

  const renderSarImage = async (): Promise<void> => {
    const at = aim();
    if (!at.satelliteId) throw new Error("Add a satellite to carry the radar.");
    const { receiverIds, systems, options } = sarShot(), time = context.getTimeUnixS();
    const flown = mission(), place = placeOf(flown, at, time);
    const looking = viewOf(flown, at, place, time), [east, north, up] = looking.sensorLocalM;
    // Just picked: wait for a pass that is not nearly overhead, where range smears out.
    if (seek && !at.targetId.startsWith(BORESIGHT) && Math.atan2(up, Math.hypot(east, north)) > MOST_SAR_ELEVATION_RAD) throw new NotInView(`${at.satelliteName} is nearly overhead.`, "Too high");
    const { source, note } = await still(at, place, 1.6, 640, undefined, radarView(looking, options, 2.4)?.view);
    const image = await client.sar(source, { mission: flown, transmitterId: at.satelliteId, receiverIds, timeUnixS: time, systems, options: { ...options, pictureM: sceneSizeM(at, place) } });
    lastSar = image;
    const show = select("img-sar-show");
    const previous = show.value;
    show.replaceChildren(new Option(image.pairs.length > 1 ? `Combined (${image.combine})` : "Image", "combined"), ...image.pairs.map((pair, index) => new Option(`Pair ${index + 1}: ${pair.receiverName}`, String(index))));
    show.value = [...show.options].some(option => option.value === previous) ? previous : "combined";
    drawSar();
    drawKSpace(image);
    status([
      `${utc(time).slice(0, 19)}Z  λ ${format(image.wavelengthM * 100, 2)} cm  pixel ${format(image.pixelM, 2)} m  ${image.scatterers.toLocaleString()} scatterers`,
      ...image.pairs.flatMap((pair, index) => [
        `${index + 1} ${pair.receiverName}${pair.monostatic ? " (mono)" : ""}: β ${deg(pair.bistaticAngleRad)}°  inc tx ${deg(pair.transmitterIncidenceRad)}° rx ${deg(pair.receiverIncidenceRad)}°`,
        `   res range ${format(pair.rangeResolutionM, 2)} m × Doppler ${format(pair.dopplerResolutionM, 2)} m at ${deg(pair.gradientAngleRad, 0)}°  cell ${format(pair.resolutionCellAreaM2, 1)} m²`,
        `   aperture ${format(pair.apertureTimeS, 2)} s  NESZ ${format(pair.neszDb, 1)} dB  layover ${format(Math.hypot(...pair.layoverPerMetre), 2)} m/m  fD ${format(pair.dopplerCentroidHz / 1000, 1)} kHz`,
        ...(pair.farFieldRatio < 20 ? [`   ! receiver only ${format(pair.farFieldRatio, 0)}× the scene away: far-field model is approximate`] : []),
      ]),
      ...(note ? [note] : []),
    ].join("\n"), [`${utc(time).slice(0, 16)}Z  pixel ${format(image.pixelM, 2)} m`, note].filter(Boolean).join("\n"));
  };

  const drawSar = (): void => {
    if (!lastSar) return;
    const image = lastSar;
    const show = select("img-sar-show").value;
    const pairIndex = show === "combined" ? -1 : Number(show);
    const data = pairIndex < 0 ? image.sigma0 : image.pairImages[pairIndex]!;
    draw(sarToRgba(data, image.width, image.height, readNumber("img-sar-min"), readNumber("img-sar-max")), image.width, image.height);
    const context2d = element<HTMLCanvasElement>("img-canvas").getContext("2d");
    if (!context2d) return;
    // Per pair: the direction of increasing range, and where a 20 m tall point lays over to.
    const pairs = pairIndex < 0 ? image.pairs.map((pair, index) => [pair, index] as const) : [[image.pairs[pairIndex]!, pairIndex] as const];
    const length = image.width / 10;
    pairs.forEach(([pair, index], row) => {
      const x = image.width * 0.12, y = image.height * (0.92 - row * 0.1);
      const colour = PAIR_COLOURS[index % PAIR_COLOURS.length]!;
      drawArrow(context2d, x, y, pair.rangeDirection[0] * length, -pair.rangeDirection[1] * length, colour, `${index + 1} range`);
      const shift = 20 / image.pixelM;
      drawArrow(context2d, x + length * 2.2, y, pair.layoverPerMetre[0] * shift, -pair.layoverPerMetre[1] * shift, colour, "20 m layover");
    });
  };

  const drawKSpace = (image: SarImage): void => {
    const canvas = element<HTMLCanvasElement>("img-kspace");
    canvas.style.display = "block";
    const context2d = canvas.getContext("2d");
    if (!context2d) return;
    const corners = image.pairs.flatMap(pair => pair.kSupport);
    const cx = corners.reduce((sum, corner) => sum + corner[0], 0) / corners.length;
    const cy = corners.reduce((sum, corner) => sum + corner[1], 0) / corners.length;
    // Patches are often tiny against their separation: draw each enlarged about its own centre.
    const centres = image.pairs.map(pair => [pair.kSupport.reduce((sum, c) => sum + c[0], 0) / 4, pair.kSupport.reduce((sum, c) => sum + c[1], 0) / 4] as const);
    const patchReach = Math.max(1e-9, ...image.pairs.flatMap((pair, index) => pair.kSupport.map(c => Math.hypot(c[0] - centres[index]![0], c[1] - centres[index]![1]))));
    const spread = Math.max(...centres.map(c => Math.max(Math.abs(c[0] - cx), Math.abs(c[1] - cy))));
    const enlarge = Math.max(1, Math.min(1e4, Math.floor(spread * 0.3 / patchReach)));
    const reach = Math.max(1e-6, spread + patchReach * enlarge);
    const size = canvas.width, scale = size * 0.42 / reach;
    context2d.clearRect(0, 0, size, size);
    context2d.strokeStyle = "#c0c0c0";
    context2d.beginPath(); context2d.moveTo(size / 2, 0); context2d.lineTo(size / 2, size); context2d.moveTo(0, size / 2); context2d.lineTo(size, size / 2); context2d.stroke();
    image.pairs.forEach((pair, index) => {
      context2d.fillStyle = `${PAIR_COLOURS[index % PAIR_COLOURS.length]!}55`;
      context2d.strokeStyle = PAIR_COLOURS[index % PAIR_COLOURS.length]!;
      context2d.beginPath();
      const [px, py] = centres[index]!;
      pair.kSupport.forEach((corner, k) => {
        const kx = px + (corner[0] - px) * enlarge, ky = py + (corner[1] - py) * enlarge;
        const x = size / 2 + (kx - cx) * scale, y = size / 2 - (ky - cy) * scale;
        if (k === 0) context2d.moveTo(x, y); else context2d.lineTo(x, y);
      });
      context2d.closePath(); context2d.fill(); context2d.stroke();
    });
    context2d.fillStyle = "#000";
    context2d.font = "9px sans-serif";
    context2d.fillText(`k-space ±${format(reach, 1)} rad/m`, 3, 10);
    if (enlarge > 1) context2d.fillText(`patches drawn ×${enlarge}`, 3, 21);
    image.pairs.forEach((_pair, index) => {
      context2d.fillStyle = PAIR_COLOURS[index % PAIR_COLOURS.length]!;
      context2d.fillText(String(index + 1), size / 2 + (centres[index]![0] - cx) * scale + 4, size / 2 - (centres[index]![1] - cy) * scale - 4);
    });
    context2d.fillStyle = "#000";
    context2d.fillText(`centre ${format(Math.hypot(cx, cy), 0)} rad/m`, 3, size - 4);
  };

  // Where Next Pass moved the clock, said above the pictures of that time.
  let moved = { note: "", timeUnixS: NaN };
  // A target or satellite just picked may move the clock to when one sees the other; nothing else does.
  let seek = false, sought = false, videoNext = false;
  /** A satellite, target or place was just picked: find its pass if it needs one, also when picked while a picture is being made. */
  const seekPass = (): void => { seek = true; sought = false; };
  // A jump stops the clock, so the window's picture stays that of the pass.
  let held = false;
  /** The tab whose picture is showing. */
  let pictured: Mode | null = null;
  const jump = (timeUnixS: number): void => { held ||= context.clockRunning(); context.setSimulationTime(timeUnixS); };
  const run = async (video = false): Promise<void> => {
    if (pendingTimer) { clearTimeout(pendingTimer); pendingTimer = null; }
    if (rendering) { again = !clipping; videoNext ||= video && !clipping; return; }
    rendering = true;
    const button = element<HTMLButtonElement>("btn-img-render");
    button.disabled = true;
    let first = true;
    sought = false;
    try {
      do {
        again = false;
        // Video, asked for while a picture was being made, comes after it.
        const rendered = mode, videoNow = first ? video : videoNext;
        first = videoNext = false;
        status("Rendering…");
        try {
          if (videoNow) await renderClip(); else if (rendered === "optical") await renderOpticalImage(); else if (rendered === "ir") await renderThermalImage(); else if (rendered === "sar") await renderSarImage(); else await renderNeiImage();
          pictured = rendered;
          // Another tab was picked meanwhile: this is not its picture.
          element("img-canvas").classList.toggle("stale", rendered !== mode);
          if (moved.timeUnixS === context.getTimeUnixS() && !videoNow) status(`${moved.note}\n${report.full}`, `${moved.note}\n${report.plain}`);
        } catch (error) {
          if (context.signal.aborted) return;
          // A satellite that cannot see the target just picked waits until it can.
          if (seek && !sought && rendered === mode && error instanceof NotInView) {
            try {
              sought = true;
              nextPass();
              again = true;
            } catch (failure) { status(errorText(failure)); }
            continue;
          }
          status(errorText(error));
          // Another tab's picture is not what this one failed to make.
          if (pictured !== rendered) { const canvas = element<HTMLCanvasElement>("img-canvas"); canvas.getContext("2d")!.clearRect(0, 0, canvas.width, canvas.height); pictured = null; }
        }
        // The tab changed meanwhile: show that sensor's picture, not this one.
        if (mode !== rendered) setMode(mode);
      } while (again);
    } finally {
      rendering = false;
      // A place picked as this picture finished has its own turn coming, and may need its pass found.
      if (!pendingTimer) seek = false;
      button.disabled = false;
    }
  };

  /** Renders once the changes stop coming, as of a slider or the wheel; or at once, for a change that comes alone. */
  const schedule = (waitMs = 200): void => {
    if (pendingTimer) clearTimeout(pendingTimer);
    pendingTimer = setTimeout(() => { pendingTimer = null; if (element("imaging-modal").style.display !== "none" && !clipping) void run(); }, waitMs);
  };

  /** The infrared has a width of its own: this is the one of the two that is not in the field. */
  let wide = false, otherWidth = String(IR_WIDTH_M);
  const setMode = (next: Mode): void => {
    if (mode !== next) element("img-canvas").classList.add("stale");
    mode = next;
    element("img-scene-controls").style.display = next === "nei" ? "none" : "block";
    for (const row of element("imaging-modal").querySelectorAll<HTMLElement>("[data-mode]")) row.hidden = !row.dataset.mode!.split(" ").includes(next);
    if ((next === "ir") !== wide) {
      wide = next === "ir";
      const width = input("img-size"), before = width.value;
      width.value = otherWidth; otherWidth = before;
    }
    element("img-ir-controls").style.display = next === "ir" ? "block" : "none";
    element("img-places").hidden = next === "nei";
    element("img-optical-controls").style.display = next === "optical" ? "block" : "none";
    element("img-sar-controls").style.display = next === "sar" ? "block" : "none";
    element("img-nei-main").style.display = element("img-nei-controls").style.display = next === "nei" ? "block" : "none";
    element("img-kspace").style.display = next === "sar" && lastSar ? "block" : "none";
    // NEI products are already resampled smoothly; ground images show their pixels.
    element("img-canvas").style.imageRendering = next === "nei" ? "auto" : "pixelated";
    populateTargets();
    element<HTMLButtonElement>("btn-img-video").disabled = next === "sar" && !clipping;
    text("btn-img-pass", next === "nei" ? "Next Opportunity" : "Next Pass");
    element("btn-img-pass").title = next === "nei"
      ? "Move the clock to the next closest approach with the target in range, sunlit and seen from its lit side"
      : "Move the clock to the next highest pass of the imaging satellite over the target";
    for (const [id, tab] of [["img-tab-optical", "optical"], ["img-tab-ir", "ir"], ["img-tab-sar", "sar"], ["img-tab-nei", "nei"]] as const) {
      element(id).setAttribute("aria-pressed", String(next === tab));
    }
    showSections();
  };

  const nextOpportunity = (): void => {
    const observer = select("img-nei-observer").value, target = select("img-nei-target").value;
    if (!observer || !target) throw new Error("Pick an observer and a target first.");
    const maxRangeM = readNumber("img-nei-max-range") * 1000;
    const found = findNeiOpportunity(mission(), observer, target, context.getTimeUnixS(), { maxRangeM });
    if (!found) throw new Error(`No time in the next three days with the target within ${format(maxRangeM / 1000, 0)} km, sunlit and in view. Raise Max range.`);
    jump(found.timeUnixS);
    context.requestDraw();
    populate();
    const g = found.geometry;
    status([
      `Clock moved to the next opportunity: ${utc(found.timeUnixS).slice(0, 19)}Z`,
      `Closest approach ${format(found.rangeM / 1000, 1)} km (window ${utc(found.startUnixS).slice(11, 19)}–${utc(found.endUnixS).slice(11, 19)}Z within ${format(maxRangeM / 1000, 0)} km)`,
      `GSD at the default telescope ${format(g.gsdM * 100, 1)} cm, Sun ${deg(g.sunElevationAtTargetRad)}° up, phase ${deg(g.phaseAngleRad, 0)}°, background ${g.background}. Press Render.`,
    ].join("\n"));
  };

  /** The mission with a typed place added as a station, for predicting passes over it; the scenario itself is untouched. */
  const withPlace = (base: Mission, place: { id: string; name: string; position: GeodeticPosition }): Mission => {
    if (place.id !== ANY_PLACE) return base;
    const station = { id: ANY_PLACE, name: place.name, position: { ...place.position, minimumElevationRad: 20 * DEG_TO_RAD } } as GroundAsset;
    return { ...base, stations: [...base.stations, station] };
  };

  /** A satellite's next pass over the target that makes a good picture, or else its next one. */
  const passOf = (satelliteId: string, startUnixS: number, durationS: number) => {
    const base = mission(), at = aim(), place = { ...placeOf(base, at, context.getTimeUnixS()), name: at.targetName };
    const windows = predictContacts(withPlace(base, place), satelliteId, at.targetId, { startUnixS, durationS, stepS: 30 });
    // Radar smears range out when it looks nearly straight down, and by day the camera sees the ground itself rather than its lamps: other passes are passed over.
    const sunUp = (timeUnixS: number): boolean => {
      try { return opticalViewFromMission(base, { center: place.position }, satelliteId, timeUnixS).illumination.sunLocal[2] > Math.sin(8 * DEG_TO_RAD); } catch { return true; }
    };
    const wanted = mode === "sar" ? (window: typeof windows[number]) => window.maxElevationRad < MOST_SAR_ELEVATION_RAD
      // Things are as warm by night.
      : mode === "ir" || select("img-opt-exposure").value === "night" || input("img-opt-sun-override").checked ? () => true : (window: typeof windows[number]) => sunUp(window.timeOfMaxElevationUnixS);
    const usable = windows.findIndex(wanted), skipped = Math.max(0, usable);
    return { best: windows[skipped], skipped, usable };
  };

  /** Gives the target the satellite that passes it first, high enough to see it well, and moves the clock there. */
  const firstToPass = (): void => {
    const satellites = earthSatellites(), step = Math.max(1, Math.ceil(satellites.length / MOST_CANDIDATES)), field = satelliteField();
    if (satellites.length === 0) throw new Error("Add a satellite first.");
    let found: { satelliteId: string; name: string; timeUnixS: number; elevationRad: number; score: number } | null = null;
    for (let index = 0; index < satellites.length; index += step) {
      const { id, name } = satellites[index]!;
      let pass: ReturnType<typeof passOf>;
      try { pass = passOf(id, context.getTimeUnixS(), 86400); } catch { continue; }
      if (!pass.best) continue;
      // A low pass or a dark one is worth waiting past.
      const { timeOfMaxElevationUnixS: timeUnixS, maxElevationRad: elevationRad } = pass.best;
      const score = timeUnixS + (elevationRad < 35 * DEG_TO_RAD ? 6 * 3600 : 0) + (pass.usable < 0 ? 5 * 86400 : 0);
      if (!found || score < found.score) found = { satelliteId: id, name, timeUnixS, elevationRad, score };
    }
    if (!found) throw new Error("No satellite passes this place in the next day.");
    select(field).value = found.satelliteId;
    populateReceivers();
    jump(found.timeUnixS);
    context.requestDraw();
    moved = { note: `${found.name}: ${utc(found.timeUnixS).slice(0, 19)}Z, ${deg(found.elevationRad)}° max elevation.`, timeUnixS: context.getTimeUnixS() };
  };

  /** Images a place from whichever satellite gets there first. */
  const goTo = (place: string, sizeM?: number): void => {
    if (mode === "nei") setMode("optical");
    select("img-target").value = ANY_PLACE;
    input("img-place").value = place;
    if (sizeM) input("img-size").value = String(sizeM * (mode === "ir" ? IR_WIDER : 1));
    if (select("img-scene").value !== "map") select("img-scene").value = "map";
    showPlaceRow();
    seek = false;
    firstToPass();
    schedule(0);
  };

  const nextPass = (): void => {
    if (mode === "nei") { nextOpportunity(); return; }
    const satelliteId = imagingSatelliteId();
    if (!satelliteId || !select("img-target").value) throw new Error("Pick a target and a satellite first.");
    const { best, skipped, usable } = passOf(satelliteId, context.getTimeUnixS() + 60, 2 * 86400);
    if (!best) throw new Error("No pass above the target's elevation mask in the next two days.");
    const why = skipped > 0 ? ` Skipped ${skipped} ${mode === "sar" ? "nearly overhead" : "night"} pass${skipped > 1 ? "es" : ""}.`
      : usable < 0 ? (mode === "sar" ? " Nearly overhead." : " Sun down.") : "";
    jump(best.timeOfMaxElevationUnixS);
    context.requestDraw();
    populate();
    status(`Clock moved to the next pass: ${utc(best.timeOfMaxElevationUnixS).slice(0, 19)}Z, ${deg(best.maxElevationRad)}° max elevation.${why}`);
    moved = { note: report.full, timeUnixS: context.getTimeUnixS() };
  };

  const saveBlob = (blob: Blob, extension: string): void => {
    const named = mode !== "nei" && select("img-target").value === ANY_PLACE ? input("img-place").value : (mode === "nei" ? select("img-nei-target") : select("img-target")).selectedOptions[0]?.textContent ?? "target";
    const stamp = utc(clip?.times[0] ?? context.getTimeUnixS()).slice(0, 19).replace(/[:]/g, "");
    const link = document.createElement("a");
    link.href = URL.createObjectURL(blob);
    link.download = `sim95-${mode}-${named.replace(/[^\w-]+/g, "_")}-${stamp}.${extension}`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 1000);
  };

  /** Plays the clip through once into a recorder. */
  const saveVideo = async (from: Clip): Promise<void> => {
    const type = ["video/mp4", "video/webm"].find(item => typeof MediaRecorder !== "undefined" && MediaRecorder.isTypeSupported(item));
    if (!type) throw new Error("This browser cannot record video.");
    play(false);
    const button = element<HTMLButtonElement>("btn-img-save"), before = report;
    button.disabled = true;
    try {
      const recorder = new MediaRecorder(element<HTMLCanvasElement>("img-canvas").captureStream(), { mimeType: type, videoBitsPerSecond: 8e6 }), parts: Blob[] = [];
      recorder.addEventListener("dataavailable", event => { if (event.data.size > 0) parts.push(event.data); });
      const stopped = new Promise(resolve => recorder.addEventListener("stop", resolve, { once: true }));
      recorder.start();
      for (let index = 0; index < from.frames.length && clip === from; index += 1) {
        showFrame(index);
        status(`Saving frame ${index + 1} of ${from.frames.length}…`);
        await new Promise(resolve => setTimeout(resolve, 1000 / from.fps));
      }
      recorder.stop();
      await stopped;
      if (clip === from) saveBlob(new Blob(parts, { type }), type === "video/mp4" ? "mp4" : "webm");
    } finally {
      button.disabled = false;
      status(before.full, before.plain);
      play(true);
    }
  };

  const save = (): void => {
    if (clipping) throw new Error("Wait for the video, or press Stop.");
    if (clip) { saveVideo(clip).catch(error => status(errorText(error))); return; }
    element<HTMLCanvasElement>("img-canvas").toBlob(blob => { if (blob) saveBlob(blob, "png"); }, "image/png");
  };

  const attempt = (action: () => void) => () => { try { action(); } catch (error) { status(errorText(error)); } };
  const on = (id: string, event: string, action: () => void) => element(id).addEventListener(event, attempt(action), eventOptions);

  setFewer(isSimple());
  document.addEventListener(DETAIL_LEVEL_EVENT, () => setFewer(isSimple()), eventOptions);
  on("btn-img-more", "click", () => setFewer(!fewer()));
  let offered: string | null = null;
  const show = (): void => {
    populate();
    setMode(mode);
    openModal("imaging-modal");
    schedule(0);
  };

  // Every field of the window by id, but the video's and what only changes the picture's display.
  const fieldNodes = (): (HTMLInputElement | HTMLSelectElement)[] => [...element("imaging-modal").querySelectorAll<HTMLInputElement | HTMLSelectElement>("input[id]:not([type=file]), select[id]")].filter(node => node.id !== "img-frame");
  const isBox = (node: Element): node is HTMLInputElement => node instanceof HTMLInputElement && node.type === "checkbox";
  const liveView = (): LiveView => {
    const at = aim(), shot: Shot = { ...at, ground: ground(), optical: mode === "optical" ? opticalShot() : null, thermal: mode === "ir" ? thermalShot() : null, sar: mode === "sar" ? sarShot() : null, nei: mode === "nei" ? { model: neiModel(), settings: neiSettings() } : null };
    if (!at.satelliteId || !at.targetId) throw new Error(mode === "nei" ? "NEI needs two satellites in the scenario: an observer and a target." : "Add a satellite first.");
    if (at.targetId === ANY_PLACE) placeOf(mission(), at, context.getTimeUnixS());
    return { shot, fields: Object.fromEntries(fieldNodes().map(node => [node.id, isBox(node) ? node.checked : node.value])) };
  };
  const reopen = ({ shot, fields }: LiveView): void => {
    setMode(shot.mode);
    populate();
    // The satellite first: the targets offered depend on it.
    select(satelliteField()).value = shot.satelliteId;
    if (mode === "nei") populateNei(); else { populateTargets(); populateReceivers(); }
    for (const node of fieldNodes()) {
      const value = fields[node.id];
      if (typeof value === "boolean") { if (isBox(node)) node.checked = value; } else if (value !== undefined) node.value = value;
    }
    for (const box of element("img-sar-receivers").querySelectorAll<HTMLInputElement>("input")) if (shot.sar) box.checked = shot.sar.receiverIds.includes(box.value);
    showSun();
    showObjRow();
    showFov();
    show();
  };
  // The clock runs on, if it ran, once the window makes way for the 3D view and its live views.
  const watch = new MutationObserver(() => {
    if (!held || element("imaging-modal").style.display !== "none") return;
    held = false;
    context.resumeClock();
  });
  watch.observe(element("imaging-modal"), { attributeFilter: ["style"] });
  context.signal.addEventListener("abort", () => watch.disconnect(), { once: true });
  const views = new LiveViews(context, { open: reopen, busy: () => rendering });
  const minimize = (): void => {
    views.add(liveView(), element("img-canvas").getBoundingClientRect());
    clipping?.abort();
    play(false);
    element("imaging-modal").style.display = "none";
  };
  on("imaging-modal-minimize", "click", minimize);
  on("btn-img-live", "click", minimize);
  // From a satellite's or a station's own menu.
  context.registerAction("satellite-live-view", () => {
    const { satelliteId } = context.getSelection();
    try {
      if (!satelliteId || !earthSatellites().some(item => item.id === satelliteId)) throw new Error("Imagery is of the Earth: pick a satellite that orbits it.");
      const kinds = kindsOf(satelliteId);
      setMode(kinds.length > 0 && !kinds.includes("optical") && kinds.includes("ir") ? "ir" : "optical");
      populate();
      select("img-opt-sat").value = satelliteId;
      populateTargets();
      // The first sensor of the kind that is wanted, or the first.
      const suits = sensorsOf(satelliteId).find(sensor => sensor.payload && MODE_OF[sensor.payload.type] === mode);
      select("img-target").value = suits ? `${BORESIGHT}${suits.id}` : [...select("img-target").options].find(option => option.value.startsWith(BORESIGHT))!.value;
      showPlaceRow();
      fitPayload();
      views.add(liveView());
    } catch (error) { context.report(errorText(error)); }
  });
  context.registerAction("station-image", () => {
    const { stationId } = context.getSelection();
    if (mode === "nei") mode = "optical";
    populate();
    if (stationId && earthStations().some(item => item.id === stationId)) select("img-target").value = stationId;
    show();
  });
  context.registerAction("place-image", () => {
    const { latitudeRad, longitudeRad } = element("context-menu").dataset;
    if (latitudeRad === undefined || longitudeRad === undefined) return;
    populate();
    if (mode === "nei") mode = "optical";
    show();
    try { goTo(`${(Number(latitudeRad) / DEG_TO_RAD).toFixed(4)}, ${(Number(longitudeRad) / DEG_TO_RAD).toFixed(4)}`); } catch (error) { status(errorText(error)); }
  });
  element("img-places").replaceChildren(...PLACES.map(({ name, place, sizeM }) => {
    const button = document.createElement("button");
    button.type = "button"; button.className = "btn"; button.textContent = name; button.dataset.place = place;
    button.setAttribute("aria-pressed", "false");
    button.addEventListener("click", attempt(() => goTo(place, sizeM)));
    return button;
  }));

  // Light and weather set the finer fields under More options; changing one of those makes them "Custom".
  const SUN_FIELDS = ["img-opt-sun-override", "img-opt-sun-el", "img-opt-sun-az", "img-opt-exposure", "img-opt-integration"], AIR_FIELDS = ["img-opt-visibility", "img-opt-cloud", "img-opt-wind"];
  const showSun = (): void => {
    const own = input("img-opt-sun-override").checked;
    input("img-opt-integration").disabled = select("img-opt-exposure").value !== "set";
    input("img-opt-sun-el").disabled = input("img-opt-sun-az").disabled = !own;
    text("img-opt-sun-el-value", `${input("img-opt-sun-el").value}°`);
    text("img-opt-sun-az-value", `${input("img-opt-sun-az").value}°`);
  };
  on("img-light", "change", () => {
    const light = LIGHTS[select("img-light").value];
    input("img-opt-sun-override").checked = Boolean(light);
    if (light) input("img-opt-sun-el").value = String(light.sunDeg);
    select("img-opt-exposure").value = light?.exposure ?? "light";
    showSun();
  });
  on("img-weather", "change", () => {
    const weather = WEATHERS[select("img-weather").value];
    if (weather) AIR_FIELDS.forEach((id, index) => { input(id).value = String(weather[index]); });
  });
  for (const id of SUN_FIELDS) on(id, "change", () => { select("img-light").value = "custom"; showSun(); });
  on("img-sensor-fov", "change", showFov);
  for (const id of AIR_FIELDS) on(id, "change", () => { select("img-weather").value = "custom"; });

  // The picture itself: drag to move over the ground, scroll to zoom.
  const picture = element<HTMLCanvasElement>("img-canvas");
  const movable = (): boolean => mode !== "nei" && select("img-scene").value === "map" && !clip && !clipping;
  /** The ground now shown: its middle, and its width. */
  const shownGround = () => { const at = aim(), place = placeOf(mission(), at, context.getTimeUnixS()); return { position: place.position, sizeM: at.sensorFov && lastLook && place.viewM ? place.viewM.widthM : sceneSizeM(at, place, WIDEST_PHOTO_M) }; };
  /** What the thermal camera reads under the pointer. */
  const readTemperature = (event: PointerEvent): void => {
    if (!lastThermal || !thermalShown || clip) return;
    const { image: { width, height, brightnessK } } = lastThermal, box = picture.getBoundingClientRect(), scale = Math.min(box.width / width, box.height / height);
    const x = Math.floor((event.clientX - box.left - (box.width - width * scale) / 2) / scale), y = Math.floor((event.clientY - box.top - (box.height - height * scale) / 2) / scale);
    text("img-ir-readout", x >= 0 && y >= 0 && x < width && y < height ? `Here: ${celsius(brightnessK[y * width + x]!)} °C` : "");
  };
  picture.addEventListener("pointerleave", () => text("img-ir-readout", ""), eventOptions);
  let grip: { x: number; y: number; dx: number; dy: number } | null = null;
  picture.addEventListener("pointermove", event => {
    picture.classList.toggle("movable", movable());
    readTemperature(event);
    if (!grip) return;
    grip.dx = event.clientX - grip.x; grip.dy = event.clientY - grip.y;
    picture.style.transform = `translate(${grip.dx}px, ${grip.dy}px)`;
  }, eventOptions);
  picture.addEventListener("pointerdown", event => {
    if (event.button !== 0 || !movable()) return;
    grip = { x: event.clientX, y: event.clientY, dx: 0, dy: 0 };
    picture.setPointerCapture(event.pointerId);
  }, eventOptions);
  picture.addEventListener("pointercancel", () => { grip = null; picture.style.transform = ""; }, eventOptions);
  picture.addEventListener("pointerup", attempt(() => {
    const held = grip;
    grip = null;
    if (!held || Math.hypot(held.dx, held.dy) < 4) { picture.style.transform = ""; return; }
    const { position, sizeM } = shownGround(), metres = sizeM / picture.width / Math.min(picture.clientWidth / picture.width, picture.clientHeight / picture.height);
    // The ground goes with the pointer: straight across a map, foreshortened in the camera's own view.
    const look = lastLook, [east, north] = look ? framedGround(look, -held.dx * metres, held.dy * metres) : [-held.dx * metres, held.dy * metres];
    const degrees = 1 / 6_371_000 / DEG_TO_RAD;
    const latitude = Math.max(-84, Math.min(84, position.latitudeRad / DEG_TO_RAD + north * degrees)), longitude = position.longitudeRad / DEG_TO_RAD + east * degrees / Math.cos(position.latitudeRad);
    select("img-target").value = ANY_PLACE;
    input("img-place").value = `${latitude.toFixed(5)}, ${(((longitude + 180) % 360 + 360) % 360 - 180).toFixed(5)}`;
    showPlaceRow();
    schedule(0);
  }), eventOptions);
  picture.addEventListener("wheel", event => {
    if (!movable()) return;
    event.preventDefault();
    const field = input("img-size"), matched = aim().sensorFov, before = matched ? shownGround().sizeM : Number(field.value) || 800;
    // Zooming is choosing another width than the sensor's.
    if (matched) { input("img-sensor-fov").checked = false; showFov(); }
    const next = Math.min(Number(field.max), Math.max(Number(field.min), before * Math.exp(Math.max(-60, Math.min(60, event.deltaY)) * 0.004)));
    field.value = String(Math.round(next / 10) * 10);
    picture.style.transform = `scale(${(matched ? before : Number(picture.dataset.sizeM) || before) / next})`;
    schedule();
  }, { signal: context.signal, passive: false });

  // Before the pictures are asked for.
  for (const kind of ["input", "change"]) element("img-setup").addEventListener(kind, showDerived, eventOptions);
  showDerived();
  // Any change renders again, but for the video's settings and what is only display.
  element("imaging-modal").addEventListener("change", event => {
    const node = event.target;
    if (node instanceof HTMLElement && !/^img-(video-|frame$|nei-upsample|nei-obj-file|nei-max-range|opt-stretch|ir-(palette|auto|min|max|event-marks)$|sar-(show|min|max)$)/.test(node.id)) {
      if (/^img-(opt-sat|sar-tx|target|place)$/.test(node.id)) seekPass();
      // Arrow keys and the wheel step a number many times.
      schedule(node instanceof HTMLInputElement && node.type === "number" ? undefined : 0);
    }
  }, eventOptions);

  context.registerAction("open-imaging", () => {
    // The satellite last picked in the scenario, if it was picked since.
    const { satelliteId } = context.getSelection(), opened = select("img-target").value !== "";
    if (satelliteId && satelliteId !== offered && earthSatellites().some(item => item.id === satelliteId)) {
      options("img-opt-sat", earthSatellites(), satelliteId);
      offered = satelliteId;
      populateTargets();
      if (kindsOf(satelliteId).length > 0) followPayload();
    }
    show();
    // The first time, Simple starts with a picture of the scenario's ground target if the satellite has no sensor to look through.
    const stations = earthStations();
    if (opened || !fewer() || mode === "nei" || stations.length === 0 || select("img-target").value !== BORESIGHT) return;
    select("img-target").value = preferred(stations, "", /target/i) ?? stations[0]!.id;
    showPlaceRow();
    try { firstToPass(); } catch { populateTargets(); }
  });
  // Getting Started: straight to a picture of the scenario's target, on the camera's next pass over it.
  context.registerAction("image-target", () => {
    setMode("optical");
    populate();
    const stations = earthStations();
    select("img-target").value = preferred(stations, "", /target/i) ?? stations[0]?.id ?? "";
    show();
    showPlaceRow();
    try { nextPass(); } catch (error) { status(errorText(error)); }
  });
  /** The camera and the radar look from the same satellite at the same place. */
  const toGround = (next: "optical" | "ir" | "sar"): void => {
    const was = mode;
    if (mode !== "nei" && mode !== next) {
      const satelliteId = imagingSatelliteId(), field = next === "sar" ? "img-sar-tx" : "img-opt-sat";
      if ([...select(field).options].some(option => option.value === satelliteId)) select(field).value = satelliteId;
      seekPass();
    }
    // A satellite whose sensors are all of other kinds gives way to one that has the right one.
    const satellites = earthSatellites(), kinds = kindsOf(select("img-opt-sat").value), better = next !== "sar" && was !== next && !kinds.includes(next) && (kinds.length > 0 || next === "ir")
      ? satellites.find(item => kindsOf(item.id).includes(next))?.id ?? (next === "optical" ? preferred(satellites.filter(item => kindsOf(item.id).length === 0), "", /optical|imager|camera/i) : undefined) : undefined;
    if (better) select("img-opt-sat").value = better;
    setMode(next);
    if (better) populateTargets();
    if (next !== "sar") pickSensor();
    populateReceivers();
    schedule(0);
  };
  on("img-tab-optical", "click", () => toGround("optical"));
  on("img-tab-ir", "click", () => toGround("ir"));
  on("img-tab-sar", "click", () => toGround("sar"));
  on("img-tab-nei", "click", () => { setMode("nei"); schedule(0); });
  on("img-nei-observer", "change", populateNei);
  on("img-nei-target", "change", defaultNeiModel);
  on("img-nei-model", "change", showObjRow);
  element("img-nei-obj-file").addEventListener("change", () => { void loadObj(); }, eventOptions);
  on("img-nei-upsample", "change", drawNei);
  on("btn-img-nei-obj", "click", () => {
    const model = neiModel();
    const name = (select("img-nei-target").selectedOptions[0]?.textContent ?? "target").replace(/[^\w-]+/g, "_");
    download(`sim95-nei-${model.kind === "spaceplane" ? "spaceplane" : name}.obj`, meshToObj(neiModelMesh(model)), "text/plain");
  });
  on("btn-img-render", "click", () => { populate(); void run(); });
  on("btn-img-video", "click", () => { if (clipping) clipping.abort(); else { populate(); void run(true); } });
  on("btn-img-play", "click", () => play(!playing));
  on("img-frame", "input", () => { play(false); showFrame(Number(input("img-frame").value)); });
  on("btn-img-pass", "click", () => { nextPass(); void run(); });
  on("btn-img-save", "click", save);
  on("img-sar-tx", "change", () => { populateTargets(); populateReceivers(); });
  on("img-opt-sat", "change", () => { populateTargets(); followPayload(); });
  on("img-ir-band", "change", () => { const band = select("img-ir-band").value as ThermalBand; fillThermal(USUAL_CAMERAS[band], DEFAULT_THERMAL_SENSORS[band]); showDerived(); });
  for (const id of ["img-ir-palette", "img-ir-auto", "img-ir-min", "img-ir-max", "img-ir-event-marks"]) on(id, "change", () => {
    if (id === "img-ir-min" || id === "img-ir-max") input("img-ir-auto").checked = false;
    if (mode === "ir" && !clip) drawThermal();
  });
  on("img-place", "change", markPlaces);
  on("img-target", "change", () => { populateReceivers(); showPlaceRow(); if (sensorChosen()) followPayload(); });
  on("img-scene", "change", showPlaceRow);
  input("img-place").addEventListener("keydown", event => { if (event.key === "Enter") { seekPass(); schedule(0); } }, eventOptions);
  on("img-sar-show", "change", drawSar);
  on("img-sar-min", "change", drawSar);
  on("img-sar-max", "change", drawSar);
  for (const [id, label] of [["img-opt-sun-el", "img-opt-sun-el-value"], ["img-opt-sun-az", "img-opt-sun-az-value"]] as const) {
    on(id, "input", () => { text(label, `${input(id).value}°`); schedule(); });
  }
  // The stretch is only for display: no need to render again.
  on("img-opt-stretch", "change", () => { if (mode === "optical" && !clip) drawOptical(); });
  context.subscribe(event => {
    if (event === "mission" && element("imaging-modal").style.display !== "none") populate();
  });
}
