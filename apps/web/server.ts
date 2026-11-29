/**
 * Card Crafters server — custom bootstrap (Step 3).
 *
 * Boot sequence:
 *   1. load .env (dotenv; see .env.example)
 *   2. create the http server (health endpoint handled before anything else)
 *   3. attach Socket.IO on the SAME http server at path `/socket.io`
 *   4. construct the Repository: PrismaRepo when DATABASE_URL is set,
 *      MemoryRepo otherwise (zero-infra mode)
 *   5. wrap it in a GameHub + TimerService and reconcile timers
 *      (`hydrateTimers` re-arms future phase timers and fires already-expired
 *      ones so a restart never strands a mid-BUILD game)
 *   6. best-effort: wire the Next.js request handler for everything that is
 *      not `/api/health`
 *
 * Next wiring notes / dev detection:
 *   - `dev` is true unless NODE_ENV === "production" — i.e. running via
 *     `tsx watch apps/web/server.ts` (npm run dev) boots Next in dev mode and
 *     compiles on demand, no `.next` build required.
 *   - In production (Docker: NODE_ENV=production after `next build`) we attach
 *     the built `.next` output. If the Next app cannot be prepared for any
 *     reason, we log a warning and keep serving `/api/health` + Socket.IO —
 *     the game server degrades gracefully instead of crashing.
 *
 * Exports `createServer(opts)` WITHOUT listening, so integration tests can
 * boot it on an ephemeral port; the main entry (bottom of this file) uses the
 * factory and listens on PORT, with SIGINT/SIGTERM graceful shutdown.
 */

import "dotenv/config";

import http from "node:http";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { Server as SocketServer } from "socket.io";

import { createAiRouter, type AiRouter } from "./src/server/ai/router";
import { GameHub } from "./src/server/game/hub";
import { hydrateTimers } from "./src/server/game/timer-service";
import { handleApiRequest, readJsonBody, sendJson } from "./src/server/http/api";
import {
  GM_COOKIE_NAME,
  gmCookieClearHeader,
  gmCookieHeader,
  gmPasswordMatches,
  isGmAuthEnabled,
  isValidGmCookieValue,
  issueGmCookieValue,
} from "./src/server/auth/gm-auth";
import { parseCookies } from "./src/server/ws/auth";
import { MemoryRepo } from "./src/server/repo/memory-repo";
import type { Repository } from "./src/server/repo/repository";
import { PrismaRepo } from "./src/server/repo/prisma-repo";
import { registerSocketHandlers } from "./src/server/ws/server";
import { DemoHub } from "./src/server/demo/demo-hub";
import {
  broadcastDemoState,
  registerDemoHandlers,
  relayDemoPosterEvent,
  relayDemoStickerEvent,
} from "./src/server/demo/demo-server";
import { DEFAULT_ITEMS_DIR } from "./src/server/flows/item-image";
import { DEFAULT_MONTAGE_DIR } from "./src/server/flows/montage-accumulator";
import { createReadStream, promises as fsp } from "node:fs";

const here = path.dirname(fileURLToPath(import.meta.url)); // apps/web

// --- GM login rate limiting (in-memory, per process; no dependency) ---------
/** Failed-login timestamps per client IP. */
const gmLoginFailures = new Map<string, number[]>();
const GM_LOGIN_WINDOW_MS = 5 * 60_000;
const GM_LOGIN_MAX_FAILURES = 5;
const GM_LOGIN_MAX_TRACKED_IPS = 1000;

/**
 * True while the IP is still allowed to attempt a login. Prunes stale
 * entries on access and clears the whole map when it grows unbounded
 * (pathological traffic — correct enough for a brute-force damper).
 */
