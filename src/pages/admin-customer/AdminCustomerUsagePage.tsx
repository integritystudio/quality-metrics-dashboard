/**
 * Usage Summary (ADMIN-CV-USAGE): the Flutter `UsageSummaryPage`
 * (lib/pages/usage_summary_page.dart) for any org. Two meters, each with the plan's whole
 * allowance: telemetry ingest, from the summary, then the gateway's own requests, whose bar
 * reads the quota the gateway enforces (`monthlyUsed` / `monthlyLimit`) when a quota with a
 * plan is available, the bucket total otherwise; the chart and the per-metric table keep
 * the bucket totals. Both reads poll every 30 s; a failed poll keeps what is on screen, and
 * only a first-load failure shows the error card.
 */
import type { ReactNode } from 'react';
import { useAdminUsageQuota, useAdminUsageSummary } from '../../hooks/useAdminCustomer.js';
import {
  aggregateUsageByMetric,
  grandTotalQuantity,
  monthlyResetLabel,
  quotaLevel,
  quotaPercent,
  quotaRatio,
  titleCaseKey,
  type QuotaLevel,
  type QuotaTone,
} from '../../lib/admin-customer.js';
import { ADMIN_VIEW, CUSTOMER_VIEW } from '../../lib/admin-customer-strings.js';
import { routes } from '../../lib/routes.js';
import type { IngestUsage, QuotaStatusData, UsageSummaryData } from '../../lib/validation/admin-customer-schemas.js';
import { CustomerPageScaffold } from '../../components/admin-customer/CustomerPageScaffold.js';
import { CustomerCard, CustomerCardActions, CustomerErrorCard } from '../../components/admin-customer/CustomerCard.js';
import { QuotaBar } from '../../components/admin-customer/QuotaBar.js';
import { DailyUsageChart } from '../../components/admin-customer/DailyUsageChart.js';

const { usage: text } = CUSTOMER_VIEW;

/** `_levelColor`: reached and danger draw as danger. */
const LEVEL_TONE: Record<QuotaLevel, QuotaTone> = { normal: 'normal', warning: 'warning', danger: 'danger', reached: 'danger' };
/** The alert and status line borrow the dashboard's status tokens. */
const LEVEL_STATUS: Record<Exclude<QuotaLevel, 'normal'>, 'warning' | 'critical'> = { warning: 'warning', danger: 'warning', reached: 'critical' };

/** A monthly limit there is a bar to draw against, or null. */
function drawableLimit(limit: number | null | undefined): number | null {
  return limit != null && limit > 0 ? limit : null;
}

/** The words beside the bar: unlimited, nothing, limit reached, or a percentage. */
function usageStatusLine(isUnlimited: boolean, limit: number | null, level: QuotaLevel, percent: number): string | null {
  if (isUnlimited) return text.unlimitedPlan;
  if (limit === null) return null;
  return level === 'reached' ? text.limitReached : text.percentUsed(percent);
}

/** The reached and approaching alerts, which need an enforced limit to mean anything. */
function UsageAlert({ level, limit, percent, resetLabel }: {
  level: QuotaLevel;
  limit: number | null;
  percent: number;
  resetLabel: string;
}): ReactNode {
  if (limit === null) return null;
  if (level === 'reached') {
    return (
      <div className="customer-alert" data-status="critical" role="alert">
        <p className="customer-alert__title">{text.reachedAlertTitle}</p>
        <p>{text.reachedAlertMessage(resetLabel)}</p>
      </div>
    );
  }
  if (level === 'danger' || level === 'warning') {
    return (
      <div className="customer-alert" data-status="warning" role="alert">
        <p className="customer-alert__title">{text.approachingAlertTitle}</p>
        <p>{text.approachingAlertMessage(percent, limit, resetLabel)}</p>
      </div>
    );
  }
  return null;
}

/** `_MeterBar`: one meter's usage against its monthly limit, in words as well as colour. */
function MeterBar({ label, barLabel, used, limit, isUnlimited, resetLabel }: {
  label: string;
  /** Leads the bar's accessible name. */
  barLabel: string;
  used: number;
  limit: number | null;
  isUnlimited: boolean;
  resetLabel: string;
}) {
  const percent = quotaPercent(used, limit);
  const level = quotaLevel(used, limit);
  const status = usageStatusLine(isUnlimited, limit, level, percent);

  return (
    <>
      <div className="usage-bar__line">
        <span className="text-xs text-muted truncate">{label}</span>
        <span className="text-xs font-semibold">{limit !== null ? text.unitsOfLimit(used, limit) : text.units(used)}</span>
      </div>
      {limit !== null && (
        <QuotaBar ratio={quotaRatio(used, limit)} tone={LEVEL_TONE[level]} label={`${barLabel}, ${used} of ${limit} units`} percent={percent} />
      )}
      {status !== null && (
        <div className="usage-bar__status">
          <span className="usage-bar__level" data-status={level !== 'normal' ? LEVEL_STATUS[level] : undefined}>{status}</span>
          <span className="text-xs text-muted">{resetLabel}</span>
        </div>
      )}
    </>
  );
}

