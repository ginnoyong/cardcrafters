"use client";

/**
 * GM password login (Step 5).
 *
 * The raw-http server (apps/web/server.ts) redirects any unauthenticated /gm
 * page to /gm/login?next=<original path> when GM_PASSWORD is set. This page
 * posts the password to /api/gm/login, which acks:
 *   - { ok: true } + a Set-Cookie cc_gm_auth header on a correct password,
 *   - 401 { ok: false, error: "wrong_password" } otherwise,
 *   - { ok: true, disabled: true } when GM_PASSWORD is unset (auth disabled —
 *     proceed to /gm anyway).
 *
 * The `next` round-trip is open-redirect-guarded: only same-site /gm paths
 * are honoured (a bare "/gm" is used otherwise).
 */

import { useState } from "react";

export default function GmLoginPage() {
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function login(): Promise<void> {
    if (busy) return;
    setError(null);
    setBusy(true);
    try {
      const res = await fetch("/api/gm/login", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ password }),
      });
      if (res.status === 401) {
        setError("Wrong password.");
        return;
      }
      if (!res.ok) {
        const body = (await res.json().catch(() => ({}))) as { error?: string };
        setError(body.error ?? `Login failed (HTTP ${res.status}).`);
        return;
      }
      // ok — either a real login or auth disabled ({ ok, disabled: true }).
      // Honour ?next= ONLY for same-site /gm paths (open-redirect guard);
      // anything else (absolute URLs, "//host", non-/gm paths) falls back
      // to the console root.
      const next = new URLSearchParams(window.location.search).get("next");
      window.location.href = next !== null && next.startsWith("/gm") ? next : "/gm";
    } catch {
      setError("Could not reach the server — please try again.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="cc-main">
      <h1>Game Master login</h1>
      {error ? (
        <p role="alert" className="cc-error">
          {error}
        </p>
      ) : null}
      <form
        className="cc-card cc-setup"
        onSubmit={(e) => {
          e.preventDefault();
          void login();
        }}
      >
        <label htmlFor="gm-password">
          Password
          <input
            id="gm-password"
            type="password"
            value={password}
            required
            autoComplete="current-password"
            onChange={(e) => setPassword(e.target.value)}
          />
        </label>
        <button type="submit" className="cc-btn cc-btn-primary" disabled={busy}>
          {busy ? "Logging in…" : "Log in"}
        </button>
        <p className="cc-hint">Enter the GM password to open the console.</p>
      </form>
    </main>
  );
}
