import { useMutation } from '@tanstack/react-query';
import { useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router';
import { ApiError, apiFetch } from '../lib/api';
import {
  APPROVER_GROUP_LABELS,
  CLAIM_PRIORITY_LABELS,
  CLAIM_STATUS_LABELS,
  CLAIM_STATUS_STYLES,
  COVER_TYPE_LABELS,
  COVER_TYPE_OPTIONS,
  RULE_FIELD_LABELS,
  RULE_OPERATOR_LABELS,
  TYPE_OF_LOSS_LABELS,
  TYPE_OF_LOSS_OPTIONS,
} from '../lib/claims';
import { formatCurrencyAmount } from '../lib/timezones';
import type {
  ApprovalRuleDto,
  ApprovalRulePreviewDto,
  ApprovalRulePreviewScope,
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
  nextPriorityOrder: number;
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

function serializeConditionsDraft(
  conditions: ReadonlyArray<ConditionDraft>,
): { conditions: RuleCondition[]; error: null } | { conditions: null; error: string } {
  if (conditions.length === 0) {
    return { conditions: null, error: 'Add at least one condition.' };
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
          return {
            conditions: null,
            error: `Condition #${i + 1}: enter at least one comma-separated value.`,
          };
        }
        if (c.field === 'days_from_incident_to_receipt') {
          const nums = parts.map((p) => Number(p));
          if (nums.some((n) => !Number.isInteger(n) || n < 0)) {
            return {
              conditions: null,
              error: `Condition #${i + 1}: enter non-negative whole numbers.`,
            };
          }
          serializedConditions.push({ field: c.field, operator: c.operator, value: nums });
        } else {
          serializedConditions.push({ field: c.field, operator: c.operator, value: parts });
        }
      } else {
        if (c.multiValues.length === 0) {
          return {
            conditions: null,
            error: `Condition #${i + 1}: select at least one option.`,
          };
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
        return { conditions: null, error: `Condition #${i + 1}: value is required.` };
      }
      if (c.field === 'days_from_incident_to_receipt') {
        const num = Number(trimmed);
        if (!Number.isInteger(num) || num < 0) {
          return {
            conditions: null,
            error: `Condition #${i + 1}: enter a non-negative whole number of days.`,
          };
        }
        serializedConditions.push({ field: c.field, operator: c.operator, value: num });
      } else {
        serializedConditions.push({ field: c.field, operator: c.operator, value: trimmed });
      }
    }
  }

  return { conditions: serializedConditions, error: null };
}

