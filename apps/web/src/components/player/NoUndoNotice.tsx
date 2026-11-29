"use client";

/**
 * NoUndoNotice — one-time "prompts can't be undone" heads-up card shown before
 * the player's first accepted submission (persisted via localStorage so it
 * stays dismissed across reconnects).
 *
 * Ack rule: per default `ackKey` the dismissal is forever (global key);
 * pass `${NOUNDO_ACK_KEY}:${gameCode}` to scope the ack to ONE GAME — the
 * notice shows once per game (every fresh game code dismisses anew). The
 * render condition (build phase + empty ledger) already covers mid-build
 * joiners, so this key is the only per-game knob.
 */

import { useState } from "react";

export const NOUNDO_ACK_KEY = "cc_noundo_ack";

export interface NoUndoNoticeProps {
  /** Stable identity for tests (DOM queries). */
  testId?: string;
  /** localStorage key the ack is persisted under. Default: the global
   *  NOUNDO_ACK_KEY (dismissed forever). Pass
   *  `${NOUNDO_ACK_KEY}:${gameCode}` for a per-game ack. */
  ackKey?: string;
}

function alreadyAcknowledged(key: string): boolean {
  try {
    return window.localStorage.getItem(key) === "1";
  } catch {
    return false;
  }
}

export default function NoUndoNotice({
  testId = "no-undo-notice",
  ackKey = NOUNDO_ACK_KEY,
}: NoUndoNoticeProps) {
  // Lazy init reads localStorage once; in jsdom-less SSR contexts the try/catch
  // in alreadyAcknowledged() keeps this safe.
  const [visible, setVisible] = useState<boolean>(() => !alreadyAcknowledged(ackKey));

  if (!visible) return null;
  return (
    <aside className="cc-notice" aria-label="important notice" data-testid={testId}>
      <p>
        Heads-up: prompts can’t be edited, undone, or deleted once accepted — the AI draws
        what you send.
      </p>
      <button
        type="button"
        className="cc-btn cc-btn-small"
        data-testid="no-undo-got-it"
        onClick={() => {
          try {
            window.localStorage.setItem(ackKey, "1");
          } catch {
            // private mode — dismiss for this session only
          }
          setVisible(false);
        }}
      >
        Got it
      </button>
    </aside>
  );
}
