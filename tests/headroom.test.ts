import assert from "node:assert/strict";
import { test } from "node:test";
import { DEFAULTS, costFor, expertCacheGiB, fit, largestMegapixels, learnCost, nextMegapixels, omittedNote, readConfig, readRefusal, shrunkNote } from "../extension/headroom.ts";

const cost = DEFAULTS.models["qwen4-35b-a3b"]!;
const metrics = (gib: number) => `# HELP basalt_gpu_memory_part_bytes VRAM by part
basalt_gpu_memory_part_bytes{model_name="qwen4-35b-a3b",gpu="0",name="NVIDIA GeForce RTX 5060",part="kv"} 2441084928
basalt_gpu_memory_part_bytes{model_name="qwen4-35b-a3b",gpu="1",name="NVIDIA GeForce RTX 5060",part="experts"} 99
basalt_gpu_memory_part_bytes{model_name="qwen4-35b-a3b",gpu="0",name="NVIDIA GeForce RTX 5060",part="experts"} ${gib * 2 ** 30}
`;

test("the need of a picture agrees with what the engine said when it refused one", () => {
  for (const [mp, gib] of [[1, 1.02], [1.5, 1.08], [2, 1.15], [3, 1.29], [4, 1.44]] as const) assert.ok(Math.abs(cost.baseGiB + mp * cost.perMegapixelGiB - gib) < 0.02, `${mp} MP`);
});

test("measured cases: what the engine refused is shrunk, what it read easily is not", () => {
  const most = (gib: number) => largestMegapixels(gib, cost, DEFAULTS.marginGiB);
  assert.ok(most(1.04) < 1.5); // 1.5 MP was refused with 1.04 GiB left
  assert.ok(most(1.28) < 3); // 3 MP was refused with 1.28
  assert.ok(most(2.77) > 4); // a short conversation
  assert.equal(most(0.8), 0);
});

test("finds the expert cache of the first card", () => {
  assert.equal(expertCacheGiB(metrics(1.5)), 1.5);
  assert.equal(expertCacheGiB("llamacpp:kv_cache_usage_ratio 0.5\n"), undefined);
  assert.equal(expertCacheGiB("<html>not found</html>"), undefined);
});

test("shrinks in proportion and never enlarges", () => {
  assert.equal(fit(1000, 800, 2), undefined);
  const small = fit(2000, 1500, 1)!;
  assert.ok(small.width * small.height <= 1e6);
  assert.ok(Math.abs(small.width / small.height - 4 / 3) < 0.01);
  assert.deepEqual(fit(100000, 1, 0.001), { width: 10000, height: 1 }); // one pixel is the least
});

test("a wrong settings file changes nothing, a right one is used", () => {
  for (const text of [undefined, "", "{", "[]", "null", '{"marginGiB":"x","models":{"a":{"baseGiB":1}}}']) assert.deepEqual(readConfig(text), DEFAULTS);
  const config = readConfig('{"language":"zh","marginGiB":0,"models":{"My-Model":{"baseGiB":0.5,"perMegapixelGiB":0.2}}}');
  assert.equal(config.language, "zh");
  assert.equal(config.marginGiB, 0);
  assert.deepEqual(costFor("org/my-model-q4", config), { baseGiB: 0.5, perMegapixelGiB: 0.2 });
  assert.deepEqual(costFor("Qwen4-35B-A3B", config), cost);
  assert.equal(costFor("other", config), undefined);
});

test("the notes name sizes that were really used", () => {
  for (const language of ["en", "zh"] as const) {
    const note = shrunkNote(language, { width: 2000, height: 1500 }, { width: 1100, height: 825 }, 0.98);
    assert.match(note, /2000×1500/);
    assert.match(note, /1100×825/);
    assert.match(note, /0\.9 MP/); // rounded down, or the crop would be too large
    assert.match(omittedNote(language), /\/compact/);
  }
});

test("reads a refusal, also when it is wrapped over two lines", () => {
  assert.deepEqual(readRefusal('400: {"message":"the image could not be read: the image needs 1.30 GiB of expert-cache slots and the cache\'s 739 live slots\n hold 1.22 GiB (739 of them can be lent)"}'), { needGiB: 1.3, leftGiB: 1.22 });
  assert.equal(readRefusal("the image could not be read: not a format this server decodes"), undefined);
  assert.equal(readRefusal(undefined), undefined);
});

test("learns from two sizes, not from one or from nonsense, and always goes down", () => {
  const learnt = learnCost([{ megapixels: 3, needGiB: 1.29 }, { megapixels: 1.5, needGiB: 1.08 }])!;
  assert.ok(Math.abs(learnt.perMegapixelGiB - 0.14) < 0.001 && Math.abs(learnt.baseGiB - 0.87) < 0.001);
  assert.equal(learnCost([{ megapixels: 3, needGiB: 1.29 }]), undefined);
  assert.equal(learnCost([{ megapixels: 3, needGiB: 1.29 }, { megapixels: 2.9, needGiB: 1.27 }]), undefined);
  assert.equal(learnCost([{ megapixels: 3, needGiB: 1 }, { megapixels: 1, needGiB: 1.2 }]), undefined);
  assert.equal(nextMegapixels(3, 1.05, undefined, 0.03), 1.5);
  assert.ok(nextMegapixels(3, 1.05, cost, 0.03) < 1.1);
  assert.equal(nextMegapixels(1, 1.29, cost, 0.03), 0.5); // the numbers say 1 MP fits, the server said no
});