export function ApprovalRuleModal({
  existingRule,
  nextPriorityOrder,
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

  // DEF-1 Live Dry-Run Preview state
  const [previewScope, setPreviewScope] = useState<ApprovalRulePreviewScope>('OPEN');
  const [autoPreview, setAutoPreview] = useState(false);
  const [previewResult, setPreviewResult] = useState<ApprovalRulePreviewDto | null>(null);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [lastPreviewFingerprint, setLastPreviewFingerprint] = useState<string | null>(null);
  const previewReqSeq = useRef(0);

  const effectivePriorityOrder = existingRule?.priorityOrder ?? nextPriorityOrder;

  const draftFingerprint = useMemo(
    () =>
      JSON.stringify({
        combinator,
        conditions,
        outcomeType,
        isActive,
        previewScope,
        effectivePriorityOrder,
        editingRuleId: existingRule?.id ?? null,
      }),
    [
      combinator,
      conditions,
      outcomeType,
      isActive,
      previewScope,
      effectivePriorityOrder,
      existingRule?.id,
    ],
  );

  const isPreviewStale =
    previewResult !== null && lastPreviewFingerprint !== null && lastPreviewFingerprint !== draftFingerprint;

  const previewMutation = useMutation({
    mutationFn: async (args: {
      payload: Record<string, unknown>;
      fingerprint: string;
      seq: number;
    }) => {
      const res = await apiFetch<{ preview: ApprovalRulePreviewDto }>(
        '/api/v1/approval-rules/preview',
        {
          method: 'POST',
          body: args.payload,
        },
      );
      return { preview: res.preview, fingerprint: args.fingerprint, seq: args.seq };
    },
    onSuccess: (res) => {
      if (res.seq !== previewReqSeq.current) return;
      setPreviewError(null);
      setPreviewResult(res.preview);
      setLastPreviewFingerprint(res.fingerprint);
    },
    onError: (err, vars) => {
      if (vars.seq !== previewReqSeq.current) return;
      setPreviewError(
        err instanceof ApiError ? err.message : 'Failed to preview matching claims.',
      );
    },
  });

  const runPreview = (overrideScope?: ApprovalRulePreviewScope) => {
    const scope = overrideScope ?? previewScope;
    const serialized = serializeConditionsDraft(conditions);
    if (!serialized.conditions) {
      setPreviewError(serialized.error);
      return;
    }
    setPreviewError(null);
    const seq = ++previewReqSeq.current;
    const fp = JSON.stringify({
      combinator,
      conditions,
      outcomeType,
      isActive,
      previewScope: scope,
      effectivePriorityOrder,
      editingRuleId: existingRule?.id ?? null,
    });
    previewMutation.mutate({
      seq,
      fingerprint: fp,
      payload: {
        combinator,
        conditions: serialized.conditions,
        outcomeType,
        isActive,
        priorityOrder: effectivePriorityOrder,
        ...(existingRule ? { editingRuleId: existingRule.id } : {}),
        statusScope: scope,
        sampleLimit: 10,
      },
    });
  };

  useEffect(() => {
    if (!autoPreview) return;
    const serialized = serializeConditionsDraft(conditions);
    if (!serialized.conditions) return;
    const timer = window.setTimeout(() => {
      runPreview();
    }, 500);
    return () => window.clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [autoPreview, draftFingerprint]);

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
    const serialized = serializeConditionsDraft(conditions);
    if (!serialized.conditions) {
      setFormError(serialized.error);
      return;
    }
    const serializedConditions = serialized.conditions;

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
      <div className="max-h-[92vh] w-full max-w-3xl overflow-y-auto rounded-xl border border-slate-200 bg-white p-6 shadow-xl">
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

          {/* DEF-1 Live Dry-Run Preview Panel */}
          <div className="space-y-3 rounded-lg border border-sky-200 bg-sky-50/40 p-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <h3 className="text-xs font-semibold text-slate-900">
                  Dry-Run Rule Preview (Position #{effectivePriorityOrder})
                </h3>
                <p className="text-[11px] text-slate-600">
                  Test this draft rule read-only against existing claims and check first-match-wins precedence.
                </p>
              </div>

              <div className="flex flex-wrap items-center gap-2">
                <div className="inline-flex overflow-hidden rounded-md border border-slate-300 bg-white text-[11px] font-medium">
                  <button
                    type="button"
                    onClick={() => {
                      setPreviewScope('OPEN');
                      if (previewResult) runPreview('OPEN');
                    }}
                    className={`cursor-pointer px-2.5 py-1 transition ${
                      previewScope === 'OPEN'
                        ? 'bg-slate-900 text-white'
                        : 'text-slate-700 hover:bg-slate-100'
                    }`}
                  >
                    Open Claims
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setPreviewScope('ALL');
                      if (previewResult) runPreview('ALL');
                    }}
                    className={`cursor-pointer border-l border-slate-300 px-2.5 py-1 transition ${
                      previewScope === 'ALL'
                        ? 'bg-slate-900 text-white'
                        : 'text-slate-700 hover:bg-slate-100'
                    }`}
                  >
                    All Claims
                  </button>
                </div>

                <label className="inline-flex cursor-pointer items-center gap-1.5 text-[11px] font-medium text-slate-700">
                  <input
                    type="checkbox"
                    checked={autoPreview}
                    onChange={(e) => setAutoPreview(e.target.checked)}
                    className="h-3.5 w-3.5 rounded border-slate-300"
                  />
                  Auto-preview
                </label>

                <button
                  type="button"
                  disabled={previewMutation.isPending}
                  onClick={() => runPreview()}
                  className="cursor-pointer rounded-md bg-sky-800 px-3 py-1.5 text-xs font-semibold text-white hover:bg-sky-700 disabled:opacity-50"
                >
                  {previewMutation.isPending ? 'Previewing…' : 'Preview Matching Claims'}
                </button>
              </div>
            </div>

            {previewError && (
              <div
                role="alert"
                className="rounded-md border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700"
              >
                {previewError}
              </div>
            )}

            {isPreviewStale && (
              <div className="rounded-md border border-amber-200 bg-amber-50 px-3 py-1.5 text-[11px] text-amber-800">
                Rule conditions or scope changed since the last preview. Click{' '}
                <strong>Preview Matching Claims</strong> to refresh.
              </div>
            )}

            {previewResult && (
              <div className="space-y-3">
                {!previewResult.draftIsActive && (
                  <div className="rounded-md border border-slate-200 bg-white px-3 py-1.5 text-[11px] text-slate-600">
                    Note: this draft is currently toggled <strong>Inactive</strong>. Counts below
                    show what would match if enabled at position #{previewResult.draftPriorityOrder}.
                  </div>
                )}

                {previewResult.isTruncated && (
                  <div className="rounded-md border border-sky-200 bg-white px-3 py-1.5 text-[11px] text-sky-900">
                    <strong>Large dataset preview:</strong> Evaluated the{' '}
                    <strong>{previewResult.scannedCount.toLocaleString()}</strong> most recent
                    claims out of{' '}
                    <strong>{previewResult.totalInScope.toLocaleString()}</strong> in scope
                    (bounded for fast performance).
                    {previewResult.estimatedEffectiveWinTotal !== null && (
                      <>
                        {' '}
                        Estimated full-scope effective wins:{' '}
                        <strong>
                          ~{previewResult.estimatedEffectiveWinTotal.toLocaleString()}
                        </strong>
                        .
                      </>
                    )}
                  </div>
                )}

                {/* Summary KPI cards */}
                <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
                  <div className="rounded-lg border border-slate-200 bg-white p-2.5">
                    <div className="text-[10px] font-semibold tracking-wide text-slate-500 uppercase">
                      Direct Rule Matches
                    </div>
                    <div className="mt-0.5 font-mono text-lg font-bold text-slate-900">
                      {previewResult.matchedCount.toLocaleString()}
                    </div>
                    <div className="text-[11px] text-slate-500">
                      of {previewResult.scannedCount.toLocaleString()} scanned
                    </div>
                  </div>

                  <div className="rounded-lg border border-emerald-200 bg-emerald-50/70 p-2.5">
                    <div className="text-[10px] font-semibold tracking-wide text-emerald-800 uppercase">
                      Effective Wins (First-Match)
                    </div>
                    <div className="mt-0.5 font-mono text-lg font-bold text-emerald-900">
                      {previewResult.effectiveWinCount.toLocaleString()}
                    </div>
                    <div className="text-[11px] text-emerald-700">
                      {previewResult.higherPriorityActiveRulesCount === 0
                        ? 'No earlier active rules'
                        : `After ${previewResult.higherPriorityActiveRulesCount} earlier active rule(s)`}
                    </div>
                  </div>

                  <div className="rounded-lg border border-amber-200 bg-amber-50/70 p-2.5">
                    <div className="text-[10px] font-semibold tracking-wide text-amber-800 uppercase">
                      Shadowed by Earlier Rules
                    </div>
                    <div className="mt-0.5 font-mono text-lg font-bold text-amber-900">
                      {previewResult.shadowedCount.toLocaleString()}
                    </div>
                    <div className="text-[11px] text-amber-700">
                      Matched, but an earlier rule wins
                    </div>
                  </div>
                </div>

                {previewResult.shadowedByRules.length > 0 && (
                  <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-amber-900">
                    <span className="font-semibold">Shadowed by:</span>
                    {previewResult.shadowedByRules.map((s) => (
                      <span
                        key={s.ruleId}
                        className="rounded-full border border-amber-300 bg-amber-100/80 px-2 py-0.5 font-medium"
                      >
                        #{s.priorityOrder} {s.ruleName} ({s.count.toLocaleString()})
                      </span>
                    ))}
                  </div>
                )}

                {previewResult.sampleClaims.length === 0 ? (
                  <p className="rounded-md border border-dashed border-slate-300 bg-white px-3 py-3 text-center text-xs text-slate-500">
                    No claims in the scanned{' '}
                    {previewResult.statusScope === 'OPEN' ? 'open' : 'organisation'} set matched
                    these draft conditions.
                  </p>
                ) : (
                  <div className="overflow-x-auto rounded-lg border border-slate-200 bg-white">
                    <table className="min-w-full divide-y divide-slate-200 text-left text-[11px]">
                      <thead className="bg-slate-50 text-[10px] font-semibold text-slate-600 uppercase">
                        <tr>
                          <th className="px-2.5 py-1.5">Claim</th>
                          <th className="px-2.5 py-1.5">Status</th>
                          <th className="px-2.5 py-1.5">Amount</th>
                          <th className="px-2.5 py-1.5">Loss / Cover</th>
                          <th className="px-2.5 py-1.5">Days</th>
                          <th className="px-2.5 py-1.5">Precedence</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-100">
                        {previewResult.sampleClaims.map((c) => (
                          <tr key={c.id} className="hover:bg-slate-50/70">
                            <td className="px-2.5 py-1.5 font-mono font-semibold">
                              <Link
                                to={`/claims/${c.id}`}
                                target="_blank"
                                rel="noopener noreferrer"
                                className="text-sky-700 hover:underline"
                              >
                                {c.claimReference}
                              </Link>
                            </td>
                            <td className="px-2.5 py-1.5">
                              <span
                                className={`inline-flex rounded-full border px-1.5 py-0.5 text-[10px] font-semibold ${CLAIM_STATUS_STYLES[c.status]}`}
                              >
                                {CLAIM_STATUS_LABELS[c.status]}
                              </span>
                            </td>
                            <td className="px-2.5 py-1.5 font-mono text-slate-800">
                              {c.amountClaimed !== null
                                ? formatCurrencyAmount(c.amountClaimed, currency)
                                : '—'}
                            </td>
                            <td className="px-2.5 py-1.5 text-slate-700">
                              <div>
                                {c.typeOfLoss ? TYPE_OF_LOSS_LABELS[c.typeOfLoss] : '—'}
                              </div>
                              <div className="text-[10px] text-slate-500">
                                {c.coverType ? COVER_TYPE_LABELS[c.coverType] : 'Unlinked policy'}
                              </div>
                            </td>
                            <td className="px-2.5 py-1.5 font-mono text-slate-600">
                              {c.daysFromIncidentToReceipt !== null
                                ? `${c.daysFromIncidentToReceipt}d`
                                : '—'}
                            </td>
                            <td className="px-2.5 py-1.5">
                              {c.wouldWin ? (
                                <span className="inline-flex rounded-full border border-emerald-200 bg-emerald-50 px-2 py-0.5 text-[10px] font-semibold text-emerald-800">
                                  Would Win
                                </span>
                              ) : (
                                <span
                                  className="inline-flex rounded-full border border-amber-200 bg-amber-50 px-2 py-0.5 text-[10px] font-semibold text-amber-900"
                                  title={`Shadowed by #${c.shadowedByRulePriorityOrder} ${c.shadowedByRuleName}`}
                                >
                                  Shadowed by #{c.shadowedByRulePriorityOrder}{' '}
                                  {c.shadowedByRuleName}
                                </span>
                              )}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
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
