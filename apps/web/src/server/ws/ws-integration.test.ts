/**
 * WS integration tests — boots the real `createServer` factory on an
 * ephemeral port with the in-memory repo (no Postgres), and drives it with
 * socket.io-client.
 */

import { type AddressInfo } from "node:net";
import { rm } from "node:fs/promises";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { io, type Socket } from "socket.io-client";

import { DEFAULT_CARD_CONFIG, MAX_PROMPT_WORDS } from "@cardcrafters/shared";

import { createAiRouter, type AiRouter } from "../ai/router";
import { DEFAULT_ITEMS_DIR } from "../flows/item-image";
import { DEFAULT_MONTAGE_DIR } from "../flows/montage-accumulator";
import { createServer, type CardCraftersServer } from "../../../server";
import { MemoryRepo } from "../repo/memory-repo";
import { normalizeSyncFull, type SyncFullEvent } from "../../lib/store";

let srv: CardCraftersServer;
let repo: MemoryRepo;
let ai: AiRouter;
let hub: CardCraftersServer["hub"];
let port: number;
let gameId: string;
let gameCode: string;
let joinTokenA: string;
let joinTokenB: string;
let teamAId: string;
let teamBId: string;
// The itemless third team (montage FALLBACK at scoring entry).
let teamCId: string;
// Real PNGs the mock image handler writes under the Next public dir —
// removed in afterEach so the tests leave no artifacts behind.
const writtenFiles: string[] = [];

beforeEach(async () => {
  // Force the in-memory image queue even when the dev .env exports REDIS_URL
  // — ioredis/BullMQ would try to connect to Redis and spam teardown errors.
  delete process.env.REDIS_URL;
  repo = new MemoryRepo();
  // Force mock mode so tests never hit a real provider even when a local
  // OPENROUTER_API_KEY is present.
  ai = await createAiRouter({ repo, env: { AI_MODE: "mock", NODE_ENV: "test" } as unknown as NodeJS.ProcessEnv });
  srv = await createServer({ repo, enableNext: false, ai });
  hub = srv.hub;
  await new Promise<void>((resolve) => srv.httpServer.listen(0, "127.0.0.1", resolve));
  port = (srv.httpServer.address() as AddressInfo).port;
  const setup = await hub.createGame(DEFAULT_CARD_CONFIG, { teamCount: 3 });
  gameId = setup.game.id;
  gameCode = setup.game.code;
  joinTokenA = setup.teams[0]!.joinToken;
  joinTokenB = setup.teams[1]!.joinToken;
  teamAId = setup.teams[0]!.id;
  teamBId = setup.teams[1]!.id;
  teamCId = setup.teams[2]!.id;
});

afterEach(async () => {
  await srv.close();
  for (const f of writtenFiles) await rm(f, { force: true });
  writtenFiles.length = 0;
  // Montage posters persist under the real public dir (gameId subdir) —
  // remove the whole game's montage tree so tests leave no artifacts.
  if (gameId) await rm(path.join(DEFAULT_MONTAGE_DIR, gameId), { recursive: true, force: true });
});
function connect(auth: Record<string, unknown> = {}): Socket {
  return io(`http://127.0.0.1:${port}`, {
    path: "/socket.io",
    transports: ["websocket"],
    auth,
  });
}

/** Emit and collect the ack. */
function emitAck<T = Record<string, unknown>>(
  socket: Socket,
  event: string,
  payload?: unknown,
): Promise<T> {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`ack timeout for ${event}`)), 3_000);
    socket.emit(event, payload, (res: T) => {
      clearTimeout(t);
      resolve(res);
    });
  });
}

/** Wait for the next occurrence of an event. */
function waitFor<T = Record<string, unknown>>(socket: Socket, event: string, timeoutMs = 3_000): Promise<T> {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => {
      socket.off(event, handler);
      reject(new Error(`timeout waiting for ${event}`));
    }, timeoutMs);
    const handler = (payload: T) => {
      clearTimeout(t);
      socket.off(event, handler);
      resolve(payload);
    };
    socket.on(event, handler);
  });
}

/** Wait for an item:ready whose payload carries the given itemId. */
function waitForReady(
  socket: Socket,
  itemId: string,
  timeoutMs = 8_000,
): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => {
      socket.off("item:ready", handler);
      reject(new Error(`timeout waiting for item:ready ${itemId}`));
    }, timeoutMs);
    const handler = (payload: Record<string, unknown>) => {
      if (payload.itemId !== itemId) return; // another item's ready — keep waiting
      clearTimeout(t);
      socket.off("item:ready", handler);
      resolve(payload);
    };
    socket.on("item:ready", handler);
  });
}

