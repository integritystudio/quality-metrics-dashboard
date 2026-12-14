import { test, expect } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { LOG_TYPE, RUN_START_PATH, TIMEOUT_MS } from './constants.js';
import { ENV, requireEnv } from './env.js';
import { userLogsSince } from './management-api.js';

/**
 * Runs after every other signin-prod test. The tenant log must show the run's password
 * login and no failed one, which catches a failure a retry would otherwise hide.
 * Log entries arrive a few seconds after the event, so the check polls.
 */
test('Auth0 log agrees', async () => {
  const { startedAt } = JSON.parse(readFileSync(RUN_START_PATH, 'utf8')) as { startedAt: string };
  const userId = requireEnv(ENV.testUserId);

  await expect.poll(
    async () => (await userLogsSince(userId, startedAt)).some((event) => event.type === LOG_TYPE.successLogin),
    { timeout: TIMEOUT_MS.logArrival, intervals: [TIMEOUT_MS.logPoll] },
  ).toBe(true);

  const failed = (await userLogsSince(userId, startedAt)).filter(
    (event) => event.type === LOG_TYPE.failedLoginWrongPassword || event.type === LOG_TYPE.failedLoginWrongUsername,
  );
  expect(failed, 'failed logins for the test user during this run').toEqual([]);
});
