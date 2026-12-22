/**
 * Every response message and log token the worker's modules share. The worker cannot import
 * src/lib/constants.ts (date-fns, zod) or src/api/api-constants.ts (Node-only), so these are
 * stated here rather than restated at each use site.
 */

import { WORKER_ERR_NO_ORG, WORKER_ERR_NO_PRIVACY_DATA } from '../src/lib/worker-contract.js';

export const ERR_AUTH_UNAVAILABLE = 'Authentication service unavailable';
export const ERR_AUTH_UNCONFIGURED = 'Authentication is not configured';
export const ERR_UNAUTHORIZED = 'Unauthorized';
export const ERR_FORBIDDEN = 'Forbidden';
export const ERR_INTERNAL = 'Internal server error';
/** Defined in the client contract: the SPA tells this 403 apart from every other one. */
export const ERR_NO_ORG = WORKER_ERR_NO_ORG;
export const ERR_FAILED_LOAD_USER_ROLES = 'Failed to load user roles';

export const ERR_INVALID_REQUEST_BODY = 'Invalid request body';

export const ERR_INVALID_AGENT_ID = 'Invalid agentId';
export const ERR_INVALID_USER_ID = 'Invalid userId';
export const ERR_INVALID_ROLE_ID = 'Invalid roleId';
export const ERR_INVALID_KEY_ID = 'Invalid keyId';

export const ERR_ROUTING_TELEMETRY_MALFORMED = 'Routing telemetry data is malformed';
export const ERR_PRIVACY_NOT_SYNCED = WORKER_ERR_NO_PRIVACY_DATA;
export const ERR_PRIVACY_MALFORMED = 'Privacy status data is malformed';
export const ERR_PRIVACY_CATEGORY = 'This redaction category cannot be turned off';
// The receiver may have saved the change before the failure; sending it again is harmless.
export const ERR_PRIVACY_CHANGE_FAILED = 'The privacy setting change was not confirmed and may have been saved; try again';
export const ERR_PRIVACY_OWNER_OR_ADMIN = 'Only an org owner or admin may change privacy settings';
export const ERR_PRIVACY_TOO_MANY_CHANGES = 'Too many settings changes this hour; try again later';
export const ERR_PRIVACY_UNAVAILABLE = 'Privacy settings are unavailable, and the change was not confirmed; try again later';
export const ERR_CALIBRATION_MALFORMED = 'Calibration data is malformed';

export const ERR_FETCH_MEMBERS = 'Failed to fetch members';
export const ERR_FETCH_MEMBER = 'Failed to fetch member';
export const ERR_UPDATE_MEMBER_ROLE = 'Failed to update member role';
export const ERR_REMOVE_MEMBER = 'Failed to remove member';
export const ERR_FETCH_USERS = 'Failed to fetch users';
export const ERR_FETCH_ROLE_ASSIGNMENTS = 'Failed to fetch role assignments';
export const ERR_FETCH_ROLES = 'Failed to fetch roles';
export const ERR_ASSIGN_ROLE = 'Failed to assign role';
export const ERR_REVOKE_ROLE = 'Failed to revoke role';
export const ERR_FETCH_KEYS = 'Failed to fetch keys';
export const ERR_KEY_NOT_FOUND_IN_ORG = 'Key not found in active org';
export const ERR_ROTATION_FAILED = 'Key rotation failed';
export const ERR_FETCH_JUDGE_CONFIG = 'Failed to fetch judge settings';
export const ERR_JUDGE_CONFIG_FAILED = 'Judge settings change failed';
export const ERR_JUDGE_KEY_MISSING = 'No key is stored for this provider; enter one';
export const ERR_JUDGE_KEY_REJECTED = 'The provider refused this key, so it was not saved. Your stored keys and active judge are unchanged. Check that the whole key was copied, that it is still active and that it belongs to this provider, then paste it again.';
export const ERR_JUDGE_CONFIG_CONFLICT = 'The judge changed while this was saving; reload and try again';
export const ERR_JUDGE_CONFIG_UNAVAILABLE = 'Judge key storage is not configured';
export const ERR_JUDGE_CONFIG_OWNER_OR_ADMIN = 'Only an org owner or admin may change the judge';
export const ERR_FETCH_JUDGE_SETTINGS = 'Failed to fetch the judge prompt setting';
export const ERR_SAVE_JUDGE_SETTINGS = 'Failed to save the judge prompt setting';

/** Stands in for the status in a log line when `fetch` produced no response at all. */
export const NO_RESPONSE_STATUS = 'network error';
