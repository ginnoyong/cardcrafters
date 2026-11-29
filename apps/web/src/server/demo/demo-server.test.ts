/**
 * Demo socket integration tests — in-process `createServer` factory on an
 * ephemeral port (memory repo, mock AI), real Socket.IO server + the /demo
 * namespace, driven by socket.io-client. Exercises the full wiring:
 * registerDemoHandlers on the live server (boot pattern from api.test.ts).
 */

import { type AddressInfo } from "node:net";
import { readdir, rm } from "node:fs/promises";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { io as client } from "socket.io-client";
import type { Socket as ClientSocket } from "socket.io-client";

import {
  MAX_DEMO_STICKERS_PER_CARD,
  demoPosterImageSchema,
  demoStickerSchema,
} from "@cardcrafters/shared";

import { createAiRouter, type AiRouter } from "../ai/router";
import { createServer, type CardCraftersServer } from "../../../server";
import { MemoryRepo } from "../repo/memory-repo";
import { DEFAULT_DEMO_STATIC_DIR, demoPlacementFor } from "./demo-image";
import type { DemoItem } from "./demo-hub";

let srv: CardCraftersServer;
let port: number;
const sockets: ClientSocket[] = [];

beforeEach(async () => {
  delete process.env.REDIS_URL;
  delete process.env.GM_PASSWORD;
  const repo = new MemoryRepo();
  const ai: AiRouter = await createAiRouter({
    repo,
    env: { AI_MODE: "mock", NODE_ENV: "test" } as unknown as NodeJS.ProcessEnv,
  });
  srv = await createServer({ repo, enableNext: false, ai });
  await new Promise<void>((resolve) => srv.httpServer.listen(0, "127.0.0.1", resolve));
  port = (srv.httpServer.address() as AddressInfo).port;
  // Sticker tests write real PNGs into the gitignored runtime dir
  // (apps/web/public/static/demo) — snapshot it so afterEach can delete
  // exactly what the test created.
  preExistingDemoFiles = new Set(await listDemoDir());
});

afterEach(async () => {
  for (const s of sockets.splice(0)) s.disconnect();
  await srv.close();
  for (const f of await listDemoDir()) {
    if (!preExistingDemoFiles.has(f)) await rm(path.join(demoDir, f), { force: true });
  }
});

/** The gitignored runtime dir demo sticker PNGs are written to. */
const demoDir = path.join(DEFAULT_DEMO_STATIC_DIR, "demo");
let preExistingDemoFiles = new Set<string>();

async function listDemoDir(): Promise<string[]> {
  try {
    return await readdir(demoDir);
  } catch {
    return []; // dir not created yet
  }
}

function host(): string {
  return `http://127.0.0.1:${port}`;
}

function connectDemo(cookie?: string): ClientSocket {
  const socket = client(`${host()}/demo`, {
    path: "/socket.io",
    transports: ["websocket"],
    ...(cookie ? { extraHeaders: { cookie } } : {}),
  });
  sockets.push(socket);
  return socket;
}

/** Main-namespace socket (real game), same join pattern as ws-integration.test.ts. */
function connectGame(): ClientSocket {
  const socket = client(host(), {
    path: "/socket.io",
    transports: ["websocket"],
  });
  sockets.push(socket);
  return socket;
}

/** Await the next event (with payload) on a socket. */
function nextEvent<T = Record<string, unknown>>(socket: ClientSocket, event: string): Promise<T> {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`timeout waiting for "${event}"`)), 5000);
    socket.once(event, (payload: T) => {
      clearTimeout(t);
      resolve(payload);
    });
  });
}

/** Emit a client→server event and await its ack. */
function emitAck<T = Record<string, unknown>>(
  socket: ClientSocket,
  event: string,
  payload: unknown,
): Promise<T> {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`timeout waiting for ack of "${event}"`)), 5000);
    socket.emit(event, payload, (res: T) => {
      clearTimeout(t);
      resolve(res);
    });
  });
}

