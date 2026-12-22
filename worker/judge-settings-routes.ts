/**
 * `/api/org/judge-settings`: the active org's judge settings, read and written straight in Supabase
 * `org_judge_settings` with the service role. Any member of the active org (or staff) may read them;
 * only a session holding `dashboard.admin` may change them (decided 2026-12-22, replacing 2026-12-21's
 * "any member"), so for everyone else the setting is read-only. Bound to `session.activeOrgId`,
 * never a client value.
 */
import type { Hono } from 'hono';
import { DEFAULT_JUDGE_SETTINGS, JUDGE_SETTINGS_API_PATH, JudgeSettingsRowSchema, JudgeSettingsSchema, type JudgeSettings } from '../src/lib/validation/judge-settings-schemas.js';
import { factory, forbidden, internalError, parseRows, readJsonBody, requirePermission, type AppContext, type AppEnv } from './app-context.js';
import { PERMISSION } from '../src/lib/org-rbac.js';
import { db, logAuditEvent } from './supabase.js';
import { ERR_FETCH_JUDGE_SETTINGS, ERR_SAVE_JUDGE_SETTINGS } from './error-messages.js';

const JUDGE_SETTINGS_TABLE = 'org_judge_settings';

/** Org-member gate: the session belongs to its active org (or is staff). Binds the route to that org. */
export const requireOrgMember = factory.defineMiddleware(async (c, next) => {
  const session = c.get('session');
  const isMember = session.memberships.some(({ orgId }) => orgId === session.activeOrgId);
  if (!isMember && !session.isStaff) return forbidden(c);
  c.set('orgId', session.activeOrgId);
  return next();
});

/** The org's settings, every default when it stored none; undefined when the read failed. */
async function readSettings(c: AppContext): Promise<JudgeSettings | undefined> {
  const { data, error } = await db(c.env).from(JUDGE_SETTINGS_TABLE).select('prompts_private').eq('organization_id', c.get('orgId')).limit(1);
  if (error) return undefined;
  const [row] = parseRows(JudgeSettingsRowSchema, data);
  return row ? { promptsPrivate: row.prompts_private } : DEFAULT_JUDGE_SETTINGS;
}

export function registerJudgeSettingsRoutes(app: Hono<AppEnv>): void {
  app.get(JUDGE_SETTINGS_API_PATH, requireOrgMember, async (c) => {
    const settings = await readSettings(c);
    return settings ? c.json(settings) : internalError(c, ERR_FETCH_JUDGE_SETTINGS);
  });

  app.put(JUDGE_SETTINGS_API_PATH, requireOrgMember, requirePermission(PERMISSION.admin), async (c) => {
    const { promptsPrivate } = await readJsonBody(c, JudgeSettingsSchema);
    const { appUserId } = c.get('session');
    const { error } = await db(c.env).from(JUDGE_SETTINGS_TABLE).upsert(
      { organization_id: c.get('orgId'), prompts_private: promptsPrivate, updated_by: appUserId, updated_at: new Date().toISOString() },
      { onConflict: 'organization_id' },
    );
    if (error) return internalError(c, ERR_SAVE_JUDGE_SETTINGS);
    logAuditEvent(c, 'judge_settings.prompts_private_set', appUserId, { organizationId: c.get('orgId') });
    return c.json({ promptsPrivate } satisfies JudgeSettings);
  });
}
