"use client";

/**
 * GM console — landing (create game) + live game control.
 *
 * Flow:
 *   1. Team count (1–10) + REQUIRED theme → POST /api/games. The SERVER sets
 *      the theme and auto-generates each team's greeting (the console never
 *      emits gm:setTheme).
 *   2. Console: one vertical card per team — header (name + label badge), the
 *      generated greeting (inline edit + regenerate) and a button row
 *      [Edit] [Regenerate] [Show QR]. "Show QR" toggles a single-QR accordion
 *      (only one team's QR area is open at a time; all QR areas render in the
 *      DOM so print can reveal every one via CSS). The roster ("N joined" +
 *      green dots + kick buttons) sits BELOW the card in a hairline-bordered
 *      section.
 *   3. A single "Start building" button between the team cards and the live
 *      card previews emits gm:approveGreetings once every team's greeting is
 *      ready; after BUILD starts it disappears.
 *   4. Greeting text reaches the console via sync:full (buildSyncFull now
 *      carries teams[].greeting) and live via `greeting:updated`.
 *   5. Resume: /gm?code=CODE reloads the console for an existing game
 *      (tokens + greetings come back via /api/games/:code?full=1 AND the
 *      join-time sync:full snapshot).
 *   6. Live previews: below the team cards, one read-only CardCanvas
 *      mini per team fed by the store (GREETINGS: greeting + empty canvas;
 *      BUILD: live item:pending/ready + layout:updated updates — the GM's
 *      socket joins every team room, so team-room events land here).
 *
 * GM auth IS knowing the game code (party-game trade-off, see ws/auth.ts).
 */

import { useCallback, useEffect, useRef, useState, type CSSProperties } from "react";
import dynamic from "next/dynamic";
import QRCode from "qrcode";

import {
  DEFAULT_CARD_RATIO_H,
  DEFAULT_CARD_RATIO_W,
  MAX_DEMO_PLAYERS,
  MAX_TEAMS,
  PHASE,
} from "@cardcrafters/shared";

import { PeoplesChoiceBanner, StandingsList, WinnerBanner, teamLabel } from "@/components/Standings";
import TeamJudgeCard, { JudgeScoreChip } from "@/components/TeamJudgeCard";
import TeamMiniCanvas from "@/components/TeamMiniCanvas";
import { compareTeamLabels, sortByTeamLabel } from "@/lib/team-label-sort";
import { minutesToSeconds } from "@/lib/timers";
import {
  createDemoSocket,
  createGameSocket,
  emitAck,
  friendlyJoinError,
  joinPayload,
  onEvent,
  type AckResult,
} from "@/lib/socket";
// Client-only: react-konva throws at module load under Next's bundled React
// (version check) — never evaluate it during SSR/prerender.
const CardCanvas = dynamic(() => import("@/components/player/CardCanvas"), {
  ssr: false,
  loading: () => <div className="cc-canvas-wrap">Loading canvas…</div>,
});
import {
  GameStoreProvider,
  phaseLabel,
  useGameStore,
  type ClientTeam,
  type SyncFullEvent,
} from "@/lib/store";

interface TeamSetup {
  id: string;
  name: string;
  label: string;
  joinToken: string;
  montageStatus?: "generating" | "ready" | "fallback" | null;
  montageImageUrl?: string | null;
  /** The EXACT image-model prompt the accumulator sent (GM-only intel). */
  montagePromptText?: string | null;
}

interface CreatedGame {
  code: string;
  teams: TeamSetup[];
}

/** Result shape for greeting mutations (ack passthrough). */
interface GreetingMutationResult {
  ok: boolean;
  error?: string;
}

// ---------------------------------------------------------------------------
// Small presentational bits
// ---------------------------------------------------------------------------

function ConnectionDot({ connected }: { connected: boolean }) {
  return (
    <span className="cc-dot" role="status" aria-label={connected ? "connected" : "disconnected"}>
      {connected ? "● connected" : "○ connecting…"}
    </span>
  );
}

/**
 * Log out of the GM password session: clears the cc_gm_auth cookie via the
 * raw-http logout route, then reloads onto the login page. Rendered small /
 * subtle — in the landing setup card AND the Console header (cc-header).
 */
async function gmLogout(): Promise<void> {
  try {
    await fetch("/api/gm/logout", { method: "POST" });
  } catch {
    // Clearing the cookie is server-side; even on failure, bouncing to the
    // login page is the safe landing (the gate will re-trigger if still authed).
  }
  window.location.href = "/gm/login";
}

function GmLogoutButton() {
  return (
    <button
      type="button"
      className="cc-btn cc-btn-small"
      onClick={() => void gmLogout()}
      aria-label="Log out of the GM console"
    >
      Log out
    </button>
  );
}

// ---------------------------------------------------------------------------
// Demo mode: QR + link panel for the in-memory greeting-card demo rooms.
// The GM subscribes to the demo room on the /demo namespace (demo:gm) to
// show a live joined-count; "End demo" tears the room down and closes the
// panel — players get the farewell and slots free up.
// ---------------------------------------------------------------------------

