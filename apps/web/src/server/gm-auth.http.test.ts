/**
 * GM password auth — integration tests (Step 8).
 *
 * Boots the real `createServer` factory (memory repo, Next DISABLED) on an
 * ephemeral port and drives the raw http layer with fetch + socket.io-client:
 *   - the /gm page redirect gate (302 → /gm/login?next=…),
 *   - POST /api/gm/login (wrong password → 401; correct → Set-Cookie),
 *   - the API gates (POST /api/games, GET /api/games/:code?full=1),
 *   - logout (clears the cookie; a browser without it is gated again),
 *   - the WS GM-role join gate (handshake cookie required).
 *
 * Env note: gm-auth reads GM_PASSWORD/SESSION_SECRET at CALL time (never
 * cached at module load), so setting/clearing them per-test is picked up by
 * the running server without a reboot.
 */

import { type AddressInfo } from "node:net";

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { io, type Socket } from "socket.io-client";

import { createAiRouter, type AiRouter } from "./ai/router";
import { createServer, type CardCraftersServer } from "../../server";
import { MemoryRepo } from "./repo/memory-repo";
import { GM_COOKIE_NAME } from "./auth/gm-auth";

let srv: CardCraftersServer;
let port: number;

beforeEach(async () => {
  // Force the in-memory image queue even when the dev .env exports REDIS_URL
  // — ioredis/BullMQ would try to connect to Redis and spam teardown errors.
  delete process.env.REDIS_URL;
  // Deterministic GM auth state (read at call time inside the server).
  process.env.GM_PASSWORD = "test-pw";
  process.env.SESSION_SECRET = "test-session-secret";
  const repo = new MemoryRepo();
  const ai: AiRouter = await createAiRouter({
    repo,
    env: { AI_MODE: "mock", NODE_ENV: "test" } as unknown as NodeJS.ProcessEnv,
  });
  srv = await createServer({ repo, enableNext: false, ai });
  await new Promise<void>((resolve) => srv.httpServer.listen(0, "127.0.0.1", resolve));
  port = (srv.httpServer.address() as AddressInfo).port;
});

afterEach(async () => {
  await srv.close();
  delete process.env.GM_PASSWORD;
  delete process.env.SESSION_SECRET;
});

function base(path: string): string {
  return `http://127.0.0.1:${port}${path}`;
}

/** Extract the `name=value` pair (up to the first `;`) from a Set-Cookie header. */
function cookiePair(setCookie: string | null | undefined): string {
  expect(setCookie).toBeTruthy();
  return (setCookie ?? "").split(";")[0]!.trim();
}

/** POST the correct password and return the cc_gm_auth cookie pair. */
async function loginAndGetCookie(): Promise<string> {
  const res = await fetch(base("/api/gm/login"), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ password: "test-pw" }),
  });
  expect(res.status).toBe(200);
  const pair = cookiePair(res.headers.get("set-cookie"));
  expect(pair.startsWith(`${GM_COOKIE_NAME}=`)).toBe(true);
  return pair;
}

/** Create a game with the GM cookie; returns the short code. */
async function createGameWithCookie(cookie: string): Promise<string> {
  const res = await fetch(base("/api/games"), {
    method: "POST",
    headers: { "content-type": "application/json", cookie },
    body: JSON.stringify({ teamCount: 2, theme: "Test theme" }),
  });
  expect(res.status).toBe(201);
  const body = (await res.json()) as { code: string };
  return body.code;
}

/** socket.io-client handle against the ephemeral server. */
function connectWs(auth: Record<string, unknown> = {}, headers: Record<string, string> = {}): Socket {
  return io(`http://127.0.0.1:${port}`, {
    path: "/socket.io",
    transports: ["websocket"],
    auth,
    extraHeaders: headers,
  });
}

/** Emit and collect an ack (same shape as ws-integration.test.ts). */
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

