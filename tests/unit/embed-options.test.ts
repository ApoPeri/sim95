import assert from "node:assert/strict";
import { test } from "node:test";
import { parseEmbedOptions, readEmbedCommand } from "../../src/app/embed/embed-options.ts";

test("embed options default to the full app with nothing to open", () => {
  assert.deepEqual(parseEmbedOptions(""), { options: { embed: false, showTitle: true, showControls: true, showParameters: false }, problems: [] });
});

test("embed options read every link setting", () => {
  const { options, problems } = parseEmbedOptions("?embed=1&scenario=scenarios/a.json&case=high&t=2656&rate=-5&play=1&follow=sat-9&select=sat-9&title=0&controls=false&origin=https://example.com");
  assert.deepEqual(problems, []);
  assert.deepEqual(options, {
    embed: true, showTitle: false, showControls: false, showParameters: false, scenario: "scenarios/a.json", caseId: "high", startOffsetS: 2656,
    timeRate: -5, playing: true, follow: "sat-9", selectedId: "sat-9", origin: "https://example.com",
  });
  assert.equal(parseEmbedOptions("?case=base").options.caseId, null);
});

test("a malformed option is skipped and the rest still apply", () => {
  const { options, problems } = parseEmbedOptions("?embed=1&scenario=a.json&rate=abc&t=1e9&play=maybe&origin=https://example.com/page");
  assert.equal(options.embed, true);
  assert.equal(options.scenario, "a.json");
  assert.equal(options.timeRate, undefined);
  assert.equal(options.startOffsetS, undefined);
  assert.equal(options.playing, undefined);
  assert.equal(options.origin, undefined);
  assert.equal(problems.length, 4);
  assert.match(problems.join(" "), /rate must be a number/);
  assert.equal(parseEmbedOptions("?rate=0").problems.length, 1);
  assert.equal(parseEmbedOptions("?origin=null").problems.length, 1);
});

test("host commands are checked before they reach the simulator", () => {
  assert.deepEqual(readEmbedCommand({ sim95: "seek", t: 60 }), { sim95: "seek", t: 60 });
  assert.deepEqual(readEmbedCommand({ sim95: "case", id: null }), { sim95: "case", id: null });
  assert.deepEqual(readEmbedCommand({ sim95: "follow", id: "sat-1", extra: true }), { sim95: "follow", id: "sat-1" });
  assert.deepEqual(readEmbedCommand({ sim95: "play" }), { sim95: "play" });
  for (const bad of [null, "play", { sim95: "seek", t: "1" }, { sim95: "seek", t: Infinity }, { sim95: "rate", rate: 0 }, { sim95: "rate", rate: 1e9 }, { sim95: "follow", id: "" }, { sim95: "delete" }, { type: "play" }]) {
    assert.equal(readEmbedCommand(bad), null, JSON.stringify(bad));
  }
});

test("an embed can name a cinematic, and the host can start and stop one", () => {
  assert.equal(parseEmbedOptions("?embed=1&cinematic=films/pass.json").options.cinematic, "films/pass.json");
  assert.deepEqual(readEmbedCommand({ sim95: "cinematic", url: "films/pass.json" }), { sim95: "cinematic", url: "films/pass.json" });
  const script = { format: "sim95-cinematic" };
  assert.deepEqual(readEmbedCommand({ sim95: "cinematic", script }), { sim95: "cinematic", script });
  assert.deepEqual(readEmbedCommand({ sim95: "stopCinematic" }), { sim95: "stopCinematic" });
  for (const bad of [{ sim95: "cinematic" }, { sim95: "cinematic", url: "" }, { sim95: "cinematic", url: "x".repeat(2001) }, { sim95: "cinematic", script: "text" }, { sim95: "cinematic", script: null }]) {
    assert.equal(readEmbedCommand(bad), null, JSON.stringify(bad).slice(0, 80));
  }
});

test("an embed can start with study parameters and show their controls", () => {
  const { options, problems } = parseEmbedOptions("?embed=1&params=1&param.sats=24&param.fov=2.5&param.mode=wide&param.on=true&param.bad%20id=1");
  assert.equal(options.showParameters, true);
  assert.deepEqual(options.parameters, { sats: 24, fov: 2.5, mode: "wide", on: true });
  assert.deepEqual(problems, ["param.bad id is not a parameter id"]);
  assert.equal(parseEmbedOptions("?embed=1").options.parameters, undefined);
});

test("the host can set and reset a study parameter", () => {
  assert.deepEqual(readEmbedCommand({ sim95: "param", id: "sats", value: 24 }), { sim95: "param", id: "sats", value: 24 });
  assert.deepEqual(readEmbedCommand({ sim95: "param", id: "sats", value: null }), { sim95: "param", id: "sats", value: null });
  assert.equal(readEmbedCommand({ sim95: "param", id: "sats" }), null);
  assert.equal(readEmbedCommand({ sim95: "param", id: "", value: 1 }), null);
});
