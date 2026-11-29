"use client";

/**
 * Results-stage presentational bits shared by the GM console, the player
 * waiting screen and the presenter board:
 *
 *  - WinnerBanner — the big "🏆 Team X wins!" banner (plain language);
 *  - PeoplesChoiceBanner — the secondary "Crowd favourite" banner;
 *  - StandingsList — the round's public standings table (avg desc → count
 *    desc → label asc, already server-sorted via winnerAnnounced).
 *
 * All inputs come from the store's snapshot (winnerTeamId /
 * peoplesChoiceTeamId / standings) — nothing here talks to the socket.
 */

import { useState, type KeyboardEvent } from "react";
import dynamic from "next/dynamic";

import type { ClientStanding, ClientTeam } from "@/lib/store";
import { montageFaceStyle } from "@/components/CardBack";

// Client-only: react-konva throws at module load under Next's bundled React
// (version check) — never evaluate it during SSR/prerender. Same pattern as
// gm/page.tsx / TeamJudgeCard / TeamMiniCanvas (one dynamic import per
// component tree that renders a sticker face).
const CardCanvas = dynamic(() => import("@/components/player/CardCanvas"), {
  ssr: false,
  loading: () => <div className="cc-canvas-wrap">Loading canvas…</div>,
});

/** The flip-card payload the results banners consume — the exact data the
 *  old gm WinnerRevealCard pulled off the winning team row, pre-resolved by
 *  the caller (gm resolves it from snapshot.teams; player surfaces pass
 *  null → static banner). All faces share cardRatioW/H geometry via
 *  montageFaceStyle. */
export interface BannerFlipCard {
  items: ClientTeam["items"];
  layout: ClientTeam["layout"];
  /** The team's greeting text (snapshot rows carry text only). */
  greeting: string;
  cardRatioW: number;
  cardRatioH: number;
  /** Display label ("Team A") used in the faces' aria-labels. */
  teamLabel: string;
}

export function WinnerBanner({
  label,
  kicker = "The winner is…",
  trophy = true,
  posterUrl,
  card,
  sparkle,
  testId = "winner-banner",
}: {
  /** Winning team's display name/label. */
  label: string;
  /** Kicker line above the name ("The winner is…" by default). */
  kicker?: string;
  /** Whether the 🏆 trophy prefix is shown (true by default). */
  trophy?: boolean;
  /** Winning team's poster image, rendered above the banner text
   *  (RESULTS/REVEAL payoff). Null/undefined → the plain text-only banner. */
  posterUrl?: string | null;
  /** Flip-card payload (sticker face data) — when BOTH this and posterUrl
   *  are present the poster becomes a tap-to-flip control
   *  (AI poster ⇄ sticker CardCanvas). Null/undefined → static poster. */
  card?: BannerFlipCard | null;
  /** Warm ochre sparkle overlay on the poster face (winner banner only). */
  sparkle?: boolean;
  testId?: string;
}) {
  return (
    <section className="cc-card cc-winner-banner" role="status" aria-label="the winner" data-testid={testId}>
      {posterUrl ? <BannerPoster posterUrl={posterUrl} card={card} sparkle={sparkle} /> : null}
      <p className="cc-winner-kicker">{kicker}</p>
      <p className="cc-winner-name">{trophy ? `🏆 ${label}` : label}</p>
    </section>
  );
}

export function PeoplesChoiceBanner({
  label,
  posterUrl,
  card,
  testId = "peoples-choice-banner",
}: {
  /** People's Choice team's display name/label. */
  label: string;
  /** The team's poster image, rendered above the banner text
   *  (RESULTS payoff). Null/undefined → the plain text-only banner. */
  posterUrl?: string | null;
  /** Flip-card payload — tap-to-flip poster ⇄ sticker when both present. */
  card?: BannerFlipCard | null;
  testId?: string;
}) {
  return (
    <section className="cc-card cc-peoples-choice" role="status" aria-label="crowd favourite" data-testid={testId}>
      {posterUrl ? <BannerPoster posterUrl={posterUrl} card={card} /> : null}
      <p className="cc-hint">Crowd favourite (the players&apos; top score):</p>
      <p className="cc-winner-name cc-peoples-name">👏 {label}</p>
    </section>
  );
}

/**
 * BannerPoster — the team's montage poster rendered above a banner's text,
 * in the SAME `.cc-montage` box every other poster face uses (shared
 * montageFaceStyle inline geometry).
 *
 * With `card` present (poster is ready) the poster becomes a button-like
 * tap-to-flip control: AI poster ⇄ sticker CardCanvas — the TeamMiniCanvas
 * / TeamJudgeCard pattern (BOTH faces stay mounted; CSS `display` toggle —
 * conditional remount of CardCanvas per flip rendered a blank 0-sized
 * Konva stage). `resizeSignal` carries the flip count so the Konva stage
 * remeasures each time its face is revealed. Without `card` the static
 * poster renders exactly as before (decorative; the banner text carries
 * the meaning — the role="status" aria-labels stay on the section).
 */
