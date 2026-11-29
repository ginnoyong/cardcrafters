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
import { demoPlacementFor, generateDemoPoster, generateDemoSticker, type DemoImageAi } from "./demo-image";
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

// ---------------------------------------------------------------------------
// generateDemoPoster — the repo-free mirror of runGenPass (montage_prompt →
// montage_image → gradePoster(fallback raw) → normalizePosterToCardRatio →
// file). The stub ai captures the montage_prompt inputs and fakes the binary
// montage_image result (same shape as mock-provider's mockMontageImageResult:
// the full AiCallResult with imageBase64, not a { data } payload).
// ---------------------------------------------------------------------------

interface PosterAiOptions {
  /** montage_image outcome: "ok" (mock PNG), "garbage" (undecodable bytes). */
  image?: "ok" | "garbage";
}

/** Stub AI for the poster chain: montage_prompt echoes a canned poster prompt,
 *  montage_image returns the fake binary (mock-provider result shape). */
function posterAi(
  opts: PosterAiOptions = {},
  hooks?: { calls: Array<{ task: string; input: Record<string, unknown> }> },
): DemoImageAi {
  return {
    run: async (task, input) => {
      hooks?.calls.push({ task, input });
      if (task === "montage_prompt") {
        return {
          data: { prompt: `A joyful poster of ${(input.subjects as string[]).join(" and ")}` },
          model: "stub/montage_prompt",
          latencyMs: 0,
        };
      }
      if (task === "montage_image") {
        if (opts.image === "garbage") {
          // Decodable-as-base64 but NOT an image — grading falls back to the
          // raw bytes, then aspect normalization fails to decode → the whole
          // job must throw (and write NOTHING).
          return {
            data: {},
            model: "stub/montage_image",
            latencyMs: 0,
            imageBase64: Buffer.from("definitely not an image").toString("base64"),
            imageMime: "image/png",
          };
        }
        const { base64 } = drawMockSticker("poster body");
        return { data: {}, model: "stub/montage_image", latencyMs: 0, imageBase64: base64, imageMime: "image/png" };
      }
      throw new Error(`unexpected AI task: ${task}`);
    },
  };
}

describe("generateDemoPoster", () => {
  it("mirrors runGenPass: montage_prompt inputs carry greeting/subjects/textSizeHint + empty styleHint; file written; imageUrl + positive dims", async () => {
    const staticDir = await newStaticDir();
    const calls: Array<{ task: string; input: Record<string, unknown> }> = [];
    const fileName = "poster-1-deadbeef.png";
    const poster = await generateDemoPoster(
      posterAi({}, { calls }),
      { greeting: "Happy birthday, Linda!", subjects: ["a red balloon dog", "a shiny badge"] },
      staticDir,
      fileName,
    );

    // Two AI calls, in the pipeline order.
    expect(calls.map((c) => c.task)).toEqual(["montage_prompt", "montage_image"]);
    const promptInput = calls[0]!.input;
    expect(promptInput.greeting).toBe("Happy birthday, Linda!");
    expect(promptInput.subjects).toEqual(["a red balloon dog", "a shiny badge"]);
    // The greeting length drives the rendered text size (textSizeHint).
    expect(String(promptInput.textSizeHint)).toContain("Render the greeting text");
    // No demo style pack → empty styleHint.
    expect(promptInput.styleHint).toBe("");
    expect(promptInput.theme).toBe("a joyful hand-made celebration");

    // montage_image receives the poster prompt + the SAME greeting/subjects.
    const imageInput = calls[1]!.input;
    expect(String(imageInput.prompt)).toContain("A joyful poster of");
    expect(imageInput.greeting).toBe("Happy birthday, Linda!");
    expect(imageInput.subjects).toEqual(["a red balloon dog", "a shiny badge"]);

    // File written under {staticDir}/demo and the URL matches it.
    expect(poster.imageUrl).toBe(`/static/demo/${fileName}`);
    expect(poster.width).toBeGreaterThan(0);
    expect(poster.height).toBeGreaterThan(0);
    const files = await readdir(path.join(staticDir, "demo"));
    expect(files).toEqual([fileName]);
    const written = await readFile(path.join(staticDir, "demo", fileName));
    expect(written.subarray(0, 4)).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47])); // PNG magic
  });

  it("custom theme rides through to both AI calls", async () => {
    const staticDir = await newStaticDir();
    const calls: Array<{ task: string; input: Record<string, unknown> }> = [];
    await generateDemoPoster(
      posterAi({}, { calls }),
      { greeting: "Hi!", subjects: ["a cat"], theme: "space birthday" },
      staticDir,
      "poster-2-cafe.png",
    );
    expect(calls[0]!.input.theme).toBe("space birthday");
    expect(calls[1]!.input.theme).toBe("space birthday");
  });

  it("montage_prompt returning a bad shape → throws, no file written", async () => {
    const staticDir = await newStaticDir();
    const badPrompt: DemoImageAi = {
      run: async (task) => {
        if (task === "montage_prompt") return { data: { prompt: 42 }, model: "stub", latencyMs: 0 };
        throw new Error("unexpected task");
      },
    };
    await expect(
      generateDemoPoster(badPrompt, { greeting: "Hi", subjects: ["a cat"] }, staticDir, "poster-x.png"),
    ).rejects.toThrow();
    await expect(readdir(path.join(staticDir, "demo"))).rejects.toThrow();
  });

  it("undecodable montage_image bytes → grading falls back to raw, normalization throws, NO file written", async () => {
    // Per runGenPass behavior: gradePoster failure → the RAW bytes continue;
    // the bytes here don't even decode, so normalizePosterToCardRatio throws
    // BEFORE anything is written — the error propagates cleanly.
    const staticDir = await newStaticDir();
    await expect(
      generateDemoPoster(
        posterAi({ image: "garbage" }),
        { greeting: "Hi", subjects: ["a cat"] },
        staticDir,
        "poster-garbage.png",
      ),
    ).rejects.toThrow();
    await expect(readdir(path.join(staticDir, "demo"))).rejects.toThrow();
  });

  it("montage_image returning no image data → throws, no file written", async () => {
    const staticDir = await newStaticDir();
    const noImage: DemoImageAi = {
      run: async (task) => {
        if (task === "montage_prompt") {
          return { data: { prompt: "a poster" }, model: "stub", latencyMs: 0 };
        }
        return { data: {}, model: "stub/montage_image", latencyMs: 0 };
      },
    };
    await expect(
      generateDemoPoster(noImage, { greeting: "Hi", subjects: ["a cat"] }, staticDir, "poster-empty.png"),
    ).rejects.toThrow("provider returned no image data");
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
