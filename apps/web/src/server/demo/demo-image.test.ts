/**
 * Demo sticker image generation tests — repo-free generateDemoSticker +
 * demoPlacementFor. Mirrors item-image.test.ts patterns: mock/stub AI that
 * fakes the binary item_image result, temp-dir writes, and failure paths.
 */

import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { AiTaskError } from "../ai/errors";
import { drawMockSticker } from "../ai/mock-provider";
import type { AiCallResult } from "../ai/provider";
import { demoPlacementFor, generateDemoSticker, type DemoImageAi } from "./demo-image";
import { baseFit, cardBoxNormalized } from "../../lib/canvas-geometry";

/** Fresh temp storage dir per test (cleaned up in afterEach). */
const tempDirs: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

async function newStaticDir(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "cc-demo-static-"));
  tempDirs.push(dir);
  return dir;
}

/** Stub AI whose item_image path returns a fake binary PNG (mock-style). */
function stubAi(
  impl: (task: string, input: Record<string, unknown>) => Promise<AiCallResult> = async (task) => {
    if (task !== "item_image") throw new Error(`unexpected task ${task}`);
    const { base64 } = drawMockSticker("a red balloon dog");
    return {
      data: { shape: "circle", hue: 0, width: 256, height: 256 },
      model: "mock/item_image",
      latencyMs: 0,
      imageBase64: base64,
      imageMime: "image/png",
      imageWidth: 256,
      imageHeight: 256,
    };
  },
): DemoImageAi {
  return { run: impl };
}

describe("generateDemoSticker", () => {
  it("mock-style AI → writes {staticDir}/demo/{itemId}.png, returns imageUrl + positive dims", async () => {
    const staticDir = await newStaticDir();
    // F9: the CALLER owns the itemId (the hub passes its own) — the file is
    // written under exactly that id.
    const itemId = "abcdef12abcdef34";
    const sticker = await generateDemoSticker(stubAi(), "a red balloon dog", staticDir, itemId);

    expect(sticker).toEqual({
      imageUrl: `/static/demo/${itemId}.png`,
      width: expect.any(Number),
      height: expect.any(Number),
    });
    expect(sticker.width).toBeGreaterThan(0);
    expect(sticker.height).toBeGreaterThan(0);

    // The file really exists under {staticDir}/demo and equals what the URL serves.
    const files = await readdir(path.join(staticDir, "demo"));
    expect(files).toEqual([`${itemId}.png`]);
    const written = await readFile(path.join(staticDir, "demo", `${itemId}.png`));
    expect(written.length).toBeGreaterThan(0);
    // PNG magic bytes.
    expect(written.subarray(0, 4)).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  });

  it("calls item_image with the prompt and NO gameId (budget bypass)", async () => {
    const staticDir = await newStaticDir();
    const calls: Array<{ task: string; input: Record<string, unknown>; opts: unknown }> = [];
    await generateDemoSticker(
      stubAi((task, input) => {
        calls.push({ task, input, opts: undefined });
        const { base64 } = drawMockSticker("x");
        return Promise.resolve({
          data: {},
          model: "mock/item_image",
          latencyMs: 0,
          imageBase64: base64,
          imageMime: "image/png",
        });
      }),
      "a shiny badge",
      staticDir,
      "1234abcd1234abcd",
    );
    expect(calls).toHaveLength(1);
    expect(calls[0]!.task).toBe("item_image");
    expect(calls[0]!.input).toEqual({ prompt: "a shiny badge" });
  });

  it("AI rejection → throws, no file written", async () => {
    const staticDir = await newStaticDir();
    const failing: DemoImageAi = {
      run: async () => {
        throw new AiTaskError({ task: "item_image", retryable: false, message: "ai down" });
      },
    };
    await expect(generateDemoSticker(failing, "a cat", staticDir, "aabbccddaabbccdd")).rejects.toThrow("ai down");
    await expect(readdir(path.join(staticDir, "demo"))).rejects.toThrow(); // nothing created
  });

  it("AI timeout → throws, no file written", async () => {
    const staticDir = await newStaticDir();
    const hanging: DemoImageAi = {
      run: () =>
        new Promise<AiCallResult>((_, reject) => {
          setTimeout(() => reject(new AiTaskError({ task: "item_image", retryable: false, message: "timeout" })), 20);
        }),
    };
    await expect(generateDemoSticker(hanging, "a cat", staticDir, "aabbccddaabbccdd")).rejects.toThrow("timeout");
    await expect(readdir(path.join(staticDir, "demo"))).rejects.toThrow();
  });

  it("AI returning no image data → throws, no file written", async () => {
    const staticDir = await newStaticDir();
    const noImage: DemoImageAi = {
      run: async () => ({ data: { whatever: true }, model: "mock/item_image", latencyMs: 0 }),
    };
    await expect(generateDemoSticker(noImage, "a cat", staticDir, "aabbccddaabbccdd")).rejects.toThrow(
      "provider returned no image data",
    );
    await expect(readdir(path.join(staticDir, "demo"))).rejects.toThrow();
  });
});

