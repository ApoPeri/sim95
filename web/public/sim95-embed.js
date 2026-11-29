/*
 * sim95 embed loader. Add to any page:
 *
 *   <script src="https://your-sim-host/sim95-embed.js" defer></script>
 *   <div data-sim95-scenario="studies/my-study.json" data-case="baseline" data-height="480"></div>
 *   <div data-sim95-cinematic="films/pass.json" data-height="480"></div>
 *
 * Each such element gets an iframe running the simulator on that scenario, and a controller at
 * element.sim95 (also returned by Sim95.embed). See docs/embedding.md.
 */
(function () {
  "use strict";
  var script = document.currentScript;
  var simulatorUrl = new URL("index.html", script ? script.src : location.href);
  var OPTIONS = { case: "case", t: "t", rate: "rate", play: "play", follow: "follow", select: "select", title: "title", controls: "controls", params: "params" };

  function embed(target, options) {
    var element = typeof target === "string" ? document.querySelector(target) : target;
    if (!element) throw new Error("Sim95.embed: no element " + target);
    options = options || {};
    if (!options.scenario && !options.cinematic) throw new Error("Sim95.embed: a scenario or cinematic URL is required");

    var src = new URL(simulatorUrl.href);
    src.searchParams.set("embed", "1");
    // Resolve against this page, so a host page can point at its own scenario and script files.
    if (options.scenario) src.searchParams.set("scenario", new URL(options.scenario, location.href).href);
    if (options.cinematic) src.searchParams.set("cinematic", new URL(options.cinematic, location.href).href);
    // The frame then accepts commands only from this page's origin (a file:// page has none to name).
    if (location.origin !== "null") src.searchParams.set("origin", location.origin);
    Object.keys(OPTIONS).forEach(function (key) {
      var value = options[key];
      if (value !== undefined && value !== null && value !== "") src.searchParams.set(OPTIONS[key], String(value === true ? 1 : value === false ? 0 : value));
    });
    // Study parameters to start with: { sats: 24, fov: 2.5 } becomes param.sats=24&param.fov=2.5.
    var parameters = options.parameters || {};
    Object.keys(parameters).forEach(function (id) {
      var value = parameters[id];
      if (value !== undefined) src.searchParams.set("param." + id, typeof value === "string" ? value : JSON.stringify(value));
    });

    var frame = document.createElement("iframe");
    frame.src = src.href;
    frame.title = options.label || "Orbit simulation";
    frame.loading = options.lazy === false ? "eager" : "lazy";
    frame.allow = "fullscreen";
    frame.style.cssText = "display:block;width:100%;border:0;background:#000;height:" + (typeof options.height === "number" ? options.height + "px" : options.height || "480px");
    element.replaceChildren(frame);

    var listeners = {};
    var state = null;
    var queue = [];
    function emit(kind, data) { (listeners[kind] || []).slice().forEach(function (fn) { fn(data); }); }
    function send(message) {
      if (state) frame.contentWindow.postMessage(message, simulatorUrl.origin);
      else queue.push(message);
    }
    window.addEventListener("message", function (event) {
      if (event.source !== frame.contentWindow || event.origin !== simulatorUrl.origin) return;
      var data = event.data;
      if (!data || typeof data.sim95 !== "string") return;
      if (data.sim95 === "error") { emit("error", data); return; }
      state = data;
      if (data.sim95 === "ready") { var pending = queue; queue = []; pending.forEach(send); emit("ready", data); }
      emit("state", data);
    });

    var controller = {
      iframe: frame,
      /** The latest state the simulator reported: name, t, playing, activeCase, cases, parameters, events, cinematic. */
      get state() { return state; },
      play: function () { send({ sim95: "play" }); },
      pause: function () { send({ sim95: "pause" }); },
      /** Moves the clock to t seconds after the scenario epoch. */
      seek: function (t) { send({ sim95: "seek", t: Number(t) }); },
      setRate: function (rate) { send({ sim95: "rate", rate: Number(rate) }); },
      /** Shows a study case by id; null shows the base scenario. */
      setCase: function (id) { send({ sim95: "case", id: id }); },
      /** Sets a study parameter by id, in the parameter's units; null goes back to the scenario's own value. */
      setParam: function (id, value) { send({ sim95: "param", id: id, value: value === undefined ? null : value }); },
      follow: function (id) { send({ sim95: "follow", id: id }); },
      select: function (id) { send({ sim95: "select", id: id }); },
      /** Plays a cinematic: a script URL (resolved against this page) or the script object itself. */
      playCinematic: function (script) {
        send(typeof script === "string" ? { sim95: "cinematic", url: new URL(script, location.href).href } : { sim95: "cinematic", script: script });
      },
      stopCinematic: function () { send({ sim95: "stopCinematic" }); },
      /** on("ready" | "state" | "error", fn); returns a function that removes the listener. */
      on: function (kind, fn) {
        (listeners[kind] = listeners[kind] || []).push(fn);
        if (kind === "ready" && state) fn(state);
        return function () { listeners[kind] = (listeners[kind] || []).filter(function (item) { return item !== fn; }); };
      },
    };
    Object.defineProperty(element, "sim95", { value: controller, configurable: true });
    return controller;
  }

  function fromAttributes(element) {
    if (Object.prototype.hasOwnProperty.call(element, "sim95")) return element.sim95;
    var options = { scenario: element.getAttribute("data-sim95-scenario"), cinematic: element.getAttribute("data-sim95-cinematic") };
    Object.keys(OPTIONS).forEach(function (key) {
      var value = element.getAttribute("data-" + key);
      if (value !== null) options[key] = value;
    });
    // data-param-<id>="value": a study parameter to start with. Numbers and true/false are read as such.
    Array.prototype.forEach.call(element.attributes, function (attribute) {
      if (attribute.name.indexOf("data-param-") !== 0) return;
      var value = attribute.value;
      try { value = JSON.parse(value); } catch (error) { /* plain text */ }
      (options.parameters = options.parameters || {})[attribute.name.slice("data-param-".length)] = value;
    });
    ["height", "label"].forEach(function (key) {
      var value = element.getAttribute("data-" + key);
      if (value !== null) options[key] = /^\d+$/.test(value) ? Number(value) : value;
    });
    return embed(element, options);
  }

  var SELECTOR = "[data-sim95-scenario],[data-sim95-cinematic]";
  function scan() { document.querySelectorAll(SELECTOR).forEach(fromAttributes); }

  window.Sim95 = { embed: embed, scan: scan, simulatorUrl: simulatorUrl.href };
  // element.sim95 works wherever the page's own script sits: reading it on an element with
  // data-sim95-scenario sets that element up there and then, even before the page has parsed.
  if (!("sim95" in HTMLElement.prototype)) {
    Object.defineProperty(HTMLElement.prototype, "sim95", {
      configurable: true,
      get: function () { return this.matches(SELECTOR) ? fromAttributes(this) : undefined; },
    });
  }
  // Elements above this script get their frame now; any further down, once the page has parsed.
  scan();
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", scan);
})();
