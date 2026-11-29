/**
 * DemoHub — in-memory demo rooms (Steps 9-12).
 *
 * A GM creates a demo, players join via /demo/[id] and each receives one
 * AI-generated greeting-card text message. Hard rules:
 *  - MAX 5 players per room (MAX_DEMO_PLAYERS);
 *  - NO timers / scoring / judging — one greeting per player, that's it;
 *  - FULLY separate from the real game state: no repo, no GameHub, nothing
 *    persisted. Everything lives in this Map and dies with the process;
 *  - rooms older than DEMO_TTL_MS are pruned on the next join;
 *  - a disconnected player keeps their slot for a 60 s grace window
 *    (graceMs is injectable for tests) so a page refresh doesn't lose it.
 *
 * The AI call is fired ONCE per room at creation, WITHOUT a gameId — the
 * router deliberately bypasses the per-game budget for game-less calls
 * (see AiRouter.run). The variations promise NEVER rejects: any failure
 * (shape mismatch, rejection, 10 s timeout, empty list) falls back to a
 * static pool of cheerful greeting messages.
 *
 * PLAYABLE DEMO MODE (stickers): players additionally submit short prompts
 * (submitPrompt) that are validated (word count, cooldown, per-player card /
 * in-flight caps, moderation — fail-closed) and then generated into sticker
 * PNGs under public/static/demo (generateSticker, fire-and-forget). Items
 * live on the room Map and die with it (endDemo / TTL prune); in-flight
 * generations re-check the room before reporting and drop silently.
 */

import { randomBytes } from "node:crypto";
import { rm } from "node:fs/promises";
import path from "node:path";

import {
  countWords,
  DEMO_COOLDOWN_MS,
  DEMO_MAX_INFLIGHT,
  DEMO_TTL_MS,
  MAX_DEMO_PLAYERS,
  MAX_DEMO_STICKERS_PER_CARD,
  MAX_PROMPT_WORDS,
  moderationSchema,
  demoStickerSchema,
  type DemoSticker,
} from "@cardcrafters/shared";

import type { AiRouter } from "../ai/router";
import {
  DEFAULT_DEMO_STATIC_DIR,
  demoPlacementFor,
  generateDemoSticker,
} from "./demo-image";

/** The only router capability the hub needs (structural — easy to stub). */
export type DemoAi = Pick<AiRouter, "run">;

/** One joined demo player. */
export interface DemoPlayer {
  playerNumber: number;
  greeting: string;
  lastSeenAt: number;
}

/** One demo sticker request (in-memory, dies with the room). */
export interface DemoItem {
  itemId: string;
  playerNumber: number;
  prompt: string;
  status: "generating" | "ready" | "failed";
  imageUrl?: string;
  width?: number;
  height?: number;
  placement?: { x: number; y: number; scale: number; rotation: number };
}

/** A live demo room. */
export interface DemoRoom {
  id: string;
  createdAt: number;
  /** Never rejects; resolves to at least one greeting string. */
  variations: Promise<string[]>;
  players: Map<string, DemoPlayer>;
  /** Sticker items this room has accumulated (keyed by itemId). */
  items: Map<string, DemoItem>;
  /** Pending disconnect-grace timers per player token. */
  graceTimers: Map<string, NodeJS.Timeout>;
}

/** Result of DemoHub.submitPrompt. */
export type DemoSubmitResult =
  | { ok: true; itemId: string }
  | { ok: false; code: "unknown_demo" | "validation" | "card_full" | "too_many_inflight" }
  | { ok: false; code: "cooldown"; retryMs: number }
  | { ok: false; code: "moderation"; error?: string };

/** Sticker lifecycle events pushed out of the hub (wired to /demo sockets). */
export type DemoStickerEvent = "demo:sticker:ready" | "demo:sticker:failed";
export type DemoStickerEventHandler = (
  demoId: string,
  event: DemoStickerEvent,
  payload: unknown,
) => void;

export type DemoJoinResult =
  | { ok: true; playerToken: string; playerNumber: number; greeting: string; capacity: number }
  | { ok: false; error: string };

/**
 * Static fallback pool — used when the AI call fails / times out / returns an
 * unusable shape. Cheerful, celebration-themed, exactly 5 entries.
 */
export const DEMO_FALLBACK_GREETINGS: readonly string[] = [
  "Happy everything, you wonderful human — this card is 100% recycled joy, made just for you!",
  "Wishing you cake for breakfast and confetti in every corner of your day. Celebrate loudly!",
  "May your day be hand-made, heart-shaped, and glued together with the good glue. You deserve it!",
  "Sending you a paper hug, a ribbon bow, and exactly zero instructions — fold your day however you like!",
  "Another trip around the sun, and you made it look easy. Here's to glitter, giggles, and you!",
] as const;

