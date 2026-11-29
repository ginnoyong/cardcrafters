/**
 * Demo sticker image generation (playable demo mode) — repo-free sibling of
 * flows/item-image.ts. The real worker is repo-coupled (item rows, queue,
 * GameHub emits); demos have NO repo, so this module is a plain function:
 *
 *   ai.run("item_image", { prompt })   ← NO gameId → per-game budget bypass
 *      (mock provider fakes a binary PNG result; real providers return base64)
 *   → ensureTransparentPng  (bg-removal fallback for opaque results)
 *   → ensureSubjectPadding  (die-cut guarantee — chroma-key FIRST, then pad)
 *   → write {staticDir}/demo/{itemId}.png
 *   → return { imageUrl: "/static/demo/{itemId}.png", width, height }
 *
 * The static files are served by the raw-http /static/* handler in server.ts
 * (STATIC_ROOT = apps/web/public/static) — NO server change needed for
 * serving; only the writing side lives here.
 *
 * The AI call (moderation included, see demo-hub) intentionally passes NO
 * gameId: demo mode is fully separate from the game budget (same rationale as
 * the hub's greeting_variations call — see DemoHub.loadVariations).
 */

import { randomBytes } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import sharp from "sharp";

import { ensureTransparentPng } from "../image/bg-remove";
import { ensureSubjectPadding } from "../image/pad";
import { baseFit, cardBoxNormalized, REF_SIZE } from "../../lib/canvas-geometry";
import { textSizeHint, normalizePosterToCardRatio } from "../flows/montage-accumulator";
import { montageImagePrompt } from "../ai/openrouter-provider";
import { gradePoster, deriveGradingFromStyle } from "../render/card-render";
import { montagePromptSchema } from "@cardcrafters/shared";

const here = path.dirname(fileURLToPath(import.meta.url)); // .../src/server/demo

/** Default static root: apps/web/public/static (same base as DEFAULT_ITEMS_DIR). */
export const DEFAULT_DEMO_STATIC_DIR = path.resolve(here, "../../../public/static");

/** Structural AI surface (AiRouter satisfies; tests inject fakes). */
export interface DemoImageAi {
  run(
    task: string,
    input: Record<string, unknown>,
    opts?: { gameId?: string },
  ): Promise<{
    data: unknown;
    imageBase64?: string;
    imageMime?: string;
    imageWidth?: number;
    imageHeight?: number;
  }>;
}

/** What generateDemoSticker resolves to (the room stores these + placement). */
export interface DemoGeneratedSticker {
  imageUrl: string;
  width: number;
  height: number;
}

/**
 * Generate one demo sticker end-to-end (AI → transparent/padded PNG → file).
 * Throws on ANY failure (AI error / no image data / fs error) — the caller
 * (demo-hub.generateSticker) converts the throw into sticker:failed.
 */
export async function generateDemoSticker(
  ai: DemoImageAi,
  prompt: string,
  staticDir: string = DEFAULT_DEMO_STATIC_DIR,
  itemId: string = randomBytes(8).toString("hex"),
): Promise<DemoGeneratedSticker> {
  const res = await ai.run("item_image", { prompt });
  if (!res.imageBase64) throw new Error("provider returned no image data");

  const decoded = Buffer.from(res.imageBase64, "base64");
  // Order matters (mirrors item-image): chroma-key first, THEN padding —
  // padding must apply to the final transparent artwork.
  const { buf: keyed } = await ensureTransparentPng(decoded, res.imageMime ?? "image/png");
  const buf = await ensureSubjectPadding(keyed);

  // Filename guard (belt-and-braces like item-image.ts:120): the id is
  // interpolated into the storage path — never trust it blindly.
  if (!/^[\w-]+$/.test(itemId)) throw new Error(`invalid demo itemId format: ${itemId}`);

  const demoDir = path.join(staticDir, "demo");
  await mkdir(demoDir, { recursive: true });
  await writeFile(path.join(demoDir, `${itemId}.png`), buf);

  // Dimensions from the FINAL buffer (authoritative after post-processing);
  // fall back to the provider-reported size if sharp can't read it.
  let width = res.imageWidth;
  let height = res.imageHeight;
  try {
    const meta = await sharp(buf).metadata();
    if (meta.width) width = meta.width;
    if (meta.height) height = meta.height;
  } catch {
    // keep provider dims
  }
  // F3: falsy isn't enough — a corrupt provider may report negative/NaN dims,
  // which `!width` happily accepts. Reject anything missing, non-finite or ≤ 0.
  if (
    width === undefined ||
    height === undefined ||
    !Number.isFinite(width) ||
    width <= 0 ||
    !Number.isFinite(height) ||
    height <= 0
  ) {
    throw new Error("could not determine sticker dimensions");
  }

  return { imageUrl: `/static/demo/${itemId}.png`, width, height };
}

