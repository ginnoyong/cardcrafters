/**
 * DemoHub unit tests — stubbed AI router (no repo, no GameHub, fully
 * in-memory). Covers: id format/uniqueness, capacity (demo_full), leave
 * freeing slots, rejoin with token, AI-failure fallback greetings,
 * disconnect grace window (injectable graceMs), TTL pruning, endDemo.
 */

import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  DEMO_POSTER_REGEN_DELAY_MS,
  DEMO_POSTER_RETRY_COOLDOWN_MS,
  DEMO_TTL_MS,
  MAX_DEMO_PLAYERS,
} from "@cardcrafters/shared";

import { drawMockSticker } from "../ai/mock-provider";
import {
  DEMO_FALLBACK_GREETINGS,
  DemoHub,
  type DemoAi,
  type DemoItem,
  type DemoJoinResult,
} from "./demo-hub";

const FIVE = ["one", "two", "three", "four", "five"];

function okAi(): DemoAi {
  return {
    run: async () => ({ data: { variations: FIVE }, model: "stub/demo", latencyMs: 0 }),
  };
}

function failingAi(): DemoAi {
  return {
    run: async () => {
      throw new Error("ai down");
    },
  };
}

/** Join a fresh player and narrow the result to the success shape. */
async function joinOk(hub: DemoHub, id: string, token?: string) {
  const res: DemoJoinResult = await hub.joinPlayer(id, token);
  if (!res.ok) throw new Error(`expected ok join, got ${res.error}`);
  return res;
}

describe("DemoHub", () => {
  it("createDemo returns a 6-char lowercase-hex id; ids are unique", () => {
    const hub = new DemoHub(okAi());
    const ids = new Set<string>();
    for (let i = 0; i < 50; i++) {
      const id = hub.createDemo();
      expect(id).toMatch(/^[0-9a-f]{6}$/);
      ids.add(id);
    }
    expect(ids.size).toBe(50);
  });

  it("5 joins succeed, the 6th gets demo_full", async () => {
    const hub = new DemoHub(okAi());
    const id = hub.createDemo();
    for (let n = 1; n <= MAX_DEMO_PLAYERS; n++) {
      const res = await joinOk(hub, id);
      expect(res.playerNumber).toBe(n);
      expect(res.greeting).toBe(FIVE[n - 1]);
      expect(res.capacity).toBe(MAX_DEMO_PLAYERS);
      expect(res.playerToken).toMatch(/^[0-9a-f]{32}$/);
    }
    const full = await hub.joinPlayer(id);
    expect(full).toEqual({ ok: false, error: "demo_full" });
  });

  it("unknown demo id → unknown_demo", async () => {
    const hub = new DemoHub(okAi());
    expect(await hub.joinPlayer("nope12")).toEqual({ ok: false, error: "unknown_demo" });
  });

  it("leavePlayer frees a slot (later join reuses the number)", async () => {
    const hub = new DemoHub(okAi());
    const id = hub.createDemo();
    for (let i = 0; i < MAX_DEMO_PLAYERS - 1; i++) await joinOk(hub, id);
    const first = await joinOk(hub, id); // 5th player
    hub.leavePlayer(id, first.playerToken);
    expect(hub.count(id)).toBe(MAX_DEMO_PLAYERS - 1);
    const replacement = await joinOk(hub, id);
    expect(replacement.playerNumber).toBe(first.playerNumber);
    expect(replacement.greeting).toBe(first.greeting);
  });

  it("leavePlayer is idempotent (unknown token / unknown room are no-ops)", () => {
    const hub = new DemoHub(okAi());
    const id = hub.createDemo();
    expect(() => hub.leavePlayer(id, "deadbeef")).not.toThrow();
    expect(() => hub.leavePlayer("zzzzzz", "deadbeef")).not.toThrow();
  });

  it("rejoin with a token keeps the same playerNumber and greeting", async () => {
    const hub = new DemoHub(okAi());
    const id = hub.createDemo();
    await joinOk(hub, id);
    const first = await joinOk(hub, id);
    const rejoin = await joinOk(hub, id, first.playerToken);
    expect(rejoin.playerToken).toBe(first.playerToken);
    expect(rejoin.playerNumber).toBe(first.playerNumber);
    expect(rejoin.greeting).toBe(first.greeting);
    expect(hub.count(id)).toBe(2); // rejoin must NOT add a duplicate player
  });

  it("AI failure → static fallback greetings, promise never rejects", async () => {
    const hub = new DemoHub(failingAi());
    const id = hub.createDemo();
    for (let n = 1; n <= MAX_DEMO_PLAYERS; n++) {
      const res = await joinOk(hub, id);
      expect(res.greeting).toBe(DEMO_FALLBACK_GREETINGS[n - 1]);
    }
  });

  it("disconnect holds the slot for the grace window, then frees it", async () => {
    const hub = new DemoHub(okAi(), { graceMs: 30 });
    const id = hub.createDemo();
    for (let i = 0; i < MAX_DEMO_PLAYERS - 1; i++) await joinOk(hub, id);
    const p = await joinOk(hub, id); // 5th player

    hub.disconnectPlayer(id, p.playerToken);
    expect(hub.count(id)).toBe(MAX_DEMO_PLAYERS); // slot still held (grace)
    expect(await hub.joinPlayer(id)).toEqual({ ok: false, error: "demo_full" });

    await new Promise((r) => setTimeout(r, 60));
    expect(hub.count(id)).toBe(MAX_DEMO_PLAYERS - 1); // grace expired → freed
    const replacement = await joinOk(hub, id);
    expect(replacement.playerNumber).toBe(p.playerNumber);
  }, 5000);

  it("rejoining during the grace window cancels the pending eviction", async () => {
    const hub = new DemoHub(okAi(), { graceMs: 40 });
    const id = hub.createDemo();
    for (let i = 0; i < MAX_DEMO_PLAYERS - 1; i++) await joinOk(hub, id);
    const p = await joinOk(hub, id); // 5th player
    hub.disconnectPlayer(id, p.playerToken);
    const rejoin = await joinOk(hub, id, p.playerToken);
    expect(rejoin.playerNumber).toBe(p.playerNumber);
    expect(rejoin.greeting).toBe(p.greeting);
    await new Promise((r) => setTimeout(r, 70));
    expect(hub.count(id)).toBe(MAX_DEMO_PLAYERS); // still present (4 others + rejoined p)
  }, 5000);

  it("fires onPlayersChanged when the grace timer frees a slot", async () => {
    const fired: string[] = [];
    const hub = new DemoHub(okAi(), { graceMs: 30, onPlayersChanged: (id) => fired.push(id) });
    const id = hub.createDemo();
    const p = await joinOk(hub, id);
    hub.disconnectPlayer(id, p.playerToken);
    await new Promise((r) => setTimeout(r, 60));
    expect(fired).toEqual([id]);
    // Rejoin cancelling the eviction must NOT fire (slot never freed).
    fired.length = 0;
    const q = await joinOk(hub, id);
    hub.disconnectPlayer(id, q.playerToken);
    await joinOk(hub, id, q.playerToken);
    await new Promise((r) => setTimeout(r, 60));
    expect(fired).toEqual([]);
  }, 5000);

  it("endDemo clears grace timers and the room; joins afterwards → unknown_demo", async () => {
    const hub = new DemoHub(okAi(), { graceMs: 30 });
    const id = hub.createDemo();
    for (let i = 0; i < MAX_DEMO_PLAYERS - 1; i++) await joinOk(hub, id);
    const p = await joinOk(hub, id); // 5th player
    hub.disconnectPlayer(id, p.playerToken);
    hub.endDemo(id);
    expect(hub.get(id)).toBeUndefined();
    expect(hub.count(id)).toBe(0);
    expect(await hub.joinPlayer(id)).toEqual({ ok: false, error: "unknown_demo" });
  });

  it("endAll ends every room, returns the ids, and clears pending grace timers", async () => {
    const fired: string[] = [];
    const hub = new DemoHub(okAi(), { graceMs: 30, onPlayersChanged: (id) => fired.push(id) });
    const a = hub.createDemo();
    const b = hub.createDemo();
    const p = await joinOk(hub, a);
    hub.disconnectPlayer(a, p.playerToken); // arms the pending grace timer
    expect(hub.count(a)).toBe(1); // slot still held during grace

    const ended = hub.endAll();
    expect(ended.sort()).toEqual([a, b].sort());
    expect(hub.get(a)).toBeUndefined();
    expect(hub.get(b)).toBeUndefined();

    // The grace timer never fires afterwards: no onPlayersChanged, no resurrection.
    await new Promise((r) => setTimeout(r, 60));
    expect(fired).toEqual([]);
    expect(hub.get(a)).toBeUndefined();
    expect(hub.count(a)).toBe(0);
    expect(await hub.joinPlayer(a)).toEqual({ ok: false, error: "unknown_demo" });
  }, 5000);

  it("rooms older than DEMO_TTL_MS are pruned on the next join", async () => {
    const hub = new DemoHub(okAi());
    const id = hub.createDemo();
    await joinOk(hub, id);
    const room = hub.get(id)!;
    room.createdAt = Date.now() - DEMO_TTL_MS - 1; // artificially age the room
    expect(await hub.joinPlayer(id)).toEqual({ ok: false, error: "unknown_demo" });
    expect(hub.get(id)).toBeUndefined();
  });

  it("prune spares fresh rooms and other rooms keep working", async () => {
    const hub = new DemoHub(okAi());
    const a = hub.createDemo();
    const b = hub.createDemo();
    const roomB = hub.get(b)!;
    roomB.createdAt = Date.now() - DEMO_TTL_MS - 1;
    expect(await hub.joinPlayer(b)).toEqual({ ok: false, error: "unknown_demo" }); // join prunes b
    await joinOk(hub, a); // a is fresh and unaffected
    expect(hub.get(b)).toBeUndefined();
  });

  it("AI returning a bad shape / empty variations → fallback pool", async () => {
    const weird: DemoAi = {
      run: async () => ({ data: { variations: "not-an-array" }, model: "stub", latencyMs: 0 }),
    };
    const hub = new DemoHub(weird);
    const id = hub.createDemo();
    const res = await joinOk(hub, id);
    expect(res.greeting).toBe(DEMO_FALLBACK_GREETINGS[0]);

    const empty: DemoAi = { run: async () => ({ data: { variations: [] }, model: "stub", latencyMs: 0 }) };
    const hub2 = new DemoHub(empty);
    const id2 = hub2.createDemo();
    expect((await joinOk(hub2, id2)).greeting).toBe(DEMO_FALLBACK_GREETINGS[0]);
  });

  it("AI hanging beyond 10 s → fallback (timeout path)", async () => {
    const hanging: DemoAi = {
      run: () => new Promise(() => undefined), // never settles
    };
    const hub = new DemoHub(hanging);
    const id = hub.createDemo();
    const res = await joinOk(hub, id); // joinPlayer awaits → 10 s timeout fires
    expect(res.greeting).toBe(DEMO_FALLBACK_GREETINGS[0]);
  }, 15_000);
});

