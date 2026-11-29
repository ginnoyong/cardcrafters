"use client";

/**
 * Demo player client — the ONLY screen a demo player ever sees.
 *
 * Flow:
 *   1. On mount: connect to the /demo namespace and emit `demo:join`
 *      { demoId, playerToken? } — the token comes from localStorage
 *      (cc_demo_player) and is only replayed when it matches THIS demo
 *      (rejoin → same slot, same greeting, 60 s disconnect grace).
 *   2. On ok: persist { demoId, playerToken } and show ONE greeting-card
 *      view: the AI-generated greeting text + a single "Exit" button.
 *      NO timer, NO scoring, NO judging, NO standings — nothing else.
 *   3. Exit → `demo:leave` (fire-and-forget), clear the stored token,
 *      disconnect, show a farewell screen.
 *   4. The same farewell renders on `demo:ended` (GM ended the demo),
 *      `unknown_demo` / connect_error (demos are in-memory — they do not
 *      survive a server restart), and a dedicated message for `demo_full`.
 */

import { useEffect, useRef, useState } from "react";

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
  | { kind: "joined"; greeting: string }
  | { kind: "left" }
  | { kind: "ended" }
  | { kind: "full" }
  | { kind: "unknown" }
  | { kind: "error" };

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
  const socketRef = useRef<ReturnType<typeof createDemoSocket> | null>(null);
  const leftRef = useRef(false);

  useEffect(() => {
    const socket = createDemoSocket();
    socketRef.current = socket;

    const offs: Array<() => void> = [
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
          greeting?: string;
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
          setView({ kind: "joined", greeting: ack.greeting });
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
        <section className="cc-card cc-greeting-card" aria-label="your greeting card">
          <h1>Your greeting card</h1>
          <p className="cc-greeting">“{view.greeting}”</p>
          <div className="cc-btn-row">
            <button type="button" className="cc-btn cc-btn-primary" onClick={exit}>
              Exit
            </button>
          </div>
        </section>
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