// ---------------------------------------------------------------------------
// Demo AI montage poster (playable demo mode — poster step)
// ---------------------------------------------------------------------------

/** Inputs for generateDemoPoster. Subjects = the player's READY sticker
 *  prompts (the montage-accumulator uses the same subjects list shape). */
export interface DemoPosterInput {
  greeting: string;
  subjects: string[];
  theme?: string;
}

/**
 * Generate one demo AI POSTER end-to-end — a repo-free mirror of the real
 * pipeline's gen pass (see flows/montage-accumulator.ts runGenPass):
 *
 *   ai.run("montage_prompt", { theme, greeting, subjects, styleHint,
 *                              textSizeHint })   ← NO gameId → budget bypass
 *   → montagePromptSchema.parse (defensive re-parse, belt & braces)
 *   → montageImagePrompt(...)  (the EXACT image-model prompt string)
 *   → ai.run("montage_image", { prompt, greeting, subjects, theme })
 *   → gradePoster(bytes, deriveGradingFromStyle(null, ""), 3, 4)
 *     (try/catch → raw bytes on grading failure — degraded-but-ready)
 *   → normalizePosterToCardRatio(bytes, 3, 4)  (3:4 card — 800×1067 nominal)
 *   → write {staticDir}/demo/{fileName}
 *   → return { imageUrl: "/static/demo/{fileName}", width, height }
 *
 * The demo has NO style pack, so the grading is the neutral default
 * (deriveGradingFromStyle(null, "")) and the styleHint is empty.
 * Throws on ANY failure (AI error / no image data / undecodable bytes /
 * fs error) — the caller (demo-hub.runPosterJob) converts the throw into
 * demo:poster:failed and cleans up whatever landed.
 */
