/**
 * Demo socket handlers (Steps 9-12) — dedicated `/demo` namespace, fully
 * separate from the game sockets (different namespace, no shared auth
 * middleware, no GameHub). Payloads are validated with the shared demo
 * schemas; every client→server call is acked `{ ok, ... }` in the same style
 * as ws/server.ts.
 *
 * Events (client→server): demo:gm, demo:join, demo:leave, demo:end, demo:prompt,
 *                         demo:poster
 * Events (server→client): demo:state { demoId, joined, capacity },
 *                         demo:ended { demoId },
 *                         demo:sticker:ready { itemId, imageUrl, width, height,
 *                                              placement, playerNumber },
 *                         demo:sticker:failed { demoId, itemId, playerNumber },
 *                         demo:poster:ready { playerNumber, imageUrl, width,
 *                                             height },
 *                         demo:poster:updating { demoId, playerNumber },
 *                         demo:poster:failed { demoId, playerNumber }
 */

import type { Server, Socket } from "socket.io";

import {
  DEMO_MAX_INFLIGHT,
  MAX_DEMO_PLAYERS,
  MAX_DEMO_STICKERS_PER_CARD,
  MAX_PROMPT_WORDS,
  demoGmSchema,
  demoJoinSchema,
  demoLeaveSchema,
  demoPosterImageSchema,
  demoPosterSchema,
  demoPromptSchema,
  demoStickerSchema,
  type DemoSticker,
} from "@cardcrafters/shared";

import { GM_COOKIE_NAME, isGmAuthEnabled, isValidGmCookieValue } from "../auth/gm-auth";
import { parseCookies } from "../ws/auth";
import type {
  DemoHub,
  DemoPosterEvent,
  DemoPosterRequestResult,
  DemoSubmitResult,
  DemoStickerEvent,
} from "./demo-hub";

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
 * Friendly failure copy for a failed demo:prompt submission — mirrors the
 * real pipeline's player-facing strings (see prompt-pipeline / hub codes).
 */
function demoPromptErrorMessage(res: Extract<DemoSubmitResult, { ok: false }>): string {
  switch (res.code) {
    case "unknown_demo":
      return "This demo no longer exists";
    case "validation":
      return `That's over ${MAX_PROMPT_WORDS} words — trim it down a little.`;
    case "card_full":
      return `The card is full (${MAX_DEMO_STICKERS_PER_CARD} items).`;
    case "too_many_inflight":
      return `Wait for your current items to finish (${DEMO_MAX_INFLIGHT} at most).`;
    case "cooldown":
      return `Easy! Wait ${Math.ceil(res.retryMs / 1000)}s before the next one.`;
    case "moderation":
      return (
        "That prompt can't go on the card — try rephrasing it kindly." +
        (res.error ? ` (${res.error})` : "")
      );
  }
}

/**
 * Friendly failure copy for a failed demo:poster submission — mirrors the
 * sticker copy style (see demoPromptErrorMessage).
 */
function demoPosterErrorMessage(res: Extract<DemoPosterRequestResult, { ok: false }>): string {
  switch (res.code) {
    case "unknown_demo":
      return "This demo no longer exists";
    case "no_stickers":
      return "Add a sticker first — the AI poster needs something to work with.";
    case "cooldown":
      // F1: the retry window after a FAILED poster — n recomputed server-side
      // from retryMs, same as the sticker cooldown copy.
      return `Easy! The poster needs a breather — try again in ${Math.ceil(res.retryMs / 1000)}s.`;
  }
}

/**
 * Relay one hub poster-lifecycle event to the /demo room. Defensive: the
 * room must still exist, and the READY payload must match the shared demo
 * sticker schema (safeParse — a mismatch is skipped, never emitted).
 */
