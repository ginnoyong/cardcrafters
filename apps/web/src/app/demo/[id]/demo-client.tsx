"use client";

/**
 * Demo player client — the ONLY screen a demo player ever sees.
 *
 * Flow:
 *   1. On mount: connect to the /demo namespace and emit `demo:join`
 *      { demoId, playerToken? } — the token comes from localStorage
 *      (cc_demo_player) and is only replayed when it matches THIS demo
 *      (rejoin → same slot, same greeting, READY stickers from the join
 *      ack, 60 s disconnect grace).
 *   2. On ok: persist { demoId, playerToken } and show the PLAYABLE demo
 *      view: the PromptBar on top (real game's build-screen order), the
 *      greeting DemoCard below it (greeting band + the player's READY AI
 *      stickers + "drawing…" chips for in-flight ones) and an "Exit"
 *      button. NO timer, NO scoring, NO judging, NO standings — nothing
 *      else. Prompts emit `demo:prompt` { demoId, playerToken, prompt };
 *      failures show the server's friendly ack.error verbatim in the
 *      PromptBar error slot.
 *   3. `demo:sticker:ready` (ROOM-WIDE broadcast) → filter to THIS player
 *      (playerNumber), swap the pending chip for the real sticker;
 *      `demo:sticker:failed` → drop the chip + a friendly try-again hint
 *      in the PromptBar error slot.
 *   4. Exit → `demo:leave` (fire-and-forget), clear the stored token,
 *      disconnect, show a farewell screen.
 *   5. The same farewell renders on `demo:ended` (GM ended the demo),
 *      `unknown_demo` / connect_error (demos are in-memory — they do not
 *      survive a server restart), and a dedicated message for `demo_full`.
 */

import { useEffect, useRef, useState } from "react";

import type { DemoSticker } from "@cardcrafters/shared";

import PromptBar, {
  type DeliverFn,
  type PromptBarWiring,
  type SubmitFn,
} from "@/components/player/PromptBar";
import DemoCard from "./demo-card";
import { createDemoSocket, emitAck, onEvent } from "@/lib/socket";

/** localStorage key for the demo player's rejoin token — deliberately
 *  separate from the real game's cc_session cookie/key. */
const DEMO_PLAYER_KEY = "cc_demo_player";

interface StoredDemoPlayer {
  demoId: string;
  playerToken: string;
}

type DemoView =
  | { kind: "joining" }
  | { kind: "joined"; greeting: string; playerNumber: number; stickers: DemoSticker[] }
  | { kind: "left" }
  | { kind: "ended" }
  | { kind: "full" }
  | { kind: "unknown" }
  | { kind: "error" };

/** Friendly copy for a sticker that died mid-generation (sticker:failed). */
const STICKER_FAILED_MESSAGE =
  "The AI artist is unavailable right now — try again in a moment.";

