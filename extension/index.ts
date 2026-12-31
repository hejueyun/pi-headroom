// With `vision: dynamic` Basalt borrows VRAM from its expert cache to read a picture, and a long conversation takes that cache away.
// Then the request fails ("the image needs 1.44 GiB of expert-cache slots ...") and the turn is lost. Two things prevent that:
// 1. Before a tool's picture enters the conversation, the server is asked how much is left, and the picture is shrunk to fit.
// 2. When the server refuses one all the same (attached by the user, a model without numbers), the pictures of this turn are
//    shrunk by what the refusal says, and the turn goes on.
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { type Cost, type Refusal, type Size, costFor, expertCacheGiB, fit, isNote, largestMegapixels, learnCost, nextMegapixels, omittedNote, originalSize, readConfig, readRefusal, shrunkNote } from "./headroom.ts";

const METRICS_TIMEOUT_MS = 2_000;
const SHRINK_TRIES = 3; // refusals in one run that are answered by shrinking; after them the pictures are left out
const MAX_REPAIRS = 6; // and an end to it, whatever the model goes on to read

type Part = { type: "text"; text: string } | { type: "image"; data: string; mimeType: string };

function loadConfig() {
  let text: string | undefined;
  try {
    text = readFileSync(join(process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent"), "image-headroom.json"), "utf8");
  } catch {
    // no settings file: the defaults
  }
  return readConfig(text);
}

async function cacheLeft(baseUrl: string): Promise<number | undefined> {
  try {
    const response = await fetch(new URL("/metrics?format=prometheus", baseUrl), { signal: AbortSignal.timeout(METRICS_TIMEOUT_MS) });
    return response.ok ? expertCacheGiB(await response.text()) : undefined;
  } catch {
    return undefined; // not Basalt, or not reachable: leave the picture alone
  }
}

/** pi's own resizer, within pi's own limits (2000 pixels). Loaded here, since loading it at start slows pi down. */
async function resize(part: { data: string; mimeType: string }, to?: Size) {
  const { resizeImage } = await import("@earendil-works/pi-coding-agent");
  return resizeImage(Buffer.from(part.data, "base64"), part.mimeType, to && { maxWidth: to.width, maxHeight: to.height });
}

/** The content with every picture shrunk to `megapixels`, or left out when that is too small; undefined when all of them fit. */
async function shrink(content: Part[], megapixels: number, config: ReturnType<typeof loadConfig>, fromTool: boolean): Promise<Part[] | undefined> {
  let changed = false;
  const out: Part[] = [];
  for (let i = 0; i < content.length; i++) {
    const part = content[i]!;
    if (part.type !== "image") {
      out.push(part);
      continue;
    }
    const after = content[i + 1];
    const note = after?.type === "text" && isNote(after.text) ? after.text : undefined; // shrunk before
    if (megapixels < config.minMegapixels) {
      changed = true;
      out.push({ type: "text", text: omittedNote(config.language) });
      if (note) i++;
      continue;
    }
    const seen = await resize(part);
    const target = seen && fit(seen.width, seen.height, megapixels);
    const small = target && (await resize(part, target));
    if (!small) {
      out.push(part);
      continue;
    }
    changed = true;
    out.push({ type: "image", data: small.data, mimeType: small.mimeType });
    out.push({ type: "text", text: shrunkNote(config.language, originalSize(note) ?? seen, small, megapixels, fromTool) });
    if (note) i++;
  }
  return changed ? out : undefined;
}

export default function (pi: ExtensionAPI) {
  const learned = new Map<string, Cost>(); // model id -> what two refusals showed; better than the settings
  let refused: string | undefined; // the refusal that ended the last answer
  let repairs = 0;
  let refusals: Refusal[] = [];

  pi.on("tool_result", async (event, ctx) => {
    if (!ctx.model?.baseUrl || !event.content.some((part) => part.type === "image")) return;
    const config = loadConfig();
    const cost = config.enabled ? (learned.get(ctx.model.id) ?? costFor(ctx.model.id, config)) : undefined;
    if (!cost) return;
    const left = await cacheLeft(ctx.model.baseUrl);
    if (left === undefined) return;
    const content = await shrink(event.content as Part[], largestMegapixels(left, cost, config.marginGiB), config, true);
    if (content) return { content };
  });

  pi.on("message_end", (event) => {
    if (event.message.role !== "assistant") return;
    const { errorMessage } = event.message;
    refused = readRefusal(errorMessage) ? errorMessage : undefined;
  });

  pi.on("agent_settled", () => {
    refused = undefined;
    repairs = 0;
    refusals = [];
  });

  pi.on("agent_before_settle", async (event, ctx) => {
    const refusal = readRefusal(refused);
    refused = undefined;
    const config = loadConfig();
    if (!refusal || !ctx.model || !config.enabled || ++repairs > MAX_REPAIRS) return;

    // The server refuses only what came after the last answer; it leaves out earlier pictures by itself.
    let pictures: { id: string; content: Part[]; fromTool: boolean }[] = [];
    const failed: string[] = []; // pi does not go on while the error is the last thing the model would see
    for (const { sourceEntry, messages } of event.context.contextEntries) {
      for (const message of messages) {
        if (message.role === "assistant" && message.stopReason === "error") failed.push(sourceEntry.id);
        else if (message.role === "assistant") pictures = [];
        else if ("content" in message && Array.isArray(message.content) && message.content.some((part) => part.type === "image"))
          pictures.push({ id: sourceEntry.id, content: message.content as Part[], fromTool: message.role === "toolResult" });
      }
    }
    const sizes: number[] = [];
    for (const part of pictures.flatMap(({ content }) => content)) {
      const size = part.type === "image" ? await resize(part) : undefined;
      if (size) sizes.push((size.width * size.height) / 1e6);
    }
    if (!sizes.length) return;
    const largest = Math.max(...sizes);
    if (sizes.length === 1) refusals.push({ megapixels: largest, needGiB: refusal.needGiB }); // with several it does not say which one
    const cost = learnCost(refusals);
    if (cost) learned.set(ctx.model.id, cost);

    const megapixels = repairs > SHRINK_TRIES ? 0 : nextMegapixels(largest, refusal.leftGiB, learned.get(ctx.model.id) ?? costFor(ctx.model.id, config), config.marginGiB);
    const edits: { type: "context_edit"; targetId: string; replacement: { content: Part[] } | null }[] = [];
    for (const { id, content, fromTool } of pictures) {
      const replacement = await shrink(content, megapixels, config, fromTool);
      if (replacement) edits.push({ type: "context_edit", targetId: id, replacement: { content: replacement } });
    }
    if (!edits.length) return;
    for (const id of failed) edits.push({ type: "context_edit", targetId: id, replacement: null });
    if (ctx.hasUI) ctx.ui.notify(config.language === "zh" ? "图太大，显存放不下，已缩小重试" : "The picture did not fit into VRAM; trying again with a smaller one", "info");
    return { entries: [...event.entries, ...edits], continue: true };
  });
}
