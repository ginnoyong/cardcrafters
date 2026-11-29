/**
 * Client-side Socket.IO helper — thin, typed wrappers around socket.io-client
 * shared by the GM console, player join and presenter views.
 *
 * Wire contract (see src/server/ws/server.ts):
 *  - every client→server event is validated with a shared zod schema;
 *  - `join` acks `{ ok: true, identity, rooms }` (or `{ ok: false, error, ... }`)
 *    and is followed by a `sync:full` snapshot for THIS socket only;
 *  - `sync:resync` re-emits the full snapshot;
 *  - all server→client events carry the `{ gameId, round, ts, seq }` envelope.
 */

import { io, type Socket } from "socket.io-client";

import { joinSchema, type Role } from "@cardcrafters/shared";

/** Standard server ack for every client→server call. */
export type AckResult =
  | { ok: true; identity?: unknown; rooms?: string[]; phase?: string }
  | { ok: false; error: string; code?: string; reason?: string };

export interface SocketAuthOptions {
  role?: Role;
  /** Game code for gm/presenter handshakes (auth IS knowing the code). */
  gameCode?: string;
  /** Player session token for reconnects (also read from cc_session cookie). */
  sessionToken?: string;
  /** Override the server URL (tests / cross-origin); defaults to same origin. */
  url?: string;
}

/**
 * Create (but do not connect) a socket. Call `socket.connect()` when the UI
 * is ready so the connection indicator reflects real state.
 */
export function createGameSocket(opts: SocketAuthOptions = {}): Socket {
  const auth: Record<string, unknown> = {};
  if (opts.role) auth.role = opts.role;
  if (opts.gameCode) auth.gameCode = opts.gameCode;
  if (opts.sessionToken) auth.sessionToken = opts.sessionToken;
  return io(opts.url ?? window.location.origin, {
    path: "/socket.io",
    transports: ["websocket"],
    autoConnect: false,
    auth,
  });
}

/**
 * Create (but do not connect) a socket for the DEMO namespace — the in-memory
 * greeting-card demo rooms (see server/demo/demo-hub.ts). Fully separate from
 * the game sockets: no auth payload, no GameHub, no shared middleware.
 * Call `socket.connect()` when the UI is ready.
 */
export function createDemoSocket(): Socket {
  return io(window.location.origin + "/demo", {
    path: "/socket.io",
    transports: ["websocket"],
    autoConnect: false,
  });
}

/** Build a validated `join` payload (throws if it would violate the schema). */
export function joinPayload(input: {
  role: Role;
  joinToken?: string;
  nickname?: string;
  sessionToken?: string;
}): Record<string, unknown> {
  return joinSchema.parse(input) as unknown as Record<string, unknown>;
}

/** Promisified emit with ack. Resolves with whatever the server acked. */
export function emitAck<T = AckResult>(
  socket: Socket,
  event: string,
  payload?: unknown,
  timeoutMs = 10_000,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`ack timeout for ${event}`)), timeoutMs);
    socket.emit(event, payload ?? {}, (res: T) => {
      clearTimeout(timer);
      resolve(res);
    });
  });
}

/** Typed `on` that returns an unsubscriber (for useEffect cleanup). */
export function onEvent<T = Record<string, unknown>>(
  socket: Socket,
  event: string,
  handler: (payload: T) => void,
): () => void {
  const wrapped = (payload: T): void => handler(payload);
  socket.on(event, wrapped);
  return () => socket.off(event, wrapped);
}

/** Friendly messages for the common join failure reasons. */
export function friendlyJoinError(error: string | undefined): string {
  const e = error ?? "";
  if (/joinToken required|invalid joinToken/i.test(e)) return "This join link is not valid — ask your host for a fresh QR code.";
  if (/is full/i.test(e)) return "That team is full (12 players max) — pick another team's QR code.";
  if (/game_in_progress|LOBBY/i.test(e)) return "The game is already underway — ask your host to start a new round.";
  if (/stale session/i.test(e)) return "Your saved session expired. Join again with your team's QR code.";
  if (/gm_login_required/i.test(e)) return "GM login required — open /gm/login and enter the password.";
  return e || "Join failed — please try again.";
}

// ---------------------------------------------------------------------------
// Scoring: player rating ack + friendly per-guard errors.
// ---------------------------------------------------------------------------

/** `score:submit` ack (see ws/server.ts — the flow's stage rides as `code`
 *  AND `reason` so clients can show the right message). */
export type ScoreSubmitAck =
  | { ok: true; cardId: string; score: number }
  | { ok: false; error: string; code?: string; reason?: string };

/**
 * Friendly plain-language message for a score:submit rejection stage
 * (flows/scoring.ts guard order: phase → kicked → unknown_card → own_card →
 * already_rated → locked). Unknown/absent reasons get a generic fallback.
 */
export function friendlyScoreError(reason: string | undefined): string {
  switch (reason) {
    case "own_card":
      return "You can't rate your own team's card.";
    case "already_rated":
      return "You already rated this card.";
    case "locked":
      return "Scoring has closed for this round.";
    case "phase":
      return "Rating isn't open right now.";
    case "kicked":
      return "You were removed from this game.";
    case "unknown_card":
      return "That card isn't part of this round.";
    default:
      return "Something went wrong — please try again.";
  }
}

/** Promisified `score:submit` — resolves with the typed ack. */
export function submitScoreAck(
  socket: Socket,
  cardId: string,
  score: number,
  timeoutMs = 10_000,
): Promise<ScoreSubmitAck> {
  return emitAck<ScoreSubmitAck>(socket, "score:submit", { cardId, score }, timeoutMs);
}