// ---------------------------------------------------------------------------
// Stickers (playable demo mode) — submitPrompt / generateSticker /
// stickerListFor against a stub AI (moderation + item_image outcomes).
// ---------------------------------------------------------------------------

interface RecordedStickerEvent {
  demoId: string;
  event: "demo:sticker:ready" | "demo:sticker:failed";
  payload: unknown;
}

interface StubAiOptions {
  /** moderation outcome: undefined = safe; "error" = AI failure; else custom. */
  moderation?: { safe: boolean; category?: string; reason?: string } | "error";
  /** item_image outcome: "ok" (mock PNG), "fail" (throws), "hang" (never
   *  settles), "corrupt" (undecodable bytes + negative reported dims — F3). */
  itemImage?: "ok" | "fail" | "hang" | "corrupt";
}

function stickerAi(opts: StubAiOptions = {}): DemoAi {
  return {
    run: async (task: string, input: Record<string, unknown>) => {
      if (task === "greeting_variations") {
        return { data: { variations: FIVE }, model: "stub/demo", latencyMs: 0 };
      }
      if (task === "moderation") {
        if (opts.moderation === "error") throw new Error("moderation down");
        const m = opts.moderation ?? { safe: true, category: "none", reason: "" };
        return { data: m, model: "stub/moderation", latencyMs: 0 };
      }
      if (task === "item_image") {
        if (opts.itemImage === "fail") throw new Error("image chain down");
        if (opts.itemImage === "hang") return new Promise(() => undefined); // never settles
        if (opts.itemImage === "corrupt") {
          // F3: undecodable bytes AND negative reported dims — the post-process
          // steps are fail-open, so the corrupt buffer reaches the dims guard.
          return {
            data: {},
            model: "stub/item_image",
            latencyMs: 0,
            imageBase64: Buffer.from("corrupt sticker bytes — not an image").toString("base64"),
            imageMime: "image/png",
            imageWidth: -5,
            imageHeight: 1067,
          };
        }
        const { base64 } = drawMockSticker(String(input.prompt ?? "sticker"));
        return {
          data: {},
          model: "stub/item_image",
          latencyMs: 0,
          imageBase64: base64,
          imageMime: "image/png",
          imageWidth: 256,
          imageHeight: 256,
        };
      }
      throw new Error(`unexpected AI task: ${task}`);
    },
  };
}

interface StickerSetup {
  hub: DemoHub;
  events: RecordedStickerEvent[];
  staticDir: string;
  cleanup: () => Promise<void>;
}

async function stickerHub(ai: DemoAi = stickerAi(), graceMs = 30): Promise<StickerSetup> {
  const staticDir = await mkdtemp(path.join(tmpdir(), "cc-demo-hub-"));
  // Register for afterEach cleanup (covers tests that fail BEFORE their
  // try/finally cleanup runs; cleanup() stays for the happy path).
  stickerTempDirs.push(staticDir);
  const events: RecordedStickerEvent[] = [];
  const hub = new DemoHub(ai, {
    graceMs,
    staticDir,
    onStickerEvent: (demoId, event, payload) => events.push({ demoId, event, payload }),
  });
  return { hub, events, staticDir, cleanup: () => rm(staticDir, { recursive: true, force: true }) };
}

const stickerTempDirs: string[] = [];
afterEach(async () => {
  while (stickerTempDirs.length > 0) {
    await rm(stickerTempDirs.pop()!, { recursive: true, force: true });
  }
});

/** Ready-sticker count for a player via the public rejoin API. */
function readyCount(hub: DemoHub, id: string, token: string): number {
  return hub.stickerListFor(id, token).length;
}

/** ENOENT-safe demo-dir listing ([] when the dir doesn't exist yet). */
async function listDemoFiles(staticDir: string): Promise<string[]> {
  try {
    return await readdir(path.join(staticDir, "demo"));
  } catch {
    return [];
  }
}

/** White-box access to the hub's private cooldown map (F7 test only). */
function cooldownsOf(hub: DemoHub): Map<string, number> {
  return (hub as unknown as { cooldowns: Map<string, number> }).cooldowns;
}

/** White-box access to the hub's private POSTER retry-cooldown map (F4 test). */
function posterRetryAtOf(hub: DemoHub): Map<string, number> {
  return (hub as unknown as { posterRetryAt: Map<string, number> }).posterRetryAt;
}

async function waitReady(hub: DemoHub, id: string, token: string, n: number): Promise<void> {
  await vi.waitFor(() => expect(readyCount(hub, id, token)).toBe(n), { timeout: 5000, interval: 20 });
}

/** Submit and narrow to the ok shape (throws on failure). */
async function submitOk(hub: DemoHub, id: string, token: string, text: string, now: number) {
  const res = await hub.submitPrompt(id, token, text, now);
  if (!res.ok) throw new Error(`expected ok submit, got ${res.code}`);
  return res;
}