describe("ws integration (memory repo, ephemeral port)", () => {
  it("(a) GM joins with the game code → ack ok + sync:full", async () => {
    const socket = connect({ role: "gm" });
    const syncPromise = waitFor<Record<string, unknown>>(socket, "sync:full");

    const ack = await emitAck<{
      ok: boolean;
      identity?: { role: string; gameId: string };
      rooms?: string[];
    }>(socket, "join", { role: "gm", joinToken: gameCode });

    expect(ack.ok).toBe(true);
    expect(ack.identity?.role).toBe("gm");
    expect(ack.identity?.gameId).toBe(gameId);
    expect(ack.rooms).toContain(`game:${gameId}`);
    expect(ack.rooms).toContain(`game:${gameId}:gm`);

    const sync = await syncPromise;
    expect(sync).toMatchObject({ gameId, phase: "LOBBY", round: 1 });
    expect(sync.seq).toBeGreaterThan(0);
    expect(sync.teams).toHaveLength(3);
    socket.close();
  });

  it("(b) player joins via joinToken → identity + sync:full with team snapshot", async () => {
    const socket = connect();
    const syncPromise = waitFor<Record<string, unknown>>(socket, "sync:full");

    const ack = await emitAck<{
      ok: boolean;
      identity?: { role: string; playerId: string; teamId: string; sessionToken: string };
    }>(socket, "join", { role: "player", joinToken: joinTokenA, nickname: "Alex" });

    expect(ack.ok).toBe(true);
    expect(ack.identity?.role).toBe("player");
    expect(ack.identity?.playerId).toBeTruthy();
    expect(ack.identity?.sessionToken).toBeTruthy();

    const sync = await syncPromise;
    expect(sync.teams).toHaveLength(3);
    const teamA = (sync.teams as Array<Record<string, unknown>>).find((t) => t.label === "A");
    expect(teamA).toBeTruthy();
    expect(
      (teamA!.members as Array<{ nickname: string }>).map((m) => m.nickname),
    ).toContain("Alex");
    expect(teamA!.memberCount).toBe(1);
    socket.close();
  });

  it("(c) reconnect with the same sessionToken → same playerId + fresh sync:full", async () => {
    const first = connect();
    const firstSync = waitFor<Record<string, unknown>>(first, "sync:full");
    const ack = await emitAck<{ identity: { playerId: string; sessionToken: string } }>(
      first,
      "join",
      { role: "player", joinToken: joinTokenA, nickname: "Alex" },
    );
    await firstSync;
    first.close();

    const second = connect({ sessionToken: ack.identity.sessionToken });
    const secondSync = waitFor<Record<string, unknown>>(second, "sync:full");
    const ack2 = await emitAck<{ ok: boolean; identity: { playerId: string; nickname: string } }>(
      second,
      "join",
      { role: "player" },
    );
    const sync2 = await secondSync;

    expect(ack2.ok).toBe(true);
    expect(ack2.identity.playerId).toBe(ack.identity.playerId);
    expect(ack2.identity.nickname).toBe("Alex");
    expect(sync2.gameId).toBeTruthy();
    second.close();
  });

  it("(c2) browser-style: session for team A + team B's link token → ack ok with team B identity (link wins)", async () => {
    // 1. Join team A (session token acts as the browser's cc_session cookie).
    const first = connect();
    const firstAck = await emitAck<{
      identity: { playerId: string; sessionToken: string; teamId: string };
    }>(first, "join", { role: "player", joinToken: joinTokenA, nickname: "Alex" });
    expect(firstAck.identity.teamId).toBe(teamAId);
    first.close();

    // 2. Same browser (session token now in the handshake "cookie") opens
    //    team B's join link: the client sends BOTH tokens. The server must
    //    honor the LINK and create a fresh player in team B (old player row
    //    untouched) — never land the user back on team A.
    const second = connect({ sessionToken: firstAck.identity.sessionToken });
    const secondSync = waitFor<Record<string, unknown>>(second, "sync:full");
    const ack2 = await emitAck<{
      ok: boolean;
      identity?: { playerId: string; teamId: string; nickname: string; sessionToken: string };
    }>(second, "join", {
      role: "player",
      joinToken: joinTokenB,
      nickname: "Alex",
      sessionToken: firstAck.identity.sessionToken,
    });
    const sync2 = await secondSync;

    expect(ack2.ok).toBe(true);
    expect(ack2.identity!.teamId).toBe(teamBId);
    expect(ack2.identity!.playerId).not.toBe(firstAck.identity.playerId); // NEW player
    expect(ack2.identity!.sessionToken).not.toBe(firstAck.identity.sessionToken);
    // Nickname is auto-suffixed: the old team-A row keeps "Alex" (it is
    // deliberately untouched) and gameId+nickname is unique, so the fresh
    // team-B player becomes "Alex 2" (same as the hub-level test).
    expect(ack2.identity!.nickname).toBe("Alex 2");
    // The sync:full snapshot shows the player as a member of team B only.
    const teamB = (sync2.teams as Array<Record<string, unknown>>).find(
      (t) => t.id === teamBId,
    ) as Record<string, unknown>;
    expect((teamB.members as Array<{ id: string }>).map((m) => m.id)).toContain(
      ack2.identity!.playerId,
    );
    second.close();
  });

  it("(d) bad payload (role 'hacker') → ack ok:false", async () => {
    const socket = connect();
    const ack = await emitAck<{ ok: boolean; error?: string }>(socket, "join", {
      role: "hacker",
      joinToken: joinTokenA,
    });
    expect(ack.ok).toBe(false);
    expect(ack.error).toBeTruthy();
    socket.close();
  });

  it("(e) two sockets in the game room both receive player:joined", async () => {
    const gm = connect({ role: "gm" });
    const player = connect();

    // GM joins the game room first.
    const gmJoined = emitAck(gm, "join", { role: "gm", joinToken: gameCode });
    // Player A also joins the room.
    const playerAck = emitAck<{ identity: { nickname: string } }>(player, "join", {
      role: "player",
      joinToken: joinTokenA,
      nickname: "Alex",
    });
    await Promise.all([gmJoined, playerAck]);

    // Both sockets listen; player B joining must reach both.
    const gmSaw = waitFor<{ nickname: string; isNewPlayer: boolean }>(gm, "player:joined");
    const playerSaw = waitFor<{ nickname: string; isNewPlayer: boolean }>(player, "player:joined");
    const second = connect();
    const secondJoin = emitAck(second, "join", {
      role: "player",
      joinToken: joinTokenA,
      nickname: "Sam",
    });
    const [seenByGm, seenByPlayer] = await Promise.all([gmSaw, playerSaw, secondJoin]);

    expect(seenByGm.nickname).toBe("Sam");
    expect(seenByPlayer.nickname).toBe("Sam");
    expect(seenByGm.isNewPlayer).toBe(true);
    expect((seenByGm as unknown as Record<string, unknown>).seq).toBeGreaterThan(0);

    gm.close();
    player.close();
    second.close();
  });

  it("(f) prompt with too many words → ack ok:false reason 'too_many_words'", async () => {
    const socket = connect();
    await emitAck(socket, "join", {
      role: "player",
      joinToken: joinTokenA,
      nickname: "Alex",
    });

    // MAX_PROMPT_WORDS + 1 words — rejected by the shared word-count rules
    // BEFORE any hub/phase logic runs.
    const words = Array.from({ length: MAX_PROMPT_WORDS + 1 }, (_, i) => `w${i}`).join(" ");
    const ack = await emitAck<{ ok: boolean; reason?: string; count?: number }>(
      socket,
      "player:submitPrompt",
      { text: words },
    );
    expect(ack.ok).toBe(false);
    expect(ack.reason).toBe("too_many_words");
    expect(ack.count).toBe(MAX_PROMPT_WORDS + 1);
    socket.close();
  });

  it("(g) whitespace-only prompt → ack ok:false reason 'empty_prompt'", async () => {
    const socket = connect();
    await emitAck(socket, "join", {
      role: "player",
      joinToken: joinTokenA,
      nickname: "Alex",
    });

    const ack = await emitAck<{ ok: boolean; reason?: string }>(
      socket,
      "player:submitPrompt",
      { text: "   " },
    );
    expect(ack.ok).toBe(false);
    expect(ack.reason).toBe("empty_prompt");
    socket.close();
  });

  it("(h) GM of game A cannot kick a player of game B → reason 'wrong_game'", async () => {
    // A second, independent game with its own player.
    const other = await srv.hub.createGame(DEFAULT_CARD_CONFIG, { teamCount: 1 });
    const outsider = connect();
    const outsiderAck = await emitAck<{ identity: { playerId: string } }>(outsider, "join", {
      role: "player",
      joinToken: other.teams[0]!.joinToken,
      nickname: "Outsider",
    });
    const outsiderId = outsiderAck.identity.playerId;

    // GM of game A (created in beforeEach) tries to kick that player.
    const gm = connect({ role: "gm" });
    await emitAck(gm, "join", { role: "gm", joinToken: gameCode });
    const ack = await emitAck<{ ok: boolean; reason?: string }>(gm, "gm:kick", {
      playerId: outsiderId,
    });
    expect(ack.ok).toBe(false);
    expect(ack.reason).toBe("wrong_game");

    // The victim is untouched (not soft-kicked).
    expect(await srv.hub.isKicked(outsiderId)).toBe(false);
    outsider.close();
    gm.close();
  });

  it("(i) gm:kick of an own-game player evicts the victim's socket", async () => {
    const gm = connect({ role: "gm" });
    await emitAck(gm, "join", { role: "gm", joinToken: gameCode });

    const victim = connect();
    const victimAck = await emitAck<{ identity: { playerId: string } }>(victim, "join", {
      role: "player",
      joinToken: joinTokenA,
      nickname: "Victim",
    });

    const disconnected = new Promise<void>((resolve) => {
      victim.on("disconnect", () => resolve());
    });

    const ack = await emitAck<{ ok: boolean }>(gm, "gm:kick", {
      playerId: victimAck.identity.playerId,
    });
    expect(ack.ok).toBe(true);

    // The server force-disconnects the victim's socket.
    await disconnected;
    gm.close();
  });

  // 15s: headroom for the ~2.5s build pipeline plus the 1.5s layout debouncer.
  it("(j) build flow end-to-end: submit → item:pending → item:ready → layout:updated", { timeout: 15_000 }, async () => {
    // Theme is auto-set at creation time via the hub (the GM console does this
    // right after creating a game) — moves LOBBY → GREETINGS so players may
    // join before approval.
    await hub.applyEvent(gameId, { type: "gm:setTheme", theme: "Balloon party", now: Date.now() });

    // REAL image path: the default memory image queue + the real
    // createItemImageHandler — createServer wires both automatically whenever
    // `ai` is passed (see registerSocketHandlers; no REDIS_URL in tests →
    // memory queue). The mock provider draws a real PNG (@napi-rs/canvas),
    // so an actual file lands in public/static/items/{itemId}.png.
    const gm = connect({ role: "gm", gameCode });
    await emitAck(gm, "join", { role: "gm", joinToken: gameCode });

    const maya = connect();
    const mayaAck = await emitAck<{ ok: boolean; identity: { teamId: string } }>(maya, "join", {
      role: "player",
      joinToken: joinTokenA,
      nickname: "Maya",
    });
    expect(mayaAck.ok).toBe(true);
    const teamId = mayaAck.identity.teamId;

    // Register listeners BEFORE the submit so nothing is missed. layout:updated
    // needs extra headroom: the debouncer trails by 1.5s after item:ready.
    // NOTE: layout:critique events are no longer emitted — the vision critique
    // scheduler is unwired (the deterministic solver owns packing quality).
    const pendingPromise = waitFor<Record<string, unknown>>(gm, "item:pending");
    const readyPromise = waitFor<Record<string, unknown>>(gm, "item:ready", 8_000);
    const layoutPromise = waitFor<Record<string, unknown>>(gm, "layout:updated", 5_000);

    const approve = await emitAck<{ ok: boolean; phase?: string }>(gm, "gm:approveGreetings", {});
    expect(approve.ok).toBe(true);
    expect(approve.phase).toBe("BUILD");

    const submit = await emitAck<{ ok: boolean; itemId?: string }>(maya, "player:submitPrompt", {
      text: "red balloon",
    });
    expect(submit.ok).toBe(true);
    const itemId = submit.itemId!;
    expect(itemId).toBeTruthy();

    try {
      const pending = await pendingPromise;
      expect(pending).toMatchObject({ itemId, promptRaw: "red balloon", nickname: "Maya", teamId });

      const ready = await readyPromise;
      expect(ready.itemId).toBe(itemId);
      expect(typeof ready.imageUrl).toBe("string");
      expect((ready.imageUrl as string).length).toBeGreaterThan(0);

      const layout = await layoutPromise;
      expect(layout.teamId).toBe(teamId);
      expect(layout.version).toBeGreaterThan(0);
      expect(Array.isArray(layout.placements)).toBe(true);
      expect((layout.placements as unknown[]).length).toBeGreaterThan(0);
    } finally {
      // The real handler wrote a real file under the Next public dir — remove
      // it so the test leaves no artifacts behind (force:true tolerates a
      // failed run where no file was ever written).
      await rm(path.join(DEFAULT_ITEMS_DIR, `${itemId}.png`), { force: true });
    }

    maya.close();
    gm.close();
  });

  it("(k) validation reject during BUILD: teammate gets item:withdrawn (never item:rejected); owner gets item:rejected", async () => {
    // Theme moves LOBBY → GREETINGS so players may join, then approval moves
    // GREETINGS → BUILD (see test (j)).
    await hub.applyEvent(gameId, { type: "gm:setTheme", theme: "Balloon party", now: Date.now() });

    // Two players on the SAME team (same joinToken): owner + teammate.
    const owner = connect();
    const ownerAck = await emitAck<{ ok: boolean; identity: { playerId: string; teamId: string } }>(
      owner,
      "join",
      { role: "player", joinToken: joinTokenA, nickname: "Maya" },
    );
    const teammate = connect();
    const teammateAck = await emitAck<{ ok: boolean; identity: { teamId: string } }>(
      teammate,
      "join",
      { role: "player", joinToken: joinTokenA, nickname: "Sam" },
    );
    expect(ownerAck.ok).toBe(true);
    expect(teammateAck.ok).toBe(true);
    expect(teammateAck.identity.teamId).toBe(ownerAck.identity.teamId);

    const approve = await hub.applyEvent(gameId, { type: "gm:approveGreetings", now: Date.now() });
    if (!approve.ok) throw new Error(`approveGreetings failed: ${approve.reason}`);
    expect(approve.state.phase).toBe("BUILD");

    // Collect every item:* event on BOTH sockets from before the submit so an
    // unexpected item:rejected cannot slip past unnoticed.
    const ITEM_EVENTS = ["item:pending", "item:rejected", "item:failed", "item:withdrawn"] as const;
    type Seen = { event: string; payload: Record<string, unknown> };
    const ownerSeen: Seen[] = [];
    const teammateSeen: Seen[] = [];
    const track = (sock: Socket, sink: Seen[]) => {
      for (const ev of ITEM_EVENTS) sock.on(ev, (payload: Record<string, unknown>) => sink.push({ event: ev, payload }));
    };
    track(owner, ownerSeen);
    track(teammate, teammateSeen);

    // The mock validation provider rejects "happiness" (a feeling, not a
    // drawable object). Waiters are registered BEFORE the submit — the
    // owner-only event can land on the socket before the ack resolves.
    const rejectedPromise = waitFor<{ reason?: string; exampleFix?: string }>(owner, "item:rejected");
    const withdrawnPromise = waitFor<{ itemId?: string; teamId?: string }>(teammate, "item:withdrawn");
    const submit = await emitAck<{ ok: boolean; reason?: string; exampleFix?: string }>(
      owner,
      "player:submitPrompt",
      { text: "happiness" },
    );
    expect(submit.ok).toBe(false);

    // Owner socket: the private detail — item:rejected with reason + fix.
    const rejected = await rejectedPromise;
    expect(rejected.reason).toContain("feeling");
    expect(typeof rejected.exampleFix).toBe("string");

    // Teammate socket: ONLY the placeholder-cleanup broadcast.
    const withdrawn = await withdrawnPromise;
    expect(withdrawn.itemId).toBeTruthy();
    expect(withdrawn.teamId).toBe(ownerAck.identity.teamId);

    // Small grace period: if a leaked item:rejected were ever going to reach
    // the teammate, it would already be in the buffer (socket.io preserves
    // per-socket ordering and the owner event is emitted FIRST server-side).
    await new Promise((r) => setTimeout(r, 150));
    expect(teammateSeen.map((e) => e.event)).not.toContain("item:rejected");
    expect(teammateSeen.map((e) => e.event)).toEqual(expect.arrayContaining(["item:pending", "item:withdrawn"]));
    // The broadcast carries no reason/exampleFix — nothing leaks.
    const teammateWithdrawn = teammateSeen.find((e) => e.event === "item:withdrawn")!;
    expect(teammateWithdrawn.payload).not.toHaveProperty("reason");
    expect(teammateWithdrawn.payload).not.toHaveProperty("exampleFix");

    // The owner's socket DID get the rejected detail (reason + exampleFix).
    expect(ownerSeen.map((e) => e.event)).toContain("item:rejected");

    owner.close();
    teammate.close();
  });
});