export function relayDemoStickerEvent(
  io: Server,
  hub: DemoHub,
  demoId: string,
  event: DemoStickerEvent,
  payload: unknown,
): void {
  if (!hub.get(demoId)) return; // ended / TTL-pruned → drop
  if (event === "demo:sticker:ready" && !demoStickerSchema.safeParse(payload).success) return;
  io.of("/demo").to(`demo:${demoId}`).emit(event, payload);
}

/**
 * Relay one hub POSTER-lifecycle event to the /demo room. Same defensive
 * shape as relayDemoStickerEvent: the room must still exist, and the READY
 * payload must match the shared demo poster image schema (safeParse — a
 * mismatch is skipped, never emitted). Failed AND updating events pass
 * through shapeless ({ demoId, playerNumber } — an updating regen keeps the
 * old poster visible client-side, so no image payload is needed).
 */
export function relayDemoPosterEvent(
  io: Server,
  hub: DemoHub,
  demoId: string,
  event: DemoPosterEvent,
  payload: unknown,
): void {
  if (!hub.get(demoId)) return; // ended / TTL-pruned → drop
  if (event === "demo:poster:ready" && !demoPosterImageSchema.safeParse(payload).success) return;
  io.of("/demo").to(`demo:${demoId}`).emit(event, payload);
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
        // Rejoin recovery: this player's READY stickers so far.
        stickers: hub.stickerListFor(demoId, result.playerToken),
        // Rejoin recovery: this player's READY poster, if any (null otherwise).
        poster: hub.posterFor(demoId, result.playerToken) ?? null,
      });
      broadcastState(demoId);
    });

    // -- Player submits a sticker prompt ------------------------------------------
    socket.on("demo:prompt", async (raw: unknown, ack?: unknown) => {
      const parsed = demoPromptSchema.safeParse(raw);
      if (!parsed.success) {
        ackFail(ack, "bad_payload", "Invalid demo:prompt payload");
        return;
      }
      const { demoId, playerToken, prompt } = parsed.data;
      // Identity hardening (F6): the payload's demo/player pair must match the
      // session this socket established at demo:join — a foreign (or
      // not-joined) socket may never submit under someone else's token.
      if (data.demoId !== demoId || data.playerToken !== playerToken) {
        ackFail(ack, "forbidden", "Join the demo first.");
        return;
      }
      const result = await hub.submitPrompt(demoId, playerToken, prompt);
      if (!result.ok) {
        ackFail(ack, result.code, demoPromptErrorMessage(result));
        return;
      }
      // Kick off image generation WITHOUT blocking the ack — the outcome
      // arrives as demo:sticker:ready / demo:sticker:failed via onStickerEvent
      // (wired in server.ts → relayDemoStickerEvent).
      hub.generateSticker(demoId, result.itemId);
      ackOk(ack, { itemId: result.itemId });
    });

    // -- Player requests the AI poster --------------------------------------------
    socket.on("demo:poster", (raw: unknown, ack?: unknown) => {
      const parsed = demoPosterSchema.safeParse(raw);
      if (!parsed.success) {
        ackFail(ack, "bad_payload", "Invalid demo:poster payload");
        return;
      }
      const { demoId, playerToken } = parsed.data;
      // Identity hardening (F6), same rule as demo:prompt: the payload's
      // demo/player pair must match the session this socket established at
      // demo:join — a foreign (or not-joined) socket may never act under
      // someone else's token.
      if (data.demoId !== demoId || data.playerToken !== playerToken) {
        ackFail(ack, "forbidden", "Join the demo first.");
        return;
      }
      const result = hub.requestPoster(demoId, playerToken);
      if (!result.ok) {
        ackFail(ack, result.code, demoPosterErrorMessage(result));
        return;
      }
      // The outcome arrives as demo:poster:ready / demo:poster:failed via
      // onPosterEvent (wired in server.ts → relayDemoPosterEvent). On
      // alreadyReady the ack carries the READY poster payload (F5) so the
      // client can restore the ready face without a fresh event.
      ackOk(ack, { status: result.status, ...(result.poster ? { poster: result.poster } : {}) });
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