function readStoredPlayer(): StoredDemoPlayer | null {
  try {
    const raw = window.localStorage.getItem(DEMO_PLAYER_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<StoredDemoPlayer>;
    if (typeof parsed.demoId === "string" && typeof parsed.playerToken === "string") {
      return { demoId: parsed.demoId, playerToken: parsed.playerToken };
    }
    return null;
  } catch {
    return null;
  }
}

function clearStoredPlayer(): void {
  try {
    window.localStorage.removeItem(DEMO_PLAYER_KEY);
  } catch {
    // localStorage unavailable — nothing to clean.
  }
}

export default function DemoClient({ id }: { id: string }) {
  const [view, setView] = useState<DemoView>({ kind: "joining" });
  /** ItemIds accepted by the server but still generating ("drawing…" chips). */
  const [pending, setPending] = useState<string[]>([]);
  const socketRef = useRef<ReturnType<typeof createDemoSocket> | null>(null);
  const leftRef = useRef(false);
  /** This player's token + number — set once the join ack resolves. */
  const playerTokenRef = useRef<string | null>(null);
  const playerNumberRef = useRef<number | null>(null);
  /** PromptBar wiring — PromptBar emits through submitRef, acks flow back
   *  through deliverRef (same parent-owned pattern as join-client). */
  const submitRef = useRef<SubmitFn | null>(null);
  const deliverRef = useRef<DeliverFn | null>(null);

  useEffect(() => {
    const socket = createDemoSocket();
    socketRef.current = socket;

    const offs: Array<() => void> = [
      // A sticker finished generating — ROOM-WIDE broadcast, keep only MY
      // events (playerNumber): swap the "drawing…" chip for the real image.
      onEvent<DemoSticker>(socket, "demo:sticker:ready", (sticker) => {
        if (sticker.playerNumber !== playerNumberRef.current) return;
        setView((v) =>
          v.kind === "joined" && !v.stickers.some((s) => s.itemId === sticker.itemId)
            ? { ...v, stickers: [...v.stickers, sticker] }
            : v,
        );
        setPending((p) => p.filter((itemId) => itemId !== sticker.itemId));
      }),
      // My sticker died mid-generation — drop the chip, surface a friendly
      // try-again hint via the PromptBar's error slot (the "limits" are
      // unaffected: the server never counted a failed item against them).
      onEvent<{ demoId: string; itemId: string; playerNumber: number }>(
        socket,
        "demo:sticker:failed",
        (f) => {
          if (f.playerNumber !== playerNumberRef.current) return;
          setPending((p) => p.filter((itemId) => itemId !== f.itemId));
          deliverRef.current?.({ ok: false, error: STICKER_FAILED_MESSAGE });
        },
      ),
      // GM ended the demo (or the server restarted and the room vanished
      // behind our backs) → same farewell as leaving.
      onEvent<{ demoId: string }>(socket, "demo:ended", () => {
        clearStoredPlayer();
        setView({ kind: "ended" });
      }),
      // Any transport failure (server restart, network drop) → demos are
      // in-memory, so treat it as the demo being gone.
      onEvent(socket, "connect_error", () => {
        if (leftRef.current) return;
        clearStoredPlayer();
        setView({ kind: "error" });
      }),
    ];

    socket.connect();

    void (async () => {
      const stored = readStoredPlayer();
      const playerToken = stored && stored.demoId === id ? stored.playerToken : undefined;
      try {
        const ack = await emitAck<{
          ok: boolean;
          error?: string;
          playerToken?: string;
          playerNumber?: number;
          greeting?: string;
          capacity?: number;
          stickers?: DemoSticker[];
        }>(socket, "demo:join", { demoId: id, ...(playerToken ? { playerToken } : {}) });
        if (ack.ok && ack.playerToken && typeof ack.greeting === "string") {
          try {
            window.localStorage.setItem(
              DEMO_PLAYER_KEY,
              JSON.stringify({ demoId: id, playerToken: ack.playerToken } satisfies StoredDemoPlayer),
            );
          } catch {
            // localStorage unavailable — demo still works, just no rejoin.
          }
          playerTokenRef.current = ack.playerToken;
          playerNumberRef.current = ack.playerNumber ?? null;
          // Rejoin recovery: the ack carries this player's READY stickers.
          setView({
            kind: "joined",
            greeting: ack.greeting,
            playerNumber: ack.playerNumber ?? 0,
            stickers: Array.isArray(ack.stickers) ? ack.stickers : [],
          });
        } else if (ack.error === "demo_full") {
          setView({ kind: "full" });
        } else {
          clearStoredPlayer();
          setView({ kind: "unknown" });
        }
      } catch {
        // Ack timeout / socket never connected → in-memory demo is gone.
        clearStoredPlayer();
        setView({ kind: "error" });
      }
    })();

    return () => {
      for (const off of offs) off();
      socket.disconnect();
      socketRef.current = null;
    };
  }, [id]);

  // Socket submit + ack completion (PromptBar calls submitRef.current on
  // submit; the server ack flows back through deliverRef → PromptBar).
  // Failures show the server's friendly ack.error VERBATIM (no code-based
  // remapping — the demo's error strings are already player-facing).
  submitRef.current = (promptRaw: string) => {
    const socket = socketRef.current;
    const playerToken = playerTokenRef.current;
    if (!socket || !playerToken) {
      deliverRef.current?.({ ok: false, error: "Not connected yet — please wait a moment." });
      return;
    }
    void emitAck<{
      ok: boolean;
      itemId?: string;
      error?: string;
      code?: string;
    }>(socket, "demo:prompt", { demoId: id, playerToken, prompt: promptRaw }).then(
      (ack) => {
        if (ack.ok && typeof ack.itemId === "string") {
          deliverRef.current?.(ack);
        } else {
          deliverRef.current?.({
            ok: false,
            error: ack.error ?? "Something went wrong — please try again.",
          });
        }
      },
      () => {
        deliverRef.current?.({
          ok: false,
          error: "Something went wrong — please try again.",
        });
      },
    );
  };

  function exit(): void {
    const socket = socketRef.current;
    leftRef.current = true;
    const playerToken = readStoredPlayer()?.playerToken;
    clearStoredPlayer();
    if (socket?.connected) {
      // Fire-and-forget by design — the farewell screen renders immediately.
      socket.emit("demo:leave", { demoId: id, ...(playerToken ? { playerToken } : {}) });
      socket.disconnect();
    }
    setView({ kind: "left" });
  }

  if (view.kind === "joined") {
    return (
      <main className="cc-main">
        <h1>Your greeting card</h1>
        {/* PromptBar FIRST, card below — the real game's build-screen order
            (join-client renders the PromptBar above the card stage).
            PromptBar is store-free: THIS parent owns the socket wiring —
            submitRef emits demo:prompt, the ack flows back through
            deliverRef so the bar shows busy/error/clear states. */}
        <PromptBar
          wiring={{ submitRef, deliverRef } satisfies PromptBarWiring}
          onSubmitted={(itemId) => {
            // Accepted → reserve a "drawing…" chip until sticker:ready.
            setPending((p) => (p.includes(itemId) ? p : [...p, itemId]));
          }}
        />
        <DemoCard
          greeting={view.greeting}
          stickers={view.stickers}
          pending={pending.map((itemId) => ({ itemId }))}
        />
        <p className="cc-hint" role="status">
          Add up to 5 AI stickers — 6 words max each, one every few seconds.
        </p>
        <div className="cc-btn-row">
          <button type="button" className="cc-btn cc-btn-primary" onClick={exit}>
            Exit
          </button>
        </div>
      </main>
    );
  }

  if (view.kind === "full") {
    return (
      <main className="cc-main">
        <p role="alert" className="cc-error">
          Demo is full (5 players max) — try again in a moment.
        </p>
      </main>
    );
  }

  if (view.kind === "left") {
    return (
      <main className="cc-main">
        <p className="cc-hint" role="status">
          Thanks for playing! 🎉 You&apos;ve left the demo — you can close this page.
        </p>
      </main>
    );
  }

  if (view.kind === "ended") {
    return (
      <main className="cc-main">
        <p className="cc-hint" role="status">
          Thanks for playing! 🎉 The demo has ended — you can close this page.
        </p>
      </main>
    );
  }

  if (view.kind === "joining") {
    return (
      <main className="cc-main">
        <p className="cc-hint" role="status">
          Joining the demo…
        </p>
      </main>
    );
  }

  // unknown_demo / connect_error / ack timeout → the demo is gone.
  return (
    <main className="cc-main">
      <p role="alert" className="cc-error">
        This demo has ended — ask your host for a fresh link.
      </p>
    </main>
  );
}
