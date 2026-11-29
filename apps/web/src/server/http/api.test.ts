/**
 * HTTP API integration tests — in-process `createServer` factory on an
 * ephemeral port (memory repo), driving the raw JSON API with fetch.
 *
 * Design note on awaiting background generation: POST /api/games fires
 * greeting generation fire-and-forget and responds immediately with
 * phase "GREETINGS". Callers/tests synchronize via the exported
 * `waitForGreetings(repo, hub, gameId, count)` polling helper (mock mode
 * resolves ~instantly).
 */

import { type AddressInfo } from "node:net";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import sharp from "sharp";

import { DEFAULT_CARD_CONFIG, type MontageGrading, type StyleDerivation } from "@cardcrafters/shared";

import { createAiRouter, type AiRouter } from "../ai/router";
import { drawMockSticker } from "../ai/mock-provider";
import { createServer, type CardCraftersServer } from "../../../server";
import { waitForGreetings } from "../flows/greetings";
import { DEFAULT_ITEMS_DIR } from "../flows/item-image";
import { DEFAULT_MONTAGE_DIR } from "../flows/montage-accumulator";
import { REF_SIZE, cardBoxNormalized, baseFit } from "../../lib/canvas-geometry";
import { DEFAULT_CARD_WIDTH_PX, deriveGradingFromStyle, renderCardPng } from "../render/card-render";
import type { GameRow } from "../repo/repository";
import { MemoryRepo } from "../repo/memory-repo";

const RATIO_W = DEFAULT_CARD_CONFIG.cardRatioW;
const RATIO_H = DEFAULT_CARD_CONFIG.cardRatioH;
const STAGE_W = DEFAULT_CARD_WIDTH_PX;
const STAGE_H = Math.round((STAGE_W * RATIO_H) / RATIO_W); // → 1067 (3:4)

/** Paper background color — must stay in sync with card-render.ts. */
const PAPER = { r: 0xfa, g: 0xf5, b: 0xec };

/** RGBA pixel at (x, y) from a raw decode (pattern from card-render.test.ts). */
function pixelAt(raw: Buffer, x: number, y: number, width: number): [number, number, number, number] {
  const i = (y * width + x) * 4;
  return [raw[i]!, raw[i + 1]!, raw[i + 2]!, raw[i + 3]!];
}

function isPaper([r, g, b]: [number, number, number, number]): boolean {
  return r === PAPER.r && g === PAPER.g && b === PAPER.b;
}

/** Write a real mock sticker PNG into the default storage dir under its item id. */
async function writeSticker(storageDir: string, itemId: string, prompt: string, size = 512) {
  const { base64 } = drawMockSticker(prompt);
  await mkdir(storageDir, { recursive: true });
  await writeFile(path.join(storageDir, `${itemId}.png`), Buffer.from(base64, "base64"));
  return { itemId, imageUrl: `/static/items/${itemId}.png`, width: size, height: size };
}

let srv: CardCraftersServer;
let port: number;
/** Game dirs seeded under DEFAULT_MONTAGE_DIR by montage tests (afterEach rm). */
const seededMontageGameIds: string[] = [];

beforeEach(async () => {
  // Force the in-memory image queue even when the dev .env exports REDIS_URL
  // — ioredis/BullMQ would try to connect to Redis and spam teardown errors.
  delete process.env.REDIS_URL;
  const repo = new MemoryRepo();
  const ai: AiRouter = await createAiRouter({ repo, env: { AI_MODE: "mock", NODE_ENV: "test" } as unknown as NodeJS.ProcessEnv });
  srv = await createServer({ repo, enableNext: false, ai });
  await new Promise<void>((resolve) => srv.httpServer.listen(0, "127.0.0.1", resolve));
  port = (srv.httpServer.address() as AddressInfo).port;
});

afterEach(async () => {
  await srv.close();
  // Clean up any sticker PNGs written to the default storage dir by tests.
  try {
    const files = await import("node:fs/promises").then((fs) => fs.readdir(DEFAULT_ITEMS_DIR));
    for (const f of files) {
      if (f.startsWith("seed-")) {
        await import("node:fs/promises").then((fs) => fs.rm(path.join(DEFAULT_ITEMS_DIR, f), { force: true }));
      }
    }
  } catch {
    // dir may not exist — nothing to clean.
  }
  // Clean up any montage poster dirs seeded under the default montage root
  // (same pattern as the items dir above, whole per-game subtree).
  for (const gameId of seededMontageGameIds) {
    await rm(path.join(DEFAULT_MONTAGE_DIR, gameId), { recursive: true, force: true });
  }
  seededMontageGameIds.length = 0;
});

function base(path: string): string {
  return `http://127.0.0.1:${port}${path}`;
}

describe("POST /api/games (greetings flow)", () => {
  it("missing/empty theme → 400 with a friendly error", async () => {
    const res = await fetch(base("/api/games"), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ teamCount: 2 }),
    });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { ok: boolean; error: string };
    expect(body.ok).toBe(false);
    expect(body.error).toMatch(/theme/i);

    const resEmpty = await fetch(base("/api/games"), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ theme: "   " }),
    });
    expect(resEmpty.status).toBe(400);
  });

  it("with a theme → 201 phase GREETINGS + per-team greetings generated", async () => {
    const res = await fetch(base("/api/games"), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ teamCount: 3, theme: "Office Plants" }),
    });
    expect(res.status).toBe(201);
    const body = (await res.json()) as {
      ok: boolean;
      gameId: string;
      code: string;
      phase: string;
      teams: Array<{ id: string }>;
    };
    expect(body.ok).toBe(true);
    expect(body.phase).toBe("GREETINGS");
    expect(body.teams).toHaveLength(3);

    // Await the fire-and-forget generation (mock mode resolves ~instantly).
    const greetings = await waitForGreetings(srv.repo, srv.hub, body.gameId, 3);
    expect(greetings).toHaveLength(3);
    expect(new Set(greetings.map((g) => g.text)).size).toBe(3);
    for (const g of greetings) expect(g.status).toBe("proposed");
  });

  it("?full=1 includes per-team greeting texts; default variant does not", async () => {
    const created = await fetch(base("/api/games"), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ teamCount: 2, theme: "Dachshunds" }),
    });
    const createdBody = (await created.json()) as { code: string; teams: Array<{ id: string }> };
    // Poll until the fire-and-forget generation lands (mock is near-instant).
    const deadline = Date.now() + 5_000;
    let full: { teams: Array<Record<string, unknown>> } | undefined;
    for (;;) {
      const res = await fetch(base(`/api/games/${createdBody.code}?full=1`));
      full = (await res.json()) as { teams: Array<Record<string, unknown>> };
      const texts = full.teams.map((t) => (greetingOf(t) as { text: string }).text);
      if (texts.every((t) => t.length > 0) || Date.now() > deadline) break;
      await new Promise((r) => setTimeout(r, 25));
    }
    const texts = full!.teams.map((t) => greetingOf(t).text as string);
    expect(texts).toHaveLength(2);
    expect(texts.every((t) => t.length > 0)).toBe(true);
    expect(new Set(texts).size).toBe(2);

    // Non-full variant: no greeting, no joinToken.
    const plain = await fetch(base(`/api/games/${createdBody.code}`));
    const plainBody = (await plain.json()) as { teams: Array<Record<string, unknown>> };
    expect(plainBody.teams[0]!.greeting).toBeUndefined();
    expect(plainBody.teams[0]!.joinToken).toBeUndefined();
  });
});