/** AI call timeout for the one-shot variations fetch. */
const VARIATIONS_TIMEOUT_MS = 10_000;

/** Extract a usable string[] from the (validated-but-unknown) ai.run result. */
function extractVariations(result: unknown): string[] {
  const data = (result as { data?: unknown } | null | undefined)?.data;
  const raw = (data as { variations?: unknown } | null | undefined)?.variations;
  if (!Array.isArray(raw)) return [];
  const cleaned = raw
    .filter((v): v is string => typeof v === "string" && v.trim().length > 0)
    .map((v) => v.trim());
  return cleaned;
}

/**
 * DemoHub construction options (or, shorthand, a bare change callback).
 * All fields optional — the callback shorthand keeps working.
 */
export type DemoHubOptions = {
  /** Grace window after a player disconnects before their slot is freed. */
  graceMs?: number;
  /** Fired after a slot change with NO socket-layer broadcast of its own
   *  (disconnect-grace expiry; TTL prune of a room that still had players).
   *  Lets the server push a fresh demo:state to the room's GM. */
  onPlayersChanged?: (demoId: string) => void;
  /** Fired when a sticker finishes (ready) or fails — the server relays it
   *  to the /demo room. Called ONLY while the room still exists. */
  onStickerEvent?: DemoStickerEventHandler;
  /** Static root the generated demo PNGs are written under (defaults to
   *  apps/web/public/static, served at /static/* by server.ts). */
  staticDir?: string;
};

export class DemoHub {
  private readonly rooms = new Map<string, DemoRoom>();
  private readonly ai: DemoAi;
  /** Grace window after a player disconnects before their slot is freed. */
  private readonly graceMs: number;
  /** Optional slot-change hook (see DemoHubOptions.onPlayersChanged). */
  private readonly onPlayersChanged?: (demoId: string) => void;
  /** Optional sticker-lifecycle hook (see DemoHubOptions.onStickerEvent). */
  private readonly onStickerEvent?: DemoStickerEventHandler;
  /** Static root demo PNGs are written under. */
  private readonly staticDir: string;
  /** Resolved static root — containment anchor for best-effort PNG cleanup
   *  (same traversal-guard style as server.ts's /static handler). */
  private readonly staticRoot: string;
  /** Per-PLAYER-token submission cooldown anchors (unix ms) — outlives rooms
   *  (anti-spam, not per-room state). Anchored at ACCEPT time, same as the
   *  real pipeline. Cleared for a room's players on endDemo (F7).
   */
  private readonly cooldowns = new Map<string, number>();
  /** Per-playerToken submission chains (F2): serializes submitPrompt so the
   *  limit checks + item creation are ATOMIC per player — a burst of
   *  concurrent demo:prompt messages cannot slip past cooldown / inflight /
   *  card caps between check and act. Cross-player concurrency is unaffected.
   *  Entries are settled promises left in place (bounded by player count —
   *  demos are in-memory and die with the process). */
  private readonly promptChains = new Map<string, Promise<unknown>>();

  constructor(ai: DemoAi, opts: DemoHubOptions | ((demoId: string) => void) = {}) {
    this.ai = ai;
    if (typeof opts === "function") {
      this.graceMs = 60_000;
      this.onPlayersChanged = opts;
    } else {
      this.graceMs = opts.graceMs ?? 60_000;
      this.onPlayersChanged = opts.onPlayersChanged;
      this.onStickerEvent = opts.onStickerEvent;
    }
    this.staticDir = typeof opts === "function" ? DEFAULT_DEMO_STATIC_DIR : (opts.staticDir ?? DEFAULT_DEMO_STATIC_DIR);
    this.staticRoot = path.resolve(this.staticDir);
  }

  /**
   * Create a room and kick off the ONE greeting-variations AI call (no
   * gameId → per-game budget bypass, see AiRouter.run). Returns immediately;
   * players joining before the call resolves wait on the promise in
   * joinPlayer. The promise never rejects.
   */
  createDemo(): string {
    let id = randomBytes(3).toString("hex"); // 6 lowercase hex chars
    while (this.rooms.has(id)) id = randomBytes(3).toString("hex"); // retry on collision
    this.rooms.set(id, {
      id,
      createdAt: Date.now(),
      variations: this.loadVariations(),
      players: new Map(),
      items: new Map(),
      graceTimers: new Map(),
    });
    return id;
  }

