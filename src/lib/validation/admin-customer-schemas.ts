/**
 * The api-gateway payloads the admin customer view reads, parsed the way the Flutter
 * models parse them (IntegrityLandingPage lib/models/dashboard_models.dart): every field
 * optional with the Dart default, so the clone renders exactly what the customer sees
 * from the same bytes. Each schema is cited to its Dart class.
 */
import { z } from 'zod';

/** `@Default('')` on a `String`: absent and null both read as empty. */
const stringOrEmpty = z.string().nullish().transform((v) => v ?? '');
/** `@Default(0)` on an `int`: json_serializable truncates a double and reads null as 0. */
const intOrZero = z.number().nullish().transform((v) => Math.trunc(v ?? 0));
/** A Dart `is List ? ... : []` read: anything but a list is an empty one. */
const listOf = <T extends z.ZodType>(item: T): z.ZodPreprocess<z.ZodArray<T>> =>
  z.preprocess((raw: unknown): unknown[] => (Array.isArray(raw) ? (raw as unknown[]) : []), z.array(item));
/** A Dart `is Map ? ... : {}` read. */
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** `OrgSummary` — what `GET /v1/admin/orgs` lists per org; the directory replaces `/v1/orgs`. */
export const AdminOrgSummarySchema = z.object({
  id: stringOrEmpty,
  name: stringOrEmpty,
  slug: z.string().nullish().transform((v) => v ?? null),
  billing_status: z.string().nullish().transform((v) => v ?? 'inactive'),
  current_plan: z.string().nullish().transform((v) => v ?? null),
}).transform((raw) => ({
  id: raw.id,
  name: raw.name,
  slug: raw.slug,
  billingStatus: raw.billing_status,
  currentPlan: raw.current_plan,
}));
export type AdminOrgSummary = z.infer<typeof AdminOrgSummarySchema>;

/** `DashboardService.fetchOrgList`: `organizations` must be a list, else no orgs. */
export const AdminOrgDirectorySchema = z.object({
  organizations: listOf(AdminOrgSummarySchema),
}).transform((raw) => raw.organizations);

/** `BillingStatusData.fromJson`: `current_plan` with the older `plan_key` as fallback; a bad date is null. */
export const BillingStatusSchema = z.object({
  current_plan: z.string().nullish(),
  plan_key: z.string().nullish(),
  plan_display_name: z.string().nullish(),
  billing_status: z.string().nullish(),
  cancel_at_period_end: z.boolean().nullish(),
  current_period_end: z.string().nullish(),
  has_billing_account: z.boolean().nullish(),
}).transform((raw) => ({
  planKey: raw.current_plan ?? raw.plan_key ?? '',
  planDisplayName: raw.plan_display_name ?? '',
  billingStatus: raw.billing_status ?? 'inactive',
  cancelAtPeriodEnd: raw.cancel_at_period_end ?? false,
  nextRenewalDate: parseDate(raw.current_period_end),
  hasBillingAccount: raw.has_billing_account ?? false,
}));
export type BillingStatusData = z.infer<typeof BillingStatusSchema>;

function parseDate(raw: string | null | undefined): Date | null {
  if (!raw) return null;
  const date = new Date(raw);
  return Number.isNaN(date.getTime()) ? null : date;
}

/** `UsageBucket`. */
export const UsageBucketSchema = z.object({
  bucket_date: stringOrEmpty,
  metric_key: stringOrEmpty,
  total_quantity: intOrZero,
  request_count: intOrZero,
  avg_latency_ms: z.number().nullish().transform((v) => v ?? null),
}).transform((raw) => ({
  bucketDate: raw.bucket_date,
  metricKey: raw.metric_key,
  totalQuantity: raw.total_quantity,
  requestCount: raw.request_count,
  avgLatencyMs: raw.avg_latency_ms,
}));
export type UsageBucket = z.infer<typeof UsageBucketSchema>;

/**
 * `IngestUsage.fromJson`: this month's telemetry requests, counted apart from the gateway's
 * own. A null `planKey` means the org has never sent telemetry, so its limit is unknown rather
 * than absent.
 */
const IngestUsageSchema = z.object({
  monthly_used: intOrZero,
  monthly_limit: z.number().nullish().transform((v) => (v == null ? null : Math.trunc(v))),
  plan_key: z.string().nullish(),
}).transform((raw) => ({
  monthlyUsed: raw.monthly_used,
  monthlyLimit: raw.monthly_limit,
  planKey: raw.plan_key ?? null,
}));
export type IngestUsage = z.infer<typeof IngestUsageSchema>;

