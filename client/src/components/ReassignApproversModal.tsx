import { useMutation, useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { ApiError, apiFetch } from '../lib/api';
import type { ClaimDetailDto, UserDto } from '../types/api';

interface ReassignApproversModalProps {
  claim: ClaimDetailDto;
  onClose: () => void;
  onReassigned: (claim: ClaimDetailDto) => void;
  onVersionConflict: (latestClaim: ClaimDetailDto | null, message: string) => void;
}

export function ReassignApproversModal({
  claim,
  onClose,
  onReassigned,
  onVersionConflict,
}: ReassignApproversModalProps) {
  const initialSelected = claim.assignedApprovers
    .filter((a) => a.userId !== claim.acknowledgedByUserId && a.isActive)
    .map((a) => a.userId);

  const [selectedIds, setSelectedIds] = useState<string[]>(initialSelected);
  const [error, setError] = useState<string | null>(null);

  const usersQuery = useQuery({
    queryKey: ['users', 'active-approvers'],
    queryFn: () => apiFetch<{ data: UserDto[] }>('/api/v1/users?isActive=true'),
  });

  const eligibleUsers = (usersQuery.data?.data ?? []).filter(
    (u) => u.role === 'ADJUSTER' || u.role === 'ADMIN',
  );

  const preservedApproverIds = new Set(
    claim.approvals.filter((a) => a.isActive).map((a) => a.approverUserId),
  );
  const preservedCount = preservedApproverIds.size;
  const eligibleNewSelected = selectedIds.filter((id) => !preservedApproverIds.has(id)).length;
  const totalPossible = eligibleNewSelected + preservedCount;
  const required = Math.max(1, claim.requiredApprovalsCount);
  const meetsRequirement = totalPossible >= required && selectedIds.length > 0;

  const reassignMutation = useMutation({
    mutationFn: () =>
      apiFetch<{ claim: ClaimDetailDto }>(`/api/v1/claims/${claim.id}/reassign`, {
        method: 'POST',
        body: {
          expectedVersion: claim.version,
          approverUserIds: selectedIds,
        },
      }),
    onSuccess: (res) => {
      onReassigned(res.claim);
    },
    onError: (err) => {
      if (err instanceof ApiError && err.status === 409 && err.code === 'VERSION_CONFLICT') {
        onVersionConflict(err.currentClaim ?? null, err.message);
        onClose();
        return;
      }
      setError(err instanceof ApiError ? err.message : 'Failed to reassign approvers.');
    },
  });

  const toggleUser = (userId: string) => {
    setSelectedIds((prev) =>
      prev.includes(userId) ? prev.filter((id) => id !== userId) : [...prev, userId],
    );
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="reassign-modal-title"
    >
      <div className="w-full max-w-lg rounded-xl border border-slate-200 bg-white p-6 shadow-xl">
        <div className="flex items-start justify-between gap-4 border-b border-slate-100 pb-3">
          <div>
            <h2 id="reassign-modal-title" className="text-base font-bold text-slate-900">
              Reassign Approvers
            </h2>
            <p className="mt-0.5 text-xs text-slate-500">
              Switches this claim to <strong>Named Users</strong> while preserving {preservedCount} existing valid approval(s) in Cycle #{claim.assessmentCycle}.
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

        {error && (
          <div role="alert" className="mt-3 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700">
            {error}
          </div>
        )}

        <div className="mt-4 space-y-3">
          <div className="rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-xs text-slate-700">
            Required approvals: <strong>{required}</strong> • Preserved valid approvals:{' '}
            <strong>{preservedCount}</strong> • New eligible approvers selected:{' '}
            <strong>{eligibleNewSelected}</strong>
          </div>

          {usersQuery.isLoading ? (
            <p className="py-4 text-center text-xs text-slate-500">Loading active approvers…</p>
          ) : (
            <div className="max-h-64 space-y-1.5 overflow-y-auto">
              {eligibleUsers.map((u) => {
                const isAcknowledger = u.id === claim.acknowledgedByUserId;
                const alreadyApproved = preservedApproverIds.has(u.id);
                const checked = selectedIds.includes(u.id);

                return (
                  <label
                    key={u.id}
                    className={`flex items-center justify-between gap-2 rounded-lg border px-3 py-2 text-xs ${
                      isAcknowledger
                        ? 'cursor-not-allowed border-slate-200 bg-slate-100 text-slate-400'
                        : checked
                          ? 'cursor-pointer border-slate-900 bg-slate-900/5 text-slate-900'
                          : 'cursor-pointer border-slate-200 bg-white text-slate-700 hover:bg-slate-50'
                    }`}
                  >
                    <span className="flex items-center gap-2.5">
                      <input
                        type="checkbox"
                        disabled={isAcknowledger}
                        checked={checked}
                        onChange={() => toggleUser(u.id)}
                        className="h-4 w-4 rounded border-slate-300"
                      />
                      <span>
                        <span className="font-semibold">{u.fullName}</span>
                        <span className="ml-1.5 text-slate-500">({u.email})</span>
                      </span>
                    </span>
                    <span className="flex items-center gap-1.5">
                      {isAcknowledger && (
                        <span className="rounded bg-amber-100 px-1.5 py-0.5 text-[10px] font-semibold text-amber-800">
                          Acknowledger
                        </span>
                      )}
                      {alreadyApproved && (
                        <span className="rounded bg-emerald-100 px-1.5 py-0.5 text-[10px] font-semibold text-emerald-800">
                          Approved
                        </span>
                      )}
                      <span className="rounded bg-slate-100 px-1.5 py-0.5 text-[10px] font-semibold text-slate-600">
                        {u.role}
                      </span>
                    </span>
                  </label>
                );
              })}
            </div>
          )}
        </div>

        <div className="mt-5 flex items-center justify-end gap-2 border-t border-slate-100 pt-4">
          <button
            type="button"
            onClick={onClose}
            className="cursor-pointer rounded-lg border border-slate-300 px-3.5 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50"
          >
            Cancel
          </button>
          <button
            type="button"
            disabled={!meetsRequirement || reassignMutation.isPending}
            onClick={() => {
              setError(null);
              reassignMutation.mutate();
            }}
            className="cursor-pointer rounded-lg bg-slate-900 px-4 py-1.5 text-xs font-semibold text-white hover:bg-slate-800 disabled:cursor-not-allowed disabled:opacity-50"
          >
            {reassignMutation.isPending ? 'Reassigning…' : 'Confirm Reassignment'}
          </button>
        </div>
      </div>
    </div>
  );
}