  /**
   * Join (or rejoin) a room. Rejoin = token already known → same
   * number/greeting, grace timer cleared. New join requires free capacity.
   */
  async joinPlayer(id: string, playerToken?: string): Promise<DemoJoinResult> {
    this.pruneRooms();
    const room = this.rooms.get(id);
    if (!room) return { ok: false, error: "unknown_demo" };

    // Rejoin path: same token → same slot.
    const existing = playerToken ? room.players.get(playerToken) : undefined;
    if (existing && playerToken) {
      existing.lastSeenAt = Date.now();
      const timer = room.graceTimers.get(playerToken);
      if (timer) {
        clearTimeout(timer);
        room.graceTimers.delete(playerToken);
      }
      return {
        ok: true,
        playerToken,
        playerNumber: existing.playerNumber,
        greeting: existing.greeting,
        capacity: MAX_DEMO_PLAYERS,
      };
    }

    if (room.players.size >= MAX_DEMO_PLAYERS) return { ok: false, error: "demo_full" };

    // Reserve the slot SYNCHRONOUSLY before awaiting the AI promise —
    // concurrent joins must not overbook the room (capacity check above and
    // the playerNumber below must observe the same players.size).
    const playerNumber = room.players.size + 1;
    const token = randomBytes(16).toString("hex");
    const player: DemoPlayer = { playerNumber, greeting: "", lastSeenAt: Date.now() };
    room.players.set(token, player);

    // The variations promise never rejects — but stay defensive anyway.
    const variations = await room.variations.catch(() => [] as string[]);
    player.greeting =
      variations[playerNumber - 1] ??
      DEMO_FALLBACK_GREETINGS[(playerNumber - 1) % DEMO_FALLBACK_GREETINGS.length]!;
    player.lastSeenAt = Date.now();
    return { ok: true, playerToken: token, playerNumber, greeting: player.greeting, capacity: MAX_DEMO_PLAYERS };
  }

  /** Leave a room — idempotent (unknown token is a no-op success). */
  leavePlayer(id: string, playerToken: string): void {
    const room = this.rooms.get(id);
    if (!room) return;
    const timer = room.graceTimers.get(playerToken);
    if (timer) {
      clearTimeout(timer);
      room.graceTimers.delete(playerToken);
    }
    room.players.delete(playerToken);
  }

  /** Player socket dropped: hold their slot for the grace window, then free it. */
  disconnectPlayer(id: string, playerToken: string): void {
    const room = this.rooms.get(id);
    if (!room || !room.players.has(playerToken)) return;
    const existing = room.graceTimers.get(playerToken);
    if (existing) clearTimeout(existing);
    const timer = setTimeout(() => {
      room.graceTimers.delete(playerToken);
      this.leavePlayer(id, playerToken);
      // The slot freed with no socket-layer broadcast (the socket is already
      // gone) — notify the server so it can push a fresh state to the GM.
      // NOT when the room is already gone (TTL-pruned): its demo:ended went
      // out via pruneRooms and a dead room must not notify again.
      if (this.rooms.has(id)) this.onPlayersChanged?.(id);
    }, this.graceMs);
    room.graceTimers.set(playerToken, timer);
  }

  /** Tear a room down NOW: clear every pending grace timer, best-effort
   *  delete its READY sticker PNGs (F3), release the players' cooldown
   *  anchors (F7) and delete the room. */
  endDemo(id: string): void {
    const room = this.rooms.get(id);
    if (!room) return;
    for (const timer of room.graceTimers.values()) clearTimeout(timer);
    room.graceTimers.clear();
    this.deleteDemoFiles(room);
    for (const token of room.players.keys()) this.cooldowns.delete(token);
    this.rooms.delete(id);
  }

  /**
   * End EVERY live room now (snapshot first — endDemo mutates the map).
   * Used when the real game's build phase starts: all demos end at once.
   * Returns the ids that were ended (for socket-layer demo:ended broadcasts).
   */
  endAll(): string[] {
    const ids = [...this.rooms.keys()];
    for (const id of ids) this.endDemo(id);
    return ids;
  }

  /** Room lookup (undefined when unknown / pruned / ended). */
  get(id: string): DemoRoom | undefined {
    return this.rooms.get(id);
  }

  /** Live player count for a room (0 when unknown). */
  count(id: string): number {
    return this.rooms.get(id)?.players.size ?? 0;
  }

  // ---------------------------------------------------------------------------
  // Demo stickers (playable demo mode)
  // ---------------------------------------------------------------------------

