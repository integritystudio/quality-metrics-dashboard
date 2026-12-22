/**
 * An org's privacy status as the dashboard shows it: the parent's `GET /v1/privacy` shape
 * (`privacyStatusSchema` in the parent's `src/lib/validation/api-schemas.ts`), written to KV as
 * `org:<id>:privacy` by the parent's KV sync Workflow from D1 (REDACTION-CONTENT-LEVELS step 3).
 * Levels and categories are read as strings, so a level or category the parent adds shows as
 * written instead of failing the page.
 */
import { z } from 'zod';

export const PRIVACY_API_PATH = '/api/org/privacy';
/** `PUT <this>/<category>` with `SetPrivacyCategoryRequestSchema` answers the changed `PrivacyStatus`. */
export const PRIVACY_CATEGORY_API_PATH = `${PRIVACY_API_PATH}/categories`;

/** `redacted: false` leaves the category's matches in the turns the org ships. */
export const SetPrivacyCategoryRequestSchema = z.object({ redacted: z.boolean() });
export type SetPrivacyCategoryRequest = z.infer<typeof SetPrivacyCategoryRequestSchema>;

/**
 * The logical KV key, written per org as `org:<id>:privacy` (and bare for the home org). Lives here,
 * not in `kv-entry.ts`, so the Worker can import it: that module reaches Node-only `api-constants.ts`.
 */
export const PRIVACY_KV_KEY = 'privacy';

export const PrivacyStatusSchema = z.object({
  orgId: z.string(),
  contentLevel: z.string(),
  description: z.string(),
  storesTurnText: z.boolean(),
  omitsFreeText: z.boolean(),
  levelSetAt: z.string().nullable(),
  turnContentOptedOut: z.boolean(),
  rulesetVersion: z.number(),
  disabledCategories: z.array(z.string()),
  disableableCategories: z.array(z.string()),
  changes: z.array(z.object({
    setting: z.string(),
    oldValue: z.string().nullable(),
    newValue: z.string().nullable(),
    changedAt: z.string(),
    changedBy: z.string(),
  })),
  levels: z.array(z.object({ level: z.string(), description: z.string() })),
});

export type PrivacyStatus = z.infer<typeof PrivacyStatusSchema>;
