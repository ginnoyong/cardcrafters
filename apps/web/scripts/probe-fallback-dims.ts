/**
 * One-off diagnostic: do the montage_image FALLBACK models natively produce
 * the same dimensions as the primary (gemini-3.1-flash-lite-image → 768×1376,
 * ~9:16)? Calls OpenRouter /images directly with aspect_ratio "3:4" (the exact
 * parameter our pipeline sends) and reports the raw dims per model.
 *
 * Run: npx tsx apps/web/scripts/probe-fallback-dims.ts
 * Cost: ~2 image generations.
 */
import "dotenv/config";

import sharp from "sharp";

const BASE = process.env.OPENROUTER_BASE_URL ?? "https://openrouter.ai/api/v1";
const KEY = process.env.OPENROUTER_API_KEY ?? "";
const MODELS = ["google/gemini-3.1-flash-image", "google/gemini-3-pro-image"];
const PROMPT =
  "Create a celebration greeting-card poster. Compose for a TALL PORTRAIT card (3:4 aspect). " +
  "One cohesive warm illustrative scene: a joyful tournament winner holding a small trophy, " +
  "confetti, soft storybook light. The greeting text \"Ace of the ballot, Roger Federer!\" " +
  "appears as the lower-third title treatment, clearly legible. No other text.";

async function main(): Promise<void> {
  for (const model of MODELS) {
    console.log(`\n=== ${model} (aspect_ratio: "3:4") ===`);
    try {
      const res = await fetch(`${BASE}/images`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${KEY}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ model, prompt: PROMPT, aspect_ratio: "3:4" }),
        signal: AbortSignal.timeout(120_000),
      });
      if (!res.ok) {
        console.log(`  -> HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`);
        continue;
      }
      const json = (await res.json()) as { data?: Array<{ b64_json?: string; base64?: string }> };
      const b64 = json.data?.[0]?.b64_json ?? json.data?.[0]?.base64;
      if (!b64) {
        console.log(`  -> no image bytes in response: ${JSON.stringify(json).slice(0, 300)}`);
        continue;
      }
      const meta = await sharp(Buffer.from(b64, "base64")).metadata();
      console.log(`  -> dims ${meta.width}x${meta.height} (aspect ${((meta.width ?? 0) / (meta.height ?? 1)).toFixed(4)})`);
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
