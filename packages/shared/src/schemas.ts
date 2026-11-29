/**
 * @cardcrafters/shared — zod schemas.
 *
 * Two groups:
 * (a) AI output schemas — every LLM call's JSON output is parsed with these
 *     before the result is used (exported for the router in Step 4).
 * (b) WebSocket payload schemas — the server validates ALL client→server
 *     payloads with these; clients import the same schemas for typing.
 *     Server→client event schemas are `.passthrough()` where the payload is
 *     still evolving, so extra fields survive instead of being stripped.
 *
 * Uses the zod v3 API (matches zod ^3 installed by Step 0).
 */

import { z } from "zod";

import { CARD_COORD_SPACE, MONTAGE_STRATEGIES, PHASE_VALUES } from "./constants";

// ---------------------------------------------------------------------------
// Shared fragments
// ---------------------------------------------------------------------------

export const greetingAlignSchema = z.enum(["left", "center", "right"]);
export type GreetingAlign = z.infer<typeof greetingAlignSchema>;

export const greetingStyleSchema = z
  .object({
    font: z.string().min(1).optional(),
    color: z.string().regex(/^#[0-9a-fA-F]{3,8}$/).optional(),
    align: greetingAlignSchema.optional(),
    /** Y position in the normalized 0–1000 card space. */
    y: z.number().finite().min(0).max(CARD_COORD_SPACE).optional(),
  })
  .strict();
// NOTE: the matching DTO type lives in types.ts (GreetingStyle); schemas.ts
// deliberately does not re-export a same-named inferred type to avoid barrel
// export ambiguity.

/** Coordinates in the normalized 0–1000 card space. */
const coord = z.number().finite().min(0).max(CARD_COORD_SPACE);

// ---------------------------------------------------------------------------
// (a) AI output schemas
// ---------------------------------------------------------------------------

/** Step: prompt validation. Extracts a normalized subject from the raw prompt. */
export const promptValidationSchema = z
  .object({
    valid: z.boolean(),
    /** Why the prompt was rejected ("" or explanatory text when valid). */
    reason: z.string(),
    normalized_subject: z.string().min(1),
    example_fix: z.string().optional(),
  })
  .strict();
export type PromptValidation = z.infer<typeof promptValidationSchema>;

/**
 * Step: moderation.
 * NOTE: prompts about real people / celebrities are ALLOWED; only contentious
 * figures (criminals, politicians) are blocked, via category
 * "contentious_figure". Generic policy violations use "other".
 */
export const moderationCategorySchema = z.enum([
  "none",
  "hate",
  "sexual",
  "violence",
  "dangerous",
  "contentious_figure",
  "other",
]);
export type ModerationCategory = z.infer<typeof moderationCategorySchema>;

export const moderationSchema = z
  .object({
    safe: z.boolean(),
    category: moderationCategorySchema,
    reason: z.string(),
  })
  .strict();
export type Moderation = z.infer<typeof moderationSchema>;

/** Step: greeting generation — several variations for the team to pick from. */
export const greetingVariationsSchema = z
  .object({
    variations: z.array(z.string().min(1)).min(1).max(10),
  })
  .strict();
export type GreetingVariations = z.infer<typeof greetingVariationsSchema>;

/** Step: style derivation — derives a card art style from the prompt batch. */
export const lineWeightSchema = z.enum(["thin", "medium", "bold"]);
export type LineWeight = z.infer<typeof lineWeightSchema>;

export const styleDerivationSchema = z
  .object({
    styleName: z.string().min(1),
    /** Hex colors, e.g. ["#ff0000", "#fff"]. */
    palette: z.array(z.string().regex(/^#[0-9a-fA-F]{3,8}$/)).min(1),
    lineWeight: lineWeightSchema,
    mood: z.string().min(1),
    /** Appended to every image generation prompt for style consistency. */
    imagePromptSuffix: z.string().min(1),
  })
  .strict();
export type StyleDerivation = z.infer<typeof styleDerivationSchema>;

/**
 * Per-item layout hint (Step: layout composition). OPTIONAL — the semantic-
 * grouping upgrade added `subject`/`hints` without breaking the original
 * contract: every field here is optional and the whole array is optional, so
 * older outputs (and the pre-hint solver path) keep parsing.
 */
// Tolerant of unknown keys (default zod strip mode): live models occasionally
// add fields the contract never promised (e.g. `spread_unit`, `unit`, `notes`)
// and a strict object would throw the WHOLE response away over harmless extras.
export const layoutItemHintSchema = z
  .object({
    itemId: z.string().min(1),
    /** "focal" = the visually dominant sticker of its group, else "support". */
    role: z.enum(["focal", "support"]).optional(),
    /** Which sticker this one should tilt/face toward: another item's id, or
     *  the literal "group_center" to face the middle of its own group. */
    tiltToward: z.string().min(1).optional(),
    /** Size/importance ordering within the composition, 0..1 (1 = biggest). */
    importance: z.number().finite().min(0).max(1).optional(),
  });
export type LayoutItemHint = z.infer<typeof layoutItemHintSchema>;

/** Step: layout composition — suggests where to group items on the card. */
export const layoutCompositionSchema = z
  .object({
    focalPoint: z.object({ x: coord, y: coord }).strict(),
    groups: z
      .array(
        z
          .object({
            itemIds: z.array(z.string().min(1)).min(1),
            cx: coord,
            cy: coord,
            spread: z.number().finite().min(0),
            /** Short label for what the group depicts (e.g. "nature scene").
             *  Optional so pre-upgrade outputs still parse. */
            subject: z.string().min(1).optional(),
          }),
      )
      .min(1),
    /** Per-item orientation/importance hints (see layoutItemHintSchema).
     *  Optional + omittable so the original contract stays backward compatible. */
    hints: z.array(layoutItemHintSchema).optional(),
    textZone: z
      .object({ x: coord, y: coord, w: coord, h: coord })
      .strict(),
    suggestedGreetingStyle: greetingStyleSchema,
  });
export type LayoutComposition = z.infer<typeof layoutCompositionSchema>;

/**
 * Step: layout critique — a VISION model's verdict on the RENDERED card image
 * (see server/render/card-render.ts). The rendered PNG is sent as an image_url
 * content part; the model answers with this strict JSON shape.
 */
export const layoutCritiqueSchema = z
  .object({
    /** 0–100 composition quality score. */
    score: z.number().int().min(0).max(100),
    /** Concrete issues (focal unclear, dead space, crowding, collision,
     *  imbalance); each capped at 200 chars to keep payloads/GM UI sane. */
    issues: z.array(z.string().max(200)).max(10),
    /** Whether ONE sticker clearly dominates the composition (focal point). */
    focalOk: z.boolean(),
  })
  .strict();
export type LayoutCritique = z.infer<typeof layoutCritiqueSchema>;

/**
 * Step: final montage pass — color-grade adjustments the compositor applies
 * to the rendered card (server/render): temperature shifts, saturation &
 * contrast multipliers, vignette strength. All bounded so a wild model output
 * can never wash out or black out the card.
 */
export const montageGradingSchema = z
  .object({
    /** Color temperature shift (−1 cool … +1 warm), applied as an overlay. */
    temperature: z.number().min(-1).max(1),
    /** Saturation multiplier (0.5 = muted … 1.5 = punchy). */
    saturation: z.number().min(0.5).max(1.5),
    /** Contrast multiplier (0.5 = flat … 1.5 = dramatic). */
    contrast: z.number().min(0.5).max(1.5),
    /** Vignette strength (0 = none … 1 = full edge darkening). */
    vignette: z.number().min(0).max(1),
  })
  .strict();
export type MontageGrading = z.infer<typeof montageGradingSchema>;

/**
 * Step: final montage pass — the SAME composition-hints contract as
 * layoutCompositionSchema (focalPoint / groups / hints / textZone /
 * suggestedGreetingStyle) so the solver consumes it identically, PLUS:
 *  - strategy: which MONTAGE_STRATEGIES arrangement to build (movie-poster
 *    rubric — hero center, supporting cast, scene cohesion).
 *  - relaxOverlap: AI opt-in that lets the compositor exceed the strict
 *    MAX_PAIRWISE_OVERLAP cap by MONTAGE_OVERLAP_RELAX_FACTOR for blended
 *    sticker edges (final pass only — never during BUILD).
 */
// NOTE: no `.strict()` here either — same tolerance as the base composition:
// unknown model-added keys are stripped, not fatal.
export const layoutMontageSchema = layoutCompositionSchema
  .extend({
    strategy: z.enum(MONTAGE_STRATEGIES),
    /** True only if soft overlaps would visibly improve blending. */
    relaxOverlap: z.boolean().optional(),
  });
export type LayoutMontage = z.infer<typeof layoutMontageSchema>;

/**
 * Step: montage prompt — ONE vivid image prompt for the team montage (final
 * card). Describes a single cohesive full-bleed greeting-card illustration
 * incorporating every sticker subject, with space for the greeting text.
 * No character cap: longer rich prompts must generate fully (maxTokens is
 * raised to 1200 in config/ai-tasks.json to match).
 */
export const montagePromptSchema = z
  .object({
    prompt: z.string().trim().min(1),
  })
  .strict();
export type MontagePrompt = z.infer<typeof montagePromptSchema>;

// ---------------------------------------------------------------------------
// (b) WebSocket payloads — client → server (strict: reject unknown fields)
// ---------------------------------------------------------------------------

export const roleSchema = z.enum(["player", "gm", "presenter"]);
export type Role = z.infer<typeof roleSchema>;

export const joinSchema = z
  .object({
    role: roleSchema,
    joinToken: z.string().min(1).optional(),
    nickname: z.string().min(1).max(24).optional(),
    /** Client-held session token (also accepted via handshake auth/cookie).
     *  Sent together with joinToken so the server can compare the session's
     *  team against the URL's link and prefer the link (join-client flow). */
    sessionToken: z.string().min(1).optional(),
  })
  .strict();
export type JoinPayload = z.infer<typeof joinSchema>;

// ---------------------------------------------------------------------------
// Demo mode payloads (in-memory demo rooms — server/demo/demo-hub.ts)
// ---------------------------------------------------------------------------

/** Join (or rejoin) a demo room: playerToken is present on the rejoin path. */
export const demoJoinSchema = z
  .object({
    demoId: z.string().min(1).max(64),
    playerToken: z.string().min(1).optional(),
  })
  .strict();
export type DemoJoinPayload = z.infer<typeof demoJoinSchema>;

/** Leave a demo room (token required — identifies the player). */
export const demoLeaveSchema = z
  .object({
    demoId: z.string().min(1).max(64),
    playerToken: z.string().min(1),
  })
  .strict();
export type DemoLeavePayload = z.infer<typeof demoLeaveSchema>;

/** GM-scoped demo payloads (subscribe / end) — id only. */
export const demoGmSchema = z
  .object({
    demoId: z.string().min(1).max(64),
  })
  .strict();
export type DemoGmPayload = z.infer<typeof demoGmSchema>;

/** Player submits a demo sticker prompt (server→server limit checks in the hub). */
export const demoPromptSchema = z
  .object({
    demoId: z.string().min(1).max(64),
    playerToken: z.string().min(1),
    prompt: z.string().min(1).max(200),
  })
  .strict();
export type DemoPromptPayload = z.infer<typeof demoPromptSchema>;

/** One READY sticker on a demo card (join-ack entry + demo:sticker:ready body). */
export const demoStickerSchema = z
  .object({
    itemId: z.string().min(1),
    imageUrl: z.string().min(1),
    width: z.number().positive(),
    height: z.number().positive(),
    placement: z
      .object({
        x: z.number(),
        y: z.number(),
        scale: z.number().positive(),
        rotation: z.number(),
      })
      .strict(),
    playerNumber: z.number().int().positive(),
  })
  .strict();
export type DemoSticker = z.infer<typeof demoStickerSchema>;

/** Player requests the AI montage poster for their demo card (hub decides dedup/retry). */
export const demoPosterSchema = z
  .object({
    demoId: z.string().min(1).max(64),
    playerToken: z.string().min(1),
  })
  .strict();
export type DemoPosterPayload = z.infer<typeof demoPosterSchema>;

/** One READY AI poster on a demo card (demo:poster:ready body + demo:join ack `poster`). */
export const demoPosterImageSchema = z
  .object({
    playerNumber: z.number().int().positive(),
    imageUrl: z.string().min(1),
    width: z.number().positive(),
    height: z.number().positive(),
  })
  .strict();
export type DemoPosterImage = z.infer<typeof demoPosterImageSchema>;

export const promptSubmitSchema = z
  .object({
    text: z.string().min(1).max(200),
  })
  .strict();
export type PromptSubmitPayload = z.infer<typeof promptSubmitSchema>;

/**
 * Player rates one ANONYMOUS card: {cardId, score} — the client only knows
 * the shuffled card ids ("Card A"…), never team ids (except its own card),
 * so the server resolves cardId → target team (see flows/scoring.ts).
 */
export const scoreSubmitSchema = z
  .object({
    cardId: z.string().min(1),
    score: z.number().int().min(1).max(10),
  })
  .strict();
export type ScoreSubmitPayload = z.infer<typeof scoreSubmitSchema>;

/** GM ends BUILD early → SCORING ("Start scoring" button). */
export const gmStopBuildSchema = z.object({}).strict();
/** GM ends SCORING early → JUDGING ("Go to judging" button). */
export const gmStopScoringSchema = z.object({}).strict();
/** GM extends the running BUILD/SCORING timer by 1 minute ("+1 min" button). */
export const gmExtendTimerSchema = z.object({}).strict();

export const gmRemoveItemSchema = z.object({ itemId: z.string().min(1) }).strict();
export const gmKickSchema = z.object({ playerId: z.string().min(1) }).strict();
/** GM proposes/changes the round theme (LOBBY → GREETINGS, or re-propose). */
export const gmSetThemeSchema = z.object({ theme: z.string().min(1).max(100) }).strict();
export type GmSetThemePayload = z.infer<typeof gmSetThemeSchema>;
/** GM approves the greetings step → BUILD. */
export const gmApproveGreetingsSchema = z.object({}).strict();
export type GmApproveGreetingsPayload = z.infer<typeof gmApproveGreetingsSchema>;
export const gmRegenGreetingSchema = z.object({ teamId: z.string().min(1) }).strict();
export type GmRegenGreetingPayload = z.infer<typeof gmRegenGreetingSchema>;
/** GM hand-edits a team's greeting text (persists status "edited"). */
export const gmUpdateGreetingSchema = z
  .object({ teamId: z.string().min(1), text: z.string().trim().min(1).max(60) })
  .strict();
export type GmUpdateGreetingPayload = z.infer<typeof gmUpdateGreetingSchema>;
export const judgePickSchema = z.object({ teamId: z.string().min(1) }).strict();
export const revealAckSchema = z.object({}).strict();

// ---------------------------------------------------------------------------
// (b) WebSocket payloads — server → client events (passthrough where the
// payload is still evolving, so additive fields survive on old clients)
// ---------------------------------------------------------------------------

/** Epoch-milliseconds timestamp. */
const epochMs = z.number().finite().int().nonnegative();

export const phaseChangedSchema = z
  .object({
    phase: z.enum(PHASE_VALUES),
    /** Round the phase change belongs to (stamped by the hub envelope). The
     *  reducer reads it off the RAW payload too (see store.tsx phaseChanged
     *  case) so a round bump is never silently stripped. */
    round: z.number().int().optional(),
    /** Absolute epoch ms when the phase timer expires (absent = untimed). */
    phaseEndsAt: epochMs.optional(),
    /** For SCORING: latest moment a score may still be changed. */
    cutoffAt: epochMs.optional(),
    serverNow: epochMs,
  })
  .passthrough();
export type PhaseChangedEvent = z.infer<typeof phaseChangedSchema>;

export const placementSchema = z.object({
  itemId: z.string().min(1),
  x: z.number().finite(),
  y: z.number().finite(),
  scale: z.number().finite().positive(),
  /** Degrees. */
  rotation: z.number().finite(),
  zIndex: z.number().finite().int(),
});
// NOTE: the matching DTO type lives in types.ts (Placement).

export const itemPendingSchema = z
  .object({
    itemId: z.string().min(1),
    promptRaw: z.string(),
    nickname: z.string().min(1),
    createdAt: epochMs,
  })
  .passthrough();

export const itemReadySchema = z
  .object({
    itemId: z.string().min(1),
    imageUrl: z.string().min(1),
    width: z.number().positive().optional(),
    height: z.number().positive().optional(),
  })
  .passthrough();

export const itemRejectedSchema = z
  .object({ itemId: z.string().min(1), reason: z.string() })
  .passthrough();

export const itemFailedSchema = z
  .object({ itemId: z.string().min(1), reason: z.string() })
  .passthrough();

export const itemRemovedSchema = z.object({ itemId: z.string().min(1) }).passthrough();

export const layoutUpdatedSchema = z
  .object({
    version: z.number().int().nonnegative(),
    placements: z.array(placementSchema),
    greetingStyle: greetingStyleSchema.optional(),
    source: z.string().min(1),
  })
  .passthrough();
export type LayoutUpdatedEvent = z.infer<typeof layoutUpdatedSchema>;

export const winnerAnnouncedSchema = z
  .object({
    winnerTeamId: z.string().min(1),
    label: z.string().min(1),
    peoplesChoiceTeamId: z.string().min(1).optional(),
    // Banner posters (winner + People's Choice): READY-montage imageUrl when
    // the poster landed, null otherwise (no pick / not READY) — the client
    // renders the plain text-only banner for null.
    winnerPosterUrl: z.string().min(1).nullable().optional(),
    peoplesChoicePosterUrl: z.string().min(1).nullable().optional(),
  })
  .passthrough();
export type WinnerAnnouncedEvent = z.infer<typeof winnerAnnouncedSchema>;

export const errorSchema = z
  .object({ code: z.string().min(1), message: z.string() })
  .passthrough();
export type ErrorEvent = z.infer<typeof errorSchema>;