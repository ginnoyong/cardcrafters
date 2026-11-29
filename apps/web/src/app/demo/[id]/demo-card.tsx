"use client";

/**
 * DemoCard — the playable-demo player's greeting card (presentational ONLY).
 *
 * A 3:4 card box in the real card's paper (--cc-paper, mirrors CardCanvas's
 * PAPER_FILL via globals.css) with the player's AI greeting in the FIXED
 * greeting text zone (x 10% / y 6% / w 80% / h 16% — greetingZonePx geometry)
 * and absolutely-positioned sticker <img>s.
 *
 * Flip UX (TeamMiniCanvas pattern): the card is a button-like flip control
 * between TWO permanently-mounted faces — the sticker card (face 1, default)
 * and the AI-montage poster face (face 2: the ready poster image full-bleed,
 * or a CardBack-style placeholder while generating / when none / failed).
 * Faces toggle via CSS `display` (never remounted). Flip VISIBILITY is
 * internal (`showPoster`); the parent's `onFlip` fires on EVERY click so IT
 * decides whether a click requests generation, retries after a failure, or
 * is a no-op — the card only toggles which face is showing. When the poster
 * turns ready the sticker face stays up until the user clicks.
 *
 * Geometry contract (server = source of truth, see demo-image.ts +
 * canvas-geometry.ts): placements live in the normalized 0..1000 card space
 * where the 3:4 card fits into the top-left {w:750, h:1000} box
 * (cardBoxNormalized(3,4)). An item's display size is (imgW, imgH) × scale × k
 * with k = baseFit(card) = 0.25 × 1000 / 256 — the server derives scale from
 * the sticker's ACTUAL source width (demo-image.ts demoPlacementFor) so ANY
 * source renders ≈26% of the card width.
 *
 * Because the card box IS the render box (aspect 3:4 in = 3:4 out), the
 * mapping to percentages is a uniform scale:
 *   left  = placement.x / card.w · 100 %      top = placement.y / card.h · 100 %
 *   width = imgW · scale · k / card.w · 100 % (height analogously over card.h)
 * — the exact same math as canvas-geometry.mapPlacement with
 * stage == cardBox (identical pxPerUnit on both axes).
 *
 * NO Konva, NO imports from @/lib/store — safe to render anywhere.
 */

import { useState, type CSSProperties, type KeyboardEvent } from "react";

import type { DemoSticker } from "@cardcrafters/shared";

import { baseFit, cardBoxNormalized, type PlacementLike } from "@/lib/canvas-geometry";

/** The 3:4 demo card fitted into the 0..1000 space: {w:750, h:1000}. */
const CARD = cardBoxNormalized(3, 4);
/** baseFit k — mirrors demo-image.ts demoPlacementFor's scale derivation. */
const K = baseFit(CARD);

/** The player's AI-poster lifecycle (client mirror of the server's
 *  DemoPosterState minus width/height — the poster renders full-bleed with
 *  object-fit cover, so the intrinsic size is irrelevant here). */
export type DemoPosterStatus = "none" | "generating" | "ready" | "updating" | "failed";

export interface DemoPosterView {
  status: DemoPosterStatus;
  /** Set when status is "ready" — and KEPT while "updating" (an auto-regen
   *  in flight), so the OLD poster keeps rendering until the new one lands. */
  imageUrl?: string;
}

export interface DemoCardProps {
  /** The player's AI greeting — rendered quoted in the greeting band. */
  greeting: string;
  /** READY stickers for THIS player (join ack / sticker:ready events). */
  stickers: DemoSticker[];
  /** Accepted items still generating — "drawing…" placeholder chips. */
  pending: { itemId: string }[];
  /** AI-poster lifecycle for THIS player (null = nothing requested yet). */
  poster: DemoPosterView | null;
  /** Called on EVERY flip click (flippable ones — see below); the parent
   *  decides whether to request generation, retry, or ignore. */
  onFlip: () => void;
}

/** placement + item size → absolute-positioning CSS over the card box. */
function placementStyle(p: PlacementLike, width: number, height: number): CSSProperties {
  return {
    position: "absolute",
    left: `${(p.x / CARD.w) * 100}%`,
    top: `${(p.y / CARD.h) * 100}%`,
    width: `${((width * p.scale * K) / CARD.w) * 100}%`,
    height: `${((height * p.scale * K) / CARD.h) * 100}%`,
    transform: `translate(-50%, -50%) rotate(${p.rotation}deg)`,
  };
}