describe("GM password auth (http + ws integration)", () => {
  it("(a) GET /gm without a cookie → 302 to /gm/login?next=…", async () => {
    const res = await fetch(base("/gm"), { redirect: "manual" });
    expect(res.status).toBe(302);
    const location = res.headers.get("location") ?? "";
    expect(location.startsWith("/gm/login?next=")).toBe(true);
    expect(location).toContain(encodeURIComponent("/gm"));
  });

  it("(b) POST /api/gm/login with a wrong password → 401 wrong_password", async () => {
    const res = await fetch(base("/api/gm/login"), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ password: "definitely-not-it" }),
    });
    expect(res.status).toBe(401);
    const body = (await res.json()) as { ok: boolean; error: string };
    expect(body.ok).toBe(false);
    expect(body.error).toBe("wrong_password");
  });

  it("(c) correct login sets cc_gm_auth; GET /gm then passes the gate (Next disabled → 404 fallthrough, NOT 302)", async () => {
    const cookie = await loginAndGetCookie();
    const res = await fetch(base("/gm"), {
      redirect: "manual",
      headers: { cookie },
    });
    // enableNext:false → the request falls through to the no-Next 404 path;
    // the important assertion is that the page gate did NOT redirect.
    expect(res.status).not.toBe(302);
    expect(res.headers.get("location")).toBeNull();
    expect(res.status).toBe(404);
    const body = (await res.json()) as { ok: boolean; error: string };
    expect(body.error).toBe("not_found");
  });

  it("(d) POST /api/games → 401 without the cookie, 201 with it", async () => {
    const noCookie = await fetch(base("/api/games"), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ teamCount: 2, theme: "Test theme" }),
    });
    expect(noCookie.status).toBe(401);
    const denied = (await noCookie.json()) as { ok: boolean; error: string };
    expect(denied.ok).toBe(false);
    expect(denied.error).toBe("gm_login_required");

    const cookie = await loginAndGetCookie();
    const okRes = await fetch(base("/api/games"), {
      method: "POST",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({ teamCount: 2, theme: "Test theme" }),
    });
    expect(okRes.status).toBe(201);
  });

  it("(e) GET /api/games/:code?full=1 → 401 without cookie, 200 plain summary", async () => {
    const cookie = await loginAndGetCookie();
    const code = await createGameWithCookie(cookie);

    const fullNoCookie = await fetch(base(`/api/games/${code}?full=1`), { redirect: "manual" });
    expect(fullNoCookie.status).toBe(401);
    const denied = (await fullNoCookie.json()) as { ok: boolean; error: string };
    expect(denied.error).toBe("gm_login_required");

    const plain = await fetch(base(`/api/games/${code}`));
    expect(plain.status).toBe(200);
    const summary = (await plain.json()) as { code: string; teams: unknown[] };
    expect(summary.code).toBe(code);
    // Plain summaries must NOT leak join tokens (only ?full=1 carries them).
    for (const team of summary.teams as { joinToken?: string }[]) {
      expect(team.joinToken).toBeUndefined();
    }
  });

  it("(e2) GET /api/games/:code/export/cards → 401 without cookie, not-401 with cookie", async () => {
    const cookie = await loginAndGetCookie();
    const code = await createGameWithCookie(cookie);

    const noCookie = await fetch(base(`/api/games/${code}/export/cards`), { redirect: "manual" });
    expect(noCookie.status).toBe(401);
    const denied = (await noCookie.json()) as { ok: boolean; error: string };
    expect(denied.error).toBe("gm_login_required");

    const withCookie = await fetch(base(`/api/games/${code}/export/cards`), {
      headers: { cookie },
      redirect: "manual",
    });
    expect(withCookie.status).not.toBe(401);
  });

  it("(f) logout clears the cookie; a cookie-less client is gated again", async () => {
    const cookie = await loginAndGetCookie();
    const res = await fetch(base("/api/gm/logout"), {
      method: "POST",
      headers: { cookie },
    });
    expect(res.status).toBe(200);
    const setCookie = res.headers.get("set-cookie") ?? "";
    const clear = cookiePair(setCookie);
    expect(clear.startsWith(`${GM_COOKIE_NAME}=`)).toBe(true);
    expect(clear.split("=")[1] ?? "").toBe(""); // value emptied
    expect(setCookie).toContain("Max-Age=0");

    // The browser dropped the cookie after logout → gated again.
    const after = await fetch(base("/api/games"), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ teamCount: 2, theme: "Test theme" }),
    });
    expect(after.status).toBe(401);
    const denied = (await after.json()) as { ok: boolean; error: string };
    expect(denied.error).toBe("gm_login_required");
  });

  it("(g) WS gm join → success with the login cookie, gm_login_required without", async () => {
    const cookie = await loginAndGetCookie();
    const code = await createGameWithCookie(cookie);

    // WITH the cookie (handshake header): join acks ok.
    const authed = connectWs({ role: "gm" }, { cookie });
    try {
      const ack = await emitAck<{ ok: boolean; identity?: { role: string; gameId: string } }>(
        authed,
        "join",
        { role: "gm", joinToken: code },
      );
      expect(ack.ok).toBe(true);
      expect(ack.identity?.role).toBe("gm");
    } finally {
      authed.disconnect();
    }

    // WITHOUT the cookie: ack failure with the gm_login_required code.
    const anon = connectWs({ role: "gm" });
    try {
      const ack = await emitAck<{ ok: boolean; error?: string; code?: string }>(
        anon,
        "join",
        { role: "gm", joinToken: code },
      );
      expect(ack.ok).toBe(false);
      expect(ack.code ?? ack.error ?? "").toContain("gm_login_required");
    } finally {
      anon.disconnect();
    }
  });

  it("(h) GET /api/games/join-info stays ungated: 200 {ok:true, teamLabel} with GM_PASSWORD set and no cookie", async () => {
    // A valid join token needs a game: create one with the GM cookie, then
    // read a token from the ?full=1 summary (the ONLY summary shape that
    // carries joinTokens — the plain one strips them).
    const cookie = await loginAndGetCookie();
    const code = await createGameWithCookie(cookie);
    const full = await fetch(base(`/api/games/${code}?full=1`), { headers: { cookie } });
    expect(full.status).toBe(200);
    const summary = (await full.json()) as { teams: Array<{ label: string; joinToken?: string }> };
    const team = summary.teams[0]!;
    expect(typeof team.joinToken).toBe("string");

    // No cookie at all — the player-facing pre-join hint must NOT be gated.
    const res = await fetch(
      base(`/api/games/join-info?token=${encodeURIComponent(team.joinToken!)}`),
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { ok: boolean; teamLabel: string };
    expect(body).toEqual({ ok: true, teamLabel: team.label });
  });
});
