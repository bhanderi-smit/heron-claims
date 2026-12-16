import { useMutation } from '@tanstack/react-query';
import { useState } from 'react';
import { ApiError, apiFetch } from '../lib/api';
import {
  APPROVER_GROUP_LABELS,
  CLAIM_PRIORITY_LABELS,
  COVER_TYPE_LABELS,
  COVER_TYPE_OPTIONS,
  RULE_FIELD_LABELS,
  RULE_OPERATOR_LABELS,
  TYPE_OF_LOSS_LABELS,
  TYPE_OF_LOSS_OPTIONS,
} from '../lib/claims';
import type {
  ApprovalRuleDto,
  ApproverGroupType,
  ClaimPriority,
  RuleCombinator,
  RuleCondition,
  RuleField,
  RuleOperator,
  RuleOutcomeType,
  UserDto,
} from '../types/api';

interface ConditionDraft {
  field: RuleField;
  operator: RuleOperator;
  scalarValue: string;
  multiValues: string[];
}

interface ApprovalRuleModalProps {
  existingRule: ApprovalRuleDto | null;
  eligibleUsers: UserDto[];
  currency: string;
  onClose: () => void;
  onSaved: (rule: ApprovalRuleDto) => void;
}

const NUMERIC_FIELDS: RuleField[] = ['amount_claimed', 'days_from_incident_to_receipt'];
const ALL_FIELDS: RuleField[] = [
  'amount_claimed',
  'type_of_loss',
  'cover_type',
  'days_from_incident_to_receipt',
];
const ENUM_OPERATORS: RuleOperator[] = ['EQUALS', 'DOES_NOT_EQUAL', 'IS_ONE_OF'];
const NUMERIC_OPERATORS: RuleOperator[] = [
  'EQUALS',
  'DOES_NOT_EQUAL',
  'GREATER_THAN',
  'LESS_THAN',
  'IS_ONE_OF',
];
const PRIORITIES: ClaimPriority[] = ['LOW', 'NORMAL', 'HIGH', 'URGENT'];
const GROUPS: ApproverGroupType[] = ['ALL_ADJUSTERS', 'ALL_ADMINS', 'NAMED_USERS'];

function isNumericField(field: RuleField): boolean {
  return NUMERIC_FIELDS.includes(field);
}

function getAllowedOperators(field: RuleField): RuleOperator[] {
  return isNumericField(field) ? NUMERIC_OPERATORS : ENUM_OPERATORS;
}

function defaultScalarForField(field: RuleField): string {
  if (field === 'type_of_loss') return 'WATER_DAMAGE';
  if (field === 'cover_type') return 'HOME';
  if (field === 'amount_claimed') return '1000.00';
  return '30';
}

function conditionToDraft(c: RuleCondition): ConditionDraft {
  if (c.operator === 'IS_ONE_OF' && Array.isArray(c.value)) {
    return {
      field: c.field,
      operator: c.operator,
      scalarValue: c.value.map(String).join(', '),
      multiValues: c.value.map(String),
    };
  }
  return {
    field: c.field,
    operator: c.operator,
    scalarValue: String(c.value),
    multiValues: [],
  };
}