function gmLoginAllowed(ip: string): boolean {
  const now = Date.now();
  const attempts = (gmLoginFailures.get(ip) ?? []).filter((t) => now - t < GM_LOGIN_WINDOW_MS);
  if (attempts.length === 0) gmLoginFailures.delete(ip);
  else gmLoginFailures.set(ip, attempts);
  if (gmLoginFailures.size > GM_LOGIN_MAX_TRACKED_IPS) gmLoginFailures.clear();
  return attempts.length < GM_LOGIN_MAX_FAILURES;
}

/** Record one failed login for the IP (pruning stale entries as it goes). */
function gmLoginRecordFailure(ip: string): void {
  const now = Date.now();
  const attempts = (gmLoginFailures.get(ip) ?? []).filter((t) => now - t < GM_LOGIN_WINDOW_MS);
  attempts.push(now);
  gmLoginFailures.set(ip, attempts);
}

export interface CreateServerOptions {
  /** Repository override (tests inject a MemoryRepo). Defaults by env. */
  repo?: Repository;
  /** AiRouter override (tests inject a mock-mode router). Default: createAiRouter(env). */
  ai?: AiRouter;
  /** Attach the Next.js request handler (default: true; tests pass false). */
  enableNext?: boolean;
  /** Next dev mode override; defaults to NODE_ENV !== "production". */
  dev?: boolean;
}

export interface CardCraftersServer {
  httpServer: http.Server;
  io: SocketServer;
  hub: GameHub;
  repo: Repository;
  /** AI router (mock mode by default) — greeting generation + gm:regenGreeting. */
  ai: AiRouter;
  /** In-memory demo rooms (Steps 9-12) — no repo / no GameHub, never persisted. */
  demoHub: DemoHub;
  /** Stops Socket.IO + http server and disconnects the owned Prisma client. */
  close(): Promise<void>;
}

/** Repository selection: Prisma when DATABASE_URL is set, memory otherwise. */
function defaultRepo(): Repository {
  if (process.env.DATABASE_URL) {
    // PrismaClient construction is lazy (no connection attempt until the
    // first query), so a bad URL surfaces later as a query error, not here.
    return new PrismaRepo();
  }
  // eslint-disable-next-line no-console
  console.warn("[card-crafters] DATABASE_URL not set — using in-memory repository");
  return new MemoryRepo();
}

/**
 * Best-effort Next.js handler. Returns null when Next is unavailable or
 * unbuilt; the http server then falls back to 404s for non-health routes.
 */
async function loadNextHandler(dev: boolean): Promise<http.RequestListener | null> {
  try {
    // Sanity check the production build dir; next() itself would also fail,
    // but this gives a much clearer message.
    if (!dev && !existsSync(path.join(here, ".next", "BUILD_ID"))) {
      console.warn(
        "[card-crafters] NODE_ENV=production but .next/BUILD_ID missing — skipping Next wiring (run `next build`)",
      );
      return null;
    }
    const { default: next } = await import("next");
    const app = next({ dev, dir: here });
    await app.prepare();
    return app.getRequestHandler();
  } catch (err) {
    console.warn(
      "[card-crafters] Next handler unavailable — serving API/WS only:",
      err instanceof Error ? err.message : err,
    );
    return null;
  }
}

/**
 * Build the full server WITHOUT listening. Integration tests pass a repo
 * override (memory) and listen on port 0 themselves.
 */