describe("GET /api/games/join-info (pre-join team label)", () => {
  /** Create a game via the API and return its teams (label + joinToken). */
  async function createGameWithTeams(teamCount: number) {
    const res = await fetch(base("/api/games"), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ teamCount, theme: "Join info" }),
    });
    expect(res.status).toBe(201);
    const body = (await res.json()) as { teams: Array<{ label: string; joinToken: string }> };
    return body.teams;
  }

  it("valid joinToken → 200 with ONLY the bare team label", async () => {
    const teams = await createGameWithTeams(3);
    const team = teams[1]!;
    const res = await fetch(base(`/api/games/join-info?token=${encodeURIComponent(team.joinToken)}`));
    expect(res.status).toBe(200);
    // Exact shape: the label letter is the ONLY payload (the token is a
    // capability — no team id, no game code, no player list).
    const body = (await res.json()) as Record<string, unknown>;
    expect(body).toEqual({ ok: true, teamLabel: team.label });
  });

  it("bogus token → 404 unknown_join_token", async () => {
    const res = await fetch(base("/api/games/join-info?token=not-a-real-token"));
    expect(res.status).toBe(404);
    const body = (await res.json()) as { ok: boolean; error: string };
    expect(body.ok).toBe(false);
    expect(body.error).toBe("unknown_join_token");
  });

  it("missing token param → 400", async () => {
    const res = await fetch(base("/api/games/join-info"));
    expect(res.status).toBe(400);
    const body = (await res.json()) as { ok: boolean; error: string };
    expect(body.ok).toBe(false);
  });
});

describe("POST /api/games — phase timer config", () => {
  /** Read the stored CardConfig for a freshly created game. */
  async function storedConfig(code: string): Promise<Record<string, unknown>> {
    const game = await srv.hub.gameByCode(code);
    expect(game).not.toBeNull();
    const state = await srv.hub.getOrCreateHubGame(game!.id);
    return state.config as unknown as Record<string, unknown>;
  }

  it("buildTimerSeconds 0 → stored config 0 (untimed), no timer armed", async () => {
    const res = await fetch(base("/api/games"), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ theme: "Zero timers", buildTimerSeconds: 0, scoringTimerSeconds: 0 }),
    });
    expect(res.status).toBe(201);
    const body = (await res.json()) as { code: string; gameId: string };
    const config = await storedConfig(body.code);
    expect(config.buildTimerSeconds).toBe(0);
    expect(config.scoringTimerSeconds).toBe(0);
    // Untimed: nothing armed even after greetings resolve.
    expect(srv.hub.timers.armedFor(body.gameId)).toBeUndefined();
  });

  it("buildTimerSeconds 900 (15 min) → stored config 900", async () => {
    const res = await fetch(base("/api/games"), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ theme: "Fifteen minutes", buildTimerSeconds: 900 }),
    });
    expect(res.status).toBe(201);
    const body = (await res.json()) as { code: string };
    const config = await storedConfig(body.code);
    expect(config.buildTimerSeconds).toBe(900);
    // Unspecified scoring timer keeps the default (300s).
    expect(config.scoringTimerSeconds).toBe(300);
  });

  it("timers inside the config object merge too; top-level overrides win", async () => {
    const res = await fetch(base("/api/games"), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        theme: "Config merge",
        config: { buildTimerSeconds: 120, scoringTimerSeconds: 60 },
        scoringTimerSeconds: 0,
      }),
    });
    expect(res.status).toBe(201);
    const body = (await res.json()) as { code: string };
    const config = await storedConfig(body.code);
    expect(config.buildTimerSeconds).toBe(120);
    expect(config.scoringTimerSeconds).toBe(0);
  });

  it("timers inside config above the 24h cap fall back to the default, not the raw value", async () => {
    // setTimeout overflow guard: 6e6 s (> 2^31−1 ms) would otherwise be armed
    // and clamped by Node to ~1 ms, ending the phase instantly.
    const res = await fetch(base("/api/games"), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        theme: "Over the cap",
        config: { buildTimerSeconds: 6000000, scoringTimerSeconds: 6000000 },
      }),
    });
    expect(res.status).toBe(201);
    const body = (await res.json()) as { code: string };
    const config = await storedConfig(body.code);
    expect(config.buildTimerSeconds).toBe(600);
    expect(config.scoringTimerSeconds).toBe(300);
  });

  it("negative or fractional timers → 400 with a friendly error", async () => {
    const res = await fetch(base("/api/games"), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ theme: "Bad timer", buildTimerSeconds: -5 }),
    });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { ok: boolean; error: string };
    expect(body.ok).toBe(false);
    expect(body.error).toMatch(/buildTimerSeconds/);

    const resFrac = await fetch(base("/api/games"), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ theme: "Bad timer", scoringTimerSeconds: 1.5 }),
    });
    expect(resFrac.status).toBe(400);
  });
});