describe("demo socket handlers (/demo namespace)", () => {
  it("with GM auth enabled, a cookie-less socket cannot claim the gm role or end the demo; a cookie-bearing socket can", async () => {
    process.env.GM_PASSWORD = "test-pw";
    try {
      // Obtain a valid GM cookie via the HTTP login route.
      const login = await fetch(`${host()}/api/gm/login`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ password: "test-pw" }),
      });
      expect(login.status).toBe(200);
      const cookie = login.headers.get("set-cookie")!.split(";")[0]!;

      const demoId = srv.demoHub.createDemo();

      // A cookie-less socket (e.g. a demo player) must NOT be able to claim gm.
      const impostor = connectDemo();
      const gmAck = await emitAck<{ ok: boolean; code?: string; error?: string }>(impostor, "demo:gm", { demoId });
      expect(gmAck.ok).toBe(false);
      expect(gmAck.code).toBe("forbidden");

      // …and therefore cannot end the demo either.
      const endAck = await emitAck<{ ok: boolean; code?: string }>(impostor, "demo:end", { demoId });
      expect(endAck.ok).toBe(false);
      expect(srv.demoHub.get(demoId)).toBeDefined(); // demo survived

      // Players can still join normally.
      const joinAck = await emitAck<{ ok: boolean; playerToken?: string }>(impostor, "demo:join", { demoId });
      expect(joinAck.ok).toBe(true);

      // A socket carrying the GM cookie IS the gm.
      const gm = connectDemo(cookie);
      const realAck = await emitAck<{ ok: boolean; playerCount: number }>(gm, "demo:gm", { demoId });
      expect(realAck.ok).toBe(true);
      const realEnd = await emitAck<{ ok: boolean }>(gm, "demo:end", { demoId });
      expect(realEnd.ok).toBe(true);
      expect(srv.demoHub.get(demoId)).toBeUndefined();
    } finally {
      delete process.env.GM_PASSWORD;
    }
  });

  it("gm subscribe acks ok with playerCount/capacity and receives demo:state", async () => {
    const demoId = srv.demoHub.createDemo();
    const gm = connectDemo();
    const statePromise = nextEvent<{ demoId: string; joined: number; capacity: number }>(gm, "demo:state");
    const ack = await emitAck<{ ok: boolean; playerCount: number; capacity: number; error?: string }>(
      gm,
      "demo:gm",
      { demoId },
    );
    expect(ack.ok).toBe(true);
    expect(ack.playerCount).toBe(0);
    expect(ack.capacity).toBe(5);
    const state = await statePromise;
    expect(state).toEqual({ demoId, joined: 0, capacity: 5 });
  });

  it("player join acks ok with a greeting; demo:state reaches the gm socket", async () => {
    const demoId = srv.demoHub.createDemo();
    const gm = connectDemo();
    await emitAck(gm, "demo:gm", { demoId });
    const statePromise = nextEvent<{ demoId: string; joined: number; capacity: number }>(gm, "demo:state");

    const player = connectDemo();
    const ack = await emitAck<{
      ok: boolean;
      playerToken?: string;
      playerNumber?: number;
      greeting?: string;
      capacity?: number;
      error?: string;
    }>(player, "demo:join", { demoId });
    expect(ack.ok).toBe(true);
    expect(ack.playerToken).toMatch(/^[0-9a-f]{32}$/);
    expect(ack.playerNumber).toBe(1);
    expect(typeof ack.greeting).toBe("string");
    expect(ack.greeting!.length).toBeGreaterThan(0);
    expect(ack.capacity).toBe(5);

    const state = await statePromise;
    expect(state.joined).toBe(1);
    expect(state.capacity).toBe(5);
  });

  it("unknown demo id → gm and join acks unknown_demo", async () => {
    const gm = connectDemo();
    const gmAck = await emitAck<{ ok: boolean; error?: string; code?: string }>(gm, "demo:gm", { demoId: "zzzzzz" });
    expect(gmAck.ok).toBe(false);
    expect(gmAck.code).toBe("unknown_demo");
    const joinAck = await emitAck<{ ok: boolean; error?: string; code?: string }>(gm, "demo:join", { demoId: "zzzzzz" });
    expect(joinAck.ok).toBe(false);
    expect(joinAck.code).toBe("unknown_demo");
  });

  it("6 joins → the 6th gets demo_full", async () => {
    const demoId = srv.demoHub.createDemo();
    const players = Array.from({ length: 6 }, () => connectDemo());
    const acks = await Promise.all(
      players.map((p) =>
        emitAck<{ ok: boolean; error?: string; code?: string; playerNumber?: number }>(p, "demo:join", { demoId }),
      ),
    );
    for (let i = 0; i < 5; i++) {
      expect(acks[i]!.ok).toBe(true);
      expect(acks[i]!.playerNumber).toBe(i + 1);
    }
    expect(acks[5]!.ok).toBe(false);
    expect(acks[5]!.code).toBe("demo_full");
  });

  it("demo:leave frees the slot and broadcasts the new state", async () => {
    const demoId = srv.demoHub.createDemo();
    const players = Array.from({ length: 5 }, () => connectDemo());
    const acks = await Promise.all(
      players.map((p) =>
        emitAck<{ ok: boolean; playerToken?: string }>(p, "demo:join", { demoId }),
      ),
    );
    expect(acks.every((a) => a.ok)).toBe(true);

    const gm = connectDemo();
    await emitAck(gm, "demo:gm", { demoId });
    const statePromise = nextEvent<{ joined: number }>(gm, "demo:state");

    const leaveAck = await emitAck<{ ok: boolean }>(players[0]!, "demo:leave", {
      demoId,
      playerToken: acks[0]!.playerToken,
    });
    expect(leaveAck).toEqual({ ok: true });

    const state = await statePromise;
    expect(state.joined).toBe(4);

    const replacement = connectDemo();
    const reAck = await emitAck<{ ok: boolean; playerNumber?: number; error?: string }>(
      replacement,
      "demo:join",
      { demoId },
    );
    expect(reAck.ok).toBe(true);
    expect(reAck.playerNumber).toBe(5);
  });

  it("malformed payloads ack ok:false with bad_payload", async () => {
    const demoId = srv.demoHub.createDemo();
    const s = connectDemo();
    const gmAck = await emitAck<{ ok: boolean; error?: string; code?: string }>(s, "demo:gm", { demoId, extra: 1 });
    expect(gmAck.ok).toBe(false);
    expect(gmAck.code).toBe("bad_payload");
  });

  it("demo:end requires the gm role; ending emits demo:ended and later joins get unknown_demo", async () => {
    const demoId = srv.demoHub.createDemo();
    const player = connectDemo();
    await emitAck<{ ok: boolean; playerToken?: string }>(player, "demo:join", { demoId });

    // A player socket (no gm role) may not end the demo.
    const forbidden = await emitAck<{ ok: boolean; error?: string; code?: string }>(player, "demo:end", { demoId });
    expect(forbidden.ok).toBe(false);
    expect(forbidden.code).toBe("forbidden");
    expect(srv.demoHub.get(demoId)).toBeDefined();

    const gm = connectDemo();
    await emitAck(gm, "demo:gm", { demoId });
    const endedPromise = nextEvent<{ demoId: string }>(gm, "demo:ended");
    const endAck = await emitAck<{ ok: boolean }>(gm, "demo:end", { demoId });
    expect(endAck).toEqual({ ok: true });
    expect(await endedPromise).toEqual({ demoId });
    expect(srv.demoHub.get(demoId)).toBeUndefined();

    const late = connectDemo();
    const lateAck = await emitAck<{ ok: boolean; error?: string; code?: string }>(late, "demo:join", { demoId });
    expect(lateAck.ok).toBe(false);
    expect(lateAck.code).toBe("unknown_demo");
  });

  it("player disconnect holds the slot through the hub's grace window", async () => {
    const demoId = srv.demoHub.createDemo();
    const p1 = connectDemo();
    const first = await emitAck<{ ok: boolean; playerToken?: string }>(p1, "demo:join", { demoId });
    const p2 = connectDemo();
    await emitAck(p2, "demo:join", { demoId });
    expect(srv.demoHub.count(demoId)).toBe(2);

    // Socket-level disconnect routes through hub.disconnectPlayer (grace):
    // the slot is still counted immediately after the drop.
    p1.disconnect();
    await new Promise((r) => setTimeout(r, 100));
    expect(srv.demoHub.count(demoId)).toBe(2);

    // Rejoin with the same token inside the grace window → same slot.
    const rejoiner = connectDemo();
    const rejoin = await emitAck<{ ok: boolean; playerNumber?: number }>(rejoiner, "demo:join", {
      demoId,
      playerToken: first.playerToken,
    });
    expect(rejoin.ok).toBe(true);
    expect(rejoin.playerNumber).toBe(1);
  });
});

