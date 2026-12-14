/**
 * Settings for the signin-prod suite. Every value is required and never defaulted: the
 * suite signs in to the production tenant, so an unset variable must stop the run rather
 * than point it somewhere else.
 *
 * Run: doppler run --project integrity-studio --config prd -- npm run test:signin-prod
 */

const DOPPLER_HINT = 'Run with: doppler run --project integrity-studio --config prd --';

export function requireEnv(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Missing env var: ${name}. ${DOPPLER_HINT}`);
  return value;
}

export const ENV = {
  baseUrl: 'SIGNIN_PROD_BASE_URL',
  testEmail: 'AUTH0_TEST_EMAIL',
  testPassword: 'AUTH0_TEST_PASSWORD',
  testUserId: 'AUTH0_TEST_USER_ID',
  loginDomain: 'VITE_AUTH0_DOMAIN',
  dashboardClientId: 'VITE_AUTH0_CLIENT_ID',
  apiAudience: 'VITE_AUTH0_AUDIENCE',
  managementDomain: 'AUTH0_CLI_DOMAIN',
  managementClientId: 'AUTH0_CLI_ID',
  managementClientSecret: 'AUTH0_CLI_SECRET',
  managementAudience: 'AUTH0_CLI_AUDIENCE',
  supabaseUrl: 'SUPABASE_URL',
  supabaseServiceRoleKey: 'SUPABASE_SERVICE_ROLE_KEY',
} as const;

export function loginOrigin(): string {
  return `https://${requireEnv(ENV.loginDomain)}`;
}