// ---------------------------------------------------------------------------
// Greeting handlers (gm:updateGreeting / gm:regenGreeting) — Step 6 server.
// ---------------------------------------------------------------------------

import { generateGreetingsForGame } from "../flows/greetings";
import type { GreetingRow } from "../repo/repository";

describe("greeting handlers (gm:updateGreeting / gm:regenGreeting)", () => {
  it("sync:full carries teams[].greeting after generation", async () => {
    await hub.applyEvent(gameId, { type: "gm:setTheme", theme: "Cats", now: Date.now() });
    await generateGreetingsForGame(hub, repo, ai, gameId);

    const gm = connect({ role: "gm", joinToken: gameCode });
    const syncPromise = waitFor<Record<string, unknown>>(gm, "sync:full");
    await emitAck(gm, "join", { role: "gm", joinToken: gameCode });
    const sync = await syncPromise;

    const teams = sync.teams as Array<{ greeting?: { text?: string; status?: string } }>;
    expect(teams).toHaveLength(3);
    for (const t of teams) {
      expect(t.greeting?.text).toBeTruthy();
      expect(t.greeting?.status).toBe("proposed");
    }
    gm.close();
  });

  it("gm:updateGreeting persists status 'edited' and emits greeting:updated", async () => {
    await hub.applyEvent(gameId, { type: "gm:setTheme", theme: "Cats", now: Date.now() });
    const gm = connect({ role: "gm", joinToken: gameCode });
    await emitAck(gm, "join", { role: "gm", joinToken: gameCode });
    const teams = await repo.listTeams(gameId);

    const updated = waitFor<Record<string, unknown>>(gm, "greeting:updated");
    const ack = await emitAck<{ ok: boolean; status?: string }>(gm, "gm:updateGreeting", {
      teamId: teams[0]!.id,
      text: "  Happy 30th, Sam!  ",
    });
    expect(ack.ok).toBe(true);
    expect(ack.status).toBe("edited");

    const evt = await updated;
    expect(evt).toMatchObject({ teamId: teams[0]!.id, text: "Happy 30th, Sam!", status: "edited" });

    // Persisted (trim applied server-side).
    const rows = await repo.listGreetings(gameId, 1);
    const row = rows.find((g) => g.teamId === teams[0]!.id);
    expect(row?.text).toBe("Happy 30th, Sam!");
    expect(row?.status).toBe("edited");
    gm.close();
  });

  it("gm:regenGreeting returns new text + emits greeting:updated (status proposed)", async () => {
    await hub.applyEvent(gameId, { type: "gm:setTheme", theme: "Cats", now: Date.now() });
    await generateGreetingsForGame(hub, repo, ai, gameId);
    const teams = await repo.listTeams(gameId);

    const gm = connect({ role: "gm", joinToken: gameCode });
    await emitAck(gm, "join", { role: "gm", joinToken: gameCode });

    const updated = waitFor<Record<string, unknown>>(gm, "greeting:updated");
    const ack = await emitAck<{ ok: boolean; text?: string; status?: string }>(
      gm,
      "gm:regenGreeting",
      { teamId: teams[1]!.id },
    );
    expect(ack.ok).toBe(true);
    expect(ack.text).toBeTruthy();
    expect(ack.status).toBe("proposed");

    const evt = await updated;
    expect(evt).toMatchObject({ teamId: teams[1]!.id, text: ack.text, status: "proposed" });
    const rows = await repo.listGreetings(gameId, 1);
    expect(rows.find((g) => g.teamId === teams[1]!.id)?.text).toBe(ack.text);
    gm.close();
  });

  it("player socket cannot emit gm:updateGreeting → ack forbidden", async () => {
    await hub.applyEvent(gameId, { type: "gm:setTheme", theme: "Cats", now: Date.now() });
    const player = connect();
    await emitAck(player, "join", { role: "player", joinToken: joinTokenA, nickname: "Alex" });
    const teams = await repo.listTeams(gameId);

    const ack = await emitAck<{ ok: boolean; error?: string }>(player, "gm:updateGreeting", {
      teamId: teams[0]!.id,
      text: "nope",
    });
    expect(ack.ok).toBe(false);
    expect(ack.error).toBe("GM only");
    player.close();
  });

  it("GM of game A updating a team of game B → ack ok:false wrong_game", async () => {
    await hub.applyEvent(gameId, { type: "gm:setTheme", theme: "Cats", now: Date.now() });
    // Second game with its own teams + theme.
    const other = await hub.createGame(DEFAULT_CARD_CONFIG, { teamCount: 1 });
    await hub.applyEvent(other.game.id, { type: "gm:setTheme", theme: "Dogs", now: Date.now() });

    const gm = connect({ role: "gm", joinToken: gameCode });
    await emitAck(gm, "join", { role: "gm", joinToken: gameCode });

    const ack = await emitAck<{ ok: boolean; reason?: string }>(gm, "gm:updateGreeting", {
      teamId: other.teams[0]!.id,
      text: "cross game",
    });
    expect(ack.ok).toBe(false);
    expect(ack.reason).toBe("wrong_game");

    const ackRegen = await emitAck<{ ok: boolean; reason?: string }>(gm, "gm:regenGreeting", {
      teamId: other.teams[0]!.id,
    });
    expect(ackRegen.ok).toBe(false);
    expect(ackRegen.reason).toBe("wrong_game");
    gm.close();
  });
});

// ---------------------------------------------------------------------------
// Reconnect / refresh state preservation — regression tests for the bug where
// a page refresh (disconnect → reconnect → join → sync:full) cleared cards on
// GM and player UIs. Round 1 covers a mid-build refresh; round 2 covers a
// refresh after gm:newRound. Both assert the SERVER payload (buildSyncFull)
// AND the client reducer (normalizeSyncFull) keep items + layout.
// ---------------------------------------------------------------------------

