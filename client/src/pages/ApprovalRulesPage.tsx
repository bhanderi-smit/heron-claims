import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { ApprovalRuleModal } from '../components/ApprovalRuleModal';
import { useAuth } from '../context/AuthContext';
import { ApiError, apiFetch } from '../lib/api';
import {
  APPROVER_GROUP_LABELS,
  CLAIM_PRIORITY_LABELS,
  CLAIM_PRIORITY_STYLES,
  formatRuleConditionValue,
  RULE_FIELD_LABELS,
  RULE_OPERATOR_LABELS,
} from '../lib/claims';
import type { ApprovalRuleDto, UserDto } from '../types/api';

export function ApprovalRulesPage() {
  const { organisation } = useAuth();
  const queryClient = useQueryClient();

  const [modalRule, setModalRule] = useState<ApprovalRuleDto | null | undefined>(undefined);
  const [bannerError, setBannerError] = useState<string | null>(null);
  const [bannerSuccess, setBannerSuccess] = useState<string | null>(null);

  const currency = organisation?.currency ?? 'GBP';

  const rulesQuery = useQuery({
    queryKey: ['approval-rules'],
    queryFn: () => apiFetch<{ data: ApprovalRuleDto[] }>('/api/v1/approval-rules'),
  });

  const usersQuery = useQuery({
    queryKey: ['users', 'active-approvers'],
    queryFn: () => apiFetch<{ data: UserDto[] }>('/api/v1/users?isActive=true'),
  });

  const eligibleUsers = (usersQuery.data?.data ?? []).filter(
    (u) => u.role === 'ADJUSTER' || u.role === 'ADMIN',
  );

  const reorderMutation = useMutation({
    mutationFn: (ruleIds: string[]) =>
      apiFetch<{ data: ApprovalRuleDto[] }>('/api/v1/approval-rules/reorder', {
        method: 'PUT',
        body: { ruleIds },
      }),
    onSuccess: (res) => {
      setBannerError(null);
      setBannerSuccess('Rule priority order updated.');
      queryClient.setQueryData(['approval-rules'], res);
    },
    onError: (err) => {
      setBannerSuccess(null);
      setBannerError(err instanceof ApiError ? err.message : 'Failed to reorder rules.');
    },
  });

  const toggleActiveMutation = useMutation({
    mutationFn: ({ id, isActive }: { id: string; isActive: boolean }) =>
      apiFetch<{ rule: ApprovalRuleDto }>(`/api/v1/approval-rules/${id}`, {
        method: 'PATCH',
        body: { isActive },
      }),
    onSuccess: () => {
      setBannerError(null);
      setBannerSuccess('Rule status updated.');
      void queryClient.invalidateQueries({ queryKey: ['approval-rules'] });
    },
    onError: (err) => {
      setBannerSuccess(null);
      setBannerError(err instanceof ApiError ? err.message : 'Failed to toggle rule status.');
    },
  });

  const deleteMutation = useMutation({
    mutationFn: (id: string) =>
      apiFetch<{ deleted: boolean; id: string }>(`/api/v1/approval-rules/${id}`, {
        method: 'DELETE',
      }),
    onSuccess: () => {
      setBannerError(null);
      setBannerSuccess('Approval rule deleted.');
      void queryClient.invalidateQueries({ queryKey: ['approval-rules'] });
    },
    onError: (err) => {
      setBannerSuccess(null);
      setBannerError(err instanceof ApiError ? err.message : 'Failed to delete rule.');
    },
  });

  const rules = rulesQuery.data?.data ?? [];

  const handleMove = (index: number, direction: -1 | 1) => {
    const targetIndex = index + direction;
    if (targetIndex < 0 || targetIndex >= rules.length) return;
    const nextOrder = rules.map((r) => r.id);
    const [moved] = nextOrder.splice(index, 1);
    nextOrder.splice(targetIndex, 0, moved!);
    reorderMutation.mutate(nextOrder);
  };

  const handleDelete = (rule: ApprovalRuleDto) => {
    if (!window.confirm(`Delete approval rule "${rule.name}"? Existing claims keep their matched rule snapshot.`)) {
      return;
    }
    deleteMutation.mutate(rule.id);
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold tracking-tight text-slate-900">Approval Rules</h1>
          <p className="mt-1 text-sm text-slate-600">
            Configure ordered routing and auto-denial rules evaluated when claims are acknowledged or resubmitted after an information request.
          </p>
        </div>

        <button
          type="button"
          onClick={() => {
            setBannerError(null);
            setBannerSuccess(null);
            setModalRule(null);
          }}
          className="cursor-pointer rounded-lg bg-slate-900 px-4 py-2 text-sm font-semibold text-white transition hover:bg-slate-800"
        >
          New Approval Rule
        </button>
      </div>

      {bannerSuccess && (
        <div role="status" className="rounded-lg border border-emerald-200 bg-emerald-50 px-4 py-2.5 text-sm text-emerald-800">
          {bannerSuccess}
        </div>
      )}
      {bannerError && (
        <div role="alert" className="rounded-lg border border-red-200 bg-red-50 px-4 py-2.5 text-sm text-red-700">
          {bannerError}
        </div>
      )}

      {rulesQuery.isLoading ? (
        <div className="rounded-xl border border-slate-200 bg-white p-8 text-center text-sm text-slate-500">
          Loading approval rules…
        </div>
      ) : rulesQuery.error ? (
        <div role="alert" className="rounded-xl border border-red-200 bg-red-50 p-6 text-sm text-red-700">
          {rulesQuery.error instanceof Error ? rulesQuery.error.message : 'Failed to load approval rules.'}
        </div>
      ) : rules.length === 0 ? (
        <div className="rounded-xl border border-dashed border-slate-300 bg-white p-8 text-center">
          <p className="text-sm font-medium text-slate-700">No custom approval rules configured yet.</p>
          <p className="mt-1 text-xs text-slate-500">
            All acknowledged claims currently use the default fallback rule (1 Adjuster, Normal priority).
          </p>
        </div>
      ) : (
        <div className="space-y-3">
          {rules.map((rule, index) => (
            <article
              key={rule.id}
              className={`rounded-xl border bg-white p-4 shadow-2xs transition ${
                rule.isActive ? 'border-slate-200' : 'border-slate-200 bg-slate-50/70 opacity-75'
              }`}
            >
              <div className="flex flex-wrap items-start justify-between gap-4">
                <div className="space-y-2">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="inline-flex h-6 min-w-6 items-center justify-center rounded-md bg-slate-900 px-1.5 font-mono text-xs font-bold text-white">
                      #{rule.priorityOrder}
                    </span>
                    <h2 className="text-base font-semibold text-slate-900">{rule.name}</h2>
                    <span
                      className={`inline-flex rounded-full px-2 py-0.5 text-[11px] font-semibold ${
                        rule.isActive
                          ? 'bg-emerald-100 text-emerald-800'
                          : 'bg-slate-200 text-slate-600'
                      }`}
                    >
                      {rule.isActive ? 'Active' : 'Inactive'}
                    </span>

                    {rule.outcomeType === 'AUTO_DENY' ? (
                      <span className="inline-flex rounded-full border border-rose-200 bg-rose-100 px-2.5 py-0.5 text-[11px] font-semibold text-rose-800">
                        Auto-Deny
                      </span>
                    ) : (
                      <>
                        <span className="inline-flex rounded-full border border-indigo-200 bg-indigo-50 px-2.5 py-0.5 text-[11px] font-semibold text-indigo-800">
                          {rule.requiredApprovals} approval{rule.requiredApprovals === 1 ? '' : 's'} •{' '}
                          {rule.approverGroupType ? APPROVER_GROUP_LABELS[rule.approverGroupType] : '—'}
                        </span>
                        {rule.priorityLevel && (
                          <span
                            className={`inline-flex rounded-full border px-2 py-0.5 text-[11px] font-semibold ${CLAIM_PRIORITY_STYLES[rule.priorityLevel]}`}
                          >
                            {CLAIM_PRIORITY_LABELS[rule.priorityLevel]}
                          </span>
                        )}
                      </>
                    )}
                  </div>

                  {/* Conditions list */}
                  <div className="flex flex-wrap items-center gap-1.5 text-xs text-slate-700">
                    <span className="font-semibold text-slate-500">IF</span>
                    {rule.conditions.map((cond, cIdx) => (
                      <span key={cIdx} className="inline-flex items-center gap-1.5">
                        {cIdx > 0 && (
                          <span className="rounded bg-slate-200 px-1.5 py-0.5 font-mono text-[10px] font-bold text-slate-700">
                            {rule.combinator}
                          </span>
                        )}
                        <span className="rounded-md border border-slate-200 bg-slate-50 px-2 py-0.5">
                          <strong className="font-medium text-slate-900">
                            {RULE_FIELD_LABELS[cond.field]}
                          </strong>{' '}
                          <span className="text-slate-500">{RULE_OPERATOR_LABELS[cond.operator]}</span>{' '}
                          <span className="font-mono font-semibold text-slate-900">
                            {formatRuleConditionValue(cond)}
                          </span>
                        </span>
                      </span>
                    ))}
                  </div>

                  {rule.outcomeType === 'AUTO_DENY' && rule.denyReason && (
                    <p className="text-xs text-rose-700">
                      <strong>Deny reason:</strong> {rule.denyReason}
                    </p>
                  )}

                  {rule.outcomeType === 'REQUIRE_APPROVAL' &&
                    rule.approverGroupType === 'NAMED_USERS' && (
                      <p className="text-xs text-slate-600">
                        <strong>Named approvers:</strong>{' '}
                        {rule.namedApprovers.length > 0
                          ? rule.namedApprovers.map((u) => `${u.fullName} (${u.role})`).join(', ')
                          : `${rule.approverUserIds?.length ?? 0} user(s)`}
                      </p>
                    )}
                </div>

                {/* Actions */}
                <div className="flex flex-wrap items-center gap-1.5">
                  <button
                    type="button"
                    disabled={index === 0 || reorderMutation.isPending}
                    onClick={() => handleMove(index, -1)}
                    className="cursor-pointer rounded-md border border-slate-300 bg-white px-2.5 py-1 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-40"
                    title="Move higher priority"
                  >
                    ↑ Up
                  </button>
                  <button
                    type="button"
                    disabled={index === rules.length - 1 || reorderMutation.isPending}
                    onClick={() => handleMove(index, 1)}
                    className="cursor-pointer rounded-md border border-slate-300 bg-white px-2.5 py-1 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-40"
                    title="Move lower priority"
                  >
                    ↓ Down
                  </button>
                  <button
                    type="button"
                    disabled={toggleActiveMutation.isPending}
                    onClick={() =>
                      toggleActiveMutation.mutate({ id: rule.id, isActive: !rule.isActive })
                    }
                    className="cursor-pointer rounded-md border border-slate-300 bg-white px-2.5 py-1 text-xs font-medium text-slate-700 hover:bg-slate-50"
                  >
                    {rule.isActive ? 'Disable' : 'Enable'}
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setBannerError(null);
                      setBannerSuccess(null);
                      setModalRule(rule);
                    }}
                    className="cursor-pointer rounded-md border border-slate-300 bg-white px-2.5 py-1 text-xs font-semibold text-slate-900 hover:bg-slate-100"
                  >
                    Edit
                  </button>
                  <button
                    type="button"
                    disabled={deleteMutation.isPending}
                    onClick={() => handleDelete(rule)}
                    className="cursor-pointer rounded-md border border-rose-200 bg-rose-50 px-2.5 py-1 text-xs font-semibold text-rose-700 hover:bg-rose-100"
                  >
                    Delete
                  </button>
                </div>
              </div>
            </article>
          ))}
        </div>
      )}

      {/* Default Fallback Rule Info Card */}
      <div className="rounded-xl border border-slate-200 bg-slate-100/70 px-4 py-3 text-xs text-slate-700">
        <strong className="font-semibold text-slate-900">Default Fallback (when no active rule matches):</strong>{' '}
        Requires <strong>1 approval</strong> from <strong>All Adjusters</strong> at <strong>Normal</strong> priority
        (<code>Default: 1 Adjuster (Normal)</code>).
      </div>

      {modalRule !== undefined && (
        <ApprovalRuleModal
          existingRule={modalRule}
          nextPriorityOrder={rules.length + 1}
          eligibleUsers={eligibleUsers}
          currency={currency}
          onClose={() => setModalRule(undefined)}
          onSaved={() => {
            setModalRule(undefined);
            setBannerError(null);
            setBannerSuccess(modalRule ? 'Approval rule updated.' : 'Approval rule created.');
            void queryClient.invalidateQueries({ queryKey: ['approval-rules'] });
          }}
        />
      )}
    </div>
  );
}