describe("DemoHub stickers", () => {
  it("validation: >6 words → {code:'validation'} (word count is the canonical counter)", async () => {
    const s = await stickerHub(stickerAi({ itemImage: "hang" }));
    try {
      const id = s.hub.createDemo();
      const p = await joinOk(s.hub, id);
      expect(await s.hub.submitPrompt(id, p.playerToken, "one two three four five six seven", 1000)).toEqual({
        ok: false,
        code: "validation",
      });
      // Exactly 6 words is fine (accepted → generating; image stub hangs so it stays).
      expect(await s.hub.submitPrompt(id, p.playerToken, "one two three four five six", 1000)).toMatchObject({
        ok: true,
      });
    } finally {
      await s.cleanup();
    }
  });

  it("cooldown: stamps at accept time and reports retryMs", async () => {
    const s = await stickerHub(stickerAi({ itemImage: "hang" }));
    try {
      const id = s.hub.createDemo();
      const p = await joinOk(s.hub, id);
      await expect(s.hub.submitPrompt(id, p.playerToken, "a red dog", 1000)).resolves.toMatchObject({ ok: true });
      await expect(s.hub.submitPrompt(id, p.playerToken, "a blue cat", 2000)).resolves.toEqual({
        ok: false,
        code: "cooldown",
        retryMs: 4000,
      });
      // After the cooldown window the next prompt is accepted.
      await expect(s.hub.submitPrompt(id, p.playerToken, "a blue cat", 7000)).resolves.toMatchObject({ ok: true });
    } finally {
      await s.cleanup();
    }
  });

  it("card_full: the 6th prompt after 5 READY stickers", async () => {
    const s = await stickerHub();
    try {
      const id = s.hub.createDemo();
      const p = await joinOk(s.hub, id);
      for (let i = 0; i < 5; i++) {
        const res = await submitOk(s.hub, id, p.playerToken, `sticker number ${i + 1}`, i * 6000);
        s.hub.generateSticker(id, res.itemId);
        // Wait for READY before the next submit — otherwise the still-generating
        // predecessors trip too_many_inflight (DEMO_MAX_INFLIGHT = 2) and this
        // test races the sharp post-processing instead of testing card_full.
        await waitReady(s.hub, id, p.playerToken, i + 1);
      }
      await expect(s.hub.submitPrompt(id, p.playerToken, "one more please", 60000)).resolves.toEqual({
        ok: false,
        code: "card_full",
      });
      // Distinct deterministic placements on the 5 ready events.
      const ready = s.events.filter((e) => e.event === "demo:sticker:ready");
      expect(ready).toHaveLength(5);
      const keys = new Set(
        ready.map((e) => {
          const pl = (e.payload as { placement: { x: number; y: number } }).placement;
          return `${pl.x},${pl.y}`;
        }),
      );
      expect(keys.size).toBe(5);
    } finally {
      await s.cleanup();
    }
  });

  it("too_many_inflight: 2 generating → the 3rd prompt is rejected (FAILED ones don't count)", async () => {
    const s = await stickerHub(stickerAi({ itemImage: "hang" }));
    try {
      const id = s.hub.createDemo();
      const p = await joinOk(s.hub, id);
      const a = await submitOk(s.hub, id, p.playerToken, "a red dog", 1000);
      const b = await submitOk(s.hub, id, p.playerToken, "a blue cat", 7000);
      expect(a.itemId).not.toBe(b.itemId);
      await expect(s.hub.submitPrompt(id, p.playerToken, "a third thing", 13000)).resolves.toEqual({
        ok: false,
        code: "too_many_inflight",
      });
      // A generation failure frees the inflight slot (failed items are no
      // longer live) — the 3rd prompt then passes.
      (s.hub.get(id)!.items.get(a.itemId) as DemoItem).status = "failed"; // simulate the failed path
      await expect(s.hub.submitPrompt(id, p.playerToken, "a third thing", 13000)).resolves.toMatchObject({ ok: true });
    } finally {
      await s.cleanup();
    }
  });

  it("moderation: flagged prompt → moderation code with reason; AI error → fail-closed moderation", async () => {
    const flagged = await stickerHub(stickerAi({ moderation: { safe: false, category: "other", reason: "mean words" } }));
    try {
      const id = flagged.hub.createDemo();
      const p = await joinOk(flagged.hub, id);
      await expect(flagged.hub.submitPrompt(id, p.playerToken, "something rude", 1000)).resolves.toEqual({
        ok: false,
        code: "moderation",
        error: "mean words",
      });
    } finally {
      await flagged.cleanup();
    }
    const errored = await stickerHub(stickerAi({ moderation: "error" }));
    try {
      const id = errored.hub.createDemo();
      const p = await joinOk(errored.hub, id);
      await expect(errored.hub.submitPrompt(id, p.playerToken, "perfectly nice", 1000)).resolves.toEqual({
        ok: false,
        code: "moderation",
      });
    } finally {
      await errored.cleanup();
    }
  });

  it("generateSticker: mock image path → ready event with valid payload + stickerListFor", async () => {
    const s = await stickerHub();
    try {
      const id = s.hub.createDemo();
      const p = await joinOk(s.hub, id);
      const res = await submitOk(s.hub, id, p.playerToken, "a red balloon dog", 1000);
      s.hub.generateSticker(id, res.itemId);
      await waitReady(s.hub, id, p.playerToken, 1);

      const ready = s.events.find((e) => e.event === "demo:sticker:ready");
      expect(ready?.demoId).toBe(id);
      const payload = ready?.payload as {
        itemId: string;
        imageUrl: string;
        width: number;
        height: number;
        placement: { x: number; y: number; scale: number; rotation: number };
        playerNumber: number;
      };
      expect(payload.itemId).toBe(res.itemId);
      expect(payload.imageUrl).toMatch(/^\/static\/demo\/[0-9a-f]{16}\.png$/);
      expect(payload.width).toBeGreaterThan(0);
      expect(payload.height).toBeGreaterThan(0);
      expect(payload.playerNumber).toBe(p.playerNumber);
      expect(payload.placement.scale).toBeGreaterThan(0);

      const list = s.hub.stickerListFor(id, p.playerToken);
      expect(list).toHaveLength(1);
      expect(list[0]).toMatchObject({ itemId: res.itemId, playerNumber: 1 });

      // Unknown room / token → [].
      expect(s.hub.stickerListFor("zzzzzz", p.playerToken)).toEqual([]);
      expect(s.hub.stickerListFor(id, "deadbeef")).toEqual([]);
    } finally {
      await s.cleanup();
    }
  }, 10_000);

  it("item_image AI failure → demo:sticker:failed event and the inflight slot is freed", async () => {
    const s = await stickerHub(stickerAi({ itemImage: "fail" }));
    try {
      const id = s.hub.createDemo();
      const p = await joinOk(s.hub, id);
      const res = await submitOk(s.hub, id, p.playerToken, "a red dog", 1000);
      s.hub.generateSticker(id, res.itemId);
      await vi.waitFor(() => expect(s.events.some((e) => e.event === "demo:sticker:failed")).toBe(true), {
        timeout: 5000,
        interval: 20,
      });
      expect(s.events.some((e) => e.event === "demo:sticker:ready")).toBe(false);
      expect(readyCount(s.hub, id, p.playerToken)).toBe(0);
      // Inflight freed → the next prompt (after cooldown) is accepted.
      await expect(s.hub.submitPrompt(id, p.playerToken, "a blue cat", 7000)).resolves.toMatchObject({ ok: true });
    } finally {
      await s.cleanup();
    }
  });

  it("F3: item_image returning corrupt bytes with negative dims → sticker:failed, no file left, slot freed", async () => {
    const s = await stickerHub(stickerAi({ itemImage: "corrupt" }));
    try {
      const id = s.hub.createDemo();
      const p = await joinOk(s.hub, id);
      const res = await submitOk(s.hub, id, p.playerToken, "a red dog", 1000);
      s.hub.generateSticker(id, res.itemId);
      await vi.waitFor(() => expect(s.events.some((e) => e.event === "demo:sticker:failed")).toBe(true), {
        timeout: 5000,
        interval: 20,
      });
      expect(s.events.some((e) => e.event === "demo:sticker:ready")).toBe(false);
      expect(readyCount(s.hub, id, p.playerToken)).toBe(0);
      // The dims guard rejects the corrupt output AFTER the pipeline wrote its
      // (garbage) file — the hub's failure path deletes it again: no orphan.
      await vi.waitFor(async () => expect(await listDemoFiles(s.staticDir)).toEqual([]), {
        timeout: 5000,
        interval: 20,
      });
      // Inflight freed → the next prompt (after cooldown) is accepted.
      await expect(s.hub.submitPrompt(id, p.playerToken, "a blue cat", 7000)).resolves.toMatchObject({ ok: true });
    } finally {
      await s.cleanup();
    }
  });

  it("ended room → generateSticker drops silently (no throw, no event)", async () => {
    const s = await stickerHub();
    try {
      const id = s.hub.createDemo();
      const p = await joinOk(s.hub, id);
      const res = await submitOk(s.hub, id, p.playerToken, "a red dog", 1000);
      s.hub.endDemo(id);
      expect(() => s.hub.generateSticker(id, res.itemId)).not.toThrow();
      await new Promise((r) => setTimeout(r, 60));
      expect(s.events).toEqual([]);
      expect(s.hub.stickerListFor(id, p.playerToken)).toEqual([]);
    } finally {
      await s.cleanup();
    }
  });

  // -- F2: concurrent burst is serialized per playerToken ----------------------

  it("F2: 5 concurrent submitPrompt calls from ONE player → exactly 2 ok (inflight cap), ≤2 moderation calls", async () => {
    let moderationCalls = 0;
    const ai: DemoAi = {
      run: async (task, input) => {
        if (task === "greeting_variations") {
          return { data: { variations: FIVE }, model: "stub/demo", latencyMs: 0 };
        }
        if (task === "moderation") {
          moderationCalls++;
          return { data: { safe: true, category: "none", reason: "" }, model: "stub/moderation", latencyMs: 0 };
        }
        if (task === "item_image") return new Promise(() => undefined); // never settles → inflight stays 2
        throw new Error(`unexpected AI task: ${task}`);
      },
    };
    const s = await stickerHub(ai);
    try {
      const id = s.hub.createDemo();
      const p = await joinOk(s.hub, id);
      // Fire 5 WITHOUT awaiting individual calls (Promise.all). Timestamps
      // spaced past the cooldown so the deterministic serialized order is:
      // ok (inflight 1) → cooldown → cooldown → ok (inflight 2) →
      // too_many_inflight. Without the per-player chain every call would pass
      // the pre-await checks and 5 items would be created.
      const results = await Promise.all(
        [1000, 2000, 3000, 7000, 13000].map((now, i) =>
          s.hub.submitPrompt(id, p.playerToken, `burst prompt ${i + 1}`, now),
        ),
      );
      const oks = results.filter((r) => r.ok);
      expect(oks).toHaveLength(2);
      const codes = results
        .filter((r): r is Extract<typeof r, { ok: false }> => !r.ok)
        .map((r) => r.code);
      expect(codes).toEqual(["cooldown", "cooldown", "too_many_inflight"]);
      // Only the accepted ones created items / reached moderation.
      expect([...s.hub.get(id)!.items.values()].filter((i) => i.status === "generating")).toHaveLength(2);
      expect(moderationCalls).toBe(2);
    } finally {
      await s.cleanup();
    }
  });

  // -- F3: orphaned PNG cleanup --------------------------------------------------

  it("F3a: endDemo best-effort deletes the room's READY sticker PNGs", async () => {
    const s = await stickerHub();
    try {
      const id = s.hub.createDemo();
      const p = await joinOk(s.hub, id);
      const res = await submitOk(s.hub, id, p.playerToken, "a red dog", 1000);
      s.hub.generateSticker(id, res.itemId);
      await waitReady(s.hub, id, p.playerToken, 1);
      expect(await listDemoFiles(s.staticDir)).toEqual([`${res.itemId}.png`]);

      s.hub.endDemo(id);
      await vi.waitFor(async () => expect(await listDemoFiles(s.staticDir)).toEqual([]), {
        timeout: 5000,
        interval: 20,
      });
    } finally {
      await s.cleanup();
    }
  }, 10_000);

  it("F3b: room ended mid-generation → the just-written PNG is deleted, no orphan", async () => {
    // Gate item_image so the job is parked mid-generation while endDemo runs,
    // then release — the room re-check fails and the file must be removed.
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const gated: DemoAi = {
      run: async (task, input) => {
        if (task === "greeting_variations") {
          return { data: { variations: FIVE }, model: "stub/demo", latencyMs: 0 };
        }
        if (task === "moderation") {
          return { data: { safe: true, category: "none", reason: "" }, model: "stub/moderation", latencyMs: 0 };
        }
        if (task === "item_image") {
          await gate;
          const { base64 } = drawMockSticker(String(input.prompt ?? "sticker"));
          return { data: {}, model: "stub/item_image", latencyMs: 0, imageBase64: base64, imageMime: "image/png" };
        }
        throw new Error(`unexpected AI task: ${task}`);
      },
    };
    const s = await stickerHub(gated);
    try {
      const id = s.hub.createDemo();
      const p = await joinOk(s.hub, id);
      const res = await submitOk(s.hub, id, p.playerToken, "a patient dog", 1000);
      s.hub.generateSticker(id, res.itemId);
      await new Promise((r) => setTimeout(r, 20)); // let the job reach the gated call
      s.hub.endDemo(id);
      release();
      // The orphan (if written at all) is cleaned up — nothing remains.
      await vi.waitFor(async () => expect(await listDemoFiles(s.staticDir)).toEqual([]), {
        timeout: 5000,
        interval: 20,
      });
      expect(s.events).toEqual([]); // dropped silently
    } finally {
      await s.cleanup();
    }
  }, 10_000);

  // -- F7: cooldown anchors don't leak past endDemo -----------------------------

  it("F7: endDemo clears the players' cooldown anchors (white-box: tokens are room-local, no cross-room rejoin)", async () => {
    const s = await stickerHub(stickerAi({ itemImage: "hang" }));
    try {
      const id = s.hub.createDemo();
      const p = await joinOk(s.hub, id);
      await expect(s.hub.submitPrompt(id, p.playerToken, "a red dog", 1000)).resolves.toMatchObject({ ok: true });
      // Cooldown is active while the room lives.
      await expect(s.hub.submitPrompt(id, p.playerToken, "a blue cat", 2000)).resolves.toEqual({
        ok: false,
        code: "cooldown",
        retryMs: 4000,
      });
      expect(cooldownsOf(s.hub).size).toBe(1);
      s.hub.endDemo(id);
      // The anchor map is empty — no entry outlives the room's players.
      expect(cooldownsOf(s.hub).size).toBe(0);
    } finally {
      await s.cleanup();
    }
  });

  // -- F5: TTL prune notifies the socket layer --------------------------------

  it("F5: TTL-pruning a room that still held slots fires onPlayersChanged (server can emit demo:ended)", async () => {
    const fired: string[] = [];
    const hub = new DemoHub(okAi(), { graceMs: 5, onPlayersChanged: (id) => fired.push(id) });
    const id = hub.createDemo();
    const p = await joinOk(hub, id);
    hub.disconnectPlayer(id, p.playerToken); // grace holds the slot (players.size stays 1)
    expect(hub.count(id)).toBe(1);

    // Age the room past the TTL and trigger the prune via the next join.
    const room = hub.get(id)!;
    room.createdAt = Date.now() - DEMO_TTL_MS - 1;
    expect(await hub.joinPlayer(id)).toEqual({ ok: false, error: "unknown_demo" });
    expect(hub.get(id)).toBeUndefined();
    expect(fired).toEqual([id]);

    // Flush the (short) grace timer: firing after the prune must NOT notify
    // again — the pruned room's demo:ended already went out.
    await new Promise((r) => setTimeout(r, 30));
    expect(fired).toEqual([id]);
  });
});