/** Slot count — rotation parity follows the wrapped slot, not the raw index. */
const DEMO_SLOTS = 5;

/** Demo card geometry (mirrors demoPlacementFor's internals). */
const CARD = cardBoxNormalized(3, 4);
const K = baseFit(CARD);

/** Rendered width as a FRACTION of the card width (what demo-card.tsx shows). */
function renderedWidthFraction(width: number, scale: number): number {
  return (width * scale * K) / CARD.w;
}

describe("demoPlacementFor", () => {
  it("returns 5 DISTINCT slots for indices 0..4", () => {
    const slots = [0, 1, 2, 3, 4].map((i) => demoPlacementFor(i, 256));
    const keys = new Set(slots.map((s) => `${s.x},${s.y}`));
    expect(keys.size).toBe(5);
  });

  it("every slot is below the greeting zone (y ≥ 25% of card height) and inside the 3:4 card box", () => {
    for (let i = 0; i < 7; i++) {
      const p = demoPlacementFor(i, 256);
      expect(p.y).toBeGreaterThanOrEqual(250); // lower 75% of the 0..1000 space
      expect(p.y).toBeLessThanOrEqual(1000);
      expect(p.x).toBeGreaterThan(0);
      expect(p.x).toBeLessThan(750); // 3:4 card box width
      expect(p.scale).toBeGreaterThan(0);
      // rotation alternates slightly per SLOT: -4 / +4 degrees
      const slot = i % DEMO_SLOTS;
      expect(p.rotation).toBe(slot % 2 === 0 ? -4 : 4);
    }
  });

  it("wraps around after the 5 slots (deterministic)", () => {
    expect(demoPlacementFor(5, 256)).toEqual(demoPlacementFor(0, 256));
    expect(demoPlacementFor(6, 256)).toEqual(demoPlacementFor(1, 256));
  });

  it("a REF_SIZE (256 px) source sticker renders ≈26% of the card width", () => {
    const p = demoPlacementFor(0, 256);
    expect(renderedWidthFraction(256, p.scale)).toBeCloseTo(0.26, 6);
  });

  it("F1: the scale derives from the ACTUAL sticker width — a 512 px source also renders ≈26% of the card width (no 4× blow-up)", () => {
    // Regression: the old hard-coded REF_SIZE scale rendered a 1024 px real
    // image ~4× too big. Whatever the source width, width·scale·k / card.w
    // must be ≈ 0.26 — asserted against the EXACT rendered fraction
    // (demo-card.tsx's width·scale·k / card.w) so this cannot become a
    // tautology again.
    for (const width of [256, 512, 1024]) {
      const p = demoPlacementFor(2, width);
      expect(renderedWidthFraction(width, p.scale)).toBeCloseTo(0.26, 6);
    }
    // And the 512 px scale is exactly half the 256 px scale.
    expect(demoPlacementFor(2, 512).scale).toBeCloseTo(demoPlacementFor(2, 256).scale / 2, 9);
  });

  it("falls back to REF_SIZE when stickerWidth is falsy", () => {
    expect(demoPlacementFor(0, undefined)).toEqual(demoPlacementFor(0, 256));
    expect(demoPlacementFor(0, 0)).toEqual(demoPlacementFor(0, 256));
  });
});
