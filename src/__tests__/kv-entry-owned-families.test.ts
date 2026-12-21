import { describe, it, expect } from 'vitest';
import { isWorkflowOwnedKey } from '../api/aggregates/kv-entry.js';
import { PRIVACY_KV_KEY } from '../lib/validation/privacy-schemas.js';

describe('isWorkflowOwnedKey', () => {
  it('owns every key under a family that ends in a colon', () => {
    expect(isWorkflowOwnedKey('dashboard:7d')).toBe(true);
    expect(isWorkflowOwnedKey('meta:agents:30d')).toBe(true);
  });

  it('owns an exact-key entry and nothing that only starts with it', () => {
    expect(isWorkflowOwnedKey(PRIVACY_KV_KEY)).toBe(true);
    expect(isWorkflowOwnedKey(`${PRIVACY_KV_KEY}-export`)).toBe(false);
    expect(isWorkflowOwnedKey(`${PRIVACY_KV_KEY}:history`)).toBe(false);
    expect(isWorkflowOwnedKey('meta:lastSync')).toBe(true);
    expect(isWorkflowOwnedKey('meta:lastSyncedBy')).toBe(false);
  });

  it('does not own a key outside every family', () => {
    expect(isWorkflowOwnedKey('meta:calibration')).toBe(false);
  });
});
