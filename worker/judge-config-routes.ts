/**
 * `/api/admin/judge`: the active org's specified judge (parent docs/roadmap/judge-model-tiers.md,
 * Phase 4). A read comes straight from Supabase `org_judge_configs` and `org_judge_keys`; a save
 * or removal is forwarded, signed and with the caller's own Auth0 token, to the parent's
 * api-provisioning-receiver, which checks the caller's membership again and alone holds the
 * credential that writes keys into AI Gateway. The provider key passes through in the save
 * request and is never stored, logged or echoed here.
 */
import type { Hono } from 'hono';
import { HttpStatus } from '../src/lib/http-constants.js';
import {
  JUDGE_CONFIG_API_PATH,
  JUDGE_KEY_API_PATH,
  JUDGE_HISTORY_API_PATH,
  JUDGE_VENDORS,
  JudgeConfigRowSchema,
  JudgeKeyRowSchema,
  SetJudgeConfigRequestSchema,
  SetJudgeKeyRequestSchema,
  type JudgeConfigView,
  type JudgeHistoryAction,
  type JudgeHistoryView,
  type JudgeVendorId,
} from '../src/lib/validation/judge-config-schemas.js';
import { vendorOfProvider } from '../src/lib/judge-vendors.js';
import { requireOrgAdmin } from './admin-routes.js';
import { internalError, parseRows, readJsonBody, unauthorized, type AppContext, type AppEnv } from './app-context.js';
import { bearerToken } from './auth.js';
import { CLIENT_IP_HEADER, postToReceiver, receiverAccess } from './receiver-client.js';
import { db, logAuditEvent } from './supabase.js';
import {
  ERR_FETCH_JUDGE_CONFIG,
  ERR_JUDGE_CONFIG_FAILED,
  ERR_JUDGE_CONFIG_OWNER_OR_ADMIN,
  ERR_JUDGE_CONFIG_CONFLICT,
  ERR_JUDGE_CONFIG_UNAVAILABLE,
  ERR_JUDGE_KEY_MISSING,
  ERR_JUDGE_KEY_REJECTED,
  NO_RESPONSE_STATUS,
} from './error-messages.js';

const JUDGE_CONFIGS_TABLE = 'org_judge_configs';
const JUDGE_KEYS_TABLE = 'org_judge_keys';
const JUDGE_HISTORY_TABLE = 'org_judge_config_history';
const JUDGE_HISTORY_LIMIT = 100;
const USERS_TABLE = 'users';

const RECEIVER_ACTION = {
  SET: 'set_judge_config',
  CLEAR: 'clear_judge_config',
  SET_KEY: 'set_judge_key',
  DELETE_KEY: 'delete_judge_key',
} as const;

/** True when `vendor` is a valid judge vendor id; narrows its type. */
function isJudgeVendorId(vendor: string): vendor is JudgeVendorId {
  return (JUDGE_VENDORS as readonly string[]).includes(vendor);
}

/** The receiver's 409 codes this worker words for the page; any other 409 is a 502 like the rest. */
const RECEIVER_CONFLICT_MESSAGE: Record<string, string> = {
  JUDGE_KEY_MISSING: ERR_JUDGE_KEY_MISSING,
  JUDGE_CONFIG_CONFLICT: ERR_JUDGE_CONFIG_CONFLICT,
  JUDGE_KEY_REJECTED: ERR_JUDGE_KEY_REJECTED,
};

/** This worker's wording for a receiver 409, or undefined for a code it does not word. */
async function conflictMessage(res: Response): Promise<string | undefined> {
  const body: unknown = await res.json().catch(() => null);
  const code: unknown = typeof body === 'object' && body !== null && 'code' in body ? body.code : undefined;
  return typeof code === 'string' ? RECEIVER_CONFLICT_MESSAGE[code] : undefined;
}

