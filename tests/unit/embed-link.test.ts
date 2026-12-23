import { test } from "node:test";
import assert from "node:assert/strict";
import { encodeInlineScenario, decodeInlineScenario, embedFrameUrl, embedSnippet, inlineScenarioFromHash, isLocalAddress, shareUrl } from "../../src/app/embed/embed-link.ts";
import { parseEmbedOptions } from "../../src/app/embed/embed-options.ts";
test("an embed link carries the scenario and options intact", async () => {
  const text = JSON.stringify({ name: "A <b>&\"", list: Array.from({ length: 5000 }, (_, i) => i) });
  const packed = await encodeInlineScenario(text);
  assert.match(packed, /^[A-Za-z0-9_-]+$/);
  const url = embedFrameUrl({ simulatorUrl: "https://sim.example.com/app/?x=1#y", packedScenario: packed, parameters: { sats: 24, mode: "wide" }, showControls: false, showTitle: true, showParameters: true });
  const u = new URL(url);
  assert.equal(inlineScenarioFromHash(u.hash), packed);
  assert.equal(await decodeInlineScenario(inlineScenarioFromHash(u.hash)!, 1e7), text);
  const { options, problems } = parseEmbedOptions(u.search);
  assert.deepEqual(problems, []);
  assert.equal(options.embed, true); assert.equal(options.showControls, false); assert.equal(options.showParameters, true);
  assert.deepEqual(options.parameters, { sats: 24, mode: "wide" });
  await assert.rejects(decodeInlineScenario(packed, 100), RangeError);
  await assert.rejects(decodeInlineScenario(packed.slice(0, 20), 1e7));
  const html = embedSnippet(url, 'My "sim"', "400");
  assert.match(html, /height:400px/); assert.match(html, /title="My &quot;sim&quot;"/);
  assert.equal(isLocalAddress("http://127.0.0.1:5173/"), true); assert.equal(isLocalAddress("https://x.github.io/"), false);
});
test("a share link opens the full app on the scenario, with the parameters set", async () => {
  const packed = await encodeInlineScenario("{}");
  const url = new URL(shareUrl({ simulatorUrl: "https://sim.example.com/app/?embed=1#old", packedScenario: packed, parameters: { sats: 24 } }));
  assert.equal(inlineScenarioFromHash(url.hash), packed);
  const { options } = parseEmbedOptions(url.search);
  assert.equal(options.embed, false); assert.deepEqual(options.parameters, { sats: 24 });
});
