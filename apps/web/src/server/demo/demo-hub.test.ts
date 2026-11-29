/**
 * DemoHub unit tests — stubbed AI router (no repo, no GameHub, fully
 * in-memory). Covers: id format/uniqueness, capacity (demo_full), leave
 * freeing slots, rejoin with token, AI-failure fallback greetings,
 * disconnect grace window (injectable graceMs), TTL pruning, endDemo.
 */

import { describe, expect, it } from "vitest";

import { DEMO_TTL_MS, MAX_DEMO_PLAYERS } from "@cardcrafters/shared";

import {
  DEMO_FALLBACK_GREETINGS,
  DemoHub,
  type DemoAi,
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