/** The receiver refusals this worker passes on in its own words; undefined for any other answer. */
async function passedThroughRefusal(c: AppContext, res: Response): Promise<Response | undefined> {
  if (res.status === HttpStatus.Forbidden) return c.json({ error: ERR_JUDGE_CONFIG_OWNER_OR_ADMIN }, HttpStatus.Forbidden);
  if (res.status === HttpStatus.ServiceUnavailable) return c.json({ error: ERR_JUDGE_CONFIG_UNAVAILABLE }, HttpStatus.ServiceUnavailable);
  const conflict = res.status === HttpStatus.Conflict ? await conflictMessage(res) : undefined;
  return conflict ? c.json({ error: conflict }, HttpStatus.Conflict) : undefined;
}

type ReceiverOutcome = { ok: true; body: unknown } | { ok: false; response: Response };

/**
 * Sends one judge action to the receiver and maps its answer: its 403 (not an owner or admin),
 * 503 (gateway unconfigured) and the two 409s named above pass through with this worker's
 * wording; anything else that is not a 200 is a 502, never the receiver's body.
 */
async function forward(c: AppContext, action: string, fields: Record<string, unknown>): Promise<ReceiverOutcome> {
  const access = receiverAccess(c.env);
  if (!access) return { ok: false, response: c.json({ error: ERR_JUDGE_CONFIG_UNAVAILABLE }, HttpStatus.ServiceUnavailable) };
  const jwt = bearerToken(c);
  if (!jwt) return { ok: false, response: unauthorized(c) };

  const res = await postToReceiver(access, { action, jwt, organization_id: c.get('orgId'), ...fields }, c.req.header(CLIENT_IP_HEADER));
  if (res?.status === HttpStatus.Ok) return { ok: true, body: await res.json().catch(() => null) };
  const refusal = res ? await passedThroughRefusal(c, res) : undefined;
  if (refusal) return { ok: false, response: refusal };
  console.error(`[judge-config] receiver ${action} returned ${res?.status ?? NO_RESPONSE_STATUS}`);
  return { ok: false, response: c.json({ error: ERR_JUDGE_CONFIG_FAILED }, HttpStatus.BadGateway) };
}

/**
 * Reads the org's active judge and all its stored keys from Supabase. Returns null on a read
 * failure (the caller returns a 500).
 */
async function readJudgeConfigView(c: AppContext): Promise<JudgeConfigView | null> {
  const orgId = c.get('orgId');
  const [activeResult, keysResult] = await Promise.all([
    db(c.env).from(JUDGE_CONFIGS_TABLE)
      .select('provider,model,updated_at')
      .eq('organization_id', orgId)
      .limit(1),
    db(c.env).from(JUDGE_KEYS_TABLE)
      .select('provider,key_preview,updated_at,last_rejected_at')
      .eq('organization_id', orgId)
      .order('provider'),
  ]);
  if (activeResult.error || keysResult.error) return null;

  const [activeRow] = parseRows(JudgeConfigRowSchema, activeResult.data);
  const keyRows = parseRows(JudgeKeyRowSchema, keysResult.data);

  return {
    active: activeRow ? { vendor: vendorOfProvider(activeRow.provider), model: activeRow.model } : null,
    keys: keyRows.map(({ provider, key_preview, updated_at, last_rejected_at }) => ({
      vendor: vendorOfProvider(provider),
      keyPreview: key_preview,
      updatedAt: updated_at,
      lastRejectedAt: last_rejected_at,
    })),
  };
}

async function readJudgeConfigHistory(c: AppContext): Promise<JudgeHistoryView | null> {
  const orgId = c.get('orgId');
  const historyResult = await db(c.env)
    .from(JUDGE_HISTORY_TABLE)
    .select('action,provider,model,actor,changed_at')
    .eq('organization_id', orgId)
    .order('changed_at', { ascending: false })
    .order('id', { ascending: false })
    .limit(JUDGE_HISTORY_LIMIT);
  if (historyResult.error) return null;

  const rows = (historyResult.data ?? []) as Array<{
    action: string; provider: string; model: string | null; actor: string | null; changed_at: string;
  }>;

  const actorIds = [...new Set(rows.flatMap(({ actor }) => (actor ? [actor] : [])))];
  const emailMap = new Map<string, string | null>();
  if (actorIds.length > 0) {
    const usersResult = await db(c.env).from(USERS_TABLE).select('id,email').in('id', actorIds);
    if (!usersResult.error) {
      const users = (usersResult.data ?? []) as Array<{ id: string; email: string | null }>;
      users.forEach(({ id, email }) => emailMap.set(id, email ?? null));
    }
  }

  return {
    changes: rows.map(({ action, provider, model, actor, changed_at }) => ({
      action: action as JudgeHistoryAction,
      vendor: vendorOfProvider(provider as Parameters<typeof vendorOfProvider>[0]),
      model: model ?? null,
      actor: actor ? { id: actor, email: emailMap.get(actor) ?? null } : null,
      changedAt: changed_at,
    })),
  };
}

