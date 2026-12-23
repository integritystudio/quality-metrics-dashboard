/**
 * The names of a judge vendor: the vendor id clients use (`x_ai`), AI Gateway's slug (`grok`), which the
 * database and save requests call `provider`, and the model catalog's name (`xai`). The judge-provider
 * package's VENDOR_REGISTRY holds the map; these lookups are the only place the dashboard crosses it.
 */
// The `vendors` subpath is runtime-neutral (no `process`, no `node:*`), so the browser and Worker bundles can load it.
import { VENDOR_REGISTRY } from 'observability-toolkit-judge-provider/vendors';
import { JUDGE_PROVIDERS, JUDGE_VENDORS, type JudgeProvider, type JudgeVendorId } from './validation/judge-config-schemas.js';

/** The gateway slug a vendor's keys are stored under. `judge-vendors.test.ts` holds every vendor to one. */
export function providerOfVendor(vendor: JudgeVendorId): JudgeProvider {
  const { gatewaySlug } = VENDOR_REGISTRY[vendor];
  const provider = JUDGE_PROVIDERS.find((candidate) => candidate === gatewaySlug);
  if (provider === undefined) throw new Error(`judge vendor ${vendor} has no gateway slug an org may store a key under`);
  return provider;
}

/** The vendor id clients know a stored provider slug by. */
export function vendorOfProvider(provider: JudgeProvider): JudgeVendorId {
  const vendor = JUDGE_VENDORS.find((candidate) => VENDOR_REGISTRY[candidate].gatewaySlug === provider);
  if (vendor === undefined) throw new Error(`no judge vendor stores its keys under ${provider}`);
  return vendor;
}

/** The gateway slug for a model catalog provider, or undefined when an org cannot store a key for it. */
export function providerOfCatalogProvider(catalogProvider: string): JudgeProvider | undefined {
  const vendor = JUDGE_VENDORS.find((candidate) => VENDOR_REGISTRY[candidate].catalogProvider === catalogProvider);
  return vendor && providerOfVendor(vendor);
}
