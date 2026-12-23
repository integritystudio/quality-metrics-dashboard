import { describe, it, expect } from 'vitest';
import { providerOfCatalogProvider, providerOfVendor, vendorOfProvider } from '../lib/judge-vendors.js';
import { JUDGE_PROVIDERS, JUDGE_VENDORS } from '../lib/validation/judge-config-schemas.js';

/** Each vendor's three names. A stored key is filed under the gateway slug, so a change here orphans keys. */
const NAMES = [
  { vendor: 'anthropic', provider: 'anthropic', catalogProvider: 'anthropic' },
  { vendor: 'openai', provider: 'openai', catalogProvider: 'openai' },
  { vendor: 'x_ai', provider: 'grok', catalogProvider: 'xai' },
] as const;

describe('judge vendor names', () => {
  it('covers every vendor and provider an org may choose', () => {
    expect(NAMES.map(({ vendor }) => vendor)).toEqual(JUDGE_VENDORS);
    expect(NAMES.map(({ provider }) => provider)).toEqual(JUDGE_PROVIDERS);
  });

  it.each(NAMES)('crosses between the names of $vendor', ({ vendor, provider, catalogProvider }) => {
    expect(providerOfVendor(vendor)).toBe(provider);
    expect(vendorOfProvider(provider)).toBe(vendor);
    expect(providerOfCatalogProvider(catalogProvider)).toBe(provider);
  });

  it('has no provider for a catalog provider an org cannot store a key for', () => {
    expect(providerOfCatalogProvider('google')).toBeUndefined();
    expect(providerOfCatalogProvider('ollama')).toBeUndefined();
  });
});
