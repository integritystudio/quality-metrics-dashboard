/**
 * `PUT /api/org/privacy/categories/:category`: turns one redaction category off, or back on, for
 * the active org's turns (REDACTION-CONTENT-LEVELS step 4). Forwarded, signed and with the
 * caller's own Auth0 token, to the parent's api-provisioning-receiver, which checks the caller's
 * owner or admin membership again and alone writes the setting to D1.
 */
import type { Hono } from 'hono';
import { z } from 'zod';
import { isDisableableCategory } from 'observability-toolkit-turn-content';
import { HttpStatus } from '../src/lib/http-constants.js';
import {
  PRIVACY_CATEGORY_API_PATH,
  PRIVACY_KV_KEY,
  PrivacyStatusSchema,
  SetPrivacyCategoryRequestSchema,
  type PrivacyStatus,
} from '../src/lib/validation/privacy-schemas.js';
import { KV_SCHEMA_VERSION, orgPrefixedKey } from '../src/lib/worker-contract.js';
import { requireOrgAdmin } from './admin-routes.js';
import { readJsonBody, unauthorized, type AppContext, type AppEnv } from './app-context.js';
import { bearerToken } from './auth.js';
import { CLIENT_IP_HEADER, postToReceiver, receiverAccess } from './receiver-client.js';
import { logAuditEvent } from './supabase.js';
import {
  ERR_PRIVACY_CATEGORY,
  ERR_PRIVACY_CHANGE_FAILED,
  ERR_PRIVACY_OWNER_OR_ADMIN,
  ERR_PRIVACY_TOO_MANY_CHANGES,
  ERR_PRIVACY_UNAVAILABLE,
  NO_RESPONSE_STATUS,
} from './error-messages.js';

const RECEIVER_ACTION = 'set_redaction_category';

/** The receiver refusals passed on, in this worker's words; any other answer but a 200 is a 502. */
const REFUSALS = new Map([
  [HttpStatus.Forbidden, ERR_PRIVACY_OWNER_OR_ADMIN],
  [HttpStatus.TooManyRequests, ERR_PRIVACY_TOO_MANY_CHANGES],
  [HttpStatus.ServiceUnavailable, ERR_PRIVACY_UNAVAILABLE],
] as const);
type RefusalStatus = Parameters<typeof REFUSALS.get>[0];

/**
 * Stores the status the change left, as the hourly KV sync would, so a reload shows it at once.
 * The change is already made in D1: a failed write is logged, and the next sync corrects it.
 */
async function storeStatus(c: AppContext, status: PrivacyStatus): Promise<void> {
  try {
    await c.env.DASHBOARD.put(orgPrefixedKey(c.get('orgId'), PRIVACY_KV_KEY), JSON.stringify({ v: KV_SCHEMA_VERSION, data: status }));
  } catch (err) {
    console.error('[privacy] storing the changed status failed:', err instanceof Error ? err.message : String(err));
  }
}

/** `changed` is false when the category already had the requested value. */
const ReceiverReplySchema = z.object({ changed: z.boolean(), status: PrivacyStatusSchema });

/** The receiver's reply, when its status is the active org's. */
async function replyFrom(c: AppContext, res: Response): Promise<z.infer<typeof ReceiverReplySchema> | undefined> {
  const parsed = ReceiverReplySchema.safeParse(await res.json().catch(() => null));
  return parsed.success && parsed.data.status.orgId === c.get('orgId') ? parsed.data : undefined;
}

/** The browser's answer to a change the receiver did not confirm: its refusal in our words, or a 502. */
function failedChange(c: AppContext, receiverStatus: number | undefined): Response {
  const refusal = REFUSALS.get(receiverStatus as RefusalStatus);
  if (refusal) return c.json({ error: refusal }, receiverStatus as RefusalStatus);
  console.error(`[privacy] receiver ${RECEIVER_ACTION} returned ${receiverStatus ?? NO_RESPONSE_STATUS}`);
  return c.json({ error: ERR_PRIVACY_CHANGE_FAILED }, HttpStatus.BadGateway);
}

export function registerPrivacyRoutes(app: Hono<AppEnv>): void {
  app.put(`${PRIVACY_CATEGORY_API_PATH}/:category`, requireOrgAdmin, async (c) => {
    const category = c.req.param('category');
    if (!isDisableableCategory(category)) return c.json({ error: ERR_PRIVACY_CATEGORY }, HttpStatus.BadRequest);
    const { redacted } = await readJsonBody(c, SetPrivacyCategoryRequestSchema);
    const access = receiverAccess(c.env);
    if (!access) return c.json({ error: ERR_PRIVACY_UNAVAILABLE }, HttpStatus.ServiceUnavailable);
    const jwt = bearerToken(c);
    if (!jwt) return unauthorized(c);

    const res = await postToReceiver(access, { action: RECEIVER_ACTION, jwt, organization_id: c.get('orgId'), category, redacted }, c.req.header(CLIENT_IP_HEADER));
    const reply = res?.status === HttpStatus.Ok ? await replyFrom(c, res) : undefined;
    if (!reply) return failedChange(c, res?.status);
    if (reply.changed) logAuditEvent(c, redacted ? 'privacy.category_on' : 'privacy.category_off', c.get('session').appUserId, { organizationId: c.get('orgId') });
    await storeStatus(c, reply.status);
    return c.json(reply.status);
  });
}