function greetingOf(team: Record<string, unknown>): { text: string; status: string } {
  return team.greeting as { text: string; status: string };
}

/**
 * Mirror renderTeamCardPng's gather (http/api.ts) and re-render the SAME
 * gather TWICE locally: once with the endpoint's exact finalPass options
 * (feathered stickers + style-pack grading), once crisp (the build-phase
 * look, no finalPass/grading). Returns [finalPassPng, crispPng] for
 * byte-comparison against the PNG the endpoint serves.
 */
async function localFinalPassAndCrispRender(
  game: GameRow,
  teamId: string,
): Promise<[Buffer, Buffer]> {
  const layout = await srv.repo.getLayoutState(teamId, game.round);
  const items = (await srv.repo.listItems(teamId, game.round, ["READY"]))
    .filter((r) => (r.width ?? 0) > 0 && (r.height ?? 0) > 0)
    .map((r) => ({ itemId: r.id, imageUrl: r.imageUrl, width: r.width!, height: r.height! }));
  const greeting = (await srv.repo.listGreetings(game.id, game.round)).find(
    (g) => g.teamId === teamId,
  );
  const baseOpts = { cardRatioW: game.config.cardRatioW, cardRatioH: game.config.cardRatioH };
  const placements = { placements: layout?.placements ?? [] };
  const text = greeting?.text ?? "";
  const finalPassRender = await renderCardPng(items, placements, text, {
    ...baseOpts,
    finalPass: true,
    grading: deriveGradingFromStyle(game.style, teamId),
  });
  const crispRender = await renderCardPng(items, placements, text, baseOpts);
  return [finalPassRender, crispRender];
}