function BannerPoster({
  posterUrl,
  card,
  sparkle,
}: {
  posterUrl: string;
  card?: BannerFlipCard | null;
  sparkle?: boolean;
}) {
  // Flip count (not a boolean) so the sticker CardCanvas gets a fresh
  // resizeSignal value on every reveal (0, 1, 2, …) — same contract as the
  // old gm WinnerRevealCard's resizeSignal={flipped}.
  const [flipCount, setFlipCount] = useState(0);
  const flipped = flipCount % 2 === 1;

  // Static mode (no flip-card payload): exactly the pre-flip render.
  if (!card) {
    return (
      <div className="cc-montage cc-banner-poster" style={montageFaceStyle(3, 4)}>
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img
          src={posterUrl}
          alt=""
          className="cc-montage-img"
          style={{ borderRadius: "var(--radius) var(--radius) 0 0" }}
        />
      </div>
    );
  }

  return (
    <div
      role="button"
      tabIndex={0}
      aria-pressed={flipped}
      aria-label="flip between AI poster and sticker card"
      data-testid="banner-flip"
      className="cc-banner-flip"
      onClick={() => setFlipCount((c) => c + 1)}
      onKeyDown={(e: KeyboardEvent<HTMLDivElement>) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          setFlipCount((c) => c + 1);
        }
      }}
    >
      {/* BOTH faces stay mounted; CSS-`display` toggle (same fix as
          TeamMiniCanvas — conditional remount of CardCanvas per flip
          rendered a blank 0-sized Konva stage). */}
      <div style={{ display: flipped ? "none" : undefined }}>
        <div
          className={`cc-montage cc-banner-poster${sparkle ? " cc-winner-sparkle" : ""}`}
          style={montageFaceStyle(card.cardRatioW, card.cardRatioH)}
        >
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img
            src={posterUrl}
            alt={`AI poster for ${card.teamLabel}`}
            className="cc-montage-img"
          />
        </div>
      </div>
      <div style={{ display: flipped ? undefined : "none" }}>
        {/* The sticker face lives in the SAME .cc-montage wrapper the poster
            face uses (shared montageFaceStyle) — fillContainer lets the
            Konva stage fill that wrapper's box exactly, so the two faces
            never diverge. */}
        <div className="cc-montage" style={montageFaceStyle(card.cardRatioW, card.cardRatioH)}>
          <CardCanvas
            items={card.items}
            layout={card.layout}
            greeting={card.greeting}
            cardRatioW={card.cardRatioW}
            cardRatioH={card.cardRatioH}
            fillContainer
            resizeSignal={flipCount}
            building={false}
            ariaLabel={`${card.teamLabel} sticker card`}
          />
        </div>
      </div>
    </div>
  );
}

/**
 * Public standings table. Rows are rendered in the given order (the server
 * already sorts avg desc → count desc → label asc); the winner's row is
 * highlighted, and the People's Choice row gets a small tag.
 */
export function StandingsList({
  standings,
  winnerTeamId,
  peoplesChoiceTeamId,
  testId = "standings",
}: {
  standings: ClientStanding[];
  winnerTeamId: string | null;
  peoplesChoiceTeamId?: string | null;
  testId?: string;
}) {
  if (standings.length === 0) return null;
  return (
    <section className="cc-card cc-standings" aria-label="standings" data-testid={testId}>
      <h3>Standings</h3>
      <ol className="cc-standings-list">
        {standings.map((row, i) => (
          <li
            key={row.teamId}
            className={`${row.teamId === winnerTeamId ? " is-winner" : ""}${
              row.teamId === peoplesChoiceTeamId ? " is-peoples-choice" : ""
            }`}
          >
            <span className="cc-standings-rank" aria-hidden="true">
              {i + 1}.
            </span>{" "}
            <span className="cc-standings-label">Team {row.label}</span>
            <span className="cc-standings-score">
              {row.avg} avg · {row.count} vote{row.count === 1 ? "" : "s"}
            </span>
            {row.teamId === peoplesChoiceTeamId && row.teamId !== winnerTeamId ? (
              <span className="cc-badge">crowd favourite</span>
            ) : null}
          </li>
        ))}
      </ol>
    </section>
  );
}

/** Unify card identity on "Team {label}" — the single display convention
 *  for a scoring card's identity everywhere in the game (judge boxes,
 *  rating panel, presenter stage, summaries). Strips an optional leading
 *  "Card " or "Team " prefix from the wire label and returns "Team {letter}"
 *  (uppercase, same letter rule as presenter-client's label match);
 *  anything that doesn't match the pattern is passed through untouched
 *  (e.g. a fallback string like "a card", or a multi-letter label). */
export function cardDisplayLabel(label: string): string {
  const m = /^(?:Card\s+|Team\s+)([A-Za-z])$/.exec(label.trim());
  return m ? `Team ${m[1]!.toUpperCase()}` : label;
}

/** Resolve a team's display label from the snapshot's teams list —
 *  always the label form ("Team A"), never the real team name
 *  (real names are server/GM-only; every public surface renders labels). */
export function teamLabel(
  teams: Array<{ id: string; label: string }>,
  teamId: string | null | undefined,
): string {
  if (!teamId) return "";
  const team = teams.find((t) => t.id === teamId);
  return team ? `Team ${team.label}` : "";
}