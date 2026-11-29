"use client";

/**
 * Root hub — three destinations: host (/gm), join (via the team's QR code,
 * which carries the per-team token — no join form here), and the presenter
 * view (/present/{code}) for the big screen.
 */

import { useRouter } from "next/navigation";
import { useState } from "react";

export default function Page() {
  const router = useRouter();
  const [code, setCode] = useState("");

  return (
    <main className="cc-main">
      <h1>Card Crafters</h1>

      <section className="cc-card" aria-label="host a game">
        <h2>Host a game</h2>
        <p className="cc-hint">Set up teams, prompts, and the big screen.</p>
        <div className="cc-btn-row">
          <a className="cc-btn cc-btn-primary" href="/gm">
            Host a game
          </a>
        </div>
      </section>

      <section className="cc-card" aria-label="join your team">
        <h2>Join your team</h2>
        <p className="cc-hint">
          Scan your team&apos;s QR code with your phone camera.
        </p>
      </section>

      <section className="cc-card" aria-label="big screen">
        <h2>Big screen</h2>
        <p className="cc-hint">Enter the game code shown on the presenter link.</p>
        <form
          className="cc-btn-row"
          onSubmit={(event) => {
            event.preventDefault();
            const trimmed = code.trim();
            if (trimmed) router.push(`/present/${trimmed.toUpperCase()}`);
          }}
        >
          <label>
            Game code
            <input
              value={code}
              maxLength={10}
              placeholder="GAME CODE"
              onChange={(event) => setCode(event.target.value)}
            />
          </label>
          <button
            type="submit"
            className="cc-btn cc-btn-primary"
            disabled={!code.trim()}
          >
            Open presenter view
          </button>
        </form>
      </section>
    </main>
  );
}
