/** The signed-in user's `/api/me` session. Not org-scoped: an org switch replaces its value and keeps the key. */
export const APP_SESSION_QUERY_KEY = ['app-session'] as const;

/** The active org's judge settings; its history's key starts with it, so a change reloads both. */
export const JUDGE_QUERY_KEY = ['admin', 'judge'] as const;
export const JUDGE_HISTORY_QUERY_KEY = [...JUDGE_QUERY_KEY, 'history'] as const;