  /**
   * Validate + accept one demo sticker prompt — SERIALIZED per playerToken
   * (see promptChains, F2) so the checks + creation below are atomic per
   * player. Order inside the chain: room/player lookup → word count →
   * cooldown → card_full → too_many_inflight → moderation (FAIL-CLOSED) →
   * create item + stamp cooldown. Callers then kick off
   * generateSticker(demoId, itemId).
   */
  async submitPrompt(
    demoId: string,
    playerToken: string,
    text: string,
    now: number = Date.now(),
  ): Promise<DemoSubmitResult> {
    // Serialize per player (F2): the whole check-and-create body runs inside
    // the player's chain, so concurrent bursts cannot interleave between the
    // limit checks and the item creation.
    const prev = this.promptChains.get(playerToken) ?? Promise.resolve();
    const job = prev.then(() => this.submitPromptInner(demoId, playerToken, text, now));
    // Keep the chain alive even when a submission rejects.
    this.promptChains.set(playerToken, job.catch(() => {}));
    return job;
  }

  private async submitPromptInner(
    demoId: string,
    playerToken: string,
    text: string,
    now: number,
  ): Promise<DemoSubmitResult> {
    const room = this.rooms.get(demoId);
    const player = room?.players.get(playerToken);
    if (!room || !player) return { ok: false, code: "unknown_demo" };

    // Local word-count check — the exact check the real pipeline fails open
    // to when prompt_validation is unreachable (countWords is THE canonical
    // counter, shared between client and server).
    if (countWords(text) > MAX_PROMPT_WORDS) return { ok: false, code: "validation" };

    // Cooldown: anchored at ACCEPT time of the previous submission.
    const last = this.cooldowns.get(playerToken);
    if (last !== undefined && last > now) {
      return { ok: false, code: "cooldown", retryMs: Math.max(0, last - now) };
    }

    const mine = [...room.items.values()].filter((i) => i.playerNumber === player.playerNumber);
    const live = mine.filter((i) => i.status !== "failed"); // ready + generating
    if (live.length >= MAX_DEMO_STICKERS_PER_CARD) return { ok: false, code: "card_full" };
    if (mine.filter((i) => i.status === "generating").length >= DEMO_MAX_INFLIGHT) {
      return { ok: false, code: "too_many_inflight" };
    }

    // Moderation — FAIL-CLOSED: an AI error counts as a violation (the demo
    // never lets an unchecked prompt through).
    try {
      const res = await this.ai.run("moderation", { prompt: text });
      const moderation = moderationSchema.parse(res.data);
      if (!moderation.safe) return { ok: false, code: "moderation", error: moderation.reason };
    } catch {
      return { ok: false, code: "moderation" };
    }

    const itemId = randomBytes(8).toString("hex");
    room.items.set(itemId, {
      itemId,
      playerNumber: player.playerNumber,
      prompt: text,
      status: "generating",
    });
    this.cooldowns.set(playerToken, now + DEMO_COOLDOWN_MS);
    return { ok: true, itemId };
  }

  /**
   * Fire-and-forget image generation for one accepted demo item. Never
   * throws; outcomes are reported through onStickerEvent (only while the
   * room still exists — ended/TTL-pruned rooms drop silently).
   */
  generateSticker(demoId: string, itemId: string): void {
    void this.runStickerJob(demoId, itemId);
  }