/**
 * Approximate slot for a pending (in-flight) sticker — CLIENT MIRROR of
 * demo-image.ts demoPlacementFor (index = ready count before it + pending
 * order). The server's demo:sticker:ready event carries the AUTHORITATIVE
 * placement; this only pre-reserves a plausible spot for the "drawing…"
 * chip while the image generates. Kept in sync by hand (client-safe copy —
 * demo-image.ts is server-coupled: node fs / sharp).
 */
const DEMO_SLOTS: ReadonlyArray<readonly [number, number]> = [
  [195, 340],
  [555, 360],
  [220, 610],
  [530, 640],
  [375, 860],
];

function pendingPlacement(index: number): PlacementLike {
  const slot = index % DEMO_SLOTS.length;
  const [x, y] = DEMO_SLOTS[slot]!;
  return { x, y, scale: 1, rotation: slot % 2 === 0 ? -4 : 4 };
}

/** Shared inline geometry for BOTH flip faces — pixel-identical by
 *  construction (the same locked 3:4 box the single-faced card used). */
const FACE_STYLE: CSSProperties = {
  position: "relative",
  aspectRatio: "3 / 4",
  background: "var(--cc-paper)",
  borderRadius: 14,
  boxShadow: "0 1px 3px rgb(0 0 0 / 0.12)",
  overflow: "hidden",
};

/** The status note on the placeholder back face — CardBack's copy style
 *  (generating / no-poster), adapted for the demo's retry-on-failure flow. */
function backNote(status: DemoPosterStatus): string {
  if (status === "generating") return "AI poster still generating…";
  if (status === "updating") return "Updating the AI poster…";
  if (status === "failed") return "No AI poster was generated — tap to try again.";
  return "AI poster coming soon…";
}