describe("GET /api/games/:code/scoring-card/:cardId?token= (player rating card PNG)", () => {
  /** Create a game, join a player on team A, and drive it to SCORING. */
  async function createGameInScoring(nickname = "Rater"): Promise<{
    code: string;
    gameId: string;
    sessionToken: string;
    firstCardId: string;
  }> {
    const res = await fetch(base("/api/games"), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ teamCount: 2, theme: "Scoring Cards" }),
    });
    const body = (await res.json()) as { gameId: string; code: string };
    // Await the fire-and-forget greeting generation FIRST (mock resolves
    // ~instantly) so the persisted greeting text is stable before the served
    // card is rendered (byte-comparison tests).
    await waitForGreetings(srv.repo, srv.hub, body.gameId, 2);
    const joined = await srv.hub.joinPlayer({
      joinToken: (await srv.repo.listTeams(body.gameId))[0]!.joinToken,
      nickname,
    });
    const now = Date.now();
    await srv.hub.applyEvent(body.gameId, { type: "gm:approveGreetings", now });
    await srv.hub.applyEvent(body.gameId, { type: "gm:stopBuild", now });
    const game = await srv.repo.getGame(body.gameId);
    const order = game?.scoringOrder;
    if (!order || order.round !== 1 || order.cards.length < 2) {
      throw new Error(`no scoring order after gm:stopBuild: ${JSON.stringify(order)}`);
    }
    return { code: body.code, gameId: body.gameId, sessionToken: joined.player.sessionToken, firstCardId: order.cards[0]!.cardId };
  }

  it("unknown code → 404", async () => {
    const res = await fetch(base("/api/games/ZZZZZZ/scoring-card/card-a?token=whatever"));
    expect(res.status).toBe(404);
    const body = (await res.json()) as { ok: boolean; error: string };
    expect(body.ok).toBe(false);
    expect(body.error).toBe("unknown_code");
  });

  it("tokenless (presenter) → 200 PNG — the game code is the capability", async () => {
    const { code, firstCardId } = await createGameInScoring();
    const res = await fetch(base(`/api/games/${code}/scoring-card/${firstCardId}`));
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("image/png");
    expect(res.headers.get("cache-control")).toContain("no-store");
    const buf = Buffer.from(await res.arrayBuffer());
    // PNG magic bytes — a real, decodable image came back (same shape the
    // token'd path serves).
    expect(buf.length).toBeGreaterThan(100);
    expect(buf[0]).toBe(0x89);
    expect(buf.subarray(1, 4).toString("ascii")).toBe("PNG");
  });

  it("unknown token → 403; a token from ANOTHER game → 403 (never leaks cards)", async () => {
    const { code, firstCardId } = await createGameInScoring();
    const stranger = await createGameInScoring("Stranger");
    const resUnknown = await fetch(base(`/api/games/${code}/scoring-card/${firstCardId}?token=no-such-token`));
    expect(resUnknown.status).toBe(403);
    expect(((await resUnknown.json()) as { error: string }).error).toBe("invalid_token");
    const resForeign = await fetch(
      base(`/api/games/${code}/scoring-card/${firstCardId}?token=${stranger.sessionToken}`),
    );
    expect(resForeign.status).toBe(403);
    expect(((await resForeign.json()) as { error: string }).error).toBe("invalid_token");
  });

  it("outside SCORING/JUDGING → 409 not_scoring (no card previews before build ends)", async () => {
    // A token valid for the game, but the game is still in GREETINGS.
    const res = await fetch(base("/api/games"), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ teamCount: 2, theme: "Too Early To Rate" }),
    });
    const body = (await res.json()) as { gameId: string; code: string };
    const joined = await srv.hub.joinPlayer({
      joinToken: (await srv.repo.listTeams(body.gameId))[0]!.joinToken,
      nickname: "Early",
    });
    const resEarly = await fetch(
      base(`/api/games/${body.code}/scoring-card/card-a?token=${joined.player.sessionToken}`),
    );
    expect(resEarly.status).toBe(409);
    const err = (await resEarly.json()) as { ok: boolean; error: string; phase: string };
    expect(err.error).toBe("not_scoring");
    expect(err.phase).toBe("GREETINGS");
  });

  it("SCORING + unknown cardId → 404 unknown_card", async () => {
    const { code, sessionToken } = await createGameInScoring();
    const res = await fetch(base(`/api/games/${code}/scoring-card/card-zzz?token=${sessionToken}`));
    expect(res.status).toBe(404);
    const body = (await res.json()) as { ok: boolean; error: string };
    expect(body.error).toBe("unknown_card");
  });

  it("tokenless + SCORING + unknown cardId → 404 unknown_card (downstream guards kept)", async () => {
    const { code } = await createGameInScoring();
    const res = await fetch(base(`/api/games/${code}/scoring-card/card-zzz`));
    expect(res.status).toBe(404);
    const body = (await res.json()) as { ok: boolean; error: string };
    expect(body.error).toBe("unknown_card");
  });

  it("tokenless outside SCORING/JUDGING → 409 not_scoring (phase gate kept)", async () => {
    // A fresh game sits in GREETINGS — no token, same 409 as with one.
    const res = await fetch(base("/api/games"), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ teamCount: 2, theme: "Tokenless Too Early" }),
    });
    const body = (await res.json()) as { code: string };
    const resEarly = await fetch(
      base(`/api/games/${body.code}/scoring-card/card-a`),
    );
    expect(resEarly.status).toBe(409);
    const err = (await resEarly.json()) as { ok: boolean; error: string; phase: string };
    expect(err.error).toBe("not_scoring");
    expect(err.phase).toBe("GREETINGS");
  });

  it("SCORING → 200 image/png (paper card render behind the anonymous cardId)", async () => {
    const { code, sessionToken, firstCardId } = await createGameInScoring();
    const res = await fetch(base(`/api/games/${code}/scoring-card/${firstCardId}?token=${sessionToken}`));
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("image/png");
    expect(res.headers.get("cache-control")).toContain("no-store");
    const buf = Buffer.from(await res.arrayBuffer());
    // PNG magic bytes (\x89PNG) — a real, decodable image came back.
    expect(buf.length).toBeGreaterThan(100);
    expect(buf[0]).toBe(0x89);
    expect(buf.subarray(1, 4).toString("ascii")).toBe("PNG");
  });

  it("SCORING → serves the byte-identical finalPass render (and NOT the crisp build render)", async () => {
    const { code, gameId, sessionToken, firstCardId } = await createGameInScoring();
    const res = await fetch(
      base(`/api/games/${code}/scoring-card/${firstCardId}?token=${sessionToken}`),
    );
    expect(res.status).toBe(200);
    const fetched = Buffer.from(await res.arrayBuffer());
    const game = (await srv.repo.getGame(gameId))!;
    const card = game.scoringOrder!.cards.find((c) => c.cardId === firstCardId)!;
    const [finalPassRender, crispRender] = await localFinalPassAndCrispRender(game, card.teamId);
    // Byte-identical to the endpoint's own gather+render (deterministic
    // renderer — see card-render.test.ts's byte-determinism pins).
    expect(Buffer.compare(fetched, finalPassRender)).toBe(0);
    // …and distinct from the crisp build-phase render (finalPass grading,
    // neutral vignette included, applies even for a zero-item card).
    expect(Buffer.compare(fetched, crispRender)).not.toBe(0);
  });

  /**
   * END-TO-END: a seeded game with READY items (real sticker PNGs on disk)
   * and a persisted layout → the scoring-card PNG must decode to a REAL,
   * non-paper pixel-variance image (the stickers actually drawn), and must
   * match the local finalPass render byte-for-byte (parity — same
   * gather+render path: renderTeamCardPng in api.ts).
   */
  it("SCORING → decodes to a non-paper pixel-variance render with local finalPass parity", async () => {
    const { code, gameId, sessionToken, firstCardId } = await createGameInScoring();
    const game = (await srv.repo.getGame(gameId))!;
    const card = game.scoringOrder!.cards.find((c) => c.cardId === firstCardId)!;
    const teamId = card.teamId;
    const round = game.round;

    // 1. Seed a READY item with a REAL sticker PNG in the default storage
    //    dir — the same DEFAULT_ITEMS_DIR the renderer reads from.
    const sticker = await writeSticker(DEFAULT_ITEMS_DIR, `seed-${gameId}-item`, "red balloon");
    const item = await srv.repo.createItem({
      teamId,
      playerId: "seed-player",
      round,
      promptRaw: "a red balloon",
      status: "GENERATING",
    });
    await srv.repo.updateItem(item.id, {
      status: "READY",
      imageUrl: sticker.imageUrl,
      width: sticker.width,
      height: sticker.height,
      placedAt: Date.now(),
    });

    // 2. Persist the layout: one centered hero placement for that item,
    //    scaled through the same geometry the renderer maps through (65%
    //    of the card width — the "fixed 65% centered" montage policy).
    const cardBox = cardBoxNormalized(RATIO_W, RATIO_H);
    const k = baseFit(cardBox);
    const pxPerUnit = STAGE_W / cardBox.w;
    const heroDisplayPx = 0.65 * STAGE_W;
    const heroScale = heroDisplayPx / (REF_SIZE * k * pxPerUnit);
    const placements = [{ itemId: item.id, x: cardBox.w / 2, y: 550, scale: heroScale, rotation: 0, zIndex: 0 }];
    await srv.repo.upsertLayoutState(teamId, round, {
      version: 2,
      source: "montage",
      placements,
      greetingStyle: null,
      critique: null,
    });

    // 3. Fetch the scoring card with the player token.
    const res = await fetch(
      base(`/api/games/${code}/scoring-card/${firstCardId}?token=${sessionToken}`),
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("image/png");
    const fetched = Buffer.from(await res.arrayBuffer());

    // 4. Decode and assert REAL sticker pixels: a blank/paper-only render
    //    (the bug under test) would count ZERO non-paper pixels around the
    //    hero placement. With the sticker drawn, they are thousands.
    const meta = await sharp(fetched).metadata();
    const width = meta.width!;
    const raw = await sharp(fetched).ensureAlpha().raw().toBuffer();
    const nonPaper = (() => {
      let count = 0;
      for (let i = 0; i < raw.length; i += 4) {
        if (!isPaper([raw[i]!, raw[i + 1]!, raw[i + 2]!, raw[i + 3]!])) count++;
      }
      return count;
    })();
    expect(nonPaper).toBeGreaterThan(20_000);
    // Sample inside the mapped hero box (centered at 65% width): the pixel
    // must NOT be paper — the sticker is actually composited.
    const heroCx = Math.round(placements[0]!.x * pxPerUnit);
    const heroCy = Math.round(placements[0]!.y * (STAGE_H / cardBox.h));
    expect(heroCx).toBe(Math.round(STAGE_W / 2)); // centered
    // Sample a small region around the hero center (±20px): a single pixel
    // can land on a sticker's own paper-colored area; the hero box center
    // must contain at least one sticker pixel in the sampled window.
    const sampled = [
      pixelAt(raw, heroCx, heroCy + 40, width),
      pixelAt(raw, heroCx - 20, heroCy, width),
      pixelAt(raw, heroCx + 20, heroCy, width),
      pixelAt(raw, heroCx, heroCy - 20, width),
      pixelAt(raw, heroCx, heroCy + 20, width),
    ];
    const anyNonPaper = sampled.some((px) => !isPaper(px));
    if (!anyNonPaper) {
      console.log(
        `[scoring-card] FAIL: no non-paper pixels in hero window (heroCx=${heroCx}, heroCy=${heroCy}, nonPaper=${nonPaper})`,
      );
    }
    expect(anyNonPaper).toBe(true);

    // 5. Local finalPass render parity: the same gather+render path
    //    (renderTeamCardPng) backs the endpoint — the fetched scoring render
    //    must be byte-identical to the local finalPass render of the same
    //    state.
    const [finalPassRender] = await localFinalPassAndCrispRender(game, teamId);
    expect(Buffer.compare(fetched, finalPassRender)).toBe(0);
  });

  /**
   * Seed a READY montage row (repo) + a distinctive PNG on disk under the
   * per-game montage storage root ({DEFAULT_MONTAGE_DIR}/{gameId}/{teamId})
   * — the same 1:1 imageUrl→fs mapping the accumulator persists (solid blue
   * pixels, so the served poster bytes can never collide with the composed
   * card render). The dir is registered for afterEach cleanup.
   */
  async function seedReadyMontage(gameId: string, teamId: string, round: number) {
    const bytes = await sharp({
      create: { width: 64, height: 64, channels: 3, background: { r: 20, g: 80, b: 200 } },
    })
      .png()
      .toBuffer();
    const fileName = `montage-seed-${round}.png`;
    const dir = path.join(DEFAULT_MONTAGE_DIR, gameId, teamId);
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, fileName), bytes);
    seededMontageGameIds.push(gameId);
    await srv.repo.upsertMontageState(teamId, round, {
      patch: {
        status: "READY",
        imageUrl: `/static/montages/${gameId}/${teamId}/${fileName}`,
      },
    });
    return { bytes };
  }

  it("?variant=poster READY montage row → serves the persisted poster file, NOT the composed render", async () => {
    const { code, gameId, sessionToken, firstCardId } = await createGameInScoring();
    const game = (await srv.repo.getGame(gameId))!;
    const card = game.scoringOrder!.cards.find((c) => c.cardId === firstCardId)!;
    const { bytes } = await seedReadyMontage(gameId, card.teamId, game.round);

    // Poster variant → the READY montage file, byte-identical to what the
    // accumulator persisted (imageUrl basename maps onto the storage root).
    const res = await fetch(
      base(`/api/games/${code}/scoring-card/${firstCardId}?token=${sessionToken}&variant=poster`),
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("image/png");
    expect(res.headers.get("cache-control")).toContain("no-store");
    const fetched = Buffer.from(await res.arrayBuffer());
    expect(Buffer.compare(fetched, bytes)).toBe(0);

    // Default variant (no ?variant) → the composed render, distinct from the
    // poster bytes (the poster never leaks into the sticker side).
    const composed = await fetch(
      base(`/api/games/${code}/scoring-card/${firstCardId}?token=${sessionToken}`),
    );
    expect(composed.status).toBe(200);
    const composedBytes = Buffer.from(await composed.arrayBuffer());
    expect(Buffer.compare(composedBytes, bytes)).not.toBe(0);
  });

  it("?variant=poster fallback (no row / FALLBACK row / READY row, file gone) → composed render identical to default", async () => {
    const { code, gameId, sessionToken, firstCardId } = await createGameInScoring();
    const game = (await srv.repo.getGame(gameId))!;
    const card = game.scoringOrder!.cards.find((c) => c.cardId === firstCardId)!;
    const posterUrl = base(
      `/api/games/${code}/scoring-card/${firstCardId}?token=${sessionToken}&variant=poster`,
    );

    // The composed-render baseline (default variant, same card).
    const defaultRes = await fetch(
      base(`/api/games/${code}/scoring-card/${firstCardId}?token=${sessionToken}`),
    );
    expect(defaultRes.status).toBe(200);
    const defaultBytes = Buffer.from(await defaultRes.arrayBuffer());

    // (a) No montage row at all → composed fallback.
    const resNoRow = await fetch(posterUrl);
    expect(resNoRow.status).toBe(200);
    expect(resNoRow.headers.get("content-type")).toBe("image/png");
    expect(Buffer.compare(Buffer.from(await resNoRow.arrayBuffer()), defaultBytes)).toBe(0);

    // (b) FALLBACK row (the accumulator's fail-open state, imageUrl null)
    //     → composed fallback.
    await srv.repo.upsertMontageState(card.teamId, game.round, {
      patch: { status: "FALLBACK", fallbackUsed: true, imageUrl: null },
    });
    const resFallback = await fetch(posterUrl);
    expect(resFallback.status).toBe(200);
    expect(Buffer.compare(Buffer.from(await resFallback.arrayBuffer()), defaultBytes)).toBe(0);

    // (c) READY row whose file never landed on disk → composed fallback
    //     (the fs stat on the reconstructed path throws).
    await srv.repo.upsertMontageState(card.teamId, game.round, {
      patch: {
        status: "READY",
        fallbackUsed: false,
        imageUrl: `/static/montages/${gameId}/${card.teamId}/montage-gone.png`,
      },
    });
    const resGone = await fetch(posterUrl);
    expect(resGone.status).toBe(200);
    expect(Buffer.compare(Buffer.from(await resGone.arrayBuffer()), defaultBytes)).toBe(0);
  });

  /**
   * Tokenless ?variant=poster (the presenter's poster-first flip URL): the
   * seeded READY montage file must be served byte-identically WITHOUT a
   * token — same poster bytes the players' tokens already get.
   */
  it("tokenless ?variant=poster → serves the persisted poster (presenter flip view)", async () => {
    const { code, gameId, firstCardId } = await createGameInScoring();
    const game = (await srv.repo.getGame(gameId))!;
    const card = game.scoringOrder!.cards.find((c) => c.cardId === firstCardId)!;
    const { bytes } = await seedReadyMontage(gameId, card.teamId, game.round);
    const res = await fetch(
      base(`/api/games/${code}/scoring-card/${firstCardId}?variant=poster`),
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("image/png");
    expect(Buffer.compare(Buffer.from(await res.arrayBuffer()), bytes)).toBe(0);
  });

  /**
   * Tokenless composed render end-to-end (same seed as the token'd test
   * above): the presenter's sticker-card flip side must decode to a REAL,
   * non-paper pixel-variance render — the stickers actually drawn.
   */
  it("tokenless SCORING → decodes to a non-paper pixel-variance render", async () => {
    const { code, gameId, firstCardId } = await createGameInScoring();
    const game = (await srv.repo.getGame(gameId))!;
    const card = game.scoringOrder!.cards.find((c) => c.cardId === firstCardId)!;
    const teamId = card.teamId;
    const round = game.round;

    // Same seed as the token'd e2e test: a READY item with a REAL sticker
    // PNG + a persisted centered hero layout placement.
    const sticker = await writeSticker(DEFAULT_ITEMS_DIR, `seed-${gameId}-item-tl`, "red balloon");
    const item = await srv.repo.createItem({
      teamId,
      playerId: "seed-player",
      round,
      promptRaw: "a red balloon",
      status: "GENERATING",
    });
    await srv.repo.updateItem(item.id, {
      status: "READY",
      imageUrl: sticker.imageUrl,
      width: sticker.width,
      height: sticker.height,
      placedAt: Date.now(),
    });
    const cardBox = cardBoxNormalized(RATIO_W, RATIO_H);
    const k = baseFit(cardBox);
    const pxPerUnit = STAGE_W / cardBox.w;
    const heroDisplayPx = 0.65 * STAGE_W;
    const heroScale = heroDisplayPx / (REF_SIZE * k * pxPerUnit);
    const heroCx = Math.round((cardBox.w / 2) * pxPerUnit);
    const heroCy = Math.round(550 * (STAGE_H / cardBox.h));
    await srv.repo.upsertLayoutState(teamId, round, {
      version: 2,
      source: "montage",
      placements: [{ itemId: item.id, x: cardBox.w / 2, y: 550, scale: heroScale, rotation: 0, zIndex: 0 }],
      greetingStyle: null,
      critique: null,
    });

    // Tokenless fetch (the presenter URL) — must behave identically.
    const res = await fetch(base(`/api/games/${code}/scoring-card/${firstCardId}`));
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("image/png");
    const fetched = Buffer.from(await res.arrayBuffer());

    // Decode + non-paper pixel variance (blank/paper-only render = the bug
    // under test): thousands of non-paper pixels + sticker pixels inside
    // the mapped hero window.
    const meta = await sharp(fetched).metadata();
    const width = meta.width!;
    const raw = await sharp(fetched).ensureAlpha().raw().toBuffer();
    let nonPaper = 0;
    for (let i = 0; i < raw.length; i += 4) {
      if (!isPaper([raw[i]!, raw[i + 1]!, raw[i + 2]!, raw[i + 3]!])) nonPaper++;
    }
    expect(nonPaper).toBeGreaterThan(20_000);
    const sampled = [
      pixelAt(raw, heroCx, heroCy + 40, width),
      pixelAt(raw, heroCx - 20, heroCy, width),
      pixelAt(raw, heroCx + 20, heroCy, width),
      pixelAt(raw, heroCx, heroCy - 20, width),
      pixelAt(raw, heroCx, heroCy + 20, width),
    ];
    expect(sampled.some((px) => !isPaper(px))).toBe(true);
  });
});

