import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { registerHooks } from "node:module";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, beforeEach, test } from "node:test";

registerHooks({
  resolve: (specifier, context, next) =>
    specifier === "@earendil-works/pi-coding-agent" ? { url: new URL("./pi-stub.ts", import.meta.url).href, shortCircuit: true } : next(specifier, context),
});
const { default: extension } = await import("../extension/index.ts");

let answer: string | undefined; // what /metrics says; undefined: never answers
let asked = 0;
const server = createServer((request, response) => {
  asked++;
  if (request.url !== "/metrics?format=prometheus") response.writeHead(404).end();
  else if (answer !== undefined) response.end(answer);
});
const agentDir = mkdtempSync(join(tmpdir(), "image-headroom-"));
before(async () => {
  process.env.PI_CODING_AGENT_DIR = agentDir;
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
});
after(() => {
  server.closeAllConnections();
  server.close();
  rmSync(agentDir, { recursive: true });
});
beforeEach(() => {
  asked = 0;
  settings({});
});

const settings = (value: unknown) => writeFileSync(join(agentDir, "image-headroom.json"), JSON.stringify(value));
const left = (gib: number) => (answer = `basalt_gpu_memory_part_bytes{model_name="m",gpu="0",name="card",part="experts"} ${gib * 2 ** 30}\n`);
const picture = (width: number, height: number) => ({ type: "image", data: Buffer.from(JSON.stringify({ width, height })).toString("base64"), mimeType: "image/png" });
const text = (value: string) => ({ type: "text", text: value });
const sizeOf = (part: any) => JSON.parse(Buffer.from(part.data, "base64").toString());