export default function DemoCard({
  greeting,
  stickers,
  pending,
  poster,
  onFlip,
}: DemoCardProps) {
  // Flip visibility is INTERNAL: false = the sticker card (default), true =
  // the poster/back face. Only user clicks move it — the poster turning
  // ready does NOT auto-flip (the sticker face stays up until the user
  // taps, mirroring the real game's card).
  const [showPoster, setShowPoster] = useState(false);

  // "updating" (an auto-regen in flight) keeps the old poster rendering.
  const posterReady =
    (poster?.status === "ready" || poster?.status === "updating") && typeof poster.imageUrl === "string";
  // Flip affordance (TeamMiniCanvas's is-flippable conditional): there must
  // be something to flip TO — ≥1 ready sticker (a poster can be requested)
  // or a poster already generating/ready/failed. With 0 stickers and no
  // poster the card stays a static surface: no button role, no pointer.
  const flippable = stickers.length > 0 || (poster !== null && poster.status !== "none");

  const activate = (): void => {
    if (!flippable) return;
    // EVERY flippable click reaches the parent — IT owns the poster
    // lifecycle (request / retry / ignore); the card only flips faces.
    onFlip();
    setShowPoster((v) => !v);
  };

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>): void => {
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      activate();
    }
  };

  return (
    <div
      // The .cc-montage convention: the wrapper caps the 3:4 box's height at
      // 70vh (260px floor) and centers it — 52.5vh = 70vh × 3/4 for the 3:4
      // ratio (195px = the same 260px floor × 3/4).
      style={{
        width: "min(100%, max(195px, 52.5vh))",
        marginInline: "auto",
      }}
    >
      <div
        // Button-like flip control (TeamJudgeCard/TeamMiniCanvas pattern).
        // .cc-mini-flip is the shared pointer-cursor + keyboard focus-ring
        // style (globals.css) — reused because it is exactly that pair and
        // nothing else.
        className={flippable ? "cc-mini-flip" : undefined}
        role={flippable ? "button" : undefined}
        tabIndex={flippable ? 0 : undefined}
        aria-pressed={flippable ? showPoster : undefined}
        aria-label={
          showPoster
            ? "show sticker version of your card"
            : posterReady
              ? "show AI montage poster for your card"
              : "show card back for your card"
        }
        data-testid="demo-card-flip"
        onClick={flippable ? activate : undefined}
        onKeyDown={flippable ? onKeyDown : undefined}
      >
        {/* FACE 1 (default): the sticker card. Stays mounted; hidden via
            display while the poster face shows (TeamMiniCanvas pattern —
            no remount, no state loss). */}
        <div style={{ display: showPoster ? "none" : undefined }}>
          <div data-testid="demo-card" style={FACE_STYLE} aria-label="your demo greeting card">
            {/* Greeting text band — greetingZonePx geometry as percentages of the
                card box (x 10%, y 6%, w 80%, h 16%), quoted like the real card. */}
            <p
              data-testid="demo-greeting"
              style={{
                position: "absolute",
                left: "10%",
                top: "6%",
                width: "80%",
                height: "16%",
                margin: 0,
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                textAlign: "center",
                overflow: "hidden",
                color: "var(--text)",
                fontWeight: 600,
                fontSize: "clamp(0.85rem, 3.5cqw, 1.15rem)",
                padding: "0 0.25rem",
                boxSizing: "border-box",
              }}
            >
              “{greeting}”
            </p>

            {/* READY stickers — center-anchored, scaled via the card-space math
                in placementStyle (see module doc). */}
            {stickers.map((sticker) => (
              // eslint-disable-next-line @next/next/no-img-element
              <img
                key={sticker.itemId}
                src={sticker.imageUrl}
                alt="AI sticker"
                data-testid="demo-sticker"
                style={{ ...placementStyle(sticker.placement, sticker.width, sticker.height), objectFit: "contain" }}
              />
            ))}

            {/* In-flight stickers — "drawing…" chips in their (approximate)
                pre-reserved slots. */}
            {pending.map((p, i) => {
              const slot = pendingPlacement(stickers.length + i);
              return (
                <span
                  key={p.itemId}
                  data-testid="demo-sticker-pending"
                  className="cc-shimmer"
                  style={{
                    position: "absolute",
                    left: `${(slot.x / CARD.w) * 100}%`,
                    top: `${(slot.y / CARD.h) * 100}%`,
                    transform: `translate(-50%, -50%) rotate(${slot.rotation}deg)`,
                    padding: "0.4rem 0.75rem",
                    borderRadius: 999,
                    border: "1px solid color-mix(in srgb, var(--text-muted) 30%, transparent)",
                    fontSize: "0.8rem",
                    color: "var(--text-muted)",
                    whiteSpace: "nowrap",
                  }}
                >
                  drawing…
                </span>
              );
            })}
          </div>
        </div>

        {/* FACE 2: the AI-poster face — the ready poster full-bleed, or a
            CardBack-style placeholder. Also stays mounted (a ready poster's
            <img> survives flips and retry URL swaps without remounting).

            Deliberately a LOCAL placeholder rather than the shared CardBack
            component: CardBack renders .cc-montage (width:100% + the
            viewport max-height/max-width caps + its OWN inline aspect-ratio)
            and .cc-card-back (its own 14px radius + drop shadow) — all
            redundant or clashing INSIDE this component's already-locked 3:4
            overflow-hidden shell. A local div styled like .cc-card-back
            (paper + inset brass hairline + serif greeting + muted note)
            reuses the card's own geometry with zero sizing systems stacked. */}
        <div style={{ display: showPoster ? undefined : "none" }}>
          <div data-testid="demo-card-back" style={FACE_STYLE}>
            {posterReady ? (
              // eslint-disable-next-line @next/next/no-img-element
              <img
                src={poster!.imageUrl}
                alt="AI montage poster"
                data-testid="demo-poster"
                style={{
                  position: "absolute",
                  inset: 0,
                  width: "100%",
                  height: "100%",
                  objectFit: "cover",
                }}
              />
            ) : (
              <div
                style={{
                  position: "absolute",
                  inset: 0,
                  display: "grid",
                  placeContent: "center",
                  gap: "0.5rem",
                  padding: "1.5rem",
                  boxSizing: "border-box",
                  textAlign: "center",
                  boxShadow:
                    "inset 0 0 0 1px color-mix(in srgb, var(--accent-strong) 45%, transparent)," +
                    " inset 0 0 0 6px var(--cc-paper)," +
                    " inset 0 0 0 7px color-mix(in srgb, var(--accent-strong) 25%, transparent)",
                }}
              >
                <p
                  style={{
                    margin: 0,
                    fontFamily: 'Georgia, "Times New Roman", serif',
                    fontSize: "1.1rem",
                    lineHeight: 1.35,
                    color: "var(--text)",
                    textWrap: "balance",
                  }}
                >
                  “{greeting}”
                </p>
                <p
                  className={poster?.status === "generating" ? "cc-shimmer" : undefined}
                  style={{
                    margin: 0,
                    fontSize: "0.8rem",
                    color: "var(--text-muted)",
                  }}
                >
                  {backNote(poster?.status ?? "none")}
                </p>
              </div>
            )}
          </div>
        </div>
      </div>

      {/* Live generation status UNDER the card (real game's .cc-montage-status
          convention) — polite live region so screen readers hear the
          transition without it being an alert. */}
      {poster?.status === "generating" || poster?.status === "updating" ? (
        <p className="cc-montage-status" aria-live="polite" data-testid="demo-poster-status" style={{ textAlign: "center" }}>
          {poster.status === "updating" ? "Updating the AI poster…" : "Generating poster…"}
        </p>
      ) : null}
    </div>
  );
}
