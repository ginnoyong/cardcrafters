"use client";

/**
 * DemoCard — the playable-demo player's greeting card (presentational ONLY).
 *
 * A 3:4 card box in the real card's paper (--cc-paper, mirrors CardCanvas's
 * PAPER_FILL via globals.css) with the player's AI greeting in the FIXED
 * greeting text zone (x 10% / y 6% / w 80% / h 16% — greetingZonePx geometry)
 * and absolutely-positioned sticker <img>s.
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

import type { CSSProperties } from "react";

import type { DemoSticker } from "@cardcrafters/shared";

import { baseFit, cardBoxNormalized, type PlacementLike } from "@/lib/canvas-geometry";

/** The 3:4 demo card fitted into the 0..1000 space: {w:750, h:1000}. */
const CARD = cardBoxNormalized(3, 4);
/** baseFit k — mirrors demo-image.ts demoPlacementFor's scale derivation. */
const K = baseFit(CARD);

export interface DemoCardProps {
  /** The player's AI greeting — rendered quoted in the greeting band. */
  greeting: string;
  /** READY stickers for THIS player (join ack / sticker:ready events). */
  stickers: DemoSticker[];
  /** Accepted items still generating — "drawing…" placeholder chips. */
  pending: { itemId: string }[];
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

export default function DemoCard({ greeting, stickers, pending }: DemoCardProps) {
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
        data-testid="demo-card"
        style={{
          position: "relative",
          aspectRatio: "3 / 4",
          background: "var(--cc-paper)",
          borderRadius: 14,
          boxShadow: "0 1px 3px rgb(0 0 0 / 0.12)",
          overflow: "hidden",
        }}
        aria-label="your demo greeting card"
      >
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
  );
}