export async function generateDemoPoster(
  ai: DemoImageAi,
  input: DemoPosterInput,
  staticDir: string = DEFAULT_DEMO_STATIC_DIR,
  fileName: string,
): Promise<DemoGeneratedSticker> {
  const theme = input.theme ?? "a joyful hand-made celebration";
  const greeting = input.greeting;
  const subjects = input.subjects;

  // (a) montage_prompt — the SAME call shape / option payload as the real
  //     pipeline's runGenPass (styleHint "" — no demo style pack; the
  //     textSizeHint scales the rendered greeting to its length).
  const promptRes = await ai.run(
    "montage_prompt",
    { theme, greeting, subjects, styleHint: "", textSizeHint: textSizeHint(greeting) },
  );
  // The router already validates montage_prompt through TASK_SCHEMAS and
  // returns the PARSED data; this re-parse is belt & braces against fakes
  // (mirrors runGenPass — a shape mismatch throws, the caller fails the job).
  const parsed = montagePromptSchema.parse(promptRes.data);
  const posterPrompt = parsed.prompt;
  // The EXACT image-model prompt: the poster prompt wrapped by the same
  // montageImagePrompt helper the real provider uses (empty styleHint → the
  // no-swatches guard suffix only).
  const imagePrompt = montageImagePrompt({ prompt: posterPrompt, styleHint: "" });

  // (b) montage_image — binary result, like the real pipeline.
  const res = await ai.run("montage_image", { prompt: imagePrompt, greeting, subjects, theme });
  if (!res.imageBase64) throw new Error("provider returned no image data");
  // Deliberately the wide `Buffer` (ArrayBufferLike) — gradePoster's /
  // normalizePosterToCardRatio's sharp/canvas outputs are Buffer<ArrayBufferLike>.
  const rawBytes: Buffer = Buffer.from(res.imageBase64, "base64");
  let bytes: Buffer = rawBytes;

  // Source dims for the post-pipeline dimension log below (safe read —
  // never throw: on failure the dims stay undefined and the log reports
  // "unknown").
  let srcW: number | undefined;
  let srcH: number | undefined;
  try {
    const srcMeta = await sharp(rawBytes).metadata();
    srcW = srcMeta.width;
    srcH = srcMeta.height;
  } catch {
    // leave undefined → logged as "unknown"
  }

  // (c) POSTER GRADING — degraded-but-ready: on ANY grading failure the RAW
  //     poster bytes continue through the pipeline (an ungraded poster beats
  //     no poster). The demo carries no style pack → the neutral grading.
  try {
    bytes = await gradePoster(bytes, deriveGradingFromStyle(null, ""), 3, 4);
  } catch (err) {
    console.warn(
      "[demo-image] poster grading failed — using the raw poster without grading:",
      err instanceof Error ? (err.stack ?? err.message) : err,
    );
  }

  // (d) ASPECT NORMALIZATION — the hard 3:4 guarantee for the persisted file
  //     (the demo UI box is locked to the default card ratio). A throw here
  //     means the bytes are undecodable → the whole job fails (caller cleans
  //     up; nothing has been written yet).
  const normalized = await normalizePosterToCardRatio(bytes, 3, 4);
  if (normalized) bytes = normalized;

  // Dimension diagnostics: compare the ORIGINAL model bytes against the
  // FINAL persisted bytes. One safe log line, never a throw — if the final
  // metadata read failed, the dims are reported as "unknown".
  let finalW: number | undefined;
  let finalH: number | undefined;
  try {
    const finalMeta = await sharp(bytes).metadata();
    finalW = finalMeta.width;
    finalH = finalMeta.height;
  } catch {
    // leave undefined → logged as "unknown"
  }
  console.log(
    `[demo-image] poster dims: ${srcW ?? "unknown"}x${srcH ?? "unknown"} → ` +
      `${finalW ?? "unknown"}x${finalH ?? "unknown"} ` +
      `(${bytes !== rawBytes ? "cropped" : "native aspect, no crop"})`,
  );

  // Filename guard (belt-and-braces like generateDemoSticker): the name is
  // interpolated into the storage path — never trust it blindly. Unlike the
  // sticker itemId (extension appended after the guard), the poster fileName
  // arrives COMPLETE (e.g. poster-1-abcd1234.png) — allow one extension.
  if (!/^[\w-]+(\.\w+)?$/.test(fileName)) throw new Error(`invalid demo poster fileName format: ${fileName}`);

  const demoDir = path.join(staticDir, "demo");
  await mkdir(demoDir, { recursive: true });
  await writeFile(path.join(demoDir, fileName), bytes);

  // Dimensions from the FINAL buffer (authoritative after post-processing);
  // fall back to the provider-reported size if sharp can't read it.
  let width = res.imageWidth;
  let height = res.imageHeight;
  try {
    const meta = await sharp(bytes).metadata();
    if (meta.width) width = meta.width;
    if (meta.height) height = meta.height;
  } catch {
    // keep provider dims
  }
  // F3: falsy isn't enough — a corrupt provider may report negative/NaN dims,
  // which `!width` happily accepts. Reject anything missing, non-finite or ≤ 0.
  if (
    width === undefined ||
    height === undefined ||
    !Number.isFinite(width) ||
    width <= 0 ||
    !Number.isFinite(height) ||
    height <= 0
  ) {
    throw new Error("could not determine poster dimensions");
  }

  return { imageUrl: `/static/demo/${fileName}`, width, height };
}

// ---------------------------------------------------------------------------
// Deterministic demo placements
// ---------------------------------------------------------------------------

/**
 * Five fixed sticker slots below the greeting zone, in the normalized
 * 0..1000 card space (3:4 card → the card box is {w:750, h:1000}; the
 * greeting zone occupies the top ~22%). All slots sit at y ≥ 25% of card
 * height, spread across the lower 75%.
 */
const DEMO_SLOTS: ReadonlyArray<readonly [number, number]> = [
  [195, 340],
  [555, 360],
  [220, 610],
  [530, 640],
  [375, 860],
];

/**
 * Deterministic slot for sticker #index (0-based, per player): fixed position
 * below the greeting zone, alternating slight rotation, and a scale so the
 * ACTUAL source sticker (stickerWidth px — the hub passes the generated
 * image's real width) renders ≈26% of the card width. The scale MUST derive
 * from the real dimensions: demo-card.tsx renders width·scale·k / card.w, so
 * a hard-coded 256 px reference would render a 1024 px sticker ~4× too big.
 * Falsy stickerWidth falls back to REF_SIZE (256 px, the layout solver's
 * reference size) for legacy/unknown sources.
 */
export function demoPlacementFor(index: number, stickerWidth?: number): {
  x: number;
  y: number;
  scale: number;
  rotation: number;
} {
  const card = cardBoxNormalized(3, 4); // demo cards are the default 3:4
  const k = baseFit(card);
  const scale = (0.26 * card.w) / ((stickerWidth || REF_SIZE) * k);
  const slot = index % DEMO_SLOTS.length;
  const [x, y] = DEMO_SLOTS[slot]!;
  // Rotation follows the SLOT (not the raw index) so the placement is fully
  // periodic: index 5 wraps to exactly slot 0's placement.
  return { x, y, scale, rotation: slot % 2 === 0 ? -4 : 4 };
}
