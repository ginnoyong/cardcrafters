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
 */

import { randomBytes } from "node:crypto";

import { DEMO_TTL_MS, MAX_DEMO_PLAYERS } from "@cardcrafters/shared";

import type { AiRouter } from "../ai/router";

/** The only router capability the hub needs (structural — easy to stub). */
export type DemoAi = Pick<AiRouter, "run">;

/** One joined demo player. */
export interface DemoPlayer {
  playerNumber: number;
  greeting: string;
  lastSeenAt: number;
}

/** A live demo room. */
export interface DemoRoom {
  id: string;
  createdAt: number;
  /** Never rejects; resolves to at least one greeting string. */
  variations: Promise<string[]>;
  players: Map<string, DemoPlayer>;
  /** Pending disconnect-grace timers per player token. */
  graceTimers: Map<string, NodeJS.Timeout>;
}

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

/** DemoHub construction options (or, shorthand, a bare change callback). */
export type DemoHubOptions = {
  /** Grace window after a player disconnects before their slot is freed. */
  graceMs?: number;
  /** Fired after a slot change with NO socket-layer broadcast of its own
   *  (disconnect-grace expiry; TTL prune of a room that still had players).
   *  Lets the server push a fresh demo:state to the room's GM. */
  onPlayersChanged?: (demoId: string) => void;
};

export class DemoHub {
  private readonly rooms = new Map<string, DemoRoom>();
  private readonly ai: DemoAi;
  /** Grace window after a player disconnects before their slot is freed. */
  private readonly graceMs: number;
  /** Optional slot-change hook (see DemoHubOptions.onPlayersChanged). */
  private readonly onPlayersChanged?: (demoId: string) => void;

  constructor(ai: DemoAi, opts: DemoHubOptions | ((demoId: string) => void) = {}) {
    this.ai = ai;
    if (typeof opts === "function") {
      this.graceMs = 60_000;
      this.onPlayersChanged = opts;
    } else {
      this.graceMs = opts.graceMs ?? 60_000;
      this.onPlayersChanged = opts.onPlayersChanged;
    }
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
      this.onPlayersChanged?.(id);
    }, this.graceMs);
    room.graceTimers.set(playerToken, timer);
  }

  /** Tear a room down NOW: clear every pending grace timer and delete it. */
  endDemo(id: string): void {
    const room = this.rooms.get(id);
    if (!room) return;
    for (const timer of room.graceTimers.values()) clearTimeout(timer);
    room.graceTimers.clear();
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
