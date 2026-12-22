/**
 * Every user-facing string the admin customer view shares with the Flutter customer app,
 * in one place so the parity test (`admin-customer-parity.test.ts`) can pin each to the
 * Dart source. Paths are in IntegrityLandingPage; the citation is the file and member.
 */
export const CUSTOMER_VIEW = {
  /** lib/pages/dashboard_page.dart. */
  hub: {
    title: 'Dashboard',
    orgLabel: 'Organization',
    empty: 'No organizations found.',
    cards: {
      billing: { label: 'Billing', description: 'Plan, billing status, renewal date' },
      usage: { label: 'Usage', description: 'Monthly usage summary by metric' },
      quota: { label: 'Quota', description: 'Minute burst and monthly quota limits' },
      entitlements: { label: 'Entitlements', description: 'Feature flags for your plan' },
      observability: { label: 'Observability', description: 'View your traces, logs, metrics, and evaluations' },
    },
  },
  /** lib/pages/billing_status_page.dart. */
  billing: {
    title: 'Billing Status',
    subtitle: 'Current plan and renewal information',
    defaultCardTitle: 'Plan',
    planRow: 'Plan',
    renewsRow: 'Renews on',
    cancelsRow: 'Cancels on',
    contractNote: 'This organization is billed by contract. Contact support to make changes.',
    noAccountNote: 'No billing account yet. Choose a plan to set one up.',
    manageBilling: 'Manage Billing',
    choosePlan: 'Choose a plan',
    status: { active: 'Active', pastDue: 'Past Due', other: 'Inactive' },
    /** `SignupTiers.enterprise` — lib/config/content/constants.dart. */
    contractPlan: 'enterprise',
  },
  /** lib/pages/usage_summary_page.dart. */
  usage: {
    title: 'Usage Summary',
    subtitle: 'Current month usage breakdown',
    cardTitle: 'Monthly Usage',
    currentPeriod: 'Current period',
    since: (periodStart: string) => `Since ${periodStart}`,
    ingestLabel: 'Telemetry ingest',
    apiLabel: 'API requests',
    ingestUnavailable: 'Unavailable',
    unitsOfLimit: (used: number, limit: number) => `${used} / ${limit} units`,
    units: (used: number) => `${used} units`,
    unlimitedPlan: 'Unlimited plan',
    limitReached: 'Monthly limit reached',
    percentUsed: (percent: number) => `${percent}% used`,
    resets: (month: string, day: number) => `Resets ${month} ${day}, 00:00 UTC`,
    reachedAlertTitle: 'Monthly limit reached',
    reachedAlertMessage: (resetLabel: string) => `New requests are refused until the quota resets. ${resetLabel}.`,
    approachingAlertTitle: 'Approaching your monthly limit',
    approachingAlertMessage: (percent: number, limit: number, resetLabel: string) =>
      `You have used ${percent}% of this month's ${limit} units. ${resetLabel}.`,
    bucketsExcludeIngest: 'Telemetry ingest is not included in the daily chart or the breakdown.',
    dailyUsage: 'Daily usage',
    breakdown: 'Breakdown by metric',
    columns: { metric: 'Metric', units: 'Units', requests: 'Requests' },
    empty: 'No usage data for this period.',
  },
  /** lib/pages/quota_status_page.dart. */
  quota: {
    title: 'Quota Status',
    subtitle: 'Minute burst and monthly usage limits',
    cardTitle: 'Quota Usage',
    minute: 'Minute',
    monthly: 'Monthly',
    usedOfLimit: (used: number, limit: number) => `${used} / ${limit}`,
    unlimited: (used: number) => `${used} (Unlimited)`,
    empty: 'No quota data available.',
  },
  /** lib/pages/entitlements_page.dart. */
  entitlements: {
    title: 'Entitlements',
    subtitle: 'Feature flags and limits for your plan',
    cardTitle: 'Feature Entitlements',
    columns: { feature: 'Feature', value: 'Value' },
    enabled: 'Enabled',
    disabled: 'Disabled',
    notAvailable: 'N/A',
    empty: 'No entitlements found for this organization.',
  },
  /** Shared across the pages (buttons, placeholders). */
  common: {
    refresh: 'Refresh',
    tryAgain: 'Try again',
    dash: '—',
  },
  /** `DashboardService` — lib/services/dashboard_service.dart. */
  errors: {
    auth: 'Authentication required. Please log in again.',
    forbidden: "You don't have permission to manage billing for this organization.",
    server: 'Server error. Please try again.',
    timeout: 'Connection timed out. Please try again.',
    network: 'Network error. Please try again.',
    unexpected: 'An unexpected error occurred.',
  },
} as const;

/**
 * What the admin view says that the customer app does not: the deliberate deviations the
 * epic lists (org name and id in every header, the CTA as a read-only label), the staff
 * plan card, which has no customer counterpart, and the
 * navigation the clone needs around the hub.
 */
export const ADMIN_VIEW = {
  customersLink: 'Customers',
  backToHub: 'Back to customers',
  backToAdmin: 'Back to admin',
  orgIdLabel: 'Org id',
  unknownOrg: 'Unknown organization',
  quotaUninitialized: 'Quota not initialized for this organization.',
  openObservabilityFailed: 'Failed to open this organization in the dashboard',
  plan: {
    cardTitle: 'Plan tier',
    currentRow: 'Tier',
    priceRow: 'List price',
    subscriptionRow: 'Stripe subscription',
    unitsRow: 'Monthly units',
    rateRow: 'Requests per minute',
    retentionRow: 'Data retention',
    noSubscription: 'None',
    unlimited: 'Unlimited',
    contract: 'By contract',
    priceUnknown: 'Unavailable',
    days: (days: number) => `${days} days`,
    price: (amount: string, interval: string | null) => (interval === null ? amount : `${amount} / ${interval}`),
    seats: (seats: number, extra: string | null) => ` for ${seats} seats${extra === null ? '' : `, then ${extra} per extra seat`}`,
    changeLabel: 'Change plan to',
    choose: 'Select…',
    review: 'Review change',
    confirmTitle: (org: string, plan: string) => `Move ${org} to ${plan}?`,
    confirmBody:
      'Stripe charges the customer the prorated difference now. Moving to a cheaper plan leaves the difference as credit on their Stripe balance, not a refund.',
    cancelScheduled: 'This subscription is set to cancel. Changing the plan does not undo that.',
    confirm: (plan: string) => `Change to ${plan}`,
    keep: 'Keep current plan',
    pending: 'Changing the plan in Stripe and waiting for it to take effect…',
    applied: (plan: string) => `The plan is now ${plan}.`,
    late: (plan: string) => `Stripe accepted the change to ${plan}, but the new plan has not reached us yet. Refresh in a minute; if it still shows the old plan, check the Stripe webhook deliveries.`,
    unsure: 'The change may still have gone through. Refresh and check the plan before trying again.',
    noSubscriptionNote: 'There is no Stripe subscription to change. The organization’s owner starts one through checkout.',
    notChangeableNote: (status: string) => `The subscription is ${status}, so its plan cannot be changed here. Resolve it in Stripe first.`,
  },
} as const;
