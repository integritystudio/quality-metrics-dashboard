/** The version of the `{ v, data }` envelope every KV writer uses; a read of any other version is a miss. */
export const KV_SCHEMA_VERSION = 1;

/** Where an org's copy of `key` is stored. */
export function orgKvKey(orgId: string, key: string): string {
  return `org:${orgId}:${key}`;
}