/** `UsageSummaryData.fromJson`. `ingest` is null when the gateway could not read the count, or predates it. */
export const UsageSummarySchema = z.object({
  org_id: stringOrEmpty,
  period_start: stringOrEmpty,
  buckets: listOf(UsageBucketSchema),
  ingest: IngestUsageSchema.nullish(),
}).transform((raw) => ({
  orgId: raw.org_id,
  periodStart: raw.period_start,
  buckets: raw.buckets,
  ingest: raw.ingest ?? null,
}));
export type UsageSummaryData = z.infer<typeof UsageSummarySchema>;

/** `EntitlementsData.fromJson`: the map's values are whatever the gateway sent (`Map<String, Object?>`). */
export const EntitlementsSchema = z.object({
  org_id: stringOrEmpty,
  entitlements: z.unknown().optional(),
}).transform((raw) => ({
  orgId: raw.org_id,
  entitlements: isRecord(raw.entitlements) ? raw.entitlements : {},
}));
export type EntitlementsData = z.infer<typeof EntitlementsSchema>;

/**
 * `QuotaStatusData.fromJson`. The gateway answers `{status: 'uninitialized'}` when the
 * Durable Object is unavailable; Dart parses that into the defaults below with no plan,
 * so the customer sees "Minute: 0 / 0" and "Monthly: 0 (Unlimited)". `uninitialized` is
 * the admin view's own flag for that case; nothing in the Dart model carries it.
 */
export const QuotaStatusSchema = z.object({
  status: z.string().nullish(),
  planKey: z.string().nullish(),
  minuteLimit: intOrZero,
  minuteUsed: intOrZero,
  monthlyLimit: z.number().nullish().transform((v) => (v == null ? null : Math.trunc(v))),
  monthlyUsed: intOrZero,
  minuteWindowExpiresIn: intOrZero,
}).transform((raw) => ({
  planKey: raw.planKey ?? null,
  minuteLimit: raw.minuteLimit,
  minuteUsed: raw.minuteUsed,
  monthlyLimit: raw.monthlyLimit,
  monthlyUsed: raw.monthlyUsed,
  minuteWindowExpiresInMs: raw.minuteWindowExpiresIn,
  uninitialized: raw.status === 'uninitialized',
}));
export type QuotaStatusData = z.infer<typeof QuotaStatusSchema>;

const planPriceSchema = z.object({
  currency: z.string(),
  interval: z.string().nullable(),
  /** In the currency's minor unit, for `seats` seats. */
  amount: z.number(),
  seats: z.number(),
  extra_seat_amount: z.number().nullable(),
}).transform(({ extra_seat_amount, ...raw }) => ({ ...raw, extraSeatAmount: extra_seat_amount }));
export type PlanPrice = z.infer<typeof planPriceSchema>;

/**
 * `GET /v1/admin/orgs/:id/plan`. Staff only, so there is no Dart model to follow and no
 * defaults: a payload missing a field fails the read rather than offer a wrong change.
 */
export const AdminPlanSchema = z.object({
  current_plan: z.string(),
  subscription: z.object({ status: z.string() }).nullable(),
  can_change_plan: z.boolean(),
  plans: z.array(z.object({
    key: z.string(),
    display_name: z.string(),
    monthly_units: z.number().nullable(),
    requests_per_minute: z.number().nullable(),
    data_retention_days: z.number().nullable(),
    purchasable: z.boolean(),
    price: planPriceSchema.nullable(),
  }).transform((raw) => ({
    key: raw.key,
    displayName: raw.display_name,
    monthlyUnits: raw.monthly_units,
    requestsPerMinute: raw.requests_per_minute,
    dataRetentionDays: raw.data_retention_days,
    purchasable: raw.purchasable,
    price: raw.price,
  }))),
}).transform((raw) => ({
  currentPlan: raw.current_plan,
  subscriptionStatus: raw.subscription?.status ?? null,
  canChangePlan: raw.can_change_plan,
  plans: raw.plans,
}));
export type AdminPlanData = z.infer<typeof AdminPlanSchema>;
export type AdminPlanOption = AdminPlanData['plans'][number];

/** The gateway's refusal envelope, `{ error: { message } }`. */
export const GatewayRefusalSchema = z.object({ error: z.object({ message: z.string().min(1) }) });
