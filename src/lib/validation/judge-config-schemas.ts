/**
 * An org's specified judge (parent docs/roadmap/judge-model-tiers.md, Phase 4), as the settings
 * page and `/api/admin/judge` exchange it. The provider key travels only in a save request: no
 * response carries it, and the worker never stores it, forwarding it to the provisioning
 * receiver, which hands it to AI Gateway.
 *
 * The provider list and model pattern repeat the receiver's (`services/api-provisioning-receiver/
 * src/schemas.ts`) and the `org_judge_configs` CHECK constraints: three deployables, no shared
 * package. Change all three together. JUDGE_VENDORS repeats the receiver's JUDGE_VENDORS constant
 * and the `org_judge_keys` table's CHECK constraint (vendor id `x_ai`, never the gateway slug
 * `grok`).
 */
import { z } from 'zod';
import { SupabaseTimestampSchema } from './auth-schemas.js';

/** The worker route the settings page reads and writes. */
export const JUDGE_CONFIG_API_PATH = '/api/admin/judge';
/** Per-vendor key routes: `${JUDGE_KEY_API_PATH}/:vendor`. */
export const JUDGE_KEY_API_PATH = `${JUDGE_CONFIG_API_PATH}/keys`;

export const JUDGE_PROVIDERS = ['anthropic', 'openai', 'grok'] as const; // AI Gateway's slugs; `grok` is xAI
export const JudgeProviderSchema = z.enum(JUDGE_PROVIDERS);
export type JudgeProvider = z.infer<typeof JudgeProviderSchema>;

/** The vendor id: `x_ai` for xAI (not the gateway slug `grok`). Repeats the receiver's JUDGE_VENDORS. */
export const JUDGE_VENDORS = ['anthropic', 'openai', 'x_ai'] as const;
export const JudgeVendorIdSchema = z.enum(JUDGE_VENDORS);
export type JudgeVendorId = z.infer<typeof JudgeVendorIdSchema>;

// Lowercase alphanumeric with dots, colons, hyphens; 1–128 chars. Match: "claude-3-5-sonnet-20241022". Reject: "Claude" (uppercase) or "" (empty).
// https://regex101.com/r/kZbZp5/1
export const JUDGE_MODEL_ID_PATTERN = /^[a-z0-9][a-z0-9.:-]{0,127}$/;
export const MAX_JUDGE_API_KEY_LENGTH = 512;

export const JudgeModelIdSchema = z.string().trim().regex(JUDGE_MODEL_ID_PATTERN);

export const SetJudgeConfigRequestSchema = z.object({
  provider: JudgeProviderSchema,
  model: JudgeModelIdSchema,
  // Left out to change the model on the key the provider already has.
  apiKey: z.string().trim().min(1).max(MAX_JUDGE_API_KEY_LENGTH).optional(),
});
export type SetJudgeConfigRequest = z.infer<typeof SetJudgeConfigRequestSchema>;

/** A `SET_JUDGE_KEY` inbox request: one vendor's key (the active model stays). */
export const SetJudgeKeyRequestSchema = z.object({
  apiKey: z.string().trim().min(1).max(MAX_JUDGE_API_KEY_LENGTH),
});

/** An `org_judge_configs` row as the worker selects it. */
export const JudgeConfigRowSchema = z.object({
  provider: JudgeProviderSchema,
  model: z.string(),
  updated_at: SupabaseTimestampSchema,
});

/** An `org_judge_keys` row as the worker selects it. */
export const JudgeKeyRowSchema = z.object({
  provider: JudgeProviderSchema,
  key_preview: z.string().nullable(),
  updated_at: SupabaseTimestampSchema,
  last_rejected_at: SupabaseTimestampSchema.nullable(),
});

/** One stored key record, as the GET response and the page exchange it. */
export const JudgeKeyRecordSchema = z.object({
  vendor: JudgeVendorIdSchema,
  keyPreview: z.string().nullable(),
  updatedAt: SupabaseTimestampSchema,
  /** When the vendor last refused the key on a judge call (review finding 6); null when it never has. */
  lastRejectedAt: SupabaseTimestampSchema.nullable(),
});
export type JudgeKeyRecord = z.infer<typeof JudgeKeyRecordSchema>;

/**
 * The GET response: the active selection and every stored key. `active` is null when the org has
 * chosen no judge; `keys` is empty when it holds no keys. A key may exist without an active
 * selection (the selection was cleared), and an active selection always has a matching key (the
 * foreign key ensures it).
 */
export const JudgeConfigViewSchema = z.object({
  active: z.object({ vendor: JudgeVendorIdSchema, model: z.string() }).nullable(),
  keys: z.array(JudgeKeyRecordSchema),
});
export type JudgeConfigView = z.infer<typeof JudgeConfigViewSchema>;

/** The active org's judge changes, newest first. */
export const JUDGE_HISTORY_API_PATH = `${JUDGE_CONFIG_API_PATH}/history`;

/** The most changes one history read answers. */
export const JUDGE_HISTORY_LIMIT = 100;

export const JUDGE_HISTORY_ACTIONS = ['key_stored', 'key_replaced', 'key_removed', 'model_set', 'model_cleared'] as const;

/** One `org_judge_config_history` row as selected. */
export const JudgeHistoryRowSchema = z.object({
  action: z.enum(JUDGE_HISTORY_ACTIONS),
  provider: JudgeProviderSchema,
  model: z.string().nullable(),
  actor: z.string().nullable(),
  changed_at: SupabaseTimestampSchema,
});

export const JudgeHistoryEntrySchema = z.object({
  action: z.enum(JUDGE_HISTORY_ACTIONS),
  vendor: JudgeVendorIdSchema,
  model: z.string().nullable(),
  actor: z.object({ id: z.string(), email: z.string().nullable() }).nullable(),
  changedAt: SupabaseTimestampSchema,
});
export type JudgeHistoryEntry = z.infer<typeof JudgeHistoryEntrySchema>;

export const JudgeHistoryViewSchema = z.object({
  changes: z.array(JudgeHistoryEntrySchema),
});
export type JudgeHistoryView = z.infer<typeof JudgeHistoryViewSchema>;
