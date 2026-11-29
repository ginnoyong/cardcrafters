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
  if (!width || !height) throw new Error("could not determine sticker dimensions");

  return { imageUrl: `/static/demo/${itemId}.png`, width, height };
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