function DemoPanel({ demoId, onClose }: { demoId: string; onClose: () => void }) {
  const [joined, setJoined] = useState(0);
  const [qr, setQr] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  // The demo:gm subscription was rejected (room gone / GM login required) —
  // the panel degrades to a notice; QR/End are hidden, Close stays available.
  const [rejected, setRejected] = useState(false);
  // QR generation failure + retry (attempt counter bumps the QR effect deps).
  const [qrError, setQrError] = useState(false);
  const [qrAttempt, setQrAttempt] = useState(0);
  // demo:gm ack timeout: show an error line + Retry (re-emits demo:gm).
  const [ackError, setAckError] = useState(false);
  const [ackAttempt, setAckAttempt] = useState(0);
  const socketRef = useRef<ReturnType<typeof createDemoSocket> | null>(null);
  // The GM page is client-only past the landing gate — window is safe here.
  const joinUrl = `${window.location.origin}/demo/${demoId}`;

  // QR — exact same pattern as the per-team join QRs above. A generation
  // failure surfaces an error line + Retry (bumping the attempt counter
  // re-runs this effect); the in-flight state stays "Generating QR…".
  useEffect(() => {
    let alive = true;
    setQrError(false);
    QRCode.toDataURL(joinUrl, { width: 240, margin: 1 })
      .then((url) => {
        if (alive) setQr(url);
      })
      .catch(() => {
        if (alive) {
          setQr(null);
          setQrError(true);
        }
      });
    return () => {
      alive = false;
    };
  }, [joinUrl, qrAttempt]);

  // Live player count: subscribe to the demo room; the demo:gm ack carries
  // the count too, demo:state keeps it live as players join/leave. The ack
  // can settle after cleanup (slow server / fast unmount) — every setState
  // below is guarded by the `alive` flag (same pattern as the QR effect).
  useEffect(() => {
    let alive = true;
    setAckError(false);
    const socket = createDemoSocket();
    socketRef.current = socket;
    socket.connect();
    const offState = onEvent<{ demoId: string; joined: number; capacity: number }>(
      socket,
      "demo:state",
      (p) => {
        if (p.demoId === demoId) setJoined(p.joined);
      },
    );
    // The real game's build phase ends every live demo at once — the server
    // emits demo:ended per room; THIS panel then shows the ended state.
    const offEnded = onEvent<{ demoId: string }>(socket, "demo:ended", (p) => {
      if (p.demoId === demoId) setRejected(true);
    });
    void emitAck<{ ok: boolean; playerCount?: number; capacity?: number }>(
      socket,
      "demo:gm",
      { demoId },
    )
      .then((res) => {
        if (!alive) return;
        if (res.ok && typeof res.playerCount === "number") setJoined(res.playerCount);
        else if (!res.ok) setRejected(true); // dead panel otherwise — show the notice
      })
      .catch(() => {
        // Ack timeout — leave the panel open; show the error line + Retry.
        if (alive) setAckError(true);
      });
    return () => {
      alive = false;
      offState();
      offEnded();
      socket.disconnect();
      socketRef.current = null;
    };
  }, [demoId, ackAttempt]);

  const copy = useCallback(() => {
    void navigator.clipboard.writeText(joinUrl).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    });
  }, [joinUrl]);

  async function endDemo(): Promise<void> {
    const socket = socketRef.current;
    if (!socket) return;
    try {
      // demo:end is GM-only on the same socket that joined the room.
      const ack = await emitAck<{ ok: boolean }>(socket, "demo:end", { demoId });
      if (ack.ok) onClose();
    } catch {
      // Ack timeout — leave the panel open so the GM can retry.
    }
  }

  if (rejected) {
    return (
      <section className="cc-card" aria-label="demo mode">
        <h2>▶ Demo mode</h2>
        <p className="cc-hint" aria-live="polite">
          This demo has ended.
        </p>
        <div className="cc-btn-row">
          <button type="button" className="cc-btn" onClick={onClose}>
            Close
          </button>
        </div>
      </section>
    );
  }

  return (
    <section className="cc-card" aria-label="demo mode">
      <h2>▶ Demo mode</h2>
      <div className="cc-qr-area is-active">
        {qr ? (
          // eslint-disable-next-line @next/next/no-img-element
          <img src={qr} alt={`QR code for the demo join link ${joinUrl}`} />
        ) : qrError ? (
          <>
            <p role="alert" className="cc-error">
              Could not generate the QR code.
            </p>
            <button
              type="button"
              className="cc-btn cc-btn-small"
              onClick={() => setQrAttempt((n) => n + 1)}
            >
              Retry
            </button>
          </>
        ) : (
          <div className="cc-qr-placeholder">Generating QR…</div>
        )}
      </div>
      <p className="cc-join-url">{joinUrl}</p>
      <div className="cc-btn-row">
        <button
          type="button"
          className="cc-btn cc-btn-copy"
          onClick={copy}
          aria-label="copy demo join link"
        >
          {copied ? "Copied ✓" : "Copy link"}
        </button>
      </div>
      <p className="cc-hint" aria-live="polite">
        {joined} of {MAX_DEMO_PLAYERS} joined
      </p>
      {ackError ? (
        <>
          <p role="alert" className="cc-error">
            Lost contact with the demo room.
          </p>
          <div className="cc-btn-row">
            <button
              type="button"
              className="cc-btn cc-btn-small"
              onClick={() => setAckAttempt((n) => n + 1)}
            >
              Retry
            </button>
          </div>
        </>
      ) : null}
      <p className="cc-hint">
        Players scan the QR or open the link — each gets one AI-generated greeting card. No timers,
        no scoring, no judging.
      </p>
      <div className="cc-btn-row">
        <button type="button" className="cc-btn cc-btn-primary" onClick={() => void endDemo()}>
          End demo
        </button>
      </div>
    </section>
  );
}

function PhaseBadge({ phase, round }: { phase: string | null; round: number | null }) {
  // Phase color tie-in: BUILD sage / SCORING ochre / JUDGING plum (mirrors
  // the phase-transition button colours; .cc-badge-* in globals.css).
  const badgeClass =
    phase === PHASE.BUILD
      ? "cc-badge cc-badge-build"
      : phase === PHASE.SCORING
        ? "cc-badge cc-badge-score"
        : phase === PHASE.JUDGING
          ? "cc-badge cc-badge-judge"
          : "cc-badge";
  return (
    <span
      className={badgeClass}
      aria-label={`phase ${phaseLabel(phase)}, round ${round ?? "unknown"}`}
    >
      {phaseLabel(phase)} · round {round ?? "—"}
    </span>
  );
}

/** Human label for a configured phase timer: 600 → "10 min", 0 → "no limit". */
function timerLabel(seconds: number | null): string | null {
  if (seconds === null) return null;
  if (seconds === 0) return "no limit";
  const minutes = seconds / 60;
  return Number.isInteger(minutes) ? `${minutes} min` : `${seconds}s`;
}

/** Configured-timer badge — 0 (or absent) renders "no limit" (manual stop). */
function TimerBadge({ label, seconds }: { label: string; seconds: number | null }) {
  const text = timerLabel(seconds);
  if (!text) return null;
  return (
    <span className="cc-badge" aria-label={`${label} timer ${text}`}>
      ⏱ {label}: {text}
    </span>
  );
}

// ---------------------------------------------------------------------------
// One vertical team card: header, greeting (with inline edit + regenerate),
// a [Edit] [Regenerate] [Show QR] button row and a conditional QR area
// (single-QR accordion owned by the Console via qrActive/onToggleQr).
// The roster ("N joined" + one green dot per player + kick buttons) renders
// below the card, inside the same grid cell wrapper.
// ---------------------------------------------------------------------------

