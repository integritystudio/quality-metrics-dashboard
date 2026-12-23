/**
 * Gateway payloads for the admin customer view's tests, one per route, shaped as
 * api-gateway returns them (`handleAdminListOrgs`, `loadBillingStatus`, `loadUsageSummary`,
 * `loadQuotaStatus`, `loadEntitlements` in IntegrityLandingPage workers/api-gateway).
 */
import type { AppSession } from '../../types/auth.js';

export const ORG_A = {
  id: 'a0000000-0000-4000-8000-00000000000a',
  name: 'Acme',
  slug: 'acme',
  billing_status: 'active',
  current_plan: 'growth',
};

export const ORG_B = {
  id: 'b0000000-0000-4000-8000-00000000000b',
  name: 'Beta Labs',
  slug: 'beta-labs',
  billing_status: 'inactive',
  current_plan: 'starter',
};

/** A staff session with an active org, so the X-Org-Id choke point has a value it could send. */
export const STAFF_SESSION: AppSession = {
  email: 'staff@example.com',
  permissions: ['dashboard.read', 'dashboard.admin'],
  allowedViews: [],
  activeOrgId: ORG_B.id,
  memberships: [{ orgId: ORG_B.id, slug: ORG_B.slug, name: ORG_B.name, membershipRole: 'owner', dashboardRole: 'owner' }],
  role: 'owner',
  isStaff: true,
};

export const BILLING_ACTIVE = {
  org_id: ORG_A.id,
  billing_status: 'active',
  current_plan: 'growth',
  quota_version: 1,
  role: null,
  has_billing_account: true,
};

/** Three buckets over two dates, two metrics: the chart sums per date, the table per metric. */
export const USAGE_SUMMARY = {
  org_id: ORG_A.id,
  period_start: '2026-10-01',
  buckets: [
    { organization_id: ORG_A.id, bucket_date: '2026-10-05', metric_key: 'requests', total_quantity: 50, request_count: 5, avg_latency_ms: null },
    { organization_id: ORG_A.id, bucket_date: '2026-10-01', metric_key: 'requests', total_quantity: 100, request_count: 10, avg_latency_ms: 5 },
    { organization_id: ORG_A.id, bucket_date: '2026-10-05', metric_key: 'otel_spans', total_quantity: 300, request_count: 3, avg_latency_ms: 1 },
  ],
  ingest: { monthly_used: 6789, monthly_limit: 500000, plan_key: 'growth' },
};

export const USAGE_EMPTY = { org_id: ORG_A.id, period_start: '2026-10-01', buckets: [], ingest: { monthly_used: 0, monthly_limit: null, plan_key: null } };

export const QUOTA_GROWTH = {
  org_id: ORG_A.id,
  orgId: ORG_A.id,
  planKey: 'growth',
  quotaVersion: 1,
  minuteLimit: 60,
  monthlyLimit: 500000,
  minuteUsed: 5,
  monthlyUsed: 12345,
  minuteWindowExpiresIn: 45000,
};

export const QUOTA_UNINITIALIZED = { org_id: ORG_A.id, status: 'uninitialized' };

export const ENTITLEMENTS_GROWTH = {
  org_id: ORG_A.id,
  entitlements: {
    usage_dashboard: true,
    alerts: false,
    monthly_units: 500000,
    concurrent_jobs: null,
  },
};

export const ENTITLEMENTS_EMPTY = { org_id: ORG_A.id, entitlements: {} };

const usd = (amount: number, seats = 1, extra_seat_amount: number | null = null) =>
  ({ currency: 'usd', interval: 'month', amount, seats, extra_seat_amount });

/** `handleAdminOrgPlan`'s answer for an org on growth with a live subscription. */
export const PLAN_GROWTH = {
  org_id: ORG_A.id,
  current_plan: 'growth',
  subscription: { status: 'active', current_period_end: '2027-01-15T12:00:00+00:00', cancel_at_period_end: false },
  can_change_plan: true,
  plans: [
    { key: 'starter', display_name: 'Starter', monthly_units: 10000, requests_per_minute: 10, data_retention_days: 30, purchasable: true, price: usd(0) },
    { key: 'growth', display_name: 'Growth', monthly_units: 500000, requests_per_minute: 60, data_retention_days: 90, purchasable: true, price: usd(7900) },
    { key: 'enterprise', display_name: 'Enterprise', monthly_units: null, requests_per_minute: 600, data_retention_days: 365, purchasable: true, price: usd(30000, 6, 5000) },
  ],
};