// ---------------------------------------------------------------------------
// AI poster (poster step) — requestPoster / runPosterJob / posterFor against
// a stub AI (montage_prompt + montage_image outcomes, gating, call counting).
// ---------------------------------------------------------------------------

interface RecordedPosterEvent {
  demoId: string;
  event: "demo:poster:ready" | "demo:poster:updating" | "demo:poster:failed";
  payload: unknown;
}

/** Counters/recordings shared between the test and the stub AI. */
interface PosterCounters {
  montageImageCalls: number;
  /** The subjects list of EVERY montage_prompt call, in call order — lets the
   *  auto-regen tests assert the prompt was REBUILT from all ready stickers. */
  montageSubjects?: string[][];
}

interface PosterAiOptions {
  /** Fail the first N montage_image calls (then succeed). */
  failFirstMontageImages?: number;
  /** Fail every montage_image call numbered ≥ this (1-indexed) — lets a test
   *  fail ONLY the auto-regen call while the first generation succeeds. */
  failMontageImagesFrom?: number;
  /** Gate every montage_image call until the promise resolves. */
  gate?: Promise<void>;
  /** Gate montage_image calls numbered ≥ `from` on `gate` (earlier calls pass
   *  through) — parks an auto-regen mid-flight without parking the first gen. */
  gateMontageFrom?: { from: number; gate: Promise<void> };
  /** Gate every item_image call on this promise — parks sticker generation so
   *  two stickers can be released to "land" inside the regen debounce window. */
  itemImageGate?: Promise<void>;
  /** montage_image returns undecodable bytes + negative reported dims (F3). */
  corruptMontageImage?: boolean;
}