/**
 * `_IngestBar`: this month's telemetry requests. It raises no alert, because the alerts say
 * requests are refused and ingest does not refuse them (`ORG_QUOTA_ENFORCE` is "false" there).
 */
function IngestBar({ ingest, resetLabel }: { ingest: IngestUsage | null; resetLabel: string }) {
  if (ingest === null) {
    return (
      <div className="usage-bar__line">
        <span className="text-xs text-muted">{text.ingestLabel}</span>
        <span className="text-xs text-muted">{text.ingestUnavailable}</span>
      </div>
    );
  }
  return (
    <div className="usage-bar">
      <MeterBar
        label={text.ingestLabel}
        barLabel={text.ingestLabel}
        used={ingest.monthlyUsed}
        limit={drawableLimit(ingest.monthlyLimit)}
        isUnlimited={ingest.planKey !== null && ingest.monthlyLimit === null}
        resetLabel={resetLabel}
      />
    </div>
  );
}

/** `_UsageBar`: the gateway's own requests. Without a quota it shows the bucket total alone. */
function UsageBar({ quota, bucketTotal, resetLabel }: {
  quota: QuotaStatusData | null;
  bucketTotal: number;
  resetLabel: string;
}) {
  const used = quota?.monthlyUsed ?? bucketTotal;
  const limit = drawableLimit(quota?.monthlyLimit);

  return (
    <div className="usage-bar">
      <MeterBar label={text.apiLabel} barLabel="Monthly usage" used={used} limit={limit} isUnlimited={quota?.monthlyLimit === null} resetLabel={resetLabel} />
      <UsageAlert level={quotaLevel(used, limit)} limit={limit} percent={quotaPercent(used, limit)} resetLabel={resetLabel} />
    </div>
  );
}

/** `_MetricTable`: Metric / Units / Requests, most units first. */
function MetricTable({ summary }: { summary: UsageSummaryData }) {
  const totals = aggregateUsageByMetric(summary.buckets);
  if (totals.length === 0) return null;
  return (
    <div>
      <p className="customer-chart__title">{text.breakdown}</p>
      <table className="customer-table">
        <thead>
          <tr>
            <th scope="col">{text.columns.metric}</th>
            <th scope="col" className="text-right">{text.columns.units}</th>
            <th scope="col" className="text-right">{text.columns.requests}</th>
          </tr>
        </thead>
        <tbody>
          {totals.map((t) => (
            <tr key={t.metricKey}>
              <td>{titleCaseKey(t.metricKey)}</td>
              <td className="text-right mono-xs">{t.totalQuantity}</td>
              <td className="text-right mono-xs">{t.requestCount}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export function AdminCustomerUsagePage({ orgId }: { orgId: string }) {
  const summary = useAdminUsageSummary(orgId);
  // `data` is the last accepted quota: the hook refuses a plan-less answer, and a failed
  // poll never clears what the previous one returned.
  const quota = useAdminUsageQuota(orgId);
  const acceptedQuota = quota.data ?? null;

  const data = summary.data;
  const showError = summary.isError && data === undefined;
  const bucketTotal = data ? grandTotalQuantity(aggregateUsageByMetric(data.buckets)) : 0;
  const resetLabel = monthlyResetLabel(new Date(summary.dataUpdatedAt));
  const periodLabel = data?.periodStart ? text.since(data.periodStart) : text.currentPeriod;

  function refresh() {
    void summary.refetch();
    void quota.refetch();
  }

  return (
    <CustomerPageScaffold
      title={text.title}
      subtitle={text.subtitle}
      orgNameAsSubtitle
      orgId={orgId}
      backHref={routes.adminCustomers(orgId)}
      backLabel={ADMIN_VIEW.backToHub}
    >
      {showError ? (
        <CustomerErrorCard message={summary.error.message} onRetry={refresh} />
      ) : (
        <CustomerCard title={text.cardTitle} isLoading={summary.isPending}>
          {data ? (
            <>
              <p className="text-xs text-muted">{periodLabel}</p>
              <IngestBar ingest={data.ingest} resetLabel={resetLabel} />
              <UsageBar quota={acceptedQuota} bucketTotal={bucketTotal} resetLabel={resetLabel} />
              {data.buckets.length > 0 && (
                <>
                  <p className="text-xs text-muted">{text.bucketsExcludeIngest}</p>
                  <DailyUsageChart buckets={data.buckets} monthlyLimit={acceptedQuota?.monthlyLimit ?? 0} />
                </>
              )}
              <MetricTable summary={data} />
            </>
          ) : (
            // `_summary == null && !_isLoading`: nothing loaded and nothing loading.
            !summary.isFetching && <p className="text-xs text-secondary">{text.empty}</p>
          )}
          <CustomerCardActions onRefresh={refresh} disabled={summary.isPending} />
        </CustomerCard>
      )}
    </CustomerPageScaffold>
  );
}
