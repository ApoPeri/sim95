import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { classicTemplate } from "../../src/app/classic-template.ts";

const original = readFileSync(new URL("../../app/layout.html", import.meta.url), "utf8");

test("classic shell retains the original stylesheet, control IDs and labels", () => {
  const result = classicTemplate(original);
  assert.equal(result.match(/<style>[\s\S]*?<\/style>/)?.[0], original.match(/<style>[\s\S]*?<\/style>/)?.[0]);
  assert.deepEqual([...result.matchAll(/\bid="([^"]+)"/g)].map(match => match[1]), [...original.split('<script type="importmap">')[0]!.matchAll(/\bid="([^"]+)"/g)].map(match => match[1]));
  for (const label of ["Old Reliable", "Scenario Objects", ">Props<", ">Network<", ">Covg<", ">Trails<", "Camera Cinematic Editor"]) assert.ok(result.includes(label));
});

test("classic shell loads only the modular controller, without legacy runtime or inline event execution", () => {
  const result = classicTemplate(original);
  assert.equal([...result.matchAll(/<script\b/g)].length, 1);
  assert.ok(result.includes('src="/src/app/classic-main.ts"'));
  assert.doesNotMatch(result, /spacesim95-engine\.js|spacesim95-sensor-advanced\.js|type="importmap"|\bonclick\s*=/);
  assert.ok(original.includes('src="spacesim95-engine.js"'));
});

test("the tutorial toolbar icon uses the original earthy.png when present and a local SVG fallback otherwise", () => {
  assert.ok(classicTemplate(original, { hasTutorialIcon: true }).includes('src="/textures/earthy.png"'));
  const fallback = classicTemplate(original);
  assert.ok(!fallback.includes("earthy.png"));
  assert.ok(fallback.includes('src="data:image/svg+xml,'));
});