/** Stub AI covering the sticker tasks AND the poster tasks, with counters. */
function posterAi(opts: PosterAiOptions, counters: PosterCounters): DemoAi {
  let failures = opts.failFirstMontageImages ?? 0;
  return {
    run: async (task: string, input: Record<string, unknown>) => {
      if (task === "greeting_variations") {
        return { data: { variations: FIVE }, model: "stub/demo", latencyMs: 0 };
      }
      if (task === "moderation") {
        return { data: { safe: true, category: "none", reason: "" }, model: "stub/moderation", latencyMs: 0 };
      }
      if (task === "item_image") {
        if (opts.itemImageGate) await opts.itemImageGate;
        const { base64 } = drawMockSticker(String(input.prompt ?? "sticker"));
        return {
          data: {},
          model: "stub/item_image",
          latencyMs: 0,
          imageBase64: base64,
          imageMime: "image/png",
          imageWidth: 256,
          imageHeight: 256,
        };
      }
      if (task === "montage_prompt") {
        const subjects = Array.isArray(input.subjects) ? input.subjects.map(String) : [];
        counters.montageSubjects?.push(subjects);
        return {
          data: { prompt: `A joyful poster featuring ${subjects.join(", ")}` },
          model: "stub/montage_prompt",
          latencyMs: 0,
        };
      }
      if (task === "montage_image") {
        counters.montageImageCalls++;
        if (opts.gate) await opts.gate;
        if (opts.gateMontageFrom && counters.montageImageCalls >= opts.gateMontageFrom.from) {
          await opts.gateMontageFrom.gate;
        }
        if (opts.failMontageImagesFrom && counters.montageImageCalls >= opts.failMontageImagesFrom) {
          throw new Error("poster chain down");
        }
        if (failures > 0) {
          failures--;
          throw new Error("poster chain down");
        }
        if (opts.corruptMontageImage) {
          // F3: undecodable bytes + negative reported dims — normalization
          // throws on the undecodable bytes before any file is written (and
          // the dims guard would reject the negative dims regardless).
          return {
            data: {},
            model: "stub/montage_image",
            latencyMs: 0,
            imageBase64: Buffer.from("corrupt poster bytes — not an image").toString("base64"),
            imageMime: "image/png",
            imageWidth: -5,
            imageHeight: 1067,
          };
        }
        const { base64 } = drawMockSticker("poster body");
        return {
          data: {},
          model: "stub/montage_image",
          latencyMs: 0,
          imageBase64: base64,
          imageMime: "image/png",
          imageWidth: 256,
          imageHeight: 256,
        };
      }
      throw new Error(`unexpected AI task: ${task}`);
    },
  };
}

interface PosterSetup {
  hub: DemoHub;
  posterEvents: RecordedPosterEvent[];
  staticDir: string;
  counters: PosterCounters;
  cleanup: () => Promise<void>;
}

async function posterHub(ai: DemoAi, graceMs = 30, regenDelayMs = DEMO_POSTER_REGEN_DELAY_MS): Promise<PosterSetup> {
  const staticDir = await mkdtemp(path.join(tmpdir(), "cc-demo-poster-"));
  stickerTempDirs.push(staticDir);
  const posterEvents: RecordedPosterEvent[] = [];
  const counters: PosterCounters = { montageImageCalls: 0 };
  const hub = new DemoHub(ai, {
    graceMs,
    staticDir,
    regenDelayMs,
    onPosterEvent: (demoId, event, payload) => posterEvents.push({ demoId, event, payload }),
  });
  return { hub, posterEvents, staticDir, counters, cleanup: () => rm(staticDir, { recursive: true, force: true }) };
}

/** 8 hex chars — seed ids only need to be unique-ish within a test. */
function randomHex(): string {
  return Math.random().toString(16).slice(2, 10).padEnd(8, "0");
}

/** Seed one READY sticker for a player directly into the room's items map. */
function seedReadySticker(hub: DemoHub, id: string, token: string, playerNumber: number, prompt: string): void {
  const room = hub.get(id)!;
  room.items.set(`seed-${token}-${prompt}`, {
    itemId: `seed${randomHex()}`,
    playerNumber,
    prompt,
    status: "ready",
    imageUrl: `/static/demo/seed-${randomHex()}.png`,
    width: 256,
    height: 256,
    // Schema-valid placement: stickerListFor/ready-count re-validate against
    // demoStickerSchema, so a seeded sticker without one would be invisible
    // to those paths (breaking the auto-regen subject counts).
    placement: { x: 195, y: 340, scale: 1, rotation: -4 },
  });
}

/** White-box: the player's raw poster status (posterFor hides "failed"). */
function posterStatus(hub: DemoHub, id: string, token: string): string | undefined {
  return (hub as unknown as { rooms: Map<string, { posters: Map<string, { status: string }> }> })
    .rooms.get(id)?.posters.get(token)?.status;
}

