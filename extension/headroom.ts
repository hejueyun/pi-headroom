// What a picture needs, what is left, and what follows from the two. No pi imports, so the tests run without pi.

export interface Cost {
  /** GiB the encoder borrows for any picture: its weights and fixed buffers. */
  baseGiB: number;
  /** GiB it borrows on top for each megapixel. */
  perMegapixelGiB: number;
}

export interface Config {
  enabled: boolean;
  /** Language of the note to the model. */
  language: "en" | "zh";
  /** Left unused, because the conversation grows a little between the check and the request. */
  marginGiB: number;
  /** Below this a picture is hardly worth reading: it is left out and the model is told why. */
  minMegapixels: number;
  /** Part of a model id (lower case) -> what a picture costs there. Other models are left alone. */
  models: Record<string, Cost>;
}

// Read off Basalt 0.12.0's own refusals for Qwen4-35B-A3B with `vision: dynamic`:
// 1 MP needs 1.02 GiB, 1.5 MP 1.08, 2 MP 1.15, 3 MP 1.29, 4 MP 1.44.
export const DEFAULTS: Config = {
  enabled: true,
  language: "en",
  marginGiB: 0.03,
  minMegapixels: 0.2,
  models: { "qwen4-35b-a3b": { baseGiB: 0.875, perMegapixelGiB: 0.144 } },
};

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const amount = (value: unknown, fallback: number) => (typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : fallback);

/** The settings file over the defaults; a wrong value keeps its default. */
export function readConfig(text: string | undefined): Config {
  let raw: unknown;
  try {
    raw = JSON.parse(text ?? "{}");
  } catch {
    raw = {};
  }
  if (!isObject(raw)) raw = {};
  const given = raw as Record<string, unknown>;
  const models = { ...DEFAULTS.models };
  for (const [id, cost] of Object.entries(isObject(given.models) ? given.models : {})) {
    if (!isObject(cost) || typeof cost.baseGiB !== "number" || typeof cost.perMegapixelGiB !== "number" || cost.perMegapixelGiB <= 0) continue;
    models[id.toLowerCase()] = { baseGiB: cost.baseGiB, perMegapixelGiB: cost.perMegapixelGiB };
  }
  return {
    enabled: typeof given.enabled === "boolean" ? given.enabled : DEFAULTS.enabled,
    language: given.language === "zh" ? "zh" : "en",
    marginGiB: amount(given.marginGiB, DEFAULTS.marginGiB),
    minMegapixels: amount(given.minMegapixels, DEFAULTS.minMegapixels),
    models,
  };
}

export function costFor(modelId: string, config: Config): Cost | undefined {
  const id = modelId.toLowerCase();
  return Object.entries(config.models).find(([part]) => id.includes(part))?.[1];
}

/** GiB of the expert cache in VRAM right now, from Basalt's Prometheus metrics: what a picture can borrow. The first card reads the pictures. */
export function expertCacheGiB(metrics: string): number | undefined {
  for (const line of metrics.split("\n")) {
    if (!line.startsWith("basalt_gpu_memory_part_bytes{") || !/[{,]part="experts"/.test(line) || !/[{,]gpu="0"/.test(line)) continue;
    const bytes = Number(line.slice(line.lastIndexOf("}") + 1).trim().split(" ")[0]);
    if (Number.isFinite(bytes)) return bytes / 2 ** 30;
  }
  return undefined;
}

/** The largest picture that can be read now, in megapixels; 0 when none can. */
export function largestMegapixels(cacheGiB: number, cost: Cost, marginGiB: number): number {
  return Math.max(0, (cacheGiB - marginGiB - cost.baseGiB) / cost.perMegapixelGiB);
}

/** Width and height with the same proportions and at most `megapixels`; undefined when the picture already fits. */
export function fit(width: number, height: number, megapixels: number): { width: number; height: number } | undefined {
  const scale = Math.sqrt((megapixels * 1e6) / (width * height));
  if (!(scale < 1)) return undefined;
  return { width: Math.max(1, Math.floor(width * scale)), height: Math.max(1, Math.floor(height * scale)) };
}

/** What Basalt says when it refuses a picture: "the image needs 1.30 GiB of expert-cache slots and the cache's 739 live slots hold 1.22 GiB". */
export function readRefusal(error: string | undefined): { needGiB: number; leftGiB: number } | undefined {
  const found = /image needs ([\d.]+) GiB[\s\S]{0,120}?hold ([\d.]+) GiB/.exec(error ?? "");
  return found ? { needGiB: Number(found[1]), leftGiB: Number(found[2]) } : undefined;
}

export interface Refusal {
  megapixels: number;
  needGiB: number;
}

/** The need of a picture is a straight line in its size, so two refusals of clearly different sizes give it for any model. */
export function learnCost(refusals: Refusal[]): Cost | undefined {
  const [first] = refusals;
  const last = refusals.at(-1);
  if (!first || !last || first.megapixels < last.megapixels * 1.2) return undefined;
  const perMegapixelGiB = (first.needGiB - last.needGiB) / (first.megapixels - last.megapixels);
  const baseGiB = last.needGiB - perMegapixelGiB * last.megapixels;
  return perMegapixelGiB > 0 && baseGiB >= 0 ? { baseGiB, perMegapixelGiB } : undefined;
}

/** The size to try after a refusal: from the cost when it is known, but always clearly smaller than what was refused. */
export function nextMegapixels(refused: number, leftGiB: number, cost: Cost | undefined, marginGiB: number): number {
  const half = refused / 2;
  if (!cost) return half;
  const fits = largestMegapixels(leftGiB, cost, marginGiB);
  return fits <= refused * 0.9 ? fits : half; // the cost was wrong, or the refusal would not have happened
}

export type Size = { width: number; height: number };
const TAG = "[image-headroom]";
export const isNote = (text: string) => text.startsWith(TAG);
/** The size a picture had before it was first shrunk, from the note that came with it. */
export function originalSize(note: string | undefined): Size | undefined {
  const found = /(\d+)×(\d+)/.exec(note ?? "");
  return found ? { width: Number(found[1]), height: Number(found[2]) } : undefined;
}

const mp = (value: number) => (Math.floor(value * 10) / 10).toFixed(1);

/** `fromTool`: there is a file or a tool to go back to; a picture the user attached can only be cropped by the user. */
export function shrunkNote(language: Config["language"], from: Size, to: Size, megapixels: number, fromTool = true): string {
  const [was, now] = [`${from.width}×${from.height}`, `${to.width}×${to.height}`];
  if (language === "zh") {
    const how = fromTool ? `就从原图裁出那一块，存成不超过 ${mp(megapixels)} MP 的临时文件再读；不要改原图，也不要重读整张图。` : "就请用户裁出那一块再发一次。";
    return `${TAG} 显存剩得不多，这张图已从 ${was} 缩到 ${now}。要看清小字或细节，${how}`;
  }
  const how = fromTool
    ? `crop that part of the original to a temporary file of at most ${mp(megapixels)} MP and read that; do not change the original, and do not read the whole picture again.`
    : "ask the user to crop that part and send it again.";
  return `${TAG} Little VRAM is left, so this picture was shrunk from ${was} to ${now}. For small text or detail, ${how}`;
}

export function omittedNote(language: Config["language"]): string {
  return language === "zh"
    ? `${TAG} 这张图没有放进来：对话太长，显存已经不够看图。不要再试别的图，告诉用户先输入 /compact 压缩对话，再重新看图。`
    : `${TAG} This picture was left out: the conversation is so long that too little VRAM is left to read pictures. Do not try other pictures; ask the user to run /compact first, then look again.`;
}