describe("POST /api/demo (GM gate + room creation)", () => {
  it("creates a demo → 201 { ok, demoId, url } when GM auth is disabled", async () => {
    const res = await fetch(`http://127.0.0.1:${port}/api/demo`, { method: "POST" });
    expect(res.status).toBe(201);
    const body = (await res.json()) as { ok: boolean; demoId: string; url: string };
    expect(body.ok).toBe(true);
    expect(body.demoId).toMatch(/^[0-9a-f]{6}$/);
    expect(body.url).toBe(`/demo/${body.demoId}`);
    expect(srv.demoHub.get(body.demoId)).toBeDefined();
  });

  it("401 gm_login_required when GM auth is enabled and the request is not GM-authed", async () => {
    process.env.GM_PASSWORD = "test-pw";
    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/demo`, { method: "POST" });
      expect(res.status).toBe(401);
      expect(await res.json()).toEqual({ ok: false, error: "gm_login_required" });
    } finally {
      delete process.env.GM_PASSWORD;
    }
  });

  it("201 when GM auth is enabled and a valid GM cookie is present", async () => {
    process.env.GM_PASSWORD = "test-pw";
    try {
      const login = await fetch(`http://127.0.0.1:${port}/api/gm/login`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ password: "test-pw" }),
      });
      const cookie = login.headers.get("set-cookie")!.split(";")[0]!;
      const res = await fetch(`http://127.0.0.1:${port}/api/demo`, {
        method: "POST",
        headers: { cookie },
      });
      expect(res.status).toBe(201);
      const body = (await res.json()) as { ok: boolean; demoId: string };
      expect(body.ok).toBe(true);
    } finally {
      delete process.env.GM_PASSWORD;
    }
  });
});