/**
 * Blank scoring card for 0-prompt teams / round 2+ — repro: the greeting
 * lookup in renderTeamCardPng was STRICTLY round-scoped, but greeting rows
 * only exist for round 1 (created once at POST /api/games; per-team AI
 * failures drop rows silently; round 2+ has none). Round 2+ cards for any
 * team without a same-round greeting row rendered as a blank pale paper
 * card. The fix falls back to the team's LATEST earlier-round greeting.
 */
describe("scoring card — 0-prompt team / round 2+ greeting fallback", () => {
  it("round-1 card for a 0-prompt team carries its greeting; round-2 card falls back to it (byte parity)", async () => {
    // 1. 2-team mock game — greeting generation fires for BOTH teams at
    //    creation (mock resolves ~instantly).
    const res = await fetch(base("/api/games"), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ teamCount: 2, theme: "Greeting Fallback" }),
    });
    const body = (await res.json()) as { gameId: string; code: string };
    await waitForGreetings(srv.repo, srv.hub, body.gameId, 2);
    const teams = await srv.repo.listTeams(body.gameId);
    const teamA = teams[0]!;
    const teamB = teams[1]!;

    // Team A submits a prompt (one READY sticker); team B submits NOTHING.
    const sticker = await writeSticker(DEFAULT_ITEMS_DIR, `seed-${body.gameId}-fb`, "red balloon");
    const item = await srv.repo.createItem({
      teamId: teamA.id,
      playerId: "seed-player",
      round: 1,
      promptRaw: "a red balloon",
      status: "GENERATING",
    });
    await srv.repo.updateItem(item.id, {
      status: "READY",
      imageUrl: sticker.imageUrl,
      width: sticker.width,
      height: sticker.height,
      placedAt: Date.now(),
    });

    // 2. Drive round 1 → SCORING and capture team B's round-1 card id + the
    //    empty-greeting control render (the blank pale card the bug draws).
    await srv.hub.applyEvent(body.gameId, { type: "gm:approveGreetings", now: Date.now() });
    await srv.hub.applyEvent(body.gameId, { type: "gm:stopBuild", now: Date.now() });
    const game1 = (await srv.repo.getGame(body.gameId))!;
    const cardB1 = game1.scoringOrder!.cards.find((c) => c.teamId === teamB.id)!;
    const emptyControl = await renderCardPng([], { placements: [] }, "", {
      cardRatioW: game1.config.cardRatioW,
      cardRatioH: game1.config.cardRatioH,
      finalPass: true,
      grading: deriveGradingFromStyle(game1.style, teamB.id),
    });

    // Round-1 tokenless GET (the game code is the capability): 200 PNG and
    // NOT the empty-greeting control — team B's round-1 greeting is drawn.
    const res1 = await fetch(base(`/api/games/${body.code}/scoring-card/${cardB1.cardId}`));
    expect(res1.status).toBe(200);
    expect(res1.headers.get("content-type")).toBe("image/png");
    const bytes1 = Buffer.from(await res1.arrayBuffer());
    expect(Buffer.compare(bytes1, emptyControl)).not.toBe(0);

    // 3. Drive to round 2: RESULTS → gm:newRound (GREETINGS, round 2 — NO
    //    new greeting generation: that only fires at POST /api/games) →
    //    setTheme / approveGreetings / stopBuild (SCORING again).
    await srv.hub.applyEvent(body.gameId, { type: "gm:stopScoring", now: Date.now() });
    await srv.hub.applyEvent(body.gameId, { type: "gm:pickWinner", teamId: teamA.id, now: Date.now() });
    const acked = await srv.hub.applyEvent(body.gameId, { type: "reveal:ack", now: Date.now() });
    if (!acked.ok) throw new Error(`reveal:ack failed: ${acked.reason}`);
    await srv.hub.applyEvent(body.gameId, { type: "gm:newRound", now: Date.now() });
    await srv.hub.applyEvent(body.gameId, { type: "gm:setTheme", theme: "Greeting Fallback Round 2", now: Date.now() });
    await srv.hub.applyEvent(body.gameId, { type: "gm:approveGreetings", now: Date.now() });
    const stopped = await srv.hub.applyEvent(body.gameId, { type: "gm:stopBuild", now: Date.now() });
    if (!stopped.ok) throw new Error(`gm:stopBuild failed: ${stopped.reason}`);

    const game2 = (await srv.repo.getGame(body.gameId))!;
    expect(game2.round).toBe(2);
    // Round 2 has NO greeting rows at all (generation is creation-only).
    expect(await srv.repo.listGreetings(body.gameId, 2)).toHaveLength(0);
    const cardB2 = game2.scoringOrder!.cards.find((c) => c.teamId === teamB.id)!;

    // 4. Team B's round-2 card must byte-equal the render carrying its
    //    ROUND-1 greeting (the latest earlier-round fallback)...
    const round1Greeting = (await srv.repo.listGreetings(body.gameId, 1)).find(
      (g) => g.teamId === teamB.id,
    )!;
    const expected2 = await renderCardPng([], { placements: [] }, round1Greeting.text, {
      cardRatioW: game2.config.cardRatioW,
      cardRatioH: game2.config.cardRatioH,
      finalPass: true,
      grading: deriveGradingFromStyle(game2.style, teamB.id),
    });
    const res2 = await fetch(base(`/api/games/${body.code}/scoring-card/${cardB2.cardId}`));
    expect(res2.status).toBe(200);
    expect(res2.headers.get("content-type")).toBe("image/png");
    const bytes2 = Buffer.from(await res2.arrayBuffer());
    expect(Buffer.compare(bytes2, expected2)).toBe(0);
    // ...and must NOT be the blank empty-greeting control.
    expect(Buffer.compare(bytes2, emptyControl)).not.toBe(0);
  });
});