describe("reconnect state preservation (refresh regression)", () => {
  /** Drive the game to BUILD with 2 ready items via the exact UI flow. */
  async function buildToReady(player: Socket, player2: Socket) {
    const gm = connect({ role: "gm" });
    await emitAck(gm, "join", { role: "gm", joinToken: gameCode });

    // approveGreetings moves GREETINGS → BUILD
    const approve = await emitAck<{ ok: boolean; phase?: string }>(gm, "gm:approveGreetings", {});
    if (!approve.ok) throw new Error(`approveGreetings failed: ${JSON.stringify(approve)}`);

    // listen for ready + layout on the GM socket (GM joins every team room)
    const readyA = waitFor<{ itemId: string }>(gm, "item:ready", 10_000);
    const readyB = waitFor<{ itemId: string }>(gm, "item:ready", 10_000);
    const layoutPromise = waitFor<{ version: number; placements: unknown[] }>(gm, "layout:updated", 10_000);

    const ackA = await emitAck<{ ok: boolean; itemId?: string }>(player, "player:submitPrompt", {
      text: "red balloon",
    });
    if (!ackA.ok) throw new Error(`submit A failed: ${JSON.stringify(ackA)}`);
    const ackB = await emitAck<{ ok: boolean; itemId?: string }>(player2, "player:submitPrompt", {
      text: "blue cake",
    });
    if (!ackB.ok) throw new Error(`submit B failed: ${JSON.stringify(ackB)}`);

    const [rA, rB, layout] = await Promise.all([readyA, readyB, layoutPromise]);
    writtenFiles.push(
      path.join(DEFAULT_ITEMS_DIR, `${rA.itemId}.png`),
      path.join(DEFAULT_ITEMS_DIR, `${rB.itemId}.png`),
    );
    gm.close();
    return { itemIds: [rA.itemId, rB.itemId], layoutVersion: layout.version, placementCount: layout.placements.length };
  }

  it("(r1) player disconnect → reconnect → sync:full keeps items + layout (server + client normalize)", async () => {
    // Theme moves LOBBY → GREETINGS so players may join before approval.
    await hub.applyEvent(gameId, { type: "gm:setTheme", theme: "Balloon party", now: Date.now() });

    // 1. Player joins (the join-link flow: joinToken + nickname).
    const p1 = connect();
    const p1Ack = await emitAck<{ ok: boolean; identity: { playerId: string; sessionToken: string; teamId: string } }>(
      p1,
      "join",
      { role: "player", joinToken: joinTokenA, nickname: "Maya" },
    );
    expect(p1Ack.ok).toBe(true);
    expect(p1Ack.identity.teamId).toBe(teamAId);

    // 2. GM joins, approve greetings, submit 2 prompts (2 players — 5s
    // per-player cooldown), wait READY + layout.
    const p2helper = connect();
    const p2helperAck = await emitAck<{ ok: boolean }>(p2helper, "join", {
      role: "player",
      joinToken: joinTokenA,
      nickname: "Sam",
    });
    expect(p2helperAck.ok).toBe(true);
    const built = await buildToReady(p1, p2helper);
    expect(built.itemIds).toHaveLength(2);
    expect(built.placementCount).toBeGreaterThan(0);

    // 3. REFRESH: disconnect the player socket, reconnect a FRESH socket.
    const disconnect = new Promise<void>((resolve) => p1.on("disconnect", () => resolve()));
    p1.close();
    await disconnect;

    const p2 = connect({ sessionToken: p1Ack.identity.sessionToken });
    const syncPromise = waitFor<SyncFullEvent>(p2, "sync:full");
    const rejoin = await emitAck<{ ok: boolean; identity: { playerId: string } }>(p2, "join", {
      role: "player",
      sessionToken: p1Ack.identity.sessionToken,
    });
    expect(rejoin.ok).toBe(true);
    expect(rejoin.identity.playerId).toBe(p1Ack.identity.playerId);

    // 4. RAW server payload inspection — buildSyncFull evidence.
    const raw = await syncPromise;
    const teamA = (raw.teams as unknown as Array<Record<string, unknown>>).find((t) => t.id === teamAId)!;
    expect(teamA.items).toHaveLength(2); // ← SERVER evidence
    expect(teamA.layout).not.toBeNull();

    // 5. CLIENT reducer evidence — normalizeSyncFull with myPlayerId.
    const snapshot = normalizeSyncFull(raw, {}, p1Ack.identity.playerId);
    const clientTeam = snapshot.teams.find((t) => t.id === teamAId)!;
    expect(clientTeam.items).toHaveLength(2); // ← CLIENT evidence
    expect(clientTeam.items.every((i) => i.status === "ready")).toBe(true);
    expect(clientTeam.layout).not.toBeNull();
    expect(clientTeam.layout!.placements.length).toBe(built.placementCount);

    // 6. Ledger rebuild: the OWNER's rows must re-enter myItems (Sam's must
    // not — ownership via row.playerId).
    expect(Object.keys(snapshot.myItems).sort()).toEqual([built.itemIds[0]].sort());

    p2helper.close();
    p2.close();
  }, 25_000);

  it("(r2) refresh after gm:newRound → sync:full keeps round-2 items + layout", async () => {
    await hub.applyEvent(gameId, { type: "gm:setTheme", theme: "Balloon party", now: Date.now() });

    const p1 = connect();
    const p1Ack = await emitAck<{ ok: boolean; identity: { playerId: string; sessionToken: string } }>(
      p1,
      "join",
      { role: "player", joinToken: joinTokenA, nickname: "Maya" },
    );
    expect(p1Ack.ok).toBe(true);
    const p2helper = connect();
    await emitAck(p2helper, "join", { role: "player", joinToken: joinTokenA, nickname: "Sam" });
    await buildToReady(p1, p2helper);

    // Drive to RESULTS then advance to round 2 (hub-level events, like the
    // GM console emits them).
    for (const event of [
      { type: "gm:stopBuild", now: Date.now() },
      { type: "gm:stopScoring", now: Date.now() },
      { type: "gm:pickWinner", teamId: teamAId, now: Date.now() },
      { type: "gm:newRound", now: Date.now() },
    ] as const) {
      const r = await hub.applyEvent(gameId, event);
      if (!r.ok) throw new Error(`${event.type} failed: ${r.reason}`);
    }
    hub.shutdown(); // clear armed timers (untimed config anyway)
    await hub.applyEvent(gameId, { type: "gm:setTheme", theme: "Round two", now: Date.now() });
    const approve = await hub.applyEvent(gameId, { type: "gm:approveGreetings", now: Date.now() });
    if (!approve.ok) throw new Error(`approve failed: ${approve.reason}`);
    expect(approve.state.round).toBe(2);

    // Round-2 submission + ready (from Maya this time; the per-player submit
    // cooldown spans rounds — retry after remainingMs when still cooling).
    const readyPromise = waitFor<{ itemId: string }>(p1, "item:ready", 10_000);
    let submit: { ok: boolean; itemId?: string; remainingMs?: number; reason?: string } | null = null;
    for (let attempt = 0; attempt < 5; attempt++) {
      submit = await emitAck<{ ok: boolean; itemId?: string; remainingMs?: number; reason?: string }>(
        p1,
        "player:submitPrompt",
        { text: "green frog" },
      );
      if (submit.ok) break;
      if (submit.reason !== "cooldown") break;
      const remaining = submit.remainingMs ?? 5_000;
      await new Promise((r) => setTimeout(r, remaining + 250));
    }
    if (!submit!.ok) throw new Error(`round-2 submit failed: ${JSON.stringify(submit!)}`);
    const ready = await readyPromise;
    writtenFiles.push(path.join(DEFAULT_ITEMS_DIR, `${ready.itemId}.png`));
    // Wait for the round-2 layout to commit (1.5s trailing-edge debounce) —
    // refreshing before it fires would legitimately see layout: null.
    await waitFor<{ version: number }>(p1, "layout:updated", 10_000);

    // Refresh: disconnect → reconnect → sync:full.
    const disconnect = new Promise<void>((resolve) => p1.on("disconnect", () => resolve()));
    p1.close();
    p2helper.close();
    await disconnect;

    const p2 = connect({ sessionToken: p1Ack.identity.sessionToken });
    const syncPromise = waitFor<SyncFullEvent>(p2, "sync:full");
    await emitAck(p2, "join", { role: "player", sessionToken: p1Ack.identity.sessionToken });
    const raw = await syncPromise;
    expect(raw.round).toBe(2);
    const teamA = (raw.teams as unknown as Array<Record<string, unknown>>).find((t) => t.id === teamAId)!;
    expect((teamA.items as unknown[]).length).toBe(1);
    expect(teamA.layout).not.toBeNull();

    const snapshot = normalizeSyncFull(raw, {}, p1Ack.identity.playerId);
    const clientTeam = snapshot.teams.find((t) => t.id === teamAId)!;
    expect(clientTeam.items).toHaveLength(1);
    expect(clientTeam.items[0]!.status).toBe("ready");
    expect(clientTeam.layout).not.toBeNull();
    expect(Object.keys(snapshot.myItems)).toEqual([ready.itemId]);
    p2.close();
  }, 40_000);
});


// ---------------------------------------------------------------------------
// Scoring phase end-to-end (anonymous 1-10 ratings → judging → results).
// Exercises the WS surface: scoring:started (players + presenter get
// LABEL-ONLY card identities — Card A… — never teamName and never teamId),
// score:submit acks + guards, live
// anonymous scores:update, sync:full scoring/myScores shapes, then
// judging:winner → RESULTS.
// ---------------------------------------------------------------------------

