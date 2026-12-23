// The Orbits screensaver: a wireframe Earth drifting about a black screen with satellites round it.
const COLOURS = ["#00ffff", "#ff00ff", "#ffff00", "#00ff00", "#ff4040", "#ffffff", "#6080ff"] as const;
const WAKES = ["pointerdown", "pointermove", "keydown", "wheel", "touchstart"] as const;
const TILT = 0.4;

let stop: (() => void) | null = null;

export function startScreensaver(): void {
  if (stop) return;
  const canvas = document.createElement("canvas"), pen = canvas.getContext("2d")!;
  canvas.id = "screensaver";
  canvas.setAttribute("aria-label", "Screensaver");
  document.body.append(canvas);
  const events = new AbortController(), startedMs = performance.now();
  const stars = Array.from({ length: 220 }, () => [Math.random(), Math.random(), Math.random()] as const);
  const orbits = COLOURS.map((colour, k) => ({ colour, size: 1.35 + k * 0.2, inclination: 0.3 + (k * 1.1) % 2.6, node: k * 2.4, phase: k * 1.7, trail: 1.6 + (k % 3) * 0.5 }));
  const calm = matchMedia("(prefers-reduced-motion: reduce)").matches ? 0.15 : 1;
  let frame = 0, moved: { x: number; y: number } | null = null;

  /** Turns a point about the poles and tips it towards the viewer: across, down, and depth (positive is nearer). */
  const project = (x: number, y: number, z: number, spin: number): readonly [number, number, number] => {
    const across = x * Math.cos(spin) - y * Math.sin(spin), away = x * Math.sin(spin) + y * Math.cos(spin);
    return [across, -(z * Math.cos(TILT) - away * Math.sin(TILT)), -(away * Math.cos(TILT) + z * Math.sin(TILT))];
  };
  const bounce = (value: number, span: number): number => { const at = value % (2 * span); return at < span ? at : 2 * span - at; };

  const draw = (nowMs: number): void => {
    frame = requestAnimationFrame(draw);
    const t = (nowMs - startedMs) / 1000 * calm;
    if (canvas.width !== innerWidth || canvas.height !== innerHeight) { canvas.width = innerWidth; canvas.height = innerHeight; }
    const { width, height } = canvas, radius = Math.min(width, height) * 0.13, reach = radius * 2.7;
    pen.fillStyle = "#000";
    pen.fillRect(0, 0, width, height);
    for (const [x, y, light] of stars) {
      pen.fillStyle = light > 0.85 ? "#fff" : light > 0.5 ? "#c0c0c0" : "#808080";
      pen.fillRect(Math.floor(x * width), Math.floor(y * height), light > 0.95 ? 2 : 1, light > 0.95 ? 2 : 1);
    }
    const spanX = Math.max(1, width - 2 * reach), spanY = Math.max(1, height - 2 * reach);
    const x0 = (width - spanX) / 2 + bounce(spanX * 0.3 + t * 38, spanX), y0 = (height - spanY) / 2 + bounce(spanY * 0.4 + t * 27, spanY);

    const satellites = (near: boolean): void => {
      for (const { colour, size, inclination, node, phase, trail } of orbits) {
        const at = (angle: number) => project(Math.cos(angle) * size, Math.sin(angle) * Math.cos(inclination) * size, Math.sin(angle) * Math.sin(inclination) * size, node + t * 0.05);
        const now = phase + t * 1.5 / size ** 1.5;
        let last = at(now);
        pen.strokeStyle = colour;
        pen.lineWidth = 2;
        for (let k = 1; k <= 40; k += 1) {
          const next = at(now - trail * k / 40);
          if (next[2] >= 0 === near) {
            pen.globalAlpha = (1 - k / 41) ** 1.4;
            pen.beginPath();
            pen.moveTo(x0 + last[0] * radius, y0 + last[1] * radius);
            pen.lineTo(x0 + next[0] * radius, y0 + next[1] * radius);
            pen.stroke();
          }
          last = next;
        }
        pen.globalAlpha = 1;
        const [x, y, depth] = at(now);
        if (depth >= 0 !== near) continue;
        pen.fillStyle = "#fff";
        pen.fillRect(Math.round(x0 + x * radius) - 2, Math.round(y0 + y * radius) - 2, 5, 5);
      }
    };
    satellites(false);
    pen.fillStyle = "#000040";
    pen.beginPath();
    pen.arc(x0, y0, radius, 0, 2 * Math.PI);
    pen.fill();
    pen.lineWidth = 1;
    /** One line of the grid, on the near side only. */
    const line = (point: (u: number) => readonly [number, number, number]): void => {
      pen.beginPath();
      let drawing = false;
      for (let k = 0; k <= 60; k += 1) {
        const [x, y, depth] = point(k / 60);
        if (depth < 0) { drawing = false; continue; }
        if (drawing) pen.lineTo(x0 + x * radius, y0 + y * radius); else pen.moveTo(x0 + x * radius, y0 + y * radius);
        drawing = true;
      }
      pen.stroke();
    };
    pen.strokeStyle = "#00a8a8";
    for (let k = 0; k < 12; k += 1) line(u => { const latitude = (u - 0.5) * Math.PI, longitude = k * Math.PI / 6; return project(Math.cos(latitude) * Math.cos(longitude), Math.cos(latitude) * Math.sin(longitude), Math.sin(latitude), t * 0.35); });
    for (let k = -2; k <= 2; k += 1) line(u => { const latitude = k * Math.PI / 6, longitude = u * 2 * Math.PI; return project(Math.cos(latitude) * Math.cos(longitude), Math.cos(latitude) * Math.sin(longitude), Math.sin(latitude), t * 0.35); });
    pen.strokeStyle = "#00ffff";
    pen.beginPath();
    pen.arc(x0, y0, radius, 0, 2 * Math.PI);
    pen.stroke();
    satellites(true);
  };

  stop = () => { cancelAnimationFrame(frame); events.abort(); canvas.remove(); stop = null; };
  const wake = (event: Event): void => {
    // The keystroke or click that wakes the screen does nothing else.
    event.stopImmediatePropagation();
    if (event.cancelable) event.preventDefault();
    if (event.type === "pointermove") {
      // The hand leaving the mouse after the menu click is not a wake.
      const { clientX: x, clientY: y } = event as PointerEvent;
      if (performance.now() - startedMs < 800 || !moved) { moved = { x, y }; return; }
      if (Math.hypot(x - moved.x, y - moved.y) < 6) return;
    }
    stop?.();
  };
  for (const type of WAKES) window.addEventListener(type, wake, { signal: events.signal, capture: true, passive: false });
  draw(startedMs);
}

/** Starts the screensaver after `idleMs` without anyone at the controls, while `ready` allows it. */
export function screensaverWhenIdle(idleMs: number, ready: () => boolean, signal: AbortSignal): void {
  let timer = 0, setMs = 0;
  const wait = (): void => {
    setMs = performance.now();
    clearTimeout(timer);
    timer = window.setTimeout(() => { if (ready()) startScreensaver(); wait(); }, idleMs);
  };
  for (const type of WAKES) window.addEventListener(type, () => { if (performance.now() - setMs > 1000) wait(); }, { signal, capture: true, passive: true });
  signal.addEventListener("abort", () => { clearTimeout(timer); stop?.(); }, { once: true });
  wait();
}