export function registerJudgeConfigRoutes(app: Hono<AppEnv>): void {
  app.get(JUDGE_HISTORY_API_PATH, requireOrgAdmin, async (c) => {
    const view = await readJudgeConfigHistory(c);
    return view ? c.json(view) : internalError(c, ERR_FETCH_JUDGE_CONFIG);
  });

  app.get(JUDGE_CONFIG_API_PATH, requireOrgAdmin, async (c) => {
    const view = await readJudgeConfigView(c);
    return view ? c.json(view) : internalError(c, ERR_FETCH_JUDGE_CONFIG);
  });

  app.put(JUDGE_CONFIG_API_PATH, requireOrgAdmin, async (c) => {
    const { provider, model, apiKey } = await readJsonBody(c, SetJudgeConfigRequestSchema);
    const outcome = await forward(c, RECEIVER_ACTION.SET, { provider, model, ...(apiKey !== undefined && { api_key: apiKey }) });
    if (!outcome.ok) return outcome.response;
    logAuditEvent(c, 'judge_config.set', c.get('session').appUserId, { organizationId: c.get('orgId') });
    const view = await readJudgeConfigView(c);
    return view ? c.json(view) : internalError(c, ERR_FETCH_JUDGE_CONFIG);
  });

  app.delete(JUDGE_CONFIG_API_PATH, requireOrgAdmin, async (c) => {
    const outcome = await forward(c, RECEIVER_ACTION.CLEAR, {});
    if (!outcome.ok) return outcome.response;
    logAuditEvent(c, 'judge_config.clear', c.get('session').appUserId, { organizationId: c.get('orgId') });
    return c.body(null, HttpStatus.NoContent);
  });

  /** `PUT /api/admin/judge/keys/:vendor`: store or replace one vendor's key; active model unchanged. */
  app.put(`${JUDGE_KEY_API_PATH}/:vendor`, requireOrgAdmin, async (c) => {
    const vendor = c.req.param('vendor');
    if (!isJudgeVendorId(vendor)) {
      return c.json({ error: ERR_JUDGE_CONFIG_FAILED }, HttpStatus.BadRequest);
    }
    const { apiKey } = await readJsonBody(c, SetJudgeKeyRequestSchema);
    const outcome = await forward(c, RECEIVER_ACTION.SET_KEY, { vendor, api_key: apiKey });
    if (!outcome.ok) return outcome.response;
    logAuditEvent(c, 'judge_config.key_set', c.get('session').appUserId, { organizationId: c.get('orgId') });
    const view = await readJudgeConfigView(c);
    return view ? c.json(view) : internalError(c, ERR_FETCH_JUDGE_CONFIG);
  });

  /** `DELETE /api/admin/judge/keys/:vendor`: remove one vendor's key; clears the active selection when it named this vendor. */
  app.delete(`${JUDGE_KEY_API_PATH}/:vendor`, requireOrgAdmin, async (c) => {
    const vendor = c.req.param('vendor');
    if (!isJudgeVendorId(vendor)) {
      return c.json({ error: ERR_JUDGE_CONFIG_FAILED }, HttpStatus.BadRequest);
    }
    const outcome = await forward(c, RECEIVER_ACTION.DELETE_KEY, { vendor });
    if (!outcome.ok) return outcome.response;
    logAuditEvent(c, 'judge_config.key_removed', c.get('session').appUserId, { organizationId: c.get('orgId') });
    return c.body(null, HttpStatus.NoContent);
  });
}
