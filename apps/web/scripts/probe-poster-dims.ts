/**
 * One-off diagnostic: why does the FIRST AI poster generation come back
 * top-cropped? Fires the EXACT production chain (montage_prompt →
 * montage_image, aspect_ratio "3:4" — the provider adds it) with two input
 * shapes and reports the RAW returned dimensions:
 *   A) first-pass shape  — 1 subject, empty styleHint (style not yet derived)
 *   B) later-pass shape  — 4 subjects, verbalized style hint
 *   C) first-pass again  — variance check on A
 * If A/C come back taller than 3:4 while B is 3:4 (or vice versa), the model's
 * aspect compliance depends on the prompt shape — that's the answer.
 *
 * Run: npx tsx apps/web/scripts/probe-poster-dims.ts
 * Cost: ~3 image generations (+2 cheap text calls) on the configured OpenRouter key.
 */
import "dotenv/config";

process.env.AI_MODE = "auto"; // force the real provider (API key must be in .env)

import sharp from "sharp";
import { createAiRouter } from "../src/server/ai/router";
import { MemoryRepo } from "../src/server/repo/memory-repo";
import { textSizeHint } from "../src/server/flows/montage-accumulator";
import { montagePromptSchema } from "@cardcrafters/shared";

const THEME = "Winning the election, Roger Federer!";
const GREETING = "Ace of the ballot, Roger Federer!";

interface ProbeInput {
  label: string;
  subjects: string[];
  styleHint: string;
}

const probes: ProbeInput[] = [
  {
    label: "A) FIRST-PASS (1 subject, no styleHint)",
    subjects: ["a flying tennis forehand winner"],
    styleHint: "",
  },
  {
    label: "B) LATER-PASS (4 subjects, verbal styleHint)",
    subjects: [
      "a flying tennis forehand winner",
      "a golden trophy on confetti",
      "a stadium crowd waving flags",
      "champagne glasses clinking",
    ],
    styleHint: "a cohesive palette of terracotta orange, coral red, teal green, sand yellow, ivory white, joyful mood",
  },
  {
    label: "C) FIRST-PASS REPEAT (variance check)",
    subjects: ["a flying tennis forehand winner"],
    styleHint: "",
  },
];

async function main(): Promise<void> {
  const repo = new MemoryRepo();
  const ai = await createAiRouter({ repo, env: process.env });

  for (const probe of probes) {
    const input = {
      theme: THEME,
      greeting: GREETING,
      subjects: probe.subjects,
      styleHint: probe.styleHint,
      textSizeHint: textSizeHint(GREETING),
    };
    console.log(`\n=== ${probe.label} ===`);
    try {
      const promptRes = await ai.run("montage_prompt", input, {});
      const parsed = montagePromptSchema.parse(promptRes.data);
      const res = await ai.run(
        "montage_image",
        { prompt: parsed.prompt, styleHint: probe.styleHint, theme: THEME, greeting: GREETING, subjects: probe.subjects },
        {},
      );
      if (!res?.imageBase64) {
        console.log("  -> no image bytes returned");
        continue;
      }
      const bytes = Buffer.from(res.imageBase64, "base64");
      const meta = await sharp(bytes).metadata();
      const w = meta.width ?? 0;
      const h = meta.height ?? 0;
      const aspect = h > 0 ? (w / h).toFixed(4) : "?";
      const verdict =
        Math.abs(w / h - 3 / 4) <= 0.01
          ? "3:4 — pipeline would NOT crop"
          : w / h < 3 / 4 - 0.01
            ? `TALLER than 3:4 — bottom-anchored crop would trim ~${Math.round((1 - (w / h) / (3 / 4)) * 100)}% of the height from the TOP`
            : `WIDER than 3:4 — crop would trim the SIDES`;
      console.log(`  -> dims ${w}x${h} (aspect ${aspect}) — ${verdict}`);
    } catch (err) {
      console.log(`  -> FAILED: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  console.log("\nprobe complete");
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error(err);
    process.exit(1);
  });