function TeamCard({
  team,
  joinUrl,
  greetingText,
  members,
  qrActive,
  onToggleQr,
  onKick,
  onEditGreeting,
  onRegenGreeting,
}: {
  team: TeamSetup;
  joinUrl: string;
  greetingText: string;
  members: Array<{ id: string; nickname: string; connected: boolean }>;
  qrActive: boolean;
  onToggleQr: () => void;
  onKick: (playerId: string) => void;
  onEditGreeting: (teamId: string, text: string) => Promise<GreetingMutationResult>;
  onRegenGreeting: (teamId: string) => Promise<GreetingMutationResult>;
}) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState("");
  const [regenBusy, setRegenBusy] = useState(false);
  // Prompt transparency accordion: collapsed by default, per-card.
  const [showPrompt, setShowPrompt] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [qr, setQr] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  // Roster density: large rosters collapse by default (≤3 members stay open).
  // The user's explicit toggle overrides the derived default (null = follow
  // the default). The default is DERIVED from the live members.length —
  // rosters start EMPTY in the normal flow, so a mount-time capture
  // (useState(members.length <= 3)) never collapsed once players joined later.
  const [rosterOverride, setRosterOverride] = useState<boolean | null>(null);
  const showRoster = rosterOverride ?? members.length <= 3;

  useEffect(() => {
    let alive = true;
    QRCode.toDataURL(joinUrl, { width: 240, margin: 1 })
      .then((url) => {
        if (alive) setQr(url);
      })
      .catch(() => {
        if (alive) setQr(null);
      });
    return () => {
      alive = false;
    };
  }, [joinUrl]);

  const copy = useCallback(() => {
    void navigator.clipboard.writeText(joinUrl).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    });
  }, [joinUrl]);

  function startEditing(): void {
    setDraft(greetingText);
    setError(null);
    setEditing(true);
  }

  async function save(): Promise<void> {
    const text = draft.trim();
    if (text.length === 0) {
      setError("Greeting text can't be empty.");
      return;
    }
    setError(null);
    const res = await onEditGreeting(team.id, text);
    if (!res.ok) {
      setError(res.error ?? "Could not save the greeting.");
      return;
    }
    setEditing(false);
  }

  async function regenerate(): Promise<void> {
    setError(null);
    setRegenBusy(true);
    try {
      const res = await onRegenGreeting(team.id);
      if (!res.ok) setError(res.error ?? "Could not regenerate.");
    } finally {
      setRegenBusy(false);
    }
  }

  return (
    <div className="cc-team" aria-label={`team ${team.label} card`}>
      <div className="cc-card cc-team-card">
        {/* Header — open identity ("Team A"): the cards were built openly
            in front of the room; real team names stay GM-only. */}
        <h3 className="cc-team-name">Team {team.label}</h3>

        {/* Greeting text (or the generating placeholder). */}
        {regenBusy ? (
          <p className="cc-greeting cc-shimmer" aria-live="polite">
            Rolling a fresh greeting…
          </p>
        ) : greetingText ? (
          <p className="cc-greeting" aria-live="polite">
            “{greetingText}”
          </p>
        ) : (
          <p className="cc-greeting cc-shimmer" aria-live="polite">
            Writing the first draft…
          </p>
        )}

        {/* Prompt transparency: the EXACT image-model prompt the accumulator
            sent for this team's poster, collapsible so it doesn't crowd the
            card. Visible whenever a prompt is known — regardless of montage
            status (including fallback, where the prompt explains what was
            attempted). */}
        {team.montagePromptText ? (
          <>
            <button
              type="button"
              className="cc-btn cc-btn-small"
              aria-expanded={showPrompt}
              aria-controls={`montage-prompt-${team.id}`}
              onClick={() => setShowPrompt((v) => !v)}
            >
              {showPrompt ? "Hide prompt" : "View prompt"}
            </button>
            {showPrompt ? (
              <pre id={`montage-prompt-${team.id}`} className="cc-prompt-view">
                {team.montagePromptText}
              </pre>
            ) : null}
          </>
        ) : null}

        {/* Inline edit flow (textarea + Save/Cancel) while editing. */}
        {editing ? (
          <div className="cc-edit-block">
            <label htmlFor={`greet-${team.id}`}>
              Greeting text (max 60 characters)
              <textarea
                id={`greet-${team.id}`}
                value={draft}
                maxLength={60}
                rows={2}
                onChange={(e) => setDraft(e.target.value)}
              />
            </label>
            <div className="cc-btn-row">
              <button type="button" className="cc-btn cc-btn-primary cc-btn-small" onClick={() => void save()}>
                Save
              </button>
              <button
                type="button"
                className="cc-btn cc-btn-small"
                onClick={() => {
                  setEditing(false);
                  setError(null);
                }}
              >
                Cancel
              </button>
            </div>
          </div>
        ) : null}

        {error ? (
          <p role="alert" className="cc-error">
            {error}
          </p>
        ) : null}

        {/* Button row: greeting actions + the single-QR accordion toggle. */}
        <div className="cc-btn-row">
          <button type="button" className="cc-btn cc-btn-small" onClick={startEditing}>
            Edit
          </button>
          <button
            type="button"
            className="cc-btn cc-btn-small"
            disabled={regenBusy}
            onClick={() => void regenerate()}
          >
            {regenBusy ? "Regenerating…" : "Regenerate"}
          </button>
          <button
            type="button"
            className="cc-btn cc-btn-small"
            aria-expanded={qrActive}
            aria-pressed={qrActive}
            aria-label={
              qrActive ? `hide QR code for Team ${team.label}` : `show QR code for Team ${team.label}`
            }
            onClick={onToggleQr}
          >
            {qrActive ? "Hide QR" : "Show QR"}
          </button>
        </div>

        {/* QR area — single-QR accordion. ALWAYS rendered in the DOM (data-URLs
            are cheap) so @media print can reveal every one via CSS; on screen
            only the active one (qrTeamId === team.id) is displayed, so cards
            stay short with no truncation. */}
        <div
          className={`cc-qr-area${qrActive ? " is-active" : ""}`}
          data-qr-active={qrActive ? "true" : "false"}
        >
          {qr ? (
            // eslint-disable-next-line @next/next/no-img-element
            <img src={qr} alt={`QR code to join Team ${team.label}`} width={190} height={190} />
          ) : (
            <div className="cc-qr-placeholder" aria-hidden="true" />
          )}
          <p className="cc-join-url">{joinUrl}</p>
          <button
            type="button"
            className="cc-btn cc-btn-copy"
            onClick={copy}
            aria-label={`copy join link for Team ${team.label}`}
          >
            {copied ? "Copied ✓" : "Copy link"}
          </button>
        </div>
      </div>

      {/* Roster lives BELOW the card: "{n} joined" plus one filled green dot
          per actual player, with a compact Kick button per member. Data flow
          unchanged. */}
      <div className="cc-roster" aria-label={`team ${team.label} roster`}>
        <p className="cc-hint" aria-label={`team ${team.label} join status`}>
          {members.length} joined
        </p>
        {members.length > 3 ? (
          <button
            type="button"
            className="cc-btn cc-btn-small"
            aria-expanded={showRoster}
            aria-controls={`roster-${team.id}`}
            onClick={() => setRosterOverride(!showRoster)}
          >
            {showRoster ? "Hide players" : `Show players (${members.length})`}
          </button>
        ) : null}
        {members.length === 0 ? (
          <p className="cc-hint">Nobody yet — share the QR!</p>
        ) : showRoster || members.length <= 3 ? (
          <ul id={`roster-${team.id}`} className="cc-player-list">
            {members.map((m) => (
              <li key={m.id}>
                <span className="cc-dot-chip is-in" aria-hidden="true" />
                {m.nickname}
                <button
                  type="button"
                  className="cc-btn cc-btn-small"
                  aria-label={`kick ${m.nickname}`}
                  onClick={() => onKick(m.id)}
                >
                  Kick
                </button>
              </li>
            ))}
          </ul>
        ) : null}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Winner reveal card: the WINNING team's AI-montage poster inside the results
// banner block — centered at 2× the standard hero width (~960px wrapper; the
// poster box itself locks to the game's card ratio and shares the CardCanvas
// 70vh height cap so both faces render identically sized). Poster face first
// with a warm ochre sparkle overlay (.cc-winner-sparkle, pure CSS — no JS
// particles; multiply-blended deep-gold glints that read on the light theme); click/Enter/Space flips to the sticker CardCanvas (the winning
// team's items/layout/greeting — TeamJudgeCard pattern, aria-pressed, NO 3D
// modal). Without a ready poster the composed CardCanvas renders statically
// (no flip, no sparkle — nothing to twinkle on).
// ---------------------------------------------------------------------------

function WinnerRevealCard({
  team,
  cardRatioW = DEFAULT_CARD_RATIO_W,
  cardRatioH = DEFAULT_CARD_RATIO_H,
}: {
  team: ClientTeam;
  cardRatioW?: number;
  cardRatioH?: number;
}) {
  // Flip state: false = the AI-montage poster (with sparkle), true = the
  // composed sticker CardCanvas.
  const [flipped, setFlipped] = useState(false);

  const readyCount = team.items.filter((i) => i.status === "ready").length;
  const posterReady = team.montageStatus === "ready" && !!team.montageImageUrl;

  if (!posterReady) {
    return (
      <div className="cc-winner-card" aria-label={`the winning card by Team ${team.label}`}>
        <CardCanvas
          items={team.items}
          layout={team.layout}
          greeting={team.greeting.text}
          cardRatioW={cardRatioW}
          cardRatioH={cardRatioH}
          building={false}
          ariaLabel={`Team ${team.label}'s winning card — ${readyCount} stickers placed`}
        />
      </div>
    );
  }

  return (
    <div className="cc-winner-card">
      <div
        role="button"
        tabIndex={0}
        aria-pressed={flipped}
        aria-label={
          flipped
            ? "show AI montage version of the winning card"
            : "show sticker version of the winning card"
        }
        data-testid="gm-winner-flip"
        onClick={() => setFlipped((v) => !v)}
        onKeyDown={(e) => {
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            setFlipped((v) => !v);
          }
        }}
      >
        {/* BOTH faces stay mounted; CSS-`display` toggle (same fix as
            TeamMiniCanvas — conditional remount of CardCanvas per flip
            rendered a blank 0-sized Konva stage). */}
        <div style={{ display: flipped ? "none" : undefined }}>
          <div
            className="cc-montage cc-winner-sparkle"
            style={{
              aspectRatio: `${cardRatioW} / ${cardRatioH}`,
              "--card-ratio-w": cardRatioW,
              "--card-ratio-h": cardRatioH,
            } as CSSProperties}
            aria-label={`winning poster for Team ${team.label}`}
          >
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img
              src={team.montageImageUrl ?? ""}
              alt={`Winning poster by Team ${team.label}`}
              className="cc-montage-img"
            />
          </div>
        </div>
        <div style={{ display: flipped ? undefined : "none" }}>
          <CardCanvas
            items={team.items}
            layout={team.layout}
            greeting={team.greeting.text}
            cardRatioW={cardRatioW}
            cardRatioH={cardRatioH}
            resizeSignal={flipped}
            building={false}
            ariaLabel={`Team ${team.label}'s winning sticker card — ${readyCount} stickers placed`}
          />
        </div>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Console (post-creation view) — socket + store wiring
// ---------------------------------------------------------------------------

function Console({ game }: { game: CreatedGame }) {
  const { snapshot, dispatch } = useGameStore();
  const [actionError, setActionError] = useState<string | null>(null);
  const [connected, setConnected] = useState(false);
  // Persistent reconnect banner (ITEM: connection-lost UX): true only after a
  // successful connect that then dropped; cleared on the next reconnect.
  const [connectionLost, setConnectionLost] = useState(false);
  const everConnectedRef = useRef(false);
  // Single-QR accordion: the one team whose QR area is open (null = all closed).
  const [qrTeamId, setQrTeamId] = useState<string | null>(null);
  // Final polish window: set by the GM-only `montage:started` heads-up (emitted
  // just before the preScoring hook runs) and cleared by `scoring:started`.
  const [polishing, setPolishing] = useState(false);
  const socketRef = useRef<ReturnType<typeof createGameSocket> | null>(null);
  // REVEAL: "Show results" busy flag — blocks double-clicks while the
  // gmAction ack is in flight (the phase change unmounts the button on
  // success, but a second click before the ack could double-advance).
  const [revealingResults, setRevealingResults] = useState(false);
  // BUILD/SCORING: "+1 min" timer-extension busy flag (same pattern).
  const [extendingTimer, setExtendingTimer] = useState(false);

  /** Core ack emitter — returns the result without touching the banner. */
  const emitGm = useCallback(
    async (event: string, payload: Record<string, unknown>): Promise<GreetingMutationResult> => {
      try {
        const socket = socketRef.current;
        if (!socket) return { ok: false, error: "Not connected yet." };
        const ack: AckResult = await emitAck<AckResult>(socket, event, payload);
        if (!ack.ok) return { ok: false, error: ack.error ?? "Action failed." };
        return { ok: true };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : "Action failed." };
      }
    },
    [],
  );

  /** Generic GM action with ack — errors surface once, in the banner. */
  const gmAction = useCallback(
    async (event: string, payload: Record<string, unknown>): Promise<GreetingMutationResult> => {
      setActionError(null);
      const res = await emitGm(event, payload);
      if (!res.ok) setActionError(res.error ?? "Action failed.");
      return res;
    },
    [emitGm],
  );

  // Socket lifecycle: connect, join as GM, feed every event into the store.
  useEffect(() => {
    const socket = createGameSocket({ role: "gm", gameCode: game.code });
    socketRef.current = socket;
    const unsubscribers: Array<() => void> = [];
    // The join ack can settle after the effect's cleanup (slow server /
    // fast unmount) — the ack handlers below are guarded so no setState
    // fires after unmount (same pattern as DemoPanel's alive flag).
    let joinAckAlive = true;

    socket.on("connect", () => {
      void emitAck<AckResult>(socket, "join", joinPayload({ role: "gm", joinToken: game.code }))
        .then((ack) => {
          if (!joinAckAlive) return;
          if (!ack.ok) setActionError(friendlyJoinError(ack.error));
          else {
            setConnected(true);
            everConnectedRef.current = true;
            setConnectionLost(false);
          }
        })
        .catch((err: unknown) => {
          if (!joinAckAlive) return;
          setActionError(friendlyJoinError(err instanceof Error ? err.message : undefined));
        });
    });

    // Drop the dot to "connecting" and raise the reconnect banner — but only
    // once the console HAS been connected (a never-connected drop is just the
    // initial connecting state, not a lost session).
    socket.on("disconnect", () => {
      setConnected(false);
      if (everConnectedRef.current) setConnectionLost(true);
    });

    unsubscribers.push(
      onEvent<SyncFullEvent>(socket, "sync:full", (payload) => {
        dispatch({ type: "sync:full", snapshot: payload });
      }),
      onEvent<Record<string, unknown>>(socket, "phaseChanged", (payload) =>
        dispatch({ type: "phaseChanged", payload }),
      ),
      onEvent<{ playerId: string; nickname: string; teamId: string }>(
        socket,
        "player:joined",
        (p) => dispatch({ type: "playerJoined", playerId: p.playerId, nickname: p.nickname, teamId: p.teamId }),
      ),
      onEvent<{ playerId: string; reason?: string }>(socket, "player:left", (p) =>
        dispatch({ type: "playerLeft", playerId: p.playerId, kicked: p.reason === "kick" }),
      ),
      // Live greeting updates (edits, regens, background generation).
      onEvent<{ teamId: string; text: string; status: string; round?: number }>(
        socket,
        "greeting:updated",
        (p) => dispatch({ type: "greetingUpdated", teamId: p.teamId, text: p.text, status: p.status, round: p.round }),
      ),
      // Build-phase events (GM joins every team room, so team-room broadcasts
      // land here; owner-only item:rejected / item:failed never reach the GM
      // but the dispatch is harmless). NO mySubmitted — the GM never submits.
      onEvent<Record<string, unknown>>(socket, "item:pending", (payload) =>
        dispatch({ type: "itemPending", payload }),
      ),
      onEvent<Record<string, unknown>>(socket, "item:ready", (payload) =>
        dispatch({ type: "itemReady", payload }),
      ),
      onEvent<Record<string, unknown>>(socket, "layout:updated", (payload) =>
        dispatch({ type: "layoutUpdated", payload }),
      ),
      onEvent<Record<string, unknown>>(socket, "item:rejected", (payload) =>
        dispatch({ type: "itemRejected", payload }),
      ),
      onEvent<Record<string, unknown>>(socket, "item:failed", (payload) =>
        dispatch({ type: "itemFailed", payload }),
      ),
      // Team broadcast when an item goes REJECTED/FAILED — the console's mini
      // canvas drops the pending placeholder (the rejection reason itself is
      // owner-only intel and never reaches the GM live).
      onEvent<Record<string, unknown>>(socket, "item:withdrawn", (payload) =>
        dispatch({ type: "itemWithdrawn", payload }),
      ),
      // Montage (poster) accumulator — live status per team. The GM sees the
      // composed card with a small "Generating poster…" indicator while the
      // accumulator runs, then either the finished poster image (ready) or
      // the composed card again (fallback).
      onEvent<Record<string, unknown>>(socket, "montage:generating", (payload) =>
        dispatch({ type: "montageGenerating", payload }),
      ),
      onEvent<Record<string, unknown>>(socket, "montage:updated", (payload) =>
        dispatch({ type: "montageUpdated", payload }),
      ),
      // -------------------------------------------------------------------
      // Scoring-phase events. The GM's scoring:started carries the FULL
      // card→team mapping (moderation duty); scores:update carries the
      // anonymous running averages; winnerAnnounced carries the pick +
      // public standings for the results banner.
      // -------------------------------------------------------------------
      // Final polish heads-up: the montage pass runs between this and
      // scoring:started (the hub's preScoring window).
      onEvent(socket, "montage:started", () => setPolishing(true)),
      onEvent<Record<string, unknown>>(socket, "scoring:started", (payload) => {
        setPolishing(false);
        dispatch({ type: "scoringStarted", payload });
      }),
      onEvent<Record<string, unknown>>(socket, "scores:update", (payload) =>
        dispatch({ type: "scoresUpdated", payload }),
      ),
      onEvent<Record<string, unknown>>(socket, "winnerAnnounced", (payload) =>
        dispatch({ type: "winnerAnnounced", payload }),
      ),
    );

    socket.connect();
    return () => {
      joinAckAlive = false;
      for ( const off of unsubscribers) off();
      socket.close();
      socketRef.current = null;
    };
  }, [dispatch, game.code]);

  const phase = snapshot?.phase ?? null;
  const round = snapshot?.round ?? null;

  // Greetings ready = every team has a non-empty greeting row.
  const teams = game.teams.map((t) => {
    const live = snapshot?.teams.find((s) => s.id === t.id);
    return {
      ...t,
      greetingText: live?.greeting.text ?? "",
      members: live?.members ?? [],
      // Montage (poster) state is live-only — the REST game summary never
      // carries it, so the snapshot is the sole source once connected.
      montageStatus: live?.montageStatus ?? t.montageStatus ?? null,
      montageImageUrl: live?.montageImageUrl ?? t.montageImageUrl ?? null,
      montagePromptText: live?.montagePromptText ?? t.montagePromptText ?? null,
    };
  });
  const pendingTeams = teams.filter((t) => t.greetingText.trim().length === 0);
  const building = phase !== null && phase !== "GREETINGS" && phase !== "LOBBY";

  // ---------------------------------------------------------------------
  // Scoring/judging/results derived data. The GM's scoring.cards carry the
  // card→team mapping (server-side only) — the chips/table below resolve
  // team names through the snapshot's teams list. GM never votes; the GM
  // judges.
  // ---------------------------------------------------------------------
  const scoringCards = snapshot?.scoring?.cards ?? [];
  const scoringChips = scoringCards
    .filter((c) => typeof c.teamId === "string")
    .map((c) => {
      const team = snapshot?.teams.find((t) => t.id === c.teamId);
      const tally = snapshot?.scores[c.cardId];
      return {
        cardId: c.cardId,
        cardLabel: c.label,
        teamId: c.teamId!,
        teamLabel: team?.label ?? c.teamId!,
        teamName: team?.name ?? "",
        avg: tally?.avg ?? null,
        count: tally?.count ?? 0,
      };
    })
    // DISPLAY order: ascending Card A → Card N. The underlying scoring
    // order (shuffled) is the rating SEQUENCE players follow — this only
    // reorders the GM's console boxes. Tallies/View links are cardId-keyed
    // and unaffected.
    .sort((a, b) => compareTeamLabels(a.teamLabel, b.teamLabel));
  // Card→scoring-label map: the scoring card's wire label ("Card A", …)
  // feeds the JUDGE BOX headers — TeamJudgeCard renders it via
  // cardDisplayLabel as the open team identity ("Team A"); real team names
  // stay GM-only.
  const scoringLabelByTeam = new Map(
    scoringCards.filter((c) => typeof c.teamId === "string").map((c) => [c.teamId!, c.label]),
  );
  // Team→live-tally map for the JUDGING boxes (the score chip on each judge
  // card): scoring.cards carry teamId on GM snapshots only; snapshot.scores
  // is keyed by cardId, so resolve cardId→teamId through the cards list.
  const tallyByTeamId = new Map(
    scoringCards
      .filter((c) => typeof c.teamId === "string")
      .map((c) => [c.teamId!, snapshot?.scores[c.cardId] ?? null]),
  );
  // Team→cardId map for the judge-box "View" deep link. The link must carry
  // the EXACT cardId (the scoring order is shuffled per round and the
  // presenter's scoring stage is snapshot-driven), so an index or the team id
  // alone could land the presenter on the wrong card.
  const cardIdByTeam = new Map(
    scoringCards
      .filter((c) => typeof c.teamId === "string")
      .map((c) => [c.teamId!, c.cardId]),
  );
  // Readiness: ratedX is live-computed from the tallies (every score:submit
  // lands as scores:update); the sync snapshot's ratedX/ratedY is the
  // refresh/resync fallback. ratedY = active players × (teams − 1).
  const ratedLive = snapshot
    ? Object.values(snapshot.scores).reduce((n, t) => n + t.count, 0)
    : 0;
  const ratedX = ratedLive || snapshot?.scoring?.ratedX || 0;
  const ratedY = snapshot?.scoring?.ratedY ?? null;
  // Judging table rows: sorted avg desc → count desc → label (unscored
  // cards last). Same ordering the server uses for the public standings.
  const judgingRows = scoringChips
    .slice()
    .sort((a, b) => {
      const aAvg = a.avg ?? -1;
      const bAvg = b.avg ?? -1;
      if (aAvg !== bAvg) return bAvg - aAvg;
      if (b.count !== a.count) return b.count - a.count;
      return compareTeamLabels(a.teamLabel, b.teamLabel);
    });
  // RESULTS banners: winner + People's Choice labels (snapshot teams first,
  // the public standings' labels as the refresh fallback).
  const winnerLabel =
    teamLabel(snapshot?.teams ?? [], snapshot?.winnerTeamId) ||
    (snapshot?.standings.find((s) => s.teamId === snapshot.winnerTeamId)?.label
      ? `Team ${snapshot.standings.find((s) => s.teamId === snapshot.winnerTeamId)!.label}`
      : "");
  const peoplesChoiceLabel =
    teamLabel(snapshot?.teams ?? [], snapshot?.peoplesChoiceTeamId) ||
    (snapshot?.standings.find((s) => s.teamId === snapshot.peoplesChoiceTeamId)?.label
      ? `Team ${snapshot.standings.find((s) => s.teamId === snapshot.peoplesChoiceTeamId)!.label}`
      : "");
  const resultsStage = phase === PHASE.REVEAL || phase === PHASE.RESULTS;
  // The winning team's live snapshot row (REVEAL/RESULTS only) — drives the
  // big winner card in the banner block (AI poster ⇄ sticker flip).
  const winnerTeam =
    resultsStage && snapshot?.winnerTeamId
      ? snapshot.teams.find((t) => t.id === snapshot.winnerTeamId) ?? null
      : null;
  // JUDGING/SCORING: the team grid renders judge boxes (poster-first flip
  // card + actions) INSTEAD of the greeting/QR cards, and the mini-preview
  // grid is hidden — the boxes carry the poster/sticker view in both phases.
  const judging = phase === PHASE.JUDGING;
  // SCORING shows the SAME boxes PLUS the live score chip (averages land in
  // the boxes as votes come in) MINUS the Pick winner button (judging-only),
  // in the ORIGINAL teams order (no judgingRows sorting while numbers are in
  // flux). The "Rate the cards — live scores" heading renders as a plain
  // subtitle ABOVE the grid; the "Go to judging" transition renders as a
  // standalone full-width control BELOW it (the old cc-scoring-console box
  // is retired).
  const judgeBoxes = judging || phase === PHASE.SCORING;
  // Live-preview collapsible bucket: previews render outside SCORING/JUDGING
  // only. Default OPEN in LOBBY/GREETINGS/BUILD, CLOSED in REVEAL/RESULTS —
  // the state resets whenever the phase bucket changes (useEffect below).
  const previewsBucket =
    phase === PHASE.LOBBY || phase === PHASE.GREETINGS || phase === PHASE.BUILD
      ? "early"
      : phase === PHASE.REVEAL || phase === PHASE.RESULTS
        ? "results"
        : "hidden";
  const [previewsOpen, setPreviewsOpen] = useState(previewsBucket !== "results");
  useEffect(() => {
    setPreviewsOpen(previewsBucket !== "results");
  }, [previewsBucket]);
  // Judge boxes: displayed in ascending Card A → Card N sequence in BOTH
  // phases. The shuffled scoring order is the players' rating SEQUENCE —
  // the GM console is the console of record, and its boxes read in label
  // order (the score chip carries the live tally wherever the card sits;
  // JUDGING keeps the score-sorted rows in the table/standings below).
  const judgingOrderedTeams: typeof teams = judgeBoxes
    ? sortByTeamLabel(teams)
    : teams;

  return (
    <div>
      <header className="cc-header">
        <div>
          <h2>
            Game code: <span className="cc-code">{game.code}</span>
          </h2>
          <PhaseBadge phase={phase} round={round} />
          <TimerBadge label="Build" seconds={snapshot?.buildTimerSeconds ?? null} />
          <TimerBadge label="Scoring" seconds={snapshot?.scoringTimerSeconds ?? null} />
          {(phase === PHASE.BUILD || phase === PHASE.SCORING) && snapshot?.phaseEndsAt != null ? (
            <button
              type="button"
              className="cc-btn cc-btn-small"
              data-testid="gm-extend-timer"
              disabled={extendingTimer}
              onClick={() => {
                if (extendingTimer) return;
                setExtendingTimer(true);
                void gmAction("gm:extendTimer", {}).finally(() => setExtendingTimer(false));
              }}
            >
              {extendingTimer ? "Working…" : "+1 min"}
            </button>
          ) : null}
          {snapshot?.theme ? <span className="cc-badge">Theme: {snapshot.theme}</span> : null}
        </div>
        <div className="cc-btn-row">
          <ConnectionDot connected={connected} />
          <GmLogoutButton />
        </div>
      </header>

      {connectionLost ? (
        <p role="status" className="cc-error">
          Connection lost — retrying…
        </p>
      ) : null}

      {actionError ? (
        <p role="alert" className="cc-error">
          {actionError}
        </p>
      ) : null}

      {/* SCORING: "Rate the cards — live scores" subtitle + live readiness
          line — a plain header block ABOVE the team boxes (NOT a cc-card
          box). Per-team averages now live INSIDE the judge boxes below
          (JudgeScoreChip). data-testid="gm-scoring" kept so tests still find
          the scoring-progress section. */}
      {phase === PHASE.SCORING ? (
        <section aria-label="scoring progress" data-testid="gm-scoring" className="cc-scoring-subtitle">
          <h3>Rate the cards — live scores</h3>
          <p className="cc-hint" aria-live="polite" data-testid="gm-scoring-progress">
            {ratedY !== null ? `${ratedX} of ${ratedY} ratings in` : `${ratedX} ratings in`}
          </p>
        </section>
      ) : null}

      {/* Teams: vertical greeting/QR cards with the single-QR accordion —
          except in JUDGING/SCORING, where the grid renders judge boxes
          (poster-first flip card + score chip + View link) instead. JUDGING
          adds Pick winner and sorts by judgingRows; SCORING keeps the
          original teams order (scores in flux). Same cc-team/cc-card
          wrappers. REVEAL/RESULTS render NO team boxes at all (the stage is
          the screen — same as the presenter): the winner banner block below
          carries the winning card and the mini grid carries every team's. */}
      {!resultsStage ? (
      <section aria-label="teams" className="cc-team-grid">
        {judgingOrderedTeams.map((team) => {
          if (judgeBoxes) {
            return (
              <div key={team.id} className="cc-team" aria-label={`team ${team.label} ${judging ? "judging" : "scoring"} card`}>
                <div className="cc-card">
                  <TeamJudgeCard
                    team={snapshot?.teams.find((t) => t.id === team.id) ?? (() => {
                      // Review L1: this fires only when the store's sync
                      // dropped a team the REST summary still has — a real
                      // desync. Warn once per render cycle so it can't hide.
                      console.warn(`[gm] snapshot missing team ${team.id} — rendering placeholder judge card`);
                      return {
                        id: team.id,
                      name: team.name,
                      label: team.label,
                      memberCount: team.members.length,
                      members: team.members,
                      itemCount: 0,
                      greeting: { text: team.greetingText, status: null },
                      items: [],
                      layout: null,
                      activity: [],
                      // layout:critique events no longer exist (scheduler
                      // unwired) — the field stays a constant null default.
                      critique: null,
                      montageStatus: team.montageStatus ?? null,
                      montageImageUrl: team.montageImageUrl ?? null,
                      montagePromptText: team.montagePromptText ?? null,
                      };
                    })()}
                    cardLabel={scoringLabelByTeam.get(team.id) ?? null}
                    tally={tallyByTeamId.get(team.id) ?? null}
                    cardRatioW={snapshot?.cardRatioW ?? DEFAULT_CARD_RATIO_W}
                    cardRatioH={snapshot?.cardRatioH ?? DEFAULT_CARD_RATIO_H}
                    testId={`gm-judge-${team.id}`}
                    cardKind={judging ? "judging" : "scoring"}
                    actions={
                      <>
                        {/* SCORING: score chip + View — the live avg · votes
                            readout lives IN the box now (the old chips
                            console is gone). JUDGING adds Pick winner. */}
                        <JudgeScoreChip tally={tallyByTeamId.get(team.id) ?? null} />
                        {/* Deep link targets the exact cardId whenever the
                            team has a scoring row — the shuffled scoring
                            order makes any index-based mapping wrong. The
                            ?team=<id> fallback keeps the link working in the
                            degenerate case of a team with no card yet. */}
                        <a
                          className="cc-btn cc-btn-small"
                          href={
                            cardIdByTeam.has(team.id)
                              ? `/present/${game.code}?card=${cardIdByTeam.get(team.id)}`
                              : `/present/${game.code}?team=${team.id}`
                          }
                          data-testid={`gm-judge-view-${team.id}`}
                        >
                          View
                        </a>
                        {judging ? (
                          <button
                            type="button"
                            className="cc-btn cc-btn-small"
                            data-testid={`gm-judge-pick-${team.id}`}
                            aria-label={`pick Team ${team.label} as the winner`}
                            onClick={() => void gmAction("judging:winner", { teamId: team.id })}
                          >
                            Pick winner
                          </button>
                        ) : null}
                      </>
                    }
                  />
                </div>
              </div>
            );
          }
          const joinUrl = `${window.location.origin}/join/${team.joinToken}`;
          const qrActive = qrTeamId === team.id;
          return (
            <TeamCard
              key={team.id}
              team={team}
              joinUrl={joinUrl}
              greetingText={team.greetingText}
              members={team.members}
              qrActive={qrActive}
              onToggleQr={() => setQrTeamId(qrActive ? null : team.id)}
              onKick={(playerId) => void gmAction("gm:kick", { playerId })}
              // Greeting mutations surface their ack errors INLINE on the card
              // (the card's own error slot), not in the global banner.
              onEditGreeting={(teamId, text) => emitGm("gm:updateGreeting", { teamId, text })}
              onRegenGreeting={(teamId) => emitGm("gm:regenGreeting", { teamId })}
            />
          );
        })}
      </section>
      ) : null}

      {/* JUDGING: the winner is crowned from any judge box's Pick winner
          button — but the big screen can crown it too. One hint line under
          the judge actions rows. */}
      {judging ? <p className="cc-hint">The big screen can also crown the winner.</p> : null}

      {/* Single prominent Start control: below the roster/team cards, above
          the live card previews. Hidden once BUILD is underway. */}
      {!building ? (
        <section className="cc-start" aria-label="start building">
          <button
            type="button"
            className="cc-btn cc-btn-primary cc-btn-start cc-btn-build"
            disabled={pendingTeams.length > 0}
            onClick={() => void gmAction("gm:approveGreetings", {})}
          >
            Start building
          </button>
          {pendingTeams.length > 0 ? (
            <p className="cc-hint" aria-live="polite">
              Still writing greetings for:{" "}
              <strong>{pendingTeams.map((t) => t.label).join(", ")}</strong>
            </p>
          ) : (
            <p className="cc-hint">All greetings are ready — starting hands each team its card brief.</p>
          )}
        </section>
      ) : null}

      {/* BUILD: "Start rating" next to the phase-timer badges — ends the
          build early (gm:stopBuild) and opens anonymous player ratings. */}
      {phase === PHASE.BUILD ? (
        <section className="cc-start" aria-label="start rating" data-testid="gm-start-scoring">
          <button
            type="button"
            className="cc-btn cc-btn-primary cc-btn-start cc-btn-score"
            onClick={() => void gmAction("gm:stopBuild", {})}
          >
            Start rating
          </button>
          <p className="cc-hint">
            Ends building now — each player rates the other teams' cards from 1 to 10.
          </p>
        </section>
      ) : null}

      {/* Final polish window: montage:started → scoring:started. Not gated on
          phase — the phase is already SCORING client-side when this fires. */}
      {polishing ? (
        <section className="cc-card" data-testid="gm-polishing" aria-live="polite">
          <p className="cc-hint">Polishing cards…</p>
        </section>
      ) : null}

      {/* SCORING: standalone "Go to judging" phase transition (gm:stopScoring
          locks the scores) — full-width cc-btn-primary in its own section,
          mirroring the "Start rating" pattern. The live averages moved into
          the judge boxes above; the old cc-scoring-console box is retired. */}
      {phase === PHASE.SCORING ? (
        <section className="cc-start" aria-label="go to judging" data-testid="gm-go-judging">
          <button
            type="button"
            className="cc-btn cc-btn-primary cc-btn-start cc-btn-judging"
            onClick={() => void gmAction("gm:stopScoring", {})}
          >
            Go to judging
          </button>
          <p className="cc-hint">Going to judging locks the scores — nobody can rate after that.</p>
        </section>
      ) : null}

      {/* JUDGING: the old cc-judging table is GONE — the judge boxes in the
          team grid above carry the score chip, the presenter View link and
          the Pick winner button (judging:winner), sorted the same way
          (avg desc → count desc → label). */}

      {/* REVEAL/RESULTS: the winner banner + People's Choice + the ranked
          standings + the winning team's big card. At REVEAL a "Show results"
          button below the banner advances to RESULTS manually (reveal:ack —
          REVEAL is manual-only); the banner itself is inert in both phases.
          No team boxes above — the stage is the screen. */}
      {resultsStage && snapshot?.winnerTeamId ? (
        <>
          <WinnerBanner
            label={winnerLabel || "…"}
            posterUrl={
              snapshot?.teams.find((t) => t.id === snapshot?.winnerTeamId)?.montageImageUrl ?? null
            }
            testId="gm-winner-banner"
          />
          {phase === PHASE.REVEAL ? (
            <div className="cc-reveal-ack-wrap">
              <button
                type="button"
                className="cc-btn cc-btn-primary"
                data-testid="gm-reveal-ack"
                disabled={revealingResults}
                onClick={() => {
                  if (revealingResults) return;
                  setRevealingResults(true);
                  void gmAction("reveal:ack", {}).finally(() => setRevealingResults(false));
                }}
              >
                {revealingResults ? "Working…" : "Show results"}
              </button>
              <p className="cc-hint">
                Done admiring the reveal? Show the full results to everyone.
              </p>
            </div>
          ) : null}
          {peoplesChoiceLabel ? (
            <PeoplesChoiceBanner
              label={peoplesChoiceLabel}
              posterUrl={
                snapshot?.teams.find((t) => t.id === snapshot?.peoplesChoiceTeamId)
                  ?.montageImageUrl ?? null
              }
              testId="gm-peoples-choice"
            />
          ) : null}
          {/* Standings sit right after the banners, BEFORE the big winning
              card (banner → People's Choice → standings → winner card). */}
          <StandingsList
            standings={snapshot.standings}
            winnerTeamId={snapshot.winnerTeamId}
            peoplesChoiceTeamId={snapshot.peoplesChoiceTeamId}
            testId="gm-standings"
          />
          {/* The winning team's AI-montage card — centered, 2× the standard
              hero width, with a light golden sparkle on the poster face;
              click/Enter/Space flips poster ⇄ sticker IN PLACE (no 3D modal
              — the lightbox is gone). In REVEAL this card sits below the
              Show-results button so the two clicks never nest. */}
          {winnerTeam ? (
            <WinnerRevealCard
              team={winnerTeam}
              cardRatioW={snapshot?.cardRatioW ?? DEFAULT_CARD_RATIO_W}
              cardRatioH={snapshot?.cardRatioH ?? DEFAULT_CARD_RATIO_H}
            />
          ) : null}
        </>
      ) : null}

      {/* Live previews: ONE card per team, collapsible (density). GREETINGS:
          the greeting + an empty canvas; BUILD: live items + layout — the
          AI-montage poster once it's ready (click flips poster ⇄ sticker
          view; before that, the composed canvas with a "Generating poster…"
          line). REVEAL/RESULTS: the same flip cards (the 3D lightbox is gone
          — the winner gets its own big flip card in the banner block above).
          HIDDEN in JUDGING and SCORING (the judge boxes' flip visual carries
          the poster/sticker now). Open by default in LOBBY/GREETINGS/BUILD,
          closed by default in REVEAL/RESULTS (previewsBucket effect). */}
      {!judgeBoxes && snapshot && snapshot.teams.length > 0 ? (
        <section aria-label="live card previews">
          <button
            type="button"
            className="cc-btn cc-btn-small"
            aria-expanded={previewsOpen}
            aria-controls="gm-mini-previews"
            onClick={() => setPreviewsOpen((v) => !v)}
          >
            {previewsOpen ? "Hide live card previews" : "Show live card previews"}
          </button>
          {previewsOpen ? (
            <div id="gm-mini-previews" className="cc-mini-grid">
              {sortByTeamLabel(snapshot.teams).map((team) => {
                // Montage state rides the live snapshot; the Console's merged
                // teams map is the refresh fallback (REST summary fields).
                const merged = teams.find((t) => t.id === team.id);
                return (
                  <TeamMiniCanvas
                    key={team.id}
                    team={team}
                    montageStatus={merged?.montageStatus ?? team.montageStatus ?? null}
                    montageImageUrl={merged?.montageImageUrl ?? team.montageImageUrl ?? null}
                    cardRatioW={snapshot?.cardRatioW ?? DEFAULT_CARD_RATIO_W}
                    cardRatioH={snapshot?.cardRatioH ?? DEFAULT_CARD_RATIO_H}
                    preScoring={!resultsStage}
                  />
                );
              })}
            </div>
          ) : null}
        </section>
      ) : null}

      {/* RESULTS-only all-cards zip export (code-as-capability GET endpoint;
          the route's RESULTS-only phase guard protects non-exportable
          phases). */}
      {phase === PHASE.RESULTS && snapshot?.winnerTeamId ? (
        <section className="cc-start" data-testid="gm-export-cards">
          <a className="cc-btn cc-btn-primary cc-btn-start" href={`/api/games/${game.code}/export/cards`}>
            ⬇ Export all cards
          </a>
          <p className="cc-hint">Zip with every team's poster + sticker card.</p>
        </section>
      ) : null}

      {/* Presenter view link — lives INSIDE Console (the phase lives in the
          store here) so it can hide during BUILD: the judging/scoring boxes
          already carry per-team presenter View buttons and the big link is
          noise while teams are crafting. LOBBY/GREETINGS keep it so teams
          can watch the big screen from the start. */}
      {phase !== PHASE.BUILD ? (
        <p className="cc-hint">
          Presenter view:{" "}
          <a className="cc-link" href={`/present/${game.code}`}>
            /present/{game.code}
          </a>
        </p>
      ) : null}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Landing (create game) + top-level wiring
// ---------------------------------------------------------------------------

export default function GmPage() {
  const [game, setGame] = useState<CreatedGame | null>(null);
  const [teamCount, setTeamCount] = useState("5");
  const [theme, setTheme] = useState("");
  // Phase timers in MINUTES (0 = untimed — the GM ends the phase manually).
  const [buildMinutes, setBuildMinutes] = useState("10");
  const [scoringMinutes, setScoringMinutes] = useState("5");
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Resume-from-URL in flight (?code= present): the setup form must NOT
  // flash while the game summary loads — show a reconnecting placeholder
  // instead until the console mounts (or an error surfaces).
  const [resuming, setResuming] = useState(false);
  // The ?code= a resume attempt targeted (null = none). When a resume fails,
  // the error line gets a "Try again" button that re-runs tryResume.
  const [resumeCode, setResumeCode] = useState<string | null>(null);
  // Demo mode: the active in-memory demo room (null = none). The panel
  // overlays the landing view (demo is reachable only from the /gm setup
  // form); End demo tears the room down and closes the panel.
  const [demo, setDemo] = useState<{ demoId: string } | null>(null);

  /** POST /api/demo → the raw-http server creates a DemoHub room (GM-gated
   *  when GM_PASSWORD is set — 401 bounces to /gm/login). */
  async function startDemo(): Promise<void> {
    try {
      const res = await fetch("/api/demo", { method: "POST" });
      if (res.status === 401) {
        // GM password auth is enabled and this browser isn't authed —
        // go through the login page (preserve nothing, per the gate).
        window.location.href = "/gm/login";
        return;
      }
      if (!res.ok) {
        const body = (await res.json().catch(() => ({}))) as { error?: string };
        setError(body.error === "starting_up" ? "Server is still starting — try again in a moment." : `Could not start the demo (HTTP ${res.status}).`);
        return;
      }
      const body = (await res.json()) as { demoId: string };
      setDemo({ demoId: body.demoId });
    } catch {
      setError("Could not reach the server to start the demo.");
    }
  }

  /** Resume an existing game from its code (reload/share of the console
   *  URL). Extracted from the mount effect so a failed resume can be
   *  re-run from a "Try again" button next to the error. */
  const tryResume = useCallback(async (code: string): Promise<void> => {
    setResuming(true);
    setError(null);
    setResumeCode(code);
    try {
      const res = await fetch(`/api/games/${encodeURIComponent(code)}?full=1`);
      if (!res.ok) {
        setError(`No game with code ${code}.`);
        return;
      }
      const body = (await res.json()) as { code: string; teams: TeamSetup[] };
      setGame({ code: body.code, teams: body.teams });
      setResumeCode(null);
    } catch {
      setError("Could not load the game summary.");
    } finally {
      setResuming(false);
    }
  }, []);

  useEffect(() => {
    const code = new URLSearchParams(window.location.search).get("code");
    if (!code) return;
    void tryResume(code);
  }, [tryResume]);

  async function createGame(): Promise<void> {
    const themeTrim = theme.trim();
    if (themeTrim.length === 0) {
      setError("Please enter a theme — it drives each team's card text.");
      return;
    }
    setError(null);
    // A failed resume must not leak into the create flow: a stale resumeCode
    // would render the resume "Try again" button next to a create-game
    // failure (the two errors share the same error slot).
    setResumeCode(null);
    setCreating(true);
    try {
      const count = Number(teamCount);
      // Minutes → seconds; an empty/garbled field falls back to the server
      // default by simply omitting the value (0 stays 0 = untimed).
      const buildSeconds = minutesToSeconds(buildMinutes);
      const scoringSeconds = minutesToSeconds(scoringMinutes);
      const res = await fetch("/api/games", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          teamCount: Number.isInteger(count) ? count : undefined,
          theme: themeTrim,
          ...(buildSeconds !== undefined || scoringSeconds !== undefined
            ? {
                config: {
                  ...(buildSeconds !== undefined ? { buildTimerSeconds: buildSeconds } : {}),
                  ...(scoringSeconds !== undefined ? { scoringTimerSeconds: scoringSeconds } : {}),
                },
              }
            : {}),
        }),
      });
      if (!res.ok) {
        const body = (await res.json().catch(() => ({}))) as { error?: string };
        throw new Error(body.error ?? `HTTP ${res.status}`);
      }
      const body = (await res.json()) as { code: string; teams: TeamSetup[] };
      setGame({ code: body.code, teams: body.teams });
      setResumeCode(null);
      // Keep the console shareable/reloadable.
      window.history.replaceState(null, "", `/gm?code=${body.code}`);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not create the game.");
    } finally {
      setCreating(false);
    }
  }

  return (
    <main className="cc-main">
      <h1>Card Crafters — Game Master</h1>
      {demo ? <DemoPanel demoId={demo.demoId} onClose={() => setDemo(null)} /> : null}
      {game ? (
        <GameStoreProvider>
          {/* The presenter-view link renders inside <Console/> (gated on the
              phase — hidden during BUILD); see Console's return JSX. */}
          <Console game={game} />
        </GameStoreProvider>
      ) : resuming ? (
        /* Deep-link/resume in flight: hold this placeholder instead of the
           setup form so the presenter's Return button lands straight on the
           live console (no setup-screen flash). */
        <p className="cc-hint" role="status">
          Reconnecting to the game…
        </p>
      ) : (
        <form
          className="cc-card cc-setup"
          onSubmit={(e) => {
            e.preventDefault();
            if (!creating) void createGame();
          }}
        >
          <label htmlFor="team-count">
            No. of teams (1-{MAX_TEAMS})
            <input
              id="team-count"
              type="number"
              min={1}
              max={MAX_TEAMS}
              value={teamCount}
              onChange={(e) => setTeamCount(e.target.value)}
              required
            />
          </label>
          <label htmlFor="game-theme">
            Theme
            <input
              id="game-theme"
              value={theme}
              maxLength={120}
              required
              placeholder="e.g. Happy retirement, Linda!"
              onChange={(e) => setTheme(e.target.value)}
            />
          </label>
          <div className="cc-timer-row">
            <label htmlFor="build-minutes">
              Build timer (min)
              <input
                id="build-minutes"
                type="number"
                min={0}
                step={1}
                value={buildMinutes}
                onChange={(e) => setBuildMinutes(e.target.value)}
              />
            </label>
            <label htmlFor="scoring-minutes">
              Scoring timer (min)
              <input
                id="scoring-minutes"
                type="number"
                min={0}
                step={1}
                value={scoringMinutes}
                onChange={(e) => setScoringMinutes(e.target.value)}
              />
            </label>
          </div>
          <p className="cc-hint">0 = no time limit — you end the phase manually. Max 1440 (24 h).</p>
          <button type="submit" className="cc-btn cc-btn-primary" disabled={creating}>
            {creating ? "Creating…" : "Create game"}
          </button>
          <p className="cc-hint">The theme drives each team&apos;s opening card text.</p>
          {error ? (
            <p role="alert" className="cc-error">
              {error}
            </p>
          ) : null}
          {error && resumeCode ? (
            <div className="cc-btn-row">
              <button
                type="button"
                className="cc-btn cc-btn-small"
                onClick={() => void tryResume(resumeCode)}
              >
                Try again
              </button>
            </div>
          ) : null}
          <div className="cc-btn-row">
            <button
              type="button"
              className="cc-btn"
              disabled={demo !== null}
              onClick={() => void startDemo()}
              aria-label="Start a demo"
            >
              ▶ Demo
            </button>
            <GmLogoutButton />
          </div>
        </form>
      )}
    </main>
  );
}