function load() {
  const on: Record<string, any> = {};
  extension({ on: (event: string, handler: unknown) => (on[event] = handler) } as any);
  return on;
}
const context = (id: string) => ({ model: { id, baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1` }, hasUI: false });

async function run(content: unknown[], id = "qwen4-35b-a3b", on = load()) {
  return (await on.tool_result({ content }, context(id)))?.content;
}

/** An engine and pi around one turn: requests are refused as Basalt does it, and the edits asked for are applied. */
async function turn(on: Record<string, any>, entries: any[], engine: { base: number; perMP: number; left: number }, id = "new-model") {
  const refusedSizes: number[] = [];
  for (let request = 0; request < 20; request++) {
    const parts = entries.slice(entries.findLastIndex((entry) => entry.message.role === "assistant") + 1).flatMap((entry) => entry.message.content);
    const tooLarge = parts.filter((part: any) => part.type === "image").map(sizeOf).map((size: any) => (size.width * size.height) / 1e6).find((mp: number) => engine.base + mp * engine.perMP > engine.left);
    const errorMessage = tooLarge && `400: {"message":"the image could not be read: the image needs ${(engine.base + tooLarge * engine.perMP).toFixed(2)} GiB of expert-cache slots and the cache's 739 live slots hold ${engine.left.toFixed(2)} GiB (739 of them can be lent)"}`;
    on.message_end({ message: { role: "assistant", errorMessage } });
    if (tooLarge) refusedSizes.push(tooLarge);
    const contextEntries = entries.map((entry) => ({ sourceEntry: { id: entry.id }, messages: [entry.message] }));
    contextEntries.push({ sourceEntry: { id: "error" }, messages: [{ role: "assistant", stopReason: tooLarge ? "error" : "stop", content: [] }] });
    const answer = await on.agent_before_settle({ entries: [], context: { contextEntries } }, context(id));
    const dropped = new Set((answer?.entries ?? []).filter((edit: any) => edit.replacement === null).map((edit: any) => edit.targetId));
    if (answer?.continue) assert.ok(dropped.has("error"), "pi does not go on after an error that is still in the context");
    for (const edit of (answer?.entries ?? []).filter((edit: any) => edit.replacement)) entries.find((entry) => entry.id === edit.targetId).message = { ...entries.find((entry) => entry.id === edit.targetId).message, content: edit.replacement.content };
    if (!answer?.continue) {
      on.agent_settled({});
      return { answered: !tooLarge, refusedSizes, entries };
    }
  }
  throw new Error("never ends");
}
const said = (id: string, role: string, ...content: unknown[]) => ({ id, message: { role, content, stopReason: role === "assistant" ? "toolUse" : undefined } });

test("enough VRAM: nothing changes", async () => {
  left(2.7);
  assert.equal(await run([text("Read image"), picture(2000, 1500)]), undefined);
});

test("too little: shrunk to fit, with a note, the rest kept in order", async () => {
  left(1.05);
  const content = await run([text("before"), picture(2000, 1500), text("after")]);
  assert.deepEqual(content.map((part: any) => part.type), ["text", "image", "text", "text"]);
  const { width, height } = sizeOf(content[1]);
  assert.ok(width * height < 1.05e6 && width * height > 0.9e6, `${width}x${height}`);
  assert.match(content[2].text, new RegExp(`2000×1500 to ${width}×${height}`));
  assert.equal(content[3].text, "after");
});

test("several pictures: only the large one is shrunk", async () => {
  left(1.05);
  const content = await run([picture(800, 600), picture(2000, 1500)]);
  assert.deepEqual(sizeOf(content[0]), { width: 800, height: 600 });
  assert.ok(sizeOf(content[1]).width < 2000);
  assert.equal(content.length, 3);
});

test("no room for any picture: left out, and the model is told to ask for /compact", async () => {
  left(0.8);
  settings({ language: "zh" });
  const content = await run([picture(300, 200)]);
  assert.equal(content.length, 1);
  assert.match(content[0].text, /对话太长.*\/compact/);
});

test("not our business: other server, unknown model, switched off, no picture, broken picture", async () => {
  answer = "llamacpp:requests_processing 0\n";
  assert.equal(await run([picture(2000, 1500)]), undefined);
  left(0.8);
  asked = 0;
  assert.equal(await run([picture(2000, 1500)], "some-other-model"), undefined);
  assert.equal(await run([text("no picture")]), undefined);
  settings({ enabled: false });
  assert.equal(await run([picture(2000, 1500)]), undefined);
  assert.equal(asked, 0); // and the server was not even asked
  settings({});
  left(1.05);
  assert.equal(await run([{ type: "image", data: "bm90IGEgcGljdHVyZQ==", mimeType: "image/png" }]), undefined);
});

test("a server that never answers does not hold pi up", async () => {
  answer = undefined;
  const start = Date.now();
  assert.equal(await run([picture(2000, 1500)]), undefined);
  assert.ok(Date.now() - start < 4000);
});

test("a refusal of a model without numbers: shrunk, the turn goes on, and the numbers are learned", async () => {
  const on = load();
  const engine = { base: 0.5, perMP: 0.3, left: 0.75 }; // 0.83 MP fits
  const first = await turn(on, [said("u", "user", text("look")), said("a", "assistant"), said("t", "toolResult", text("Read image"), picture(2000, 1500))], engine);
  assert.ok(first.answered);
  assert.equal(first.refusedSizes.length, 2); // 3 MP, 1.5 MP; then it knows
  const [before, shown, note] = first.entries[2].message.content;
  assert.equal(before.text, "Read image");
  const { width, height } = sizeOf(shown);
  assert.ok(width * height > 0.6e6 && width * height < 0.84e6, `${width}x${height}`);
  assert.match(note.text, /from 2000×1500 to/); // the first size, not the one in between
  assert.match(note.text, /crop that part of the original/);
  assert.equal(first.entries[2].message.content.length, 3); // one note

  left(0.75);
  const next = await run([picture(2000, 1500)], "new-model", on); // now before the request, without a refusal
  assert.ok(sizeOf(next[0]).width < 1200);
});

test("a picture the user attached is shrunk too, without the advice to crop a file", async () => {
  const done = await turn(load(), [said("u", "user", text("what is this?"), picture(1600, 1600))], { base: 0.875, perMP: 0.144, left: 1.05 }, "qwen4-35b-a3b");
  assert.ok(done.answered);
  assert.equal(done.refusedSizes.length, 1); // known numbers: right at once
  assert.match(done.entries[0].message.content[2].text, /ask the user to crop/);
});

test("several pictures in one turn: all brought to a size that fits, small ones left alone", async () => {
  const done = await turn(load(), [said("u", "user", text("compare")), said("a", "assistant"), said("t1", "toolResult", picture(300, 300)), said("t2", "toolResult", picture(2000, 1500)), said("t3", "toolResult", picture(1500, 2000))], { base: 0.5, perMP: 0.3, left: 1.1 });
  assert.ok(done.answered);
  assert.deepEqual(sizeOf(done.entries[2].message.content[0]), { width: 300, height: 300 });
});

test("nothing fits: the pictures are left out and the turn still ends with an answer", async () => {
  const done = await turn(load(), [said("u", "user", text("look")), said("a", "assistant"), said("t", "toolResult", picture(2000, 1500))], { base: 0.9, perMP: 0.1, left: 0.7 });
  assert.ok(done.answered);
  assert.match(done.entries[2].message.content[0].text, /\/compact/);
  assert.ok(done.refusedSizes.length <= 4);
});

test("earlier pictures and other errors are left alone", async () => {
  const on = load();
  const old = said("old", "toolResult", picture(2000, 1500));
  const done = await turn(on, [old, said("a", "assistant"), said("t", "toolResult", picture(2000, 1500))], { base: 0.5, perMP: 0.3, left: 0.9 });
  assert.ok(done.answered);
  assert.deepEqual(sizeOf(old.message.content[0]), { width: 2000, height: 1500 });

  on.message_end({ message: { role: "assistant", errorMessage: "connect ECONNREFUSED 127.0.0.1:8080" } });
  assert.equal(await on.agent_before_settle({ entries: [], context: { contextEntries: [] } }, context("m")), undefined);
  settings({ enabled: false });
  assert.equal((await turn(on, [said("t", "toolResult", picture(2000, 1500))], { base: 0.5, perMP: 0.3, left: 0.9 })).answered, false);
});