export function ApprovalRuleModal({
  existingRule,
  eligibleUsers,
  currency,
  onClose,
  onSaved,
}: ApprovalRuleModalProps) {
  const [name, setName] = useState(existingRule?.name ?? '');
  const [isActive, setIsActive] = useState(existingRule?.isActive ?? true);
  const [combinator, setCombinator] = useState<RuleCombinator>(existingRule?.combinator ?? 'AND');
  const [conditions, setConditions] = useState<ConditionDraft[]>(
    existingRule && existingRule.conditions.length > 0
      ? existingRule.conditions.map(conditionToDraft)
      : [
          {
            field: 'amount_claimed',
            operator: 'GREATER_THAN',
            scalarValue: '2000.00',
            multiValues: [],
          },
        ],
  );
  const [outcomeType, setOutcomeType] = useState<RuleOutcomeType>(
    existingRule?.outcomeType ?? 'REQUIRE_APPROVAL',
  );
  const [requiredApprovals, setRequiredApprovals] = useState<number>(
    existingRule?.requiredApprovals ?? 1,
  );
  const [approverGroupType, setApproverGroupType] = useState<ApproverGroupType>(
    existingRule?.approverGroupType ?? 'ALL_ADJUSTERS',
  );
  const [approverUserIds, setApproverUserIds] = useState<string[]>(
    existingRule?.approverUserIds ?? [],
  );
  const [priorityLevel, setPriorityLevel] = useState<ClaimPriority>(
    existingRule?.priorityLevel ?? 'NORMAL',
  );
  const [denyReason, setDenyReason] = useState(existingRule?.denyReason ?? '');
  const [formError, setFormError] = useState<string | null>(null);

  const saveMutation = useMutation({
    mutationFn: (payload: Record<string, unknown>) =>
      existingRule
        ? apiFetch<{ rule: ApprovalRuleDto }>(`/api/v1/approval-rules/${existingRule.id}`, {
            method: 'PATCH',
            body: payload,
          })
        : apiFetch<{ rule: ApprovalRuleDto }>('/api/v1/approval-rules', {
            method: 'POST',
            body: payload,
          }),
    onSuccess: (res) => {
      onSaved(res.rule);
    },
    onError: (err) => {
      setFormError(err instanceof ApiError ? err.message : 'Failed to save approval rule.');
    },
  });

  const updateCondition = (index: number, next: Partial<ConditionDraft>) => {
    setConditions((prev) =>
      prev.map((item, idx) => {
        if (idx !== index) return item;
        const merged = { ...item, ...next };
        if (next.field && next.field !== item.field) {
          const allowed = getAllowedOperators(next.field);
          if (!allowed.includes(merged.operator)) {
            merged.operator = allowed[0]!;
          }
          merged.scalarValue = defaultScalarForField(next.field);
          merged.multiValues = [];
        }
        if (next.operator === 'IS_ONE_OF' && item.operator !== 'IS_ONE_OF') {
          if (!isNumericField(merged.field)) {
            merged.multiValues = merged.scalarValue ? [merged.scalarValue] : [];
          }
        }
        return merged;
      }),
    );
  };

  const toggleMultiEnum = (index: number, val: string) => {
    setConditions((prev) =>
      prev.map((item, idx) => {
        if (idx !== index) return item;
        const exists = item.multiValues.includes(val);
        return {
          ...item,
          multiValues: exists
            ? item.multiValues.filter((v) => v !== val)
            : [...item.multiValues, val],
        };
      }),
    );
  };

  const toggleNamedUser = (userId: string) => {
    setApproverUserIds((prev) =>
      prev.includes(userId) ? prev.filter((id) => id !== userId) : [...prev, userId],
    );
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    setFormError(null);

    if (!name.trim()) {
      setFormError('Rule name is required.');
      return;
    }
    if (conditions.length === 0) {
      setFormError('Add at least one condition.');
      return;
    }

    const serializedConditions: RuleCondition[] = [];
    for (let i = 0; i < conditions.length; i++) {
      const c = conditions[i]!;
      if (c.operator === 'IS_ONE_OF') {
        if (isNumericField(c.field)) {
          const parts = c.scalarValue
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean);
          if (parts.length === 0) {
            setFormError(`Condition #${i + 1}: enter at least one comma-separated value.`);
            return;
          }
          if (c.field === 'days_from_incident_to_receipt') {
            const nums = parts.map((p) => Number(p));
            if (nums.some((n) => !Number.isInteger(n) || n < 0)) {
              setFormError(`Condition #${i + 1}: enter non-negative whole numbers.`);
              return;
            }
            serializedConditions.push({ field: c.field, operator: c.operator, value: nums });
          } else {
            serializedConditions.push({ field: c.field, operator: c.operator, value: parts });
          }
        } else {
          if (c.multiValues.length === 0) {
            setFormError(`Condition #${i + 1}: select at least one option.`);
            return;
          }
          serializedConditions.push({
            field: c.field,
            operator: c.operator,
            value: c.multiValues,
          });
        }
      } else {
        const trimmed = c.scalarValue.trim();
        if (!trimmed) {
          setFormError(`Condition #${i + 1}: value is required.`);
          return;
        }
        if (c.field === 'days_from_incident_to_receipt') {
          const num = Number(trimmed);
          if (!Number.isInteger(num) || num < 0) {
            setFormError(`Condition #${i + 1}: enter a non-negative whole number of days.`);
            return;
          }
          serializedConditions.push({ field: c.field, operator: c.operator, value: num });
        } else {
          serializedConditions.push({ field: c.field, operator: c.operator, value: trimmed });
        }
      }
    }

    if (outcomeType === 'AUTO_DENY') {
      if (!denyReason.trim()) {
        setFormError('Deny reason is required for Auto-Deny rules.');
        return;
      }
      saveMutation.mutate({
        name: name.trim(),
        isActive,
        combinator,
        conditions: serializedConditions,
        outcomeType: 'AUTO_DENY',
        denyReason: denyReason.trim(),
      });
      return;
    }

    if (approverGroupType === 'NAMED_USERS' && approverUserIds.length < requiredApprovals) {
      setFormError(
        `Select at least ${requiredApprovals} named approver(s) to satisfy the required approval count.`,
      );
      return;
    }

    saveMutation.mutate({
      name: name.trim(),
      isActive,
      combinator,
      conditions: serializedConditions,
      outcomeType: 'REQUIRE_APPROVAL',
      requiredApprovals,
      approverGroupType,
      approverUserIds: approverGroupType === 'NAMED_USERS' ? approverUserIds : null,
      priorityLevel,
    });
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="rule-modal-title"
    >
      <div className="max-h-[90vh] w-full max-w-2xl overflow-y-auto rounded-xl border border-slate-200 bg-white p-6 shadow-xl">
        <div className="flex items-start justify-between gap-4 border-b border-slate-100 pb-4">
          <div>
            <h2 id="rule-modal-title" className="text-lg font-bold text-slate-900">
              {existingRule ? 'Edit Approval Rule' : 'Create Approval Rule'}
            </h2>
            <p className="mt-0.5 text-xs text-slate-500">
              Active rules evaluate from top to bottom on acknowledgement and info-request resubmission. First match wins.
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="cursor-pointer rounded-md p-1 text-slate-400 hover:bg-slate-100 hover:text-slate-700"
            aria-label="Close modal"
          >
            ✕
          </button>
        </div>

        {formError && (
          <div role="alert" className="mt-4 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700">
            {formError}
          </div>
        )}

        <form onSubmit={handleSubmit} className="mt-4 space-y-5">
          {/* Name + Active */}
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
            <div className="sm:col-span-2">
              <label htmlFor="rule-name" className="block text-xs font-semibold text-slate-700">
                Rule Name
              </label>
              <input
                id="rule-name"
                type="text"
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="e.g. High Value Fire / Water Claims"
                className="mt-1 block w-full rounded-lg border border-slate-300 px-3 py-2 text-sm"
              />
            </div>
            <div className="flex items-end pb-2">
              <label className="inline-flex cursor-pointer items-center gap-2 text-sm font-medium text-slate-700">
                <input
                  type="checkbox"
                  checked={isActive}
                  onChange={(e) => setIsActive(e.target.checked)}
                  className="h-4 w-4 rounded border-slate-300 text-slate-900"
                />
                Rule is active
              </label>
            </div>
          </div>

          {/* Conditions */}
          <div className="space-y-3 rounded-lg border border-slate-200 bg-slate-50/70 p-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2 text-xs font-semibold text-slate-700">
                <span>Match</span>
                <select
                  aria-label="Condition combinator"
                  value={combinator}
                  onChange={(e) => setCombinator(e.target.value as RuleCombinator)}
                  className="rounded-md border border-slate-300 bg-white px-2 py-1 text-xs font-semibold text-slate-900"
                >
                  <option value="AND">ALL (AND)</option>
                  <option value="OR">ANY (OR)</option>
                </select>
                <span>of the following conditions:</span>
              </div>
              <button
                type="button"
                onClick={() =>
                  setConditions((prev) => [
                    ...prev,
                    {
                      field: 'type_of_loss',
                      operator: 'EQUALS',
                      scalarValue: 'WATER_DAMAGE',
                      multiValues: [],
                    },
                  ])
                }
                className="cursor-pointer rounded-md border border-slate-300 bg-white px-2.5 py-1 text-xs font-semibold text-slate-700 hover:bg-slate-100"
              >
                + Add Condition
              </button>
            </div>

            <div className="space-y-2.5">
              {conditions.map((cond, idx) => {
                const allowedOps = getAllowedOperators(cond.field);
                const isEnum = !isNumericField(cond.field);
                const enumOpts =
                  cond.field === 'type_of_loss'
                    ? TYPE_OF_LOSS_OPTIONS.map((v) => ({ value: v, label: TYPE_OF_LOSS_LABELS[v] }))
                    : COVER_TYPE_OPTIONS.map((v) => ({ value: v, label: COVER_TYPE_LABELS[v] }));

                return (
                  <div
                    key={idx}
                    className="rounded-lg border border-slate-200 bg-white p-3 shadow-2xs"
                  >
                    <div className="grid grid-cols-1 gap-2 sm:grid-cols-12">
                      <select
                        aria-label={`Condition ${idx + 1} field`}
                        value={cond.field}
                        onChange={(e) =>
                          updateCondition(idx, { field: e.target.value as RuleField })
                        }
                        className="rounded-md border border-slate-300 bg-white px-2.5 py-1.5 text-xs sm:col-span-4"
                      >
                        {ALL_FIELDS.map((f) => (
                          <option key={f} value={f}>
                            {RULE_FIELD_LABELS[f]}
                          </option>
                        ))}
                      </select>

                      <select
                        aria-label={`Condition ${idx + 1} operator`}
                        value={cond.operator}
                        onChange={(e) =>
                          updateCondition(idx, { operator: e.target.value as RuleOperator })
                        }
                        className="rounded-md border border-slate-300 bg-white px-2.5 py-1.5 text-xs sm:col-span-3"
                      >
                        {allowedOps.map((op) => (
                          <option key={op} value={op}>
                            {RULE_OPERATOR_LABELS[op]}
                          </option>
                        ))}
                      </select>

                      <div className="sm:col-span-4">
                        {isEnum && cond.operator === 'IS_ONE_OF' ? (
                          <div className="flex flex-wrap gap-1.5 pt-0.5">
                            {enumOpts.map((opt) => {
                              const checked = cond.multiValues.includes(opt.value);
                              return (
                                <label
                                  key={opt.value}
                                  className={`inline-flex cursor-pointer items-center gap-1 rounded-md border px-2 py-0.5 text-[11px] font-medium ${
                                    checked
                                      ? 'border-slate-900 bg-slate-900 text-white'
                                      : 'border-slate-300 bg-white text-slate-700'
                                  }`}
                                >
                                  <input
                                    type="checkbox"
                                    checked={checked}
                                    onChange={() => toggleMultiEnum(idx, opt.value)}
                                    className="sr-only"
                                  />
                                  {opt.label}
                                </label>
                              );
                            })}
                          </div>
                        ) : isEnum ? (
                          <select
                            aria-label={`Condition ${idx + 1} value`}
                            value={cond.scalarValue}
                            onChange={(e) =>
                              updateCondition(idx, { scalarValue: e.target.value })
                            }
                            className="w-full rounded-md border border-slate-300 bg-white px-2.5 py-1.5 text-xs"
                          >
                            {enumOpts.map((opt) => (
                              <option key={opt.value} value={opt.value}>
                                {opt.label}
                              </option>
                            ))}
                          </select>
                        ) : (
                          <input
                            aria-label={`Condition ${idx + 1} value`}
                            type="text"
                            value={cond.scalarValue}
                            onChange={(e) =>
                              updateCondition(idx, { scalarValue: e.target.value })
                            }
                            placeholder={
                              cond.operator === 'IS_ONE_OF'
                                ? cond.field === 'amount_claimed'
                                  ? 'e.g. 500.00, 1000.00'
                                  : 'e.g. 0, 7, 30'
                                : cond.field === 'amount_claimed'
                                  ? `Amount (${currency})`
                                  : 'Calendar days'
                            }
                            className="w-full rounded-md border border-slate-300 px-2.5 py-1.5 text-xs"
                          />
                        )}
                      </div>

                      <div className="flex items-center justify-end sm:col-span-1">
                        <button
                          type="button"
                          disabled={conditions.length <= 1}
                          onClick={() =>
                            setConditions((prev) => prev.filter((_, i) => i !== idx))
                          }
                          className="cursor-pointer rounded-md px-2 py-1 text-xs font-medium text-rose-600 hover:bg-rose-50 disabled:cursor-not-allowed disabled:opacity-30"
                          title="Remove condition"
                        >
                          ✕
                        </button>
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          </div>

          {/* Outcome */}
          <div className="space-y-4 rounded-lg border border-slate-200 p-4">
            <div className="text-xs font-semibold text-slate-700">Outcome</div>
            <div className="flex flex-wrap gap-3">
              <label className="inline-flex cursor-pointer items-center gap-2 text-sm font-medium text-slate-800">
                <input
                  type="radio"
                  name="outcomeType"
                  checked={outcomeType === 'REQUIRE_APPROVAL'}
                  onChange={() => setOutcomeType('REQUIRE_APPROVAL')}
                />
                Require Approval
              </label>
              <label className="inline-flex cursor-pointer items-center gap-2 text-sm font-medium text-rose-800">
                <input
                  type="radio"
                  name="outcomeType"
                  checked={outcomeType === 'AUTO_DENY'}
                  onChange={() => setOutcomeType('AUTO_DENY')}
                />
                Auto-Deny Claim
              </label>
            </div>

            {outcomeType === 'AUTO_DENY' ? (
              <div>
                <label htmlFor="rule-deny-reason" className="block text-xs font-semibold text-slate-700">
                  Automatic Denial Reason
                </label>
                <textarea
                  id="rule-deny-reason"
                  rows={3}
                  value={denyReason}
                  onChange={(e) => setDenyReason(e.target.value)}
                  placeholder="Explain why matching claims are automatically denied…"
                  className="mt-1 block w-full rounded-lg border border-slate-300 px-3 py-2 text-sm"
                />
              </div>
            ) : (
              <div className="space-y-4">
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                  <div>
                    <label htmlFor="rule-req-approvals" className="block text-xs font-semibold text-slate-700">
                      Approvals Required
                    </label>
                    <select
                      id="rule-req-approvals"
                      value={requiredApprovals}
                      onChange={(e) => setRequiredApprovals(Number(e.target.value))}
                      className="mt-1 block w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm"
                    >
                      <option value={1}>1 approval</option>
                      <option value={2}>2 approvals</option>
                      <option value={3}>3 approvals</option>
                    </select>
                  </div>

                  <div>
                    <label htmlFor="rule-approver-group" className="block text-xs font-semibold text-slate-700">
                      Approver Group
                    </label>
                    <select
                      id="rule-approver-group"
                      value={approverGroupType}
                      onChange={(e) => setApproverGroupType(e.target.value as ApproverGroupType)}
                      className="mt-1 block w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm"
                    >
                      {GROUPS.map((g) => (
                        <option key={g} value={g}>
                          {APPROVER_GROUP_LABELS[g]}
                        </option>
                      ))}
                    </select>
                  </div>

                  <div>
                    <label htmlFor="rule-priority-level" className="block text-xs font-semibold text-slate-700">
                      Claim Priority
                    </label>
                    <select
                      id="rule-priority-level"
                      value={priorityLevel}
                      onChange={(e) => setPriorityLevel(e.target.value as ClaimPriority)}
                      className="mt-1 block w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm"
                    >
                      {PRIORITIES.map((p) => (
                        <option key={p} value={p}>
                          {CLAIM_PRIORITY_LABELS[p]}
                        </option>
                      ))}
                    </select>
                  </div>
                </div>

                {approverGroupType === 'NAMED_USERS' && (
                  <div className="space-y-2 rounded-lg border border-slate-200 bg-slate-50 p-3">
                    <div className="flex items-center justify-between text-xs">
                      <span className="font-semibold text-slate-700">
                        Select Named Approvers (Active Adjusters &amp; Admins)
                      </span>
                      <span className="text-slate-500">
                        {approverUserIds.length} selected (min {requiredApprovals})
                      </span>
                    </div>
                    {eligibleUsers.length === 0 ? (
                      <p className="text-xs text-amber-700">
                        No active Adjuster or Admin users available in this organisation.
                      </p>
                    ) : (
                      <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-2">
                        {eligibleUsers.map((u) => {
                          const checked = approverUserIds.includes(u.id);
                          return (
                            <label
                              key={u.id}
                              className={`flex cursor-pointer items-center justify-between rounded-md border px-2.5 py-1.5 text-xs ${
                                checked
                                  ? 'border-slate-900 bg-slate-900/5 font-medium text-slate-900'
                                  : 'border-slate-200 bg-white text-slate-700'
                              }`}
                            >
                              <span className="flex items-center gap-2">
                                <input
                                  type="checkbox"
                                  checked={checked}
                                  onChange={() => toggleNamedUser(u.id)}
                                  className="h-3.5 w-3.5 rounded border-slate-300"
                                />
                                <span>{u.fullName}</span>
                              </span>
                              <span className="rounded bg-slate-100 px-1.5 py-0.5 text-[10px] font-semibold text-slate-600">
                                {u.role}
                              </span>
                            </label>
                          );
                        })}
                      </div>
                    )}
                  </div>
                )}
              </div>
            )}
          </div>

          <div className="flex items-center justify-end gap-2 border-t border-slate-100 pt-4">
            <button
              type="button"
              onClick={onClose}
              className="cursor-pointer rounded-lg border border-slate-300 px-4 py-2 text-sm font-medium text-slate-700 hover:bg-slate-50"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={saveMutation.isPending}
              className="cursor-pointer rounded-lg bg-slate-900 px-4 py-2 text-sm font-semibold text-white hover:bg-slate-800 disabled:opacity-50"
            >
              {saveMutation.isPending
                ? 'Saving…'
                : existingRule
                  ? 'Save Rule Changes'
                  : 'Create Rule'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
