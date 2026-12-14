import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));

/** Browser storage saved by the one password sign-in of a run; gitignored. */
export const STORAGE_STATE_PATH = join(HERE, '.auth', 'state.json');
/** Epoch ms when the run's sign-in started; the Auth0 log check reads from here. */
export const RUN_START_PATH = join(HERE, '.auth', 'run-start.json');

/** Universal Login's hosted login screen. */
export const LOGIN_PAGE_PATH = '/u/login';
export const LOGIN_LABELS = {
  email: 'Email address',
  password: 'Password',
  submit: 'Continue',
} as const;

/** The marketing site, which shares the dashboard's Auth0 session (auth0_config.dart). */
export const SHARED_SESSION_ORIGIN = 'https://integritystudio.ai';
export const SHARED_SESSION_CALLBACK_PATH = '/callback';

/** The dashboard's sign-out button (components/Layout.tsx). */
export const LOG_OUT_BUTTON_NAME = 'Log out';

/** Claims the login Action puts on tokens. */
export const CLAIM = {
  appUserId: 'https://integritystudio.dev/app_user_id',
  supabaseRole: 'role',
} as const;
export const SUPABASE_AUTHENTICATED_ROLE = 'authenticated';

/** auth0-spa-js keeps each cache entry in localStorage under this prefix. */
export const SPA_CACHE_PREFIX = '@@auth0spajs@@';
export const SPA_CACHE_USER_SUFFIX = '@@user@@';

export const OAUTH_TOKEN_PATH = '/oauth/token';
export const REFRESH_GRANT = 'refresh_token';

/**
 * Elements a CAPTCHA provider adds to the login page. Bot detection never challenges a
 * password login today; one appearing means that changed, and the run says so.
 */
export const CAPTCHA_SELECTOR = [
  '[data-captcha-provider]',
  'iframe[src*="captcha"]',
  'iframe[src*="challenges.cloudflare.com"]',
  'iframe[src*="arkoselabs"]',
  '#ulp-recaptcha',
  '#ulp-auth0-v2-captcha',
].join(', ');

/** Auth0 tenant log event types (https://auth0.com/docs/deploy-monitor/logs/log-event-type-codes). */
export const LOG_TYPE = {
  successLogin: 's',
  failedLoginWrongPassword: 'fp',
  failedLoginWrongUsername: 'fu',
} as const;

export const TIMEOUT_MS = {
  redirect: 30_000,
  logArrival: 60_000,
  logPoll: 5_000,
} as const;
