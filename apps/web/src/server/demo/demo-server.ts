/**
 * Demo socket handlers (Steps 9-12) — dedicated `/demo` namespace, fully
 * separate from the game sockets (different namespace, no shared auth
 * middleware, no GameHub). Payloads are validated with the shared demo
 * schemas; every client→server call is acked `{ ok, ... }` in the same style
 * as ws/server.ts.
 *
 * Events (client→server): demo:gm, demo:join, demo:leave, demo:end
 * Events (server→client): demo:state { demoId, joined, capacity },
 *                         demo:ended { demoId }
 */

import type { Server, Socket } from "socket.io";

import {
  MAX_DEMO_PLAYERS,
  demoGmSchema,
  demoJoinSchema,
  demoLeaveSchema,
} from "@cardcrafters/shared";

import { GM_COOKIE_NAME, isGmAuthEnabled, isValidGmCookieValue } from "../auth/gm-auth";
import { parseCookies } from "../ws/auth";
import type { DemoHub } from "./demo-hub";

/** Per-socket demo state (socket.data is untyped `any` in socket.io). */
interface DemoSocketData {
  demoRole?: "gm" | "player";
  demoId?: string;
  playerToken?: string;
}

/** Ack shape — mirrors ws/server.ts Ack<T>. */
type DemoAck<T = Record<string, unknown>> =
  | ({ ok: true } & T)
  | { ok: false; error: string; code?: string };

function ackOk(ack: unknown, payload: Record<string, unknown> = {}): void {
  if (typeof ack === "function") (ack as (res: DemoAck) => void)({ ok: true, ...payload });
}

function ackFail(ack: unknown, code: string, error: string): void {
  if (typeof ack === "function") (ack as (res: DemoAck) => void)({ ok: false, error, code });
}

/**
 * GM-cookie gate: when GM_PASSWORD auth is enabled, a /demo socket may only
 * act as GM (demo:gm / demo:end) with a valid cc_gm_auth cookie in its
 * handshake. Unset/empty GM_PASSWORD ⇒ fully open (local dev), as before.
 */
function socketGmAuthed(socket: Socket): boolean {
  if (!isGmAuthEnabled()) return true;
  const cookies = parseCookies(socket.handshake.headers.cookie as string | undefined);
  return isValidGmCookieValue(cookies[GM_COOKIE_NAME] ?? "");
}

/**
 * Broadcast the current join state for one demo room to the /demo namespace.
 * Used by the socket handlers AND by the hub's onPlayersChanged callback
 * (grace-expiry slot frees have no socket-layer broadcast of their own).
 */
export function broadcastDemoState(io: Server, demoId: string, hub: DemoHub): void {
  io.of("/demo")
    .to(`demo:${demoId}`)
    .emit("demo:state", {
      demoId,
      joined: hub.count(demoId),
      capacity: MAX_DEMO_PLAYERS,
    });
}

/**
 * End ALL live demos (real game's build phase started): tear every room down
 * in the hub first, THEN broadcast demo:ended — emitting after the teardown
 * means a same-tick demo:state cannot resurrect already-ended state.
 * Returns the ids that were ended.
 */
export function endAllDemos(io: Server, hub: DemoHub): string[] {
  const ids = hub.endAll();
  for (const id of ids) {
    io.of("/demo").to(`demo:${id}`).emit("demo:ended", { demoId: id });
  }
  return ids;
}

/** Register all /demo namespace handlers on the Socket.IO server. */
export function registerDemoHandlers(io: Server, hub: DemoHub): void {
  const ns = io.of("/demo");

  const broadcastState = (demoId: string): void => broadcastDemoState(io, demoId, hub);

  ns.on("connection", (socket: Socket) => {
    const data = socket.data as DemoSocketData;

    // -- GM subscribes to a room ------------------------------------------------
    socket.on("demo:gm", (raw: unknown, ack?: unknown) => {
      const parsed = demoGmSchema.safeParse(raw);
      if (!parsed.success) {
        ackFail(ack, "bad_payload", "Invalid demo:gm payload");
        return;
      }
      const { demoId } = parsed.data;
      // GM gate first (does not leak which demo ids exist).
      if (!socketGmAuthed(socket)) {
        ackFail(ack, "forbidden", "GM login required");
        return;
      }
      if (!hub.get(demoId)) {
        ackFail(ack, "unknown_demo", "This demo no longer exists");
        return;
      }
      socket.join(`demo:${demoId}`);
      data.demoRole = "gm";
      data.demoId = demoId;
      ackOk(ack, { playerCount: hub.count(demoId), capacity: MAX_DEMO_PLAYERS });
      broadcastState(demoId);
    });

    // -- Player joins / rejoins -------------------------------------------------
    socket.on("demo:join", async (raw: unknown, ack?: unknown) => {
      const parsed = demoJoinSchema.safeParse(raw);
      if (!parsed.success) {
        ackFail(ack, "bad_payload", "Invalid demo:join payload");
        return;
      }
      const { demoId, playerToken } = parsed.data;
      const result = await hub.joinPlayer(demoId, playerToken);
      if (!result.ok) {
        ackFail(ack, result.error, result.error === "demo_full" ? "This demo is full" : "This demo no longer exists");
        return;
      }
      socket.join(`demo:${demoId}`);
      data.demoRole = "player";
      data.demoId = demoId;
      data.playerToken = result.playerToken;
      ackOk(ack, {
        playerToken: result.playerToken,
        playerNumber: result.playerNumber,
        greeting: result.greeting,
        capacity: result.capacity,
      });
      broadcastState(demoId);
    });

    // -- Player leaves ------------------------------------------------------------
    socket.on("demo:leave", (raw: unknown, ack?: unknown) => {
      const parsed = demoLeaveSchema.safeParse(raw);
      if (!parsed.success) {
        ackFail(ack, "bad_payload", "Invalid demo:leave payload");
        return;
      }
      const { demoId, playerToken } = parsed.data;
      hub.leavePlayer(demoId, playerToken);
      socket.leave(`demo:${demoId}`);
      if (data.demoId === demoId) {
        data.playerToken = undefined;
        data.demoRole = undefined;
        data.demoId = undefined;
      }
      broadcastState(demoId);
      ackOk(ack);
    });

    // -- GM ends the demo ---------------------------------------------------------
    socket.on("demo:end", (raw: unknown, ack?: unknown) => {
      const parsed = demoGmSchema.safeParse(raw);
      if (!parsed.success) {
        ackFail(ack, "bad_payload", "Invalid demo:end payload");
        return;
      }
      const { demoId } = parsed.data;
      if (data.demoRole !== "gm" || data.demoId !== demoId) {
        ackFail(ack, "forbidden", "Only the demo GM can end this demo");
        return;
      }
      // Defense in depth: even with a matching demoRole/demoId, ending still
      // requires a valid GM cookie when password auth is enabled.
      if (!socketGmAuthed(socket)) {
        ackFail(ack, "forbidden", "GM login required");
        return;
      }
      hub.endDemo(demoId);
      ns.to(`demo:${demoId}`).emit("demo:ended", { demoId });
      ackOk(ack);
    });

    // -- Disconnect → 60 s grace (slot held, then freed by the hub) ---------------
    socket.on("disconnect", () => {
      if (data.demoRole === "player" && data.demoId && data.playerToken) {
        hub.disconnectPlayer(data.demoId, data.playerToken);
      }
    });
  });
}