describe("scoring phase end-to-end", () => {
  it("(s1) scoring:started anonymity, submit guards, live averages, judging → RESULTS", { timeout: 15_000 }, async () => {
    // Theme moves LOBBY → GREETINGS so players may join.
    await hub.applyEvent(gameId, { type: "gm:setTheme", theme: "Balloon party", now: Date.now() });

    // GM + one player per team (A and B) — the third team stays empty; its
    // card still appears in the scoring order and can be rated.
    const gm = connect({ role: "gm", gameCode });
    await emitAck(gm, "join", { role: "gm", joinToken: gameCode });
    const alex = connect();
    const alexAck = await emitAck<{ ok: boolean; identity: { playerId: string; teamId: string } }>(
      alex,
      "join",
      { role: "player", joinToken: joinTokenA, nickname: "Alex" },
    );
    const sam = connect();
    const samAck = await emitAck<{ ok: boolean; identity: { playerId: string; teamId: string } }>(
      sam,
      "join",
      { role: "player", joinToken: joinTokenB, nickname: "Sam" },
    );
    expect(alexAck.ok).toBe(true);
    expect(samAck.ok).toBe(true);
    expect(alexAck.identity.teamId).toBe(teamAId);
    expect(samAck.identity.teamId).toBe(teamBId);

    const approve = await emitAck<{ ok: boolean; phase?: string }>(gm, "gm:approveGreetings", {});
    expect(approve.ok).toBe(true);
    expect(approve.phase).toBe("BUILD");

    // Seed one sized READY item each for teams A and B (owner = the joined
    // player) so those teams take the accumulator's READY path at scoring
    // entry; team C stays itemless → its pass must fail-open to FALLBACK.
    const game = await repo.getGame(gameId);
    for (const ack of [alexAck, samAck]) {
      const item = await repo.createItem({
        teamId: ack.identity.teamId,
        playerId: ack.identity.playerId,
        round: game!.round,
        promptRaw: "seeded poster subject",
        subject: "seeded subject",
        status: "READY",
      });
      await repo.updateItem(item.id, { width: 512, height: 512, visualWeight: 1 });
    }

    // Seed the round-1 greeting rows for ALL three teams (production fires
    // generateGreetingsForGame from POST /api/games — these direct-hub tests
    // bypass that route, so seed the rows the scoring payloads must carry).
    const gameRow = await repo.getGame(gameId);
    for (const team of await repo.listTeams(gameId)) {
      await repo.createGreeting({
        teamId: team.id,
        round: gameRow!.round,
        text: `Greeting for ${team.label}`,
        status: "proposed",
      });
    }

    // Waiters registered BEFORE gm:stopBuild so nothing is missed.
    const alexStarted = waitFor<{ cards: Array<Record<string, unknown>>; yourTeamCardId?: string | null }>(alex, "scoring:started");
    const samStarted = waitFor<{ cards: Array<Record<string, unknown>>; yourTeamCardId?: string | null }>(sam, "scoring:started");
    const gmStarted = waitFor<{ cards: Array<{ cardId: string; label: string; teamId: string }> }>(gm, "scoring:started");
    // Player-side montage payloads: each seeded team's own montage:updated
    // (team-room broadcast) must arrive with the persisted poster URL + the
    // exact sent prompt (prompt transparency: promptText rides the payload).
    const alexMontage = waitFor<{ teamId: string; status: string; imageUrl?: string | null; promptText?: string | null }>(alex, "montage:updated");
    const samMontage = waitFor<{ teamId: string; status: string; imageUrl?: string | null; promptText?: string | null }>(sam, "montage:updated");

    // Event-order collectors on the gm socket (registered BEFORE gm:stopBuild):
    // montage:started (GM-only heads-up) must precede scoring:started, and —
    // because the mock provider short-circuits the montage LAYOUT pass — there
    // must be NO montage-sourced layout:updated re-emit — the accumulator's
    // montage:generating / montage:updated DO fire (the mock router runs the
    // poster pipeline end-to-end: deterministic + $0).
    const gmEventLog: Array<{
      event: string;
      source?: string;
      teamId?: string;
      status?: string;
      imageUrl?: string;
      promptText?: string | null;
    }> = [];
    const collect = (event: string): void => {
      gm.on(event, (payload: Record<string, unknown>) => {
        gmEventLog.push({
          event,
          source: typeof payload?.source === "string" ? payload.source : undefined,
          teamId: typeof payload?.teamId === "string" ? payload.teamId : undefined,
          status: typeof payload?.status === "string" ? payload.status : undefined,
          imageUrl: typeof payload?.imageUrl === "string" ? payload.imageUrl : undefined,
          promptText:
            typeof payload?.promptText === "string" || payload?.promptText === null
              ? (payload.promptText as string | null)
              : undefined,
        });
      });
    };
    collect("montage:started");
    collect("scoring:started");
    collect("layout:updated");
    collect("montage:generating");
    collect("montage:updated");
    // The accumulator settles asynchronously (fire-and-forget inside the hub's
    // preScoring hook): one montage:updated EMIT per team — 2 READY + 1
    // FALLBACK. (The GM socket joins every team room, so each team-room emit
    // is DELIVERED to the GM socket twice — dedupe by teamId when asserting.)
    const allMontageUpdated = new Promise<void>((resolve, reject) => {
      const t = setTimeout(
        () => reject(new Error("timeout: montage:updated did not cover all 3 teams")),
        10_000,
      );
      const check = (): void => {
        const teams = new Set(
          gmEventLog.filter((e) => e.event === "montage:updated").map((e) => e.teamId),
        );
        if (teams.size >= 3) {
          clearTimeout(t);
          resolve();
        }
      };
      gm.on("montage:updated", check);
    });

    const stop = await emitAck<{ ok: boolean; phase?: string }>(gm, "gm:stopBuild", {});
    expect(stop.ok).toBe(true);
    expect(stop.phase).toBe("SCORING");

    // Player copy: LABEL-ONLY card identities (Card A…) + which card is
    // their own team's — never a teamName and never a teamId (neither the
    // real names nor the card↔team mapping may reach players).
    const alexCopy = await alexStarted;
    const samCopy = await samStarted;
    expect(alexCopy.cards).toHaveLength(3);
    // Card IDENTITY is stable (team "A" is ALWAYS "Card A") and the RATING
    // SEQUENCE is the fixed ascending label order — assert the exact
    // sequence. The mapping itself is verified in hub.test.ts's
    // buildScoringOrder tests.
    expect(alexCopy.cards.map((c) => c.label)).toEqual([
      "Card A",
      "Card B",
      "Card C",
    ]);
    for (const c of alexCopy.cards) {
      expect(typeof c.cardId).toBe("string");
      expect(c).not.toHaveProperty("teamName");
      // The round-fallback greeting rides the scoring:started payload too
      // (round-1 greeting rows exist for EVERY team — the itemless one
      // included).
      expect(typeof c.greeting).toBe("string");
      expect((c.greeting as string).length).toBeGreaterThan(0);
      // The `empty` flag (scoring-card-extras) rides the payload too — the
      // client needs it to render its empty-card treatment for team C.
      expect(typeof c.empty).toBe("boolean");
      expect(c).not.toHaveProperty("teamId");
    }
    expect(typeof alexCopy.yourTeamCardId).toBe("string");
    expect(alexCopy.cards.some((c) => c.cardId === alexCopy.yourTeamCardId)).toBe(true);
    // Each team's "your card" pointer differs (3 distinct teams → distinct cards).
    expect(typeof samCopy.yourTeamCardId).toBe("string");
    expect(samCopy.yourTeamCardId).not.toBe(alexCopy.yourTeamCardId);

    // GM copy: the full card→team mapping (moderation / judge console).
    const gmCopy = await gmStarted;
    expect(gmCopy.cards).toHaveLength(3);
    for (const c of gmCopy.cards) expect(typeof c.teamId).toBe("string");
    expect(new Set(gmCopy.cards.map((c) => c.teamId))).toEqual(
      new Set((await repo.listTeams(gameId)).map((t) => t.id)),
    );

    // The 3 accumulator passes (2 seeded teams → READY, empty team C →
    // FALLBACK) settle after scoring:started — await them, then assert.
    await allMontageUpdated;

    // Player-side payloads: each seeded team got its own READY montage with
    // the persisted /static URL (the accumulator's team-room broadcast).
    const alexMontagePayload = await alexMontage;
    const samMontagePayload = await samMontage;
    expect(alexMontagePayload.teamId).toBe(teamAId);
    expect(samMontagePayload.teamId).toBe(teamBId);
    for (const p of [alexMontagePayload, samMontagePayload]) {
      expect(p.status).toBe("ready");
      expect(p.imageUrl).toMatch(/^\/static\/montages\//);
    }

    // Ordering: montage:started (GM heads-up) < scoring:started < the
    // accumulator's montage:generating < montage:updated — the hub emits the
    // heads-up, awaits the (non-blocking) preScoring hook, then announces
    // scoring; the accumulator fires after that within the same void async
    // block. AND: no montage-sourced layout:updated was emitted (mock
    // short-circuit for the layout pass — see collector comment above).
    const montageIdx = gmEventLog.findIndex((e) => e.event === "montage:started");
    const scoringIdx = gmEventLog.findIndex((e) => e.event === "scoring:started");
    const generatingIdx = gmEventLog.findIndex((e) => e.event === "montage:generating");
    const updatedIdx = gmEventLog.findIndex((e) => e.event === "montage:updated");
    expect(montageIdx).toBeGreaterThanOrEqual(0);
    expect(scoringIdx).toBeGreaterThan(montageIdx);
    expect(generatingIdx).toBeGreaterThan(scoringIdx);
    expect(updatedIdx).toBeGreaterThan(generatingIdx);
    expect(
      gmEventLog.filter((e) => e.event === "layout:updated" && e.source === "montage"),
    ).toHaveLength(0);

    // Counts + routing (deduped by teamId — see collector note): 2
    // montage:generating heads-ups for the two seeded teams; 3 montage:updated
    // EMITS — 2 READY (A, B) + 1 fail-open FALLBACK for the itemless team C.
    const generatingTeams = new Set(
      gmEventLog.filter((e) => e.event === "montage:generating").map((e) => e.teamId),
    );
    expect(generatingTeams).toEqual(new Set([teamAId, teamBId]));
    const updated = gmEventLog.filter((e) => e.event === "montage:updated");
    const statusByTeam = new Map<string, string>();
    for (const u of updated) {
      expect(u.teamId).toBeDefined();
      // Every delivery for the same team carries the SAME status (the GM
      // socket's duplicate deliveries come from one emit per team).
      expect(statusByTeam.get(u.teamId!) ?? u.status).toBe(u.status);
      statusByTeam.set(u.teamId!, u.status!);
    }
    expect(new Set(statusByTeam.keys())).toEqual(new Set([teamAId, teamBId, teamCId]));
    expect(statusByTeam.get(teamAId)).toBe("ready");
    expect(statusByTeam.get(teamBId)).toBe("ready");
    expect(statusByTeam.get(teamCId)).toBe("fallback");
    for (const u of updated.filter((e) => e.status === "ready")) {
      expect(u.imageUrl).toMatch(/^\/static\/montages\//);
    }

    // Prompt transparency: every READY montage:updated payload (GM copy AND
    // each player's own) carries a non-empty promptText string — the exact
    // sent image-model prompt. (Team C's FALLBACK payload intentionally has
    // promptText: null — no prompt was ever attempted for the itemless team.)
    for (const u of updated.filter((e) => e.status === "ready")) {
      expect(typeof u.promptText).toBe("string");
      expect(u.promptText!.length).toBeGreaterThan(0);
    }
    for (const p of [alexMontagePayload, samMontagePayload]) {
      expect(typeof p.promptText).toBe("string");
      expect(p.promptText!.length).toBeGreaterThan(0);
    }
    expect(
      updated.find((e) => e.status === "fallback" && e.teamId === teamCId)?.promptText ?? null,
    ).toBeNull();

    const ownCardA = gmCopy.cards.find((c) => c.teamId === teamAId)!.cardId;
    const cardB = gmCopy.cards.find((c) => c.teamId === teamBId)!.cardId;

    // score:submit (ok) → GM receives anonymous scores:update.
    const scoresPromise = waitFor<{ cards: Array<Record<string, unknown>> }>(gm, "scores:update");
    const submit = await emitAck<{ ok: boolean; cardId?: string; score?: number }>(
      alex,
      "score:submit",
      { cardId: cardB, score: 7 },
    );
    expect(submit.ok).toBe(true);
    const scores = await scoresPromise;
    expect(scores.cards).toHaveLength(1);
    expect(scores.cards[0]).toEqual({ cardId: cardB, avg: 7, count: 1 });
    expect(scores.cards[0]).not.toHaveProperty("teamId"); // NEVER leak the mapping

    // Self-vote refused (own_card).
    const selfAck = await emitAck<{ ok: boolean; error?: string; code?: string; reason?: string }>(
      alex,
      "score:submit",
      { cardId: ownCardA, score: 9 },
    );
    expect(selfAck.ok).toBe(false);
    expect(selfAck.reason ?? selfAck.code).toBe("own_card");

    // Re-submission refused (already_rated).
    const again = await emitAck<{ ok: boolean; error?: string; code?: string; reason?: string }>(
      alex,
      "score:submit",
      { cardId: cardB, score: 3 },
    );
    expect(again.ok).toBe(false);
    expect(again.reason ?? again.code).toBe("already_rated");

    // Player resync: sync:full carries the LABEL-ONLY scoring shape (Card
    // A… — never teamName, never teamId) + cardId-keyed myScores (teamId
    // mapping resolved SERVER-side).
    const resynced = new Promise<SyncFullEvent>((resolve) => alex.once("sync:full", resolve));
    await emitAck(alex, "sync:resync", {});
    const raw = await resynced;
    const scoring = raw.scoring as {
      round: number;
      cards: Array<{
        cardId: string;
        label: string;
        greeting: string;
        empty: boolean;
        montage: { status: string; imageUrl: string } | null;
      }>;
      yourTeamCardId?: string;
    };
    expect(scoring.round).toBe(1);
    expect(scoring.cards).toHaveLength(3);
    for (const c of scoring.cards) {
      expect(c).not.toHaveProperty("teamName");
      expect(c).not.toHaveProperty("teamId");
    }
    // Card extras (scoring-card-extras): every player card carries the
    // team's round-fallback greeting — keyed by the ANONYMOUS cardId, so the
    // itemless team C's card greets too — plus the READY-only montage view
    // ({status:'ready', imageUrl} and NOTHING else; null when no poster
    // landed). teamId still never rides along.
    expect(
      scoring.cards.every((c) => typeof c.greeting === "string" && c.greeting.length > 0),
    ).toBe(true);
    // The `empty` flag rides every card (scoring-card-extras parity with the
    // composed PNG's renderable-item filter): the itemless team C's card is
    // BLANK (0 renderable READY stickers — no poster can ever be READY for
    // it) while the two seeded teams are NOT blank. Every greeting is
    // non-empty too — this harness seeds greeting rows for ALL teams, so the
    // passthrough path (not the LAST-RESORT fallback) is what feeds them
    // here; the fallback itself is covered by the resolveCardGreeting unit
    // tests (scoring-card-extras.test.ts).
    const playerCardC0 = scoring.cards.find(
      (c) => c.cardId === gmCopy.cards.find((x) => x.teamId === teamCId)!.cardId,
    )!;
    expect(playerCardC0.empty).toBe(true);
    expect(
      scoring.cards
        .filter((c) => c.cardId !== playerCardC0.cardId)
        .every((c) => c.empty === false),
    ).toBe(true);
    for (const c of scoring.cards) {
      if (c.montage === null) continue;
      expect(Object.keys(c.montage).sort()).toEqual(["imageUrl", "status"]);
      expect(c.montage.status).toBe("ready");
      expect(c.montage.imageUrl).toMatch(/^\/static\/montages\//);
    }
    // Exactly the two seeded teams have READY posters; team C fail-opened to
    // FALLBACK → its montage view is null (looked up via the GM copy's
    // cardId→teamId map — the player copy itself never names the team).
    expect(
      scoring.cards
        .filter((c) => c.montage !== null)
        .map((c) => c.cardId)
        .sort(),
    ).toEqual([ownCardA, cardB].sort());
    const cardCId = gmCopy.cards.find((c) => c.teamId === teamCId)!.cardId;
    const playerCardC = scoring.cards.find((c) => c.cardId === cardCId)!;
    expect(playerCardC.greeting.length).toBeGreaterThan(0);
    expect(playerCardC.montage).toBeNull();
    expect(playerCardC).not.toHaveProperty("teamId");
    expect(scoring.yourTeamCardId).toBe(alexCopy.yourTeamCardId);
    expect(raw.myScores).toEqual([{ cardId: cardB, value: 7 }]);

    // GM resync: ratedX/ratedY progress + the team mapping.
    const gmResynced = new Promise<SyncFullEvent>((resolve) => gm.once("sync:full", resolve));
    await emitAck(gm, "sync:resync", {});
    const gmRaw = await gmResynced;
    const gmScoring = gmRaw.scoring as {
      round: number;
      cards: Array<{ cardId: string; teamId: string }>;
      ratedX: number;
      ratedY: number;
    };
    expect(gmScoring.ratedX).toBe(1);
    expect(gmScoring.ratedY).toBe(4); // 2 active players × (3 teams − 1)
    expect(new Set(gmScoring.cards.map((c) => c.teamId))).toEqual(
      new Set(gmCopy.cards.map((c) => c.teamId)),
    );

    // The client reducer accepts the new shapes (players see label-only
    // cards + their own card; teamId and teamName both stay server-side).
    const snap = normalizeSyncFull(raw, {}, alexAck.identity.playerId);
    expect(snap.scoring?.cards.every((c) => !("teamId" in c))).toBe(true);
    expect(snap.scoring?.cards.every((c) => !("teamName" in c))).toBe(true);
    expect(snap.scoring?.yourTeamCardId).toBe(alexCopy.yourTeamCardId);
    expect(snap.myScores[cardB]).toBe(7);

    // JUDGING: GM picks team A as winner (People's Choice resolves to the
    // only scored team, B). winnerAnnounced carries the public standings —
    // and BOTH banner posters (winner A + People's Choice B are READY
    // montages, so the player banners render the cards without a refresh).
    // Alex is ON the winning team; sam (team B, non-winning) asserts the
    // same payload from the other side of the game room.
    const winnerPromise = waitFor<{
      winnerTeamId?: string;
      label?: string | null;
      standings?: Array<{ teamId: string; label: string; cardId: string; avg: number; count: number }>;
      peoplesChoiceTeamId?: string;
      winnerPosterUrl?: string | null;
      peoplesChoicePosterUrl?: string | null;
    }>(alex, "winnerAnnounced");
    const samWinnerPromise = waitFor<{
      winnerTeamId?: string;
      winnerPosterUrl?: string | null;
      peoplesChoicePosterUrl?: string | null;
    }>(sam, "winnerAnnounced");
    const pick = await emitAck<{ ok: boolean; phase?: string; peoplesChoiceTeamId?: string | null }>(
      gm,
      "judging:winner",
      { teamId: teamAId },
    );
    expect(pick.ok).toBe(true);
    expect(pick.phase).toBe("RESULTS");
    expect(pick.peoplesChoiceTeamId).toBe(teamBId);

    const announced = await winnerPromise;
    expect(announced.winnerTeamId).toBe(teamAId);
    // EVERY team gets a row now: only B was scored; A and C are zero-vote
    // rows (0 avg · 0 votes) sunk below the scored team, tie broken by
    // label asc. cardIds stay the anonymous scoring-order mapping.
    expect(announced.standings).toEqual([
      { teamId: teamBId, label: "B", cardId: cardB, avg: 7, count: 1 },
      { teamId: teamAId, label: "A", cardId: ownCardA, avg: 0, count: 0 },
      { teamId: teamCId, label: "C", cardId: cardCId, avg: 0, count: 0 },
    ]);
    expect(announced.peoplesChoiceTeamId).toBe(teamBId);
    // Both banners' posters ride the broadcast: team A (winner) and team B
    // (People's Choice) both finished READY, so each URL is the persisted
    // /static poster path. The NON-WINNING player's copy carries them too.
    expect(announced.winnerPosterUrl).toMatch(/^\/static\/montages\//);
    expect(announced.peoplesChoicePosterUrl).toMatch(/^\/static\/montages\//);
    const samAnnounced = await samWinnerPromise;
    expect(samAnnounced.winnerTeamId).toBe(teamAId);
    expect(samAnnounced.winnerPosterUrl).toMatch(/^\/static\/montages\//);
    expect(samAnnounced.peoplesChoicePosterUrl).toMatch(/^\/static\/montages\//);

    // LEGACY deploy-rescue: a pre-merge deploy could persist a row stuck in
    // REVEAL (gm:pickWinner used to stop there). Force the row back into
    // REVEAL the way such a deploy would have, rehydrate the hub (its live
    // runtime cache still says RESULTS), then confirm the reveal:ack handler
    // advances the row to RESULTS.
    await repo.updateGame(gameId, { phase: "REVEAL" });
    await hub.hydrateGame(gameId);
    const reveal = await emitAck<{ ok: boolean; phase?: string }>(gm, "reveal:ack", {});
    expect(reveal.ok).toBe(true);
    expect(reveal.phase).toBe("RESULTS");

    alex.close();
    sam.close();
    gm.close();
  });
});

// ---------------------------------------------------------------------------
// Presenter scoring tallies — sync:full during SCORING carries the SAME
// anonymous tallies the GM gets (cardId-keyed, never a teamId), so the big
// screen's scoreboard survives a resync; a player's score:submit reaches
// the presenter as a live scores:update.
// ---------------------------------------------------------------------------

describe("presenter scoring tallies (sync:full + scores:update)", () => {
  it("(s2) presenter resync carries anonymous tallies; score:submit arrives as scores:update", { timeout: 15_000 }, async () => {
    // Theme moves LOBBY → GREETINGS so a player may join.
    await hub.applyEvent(gameId, { type: "gm:setTheme", theme: "Tally party", now: Date.now() });

    const gm = connect({ role: "gm" });
    await emitAck(gm, "join", { role: "gm", joinToken: gameCode });
    const presenter = connect();
    const presAck = await emitAck<{ ok: boolean }>(presenter, "join", {
      role: "presenter",
      joinToken: gameCode,
    });
    expect(presAck.ok).toBe(true);
    const alex = connect();
    const alexAck = await emitAck<{ ok: boolean; identity: { playerId: string; teamId: string } }>(
      alex,
      "join",
      { role: "player", joinToken: joinTokenA, nickname: "Alex" },
    );
    expect(alexAck.ok).toBe(true);

    // Seed the round-1 greeting rows for all three teams (see (s1)) — the
    // presenter scoring snapshot must carry them keyed by the anonymous
    // cardId.
    const s2Game = await repo.getGame(gameId);
    for (const team of await repo.listTeams(gameId)) {
      await repo.createGreeting({
        teamId: team.id,
        round: s2Game!.round,
        text: `Greeting for ${team.label}`,
        status: "proposed",
      });
    }

    const approve = await emitAck<{ ok: boolean }>(gm, "gm:approveGreetings", {});
    expect(approve.ok).toBe(true);
    const stop = await emitAck<{ ok: boolean; phase?: string }>(gm, "gm:stopBuild", {});
    expect(stop.ok).toBe(true);
    expect(stop.phase).toBe("SCORING");

    // Presenter resync during SCORING → sync:full carries the LABEL-ONLY
    // scoring cards (Card A… — teamName is GM-only and never reaches the
    // presenter) + the (currently empty) tallies — cardId-keyed, and still
    // no teamId anywhere (the mapping itself stays stripped).
    const resynced = new Promise<SyncFullEvent>((resolve) => presenter.once("sync:full", resolve));
    await emitAck(presenter, "sync:resync", {});
    const raw = await resynced;
    const scoring = raw.scoring as {
      cards: Array<{
        cardId: string;
        label: string;
        greeting: string;
        montage: { status: string; imageUrl: string } | null;
      }>;
    };
    expect(Array.isArray(scoring.cards)).toBe(true);
    expect(scoring.cards).toHaveLength(3);
    for (const c of scoring.cards) {
      expect(c).not.toHaveProperty("teamName");
      // Card extras reach the presenter copy too: the round-fallback greeting
      // (round-1 rows exist for every team) keyed by the anonymous cardId,
      // and the READY-only montage view — never the teamId mapping.
      expect(typeof c.greeting).toBe("string");
      expect(c.greeting.length).toBeGreaterThan(0);
      if (c.montage !== null) {
        expect(Object.keys(c.montage).sort()).toEqual(["imageUrl", "status"]);
        expect(c.montage.status).toBe("ready");
        expect(c.montage.imageUrl).toMatch(/^\/static\/montages\//);
      }
      expect(c).not.toHaveProperty("teamId");
    }
    expect(Array.isArray(raw.scores)).toBe(true);
    const tallies = raw.scores as Array<Record<string, unknown>>;
    for (const t of tallies) {
      expect(t).not.toHaveProperty("teamId");
    }
    // The client reducer accepts the presenter shape (label-only cards +
    // tallies) and keeps the labels while dropping teamId — and teamName is
    // GM-only, so it never appears on the presenter copy either.
    const snap = normalizeSyncFull(raw, {}, null);
    expect(snap.scoring?.cards.every((c) => !("teamId" in c))).toBe(true);
    expect(snap.scoring?.cards.every((c) => !("teamName" in c))).toBe(true);

    // A player submits a score → the presenter receives the live anonymous
    // scores:update (cardId-keyed, no teamId). Rate a card that is NOT the
    // player's own team's card (which card that is derives from the
    // payload's yourTeamCardId, not from a positional assumption). Alex's
    // own cardId comes from alex's own sync:full (yourTeamCardId).
    const alexResynced = new Promise<SyncFullEvent>((resolve) => alex.once("sync:full", resolve));
    await emitAck(alex, "sync:resync", {});
    const alexRaw = await alexResynced;
    const alexScoring = alexRaw.scoring as { yourTeamCardId?: string };
    const ownCardId = alexScoring?.yourTeamCardId;
    const rateable = scoring.cards.find(
      (c: Record<string, unknown>) => c.cardId !== ownCardId,
    ) as { cardId: string };
    expect(rateable).toBeDefined();
    expect(rateable.cardId).not.toBe(ownCardId);
    const updatePromise = waitFor<{ cards: Array<Record<string, unknown>> }>(presenter, "scores:update");
    const submit = await emitAck<{ ok: boolean }>(alex, "score:submit", { cardId: rateable.cardId, score: 8 });
    if (!submit.ok) console.log('DEBUG submit:', JSON.stringify(submit));
    expect(submit.ok).toBe(true);
    const update = await updatePromise;
    expect(update.cards).toEqual([{ cardId: rateable.cardId, avg: 8, count: 1 }]);
    expect(update.cards[0]).not.toHaveProperty("teamId");

    // Resync again → the tally survives the resync (the wipe-under-test).
    const resynced2 = new Promise<SyncFullEvent>((resolve) => presenter.once("sync:full", resolve));
    await emitAck(presenter, "sync:resync", {});
    const raw2 = await resynced2;
    expect(raw2.scores).toEqual([{ cardId: rateable.cardId, avg: 8, count: 1 }]);
    for (const t of raw2.scores as Array<Record<string, unknown>>) {
      expect(t).not.toHaveProperty("teamId");
    }
    const snap2 = normalizeSyncFull(raw2, {}, null);
    expect(snap2.scores[rateable.cardId]).toEqual({ avg: 8, count: 1 });

    presenter.close();
    alex.close();
    gm.close();
  });

  it("(s3) presenter judging: cards carry teamId (tally lookup) + Pick winner works", { timeout: 20_000 }, async () => {
    // Theme moves LOBBY → GREETINGS so a player may join.
    await hub.applyEvent(gameId, { type: "gm:setTheme", theme: "Judge party", now: Date.now() });

    const gm = connect({ role: "gm" });
    await emitAck(gm, "join", { role: "gm", joinToken: gameCode });
    const presenter = connect();
    const presAck = await emitAck<{ ok: boolean }>(presenter, "join", {
      role: "presenter",
      joinToken: gameCode,
    });
    expect(presAck.ok).toBe(true);
    const alex = connect();
    const alexAck = await emitAck<{ ok: boolean; identity: { playerId: string; teamId: string } }>(
      alex,
      "join",
      { role: "player", joinToken: joinTokenA, nickname: "Alex" },
    );
    expect(alexAck.ok).toBe(true);
    const teamAId = alexAck.identity.teamId;

    const approve = await emitAck<{ ok: boolean }>(gm, "gm:approveGreetings", {});
    expect(approve.ok).toBe(true);
    const stop = await emitAck<{ ok: boolean; phase?: string }>(gm, "gm:stopBuild", {});
    expect(stop.ok).toBe(true);

    // Presenter resync during SCORING: cards are label-only identities —
    // no teamName (GM-only) and still no teamId (the mapping itself stays
    // stripped).
    const resynced = new Promise<SyncFullEvent>((resolve) => presenter.once("sync:full", resolve));
    await emitAck(presenter, "sync:resync", {});
    const raw = await resynced;
    const scoring = raw.scoring as { cards: Array<Record<string, unknown>> };
    for (const c of scoring.cards) {
      expect(c).not.toHaveProperty("teamId");
    }

    // Advance to JUDGING (scores lock; the mapping goes public on the big
    // screen) → presenter resync: cards NOW carry teamId.
    const stopScoring = await emitAck<{ ok: boolean; phase?: string }>(gm, "gm:stopScoring", {});
    expect(stopScoring.ok).toBe(true);
    expect(stopScoring.phase).toBe("JUDGING");
    const resynced2 = new Promise<SyncFullEvent>((resolve) => presenter.once("sync:full", resolve));
    await emitAck(presenter, "sync:resync", {});
    const raw2 = await resynced2;
    const scoring2 = raw2.scoring as { cards: Array<{ cardId: string; teamId?: string }> };
    expect(scoring2.cards).toHaveLength(3);
    for (const c of scoring2.cards) {
      expect(typeof c.teamId).toBe("string");
    }
    // The client reducer accepts the judging shape (cards with teamId).
    const snap = normalizeSyncFull(raw2, {}, null);
    expect(snap.scoring?.cards.every((c) => typeof c.teamId === "string")).toBe(true);

    // Presenter picks the winner for team A → judging:winner accepted from
    // the presenter role, phase advances to RESULTS (pickWinner no longer
    // stops at REVEAL), winnerAnnounced carries the winner team id. (The
    // waitFor registers BEFORE the pick — the broadcast fires inside
    // applyEvent, before the ack resolves.)
    const announcedPromise = waitFor<{ winnerTeamId: string }>(presenter, "winnerAnnounced");
    const winnerAck = await emitAck<{ ok: boolean; phase?: string }>(presenter, "judging:winner", {
      teamId: teamAId,
    });
    expect(winnerAck.ok).toBe(true);
    expect(winnerAck.phase).toBe("RESULTS");
    const announced = await announcedPromise;
    expect(announced.winnerTeamId).toBe(teamAId);

    // Players are still forbidden from picking the winner.
    const playerPick = await emitAck<{ ok: boolean }>(alex, "judging:winner", { teamId: teamAId });
    expect(playerPick.ok).toBe(false);

    presenter.close();
    gm.close();
    alex.close();
  });
});

// ---------------------------------------------------------------------------
// gm:extendTimer — GM pushes the running BUILD/SCORING deadline out by 1 minute.
// The ack carries { phase, phaseEndsAt } and the updated deadline reaches
// every client via the same-phase phaseChanged re-emit. Players are refused
// (GM only) — the state machine is the single gatekeeper.
// ---------------------------------------------------------------------------

describe("gm:extendTimer (+1 min on the running BUILD/SCORING timer)", () => {
  /** Drive the game LOBBY→BUILD via hub events (approveGreetings arms the
   *  real BUILD timer from DEFAULT_CARD_CONFIG — afterEach's srv.close()
   *  shuts the hub down). */
  async function createGameInBuild(): Promise<{ id: string; code: string; joinToken: string }> {
    const setup = await hub.createGame(DEFAULT_CARD_CONFIG, { teamCount: 2 });
    const now = Date.now();
    for (const event of [
      { type: "gm:setTheme", theme: "Extend timer", now },
      { type: "gm:approveGreetings", now },
    ] as const) {
      const r = await hub.applyEvent(setup.game.id, event);
      if (!r.ok) throw new Error(`${event.type} failed: ${r.reason}`);
    }
    return { id: setup.game.id, code: setup.game.code, joinToken: setup.teams[0]!.joinToken };
  }

  it("GM: acks ok with the extended phaseEndsAt; a player receives the phaseChanged re-emit", { timeout: 10_000 }, async () => {
    const { id, code, joinToken } = await createGameInBuild();
    const before = (await hub.runtimeState(id)).phaseEndsAt ?? 0;

    // A player socket listens for the same-phase phaseChanged re-emit (join
    // FIRST so the socket is in the game room before the GM extends).
    const player = connect({ joinToken, role: "player" });
    const joined = await emitAck<{ ok: boolean; identity: { playerId: string; teamId: string } }>(
      player,
      "join",
      { role: "player", joinToken, nickname: "Spectator" },
    );
    expect(joined.ok).toBe(true);
    const phaseChangedPromise = waitFor<{ phase: string; phaseEndsAt?: number }>(
      player,
      "phaseChanged",
    );

    const gm = connect({ role: "gm", gameCode: code });
    await emitAck(gm, "join", { role: "gm", joinToken: code });

    const extend = await emitAck<{ ok: boolean; phase?: string; phaseEndsAt?: number }>(
      gm,
      "gm:extendTimer",
      {},
    );
    expect(extend.ok).toBe(true);
    expect(extend.phase).toBe("BUILD");
    expect(typeof extend.phaseEndsAt).toBe("number");
    // The deadline moves out by exactly 1 minute from the persisted deadline.
    expect(extend.phaseEndsAt!).toBe(before + 60_000);

    // The player's phaseChanged re-emit carries the SAME new deadline.
    const changed = await phaseChangedPromise;
    expect(changed.phase).toBe("BUILD");
    expect(changed.phaseEndsAt).toBe(extend.phaseEndsAt);

    player.close();
    gm.close();
  });

  it("player: acks ok:false (extend is GM-only)", { timeout: 10_000 }, async () => {
    const { code, joinToken } = await createGameInBuild();
    const player = connect({ joinToken, role: "player" });
    const joined = await emitAck<{ ok: boolean }>(player, "join", {
      role: "player",
      joinToken,
      nickname: "Sneaky",
    });
    expect(joined.ok).toBe(true);

    const extend = await emitAck<{ ok: boolean; error?: string; reason?: string }>(
      player,
      "gm:extendTimer",
      {},
    );
    expect(extend.ok).toBe(false);

    player.close();
  });
});
// ---------------------------------------------------------------------------
// Late joins — the phase gate lets brand-new players in through BUILD, and a
// BUILD joiner keeps full participation (prompts, scoring) once the round
// moves on. Kicked players, however, stay out (removedAt + joinToken rules).
// ---------------------------------------------------------------------------

describe("late joins through BUILD", () => {
  it("(lj1) fresh join during BUILD → sync:full carries the team's greeting + existing items; joiner submits mid-BUILD", { timeout: 15_000 }, async () => {
    // Theme moves LOBBY → GREETINGS so the first player may join.
    await hub.applyEvent(gameId, { type: "gm:setTheme", theme: "Late party", now: Date.now() });

    // Seed the round-1 greeting for team A BEFORE anyone joins — the BUILD
    // joiner's snapshot must carry it like any other teammate's would.
    await repo.createGreeting({ teamId: teamAId, round: 1, text: "Welcome to team A", status: "proposed" });

    const gm = connect({ role: "gm" });
    await emitAck(gm, "join", { role: "gm", joinToken: gameCode });

    const early = connect();
    const earlyAck = await emitAck<{ ok: boolean; identity: { teamId: string } }>(early, "join", {
      role: "player",
      joinToken: joinTokenA,
      nickname: "Early",
    });
    expect(earlyAck.ok).toBe(true);

    // GREETINGS → BUILD: from here on, fresh joins are only possible because
    // the join gate now stays open through BUILD.
    const approve = await hub.applyEvent(gameId, { type: "gm:approveGreetings", now: Date.now() });
    if (!approve.ok) throw new Error(`approveGreetings failed: ${approve.reason}`);
    expect(approve.state.phase).toBe("BUILD");

    // The early player submits so the joiner's snapshot has an existing item.
    const earlySubmit = await emitAck<{ ok: boolean; itemId?: string }>(early, "player:submitPrompt", {
      text: "blue kite",
    });
    expect(earlySubmit.ok).toBe(true);

    // The BUILD joiner: a brand-new player, mid-round.
    const joiner = connect();
    const joinerSyncPromise = waitFor<SyncFullEvent>(joiner, "sync:full");
    const joinerAck = await emitAck<{ ok: boolean; identity: { playerId: string; teamId: string } }>(
      joiner,
      "join",
      { role: "player", joinToken: joinTokenA, nickname: "Latecomer" },
    );
    expect(joinerAck.ok).toBe(true);
    expect(joinerAck.identity.teamId).toBe(teamAId);

    const joinerSync = await joinerSyncPromise;
    const teamA = (joinerSync.teams as unknown as Array<Record<string, unknown>>).find(
      (t) => t.id === teamAId,
    ) as Record<string, unknown> | undefined;
    expect(teamA).toBeDefined();
    // The team's seeded greeting rides along on the joiner's snapshot.
    const greeting = teamA!.greeting as { text: string; status: string | null };
    expect(greeting.text).toBe("Welcome to team A");
    // ... and the teammate's existing item is visible too.
    expect((teamA!.items as unknown[]).length).toBeGreaterThan(0);

    // The joiner submits a prompt successfully mid-BUILD.
    const joinerSubmit = await emitAck<{ ok: boolean; itemId?: string }>(joiner, "player:submitPrompt", {
      text: "green frog",
    });
    expect(joinerSubmit.ok).toBe(true);
    expect(joinerSubmit.itemId).toBeTruthy();
    const joinerReady = waitForReady(gm, joinerSubmit.itemId!);

    try {
      // Drain the pipelines so the mock image handlers have written their
      // PNGs before cleanup (same discipline as test (j)). Item-filtered
      // waiters: two prompts are in flight, so a bare item:ready waiter could
      // catch the OTHER item's event.
      await waitForReady(gm, earlySubmit.itemId!);
      await joinerReady;
    } finally {
      await rm(path.join(DEFAULT_ITEMS_DIR, `${earlySubmit.itemId!}.png`), { force: true });
      await rm(path.join(DEFAULT_ITEMS_DIR, `${joinerSubmit.itemId!}.png`), { force: true });
    }

    joiner.close();
    early.close();
    gm.close();
  });

  it("(lj2) after gm:stopBuild the BUILD joiner can score:submit on a non-own card", { timeout: 15_000 }, async () => {
    await hub.applyEvent(gameId, { type: "gm:setTheme", theme: "Score party", now: Date.now() });

    const gm = connect({ role: "gm" });
    await emitAck(gm, "join", { role: "gm", joinToken: gameCode });

    // A first player joins during GREETINGS so approval can move to BUILD.
    const rita = connect();
    await emitAck(rita, "join", { role: "player", joinToken: joinTokenA, nickname: "Rita" });
    const approve = await hub.applyEvent(gameId, { type: "gm:approveGreetings", now: Date.now() });
    if (!approve.ok) throw new Error(`approveGreetings failed: ${approve.reason}`);

    // The joiner arrives fresh DURING BUILD.
    const lucy = connect();
    const lucyAck = await emitAck<{ ok: boolean; identity: { playerId: string; teamId: string } }>(
      lucy,
      "join",
      { role: "player", joinToken: joinTokenA, nickname: "Lucy" },
    );
    expect(lucyAck.ok).toBe(true);
    expect(lucyAck.identity.teamId).toBe(teamAId);

    // BUILD → SCORING.
    const stop = await emitAck<{ ok: boolean; phase?: string }>(gm, "gm:stopBuild", {});
    expect(stop.ok).toBe(true);
    expect(stop.phase).toBe("SCORING");

    // The joiner resyncs: the scoring snapshot carries her own team's cardId,
    // so she can rate a card that is NOT her own (like test (s2)).
    const resynced = new Promise<SyncFullEvent>((resolve) => lucy.once("sync:full", resolve));
    await emitAck(lucy, "sync:resync", {});
    const raw = await resynced;
    const scoring = raw.scoring as {
      cards: Array<{ cardId: string }>;
      yourTeamCardId?: string;
    };
    expect(typeof scoring.yourTeamCardId).toBe("string");
    const rateable = scoring.cards.find((c) => c.cardId !== scoring.yourTeamCardId);
    expect(rateable).toBeDefined();

    const submit = await emitAck<{ ok: boolean; reason?: string }>(lucy, "score:submit", {
      cardId: rateable!.cardId,
      score: 7,
    });
    expect(submit.ok).toBe(true);

    lucy.close();
    rita.close();
    gm.close();
  });

  it("(lj3) kicked player's sessionToken rejoin during BUILD fails", { timeout: 15_000 }, async () => {
    await hub.applyEvent(gameId, { type: "gm:setTheme", theme: "Kick party", now: Date.now() });

    const gm = connect({ role: "gm" });
    await emitAck(gm, "join", { role: "gm", joinToken: gameCode });

    const victim = connect();
    const victimAck = await emitAck<{ ok: boolean; identity: { playerId: string; sessionToken: string } }>(
      victim,
      "join",
      { role: "player", joinToken: joinTokenA, nickname: "Victim" },
    );
    expect(victimAck.ok).toBe(true);

    // GREETINGS → BUILD, then the kick (soft-kick: removedAt is set, the row
    // stays — see hub.kickPlayer).
    await hub.applyEvent(gameId, { type: "gm:approveGreetings", now: Date.now() });
    const disconnected = new Promise<void>((resolve) => victim.on("disconnect", () => resolve()));
    const kick = await emitAck<{ ok: boolean }>(gm, "gm:kick", {
      playerId: victimAck.identity.playerId,
    });
    expect(kick.ok).toBe(true);
    await disconnected;

    // The kicked player tries to rejoin with their saved sessionToken during
    // BUILD. The reconnect path requires removedAt === null (hub.ts), so the
    // session is dead — and with no joinToken the fresh-join fallback refuses
    // too. The join ack must fail.
    const rejoin = connect({ sessionToken: victimAck.identity.sessionToken });
    const rejoinAck = await emitAck<{ ok: boolean; error?: string }>(rejoin, "join", {
      role: "player",
    });
    expect(rejoinAck.ok).toBe(false);
    expect(rejoinAck.error).toBeTruthy();

    // Even WITH the link's joinToken, a token-only auto attempt (no nickname)
    // cannot resurrect the kicked session — a fresh join requires a nickname.
    const autoAttempt = await emitAck<{ ok: boolean; error?: string }>(rejoin, "join", {
      role: "player",
      joinToken: joinTokenA,
      sessionToken: victimAck.identity.sessionToken,
    });
    expect(autoAttempt.ok).toBe(false);
    expect(autoAttempt.error).toBeTruthy();

    rejoin.close();
    gm.close();
  });

  it("(lj4) LOBBY-joined player disconnects and reconnects with the same sessionToken during BUILD → ok", { timeout: 15_000 }, async () => {
    // The player joins while the game is still in LOBBY.
    const first = connect();
    const firstAck = await emitAck<{ ok: boolean; identity: { playerId: string; sessionToken: string } }>(
      first,
      "join",
      { role: "player", joinToken: joinTokenA, nickname: "Pat" },
    );
    expect(firstAck.ok).toBe(true);
    first.close();

    // While they are gone the game moves all the way into BUILD.
    await hub.applyEvent(gameId, { type: "gm:setTheme", theme: "Reunion party", now: Date.now() });
    const approve = await hub.applyEvent(gameId, { type: "gm:approveGreetings", now: Date.now() });
    if (!approve.ok) throw new Error(`approveGreetings failed: ${approve.reason}`);
    expect(approve.state.phase).toBe("BUILD");

    // Reconnect with the SAME sessionToken: rejoining (isNewPlayer: false) is
    // allowed in every phase — including BUILD.
    const second = connect({ sessionToken: firstAck.identity.sessionToken });
    const secondSync = waitFor<SyncFullEvent>(second, "sync:full");
    const ack2 = await emitAck<{ ok: boolean; identity?: { playerId: string; nickname: string } }>(
      second,
      "join",
      { role: "player" },
    );
    expect(ack2.ok).toBe(true);
    expect(ack2.identity!.playerId).toBe(firstAck.identity.playerId);
    expect(ack2.identity!.nickname).toBe("Pat");
    await secondSync;
    second.close();
  });
});