  private async runStickerJob(demoId: string, itemId: string): Promise<void> {
    const item = this.rooms.get(demoId)?.items.get(itemId);
    if (!item || item.status !== "generating") return;
    try {
      const sticker = await generateDemoSticker(this.ai, item.prompt, this.staticDir, itemId);
      // Room/item may have ended (demo:end / TTL prune) while generating —
      // re-check BEFORE reporting, delete the just-written PNG (F3b: no
      // orphans) and drop silently.
      const room = this.rooms.get(demoId);
      const live = room?.items.get(itemId);
      if (!room || !live || live.status !== "generating") {
        this.deleteStickerFile(sticker.imageUrl);
        return;
      }
      live.status = "ready";
      live.imageUrl = sticker.imageUrl;
      live.width = sticker.width;
      live.height = sticker.height;
      // Slot index = this player's READY-sticker count BEFORE this one.
      const index = [...room.items.values()].filter(
        (i) => i.playerNumber === live.playerNumber && i.status === "ready",
      ).length - 1;
      live.placement = demoPlacementFor(index, live.width);
      const payload = {
        itemId: live.itemId,
        imageUrl: live.imageUrl,
        width: live.width,
        height: live.height,
        placement: live.placement,
        playerNumber: live.playerNumber,
      };
      const parsed = demoStickerSchema.safeParse(payload);
      if (!parsed.success) {
        throw new Error(`generated sticker payload failed schema validation: ${parsed.error.message}`);
      }
      this.onStickerEvent?.(demoId, "demo:sticker:ready", parsed.data);
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      // eslint-disable-next-line no-console
      console.warn(`[demo-hub] sticker generation failed (${demoId}/${itemId}): ${detail}`);
      // The chain can throw AFTER writing the PNG (e.g. undeterminable dims)
      // — best-effort delete whatever landed (no-op with force:true when no
      // file was written).
      this.deleteStickerFile(`/static/demo/${itemId}.png`);
      const room = this.rooms.get(demoId);
      const live = room?.items.get(itemId);
      if (!room || !live || live.status !== "generating") return;
      live.status = "failed";
      this.onStickerEvent?.(demoId, "demo:sticker:failed", {
        demoId,
        itemId,
        playerNumber: live.playerNumber,
      });
    }
  }

  /**
   * Best-effort PNG cleanup (F3). Resolves a /static/... imageUrl against the
   * hub's staticDir with the SAME containment guard as server.ts's /static
   * handler (path.resolve + startsWith(staticRoot + sep)) and rm(force:true)s
   * it. Never throws; fire-and-forget.
   */
  private deleteStickerFile(imageUrl: string): void {
    const rel = imageUrl.replace(/^\/static\//, "");
    const abs = path.resolve(this.staticDir, rel);
    if (abs !== this.staticRoot && !abs.startsWith(this.staticRoot + path.sep)) return;
    void rm(abs, { force: true }).catch(() => undefined); // best-effort, never throws
  }

  /** Delete every READY sticker PNG of a room (endDemo / TTL prune / endAll).
   *  Fire-and-forget: demo teardown never blocks or fails on fs errors. */
  private deleteDemoFiles(room: DemoRoom): void {
    for (const item of room.items.values()) {
      if (item.status !== "ready" || !item.imageUrl) continue;
      this.deleteStickerFile(item.imageUrl);
    }
  }

  /**
   * Rejoin recovery: the player's READY stickers as demoStickerSchema-shaped
   * payloads (for the demo:join ack). Unknown room/token → [].
   */
  stickerListFor(demoId: string, playerToken: string): DemoSticker[] {
    const room = this.rooms.get(demoId);
    const player = room?.players.get(playerToken);
    if (!room || !player) return [];
    return [...room.items.values()]
      .filter((i) => i.playerNumber === player.playerNumber && i.status === "ready")
      .flatMap((i) => {
        // Defensive re-validation: skip anything that doesn't match the
        // shared schema (defective dims etc.) rather than leaking it.
        const parsed = demoStickerSchema.safeParse({
          itemId: i.itemId,
          imageUrl: i.imageUrl,
          width: i.width,
          height: i.height,
          placement: i.placement,
          playerNumber: i.playerNumber,
        });
        return parsed.success ? [parsed.data] : [];
      });
  }

  /** Fire-and-forget variations fetch — NEVER rejects, always ≥1 string. */
  private loadVariations(): Promise<string[]> {
    return (async () => {
      let timer: NodeJS.Timeout | undefined;
      try {
        const result = await Promise.race([
          this.ai.run("greeting_variations", {
            theme: "a joyful hand-made celebration",
            teamCount: MAX_DEMO_PLAYERS,
            teamIndex: 0,
            count: MAX_DEMO_PLAYERS,
          }),
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error("demo variations timeout")), VARIATIONS_TIMEOUT_MS);
          }),
        ]);
        const variations = extractVariations(result);
        if (variations.length > 0) return variations;
      } catch {
        // rejection / timeout → fall through to the static pool
      } finally {
        if (timer) clearTimeout(timer);
      }
      return [...DEMO_FALLBACK_GREETINGS];
    })();
  }

  /** Drop rooms older than DEMO_TTL_MS (called on every join). */
  private pruneRooms(): void {
    const now = Date.now();
    for (const [id, room] of this.rooms) {
      if (now - room.createdAt > DEMO_TTL_MS) {
        const hadPlayers = room.players.size > 0;
        this.endDemo(id);
        // A pruned room that still held slots never broadcast its disappearance
        // through the socket layer — fire the change hook.
        if (hadPlayers) this.onPlayersChanged?.(id);
      }
    }
  }
}