/**
 * Real game's build phase ends ALL demos: the GM approving greetings
 * (gm:approveGreetings → BUILD) tears every live demo room down and the
 * connected demo players receive demo:ended (see ws/server.ts opts.demoHub).
 */
describe("real game build phase ends all live demos", () => {
  it("gm:approveGreetings → demo:ended to connected players + hub rooms removed", async () => {
    // Live demo + a connected player (GM_PASSWORD deleted in beforeEach → ungated).
    const demoRes = await fetch(`${host()}/api/demo`, { method: "POST" });
    expect(demoRes.status).toBe(201);
    const { demoId } = (await demoRes.json()) as { demoId: string };
    expect(srv.demoHub.get(demoId)).toBeDefined();

    const player = connectDemo();
    const joinAck = await emitAck<{ ok: boolean }>(player, "demo:join", { demoId });
    expect(joinAck.ok).toBe(true);
    expect(srv.demoHub.count(demoId)).toBe(1);

    // A real game via the HTTP API (theme required — the exact GM landing flow).
    const gameRes = await fetch(`${host()}/api/games`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ teamCount: 2, theme: "Demo enders" }),
    });
    expect(gameRes.status).toBe(201);
    const game = (await gameRes.json()) as { code: string };

    // GM joins the real game (same payload pattern as ws-integration.test.ts).
    const gm = connectGame();
    const gmJoin = await emitAck<{ ok: boolean }>(gm, "join", { role: "gm", joinToken: game.code });
    expect(gmJoin.ok).toBe(true);

    // LOBBY→GREETINGS (theme) then GREETINGS→BUILD (approve) — the approve is
    // what ends every demo. Listen BEFORE approving so nothing is missed.
    const themeAck = await emitAck<{ ok: boolean; phase?: string }>(gm, "gm:setTheme", { theme: "Demo enders" });
    expect(themeAck.ok).toBe(true);
    const endedPromise = nextEvent<{ demoId: string }>(player, "demo:ended");
    const approve = await emitAck<{ ok: boolean; phase?: string }>(gm, "gm:approveGreetings", {});
    expect(approve.ok).toBe(true);
    expect(approve.phase).toBe("BUILD");

    expect(await endedPromise).toEqual({ demoId });
    expect(srv.demoHub.get(demoId)).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// Demo stickers over the live /demo socket — full wiring through the REAL
// mock AI router (mock moderation + mock item_image → real PNG written under
// public/static/demo, served at /static/demo/*) and relayDemoStickerEvent.
// ---------------------------------------------------------------------------

describe("demo stickers over the live /demo socket (mock AI)", () => {
  it("demo:prompt → ok ack with itemId, then demo:sticker:ready with a schema-valid payload", async () => {
    const demoId = srv.demoHub.createDemo();
    const player = connectDemo();
    const joinAck = await emitAck<{ ok: boolean; playerToken?: string }>(player, "demo:join", { demoId });
    expect(joinAck.ok).toBe(true);

    const readyPromise = nextEvent<Record<string, unknown>>(player, "demo:sticker:ready");
    const ack = await emitAck<{ ok: boolean; itemId?: string; error?: string; code?: string }>(
      player,
      "demo:prompt",
      { demoId, playerToken: joinAck.playerToken, prompt: "a happy llama" },
    );
    expect(ack.ok).toBe(true);
    expect(ack.itemId).toMatch(/^[0-9a-f]{16}$/);

    const payload = await readyPromise;
    const parsed = demoStickerSchema.safeParse(payload);
    expect(parsed.success).toBe(true);
    if (!parsed.success) throw new Error("ready payload failed demoStickerSchema");
    expect(parsed.data.itemId).toBe(ack.itemId);
    expect(parsed.data.imageUrl).toMatch(/^\/static\/demo\/[0-9a-f]{16}\.png$/);
    expect(parsed.data.width).toBeGreaterThan(0);
    expect(parsed.data.height).toBeGreaterThan(0);
    expect(parsed.data.playerNumber).toBe(1);
    // Deterministic slot: first ready sticker for player 1 → slot 0 (scale
    // derives from THIS sticker's actual width — F1).
    expect(parsed.data.placement).toEqual(demoPlacementFor(0, parsed.data.width));
    expect(parsed.data.placement.scale).toBeGreaterThan(0);
  }, 10_000);

  it("card_full: after 5 READY items on the player's card, the next prompt acks card_full", async () => {
    const demoId = srv.demoHub.createDemo();
    const player = connectDemo();
    const joinAck = await emitAck<{ ok: boolean; playerToken?: string }>(player, "demo:join", { demoId });
    expect(joinAck.ok).toBe(true);

    // Seed the room's items with 5 READY stickers for this player (the same
    // shape the hub's own ready path stores — see DemoItem).
    const room = srv.demoHub.get(demoId)!;
    for (let i = 0; i < MAX_DEMO_STICKERS_PER_CARD; i++) {
      const item: DemoItem = {
        itemId: `seed${i}`,
        playerNumber: 1,
        prompt: `seeded sticker ${i}`,
        status: "ready",
        imageUrl: `/static/demo/seed${i}.png`,
        width: 256,
        height: 256,
        placement: demoPlacementFor(i, 256), // seeded 256 px sources
      };
      room.items.set(item.itemId, item);
    }

    const ack = await emitAck<{ ok: boolean; error?: string; code?: string }>(
      player,
      "demo:prompt",
      { demoId, playerToken: joinAck.playerToken, prompt: "one more please" },
    );
    expect(ack.ok).toBe(false);
    expect(ack.code).toBe("card_full");
    expect(ack.error).toBe("The card is full (5 items).");
  });

  it("moderation: the mock's 'unsafe test' sentinel → ack code moderation, nothing generated", async () => {
    const demoId = srv.demoHub.createDemo();
    const player = connectDemo();
    const joinAck = await emitAck<{ ok: boolean; playerToken?: string }>(player, "demo:join", { demoId });
    expect(joinAck.ok).toBe(true);

    const ack = await emitAck<{ ok: boolean; error?: string; code?: string }>(
      player,
      "demo:prompt",
      { demoId, playerToken: joinAck.playerToken, prompt: "unsafe test llama" },
    );
    expect(ack.ok).toBe(false);
    expect(ack.code).toBe("moderation");
    expect(ack.error).toContain("rephrasing it kindly");
    // Moderation is fail-closed BEFORE item creation — the card stays empty.
    expect(srv.demoHub.get(demoId)!.items.size).toBe(0);
  });

  it("F6: demo:prompt from a socket that never joined → forbidden (identity is the session, not the payload)", async () => {
    const demoId = srv.demoHub.createDemo();
    const joiner = connectDemo();
    const joinAck = await emitAck<{ ok: boolean; playerToken?: string }>(joiner, "demo:join", { demoId });
    expect(joinAck.ok).toBe(true);

    // A foreign socket replaying a leaked token must be rejected.
    const impostor = connectDemo();
    const ack = await emitAck<{ ok: boolean; error?: string; code?: string }>(impostor, "demo:prompt", {
      demoId,
      playerToken: joinAck.playerToken,
      prompt: "a happy llama",
    });
    expect(ack.ok).toBe(false);
    expect(ack.code).toBe("forbidden");
    expect(ack.error).toBe("Join the demo first.");
    // Nothing was created for the token.
    expect(srv.demoHub.get(demoId)!.items.size).toBe(0);

    // And the joined socket still works (slot order: 0) while the impostor's
    // rejection left no cooldown anchor behind.
    const okAck = await emitAck<{ ok: boolean; itemId?: string }>(joiner, "demo:prompt", {
      demoId,
      playerToken: joinAck.playerToken,
      prompt: "a happy llama",
    });
    expect(okAck.ok).toBe(true);
  }, 10_000);

  it("rejoin: disconnect + fresh socket with the same token → join ack carries the ready sticker", async () => {
    const demoId = srv.demoHub.createDemo();
    const first = connectDemo();
    const joinAck = await emitAck<{ ok: boolean; playerToken?: string }>(first, "demo:join", { demoId });
    expect(joinAck.ok).toBe(true);

    const readyPromise = nextEvent<{ itemId: string; imageUrl: string }>(first, "demo:sticker:ready");
    const ack = await emitAck<{ ok: boolean; itemId?: string }>(
      first,
      "demo:prompt",
      { demoId, playerToken: joinAck.playerToken, prompt: "a happy llama" },
    );
    expect(ack.ok).toBe(true);
    const ready = await readyPromise;

    // Simulate a page refresh: the socket drops (grace window holds the slot),
    // then a FRESH socket rejoins with the same playerToken.
    first.disconnect();
    await new Promise((r) => setTimeout(r, 50));
    const rejoiner = connectDemo();
    const reAck = await emitAck<{ ok: boolean; stickers?: Array<Record<string, unknown>> }>(rejoiner, "demo:join", {
      demoId,
      playerToken: joinAck.playerToken,
    });
    expect(reAck.ok).toBe(true);
    expect(reAck.stickers).toHaveLength(1);
    expect(reAck.stickers![0]).toMatchObject({
      itemId: ready.itemId,
      imageUrl: ready.imageUrl,
      playerNumber: 1,
    });
  }, 10_000);

  it("demo:end → the next demo:prompt acks unknown_demo", async () => {
    const demoId = srv.demoHub.createDemo();
    const player = connectDemo();
    const joinAck = await emitAck<{ ok: boolean; playerToken?: string }>(player, "demo:join", { demoId });
    expect(joinAck.ok).toBe(true);

    const gm = connectDemo();
    await emitAck(gm, "demo:gm", { demoId });
    const endAck = await emitAck<{ ok: boolean }>(gm, "demo:end", { demoId });
    expect(endAck).toEqual({ ok: true });

    const ack = await emitAck<{ ok: boolean; error?: string; code?: string }>(
      player,
      "demo:prompt",
      { demoId, playerToken: joinAck.playerToken, prompt: "a happy llama" },
    );
    expect(ack.ok).toBe(false);
    expect(ack.code).toBe("unknown_demo");
    expect(ack.error).toBe("This demo no longer exists");
  });
});

// ---------------------------------------------------------------------------
// Demo AI poster over the live /demo socket — full wiring through the REAL
// mock AI router (mock montage_prompt + montage_image → real 800×1066 PNG
// written under public/static/demo) and relayDemoPosterEvent. File cleanup
// relies on the preExistingDemoFiles snapshot/cleanup in the hooks above.
// ---------------------------------------------------------------------------

describe("demo posters over the live /demo socket (mock AI)", () => {
  it("demo:poster → ok ack {status:'generating'} → demo:poster:ready with a schema-valid payload; re-request acks alreadyReady", async () => {
    const demoId = srv.demoHub.createDemo();
    const player = connectDemo();
    const joinAck = await emitAck<{ ok: boolean; playerToken?: string }>(player, "demo:join", { demoId });
    expect(joinAck.ok).toBe(true);

    // Get one READY sticker first (the poster montages the player's stickers)
    // through the same prompt flow the sticker tests use.
    const readyPromise = nextEvent<Record<string, unknown>>(player, "demo:sticker:ready");
    const promptAck = await emitAck<{ ok: boolean; itemId?: string }>(
      player,
      "demo:prompt",
      { demoId, playerToken: joinAck.playerToken, prompt: "a happy llama" },
    );
    expect(promptAck.ok).toBe(true);
    await readyPromise;

    const posterReadyPromise = nextEvent<Record<string, unknown>>(player, "demo:poster:ready");
    const ack = await emitAck<{ ok: boolean; status?: string; error?: string; code?: string }>(
      player,
      "demo:poster",
      { demoId, playerToken: joinAck.playerToken },
    );
    expect(ack).toEqual({ ok: true, status: "generating" });

    const payload = await posterReadyPromise;
    const parsed = demoPosterImageSchema.safeParse(payload);
    expect(parsed.success).toBe(true);
    if (!parsed.success) throw new Error("ready payload failed demoPosterImageSchema");
    expect(parsed.data.playerNumber).toBe(1);
    expect(parsed.data.imageUrl).toMatch(/^\/static\/demo\/poster-1-[0-9a-f]{8}\.png$/);
    expect(parsed.data.width).toBeGreaterThan(0);
    expect(parsed.data.height).toBeGreaterThan(0);

    // Dedup: a second request after READY acks alreadyReady (no regeneration)
    // WITH the stored READY poster payload (F5) — schema-valid, same image.
    const again = await emitAck<{ ok: boolean; status?: string; poster?: Record<string, unknown> }>(
      player,
      "demo:poster",
      { demoId, playerToken: joinAck.playerToken },
    );
    expect(again.ok).toBe(true);
    expect(again.status).toBe("alreadyReady");
    expect(again.poster).toBeDefined(); // omitted ONLY when the stored state is invalid
    const againParsed = demoPosterImageSchema.safeParse(again.poster);
    expect(againParsed.success).toBe(true);
    if (!againParsed.success) throw new Error("alreadyReady poster failed demoPosterImageSchema");
    expect(againParsed.data.imageUrl).toBe(parsed.data.imageUrl);
    expect(againParsed.data.playerNumber).toBe(1);
  }, 15_000);

  it("no stickers yet → {ok:false, code:'no_stickers'} with the friendly copy", async () => {
    const demoId = srv.demoHub.createDemo();
    const player = connectDemo();
    const joinAck = await emitAck<{ ok: boolean; playerToken?: string }>(player, "demo:join", { demoId });
    expect(joinAck.ok).toBe(true);

    const ack = await emitAck<{ ok: boolean; error?: string; code?: string }>(
      player,
      "demo:poster",
      { demoId, playerToken: joinAck.playerToken },
    );
    expect(ack.ok).toBe(false);
    expect(ack.code).toBe("no_stickers");
    expect(ack.error).toBe("Add a sticker first — the AI poster needs something to work with.");
  });

  it("F6: demo:poster from a foreign (unjoined) socket with a valid token → forbidden", async () => {
    const demoId = srv.demoHub.createDemo();
    const joiner = connectDemo();
    const joinAck = await emitAck<{ ok: boolean; playerToken?: string }>(joiner, "demo:join", { demoId });
    expect(joinAck.ok).toBe(true);

    // A foreign socket replaying a leaked token must be rejected.
    const impostor = connectDemo();
    const ack = await emitAck<{ ok: boolean; error?: string; code?: string }>(impostor, "demo:poster", {
      demoId,
      playerToken: joinAck.playerToken,
    });
    expect(ack.ok).toBe(false);
    expect(ack.code).toBe("forbidden");
    expect(ack.error).toBe("Join the demo first.");
    // No poster state was created for the token.
    expect(srv.demoHub.get(demoId)!.posters.size).toBe(0);
  });

  it("rejoin: disconnect + fresh socket with the same token → join ack carries the ready poster", async () => {
    const demoId = srv.demoHub.createDemo();
    const first = connectDemo();
    const joinAck = await emitAck<{ ok: boolean; playerToken?: string }>(first, "demo:join", { demoId });
    expect(joinAck.ok).toBe(true);

    const readyPromise = nextEvent<Record<string, unknown>>(first, "demo:sticker:ready");
    const promptAck = await emitAck<{ ok: boolean; itemId?: string }>(
      first,
      "demo:prompt",
      { demoId, playerToken: joinAck.playerToken, prompt: "a red balloon dog" },
    );
    expect(promptAck.ok).toBe(true);
    await readyPromise;

    const posterReadyPromise = nextEvent<{ imageUrl: string }>(first, "demo:poster:ready");
    const posterAck = await emitAck<{ ok: boolean; status?: string }>(first, "demo:poster", {
      demoId,
      playerToken: joinAck.playerToken,
    });
    expect(posterAck).toEqual({ ok: true, status: "generating" });
    const posterReady = await posterReadyPromise;
    expect(posterReady.imageUrl).toMatch(/^\/static\/demo\/poster-1-/);

    // Simulate a page refresh: the socket drops (grace window holds the slot),
    // then a FRESH socket rejoins with the same playerToken — the join ack
    // must carry the READY poster for rejoin recovery.
    first.disconnect();
    await new Promise((r) => setTimeout(r, 50));
    const rejoiner = connectDemo();
    const reAck = await emitAck<{ ok: boolean; poster?: Record<string, unknown> | null }>(rejoiner, "demo:join", {
      demoId,
      playerToken: joinAck.playerToken,
    });
    expect(reAck.ok).toBe(true);
    const parsed = demoPosterImageSchema.safeParse(reAck.poster);
    expect(parsed.success).toBe(true);
    if (!parsed.success) throw new Error("join ack poster failed demoPosterImageSchema");
    expect(parsed.data.imageUrl).toBe(posterReady.imageUrl);
    expect(parsed.data.playerNumber).toBe(1);
  }, 15_000);

  it("malformed demo:poster payload → bad_payload", async () => {
    const demoId = srv.demoHub.createDemo();
    const player = connectDemo();
    const joinAck = await emitAck<{ ok: boolean; playerToken?: string }>(player, "demo:join", { demoId });
    expect(joinAck.ok).toBe(true);

    const ack = await emitAck<{ ok: boolean; error?: string; code?: string }>(
      player,
      "demo:poster",
      { demoId, playerToken: joinAck.playerToken, extra: 1 },
    );
    expect(ack.ok).toBe(false);
    expect(ack.code).toBe("bad_payload");
  });
});
