/**
 * An org's judge settings (`org_judge_settings` in IntegrityLandingPage), as the org admin page and
 * `/api/org/judge-settings` exchange them. `promptsPrivate`: while true, the parent's judge route
 * sends no judge prompt on the org's own key, so the org is not judged on it. Public by default.
 */
import { z } from 'zod';

export const JUDGE_SETTINGS_API_PATH = '/api/org/judge-settings';

export const JudgeSettingsSchema = z.object({ promptsPrivate: z.boolean() });

export type JudgeSettings = z.infer<typeof JudgeSettingsSchema>;

export const DEFAULT_JUDGE_SETTINGS: JudgeSettings = { promptsPrivate: false };

/** A stored row; an org without one has every default. */
export const JudgeSettingsRowSchema = z.object({ prompts_private: z.boolean() });