describe("GET /api/games/:code/export/cards (all-cards zip export)", () => {
  /**
   * Create a game and drive it to SCORING (same steps as the scoring-card
   * helper above, without the player join — exports are code-as-capability).
   */
  async function createGameInScoring(): Promise<{ code: string; gameId: string; teams: { id: string; name: string }[] }> {
    const res = await fetch(base("/api/games"), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ teamCount: 2, theme: "Team Exports" }),
    });
    const body = (await res.json()) as { gameId: string; code: string };
    await waitForGreetings(srv.repo, srv.hub, body.gameId, 2);
    await srv.hub.applyEvent(body.gameId, { type: "gm:approveGreetings", now: Date.now() });
    await srv.hub.applyEvent(body.gameId, { type: "gm:stopBuild", now: Date.now() });
    const teams = (await srv.repo.listTeams(body.gameId)).map((t) => ({ id: t.id, name: t.name }));
    return { code: body.code, gameId: body.gameId, teams };
  }

  /** Drive a SCORING-phase game to RESULTS via hub events (same ladder the
   *  ws integration tests use): stopScoring → pickWinner → reveal:ack. */
  async function driveToResults(gameId: string, winnerTeamId: string): Promise<void> {
    await srv.hub.applyEvent(gameId, { type: "gm:stopScoring", now: Date.now() });
    await srv.hub.applyEvent(gameId, { type: "gm:pickWinner", teamId: winnerTeamId, now: Date.now() });
    const acked = await srv.hub.applyEvent(gameId, { type: "reveal:ack", now: Date.now() });
    if (!acked.ok) throw new Error(`reveal:ack failed: ${acked.reason}`);
  }

  /** Seed a READY montage row + poster file for a team; returns the bytes. */
  async function seedPoster(gameId: string, teamId: string, round: number, ext: "png" | "jpg"): Promise<Buffer> {
    const bytes =
      ext === "png"
        ? await sharp({ create: { width: 64, height: 64, channels: 3, background: { r: 20, g: 80, b: 200 } } }).png().toBuffer()
        : await sharp({ create: { width: 64, height: 64, channels: 3, background: { r: 200, g: 80, b: 20 } } }).jpeg().toBuffer();
    const fileName = `montage-seed-zip.${ext}`;
    const dir = path.join(DEFAULT_MONTAGE_DIR, gameId, teamId);
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, fileName), bytes);
    seededMontageGameIds.push(gameId);
    await srv.repo.upsertMontageState(teamId, round, {
      patch: { status: "READY", imageUrl: `/static/montages/${gameId}/${teamId}/${fileName}` },
    });
    return bytes;
  }

  /** Mirror of the endpoint's filename sanitizer (keep in sync). */
  const sanitize = (name: string) =>
    name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 64) || "team";

  /** Card label per team from the game's scoring order (label identity, not team names). */
  const cardLabelForTeam = async (gameId: string, teamId: string): Promise<string> => {
    const game = (await srv.repo.getGame(gameId))!;
    const card = game.scoringOrder?.cards.find((c) => c.teamId === teamId);
    if (!card) throw new Error(`no scoring-order card for team ${teamId}`);
    return card.label;
  };

  const expectPng = (buf: Buffer) => {
    expect(buf[0]).toBe(0x89);
    expect(buf.subarray(1, 4).toString("ascii")).toBe("PNG");
  };

  it("unknown code → 404 unknown_code", async () => {
    const res = await fetch(base("/api/games/ZZZZZZ/export/cards"));
    expect(res.status).toBe(404);
    expect(((await res.json()) as { error: string }).error).toBe("unknown_code");
  });

  it("phase guard: GREETINGS / BUILD / SCORING / JUDGING / REVEAL → 409 not_exportable", async () => {
    // GREETINGS → BUILD.
    const res = await fetch(base("/api/games"), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ teamCount: 2, theme: "Too Early To Zip" }),
    });
    const body = (await res.json()) as { gameId: string; code: string };
    await waitForGreetings(srv.repo, srv.hub, body.gameId, 2);
    const teams = await srv.repo.listTeams(body.gameId);
    const teamId = teams[0]!.id;

    const fetchZip = async (code: string) => fetch(base(`/api/games/${code}/export/cards`));
    const expectGuard = async (res2: Response, phase: string) => {
      expect(res2.status).toBe(409);
      const err = (await res2.json()) as { ok: boolean; error: string; phase: string };
      expect(err.error).toBe("not_exportable");
      expect(err.phase).toBe(phase);
    };

    await expectGuard(await fetchZip(body.code), "GREETINGS");
    await srv.hub.applyEvent(body.gameId, { type: "gm:approveGreetings", now: Date.now() });
    await expectGuard(await fetchZip(body.code), "BUILD");

    // SCORING.
    await srv.hub.applyEvent(body.gameId, { type: "gm:stopBuild", now: Date.now() });
    await expectGuard(await fetchZip(body.code), "SCORING");

    // JUDGING.
    await srv.hub.applyEvent(body.gameId, { type: "gm:stopScoring", now: Date.now() });
    await expectGuard(await fetchZip(body.code), "JUDGING");

    // REVEAL.
    await srv.hub.applyEvent(body.gameId, { type: "gm:pickWinner", teamId, now: Date.now() });
    await expectGuard(await fetchZip(body.code), "REVEAL");
  });

  it("happy path: 2 teams → 200 zip (PK magic), 4 entries, poster bytes identical to disk, sticker entries PNG", async () => {
    const { code, gameId, teams } = await createGameInScoring();
    const game = (await srv.repo.getGame(gameId))!;
    const [teamA, teamB] = teams;
    const posterA = await seedPoster(gameId, teamA!.id, game.round, "png");
    const posterB = await seedPoster(gameId, teamB!.id, game.round, "png");
    await driveToResults(gameId, teamA!.id);

    // Filenames come from the scoring-order card labels ("Card A" → card-a),
    // never from real team names.
    const nameA = sanitize(await cardLabelForTeam(gameId, teamA!.id));
    const nameB = sanitize(await cardLabelForTeam(gameId, teamB!.id));

    const res = await fetch(base(`/api/games/${code}/export/cards`));
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/zip");
    expect(res.headers.get("cache-control")).toContain("no-store");
    const disposition = res.headers.get("content-disposition") ?? "";
    expect(disposition).toContain("attachment");
    expect(disposition).toContain(`cardcrafters-cards-${code}.zip`);

    const zipBytes = Buffer.from(await res.arrayBuffer());
    // Zip local-file-header magic.
    expect(zipBytes[0]).toBe(0x50);
    expect(zipBytes[1]).toBe(0x4b);
    expect(zipBytes[2]).toBe(0x03);
    expect(zipBytes[3]).toBe(0x04);

    const { default: AdmZip } = await import("adm-zip");
    const zip = new AdmZip(zipBytes);
    const entries = zip.getEntries();
    expect(entries.length).toBe(4);
    const byName = new Map(entries.map((e) => [e.entryName, e.getData()]));
    for (const name of [nameA, nameB]) {
      expect(byName.has(`${name}-poster.png`)).toBe(true);
      expect(byName.has(`${name}-card.png`)).toBe(true);
    }
    // Filenames are label-based ("Card A" → card-a-poster.png), never team names.
    for (const entry of entries) {
      expect(entry.entryName).toMatch(/^card-[a-z]-(poster|card)\.png$/);
    }
    expect(nameA).not.toBe(nameB);
    // Posters served AS-IS — byte-identical to the persisted montage files.
    expect(Buffer.compare(byName.get(`${nameA}-poster.png`)!, posterA)).toBe(0);
    expect(Buffer.compare(byName.get(`${nameB}-poster.png`)!, posterB)).toBe(0);
    // Sticker cards are composed renders — valid PNGs.
    expectPng(byName.get(`${nameA}-card.png`)!);
    expectPng(byName.get(`${nameB}-card.png`)!);
  });

  it("poster fallback (no montage row) → zip still serves composed PNG posters", async () => {
    const { code, gameId, teams } = await createGameInScoring();
    await driveToResults(gameId, teams[0]!.id);

    const res = await fetch(base(`/api/games/${code}/export/cards`));
    expect(res.status).toBe(200);
    const zipBytes = Buffer.from(await res.arrayBuffer());

    const { default: AdmZip } = await import("adm-zip");
    const entries = new AdmZip(zipBytes).getEntries();
    expect(entries.length).toBe(4);
    for (const entry of entries) {
      expectPng(entry.getData());
    }
  });
});