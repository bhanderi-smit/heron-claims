import { useMutation } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { ApiError, apiFetch } from '../lib/api';
import {
  APPROVER_GROUP_LABELS,
  CLAIM_PRIORITY_LABELS,
  CLAIM_PRIORITY_STYLES,
  COMMENT_TYPE_LABELS,
  COMMENT_TYPE_STYLES,
  formatDateTimeInTz,
} from '../lib/claims';
import { formatCurrencyAmount } from '../lib/timezones';
import type { ClaimDetailDto, UserDto } from '../types/api';
import { ReassignApproversModal } from './ReassignApproversModal';

interface ClaimWorkflowBarProps {
  claim: ClaimDetailDto;
  user: UserDto | null;
  currency: string;
  displayTz: string;
  hasUnsavedReviewEdits: boolean;
  onClaimUpdated: (claim: ClaimDetailDto, notice: string) => void;
  onVersionConflict: (latestClaim: ClaimDetailDto | null, message: string) => void;
}

export function ClaimWorkflowBar({
  claim,
  user,
  currency,
  displayTz,
  hasUnsavedReviewEdits,
  onClaimUpdated,
  onVersionConflict,
}: ClaimWorkflowBarProps) {
  const [settlementInput, setSettlementInput] = useState(claim.settlementAmount ?? '');
  const [approveComment, setApproveComment] = useState('');
  const [activeActionPanel, setActiveActionPanel] = useState<
    null | 'deny' | 'request-info' | 'respond-info'
  >(null);
  const [denyReason, setDenyReason] = useState('');
  const [infoComment, setInfoComment] = useState('');
  const [responseComment, setResponseComment] = useState('');
  const [showReassignModal, setShowReassignModal] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [actionNotice, setActionNotice] = useState<string | null>(null);

  useEffect(() => {
    setSettlementInput(claim.settlementAmount ?? '');
    setActionError(null);
  }, [claim.id, claim.version, claim.settlementAmount]);

  const handleMutationError = (err: unknown, fallbackMessage: string) => {
    setActionNotice(null);
    if (err instanceof ApiError && err.status === 409 && err.code === 'VERSION_CONFLICT') {
      onVersionConflict(err.currentClaim ?? null, err.message);
      setActionError(err.message);
      return;
    }
    setActionError(err instanceof ApiError ? err.message : fallbackMessage);
  };

  const acknowledgeMutation = useMutation({
    mutationFn: () =>
      apiFetch<{ claim: ClaimDetailDto }>(`/api/v1/claims/${claim.id}/acknowledge`, {
        method: 'POST',
        body: { expectedVersion: claim.version },
      }),
    onSuccess: (res) => {
      setActionError(null);
      const msg =
        res.claim.status === 'DENIED'
          ? 'Claim acknowledged and automatically denied by approval rule.'
          : `Claim acknowledged and routed for assessment (${res.claim.matchedRuleNameSnapshot ?? 'Default'}).`;
      setActionNotice(msg);
      onClaimUpdated(res.claim, msg);
    },
    onError: (err) => handleMutationError(err, 'Failed to acknowledge claim.'),
  });

  const settlementMutation = useMutation({
    mutationFn: (amount: string) =>
      apiFetch<{ claim: ClaimDetailDto; invalidatedApprovalsCount: number }>(
        `/api/v1/claims/${claim.id}/settlement`,
        {
          method: 'POST',
          body: { expectedVersion: claim.version, settlementAmount: amount },
        },
      ),
    onSuccess: (res) => {
      setActionError(null);
      const msg =
        res.invalidatedApprovalsCount > 0
          ? `Settlement updated to ${formatCurrencyAmount(res.claim.settlementAmount ?? '0.00', currency)}. ${res.invalidatedApprovalsCount} prior approval(s) in this cycle were invalidated.`
          : `Settlement amount set to ${formatCurrencyAmount(res.claim.settlementAmount ?? '0.00', currency)}.`;
      setActionNotice(msg);
      onClaimUpdated(res.claim, msg);
    },
    onError: (err) => handleMutationError(err, 'Failed to update settlement amount.'),
  });

  const approveMutation = useMutation({
    mutationFn: () =>
      apiFetch<{ claim: ClaimDetailDto }>(`/api/v1/claims/${claim.id}/approve`, {
        method: 'POST',
        body: {
          expectedVersion: claim.version,
          comment: approveComment.trim() || null,
        },
      }),
    onSuccess: (res) => {
      setActionError(null);
      setApproveComment('');
      const msg =
        res.claim.status === 'APPROVED'
          ? `Claim approved! Amount payable: ${formatCurrencyAmount(res.claim.amountPayable ?? '0.00', currency)}.`
          : 'Your approval has been recorded. Waiting for remaining required approval(s).';
      setActionNotice(msg);
      onClaimUpdated(res.claim, msg);
    },
    onError: (err) => handleMutationError(err, 'Failed to approve claim.'),
  });

  const denyMutation = useMutation({
    mutationFn: () =>
      apiFetch<{ claim: ClaimDetailDto }>(`/api/v1/claims/${claim.id}/deny`, {
        method: 'POST',
        body: { expectedVersion: claim.version, reason: denyReason.trim() },
      }),
    onSuccess: (res) => {
      setActionError(null);
      setDenyReason('');
      setActiveActionPanel(null);
      const msg = 'Claim has been denied.';
      setActionNotice(msg);
      onClaimUpdated(res.claim, msg);
    },
    onError: (err) => handleMutationError(err, 'Failed to deny claim.'),
  });

  const requestInfoMutation = useMutation({
    mutationFn: () =>
      apiFetch<{ claim: ClaimDetailDto }>(`/api/v1/claims/${claim.id}/request-info`, {
        method: 'POST',
        body: { expectedVersion: claim.version, comment: infoComment.trim() },
      }),
    onSuccess: (res) => {
      setActionError(null);
      setInfoComment('');
      setActiveActionPanel(null);
      const msg = 'Additional information requested from handler.';
      setActionNotice(msg);
      onClaimUpdated(res.claim, msg);
    },
    onError: (err) => handleMutationError(err, 'Failed to request information.'),
  });

  const respondInfoMutation = useMutation({
    mutationFn: () =>
      apiFetch<{ claim: ClaimDetailDto }>(`/api/v1/claims/${claim.id}/respond-info`, {
        method: 'POST',
        body: { expectedVersion: claim.version, comment: responseComment.trim() },
      }),
    onSuccess: (res) => {
      setActionError(null);
      setResponseComment('');
      setActiveActionPanel(null);
      const msg =
        res.claim.status === 'DENIED'
          ? 'Response recorded. Re-evaluated approval rules automatically denied this claim.'
          : `Response recorded. Returned to assessment (Cycle #${res.claim.assessmentCycle}).`;
      setActionNotice(msg);
      onClaimUpdated(res.claim, msg);
    },
    onError: (err) => handleMutationError(err, 'Failed to submit information response.'),
  });

  const role = user?.role;
  const isStaff = role === 'HANDLER' || role === 'ADMIN';
  const isAdmin = role === 'ADMIN';

  const isInApproverGroup =
    claim.status === 'IN_ASSESSMENT' &&
    user !== null &&
    ((claim.approverGroupType === 'ALL_ADJUSTERS' && role === 'ADJUSTER') ||
      (claim.approverGroupType === 'ALL_ADMINS' && role === 'ADMIN') ||
      (claim.approverGroupType === 'NAMED_USERS' &&
        claim.assignedApprovers.some((a) => a.userId === user.id)));

  const isSelfAcknowledger =
    user !== null && claim.acknowledgedByUserId !== null && user.id === claim.acknowledgedByUserId;

  const activeCycleApprovals = claim.approvals.filter((a) => a.isActive);
  const invalidatedApprovals = claim.approvals.filter((a) => !a.isActive);
  const hasAlreadyApprovedInCycle =
    user !== null && activeCycleApprovals.some((a) => a.approverUserId === user.id);

  const anyPending =
    acknowledgeMutation.isPending ||
    settlementMutation.isPending ||
    approveMutation.isPending ||
    denyMutation.isPending ||
    requestInfoMutation.isPending ||
    respondInfoMutation.isPending;

  const latestInfoRequest = [...claim.comments]
    .reverse()
    .find((c) => c.commentType === 'INFO_REQUEST');

  return (
    <section className="space-y-4" aria-label="Claim Workflow">
      <div className="rounded-xl border border-slate-200 bg-white p-5 shadow-2xs">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="text-base font-semibold text-slate-900">Workflow &amp; Assessment</h2>
              {claim.priority && (
                <span
                  className={`inline-flex rounded-full border px-2 py-0.5 text-[11px] font-semibold ${CLAIM_PRIORITY_STYLES[claim.priority]}`}
                >
                  {CLAIM_PRIORITY_LABELS[claim.priority]} Priority
                </span>
              )}
              {claim.assessmentCycle > 0 && (
                <span className="rounded-md bg-slate-100 px-2 py-0.5 font-mono text-[11px] font-semibold text-slate-700">
                  Cycle #{claim.assessmentCycle}
                </span>
              )}
            </div>

            {claim.matchedRuleNameSnapshot && (
              <p className="text-xs text-slate-600">
                Matched rule: <strong className="text-slate-900">{claim.matchedRuleNameSnapshot}</strong>
                {claim.approverGroupType && (
                  <>
                    {' '}
                    • Group: <strong>{APPROVER_GROUP_LABELS[claim.approverGroupType]}</strong> (
                    {claim.requiredApprovalsCount} approval
                    {claim.requiredApprovalsCount === 1 ? '' : 's'} required)
                  </>
                )}
              </p>
            )}
            {claim.acknowledgedAt && (
              <p className="text-xs text-slate-500">
                Acknowledged {formatDateTimeInTz(claim.acknowledgedAt, displayTz)}
                {claim.acknowledgedByUserName ? ` by ${claim.acknowledgedByUserName}` : ''}
              </p>
            )}
          </div>

          {/* Primary Context Actions */}
          <div className="flex flex-wrap items-center gap-2">
            {claim.status === 'REPORTED' && isStaff && (
              <button
                type="button"
                disabled={!claim.policyId || hasUnsavedReviewEdits || anyPending}
                onClick={() => {
                  setActionError(null);
                  setActionNotice(null);
                  acknowledgeMutation.mutate();
                }}
                title={
                  !claim.policyId
                    ? 'Link and save a policy before acknowledging'
                    : hasUnsavedReviewEdits
                      ? 'Save your review edits before acknowledging'
                      : 'Acknowledge claim and evaluate approval rules'
                }
                className="cursor-pointer rounded-lg bg-slate-900 px-4 py-2 text-xs font-semibold text-white transition hover:bg-slate-800 disabled:cursor-not-allowed disabled:opacity-50"
              >
                {acknowledgeMutation.isPending ? 'Acknowledging…' : 'Acknowledge Claim'}
              </button>
            )}

            {claim.status === 'IN_ASSESSMENT' && isAdmin && (
              <button
                type="button"
                disabled={anyPending}
                onClick={() => setShowReassignModal(true)}
                className="cursor-pointer rounded-lg border border-indigo-300 bg-indigo-50 px-3 py-1.5 text-xs font-semibold text-indigo-800 hover:bg-indigo-100 disabled:opacity-50"
              >
                Reassign Approvers
              </button>
            )}

            {claim.status === 'IN_ASSESSMENT' && isInApproverGroup && (
              <>
                <button
                  type="button"
                  disabled={anyPending}
                  onClick={() =>
                    setActiveActionPanel((p) => (p === 'request-info' ? null : 'request-info'))
                  }
                  className="cursor-pointer rounded-lg border border-orange-300 bg-orange-50 px-3 py-1.5 text-xs font-semibold text-orange-800 hover:bg-orange-100 disabled:opacity-50"
                >
                  Request Info
                </button>
                <button
                  type="button"
                  disabled={anyPending}
                  onClick={() => setActiveActionPanel((p) => (p === 'deny' ? null : 'deny'))}
                  className="cursor-pointer rounded-lg border border-rose-300 bg-rose-50 px-3 py-1.5 text-xs font-semibold text-rose-800 hover:bg-rose-100 disabled:opacity-50"
                >
                  Deny Claim
                </button>
              </>
            )}

            {claim.status === 'INFORMATION_REQUESTED' && isStaff && (
              <button
                type="button"
                disabled={hasUnsavedReviewEdits || !claim.policyId || anyPending}
                onClick={() =>
                  setActiveActionPanel((p) => (p === 'respond-info' ? null : 'respond-info'))
                }
                title={
                  hasUnsavedReviewEdits
                    ? 'Save claim field or policy updates first'
                    : !claim.policyId
                      ? 'A linked policy is required before resubmitting'
                      : 'Submit response and re-evaluate approval rules'
                }
                className="cursor-pointer rounded-lg bg-slate-900 px-4 py-2 text-xs font-semibold text-white hover:bg-slate-800 disabled:cursor-not-allowed disabled:opacity-50"
              >
                Respond to Info Request
              </button>
            )}
          </div>
        </div>

        {/* Status Notices & Errors */}
        {actionNotice && (
          <div role="status" className="mt-3 rounded-lg border border-emerald-200 bg-emerald-50 px-3 py-2 text-xs text-emerald-800">
            {actionNotice}
          </div>
        )}
        {actionError && (
          <div role="alert" className="mt-3 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700">
            {actionError}
          </div>
        )}

        {/* REPORTED helper note */}
        {claim.status === 'REPORTED' && isStaff && (!claim.policyId || hasUnsavedReviewEdits) && (
          <p className="mt-3 rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-xs text-slate-600">
            {!claim.policyId
              ? 'Link and save a policy below to enable claim acknowledgement.'
              : 'You have unsaved review changes. Save Claim Review before acknowledging.'}
          </p>
        )}

        {/* INFORMATION_REQUESTED banner */}
        {claim.status === 'INFORMATION_REQUESTED' && (
          <div className="mt-4 rounded-lg border border-orange-200 bg-orange-50 p-3.5 text-xs text-orange-900">
            <div className="font-semibold">Additional Information Requested</div>
            {latestInfoRequest ? (
              <p className="mt-1 whitespace-pre-wrap">
                <strong>{latestInfoRequest.authorName}:</strong> {latestInfoRequest.body}
              </p>
            ) : (
              <p className="mt-1">An assessor requested additional details before approval.</p>
            )}
            {isStaff && (
              <p className="mt-2 text-orange-800">
                You may update claim details or linked policy below, save changes, and then submit your response to re-run approval rules (Cycle #{claim.assessmentCycle + 1}).
              </p>
            )}
          </div>
        )}

        {/* IN_ASSESSMENT Settlement, Self-Acknowledge Warning & Approval Progress */}
        {claim.status === 'IN_ASSESSMENT' && (
          <div className="mt-4 space-y-4">
            {/* E4 Self-Acknowledge Warning */}
            {isSelfAcknowledger && (
              <div
                role="alert"
                className="rounded-lg border border-amber-300 bg-amber-50 px-3.5 py-2.5 text-xs text-amber-900"
              >
                <strong>Separation of duties (Approver ≠ Acknowledger):</strong> You acknowledged this claim, so you cannot approve it—even as an Admin or named approver.
                {isAdmin && ' You can use Reassign Approvers to route approval to another eligible colleague.'}
              </div>
            )}

            <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
              {/* Settlement & Approve Box */}
              <div className="space-y-3 rounded-lg border border-slate-200 bg-slate-50/70 p-4">
                <div className="flex items-center justify-between">
                  <h3 className="text-xs font-semibold tracking-wide text-slate-700 uppercase">
                    Settlement &amp; Approval
                  </h3>
                  <span className="font-mono text-xs font-semibold text-slate-900">
                    Current:{' '}
                    {claim.settlementAmount !== null
                      ? formatCurrencyAmount(claim.settlementAmount, currency)
                      : 'Not set'}
                  </span>
                </div>

                {isInApproverGroup ? (
                  <>
                    <form
                      onSubmit={(e) => {
                        e.preventDefault();
                        setActionError(null);
                        setActionNotice(null);
                        settlementMutation.mutate(settlementInput.trim());
                      }}
                      className="space-y-2"
                    >
                      <label htmlFor="workflow-settlement-input" className="block text-xs font-medium text-slate-700">
                        Set Settlement Amount ({currency})
                      </label>
                      <div className="flex gap-2">
                        <input
                          id="workflow-settlement-input"
                          type="text"
                          inputMode="decimal"
                          value={settlementInput}
                          onChange={(e) => setSettlementInput(e.target.value)}
                          placeholder="0.00"
                          className="w-full rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-sm"
                        />
                        <button
                          type="submit"
                          disabled={!settlementInput.trim() || anyPending}
                          className="cursor-pointer rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-semibold text-slate-900 hover:bg-slate-100 disabled:opacity-50"
                        >
                          {settlementMutation.isPending ? 'Saving…' : 'Set Settlement'}
                        </button>
                      </div>
                      {activeCycleApprovals.length > 0 &&
                        claim.settlementAmount !== null &&
                        settlementInput.trim() !== claim.settlementAmount && (
                          <p className="text-[11px] font-medium text-amber-800">
                            Changing the settlement amount will invalidate {activeCycleApprovals.length} existing approval(s) in Cycle #{claim.assessmentCycle}.
                          </p>
                        )}
                    </form>

                    <div className="border-t border-slate-200 pt-3">
                      <label htmlFor="workflow-approve-comment" className="block text-xs font-medium text-slate-700">
                        Approval Comment (optional)
                      </label>
                      <div className="mt-1 flex gap-2">
                        <input
                          id="workflow-approve-comment"
                          type="text"
                          value={approveComment}
                          onChange={(e) => setApproveComment(e.target.value)}
                          placeholder="Optional sign-off note…"
                          disabled={isSelfAcknowledger || hasAlreadyApprovedInCycle}
                          className="w-full rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs disabled:bg-slate-100"
                        />
                        <button
                          type="button"
                          disabled={
                            isSelfAcknowledger ||
                            hasAlreadyApprovedInCycle ||
                            claim.settlementAmount === null ||
                            anyPending
                          }
                          onClick={() => {
                            setActionError(null);
                            setActionNotice(null);
                            approveMutation.mutate();
                          }}
                          title={
                            isSelfAcknowledger
                              ? 'Acknowledger cannot approve this claim'
                              : hasAlreadyApprovedInCycle
                                ? 'You already approved this cycle'
                                : claim.settlementAmount === null
                                  ? 'Set a settlement amount before approving'
                                  : 'Approve claim'
                          }
                          className="cursor-pointer rounded-lg bg-emerald-700 px-3.5 py-1.5 text-xs font-semibold text-white hover:bg-emerald-600 disabled:cursor-not-allowed disabled:opacity-50"
                        >
                          {approveMutation.isPending
                            ? 'Approving…'
                            : hasAlreadyApprovedInCycle
                              ? 'Approved ✓'
                              : 'Approve'}
                        </button>
                      </div>
                      {claim.settlementAmount === null && !isSelfAcknowledger && (
                        <p className="mt-1 text-[11px] text-slate-500">
                          Set a settlement amount before approving.
                        </p>
                      )}
                    </div>
                  </>
                ) : (
                  <p className="text-xs text-slate-600">
                    Waiting for an eligible member of{' '}
                    <strong>
                      {claim.approverGroupType ? APPROVER_GROUP_LABELS[claim.approverGroupType] : 'the approver group'}
                    </strong>{' '}
                    to set settlement and decide.
                  </p>
                )}
              </div>

              {/* Approval Progress Tracker */}
              <div className="space-y-3 rounded-lg border border-slate-200 bg-slate-50/70 p-4">
                <div className="flex items-center justify-between">
                  <h3 className="text-xs font-semibold tracking-wide text-slate-700 uppercase">
                    Approval Progress
                  </h3>
                  <span className="rounded-full bg-slate-900 px-2 py-0.5 font-mono text-[11px] font-bold text-white">
                    {activeCycleApprovals.length} / {claim.requiredApprovalsCount}
                  </span>
                </div>

                {/* Progress bar */}
                <div className="h-2 w-full overflow-hidden rounded-full bg-slate-200">
                  <div
                    className="h-full rounded-full bg-emerald-600 transition-all"
                    style={{
                      width: `${Math.min(
                        100,
                        claim.requiredApprovalsCount > 0
                          ? (activeCycleApprovals.length / claim.requiredApprovalsCount) * 100
                          : 0,
                      )}%`,
                    }}
                  />
                </div>

                {claim.approverGroupType === 'NAMED_USERS' && (
                  <div className="text-xs text-slate-600">
                    <span className="font-semibold text-slate-700">Assigned approvers: </span>
                    {claim.assignedApprovers.length > 0 ? (
                      claim.assignedApprovers.map((a, idx) => (
                        <span key={a.userId}>
                          {idx > 0 ? ', ' : ''}
                          {a.fullName}
                          {a.isReassigned ? ' (reassigned)' : ''}
                        </span>
                      ))
                    ) : (
                      <span>None assigned</span>
                    )}
                  </div>
                )}

                {activeCycleApprovals.length === 0 ? (
                  <p className="text-xs text-slate-500">No active approvals recorded in Cycle #{claim.assessmentCycle} yet.</p>
                ) : (
                  <ul className="space-y-1.5 text-xs">
                    {activeCycleApprovals.map((a) => (
                      <li
                        key={a.id}
                        className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-emerald-200 bg-emerald-50/70 px-2.5 py-1.5"
                      >
                        <div>
                          <span className="font-semibold text-emerald-900">{a.approverName}</span>
                          <span className="ml-1.5 text-emerald-700">
                            approved {formatCurrencyAmount(a.settlementAmountSnapshot, currency)}
                          </span>
                          {a.comment && (
                            <p className="mt-0.5 text-[11px] text-emerald-800">“{a.comment}”</p>
                          )}
                        </div>
                        <span className="text-[11px] text-emerald-700">
                          {formatDateTimeInTz(a.createdAt, displayTz)}
                        </span>
                      </li>
                    ))}
                  </ul>
                )}

                {invalidatedApprovals.length > 0 && (
                  <details className="text-xs text-slate-500">
                    <summary className="cursor-pointer font-medium hover:text-slate-700">
                      {invalidatedApprovals.length} invalidated / prior-cycle approval(s)
                    </summary>
                    <ul className="mt-1.5 space-y-1">
                      {invalidatedApprovals.map((a) => (
                        <li
                          key={a.id}
                          className="rounded border border-slate-200 bg-white px-2 py-1 text-[11px] line-through"
                        >
                          Cycle #{a.assessmentCycle} • {a.approverName} (
                          {formatCurrencyAmount(a.settlementAmountSnapshot, currency)}) —{' '}
                          {a.invalidationReason ?? 'Invalidated'}
                        </li>
                      ))}
                    </ul>
                  </details>
                )}
              </div>
            </div>
          </div>
        )}

        {/* Inline Action Panels: Deny / Request Info / Respond Info */}
        {activeActionPanel === 'deny' && claim.status === 'IN_ASSESSMENT' && (
          <form
            onSubmit={(e) => {
              e.preventDefault();
              setActionError(null);
              denyMutation.mutate();
            }}
            className="mt-4 space-y-2 rounded-lg border border-rose-200 bg-rose-50/70 p-4"
          >
            <label htmlFor="deny-reason-input" className="block text-xs font-semibold text-rose-900">
              Denial Reason (final — claim cannot be re-opened)
            </label>
            <textarea
              id="deny-reason-input"
              rows={2}
              required
              value={denyReason}
              onChange={(e) => setDenyReason(e.target.value)}
              placeholder="Provide the reason for denying this claim…"
              className="block w-full rounded-lg border border-rose-300 bg-white px-3 py-2 text-xs"
            />
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setActiveActionPanel(null)}
                className="cursor-pointer rounded-md border border-slate-300 bg-white px-3 py-1 text-xs font-medium text-slate-700"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={!denyReason.trim() || denyMutation.isPending}
                className="cursor-pointer rounded-md bg-rose-700 px-3 py-1 text-xs font-semibold text-white hover:bg-rose-600 disabled:opacity-50"
              >
                {denyMutation.isPending ? 'Denying…' : 'Confirm Denial'}
              </button>
            </div>
          </form>
        )}

        {activeActionPanel === 'request-info' && claim.status === 'IN_ASSESSMENT' && (
          <form
            onSubmit={(e) => {
              e.preventDefault();
              setActionError(null);
              requestInfoMutation.mutate();
            }}
            className="mt-4 space-y-2 rounded-lg border border-orange-200 bg-orange-50/70 p-4"
          >
            <label htmlFor="request-info-input" className="block text-xs font-semibold text-orange-900">
              What additional information is required from the Handler?
            </label>
            <textarea
              id="request-info-input"
              rows={2}
              required
              value={infoComment}
              onChange={(e) => setInfoComment(e.target.value)}
              placeholder="Specify missing details, invoice clarification, or policy verification…"
              className="block w-full rounded-lg border border-orange-300 bg-white px-3 py-2 text-xs"
            />
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setActiveActionPanel(null)}
                className="cursor-pointer rounded-md border border-slate-300 bg-white px-3 py-1 text-xs font-medium text-slate-700"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={!infoComment.trim() || requestInfoMutation.isPending}
                className="cursor-pointer rounded-md bg-orange-700 px-3 py-1 text-xs font-semibold text-white hover:bg-orange-600 disabled:opacity-50"
              >
                {requestInfoMutation.isPending ? 'Sending…' : 'Send Info Request'}
              </button>
            </div>
          </form>
        )}

        {activeActionPanel === 'respond-info' && claim.status === 'INFORMATION_REQUESTED' && (
          <form
            onSubmit={(e) => {
              e.preventDefault();
              setActionError(null);
              respondInfoMutation.mutate();
            }}
            className="mt-4 space-y-2 rounded-lg border border-emerald-200 bg-emerald-50/70 p-4"
          >
            <label htmlFor="respond-info-input" className="block text-xs font-semibold text-emerald-900">
              Response Comment (increments to Cycle #{claim.assessmentCycle + 1}, clears prior settlement, and re-evaluates rules)
            </label>
            <textarea
              id="respond-info-input"
              rows={2}
              required
              value={responseComment}
              onChange={(e) => setResponseComment(e.target.value)}
              placeholder="Summarize the updated claim details or clarifications provided…"
              className="block w-full rounded-lg border border-emerald-300 bg-white px-3 py-2 text-xs"
            />
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setActiveActionPanel(null)}
                className="cursor-pointer rounded-md border border-slate-300 bg-white px-3 py-1 text-xs font-medium text-slate-700"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={!responseComment.trim() || respondInfoMutation.isPending}
                className="cursor-pointer rounded-md bg-emerald-800 px-3 py-1 text-xs font-semibold text-white hover:bg-emerald-700 disabled:opacity-50"
              >
                {respondInfoMutation.isPending ? 'Submitting…' : 'Submit Response & Re-Assess'}
              </button>
            </div>
          </form>
        )}

        {/* APPROVED / PARTLY_PAID / SETTLED Financial Summary */}
        {(claim.status === 'APPROVED' ||
          claim.status === 'PARTLY_PAID' ||
          claim.status === 'SETTLED') && (
          <dl className="mt-4 grid grid-cols-2 gap-3 rounded-lg border border-emerald-200 bg-emerald-50/60 p-4 text-xs sm:grid-cols-4">
            <div>
              <dt className="text-slate-500">Settlement Amount</dt>
              <dd className="mt-0.5 font-mono text-sm font-bold text-slate-900">
                {claim.settlementAmount !== null
                  ? formatCurrencyAmount(claim.settlementAmount, currency)
                  : '—'}
              </dd>
            </div>
            <div>
              <dt className="text-slate-500">Excess Snapshot</dt>
              <dd className="mt-0.5 font-mono text-sm font-bold text-slate-900">
                {claim.excessSnapshot !== null
                  ? formatCurrencyAmount(claim.excessSnapshot, currency)
                  : '—'}
              </dd>
            </div>
            <div>
              <dt className="text-slate-500">Amount Payable</dt>
              <dd className="mt-0.5 font-mono text-sm font-bold text-emerald-800">
                {claim.amountPayable !== null
                  ? formatCurrencyAmount(claim.amountPayable, currency)
                  : '—'}
              </dd>
            </div>
            <div>
              <dt className="text-slate-500">Total Paid</dt>
              <dd className="mt-0.5 font-mono text-sm font-bold text-slate-900">
                {formatCurrencyAmount(claim.totalPaid, currency)}
              </dd>
            </div>
            {claim.approvedAt && (
              <div className="col-span-2 sm:col-span-4 text-[11px] text-emerald-800">
                Approved {formatDateTimeInTz(claim.approvedAt, displayTz)} ({activeCycleApprovals.length} sign-off
                {activeCycleApprovals.length === 1 ? '' : 's'})
              </div>
            )}
          </dl>
        )}

        {/* DENIED Summary */}
        {claim.status === 'DENIED' && (
          <div className="mt-4 rounded-lg border border-rose-200 bg-rose-50 p-4 text-xs text-rose-900">
            <div className="font-semibold">
              {claim.deniedByUserId
                ? `Denied by ${claim.deniedByUserName ?? 'Assessor'}`
                : `Automatically denied by rule: ${claim.matchedRuleNameSnapshot ?? 'Approval Rule'}`}
            </div>
            <p className="mt-1 whitespace-pre-wrap">{claim.deniedReason ?? 'No reason recorded.'}</p>
          </div>
        )}
      </div>

      {/* Comments & Info-Request Thread */}
      {claim.comments.length > 0 && (
        <div className="rounded-xl border border-slate-200 bg-white p-5 shadow-2xs">
          <h3 className="text-sm font-semibold text-slate-900">
            Comments &amp; Information Requests ({claim.comments.length})
          </h3>
          <ul className="mt-3 space-y-2.5">
            {claim.comments.map((c) => (
              <li key={c.id} className="rounded-lg border border-slate-200 bg-slate-50/70 p-3 text-xs">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <span
                      className={`inline-flex rounded-full border px-2 py-0.5 text-[10px] font-semibold ${COMMENT_TYPE_STYLES[c.commentType]}`}
                    >
                      {COMMENT_TYPE_LABELS[c.commentType]}
                    </span>
                    <span className="font-semibold text-slate-900">{c.authorName}</span>
                    <span className="text-slate-500">({c.authorRole})</span>
                  </div>
                  <span className="text-slate-500">{formatDateTimeInTz(c.createdAt, displayTz)}</span>
                </div>
                <p className="mt-1.5 whitespace-pre-wrap text-slate-800">{c.body}</p>
              </li>
            ))}
          </ul>
        </div>
      )}

      {showReassignModal && (
        <ReassignApproversModal
          claim={claim}
          onClose={() => setShowReassignModal(false)}
          onReassigned={(updated) => {
            setShowReassignModal(false);
            const msg = 'Approvers reassigned to selected named users.';
            setActionNotice(msg);
            onClaimUpdated(updated, msg);
          }}
          onVersionConflict={onVersionConflict}
        />
      )}
    </section>
  );
}
