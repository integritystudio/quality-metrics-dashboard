/**
 * The staff plan card on the Billing page: the org's tier, its limits and Stripe list
 * price, and the control that moves its subscription to another plan. The change can charge
 * the customer, so it takes a second click on a confirmation that names the org and plan.
 */
import { useId, useState, type ReactNode } from 'react';
import {
  planChangeOutcomeUnknown,
  useAdminOrgDirectory,
  useAdminPlan,
  useChangeAdminPlan,
} from '../../hooks/useAdminCustomer.js';
import { formatPlanPrice } from '../../lib/admin-customer.js';
import { ADMIN_VIEW } from '../../lib/admin-customer-strings.js';
import type { AdminPlanData, AdminPlanOption } from '../../lib/validation/admin-customer-schemas.js';
import { CustomerCard, CustomerCardActions, CustomerErrorCard, CustomerRow } from './CustomerCard.js';

const text = ADMIN_VIEW.plan;
const NO_CHOICE = '';

const limit = (value: number | null): string => value?.toLocaleString('en-US') ?? text.unlimited;

const nameOf = (plans: readonly AdminPlanOption[], key: string): string => plans.find((p) => p.key === key)?.displayName ?? key;

function PlanDetails({ data }: { data: AdminPlanData }) {
  const plan = data.plans.find((p) => p.key === data.currentPlan);
  return (
    <>
      <CustomerRow label={text.currentRow} value={plan?.displayName ?? data.currentPlan} />
      <CustomerRow label={text.subscriptionRow} value={data.subscriptionStatus ?? text.noSubscription} />
      {plan && (
        <>
          <CustomerRow label={text.priceRow} value={formatPlanPrice(plan)} />
          <CustomerRow label={text.unitsRow} value={limit(plan.monthlyUnits)} />
          <CustomerRow label={text.rateRow} value={limit(plan.requestsPerMinute)} />
          {plan.dataRetentionDays !== null && <CustomerRow label={text.retentionRow} value={text.days(plan.dataRetentionDays)} />}
        </>
      )}
    </>
  );
}

/** Choose a plan, then confirm it. */
function PlanChangeForm({ data, orgName, cancelScheduled, onConfirm }: {
  data: AdminPlanData;
  orgName: string;
  cancelScheduled: boolean;
  onConfirm: (plan: string) => void;
}) {
  const selectId = useId();
  const [choice, setChoice] = useState(NO_CHOICE);
  const [isReviewing, setIsReviewing] = useState(false);
  const options = data.plans.filter((p) => p.purchasable && p.key !== data.currentPlan);
  const chosen = options.find((p) => p.key === choice);

  if (isReviewing && chosen) {
    return (
      <div className="plan-change" role="group" aria-label={text.confirmTitle(orgName, chosen.displayName)}>
        <strong>{text.confirmTitle(orgName, chosen.displayName)}</strong>
        <span>{formatPlanPrice(chosen)}</span>
        <p>{text.confirmBody}</p>
        {cancelScheduled && <p>{text.cancelScheduled}</p>}
        <div className="customer-card__actions">
          <button type="button" className="btn-xs" onClick={() => { onConfirm(chosen.key); }}>{text.confirm(chosen.displayName)}</button>
          <button type="button" className="btn-xs" onClick={() => { setIsReviewing(false); }}>{text.keep}</button>
        </div>
      </div>
    );
  }
  return (
    <div className="plan-change">
      <label htmlFor={selectId}>{text.changeLabel}</label>
      <select id={selectId} className="form-select" value={choice} onChange={(e) => { setChoice(e.target.value); }}>
        <option value={NO_CHOICE}>{text.choose}</option>
        {options.map((p) => <option key={p.key} value={p.key}>{`${p.displayName} (${formatPlanPrice(p)})`}</option>)}
      </select>
      <button type="button" className="btn-xs" disabled={!chosen} onClick={() => { setIsReviewing(true); }}>{text.review}</button>
    </div>
  );
}

function PlanChangeOutcome({ change, plans }: { change: ReturnType<typeof useChangeAdminPlan>; plans: readonly AdminPlanOption[] }) {
  let status: string | null = null;
  if (change.isPending) status = text.pending;
  else if (change.data) status = (change.data.applied ? text.applied : text.late)(nameOf(plans, change.data.plan));
  return (
    <>
      <div role="status" className="text-xs">{status}</div>
      {change.isError && (
        <div role="alert" className="text-xs text-critical">
          <p>{change.error.message}</p>
          {planChangeOutcomeUnknown(change.error) && <p>{text.unsure}</p>}
        </div>
      )}
    </>
  );
}

/** The form, or why this org's plan cannot be changed here. */
function changeControl(data: AdminPlanData, form: ReactNode): ReactNode {
  if (data.canChangePlan) return form;
  return (
    <p className="text-xs text-muted">
      {data.subscriptionStatus === null ? text.noSubscriptionNote : text.notChangeableNote(data.subscriptionStatus)}
    </p>
  );
}

export function AdminPlanCard({ orgId, cancelScheduled }: { orgId: string; cancelScheduled: boolean }) {
  const plan = useAdminPlan(orgId);
  const change = useChangeAdminPlan(orgId);
  const orgName = useAdminOrgDirectory().data?.find((org) => org.id === orgId)?.name ?? orgId;
  const { data } = plan;

  if (plan.isError && !data) return <CustomerErrorCard message={plan.error.message} onRetry={() => void plan.refetch()} />;
  return (
    <CustomerCard title={text.cardTitle} isLoading={plan.isFetching || change.isPending}>
      {data && (
        <>
          <PlanDetails data={data} />
          <PlanChangeOutcome change={change} plans={data.plans} />
          {!change.isPending && changeControl(data, (
            <PlanChangeForm
              data={data}
              orgName={orgName}
              cancelScheduled={cancelScheduled}
              onConfirm={(target) => { change.mutate(target); }}
            />
          ))}
        </>
      )}
      <CustomerCardActions onRefresh={() => void plan.refetch()} disabled={plan.isFetching || change.isPending} />
    </CustomerCard>
  );
}