describe("DemoHub posters", () => {
  it("no READY stickers → {ok:false, code:'no_stickers'}, no AI poster call", async () => {
    const counters = { montageImageCalls: 0 };
    const s = await posterHub(posterAi({}, counters));
    try {
      const id = s.hub.createDemo();
      const p = await joinOk(s.hub, id);
      // requestPoster is SYNCHRONOUS — plain toEqual, no .resolves.
      expect(s.hub.requestPoster(id, p.playerToken)).toEqual({
        ok: false,
        code: "no_stickers",
      });
      expect(counters.montageImageCalls).toBe(0);
      // Unknown demo → unknown_demo too.
      expect(s.hub.requestPoster("zzzzzz", p.playerToken)).toEqual({
        ok: false,
        code: "unknown_demo",
      });
    } finally {
      await s.cleanup();
    }
  });

  it("in-flight dedup: a second request while generating acks generating and does NOT re-fire the job", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const counters = { montageImageCalls: 0 };
    const s = await posterHub(posterAi({ gate }, counters));
    try {
      const id = s.hub.createDemo();
      const p = await joinOk(s.hub, id);
      seedReadySticker(s.hub, id, p.playerToken, p.playerNumber, "a red dog");
      const first = await s.hub.requestPoster(id, p.playerToken);
      expect(first).toEqual({ ok: true, status: "generating" });
      // The montage_image call is parked inside the gate → still generating.
      await new Promise((r) => setTimeout(r, 20));
      expect(counters.montageImageCalls).toBe(1);
      const second = await s.hub.requestPoster(id, p.playerToken);
      expect(second).toEqual({ ok: true, status: "generating" });
      release();
      await vi.waitFor(() => expect(posterStatus(s.hub, id, p.playerToken)).toBe("ready"), {
        timeout: 5000,
        interval: 20,
      });
      // Exactly ONE montage_image call despite the duplicate request.
      expect(counters.montageImageCalls).toBe(1);
      expect(s.posterEvents.filter((e) => e.event === "demo:poster:ready")).toHaveLength(1);
    } finally {
      release();
      await s.cleanup();
    }
  });

  it("ready dedup: a request after the poster is READY acks alreadyReady WITH the poster payload (F5) without regenerating", async () => {
    const counters = { montageImageCalls: 0 };
    const s = await posterHub(posterAi({}, counters));
    try {
      const id = s.hub.createDemo();
      const p = await joinOk(s.hub, id);
      seedReadySticker(s.hub, id, p.playerToken, p.playerNumber, "a red dog");
      expect(await s.hub.requestPoster(id, p.playerToken)).toEqual({ ok: true, status: "generating" });
      await vi.waitFor(() => expect(posterStatus(s.hub, id, p.playerToken)).toBe("ready"), {
        timeout: 5000,
        interval: 20,
      });
      const again = await s.hub.requestPoster(id, p.playerToken);
      expect(again.ok).toBe(true);
      if (again.ok) {
        expect(again.status).toBe("alreadyReady");
        // F5: the ack carries the schema-valid READY poster payload.
        expect(again.poster).toMatchObject({ playerNumber: p.playerNumber });
        expect(again.poster!.imageUrl.startsWith("/static/demo/poster-1-")).toBe(true);
        expect(again.poster!.width).toBeGreaterThan(0);
      }
      expect(counters.montageImageCalls).toBe(1);
      expect(s.posterEvents).toHaveLength(1);
    } finally {
      await s.cleanup();
    }
  });

  it("retry-after-failed: an immediate retry cooldown-acks, then succeeds once the F1 window passes", async () => {
    const counters = { montageImageCalls: 0 };
    const s = await posterHub(posterAi({ failFirstMontageImages: 1 }, counters));
    try {
      const id = s.hub.createDemo();
      const p = await joinOk(s.hub, id);
      seedReadySticker(s.hub, id, p.playerToken, p.playerNumber, "a red dog");
      const t0 = Date.now();
      // First-ever request: never cooldown-blocked (the anchor is stamped
      // ONLY in the failure path).
      expect(await s.hub.requestPoster(id, p.playerToken, t0)).toEqual({ ok: true, status: "generating" });
      await vi.waitFor(() => expect(posterStatus(s.hub, id, p.playerToken)).toBe("failed"), {
        timeout: 5000,
        interval: 20,
      });
      const failed = s.posterEvents.find((e) => e.event === "demo:poster:failed");
      expect(failed?.payload).toEqual({ demoId: id, playerNumber: p.playerNumber });

      // An immediate retry is cooldown-blocked (unbounded retries would
      // bypass the per-game AI budget).
      const blocked = await s.hub.requestPoster(id, p.playerToken, t0 + 1000);
      expect(blocked.ok).toBe(false);
      if (!blocked.ok) {
        expect(blocked.code).toBe("cooldown");
        if (blocked.code === "cooldown") {
          // ≈ DEMO_POSTER_RETRY_COOLDOWN_MS − 1 s (the failure stamped ≈ t0).
          expect(blocked.retryMs).toBeGreaterThan(DEMO_POSTER_RETRY_COOLDOWN_MS - 5_000);
          expect(blocked.retryMs).toBeLessThanOrEqual(DEMO_POSTER_RETRY_COOLDOWN_MS);
        }
      }
      expect(counters.montageImageCalls).toBe(1); // no AI call while blocked

      // After the window passes the retry re-fires the whole poster job.
      expect(
        await s.hub.requestPoster(id, p.playerToken, t0 + DEMO_POSTER_RETRY_COOLDOWN_MS + 1000),
      ).toEqual({ ok: true, status: "generating" });
      await vi.waitFor(() => expect(posterStatus(s.hub, id, p.playerToken)).toBe("ready"), {
        timeout: 5000,
        interval: 20,
      });
      expect(counters.montageImageCalls).toBe(2);
      expect(s.posterEvents.filter((e) => e.event === "demo:poster:ready")).toHaveLength(1);
    } finally {
      await s.cleanup();
    }
  });

  it("endDemo deletes the READY poster file (alongside the sticker PNGs)", async () => {
    const counters = { montageImageCalls: 0 };
    const s = await posterHub(posterAi({}, counters));
    try {
      const id = s.hub.createDemo();
      const p = await joinOk(s.hub, id);
      seedReadySticker(s.hub, id, p.playerToken, p.playerNumber, "a red dog");
      expect(await s.hub.requestPoster(id, p.playerToken)).toEqual({ ok: true, status: "generating" });
      await vi.waitFor(() => expect(posterStatus(s.hub, id, p.playerToken)).toBe("ready"), {
        timeout: 5000,
        interval: 20,
      });
      const files = await listDemoFiles(s.staticDir);
      expect(files.some((f) => f.startsWith("poster-1-") && f.endsWith(".png"))).toBe(true);

      s.hub.endDemo(id);
      await vi.waitFor(async () => expect(await listDemoFiles(s.staticDir)).toEqual([]), {
        timeout: 5000,
        interval: 20,
      });
      expect(s.hub.posterFor(id, p.playerToken)).toBeNull();
    } finally {
      await s.cleanup();
    }
  }, 10_000);

  it("room ended mid-generation → silent drop: file deleted, no poster event", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const counters = { montageImageCalls: 0 };
    const s = await posterHub(posterAi({ gate }, counters));
    try {
      const id = s.hub.createDemo();
      const p = await joinOk(s.hub, id);
      seedReadySticker(s.hub, id, p.playerToken, p.playerNumber, "a patient dog");
      expect(await s.hub.requestPoster(id, p.playerToken)).toEqual({ ok: true, status: "generating" });
      await new Promise((r) => setTimeout(r, 20)); // let the job reach the gated call
      expect(counters.montageImageCalls).toBe(1);
      s.hub.endDemo(id);
      release();
      // The job completes AFTER the end: the just-written poster PNG is
      // deleted (no orphan) and NO ready/failed event fires.
      await vi.waitFor(async () => expect(await listDemoFiles(s.staticDir)).toEqual([]), {
        timeout: 5000,
        interval: 20,
      });
      expect(s.posterEvents).toEqual([]);
    } finally {
      release();
      await s.cleanup();
    }
  }, 10_000);

  it("posterFor returns the schema-valid ready state; unknown room/token/not-ready → null", async () => {
    const counters = { montageImageCalls: 0 };
    const s = await posterHub(posterAi({}, counters));
    try {
      const id = s.hub.createDemo();
      const p = await joinOk(s.hub, id);
      expect(s.hub.posterFor(id, p.playerToken)).toBeNull();
      expect(s.hub.posterFor("zzzzzz", p.playerToken)).toBeNull();
      expect(s.hub.posterFor(id, "deadbeef")).toBeNull();

      seedReadySticker(s.hub, id, p.playerToken, p.playerNumber, "a red dog");
      await s.hub.requestPoster(id, p.playerToken);
      await vi.waitFor(() => expect(posterStatus(s.hub, id, p.playerToken)).toBe("ready"), {
        timeout: 5000,
        interval: 20,
      });
      const poster = s.hub.posterFor(id, p.playerToken);
      expect(poster).toMatchObject({ playerNumber: p.playerNumber });
      expect(poster!.imageUrl.startsWith("/static/demo/poster-1-")).toBe(true);
      expect(poster!.imageUrl.endsWith(".png")).toBe(true);
      expect(poster!.width).toBeGreaterThan(0);
      expect(poster!.height).toBeGreaterThan(0);
    } finally {
      await s.cleanup();
    }
  }, 10_000);

  it("F3: corrupt montage_image output (undecodable bytes, negative dims) → poster:failed, no file written", async () => {
    const counters = { montageImageCalls: 0 };
    const s = await posterHub(posterAi({ corruptMontageImage: true }, counters));
    try {
      const id = s.hub.createDemo();
      const p = await joinOk(s.hub, id);
      seedReadySticker(s.hub, id, p.playerToken, p.playerNumber, "a red dog");
      expect(await s.hub.requestPoster(id, p.playerToken)).toEqual({ ok: true, status: "generating" });
      await vi.waitFor(() => expect(posterStatus(s.hub, id, p.playerToken)).toBe("failed"), {
        timeout: 5000,
        interval: 20,
      });
      expect(s.posterEvents.some((e) => e.event === "demo:poster:failed")).toBe(true);
      expect(s.posterEvents.some((e) => e.event === "demo:poster:ready")).toBe(false);
      // Nothing usable landed on disk (the corrupt output is rejected before
      // the write) and the hub's failure path deletes whatever did.
      expect(await listDemoFiles(s.staticDir)).toEqual([]);
      // "failed" is hidden from posterFor — the client just sees no poster.
      expect(s.hub.posterFor(id, p.playerToken)).toBeNull();
    } finally {
      await s.cleanup();
    }
  });

  it("F4: leavePlayer mid-generation drops the poster state, cooldown, and retry anchor — the settling job is a silent drop", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    let montageCalls = 0;
    const ai: DemoAi = {
      run: async (task, input) => {
        if (task === "greeting_variations") {
          return { data: { variations: FIVE }, model: "stub/demo", latencyMs: 0 };
        }
        if (task === "moderation") {
          return { data: { safe: true, category: "none", reason: "" }, model: "stub/moderation", latencyMs: 0 };
        }
        if (task === "montage_prompt") {
          const subjects = Array.isArray(input.subjects) ? input.subjects.map(String) : [];
          return {
            data: { prompt: `A joyful poster featuring ${subjects.join(", ")}` },
            model: "stub/montage_prompt",
            latencyMs: 0,
          };
        }
        if (task === "montage_image") {
          montageCalls++;
          if (montageCalls === 1) throw new Error("poster chain down"); // stamps the F1 retry anchor
          await gate; // park the SECOND job mid-generation
          const { base64 } = drawMockSticker("poster body");
          return {
            data: {},
            model: "stub/montage_image",
            latencyMs: 0,
            imageBase64: base64,
            imageMime: "image/png",
            imageWidth: 256,
            imageHeight: 256,
          };
        }
        throw new Error(`unexpected AI task: ${task}`);
      },
    };
    const s = await posterHub(ai);
    try {
      const id = s.hub.createDemo();
      const p = await joinOk(s.hub, id);
      seedReadySticker(s.hub, id, p.playerToken, p.playerNumber, "a red dog");
      // Stamp the SUBMISSION cooldown too — F4 clears both maps.
      await expect(s.hub.submitPrompt(id, p.playerToken, "a blue cat", 1000)).resolves.toMatchObject({ ok: true });
      expect(cooldownsOf(s.hub).get(p.playerToken)).toBeDefined();

      // 1st request → fails → the F1 retry anchor is stamped.
      expect(await s.hub.requestPoster(id, p.playerToken, 1000)).toEqual({ ok: true, status: "generating" });
      await vi.waitFor(() => expect(posterStatus(s.hub, id, p.playerToken)).toBe("failed"), {
        timeout: 5000,
        interval: 20,
      });
      expect(posterRetryAtOf(s.hub).get(p.playerToken)).toBeDefined();

      // 2nd request past the retry window → generating (parked in the gate).
      // The failure stamp uses the real clock, so the injected `now` must be
      // safely past it.
      const tRetry = Date.now() + DEMO_POSTER_RETRY_COOLDOWN_MS + 1000;
      expect(await s.hub.requestPoster(id, p.playerToken, tRetry)).toEqual({ ok: true, status: "generating" });
      await new Promise((r) => setTimeout(r, 20));
      expect(montageCalls).toBe(2);

      // Leave mid-generation: the posters entry, submission cooldown, and
      // poster retry anchor are all dropped (tokens are room-local).
      s.hub.leavePlayer(id, p.playerToken);
      expect(s.hub.get(id)!.posters.has(p.playerToken)).toBe(false);
      expect(cooldownsOf(s.hub).has(p.playerToken)).toBe(false);
      expect(posterRetryAtOf(s.hub).has(p.playerToken)).toBe(false);
      expect(s.hub.posterFor(id, p.playerToken)).toBeNull();

      // The parked job settles AFTER the leave: the just-written poster PNG is
      // deleted and NO ready/failed event fires — only the 1st job's failure
      // is on record.
      release();
      await vi.waitFor(async () => expect(await listDemoFiles(s.staticDir)).toEqual([]), {
        timeout: 5000,
        interval: 20,
      });
      expect(s.posterEvents).toHaveLength(1);
      expect(s.posterEvents[0]!.event).toBe("demo:poster:failed");
    } finally {
      release();
      await s.cleanup();
    }
  }, 10_000);

  it("F6: a corrupt stored poster state (negative dims) → posterFor returns null and the alreadyReady ack omits the payload", async () => {
    const counters = { montageImageCalls: 0 };
    const s = await posterHub(posterAi({}, counters));
    try {
      const id = s.hub.createDemo();
      const p = await joinOk(s.hub, id);
      seedReadySticker(s.hub, id, p.playerToken, p.playerNumber, "a red dog");
      // Corrupt READY state seeded directly (negative dims — never producible
      // by the validated pipeline, but posterFor must not leak it).
      s.hub.get(id)!.posters.set(p.playerToken, {
        status: "ready",
        imageUrl: "/static/demo/poster-1-feedface.png",
        width: -5,
        height: 1067,
      });
      expect(s.hub.posterFor(id, p.playerToken)).toBeNull();
      // The alreadyReady dedup still acks ok — but WITHOUT the poster payload
      // (F5: the payload rides along only when the stored state is valid).
      expect(await s.hub.requestPoster(id, p.playerToken)).toEqual({ ok: true, status: "alreadyReady" });
      expect(counters.montageImageCalls).toBe(0); // no regeneration either
    } finally {
      await s.cleanup();
    }
  });

  it("end-to-end through the real sticker flow: generateSticker → ready → requestPoster montages the player's sticker prompts", async () => {
    const counters = { montageImageCalls: 0 };
    const s = await posterHub(posterAi({}, counters));
    try {
      const id = s.hub.createDemo();
      const p = await joinOk(s.hub, id);
      const res = await submitOk(s.hub, id, p.playerToken, "a red balloon dog", 1000);
      s.hub.generateSticker(id, res.itemId);
      await waitReady(s.hub, id, p.playerToken, 1);

      expect(await s.hub.requestPoster(id, p.playerToken)).toEqual({ ok: true, status: "generating" });
      await vi.waitFor(() => expect(posterStatus(s.hub, id, p.playerToken)).toBe("ready"), {
        timeout: 5000,
        interval: 20,
      });
      const ready = s.posterEvents.find((e) => e.event === "demo:poster:ready");
      expect(ready?.demoId).toBe(id);
      const payload = ready?.payload as { playerNumber: number; imageUrl: string; width: number; height: number };
      expect(payload.playerNumber).toBe(p.playerNumber);

      expect(payload.imageUrl.startsWith("/static/demo/poster-1-")).toBe(true);
      expect(payload.imageUrl.endsWith(".png")).toBe(true);
      expect(payload.width).toBeGreaterThan(0);
      expect(payload.height).toBeGreaterThan(0);
    } finally {
      await s.cleanup();
    }
  }, 10_000);

  // ---------------------------------------------------------------------------
  // Poster auto-regen (trailing debounce) — a sticker landing after a READY
  // poster rebuilds the montage prompt and regenerates the poster.
  // ---------------------------------------------------------------------------

  /** Land one sticker through the REAL flow (submit + fire-and-forget job). */
  async function landSticker(s: PosterSetup, id: string, token: string, text: string, now: number): Promise<void> {
    const res = await submitOk(s.hub, id, token, text, now);
    s.hub.generateSticker(id, res.itemId);
  }

  it("auto-regen: a sticker landing after a READY poster re-montages ALL subjects after the debounce", async () => {
    const counters: PosterCounters = { montageImageCalls: 0, montageSubjects: [] };
    const s = await posterHub(posterAi({}, counters), 30, 5);
    try {
      const id = s.hub.createDemo();
      const p = await joinOk(s.hub, id);
      seedReadySticker(s.hub, id, p.playerToken, p.playerNumber, "a red dog");
      expect(await s.hub.requestPoster(id, p.playerToken)).toEqual({ ok: true, status: "generating" });
      await vi.waitFor(() => expect(posterStatus(s.hub, id, p.playerToken)).toBe("ready"), {
        timeout: 5000,
        interval: 20,
      });
      expect(counters.montageImageCalls).toBe(1);
      const oldUrl = s.hub.posterFor(id, p.playerToken)!.imageUrl;

      // A NEW sticker lands through the real flow → the debounce arms.
      await landSticker(s, id, p.playerToken, "a blue cat", 7000);
      await waitReady(s.hub, id, p.playerToken, 2);
      // Wait for the regen's COMMIT — the SECOND poster:ready event (the
      // montage counter increments when the montage_image call STARTS, and
      // status may still be the INITIAL poster's "ready" until the debounce
      // fires, so neither of those alone proves the regen settled).
      await vi.waitFor(
        () => expect(s.posterEvents.filter((e) => e.event === "demo:poster:ready")).toHaveLength(2),
        { timeout: 5000, interval: 20 },
      );
      expect(counters.montageImageCalls).toBe(2);
      // The montage prompt was REBUILT from ALL current ready subjects —
      // INCLUDING the new sticker's prompt.
      expect(counters.montageSubjects).toHaveLength(2);
      expect(counters.montageSubjects![1]).toEqual(["a red dog", "a blue cat"]);
      // The regen was announced (updating) and committed a FRESH poster.
      expect(s.posterEvents.some((e) => e.event === "demo:poster:updating")).toBe(true);
      expect(posterStatus(s.hub, id, p.playerToken)).toBe("ready");
      const newUrl = s.hub.posterFor(id, p.playerToken)!.imageUrl;
      expect(newUrl).not.toBe(oldUrl);
      expect(newUrl.startsWith("/static/demo/poster-1-")).toBe(true);
      // The previous poster PNG was best-effort deleted after the commit.
      await vi.waitFor(async () => {
        const files = await listDemoFiles(s.staticDir);
        expect(files).not.toContain(oldUrl.replace("/static/demo/", ""));
      }, { timeout: 5000, interval: 20 });

      // lastStickerCount tracked the regen (2) → a THIRD sticker lands and
      // triggers one more regen (with all 3 subjects) — count-tracking works.
      await landSticker(s, id, p.playerToken, "a green frog", 13000);
      await waitReady(s.hub, id, p.playerToken, 3);
      await vi.waitFor(() => expect(counters.montageImageCalls).toBe(3), { timeout: 5000, interval: 20 });
      expect(counters.montageSubjects![2]).toEqual(["a red dog", "a blue cat", "a green frog"]);
    } finally {
      await s.cleanup();
    }
  }, 10_000);

  it("auto-regen debounce: two stickers landing inside the window → exactly ONE regeneration", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const counters: PosterCounters = { montageImageCalls: 0, montageSubjects: [] };
    // Delay comfortably longer than the two (gated, then released) sticker
    // jobs' completion gap — both land inside ONE debounce window.
    const s = await posterHub(posterAi({ itemImageGate: gate }, counters), 30, 300);
    try {
      const id = s.hub.createDemo();
      const p = await joinOk(s.hub, id);
      seedReadySticker(s.hub, id, p.playerToken, p.playerNumber, "a red dog");
      expect(await s.hub.requestPoster(id, p.playerToken)).toEqual({ ok: true, status: "generating" });
      await vi.waitFor(() => expect(posterStatus(s.hub, id, p.playerToken)).toBe("ready"), {
        timeout: 5000,
        interval: 20,
      });
      expect(counters.montageImageCalls).toBe(1);

      // Two stickers accepted then generated CONCURRENTLY, both parked in the
      // item_image gate; releasing it lets them land back-to-back.
      await submitOk(s.hub, id, p.playerToken, "a blue cat", 7000);
      await submitOk(s.hub, id, p.playerToken, "a green frog", 12000);
      const a = s.hub.get(id)!.items;
      const [idA, idB] = [...a.values()].filter((i) => i.status === "generating").map((i) => i.itemId);
      s.hub.generateSticker(id, idA!);
      s.hub.generateSticker(id, idB!);
      await new Promise((r) => setTimeout(r, 20)); // both parked
      release();
      await waitReady(s.hub, id, p.playerToken, 3);
      // ONE regen (the debounce reset on the second landing), covering both.
      // Wait for its COMMIT — the SECOND poster:ready event (the montage
      // counter increments when the montage_image call STARTS, and status may
      // still be the INITIAL poster's "ready" until the debounce fires).
      await vi.waitFor(
        () => expect(s.posterEvents.filter((e) => e.event === "demo:poster:ready")).toHaveLength(2),
        { timeout: 5000, interval: 20 },
      );
      expect(counters.montageImageCalls).toBe(2);
      // The regen re-montages ALL ready subjects — the seeded "a red dog"
      // counts too (same as the sibling auto-regen test).
      expect(counters.montageSubjects![1]).toHaveLength(3);
      expect(counters.montageSubjects![1]).toContain("a blue cat");
      expect(counters.montageSubjects![1]).toContain("a green frog");
      expect(s.posterEvents.filter((e) => e.event === "demo:poster:updating")).toHaveLength(1);
      expect(s.posterEvents.filter((e) => e.event === "demo:poster:ready")).toHaveLength(2);
    } finally {
      release();
      await s.cleanup();
    }
  }, 10_000);

  it("auto-regen failure: the OLD poster stays ready and visible, poster:failed fires, retry cooldown stamps", async () => {
    const counters: PosterCounters = { montageImageCalls: 0, montageSubjects: [] };
    const s = await posterHub(posterAi({ failMontageImagesFrom: 2 }, counters), 30, 5);
    try {
      const id = s.hub.createDemo();
      const p = await joinOk(s.hub, id);
      seedReadySticker(s.hub, id, p.playerToken, p.playerNumber, "a red dog");
      expect(await s.hub.requestPoster(id, p.playerToken)).toEqual({ ok: true, status: "generating" });
      await vi.waitFor(() => expect(posterStatus(s.hub, id, p.playerToken)).toBe("ready"), {
        timeout: 5000,
        interval: 20,
      });
      const oldUrl = s.hub.posterFor(id, p.playerToken)!.imageUrl;

      await landSticker(s, id, p.playerToken, "a blue cat", 7000);
      await waitReady(s.hub, id, p.playerToken, 2);
      await vi.waitFor(() => expect(s.posterEvents.some((e) => e.event === "demo:poster:failed")).toBe(true), {
        timeout: 5000,
        interval: 20,
      });
      // The OLD poster is still served and the raw state is "ready" again —
      // NOT "failed" (the regen path restores, first-ever failures don't).
      expect(s.hub.posterFor(id, p.playerToken)).toMatchObject({ imageUrl: oldUrl });
      expect(posterStatus(s.hub, id, p.playerToken)).toBe("ready");
      // F1: the failed regen stamps the retry cooldown like any failure.
      expect(posterRetryAtOf(s.hub).get(p.playerToken)).toBeDefined();
      // The failed regen's just-written PNG was cleaned up — only ONE poster
      // file remains on disk (the old one).
      const files = await listDemoFiles(s.staticDir);
      expect(files.filter((f) => f.startsWith("poster-1-") && f.endsWith(".png"))).toEqual([
        oldUrl.replace("/static/demo/", ""),
      ]);
    } finally {
      await s.cleanup();
    }
  }, 10_000);

  it("requestPoster while an auto-regen is in flight → {ok:true, status:'generating'}, no extra montage call", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const counters: PosterCounters = { montageImageCalls: 0, montageSubjects: [] };
    const s = await posterHub(posterAi({ gateMontageFrom: { from: 2, gate } }, counters), 30, 5);
    try {
      const id = s.hub.createDemo();
      const p = await joinOk(s.hub, id);
      seedReadySticker(s.hub, id, p.playerToken, p.playerNumber, "a red dog");
      expect(await s.hub.requestPoster(id, p.playerToken)).toEqual({ ok: true, status: "generating" });
      await vi.waitFor(() => expect(posterStatus(s.hub, id, p.playerToken)).toBe("ready"), {
        timeout: 5000,
        interval: 20,
      });
      // The regen fires and parks INSIDE montage_image → status stays
      // "updating" (max one regen in flight).
      await landSticker(s, id, p.playerToken, "a blue cat", 7000);
      await waitReady(s.hub, id, p.playerToken, 2);
      await vi.waitFor(() => expect(posterStatus(s.hub, id, p.playerToken)).toBe("updating"), {
        timeout: 5000,
        interval: 20,
      });
      await new Promise((r) => setTimeout(r, 20));
      expect(counters.montageImageCalls).toBe(2);
      // A manual request during the regen dedups like "generating".
      expect(await s.hub.requestPoster(id, p.playerToken)).toEqual({ ok: true, status: "generating" });
      expect(counters.montageImageCalls).toBe(2); // no extra job fired
      release();
      await vi.waitFor(() => expect(posterStatus(s.hub, id, p.playerToken)).toBe("ready"), {
        timeout: 5000,
        interval: 20,
      });
      expect(counters.montageImageCalls).toBe(2);
    } finally {
      release();
      await s.cleanup();
    }
  }, 10_000);

  it("endDemo and leavePlayer clear the pending auto-regen timer (no updating event, no montage call)", async () => {
    // A debounce long enough that cancellation is deterministic (the timer
    // must NOT fire within the assertion window below).
    const counters: PosterCounters = { montageImageCalls: 0, montageSubjects: [] };
    const s = await posterHub(posterAi({}, counters), 30, 300);
    try {
      // -- leavePlayer clears the armed regen timer ----------------------------
      const id = s.hub.createDemo();
      const p = await joinOk(s.hub, id);
      seedReadySticker(s.hub, id, p.playerToken, p.playerNumber, "a red dog");
      expect(await s.hub.requestPoster(id, p.playerToken)).toEqual({ ok: true, status: "generating" });
      await vi.waitFor(() => expect(posterStatus(s.hub, id, p.playerToken)).toBe("ready"), {
        timeout: 5000,
        interval: 20,
      });
      await landSticker(s, id, p.playerToken, "a blue cat", 7000);
      await waitReady(s.hub, id, p.playerToken, 2); // timer armed for 300 ms
      s.hub.leavePlayer(id, p.playerToken);
      // -- endDemo clears the armed regen timer --------------------------------
      const id2 = s.hub.createDemo();
      const p2 = await joinOk(s.hub, id2);
      seedReadySticker(s.hub, id2, p2.playerToken, p2.playerNumber, "a red dog");
      expect(await s.hub.requestPoster(id2, p2.playerToken)).toEqual({ ok: true, status: "generating" });
      await vi.waitFor(() => expect(posterStatus(s.hub, id2, p2.playerToken)).toBe("ready"), {
        timeout: 5000,
        interval: 20,
      });
      await landSticker(s, id2, p2.playerToken, "a blue cat", 7000);
      await waitReady(s.hub, id2, p2.playerToken, 2); // timer armed for 300 ms
      s.hub.endDemo(id2);

      // Longer than the debounce: neither room fired an auto-regen.
      await new Promise((r) => setTimeout(r, 500));
      expect(counters.montageImageCalls).toBe(2); // only the two initial posters
      expect(s.posterEvents.some((e) => e.event === "demo:poster:updating")).toBe(false);
    } finally {
      await s.cleanup();
    }
  }, 10_000);
});