export async function createServer(opts: CreateServerOptions = {}): Promise<CardCraftersServer> {
  const repo = opts.repo ?? defaultRepo();

  const nextHandlerRef: { handler: http.RequestListener | null } = { handler: null };
  // Filled in below (hub needs the io server which needs the http server).
  const hubRef: { hub: GameHub | null } = { hub: null };
  const aiRef: { ai: AiRouter | null } = { ai: null };
  const ioRef: { io: SocketServer | null } = { io: null };
  const demoHubRef: { demoHub: DemoHub | null } = { demoHub: null };

  /**
   * Runtime-generated image files (stickers + montage posters) are written
   * under public/static AFTER the Next build — and Next production only
   * serves assets that existed at build time, so it would 404 every card
   * image. Serve /static/* directly from disk here (per-request read),
   * before the Next fallthrough. Works identically in dev and prod.
   */
  const STATIC_ROOT = path.dirname(DEFAULT_ITEMS_DIR); // apps/web/public/static
  const STATIC_CONTENT_TYPES: Record<string, string> = {
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".webp": "image/webp",
    ".gif": "image/gif",
  };
  const serveStatic = (req: http.IncomingMessage, res: http.ServerResponse, pathname: string): void => {
    if (req.method !== "GET" && req.method !== "HEAD") {
      res.writeHead(405, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: "method_not_allowed" }));
      return;
    }
    // Traversal guard: decode, then require the resolved path to stay under
    // the static root (montage URLs nest {gameId}/{teamId}/{file} inside it).
    let rel: string;
    try {
      rel = decodeURIComponent(pathname.slice("/static/".length));
    } catch {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: "bad_path" }));
      return;
    }
    const abs = path.resolve(STATIC_ROOT, rel);
    if (abs !== STATIC_ROOT && !abs.startsWith(STATIC_ROOT + path.sep)) {
      res.writeHead(403, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: "forbidden" }));
      return;
    }
    const ext = path.extname(abs).toLowerCase();
    const contentType = STATIC_CONTENT_TYPES[ext];
    if (!contentType) {
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: "not_found" }));
      return;
    }
    fsp
      .stat(abs)
      .then((st) => {
        if (!st.isFile()) throw new Error("not a file");
        res.writeHead(200, {
          "content-type": contentType,
          "content-length": st.size,
          "cache-control": "public, max-age=31536000, immutable",
        });
        if (req.method === "HEAD") {
          res.end();
          return;
        }
        const stream = createReadStream(abs);
        stream.on("error", () => res.destroy());
        stream.pipe(res);
      })
      .catch(() => {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: "not_found" }));
      });
  };

  /** Non-API request: Next when available, 404 otherwise. */
  const fallthrough = (req: http.IncomingMessage, res: http.ServerResponse): void => {
    const handler = nextHandlerRef.handler;
    if (handler) {
      handler(req, res);
      return;
    }
    res.writeHead(404, { "content-type": "application/json" });
    res.end(
      JSON.stringify({ ok: false, error: "not_found", hint: "next handler not ready (or disabled)" }),
    );
  };

  const httpServer = http.createServer((req, res) => {
    const url = req.url ?? "/";
    const pathname = url.slice(0, url.indexOf("?") === -1 ? undefined : url.indexOf("?"));
    // GM auth state (per request, call-time env reads): a valid cc_gm_auth
    // cookie marks the request GM-authed. Unset GM_PASSWORD ⇒ disabled and
    // every gate below is inert.
    const gmAuthed = isValidGmCookieValue(
      parseCookies(req.headers.cookie ?? "")[GM_COOKIE_NAME] ?? "",
    );
    if (url === "/api/health" || url.startsWith("/api/health?")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
          ok: true,
          service: "card-crafters",
          // Deployment identity: git SHA on push-deploys, Railway deployment id on
          // `railway up` deploys (synthetic hash), "local" in dev — lets anyone
          // verify WHICH version is live without the dashboard.
          version: process.env.RAILWAY_GIT_COMMIT_SHA ?? process.env.RAILWAY_DEPLOYMENT_ID ?? "local",
        }));
      return;
    }
    // GM password login/logout (raw-http, before Next). The password is
    // NEVER logged — failures ack with a generic error only.
    // GM_PASSWORD unset/empty ⇒ disabled: login acks { ok, disabled: true }
    // and the page/API/WS gates are inert everywhere else.
    if (req.method === "POST" && (pathname === "/api/gm/login")) {
      void (async () => {
        if (!isGmAuthEnabled()) {
          sendJson(res, 200, { ok: true, disabled: true });
          return;
        }
        // Brute-force damper: 5 failed logins per IP within 5 minutes → 429
        // (only failures count; the password check does not even run).
        const ip = req.socket.remoteAddress ?? "unknown";
        if (!gmLoginAllowed(ip)) {
          sendJson(res, 429, { ok: false, error: "too_many_attempts" });
          return;
        }
        let body: unknown;
        try {
          body = await readJsonBody(req);
        } catch {
          sendJson(res, 400, { ok: false, error: "invalid JSON body" });
          return;
        }
        const password =
          body && typeof body === "object" ? (body as { password?: unknown }).password : undefined;
        if (!gmPasswordMatches(password)) {
          gmLoginRecordFailure(ip);
          sendJson(res, 401, { ok: false, error: "wrong_password" });
          return;
        }
        // Secure flag on https (Railway terminates TLS and sets x-forwarded-proto).
        const isHttps =
          req.headers["x-forwarded-proto"] === "https" || ("encrypted" in req.socket && req.socket.encrypted === true);
        res.writeHead(200, {
          "content-type": "application/json",
          "set-cookie": gmCookieHeader(issueGmCookieValue(), isHttps),
        });
        res.end(JSON.stringify({ ok: true }));
      })();
      return;
    }
    if (req.method === "POST" && (pathname === "/api/gm/logout")) {
      res.writeHead(200, {
        "content-type": "application/json",
        "set-cookie": gmCookieClearHeader(),
      });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    // Tiny JSON API (game create/summary) — handled BEFORE Next so the GM
    // console can create games even while Next is still compiling.
    if (pathname === "/api/games" || pathname.startsWith("/api/games/")) {
      if (!hubRef.hub || !aiRef.ai || !ioRef.io) {
        res.writeHead(503, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: "starting_up" }));
        return;
      }
      void handleApiRequest(req, res, hubRef.hub, repo, aiRef.ai, ioRef.io, {
        gmAuthed,
      }).then((consumed) => {
        if (!consumed) fallthrough(req, res);
      });
      return;
    }
    if (url === "/static" || url.startsWith("/static/")) {
      serveStatic(req, res, url.slice(0, url.indexOf("?") === -1 ? undefined : url.indexOf("?")));
      return;
    }
    // Demo mode: a GM creates an in-memory demo room. Gate: when GM password
    // auth is enabled, only a GM-authed request may create demos (the demo
    // itself stays public — players join via the returned /demo/{id} URL).
    if (req.method === "POST" && pathname === "/api/demo") {
      if (isGmAuthEnabled() && !gmAuthed) {
        sendJson(res, 401, { ok: false, error: "gm_login_required" });
        return;
      }
      if (!demoHubRef.demoHub) {
        sendJson(res, 503, { ok: false, error: "starting_up" });
        return;
      }
      const demoId = demoHubRef.demoHub.createDemo();
      sendJson(res, 201, { ok: true, demoId, url: `/demo/${demoId}` });
      return;
    }
    // GM page gate: when password auth is enabled, /gm pages (but NOT
    // /gm/login) require a valid cc_gm_auth cookie — everyone else is
    // redirected to the login page with a `next` round-trip. /join/*,
    // /present/* and /api/* are untouched (player routes must stay public).
    if (
      isGmAuthEnabled() &&
      !gmAuthed &&
      (pathname === "/gm" || (pathname.startsWith("/gm/") && !pathname.startsWith("/gm/login")))
    ) {
      res.writeHead(302, { location: `/gm/login?next=${encodeURIComponent(req.url ?? "/")}` });
      res.end();
      return;
    }
    fallthrough(req, res);
  });

  const io = new SocketServer(httpServer, { path: "/socket.io" });
  const hub = new GameHub(repo, io);
  hubRef.hub = hub;
  // AI router (mock mode unless OPENROUTER_API_KEY works) — powers greeting
  // generation at game creation + the gm:regenGreeting handler.
  const ai = opts.ai ?? (await createAiRouter({ repo }));
  aiRef.ai = ai;
  ioRef.io = io;
  // Demo rooms (in-memory, fully separate from the game): dedicated /demo
  // socket namespace + demo hub sharing the same AI router (its greeting
  // call passes NO gameId, deliberately bypassing the per-game budget).
  // The onPlayersChanged hook pushes a fresh demo:state when a slot frees
  // WITHOUT a socket-layer broadcast (disconnect-grace expiry, TTL prune) —
  // otherwise the GM's live joined-count would go stale.
  // The onStickerEvent hook relays demo:sticker:ready / :failed to the room.
  // Built BEFORE registerSocketHandlers so the gm:approveGreetings handler
  // can end every live demo when the real game's build phase starts
  // (endAllDemos via opts.demoHub). Safe: `io` exists here already.
  const demoHub = new DemoHub(ai, {
    staticDir: STATIC_ROOT,
    onPlayersChanged: (demoId) => {
      if (demoHub.get(demoId)) {
        // Room still alive (grace-expiry slot freed) → fresh demo:state.
        broadcastDemoState(io, demoId, demoHub);
      } else {
        // Room already gone (TTL prune) → the players' live card is a zombie:
        // tell the room it has ended (hub's pruneRooms fires this hook only
        // when the pruned room still had players).
        io.of("/demo").to(`demo:${demoId}`).emit("demo:ended", { demoId });
      }
    },
    onStickerEvent: (demoId, event, payload) => {
      relayDemoStickerEvent(io, demoHub, demoId, event, payload);
    },
    onPosterEvent: (demoId, event, payload) => {
      relayDemoPosterEvent(io, demoHub, demoId, event, payload);
    },
  });
  demoHubRef.demoHub = demoHub;
  registerDemoHandlers(io, demoHub);

  // Socket handlers + image queue (BullMQ when REDIS_URL is set, memory
  // otherwise — see registerSocketHandlers). The returned disposer shuts the
  // queue worker down on server close. opts.demoHub wires the demos-end-on-
  // build-start behavior into gm:approveGreetings.
  const ws = registerSocketHandlers(io, hub, repo, ai, { demoHub });

  // Boot reconciliation: re-arm future phase timers / fire expired ones.
  await hydrateTimers(hub.timers, hub, repo);

  // Next wiring is best-effort and never blocks socket/health boot.
  if (opts.enableNext ?? true) {
    const dev = opts.dev ?? process.env.NODE_ENV !== "production";
    void loadNextHandler(dev).then((handler) => {
      nextHandlerRef.handler = handler;
    });
  }

  return {
    httpServer,
    io,
    hub,
    repo,
    ai,
    demoHub,
    async close() {
      // Kill demo sockets first — they belong to the /demo namespace only.
      io.of("/demo").disconnectSockets(true);
      hub.shutdown();
      await ws.close();
      await new Promise<void>((resolve) => io.close(() => resolve()));
      const owned = repo as Partial<{ disconnect: () => Promise<void> }>;
      if (typeof owned.disconnect === "function") await owned.disconnect();
    },
  };
}

/** SIGINT/SIGTERM → close io + http server, disconnect prisma, exit. */
export function attachShutdown(server: CardCraftersServer): void {
  let shuttingDown = false;
  const shutdown = (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[card-crafters] ${signal} received — shutting down`);
    server
      .close()
      .then(() => process.exit(0))
      .catch((err) => {
        console.error("[card-crafters] error during shutdown:", err);
        process.exit(1);
      });
  };
  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));
}

// ---------------------------------------------------------------------------
// Main entry (only when run directly: `npx tsx apps/web/server.ts`)
// ---------------------------------------------------------------------------
const isMain =
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isMain) {
  const PORT = Number(process.env.PORT ?? 3000);
  const server = await createServer();
  attachShutdown(server);
  server.httpServer.listen(PORT, () => {
    console.log(`[card-crafters] listening on :${PORT} (http + socket.io)`);
  });
}
