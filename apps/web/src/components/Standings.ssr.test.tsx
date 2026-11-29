/**
 * Standings banners SSR (react-dom/server) — tap-to-flip results banners.
 *
 * Verifies (string-level, no DOM) the BannerPoster flip contract inside
 * WinnerBanner / PeoplesChoiceBanner:
 *
 *  - no `card` → the static poster renders exactly as before (plain <img>,
 *    NO button semantics — the flip control only exists when the sticker
 *    face payload is present);
 *  - `card` present → the poster becomes a button-like tap-to-flip control
 *    (role="button", aria-pressed="false" initially, aria-label) with BOTH
 *    faces mounted (poster img + sticker CardCanvas) — the persistent
 *    both-face rendering behind the CSS display toggle;
 *  - the `cc-winner-sparkle` overlay lands on the poster face ONLY when the
 *    `sparkle` prop is passed (winner banner only — the People's Choice
 *    banner never gets it).
 *
 * next/dynamic is vi-mocked to a synchronous stub so the module renders under
 * renderToStaticMarkup without pulling react-konva (which must never evaluate
 * during SSR) — same reason the real component imports it with ssr:false.
 * No jsdom: kept to SSR string assertions only.
 */

import * as React from "react";
import { describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";

vi.mock("next/dynamic", async () => {
  const React = await import("react");
  return {
    // next/dynamic(loader, opts) — called once at Standings module scope.
    // The loader is deliberately NEVER invoked (react-konva stays unloaded);
    // a synchronous stub stands in for CardCanvas.
    default: () =>
      function CardCanvasStub(props: Record<string, unknown>) {
        return React.createElement("div", {
          className: "cc-canvas-wrap",
          "data-testid": "card-canvas-stub",
          "data-fill-container": props.fillContainer === true ? "true" : "false",
          "data-greeting": typeof props.greeting === "string" ? props.greeting : "",
          "data-resize-signal":
            typeof props.resizeSignal === "number" ? String(props.resizeSignal) : "",
          "data-building": props.building === false ? "false" : "true",
        });
      },
  };
});

import {
  PeoplesChoiceBanner,
  WinnerBanner,
  type BannerFlipCard,
} from "@/components/Standings";
import type { ClientTeam } from "@/lib/store";

/** Minimal ClientTeam projection (fields the flip payload is built from). */
function makeTeam(overrides: Partial<ClientTeam> = {}): ClientTeam {
  return {
    id: "team-1",
    name: "Team Alpha",
    label: "A",
    memberCount: 2,
    members: [],
    itemCount: 0,
    greeting: { text: "A craft a day keeps the boredom away", status: "approved" },
    items: [],
    layout: null,
    activity: [],
    critique: null,
    ...overrides,
  };
}

/** The exact payload gm/page.tsx pre-resolves from the winning team's row. */
function makeCard(team: ClientTeam = makeTeam()): BannerFlipCard {
  return {
    items: team.items,
    layout: team.layout,
    greeting: team.greeting.text,
    cardRatioW: 5, // deliberately NOT the 3/4 default — proves propagation
    cardRatioH: 7,
    teamLabel: `Team ${team.label}`,
  };
}

const POSTER = "/static/montages/g1/t1/poster.png";

describe("Standings banners (SSR) — tap-to-flip results banners", () => {
  it("WinnerBanner without card: static poster only — NO flip-button semantics", () => {
    const html = renderToStaticMarkup(
      <WinnerBanner label="Team A" posterUrl={POSTER} />,
    );

    // The static poster img renders in the plain .cc-montage box…
    expect(html).toContain(`src="${POSTER}"`);
    expect(html).toContain("cc-montage");
    // …and there is NO button-like flip control (no card payload → no flip).
    expect(html).not.toContain('role="button"');
    expect(html).not.toContain("banner-flip");
    // The CardCanvas stub is never rendered (sticker face needs `card`).
    expect(html).not.toContain("card-canvas-stub");
    // No sparkle overlay anywhere.
    expect(html).not.toContain("cc-winner-sparkle");
  });

  it("WinnerBanner with card + sparkle: tap-to-flip control, both faces, sparkle class", () => {
    const html = renderToStaticMarkup(
      <WinnerBanner label="Team A" posterUrl={POSTER} card={makeCard()} sparkle />,
    );

    // Button-like flip control with pressed state + accessible label.
    expect(html).toContain('data-testid="banner-flip"');
    expect(html).toContain('role="button"');
    expect(html).toContain('aria-pressed="false"');
    expect(html).toContain('aria-label="flip between AI poster and sticker card"');

    // BOTH faces stay mounted: the poster <img> AND the sticker CardCanvas.
    expect(html).toContain(`src="${POSTER}"`);
    expect(html).toContain('data-testid="card-canvas-stub"');

    // The sticker face gets the flip payload through the CardCanvas props.
    expect(html).toContain('data-greeting="A craft a day keeps the boredom away"');
    expect(html).toContain('data-fill-container="true"');
    expect(html).toContain('data-resize-signal="0"');
    expect(html).toContain('data-building="false"');

    // sparkle → the poster face wrapper carries the overlay class.
    expect(html).toContain("cc-winner-sparkle");
  });

  it("WinnerBanner with card but no sparkle: flip control WITHOUT the sparkle class", () => {
    const html = renderToStaticMarkup(
      <WinnerBanner label="Team A" posterUrl={POSTER} card={makeCard()} />,
    );

    expect(html).toContain('data-testid="banner-flip"');
    expect(html).toContain('role="button"');
    expect(html).not.toContain("cc-winner-sparkle");
  });

  it("PeoplesChoiceBanner with card: flip control, both faces, never sparkly", () => {
    const html = renderToStaticMarkup(
      <PeoplesChoiceBanner label="Team B" posterUrl={POSTER} card={makeCard()} />,
    );

    expect(html).toContain('data-testid="banner-flip"');
    expect(html).toContain('role="button"');
    expect(html).toContain('aria-pressed="false"');
    // Both faces mounted here too.
    expect(html).toContain(`src="${POSTER}"`);
    expect(html).toContain('data-testid="card-canvas-stub"');
    // The crowd-favourite banner NEVER gets the winner sparkle overlay.
    expect(html).not.toContain("cc-winner-sparkle");
  });
});
